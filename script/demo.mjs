// Shows the dry run against a pretend GitHub on this computer. Uses no token and no real repo.
import { createServer } from "node:http";
import { parseConfig } from "../dist/config/config.js";
import { dryRun } from "../dist/dry-run.js";
import { GitHubClient } from "../dist/github/client.js";
import { createLog } from "../dist/log.js";
import { Poller } from "../dist/poller/poller.js";
import { MemoryStore } from "../dist/poller/store.js";

const owner = { login: "sam", type: "User" };
const stranger = { login: "stranger", type: "User" };
const comments = { "sam/habit-tracker": [], "sam/inbox": [] };
let labelled = false;
let id = 100;
let reads = { new: 0, unchanged: 0 };

function post(repo, issue, body, { user = owner, pr = false } = {}) {
  const at = new Date().toISOString().replace(/\.\d+Z/, "Z");
  comments[repo].push({
    id: id++, body, user, created_at: at, updated_at: at,
    html_url: `https://github.com/${repo}/${pr ? "pull" : "issues"}/${issue}#issuecomment-${id}`,
    issue_url: `https://api.github.com/repos/${repo}/issues/${issue}`,
  });
  console.log(`  ${user.login} on ${repo}#${issue}: ${JSON.stringify(body)}`);
}

const server = createServer((req, res) => {
  const [, , o, r, kind, n, sub] = req.url.split("?")[0].split("/");
  const repo = `${o}/${r}`;
  let data = [];
  if (kind === "pulls") data = { number: Number(n), state: "open", head: { ref: "bellhop/issue-5-fix-nav", repo: { full_name: repo } } };
  else if (n === "comments") data = comments[repo];
  else if (sub === "events") data = [{ id: 900, event: "labeled", actor: owner, label: { name: "bellhop" }, created_at: "2099-01-01T00:00:00Z" }];
  else if (labelled && repo === "sam/habit-tracker") data = [{ number: 9 }];
  const body = JSON.stringify(data);
  const etag = `"${Buffer.from(body).toString("base64url").slice(-40)}${body.length}"`;
  const same = req.headers["if-none-match"] === etag;
  same ? reads.unchanged++ : reads.new++;
  res.writeHead(same ? 304 : 200, { etag, "content-type": "application/json" });
  res.end(same ? undefined : body);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const config = parseConfig(`
owner_login: sam
inbox_repo: sam/inbox
repos: [{ full_name: sam/habit-tracker, base: main, setup: npm ci, check: npm test }]
ui: { tailscale_login: sam@example.com, display_name: Sam }
`);
const log = createLog(["demo-token"]);
const poller = new Poller({
  config,
  github: new GitHubClient("demo-token", { baseUrl: `http://127.0.0.1:${server.address().port}` }),
  store: new MemoryStore(),
  log,
  onTrigger: dryRun(log),
});

async function poll(title) {
  reads = { new: 0, unchanged: 0 };
  console.log(`\n${title}`);
  await poller.pollOnce();
  console.log(`  (${reads.new} new pages read, ${reads.unchanged} unchanged)`);
}

await poll("First poll, nothing there:");

console.log("\nPosting:");
post("sam/habit-tracker", 5, "/bellhop build keep it simple");
post("sam/habit-tracker", 5, "/bellhop build", { user: stranger });
post("sam/habit-tracker", 5, "just a normal comment");
post("sam/habit-tracker", 6, "/bellhop fix menu should close on tap", { pr: true });
post("sam/habit-tracker", 5, "/bellhop deploy");
post("sam/inbox", 3, "/bellhop run Why is the build slow?\nLook at CI too.");
labelled = true;
console.log('  sam added the "bellhop" label to sam/habit-tracker#9');

await poll("Second poll:");
await poll("Third poll, nothing should repeat:");
server.close();
