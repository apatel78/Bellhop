import { join } from "node:path";
import Database from "better-sqlite3";
import { StartupError } from "../config/config.js";

export type Db = Database.Database;

/** One entry per schema version. Add new versions at the end; never change an old one. */
const MIGRATIONS = [
  `
  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('build','run','fix','plan')),
    parent_issue INTEGER,
    depends_on TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL CHECK (state IN
      ('queued','running','pr_open','answered','planned','blocked','failed','stopped')),
    code TEXT,
    trigger_id TEXT NOT NULL UNIQUE,
    notes TEXT NOT NULL DEFAULT '',
    branch TEXT,
    pr_url TEXT,
    pr_state TEXT CHECK (pr_state IN ('open','merged','closed')),
    summary TEXT,
    question TEXT,
    options TEXT NOT NULL DEFAULT '[]',
    filed_issues TEXT NOT NULL DEFAULT '[]',
    fix_round INTEGER,
    turns INTEGER,
    title TEXT NOT NULL,
    command_text TEXT NOT NULL,
    not_before TEXT,
    created_at TEXT NOT NULL,
    claimed_at TEXT,
    started_at TEXT,
    finished_at TEXT,
    status_updated_at TEXT NOT NULL
  );
  -- The lock: one queued or running job per issue.
  CREATE UNIQUE INDEX one_active_job ON jobs (repo, issue) WHERE state IN ('queued','running');
  CREATE INDEX jobs_by_state ON jobs (state);

  CREATE TABLE processed (event_id TEXT PRIMARY KEY);
  CREATE TABLE cursors (repo TEXT PRIMARY KEY, since TEXT NOT NULL, first_started_at TEXT NOT NULL);
  CREATE TABLE service (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE stages (
    job_id INTEGER NOT NULL REFERENCES jobs (id),
    name TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('waiting','running','done','failed')),
    started_at TEXT,
    finished_at TEXT,
    PRIMARY KEY (job_id, name)
  );
  CREATE TABLE checks (
    job_id INTEGER PRIMARY KEY REFERENCES jobs (id),
    command TEXT NOT NULL,
    exit_code INTEGER NOT NULL,
    seconds REAL NOT NULL,
    passed INTEGER,
    failed INTEGER,
    skipped INTEGER,
    output_tail TEXT NOT NULL
  );
  CREATE TABLE plan_children (
    parent_job INTEGER NOT NULL REFERENCES jobs (id),
    issue INTEGER NOT NULL,
    key INTEGER NOT NULL,
    title TEXT NOT NULL,
    criteria TEXT NOT NULL,
    depends_on TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (parent_job, key)
  );

  -- Comments still to be posted. A row goes once GitHub has accepted it.
  -- With a job_id, the issue's label and status block are updated too.
  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    job_id INTEGER REFERENCES jobs (id),
    state TEXT,
    body TEXT NOT NULL
  );
  `,
  // A job stopped by the plan's usage limit is queued again by itself, once.
  `
  ALTER TABLE jobs ADD COLUMN requeue_at TEXT;
  ALTER TABLE jobs ADD COLUMN requeued INTEGER NOT NULL DEFAULT 0;
  `,
];

export function openDatabase(path: string): Db {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version > MIGRATIONS.length) {
    db.close();
    throw new StartupError(`${path} was made by a newer version of Bellhop`);
  }
  db.transaction(() => {
    for (const sql of MIGRATIONS.slice(version)) db.exec(sql);
    db.pragma(`user_version = ${MIGRATIONS.length}`);
  })();
  return db;
}

/**
 * Makes sure only one Bellhop uses this folder. The lock is an open SQLite transaction, so the
 * system releases it when the process ends, however it ends. Returns a function that releases it.
 */
export function lockFolder(folder: string): () => void {
  const lock = new Database(join(folder, "bellhop.lock"), { timeout: 0 });
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
    throw new StartupError(`another Bellhop is already running on ${folder}`);
  }
  return () => lock.close();
}
