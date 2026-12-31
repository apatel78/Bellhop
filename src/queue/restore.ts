import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { StartupError } from "../config/config.js";
import { lockFolder, openDatabase, type Db } from "./db.js";

export interface Restored {
  /** Where the data from before went. Restoring that undoes this. */
  before: string | undefined;
  jobs: number;
  /** Jobs that were waiting or running, and are now stopped */
  stopped: number;
  /** New tickets that were on their way to GitHub, and now wait for the owner */
  held: number;
}

/**
 * Puts a copy of the database in place of the current one. If the copy is no good, nothing changes.
 * GitHub went on since the copy was made, so nothing in it that was under way may go on by itself.
 */
export async function restore(dataDir: string, from: string, now: number): Promise<Restored> {
  if (!existsSync(from)) throw new StartupError(`there is no ${from}`);
  const unlock = lockFolder(dataDir);
  const current = join(dataDir, "bellhop.db");
  const next = join(dataDir, "bellhop.db.restoring");
  try {
    remove(next);
    copyFileSync(from, next);
    const found = prepare(next, now);

    let before: string | undefined;
    if (existsSync(current)) {
      const backups = join(dataDir, "backups");
      mkdirSync(backups, { recursive: true });
      before = join(backups, `before-restore-${new Date(now).toISOString().slice(0, 19).replaceAll(":", "")}.db`);
      await setAside(current, before);
    }
    remove(current);
    renameSync(next, current);
    return { before, ...found };
  } finally {
    remove(next);
    unlock();
  }
}

function prepare(path: string, now: number): Omit<Restored, "before"> {
  let db: Db | undefined;
  try {
    db = new Database(path);
    const healthy = db.pragma("integrity_check", { simple: true }) === "ok";
    if (!healthy || !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs'").get()) throw new Error("not Bellhop's");
  } catch {
    throw new StartupError("that file is damaged, or is not a copy of Bellhop's database");
  } finally {
    db?.close();
  }
  db = openDatabase(path); // also brings an old copy up to date
  try {
    const found = db.transaction(() => holdEverything(db!, new Date(now).toISOString()))();
    db.pragma("journal_mode = DELETE"); // so that all of it is in the one file
    return found;
  } finally {
    db.close();
  }
}

function holdEverything(db: Db, at: string): Omit<Restored, "before"> {
  const stopped = db
    .prepare(
      `UPDATE jobs SET state = 'stopped', code = 'STOPPED', finished_at = ?, not_before = NULL, requeue_at = NULL,
         summary = 'This was not finished when the backup was made. Look on GitHub whether it was done since. If not, try again.'
       WHERE state IN ('queued','running') OR requeue_at IS NOT NULL`,
    )
    .run(at).changes;
  // Labels may have changed since. Tickets may have been filed.
  db.exec("DELETE FROM outbox WHERE kind = 'labels'");
  const held = db
    .prepare("UPDATE outbox SET tried = 1, error = 'This was on its way when the backup was made. Look on GitHub whether it is there already.'")
    .run().changes;
  db.exec(`
    UPDATE plans SET state = 'failed', working = 0, error = 'This had not started when the backup was made.' WHERE state = 'starting';
    UPDATE plans SET outgoing_state = 'failed', working = 0 WHERE outgoing_state IN ('waiting','sent');
    DELETE FROM takeovers WHERE state = 'starting';
    UPDATE takeovers SET state = 'open' WHERE state = 'closing';
  `);
  const { jobs } = db.prepare<[], { jobs: number }>("SELECT count(*) AS jobs FROM jobs").get()!;
  return { jobs, stopped, held };
}

/** Copies the current database, or if it cannot be read, keeps its files as they are. */
async function setAside(current: string, target: string): Promise<void> {
  try {
    const db = new Database(current);
    try {
      await db.backup(target);
    } finally {
      db.close();
    }
  } catch {
    rmSync(target, { force: true });
    for (const end of ["", "-wal", "-shm"]) if (existsSync(current + end)) copyFileSync(current + end, target + end);
  }
}

function remove(path: string): void {
  for (const end of ["", "-wal", "-shm", "-journal"]) rmSync(path + end, { force: true });
}
