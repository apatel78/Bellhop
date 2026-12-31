import type { Config } from "../config/config.js";
import type { Redact } from "../log.js";
import { dayStart } from "../time.js";
import type { Db } from "./db.js";

/** "run" is what the app calls Ask. */
export type Kind = "build" | "run" | "fix" | "plan";
export type Size = "small" | "medium" | "large";
export type FinalState = "pr_open" | "answered" | "planned" | "blocked" | "failed" | "stopped";
export type State = "queued" | "running" | FinalState;

export interface Job {
  id: number;
  /** null for a question about no repo */
  repo: string | null;
  /** null for a question */
  issue: number | null;
  /** The first job of the conversation, for a question */
  ask_id: number | null;
  kind: Kind;
  parent_issue: number | null;
  /** JSON list of issue numbers */
  depends_on: string;
  state: State;
  code: string | null;
  /** What the owner typed for this job */
  notes: string;
  title: string;
  model: string | null;
  size: Size | null;
  branch: string | null;
  pr_url: string | null;
  summary: string | null;
  question: string | null;
  /** JSON list of short answers */
  options: string;
  /** JSON list of issue numbers */
  filed_issues: string;
  /** JSON list of FollowUp */
  follow_ups: string;
  /** JSON of a Review, for a build that got that far */
  review: string | null;
  /** JSON of a JobPlan, for a plan that came to tickets */
  plan: string | null;
  fix_round: number | null;
  turns: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  not_before: string | null;
  /** When a job blocked by the usage limit goes back in the queue. */
  requeue_at: string | null;
  requeued: 0 | 1;
  created_at: string;
  claimed_at: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export type NewJob = Pick<Job, "repo" | "issue" | "kind" | "notes" | "title" | "model"> &
  Partial<Pick<Job, "ask_id" | "parent_issue" | "depends_on" | "size" | "branch" | "pr_url" | "fix_round">>;

/** How a job ended. */
export type JobResult = { state: FinalState; code: string } & Partial<
  Pick<
    Job,
    | "summary"
    | "question"
    | "options"
    | "filed_issues"
    | "follow_ups"
    | "review"
    | "plan"
    | "branch"
    | "pr_url"
    | "turns"
    | "input_tokens"
    | "output_tokens"
  >
> & {
    /** When the plan's limit resets, if the job ran into it. A blocked job starts again then. */
    resumeAt?: string;
  };

/** A problem outside the ticket that Claude noticed. */
export interface FollowUp {
  title: string;
  body: string;
  filed?: boolean;
}

/** A second look at a build, by a Claude that did not make it. */
export interface Review {
  /** Why there was none, or null */
  failure: string | null;
  model: string;
  summary: string;
  fixed: string[];
  open: string[];
}

/** A ticket Claude proposes. Nothing reaches GitHub until the owner files it. */
export interface PlannedIssue {
  key: number;
  title: string;
  body: string;
  size: Size;
  /** Keys of others in the same plan */
  depends_on: number[];
  /** Hidden in the issue, to find it again if GitHub's reply got lost */
  id: string;
  /** Its number, once it is on GitHub */
  issue?: number;
}

export interface JobPlan {
  state: "draft" | "filing" | "filed" | "dropped";
  /** In the order they are filed: each comes after those it depends on */
  issues: PlannedIssue[];
}

/** Where a ticket that others wait for stands. */
export type Dependency = "open" | "done" | "dropped";

export type StepName = "clone" | "branch" | "setup" | "claude" | "check" | "review" | "pr";
export type StepState = "running" | "done" | "failed";

export interface Step {
  job_id: number;
  name: StepName;
  state: StepState;
  started_at: string;
  finished_at: string | null;
}

/** What the repo's own check command said. */
export interface Check {
  command: string;
  exit_code: number;
  seconds: number;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  output_tail: string;
}

export interface Message {
  id: number;
  job_id: number;
  sender: "me" | "bellhop";
  text: string;
  created_at: string;
}

export interface Pause {
  reason: "OWNER" | "CONFIG" | "AUTH_FAILED" | "USAGE_LIMIT" | "LOW_DISK";
  /** AUTH_FAILED only: whose token was refused */
  token?: "GitHub" | "Claude";
  resumeAt?: string;
}

const MIN_FREE_BYTES = 5e9;

export interface QueueOptions {
  db: Db;
  config: Config;
  now: () => number;
  redact: Redact;
  /** Free space for jobs */
  freeBytes?: () => number;
  /** Where another ticket stands, for jobs that wait for it */
  dependency?: (repo: string, issue: number) => Dependency;
  /** Called after anything is queued or changes state. */
  onChange?: () => void;
  /** Called when a running job must be killed. Its state is already "stopped". */
  onStop?: (jobId: number) => void;
  /** Called after a job ends by itself, so not when the owner stops it. */
  onEnded?: (job: Job) => void;
}

/** All job state lives here, with the messages that belong to each job. */
export class Queue {
  readonly #o: QueueOptions;
  readonly #db: Db;

