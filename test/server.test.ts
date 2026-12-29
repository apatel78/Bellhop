import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage, type OutgoingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createAppServer } from "../src/api/server.js";
import { App } from "../src/app.js";
import { FakeGitHub } from "./fake-github.js";
import { testConfig } from "./helpers.js";

const HOST = "bellhop.example.ts.net";
const ME = { host: HOST, "tailscale-user-login": "Owner@example.com" };
const PRESS = { ...ME, origin: `https://${HOST}`, "x-bellhop": "1", "content-type": "application/json" };

let dir: string;
let app: App;
let server: Server;
let logs: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bellhop-"));
  const ui = join(dir, "ui");
  mkdirSync(join(ui, "assets"), { recursive: true });
  writeFileSync(join(ui, "index.html"), "<p>app</p>");
  writeFileSync(join(ui, "assets", "a.js"), "1");
  const github = new FakeGitHub();
  github.addIssue("owner/app", 5, "Five", "Text");
  logs = [];
  const log = (line: string) => void logs.push(line);
  app = new App({
    config: testConfig(), github, dataDir: join(dir, "data"), builds: true, redact: (t) => t, log,
    runJob: async () => ({ state: "answered", code: "OK", summary: "Yes." }),
  });
  await app.pollOnce();
  server = createAppServer({
    board: app.board, actions: app.actions, uiFolder: ui, host: HOST, origin: `https://${HOST}`, login: "owner@example.com", log,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterEach(async () => {
  server.close();
  server.closeAllConnections();
  await app.close();
  rmSync(dir, { recursive: true });
});

function open(method: string, path: string, headers: OutgoingHttpHeaders, body?: string) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    request({ host: "127.0.0.1", port, method, path, headers }, resolve).on("error", reject).end(body);
  });
}
async function send(method: string, path: string, headers: OutgoingHttpHeaders = ME, body?: string) {
  const response = await open(method, path, headers, body);
  let text = "";
  for await (const chunk of response) text += chunk;
  return { status: response.statusCode, headers: response.headers, text };
}
const ask = (id: string = randomUUID()) => JSON.stringify({ id, action: { kind: "ask", repo: null, text: "Hi" } });
const jobs = () => app.queue.count("queued");

test("the owner gets the app and its data, with safe headers", async () => {
  const page = await send("GET", "/ticket/owner/app.js/5");
  expect(page).toMatchObject({ status: 200, text: "<p>app</p>" });
  expect(page.headers["content-security-policy"]).toMatch(/default-src 'none'.*frame-ancestors 'none'/);
  expect(page.headers["access-control-allow-origin"]).toBeUndefined();
  expect((await send("GET", "/assets/a.js")).headers["cache-control"]).toContain("immutable");
  const board = await send("GET", "/api/board");
  expect(JSON.parse(board.text).tickets).toMatchObject([{ issue: 5, title: "Five" }]);
  expect(board.headers["cache-control"]).toBe("no-store");
  expect(JSON.parse((await send("GET", "/api/ticket?repo=owner/app&issue=5")).text)).toMatchObject({ body: "Text" });
});

test.each([
  ["no login", { host: HOST }],
  ["another login", { ...ME, "tailscale-user-login": "stranger@example.com" }],
  ["two logins", { host: HOST, "tailscale-user-login": ["owner@example.com", "stranger@example.com"] }],
  ["another host", { ...ME, host: "evil.example.com" }],
  ["the plain port", { ...ME, host: "127.0.0.1:8787" }],
])("%s gets 403 everywhere", async (_, headers) => {
  for (const path of ["/", "/api/board", "/api/events", "/assets/a.js"]) {
    expect((await send("GET", path, headers)).status).toBe(403);
  }
  const { host: _host, "tailscale-user-login": _login, ...press } = PRESS;
  expect((await send("POST", "/api/action", { ...press, ...headers }, ask())).status).toBe(403);
  expect(jobs()).toBe(0);
});

test("a button works, once per id", async () => {
  const id = randomUUID();
  const first = await send("POST", "/api/action", PRESS, ask(id));
  expect(first).toMatchObject({ status: 200, text: '{"ask":1}' });
  expect(await send("POST", "/api/action", PRESS, ask(id))).toMatchObject({ status: 200, text: '{"ask":1}' });
  expect(jobs()).toBe(1);
});

test.each([
  ["another website", { origin: "https://evil.example.com" }, 403],
  ["no origin", { origin: undefined }, 403],
  ["a plain http page", { origin: `http://${HOST}` }, 403],
  ["no Bellhop header", { "x-bellhop": undefined }, 403],
  ["a form", { "content-type": "text/plain" }, 415],
])("a press from %s changes nothing", async (_, change, status) => {
  const headers = Object.fromEntries(Object.entries({ ...PRESS, ...change }).filter(([, value]) => value !== undefined));
  expect((await send("POST", "/api/action", headers, ask())).status).toBe(status);
  expect(jobs()).toBe(0);
});

test.each([
  ["not JSON", "{"],
  ["no id", JSON.stringify({ action: { kind: "pause" } })],
  ["an unknown action", JSON.stringify({ id: randomUUID(), action: { kind: "merge" } })],
  ["an extra field", JSON.stringify({ id: randomUUID(), action: { kind: "build", repo: "owner/app", issue: 5, branch: "main" } })],
])("%s is refused", async (_, body) => {
  expect((await send("POST", "/api/action", PRESS, body)).status).toBe(400);
  expect(jobs()).toBe(0);
});

test("too much text is refused", async () => {
  expect((await send("POST", "/api/action", PRESS, "x".repeat(70_000))).status).toBe(413);
});

test("a refusal says why", async () => {
  const body = JSON.stringify({ id: randomUUID(), action: { kind: "stop", job: 9 } });
  expect(await send("POST", "/api/action", PRESS, body)).toMatchObject({ status: 409, text: expect.stringContaining("not queued") });
});

test("only GET and POST exist, and only known addresses", async () => {
  for (const method of ["PUT", "DELETE", "PATCH", "OPTIONS"]) expect((await send(method, "/api/board", PRESS)).status).toBe(405);
  for (const path of ["/api/nope", "/../package.json", "/%2e%2e/package.json", "/nope.js", "/api/ask?id=99", "/api/log?job=99"]) {
    expect((await send("GET", path)).status).toBe(404);
  }
  expect((await send("GET", "/api/ask?id=x")).status).toBe(400);
  expect((await send("POST", "/api/board", PRESS, ask())).status).toBe(404);
});

test("an open page hears about changes", async () => {
  const stream = await open("GET", "/api/events", ME);
  expect(stream.headers["content-type"]).toBe("text/event-stream");
  let heard = "";
  stream.on("data", (chunk) => (heard += chunk));
  await expect.poll(() => heard).toContain("hello");
  await send("POST", "/api/action", PRESS, ask());
  await expect.poll(() => heard).toContain("changed");
  stream.destroy();
});

test("an error inside is logged, not shown", async () => {
  app.board.board = () => {
    throw new Error("private detail");
  };
  const { status, text } = await send("GET", "/api/board");
  expect(status).toBe(500);
  expect(text).not.toContain("private");
  expect(logs.join()).toContain("private detail");
});
