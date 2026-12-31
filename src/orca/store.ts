import type { Db } from "../queue/db.js";

export interface Said {
  from: "me" | "bellhop" | "error";
  text: string;
}

/** A planning chat. It lives in Orca; this is Bellhop's copy, which stays when the chat is gone. */
export interface Plan {
  id: number;
  repo: string;
  issue: number;
  state: "starting" | "open" | "closing" | "closed" | "failed";
  model: string;
  opening: string;
  /** Names the chat in Orca */
  session: string | null;
  /** Its worktree on the server */
  path: string | null;
  said: Said[];
  working: boolean;
  error: string | null;
  outgoing: string | null;
  outgoing_state: "waiting" | "sent" | "failed" | null;
  outgoing_after: number | null;
  created_at: string;
  /** When something was last said */
  last_at: string;
}

/** A pull request's branch the owner has open in Orca. */
export interface Takeover {
  repo: string;
  issue: number;
  branch: string;
  pr: number;
  state: "starting" | "open" | "closing" | "failed";
  path: string | null;
  error: string | null;
}

type PlanRow = Omit<Plan, "said" | "working"> & { said: string; working: 0 | 1 };
const LIVE = "('starting','open','closing')";

/** What Bellhop has open in Orca, or wants to. */
export class OrcaStore {
  readonly #db: Db;
  readonly #at: () => string;
  readonly #onChange: () => void;

  constructor(db: Db, now: () => number, onChange: () => void) {
    this.#db = db;
    this.#at = () => new Date(now()).toISOString();
    this.#onChange = onChange;
  }

  // Planning chats

  addPlan(plan: Pick<Plan, "repo" | "issue" | "model" | "opening">): void {
    const at = this.#at();
    this.#db
      .prepare("INSERT INTO plans (repo, issue, state, model, opening, created_at, last_at) VALUES (?, ?, 'starting', ?, ?, ?, ?)")
      .run(plan.repo, plan.issue, plan.model, plan.opening, at, at);
    this.#onChange();
  }

  /** Every planning chat a ticket has had, oldest first. */
  plans(repo: string, issue: number): Plan[] {
    return this.#db.prepare<[string, number], PlanRow>("SELECT * FROM plans WHERE repo = ? AND issue = ? ORDER BY id").all(repo, issue).map(read);
  }

  /** The one that is still going, if any. */
  openPlan(repo: string, issue: number): Plan | undefined {
    const row = this.#db.prepare<[string, number], PlanRow>(`SELECT * FROM plans WHERE repo = ? AND issue = ? AND state IN ${LIVE}`).get(repo, issue);
    return row && read(row);
  }

  livePlans(): Plan[] {
    return this.#db.prepare<[], PlanRow>(`SELECT * FROM plans WHERE state IN ${LIVE} ORDER BY id`).all().map(read);
  }

  updatePlan(id: number, changes: Partial<Omit<Plan, "id">>): void {
    const { said, working, ...rest } = changes;
    const columns = { ...rest, ...(said ? { said: JSON.stringify(said), last_at: this.#at() } : {}), ...(working === undefined ? {} : { working: Number(working) }) };
    const set = Object.keys(columns).map((column) => `${column} = @${column}`);
    this.#db.prepare(`UPDATE plans SET ${set.join(", ")} WHERE id = @id`).run({ ...columns, id });
    this.#onChange();
  }

  /** Puts a message on its way. The owner sees it at once, marked as not there yet. */
  say(plan: Plan, text: string): void {
    this.updatePlan(plan.id, { outgoing: text, outgoing_state: "waiting", outgoing_after: mine(plan.said), error: null });
  }

  /** The chat is no longer needed. Its text stays. */
  endPlan(repo: string, issue: number): void {
    const plan = this.openPlan(repo, issue);
    if (plan && plan.state !== "closing") this.updatePlan(plan.id, { state: "closing", working: false, error: null });
  }

  // Taken over

  takeover(repo: string, issue: number): Takeover | undefined {
    return this.#db.prepare<[string, number], Takeover>("SELECT * FROM takeovers WHERE repo = ? AND issue = ?").get(repo, issue);
  }

  takeovers(): Takeover[] {
    return this.#db.prepare<[], Takeover>("SELECT * FROM takeovers WHERE state <> 'failed' ORDER BY rowid").all();
  }

  takeOver(work: Pick<Takeover, "repo" | "issue" | "branch" | "pr">): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO takeovers (repo, issue, branch, pr, state) VALUES (@repo, @issue, @branch, @pr, 'starting')")
      .run(work);
    this.#onChange();
  }

  updateTakeover({ repo, issue }: Pick<Takeover, "repo" | "issue">, changes: Partial<Pick<Takeover, "state" | "path" | "error">>): void {
    const set = Object.keys(changes).map((column) => `${column} = @${column}`);
    const { changes: rows } = this.#db
      .prepare(`UPDATE takeovers SET ${set.join(", ")} WHERE repo = @repo AND issue = @issue`)
      .run({ ...changes, repo, issue });
    if (rows > 0) this.#onChange();
  }

  endTakeover({ repo, issue }: Pick<Takeover, "repo" | "issue">): void {
    this.#db.prepare("DELETE FROM takeovers WHERE repo = ? AND issue = ?").run(repo, issue);
    this.#onChange();
  }
}

const read = (row: PlanRow): Plan => ({ ...row, said: JSON.parse(row.said) as Said[], working: row.working === 1 });

/** How many messages are the owner's. */
export const mine = (said: Said[]): number => said.filter((one) => one.from === "me").length;

/** Whether the owner's branch is in their own hands, so Bellhop keeps off it. */
export const isTaken = (takeover: Takeover | undefined): boolean => takeover !== undefined && takeover.state !== "failed";

/** Claude has said something and waits for a reply. */
export const waitsForOwner = (plan: Plan | undefined): boolean =>
  plan?.state === "open" && !plan.working && plan.outgoing_state !== "waiting" && plan.outgoing_state !== "sent";
