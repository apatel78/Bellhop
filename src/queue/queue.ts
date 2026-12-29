import type { Config } from "../config/config.js";
import { replyComment, stateComment } from "../report/format.js";
import { dayStart } from "../time.js";
import type { Db } from "./db.js";

export type Kind = "build" | "run" | "fix" | "plan";
export type FinalState = "pr_open" | "answered" | "planned" | "blocked" | "failed" | "stopped";
export type State = "queued" | "running" | FinalState;

export interface Job {
  id: number;
  repo: string;
  issue: number;
  kind: Kind;
  parent_issue: number | null;
  /** JSON list of issue numbers */
  depends_on: string;
  state: State;
  code: string | null;
  trigger_id: string;
  notes: string;
  branch: string | null;
  pr_url: string | null;
  pr_state: "open" | "merged" | "closed" | null;
  summary: string | null;
  question: string | null;
  /** JSON list of short answers */
  options: string;
  /** JSON list of issue numbers */
  filed_issues: string;
  fix_round: number | null;
  turns: number | null;
  title: string;
  command_text: string;
  not_before: string | null;
  created_at: string;
  claimed_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  status_updated_at: string;
  /** When a job blocked by the usage limit goes back in the queue. */
  requeue_at: string | null;
  requeued: 0 | 1;
}

export type NewJob = Pick<Job, "repo" | "issue" | "kind" | "trigger_id" | "notes" | "title" | "command_text"> &
  Partial<Pick<Job, "parent_issue" | "depends_on" | "branch" | "pr_url" | "pr_state" | "fix_round">>;

/** How a job ended. */
export type JobResult = { state: FinalState; code: string } & Partial<
  Pick<Job, "summary" | "question" | "options" | "filed_issues" | "branch" | "pr_url" | "pr_state" | "turns">
> & { /** USAGE_LIMIT only: when the limit resets */ resumeAt?: string };

export interface Check {
  exit_code: number;
}

const REBUILD_TRIGGER = "rebuild:";
const MIN_FREE_BYTES = 5e9;

export interface QueueOptions {
  db: Db;
  config: Config;
  now: () => number;
  /** Free space for jobs */
  freeBytes?: () => number;
  /** Called after anything is queued, changes state or is waiting to be posted. */
  onChange?: () => void;
  /** Called when a running job must be killed. Its state is already "stopped". */
  onStop?: (jobId: number) => void;
}

/** All job state lives here. Every state change also puts its report in the outbox, in the same transaction. */
export class Queue {
  readonly #o: QueueOptions;
  readonly #db: Db;

  constructor(options: QueueOptions) {
    this.#o = options;
    this.#db = options.db;
  }

