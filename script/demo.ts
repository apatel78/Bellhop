// Opens the real app on this computer, with a pretend GitHub, a pretend Claude and a pretend Tailscale.
// Uses no token, no real repo and no Claude usage. Everything is gone when it stops.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createECDH } from "node:crypto";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { createAppServer } from "../dist/api/server.js";
import { App } from "../dist/app.js";
import { parseConfig } from "../dist/config/config.js";
import { createRedactor } from "../dist/log.js";
import { GitRepos } from "../dist/runner/repos.js";
import { Runner } from "../dist/runner/runner.js";
import { FakeGitHub, STRANGER } from "../test/fake-github.ts";

const PORT = Number(process.env.PORT ?? 4747);
const HABITS = "sam/habit-tracker";
const SITE = "sam/portfolio-site";
const LOGIN = "sam@example.com";
const config = parseConfig(`
owner_login: owner
repos:
  - { full_name: ${HABITS}, base: main, setup: npm ci, check: npm test }
  - { full_name: ${SITE}, base: main, setup: npm ci, check: npm test }
max_jobs_per_day: 20
poll_seconds: 10
ui: { host: demo.example.ts.net, tailscale_login: ${LOGIN}, display_name: Sam }
`);

const github = new FakeGitHub();
const READY = "bellhop:ready";
github.addIssue(HABITS, 9, "Add dark mode", "The app is too bright at night.", [READY, "bellhop:size-medium"]);
github.addIssue(HABITS, 12, "Streaks and reminders", "I want to see streaks, and get a reminder when I'm about to lose one.");
github.addIssue(HABITS, 13, "Streak counter on the home screen", "## Acceptance criteria\n\n- Shows the current streak\n- Resets after a missed day", [READY, "bellhop:size-small"]);
github.addIssue(HABITS, 17, "Crash when I open settings", "It closes on my phone.\n\n<!-- a hidden note only shown here -->", ["bug"], STRANGER);
github.addIssue(SITE, 5, "Nav covers the hero on small screens", "Seen at 390 px.", [READY, "bellhop:size-small"]);
github.addIssue(SITE, 7, "Rewrite the About page", null, [READY, "bellhop:size-large"]);
github.addIssue(SITE, 3, "Faster images", "Use WebP.", [READY, "bellhop:size-small"]);
github.addPr(SITE, 6, "bellhop/issue-5-nav", { draft: true });
github.addPr(SITE, 4, "bellhop/issue-3-images");

const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "bellhop-demo-")));
const origin = join(dataDir, "origin");
mkdirSync(origin);
writeFileSync(join(origin, "README.md"), "# Habit tracker\n");
for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["-c", "user.name=Demo", "-c", "user.email=demo@example.com", "commit", "-qm", "First"]]) {
  execFileSync("git", ["-C", origin, ...args]);
}

const log = (line: string) => console.log(`  ${line}`);
const redact = createRedactor([]);

interface Run {
  command: string[];
  workDir: string;
  env: Record<string, string>;
  stdin: string;
  onLine: (line: string) => void;
  signal: AbortSignal;
}

