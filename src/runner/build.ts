import { lstatSync, mkdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "../config/config.js";
import type { GitHub } from "../github/client.js";
import type { Log, Redact } from "../log.js";
import { checkLine, commitMessage, passed, PullRequests } from "../publish/pull-request.js";
import type { Check, FollowUp, Job, JobResult, StepName } from "../queue/queue.js";
import { CheckOutput } from "./check-output.js";
import { answerSchema, claudeCommand, ClaudeStream } from "./claude.js";
import type { Containers } from "./containers.js";
import type { JobLog } from "./job-log.js";
import { buildPrompt } from "./prompt.js";
import { billingRisk, type Repos, type Work } from "./repos.js";
import type { JobContext } from "./runner.js";

const exec = promisify(execFile);

const NAME = "Bellhop";
const BUNDLE = ".bellhop-work.bundle";
const MAX_SUMMARY = 4000;
const MAX_FOLLOW_UPS = 3;

/** Packs the commits into one file, so that git never has to run on the server in a folder a job could change. */
const PACK = `set -e
commits=$(git rev-list --count "$1..HEAD")
echo "commits $commits"
echo "uncommitted $(git status --porcelain | wc -l)"
rm -rf "$2"
[ "$commits" = 0 ] || git bundle create -q "$2" HEAD "^$1"`;

/** Checks what was committed, not what was left lying around. Ignored files, such as installed packages, stay. */
const CLEAN = "git reset -q --hard && git clean -fdq";

export interface BuilderOptions {
  config: Config;
  containers: Containers;
  repos: Repos;
  github: GitHub;
  claudeToken: string;
  redact: Redact;
  log: Log;
  now: () => number;
}

/** Ends the job early. */
class Ended extends Error {
  constructor(readonly result: JobResult) {
    super(result.code);
  }
}

type Used = Pick<JobResult, "turns" | "input_tokens" | "output_tokens">;

/** Turns a ticket into a pull request, or adds to one. */
export class Builder {
  readonly #o: BuilderOptions;
  readonly #pulls: PullRequests;
  #email: string | undefined;

  constructor(options: BuilderOptions) {
    this.#o = options;
    this.#pulls = new PullRequests(options.github, options.redact);
  }

  /** "folder" is an empty place for this job's files. */
  async run(job: Job, folder: string, log: JobLog, context: JobContext, signal: AbortSignal): Promise<JobResult> {
    try {
      return await new Build(this.#o, this.#pulls, await this.#ownerEmail(), job, folder, log, context, signal).run();
    } catch (error) {
      if (error instanceof Ended && !signal.aborted) return error.result;
      throw error;
    }
  }

  /** The address GitHub gives the owner, so commits count as theirs without showing a real one. */
  async #ownerEmail(): Promise<string> {
    const login = this.#o.config.owner_login;
    try {
      this.#email ??= `${await this.#o.github.getUserId(login)}+${login}@users.noreply.github.com`;
    } catch (error) {
      this.#o.log(`could not look up ${login} on GitHub: ${(error as Error).message}`);
    }
    return this.#email ?? `${login}@users.noreply.github.com`;
  }
}

class Build {
  #used: Used = {};

  constructor(
    readonly o: BuilderOptions,
    readonly pulls: PullRequests,
    readonly email: string,
    readonly job: Job,
    readonly folder: string,
    readonly log: JobLog,
    readonly context: JobContext,
    readonly signal: AbortSignal,
  ) {}

  async run(): Promise<JobResult> {
    const { job, folder, context, signal } = this;
    const { config, repos } = this.o;
    const repo = config.repos.find((r) => r.full_name === job.repo)!;
    const { ticket } = context;
    if (!ticket?.approved && !context.messages.some((m) => m.sender === "me")) {
      this.#end("blocked", "NO_INSTRUCTIONS", "Someone else wrote this ticket and you have not allowed its text, so there is nothing to go on. Allow it, or say what to do.");
    }
    const work = join(folder, "work");
    mkdirSync(folder, { recursive: true });

    const start = await this.#step("clone", async () => {
      try {
        return await repos.clone(repo.full_name, job.kind === "fix" ? job.branch! : repo.base, work, signal);
      } catch (error) {
        const which = job.kind === "fix" ? "pull request's" : repo.base;
        this.#fail(error, "CLONE_FAILED", `I could not copy the ${which} branch of ${repo.full_name} from GitHub. The details are in the server's log.`);
      }
    });
    const branch =
      job.kind === "fix" ? job.branch! : await this.#step("branch", () => repos.startBranch(repo.full_name, job.issue!, job.title, work, signal));
    this.log.add(job.kind === "fix" ? "clone" : "branch", branch);

    if (repo.setup) {
      await this.#step("setup", async () => {
        const { exitCode, output } = await this.#shell(repo.image, work, repo.setup);
        if (exitCode === 0) return;
        const said = output.tail.split("\n").slice(-12).join("\n");
        this.#end("failed", "SETUP_FAILED", `The setup command failed with exit code ${exitCode}: \`${repo.setup}\`${said ? `\n\n\`\`\`\n${said}\n\`\`\`` : ""}`);
      });
    }

    const answer = await this.#step("claude", () => this.#claude(repo, work, branch));

    const { done, uncommitted } = await this.#step("check", async () => {
      const packed = await this.#pack(repo.image, work, start);
      if (!packed.commits) this.#end("blocked", "NO_CHANGES", `Claude finished without committing any changes. It said:\n\n${answer.summary}`);
      let done: Work;
      try {
        done = await repos.unpack(repo.full_name, join(work, BUNDLE), start, join(folder, "clean.git"), signal);
      } catch (error) {
        this.#fail(error, "BAD_OUTPUT", "Claude finished, but I could not read its commits. The details are in the server's log.");
      }
      this.#refuseUnsafe(done, answer.summary);
      return { done, uncommitted: packed.uncommitted };
    }, !repo.check);

    const check = repo.check ? await this.#check(repo.image, work, repo.check) : undefined;

    const pr = await this.#step("pr", async () => {
      const summary = answer.summary.trim().slice(0, MAX_SUMMARY) || "No description.";
      const result = { repo: repo.full_name, issue: job.issue!, ticketTitle: job.title, summary, check };
      const message = this.o.redact(commitMessage(answer.commit_title, job.title, job.issue!));
      try {
        await repos.publish(repo.full_name, done, start, branch, { message, name: NAME, email: this.email }, signal);
      } catch (error) {
        const why = job.kind === "fix" ? " If someone else changed the pull request meanwhile, try again to start from the new version." : "";
        this.#fail(error, "PUSH_FAILED", `The work is done, but GitHub did not take it, so it is not kept.${why} The details are in the server's log.`);
      }
      this.log.add("pr", `pushed ${branch}`);
      signal.throwIfAborted();
      try {
        const number = Number(/\/pull\/(\d+)$/.exec(job.pr_url ?? "")?.[1]);
        return job.kind === "fix" ? await this.pulls.update(result, number) : await this.pulls.open(result, branch, repo.base);
      } catch (error) {
        this.#fail(error, "PUSH_FAILED", `The work is on GitHub in the branch ${branch}, but the pull request could not be ${job.kind === "fix" ? "updated" : "opened"}. The details are in the server's log.`);
      }
    });
    this.log.add("pr", `PR #${pr.number}`);

    const left = uncommitted === 1 ? "1 file was" : `${uncommitted} files were`;
    const parts = [answer.summary.trim(), uncommitted ? `${left} left uncommitted, and ${uncommitted === 1 ? "is" : "are"} not in the pull request.` : "", check ? "" : checkLine(check)];
    const follow_ups: FollowUp[] = answer.follow_ups.filter((f) => f.title.trim()).slice(0, MAX_FOLLOW_UPS);
    return {
      state: "pr_open",
      code: passed(check) ? "OK" : "CHECK_FAILED",
      summary: parts.filter(Boolean).join("\n\n"),
      follow_ups: JSON.stringify(follow_ups),
      branch,
      pr_url: pr.html_url,
      ...this.#used,
    };
  }

  async #claude(repo: Config["repos"][number], work: string, branch: string) {
    const { job, context, signal } = this;
    const { config, claudeToken, containers, repos, now } = this.o;
    // Looked at after setup, which could have written these files.
    const risk = billingRisk(work);
    if (risk) this.#end("blocked", "BILLING_RISK", `I did not start Claude, because this repo has a setting that could charge an API account: ${risk}.`);

    const fix = job.kind === "fix" ? { diff: await repos.diff(repo.full_name, repo.base, branch, signal), failure: context.lastFailure } : undefined;
    const { ticket, messages } = context;
    const stream = new ClaudeStream((action) => this.log.add("claude", action), context.onLimit);
    const { exitCode, stderr } = await containers.run({
      name: `bellhop-job-${job.id}`,
      image: repo.image,
      command: claudeCommand(job.model ?? config.models[job.size ?? "medium"], config.max_turns, answerSchema),
      workDir: work,
      env: {
        CLAUDE_CODE_OAUTH_TOKEN: claudeToken,
        GIT_AUTHOR_NAME: NAME, GIT_AUTHOR_EMAIL: this.email, GIT_COMMITTER_NAME: NAME, GIT_COMMITTER_EMAIL: this.email,
      },
      stdin: buildPrompt({ ticket: ticket?.approved ? ticket : undefined, messages, ...(fix ? { fix } : {}) }),
      signal,
      onLine: (line) => stream.line(line),
    });
    const outcome = stream.finish(answerSchema, exitCode, now());
    if ("failure" in outcome) {
      this.log.add("claude", `result: ${outcome.failure.code}`);
      if (stderr.trim()) this.o.log(`job ${job.id}: claude said: ${stderr.trim()}`);
      throw new Ended(outcome.failure);
    }
    const { answer, used } = outcome;
    this.#used = used;
    this.log.add("claude", `result: ${answer.outcome}`);
    if (answer.outcome === "blocked") {
      throw new Ended({
        state: "blocked",
        code: "CLAUDE_BLOCKED",
        summary: answer.summary,
        question: answer.question || "What should I do differently?",
        options: JSON.stringify(answer.options.slice(0, 2)),
        ...used,
      });
    }
    return answer;
  }

  async #pack(image: string, work: string, start: string): Promise<{ commits: number; uncommitted: number }> {
    const counts = { commits: 0, uncommitted: 0 };
    const { exitCode, stderr } = await this.o.containers.run({
      name: `bellhop-job-${this.job.id}`,
      image,
      command: ["sh", "-c", PACK, "pack", start, BUNDLE],
      workDir: work,
      env: {},
      stdin: "",
      signal: this.signal,
      onLine: (line) => {
        const [, name, n] = /^(commits|uncommitted) +(\d+)$/.exec(line) ?? [];
        if (name) counts[name as keyof typeof counts] = Number(n);
      },
    });
    // A link here could point at one of the server's own files.
    const bundle = lstatSync(join(work, BUNDLE), { throwIfNoEntry: false });
    if (exitCode !== 0 || (counts.commits > 0 && !bundle?.isFile())) {
      this.#fail(new Error(stderr.trim() || "no bundle"), "BAD_OUTPUT", "Claude finished, but I could not read its commits. The details are in the server's log.");
    }
    return counts;
  }

  #refuseUnsafe(work: Work, summary: string): void {
    if (work.files.length === 0) this.#end("blocked", "NO_CHANGES", `Claude's commits change nothing in the end. It said:\n\n${summary}`);
    const github = work.files.find((file) => /^\.github(\/|$)/i.test(file));
    if (github) this.#end("blocked", "FORBIDDEN_PATH", `Claude changed ${github}. Bellhop never pushes changes to .github, so nothing was pushed.`);
    if (work.hasSecret) this.#end("blocked", "SECRET_IN_DIFF", "Claude's changes contain one of Bellhop's own tokens, so nothing was pushed.");
  }

  /** Runs the repo's own checks on a copy, without any token. */
  async #check(image: string, work: string, command: string): Promise<Check> {
    this.context.onStep("check", "running");
    this.log.add("check", command);
    const copy = join(this.folder, "check");
    await exec("cp", ["-a", work, copy], { signal: this.signal });
    const began = this.o.now();
    const { exitCode, output } = await this.#shell(image, copy, command, CLEAN);
    const check: Check = { command, exit_code: exitCode, seconds: Math.round((this.o.now() - began) / 1000), ...output.finish() };
    this.context.onCheck(check);
    this.log.add("check", exitCode === 0 ? "pass" : `fail, exit code ${exitCode}`);
    this.context.onStep("check", exitCode === 0 ? "done" : "failed");
    return check;
  }

  /** Runs one of the owner's commands from the config, with no token. */
  async #shell(image: string, workDir: string, command: string, before = ":"): Promise<{ exitCode: number; output: CheckOutput }> {
    const output = new CheckOutput();
    const { exitCode, stderr } = await this.o.containers.run({
      name: `bellhop-job-${this.job.id}`,
      image,
      command: ["sh", "-c", `exec 2>&1\n${before} || exit 1\neval "$1"`, "sh", command],
      workDir,
      env: { CI: "true" },
      stdin: "",
      signal: this.signal,
      onLine: (line) => output.line(line),
    });
    if (stderr.trim()) for (const line of stderr.trim().split("\n")) output.line(line); // from Docker itself
    return { exitCode, output };
  }

  /** Shows a step on the ticket while it runs. "last" is false when more of the same step follows. */
  async #step<T>(name: StepName, work: () => Promise<T>, last = true): Promise<T> {
    this.context.onStep(name, "running");
    const result = await work();
    if (last) this.context.onStep(name, "done");
    return result;
  }

  #end(state: "blocked" | "failed", code: string, summary: string): never {
    this.log.add("stop", code);
    throw new Ended({ state, code, summary, ...this.#used });
  }

  /** For errors from outside: the details go to the server's log only. */
  #fail(error: unknown, code: string, summary: string): never {
    if (error instanceof Ended) throw error;
    this.signal.throwIfAborted();
    this.o.log(`job ${this.job.id}: ${code}: ${(error as Error).message}`);
    this.#end("failed", code, summary);
  }
}
