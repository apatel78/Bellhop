import type { Log } from "../log.js";
import type { Db } from "../queue/db.js";
import type { Job, Queue } from "../queue/queue.js";
import { Gone, type PushSender, type Subscription } from "./push.js";

/** What a device gets. It holds no title, code, question or answer. */
export interface Notice {
  title: string;
  body: string;
  /** The page it opens. A newer notice for the same page takes its place. */
  url: string;
}

const TRIES = 3;
const MAX_DEVICES = 20;

export interface NotifierOptions {
  db: Db;
  push: PushSender | undefined;
  log: Log;
  now: () => number;
  waitMs?: number;
}

/** Tells the owner's devices what needs them. */
export class Notifier {
  readonly #o: NotifierOptions;

  constructor(options: NotifierOptions) {
    this.#o = options;
  }

  get publicKey(): string | null {
    return this.#o.push?.publicKey ?? null;
  }

  add({ endpoint, keys }: Subscription): void {
    const { db, now } = this.#o;
    db.prepare("INSERT INTO push_subscriptions (endpoint, keys, created_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET keys = excluded.keys").run(
      endpoint, JSON.stringify(keys), new Date(now()).toISOString(),
    );
    // Browsers sometimes change address without a word. The oldest are the likeliest to be dead.
    db.prepare("DELETE FROM push_subscriptions WHERE endpoint NOT IN (SELECT endpoint FROM push_subscriptions ORDER BY rowid DESC LIMIT ?)").run(MAX_DEVICES);
  }

  remove(endpoint: string): void {
    this.#o.db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
  }

  /** Sends one to a single device, to show that it works. Returns false if the device is not known. */
  test(endpoint: string): boolean {
    const device = this.#devices().find((d) => d.endpoint === endpoint);
    if (device) void this.#send(device, { title: "Bellhop", body: "Notifications work on this device.", url: "/" });
    return device !== undefined;
  }

  jobEnded(job: Job): void {
    const body = jobNews(job);
    if (!body) return;
    const url = job.issue === null ? `/ask/${job.ask_id}` : `/ticket/${job.repo}/${job.issue}`;
    const repo = job.repo?.split("/")[1];
    this.#tell({ title: job.issue === null ? (repo ? `Question about ${repo}` : "Question") : `${repo} #${job.issue}`, body, url });
  }

  /** Claude has said something in a planning chat and waits for a reply. */
  planWaits({ repo, issue }: { repo: string; issue: number }): void {
    this.#tell({ title: `${repo.split("/")[1]} #${issue}`, body: "Claude has a question about the plan.", url: `/ticket/${repo}/${issue}` });
  }

  /**
   * Tells when the queue pauses by itself, and when it goes on. The owner's own pause is no news.
   * Remembers what it told, so a restart does not repeat it.
   */
  watchPause(queue: Queue): void {
    const reason = queue.pause()?.reason;
    if (reason === "OWNER" || reason === "CONFIG") return;
    const told = queue.getService("pause_told") ?? "";
    if ((reason ?? "") === told) return;
    queue.setService("pause_told", reason ?? "");
    this.#tell({ title: "Bellhop", body: reason ? PAUSES[reason] : "The queue is running again.", url: "/" });
  }

  #devices(): Subscription[] {
    return this.#o.db
      .prepare<[], { endpoint: string; keys: string }>("SELECT endpoint, keys FROM push_subscriptions")
      .all()
      .map(({ endpoint, keys }) => ({ endpoint, keys: JSON.parse(keys) as Subscription["keys"] }));
  }

  #tell(notice: Notice): void {
    if (!this.#o.push) return;
    for (const device of this.#devices()) void this.#send(device, notice);
  }

  /** Never throws: a notification that does not arrive must not get in the way of the work. */
  async #send(device: Subscription, notice: Notice): Promise<void> {
    const { push, log, waitMs = 5000 } = this.#o;
    for (let attempt = 1; push; attempt++) {
      try {
        return await push.send(device, JSON.stringify(notice));
      } catch (error) {
        try {
          if (error instanceof Gone) return this.remove(device.endpoint);
          if (attempt === TRIES) return log(`a notification could not be sent: ${(error as Error).message}`);
        } catch {
          return; // Bellhop is closing, and its database is closed
        }
        await new Promise((resolve) => setTimeout(resolve, waitMs * attempt).unref());
      }
    }
  }
}

const PAUSES = {
  AUTH_FAILED: "The queue is paused: a token was refused.",
  USAGE_LIMIT: "The queue is paused: your Claude limit was reached.",
  LOW_DISK: "The queue is paused: the server is low on space.",
};

const NAMES: Record<Job["kind"], string> = { build: "build", fix: "fix", run: "question", plan: "plan" };

/** What to say about a job that ended, or undefined if it needs nobody. */
function jobNews(job: Job): string | undefined {
  if (job.requeue_at) return undefined; // starts again by itself
  if (job.state === "pr_open") {
    if (job.code === "CHECK_FAILED") return job.kind === "fix" ? "The fix is in, but the checks fail." : "The pull request is open, but the checks fail.";
    return job.kind === "fix" ? "The fix is in the pull request." : "The pull request is ready for you.";
  }
  if (job.state === "planned") return "The tickets are ready for you to look at.";
  if (job.code === "CLAUDE_BLOCKED") return "Claude has a question for you.";
  if (job.state === "blocked") return `The ${NAMES[job.kind]} stopped and needs you.`;
  return job.state === "failed" ? `The ${NAMES[job.kind]} failed.` : undefined;
}
