import type { Tickets } from "../board/tickets.js";
import type { Config } from "../config/config.js";
import type { Log, Redact } from "../log.js";
import type { Job, Queue } from "../queue/queue.js";
import { isPlanningPrompt, planningPrompt } from "../runner/prompt.js";
import type { Repos } from "../runner/repos.js";
import { branchFolder, chatName, OrcaDown, type Chat, type Orca } from "./orca.js";
import { mine, type OrcaStore, type Plan, type Said, type Takeover } from "./store.js";

const BUSY_MS = 2000;
const OPEN_MS = 20_000;
const IDLE_MS = 60_000;
/** How long an "Orca is up" is good for. Calls that fail say so sooner. */
const UP_MS = 30_000;
const TIDY_MS = 5 * 60_000;
const IDLE_PLAN_MS = 7 * 24 * 60 * 60 * 1000;
/** Orca does not always say that a turn ended without an answer. */
const SILENT_MS = 3 * 60_000;
const TABS_KEPT = 10;

export interface DeskOptions {
  /** Without it, everything here is off. */
  orca: Orca | undefined;
  store: OrcaStore;
  tickets: Tickets;
  queue: Queue;
  config: Config;
  repos: Pick<Repos, "share" | "settingsRisk"> | undefined;
  redact: Redact;
  log: Log;
  now: () => number;
  onChange: () => void;
  /** Claude has answered in a planning chat. */
  onAnswer: (plan: Plan) => void;
}

/** Keeps Orca and Bellhop in step: planning chats, branches taken over, and a tab for each job. */
export class Desk {
  readonly #o: DeskOptions;
  #up = true; // until it turns out otherwise
  #jobs: Job[] = [];
  #askedAt = -Infinity;
  #tidiedAt = -Infinity;
  #wake = () => {};
  #again = false;

  constructor(options: DeskOptions) {
    this.#o = options;
  }

  status(): "on" | "down" | "off" {
    return !this.#o.orca ? "off" : this.#up ? "on" : "down";
  }

  /** Looks for work now instead of waiting. */
  wake(): void {
    this.#again = true;
    this.#wake();
  }

