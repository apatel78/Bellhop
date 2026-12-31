import type { AskCard, AskPage, Board as BoardView, ChatView, HistoryPage, JobView, LogPage, MessageView, TicketPage } from "../api/types.js";
import type { Config } from "../config/config.js";
import type { Db } from "../queue/db.js";
import { chatName } from "../orca/orca.js";
import type { OrcaStore, Plan } from "../orca/store.js";
import type { Job, Message, Queue } from "../queue/queue.js";
import { readLog } from "../runner/job-log.js";
import { modelChoices } from "./actions.js";
import { history, HISTORY_DAYS } from "./history.js";
import type { Outbox } from "./outbox.js";
import { jobCan, jobView, needsOwner, type Tickets } from "./tickets.js";

const DAY = 24 * 60 * 60 * 1000;
const TOKEN_WARNING_MS = 14 * DAY;

export interface BoardOptions {
  db: Db;
  config: Config;
  queue: Queue;
  tickets: Tickets;
  outbox: Outbox;
  store: OrcaStore;
  orca: () => "on" | "down" | "off";
  problems: () => string[];
  tokenExpiresAt: () => string | undefined;
  pushKey: string | null;
  logFolder: string;
  now: () => number;
}

/** Everything the app shows. Reading it changes nothing. */
export class Board {
  readonly #o: BoardOptions;
  readonly #listeners = new Set<() => void>();
  #watching = 0;

  constructor(options: BoardOptions) {
    this.#o = options;
  }

  /** Tells every open app to look again. */
  changed(): void {
    for (const listener of this.#listeners) listener();
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Whether the app is open somewhere. */
  isWatched(): boolean {
    return this.#watching > 0;
  }

  /** Call when an app opens. Returns what to call when it closes. */
  watch(): () => void {
    this.#watching++;
    return () => void this.#watching--;
  }

  board(): BoardView {
    const { config, queue, tickets, outbox } = this.#o;
    const { small, medium, large, plan, ask } = config.models;
    const limit = queue.getService("claude_limit");
    return {
      name: config.ui.display_name,
      repos: config.repos.map((r) => r.full_name),
      today: { used: queue.claimedToday(), cap: config.max_jobs_per_day },
      running: queue.count("running"),
      queued: queue.count("queued"),
      pause: queue.pause() ?? null,
      limit: limit ? (JSON.parse(limit) as BoardView["limit"]) : null,
      problems: [...this.#o.problems(), ...this.#tokenWarning()],
      models: { small, medium, large, plan, ask, choices: modelChoices(config) },
      limits: { turns: config.max_turns, minutes: config.job_timeout_minutes },
      tickets: tickets.cards(),
      asks: queue.lastAsks().map(askCard),
      filing: outbox.tickets().map(({ id, repo, ticket, error }) => ({ id, repo, title: ticket.title, error, job: ticket.planned?.job ?? null })),
      orca: this.#o.orca(),
      pushKey: this.#o.pushKey,
    };
  }

  ticket(repo: string, issue: number): TicketPage | undefined {
    const { queue, tickets } = this.#o;
    const ticket = tickets.get(repo, issue);
    if (!ticket) return undefined;
    const jobs = queue.forTicket(repo, issue);
    return {
      card: tickets.card(ticket),
      body: ticket.body,
      textHash: ticket.textHash,
      messages: queue.messages(jobs).map(messageView),
      jobs: this.#withSteps(jobs),
      chats: this.#o.store.plans(repo, issue).map(chatView),
    };
  }

  #withSteps(jobs: Job[]): JobView[] {
    const { queue } = this.#o;
    const steps = queue.steps(jobs);
    return jobs.map((job) => {
      const check = queue.check(job.id);
      return {
        ...jobView(job),
        steps: steps
          .filter((step) => step.job_id === job.id)
          .map(({ name, state, started_at, finished_at }) => ({ name, state, startedAt: started_at, finishedAt: finished_at })),
        check: check && {
          command: check.command,
          exitCode: check.exit_code,
          seconds: check.seconds,
          passed: check.passed,
          failed: check.failed,
          skipped: check.skipped,
          output: check.output_tail,
        },
      };
    });
  }

  ask(id: number): AskPage | undefined {
    const jobs = this.#o.queue.forAsk(id);
    const last = jobs.at(-1);
    if (!last) return undefined;
    return { card: askCard(last), messages: this.#o.queue.messages(jobs).map(messageView), jobs: jobs.map(jobView) };
  }

  log(jobId: number, after: number): LogPage | undefined {
    const job = this.#o.queue.get(jobId);
    if (!job) return undefined;
    const lines = readLog(this.#o.logFolder, jobId);
    const expired = !lines && job.finished_at !== null && Date.parse(job.finished_at) < this.#o.now() - 14 * DAY;
    return { expired, lines: (lines ?? []).slice(after), next: lines?.length ?? 0 };
  }

  history(days: number): HistoryPage | undefined {
    return HISTORY_DAYS.includes(days) ? history(this.#o.db, days, this.#o.now()) : undefined;
  }

  #tokenWarning(): string[] {
    const expires = this.#o.tokenExpiresAt();
    const left = expires ? Date.parse(expires) - this.#o.now() : Infinity;
    if (left > TOKEN_WARNING_MS) return [];
    const days = Math.max(0, Math.ceil(left / DAY));
    return [`The GitHub token stops working in ${days} ${days === 1 ? "day" : "days"}. Make a new one and put it on the server.`];
  }
}

function askCard(job: Job): AskCard {
  return {
    id: job.ask_id!,
    repo: job.repo,
    title: job.title,
    needsYou: needsOwner(job),
    job: jobView(job),
    can: jobCan(job),
  };
}

const chatView = (plan: Plan): ChatView => ({
  id: plan.id,
  state: plan.state,
  model: plan.model,
  startedAt: plan.created_at,
  working: plan.working,
  error: plan.error,
  messages: [...(plan.opening ? [{ from: "me" as const, text: plan.opening }] : []), ...plan.said],
  outgoing: plan.outgoing === null ? null : { text: plan.outgoing, failed: plan.outgoing_state === "failed" },
  name: chatName(plan),
});

const messageView = (m: Message): MessageView => ({ id: m.id, job: m.job_id, from: m.sender, text: m.text, at: m.created_at });
