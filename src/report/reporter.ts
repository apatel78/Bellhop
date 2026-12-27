import { AuthError, GoneError, NotFoundError, RateLimitError, type GitHub } from "../github/client.js";
import type { Log, Redact } from "../log.js";
import { TRIGGER_LABEL } from "../poller/poller.js";
import type { Db } from "../queue/db.js";
import type { Queue, State } from "../queue/queue.js";
import { statusBlock, withStatusBlock } from "./format.js";

const STATUS_LABELS: Record<State, { name: string; color: string }> = {
  queued: { name: "bellhop:queued", color: "9a8c80" },
  running: { name: "bellhop:running", color: "1d5c93" },
  pr_open: { name: "bellhop:pr-open", color: "216b35" },
  answered: { name: "bellhop:answered", color: "216b35" },
  planned: { name: "bellhop:planned", color: "216b35" },
  blocked: { name: "bellhop:blocked", color: "d9a441" },
  failed: { name: "bellhop:failed", color: "a1231c" },
  stopped: { name: "bellhop:stopped", color: "6b5f55" },
};

/** Labels a status label replaces. "proposed" means not started, so any status ends it. */
const REPLACED = new Set([...Object.values(STATUS_LABELS).map((l) => l.name), "bellhop:proposed"]);

/** Labels to look for on a rebuilt server. */
export const ACTIVE_LABELS = [STATUS_LABELS.queued.name, STATUS_LABELS.running.name];

interface OutboxRow {
  id: number;
  repo: string;
  issue: number;
  job_id: number | null;
  state: State | null;
  body: string;
}

/** Posts what is in the outbox. Anything GitHub does not accept stays there for the next poll. */
export class Reporter {
  readonly #db: Db;
  readonly #github: GitHub;
  readonly #queue: Queue;
  readonly #redact: Redact;
  readonly #log: Log;
  readonly #knownLabels = new Set<string>();
  #flushing: Promise<void> | undefined;
  #again = false;

  constructor(options: { db: Db; github: GitHub; queue: Queue; redact: Redact; log: Log }) {
    this.#db = options.db;
    this.#github = options.github;
    this.#queue = options.queue;
    this.#redact = options.redact;
    this.#log = options.log;
  }

  /** Never rejects. Calls made while one is under way share it, and it then checks once more. */
  flush(): Promise<void> {
    this.#again = true;
    this.#flushing ??= (async () => {
      try {
        while (this.#again) {
          this.#again = false;
          await this.#flushOnce();
        }
      } catch (error) {
        this.#log(`REPORT_FAILED: ${(error as Error).message}`);
      } finally {
        this.#flushing = undefined;
      }
    })();
    return this.#flushing;
  }

  async #flushOnce(): Promise<void> {
    const rows = this.#db.prepare<[], OutboxRow>("SELECT * FROM outbox ORDER BY id").all();
    const stuck = new Set<string>();
    for (const row of rows) {
      const where = `${row.repo}#${row.issue}`;
      if (stuck.has(where)) continue; // keep an issue's comments in order
      try {
        if (row.job_id !== null) await this.#updateIssue(row);
        await this.#github.createComment(row.repo, row.issue, this.#redact(row.body));
      } catch (error) {
        if (error instanceof AuthError || error instanceof RateLimitError) throw error;
        if (!(error instanceof GoneError)) {
          this.#log(`${where}: REPORT_FAILED, will try again: ${(error as Error).message}`);
          stuck.add(where);
          continue;
        }
        this.#log(`${where} was deleted, so its report was dropped`);
      }
      this.#db.prepare("DELETE FROM outbox WHERE id = ?").run(row.id);
    }
  }

  /** Label and status block always show the issue's newest job, even when an older report is only now getting through. */
  async #updateIssue(row: OutboxRow): Promise<void> {
    const { repo, issue } = row;
    const job = this.#queue.latest(repo, issue)!;
    const { body, labels } = await this.#github.getIssue(repo, issue);
    const names = labels.map((label) => label.name);

    const wanted = STATUS_LABELS[job.state];
    if (!names.some((name) => name.toLowerCase() === wanted.name)) {
      const key = `${repo} ${wanted.name}`;
      if (!this.#knownLabels.has(key)) {
        await this.#github.createLabel(repo, wanted.name, wanted.color);
        this.#knownLabels.add(key);
      }
      await this.#github.addLabel(repo, issue, wanted.name);
    }
    // The trigger label goes when the job is claimed, or turned away without ever being claimed.
    const triggerDone = row.state === "running" || (row.state !== "queued" && !job.claimed_at);
    for (const name of names) {
      const lower = name.toLowerCase();
      if ((REPLACED.has(lower) && lower !== wanted.name) || (lower === TRIGGER_LABEL && triggerDone)) {
        await this.#github.removeLabel(repo, issue, name).catch((error) => {
          if (!(error instanceof NotFoundError)) throw error; // already gone
        });
      }
    }

    const block = this.#redact(statusBlock(job, this.#queue.check(job.id)));
    // Read again right before writing, in case the owner edited the issue meanwhile.
    const current = (await this.#github.getIssue(repo, issue)).body ?? body ?? "";
    const updated = withStatusBlock(current, block);
    if (updated !== current) await this.#github.updateIssueBody(repo, issue, updated);
  }
}
