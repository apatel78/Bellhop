import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { createRedactor } from "../src/log.js";
import type { Check, Job, JobResult, Message } from "../src/queue/queue.js";
import type { ContainerRun } from "../src/runner/containers.js";
import { GitRepos } from "../src/runner/repos.js";
import { Runner, type JobContext } from "../src/runner/runner.js";
import { FakeGitHub } from "./fake-github.js";
import { testConfig } from "./helpers.js";

// Real git and the real pipeline. Only Claude and GitHub's website are pretend, and "containers" are plain commands.

export const APP = "owner/app";
export const BRANCH = "bellhop/issue-5-add-dark-mode";
export const PASS = "echo checked; test -f feature.txt";

/** What stands in for Claude and the containers. A test changes the parts it cares about. */
export const pretend = {} as {
  ran: ContainerRun[];
  /** What the pretend Claude does in the work folder */
  claude: (work: string, o: ContainerRun) => void;
  answer: Record<string, unknown>;
  /** What the pretend reviewer does, and what it answers */
  review: (work: string, o: ContainerRun) => object | Promise<object>;
  /** Returns true if it stood in for a container */
  tamper: (o: ContainerRun) => boolean;
};

export let dir: string;
export let origin: string;
export let github: FakeGitHub;
export let config: ReturnType<typeof testConfig>;
export let logs: string[];
export let steps: string[];
export let check: Check | undefined;

export const gitEnv = {
  PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
export const git = (folder: string, ...args: string[]) =>
  execFileSync("git", ["-C", folder, ...args], { encoding: "utf8", stdio: "pipe", env: gitEnv }).trim();
export const onGitHub = (...args: string[]) => git(origin, ...args);

export function commit(folder: string, file: string, text: string) {
  mkdirSync(join(folder, file, ".."), { recursive: true });
  writeFileSync(join(folder, file), text);
  git(folder, "add", "-A", "--", file);
  git(folder, "commit", "-qm", `change ${file}`);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bellhop-"));
  origin = join(dir, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main", "--object-format=sha256");
  commit(origin, "README.md", "hi");
  github = new FakeGitHub();
  github.addIssue(APP, 5, "Add dark mode");
  config = testConfig();
  Object.assign(config.repos[0]!, { setup: "touch installed", check: PASS });
  pretend.ran = [];
  logs = [];
  steps = [];
  check = undefined;
  pretend.tamper = () => false;
  pretend.review = () => ({});
  pretend.claude = (work) => commit(work, "feature.txt", "dark");
  pretend.answer = { outcome: "done", summary: "Added it.", question: "", options: [], commit_title: "Add a dark theme", follow_ups: [] };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

export const isClaude = (o: ContainerRun) => o.command[0] === "claude";
export const isReview = (o: ContainerRun) => isClaude(o) && o.command.at(-1)!.includes('"fixed"');

export function run(job: Partial<Job> = {}, more: Partial<JobContext> = {}, stop = new AbortController().signal): Promise<JobResult> {
  const data = join(dir, "data");
  const runner = new Runner({
    config,
    github,
    dataDir: data,
    claudeToken: "CLAUDE-SECRET",
    redact: createRedactor(["CLAUDE-SECRET", "GITHUB-SECRET"]),
    log: (line) => logs.push(line),
    repos: new GitRepos(data, "GITHUB-SECRET", ["CLAUDE-SECRET"], { url: () => origin, waitMs: 1 }),
    containers: {
      async run(o) {
        pretend.ran.push(o);
        if (pretend.tamper(o)) return { exitCode: 0, stderr: "" };
        if (isReview(o)) {
          const said = await pretend.review(o.workDir, o);
          o.signal.throwIfAborted();
          const structured_output = { outcome: "done", summary: "Looks right.", fixed: [], open: [], commit_title: "", ...said };
          const usage = { input_tokens: 10, output_tokens: 1 };
          o.onLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 2, structured_output, usage, ...said }));
          return { exitCode: 0, stderr: "" };
        }
        if (isClaude(o)) {
          pretend.claude(o.workDir, o);
          o.onLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 3, structured_output: pretend.answer }));
          return { exitCode: 0, stderr: "" };
        }
        const [program, ...args] = o.command;
        const { status, stdout, stderr } = spawnSync(program!, args, { cwd: o.workDir, encoding: "utf8", env: { ...gitEnv, ...o.env } });
        for (const line of stdout.split("\n").slice(0, -1)) o.onLine(line);
        o.signal.throwIfAborted();
        return { exitCode: status ?? -1, stderr };
      },
    },
  });
  const all = { id: 1, kind: "build", repo: APP, issue: 5, title: "Add dark mode", model: "sonnet", size: null, branch: null, pr_url: null, ...job };
  return runner.run(all as Job, stop, {
    messages: [],
    ticket: { title: "Add dark mode", body: "It is too bright.", approved: true },
    onLimit: () => {},
    onStep: (name, state) => steps.push(`${name} ${state}`),
    onCheck: (found) => (check = found),
    ...more,
  });
}

export const say = (sender: Message["sender"], text: string) => ({ sender, text }) as Message;
export const branches = () => onGitHub("for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
export const prompt = () => pretend.ran.find(isClaude)!.stdin;
export const fixing = { kind: "fix", branch: BRANCH, pr_url: `https://github.com/${APP}/pull/6` } as const;