  /** Runs work as one transaction and records the event as handled with it. */
  handle(eventId: string, work: () => void): void {
    this.#db.transaction(() => {
      const done = this.#db.prepare("INSERT OR IGNORE INTO processed (event_id) VALUES (?)").run(eventId);
      if (done.changes > 0) work();
    })();
    this.#o.onChange?.();
  }

  get(id: number): Job | undefined {
    return this.#db.prepare<[number], Job>("SELECT * FROM jobs WHERE id = ?").get(id);
  }

  /** The newest job on an issue. */
  latest(repo: string, issue: number): Job | undefined {
    return this.#db
      .prepare<[string, number], Job>("SELECT * FROM jobs WHERE repo = ? AND issue = ? ORDER BY id DESC LIMIT 1")
      .get(repo, issue);
  }

  add(job: NewJob): Job {
    const at = this.#at();
    const { lastInsertRowid } = this.#db
      .prepare(
        `INSERT INTO jobs (repo, issue, kind, parent_issue, depends_on, state, trigger_id, notes, branch, pr_url,
           pr_state, fix_round, title, command_text, created_at, status_updated_at)
         VALUES (@repo, @issue, @kind, @parent_issue, @depends_on, 'queued', @trigger_id, @notes, @branch, @pr_url,
           @pr_state, @fix_round, @title, @command_text, @at, @at)`,
      )
      .run({ parent_issue: null, depends_on: "[]", branch: null, pr_url: null, pr_state: null, fix_round: null, ...job, at });
    return this.#report(Number(lastInsertRowid));
  }

  /** Adds a job that is turned away at once, so its reason is reported like any other. */
  addBlocked(job: NewJob, code: string, summary: string): void {
    const at = this.#at();
    const { lastInsertRowid } = this.#db
      .prepare(
        `INSERT INTO jobs (repo, issue, kind, state, code, trigger_id, notes, branch, pr_url, pr_state, fix_round,
           title, command_text, summary, created_at, finished_at, status_updated_at)
         VALUES (@repo, @issue, @kind, 'blocked', @code, @trigger_id, @notes, @branch, @pr_url, @pr_state, @fix_round,
           @title, @command_text, @summary, @at, @at, @at)`,
      )
      .run({ branch: null, pr_url: null, pr_state: null, fix_round: null, ...job, code, summary, at });
    this.#report(Number(lastInsertRowid));
  }

  reply(repo: string, issue: number, text: string): void {
    this.#db.prepare("INSERT INTO outbox (repo, issue, body) VALUES (?, ?, ?)").run(repo, issue, replyComment(text));
  }

  /** Takes the oldest job that may run now and marks it running. */
  claim(): Job | undefined {
    this.#checkDisk();
    if (this.#o.config.paused || this.pause()) return undefined;
    let changed = this.#requeue();
    const job = this.#db.transaction(() => {
      for (;;) {
        const next = this.#db
          .prepare<[string], Job>(
            `SELECT * FROM jobs WHERE state = 'queued' AND (not_before IS NULL OR not_before <= ?)
             ORDER BY id LIMIT 1`,
          )
          .get(this.#at());
        if (!next) return undefined;
        changed = true;
        const at = this.#at();
        if (this.claimedToday() < this.#o.config.max_jobs_per_day) {
          return this.#update(next.id, { state: "running", claimed_at: at, started_at: at, not_before: null });
        }
        if (next.parent_issue !== null) {
          // Queued by go: waits for tomorrow instead of being turned away.
          const tomorrow = new Date(dayStart(this.#o.now(), 1)).toISOString();
          this.#db.prepare("UPDATE jobs SET not_before = ? WHERE id = ?").run(tomorrow, next.id);
        } else {
          this.#update(next.id, {
            state: "blocked",
            code: "DAILY_CAP",
            summary: `Today's limit of ${this.#o.config.max_jobs_per_day} jobs is used up. It resets at midnight, Chicago time.`,
            finished_at: at,
          });
        }
      }
    })();
    if (changed) this.#o.onChange?.();
    return job;
  }

  /** Puts jobs that waited out the usage limit back in the queue. */
  #requeue(): boolean {
    return this.#db.transaction(() => {
      const due = this.#db
        .prepare<[string], Job>("SELECT * FROM jobs WHERE state = 'blocked' AND requeue_at <= ? ORDER BY id")
        .all(this.#at());
      for (const job of due) {
        if (this.latest(job.repo, job.issue)!.id !== job.id) {
          // Something newer happened on this issue, such as a retry.
          this.#db.prepare("UPDATE jobs SET requeue_at = NULL WHERE id = ?").run(job.id);
          continue;
        }
        this.#update(job.id, {
          state: "queued",
          code: null,
          summary: null,
          requeue_at: null,
          requeued: 1,
          finished_at: null,
        });
      }
      return due.length > 0;
    })();
  }

  #checkDisk(): void {
    const low = (this.#o.freeBytes?.() ?? Infinity) < MIN_FREE_BYTES;
    const pause = this.pause();
    if (low && !pause) this.setPause("LOW_DISK");
    if (!low && pause?.reason === "LOW_DISK") this.clearPause();
  }

  claimedToday(): number {
    return this.#db
      .prepare<[string], { n: number }>("SELECT count(*) AS n FROM jobs WHERE claimed_at >= ?")
      .get(new Date(dayStart(this.#o.now())).toISOString())!.n;
  }

  /** Records how a job ended. Does nothing if the job was stopped meanwhile. */
  finish(id: number, result: JobResult): void {
    this.#db.transaction(() => {
      if (this.get(id)?.state !== "running") return;
      const { resumeAt, ...changes } = result;
      const requeue = resumeAt && !this.get(id)!.requeued ? { requeue_at: resumeAt } : {};
      this.#update(id, { ...changes, ...requeue, finished_at: this.#at() });
      if (resumeAt) this.setPause(result.code, resumeAt);
      if (result.code === "AUTH_FAILED") this.setPause("AUTH_FAILED");
    })();
    this.#o.onChange?.();
  }

  /** Stops the active job on an issue, and any active children if it is a plan's parent. */
  stop(repo: string, issue: number): Job[] {
    const active = this.#db
      .prepare<[string, number, number], Job>(
        `SELECT * FROM jobs WHERE repo = ? AND (issue = ? OR parent_issue = ?)
           AND (state IN ('queued','running') OR requeue_at IS NOT NULL)
         ORDER BY id`,
      )
      .all(repo, issue, issue);
    for (const job of active) {
      this.#update(job.id, {
        state: "stopped",
        code: "STOPPED",
        summary: job.state === "running" ? "You stopped it while it was running. Nothing was pushed." : "You stopped it before it started.",
        requeue_at: null,
        finished_at: this.#at(),
      });
      if (job.state === "running") this.#o.onStop?.(job.id);
    }
    return active;
  }

  /** How many fix rounds have already added to a PR. */
  fixRounds(prUrl: string): number {
    return this.#db
      .prepare<[string], { n: number }>(
        "SELECT count(*) AS n FROM jobs WHERE kind = 'fix' AND pr_url = ? AND state = 'pr_open'",
      )
      .get(prUrl)!.n;
  }

  /** At startup: jobs that were running when Bellhop went down have failed, and a bad-token pause gets a new chance. */
  recover(): void {
    this.#db.transaction(() => {
      for (const { id } of this.#db.prepare<[], Job>("SELECT * FROM jobs WHERE state = 'running'").all()) {
        this.#update(id, {
          state: "failed",
          code: "INTERRUPTED",
          summary: "Bellhop restarted while this job was running. Nothing was rerun.",
          finished_at: this.#at(),
        });
      }
      if (this.pause()?.reason === "AUTH_FAILED") this.clearPause();
    })();
  }

  /**
   * For a rebuilt server: an issue still labelled queued or running, with no job in this database,
   * is marked as interrupted. What kind of job it was is lost, so retry asks for the command again.
   */
  addLost(repo: string, issue: number, title: string): void {
    if (this.latest(repo, issue)) return;
    this.#db.transaction(() => {
      const at = this.#at();
      const { lastInsertRowid } = this.#db
        .prepare(
          `INSERT INTO jobs (repo, issue, kind, state, code, trigger_id, title, command_text, summary, created_at,
             finished_at, status_updated_at)
           VALUES (?, ?, ?, 'failed', 'INTERRUPTED', ?, ?, '', ?, ?, ?, ?)`,
        )
        .run(
          repo,
          issue,
          repo === this.#o.config.inbox_repo ? "run" : "build",
          `${REBUILD_TRIGGER}${repo}#${issue}`,
          title,
          "The Bellhop server was rebuilt, and this job was lost with the old one.",
          at,
          at,
          at,
        );
      this.#report(Number(lastInsertRowid));
    })();
  }

  isLost(job: Job): boolean {
    return job.trigger_id.startsWith(REBUILD_TRIGGER);
  }

  /** Why nothing new is being started, if so. */
  pause(): { reason: string; resumeAt: string | undefined } | undefined {
    const reason = this.getService("pause_reason");
    if (!reason) return undefined;
    const resumeAt = this.getService("resume_at");
    if (resumeAt && resumeAt <= this.#at()) {
      this.clearPause();
      return undefined;
    }
    return { reason, resumeAt };
  }

  /** Without resumeAt, the pause lasts until a restart. */
  setPause(reason: string, resumeAt?: string): void {
    this.clearPause();
    this.setService("pause_reason", reason);
    if (resumeAt) this.setService("resume_at", resumeAt);
  }

  clearPause(): void {
    this.#db.prepare("DELETE FROM service WHERE key IN ('pause_reason', 'resume_at')").run();
  }

  getService(key: string): string | undefined {
    return this.#db.prepare<[string], { value: string }>("SELECT value FROM service WHERE key = ?").get(key)?.value;
  }

  setService(key: string, value: string): void {
    this.#db.prepare("INSERT OR REPLACE INTO service (key, value) VALUES (?, ?)").run(key, value);
  }

  check(jobId: number): Check | undefined {
    return this.#db.prepare<[number], Check>("SELECT * FROM checks WHERE job_id = ?").get(jobId);
  }

  #at(): string {
    return new Date(this.#o.now()).toISOString();
  }

  /** Changes a job and reports it. */
  #update(id: number, changes: Partial<Job>): Job {
    const all = { ...changes, status_updated_at: this.#at() };
    const set = Object.keys(all).map((column) => `${column} = @${column}`);
    this.#db.prepare(`UPDATE jobs SET ${set.join(", ")} WHERE id = @id`).run({ ...all, id });
    return this.#report(id);
  }

  #report(id: number): Job {
    const job = this.get(id)!;
    this.#db
      .prepare("INSERT INTO outbox (repo, issue, job_id, state, body) VALUES (?, ?, ?, ?, ?)")
      .run(job.repo, job.issue, id, job.state, stateComment(job, this.check(id)));
    return job;
  }
}
