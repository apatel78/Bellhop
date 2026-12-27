import type { Config } from "../config/config.js";
import {
  AuthError,
  NotFoundError,
  RateLimitError,
  type Comment,
  type GitHub,
  type PullRequest,
  type User,
} from "../github/client.js";
import type { Log } from "../log.js";
import { BELLHOP_MARKER, parseCommand, type Verb } from "./command.js";
import type { Store } from "./store.js";

export const TRIGGER_LABEL = "bellhop";
const BRANCH_PREFIX = "bellhop/";
const MISSING_REPO_WAIT_MS = 60 * 60 * 1000;

export type ReplyReason = "usage" | "fix-needs-notes" | "pr-not-open";

/** What a comment or label asks for, once it has passed every check. */
export type Trigger = { id: string; repo: string; issue: number } & (
  | { type: "command"; verb: Verb; notes: string; pr?: PullRequest }
  | { type: "reply"; reason: ReplyReason }
);

export interface PollerOptions {
  config: Config;
  github: GitHub;
  store: Store;
  log: Log;
  onTrigger: (trigger: Trigger) => void | Promise<void>;
  /** Called before a repo is polled for the very first time. */
  onNewRepo?: (repo: string) => Promise<void>;
  onAuthError?: () => void;
  now?: () => number;
}

export class Poller {
  readonly #o: PollerOptions;
  readonly #now: () => number;
  readonly #retryRepoAt = new Map<string, number>();

  constructor(options: PollerOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  /** Polls until aborted. */
  async run(signal: AbortSignal, afterPoll?: () => Promise<void>): Promise<void> {
    while (!signal.aborted) {
      let wait = this.#o.config.poll_seconds * 1000;
      try {
        await this.pollOnce();
        await afterPoll?.();
      } catch (error) {
        if (error instanceof AuthError) {
          this.#o.onAuthError?.();
          this.#o.log(`${error.message}. Polling is paused. Renew GITHUB_TOKEN, then restart Bellhop.`);
          await sleepUntilAborted(signal);
          return;
        }
        if (!(error instanceof RateLimitError)) throw error;
        wait = Math.max(wait, error.retryAt - this.#now());
        this.#o.log(`${error.message}. Trying again in ${Math.ceil(wait / 1000)}s.`);
      }
      await sleep(wait, signal);
    }
  }

  /** Checks every watched repo once. One repo failing does not stop the others. */
  async pollOnce(): Promise<void> {
    const { config, log } = this.#o;
    for (const repo of [...config.repos.map((r) => r.full_name), config.inbox_repo]) {
      if (this.#now() < (this.#retryRepoAt.get(repo) ?? 0)) continue;
      try {
        await this.#pollRepo(repo);
      } catch (error) {
        if (error instanceof AuthError || error instanceof RateLimitError) throw error;
        if (error instanceof NotFoundError) {
          this.#retryRepoAt.set(repo, this.#now() + MISSING_REPO_WAIT_MS);
          log(`${repo}: ${error.message}. Skipping this repo for an hour.`);
        } else {
          log(`${repo}: poll failed, will try again: ${(error as Error).message}`);
        }
      }
    }
  }

  async #pollRepo(repo: string): Promise<void> {
    const { github, store } = this.#o;
    let cursor = store.getCursor(repo);
    if (!cursor) {
      await this.#o.onNewRepo?.(repo);
      // GitHub's times have no milliseconds.
      const start = new Date(Math.floor(this.#now() / 1000) * 1000).toISOString().replace(".000Z", "Z");
      cursor = { since: start, firstStartedAt: start };
      store.setCursor(repo, cursor);
    }

    let since = cursor.since;
    for (const comment of await github.listComments(repo, cursor.since)) {
      const id = `comment:${comment.id}`;
      if (!store.isProcessed(id)) {
        await this.#finish(id, await this.#readComment(id, repo, comment, cursor.firstStartedAt));
      }
      if (comment.updated_at > since) since = comment.updated_at;
    }
    // Only reached if every comment was handled, so a failure is retried on the next poll.
    if (since !== cursor.since) store.setCursor(repo, { ...cursor, since });

    for (const issue of await github.listLabelledIssues(repo, TRIGGER_LABEL)) {
      if (issue.pull_request) continue;
      const events = await github.listIssueEvents(repo, issue.number);
      const added = events.findLast((e) => e.event === "labeled" && e.label?.name.toLowerCase() === TRIGGER_LABEL);
      if (!added) continue;
      const id = `label:${added.id}`;
      if (store.isProcessed(id)) continue;
      const accepted = this.#isOwner(added.actor) && added.created_at >= cursor.firstStartedAt;
      await this.#finish(
        id,
        accepted
          ? { id, repo, issue: issue.number, type: "command", verb: this.#isInbox(repo) ? "run" : "build", notes: "" }
          : undefined,
      );
    }
  }

  async #finish(id: string, trigger: Trigger | undefined): Promise<void> {
    if (trigger) await this.#o.onTrigger(trigger);
    this.#o.store.markProcessed(id);
  }

  /** Returns undefined for anything Bellhop should ignore without a word. */
  async #readComment(
    id: string,
    repo: string,
    comment: Comment,
    firstStartedAt: string,
  ): Promise<Trigger | undefined> {
    const body = comment.body ?? "";
    const command = parseCommand(body);
    if (
      !command ||
      !this.#isOwner(comment.user) ||
      body.includes(BELLHOP_MARKER) ||
      comment.updated_at !== comment.created_at ||
      comment.created_at < firstStartedAt
    ) {
      return undefined;
    }

    const issue = Number(comment.issue_url.split("/").at(-1));
    const { verb, notes } = command;
    const reply = (reason: ReplyReason): Trigger => ({ id, repo, issue, type: "reply", reason });

    if (!/\/pull\/\d+/.test(comment.html_url)) {
      const allowed: Verb[] = this.#isInbox(repo)
        ? ["run", "plan", "retry", "stop", "status"]
        : ["build", "plan", "go", "retry", "stop", "status"];
      return verb && allowed.includes(verb) ? { id, repo, issue, type: "command", verb, notes } : reply("usage");
    }

    const pr = await this.#o.github.getPullRequest(repo, issue);
    if (pr.head.repo?.full_name.toLowerCase() !== repo.toLowerCase()) return undefined; // from a fork
    if (verb !== "fix" || this.#isInbox(repo) || !pr.head.ref.startsWith(BRANCH_PREFIX)) return reply("usage");
    if (pr.state !== "open") return reply("pr-not-open");
    if (!notes) return reply("fix-needs-notes");
    return { id, repo, issue, type: "command", verb, notes, pr };
  }

  #isOwner(user: User | null): boolean {
    return user?.type === "User" && user.login.toLowerCase() === this.#o.config.owner_login.toLowerCase();
  }

  #isInbox(repo: string): boolean {
    return repo === this.#o.config.inbox_repo;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** Stays up, so systemd does not restart Bellhop in a loop with the same bad token. */
async function sleepUntilAborted(signal: AbortSignal): Promise<void> {
  while (!signal.aborted) await sleep(60 * 60 * 1000, signal);
}
