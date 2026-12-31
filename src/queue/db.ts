import { join } from "node:path";
import Database from "better-sqlite3";
import { StartupError } from "../config/config.js";

export type Db = Database.Database;

/** One entry per schema version. Add new versions at the end; never change an old one. */
export const MIGRATIONS = [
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
  // Commands come from the app, not from GitHub comments. SQLite cannot change a CHECK, so jobs is made again.
  `
  CREATE TABLE new_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT,
    issue INTEGER,
    -- Questions in the same conversation share the first one's id.
    ask_id INTEGER,
    kind TEXT NOT NULL CHECK (kind IN ('build','run','fix','plan','review')),
    parent_issue INTEGER,
    depends_on TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL CHECK (state IN
      ('queued','running','pr_open','answered','planned','reviewed','blocked','failed','stopped')),
    code TEXT,
    notes TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    model TEXT,
    size TEXT CHECK (size IN ('small','medium','large')),
    branch TEXT,
    pr_url TEXT,
    summary TEXT,
    question TEXT,
    options TEXT NOT NULL DEFAULT '[]',
    filed_issues TEXT NOT NULL DEFAULT '[]',
    fix_round INTEGER,
    turns INTEGER,
    input_tokens INTEGER,
    output_tokens INTEGER,
    reviews_job INTEGER,
    not_before TEXT,
    requeue_at TEXT,
    requeued INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    claimed_at TEXT,
    started_at TEXT,
    finished_at TEXT
  );
  INSERT INTO new_jobs (id, repo, issue, kind, parent_issue, depends_on, state, code, notes, title, branch, pr_url,
      summary, question, options, filed_issues, fix_round, turns, not_before, requeue_at, requeued, created_at,
      claimed_at, started_at, finished_at)
    SELECT id, repo, issue, kind, parent_issue, depends_on, state, code, notes, title, branch, pr_url,
      summary, question, options, filed_issues, fix_round, turns, not_before, requeue_at, requeued, created_at,
      claimed_at, started_at, finished_at FROM jobs;
  DROP TABLE jobs;
  ALTER TABLE new_jobs RENAME TO jobs;
  CREATE UNIQUE INDEX one_active_job ON jobs (repo, issue) WHERE state IN ('queued','running');
  CREATE INDEX jobs_by_state ON jobs (state);
  CREATE INDEX jobs_by_ask ON jobs (ask_id);

  DROP TABLE processed;
  DROP TABLE cursors;
  DROP TABLE outbox;

  -- Every button press, so one that is sent twice acts once.
  CREATE TABLE actions (id TEXT PRIMARY KEY, received_at TEXT NOT NULL, kind TEXT NOT NULL, result TEXT NOT NULL);
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES jobs (id),
    sender TEXT NOT NULL CHECK (sender IN ('me','bellhop')),
    text TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX messages_by_job ON messages (job_id);
  -- Other people's text that the owner allowed, exactly as it was.
  CREATE TABLE approved_text (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    hash TEXT NOT NULL,
    PRIMARY KEY (repo, issue)
  );
  -- The last copy read from GitHub.
  CREATE TABLE tickets (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    url TEXT NOT NULL,
    author TEXT NOT NULL,
    mine INTEGER NOT NULL,
    labels TEXT NOT NULL,
    open INTEGER NOT NULL,
    PRIMARY KEY (repo, issue)
  );
  CREATE TABLE pulls (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    issue INTEGER NOT NULL,
    branch TEXT NOT NULL,
    url TEXT NOT NULL,
    draft INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','merged','closed')),
    merged_at TEXT,
    PRIMARY KEY (repo, number)
  );
  -- Changes GitHub has not accepted yet. A row goes once it has.
  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    issue INTEGER, -- NULL for a ticket that has no number yet
    kind TEXT NOT NULL CHECK (kind IN ('ticket','labels')),
    payload TEXT NOT NULL,
    tried INTEGER NOT NULL DEFAULT 0,
    error TEXT, -- GitHub refused it for good
    created_at TEXT NOT NULL
  );
  `,
  // Builds: problems Claude noticed on the way, and whether a merged pull request's issue has been seen to.
  `
  ALTER TABLE jobs ADD COLUMN follow_ups TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE pulls ADD COLUMN issue_settled INTEGER NOT NULL DEFAULT 0;
  UPDATE pulls SET issue_settled = 1 WHERE state <> 'open';
  `,
  // What the review of a build found, and the devices that get notifications.
  `
  ALTER TABLE jobs ADD COLUMN review TEXT;
  CREATE INDEX jobs_by_time ON jobs (created_at);
  CREATE TABLE push_subscriptions (endpoint TEXT PRIMARY KEY, keys TEXT NOT NULL, created_at TEXT NOT NULL);
  `,
  // Planning, tickets that wait for others, and work that is open in Orca.
  `
  DROP TABLE plan_children;
  ALTER TABLE jobs ADD COLUMN plan TEXT; -- JSON of a JobPlan
  -- Read from the issue's own text, so they come back from GitHub on a rebuilt server.
  ALTER TABLE tickets ADD COLUMN parent INTEGER;
  ALTER TABLE tickets ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE tickets ADD COLUMN closed_as TEXT CHECK (closed_as IN ('done','dropped')); -- NULL while open, or not known yet
  CREATE TABLE plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('starting','open','closing','closed','failed')),
    model TEXT NOT NULL,
    opening TEXT NOT NULL DEFAULT '', -- what the owner said when starting it
    session TEXT,
    path TEXT,
    said TEXT NOT NULL DEFAULT '[]', -- JSON list of Said
    working INTEGER NOT NULL DEFAULT 1,
    error TEXT,
    outgoing TEXT, -- a message on its way to the chat
    outgoing_state TEXT CHECK (outgoing_state IN ('waiting','sent','failed')),
    outgoing_after INTEGER, -- how many messages of the owner's were there before it
    created_at TEXT NOT NULL,
    last_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX one_open_plan ON plans (repo, issue) WHERE state IN ('starting','open','closing');
  CREATE TABLE takeovers (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    branch TEXT NOT NULL,
    pr INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('starting','open','closing','failed')),
    path TEXT,
    error TEXT,
    PRIMARY KEY (repo, issue)
  );
  CREATE TABLE new_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    issue INTEGER,
    kind TEXT NOT NULL CHECK (kind IN ('ticket','labels','edit')),
    payload TEXT NOT NULL,
    tried INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL
  );
  INSERT INTO new_outbox SELECT * FROM outbox;
  DROP TABLE outbox;
  ALTER TABLE new_outbox RENAME TO outbox;
  `,
];

export function openDatabase(path: string): Db {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version > MIGRATIONS.length) {
    db.close();
    throw new StartupError(`${path} was made by a newer version of Bellhop`);
  }
  db.pragma("foreign_keys = OFF"); // so a table can be made again under its own name
  db.transaction(() => {
    for (const sql of MIGRATIONS.slice(version)) db.exec(sql);
    db.pragma(`user_version = ${MIGRATIONS.length}`);
  })();
  db.pragma("foreign_keys = ON");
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
