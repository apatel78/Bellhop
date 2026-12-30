import { createHash } from "node:crypto";
import type { Can, Card, JobView, PullView, Stage } from "../api/types.js";
import type { Config } from "../config/config.js";
import type { Issue, PullRequest, User } from "../github/client.js";
import type { Db } from "../queue/db.js";
import type { FollowUp, Job, Queue, Review, Size } from "../queue/queue.js";
import { applyLabels, READY, SIZES, sizeLabel, type LabelChange } from "./outbox.js";

const MERGED_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;

export interface Ticket {
  repo: string;
  issue: number;
  title: string;
  /** Without Bellhop's hidden markers */
  body: string;
  url: string;
  author: string;
  mine: boolean;
  /** Written by the owner, or allowed by the owner exactly as it is now */
  approved: boolean;
  textHash: string;
  open: boolean;
  ready: boolean;
  size: Size | null;
}

interface TicketRow {
  repo: string;
  issue: number;
  title: string;
  body: string;
  url: string;
  author: string;
  mine: 0 | 1;
  labels: string;
  open: 0 | 1;
}

interface PullRow {
  repo: string;
  number: number;
  issue: number;
  branch: string;
  url: string;
  draft: 0 | 1;
  state: "open" | "merged" | "closed";
  merged_at: string | null;
}

export interface TicketsOptions {
  db: Db;
  config: Config;
  queue: Queue;
  now: () => number;
  onChange: () => void;
}

/** The local copy of GitHub's tickets and pull requests, and the stage each ticket is in. */
export class Tickets {
  readonly #o: TicketsOptions;
  readonly #db: Db;
  readonly #versions = new Map<string, number>();

  constructor(options: TicketsOptions) {
    this.#o = options;
    this.#db = options.db;
  }

  // Writing what GitHub says

  /** Goes up each time Bellhop itself changes a repo's tickets. */
  version(repo: string): number {
    return this.#versions.get(repo) ?? 0;
  }

