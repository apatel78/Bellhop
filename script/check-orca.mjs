// Runs inside the container that check-orca.sh makes, as the user "bellhop".
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { OrcaCli, OrcaRefused } from "../dist/orca/orca.js";
import { JobLog } from "../dist/runner/job-log.js";
import { GitRepos } from "../dist/runner/repos.js";

// A pretend Claude that says how many messages of mine it has seen.
createServer((request, response) => {
  let body = "";
  request.on("data", (text) => (body += text)).on("end", () => {
    if (!request.url.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end('{"input_tokens":5}');
    }
    const { messages, model, stream } = JSON.parse(body);
    const mine = JSON.stringify(messages.filter((m) => m.role === "user"));
    const text = `Heard: ${["apple", "--banana"].filter((word) => mine.includes(word)).join(", ")}`;
    const message = { id: `msg_${Date.now()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } };
    if (!stream) {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn" }));
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event("message_start", { message });
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
    event("content_block_stop", { index: 0 });
    event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
    event("message_stop", {});
    response.end();
  });
}).listen(9999, "127.0.0.1");

const never = new AbortController().signal;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (...args) => execFileSync("git", ["-C", "origin", ...args], { env, encoding: "utf8" });
mkdirSync("origin");
git("init", "-q", "-b", "main", "--object-format=sha256");
git("commit", "-q", "--allow-empty", "-m", "one");
git("branch", "bellhop/issue-7-x");

const orca = new OrcaCli({ environment: "home", profile: `${process.env.HOME}/orca` });
const repos = new GitRepos(`${process.cwd()}/data`, "TOKEN", [], { url: () => `${process.cwd()}/origin`, shared: "/srv/bellhop/repos" });
const until = async (look) => {
  for (let i = 0; i < 60; i++) {
    const found = await look();
    if (found) return found;
    await sleep(500);
  }
  throw new Error("waited too long");
};
async function check(name, work) {
  await work();
  console.log(`ok  ${name}`);
}

let session, plan, taken;
await check("Orca answers", async () => assert.equal(await orca.isUp(), true));
await check("it takes a copy of a repo that only Bellhop can write, twice", async () => {
  await repos.share("me/app", "main", never);
  await orca.takeRepo("me/app");
  await orca.takeRepo("me/app");
});
await check("a planning chat opens, answers and remembers", async () => {
  ({ session, path: plan } = await orca.openChat({ repo: "me/app", name: "plan-7-1", base: "main", issue: 7, model: "sonnet", prompt: "Remember apple" }));
  const answered = async (count) => until(async () => {
    const chat = await orca.readChat(session);
    return chat.working === false && chat.said.length === count && chat;
  });
  assert.deepEqual((await answered(2)).said, [{ from: "me", text: "Remember apple" }, { from: "bellhop", text: "Heard: apple" }]);
  await orca.send(session, "--banana");
  assert.equal((await answered(4)).said.at(-1).text, "Heard: apple, --banana");
});
await check("a chat that is not there is told apart", async () => assert.equal(await orca.readChat("00000000-0000-4000-8000-000000000000"), undefined));
await check("a branch is taken over under its own name, and only its clean state lets it go", async () => {
  taken = await orca.openBranch({ repo: "me/app", name: "issue-7", branch: "bellhop/issue-7-x", issue: 7, pr: 8 });
  assert.equal((await orca.worktrees()).find((tree) => tree.path === taken).branch, "refs/heads/bellhop/issue-7-x");
  assert.equal(await orca.workState(taken), "clean");
  await orca.remove(taken);
});
await check("it can be taken over again after Bellhop has added to it", async () => {
  git("switch", "-q", "bellhop/issue-7-x");
  git("commit", "-q", "--allow-empty", "-m", "a fix");
  await repos.share("me/app", "main", never);
  await orca.takeRepo("me/app");
  taken = await orca.openBranch({ repo: "me/app", name: "issue-7", branch: "bellhop/issue-7-x", issue: 7, pr: 8 });
  assert.equal(await orca.workState(taken), "clean");
  await orca.remove(taken);
  assert.equal(await orca.workState(taken), "gone");
});
await check("the planning folder goes, and the chat can still be read", async () => {
  await orca.remove(plan);
  assert.equal((await orca.readChat(session)).said.length, 4);
  await assert.rejects(orca.remove(plan), OrcaRefused);
});
await check("a job's log opens in a tab, and the tab can be closed", async () => {
  const log = new JobLog("logs", 3, (text) => text, Date.now, "/srv/bellhop/logs");
  const tab = await orca.follow(3, "app #7 build");
  log.add("claude", "edit src/app.ts");
  log.end();
  const read = () => execFileSync("orca-ide", ["terminal", "read", `--terminal=${tab}`, "--environment=home", "--json"], { encoding: "utf8", env: { ...process.env, ORCA_USER_DATA_PATH: `${process.env.HOME}/orca` } });
  await until(async () => /edit src\/app\.ts[\s\S]*This job has ended/.test(read()));
  await orca.closeTab(tab);
});
process.exit(0);
