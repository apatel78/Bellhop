import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config/config.js";
import type { Log, Redact } from "../log.js";
import type { GitHub } from "../github/client.js";
import type { Check, Job, JobResult, Message, StepName, StepState } from "../queue/queue.js";
import { Builder } from "./build.js";
import { answerSchema, claudeCommand, ClaudeStream, type PlanLimit } from "./claude.js";
import type { Containers } from "./containers.js";
import { Deadline } from "./deadline.js";
import { JobLog } from "./job-log.js";
import { askPrompt, MAX_ANSWER } from "./prompt.js";
import { billingRisk, type Repos } from "./repos.js";

/** The image for jobs that belong to no repo. */
export const DEFAULT_IMAGE = "bellhop-job";

export interface RunnerOptions {
  config: Config;
  containers: Containers;
  repos: Repos;
  github: GitHub;
  dataDir: string;
  claudeToken: string;
  redact: Redact;
  log: Log;
  now?: () => number;
}

/** What a job needs to know from the rest of Bellhop. */
export interface JobContext {
  /** Everything said in the job's conversation, oldest first */
  messages: Message[];
  /** The ticket as it is now, for a job that belongs to one */
  ticket?: { title: string; body: string; approved: boolean } | undefined;
  /** For a fix: what the last check said, if it failed */
  lastFailure?: string | undefined;
  onLimit: (limit: PlanLimit) => void;
  onStep: (name: StepName, state: StepState) => void;
  onCheck: (check: Check) => void;
}

/** Does the work of a job in containers. */
export class Runner {
  readonly #o: RunnerOptions;
  readonly #now: () => number;
  readonly #builder: Builder;

  constructor(options: RunnerOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#builder = new Builder({ ...options, now: this.#now });
  }

  async run(job: Job, stop: AbortSignal, context: JobContext): Promise<JobResult> {
    if (job.kind === "plan") {
      // Build step 7 brings these.
      return { state: "blocked", code: "NOT_BUILT_YET", summary: "This version of Bellhop cannot plan yet." };
    }

    const { config, dataDir } = this.#o;
    const deadline = new Deadline(config.job_timeout_minutes * 60_000);
    const folder = join(dataDir, "jobs", String(job.id));
    const log = new JobLog(join(dataDir, "logs"), job.id, this.#o.redact, this.#now);
    log.add("claim", `job ${job.id}`);
    rmSync(folder, { recursive: true, force: true });
    try {
      const signal = AbortSignal.any([stop, deadline.signal]);
      return job.kind === "run"
        ? await this.#answer(job, folder, log, context, signal)
        : await this.#builder.run(job, folder, log, context, signal, deadline);
    } catch (error) {
      if (stop.aborted) {
        log.add("stop", "stopped");
      } else if (deadline.signal.aborted) {
        log.add("stop", "out of time");
        return {
          state: "failed",
          code: "TIMEOUT",
          summary: `The job ran past its ${config.job_timeout_minutes}-minute limit. Nothing was pushed.`,
        };
      } else {
        log.add("stop", "Bellhop hit an error");
      }
      throw error;
    } finally {
      deadline.hold();
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** A question with a written answer. Claude gets a copy of the repo to read, or an empty folder. */
  async #answer(job: Job, folder: string, log: JobLog, context: JobContext, signal: AbortSignal): Promise<JobResult> {
    const { config, containers, repos, claudeToken } = this.#o;
    const repo = config.repos.find((r) => r.full_name === job.repo);
    const workDir = join(folder, "work");
    mkdirSync(repo ? folder : workDir, { recursive: true });
    if (repo) {
      try {
        await repos.clone(repo.full_name, repo.base, workDir, signal);
      } catch (error) {
        signal.throwIfAborted();
        log.add("clone", "failed");
        this.#o.log(`job ${job.id}: clone failed: ${(error as Error).message}`);
        return {
          state: "failed",
          code: "CLONE_FAILED",
          summary: `I could not copy the ${repo.base} branch of ${repo.full_name} from GitHub. The details are in the server's log.`,
        };
      }
      log.add("clone", "ok");
      const risk = billingRisk(workDir);
      if (risk) {
        return {
          state: "blocked",
          code: "BILLING_RISK",
          summary: `I did not start Claude, because this repo has a setting that could charge an API account: ${risk}.`,
        };
      }
    }

    const stream = new ClaudeStream((action) => log.add("claude", action), context.onLimit);
    const { exitCode, stderr } = await containers.run({
      name: `bellhop-job-${job.id}`,
      image: repo?.image ?? DEFAULT_IMAGE,
      command: claudeCommand(job.model ?? config.models.ask, config.max_turns, answerSchema),
      workDir,
      env: { CLAUDE_CODE_OAUTH_TOKEN: claudeToken },
      stdin: askPrompt(context.messages, job.repo),
      signal,
      onLine: (line) => stream.line(line),
    });

    const outcome = stream.finish(answerSchema, exitCode, this.#now());
    if ("failure" in outcome) {
      log.add("claude", `result: ${outcome.failure.code}`);
      if (stderr.trim()) this.#o.log(`job ${job.id}: claude said: ${stderr.trim()}`);
      return outcome.failure;
    }
    const { answer, used } = outcome;
    log.add("claude", `result: ${answer.outcome}`);
    if (answer.outcome === "blocked") {
      return {
        state: "blocked",
        code: "CLAUDE_BLOCKED",
        summary: answer.summary,
        question: answer.question || "What should I do differently?",
        options: JSON.stringify(answer.options.slice(0, 2)),
        ...used,
      };
    }
    if (!answer.summary.trim()) {
      return { state: "failed", code: "BAD_OUTPUT", summary: "Claude finished, but its answer was empty.", ...used };
    }
    return { state: "answered", code: "OK", summary: cut(answer.summary), ...used };
  }
}

function cut(text: string): string {
  const note = "\n\n(Cut short: the answer was too long.)";
  return text.length <= MAX_ANSWER ? text : text.slice(0, MAX_ANSWER - note.length) + note;
}
