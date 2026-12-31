import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Action } from "../src/api/types.js";
import { App } from "../src/app.js";
import { requestSchema } from "../src/board/actions.js";
import { childBody, draftPlan, keep, readLinks } from "../src/board/plan.js";
import { createRedactor } from "../src/log.js";
import { merge } from "../src/orca/desk.js";
import { OrcaDown, OrcaRefused } from "../src/orca/orca.js";
import type { Said } from "../src/orca/store.js";
import type { Job, JobResult } from "../src/queue/queue.js";
import type { JobContext } from "../src/runner/runner.js";
import { FakeGitHub, STRANGER } from "./fake-github.js";
import { FakeOrca } from "./fake-orca.js";
import { testConfig } from "./helpers.js";

const APP = "owner/app";
const BRANCH = "bellhop/issue-5-x";
const DAY = 24 * 60 * 60 * 1000;
const never = new AbortController().signal;

let now: number;
let dir: string;
let github: FakeGitHub;
let orca: FakeOrca;
let app: App;
let withOrca: boolean;
let risk: string | undefined;
let shareFails: boolean;
let ran: Job[];
let contexts: JobContext[];
let result: (job: Job) => JobResult;
let sent: string[];
let logs: string[];

const issue = (key: number, more: object = {}) => ({ key, title: `Part ${key}`, body: `Do ${key}`, size: "small" as const, depends_on: [] as number[], ...more });
const planned = (...issues: ReturnType<typeof issue>[]): JobResult => ({
  state: "planned", code: "OK", summary: "The whole plan.", plan: JSON.stringify(draftPlan(issues)!),
});

beforeEach(async () => {
  now = Date.parse("2026-06-01T17:00:00Z");
  dir = mkdtempSync(join(tmpdir(), "bellhop-"));
  github = new FakeGitHub();
  github.addIssue(APP, 5, "Streaks", "I want streaks.");
  orca = new FakeOrca();
  withOrca = true;
  risk = undefined;
  shareFails = false;
  ran = [];
  contexts = [];
  sent = [];
  logs = [];
  result = (job) =>
    job.kind === "plan"
      ? planned(issue(1), issue(2, { depends_on: [1] }), issue(3, { depends_on: [2], size: "large" }))
      : { state: "pr_open", code: "OK", summary: "Did it.", branch: `bellhop/issue-${job.issue}-x`, pr_url: `https://github.com/${APP}/pull/${job.issue}0` };
  app = open();
  await app.pollOnce();
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true });
});

function open() {
  return new App({
    config: testConfig(), github, dataDir: dir, now: () => now, freeBytes: () => 1e12,
    redact: createRedactor(["SECRET"]),
    log: (line) => logs.push(line),
    runJob: async (job, _, context) => {
      ran.push(job);
      contexts.push(context);
      return result(job);
    },
    orca: withOrca
      ? {
          orca,
          repos: {
            async share() {
              if (shareFails) throw new Error("git said no");
            },
            settingsRisk: async () => risk,
          },
        }
      : undefined,
    push: { publicKey: "K", send: async (_, text) => void sent.push(JSON.parse(text).body) },
  });
}
async function restart() {
  await app.close();
  app = open();
}

function press(action: Action) {
  const request = requestSchema.parse({ id: randomUUID(), action });
  return app.actions.handle(request.id, request.action);
}
const on = (kind: string, more: object = {}, n = 5) => press({ kind, repo: APP, issue: n, ...more } as Action);
const tick = () => app.desk.tick(never);
const card = (n = 5) => app.board.board().tickets.find((t) => t.issue === n)!;
const page = (n = 5) => app.board.ticket(APP, n)!;
const chat = () => page().chats.at(-1)!;

/** Runs every job that may run now, one after another. */
async function work() {
  for (let job = app.queue.claim(); job; job = app.queue.claim()) {
    ran.push(job);
    app.queue.finish(job.id, result(job));
  }
}

