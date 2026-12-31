import type { Config } from "../config/config.js";
import { AuthError, GoneError, NotFoundError, RateLimitError, type GitHub } from "../github/client.js";
import type { Log } from "../log.js";
import type { Tickets } from "./tickets.js";

const MISSING_REPO_WAIT_MS = 60 * 60 * 1000;

export interface SyncOptions {
  config: Config;
  github: GitHub;
  tickets: Tickets;
  log: Log;
  onAuthError: () => void;
  now: () => number;
}

/** Keeps the local copy of tickets and pull requests up to date with GitHub. */
export class Sync {
  readonly #o: SyncOptions;
  readonly #retryRepoAt = new Map<string, number>();
  /** What is wrong with a repo, by name. Shown on the board. */
  readonly problems = new Map<string, string>();

  constructor(options: SyncOptions) {
    this.#o = options;
  }

  /** Polls until aborted. */
  async run(signal: AbortSignal, afterPoll?: () => Promise<void>): Promise<void> {
    while (!signal.aborted) {
      let wait = this.#o.config.poll_seconds * 1000;
      try {
        await this.pollOnce();
      } catch (error) {
        if (error instanceof AuthError) {
          this.#o.onAuthError();
          this.#o.log(`${error.message}. Polling is paused. Renew GITHUB_TOKEN, then restart Bellhop.`);
          await sleepUntilAborted(signal);
          return;
        }
        if (!(error instanceof RateLimitError)) throw error;
        wait = Math.max(wait, error.retryAt - this.#o.now());
        this.#o.log(`${error.message}. Trying again in ${Math.ceil(wait / 1000)}s.`);
      }
      await afterPoll?.();
      await sleep(wait, signal);
    }
  }

  /** Reads every listed repo once. One repo failing does not stop the others. */
  async pollOnce(): Promise<void> {
    const { config, log, now } = this.#o;
    for (const { full_name: repo } of config.repos) {
      if (now() < (this.#retryRepoAt.get(repo) ?? 0)) continue;
      try {
        await this.#pollRepo(repo);
        this.problems.delete(repo);
      } catch (error) {
        if (error instanceof AuthError || error instanceof RateLimitError) throw error;
        if (error instanceof NotFoundError) {
          this.#retryRepoAt.set(repo, now() + MISSING_REPO_WAIT_MS);
          this.problems.set(repo, `GitHub has no ${repo}, or the token cannot see it.`);
          log(`${repo}: ${error.message}. Skipping this repo for an hour.`);
        } else {
          this.problems.set(repo, `${repo} could not be read from GitHub just now.`);
          log(`${repo}: poll failed, will try again: ${(error as Error).message}`);
        }
      }
    }
  }

  async #pollRepo(repo: string): Promise<void> {
    const { github, tickets } = this.#o;
    // If Bellhop itself changes something while the list is being read, the list may be the older one.
    let version: number;
    do {
      version = tickets.version(repo);
      const issues = await github.listOpenIssues(repo);
      if (tickets.version(repo) === version) tickets.replaceOpen(repo, issues);
    } while (tickets.version(repo) !== version);

    for (const issue of tickets.leftOpenByMerge(repo)) {
      try {
        await github.closeIssue(repo, issue);
      } catch (error) {
        if (error instanceof AuthError || error instanceof RateLimitError) throw error;
        this.#o.log(`${repo}#${issue}: could not close it after its merge: ${(error as Error).message}`);
      }
    }

    for (const number of tickets.unsettled(repo)) {
      try {
        tickets.settle(repo, number, await github.getIssue(repo, number));
      } catch (error) {
        if (!(error instanceof NotFoundError || error instanceof GoneError)) throw error;
        tickets.settle(repo, number, undefined);
      }
    }

    const open = (await github.listOpenPullRequests(repo)).filter(
      (pr) => pr.head.repo?.full_name.toLowerCase() === repo.toLowerCase(), // not from a fork
    );
    for (const pr of open) tickets.savePull(repo, pr);
    for (const number of tickets.openPulls(repo)) {
      if (open.some((pr) => pr.number === number)) continue;
      try {
        tickets.savePull(repo, await github.getPullRequest(repo, number));
      } catch (error) {
        // One pull request that cannot be read says nothing about the rest of the repo.
        if (!(error instanceof NotFoundError)) throw error;
      }
    }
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

/** Stays up, so the app can say what is wrong and systemd does not restart Bellhop in a loop. */
async function sleepUntilAborted(signal: AbortSignal): Promise<void> {
  while (!signal.aborted) await sleep(60 * 60 * 1000, signal);
}
