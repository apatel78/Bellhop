import { AuthError, GoneError, NotFoundError, RateLimitError, type GitHub, type Issue } from "../github/client.js";
import type { Log, Redact } from "../log.js";
import type { Db } from "../queue/db.js";
import type { Size } from "../queue/queue.js";

export const READY = "bellhop:ready";
/** Filed from a plan, and not looked at since */
export const PROPOSED = "bellhop:proposed";
export const SIZES: Size[] = ["small", "medium", "large"];
export const sizeLabel = (size: Size): string => `bellhop:size-${size}`;

const COLORS: Record<string, string> = {
  [READY]: "216b35",
  [PROPOSED]: "ece2d0",
  [sizeLabel("small")]: "e9cd87",
  [sizeLabel("medium")]: "d9a441",
  [sizeLabel("large")]: "a8842f",
};

export interface NewTicket {
  /** Hidden in the issue, to find it again if GitHub's reply got lost */
  marker: string;
  title: string;
  body: string;
  then?: "build" | "plan";
  /** For a ticket that comes from a plan. The body is made when it is filed, since it names tickets filed before it. */
  planned?: Planned;
}

/** Which ticket of which plan job */
export interface Planned {
  job: number;
  key: number;
  size: Size;
}

/** The Bellhop labels an issue should have. Its other labels are left alone. */
export interface LabelChange {
  want: string[];
}

export interface OutboxRow {
  id: number;
  repo: string;
  issue: number | null;
  /** "edit" gives a ticket the text its plan came to */
  kind: "ticket" | "labels" | "edit";
  payload: string;
  tried: 0 | 1;
  error: string | null;
}

const isStageLabel = (name: string) => name === READY || name === PROPOSED || SIZES.some((size) => name === sizeLabel(size));

/** Labels as they will be once a change has reached GitHub. */
export function applyLabels(labels: string[], change: LabelChange): string[] {
  return [...labels.filter((name) => !isStageLabel(name.toLowerCase())), ...change.want];
}

export interface OutboxOptions {
  db: Db;
  github: GitHub;
  redact: Redact;
  log: Log;
  now: () => number;
  /** Called with the issue GitHub made for a new ticket. */
  onFiled: (repo: string, issue: Issue, ticket: NewTicket) => void;
  /** The text for a ticket from a plan, or undefined if it has to wait for another one's number. */
  plannedBody: (planned: Planned) => string | undefined;
  onLabelled: (repo: string, issue: number, labels: string[]) => void;
  onChange: () => void;
}

/** Changes on their way to GitHub. Anything it does not accept now stays for the next try. */
export class Outbox {
  readonly #o: OutboxOptions;
  readonly #knownLabels = new Set<string>();
  #flushing: Promise<void> | undefined;
  #again = false;

  constructor(options: OutboxOptions) {
    this.#o = options;
  }

  addTicket(repo: string, ticket: NewTicket): void {
    this.#add(repo, null, "ticket", ticket);
  }

  setLabels(repo: string, issue: number, change: LabelChange): void {
    // Only the newest wish for an issue counts.
    this.#o.db.prepare("DELETE FROM outbox WHERE kind = 'labels' AND repo = ? AND issue = ?").run(repo, issue);
    this.#add(repo, issue, "labels", change);
  }

  /** Gives an existing ticket a new text. */
  editTicket(repo: string, issue: number, ticket: NewTicket): void {
    this.#add(repo, issue, "edit", ticket);
  }

  /** New tickets, and new texts for old ones, that GitHub does not have yet. */
  tickets(): (OutboxRow & { ticket: NewTicket })[] {
    return this.#o.db
      .prepare<[], OutboxRow>("SELECT * FROM outbox WHERE kind IN ('ticket','edit') ORDER BY id")
      .all()
      .map((row) => ({ ...row, ticket: JSON.parse(row.payload) as NewTicket }));
  }

  /** Forgets a ticket GitHub refused, and returns it. */
  dismiss(id: number): NewTicket | undefined {
    const row = this.tickets().find((one) => one.id === id && one.error !== null);
    if (row) this.#o.db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
    return row?.ticket;
  }