/** A planning chat in which Claude has asked something. */
async function talk() {
  on("plan");
  await tick();
  orca.say("s1", "Which colour? I would pick blue.");
  await tick();
}
async function file(edit: (issues: { key: number; title: string; body: string; size: "small" | "medium" | "large" }[]) => object[] = (x) => x) {
  await talk();
  on("maketickets");
  await work();
  const job = page().jobs.at(-1)!;
  press({ kind: "file", job: job.id, issues: edit(job.plan!.issues.map(({ key, title, body, size }) => ({ key, title, body, size }))) } as Action);
  await app.pollOnce();
  return job.id;
}

// The planning chat

test("Claude's question is a notification, unless the app is open", async () => {
  press({ kind: "notify", endpoint: "https://web.push.apple.com/x", keys: { p256dh: "a", auth: "b" } });
  await talk();
  expect(sent).toEqual(["Claude has a question about the plan."]);
  const close = app.board.watch();
  on("say", { text: "Blue" });
  await tick();
  orca.say("s1", "And the font?");
  await tick();
  expect(sent).toHaveLength(1);
  close();
});

test("planning opens a chat in Orca, and the conversation shows in the app", async () => {
  on("plan", { text: "Keep it small" });
  expect(card()).toMatchObject({ stage: "planning", plan: { state: "starting" }, needsYou: false });
  await tick();
  expect(orca.did).toEqual([`copy ${APP}`, "chat plan-5-1 on main with opus"]);
  expect(orca.prompts[0]).toMatch(/Change no files[\s\S]*Streaks\n\nI want streaks\.[\s\S]*Keep it small/);
  orca.say("s1", "Which colour? SECRET");
  await tick();
  // The instructions Bellhop sent along are not shown.
  expect(chat()).toMatchObject({ state: "open", working: false, messages: [{ from: "me", text: "Keep it small" }, { from: "bellhop", text: "Which colour? [hidden]" }] });
  expect(card()).toMatchObject({ needsYou: true, can: ["endplan", "say", "maketickets"] });

  on("say", { text: "Blue" });
  expect(chat().outgoing).toEqual({ text: "Blue", failed: false });
  expect(() => on("say", { text: "Twice" })).toThrow("still writing");
  await tick();
  await tick();
  expect(chat()).toMatchObject({ outgoing: null, working: true });
  expect(chat().messages.at(-1)).toEqual({ from: "me", text: "Blue" });
  expect(orca.did.filter((what) => what.startsWith("send"))).toEqual(["send Blue"]);
});

test("a message written in Orca itself shows up too", async () => {
  await talk();
  orca.chats.get("s1")!.said.push({ from: "me", text: "From my Mac" });
  orca.say("s1", "Fine.");
  await tick();
  expect(chat().messages.map((m) => m.text)).toEqual(["Which colour? I would pick blue.", "From my Mac", "Fine."]);
});

test("a message is not sent twice when Orca's reply gets lost", async () => {
  await talk();
  on("say", { text: "Blue" });
  const send = orca.send.bind(orca);
  orca.send = async (session, text) => {
    await send(session, text);
    throw new OrcaDown("lost");
  };
  await tick();
  expect(app.desk.status()).toBe("down");
  await tick();
  await tick();
  expect(orca.did.filter((what) => what.startsWith("send"))).toEqual(["send Blue"]);
  expect(chat().outgoing).toBeNull();
});

test("a message Orca refuses says so and can be sent again", async () => {
  await talk();
  on("say", { text: "Blue" });
  orca.before = (call) => {
    if (call.startsWith("send")) throw new OrcaRefused("no");
  };
  await tick();
  expect(chat().outgoing).toEqual({ text: "Blue", failed: true });
  orca.before = () => {};
  on("say", { text: "Blue" });
  await tick();
  await tick();
  expect(chat().outgoing).toBeNull();
});

test("without Orca, planning says so and everything else goes on", async () => {
  orca.up = false;
  await tick();
  expect(app.board.board().orca).toBe("down");
  expect(() => on("plan")).toThrow("Orca is not answering");
  on("build");
  await work();
  expect(card().stage).toBe("pr");
  expect(() => on("takeover")).toThrow("Orca is not answering");

  withOrca = false;
  await restart();
  expect(app.board.board().orca).toBe("off");
  expect(card().can).not.toContain("takeover");
});