  /** Takes over GitHub's list of open issues. Tickets that are not on it have been closed. */
  replaceOpen(repo: string, issues: Issue[]): void {
    const changed = this.#db.transaction(() => {
      const found = issues.filter((issue) => !issue.pull_request);
      const saved = found.map((issue) => this.#save(repo, issue)).some(Boolean);
      const closed = this.#db
        .prepare("UPDATE tickets SET open = 0 WHERE repo = ? AND open = 1 AND issue NOT IN (SELECT value FROM json_each(?))")
        .run(repo, JSON.stringify(found.map((issue) => issue.number)));
      return saved || closed.changes > 0;
    })();
    if (changed) this.#o.onChange();
  }

  /** Adds an issue Bellhop has just filed. */
  add(repo: string, issue: Issue): void {
    this.#bump(repo);
    this.#save(repo, issue);
  }

  setLabels(repo: string, issue: number, labels: string[]): void {
    this.#bump(repo);
    this.#db.prepare("UPDATE tickets SET labels = ? WHERE repo = ? AND issue = ?").run(JSON.stringify(labels), repo, issue);
  }

  /** Ignores pull requests that are not Bellhop's. */
  savePull(repo: string, pr: PullRequest): void {
    const issue = Number(/^bellhop\/issue-(\d+)-/.exec(pr.head.ref)?.[1]);
    if (!issue) return;
    const state = pr.merged_at ? "merged" : pr.state === "open" ? "open" : "closed";
    const row = [repo, pr.number, issue, pr.head.ref, pr.html_url, Number(pr.draft ?? false), state, pr.merged_at ?? null];
    const { changes } = this.#db
      .prepare(
        `INSERT INTO pulls (repo, number, issue, branch, url, draft, state, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET branch = excluded.branch, draft = excluded.draft, state = excluded.state,
           merged_at = excluded.merged_at
         WHERE (branch, draft, state) IS NOT (excluded.branch, excluded.draft, excluded.state)`,
      )
      .run(row);
    if (changes > 0) this.#o.onChange();
  }

  openPulls(repo: string): number[] {
    return this.#db
      .prepare<[string], { number: number }>("SELECT number FROM pulls WHERE repo = ? AND state = 'open'")
      .all(repo)
      .map((row) => row.number);
  }

  /**
   * Issues still open after their pull request merged. GitHub closes them only when it merged into the default branch.
   * Each is returned once, so one the owner opens again stays open. Call it right after reading the open issues.
   */
  leftOpenByMerge(repo: string): number[] {
    return this.#db.transaction(() => {
      const found = this.#db
        .prepare<[string], { issue: number }>(
          `SELECT DISTINCT p.issue FROM pulls p JOIN tickets t ON t.repo = p.repo AND t.issue = p.issue
           WHERE p.repo = ? AND p.state = 'merged' AND p.issue_settled = 0 AND t.open = 1`,
        )
        .all(repo);
      this.#db.prepare("UPDATE pulls SET issue_settled = 1 WHERE repo = ? AND state = 'merged'").run(repo);
      return found.map((row) => row.issue);
    })();
  }

  approve(repo: string, issue: number, hash: string): void {
    this.#db.prepare("INSERT OR REPLACE INTO approved_text (repo, issue, hash) VALUES (?, ?, ?)").run(repo, issue, hash);
  }

  // Reading

  get(repo: string, issue: number): Ticket | undefined {
    const row = this.#db
      .prepare<[string, number], TicketRow>("SELECT * FROM tickets WHERE repo = ? AND issue = ?")
      .get(repo, issue);
    return row && this.#o.config.repos.some((r) => r.full_name === repo) ? this.#read(row) : undefined;
  }

  /** The ticket's open pull request, or else its newest one. */
  pull(repo: string, issue: number): PullRow | undefined {
    return this.#db
      .prepare<[string, number], PullRow>(
        "SELECT * FROM pulls WHERE repo = ? AND issue = ? ORDER BY state = 'open' DESC, number DESC LIMIT 1",
      )
      .get(repo, issue);
  }

  /** Every ticket on the board: open ones, ones being worked on, and ones merged in the last week. */
  cards(): Card[] {
    const since = new Date(this.#o.now() - MERGED_SHOWN_MS).toISOString();
    const rows = this.#db
      .prepare<[string], TicketRow>(
        `SELECT * FROM tickets t WHERE open = 1
           OR EXISTS (SELECT 1 FROM pulls p WHERE p.repo = t.repo AND p.issue = t.issue AND p.merged_at > ?)
           OR EXISTS (SELECT 1 FROM jobs j WHERE j.repo = t.repo AND j.issue = t.issue AND j.state IN ('queued','running'))
         ORDER BY repo, issue DESC`,
      )
      .all(since);
    const listed = new Set(this.#o.config.repos.map((r) => r.full_name));
    return rows.filter((row) => listed.has(row.repo)).map((row) => this.card(this.#read(row)));
  }

  card(ticket: Ticket): Card {
    const { repo, issue } = ticket;
    const job = this.#o.queue.forTicket(repo, issue).at(-1);
    const pr = this.pull(repo, issue);
    const stage = this.#stage(ticket, job, pr);
    const needsYou = stage !== "merged" && (stage === "pr" || needsOwner(job));
    return {
      repo,
      issue,
      title: ticket.title,
      url: ticket.url,
      from: ticket.mine ? null : ticket.author,
      size: ticket.size,
      stage,
      needsYou,
      job: job ? jobView(job) : null,
      pr: pr ? pullView(pr) : null,
      can: this.#can(ticket, stage, job, pr),
    };
  }

  #stage(ticket: Ticket, job: Job | undefined, pr: PullRow | undefined): Stage {
    if (job && isActive(job)) return job.kind === "plan" ? "planning" : this.#o.queue.isReviewing(job) ? "reviewing" : "building";
    if (pr?.state === "open") return "pr";
    if (pr?.merged_at && Date.parse(pr.merged_at) > this.#o.now() - MERGED_SHOWN_MS) return "merged";
    return ticket.ready ? "ready" : "planning";
  }

  #can(ticket: Ticket, stage: Stage, job: Job | undefined, pr: PullRow | undefined): Can[] {
    const can: Can[] = ticket.approved ? [] : ["approve"];
    if (job && isActive(job)) return [...can, "stop"];
    if (stage === "merged" || !ticket.open) return can;
    if (stage === "planning") can.push("ready");
    if (stage === "ready") can.push("ready", "unready");
    can.push(stage === "pr" ? "fix" : "build");
    // Another try at a build makes no sense while its pull request is open.
    if (job && !(job.kind === "build" && pr?.state === "open")) can.push(...jobCan(job));
    return can;
  }

  /** Adds an issue, or updates it. Returns whether anything changed. */
  #save(repo: string, issue: Issue): boolean {
    const row = [
      repo,
      issue.number,
      issue.title,
      issue.body ?? "",
      issue.html_url,
      issue.user?.login ?? "ghost",
      Number(this.#isOwner(issue.user)),
      JSON.stringify(issue.labels.map((label) => label.name)),
    ];
    return (
      this.#db
        .prepare(
          `INSERT INTO tickets (repo, issue, title, body, url, author, mine, labels, open) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT DO UPDATE SET title = excluded.title, body = excluded.body, url = excluded.url,
             author = excluded.author, mine = excluded.mine, labels = excluded.labels, open = 1
           WHERE (title, body, author, mine, labels, open)
             IS NOT (excluded.title, excluded.body, excluded.author, excluded.mine, excluded.labels, 1)`,
        )
        .run(row).changes > 0
    );
  }

  #read(row: TicketRow): Ticket {
    const { repo, issue, title, body } = row;
    const pending = this.#db
      .prepare<[string, number], { payload: string }>("SELECT payload FROM outbox WHERE kind = 'labels' AND repo = ? AND issue = ?")
      .get(repo, issue);
    let labels = JSON.parse(row.labels) as string[];
    if (pending) labels = applyLabels(labels, JSON.parse(pending.payload) as LabelChange);
    const has = new Set(labels.map((name) => name.toLowerCase()));

    // Hashes the text with its hidden parts: they could hold instructions too.
    const textHash = createHash("sha256").update(JSON.stringify([title, body])).digest("hex");
    const approved = this.#db
      .prepare<[string, number], { hash: string }>("SELECT hash FROM approved_text WHERE repo = ? AND issue = ?")
      .get(repo, issue);
    return {
      repo,
      issue,
      title,
      body: row.mine ? withoutMarkers(body) : body,
      url: row.url,
      author: row.author,
      mine: row.mine === 1,
      approved: row.mine === 1 || approved?.hash === textHash,
      textHash,
      open: row.open === 1,
      ready: has.has(READY),
      size: SIZES.find((size) => has.has(sizeLabel(size))) ?? null,
    };
  }

  #isOwner(user: User | null): boolean {
    return user?.type === "User" && user.login.toLowerCase() === this.#o.config.owner_login.toLowerCase();
  }

  #bump(repo: string): void {
    this.#versions.set(repo, this.version(repo) + 1);
  }
}

