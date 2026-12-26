/**
 * What the poller must remember. Kept in memory for now, which is enough for a dry run.
 * Build step 2 replaces this with the SQLite tables "cursors" and "processed".
 */
export interface Store {
  getCursor(repo: string): Cursor | undefined;
  setCursor(repo: string, cursor: Cursor): void;
  isProcessed(eventId: string): boolean;
  markProcessed(eventId: string): void;
}

export interface Cursor {
  since: string;
  firstStartedAt: string;
}

export class MemoryStore implements Store {
  readonly #cursors = new Map<string, Cursor>();
  readonly #processed = new Set<string>();

  getCursor(repo: string) {
    return this.#cursors.get(repo);
  }
  setCursor(repo: string, cursor: Cursor) {
    this.#cursors.set(repo, cursor);
  }
  isProcessed(eventId: string) {
    return this.#processed.has(eventId);
  }
  markProcessed(eventId: string) {
    this.#processed.add(eventId);
  }
}