  constructor(options: QueueOptions) {
    this.#o = options;
    this.#db = options.db;
  }

  get(id: number): Job | undefined {
    return this.#db.prepare<[number], Job>("SELECT * FROM jobs WHERE id = ?").get(id);
  }

  /** Every job on a ticket, oldest first. */
  forTicket(repo: string, issue: number): Job[] {
    return this.#db
      .prepare<[string, number], Job>("SELECT * FROM jobs WHERE repo = ? AND issue = ? ORDER BY id")
      .all(repo, issue);
  }

  /** Every job in a conversation of questions, oldest first. */
  forAsk(askId: number): Job[] {
    return this.#db.prepare<[number], Job>("SELECT * FROM jobs WHERE ask_id = ? ORDER BY id").all(askId);
  }

  /** The newest job of each conversation, newest conversation first. */
  lastAsks(limit = 30): Job[] {
    return this.#db
      .prepare<[number], Job>(
        "SELECT * FROM jobs WHERE id IN (SELECT max(id) FROM jobs WHERE ask_id IS NOT NULL GROUP BY ask_id) ORDER BY id DESC LIMIT ?",
      )
      .all(limit);
  }

  /** Every job in the same conversation as this one, oldest first. */
  siblings(job: Job): Job[] {
    if (job.ask_id !== null) return this.forAsk(job.ask_id);
    return job.repo !== null && job.issue !== null ? this.forTicket(job.repo, job.issue) : [job];
  }

  /** What was said on some jobs, oldest first. */
  messages(jobs: Job[]): Message[] {
    return this.#db
      .prepare<[string], Message>("SELECT * FROM messages WHERE job_id IN (SELECT value FROM json_each(?)) ORDER BY id")
      .all(JSON.stringify(jobs.map((job) => job.id)));
  }

  /** The steps each job went through, in order. */
  steps(jobs: Job[]): Step[] {
    return this.#db
      .prepare<[string], Step>("SELECT * FROM stages WHERE job_id IN (SELECT value FROM json_each(?)) ORDER BY rowid")
      .all(JSON.stringify(jobs.map((job) => job.id)));
  }

  /** Whether a running job's build is being reviewed right now. */
  isReviewing(job: Job): boolean {
    const step = this.steps([job]).at(-1);
    return job.state === "running" && step?.name === "review" && step.state === "running";
  }

