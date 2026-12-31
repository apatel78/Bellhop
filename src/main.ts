import { once } from "node:events";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createAppServer } from "./api/server.js";
import { App } from "./app.js";
import { loadConfig, StartupError } from "./config/config.js";
import { readSecrets } from "./config/env.js";
import { GitHubClient } from "./github/client.js";
import { createLog, createRedactor } from "./log.js";
import { webPush } from "./notify/push.js";
import { OrcaCli } from "./orca/orca.js";
import { DockerContainers } from "./runner/containers.js";
import { pruneLogs } from "./runner/job-log.js";
import { basicAuth, GitRepos } from "./runner/repos.js";
import { DEFAULT_IMAGE, Runner } from "./runner/runner.js";

/** Made by setup.sh. Bellhop writes here, and only the user "orca" may read it. */
const SHARED = "/srv/bellhop";

async function main(): Promise<void> {
  const { values } = readArgs();
  const { githubToken, claudeToken, pushKeys } = readSecrets(process.env);
  const config = loadConfig(values.config);
  const redact = createRedactor([basicAuth(githubToken), githubToken, claudeToken, pushKeys?.privateKey ?? ""]);
  const log = createLog(redact);

  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());

  mkdirSync(values["data-dir"], { recursive: true });
  const dataDir = realpathSync(values["data-dir"]);
  const containers = new DockerContainers(dataDir);
  await containers.prepare([DEFAULT_IMAGE, ...config.repos.map((r) => r.image)]);
  const repos = new GitRepos(dataDir, githubToken, [claudeToken, pushKeys?.privateKey ?? ""], { shared: join(SHARED, "repos") });
  const hasOrca = config.orca.enabled && existsSync(SHARED);
  if (config.orca.enabled && !hasOrca) log("this server has no Orca yet, so there is no planning or live view. Run deploy/setup.sh again.");
  const shownLogs = hasOrca ? join(SHARED, "logs") : undefined;
  const orca = hasOrca ? new OrcaCli({ environment: config.orca.environment, profile: join(dataDir, "orca") }) : undefined;
  const github = new GitHubClient(githubToken);
  const runner = new Runner({ config, containers, repos, github, dataDir, shownLogs, claudeToken, redact, log });

  const app = new App({
    config,
    github,
    dataDir,
    redact,
    log,
    push: pushKeys && webPush(pushKeys),
    orca: orca && { orca, repos },
    runJob: (job, signal, context) => runner.run(job, signal, context),
    onNewDay: async (now) => {
      pruneLogs(join(dataDir, "logs"), now);
      if (shownLogs) pruneLogs(shownLogs, now);
      if (new Date(now).getDay() === 0) await containers.pruneImages();
    },
  });
  try {
    // Safe now: the app holds the lock, so anything left here belongs to a Bellhop that is gone.
    await containers.removeLeftovers();
    rmSync(join(dataDir, "jobs"), { recursive: true, force: true });

    const { host, port, tailscale_login } = config.ui;
    const server = createAppServer({
      board: app.board,
      actions: app.actions,
      uiFolder: join(import.meta.dirname, "ui"),
      host,
      origin: `https://${host}`,
      login: tailscale_login,
      log,
    });
    server.listen(port, "127.0.0.1");
    try {
      await once(server, "listening");
    } catch (error) {
      throw new StartupError(`cannot listen on port ${port}: ${(error as Error).message}`);
    }
    log(`watching ${config.repos.map((r) => r.full_name).join(", ")} every ${config.poll_seconds}s for ${config.owner_login}`);
    log(`the app is at https://${host}, once "tailscale serve --bg ${port}" is on`);
    try {
      await app.run(stop.signal);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  } finally {
    await app.close();
  }
  log("stopped");
}

function readArgs() {
  try {
    return parseArgs({
      options: {
        config: { type: "string", default: "/etc/bellhop/config.yaml" },
        "data-dir": { type: "string", default: "/var/lib/bellhop" },
      },
    });
  } catch (error) {
    throw new StartupError((error as Error).message);
  }
}

try {
  await main();
} catch (error) {
  if (!(error instanceof StartupError)) throw error;
  console.error(`Bellhop did not start: ${error.message}`);
  process.exitCode = 1;
}
