import { Octokit } from "@octokit/rest";

export interface User {
  login: string;
  type: string;
}

export interface Issue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  user: User | null;
  labels: { name: string }[];
  pull_request?: unknown;
  /** Only in a full read of one issue */
  state?: string;
  state_reason?: string | null;
}

export interface PullRequest {
  number: number;
  node_id: string;
  title: string;
  body: string | null;
  state: string;
  draft?: boolean;
  html_url: string;
  /** Only in a full read of one pull request. */
  merged_at?: string | null;
  head: { ref: string; repo: { full_name: string } | null };
}

export interface NewIssue {
  title: string;
  body: string;
  labels: string[];
}

export interface NewPullRequest {
  title: string;
  body: string;
  /** The branch with the work */
  head: string;
  base: string;
  draft: boolean;
}

export interface GitHub {
  /** Open issues, oldest first. GitHub lists pull requests here too. */
  listOpenIssues(repo: string): Promise<Issue[]>;
  listOpenPullRequests(repo: string): Promise<PullRequest[]>;
  getPullRequest(repo: string, number: number): Promise<PullRequest>;
  /** One issue, open or closed. */
  getIssue(repo: string, number: number): Promise<Issue>;
  createIssue(repo: string, issue: NewIssue): Promise<Issue>;
  updateIssue(repo: string, number: number, change: { title: string; body: string }): Promise<Issue>;
  /** Does nothing if the label exists. */
  createLabel(repo: string, name: string, color: string): Promise<void>;
  addLabels(repo: string, issue: number, names: string[]): Promise<void>;
  removeLabel(repo: string, issue: number, name: string): Promise<void>;
  closeIssue(repo: string, issue: number): Promise<void>;
  createPullRequest(repo: string, pr: NewPullRequest): Promise<PullRequest>;
  updatePullRequest(repo: string, number: number, change: { title: string; body: string }): Promise<void>;
  /** Turns a pull request into a draft, or marks a draft as ready. */
  setDraft(pr: PullRequest, draft: boolean): Promise<void>;
  getUserId(login: string): Promise<number>;
  /** When the token stops working, once GitHub has said so. */
  tokenExpiresAt(): string | undefined;
}

export class AuthError extends Error {}
export class NotFoundError extends Error {}
/** The issue was deleted. */
export class GoneError extends Error {}
export class RateLimitError extends Error {
  readonly retryAt: number;
  constructor(retryAt: number) {
    super("GitHub rate limit reached");
    this.retryAt = retryAt;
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
  #tokenExpiresAt: string | undefined;
  readonly #writeGapMs: number;

  constructor(token: string, { writeGapMs = 1000, ...options }: { baseUrl?: string; writeGapMs?: number } = {}) {
    this.#writeGapMs = writeGapMs;
    // Octokit's own logging is off: errors reach the caller, which logs them once.
    const quiet = () => {};
    this.#octokit = new Octokit({
      auth: token,
      userAgent: "bellhop",
      log: { debug: quiet, info: quiet, warn: quiet, error: quiet },
      ...options,
    });
  }

  listOpenIssues(repo: string) {
    return this.#list<Issue>(`/repos/${repo}/issues?state=open&sort=created&direction=asc&per_page=100`);
  }

  listOpenPullRequests(repo: string) {
    return this.#list<PullRequest>(`/repos/${repo}/pulls?state=open&sort=created&direction=asc&per_page=100`);
  }

  async getPullRequest(repo: string, number: number) {
    return (await this.#get(`/repos/${repo}/pulls/${number}`)).data as PullRequest;
  }

  async getIssue(repo: string, number: number) {
    return (await this.#get(`/repos/${repo}/issues/${number}`)).data as Issue;
  }

  async updateIssue(repo: string, number: number, change: { title: string; body: string }) {
    return (await this.#write(`PATCH /repos/${repo}/issues/${number}`, change)) as Issue;
  }

  async createIssue(repo: string, issue: NewIssue) {
    return (await this.#write(`POST /repos/${repo}/issues`, { ...issue })) as Issue;
  }

  async createLabel(repo: string, name: string, color: string) {
    try {
      await this.#write(`POST /repos/${repo}/labels`, { name, color });
    } catch (error) {
      if ((error as { status?: number }).status !== 422) throw error; // 422: it exists already
    }
  }

  async addLabels(repo: string, issue: number, names: string[]) {
    await this.#write(`POST /repos/${repo}/issues/${issue}/labels`, { labels: names });
  }

  async removeLabel(repo: string, issue: number, name: string) {
    await this.#write(`DELETE /repos/${repo}/issues/${issue}/labels/${encodeURIComponent(name)}`);
  }

  async closeIssue(repo: string, issue: number) {
    await this.#write(`PATCH /repos/${repo}/issues/${issue}`, { state: "closed", state_reason: "completed" });
  }

  async createPullRequest(repo: string, pr: NewPullRequest) {
    return (await this.#write(`POST /repos/${repo}/pulls`, { ...pr })) as PullRequest;
  }

  async updatePullRequest(repo: string, number: number, change: { title: string; body: string }) {
    await this.#write(`PATCH /repos/${repo}/pulls/${number}`, change);
  }

  async setDraft(pr: PullRequest, draft: boolean) {
    // Only GitHub's GraphQL API can do this. It answers 200 even when it refuses.
    const name = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
    const query = `mutation($id: ID!) { ${name}(input: { pullRequestId: $id }) { clientMutationId } }`;
    const reply = (await this.#write("POST /graphql", { query, variables: { id: pr.node_id } })) as { errors?: { message: string }[] };
    if (reply.errors?.length) throw new Error(`GitHub refused ${name}: ${reply.errors[0]!.message}`);
  }

  async getUserId(login: string) {
    return ((await this.#get(`/users/${encodeURIComponent(login)}`)).data as { id: number }).id;
  }

  tokenExpiresAt() {
    return this.#tokenExpiresAt;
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

  #write(route: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.#inTurn(async () => {
      const wait = this.#nextWriteAt - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        const response = await this.#octokit.request(route, {
          ...params,
          request: { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
        });
        this.#throttles = 0;
        return response.data as unknown;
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
      // Looks like "2027-01-31 06:00:00 UTC". Tokens without an end date do not have it.
      const expires = Date.parse(String(response.headers["github-authentication-token-expiration"] ?? ""));
      if (!Number.isNaN(expires)) this.#tokenExpiresAt = new Date(expires).toISOString();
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
