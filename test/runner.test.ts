import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createRedactor } from "../src/log.js";
import type { Job, Message } from "../src/queue/queue.js";
import type { ContainerRun } from "../src/runner/containers.js";
import { pruneLogs } from "../src/runner/job-log.js";
import { Runner } from "../src/runner/runner.js";
import type { Repos } from "../src/runner/repos.js";
import { FakeGitHub } from "./fake-github.js";
import { testConfig } from "./helpers.js";

const answer = { outcome: "done", summary: "Because.", question: "", options: [], commit_title: "", follow_ups: [] };

let dir: string;
let files: Record<string, string>;
let cloned: string[];
let ran: ContainerRun[];
/** What the pretend Claude prints */
let behave: (o: ContainerRun) => Promise<void> | void;
const config = testConfig();

const result = (structured_output: object) =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 2, structured_output });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bellhop-"));
  files = {};
  cloned = [];
  ran = [];
  behave = (o) => o.onLine(result(answer));
});
afterEach(() => rmSync(dir, { recursive: true }));

const say = (sender: Message["sender"], text: string) => ({ sender, text }) as Message;
const question = [say("me", "Why is it slow?")];

function run(job: Partial<Job> = {}, stop = new AbortController().signal, messages = question) {
  const runner = new Runner({
    config,
    repos: {
      async clone(repo, branch, folder) {
        cloned.push(`${repo} ${branch}`);
        for (const [name, text] of Object.entries(files)) {
          mkdirSync(dirname(join(folder, name)), { recursive: true });
          writeFileSync(join(folder, name), text);
        }
        return "abc";
      },
    } as Partial<Repos> as Repos,
    github: new FakeGitHub(),
    dataDir: dir,
    claudeToken: "CLAUDE-TOKEN",
    redact: createRedactor(["CLAUDE-TOKEN"]),
    log: () => {},
    containers: {
      async run(o) {
        ran.push(o);
        expect(readdirSync(o.workDir)).toEqual(Object.keys(files));
        await behave(o);
        o.signal.throwIfAborted();
        return { exitCode: 0, stderr: "" };
      },
    },
  });
  return runner.run({ id: 1, kind: "run", repo: null, issue: null, model: "opus", ...job } as Job, stop, { messages, onLimit: () => {}, onStep: () => {}, onCheck: () => {} });
}