  /** Tries the refused tickets of a plan again. Returns false if there are none. */
  refile(job: number): boolean {
    const refused = this.tickets().filter((row) => row.error !== null && row.ticket.planned?.job === job);
    for (const { id } of refused) this.#o.db.prepare("UPDATE outbox SET error = NULL WHERE id = ?").run(id);
    return refused.length > 0;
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
        this.#o.log(`REPORT_FAILED, will try again: ${(error as Error).message}`);
      } finally {
        this.#flushing = undefined;
      }
    })();
    return this.#flushing;
  }

  async #flushOnce(): Promise<void> {
    const { db, log } = this.#o;
    for (const row of db.prepare<[], OutboxRow>("SELECT * FROM outbox WHERE error IS NULL ORDER BY id").all()) {
      const where = row.issue === null ? row.repo : `${row.repo}#${row.issue}`;
      try {
        if (row.kind === "ticket") await this.#file(row);
        else if (row.kind === "edit") await this.#edit(row);
        else await this.#label(row);
      } catch (error) {
        if (error instanceof AuthError || error instanceof RateLimitError) throw error;
        const status = (error as { status?: number }).status ?? 0;
        const gone = error instanceof GoneError || error instanceof NotFoundError;
        if (!gone && status !== 403 && status !== 422) {
          log(`${where}: REPORT_FAILED, will try again: ${(error as Error).message}`);
          continue;
        }
        log(`${where}: GitHub refused a change for good: ${(error as Error).message}`);
        if (row.kind !== "labels") {
          const why =
            status === 403 ? "The GitHub token may not create issues there."
            : status === 422 ? "GitHub did not accept the text."
            : "GitHub has no issues there, or the token cannot see that repo.";
          db.prepare("UPDATE outbox SET error = ? WHERE id = ?").run(why, row.id);
        } else {
          db.prepare("DELETE FROM outbox WHERE id = ?").run(row.id);
        }
        this.#o.onChange();
      }
    }
  }

  async #file(row: OutboxRow): Promise<void> {
    const { db, github, redact } = this.#o;
    const ticket = JSON.parse(row.payload) as NewTicket;
    const text = ticket.planned ? this.#o.plannedBody(ticket.planned) : ticket.body;
    if (text === undefined) return; // the ticket it depends on comes first
    // The last try may have worked without its reply reaching us, so look before filing again.
    let issue = row.tried
      ? (await github.listOpenIssues(row.repo)).find((found) => found.body?.includes(ticket.marker))
      : undefined;
    if (!issue) {
      db.prepare("UPDATE outbox SET tried = 1 WHERE id = ?").run(row.id);
      const body = redact(`${text}\n\n${ticket.marker}`.trim());
      issue = await github.createIssue(row.repo, { title: redact(ticket.title), body, labels: [] });
    }
    const filed = issue;
    db.transaction(() => {
      db.prepare("DELETE FROM outbox WHERE id = ?").run(row.id);
      this.#o.onFiled(row.repo, filed, ticket);
    })();
    this.#o.onChange();
  }

  async #edit(row: OutboxRow): Promise<void> {
    const { db, github, redact } = this.#o;
    const ticket = JSON.parse(row.payload) as NewTicket;
    const issue = await github.updateIssue(row.repo, row.issue!, { title: redact(ticket.title), body: redact(ticket.body) });
    db.transaction(() => {
      db.prepare("DELETE FROM outbox WHERE id = ?").run(row.id);
      this.#o.onFiled(row.repo, issue, ticket);
    })();
    this.#o.onChange();
  }

  async #label(row: OutboxRow): Promise<void> {
    const { db, github } = this.#o;
    const { want } = JSON.parse(row.payload) as LabelChange;
    const issue = (await github.listOpenIssues(row.repo)).find((found) => found.number === row.issue);
    if (issue) {
      const names = issue.labels.map((label) => label.name);
      const add = want.filter((name) => !names.some((has) => has.toLowerCase() === name));
      for (const name of add) {
        const key = `${row.repo} ${name}`;
        if (this.#knownLabels.has(key)) continue;
        await github.createLabel(row.repo, name, COLORS[name]!);
        this.#knownLabels.add(key);
      }
      if (add.length > 0) await github.addLabels(row.repo, row.issue!, add);
      for (const name of names) {
        if (!isStageLabel(name.toLowerCase()) || want.includes(name.toLowerCase())) continue;
        await github.removeLabel(row.repo, row.issue!, name).catch((error) => {
          if (!(error instanceof NotFoundError)) throw error; // already gone
        });
      }
      this.#o.onLabelled(row.repo, row.issue!, applyLabels(names, { want }));
    }
    db.prepare("DELETE FROM outbox WHERE id = ?").run(row.id);
    this.#o.onChange();
  }

  #add(repo: string, issue: number | null, kind: OutboxRow["kind"], payload: object): void {
    this.#again = true; // in case one is under way
    this.#o.db
      .prepare("INSERT INTO outbox (repo, issue, kind, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(repo, issue, kind, JSON.stringify(payload), new Date(this.#o.now()).toISOString());
  }
}