  /** Shows a job's log in Orca. The job does not wait for it, or notice if it fails. */
  follow(job: Job): void {
    if (!this.#o.orca) return;
    this.#jobs.push(job);
    this.wake();
  }

  /** Runs until aborted. */
  async run(signal: AbortSignal): Promise<void> {
    if (!this.#o.orca) return;
    while (!signal.aborted) {
      this.#again = false;
      const wait = await this.tick(signal);
      if (signal.aborted || this.#again) continue;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, wait);
        this.#wake = done;
        signal.addEventListener("abort", done);
      });
    }
  }

  /** Does all there is to do now. Returns how long to wait before the next look. Never rejects. */
  async tick(signal: AbortSignal): Promise<number> {
    const { orca, store } = this.#o;
    if (!orca) return IDLE_MS;
    const { now } = this.#o;
    if (!this.#up || now() - this.#askedAt > UP_MS) {
      this.#setUp(await orca.isUp());
      this.#askedAt = now();
    }
    if (!this.#up) {
      this.#jobs = []; // a log of the past is no live view
      return IDLE_MS / 4;
    }
    for (const job of this.#jobs.splice(0)) await this.#try(`the tab of job ${job.id}`, signal, () => this.#follow(orca, job));
    for (const plan of store.livePlans()) {
      const failed = (text: string) => store.updatePlan(plan.id, plan.state === "starting" ? { state: "failed", working: false, error: text } : { working: false, error: text });
      await this.#try(`planning ${plan.repo}#${plan.issue}`, signal, () => this.#plan(orca, plan, signal), failed);
    }
    for (const work of store.takeovers()) {
      const failed = (text: string) => store.updateTakeover(work, { state: work.state === "starting" ? "failed" : "open", error: text });
      if (work.state !== "open") await this.#try(`taking over ${work.repo}#${work.issue}`, signal, () => this.#takeover(orca, work, signal), failed);
    }
    if (this.#o.now() - this.#tidiedAt > TIDY_MS) {
      await this.#try("looking after Orca", signal, () => this.#tidy(orca));
      this.#tidiedAt = this.#o.now();
    }
    const plans = store.livePlans();
    if (plans.some((plan) => plan.working || plan.outgoing_state === "waiting" || plan.outgoing_state === "sent")) return BUSY_MS;
    return plans.length > 0 ? OPEN_MS : IDLE_MS;
  }

  /** One thing going wrong does not stop the rest. If Orca went away, the work stays for later. */
  async #try(what: string, signal: AbortSignal, work: () => Promise<void>, failed?: (text: string) => void): Promise<void> {
    if (signal.aborted || !this.#up) return;
    try {
      await work();
    } catch (error) {
      if (signal.aborted) return;
      this.#o.log(`${what}: ${(error as Error).message}`);
      if (error instanceof OrcaDown) this.#setUp(false);
      else failed?.(this.#o.redact((error as Error).message));
    }
  }

  #setUp(up: boolean): void {
    if (up === this.#up) return;
    this.#up = up;
    this.#o.log(up ? "Orca answers again" : "Orca is not answering");
    this.#o.onChange();
  }

  // Planning

  async #plan(orca: Orca, plan: Plan, signal: AbortSignal): Promise<void> {
    if (plan.state === "starting") return this.#startPlan(orca, plan, signal);
    if (plan.state === "closing") return this.#closePlan(orca, plan);
    return this.#talk(orca, plan);
  }

  async #startPlan(orca: Orca, plan: Plan, signal: AbortSignal): Promise<void> {
    const { tickets, config, store } = this.#o;
    const ticket = tickets.get(plan.repo, plan.issue);
    const { base } = config.repos.find((r) => r.full_name === plan.repo)!;
    // The text may have been edited by someone else since the button was pressed.
    if (!ticket?.approved) return store.updatePlan(plan.id, { state: "failed", working: false, error: "The ticket's text has changed. Read it again first." });
    await this.#hand(orca, plan.repo, base, signal);
    // Left by a Bellhop that went down right here
    const left = (await orca.worktrees())?.find((tree) => tree.path.endsWith(`/${chatName(plan)}`));
    if (left) await orca.remove(left.path);
    if (this.#gone(plan, "starting")) return;
    const prompt = planningPrompt(ticket, plan.opening);
    const { session, path } = await orca.openChat({ repo: plan.repo, name: chatName(plan), base, issue: plan.issue, model: plan.model, prompt });
    // If the owner ended it meanwhile, there is now something to close.
    store.updatePlan(plan.id, { session, path, ...(this.#gone(plan, "starting") ? {} : { state: "open" as const, working: true }) });
    this.wake();
  }

  /** Whether the plan is no longer in the state it was in when this began. */
  #gone(plan: Plan, state: Plan["state"]): boolean {
    return this.#o.store.livePlans().find((now) => now.id === plan.id)?.state !== state;
  }

  async #talk(orca: Orca, plan: Plan): Promise<void> {
    const { store, redact, now } = this.#o;
    const chat = await orca.readChat(plan.session!);
    if (!chat) {
      return store.updatePlan(plan.id, { state: "closing", working: false, error: "The chat was closed in Orca." });
    }
    const said = merge(plan.said, readable(chat, redact), chat.limited);
    const changes: Partial<Plan> = {};
    if (JSON.stringify(said) !== JSON.stringify(plan.said)) changes.said = said;

    const waiting = plan.outgoing_state === "waiting" || plan.outgoing_state === "sent";
    const arrived = waiting && mine(said) > plan.outgoing_after!;
    if (arrived) Object.assign(changes, { outgoing: null, outgoing_state: null, outgoing_after: null });

    const since = now() - Date.parse(changes.said ? new Date(now()).toISOString() : plan.last_at);
    const answered = said.length > 0 && said.at(-1)!.from !== "me";
    let working = chat.working ?? !answered;
    if (chat.working === undefined && working && since > SILENT_MS) {
      working = false;
      changes.error = "Claude has not answered. It may have reached your Claude limit. Send something to try again.";
    }
    if (chat.working === false && !answered && said.length === 0) working = true; // it has only just begun
    if (changes.said && plan.error) changes.error = null;
    if (working !== plan.working) changes.working = working;
    if (Object.keys(changes).length > 0 && !this.#gone(plan, "open")) store.updatePlan(plan.id, changes);
    if (plan.working && !working && said.at(-1)?.from === "bellhop" && (!waiting || arrived)) this.#o.onAnswer(plan);

    if (plan.outgoing_state === "waiting" && !arrived) {
      try {
        await orca.send(plan.session!, plan.outgoing!);
      } catch (error) {
        if (error instanceof OrcaDown) throw error; // it may have got there. The next look says
        return store.updatePlan(plan.id, { outgoing_state: "failed", error: redact((error as Error).message) });
      }
      store.updatePlan(plan.id, { outgoing_state: "sent", working: true });
    }
  }

  async #closePlan(orca: Orca, plan: Plan): Promise<void> {
    const end = { state: "closed" as const, working: false, outgoing: null, outgoing_state: null };
    const path = plan.path && (await orca.worktrees())?.some((tree) => tree.path === plan.path) === false ? null : plan.path;
    try {
      if (path) await orca.remove(path);
    } catch (error) {
      if (error instanceof OrcaDown) throw error;
      // Someone worked in there. That is not Bellhop's to throw away.
      return this.#o.store.updatePlan(plan.id, { ...end, error: `${chatName(plan)} is still in Orca, because files were changed there.` });
    }
    this.#o.store.updatePlan(plan.id, end);
  }

  // Taking over

  async #takeover(orca: Orca, work: Takeover, signal: AbortSignal): Promise<void> {
    const { store } = this.#o;
    if (work.state === "closing") return this.#handBack(orca, work, signal);
    await this.#hand(orca, work.repo, work.branch, signal);
    const name = branchFolder(work.issue);
    // It may be there already, if Bellhop went down right here.
    const repoName = work.repo.split("/")[1]!;
    const found = (await orca.worktrees())?.find((tree) => tree.branch === `refs/heads/${work.branch}` && tree.path.includes(`/${repoName}/`));
    const path = found?.path ?? (await orca.openBranch({ ...work, name }));
    store.updateTakeover(work, { state: "open", path, error: null });
  }

  async #handBack(orca: Orca, work: Takeover, signal: AbortSignal): Promise<void> {
    const { store } = this.#o;
    // First hear what was pushed, or the check would take pushed work for unpushed.
    await this.#hand(orca, work.repo, undefined, signal);
    const state = await orca.workState(work.path!);
    if (state === "uncommitted" || state === "unpushed") {
      const what = state === "uncommitted" ? "changes that are not committed" : "commits that are not pushed";
      return store.updateTakeover(work, { state: "open", error: `Not handed back: there are ${what}. Push them or undo them in Orca first.` });
    }
    if (state === "clean") await orca.remove(work.path!);
    store.endTakeover(work);
  }

  /** Gives Orca the newest copy of a repo. With a branch, first looks for settings on it that could cost money. */
  async #hand(orca: Orca, repo: string, branch: string | undefined, signal: AbortSignal): Promise<void> {
    const { base } = this.#o.config.repos.find((r) => r.full_name === repo)!;
    let risk: string | undefined;
    try {
      await this.#o.repos!.share(repo, base, signal);
      if (branch) risk = await this.#o.repos!.settingsRisk(repo, branch, signal);
    } catch (error) {
      this.#o.log(`${repo}: could not be copied for Orca: ${(error as Error).message}`);
      throw new Error("The repo could not be copied from GitHub. The details are in the server's log.");
    }
    if (risk) throw new Error(`Not opened, because this repo has a setting that could charge an API account: ${risk}.`);
    await orca.takeRepo(repo);
  }

