import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Action } from "../src/api/types.js";
import { App } from "../src/app.js";
import { requestSchema } from "../src/board/actions.js";
import type { Config } from "../src/config/config.js";
import { AuthError, NotFoundError, RateLimitError } from "../src/github/client.js";
import { createRedactor } from "../src/log.js";
import { Gone } from "../src/notify/push.js";
import type { Job, JobResult } from "../src/queue/queue.js";
import { restore } from "../src/queue/restore.js";
import type { JobContext } from "../src/runner/runner.js";
import { FakeGitHub, STRANGER } from "./fake-github.js";
import { testConfig } from "./helpers.js";

const APP = "owner/app";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let now: number;
let dir: string;
let github: FakeGitHub;
let config: Config;
let logs: string[];
let app: App;
let runJob: (job: Job, signal: AbortSignal, context: JobContext) => Promise<JobResult>;
let ran: Job[];
let said: string[][];
let freeBytes: number;
let newDays: number;
let stopWorker: (() => Promise<void>) | undefined;
let sent: { to: string; notice: { title: string; body: string; url: string } }[];
let deliver: (to: string) => void;

const built: JobResult = {
  state: "pr_open", code: "OK", summary: "Did it.", branch: "bellhop/issue-5-x", pr_url: `https://github.com/${APP}/pull/60`,
};
const answered: JobResult = { state: "answered", code: "OK", summary: "Because." };

beforeEach(async () => {
  now = Date.parse("2026-06-01T17:00:00Z"); // noon in Chicago
  dir = mkdtempSync(join(tmpdir(), "bellhop-"));
  github = new FakeGitHub();
  for (const n of [5, 7, 8]) github.addIssue(APP, n, `Issue ${n}`, "Please.");
  config = testConfig();
  logs = [];
  ran = [];
  said = [];
  freeBytes = 1e12;
  newDays = 0;
  sent = [];
  deliver = () => {};
  runJob = async (job) => (job.kind === "run" ? answered : { ...built, pr_url: `https://github.com/${APP}/pull/${job.issue}0` });
  app = open();
  await app.pollOnce();
});

afterEach(async () => {
  await stopWorker?.();
  stopWorker = undefined;
  await app.close().catch(() => {});
  rmSync(dir, { recursive: true });
});

function open() {
  return new App({
    config,
    github,
    dataDir: dir,
    runJob: (job, signal, context) => {
      ran.push(job);
      said.push(context.messages.map((m) => `${m.sender}: ${m.text}`));
      return runJob(job, signal, context);
    },
    redact: createRedactor(["SECRET"]),
    log: (line) => logs.push(line),
    now: () => now,
    freeBytes: () => freeBytes,
    onNewDay: async () => void newDays++,
    push: {
      publicKey: "PUBLIC",
      async send(to, text) {
        deliver(to.endpoint);
        sent.push({ to: to.endpoint, notice: JSON.parse(text) });
      },
    },
  });
}

function startWorker() {
  const abort = new AbortController();
  const running = app.worker.run(abort.signal);
  stopWorker = async () => {
    abort.abort();
    await running;
  };
}

/** Like a crash: the database is left as it is and opened again. */
async function restart() {
  await stopWorker?.();
  stopWorker = undefined;
  await app.close();
  app = open();
}

/** Starts the worker if needed, and waits until nothing is queued or running and GitHub is up to date. */
async function settle() {
  if (!stopWorker) startWorker();
  await expect.poll(() => query("SELECT count(*) n FROM jobs WHERE state IN ('queued','running')")).toBe(0);
  await app.pollOnce();
}

function query(sql: string): unknown {
  const db = new Database(join(dir, "bellhop.db"), { readonly: true });
  try {
    return Object.values(db.prepare(sql).get() as object)[0];
  } finally {
    db.close();
  }
}

/** Presses a button, through the same check as a real request. */
function press(action: Action, id = randomUUID() as string) {
  const request = requestSchema.parse(JSON.parse(JSON.stringify({ id, action })));
  return app.actions.handle(request.id, request.action);
}
const build = (issue: number, more: object = {}) => press({ kind: "build", repo: APP, issue, ...more });
const card = (issue: number) => app.board.board().tickets.find((t) => t.issue === issue)!;
const texts = (issue: number) => app.board.ticket(APP, issue)!.messages.map((m) => `${m.from}: ${m.text}`);
const untilRunning = () => expect.poll(() => app.queue.count("running")).toBe(1);
const untilAborted = (_: Job, signal: AbortSignal) =>
  new Promise<JobResult>((_, reject) => signal.addEventListener("abort", () => reject(new Error("killed"))));

// Tickets from GitHub

test("open issues are tickets, and a closed one leaves the board", async () => {
  expect(app.board.board().tickets.map((t) => [t.issue, t.stage])).toEqual([[8, "planning"], [7, "planning"], [5, "planning"]]);
  github.close(APP, 7);
  github.issues.set(`${APP}#9`, { ...github.issues.get(`${APP}#5`)!, number: 9, pull_request: {} });
  await app.pollOnce();
  expect(app.board.board().tickets.map((t) => t.issue)).toEqual([8, 5]);
});

