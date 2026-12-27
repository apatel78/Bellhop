import type { Cursor, Store } from "../poller/store.js";
import type { Db } from "./db.js";

/** Remembers polling progress across restarts. */
export class SqliteStore implements Store {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  getCursor(repo: string) {
    return this.#db
      .prepare<[string], Cursor>("SELECT since, first_started_at AS firstStartedAt FROM cursors WHERE repo = ?")
      .get(repo);
  }

  setCursor(repo: string, cursor: Cursor) {
    this.#db
      .prepare(
        `INSERT INTO cursors (repo, since, first_started_at) VALUES (?, ?, ?)
         ON CONFLICT (repo) DO UPDATE SET since = excluded.since`,
      )
      .run(repo, cursor.since, cursor.firstStartedAt);
  }

  isProcessed(eventId: string) {
    return this.#db.prepare("SELECT 1 FROM processed WHERE event_id = ?").get(eventId) !== undefined;
  }

  markProcessed(eventId: string) {
    this.#db.prepare("INSERT OR IGNORE INTO processed (event_id) VALUES (?)").run(eventId);
  }
}
