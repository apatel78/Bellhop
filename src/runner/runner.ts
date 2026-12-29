import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config/config.js";
import type { GitHub } from "../github/client.js";
import type { Log, Redact } from "../log.js";
import type { Job, JobResult } from "../queue/queue.js";
import { answerSchema, claudeCommand, ClaudeStream } from "./claude.js";
import type { Containers } from "./containers.js";
import { JobLog } from "./job-log.js";
import { MAX_ANSWER, runPrompt } from "./prompt.js";

/** The image for jobs that belong to no repo. */
export const DEFAULT_IMAGE = "bellhop-job";

export interface RunnerOptions {
  config: Config;
  github: GitHub;
  containers: Containers;
  dataDir: string;
  claudeToken: string;
  redact: Redact;
  log: Log;
  now?: () => number;
}

/** Does the work of a job in containers. */
export class Runner {
  readonly #o: RunnerOptions;
  readonly #now: () => number;

  constructor(options: RunnerOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  async run(job: Job, stop: AbortSignal): Promise<JobResult> {
    if (job.kind !== "run") {
      // Build steps 4 and 5 bring the others.
      return { state: "blocked", code: "NOT_BUILT_YET", summary: `This version of Bellhop cannot do ${job.kind} jobs yet.` };
    }

    const { config, dataDir } = this.#o;
    const deadline = AbortSignal.timeout(config.job_timeout_minutes * 60_000);
    const folder = join(dataDir, "jobs", String(job.id));
    const log = new JobLog(join(dataDir, "logs"), job.id, this.#o.redact, this.#now);
    log.add("claim", `job ${job.id}`);
    rmSync(folder, { recursive: true, force: true });
    try {
      return await this.#answer(job, folder, log, AbortSignal.any([stop, deadline]));
    } catch (error) {
      if (stop.aborted) {
        log.add("stop", "stopped");
      } else if (deadline.aborted) {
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
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** A run job: a question or task with a written answer. Claude gets an empty folder. */
  async #answer(job: Job, folder: string, log: JobLog, signal: AbortSignal): Promise<JobResult> {
    const { config, github, containers, claudeToken } = this.#o;
    const issue = await github.getIssue(job.repo, job.issue);
    const comments = await github.listIssueComments(job.repo, job.issue);
    const prompt = runPrompt(issue, comments, job.notes, config.owner_login);
    if (!prompt) {
      return {
        state: "blocked",
        code: "NO_INSTRUCTIONS",
        summary: "Someone else opened this issue, so I don't follow its text, and you haven't said what to do.",
      };
    }

    const workDir = join(folder, "work");
    mkdirSync(workDir, { recursive: true });
    const stream = new ClaudeStream((action) => log.add("claude", action));
    const { exitCode, stderr } = await containers.run({
      name: `bellhop-job-${job.id}`,
      image: DEFAULT_IMAGE,
      command: claudeCommand(config.max_turns, answerSchema),
      workDir,
      env: { CLAUDE_CODE_OAUTH_TOKEN: claudeToken },
      stdin: prompt,
      signal,
      onLine: (line) => stream.line(line),
    });

    const outcome = stream.finish(answerSchema, exitCode, this.#now());
    if ("failure" in outcome) {
      log.add("claude", `result: ${outcome.failure.code}`);
      if (stderr.trim()) this.#o.log(`job ${job.id}: claude said: ${stderr.trim()}`);
      return outcome.failure;
    }
    const { answer, turns } = outcome;
    log.add("claude", `result: ${answer.outcome}`);
    if (answer.outcome === "blocked") {
      return {
        state: "blocked",
        code: "CLAUDE_BLOCKED",
        summary: answer.summary,
        question: answer.question || "What should I do differently?",
        options: JSON.stringify(answer.options.slice(0, 2)),
        turns,
      };
    }
    if (!answer.summary.trim()) {
      return { state: "failed", code: "BAD_OUTPUT", summary: "Claude finished, but its answer was empty.", turns };
    }
    return { state: "answered", code: "OK", summary: cut(answer.summary), turns };
  }
}

function cut(text: string): string {
  const note = "\n\n(Cut short: the answer was too long.)";
  return text.length <= MAX_ANSWER ? text : text.slice(0, MAX_ANSWER - note.length) + note;
}
