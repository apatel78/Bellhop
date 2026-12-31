import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createRedactor } from "../src/log.js";
import { OrcaCli, OrcaDown, OrcaRefused } from "../src/orca/orca.js";
import { JobLog } from "../src/runner/job-log.js";
import { GitRepos } from "../src/runner/repos.js";

// The real client with a pretend "orca-ide", and the real tab script with real git.

let dir: string;
let orca: OrcaCli;
const never = new AbortController().signal;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bellhop-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Answers each command from a list, and writes down what it was given. */
function pretend(answers: Record<string, object | string>) {
  const command = join(dir, "orca-ide");
  writeFileSync(
    command,
    `#!${process.execPath}
const args = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(join(dir, "calls"))}, JSON.stringify({ args, env: process.env }) + "\\n");
const answer = ${JSON.stringify(answers)}[args[0] + " " + args[1]] ?? { ok: true, result: {} };
if (typeof answer === "string") { console.error(answer); process.exit(1); }
console.log(JSON.stringify(answer));
process.exit(answer.ok ? 0 : 1);`,
  );
  chmodSync(command, 0o755);
  orca = new OrcaCli({ command, environment: "home", profile: join(dir, "profile"), home: "/home/orca", helper: "/tab.sh" });
}
const calls = () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; env: Record<string, string> });
const ok = (result: object) => ({ ok: true, result });
const no = (code: string, message = code) => ({ ok: false, error: { code, message } });

test("text goes along as one argument, and no secret does", async () => {
  process.env.GITHUB_TOKEN = "SECRET";
  pretend({});
  await orca.send("abc", '--help $(rm) "x"\ntwo');
  delete process.env.GITHUB_TOKEN;
  const [{ args, env }] = calls() as [ReturnType<typeof calls>[number]];
  expect(args).toEqual(["agent", "send", "--id=orca_session_id:abc", '--text=--help $(rm) "x"\ntwo', "--environment=home", "--json"]);
  expect(env.GITHUB_TOKEN).toBeUndefined();
  expect(env).toMatchObject({ ORCA_USER_DATA_PATH: join(dir, "profile"), DO_NOT_TRACK: "1" });
});

test("tells an Orca that is down from one that says no", async () => {
  pretend({ "agent send": no("invalid_argument", "Bad text\nmore"), "agent read": no("agent_unknown"), "worktree rm": "some crash", "terminal close": no("runtime_unavailable") });
  await expect(orca.send("a", "b")).rejects.toThrow(new OrcaRefused("Bad text"));
  expect(await orca.readChat("a")).toBeUndefined();
  await expect(orca.remove("/x")).rejects.toBeInstanceOf(OrcaDown);
  await expect(orca.closeTab("t")).rejects.toBeInstanceOf(OrcaDown);
  await expect(new OrcaCli({ command: join(dir, "missing"), environment: "home", profile: dir }).send("a", "PRIVATE")).rejects.toThrow(/^(?!.*PRIVATE)/);
});

test("reads a chat, with errors told apart from answers", async () => {
  const entries = [{ kind: "message", role: "user", text: "Hi" }, { kind: "tool", text: "Read x" }, { kind: "message", role: "assistant", text: "Hello" }, { kind: "error", text: "No token" }];
  pretend({ "agent read": ok({ entries, limited: false, state: "done" }) });
  expect(await orca.readChat("a")).toEqual({
    said: [{ from: "me", text: "Hi" }, { from: "bellhop", text: "Hello" }, { from: "error", text: "No token" }], limited: false, working: false,
  });
});

test("a chat that did not open leaves nothing behind", async () => {
  pretend({ "worktree create": ok({ worktree: { path: "/w", branch: "refs/heads/plan-5-1" }, launch: { outcome: { kind: "terminal" } } }) });
  await expect(orca.openChat({ repo: "o/a", name: "plan-5-1", base: "main", issue: 5, model: "opus", prompt: "Hi" })).rejects.toBeInstanceOf(OrcaRefused);
  expect(calls().at(-1)!.args.slice(0, 3)).toEqual(["worktree", "rm", "--worktree=path:/w"]);
});

test("a branch under another name is not taken over", async () => {
  pretend({ "worktree create": ok({ worktree: { path: "/w", branch: "refs/heads/bellhop/issue-5-x-2" } }) });
  await expect(orca.openBranch({ repo: "o/a", name: "issue-5", branch: "bellhop/issue-5-x", issue: 5, pr: 6 })).rejects.toThrow("older copy");
  expect(calls().at(-1)!.args[1]).toBe("rm");
});

test("the folder for tabs is added to Orca when it is missing", async () => {
  pretend({ "terminal create": no("selector_not_found") });
  await expect(orca.follow(1, "app")).rejects.toThrow();
  expect(calls().map(({ args }) => args.slice(0, 3))).toEqual([
    ["terminal", "create", "--worktree=path:/home/orca/bellhop"], ["repo", "add", "--path=/home/orca/bellhop"], ["terminal", "create", "--worktree=path:/home/orca/bellhop"],
  ]);
});

test("only checked names are typed into a tab", async () => {
  pretend({ "terminal create": ok({ terminal: { handle: "t" } }), "terminal read": ok({ terminal: { tail: ["$ /tab.sh get o/a", "BELLHOP=ok"] } }) });
  await orca.takeRepo("o/a");
  expect(calls()[0]!.args).toContain("--command=/tab.sh get o/a");
  await expect(orca.takeRepo("o/a;rm")).rejects.toBeInstanceOf(OrcaRefused);
  await expect(orca.workState("/a b")).rejects.toBeInstanceOf(OrcaRefused);
  await expect(orca.workState("/a/../b")).rejects.toBeInstanceOf(OrcaRefused);
});

