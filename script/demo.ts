// Runs Bellhop against a pretend GitHub in memory, with a pretend Claude.
// Uses no token, no real repo and no Claude usage.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../dist/app.js";
import { parseConfig } from "../dist/config/config.js";
import { createRedactor } from "../dist/log.js";
import { FakeGitHub } from "../test/fake-github.ts";

const APP = "owner/habit-tracker";
const INBOX = "owner/inbox";
const config = parseConfig(`
owner_login: owner
inbox_repo: ${INBOX}
repos: [{ full_name: ${APP}, base: main, setup: npm ci, check: npm test }]
ui: { tailscale_login: owner@example.com, display_name: Sam }
`);

const github = new FakeGitHub();
github.addIssue(APP, 5, "Add dark mode", "The app is too bright at night.");
github.addIssue(APP, 7, "Weekly summary");
github.addIssue(INBOX, 3, "Why is the build slow?");
const dataDir = mkdtempSync(join(tmpdir(), "bellhop-demo-"));

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Stands in for Claude, which arrives in build step 3. */
async function pretendJob(job: { kind: string; issue: number; notes: string }, signal: AbortSignal) {
  if (job.issue === 7) {
    // Never finishes on its own.
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("killed"))));
  }
  await wait(50);
  if (job.kind === "run") {
    return { state: "answered", code: "OK", summary: "Two things are slow:\n- the image step\n- no cache" } as const;
  }
  if (!job.notes) {
    const question = "Follow the system setting, or add a toggle?";
    return { state: "blocked", code: "CLAUDE_BLOCKED", question } as const;
  }
  const pr_url = `https://github.com/${APP}/pull/6`;
  return { state: "pr_open", code: "OK", summary: "Added dark mode.", pr_url, pr_state: "open" } as const;
}

const open = () =>
  new App({
    config,
    github,
    dataDir,
    runJob: pretendJob,
    redact: createRedactor([]),
    log: (line: string) => console.log(`  log: ${line}`),
  });

function start(app: App) {
  const abort = new AbortController();
  const running = app.worker.run(abort.signal);
  return async () => {
    abort.abort();
    await running;
    await app.close();
  };
}

const title = (text: string) => console.log(`\n=== ${text}`);
function say(repo: string, issue: number, text: string) {
  console.log(`  you, on ${repo}#${issue}: ${text}`);
  github.say(repo, issue, text);
}
function show(repo: string, issue: number) {
  console.log(`\n  ${repo}#${issue}  labels: ${github.labels(repo, issue).join(", ")}`);
  console.log(github.body(repo, issue).replace(/^/gm, "  | "));
}

let app = open();
let stop = start(app);
await app.pollOnce();

title("Two jobs");
say(APP, 5, "/bellhop build");
say(INBOX, 3, "/bellhop run");
await app.pollOnce();
await wait(300);
await app.pollOnce();
show(APP, 5);
show(INBOX, 3);

title("Answering the question");
say(APP, 5, "/bellhop retry follow the system");
await app.pollOnce();
await wait(200);
await app.pollOnce();
show(APP, 5);

title("Bellhop goes down in the middle of a job, and comes back");
say(APP, 7, "/bellhop build");
await app.pollOnce();
await wait(50);
await stop();
app = open();
stop = start(app);
await app.pollOnce();
show(APP, 7);

title("Stopping a job");
say(APP, 7, "/bellhop retry");
await app.pollOnce();
await wait(50);
say(APP, 7, "/bellhop stop");
await app.pollOnce();
show(APP, 7);

title("Every comment Bellhop posted on #5");
for (const reply of github.replies(APP, 5)) console.log(`${reply.replace(/\n+/g, "\n").replace(/^/gm, "  | ")}\n`);

await stop();
rmSync(dataDir, { recursive: true });
