import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { AuthError, GitHubClient, GoneError, NotFoundError, RateLimitError } from "../src/github/client.js";

let close = () => {};
afterEach(() => close());

async function serve(handle: (req: IncomingMessage, res: ServerResponse, base: string) => void, writeGapMs = 0) {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    handle(req, res, base);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
  return new GitHubClient("tok", { baseUrl: base, writeGapMs });
}

test("follows pages, then reuses them on a 304", async () => {
  const statuses: number[] = [];
  const github = await serve((req, res, base) => {
    const second = req.url!.includes("page=2");
    const etag = second ? '"two"' : '"one"';
    res.setHeader("etag", etag);
    res.statusCode = req.headers["if-none-match"] === etag ? 304 : 200;
    statuses.push(res.statusCode);
    if (res.statusCode === 304) return res.end();
    if (!second) res.setHeader("link", `<${base}${req.url}&page=2>; rel="next", <${base}/x>; rel="last"`);
    res.end(JSON.stringify([{ number: second ? 2 : 1 }]));
  });

  const first = await github.listOpenIssues("o/r");
  expect(first.map((c) => c.number)).toEqual([1, 2]);
  expect(await github.listOpenIssues("o/r")).toEqual(first);
  expect(statuses).toEqual([200, 200, 304, 304]);
});

test("sends one request at a time", async () => {
  let active = 0;
  let most = 0;
  const github = await serve((_, res) => {
    most = Math.max(most, ++active);
    setTimeout(() => {
      active--;
      res.end("[]");
    }, 10);
  });
  await Promise.all([1, 2, 3].map((n) => github.getPullRequest("o/r", n)));
  expect(most).toBe(1);
});

test.each([
  [401, {}, AuthError],
  [404, {}, NotFoundError],
  [410, {}, GoneError],
  [429, {}, RateLimitError],
  [403, { "retry-after": "30" }, RateLimitError],
  [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" }, RateLimitError],
])("turns a %i with %j into the right error", async (status, headers, type) => {
  const github = await serve((_, res) => res.writeHead(status, headers).end('{"message":"no"}'));
  await expect(github.getPullRequest("o/r", 1)).rejects.toBeInstanceOf(type);
});

test("waits as long as GitHub says", async () => {
  const github = await serve((_, res) => res.writeHead(403, { "retry-after": "30" }).end("{}"));
  const error = await github.getPullRequest("o/r", 1).catch((e) => e);
  expect(error.retryAt - Date.now()).toBeGreaterThan(28_000);
  expect(error.retryAt - Date.now()).toBeLessThanOrEqual(30_000);
});

test("a permissions 403 is not a rate limit", async () => {
  const github = await serve((_, res) => res.writeHead(403).end('{"message":"Resource not accessible"}'));
  const error = await github.getPullRequest("o/r", 1).catch((e) => e);
  expect(error).not.toBeInstanceOf(RateLimitError);
  expect(error.message).toContain("Resource not accessible");
});

test("writes go to the right places", async () => {
  const seen: string[] = [];
  const github = await serve((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push(`${req.method} ${req.url} ${body}`.trim());
      res.end("{}");
    });
  });
  await github.createIssue("o/r", { title: "T", body: "B", labels: [] });
  await github.createLabel("o/r", "bellhop:ready", "216b35");
  await github.addLabels("o/r", 5, ["bellhop:ready"]);
  await github.removeLabel("o/r", 5, "bellhop:ready");
  expect(seen).toEqual([
    'POST /repos/o/r/issues {"title":"T","body":"B","labels":[]}',
    'POST /repos/o/r/labels {"name":"bellhop:ready","color":"216b35"}',
    'POST /repos/o/r/issues/5/labels {"labels":["bellhop:ready"]}',
    "DELETE /repos/o/r/issues/5/labels/bellhop%3Aready",
  ]);
});

test("writes are spaced out, and a label that exists is fine", async () => {
  const times: number[] = [];
  const github = await serve((_, res) => {
    times.push(Date.now());
    res.writeHead(422).end('{"message":"already_exists"}');
  }, 50);
  await github.createLabel("o/r", "a", "000000");
  await github.createLabel("o/r", "a", "000000");
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(45);
  await expect(github.addLabels("o/r", 1, ["a"])).rejects.toThrow("already_exists");
});

test("learns when the token runs out", async () => {
  const github = await serve((_, res) =>
    res.writeHead(200, { "github-authentication-token-expiration": "2027-01-31 06:00:00 UTC" }).end("[]"),
  );
  expect(github.tokenExpiresAt()).toBeUndefined();
  await github.listOpenIssues("o/r");
  expect(github.tokenExpiresAt()).toBe("2027-01-31T06:00:00.000Z");
});
