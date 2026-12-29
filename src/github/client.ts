import { Octokit } from "@octokit/rest";

export interface User {
  login: string;
  type: string;
}

export interface Comment {
  id: number;
  body?: string;
  user: User | null;
  html_url: string;
  issue_url: string;
  created_at: string;
  updated_at: string;
}

export interface Issue {
  number: number;
  title: string;
  body: string | null;
  user: User | null;
  labels: { name: string }[];
  pull_request?: unknown;
}

export interface IssueEvent {
  id: number;
  event: string;
  actor: User | null;
  created_at: string;
  label?: { name: string };
}

export interface PullRequest {
  number: number;
  state: string;
  html_url: string;
  head: { ref: string; repo: { full_name: string } | null };
}

export interface GitHub {
  listComments(repo: string, since: string): Promise<Comment[]>;
  /** All comments on one issue, oldest first. */
  listIssueComments(repo: string, issue: number): Promise<Comment[]>;
  listLabelledIssues(repo: string, label: string): Promise<Issue[]>;
  listIssueEvents(repo: string, issue: number): Promise<IssueEvent[]>;
  getPullRequest(repo: string, number: number): Promise<PullRequest>;
  listOpenPullRequests(repo: string): Promise<PullRequest[]>;
  getIssue(repo: string, issue: number): Promise<Issue>;
  updateIssueBody(repo: string, issue: number, body: string): Promise<void>;
  createComment(repo: string, issue: number, body: string): Promise<void>;
  /** Does nothing if the label exists. */
  createLabel(repo: string, name: string, color: string): Promise<void>;
  addLabel(repo: string, issue: number, name: string): Promise<void>;
  removeLabel(repo: string, issue: number, name: string): Promise<void>;
}

export class AuthError extends Error {}
export class NotFoundError extends Error {}
/** The issue was deleted. */
export class GoneError extends Error {}
export class RateLimitError extends Error {
  constructor(readonly retryAt: number) {
    super("GitHub rate limit reached");
  }
}

interface Page {
  etag: string | undefined;
  data: unknown;
  next: string | undefined;
}

const MAX_CACHED_PAGES = 500;
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Talks to GitHub one request at a time. Every page read is remembered with its ETag, so an
 * unchanged page comes back as a 304, which does not count against the rate limit.
 * Writes are at least a second apart, as GitHub asks.
 */
export class GitHubClient implements GitHub {
  readonly #octokit: Octokit;
  readonly #pages = new Map<string, Page>();
  #last: Promise<unknown> = Promise.resolve();
  #throttles = 0;
  #nextWriteAt = 0;
  readonly #writeGapMs: number;

