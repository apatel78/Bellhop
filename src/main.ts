import { parseArgs } from "node:util";
import { loadConfig, StartupError } from "./config/config.js";
import { readSecrets } from "./config/env.js";
import { dryRun } from "./dry-run.js";
import { GitHubClient } from "./github/client.js";
import { createLog, createRedactor } from "./log.js";
import { Poller } from "./poller/poller.js";
import { MemoryStore } from "./poller/store.js";

async function main(): Promise<void> {
  const { values } = readArgs();
  const secrets = readSecrets(process.env);
  const config = loadConfig(values.config);
  if (!values["dry-run"]) {
    throw new StartupError("only --dry-run works so far: running jobs is not built yet");
  }

  const log = createLog(createRedactor([secrets.githubToken]));
  const poller = new Poller({
    config,
    github: new GitHubClient(secrets.githubToken),
    store: new MemoryStore(),
    log,
    onTrigger: dryRun(log),
  });

  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());

  const repos = [...config.repos.map((r) => r.full_name), config.inbox_repo];
  log(`dry run: watching ${repos.join(", ")} every ${config.poll_seconds}s for ${config.owner_login}`);
  await poller.run(stop.signal);
  log("stopped");
}

function readArgs() {
  try {
    return parseArgs({
      options: {
        config: { type: "string", default: "/etc/bellhop/config.yaml" },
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