const run = promisify(execFile);
const git = (folder: string, env: object, ...args: string[]) =>
  run(args[0]!, args.slice(1), { cwd: folder, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", ...env } });

/** Stands in for the containers. Everything around them is real, git included. */
const containers = {
  async run({ command, workDir, env, stdin, onLine, signal }: Run) {
    if (command.includes("pack")) {
      const { stdout } = await git(workDir, env, ...command);
      stdout.split("\n").forEach(onLine);
      return { exitCode: 0, stderr: "" };
    }
    if (command[0] === "sh") {
      await sleep(2500, undefined, { signal });
      if (command.at(-1) !== "npm test") return { exitCode: 0, stderr: "" };
      // The About page is the one whose checks fail, until it has been fixed.
      const fails = existsSync(join(workDir, "about.md")) && !existsSync(join(workDir, "fixed.md"));
      if (fails) onLine(" FAIL  test/about.test.ts > the About page > has a photo with a description");
      onLine(fails ? "      Tests  1 failed | 23 passed (24)" : "      Tests  24 passed (24)");
      return { exitCode: Number(fails), stderr: "" };
    }
    const say = (message: object) => onLine(JSON.stringify(message));
    const tool = (name: string, input: object) => say({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } });
    say({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.37, resetsAt: Date.now() / 1000 + 9000 } });
    for (const file of ["README.md", "package.json", "src/app.ts"]) {
      await sleep(1200, undefined, { signal });
      tool("Read", { file_path: `/work/${file}` });
    }
    await sleep(1500, undefined, { signal });
    const usage = { input_tokens: 18400, output_tokens: 620 };
    if (stdin.includes("You are reviewing")) {
      await sleep(2500, undefined, { signal });
      const file = join(workDir, "change.md");
      const fixes = existsSync(file);
      if (fixes) {
        writeFileSync(file, "Pretend work, corrected\n");
        await git(workDir, env, "git", "commit", "-qam", "review");
      }
      const structured_output = {
        outcome: "done", commit_title: "Handle an empty list",
        summary: fixes ? "It does what the ticket asks. One case was missing." : "It does what the ticket asks.",
        fixed: fixes ? ["An empty list showed the word undefined"] : [],
        open: fixes ? ["The new screen has no test for very long names"] : [],
      };
      say({ type: "result", subtype: "success", is_error: false, num_turns: 5, structured_output, usage });
      return { exitCode: 0, stderr: "" };
    }
    if (stdin.includes("# Rules\n\nThis folder is a copy of my repo.\nDo only")) {
      const file = stdin.includes("# The pull request so far") ? "fixed.md" : stdin.includes("About page") ? "about.md" : "change.md";
      const asks = stdin.includes("dark mode") && !stdin.includes("\nMe:\n");
      if (!asks) {
        tool("Edit", { file_path: `/work/${file}` });
        writeFileSync(join(workDir, file), "Pretend work\n");
        await git(workDir, env, "git", "add", file);
        await git(workDir, env, "git", "commit", "-qm", "work");
      }
      const structured_output = {
        outcome: asks ? "blocked" : "done",
        summary: asks ? "The app has no theme setting yet." : "This is **pretend work**, since the demo has no real Claude. I changed one file and added a test for it.",
        question: asks ? "Should dark mode follow the phone's setting, or have its own switch?" : "",
        options: asks ? ["Follow the phone", "Its own switch"] : [],
        commit_title: "Do the pretend work",
        follow_ups: asks || file === "fixed.md" ? [] : [{ title: "Dates are off by a day in some time zones", body: "`src/dates.ts` uses the server's time zone, not the reader's." }],
      };
      say({ type: "result", subtype: "success", is_error: false, num_turns: 12, structured_output, usage });
      return { exitCode: 0, stderr: "" };
    }
    const answers = stdin.split("\nMe:\n").length - 1;
    const asks = /which|should|best/i.test(stdin) && answers === 1;
    const structured_output = asks
      ? { outcome: "blocked", summary: "There are two good ways to go.", question: "Do you care more about speed or about simple code?", options: ["Speed", "Simple code"], commit_title: "", follow_ups: [] }
      : {
          outcome: "done", question: "", options: [], commit_title: "", follow_ups: [],
          summary: "This is a **pretend answer**, since the demo has no real Claude.\n\n| Step | Time |\n| --- | --- |\n| Install | 41s |\n| Tests | 38s |\n\n- Cache `node_modules` between runs\n- Run the two slow test files side by side",
        };
    say({ type: "result", subtype: "success", is_error: false, num_turns: 4, structured_output, usage });
    return { exitCode: 0, stderr: "" };
  },
};
const repos = new GitRepos(dataDir, "none", [], { url: () => origin });
const runner = new Runner({ config, containers, repos, github, dataDir, claudeToken: "none", redact, log });

// Notifications are printed instead of sent. The key is a real one, so a browser accepts it.
const pair = createECDH("prime256v1");
const push = {
  publicKey: pair.generateKeys("base64url"),
  send: async (_: unknown, text: string) => log(`notification: ${text}`),
};
const app = new App({ config, github, dataDir, redact, log, push, runJob: (job, signal, context) => runner.run(job, signal, context) });
// One pull request gets merged after Bellhop has seen it.
await app.pollOnce();
github.addPr(SITE, 4, "bellhop/issue-3-images", { state: "closed", merged_at: new Date().toISOString() });
github.close(SITE, 3);
const server = createAppServer({
  board: app.board, actions: app.actions, uiFolder: join(import.meta.dirname, "../dist/ui"),
  host: `localhost:${PORT}`, origin: `http://localhost:${PORT}`, login: LOGIN, log,
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port: appPort } = server.address() as { port: number };

// Does what Tailscale Serve does: passes requests on, and says who is asking.
const tailscale = createServer((from, to) => {
  const headers = { ...from.headers, "tailscale-user-login": LOGIN };
  const on = request({ host: "127.0.0.1", port: appPort, method: from.method, path: from.url, headers }, (reply) => {
    to.writeHead(reply.statusCode!, reply.headers);
    reply.pipe(to);
  });
  on.on("error", () => to.destroy());
  to.on("close", () => on.destroy());
  from.pipe(on);
});
tailscale.listen(PORT, "127.0.0.1");

const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
console.log(`\nBellhop is open at http://localhost:${PORT} with made-up tickets. Ctrl-C stops it.\n`);
await app.run(stop.signal);
for (const s of [tailscale, server]) {
  s.close();
  s.closeAllConnections();
}
await app.close();
rmSync(dataDir, { recursive: true });
