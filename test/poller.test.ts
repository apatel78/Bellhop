import { beforeEach, expect, test } from "vitest";
import {
  AuthError,
  NotFoundError,
  RateLimitError,
  type Comment,
  type GitHub,
  type Issue,
  type IssueEvent,
  type PullRequest,
} from "../src/github/client.js";
import { Poller, type Trigger } from "../src/poller/poller.js";
import { MemoryStore } from "../src/poller/store.js";
import { testConfig } from "./helpers.js";

const START = Date.parse("2026-06-01T12:00:00.500Z");
const LATER = "2026-06-01T12:00:30Z";
const OWNER = { login: "owner", type: "User" };
const STRANGER = { login: "stranger", type: "User" };

class FakeGitHub implements Pick<
  GitHub,
  "listComments" | "listLabelledIssues" | "listIssueEvents" | "getPullRequest"
> {
  comments: Record<string, Comment[]> = {};
  labelled: Record<string, Pick<Issue, "number" | "pull_request">[]> = {};
  events: Record<number, IssueEvent[]> = {};
  prs: Record<number, PullRequest> = {};
  asked: string[] = [];
  fail: Record<string, Error> = {};

  async listComments(repo: string, since: string) {
    this.asked.push(`${repo} ${since}`);
    if (this.fail[repo]) throw this.fail[repo];
    return (this.comments[repo] ?? []).filter((c) => c.updated_at >= since);
  }
  async listLabelledIssues(repo: string) {
    return (this.labelled[repo] ?? []) as Issue[];
  }
  async listIssueEvents(_: string, issue: number) {
    return this.events[issue] ?? [];
  }
  async getPullRequest(_: string, number: number) {
    const pr = this.prs[number];
    if (!pr) throw new Error("connection lost");
    return pr;
  }
}

let github: FakeGitHub;
let store: MemoryStore;
let triggers: Trigger[];
let logs: string[];
let now: number;
let nextId: number;
let poller: Poller;

beforeEach(async () => {
  github = new FakeGitHub();
  store = new MemoryStore();
  triggers = [];
  logs = [];
  now = START;
  nextId = 1;
  poller = newPoller();
  await poller.pollOnce(); // sets the cursors
});

function newPoller() {
  return new Poller({
    config: testConfig(),
    github: github as unknown as GitHub,
    store,
    log: (line) => logs.push(line),
    onTrigger: (trigger) => void triggers.push(trigger),
    now: () => now,
  });
}

function comment(body: string, extra: Partial<Comment> = {}, { repo = "owner/app", pr = false, issue = 5 } = {}) {
  const c: Comment = {
    id: nextId++,
    body,
    user: OWNER,
    html_url: `https://github.com/${repo}/${pr ? "pull" : "issues"}/${issue}#issuecomment-1`,
    issue_url: `https://api.github.com/repos/${repo}/issues/${issue}`,
    created_at: LATER,
    updated_at: extra.created_at ?? LATER,
    ...extra,
  };
  (github.comments[repo] ??= []).push(c);
  return c;
}

function label(actor: IssueEvent["actor"], created_at = LATER, repo = "owner/app") {
  github.labelled[repo] = [{ number: 7 }];
  (github.events[7] ??= []).push({ id: nextId++, event: "labeled", actor, created_at, label: { name: "bellhop" } });
}

const pull = (extra: Partial<PullRequest["head"]> = {}, state = "open"): PullRequest => ({
  number: 6,
  state,
  html_url: "https://github.com/owner/app/pull/6",
  head: { ref: "bellhop/issue-5-x", repo: { full_name: "owner/app" }, ...extra },
});

test("accepts the owner's command once, whatever the case of the login", async () => {
  comment("/bellhop build with tests", { user: { login: "OWNER", type: "User" } });
  await poller.pollOnce();
  await poller.pollOnce();
  expect(triggers).toEqual([
    { id: "comment:1", repo: "owner/app", issue: 5, type: "command", verb: "build", notes: "with tests" },
  ]);
});

