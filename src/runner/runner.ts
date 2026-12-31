import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config/config.js";
import type { Log, Redact } from "../log.js";
import type { GitHub } from "../github/client.js";
import type { Check, Job, JobResult, Message, StepName, StepState } from "../queue/queue.js";
import { Builder } from "./build.js";
import type { z } from "zod";
import { draftPlan, MAX_PLANNED, planSchema } from "../board/plan.js";
import { answerSchema, claudeCommand, ClaudeStream, type PlanLimit } from "./claude.js";
import type { Containers } from "./containers.js";
import { Deadline } from "./deadline.js";
import { JobLog } from "./job-log.js";
import { askPrompt, MAX_ANSWER, ticketsPrompt } from "./prompt.js";
import { billingRisk, type Repos } from "./repos.js";

/** The image for jobs that belong to no repo. */
export const DEFAULT_IMAGE = "bellhop-job";

export interface RunnerOptions {
  config: Config;
  containers: Containers;
  repos: Repos;
  github: GitHub;
  dataDir: string;
  /** Where plain copies of the logs go, for Orca */
  shownLogs?: string | undefined;
  claudeToken: string;
  redact: Redact;
  log: Log;
  now?: () => number;
}

type Used = Pick<JobResult, "turns" | "input_tokens" | "output_tokens">;

/** What a job needs to know from the rest of Bellhop. */
export interface JobContext {
  /** Everything said in the job's conversation, oldest first */
  messages: Message[];
  /** The ticket as it is now, for a job that belongs to one */
  ticket?: { title: string; body: string; approved: boolean } | undefined;
  /** For a plan: what was said in the planning chat */
  talk?: { from: string; text: string }[] | undefined;
  /** For a part of a bigger ticket: what was agreed about the whole */
  plan?: string | undefined;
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
    const { config, dataDir, shownLogs } = this.#o;
    const deadline = new Deadline(config.job_timeout_minutes * 60_000);
    const folder = join(dataDir, "jobs", String(job.id));
    const log = new JobLog(join(dataDir, "logs"), job.id, this.#o.redact, this.#now, shownLogs);
    log.add("claim", `job ${job.id}`);
    rmSync(folder, { recursive: true, force: true });
    try {
      const signal = AbortSignal.any([stop, deadline.signal]);
      if (job.kind === "run") return await this.#answer(job, folder, log, context, signal);
      if (job.kind === "plan") return await this.#plan(job, folder, log, context, signal);
      return await this.#builder.run(job, folder, log, context, signal, deadline);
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
      log.end();
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** A question with a written answer. */
  async #answer(job: Job, folder: string, log: JobLog, context: JobContext, signal: AbortSignal): Promise<JobResult> {
    const model = job.model ?? this.#o.config.models.ask;
    const outcome = await this.#read(job, folder, log, context, signal, { model, schema: answerSchema, prompt: askPrompt(context.messages, job.repo) });
    if ("ended" in outcome) return outcome.ended;
    const { answer, used } = outcome;
    if (answer.outcome === "blocked") return { ...asks(answer), options: JSON.stringify(answer.options.slice(0, 2)), ...used };
    if (!answer.summary.trim()) {
      return { state: "failed", code: "BAD_OUTPUT", summary: "Claude finished, but its answer was empty.", ...used };
    }
    return { state: "answered", code: "OK", summary: cut(answer.summary), ...used };
  }

  /** Turns a planning chat into tickets for the owner to look at. */
  async #plan(job: Job, folder: string, log: JobLog, context: JobContext, signal: AbortSignal): Promise<JobResult> {
    const { ticket, talk = [], messages } = context;
    const prompt = ticketsPrompt({ ticket: ticket?.approved ? ticket : undefined, talk, messages });
    const outcome = await this.#read(job, folder, log, context, signal, { model: job.model ?? this.#o.config.models.plan, schema: planSchema, prompt });
    if ("ended" in outcome) return outcome.ended;
    const { answer, used } = outcome;
    if (answer.outcome === "blocked") return { ...asks(answer), ...used };
    if (answer.issues.length > MAX_PLANNED) {
      return {
        state: "blocked",
        code: "PLAN_TOO_BIG",
        summary: `This came to ${answer.issues.length} tickets, and ${MAX_PLANNED} is the most for one plan. Agree on a smaller first part in the chat, then make tickets again.`,
        ...used,
      };
    }
    const plan = draftPlan(answer.issues);
    if (!plan) return { state: "failed", code: "BAD_OUTPUT", summary: "Claude finished, but its tickets did not fit together.", ...used };
    log.add("claude", `${plan.issues.length} ${plan.issues.length === 1 ? "ticket" : "tickets"}`);
    return { state: "planned", code: "OK", summary: cut(answer.summary), plan: JSON.stringify(plan), ...used };
  }

  /** Runs Claude with a copy of the repo to read, or an empty folder, and keeps only what it says. */
  async #read<T extends { outcome: string }>(
    job: Job,
    folder: string,
    log: JobLog,
    context: JobContext,
    signal: AbortSignal,
    { model, schema, prompt }: { model: string; schema: z.ZodType<T>; prompt: string },
  ): Promise<{ answer: T; used: Used } | { ended: JobResult }> {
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
        const summary = `I could not copy the ${repo.base} branch of ${repo.full_name} from GitHub. The details are in the server's log.`;
        return { ended: { state: "failed", code: "CLONE_FAILED", summary } };
      }
      log.add("clone", "ok");
      const risk = billingRisk(workDir);
      if (risk) {
        const summary = `I did not start Claude, because this repo has a setting that could charge an API account: ${risk}.`;
        return { ended: { state: "blocked", code: "BILLING_RISK", summary } };
      }
    }

    const stream = new ClaudeStream((action) => log.add("claude", action), context.onLimit);
    const { exitCode, stderr } = await containers.run({
      name: `bellhop-job-${job.id}`,
      image: repo?.image ?? DEFAULT_IMAGE,
      command: claudeCommand(model, config.max_turns, schema),
      workDir,
      env: { CLAUDE_CODE_OAUTH_TOKEN: claudeToken },
      stdin: prompt,
      signal,
      onLine: (line) => stream.line(line),
    });

    const outcome = stream.finish(schema, exitCode, this.#now());
    if ("failure" in outcome) {
      log.add("claude", `result: ${outcome.failure.code}`);
      if (stderr.trim()) this.#o.log(`job ${job.id}: claude said: ${stderr.trim()}`);
      return { ended: outcome.failure };
    }
    log.add("claude", `result: ${outcome.answer.outcome}`);
    return outcome;
  }
}

/** Claude needs an answer first. */
const asks = ({ summary, question }: { summary: string; question: string }) =>
  ({ state: "blocked", code: "CLAUDE_BLOCKED", summary, question: question || "What should I do differently?" }) as const;

function cut(text: string): string {
  const note = "\n\n(Cut short: the answer was too long.)";
  return text.length <= MAX_ANSWER ? text : text.slice(0, MAX_ANSWER - note.length) + note;
}