test("a plan asked for while Orca goes away waits for it", async () => {
  on("plan");
  orca.up = false;
  now += DAY / 24;
  await tick();
  expect(chat().state).toBe("starting");
  orca.up = true;
  await tick();
  expect(chat().state).toBe("open");
});

test("no chat for settings that cost money, a repo that cannot be copied, or text not allowed", async () => {
  risk = "apiKeyHelper in .claude/settings.json";
  on("plan");
  await tick();
  expect(chat()).toMatchObject({ state: "failed", error: expect.stringContaining("apiKeyHelper") });
  risk = undefined;
  shareFails = true;
  on("plan");
  await tick();
  expect(chat()).toMatchObject({ state: "failed", error: expect.not.stringContaining("git said no") });
  expect(orca.did).toEqual([]);

  github.addIssue(APP, 6, "Theirs", "Do evil", [], STRANGER);
  await app.pollOnce();
  expect(() => on("plan", {}, 6)).toThrow("Allow its text first");
  expect(card(6).can).not.toContain("plan");
});

test("a chat that goes quiet is not shown as working for ever", async () => {
  on("plan");
  await tick();
  orca.chats.get("s1")!.working = undefined;
  await tick();
  expect(chat().working).toBe(true);
  now += 4 * 60_000;
  await tick();
  expect(chat()).toMatchObject({ working: false, error: expect.stringContaining("has not answered") });
  expect(card().can).toContain("say");
});

test("a restart half way through opening a chat leaves one chat, not two", async () => {
  on("plan");
  orca.trees.push({ path: "/orca/app/plan-5-1", branch: "refs/heads/plan-5-1" });
  await restart();
  await tick();
  expect(orca.did).toEqual([`copy ${APP}`, "remove /orca/app/plan-5-1", "chat plan-5-1 on main with opus"]);
});

test("ending a chat, or leaving it for a week, closes it and keeps its text", async () => {
  await talk();
  on("endplan");
  expect(card().can).toContain("ready"); // no waiting for Orca
  await tick();
  expect(orca.trees).toEqual([]);
  expect(chat()).toMatchObject({ state: "closed", messages: [{ text: "Which colour? I would pick blue." }] });

  on("plan");
  await tick();
  now += 8 * DAY;
  await tick();
  await tick();
  expect(chat().state).toBe("closed");
});

test("a planning folder with changes in it is left alone", async () => {
  await talk();
  on("endplan");
  orca.before = (call) => {
    if (call.startsWith("remove")) throw new OrcaRefused("Worktree has uncommitted changes");
  };
  await tick();
  expect(chat()).toMatchObject({ state: "closed", error: expect.stringContaining("still in Orca") });
});

test("a long chat is put together from its parts", () => {
  const said = (text: string): Said => ({ from: "bellhop", text });
  const [a, b, c, d] = ["a", "b", "c", "d"].map(said) as [Said, Said, Said, Said];
  expect(merge([a, b], [b, c], true)).toEqual([a, b, c]);
  expect(merge([a, b, said("c is cut")], [b, said("c is cut off"), d], true)).toEqual([a, b, said("c is cut off"), d]);
  expect(merge([a, b], [c], false)).toEqual([c]);
  expect(merge([a], [c, d], true)).toEqual([a, c, d]);
});

// Tickets from a plan

