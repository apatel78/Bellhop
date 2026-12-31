// Used by "deploy/setup.sh restore", while Bellhop is stopped: node dist/restore.js <data folder> <copy>
import { StartupError } from "./config/config.js";
import { restore } from "./queue/restore.js";

try {
  const [dataDir, from] = process.argv.slice(2);
  if (!dataDir || !from) throw new StartupError("say which folder, and which copy");
  const { before, jobs, stopped, held } = await restore(dataDir, from, Date.now());
  console.log(`Restored, with ${jobs} ${jobs === 1 ? "job" : "jobs"} in its history.`);
  if (stopped) console.log(`Not finished back then, and now stopped: ${stopped}. Try again is on each ticket.`);
  if (held) console.log(`Tickets that were on their way to GitHub back then: ${held}. They are on the board.`);
  if (before) console.log(`What was there before is kept in ${before}`);
} catch (error) {
  if (!(error instanceof StartupError)) throw error;
  console.error(`Nothing was restored: ${error.message}`);
  process.exitCode = 1;
}