export const isActive = (job: Job): boolean => job.state === "queued" || job.state === "running";

/** Blocked or failed, and not about to start again by itself. */
export const needsOwner = (job: Job | undefined): boolean =>
  job !== undefined && (job.state === "blocked" || job.state === "failed") && !job.requeue_at;

/** What can be done about a job that has ended. */
export function jobCan(job: Job): Can[] {
  if (isActive(job)) return ["stop"];
  if (job.requeue_at) return ["retry", "stop"];
  if (job.code === "CLAUDE_BLOCKED") return ["answer", "retry"];
  return job.state === "blocked" || job.state === "failed" || job.state === "stopped" ? ["retry"] : [];
}

export function jobView(job: Job): JobView {
  const tokens = job.input_tokens === null ? null : job.input_tokens + (job.output_tokens ?? 0);
  return {
    id: job.id,
    kind: job.kind,
    state: job.state,
    code: job.code,
    summary: job.summary,
    question: job.question,
    options: JSON.parse(job.options) as string[],
    model: job.model,
    turns: job.turns,
    tokens,
    createdAt: job.created_at,
    startedAt: job.started_at,
    finishedAt: job.finished_at,
    requeueAt: job.requeue_at,
    followUps: (JSON.parse(job.follow_ups) as FollowUp[]).map(({ title, body, filed }) => ({ title, body, filed: filed ?? false })),
    review: job.review ? (JSON.parse(job.review) as Review) : null,
  };
}

const pullView = (pr: PullRow): PullView => ({ number: pr.number, url: pr.url, draft: pr.draft === 1, state: pr.state });

/** Drops the hidden markers Bellhop puts in issues it files. */
export const withoutMarkers = (body: string): string => body.replace(/<!-- \/?bellhop.*?-->/g, "").trim();
