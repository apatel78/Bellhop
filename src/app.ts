import { mkdirSync, statfsSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config/config.js";
import type { GitHub } from "./github/client.js";
import type { Log, Redact } from "./log.js";
import { Poller } from "./poller/poller.js";
import { backUpDaily } from "./queue/backup.js";
import { Commands } from "./queue/commands.js";
import { lockFolder, openDatabase, type Db } from "./queue/db.js";
import { Queue } from "./queue/queue.js";
import { SqliteStore } from "./queue/sqlite-store.js";
import { Worker, type RunJob } from "./queue/worker.js";
import { ACTIVE_LABELS, Reporter } from "./report/reporter.js";
import { localDate } from "./time.js";

export interface AppOptions {
  config: Config;
  github: GitHub;
  /** Holds the database, its lock and backups. */
  dataDir: string;
  runJob: RunJob;
  redact: Redact;
  log: Log;
  now?: () => number;
  freeBytes?: () => number;
  /** Runs once a day, starting with the first poll. */
  onNewDay?: (now: number) => Promise<void>;
}

/** The whole service: polls, queues, runs and reports. */
export class App {
  readonly #o: AppOptions;
  readonly #now: () => number;
  readonly #db: Db;
  readonly #unlock: () => void;
  readonly #poller: Poller;
  readonly #reporter: Reporter;
  readonly queue: Queue;
  readonly worker: Worker;

  constructor(options: AppOptions) {
    const { config, github, dataDir, runJob, redact, log } = options;
    this.#o = options;
    this.#now = options.now ?? Date.now;

    mkdirSync(dataDir, { recursive: true });
    this.#unlock = lockFolder(dataDir);
    try {
      this.#db = openDatabase(join(dataDir, "bellhop.db"));
    } catch (error) {
      this.#unlock();
      throw error;
    }

    this.queue = new Queue({
      db: this.#db,
      config,
      now: this.#now,
      freeBytes: options.freeBytes ?? (() => freeBytes(dataDir)),
      onChange: () => {
        this.worker.wake();
        void this.#reporter.flush();
      },
      onStop: (jobId) => this.worker.cancel(jobId),
    });
    this.worker = new Worker({ queue: this.queue, runJob, log });
    this.#reporter = new Reporter({ db: this.#db, github, queue: this.queue, redact, log });
    const commands = new Commands({ config, github, queue: this.queue });
    this.#poller = new Poller({
      config,
      github,
      store: new SqliteStore(this.#db),
      log,
      now: this.#now,
      onTrigger: (trigger) => commands.handle(trigger),
      onNewRepo: (repo) => this.#findLostJobs(repo),
      onAuthError: () => this.queue.setPause("AUTH_FAILED"),
    });
    this.queue.recover();
  }

  /** Runs until aborted. */
  async run(signal: AbortSignal): Promise<void> {
    const stop = new AbortController();
    const either = AbortSignal.any([signal, stop.signal]);
    const parts = [this.#poller.run(either, () => this.#afterPoll()), this.worker.run(either)];
    try {
      await Promise.all(parts);
    } finally {
      // If one part broke, take the other down too, so systemd restarts Bellhop whole.
      stop.abort();
      await Promise.allSettled(parts);
    }
  }

  async pollOnce(): Promise<void> {
    await this.#poller.pollOnce();
    await this.#afterPoll();
  }

  async close(): Promise<void> {
    await this.#reporter.flush();
    this.#db.close();
    this.#unlock();
  }

  async #afterPoll(): Promise<void> {
    this.queue.setService("last_poll_at", new Date(this.#now()).toISOString());
    this.worker.wake(); // a job's not_before or a pause may have passed
    await this.#reporter.flush();
    try {
      await backUpDaily(this.#db, join(this.#o.dataDir, "backups"), this.#now());
      const today = localDate(this.#now());
      if (this.queue.getService("last_cleanup") !== today) {
        await this.#o.onNewDay?.(this.#now());
        this.queue.setService("last_cleanup", today);
      }
    } catch (error) {
      this.#o.log(`backup or cleanup failed, will try again: ${(error as Error).message}`);
    }
  }

  /** A repo with no cursor is new, or this server was rebuilt and lost its database. */
  async #findLostJobs(repo: string): Promise<void> {
    for (const label of ACTIVE_LABELS) {
      for (const issue of await this.#o.github.listLabelledIssues(repo, label)) {
        if (!issue.pull_request) this.queue.addLost(repo, issue.number, issue.title);
      }
    }
  }
}

function freeBytes(folder: string): number {
  const { bavail, bsize } = statfsSync(folder);
  return bavail * bsize;
}