// Sharing repos and logs with Orca

const env = () => ({
  PATH: process.env.PATH, HOME: join(dir, "home"), BELLHOP_SHARE: join(dir, "share"), TERM: "dumb",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
});
const git = (folder: string, ...args: string[]) => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8", stdio: "pipe", env: env() }).trim();
const tab = (...args: string[]) => {
  try {
    return execFileSync("bash", ["deploy/orca-tab.sh", ...args], { encoding: "utf8", stdio: "pipe", env: env() }).trim();
  } catch (error) {
    return String((error as { stdout?: string }).stdout).trim();
  }
};

test("Orca gets a copy of the repo, and its unsaved and unpushed work is noticed", async () => {
  const origin = join(dir, "origin");
  for (const name of ["origin", "home", "share/repos"]) mkdirSync(join(dir, name), { recursive: true });
  git(origin, "init", "-q", "-b", "main", "--object-format=sha256");
  git(origin, "commit", "-q", "--allow-empty", "-m", "one");
  git(origin, "branch", "bellhop/issue-5-x");
  const repos = new GitRepos(join(dir, "data"), "TOKEN", [], { url: () => origin, waitMs: 1, shared: join(dir, "share/repos") });
  const old = process.umask(0o077);
  try {
    await repos.share("owner/app", "main", never);
    git(origin, "commit", "-q", "--allow-empty", "-m", "two");
    await Promise.all([repos.share("owner/app", "main", never), repos.clone("owner/app", "main", join(dir, "job"), never)]); // at once
  } finally {
    process.umask(old);
  }
  const shared = join(dir, "share/repos/owner/app.git");
  for (const name of ["", "HEAD", "refs/heads/main", "objects"]) expect(statSync(join(shared, name)).mode & 0o004, name).toBe(0o004);
  expect(readFileSync(join(shared, "config"), "utf8")).not.toContain("TOKEN");

  expect(tab("get", "owner/app")).toBe("BELLHOP=ok");
  const copy = join(dir, "home/projects/owner/app");
  expect(git(copy, "log", "-1", "--format=%s")).toBe("two");
  expect(git(copy, "branch", "--format=%(refname:short)")).not.toContain("main"); // no branch is in use

  const work = join(dir, "work");
  git(copy, "worktree", "add", "-q", "-b", "bellhop/issue-5-x", work, "origin/bellhop/issue-5-x");
  expect(tab("check", work)).toBe("BELLHOP=clean");
  writeFileSync(join(work, "new"), "");
  expect(tab("check", work)).toBe("BELLHOP=uncommitted");
  git(work, "add", ".");
  git(work, "commit", "-qm", "mine");
  expect(tab("check", work)).toBe("BELLHOP=unpushed");
  // Pushed to GitHub, which Bellhop then hears about
  git(work, "push", "-q", origin, "HEAD:bellhop/issue-5-x");
  await repos.share("owner/app", "main", never);
  expect(tab("get", "owner/app")).toBe("BELLHOP=ok");
  expect(tab("check", work)).toBe("BELLHOP=clean");
  expect(tab("check", join(dir, "nothing"))).toBe("BELLHOP=gone");
  for (const name of ["../x", "a/..", "a/b;c", ""]) expect(tab("get", name)).toBe("BELLHOP=failed");
});

test("settings on a branch that could cost money are found", async () => {
  const origin = join(dir, "origin");
  mkdirSync(join(origin, ".claude"), { recursive: true });
  mkdirSync(join(dir, "share"));
  git(origin, "init", "-q", "-b", "main");
  const repos = new GitRepos(join(dir, "data"), "TOKEN", [], { url: () => origin, waitMs: 1, shared: join(dir, "share") });
  const look = async (text: string) => {
    writeFileSync(join(origin, ".claude/settings.json"), text);
    git(origin, "add", ".");
    git(origin, "commit", "-qm", "x");
    await repos.share("owner/app", "main", never);
    return repos.settingsRisk("owner/app", "main", never);
  };
  expect(await look("{}")).toBeUndefined();
  expect(await look('{"apiKeyHelper":"x"}')).toBe("apiKeyHelper in .claude/settings.json");
  expect(await look('{"env":{"ANTHROPIC_API_KEY":"x"}}')).toBe("ANTHROPIC_API_KEY in .claude/settings.json");
  expect(await look("{")).toContain("not valid JSON");
});

test("a job's log can be followed as plain text, until the job ends", async () => {
  const shown = join(dir, "share/logs");
  mkdirSync(shown, { recursive: true });
  const log = new JobLog(join(dir, "logs"), 7, createRedactor(["SECRET"]), () => 0, shown);
  const child = spawn("bash", ["deploy/orca-tab.sh", "follow", "7"], { env: env() });
  let text = "";
  child.stdout.on("data", (some) => (text += some));
  const ended = new Promise((resolve) => child.on("close", resolve));
  log.add("claude", "edit SECRET\u001b[31m.ts");
  await expect.poll(() => text).toContain("claude  edit [hidden][31m.ts");
  log.end();
  await ended;
  expect(text).toContain("-- This job has ended.");
  expect(text).not.toContain("\u001b[31m");
  expect(statSync(join(shown, "job-7.txt")).mode & 0o777).toBe(0o644);
  rmSync(shown, { recursive: true });
  log.add("claude", "goes on"); // even when the copy cannot be written
  expect(existsSync(shown)).toBe(false);
});
