import { lstatSync, mkdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { z } from "zod";
import type { Config } from "../config/config.js";
import type { GitHub } from "../github/client.js";
import type { Log, Redact } from "../log.js";
import { checkLine, commitMessage, passed, PullRequests } from "../publish/pull-request.js";
import type { Check, FollowUp, Job, JobResult, Review, StepName } from "../queue/queue.js";
import { CheckOutput } from "./check-output.js";
import { answerSchema, claudeCommand, ClaudeStream, reviewSchema, type Outcome } from "./claude.js";
import type { Containers } from "./containers.js";
import type { Deadline } from "./deadline.js";
import type { JobLog } from "./job-log.js";
import { buildPrompt, reviewPrompt } from "./prompt.js";
import { billingRisk, type Part, type Repos, type Work } from "./repos.js";
import type { JobContext } from "./runner.js";

const exec = promisify(execFile);

const NAME = "Bellhop";
const BUNDLE = ".bellhop-work.bundle";
const MAX_SUMMARY = 4000;
const MAX_FOLLOW_UPS = 3;
const MAX_FINDINGS = 10;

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
type Repo = Config["repos"][number];

/** What a review came to, and its fixes if they are good to use. */
interface Reviewed {
  review: Review;
  part?: Part;
  /** The check, run again on those fixes */
  check?: Check | undefined;
  /** The review ran into the plan's limit */
  resumeAt?: string | undefined;
}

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
  async run(job: Job, folder: string, log: JobLog, context: JobContext, signal: AbortSignal, deadline: Deadline): Promise<JobResult> {
    try {
      return await new Build(this.#o, this.#pulls, await this.#ownerEmail(), job, folder, log, context, signal, deadline).run();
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
    readonly deadline: Deadline,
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
        this.log.add("setup", repo.setup);
        const { exitCode, output } = await this.#shell(repo.image, work, repo.setup);
        this.log.add("setup", exitCode === 0 ? "ok" : `fail, exit code ${exitCode}`);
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

    const built = repo.check ? await this.#check(repo.image, work, repo.check) : undefined;
    const wantsReview = config.auto_review && job.kind === "build" && passed(built);
    const { review, part: fixes, check = built, resumeAt }: Partial<Reviewed> = wantsReview ? await this.#review(repo, work, done, start) : {};

    const pr = await this.#step("pr", async () => {
      const summary = answer.summary.trim().slice(0, MAX_SUMMARY) || "No description.";
      const result = { repo: repo.full_name, issue: job.issue!, ticketTitle: job.title, summary, check, review };
      const message = this.o.redact(commitMessage(answer.commit_title, job.title, job.issue!));
      try {
        await repos.publish(repo.full_name, [{ work: done, message }, ...(fixes ? [fixes] : [])], start, branch, { name: NAME, email: this.email }, signal);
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
      ...(review ? { review: JSON.stringify(review) } : {}),
      ...(resumeAt ? { resumeAt } : {}),
      branch,
      pr_url: pr.html_url,
      ...this.#used,
    };
  }

  async #claude(repo: Repo, work: string, branch: string) {
    const { job, context, signal } = this;
    const { config, repos } = this.o;
    // Looked at after setup, which could have written these files.
    const risk = billingRisk(work);
    if (risk) this.#end("blocked", "BILLING_RISK", `I did not start Claude, because this repo has a setting that could charge an API account: ${risk}.`);

    const fix = job.kind === "fix" ? { diff: await repos.diff(repo.full_name, repo.base, branch, signal), failure: context.lastFailure } : undefined;
    const { ticket, messages } = context;
    const model = job.model ?? config.models[job.size ?? "medium"];
    const prompt = buildPrompt({ ticket: ticket?.approved ? ticket : undefined, messages, plan: context.plan, ...(fix ? { fix } : {}) });
    const outcome = await this.#session("claude", repo.image, work, model, answerSchema, prompt, signal);
    if ("failure" in outcome) throw new Ended(outcome.failure);
    const { answer, used } = outcome;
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

  /** One Claude session in its own container. */
  async #session<T extends { outcome: string }>(
    stage: "claude" | "review", image: string, workDir: string, model: string, schema: z.ZodType<T>, stdin: string, signal: AbortSignal,
  ): Promise<Outcome<T>> {
    const { config, claudeToken, containers, now } = this.o;
    const stream = new ClaudeStream((action) => this.log.add(stage, action), this.context.onLimit);
    const { exitCode, stderr } = await containers.run({
      name: `bellhop-job-${this.job.id}`,
      image,
      command: claudeCommand(model, config.max_turns, schema),
      workDir,
      env: {
        CLAUDE_CODE_OAUTH_TOKEN: claudeToken,
        GIT_AUTHOR_NAME: NAME, GIT_AUTHOR_EMAIL: this.email, GIT_COMMITTER_NAME: NAME, GIT_COMMITTER_EMAIL: this.email,
      },
      stdin,
      signal,
      onLine: (line) => stream.line(line),
    });
    const outcome = stream.finish(schema, exitCode, now());
    this.#addUsed("failure" in outcome ? outcome.failure : outcome.used);
    this.log.add(stage, `result: ${"failure" in outcome ? outcome.failure.code : outcome.answer.outcome}`);
    if ("failure" in outcome && stderr.trim()) this.o.log(`job ${this.job.id}: claude said: ${stderr.trim()}`);
    return outcome;
  }

  /** A job can have two sessions: the build and its review. */
  #addUsed({ turns, input_tokens, output_tokens }: Used): void {
    const plus = (a: number | null | undefined, b: number | null | undefined) => (a == null && b == null ? null : (a ?? 0) + (b ?? 0));
    this.#used = {
      turns: plus(this.#used.turns, turns),
      input_tokens: plus(this.#used.input_tokens, input_tokens),
      output_tokens: plus(this.#used.output_tokens, output_tokens),
    };
  }

  /**
   * A second look, by a Claude that did not do the work. Whatever goes wrong here, the build goes on without it.
   * It has a time limit of its own, so a slow review cannot cost a finished build.
   */
  async #review(repo: Repo, work: string, built: Work, start: string): Promise<Reviewed> {
    const { config } = this.o;
    const model = config.models.review;
    const none = (failure: string, resumeAt?: string): Reviewed => {
      this.log.add("review", "no review");
      this.context.onStep("review", "failed");
      return { review: { failure, model, summary: "", fixed: [], open: [] }, resumeAt };
    };
    this.context.onStep("review", "running");
    this.log.add("review", `with ${model}`);
    this.deadline.hold();
    const limit = AbortSignal.timeout(config.job_timeout_minutes * 60_000);
    const signal = AbortSignal.any([this.signal, limit]);
    try {
      const { exitCode } = await this.#shell(repo.image, work, CLEAN, ":", signal);
      if (exitCode !== 0) return none("Bellhop could not get the work ready for it.");
      // The build could have written these files.
      const risk = billingRisk(work);
      if (risk) return none(`The build adds a setting that could charge an API account: ${risk}.`);

      const { ticket, messages } = this.context;
      const diff = await this.o.repos.workDiff(built, start, signal);
      const prompt = reviewPrompt({ ticket: ticket?.approved ? ticket : undefined, messages, diff });
      const outcome = await this.#session("review", repo.image, work, model, reviewSchema, prompt, signal);
      if ("failure" in outcome) return none(outcome.failure.summary!, outcome.failure.resumeAt);
      const { answer } = outcome;
      if (answer.outcome === "blocked") return none(answer.summary.trim() || "Claude could not review it.");

      const lines = (list: string[]) => list.map((line) => line.trim()).filter(Boolean).slice(0, MAX_FINDINGS);
      const review: Review = {
        failure: null, model, summary: answer.summary.trim().slice(0, MAX_SUMMARY) || "No remarks.", fixed: lines(answer.fixed), open: lines(answer.open),
      };
      const found = await this.#reviewFixes(repo, work, built, signal);
      this.context.onStep("review", "done");
      if (found.fixes) {
        const message = this.o.redact(commitMessage(answer.commit_title, "Fix what the review found", this.job.issue!));
        return { review, part: { work: found.fixes, message }, check: found.check };
      }
      // Not in the pull request after all, so nothing may say it is fixed.
      const why = found.dropped ? `Its fixes are left out, because ${found.dropped}.` : "";
      return { review: { ...review, summary: [review.summary, why].filter(Boolean).join(" "), fixed: [], open: [...review.fixed, ...review.open] } };
    } catch (error) {
      this.signal.throwIfAborted(); // stopped by the owner
      if (limit.aborted) return none(`It ran past its ${config.job_timeout_minutes}-minute limit.`);
      if (!(error instanceof Ended)) this.o.log(`job ${this.job.id}: review failed: ${(error as Error).message}`);
      return none("Something went wrong on the server. The details are in its log.");
    } finally {
      this.deadline.start();
    }
  }

  /** The commits a review made, if they are safe and the check still passes with them. */
  async #reviewFixes(repo: Repo, work: string, built: Work, signal: AbortSignal): Promise<{ fixes?: Work; check?: Check | undefined; dropped?: string }> {
    const { commits } = await this.#pack(repo.image, work, built.commit, signal);
    if (!commits) return {};
    const fixes = await this.o.repos.unpack(repo.full_name, join(work, BUNDLE), built.commit, built.folder, signal);
    if (fixes.files.length === 0) return {};
    const unsafe = this.#unsafe(fixes);
    if (unsafe) return { dropped: unsafe.code === "FORBIDDEN_PATH" ? "they change .github" : "they contain one of Bellhop's own tokens" };
    if (!repo.check) return { fixes };
    const check = await this.#runCheck("review", repo.image, work, repo.check, signal);
    if (!passed(check)) return { dropped: "the checks fail with them" };
    this.context.onCheck(check);
    return { fixes, check };
  }

  async #pack(image: string, work: string, start: string, signal = this.signal): Promise<{ commits: number; uncommitted: number }> {
    const counts = { commits: 0, uncommitted: 0 };
    const { exitCode, stderr } = await this.o.containers.run({
      name: `bellhop-job-${this.job.id}`,
      image,
      command: ["sh", "-c", PACK, "pack", start, BUNDLE],
      workDir: work,
      env: {},
      stdin: "",
      signal,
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
    const unsafe = this.#unsafe(work);
    if (unsafe) this.#end("blocked", unsafe.code, unsafe.why);
  }

  /** Why some work must never be pushed, if so. */
  #unsafe(work: Work): { code: string; why: string } | undefined {
    const github = work.files.find((file) => /^\.github(\/|$)/i.test(file));
    if (github) return { code: "FORBIDDEN_PATH", why: `Claude changed ${github}. Bellhop never pushes changes to .github, so nothing was pushed.` };
    if (work.hasSecret) return { code: "SECRET_IN_DIFF", why: "Claude's changes contain one of Bellhop's own tokens, so nothing was pushed." };
    return undefined;
  }

  async #check(image: string, work: string, command: string): Promise<Check> {
    this.context.onStep("check", "running");
    const check = await this.#runCheck("check", image, work, command, this.signal);
    this.context.onCheck(check);
    this.context.onStep("check", passed(check) ? "done" : "failed");
    return check;
  }

  /** Runs the repo's own checks on a copy, without any token. */
  async #runCheck(stage: "check" | "review", image: string, work: string, command: string, signal: AbortSignal): Promise<Check> {
    this.log.add(stage, command);
    const copy = join(this.folder, stage);
    await exec("cp", ["-a", work, copy], { signal });
    const began = this.o.now();
    const { exitCode, output } = await this.#shell(image, copy, command, CLEAN, signal);
    this.log.add(stage, exitCode === 0 ? "pass" : `fail, exit code ${exitCode}`);
    return { command, exit_code: exitCode, seconds: Math.round((this.o.now() - began) / 1000), ...output.finish() };
  }

  /** Runs one of the owner's commands from the config, with no token. */
  async #shell(image: string, workDir: string, command: string, before = ":", signal = this.signal): Promise<{ exitCode: number; output: CheckOutput }> {
    const output = new CheckOutput();
    const { exitCode, stderr } = await this.o.containers.run({
      name: `bellhop-job-${this.job.id}`,
      image,
      command: ["sh", "-c", `exec 2>&1\n${before} || exit 1\neval "$1"`, "sh", command],
      workDir,
      env: { CI: "true" },
      stdin: "",
      signal,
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
