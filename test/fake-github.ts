import { NotFoundError, type GitHub, type Issue, type NewIssue, type PullRequest, type User } from "../src/github/client.ts";

const OWNER: User = { login: "owner", type: "User" };
export const STRANGER: User = { login: "stranger", type: "User" };

/** An in-memory GitHub. It remembers what was written, so tests and the demo can look at it. */
export class FakeGitHub implements GitHub {
  issues = new Map<string, Issue & { closed?: boolean }>();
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

  closeIssue(repo: string, number: number) {
    this.issues.get(`${repo}#${number}`)!.closed = true;
  }

  addPr(repo: string, number: number, ref: string, more: Partial<PullRequest> = {}) {
    const html_url = `https://github.com/${repo}/pull/${number}`;
    this.prs.set(`${repo}#${number}`, { number, state: "open", html_url, head: { ref, repo: { full_name: repo } }, ...more });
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

  async createIssue(repo: string, { title, body, labels }: NewIssue) {
    const call = `create ${repo}`;
    await this.#write(call);
    const used = [...this.issues.keys(), ...this.prs.keys()].filter((key) => key.startsWith(`${repo}#`));
    const number = Math.max(0, ...used.map((key) => Number(key.split("#")[1]))) + 1;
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

  tokenExpiresAt() {
    return this.expires;
  }

  async #write(what: string) {
    await this.before(what);
    this.writes.push(what);
  }
}
