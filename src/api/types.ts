// What the server and the app say to each other. The app imports only types from here.

export type Stage = "planning" | "ready" | "building" | "reviewing" | "pr" | "merged";
export type Size = "small" | "medium" | "large";

/** What the owner can do with a ticket or question right now. */
export type Can = "approve" | "ready" | "unready" | "build" | "fix" | "answer" | "retry" | "stop";

export interface JobView {
  id: number;
  kind: "build" | "run" | "fix" | "plan";
  state: "queued" | "running" | "pr_open" | "answered" | "planned" | "blocked" | "failed" | "stopped";
  code: string | null;
  summary: string | null;
  question: string | null;
  options: string[];
  model: string | null;
  turns: number | null;
  tokens: number | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** When it starts again by itself after the usage limit */
  requeueAt: string | null;
  /** Problems outside the ticket that Claude noticed */
  followUps: { title: string; body: string; filed: boolean }[];
  review: ReviewView | null;
  /** On a ticket's own page only */
  steps?: StepView[];
  check?: CheckView | undefined;
}

/** A second look at a build, by a Claude that did not make it. */
export interface ReviewView {
  /** Why there was none, or null */
  failure: string | null;
  model: string;
  summary: string;
  fixed: string[];
  open: string[];
}

export interface StepView {
  name: "clone" | "branch" | "setup" | "claude" | "check" | "review" | "pr";
  state: "running" | "done" | "failed";
  startedAt: string;
  finishedAt: string | null;
}

export interface CheckView {
  command: string;
  exitCode: number;
  seconds: number;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  /** The tests that failed, or else the end of the output */
  output: string;
}

export interface PullView {
  number: number;
  url: string;
  draft: boolean;
  state: "open" | "merged" | "closed";
}

export interface Card {
  repo: string;
  issue: number;
  title: string;
  url: string;
  /** Who wrote it, if not the owner */
  from: string | null;
  size: Size | null;
  stage: Stage;
  /** Waiting for the owner */
  needsYou: boolean;
  job: JobView | null;
  pr: PullView | null;
  can: Can[];
}

export interface AskCard {
  id: number;
  repo: string | null;
  title: string;
  needsYou: boolean;
  job: JobView;
  can: Can[];
}

/** A new ticket on its way to GitHub. */
export interface Filing {
  id: number;
  repo: string;
  title: string;
  /** Why GitHub refused it. It is not tried again. */
  error: string | null;
}

export interface Board {
  name: string;
  repos: string[];
  today: { used: number; cap: number };
  running: number;
  queued: number;
  pause: { reason: string; token?: string; resumeAt?: string } | null;
  /** How full the Claude plan was when Claude Code last said so */
  limit: { status: string; window: string | null; used: number | null; resetsAt: string | null; at: string } | null;
  /** Things that are wrong and not about one ticket */
  problems: string[];
  models: { small: string; medium: string; large: string; ask: string; choices: string[] };
  limits: { turns: number; minutes: number };
  tickets: Card[];
  asks: AskCard[];
  filing: Filing[];
  /** What a browser needs to ask for notifications. null when the server cannot send any */
  pushKey: string | null;
}

export interface MessageView {
  id: number;
  job: number;
  from: "me" | "bellhop";
  text: string;
  at: string;
}

export interface TicketPage {
  card: Card;
  body: string;
  /** Names the exact text shown, for "Use this text" */
  textHash: string;
  messages: MessageView[];
  jobs: JobView[];
}

export interface AskPage {
  card: AskCard;
  messages: MessageView[];
  jobs: JobView[];
}

export interface LogPage {
  /** true once the log is past its 14 days */
  expired: boolean;
  lines: { at: string; stage: string; message: string }[];
  /** Ask again with this to get only newer lines */
  next: number;
}

/** Jobs of one kind, by one model, on tickets of one size. */
export interface HistoryRow {
  kind: JobView["kind"];
  model: string | null;
  size: Size | null;
  jobs: number;
  /** Builds only: how many pull requests were merged, and how many needed a fix */
  merged: number;
  fixed: number;
  blocked: number;
  failed: number;
  stopped: number;
  /** For a job that worked: how long it usually took, and how much Claude read and wrote */
  seconds: number | null;
  tokens: number | null;
}

export interface HistoryPage {
  days: number;
  rows: HistoryRow[];
  total: number;
  /** The newest ones */
  jobs: (JobView & { repo: string | null; issue: number | null; ask: number | null; title: string; merged: boolean })[];
}

export type Action =
  | { kind: "ticket"; repo: string; text: string; then?: "build" }
  | { kind: "ask"; repo: string | null; text: string; ask?: number }
  | { kind: "ready"; repo: string; issue: number; size: Size }
  | { kind: "unready"; repo: string; issue: number }
  | { kind: "approve"; repo: string; issue: number; textHash: string }
  | { kind: "build"; repo: string; issue: number; text?: string; model?: string }
  | { kind: "fix"; repo: string; issue: number; text: string }
  | { kind: "answer"; job: number; text: string }
  | { kind: "retry"; job: number; text?: string; model?: string }
  | { kind: "stop"; job: number }
  | { kind: "followup"; job: number; index: number }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "dismiss"; filing: number }
  | { kind: "notify"; endpoint: string; keys: { p256dh: string; auth: string } }
  | { kind: "unnotify"; endpoint: string }
  | { kind: "testnotify"; endpoint: string };

export type ActionKind = Action["kind"];

export interface ActionResult {
  /** The question just asked */
  ask?: number;
}
