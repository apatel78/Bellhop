import type { Log } from "../log.js";
import type { Job, JobResult, Queue } from "./queue.js";

/** Does the work of a job. Must stop and reject soon after the signal fires. */
export type RunJob = (job: Job, signal: AbortSignal) => Promise<JobResult>;

/** Runs one job at a time. */
export class Worker {
  readonly #queue: Queue;
  readonly #runJob: RunJob;
  readonly #log: Log;
  #current: { id: number; abort: AbortController } | undefined;
  #wake = () => {};

  constructor(options: { queue: Queue; runJob: RunJob; log: Log }) {
    this.#queue = options.queue;
    this.#runJob = options.runJob;
    this.#log = options.log;
  }

  /** Looks for work now instead of waiting. */
  wake(): void {
    this.#wake();
  }

  /** Kills the job if it is the one running. */
  cancel(jobId: number): void {
    if (this.#current?.id === jobId) this.#current.abort.abort();
  }

  async run(shutdown: AbortSignal): Promise<void> {
    const onShutdown = () => {
      this.#current?.abort.abort();
      this.#wake();
    };
    shutdown.addEventListener("abort", onShutdown);
    try {
      while (!shutdown.aborted) {
        const woken = new Promise<void>((resolve) => (this.#wake = resolve));
        const job = this.#queue.claim();
        if (job) await this.#runOne(job, shutdown);
        else await woken;
      }
    } finally {
      shutdown.removeEventListener("abort", onShutdown);
    }
  }

  async #runOne(job: Job, shutdown: AbortSignal): Promise<void> {
    const abort = new AbortController();
    this.#current = { id: job.id, abort };
    this.#log(`job ${job.id}: running ${job.kind}${job.issue ? ` for ${job.repo}#${job.issue}` : ""}`);
    try {
      const result = await this.#runJob(job, abort.signal);
      this.#queue.finish(job.id, result);
      this.#log(`job ${job.id}: ${this.#queue.get(job.id)!.state}`);
    } catch (error) {
      // On shutdown the job stays "running" in the database, and the next start marks it interrupted.
      if (shutdown.aborted) return;
      if (abort.signal.aborted) {
        this.#log(`job ${job.id}: stopped`);
        return;
      }
      this.#log(`job ${job.id}: failed: ${(error as Error).stack ?? error}`);
      this.#queue.finish(job.id, {
        state: "failed",
        code: "INTERNAL_ERROR",
        summary: "Bellhop itself hit an error. The details are in the server's log.",
      });
    } finally {
      this.#current = undefined;
    }
  }
}
