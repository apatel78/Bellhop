import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, test } from "vitest";
import { App } from "../src/app.js";
import type { Config } from "../src/config/config.js";
import { AuthError, GoneError, RateLimitError } from "../src/github/client.js";
import { createRedactor } from "../src/log.js";
import type { Job, JobResult } from "../src/queue/queue.js";
import { FakeGitHub } from "./fake-github.js";
import { testConfig } from "./helpers.js";

const APP = "owner/app";
const INBOX = "owner/inbox";
const HOUR = 60 * 60 * 1000;

let now: number;
let dir: string;
let github: FakeGitHub;
let config: Config;
let logs: string[];
let app: App;
let runJob: (job: Job, signal: AbortSignal) => Promise<JobResult>;
let ran: Job[];
let freeBytes: number;
let newDays: number;
let stopWorker: (() => Promise<void>) | undefined;

const done: JobResult = { state: "pr_open", code: "OK", summary: "Did it.", pr_url: `https://github.com/${APP}/pull/6` };

beforeEach(async () => {
  now = Date.parse("2026-06-01T17:00:00Z"); // noon in Chicago
  dir = mkdtempSync(join(tmpdir(), "bellhop-"));
  github = new FakeGitHub(() => now);
  for (const n of [5, 7, 8]) github.addIssue(APP, n, `Issue ${n}`, "Please.");
  github.addIssue(INBOX, 3, "Question");
  config = testConfig();
  logs = [];
  ran = [];
  freeBytes = 1e12;
  newDays = 0;
  runJob = async () => done;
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
    runJob: (job, signal) => {
      ran.push(job);
      return runJob(job, signal);
    },
    redact: createRedactor(["SECRET"]),
    log: (line) => logs.push(line),
    now: () => now,
    freeBytes: () => freeBytes,
    onNewDay: async () => void newDays++,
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

/** Starts the worker if needed, and waits until nothing is queued or running and all is posted. */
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

const untilRunning = () => expect.poll(() => query("SELECT count(*) n FROM jobs WHERE state = 'running'")).toBe(1);
const untilAborted = (_: Job, signal: AbortSignal) =>
  new Promise<JobResult>((_, reject) => signal.addEventListener("abort", () => reject(new Error("killed"))));

test("a build goes from comment to finished report", async () => {
  github.say(APP, 5, "/bellhop build with tests");
  await app.pollOnce();
  expect(github.labels(APP, 5)).toEqual(["bellhop:queued"]);
  expect(github.body(APP, 5)).toMatch(/^Please\.\n\n<!-- bellhop-status -->\nJob: 1\nState: queued\n/);

  await settle();
  expect(ran).toMatchObject([{ kind: "build", notes: "with tests", title: "Issue 5" }]);
  expect(github.labels(APP, 5)).toEqual(["bellhop:pr-open"]);
  expect(github.body(APP, 5)).toContain("State: pr_open\nIssues: none\nCode: OK\n");
  expect(github.body(APP, 5).match(/bellhop-status/g)).toHaveLength(2);
  expect(github.replies(APP, 5).map((r) => r.split("\n")[0])).toEqual([
    "Bellhop #1: queued.",
    "Bellhop #1: running.",
    "Bellhop #1: pr_open.",
  ]);
});

test("label plus comment makes one job, and the label is gone once claimed", async () => {
  github.label(APP, 5);
  github.say(APP, 5, "/bellhop build");
  await app.pollOnce();
  expect(query("SELECT count(*) FROM jobs")).toBe(1);
  expect(github.replies(APP, 5)).toContain("Job 1 is already queued for this issue.");
  expect(github.labels(APP, 5)).toContain("bellhop");
  await settle();
  expect(github.labels(APP, 5)).toEqual(["bellhop:pr-open"]);
});

test("other labels are never touched", async () => {
  github.addIssue(APP, 9, "Child", null, ["bug", "bellhop:proposed", "bellhop:failed"]);
  github.say(APP, 9, "/bellhop build");
  await app.pollOnce();
  expect(github.labels(APP, 9)).toEqual(["bug", "bellhop:queued"]);
});

test("nothing repeats after a restart, and commands posted meanwhile run", async () => {
  github.say(APP, 5, "/bellhop build");
  await settle();
  await restart();
  now += HOUR;
  github.say(APP, 7, "/bellhop build");
  await settle();
  expect(ran.map((j) => j.issue)).toEqual([5, 7]);
});

test("a job cut off by a restart is interrupted, not rerun", async () => {
  runJob = untilAborted;
  github.say(APP, 5, "/bellhop build");
  await app.pollOnce();
  startWorker();
  await untilRunning();
  await restart();
  await settle();
  expect(ran).toHaveLength(1);
  expect(github.body(APP, 5)).toContain("State: failed\nIssues: none\nCode: INTERRUPTED\n");
  expect(github.labels(APP, 5)).toEqual(["bellhop:failed"]);
});

test("stop kills a running job, and what it returns later is ignored", async () => {
  let killed = false;
  runJob = (_, signal) =>
    new Promise((resolve) =>
      signal.addEventListener("abort", () => {
        killed = true;
        resolve(done);
      }),
    );
  github.say(APP, 5, "/bellhop build");
  await app.pollOnce();
  startWorker();
  await untilRunning();
  github.say(APP, 5, "/bellhop stop");
  await app.pollOnce();
  await settle();
  expect(killed).toBe(true);
  expect(github.body(APP, 5)).toContain("State: stopped");
  expect(github.body(APP, 5)).toContain("PR: none");
});

test("stop cancels a queued job, and says so when there is none", async () => {
  github.label(APP, 5);
  await app.pollOnce();
  github.say(APP, 5, "/bellhop stop");
  github.say(APP, 7, "/bellhop stop");
  await app.pollOnce();
  expect(github.labels(APP, 5)).toEqual(["bellhop:stopped"]);
  expect(github.replies(APP, 7)[0]).toContain("nothing to stop");
  await settle();
  expect(ran).toEqual([]);
});

test("stop on a parent stops its children", async () => {
  const child = { repo: APP, issue: 7, kind: "build" as const, trigger_id: "c", notes: "", title: "", command_text: "" };
  app.queue.add({ ...child, parent_issue: 5 });
  app.queue.add({ ...child, issue: 8, trigger_id: "d" });
  github.say(APP, 5, "/bellhop stop");
  await app.pollOnce();
  expect(app.queue.latest(APP, 7)?.state).toBe("stopped");
  expect(app.queue.latest(APP, 8)?.state).toBe("queued");
});

test("retry reruns a blocked job with the old and new notes", async () => {
  runJob = async () => ({ state: "blocked", code: "CLAUDE_BLOCKED", question: "Which color?" });
  github.say(APP, 5, "/bellhop build a button");
  await settle();
  expect(github.body(APP, 5)).toContain("Needs from you: Which color?");

  runJob = async () => done;
  github.say(APP, 5, "/bellhop retry blue");
  await app.pollOnce();
  await settle();
  expect(ran[1]).toMatchObject({ id: 2, kind: "build", notes: "a button\n\nblue" });

  github.say(APP, 5, "/bellhop retry");
  await app.pollOnce();
  expect(github.replies(APP, 5).at(-1)).toContain("nothing to retry");
});

test("a build with an open PR gets the link and no job", async () => {
  github.addPr(APP, 6, "bellhop/issue-5-x");
  github.addPr(APP, 9, "bellhop/issue-77-x");
  github.say(APP, 5, "/bellhop build");
  github.say(APP, 7, "/bellhop build");
  await app.pollOnce();
  expect(github.replies(APP, 5)).toEqual([`There is already an open PR for this issue: https://github.com/${APP}/pull/6`]);
  expect(query("SELECT group_concat(issue) FROM jobs")).toBe("7");
});

test("fix works on the PR's issue and stops at the limit", async () => {
  github.addPr(APP, 6, "bellhop/issue-5-x");
  for (let i = 0; i < 4; i++) {
    github.say(APP, 6, `/bellhop fix round ${i}`);
    await app.pollOnce();
    await settle();
  }
  expect(ran.map((j) => [j.issue, j.fix_round, j.branch])).toEqual([1, 2, 3].map((n) => [5, n, "bellhop/issue-5-x"]));
  expect(github.body(APP, 5)).toContain("State: blocked\nIssues: none\nCode: FIX_LIMIT");
});

test("retrying a fix whose PR was closed only gets a reply", async () => {
  runJob = async () => ({ state: "failed", code: "TIMEOUT" });
  github.addPr(APP, 6, "bellhop/issue-5-x");
  github.say(APP, 6, "/bellhop fix it");
  await settle();
  github.addPr(APP, 6, "bellhop/issue-5-x", "closed");
  github.say(APP, 5, "/bellhop retry");
  await app.pollOnce();
  expect(github.replies(APP, 5).at(-1)).toContain("no longer open");
});

test("status repeats the block, from the issue itself if the database has none", async () => {
  github.say(INBOX, 3, "/bellhop status");
  github.addIssue(APP, 9, "Old", "x <!-- bellhop-status -->\nJob: 40\n<!-- /bellhop-status -->");
  github.say(APP, 9, "/bellhop status");
  github.say(APP, 5, "/bellhop build");
  github.say(APP, 5, "/bellhop status");
  await app.pollOnce();
  expect(github.replies(INBOX, 3)).toEqual(["Bellhop has no job on this issue."]);
  expect(github.replies(APP, 9)).toEqual(["<!-- bellhop-status -->\nJob: 40\n<!-- /bellhop-status -->"]);
  expect(github.replies(APP, 5).at(-1)).toContain("Job: 1\nState: queued");
});

test("a wrong command gets one reply", async () => {
  github.say(APP, 5, "/bellhop deploy");
  await app.pollOnce();
  await app.pollOnce();
  expect(github.replies(APP, 5)).toHaveLength(1);
  expect(github.replies(APP, 5)[0]).toContain("/bellhop build");
});

test("the daily cap turns jobs away, but children from go wait for tomorrow", async () => {
  config.max_jobs_per_day = 1;
  github.say(APP, 5, "/bellhop build");
  github.say(APP, 7, "/bellhop build");
  await app.pollOnce();
  app.queue.add({
    repo: APP, issue: 8, kind: "build", trigger_id: "c", notes: "", title: "", command_text: "", parent_issue: 5,
  });
  startWorker();
  await expect.poll(() => app.queue.latest(APP, 8)?.not_before).toBe("2026-06-02T05:00:00.000Z");
  await app.pollOnce();
  expect(github.body(APP, 7)).toContain("Code: DAILY_CAP");
  expect(app.queue.latest(APP, 8)?.state).toBe("queued");

  now = Date.parse("2026-06-02T05:00:00Z");
  await app.pollOnce();
  await settle();
  expect(ran.map((j) => j.issue)).toEqual([5, 8]);
});

test("jobs run one at a time, oldest first", async () => {
  let active = 0;
  runJob = async () => {
    expect(++active).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return done;
  };
  for (const n of [7, 5, 8]) github.say(APP, n, "/bellhop build");
  await app.pollOnce();
  await settle();
  expect(ran.map((j) => j.issue)).toEqual([7, 5, 8]);
});

test("paused: true starts nothing", async () => {
  config.paused = true;
  github.say(APP, 5, "/bellhop build");
  await app.pollOnce();
  expect(app.queue.claim()).toBeUndefined();
});

test("a bad token pauses the queue until a restart, a timed pause survives one", async () => {
  runJob = async () => ({ state: "blocked", code: "AUTH_FAILED" });
  github.say(APP, 5, "/bellhop build");
  await settle();
  expect(app.queue.pause()).toEqual({ reason: "AUTH_FAILED", resumeAt: undefined });
  await restart();
  expect(app.queue.pause()).toBeUndefined();

  const resumeAt = new Date(now + HOUR).toISOString();
  app.queue.setPause("USAGE_LIMIT", resumeAt);
  await restart();
  expect(app.queue.pause()).toEqual({ reason: "USAGE_LIMIT", resumeAt });
  now += HOUR;
  expect(app.queue.pause()).toBeUndefined();
});

test("when GitHub refuses the token, the running service pauses", async () => {
  github.before = () => {
    throw new AuthError("GitHub refused the token");
  };
  const abort = new AbortController();
  const running = app.run(abort.signal);
  await expect.poll(() => app.queue.pause()?.reason).toBe("AUTH_FAILED");
  abort.abort();
  await running;
});

test("a report GitHub refuses is kept, retried, and holds up no other issue", async () => {
  github.before = (call) => {
    if (call === "comment 5") throw new Error("502");
  };
  github.say(APP, 5, "/bellhop build");
  github.say(APP, 7, "/bellhop build");
  await settle();
  expect(github.replies(APP, 5)).toEqual([]);
  expect(github.replies(APP, 7)).toHaveLength(3);
  expect(logs.join()).toContain("REPORT_FAILED");

  await restart(); // still there after a restart
  github.before = () => {};
  await app.pollOnce();
  expect(github.replies(APP, 5).map((r) => r.split(".")[0])).toEqual([
    "Bellhop #1: queued",
    "Bellhop #1: running",
    "Bellhop #1: pr_open",
  ]);
  expect(query("SELECT count(*) FROM outbox")).toBe(0);
});

test("a rate limit keeps reports for later; a deleted issue drops them", async () => {
  github.before = (call) => {
    if (call === "comment 5") throw new RateLimitError(0);
  };
  github.say(APP, 5, "/bellhop status");
  await app.pollOnce();
  expect(query("SELECT count(*) FROM outbox")).toBe(1);
  github.before = (call) => {
    if (call === "comment 5") throw new GoneError("deleted");
  };
  await app.pollOnce();
  expect(query("SELECT count(*) FROM outbox")).toBe(0);
});

test("my edit to the issue while Bellhop reports is kept", async () => {
  github.before = (call) => {
    if (call.startsWith("add ")) github.issues.get(`${APP}#5`)!.body = "Edited just now.";
  };
  github.say(APP, 5, "/bellhop build");
  await app.pollOnce();
  expect(github.body(APP, 5)).toMatch(/^Edited just now\.\n\n<!-- bellhop-status -->/);
});

test("secrets never reach GitHub", async () => {
  runJob = async () => ({ ...done, summary: "The token is SECRET." });
  github.say(APP, 5, "/bellhop build");
  await settle();
  expect(github.body(APP, 5)).toContain("The token is [hidden].");
  expect(github.replies(APP, 5).join() + github.body(APP, 5)).not.toContain("SECRET");
});

test("an unexpected error fails the job without leaking details, and the next one runs", async () => {
  runJob = async (job) => {
    if (job.issue === 5) throw new Error("private detail");
    return done;
  };
  github.say(APP, 5, "/bellhop build");
  github.say(APP, 7, "/bellhop build");
  await settle();
  expect(github.body(APP, 5)).toContain("State: failed\nIssues: none\nCode: INTERNAL_ERROR");
  expect(github.body(APP, 5)).not.toContain("private detail");
  expect(logs.join()).toContain("private detail");
  expect(github.body(APP, 7)).toContain("State: pr_open");
});

test("a rebuilt server marks lost jobs and replays nothing", async () => {
  github.say(APP, 7, "/bellhop build");
  await app.pollOnce();
  await app.close();
  rmSync(dir, { recursive: true });
  now += HOUR;
  app = open();
  await app.pollOnce();
  await app.pollOnce();
  expect(github.labels(APP, 7)).toEqual(["bellhop:failed"]);
  expect(github.body(APP, 7)).toContain("Code: INTERRUPTED");
  await settle();
  expect(ran).toEqual([]);

  github.say(APP, 7, "/bellhop retry");
  await app.pollOnce();
  expect(github.replies(APP, 7).at(-1)).toContain("Post the original command again");
  github.say(APP, 7, "/bellhop build");
  await settle();
  expect(ran).toHaveLength(1);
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

test("backs up once a day and keeps seven", async () => {
  for (let i = 0; i < 9; i++) {
    await app.pollOnce();
    now += 24 * HOUR;
  }
  const names = readdirSync(join(dir, "backups"));
  expect(names).toHaveLength(7);
  expect(names[0]).toBe("bellhop-2026-06-03.db");
  expect(existsSync(join(dir, "backups", "bellhop-2026-06-09.db"))).toBe(true);
});

test("the usage limit pauses everything, then the job runs again by itself, once", async () => {
  const limited = async (): Promise<JobResult> => ({
    state: "blocked",
    code: "USAGE_LIMIT",
    summary: "Limit reached.",
    resumeAt: new Date(now + HOUR).toISOString(),
  });
  runJob = limited;
  github.say(APP, 5, "/bellhop build");
  await settle();
  expect(github.body(APP, 5)).toContain(
    "Result: Limit reached. The job starts again by itself after 2026-06-01T13:00:00-05:00.\nNeeds from you: none",
  );
  github.say(APP, 7, "/bellhop build");
  await app.pollOnce();
  expect(ran).toHaveLength(1);

  now += HOUR;
  await app.pollOnce();
  await expect.poll(() => ran.map((j) => j.issue)).toEqual([5, 5]); // the older job goes first
  await expect.poll(() => app.queue.latest(APP, 5)?.state).toBe("blocked");
  await app.pollOnce();
  expect(github.body(APP, 5)).toContain("Needs from you: Comment /bellhop retry when your Claude limit has reset.");

  runJob = async () => done;
  now += HOUR;
  await app.pollOnce();
  await settle();
  expect(ran.map((j) => j.issue)).toEqual([5, 5, 7]);
});

test("a job waiting out the usage limit can be stopped, or replaced by a retry", async () => {
  runJob = async () => ({ state: "blocked", code: "USAGE_LIMIT", resumeAt: new Date(now + HOUR).toISOString() });
  github.say(APP, 5, "/bellhop build");
  await settle();
  app.queue.clearPause();
  github.say(APP, 7, "/bellhop build");
  await app.pollOnce();
  await settle();

  github.say(APP, 5, "/bellhop stop");
  github.say(APP, 7, "/bellhop retry");
  await app.pollOnce();
  expect(app.queue.latest(APP, 5)?.state).toBe("stopped");
  runJob = async () => done;
  now += HOUR;
  await app.pollOnce();
  await settle();
  expect(ran.map((j) => [j.id, j.issue])).toEqual([[1, 5], [2, 7], [3, 7]]);
});

test("a full disk pauses the queue until there is room", async () => {
  freeBytes = 4e9;
  github.say(APP, 5, "/bellhop build");
  await app.pollOnce();
  expect(app.queue.claim()).toBeUndefined();
  expect(app.queue.pause()?.reason).toBe("LOW_DISK");
  freeBytes = 6e9;
  await settle();
  expect(ran).toHaveLength(1);
});

test("daily cleanup runs once a day", async () => {
  await app.pollOnce();
  expect(newDays).toBe(1);
  now += 24 * HOUR;
  await app.pollOnce();
  expect(newDays).toBe(2);
});
