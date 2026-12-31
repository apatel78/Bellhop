import { NotFoundError, type GitHub, type Issue, type NewIssue, type NewPullRequest, type PullRequest, type User } from "../src/github/client.ts";

const OWNER: User = { login: "owner", type: "User" };
export const STRANGER: User = { login: "stranger", type: "User" };

/** An in-memory GitHub. It remembers what was written, so tests and the demo can look at it. */
export class FakeGitHub implements GitHub {
  issues = new Map<string, Issue & { closed?: boolean; reason?: string }>();
  prs = new Map<string, PullRequest>();
  repoLabels = new Set<string>();
  /** Every write, in order */
  writes: string[] = [];
  /** Throw from here to make a call fail before it does anything. */
  before: (call: string) => void | Promise<void> = () => {};
  /** Throw from here to lose the reply of a call that worked. */
  after: (call: string) => void = () => {};
  expires: string | undefined;

  // What people do on GitHub

  addIssue(repo: string, number: number, title: string, body: string | null = null, labels: string[] = [], user = OWNER) {
    const html_url = `https://github.com/${repo}/issues/${number}`;
    this.issues.set(`${repo}#${number}`, { number, title, body, html_url, user, labels: labels.map((name) => ({ name })) });
  }

  close(repo: string, number: number, reason = "completed") {
    Object.assign(this.issues.get(`${repo}#${number}`)!, { closed: true, reason });
  }

  addPr(repo: string, number: number, ref: string, more: Partial<PullRequest> = {}) {
    const html_url = `https://github.com/${repo}/pull/${number}`;
    this.prs.set(`${repo}#${number}`, { number, node_id: `PR_${number}`, title: "", body: null, state: "open", html_url, head: { ref, repo: { full_name: repo } }, ...more });
  }

  // What Bellhop left behind

  labels(repo: string, issue: number) {
    return this.issues.get(`${repo}#${issue}`)!.labels.map((l) => l.name);
  }

  // The GitHub interface

  async listOpenIssues(repo: string) {
    await this.before(`list ${repo}`);
    const found = [...this.issues].filter(([key, issue]) => key.startsWith(`${repo}#`) && !issue.closed);
    return structuredClone(found.map(([, issue]) => issue));
  }

  async listOpenPullRequests(repo: string) {
    return [...this.prs].filter(([key, pr]) => key.startsWith(`${repo}#`) && pr.state === "open").map(([, pr]) => pr);
  }

  async getPullRequest(repo: string, number: number) {
    const pr = this.prs.get(`${repo}#${number}`);
    if (!pr) throw new NotFoundError("no such PR");
    return pr;
  }

  async getIssue(repo: string, number: number) {
    await this.before(`read ${repo}#${number}`);
    const issue = this.issues.get(`${repo}#${number}`);
    if (!issue) throw new NotFoundError("no such issue");
    return structuredClone({ ...issue, state: issue.closed ? "closed" : "open", state_reason: issue.reason ?? null });
  }

  async updateIssue(repo: string, number: number, change: { title: string; body: string }) {
    const call = `edit #${number}`;
    await this.#write(call);
    const issue = Object.assign(this.issues.get(`${repo}#${number}`)!, change);
    this.after(call);
    return structuredClone(issue);
  }

  async createIssue(repo: string, { title, body, labels }: NewIssue) {
    const call = `create ${repo}`;
    await this.#write(call);
    const number = this.#nextNumber(repo);
    this.addIssue(repo, number, title, body, labels);
    this.after(call);
    return structuredClone(this.issues.get(`${repo}#${number}`)!);
  }

  async createLabel(_: string, name: string) {
    await this.#write(`label ${name}`);
    this.repoLabels.add(name);
  }

  async addLabels(repo: string, issue: number, names: string[]) {
    await this.#write(`add ${names.join()}`);
    this.issues.get(`${repo}#${issue}`)!.labels.push(...names.map((name) => ({ name })));
  }

  async removeLabel(repo: string, issue: number, name: string) {
    await this.#write(`remove ${name}`);
    const found = this.issues.get(`${repo}#${issue}`)!;
    found.labels = found.labels.filter((l) => l.name !== name);
  }

  async closeIssue(repo: string, issue: number) {
    await this.#write(`close #${issue}`);
    this.close(repo, issue);
  }

  async createPullRequest(repo: string, { title, body, head, base, draft }: NewPullRequest) {
    const call = `pr ${head} into ${base}${draft ? " (draft)" : ""}`;
    await this.#write(call);
    const number = this.#nextNumber(repo);
    this.addPr(repo, number, head, { title, body, draft });
    this.after(call);
    return structuredClone(this.prs.get(`${repo}#${number}`)!);
  }

  async updatePullRequest(repo: string, number: number, change: { title: string; body: string }) {
    await this.#write(`edit PR ${number}`);
    Object.assign(this.prs.get(`${repo}#${number}`)!, change);
  }

  async setDraft({ node_id }: PullRequest, draft: boolean) {
    await this.#write(draft ? "make draft" : "make ready");
    for (const pr of this.prs.values()) if (pr.node_id === node_id) pr.draft = draft;
  }

  async getUserId() {
    return 42;
  }

  tokenExpiresAt() {
    return this.expires;
  }

  #nextNumber(repo: string) {
    const used = [...this.issues.keys(), ...this.prs.keys()].filter((key) => key.startsWith(`${repo}#`));
    return Math.max(0, ...used.map((key) => Number(key.split("#")[1]))) + 1;
  }

  async #write(what: string) {
    await this.before(what);
    this.writes.push(what);
  }
}