  // The rest

  async #follow(orca: Orca, job: Job): Promise<void> {
    const { queue } = this.#o;
    const where = job.repo ? `${job.repo.split("/")[1]}${job.issue ? ` #${job.issue}` : ""}` : "no repo";
    const tab = await orca.follow(job.id, `${where} ${job.kind === "run" ? "question" : job.kind}`);
    const tabs = [...(JSON.parse(queue.getService("orca_tabs") ?? "[]") as string[]), tab];
    for (const old of tabs.splice(0, tabs.length - TABS_KEPT)) await orca.closeTab(old).catch(() => {}); // the owner may have closed it
    queue.setService("orca_tabs", JSON.stringify(tabs));
  }

  /** Closes what is no longer needed, and notices what the owner removed in Orca. */
  async #tidy(orca: Orca): Promise<void> {
    const { store, tickets, now } = this.#o;
    for (const plan of store.livePlans()) {
      const idle = now() - Date.parse(plan.last_at) > IDLE_PLAN_MS;
      if (plan.state === "open" && (idle || !tickets.get(plan.repo, plan.issue)?.open)) store.endPlan(plan.repo, plan.issue);
    }
    const taken = store.takeovers().filter((work) => work.state === "open");
    if (taken.length === 0) return;
    const trees = await orca.worktrees();
    for (const work of taken) {
      if (trees && !trees.some((tree) => tree.path === work.path)) store.endTakeover(work);
      else if (tickets.pull(work.repo, work.issue)?.state !== "open" && !work.error) store.updateTakeover(work, { state: "closing" });
    }
  }
}

/** Without the opening instructions, which the owner did not type. */
const readable = (chat: Chat, redact: Redact): Said[] =>
  chat.said.filter((one) => !(one.from === "me" && isPlanningPrompt(one.text))).map((one) => ({ ...one, text: redact(one.text) }));

/** Orca gives only the newest part of a long chat, so that part goes over the end of what is known. */
export function merge(old: Said[], latest: Said[], limited: boolean): Said[] {
  if (!limited) return latest;
  const same = (a: Said, b: Said) => a.from === b.from && a.text === b.text;
  for (let from = Math.max(0, old.length - latest.length); from < old.length; from++) {
    // The last message known may have been cut off while Claude was still writing it.
    const overlap = old.slice(from);
    if (overlap.every((one, i) => same(one, latest[i]!) || (i === overlap.length - 1 && one.from === latest[i]!.from && latest[i]!.text.startsWith(one.text)))) {
      return [...old.slice(0, from), ...latest];
    }
  }
  return [...old, ...latest];
}
