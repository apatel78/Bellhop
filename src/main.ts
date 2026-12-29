import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { App } from "./app.js";
import { loadConfig, StartupError, type Config } from "./config/config.js";
import { readSecrets, type Secrets } from "./config/env.js";
import { dryRun } from "./dry-run.js";
import { GitHubClient } from "./github/client.js";
import { createLog, createRedactor, type Log, type Redact } from "./log.js";
import { Poller } from "./poller/poller.js";
import { MemoryStore } from "./poller/store.js";
import { DockerContainers } from "./runner/containers.js";
import { pruneLogs } from "./runner/job-log.js";
import { DEFAULT_IMAGE, Runner } from "./runner/runner.js";

async function main(): Promise<void> {
  const { values } = readArgs();
  const secrets = readSecrets(process.env);
  const config = loadConfig(values.config);
  const redact = createRedactor([secrets.githubToken, secrets.claudeToken ?? ""]);
  const log = createLog(redact);

  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());

  const repos = [...config.repos.map((r) => r.full_name), config.inbox_repo];
  const watching = `watching ${repos.join(", ")} every ${config.poll_seconds}s for ${config.owner_login}`;
  if (values["dry-run"]) {
    log(`dry run: ${watching}`);
    await runDry(config, secrets, log, stop.signal);
  } else {
    await runLive(config, secrets, values["data-dir"], redact, log, stop.signal, () => log(watching));
  }
  log("stopped");
}

async function runDry(config: Config, secrets: Secrets, log: Log, signal: AbortSignal): Promise<void> {
  const github = new GitHubClient(secrets.githubToken);
  await new Poller({ config, github, store: new MemoryStore(), log, onTrigger: dryRun(log) }).run(signal);
}

async function runLive(
  config: Config,
  secrets: Secrets,
  folder: string,
  redact: Redact,
  log: Log,
  signal: AbortSignal,
  onReady: () => void,
): Promise<void> {
  const { claudeToken } = secrets;
  if (!claudeToken) throw new StartupError('CLAUDE_CODE_OAUTH_TOKEN is not set: get one with "claude setup-token"');

  mkdirSync(folder, { recursive: true });
  const dataDir = realpathSync(folder);
  const github = new GitHubClient(secrets.githubToken);
  const containers = new DockerContainers(dataDir);
  await containers.prepare([DEFAULT_IMAGE, ...config.repos.map((r) => r.image)]);
  const runner = new Runner({ config, github, containers, dataDir, claudeToken, redact, log });

  const app = new App({
    config,
    github,
    dataDir,
    redact,
    log,
    runJob: (job, stop) => runner.run(job, stop),
    onNewDay: async (now) => {
      pruneLogs(join(dataDir, "logs"), now);
      if (new Date(now).getDay() === 0) await containers.pruneImages();
    },
  });
  try {
    // Safe now: the app holds the lock, so anything left here belongs to a Bellhop that is gone.
    await containers.removeLeftovers();
    rmSync(join(dataDir, "jobs"), { recursive: true, force: true });
    onReady();
    await app.run(signal);
  } finally {
    await app.close();
  }
}

function readArgs() {
  try {
    return parseArgs({
      options: {
        config: { type: "string", default: "/etc/bellhop/config.yaml" },
        "data-dir": { type: "string", default: "/var/lib/bellhop" },
        "dry-run": { type: "boolean", default: false },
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