test.each<[string, string, Partial<Comment>]>([
  ["another account", "/bellhop build", { user: STRANGER }],
  ["another account's bad command", "/bellhop nope", { user: STRANGER }],
  ["a bot with the owner's name", "/bellhop build", { user: { login: "owner", type: "Bot" } }],
  ["a deleted account", "/bellhop build", { user: null }],
  ["Bellhop's own comments", "/bellhop build\n<!-- bellhop -->", {}],
  ["an edited comment", "/bellhop build", { updated_at: "2026-06-01T12:01:00Z" }],
  ["an old comment", "/bellhop build", { created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z" }],
  ["an old comment edited today", "/bellhop build", { created_at: "2026-05-01T00:00:00Z", updated_at: LATER }],
  ["ordinary talk", "please /bellhop build", {}],
])("ignores %s", async (_, body, extra) => {
  comment(body, extra);
  await poller.pollOnce();
  expect(triggers).toEqual([]);
});

test.each([
  ["owner/app", ["build", "plan", "go", "retry", "stop", "status"], ["run", "fix", "nope"]],
  ["owner/inbox", ["run", "plan", "retry", "stop", "status"], ["build", "go", "fix", "nope"]],
])("in %s, takes the right commands on issues", async (repo, good, bad) => {
  for (const verb of [...good, ...bad]) comment(`/bellhop ${verb} x`, {}, { repo });
  await poller.pollOnce();
  expect(triggers.flatMap((t) => (t.type === "command" ? [t.verb] : []))).toEqual(good);
  expect(triggers.flatMap((t) => (t.type === "reply" ? [t.reason] : []))).toEqual(bad.map(() => "usage"));
});

test("only allowlisted repos are ever asked about", async () => {
  comment("/bellhop build", {}, { repo: "owner/other" });
  await poller.pollOnce();
  expect(triggers).toEqual([]);
  expect(github.asked.some((a) => a.startsWith("owner/other"))).toBe(false);
});

test.each<[string, string, PullRequest, object | undefined]>([
  ["fix on an open Bellhop PR", "/bellhop fix the menu", pull(), { type: "command", verb: "fix", notes: "the menu" }],
  ["fix without notes", "/bellhop fix", pull(), { type: "reply", reason: "fix-needs-notes" }],
  ["fix on a closed PR", "/bellhop fix x", pull({}, "closed"), { type: "reply", reason: "pr-not-open" }],
  ["fix on someone's own branch", "/bellhop fix x", pull({ ref: "feature" }), { type: "reply", reason: "usage" }],
  ["build on a PR", "/bellhop build", pull(), { type: "reply", reason: "usage" }],
  ["a PR from a fork", "/bellhop fix x", pull({ repo: { full_name: "stranger/app" } }), undefined],
  ["a PR whose fork is gone", "/bellhop fix x", pull({ repo: null }), undefined],
])("handles %s", async (_, body, pr, expected) => {
  github.prs[6] = pr;
  comment(body, {}, { pr: true, issue: 6 });
  await poller.pollOnce();
  expect(triggers).toEqual(expected ? [expect.objectContaining(expected)] : []);
});

test("the label means build, or run in the inbox, and acts once", async () => {
  label(OWNER);
  await poller.pollOnce();
  await poller.pollOnce();
  expect(triggers).toMatchObject([{ id: "label:1", issue: 7, verb: "build" }]);

  github.labelled = {};
  label(OWNER, LATER, "owner/inbox");
  await poller.pollOnce();
  expect(triggers.at(-1)).toMatchObject({ repo: "owner/inbox", verb: "run" });
});

test("ignores a label from someone else or from before the first start, until the owner adds it", async () => {
  label(OWNER, "2026-05-01T00:00:00Z");
  await poller.pollOnce();
  label(STRANGER);
  await poller.pollOnce();
  expect(triggers).toEqual([]);
  label(OWNER);
  await poller.pollOnce();
  expect(triggers).toHaveLength(1);
});

test("ignores the label on a pull request", async () => {
  label(OWNER);
  github.labelled["owner/app"] = [{ number: 7, pull_request: {} }];
  await poller.pollOnce();
  expect(triggers).toEqual([]);
});

test("the cursor stays put on quiet polls and moves with a new comment", async () => {
  await poller.pollOnce();
  comment("hello");
  await poller.pollOnce();
  await poller.pollOnce();
  const app = github.asked.filter((a) => a.startsWith("owner/app")).map((a) => a.split(" ")[1]);
  expect(app).toEqual(["2026-06-01T12:00:00Z", "2026-06-01T12:00:00Z", "2026-06-01T12:00:00Z", LATER]);
});

test("a command is not lost when GitHub fails halfway, and earlier ones do not repeat", async () => {
  comment("/bellhop status");
  comment("/bellhop fix x", {}, { pr: true, issue: 6 });
  await poller.pollOnce();
  expect(triggers).toHaveLength(1);
  expect(logs[0]).toContain("connection lost");

  github.prs[6] = pull();
  await poller.pollOnce();
  expect(triggers.map((t) => t.id)).toEqual(["comment:1", "comment:2"]);
});

test("commands posted while Bellhop was down run when it returns", async () => {
  comment("/bellhop build");
  now += 60 * 60 * 1000;
  poller = newPoller();
  await poller.pollOnce();
  expect(triggers).toHaveLength(1);
});

test("a missing repo is skipped for an hour while the others carry on", async () => {
  github.fail["owner/app"] = new NotFoundError("gone");
  comment("/bellhop run x", {}, { repo: "owner/inbox" });
  await poller.pollOnce();
  await poller.pollOnce();
  expect(triggers).toHaveLength(1);
  expect(logs).toHaveLength(1);

  delete github.fail["owner/app"];
  comment("/bellhop build");
  now += 61 * 60 * 1000;
  await poller.pollOnce();
  expect(triggers).toHaveLength(2);
});

test("a bad token pauses polling until Bellhop is stopped", async () => {
  github.fail["owner/app"] = new AuthError("GitHub refused the token");
  const stop = new AbortController();
  const running = poller.run(stop.signal);
  await expect.poll(() => logs.join()).toContain("Renew GITHUB_TOKEN");
  const asked = github.asked.length;
  stop.abort();
  await running;
  expect(github.asked.length).toBe(asked);
});

test("a rate limit waits until GitHub's reset time", async () => {
  github.fail["owner/app"] = new RateLimitError(now + 300_000);
  const stop = new AbortController();
  const running = poller.run(stop.signal);
  await expect.poll(() => logs.join()).toContain("Trying again in 300s");
  stop.abort();
  await running;
});