  step(jobId: number, name: StepName, state: StepState): void {
    if (this.get(jobId)?.state !== "running") return;
    if (state === "running") {
      this.#db
        .prepare("INSERT OR REPLACE INTO stages (job_id, name, state, started_at) VALUES (?, ?, 'running', ?)")
        .run(jobId, name, this.#at());
    } else {
      this.#db
        .prepare("UPDATE stages SET state = ?, finished_at = ? WHERE job_id = ? AND name = ?")
        .run(state, this.#at(), jobId, name);
    }
    this.#o.onChange?.();
  }

  check(jobId: number): Check | undefined {
    return this.#db.prepare<[number], Check>("SELECT * FROM checks WHERE job_id = ?").get(jobId);
  }

  saveCheck(jobId: number, check: Check): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO checks (job_id, command, exit_code, seconds, passed, failed, skipped, output_tail)
         VALUES (@job_id, @command, @exit_code, @seconds, @passed, @failed, @skipped, @output_tail)`,
      )
      .run({ ...check, job_id: jobId, command: this.#o.redact(check.command), output_tail: this.#o.redact(check.output_tail) });
    this.#o.onChange?.();
  }

  /** What the newest check on the same ticket said, if it failed. */
  lastFailure(job: Job): string | undefined {
    const check = this.siblings(job).map((j) => this.check(j.id)).findLast(Boolean);
    return check && check.exit_code !== 0 ? `${check.command} ended with exit code ${check.exit_code}:\n${check.output_tail}` : undefined;
  }

  /** Takes a follow-up to file it. Returns undefined if there is none, or it was filed before. */
  takeFollowUp(jobId: number, index: number): FollowUp | undefined {
    const job = this.get(jobId);
    const all = JSON.parse(job?.follow_ups ?? "[]") as FollowUp[];
    const found = all[index];
    if (!found || found.filed) return undefined;
    all[index] = { ...found, filed: true };
    this.#update(jobId, { follow_ups: JSON.stringify(all) });
    return found;
  }

  plan(jobId: number): JobPlan | undefined {
    const plan = this.get(jobId)?.plan;
    return plan ? (JSON.parse(plan) as JobPlan) : undefined;
  }

  savePlan(jobId: number, plan: JobPlan): void {
    this.#update(jobId, { plan: this.#o.redact(JSON.stringify(plan)) });
    this.#o.onChange?.();
  }

  /** What was agreed for a ticket that was split up, for the builds of its parts. */
  agreedPlan(repo: string, issue: number): string | undefined {
    return this.forTicket(repo, issue).findLast((job) => job.plan && (JSON.parse(job.plan) as JobPlan).state === "filed")?.summary ?? undefined;
  }

  add(job: NewJob): Job {
    const id = this.#db.transaction(() => {
      const all = {
        ask_id: null,
        parent_issue: null,
        depends_on: "[]",
        size: null,
        branch: null,
        pr_url: null,
        fix_round: null,
        ...job,
        notes: this.#o.redact(job.notes),
        title: this.#o.redact(job.title),
        created_at: this.#at(),
      };
      const columns = Object.keys(all);
      const { lastInsertRowid } = this.#db
        .prepare(`INSERT INTO jobs (state, ${columns.join(", ")}) VALUES ('queued', ${columns.map((c) => `@${c}`).join(", ")})`)
        .run(all);
      const id = Number(lastInsertRowid);
      if (job.repo === null || job.issue === null) {
        this.#db.prepare("UPDATE jobs SET ask_id = coalesce(ask_id, id) WHERE id = ?").run(id);
      }
      if (job.notes) this.#say(id, "me", job.notes);
      return id;
    })();
    this.#o.onChange?.();
    return this.get(id)!;
  }

  /** Takes the oldest job that may run now and marks it running. */
  claim(): Job | undefined {
    this.#checkDisk();
    if (this.pause()) return undefined;
    let changed = this.#requeue();
    const refused: Job[] = [];
    const job = this.#db.transaction(() => {
      const queued = this.#db
        .prepare<[string], Job>("SELECT * FROM jobs WHERE state = 'queued' AND (not_before IS NULL OR not_before <= ?) ORDER BY id")
        .all(this.#at());
      for (const next of queued) {
        const dropped = this.#waitsFor(next, "dropped");
        if (dropped.length === 0 && this.#waitsFor(next, "open").length > 0) continue;
        changed = true;
        if (dropped.length > 0) {
          const ended = this.#end(next.id, {
            state: "blocked",
            code: "DEPENDENCY_DROPPED",
            summary: `This waits for #${dropped[0]}, which was closed without being done. Try again builds it anyway.`,
          });
          refused.push(ended);
          continue;
        }
        const at = this.#at();
        if (this.claimedToday() < this.#o.config.max_jobs_per_day) {
          return this.#update(next.id, { state: "running", claimed_at: at, started_at: at, not_before: null });
        }
        if (next.parent_issue !== null) {
          // Queued by Build all: waits for tomorrow instead of being turned away.
          const tomorrow = new Date(dayStart(this.#o.now(), 1)).toISOString();
          this.#update(next.id, { not_before: tomorrow });
        } else {
          const ended = this.#end(next.id, {
            state: "blocked",
            code: "DAILY_CAP",
            summary: `Today's limit of ${this.#o.config.max_jobs_per_day} jobs is used up. It resets at midnight, Chicago time.`,
          });
          refused.push(ended);
        }
      }
      return undefined;
    })();
    if (changed) this.#o.onChange?.();
    for (const job of refused) this.#o.onEnded?.(job);
    return job;
  }

  #waitsFor(job: Job, state: Dependency): number[] {
    const all = JSON.parse(job.depends_on) as number[];
    return all.filter((issue) => (this.#o.dependency?.(job.repo!, issue) ?? "done") === state);
  }

  /** Puts jobs that waited out the usage limit back in the queue. */
  #requeue(): boolean {
    return this.#db.transaction(() => {
      const due = this.#db
        .prepare<[string], Job>("SELECT * FROM jobs WHERE state = 'blocked' AND requeue_at <= ? ORDER BY id")
        .all(this.#at());
      for (const job of due) {
        if (this.siblings(job).at(-1)!.id !== job.id) {
          // Something newer happened there, such as another try.
          this.#update(job.id, { requeue_at: null });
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
    if (low === (this.getService("low_disk") === "1")) return;
    if (low) this.setService("low_disk", "1");
    else this.#clear("low_disk");
    this.#o.onChange?.();
  }

  claimedToday(): number {
    return this.#db
      .prepare<[string], { n: number }>("SELECT count(*) AS n FROM jobs WHERE claimed_at >= ?")
      .get(new Date(dayStart(this.#o.now())).toISOString())!.n;
  }

  count(state: State): number {
    return this.#db.prepare<[string], { n: number }>("SELECT count(*) AS n FROM jobs WHERE state = ?").get(state)!.n;
  }

  /** Records how a job ended. Does nothing if the job was stopped meanwhile. */
  finish(id: number, result: JobResult): void {
    const ended = this.#db.transaction(() => {
      const job = this.get(id);
      if (job?.state !== "running") return undefined;
      const { resumeAt, ...changes } = result;
      this.#end(id, { ...changes, ...(resumeAt && result.state === "blocked" && !job.requeued ? { requeue_at: resumeAt } : {}) });
      if (resumeAt) this.setService("usage_limit_until", resumeAt);
      if (result.code === "AUTH_FAILED") this.setService("refused_token", "Claude");
      const pr = /\/pull\/(\d+)$/.exec(result.pr_url ?? "")?.[1];
      if (pr) {
        // Shown at once. The next look at GitHub brings it up to date.
        this.#db
          .prepare(
            `INSERT INTO pulls (repo, number, issue, branch, url, draft, state) VALUES (?, ?, ?, ?, ?, ?, 'open')
             ON CONFLICT DO UPDATE SET draft = excluded.draft`,
          )
          .run(job.repo, Number(pr), job.issue, result.branch ?? job.branch ?? "", result.pr_url, Number(result.code === "CHECK_FAILED"));
      }
      return this.get(id)!;
    })();
    this.#o.onChange?.();
    if (ended) this.#o.onEnded?.(ended);
  }

  /** Stops a job that is queued, running or waiting to start again. Returns false if it is none of these. */
  stop(id: number): boolean {
    const job = this.get(id);
    if (!job || (job.state !== "queued" && job.state !== "running" && !job.requeue_at)) return false;
    this.#db.transaction(() =>
      this.#end(id, {
        state: "stopped",
        code: "STOPPED",
        summary: job.state === "running" ? "You stopped it while it was running. Nothing was kept." : "You stopped it before it started.",
        requeue_at: null,
      }),
    )();
    if (job.state === "running") this.#o.onStop?.(id);
    this.#o.onChange?.();
    return true;
  }

  /** How many fix rounds have already added to a PR. */
  fixRounds(prUrl: string): number {
    return this.#db
      .prepare<[string], { n: number }>(
        "SELECT count(*) AS n FROM jobs WHERE kind = 'fix' AND pr_url = ? AND state = 'pr_open'",
      )
      .get(prUrl)!.n;
  }

  /** At startup: jobs that were running when Bellhop went down have failed, and refused tokens get a new chance. */
  recover(): void {
    const ended = this.#db.transaction(() => {
      this.#clear("refused_token");
      return this.#db.prepare<[], Job>("SELECT * FROM jobs WHERE state = 'running'").all().map(({ id }) =>
        this.#end(id, {
          state: "failed",
          code: "INTERRUPTED",
          summary: "Bellhop restarted while this job was running. Nothing was rerun.",
        }),
      );
    })();
    for (const job of ended) this.#o.onEnded?.(job);
  }

  /** Why nothing new is being started, if so. The one that needs the owner most comes first. */
  pause(): Pause | undefined {
    const token = this.getService("refused_token") as Pause["token"];
    if (token) return { reason: "AUTH_FAILED", token };
    if (this.#o.config.paused) return { reason: "CONFIG" };
    if (this.getService("paused_by_owner")) return { reason: "OWNER" };
    if (this.getService("low_disk")) return { reason: "LOW_DISK" };
    const resumeAt = this.getService("usage_limit_until");
    return resumeAt && resumeAt > this.#at() ? { reason: "USAGE_LIMIT", resumeAt } : undefined;
  }

  pauseByOwner(): void {
    this.setService("paused_by_owner", "1");
    this.#o.onChange?.();
  }

  /** Ends the owner's own pause, or stops waiting for the usage limit. */
  resume(): void {
    this.#clear("paused_by_owner");
    this.#clear("pause_told"); // the owner knows
    if (this.getService("usage_limit_until")) {
      this.#clear("usage_limit_until");
      this.#db.prepare("UPDATE jobs SET requeue_at = ? WHERE requeue_at IS NOT NULL").run(this.#at());
    }
    this.#o.onChange?.();
  }

  githubRefusedToken(): void {
    this.setService("refused_token", "GitHub");
    this.#o.onChange?.();
  }

  getService(key: string): string | undefined {
    return this.#db.prepare<[string], { value: string }>("SELECT value FROM service WHERE key = ?").get(key)?.value;
  }

  setService(key: string, value: string): void {
    this.#db.prepare("INSERT OR REPLACE INTO service (key, value) VALUES (?, ?)").run(key, value);
  }

  #clear(key: string): void {
    this.#db.prepare("DELETE FROM service WHERE key = ?").run(key);
  }

  #at(): string {
    return new Date(this.#o.now()).toISOString();
  }

  #say(jobId: number, sender: Message["sender"], text: string): void {
    this.#db
      .prepare("INSERT INTO messages (job_id, sender, text, created_at) VALUES (?, ?, ?, ?)")
      .run(jobId, sender, this.#o.redact(text), this.#at());
  }

  /** Ends a job, and says how it went in its conversation. */
  #end(id: number, result: Partial<Job>): Job {
    const { summary, question } = result;
    const changes = { ...result };
    if (summary) changes.summary = this.#o.redact(summary);
    if (question) changes.question = this.#o.redact(question);
    if (result.options) changes.options = this.#o.redact(result.options);
    if (result.follow_ups) changes.follow_ups = this.#o.redact(result.follow_ups);
    if (result.review) changes.review = this.#o.redact(result.review);
    if (result.plan) changes.plan = this.#o.redact(result.plan);
    // Whatever step it was in did not get done.
    this.#db
      .prepare("UPDATE stages SET state = 'failed', finished_at = ? WHERE job_id = ? AND state = 'running'")
      .run(this.#at(), id);
    const text = [summary, question].filter(Boolean).join("\n\n");
    if (text) this.#say(id, "bellhop", text);
    return this.#update(id, { ...changes, finished_at: this.#at() });
  }

  #update(id: number, changes: Partial<Job>): Job {
    const set = Object.keys(changes).map((column) => `${column} = @${column}`);
    this.#db.prepare(`UPDATE jobs SET ${set.join(", ")} WHERE id = @id`).run({ ...changes, id });
    return this.get(id)!;
  }
}