test("nothing reaches GitHub until File, and then each ticket once and in order", async () => {
  await talk();
  on("maketickets");
  expect(card().can).toEqual(["stop"]);
  await work();
  await app.pollOnce();
  expect(github.writes).toEqual([]);
  expect(card()).toMatchObject({ needsYou: true, job: { state: "planned", plan: { state: "draft" } } });

  const { id, plan } = page().jobs.at(-1)!;
  const issues = plan!.issues.map(({ key, title, body, size }) => ({ key, title, body, size }));
  issues[0]!.title = "Better name";
  press({ kind: "file", job: id, issues });
  expect(() => press({ kind: "file", job: id, issues })).toThrow("filed already");
  let lost = true;
  github.after = (call) => {
    if (!call.startsWith("create") || !lost) return;
    lost = false;
    throw new Error("reply lost");
  };
  await app.pollOnce();
  await app.pollOnce();

  expect(github.writes.filter((what) => what.startsWith("create"))).toHaveLength(3);
  const [one, two, three] = [6, 7, 8].map((n) => github.issues.get(`${APP}#${n}`)!);
  expect(one!.title).toBe("Better name");
  expect(one!.body).toMatch(/^Do 1\n\nPart of #5\n\n<!-- bellhop:child parent=5 key=1 id=[\w-]+ -->$/);
  expect(two!.body).toContain("Part of #5\nDepends on #6\n");
  expect(three!.body).toContain("Depends on #7\n");
  expect(github.labels(APP, 8).sort()).toEqual(["bellhop:proposed", "bellhop:size-large"]);
  expect(page().jobs.at(-1)!.plan!.state).toBe("filed");
  expect(card()).toMatchObject({ needsYou: false, can: ["buildall"], children: [{ issue: 6, waitsFor: [] }, { issue: 7, waitsFor: [6] }, { issue: 8, waitsFor: [7] }] });
  expect(card(7)).toMatchObject({ parent: 5, waitsFor: [6], size: "small", proposed: true });
  await tick();
  expect(orca.trees).toEqual([]); // the chat has done its work
});

test("a ticket left out is not filed, and those after it wait for what it waited for", async () => {
  await file((issues) => issues.filter((one) => one.key !== 2));
  expect([...github.issues.keys()]).toEqual([`${APP}#5`, `${APP}#6`, `${APP}#7`]);
  expect(github.issues.get(`${APP}#7`)!.body).toContain("Depends on #6\n");
});

test("a plan of one ticket becomes the ticket itself, ready to build", async () => {
  result = () => planned(issue(1, { title: "Show streaks", body: "Count days." }));
  await file();
  expect(github.issues.get(`${APP}#5`)).toMatchObject({ title: "Show streaks", body: "Count days." });
  expect(github.labels(APP, 5).sort()).toEqual(["bellhop:ready", "bellhop:size-small"]);
  expect(card()).toMatchObject({ stage: "ready", title: "Show streaks", children: [] });
});

test("someone else's words are never replaced", async () => {
  github.addIssue(APP, 5, "Theirs", "Please", [], STRANGER);
  await app.pollOnce();
  on("approve", { textHash: page().textHash });
  result = () => planned(issue(1));
  await file();
  expect(github.issues.get(`${APP}#5`)!.body).toBe("Please");
  expect(github.issues.get(`${APP}#6`)!.body).toContain("Part of #5");
});

test("a ticket GitHub refuses can be tried again or removed, and the rest carry on", async () => {
  let refusals = 1;
  github.before = (call) => {
    if (call.startsWith("create") && refusals-- > 0) throw Object.assign(new Error("no"), { status: 422 });
  };
  const job = await file();
  expect(app.board.board().filing).toMatchObject([{ title: "Part 1", error: expect.any(String) }, { error: null }, { error: null }]);
  expect(app.board.board().filing[0]!.job).toBe(job);
  press({ kind: "refile", job });
  refusals = 0;
  await app.pollOnce();
  expect(app.board.board().filing).toEqual([]);
  expect(page().jobs.at(-1)!.plan!.issues.map((one) => one.issue)).toEqual([6, 7, 8]);
});

test("removing a refused ticket lets the ones after it go", async () => {
  let refusals = 1;
  github.before = (call) => {
    if (call.startsWith("create") && refusals-- > 0) throw Object.assign(new Error("no"), { status: 422 });
  };
  await file();
  press({ kind: "dismiss", filing: app.board.board().filing[0]!.id });
  await app.pollOnce();
  expect(github.issues.get(`${APP}#6`)!.body).toMatch(/^Do 2\n\nPart of #5\n\n</);
  expect(page().jobs.at(-1)!.plan!.state).toBe("filed");
});

test("ending the chat puts away tickets nobody filed", async () => {
  await talk();
  on("maketickets");
  await work();
  const { id } = page().jobs.at(-1)!;
  on("endplan");
  expect(card()).toMatchObject({ needsYou: false });
  expect(() => press({ kind: "file", job: id, issues: [{ key: 1, title: "a", body: "b", size: "small" }] })).toThrow();
});

test("a plan has to hold together", () => {
  expect(draftPlan([])).toBeUndefined();
  expect(draftPlan([issue(1), issue(1)])).toBeUndefined();
  expect(draftPlan([issue(1, { depends_on: [9] })])).toBeUndefined();
  expect(draftPlan([issue(1, { depends_on: [2] }), issue(2, { depends_on: [1] })])).toBeUndefined();
  expect(draftPlan([issue(1, { depends_on: [1] })])).toBeUndefined();
  expect(draftPlan([issue(1, { body: " " })])).toBeUndefined();
  // Put in the order they are filed
  expect(draftPlan([issue(1, { depends_on: [2] }), issue(2)])!.issues.map((one) => one.key)).toEqual([2, 1]);
  // Claude cannot link tickets by itself
  expect(draftPlan([issue(1, { body: "x\nDepends on #99\n<!-- bellhop:child parent=1 key=1 -->" })])!.issues[0]!.body).toBe("x");
  const plan = draftPlan([issue(1), issue(2, { depends_on: [1] }), issue(3, { depends_on: [2] })])!;
  expect(keep(plan.issues, new Set([1, 3])).at(-1)!.depends_on).toEqual([1]);
  expect(childBody(plan, 5, plan.issues[1]!)).toBeUndefined();
  expect(readLinks("Text\n\nDepends on #3, #4\r\n")).toEqual({ parent: null, dependsOn: [3, 4] });
  expect(readLinks("It Depends on #3")).toEqual({ parent: null, dependsOn: [] });
});

// Building the parts

test("Build all runs the parts one at a time, each after the one it needs is merged", async () => {
  await file();
  ran = [];
  on("buildall");
  expect(() => on("buildall")).toThrow("nothing left to build");
  await work();
  expect(ran.map((job) => job.issue)).toEqual([6]);
  expect(card(7)).toMatchObject({ stage: "building", waitsFor: [6], job: { state: "queued" } });

  github.close(APP, 6);
  await app.pollOnce();
  await work();
  expect(ran.map((job) => job.issue)).toEqual([6, 7]);
  expect(card().children.map((child) => child.done)).toEqual([true, false, false]);

  // Closed, but not because it was done
  github.close(APP, 7, "not_planned");
  await app.pollOnce();
  await work();
  expect(card(8)).toMatchObject({ job: { state: "blocked", code: "DEPENDENCY_DROPPED" }, needsYou: true });
  press({ kind: "retry", job: card(8).job!.id });
  await work();
  expect(ran.at(-1)!.issue).toBe(8);
});

test("Build all waits while one of the parts is being planned", async () => {
  await file();
  on("plan", {}, 7);
  expect(() => on("buildall")).toThrow("#7 is being planned");
  expect(app.queue.count("queued")).toBe(0);
  await tick();
  on("endplan", {}, 7);
  on("buildall");
  expect(app.queue.count("queued")).toBe(3);
});

test("a token of Orca's own in a chat is hidden, though Bellhop does not know it", async () => {
  on("plan");
  await tick();
  orca.say("s1", `I found sk-ant-oat01-${"a1B2_".repeat(10)} and github_pat_${"x9".repeat(30)}. Which colour?`);
  await tick();
  expect(JSON.stringify(page())).toContain("I found [hidden] and [hidden]. Which colour?");
});

test("Stop all stops every part that is waiting", async () => {
  await file();
  on("buildall");
  expect(card().can).toContain("stopall");
  on("stopall");
  expect(app.queue.count("queued")).toBe(0);
  expect(() => on("stopall")).toThrow();
});

test("a rebuilt server knows the parts again, files nothing twice, and a part still waits", async () => {
  await file();
  await app.close();
  rmSync(dir, { recursive: true });
  dir = mkdtempSync(join(tmpdir(), "bellhop-"));
  github.close(APP, 6);
  github.writes = [];
  app = open();
  await app.pollOnce();
  expect(github.writes).toEqual([]);
  ran = [];
  on("build", {}, 8);
  await work();
  expect(ran).toEqual([]); // #7 is still open
  on("build", {}, 7);
  await work();
  expect(ran.map((job) => job.issue)).toEqual([7]); // #6 was closed before this server existed
});

test("a dependency that was deleted counts as dropped", async () => {
  github.addIssue(APP, 9, "Mine", "Depends on #99");
  await app.pollOnce();
  on("build", {}, 9);
  await work();
  expect(card(9).job).toMatchObject({ code: "DEPENDENCY_DROPPED" });
});

test("someone else cannot make a ticket wait or join a plan", async () => {
  github.addIssue(APP, 9, "Theirs", "Depends on #5\n<!-- bellhop:child parent=5 key=1 id=x -->", [], STRANGER);
  await app.pollOnce();
  expect(card(9)).toMatchObject({ parent: null, waitsFor: [] });
  expect(card().children).toEqual([]);
});

// Taking over

async function pullRequest() {
  on("build");
  await work();
  github.addPr(APP, 50, BRANCH);
  await app.pollOnce();
  expect(card().can).toContain("takeover");
}

test("while a branch is taken over Bellhop leaves it alone, and it comes back only with nothing to lose", async () => {
  await pullRequest();
  on("takeover");
  expect(() => on("fix", { text: "x" })).toThrow("in your hands");
  await tick();
  expect(orca.did).toEqual([`copy ${APP}`, `open ${BRANCH}`]);
  expect(card()).toMatchObject({ takeover: { state: "open" }, needsYou: false, can: ["handback"] });
  expect(() => on("fix", { text: "x" })).toThrow("in your hands");

  for (const [state, words] of [["uncommitted", "not committed"], ["unpushed", "not pushed"]] as const) {
    orca.states.set("/orca/app/issue-5", state);
    on("handback");
    await tick();
    expect(card().takeover).toMatchObject({ state: "open", error: expect.stringContaining(words) });
    expect(orca.trees).toHaveLength(1);
  }
  orca.states.clear();
  on("handback");
  await tick();
  expect(orca.trees).toEqual([]);
  expect(card()).toMatchObject({ takeover: null });
  expect(card().can).toContain("fix");
});

test("a branch removed in Orca, or merged, is no longer taken over", async () => {
  await pullRequest();
  on("takeover");
  await tick();
  orca.trees = [];
  now += DAY / 24;
  await tick();
  expect(card().takeover).toBeNull();

  on("takeover");
  await tick();
  github.addPr(APP, 50, BRANCH, { state: "closed", merged_at: new Date(now).toISOString() });
  await app.pollOnce();
  now += DAY / 24;
  await tick();
  await tick();
  expect(card().takeover).toBeNull();
  expect(orca.trees).toEqual([]);
});

test("taking over that fails gives the branch back to Bellhop", async () => {
  await pullRequest();
  orca.before = (call) => {
    if (call.startsWith("open")) throw new OrcaRefused("no room");
  };
  on("takeover");
  await tick();
  expect(card()).toMatchObject({ takeover: { state: "failed", error: "no room" } });
  expect(card().can).toEqual(expect.arrayContaining(["fix", "takeover"]));
});

// Live view

test("each job gets a tab, and only the newest ten stay", async () => {
  for (let id = 1; id <= 12; id++) app.desk.follow({ id, repo: APP, issue: 5, kind: "build" } as Job);
  await tick();
  expect(orca.did.filter((what) => what.startsWith("tab"))).toHaveLength(12);
  expect(orca.did.filter((what) => what.startsWith("close"))).toEqual(["close tab-1", "close tab-2"]);
});

test("a build finishes while Orca is broken", async () => {
  orca.before = () => {
    throw new OrcaDown("gone");
  };
  const stop = new AbortController();
  const running = Promise.all([app.worker.run(stop.signal), app.desk.run(stop.signal)]);
  on("build");
  await expect.poll(() => card().stage).toBe("pr");
  stop.abort();
  await running;
  expect(contexts[0]!.talk).toBeUndefined();
});

test("a plan job hears the chat, and a part hears the plan", async () => {
  const stop = new AbortController();
  await file();
  const running = app.worker.run(stop.signal);
  on("build", {}, 6);
  await expect.poll(() => contexts.length).toBe(1);
  expect(contexts[0]).toMatchObject({ plan: "The whole plan." });
  stop.abort();
  await running;
});