test("the stage follows labels, jobs and pull requests", async () => {
  github.addIssue(APP, 9, "Ready", null, ["bug", "Bellhop:Ready", "bellhop:size-small"]);
  await app.pollOnce();
  expect(card(9)).toMatchObject({ stage: "ready", size: "small", needsYou: false });

  build(9);
  expect(card(9)).toMatchObject({ stage: "building", can: ["stop"] });
  await settle();
  // The PR shows at once, even though GitHub's list does not have it yet.
  github.addPr(APP, 90, "bellhop/issue-9-ready");
  await app.pollOnce();
  expect(card(9)).toMatchObject({ stage: "pr", needsYou: true, pr: { number: 90, draft: false, state: "open" }, can: ["fix"] });

  github.addPr(APP, 90, "bellhop/issue-9-ready", { state: "closed", merged_at: new Date(now).toISOString() });
  github.close(APP, 9);
  await app.pollOnce();
  expect(card(9)).toMatchObject({ stage: "merged", needsYou: false, can: [] });
  now += 8 * DAY;
  expect(card(9)).toBeUndefined();
});

test("a PR closed without merging sends the ticket back", async () => {
  github.addPr(APP, 90, "bellhop/issue-5-x");
  await app.pollOnce();
  expect(card(5).stage).toBe("pr");
  github.addPr(APP, 90, "bellhop/issue-5-x", { state: "closed", merged_at: null });
  await app.pollOnce();
  expect(card(5).stage).toBe("planning");
});

test("PRs from forks and other branches are not Bellhop's", async () => {
  github.addPr(APP, 90, "bellhop/issue-5-x", { head: { ref: "bellhop/issue-5-x", repo: { full_name: "stranger/app" } } });
  github.addPr(APP, 91, "my-branch");
  await app.pollOnce();
  expect(card(5)).toMatchObject({ stage: "planning", pr: null });
});

test("one repo failing is shown, and does not stop the others", async () => {
  config.repos.unshift({ ...config.repos[0]!, full_name: "owner/gone" });
  github.addIssue(APP, 9, "New");
  github.before = (call) => {
    if (call === "list owner/gone") throw new NotFoundError("gone");
  };
  await app.pollOnce();
  expect(app.board.board().problems).toEqual(["GitHub has no owner/gone, or the token cannot see it."]);
  expect(card(9)).toBeDefined();
});

test("a list read while Bellhop was changing something is read again", async () => {
  let first = true;
  github.before = async (call) => {
    if (call !== `list ${APP}` || !first) return;
    first = false;
    press({ kind: "ticket", repo: APP, text: "Quick" });
    await expect.poll(() => card(9)?.title).toBe("Quick");
  };
  await app.pollOnce();
  expect(card(9)?.title).toBe("Quick");
});

// Other people's text

test("someone else's ticket is only used once I allow that exact text", async () => {
  github.addIssue(APP, 9, "Bug", "Do evil <!-- hidden -->", [], STRANGER);
  await app.pollOnce();
  expect(card(9)).toMatchObject({ from: "stranger" });
  expect(card(9).can).toContain("approve");
  expect(() => build(9)).toThrow(/Someone else wrote/);

  const page = app.board.ticket(APP, 9)!;
  expect(page.body).toContain("<!-- hidden -->"); // shown, so it cannot be allowed unseen
  github.issues.get(`${APP}#9`)!.body = "Do worse";
  await app.pollOnce();
  expect(() => press({ kind: "approve", repo: APP, issue: 9, textHash: page.textHash })).toThrow(/just changed/);

  press({ kind: "approve", repo: APP, issue: 9, textHash: app.board.ticket(APP, 9)!.textHash });
  expect(card(9).can).not.toContain("approve");
  github.issues.get(`${APP}#9`)!.title = "Changed again";
  await app.pollOnce();
  expect(card(9).can).toContain("approve");
});

test("an account that only looks like mine is someone else", async () => {
  github.addIssue(APP, 9, "Bot", "", [], { login: "owner", type: "Bot" });
  await app.pollOnce();
  expect(card(9).can).toContain("approve");
});

// New tickets

test("a ticket is filed once, even when it is sent twice", async () => {
  const id = randomUUID();
  const action = { kind: "ticket", repo: APP, text: "Add dark mode\n\nIt is too bright." } as const;
  press(action, id);
  press(action, id);
  await app.pollOnce();
  expect(github.issues.size).toBe(4);
  expect(github.issues.get(`${APP}#9`)).toMatchObject({ title: "Add dark mode" });
  expect(app.board.ticket(APP, 9)!.body).toBe("It is too bright.");
});

test("a ticket whose reply got lost is found, not filed again", async () => {
  github.after = () => {
    throw new Error("socket closed");
  };
  press({ kind: "ticket", repo: APP, text: "Once" });
  await expect.poll(() => logs.join()).toContain("socket closed");
  expect(app.board.board().filing).toMatchObject([{ title: "Once", error: null }]);
  await restart();
  await app.pollOnce();
  expect(github.writes.filter((w) => w.startsWith("create"))).toHaveLength(1);
  expect(card(9).title).toBe("Once");
  expect(app.board.board().filing).toEqual([]);
});

test("a ticket GitHub refuses stays visible until I remove it", async () => {
  github.before = (call) => {
    if (call.startsWith("create")) throw Object.assign(new Error("no"), { status: 403 });
  };
  press({ kind: "ticket", repo: APP, text: "Nope" });
  await expect.poll(() => app.board.board().filing[0]?.error).toMatch(/may not create/);
  await app.pollOnce();
  press({ kind: "dismiss", filing: app.board.board().filing[0]!.id });
  expect(app.board.board().filing).toEqual([]);
});