const log = () =>
  readFileSync(join(dir, "logs", "job-1.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { at: string; stage: string; message: string });

test("answers a question, with only the Claude token in the container", async () => {
  expect(await run()).toEqual({ state: "answered", code: "OK", summary: "Because.", turns: 2 });
  expect(ran[0]).toMatchObject({ name: "bellhop-job-1", image: "bellhop-job", env: { CLAUDE_CODE_OAUTH_TOKEN: "CLAUDE-TOKEN" } });
  expect(Object.keys(ran[0]!.env)).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
  expect(ran[0]!.command.join(" ")).toMatch(/^claude -p --model opus /);
  expect(ran[0]!.command.join()).not.toContain("CLAUDE-TOKEN");
  expect(existsSync(join(dir, "jobs", "1"))).toBe(false);
});

test("the prompt is the conversation in order, then the rules", async () => {
  await run({}, undefined, [say("me", "Why is it slow?"), say("bellhop", "Which part?"), say("me", "The tests.")]);
  expect(ran[0]!.stdin).toMatch(
    /^# Conversation\n\nMe:\nWhy is it slow\?\n\n---\n\nYou:\nWhich part\?\n\n---\n\nMe:\nThe tests\.\n\n# Rules\n\nThere is no repo here/,
  );
});

test("a question about a repo gets a copy of it", async () => {
  behave = (o) => {
    expect(readFileSync(join(o.workDir, "README.md"), "utf8")).toBe("hi");
    o.onLine(result(answer));
  };
  files = { "README.md": "hi" };
  expect(await run({ repo: "owner/app" })).toMatchObject({ state: "answered" });
  expect(cloned).toEqual(["owner/app main"]);
  expect(ran[0]!.stdin).toContain("copy of my repo");
});

test.each([
  ['{"apiKeyHelper":"./key.sh"}', "apiKeyHelper in .claude/settings.json"],
  ['{"env":{"ANTHROPIC_BASE_URL":"SECRET-VALUE"}}', "ANTHROPIC_BASE_URL in .claude/settings.json"],
  ['{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}', "CLAUDE_CODE_USE_BEDROCK"],
  ["{ // broken", "not valid JSON"],
])("a repo with %s never starts Claude", async (source, found) => {
  files = { ".claude/settings.json": source };
  const { code, summary } = await run({ repo: "owner/app" });
  expect(code).toBe("BILLING_RISK");
  expect(summary).toContain(found);
  expect(summary).not.toContain("SECRET-VALUE");
  expect(ran).toEqual([]);
});

test("a question comes back with up to two options", async () => {
  behave = (o) => o.onLine(result({ ...answer, outcome: "blocked", question: "Which?", options: ["a", "b", "c"] }));
  expect(await run()).toMatchObject({ state: "blocked", code: "CLAUDE_BLOCKED", question: "Which?", options: '["a","b"]' });
});

test("a long answer is cut to 4000 characters, and an empty one fails", async () => {
  behave = (o) => o.onLine(result({ ...answer, summary: "x".repeat(5000) }));
  const { summary } = await run();
  expect(summary).toHaveLength(4000);
  expect(summary).toMatch(/too long\.\)$/);
  behave = (o) => o.onLine(result({ ...answer, summary: " " }));
  expect(await run()).toMatchObject({ state: "failed", code: "BAD_OUTPUT" });
});

test("the run log has one clean line per event and no secrets", async () => {
  const read = { type: "tool_use", name: "Read", input: { file_path: "/work/CLAUDE-TOKEN\nx" } };
  behave = (o) => {
    o.onLine(JSON.stringify({ type: "assistant", message: { content: [read] } }));
    o.onLine(result(answer));
  };
  await run();
  expect(log().map((l) => `${l.stage} ${l.message}`)).toEqual([
    "claim job 1",
    "claude read [hidden] x",
    "claude result: done",
  ]);
});

const hang = (o: ContainerRun) => new Promise<void>((resolve) => o.signal.addEventListener("abort", () => resolve()));

test("stop rejects, and leaves no files", async () => {
  behave = hang;
  const stop = new AbortController();
  const running = run({}, stop.signal);
  await expect.poll(() => ran.length).toBe(1);
  stop.abort();
  await expect(running).rejects.toThrow();
  expect(existsSync(join(dir, "jobs", "1"))).toBe(false);
  expect(log().at(-1)).toMatchObject({ message: "stopped" });
});

test("a job past the time limit fails", async () => {
  behave = hang;
  config.job_timeout_minutes = 0.0005;
  try {
    expect(await run()).toMatchObject({ state: "failed", code: "TIMEOUT" });
  } finally {
    config.job_timeout_minutes = 30;
  }
});

const part = (key: number, more: object = {}) => ({ key, title: `Part ${key}`, body: "Do it", size: "small", depends_on: [], ...more });
const plans = (issues: object[], more: object = {}) => (files = { "README.md": "hi" }, behave = (o) => o.onLine(result({ outcome: "done", question: "", summary: "The plan.", issues, ...more })));
const planJob = { kind: "plan", repo: "owner/app", issue: 5 } as const;

test("a plan job turns the chat into tickets, and changes nothing", async () => {
  plans([part(2, { depends_on: [1] }), part(1)]);
  const planned = await run(planJob, undefined, []);
  expect(planned).toMatchObject({ state: "planned", code: "OK", summary: "The plan." });
  expect(JSON.parse(planned.plan!)).toMatchObject({ state: "draft", issues: [{ key: 1 }, { key: 2, depends_on: [1] }] });
  expect(ran[0]!.stdin).toContain("You are planning, not building.");
});

test("a plan that is too big, does not fit together or needs an answer files nothing", async () => {
  plans(Array.from({ length: 9 }, (_, i) => part(i + 1)));
  expect(await run(planJob)).toMatchObject({ state: "blocked", code: "PLAN_TOO_BIG" });
  plans([part(1, { depends_on: [7] })]);
  expect(await run(planJob)).toMatchObject({ state: "failed", code: "BAD_OUTPUT" });
  plans([], { outcome: "blocked", question: "Which one?" });
  expect(await run(planJob)).toMatchObject({ state: "blocked", code: "CLAUDE_BLOCKED", question: "Which one?" });
});

test("logs are kept 14 days", () => {
  const now = Date.now();
  for (const [name, days] of [["job-1.log", 15], ["job-2.log", 13], ["notes.txt", 99]] as const) {
    writeFileSync(join(dir, name), "");
    const then = new Date(now - days * 24 * 60 * 60 * 1000);
    utimesSync(join(dir, name), then, then);
  }
  pruneLogs(dir, now);
  expect(readdirSync(dir).sort()).toEqual(["job-2.log", "notes.txt"]);
});
