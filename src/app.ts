import { mkdirSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { Actions } from "./board/actions.js";
import { Board } from "./board/board.js";
import { Outbox } from "./board/outbox.js";
import { Sync } from "./board/sync.js";
import { Tickets } from "./board/tickets.js";
import type { Config } from "./config/config.js";
import type { GitHub } from "./github/client.js";
import type { Log, Redact } from "./log.js";
import { Notifier } from "./notify/notifier.js";
import type { PushSender } from "./notify/push.js";
import { backUpDaily } from "./queue/backup.js";
import { lockFolder, openDatabase, type Db } from "./queue/db.js";
import { Queue, type Job, type JobResult } from "./queue/queue.js";
import { Worker } from "./queue/worker.js";
import type { JobContext } from "./runner/runner.js";
import { localDate } from "./time.js";

/** Actions are remembered this long, in case one arrives twice. */
const ACTIONS_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

export interface AppOptions {
  config: Config;
  github: GitHub;
  /** Holds the database, its lock, logs and backups. */
  dataDir: string;
  /** Does the work of a job. Must stop and reject soon after the signal fires. */
  runJob: (job: Job, signal: AbortSignal, context: JobContext) => Promise<JobResult>;
  redact: Redact;
  log: Log;
  /** Without it, no notifications are sent. */
  push?: PushSender | undefined;
  now?: () => number;
  freeBytes?: () => number;
  /** Runs once a day, starting with the first poll. */
  onNewDay?: (now: number) => Promise<void>;
}

/** The whole service, without its web server: reads GitHub, queues, runs and answers. */
export class App {
  readonly #o: AppOptions;
  readonly #now: () => number;
  readonly #db: Db;
  readonly #unlock: () => void;
  readonly #outbox: Outbox;
  readonly #sync: Sync;
  readonly #notifier: Notifier;
  readonly queue: Queue;
  readonly worker: Worker;
  readonly actions: Actions;
  readonly board: Board;

  constructor(options: AppOptions) {
    const { config, github, dataDir, runJob, redact, log } = options;
    this.#o = options;
    this.#now = options.now ?? Date.now;
    const now = this.#now;

    mkdirSync(dataDir, { recursive: true });
    this.#unlock = lockFolder(dataDir);
    try {
      this.#db = openDatabase(join(dataDir, "bellhop.db"));
    } catch (error) {
      this.#unlock();
      throw error;
    }
    const db = this.#db;

    const changed = () => this.board.changed();
    this.#notifier = new Notifier({ db, push: options.push, log, now });
    this.queue = new Queue({
      db,
      config,
      now,
      redact,
      freeBytes: options.freeBytes ?? (() => freeBytes(dataDir)),
      onChange: () => {
        this.worker.wake();
        changed();
        this.#notifier.watchPause(this.queue);
      },
      onEnded: (job) => this.#notifier.jobEnded(job),
      onStop: (jobId) => this.worker.cancel(jobId),
    });
    this.worker = new Worker({
      queue: this.queue,
      log,
      runJob: (job, signal) =>
        runJob(job, signal, {
          messages: this.queue.messages(this.queue.siblings(job)),
          ticket: job.repo !== null && job.issue !== null ? tickets.get(job.repo, job.issue) : undefined,
          lastFailure: job.kind === "fix" ? this.queue.lastFailure(job) : undefined,
          onStep: (name, state) => this.queue.step(job.id, name, state),
          onCheck: (check) => this.queue.saveCheck(job.id, check),
          onLimit: (limit) => {
            this.queue.setService("claude_limit", JSON.stringify({ ...limit, at: new Date(now()).toISOString() }));
            changed();
          },
        }),
    });

    const tickets = new Tickets({ db, config, queue: this.queue, now, onChange: changed });
    this.#outbox = new Outbox({
      db,
      github,
      redact,
      log,
      now,
      onChange: changed,
      onLabelled: (repo, issue, labels) => tickets.setLabels(repo, issue, labels),
      onFiled: (repo, issue, ticket) => {
        tickets.add(repo, issue);
        if (ticket.then === "build") this.actions.buildFiled(repo, issue.number);
      },
    });
    this.#sync = new Sync({ config, github, tickets, log, now, onAuthError: () => this.queue.githubRefusedToken() });
    this.actions = new Actions({
      db,
      config,
      queue: this.queue,
      tickets,
      outbox: this.#outbox,
      notifier: this.#notifier,
      now,
      onChange: () => {
        changed();
        void this.#outbox.flush();
      },
    });
    this.board = new Board({
      db,
      config,
      queue: this.queue,
      tickets,
      outbox: this.#outbox,
      problems: () => [...this.#sync.problems.values()],
      tokenExpiresAt: () => github.tokenExpiresAt(),
      pushKey: this.#notifier.publicKey,
      logFolder: join(dataDir, "logs"),
      now,
    });
    this.queue.recover();
  }

  /** Runs until aborted. */
  async run(signal: AbortSignal): Promise<void> {
    const stop = new AbortController();
    const either = AbortSignal.any([signal, stop.signal]);
    const parts = [this.#sync.run(either, () => this.#afterPoll()), this.worker.run(either)];
    try {
      await Promise.all(parts);
    } finally {
      // If one part broke, take the other down too, so systemd restarts Bellhop whole.
      stop.abort();
      await Promise.allSettled(parts);
    }
  }

  async pollOnce(): Promise<void> {
    await this.#sync.pollOnce();
    await this.#afterPoll();
  }

  async close(): Promise<void> {
    await this.#outbox.flush();
    this.#db.close();
    this.#unlock();
  }

  async #afterPoll(): Promise<void> {
    this.worker.wake(); // a job's not_before or a pause may have passed
    this.#notifier.watchPause(this.queue);
    await this.#outbox.flush();
    try {
      await backUpDaily(this.#db, join(this.#o.dataDir, "backups"), this.#now());
      const today = localDate(this.#now());
      if (this.queue.getService("last_cleanup") !== today) {
        await this.#o.onNewDay?.(this.#now());
        const old = new Date(this.#now() - ACTIONS_KEPT_MS).toISOString();
        this.#db.prepare("DELETE FROM actions WHERE received_at < ?").run(old);
        this.queue.setService("last_cleanup", today);
      }
    } catch (error) {
      this.#o.log(`backup or cleanup failed, will try again: ${(error as Error).message}`);
    }
  }
}

function freeBytes(folder: string): number {
  const { bavail, bsize } = statfsSync(folder);
  return bavail * bsize;
}