test("Build it starts right after filing", async () => {
  press({ kind: "ticket", repo: APP, text: "Go", then: "build" });
  await app.pollOnce();
  await settle();
  expect(ran).toMatchObject([{ kind: "build", issue: 9, title: "Go", model: "sonnet" }]);
});

test("a very long first line still fits in GitHub's title", async () => {
  press({ kind: "ticket", repo: APP, text: "x".repeat(300) });
  await app.pollOnce();
  expect(github.issues.get(`${APP}#9`)!.title).toHaveLength(200);
  expect(app.board.ticket(APP, 9)!.body).toBe("x".repeat(300));
});

// Labels

test("a size moves a ticket to Ready at once, and GitHub follows", async () => {
  github.issues.get(`${APP}#5`)!.labels = [{ name: "bug" }, { name: "bellhop:size-small" }];
  await app.pollOnce();
  press({ kind: "ready", repo: APP, issue: 5, size: "large" });
  expect(card(5)).toMatchObject({ stage: "ready", size: "large" });
  await app.pollOnce();
  expect(github.labels(APP, 5).sort()).toEqual(["bellhop:ready", "bellhop:size-large", "bug"]);
  press({ kind: "unready", repo: APP, issue: 5 });
  await app.pollOnce();
  expect(github.labels(APP, 5).sort()).toEqual(["bellhop:size-large", "bug"]);
  expect(card(5).stage).toBe("planning");
});

test("a change GitHub does not take now is kept, over a restart too", async () => {
  github.before = (call) => {
    if (call.startsWith("add")) throw new Error("502");
  };
  press({ kind: "ready", repo: APP, issue: 5, size: "small" });
  await app.pollOnce();
  await restart();
  expect(card(5).stage).toBe("ready");
  github.before = () => {};
  await app.pollOnce();
  expect(github.labels(APP, 5)).toContain("bellhop:ready");
  expect(query("SELECT count(*) FROM outbox")).toBe(0);
});

// Questions

test("a question gets an answer, and nothing is written to GitHub", async () => {
  const { ask } = press({ kind: "ask", repo: null, text: "Why SQLite?" });
  await settle();
  expect(app.board.ask(ask!)).toMatchObject({
    card: { title: "Why SQLite?", repo: null, needsYou: false, job: { state: "answered", model: "sonnet" } },
    messages: [{ from: "me", text: "Why SQLite?" }, { from: "bellhop", text: "Because." }],
  });
  press({ kind: "ask", repo: null, ask, text: "And why not files?" });
  await settle();
  expect(said.at(-1)).toEqual(["me: Why SQLite?", "bellhop: Because.", "me: And why not files?"]);
  expect(app.board.board().asks).toHaveLength(1);
  expect(github.writes).toEqual([]);
});

test("Claude's question can be answered", async () => {
  runJob = async () => ({ state: "blocked", code: "CLAUDE_BLOCKED", summary: "", question: "Which one?", options: '["a","b"]' });
  const { ask } = press({ kind: "ask", repo: APP, text: "Compare them" });
  await settle();
  const page = app.board.ask(ask!)!;
  expect(page.card).toMatchObject({ needsYou: true, can: ["answer", "retry"], job: { options: ["a", "b"] } });
  runJob = async () => answered;
  press({ kind: "answer", job: page.card.job.id, text: "a" });
  await settle();
  expect(said.at(-1)).toEqual(["me: Compare them", "bellhop: Which one?", "me: a"]);
  expect(() => press({ kind: "answer", job: page.card.job.id, text: "b" })).toThrow(/newer/);
});

test("two questions can wait at the same time", () => {
  press({ kind: "ask", repo: APP, text: "one" });
  press({ kind: "ask", repo: APP, text: "two" });
  expect(app.board.board()).toMatchObject({ queued: 2, asks: [{ title: "two" }, { title: "one" }] });
});

// Builds, fixes and refusals

test("two Build presses make one job", async () => {
  const id = randomUUID();
  press({ kind: "build", repo: APP, issue: 5 }, id);
  press({ kind: "build", repo: APP, issue: 5 }, id);
  expect(() => build(5)).toThrow("This ticket already has a queued job.");
  await settle();
  expect(ran).toHaveLength(1);
});

test("the model follows the size, and I can pick another", async () => {
  github.addIssue(APP, 9, "Big", null, ["bellhop:size-large"]);
  await app.pollOnce();
  build(9);
  build(5, { model: "haiku" });
  await settle();
  expect(ran.map((j) => [j.model, j.size])).toEqual([["opus", "large"], ["haiku", null]]);
  expect(() => build(7, { model: "--bare" })).toThrow(/not one of the choices/);
});

