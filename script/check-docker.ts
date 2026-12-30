// Checks the real container handling on this computer, with a pretend Claude inside.
// Needs Docker and "pnpm build-image". Uses no token, no GitHub and no Claude usage.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../dist/config/config.js";
import type { Job } from "../dist/queue/queue.js";
import { DockerContainers } from "../dist/runner/containers.js";
import { GitRepos } from "../dist/runner/repos.js";
import { Runner } from "../dist/runner/runner.js";
import { FakeGitHub } from "../test/fake-github.ts";

// Answers with what it can see. "hang" in the prompt makes it run until killed.
const PRETEND_CLAUDE = `#!/usr/bin/env node
const { execSync } = require("node:child_process");
const sh = (c) => { try { return execSync(c, { encoding: "utf8", stdio: "pipe" }).trim(); } catch { return "no"; } };
const prompt = require("node:fs").readFileSync(0, "utf8");
if (prompt.includes("You are reviewing")) {
  require("node:fs").writeFileSync("made-by-review.txt", "hello");
  sh("git add -A && git commit -qm reviewed");
  const structured_output = { outcome: "done", summary: "Fine", fixed: ["A file"], open: [], commit_title: "Add a file" };
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, structured_output }));
}
else if (prompt.includes("# Ticket")) {
  require("node:fs").writeFileSync("made-by-claude.txt", "hello");
  const git = sh("git add -A && git commit -qm made && git log -1 --format=%ae");
  const structured_output = { outcome: "done", summary: "By " + git, question: "", options: [], commit_title: "Make it", follow_ups: [] };
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, structured_output }));
}
else if (prompt.includes("hang")) { console.log("started"); setInterval(() => {}, 1000); }
else console.log(JSON.stringify({
  prompt, args: process.argv.slice(2), env: Object.keys(process.env), token: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  user: sh("id -u"), cwd: process.cwd(), wrote: sh("touch /work/made && echo yes"), dns: sh("getent hosts github.com"),
  memory: sh("cat /sys/fs/cgroup/memory.max"), cpus: sh("cat /sys/fs/cgroup/cpu.max"), caps: sh("grep CapEff /proc/self/status"),
  git: sh("git --version"), python: sh("python3 --version"), make: sh("make --version"),
}));
`;

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();
const root = realpathSync(mkdtempSync(join(tmpdir(), "bellhop-check-")));
const containers = new DockerContainers(root);
const image = "bellhop-check";
const mine = () => docker("ps", "-aq", "--filter", `label=bellhop.data=${root}`);
const never = new AbortController().signal;

function run(name: string, stdin: string, signal = never, onLine: (line: string) => void = () => {}) {
  const workDir = join(root, name);
  mkdirSync(workDir);
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "pretend-token" };
  return containers.run({ name: `${name}-${process.pid}`, image, command: ["claude", "-p", "a b"], workDir, env, stdin, signal, onLine });
}

async function check(name: string, work: () => Promise<void>) {
  await work();
  console.log(`ok  ${name}`);
}

try {
  writeFileSync(join(root, "claude"), PRETEND_CLAUDE, { mode: 0o755 });
  writeFileSync(join(root, "Dockerfile"), "FROM bellhop-job\nCOPY claude /pretend/claude\nENV PATH=/pretend:$PATH\n");
  docker("build", "-q", "-t", image, root);
  process.env.GITHUB_TOKEN = "github-secret";
  await containers.prepare([image]);

  // A stand-in for GitHub: a repo in a folder
  const origin = join(root, "origin");
  mkdirSync(origin);
  writeFileSync(join(origin, "README.md"), "hi");
  const git = (...args: string[]) => execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "first");

  // Each check has its own container, so they run together.
  await Promise.all([
    check("a job sees its prompt, its token and its limits, and nothing of Bellhop's", async () => {
      let out = "";
      const { exitCode } = await run("sees", "hello", never, (line) => (out += line));
      const seen = JSON.parse(out);
      assert.equal(exitCode, 0);
      assert.equal(seen.prompt, "hello");
      assert.deepEqual(seen.args, ["-p", "a b"]);
      assert.equal(seen.token, "pretend-token");
      assert.ok(!seen.env.includes("GITHUB_TOKEN") && !out.includes("github-secret"));
      assert.equal(seen.user, String(process.getuid!()));
      assert.equal(seen.cwd, "/work");
      assert.equal(seen.wrote, "yes");
      assert.equal(seen.memory, String(6 * 1024 ** 3));
      assert.equal(seen.cpus, "200000 100000");
      assert.match(seen.caps, /\t0+$/);
      assert.notEqual(seen.dns, "no");
      for (const tool of [seen.git, seen.python, seen.make]) assert.notEqual(tool, "no");
    }),
    check("a build goes from ticket to pull request, with its checks and a review", async () => {
      const github = new FakeGitHub();
      const config = parseConfig(`
owner_login: owner
repos: [{ full_name: owner/app, base: main, setup: "mkdir -p node_modules && echo ok > node_modules/x && echo node_modules > .git/info/exclude", check: "cat made-by-claude.txt node_modules/x", image: ${image} }]
ui: { host: a.example.ts.net, tailscale_login: a, display_name: a }`);
      const runner = new Runner({
        config, containers, github, dataDir: root, claudeToken: "pretend-token", redact: (text: string) => text, log: console.error,
        repos: new GitRepos(root, "github-secret", ["pretend-token"], { url: () => origin }),
      });
      const job = { id: process.pid, kind: "build", repo: "owner/app", issue: 5, title: "Make a file", model: "sonnet" } as Job;
      const result = await runner.run(job, never, {
        messages: [], ticket: { title: "Make a file", body: "", approved: true }, onLimit() {}, onStep() {}, onCheck() {},
      });
      assert.equal(result.code, "OK", JSON.stringify(result));
      assert.match(result.summary!, /By 42\+owner@users\.noreply\.github\.com/);
      assert.equal(git("diff", "--name-only", "main", "bellhop/issue-5-make-a-file").trim(), "made-by-claude.txt\nmade-by-review.txt");
      assert.equal(git("rev-list", "--count", "main..bellhop/issue-5-make-a-file").trim(), "2");
      assert.equal(github.prs.size, 1);
    }),
    check("stopping a job kills its container", async () => {
      const stop = new AbortController();
      await assert.rejects(run("stops", "hang", stop.signal, () => stop.abort()));
      assert.equal(docker("ps", "-aq", "--filter", `name=stops-${process.pid}`), "");
    }),
    check("stopping during start leaves nothing behind", async () => {
      await Promise.all(
        [0, 30, 80, 150, 250].map((ms) => assert.rejects(run(`early${ms}`, "hang", AbortSignal.timeout(ms)))),
      );
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(docker("ps", "-aq", "--filter", `name=early`, "--filter", `label=bellhop.data=${root}`), "");
    }),
    check("a missing image is an error, not a download", async () => {
      await assert.rejects(containers.prepare(["bellhop-no-such-image"]), /is missing/);
    }),
  ]);

  await check("containers left by a crash are removed", async () => {
    docker("run", "-d", "--label", `bellhop.data=${root}`, image, "sleep", "600");
    assert.notEqual(mine(), "");
    await containers.removeLeftovers();
    assert.equal(mine(), "");
  });
} finally {
  await containers.removeLeftovers();
  docker("image", "rm", "-f", image);
  rmSync(root, { recursive: true });
}
