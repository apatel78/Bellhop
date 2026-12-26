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
  head: { ref: string; repo: { full_name: string } | null };
}

export interface GitHub {
  listComments(repo: string, since: string): Promise<Comment[]>;
  listLabelledIssues(repo: string, label: string): Promise<Issue[]>;
  listIssueEvents(repo: string, issue: number): Promise<IssueEvent[]>;
  getPullRequest(repo: string, number: number): Promise<PullRequest>;
}

export class AuthError extends Error {}
export class NotFoundError extends Error {}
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
 * Reads from GitHub one request at a time. Every page is remembered with its ETag, so an
 * unchanged page comes back as a 304, which does not count against the rate limit.
 */
export class GitHubClient implements GitHub {
  readonly #octokit: Octokit;
  readonly #pages = new Map<string, Page>();
  #last: Promise<unknown> = Promise.resolve();
  #throttles = 0;

  constructor(token: string, options: { baseUrl?: string } = {}) {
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
    const result = this.#last.then(() => this.#fetch(url));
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
      const { status, response } = error as {
        status?: number;
        response?: { headers: Record<string, string | undefined> };
      };
      if (status === 304 && cached) {
        this.#throttles = 0;
        return this.#remember(url, cached);
      }
      if (status === 401) throw new AuthError("GitHub refused the token");
      if (status === 404) throw new NotFoundError(`GitHub has no ${url.split("?")[0]}, or the token cannot see it`);
      if (status === 403 || status === 429) {
        const retryAt = this.#retryAt(status, response?.headers ?? {}, (error as Error).message);
        if (retryAt) throw new RateLimitError(retryAt);
      }
      throw error;
    }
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