test("actions that do not fit are refused and change nothing", async () => {
  github.addPr(APP, 60, "bellhop/issue-5-x");
  await app.pollOnce();
  const refused: [Action, RegExp][] = [
    [{ kind: "build", repo: APP, issue: 5 }, /PR #60 is already open/],
    [{ kind: "build", repo: APP, issue: 99 }, /does not know/],
    [{ kind: "build", repo: "owner/other", issue: 5 }, /not on Bellhop's list/],
    [{ kind: "ticket", repo: "owner/other", text: "x" }, /not on Bellhop's list/],
    [{ kind: "ask", repo: "owner/other", text: "x" }, /not on Bellhop's list/],
    [{ kind: "fix", repo: APP, issue: 7, text: "x" }, /nothing to fix/],
    [{ kind: "stop", job: 1 }, /not queued or running/],
    [{ kind: "retry", job: 1 }, /no such job/],
    [{ kind: "unready", repo: APP, issue: 7 }, /not in Ready/],
  ];
  for (const [action, message] of refused) expect(() => press(action)).toThrow(message);
  expect(query("SELECT (SELECT count(*) FROM jobs) + (SELECT count(*) FROM actions) + (SELECT count(*) FROM outbox)")).toBe(0);
});

test("fix works on the PR's branch and stops at the limit", async () => {
  github.addPr(APP, 60, "bellhop/issue-5-x");
  await app.pollOnce();
  runJob = async () => ({ ...built, pr_url: `https://github.com/${APP}/pull/60` });
  for (const n of [1, 2, 3]) {
    press({ kind: "fix", repo: APP, issue: 5, text: `round ${n}` });
    await settle();
  }
  expect(ran.map((j) => [j.fix_round, j.branch])).toEqual([1, 2, 3].map((n) => [n, "bellhop/issue-5-x"]));
  expect(() => press({ kind: "fix", repo: APP, issue: 5, text: "more" })).toThrow(/limit is 3/);
});

test("trying again keeps the conversation and can use another model", async () => {
  runJob = async () => ({ state: "failed", code: "MAX_TURNS", summary: "Too long." });
  build(5, { text: "with tests" });
  await settle();
  expect(card(5)).toMatchObject({ stage: "planning", needsYou: true });
  runJob = async () => built;
  press({ kind: "retry", job: 1, text: "smaller", model: "opus" });
  await settle();
  expect(ran[1]).toMatchObject({ id: 2, kind: "build", model: "opus" });
  expect(said[1]).toEqual(["me: with tests", "bellhop: Too long.", "me: smaller"]);
  expect(() => press({ kind: "retry", job: 2 })).toThrow(/finished/);
});

test("a failed check makes a draft that needs me", async () => {
  runJob = async () => ({ ...built, code: "CHECK_FAILED", pr_url: `https://github.com/${APP}/pull/60` });
  build(5);
  startWorker();
  await expect.poll(() => card(5).pr).toMatchObject({ number: 60, draft: true });
});

// The queue

test("steps and check results are on the ticket, and secrets in them are hidden", async () => {
  runJob = async (_job, _signal, { onStep, onCheck, ticket }) => {
    expect(ticket).toMatchObject({ title: "Issue 5", approved: true });
    onStep("clone", "running");
    onStep("clone", "done");
    onStep("check", "running");
    onCheck({ command: "npm test", exit_code: 1, seconds: 3, passed: 1, failed: 1, skipped: 0, output_tail: "bad SECRET" });
    return { ...built, state: "failed", code: "SETUP_FAILED" };
  };
  press({ kind: "build", repo: APP, issue: 5 });
  await settle();
  const [job] = app.board.ticket(APP, 5)!.jobs;
  expect(job!.steps!.map((s) => `${s.name} ${s.state}`)).toEqual(["clone done", "check failed"]);
  expect(job!.check).toMatchObject({ exitCode: 1, failed: 1, output: "bad [hidden]" });
});

test("a follow-up is filed once, and only when I say so", async () => {
  runJob = async () => ({ ...built, follow_ups: JSON.stringify([{ title: "Slow\nquery", body: "In db.ts" }]) });
  press({ kind: "build", repo: APP, issue: 5 });
  await settle();
  expect(github.issues.size).toBe(3);
  const { id } = app.board.ticket(APP, 5)!.jobs[0]!;
  press({ kind: "followup", job: id, index: 0 });
  await settle();
  expect([...github.issues.values()].at(-1)).toMatchObject({ title: "Slow query", body: expect.stringContaining("In db.ts") });
  expect(() => press({ kind: "followup", job: id, index: 0 })).toThrow("filed already");
  expect(() => press({ kind: "followup", job: id, index: 5 })).toThrow();
  expect(github.issues.size).toBe(4);
});

test("an issue GitHub leaves open after a merge is closed once", async () => {
  github.addPr(APP, 50, "bellhop/issue-5-x");
  await app.pollOnce();
  github.addPr(APP, 50, "bellhop/issue-5-x", { state: "closed", merged_at: new Date(now).toISOString() });
  await app.pollOnce();
  expect(github.issues.get(`${APP}#5`)!.closed).toBeFalsy();
  await app.pollOnce();
  expect(github.issues.get(`${APP}#5`)!.closed).toBe(true);
  github.issues.get(`${APP}#5`)!.closed = false; // I open it again
  await app.pollOnce();
  await app.pollOnce();
  expect(github.issues.get(`${APP}#5`)!.closed).toBe(false);
});

test("stop kills a running job, and what it returns later is ignored", async () => {
  let killed = false;
  runJob = (_, signal) =>
    new Promise((resolve) =>
      signal.addEventListener("abort", () => {
        killed = true;
        resolve(built);
      }),
    );
  build(5);
  startWorker();
  await untilRunning();
  press({ kind: "stop", job: 1 });
  await settle();
  expect(killed).toBe(true);
  expect(card(5)).toMatchObject({ job: { state: "stopped" }, pr: null, needsYou: false });
});

test("a queued job can be stopped before it starts", async () => {
  build(5);
  press({ kind: "stop", job: 1 });
  await settle();
  expect(ran).toEqual([]);
  expect(texts(5)).toEqual(["bellhop: You stopped it before it started."]);
});

test("a job cut off by a restart is interrupted, not rerun", async () => {
  runJob = untilAborted;
  build(5);
  startWorker();
  await untilRunning();
  await restart();
  await settle();
  expect(ran).toHaveLength(1);
  expect(card(5)).toMatchObject({ needsYou: true, job: { state: "failed", code: "INTERRUPTED" } });
});

test("jobs run one at a time, oldest first", async () => {
  let active = 0;
  runJob = async () => {
    expect(++active).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return answered;
  };
  for (const n of [7, 5]) build(n);
  await settle();
  expect(ran.map((j) => j.issue)).toEqual([7, 5]);
});

test("the daily cap turns jobs away, and children wait for tomorrow", async () => {
  config.max_jobs_per_day = 1;
  const job = { repo: APP, notes: "", title: "", model: "opus" };
  press({ kind: "ask", repo: null, text: "one" });
  press({ kind: "ask", repo: null, text: "two" });
  app.queue.add({ ...job, issue: 8, kind: "build", parent_issue: 5 });
  startWorker();
  await expect.poll(() => app.queue.forTicket(APP, 8)[0]?.not_before).toBe("2026-06-02T05:00:00.000Z");
  expect(app.board.board()).toMatchObject({ today: { used: 1, cap: 1 }, asks: [{ job: { code: "DAILY_CAP" } }, { job: { code: "OK" } }] });

  now = Date.parse("2026-06-02T05:00:00Z");
  await app.pollOnce();
  await settle();
  expect(ran.map((j) => j.kind)).toEqual(["run", "build"]);
});

test("I can pause the queue and resume it, over a restart too", async () => {
  press({ kind: "pause" });
  build(5);
  expect(app.queue.claim()).toBeUndefined();
  await restart();
  expect(app.board.board().pause).toEqual({ reason: "OWNER" });
  press({ kind: "resume" });
  await settle();
  expect(ran).toHaveLength(1);
});

test("paused: true in the config starts nothing, and the button cannot undo it", () => {
  config.paused = true;
  build(5);
  expect(app.queue.claim()).toBeUndefined();
  expect(() => press({ kind: "resume" })).toThrow(/config file/);
});

test("a refused Claude token pauses the queue until a restart", async () => {
  runJob = async () => ({ state: "blocked", code: "AUTH_FAILED" });
  build(5);
  await settle();
  expect(app.board.board().pause).toEqual({ reason: "AUTH_FAILED", token: "Claude" });
  expect(() => press({ kind: "resume" })).toThrow(/Renew the token/);
  await restart();
  expect(app.board.board().pause).toBeNull();
});

test("when GitHub refuses its token, the running service pauses and says so", async () => {
  github.before = () => {
    throw new AuthError("GitHub refused the token");
  };
  const abort = new AbortController();
  const running = app.run(abort.signal);
  await expect.poll(() => app.board.board().pause).toEqual({ reason: "AUTH_FAILED", token: "GitHub" });
  abort.abort();
  await running;
});

test("the usage limit pauses everything, then the job runs again by itself, once", async () => {
  runJob = async () => ({ state: "blocked", code: "USAGE_LIMIT", summary: "Limit.", resumeAt: new Date(now + HOUR).toISOString() });
  build(5);
  await settle();
  build(7);
  await app.pollOnce();
  expect(ran).toHaveLength(1);
  expect(card(5)).toMatchObject({ needsYou: false, job: { requeueAt: "2026-06-01T18:00:00.000Z" } });
  await restart();
  expect(app.board.board().pause).toEqual({ reason: "USAGE_LIMIT", resumeAt: "2026-06-01T18:00:00.000Z" });

  startWorker();
  now += HOUR;
  await app.pollOnce();
  await expect.poll(() => ran.map((j) => j.issue)).toEqual([5, 5]); // the older job goes first
  await expect.poll(() => card(5).needsYou).toBe(true);

  runJob = async () => built;
  now += HOUR;
  await app.pollOnce();
  await settle();
  expect(ran.map((j) => j.issue)).toEqual([5, 5, 7]);
});

test("a job waiting out the limit can be stopped, or started now", async () => {
  runJob = async () => ({ state: "blocked", code: "USAGE_LIMIT", resumeAt: new Date(now + HOUR).toISOString() });
  build(5);
  await settle();
  expect(card(5).can).toEqual(expect.arrayContaining(["retry", "stop"]));
  press({ kind: "stop", job: 1 });
  press({ kind: "resume" });
  build(7);
  await settle();
  runJob = async () => built;
  press({ kind: "resume" });
  await settle();
  expect(ran.map((j) => j.issue)).toEqual([5, 7, 7]);
  expect(card(5).job!.state).toBe("stopped");
});

test("a full disk pauses the queue until there is room", async () => {
  freeBytes = 4e9;
  build(5);
  expect(app.queue.claim()).toBeUndefined();
  expect(app.board.board().pause).toEqual({ reason: "LOW_DISK" });
  freeBytes = 6e9;
  await settle();
  expect(ran).toHaveLength(1);
});

test("an unexpected error fails the job without leaking details, and the next one runs", async () => {
  runJob = async (job) => {
    if (job.issue === 5) throw new Error("private detail");
    return built;
  };
  build(5);
  build(7);
  await settle();
  expect(card(5).job).toMatchObject({ state: "failed", code: "INTERNAL_ERROR" });
  expect(texts(5).join()).not.toContain("private detail");
  expect(logs.join()).toContain("private detail");
  expect(ran).toHaveLength(2);
});

// Safety and upkeep

test("secrets never reach the app, the database or GitHub", async () => {
  runJob = async () => ({ state: "blocked", code: "CLAUDE_BLOCKED", summary: "It is SECRET.", question: "SECRET?", options: '["SECRET"]' });
  press({ kind: "ask", repo: null, text: "my SECRET" });
  press({ kind: "ticket", repo: APP, text: "SECRET\nSECRET" });
  await settle();
  expect(JSON.stringify([app.board.board(), app.board.ask(1)])).not.toContain("SECRET");
  expect(JSON.stringify([...github.issues.values()])).not.toContain("SECRET");
  expect(app.board.ask(1)!.messages.at(-1)!.text).toBe("It is [hidden].\n\n[hidden]?");
});

test("the board says how full the plan is and when the token runs out", async () => {
  runJob = async (_, __, { onLimit }) => {
    onLimit({ status: "allowed", window: "five_hour", used: 0.4, resetsAt: null });
    return answered;
  };
  github.expires = new Date(now + 3 * DAY).toISOString();
  press({ kind: "ask", repo: null, text: "x" });
  await settle();
  expect(app.board.board()).toMatchObject({ limit: { used: 0.4 }, problems: [expect.stringMatching(/in 3 days/)] });
});

test("a rebuilt server replays nothing and brings tickets back", async () => {
  press({ kind: "ready", repo: APP, issue: 5, size: "small" });
  build(7);
  await app.pollOnce();
  await app.close();
  rmSync(dir, { recursive: true });
  app = open();
  await app.pollOnce();
  await settle();
  expect(card(5)).toMatchObject({ stage: "ready", size: "small" });
  expect(ran).toEqual([]);
});

test("a rate limit keeps changes for later", async () => {
  github.before = (call) => {
    if (call.startsWith("create")) throw new RateLimitError(0);
  };
  press({ kind: "ticket", repo: APP, text: "Later" });
  await expect.poll(() => logs.join()).toContain("rate limit");
  github.before = () => {};
  await app.pollOnce();
  expect(card(9).title).toBe("Later");
});

test("a database from before the app keeps its jobs", async () => {
  await app.close();
  const path = join(dir, "bellhop.db");
  const { MIGRATIONS } = await import("../src/queue/db.js");
  for (const name of readdirSync(dir).filter((n) => n.startsWith("bellhop.db"))) rmSync(join(dir, name));
  const old = new Database(path);
  for (const sql of MIGRATIONS.slice(0, 2)) old.exec(sql);
  old.pragma("user_version = 2");
  old.exec(`INSERT INTO jobs (id, repo, issue, kind, state, code, trigger_id, title, command_text, created_at, status_updated_at)
      VALUES (4, '${APP}', 5, 'build', 'failed', 'TIMEOUT', 'comment:1', 'Old', '/bellhop build', '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z');
    INSERT INTO checks (job_id, command, exit_code, seconds, output_tail) VALUES (4, 'npm test', 1, 2, '');`);
  old.close();
  app = open();
  await app.pollOnce();
  expect(card(5).job).toMatchObject({ id: 4, code: "TIMEOUT" });
  expect(query("SELECT count(*) FROM pragma_foreign_key_check")).toBe(0);
  build(5);
  expect(card(5).job!.id).toBe(5);
});

test("only one Bellhop can use the folder, even from another process", async () => {
  expect(() => open()).toThrow(/already running/);
  const tryLock = `
    const db = new (require("better-sqlite3"))(${JSON.stringify(join(dir, "bellhop.lock"))}, { timeout: 0 });
    try { db.exec("BEGIN EXCLUSIVE"); console.log("free"); } catch (e) { console.log(e.code); }`;
  const other = () => execFileSync(process.execPath, ["-e", tryLock], { encoding: "utf8" }).trim();
  expect(other()).toBe("SQLITE_BUSY");
  await app.close();
  expect(other()).toBe("free");
});

test("backs up and cleans up once a day, and keeps seven copies", async () => {
  for (let i = 0; i < 9; i++) {
    await app.pollOnce();
    now += DAY;
  }
  const names = readdirSync(join(dir, "backups"));
  expect(names).toHaveLength(7);
  expect(names[0]).toBe("bellhop-2026-06-03.db");
  expect(existsSync(join(dir, "backups", "bellhop-2026-06-09.db"))).toBe(true);
  expect(newDays).toBe(9);
});

test("a restored backup brings back the talk, and starts nothing by itself", async () => {
  press({ kind: "ask", repo: null, text: "Old question" });
  await settle();
  await stopWorker!();
  stopWorker = undefined;
  // At the time of the backup: a build waits, one waits for the plan's limit, a ticket and labels are on their way.
  build(5);
  build(7);
  const other = app.queue.claim()!;
  app.queue.finish(other.id, { state: "blocked", code: "USAGE_LIMIT", summary: "Limit", resumeAt: new Date(now + HOUR).toISOString() });
  app.queue.resume();
  github.before = () => {
    throw new Error("GitHub is away");
  };
  press({ kind: "ticket", repo: APP, text: "New ticket" });
  press({ kind: "ready", repo: APP, issue: 8, size: "small" });
  await app.close();
  const copy = join(dir, "copy.db");
  copyFileSync(join(dir, "bellhop.db"), copy);

  // Then all of that happens, and more.
  github.before = () => {};
  app = open();
  press({ kind: "ask", repo: null, text: "New question" });
  await settle();
  await stopWorker!();
  stopWorker = undefined;
  expect([...github.issues.values()].filter((one) => one.title === "New ticket")).toHaveLength(1);
  await expect(restore(dir, copy, now)).rejects.toThrow(/already running/);
  await app.close();

  const { before, stopped, held } = await restore(dir, copy, now);
  expect({ stopped, held }).toEqual({ stopped: 2, held: 1 });
  ran = [];
  now += 2 * DAY;
  app = open();
  await settle();
  await app.pollOnce();
  expect(ran).toEqual([]);
  expect(app.board.board().asks.map((ask) => ask.title)).toEqual(["Old question"]);
  expect([...github.issues.values()].filter((one) => one.title === "New ticket")).toHaveLength(1);
  expect(app.board.board().filing).toMatchObject([{ title: "New ticket", error: expect.stringContaining("backup") }]);
  await stopWorker!();
  stopWorker = undefined;
  await app.close();

  // And back again
  await restore(dir, before!, now);
  app = open();
  expect(app.board.board().asks.map((ask) => ask.title)).toContain("New question");
});

test("a damaged backup changes nothing", async () => {
  build(5);
  await app.close();
  const bad = join(dir, "bad.db");
  writeFileSync(bad, "not a database");
  await expect(restore(dir, bad, now)).rejects.toThrow(/damaged/);
  new Database(bad + "2").close();
  await expect(restore(dir, bad + "2", now)).rejects.toThrow();
  await expect(restore(dir, join(dir, "none.db"), now)).rejects.toThrow(/there is no/);
  expect(readdirSync(dir).filter((name) => name.includes("restoring"))).toEqual([]);
  app = open();
  expect(app.queue.count("queued")).toBe(1);
});

test("a damaged database is kept too, when a backup takes its place", async () => {
  await app.pollOnce();
  await app.close();
  const [copy] = readdirSync(join(dir, "backups"));
  writeFileSync(join(dir, "bellhop.db"), "broken");
  const { before } = await restore(dir, join(dir, "backups", copy!), now);
  expect(readFileSync(before!, "utf8")).toBe("broken");
  app = open();
  expect(app.board.board().tickets).toHaveLength(3);
});

// Reviews on the board

test("a build under review is in Reviewing, and its result stays on the ticket", async () => {
  let go = () => {};
  const review = { failure: null, model: "opus", summary: "Fine, SECRET.", fixed: ["a"], open: ["b"] };
  runJob = async (_, __, context) => {
    context.onStep("check", "running");
    context.onStep("check", "done");
    context.onStep("review", "running");
    await new Promise<void>((resolve) => (go = resolve));
    return { ...built, review: JSON.stringify(review) };
  };
  build(5);
  startWorker();
  await expect.poll(() => card(5).stage).toBe("reviewing");
  expect(card(5).can).toEqual(["stop"]);
  go();
  await settle();
  expect(card(5)).toMatchObject({ stage: "pr", job: { review: { ...review, summary: "Fine, [hidden]." } } });
});

test("a review that hits the limit pauses the queue, but the build is done", async () => {
  runJob = async () => ({ ...built, resumeAt: new Date(now + HOUR).toISOString() });
  build(5);
  await settle();
  expect(card(5).job).toMatchObject({ state: "pr_open", requeueAt: null });
  expect(app.board.board().pause).toMatchObject({ reason: "USAGE_LIMIT" });
});

// Notifications

const PHONE = "https://web.push.apple.com/phone";
const LAPTOP = "https://fcm.googleapis.com/fcm/send/laptop";
const turnOn = (endpoint: string) => press({ kind: "notify", endpoint, keys: { p256dh: "a", auth: "b" } });
const news = () => sent.map(({ notice }) => `${notice.title}: ${notice.body} ${notice.url}`);

test.each<[string, Partial<JobResult>, string]>([
  ["ready", {}, "app #5: The pull request is ready for you."],
  ["with failing checks", { code: "CHECK_FAILED" }, "app #5: The pull request is open, but the checks fail."],
  ["a question", { state: "blocked", code: "CLAUDE_BLOCKED", question: "Private?" }, "app #5: Claude has a question for you."],
  ["blocked", { state: "blocked", code: "NO_CHANGES" }, "app #5: The build stopped and needs you."],
  ["failed", { state: "failed", code: "MAX_TURNS" }, "app #5: The build failed."],
])("tells every device that a build is %s, with nothing private", async (_, result, text) => {
  turnOn(PHONE);
  turnOn(LAPTOP);
  turnOn(PHONE); // twice is still one device
  runJob = async () => ({ ...built, summary: "Private.", ...result }) as JobResult;
  build(5);
  await settle();
  expect(sent.map((s) => s.to).sort()).toEqual([LAPTOP, PHONE]);
  expect(new Set(news())).toEqual(new Set([`${text} /ticket/${APP}/5`]));
  expect(JSON.stringify(sent)).not.toMatch(/Private|Issue 5/);
});

test("questions: only one from Claude is news, and what I stop is not", async () => {
  turnOn(PHONE);
  press({ kind: "ask", repo: null, text: "Private?" });
  await settle();
  runJob = async () => ({ state: "blocked", code: "CLAUDE_BLOCKED", question: "Which?" });
  press({ kind: "ask", repo: APP, text: "Private?" });
  await settle();
  expect(news()).toEqual(["Question about app: Claude has a question for you. /ask/2"]);
  runJob = untilAborted;
  build(5);
  await untilRunning();
  press({ kind: "stop", job: card(5).job!.id });
  await settle();
  expect(sent).toHaveLength(1);
});

test("a limit that pauses the queue is told once, over a restart too, and so is its end", async () => {
  turnOn(PHONE);
  runJob = async () => ({ state: "blocked", code: "USAGE_LIMIT", summary: "Limit.", resumeAt: new Date(now + HOUR).toISOString() });
  build(5);
  await settle();
  await restart();
  await app.pollOnce();
  expect(news()).toEqual(["Bellhop: The queue is paused: your Claude limit was reached. /"]);
  now += HOUR;
  await app.pollOnce();
  expect(news().at(-1)).toBe("Bellhop: The queue is running again. /");
  expect(sent).toHaveLength(2);
});

test("my own pause and resume are no news", async () => {
  turnOn(PHONE);
  press({ kind: "pause" });
  press({ kind: "resume" });
  freeBytes = 1;
  app.queue.claim();
  press({ kind: "pause" });
  press({ kind: "resume" });
  freeBytes = 1e12;
  app.queue.claim();
  expect(news().slice(0, 1)).toEqual(["Bellhop: The queue is paused: the server is low on space. /"]);
});

test("a job cut off by a restart is told", async () => {
  turnOn(PHONE);
  runJob = untilAborted;
  build(5);
  startWorker();
  await untilRunning();
  await restart();
  expect(news()).toEqual([`app #5: The build failed. /ticket/${APP}/5`]);
});

test("a device that is gone is forgotten, one turned off hears nothing, and a test goes to one", async () => {
  turnOn(PHONE);
  turnOn(LAPTOP);
  press({ kind: "testnotify", endpoint: LAPTOP });
  await expect.poll(() => sent.map((s) => s.to)).toEqual([LAPTOP]);
  press({ kind: "unnotify", endpoint: LAPTOP });
  deliver = () => {
    throw new Gone();
  };
  build(5);
  await settle();
  await expect.poll(() => query("SELECT count(*) FROM push_subscriptions")).toBe(0);
  expect(sent).toHaveLength(1);
  expect(() => press({ kind: "testnotify", endpoint: PHONE })).toThrow(/no longer knows/);
});

test.each([
  "http://fcm.googleapis.com/x", "https://fcm.googleapis.com.evil.com/x", "https://fcm.googleapis.com:8080/x", "https://127.0.0.1/x",
  "https://a@fcm.googleapis.com/x", "https://evil.com/push.apple.com", "https://169.254.169.254/",
])("the server sends to push services only, not to %s", (endpoint) => {
  expect(() => turnOn(endpoint)).toThrow();
});

// History

test("history counts how builds ended, by model and size", async () => {
  const usage = { input_tokens: 1000, output_tokens: 200 };
  runJob = async (job) => {
    now += job.issue === 5 ? 60_000 : 180_000;
    return { ...built, ...usage, pr_url: job.pr_url ?? `https://github.com/${APP}/pull/${job.issue}0` };
  };
  for (const n of [5, 7]) {
    github.addPr(APP, n * 10, `bellhop/issue-${n}-x`);
    build(n);
  }
  await settle();
  press({ kind: "fix", repo: APP, issue: 5, text: "More" });
  await settle();
  github.addPr(APP, 50, "bellhop/issue-5-x", { state: "closed", merged_at: new Date(now).toISOString() });
  await app.pollOnce();
  runJob = async () => ({ state: "failed", code: "MAX_TURNS" });
  build(8);
  await settle();
  const page = app.board.history(7)!;
  expect(page.rows).toMatchObject([
    { kind: "build", model: "sonnet", jobs: 3, merged: 1, fixed: 1, failed: 1, stopped: 0, seconds: 120, tokens: 1200 },
    { kind: "fix", jobs: 1, merged: 0, seconds: 60 },
  ]);
  expect(page).toMatchObject({ total: 4, jobs: [{ issue: 8, state: "failed" }, { kind: "fix" }, { issue: 7, merged: false }, { issue: 5, merged: true, title: "Issue 5" }] });
  now += 8 * DAY;
  expect(app.board.history(7)!.total).toBe(0);
  expect(app.board.history(30)!.total).toBe(4);
  expect(app.board.history(9999)).toBeUndefined();
});
