import type { Comment, GitHub, Issue, IssueEvent, PullRequest, User } from "../src/github/client.ts";

const OWNER: User = { login: "owner", type: "User" };

/** An in-memory GitHub. It remembers what was written, so tests and the demo can look at it. */
export class FakeGitHub implements GitHub {
  now: () => number;
  issues = new Map<string, Issue>();
  comments = new Map<string, Comment[]>();
  events = new Map<string, IssueEvent[]>();
  prs = new Map<string, PullRequest>();
  repoLabels = new Set<string>();
  /** Every write, in order */
  writes: string[] = [];
  /** Throw from here to make a call fail. */
  before: (call: string) => void | Promise<void> = () => {};
  #id = 1;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  // What the owner does

  addIssue(repo: string, number: number, title: string, body: string | null = null, labels: string[] = []) {
    this.issues.set(`${repo}#${number}`, { number, title, body, user: OWNER, labels: labels.map((name) => ({ name })) });
  }

  addPr(repo: string, number: number, ref: string, state = "open") {
    const html_url = `https://github.com/${repo}/pull/${number}`;
    this.prs.set(`${repo}#${number}`, { number, state, html_url, head: { ref, repo: { full_name: repo } } });
  }

  say(repo: string, issue: number, body: string, user = OWNER) {
    return this.#comment(repo, issue, body, user);
  }

  label(repo: string, issue: number, name = "bellhop", actor = OWNER) {
    this.issues.get(`${repo}#${issue}`)!.labels.push({ name });
    const events = this.events.get(`${repo}#${issue}`) ?? [];
    events.push({ id: this.#id++, event: "labeled", actor, created_at: this.#at(), label: { name } });
    this.events.set(`${repo}#${issue}`, events);
  }

  // What Bellhop left behind

  labels(repo: string, issue: number) {
    return this.issues.get(`${repo}#${issue}`)!.labels.map((l) => l.name);
  }

  body(repo: string, issue: number) {
    return this.issues.get(`${repo}#${issue}`)!.body ?? "";
  }

  replies(repo: string, issue: number) {
    return (this.comments.get(repo) ?? [])
      .filter((c) => c.issue_url.endsWith(`/issues/${issue}`) && c.body!.startsWith("<!-- bellhop -->"))
      .map((c) => c.body!.replace("<!-- bellhop -->\n", ""));
  }

  // The GitHub interface

  async listComments(repo: string, since: string) {
    await this.before("listComments");
    return (this.comments.get(repo) ?? []).filter((c) => c.updated_at >= since);
  }

  async listIssueComments(repo: string, issue: number) {
    return (this.comments.get(repo) ?? []).filter((c) => c.issue_url.endsWith(`/issues/${issue}`));
  }

  async listLabelledIssues(repo: string, label: string) {
    await this.before("listLabelledIssues");
    return [...this.issues]
      .filter(([key, issue]) => key.startsWith(`${repo}#`) && issue.labels.some((l) => l.name === label))
      .map(([, issue]) => structuredClone(issue));
  }

  async listIssueEvents(repo: string, issue: number) {
    return this.events.get(`${repo}#${issue}`) ?? [];
  }

  async getPullRequest(repo: string, number: number) {
    await this.before("getPullRequest");
    return this.prs.get(`${repo}#${number}`)!;
  }

  async listOpenPullRequests(repo: string) {
    return [...this.prs].filter(([key, pr]) => key.startsWith(`${repo}#`) && pr.state === "open").map(([, pr]) => pr);
  }

  async getIssue(repo: string, issue: number) {
    await this.before("getIssue");
    return structuredClone(this.issues.get(`${repo}#${issue}`)!);
  }

  async updateIssueBody(repo: string, issue: number, body: string) {
    await this.#write(`body ${issue}`);
    this.issues.get(`${repo}#${issue}`)!.body = body;
  }

  async createComment(repo: string, issue: number, body: string) {
    await this.#write(`comment ${issue}`);
    this.#comment(repo, issue, body, OWNER); // Bellhop writes with the owner's own token
  }

  async createLabel(_: string, name: string) {
    await this.#write(`create ${name}`);
    this.repoLabels.add(name);
  }

  async addLabel(repo: string, issue: number, name: string) {
    await this.#write(`add ${name}`);
    this.issues.get(`${repo}#${issue}`)!.labels.push({ name });
  }

  async removeLabel(repo: string, issue: number, name: string) {
    await this.#write(`remove ${name}`);
    const found = this.issues.get(`${repo}#${issue}`)!;
    found.labels = found.labels.filter((l) => l.name !== name);
  }

  async #write(what: string) {
    await this.before(what);
    this.writes.push(what);
  }

  #comment(repo: string, issue: number, body: string, user: User) {
    const kind = this.prs.has(`${repo}#${issue}`) ? "pull" : "issues";
    const comment: Comment = {
      id: this.#id++,
      body,
      user,
      html_url: `https://github.com/${repo}/${kind}/${issue}#issuecomment-1`,
      issue_url: `https://api.github.com/repos/${repo}/issues/${issue}`,
      created_at: this.#at(),
      updated_at: this.#at(),
    };
    this.comments.set(repo, [...(this.comments.get(repo) ?? []), comment]);
    return comment;
  }

  #at() {
    return new Date(this.now()).toISOString().replace(/\.\d+Z/, "Z");
  }
}