  constructor(token: string, { writeGapMs = 1000, ...options }: { baseUrl?: string; writeGapMs?: number } = {}) {
    this.#writeGapMs = writeGapMs;
    // Octokit's own logging is off: errors reach the poller, which logs them once.
    const quiet = () => {};
    this.#octokit = new Octokit({
      auth: token,
      userAgent: "bellhop",
      log: { debug: quiet, info: quiet, warn: quiet, error: quiet },
      ...options,
    });
  }

  listComments(repo: string, since: string) {
    return this.#list<Comment>(
      `/repos/${repo}/issues/comments?sort=created&direction=asc&since=${encodeURIComponent(since)}&per_page=100`,
    );
  }

  listIssueComments(repo: string, issue: number) {
    return this.#list<Comment>(`/repos/${repo}/issues/${issue}/comments?per_page=100`);
  }

  listLabelledIssues(repo: string, label: string) {
    return this.#list<Issue>(
      `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc&per_page=100`,
    );
  }

  listIssueEvents(repo: string, issue: number) {
    return this.#list<IssueEvent>(`/repos/${repo}/issues/${issue}/events?per_page=100`);
  }

  async getPullRequest(repo: string, number: number) {
    return (await this.#get(`/repos/${repo}/pulls/${number}`)).data as PullRequest;
  }

  listOpenPullRequests(repo: string) {
    return this.#list<PullRequest>(`/repos/${repo}/pulls?state=open&sort=created&direction=asc&per_page=100`);
  }

  async getIssue(repo: string, issue: number) {
    return (await this.#get(`/repos/${repo}/issues/${issue}`)).data as Issue;
  }

  updateIssueBody(repo: string, issue: number, body: string) {
    return this.#write(`PATCH /repos/${repo}/issues/${issue}`, { body });
  }

  createComment(repo: string, issue: number, body: string) {
    return this.#write(`POST /repos/${repo}/issues/${issue}/comments`, { body });
  }

  async createLabel(repo: string, name: string, color: string) {
    try {
      await this.#write(`POST /repos/${repo}/labels`, { name, color });
    } catch (error) {
      if ((error as { status?: number }).status !== 422) throw error; // 422: it exists already
    }
  }

  addLabel(repo: string, issue: number, name: string) {
    return this.#write(`POST /repos/${repo}/issues/${issue}/labels`, { labels: [name] });
  }

  removeLabel(repo: string, issue: number, name: string) {
    return this.#write(`DELETE /repos/${repo}/issues/${issue}/labels/${encodeURIComponent(name)}`);
  }

  async #list<T>(url: string): Promise<T[]> {
    const items: T[] = [];
    let next: string | undefined = url;
    while (next) {
      const page: Page = await this.#get(next);
      items.push(...(page.data as T[]));
      next = page.next;
    }
    return items;
  }

  #get(url: string): Promise<Page> {
    return this.#inTurn(() => this.#fetch(url));
  }

  #write(route: string, params: Record<string, unknown> = {}): Promise<void> {
    return this.#inTurn(async () => {
      const wait = this.#nextWriteAt - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        await this.#octokit.request(route, {
          ...params,
          request: { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
        });
        this.#throttles = 0;
      } catch (error) {
        throw this.#explain(error, route);
      } finally {
        this.#nextWriteAt = Date.now() + this.#writeGapMs;
      }
    });
  }

  #inTurn<T>(request: () => Promise<T>): Promise<T> {
    const result = this.#last.then(request);
    this.#last = result.catch(() => {});
    return result;
  }

  async #fetch(url: string): Promise<Page> {
    const cached = this.#pages.get(url);
    try {
      const response = await this.#octokit.request(`GET ${url}`, {
        headers: cached?.etag ? { "if-none-match": cached.etag } : {},
        request: { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      });
      this.#throttles = 0;
      return this.#remember(url, {
        etag: response.headers.etag,
        data: response.data,
        next: /<([^>]+)>;\s*rel="next"/.exec(response.headers.link ?? "")?.[1],
      });
    } catch (error) {
      if ((error as { status?: number }).status === 304 && cached) {
        this.#throttles = 0;
        return this.#remember(url, cached);
      }
      throw this.#explain(error, url);
    }
  }

  /** Turns the failures Bellhop reacts to into their own error types. */
  #explain(error: unknown, route: string): unknown {
    const { status, response } = error as {
      status?: number;
      response?: { headers: Record<string, string | undefined> };
    };
    if (status === 401) return new AuthError("GitHub refused the token");
    if (status === 404) return new NotFoundError(`GitHub has no ${route.split("?")[0]}, or the token cannot see it`);
    if (status === 410) return new GoneError(`${route.split("?")[0]} was deleted`);
    if (status === 403 || status === 429) {
      const retryAt = this.#retryAt(status, response?.headers ?? {}, (error as Error).message);
      if (retryAt) return new RateLimitError(retryAt);
    }
    return error;
  }

  /** Returns when to try again, or undefined if this 403 is about permissions, not limits. */
  #retryAt(status: number, headers: Record<string, string | undefined>, message: string): number | undefined {
    const retryAfter = Number(headers["retry-after"]);
    if (retryAfter > 0) return Date.now() + retryAfter * 1000;
    const reset = Number(headers["x-ratelimit-reset"]);
    if (headers["x-ratelimit-remaining"] === "0" && reset > 0) return reset * 1000 + 1000;
    if (status === 429 || /rate limit/i.test(message)) {
      // GitHub asks for a minute at first, then longer each time.
      return Date.now() + 60_000 * 2 ** Math.min(this.#throttles++, 5);
    }
    return undefined;
  }

  /** Keeps the most recently used pages. */
  #remember(url: string, page: Page): Page {
    this.#pages.delete(url);
    this.#pages.set(url, page);
    if (this.#pages.size > MAX_CACHED_PAGES) {
      this.#pages.delete(this.#pages.keys().next().value!);
    }
    return page;
  }
}
