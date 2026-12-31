import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Action, ActionResult } from "../api/types.js";
import type { Config } from "../config/config.js";
import type { Notifier } from "../notify/notifier.js";
import { isPushService } from "../notify/push.js";
import type { Db } from "../queue/db.js";
import { isTaken, type OrcaStore } from "../orca/store.js";
import type { JobPlan, NewJob, Queue, Size } from "../queue/queue.js";
import { READY, SIZES, sizeLabel, type NewTicket, type Outbox } from "./outbox.js";
import { childMarker, cleanBody, cleanTitle, keep, MAX_PLANNED } from "./plan.js";
import { isActive, jobCan, type Ticket, type Tickets } from "./tickets.js";

/** An action that does not fit right now. The message is shown to the owner. */
export class Refusal extends Error {}

const MAX_TEXT = 20_000;
const MAX_TITLE = 200; // GitHub's own limit is 256
export const MODELS = ["haiku", "sonnet", "opus"];

const text = z.string().trim().min(1).max(MAX_TEXT);
const optionalText = z.string().trim().max(MAX_TEXT).optional();
const issue = z.int().positive();
const size = z.enum(["small", "medium", "large"]);
const job = z.int().positive();
const repo = z.string().max(200);
const model = z.string().max(100).optional();
const endpoint = z.string().max(2000).refine(isPushService);
const base64url = z.string().max(200).regex(/^[A-Za-z0-9_-]+$/);

const actionSchema: z.ZodType<Action> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ticket"), repo, text, then: z.enum(["build", "plan"]).optional() }),
  z.strictObject({ kind: z.literal("ask"), repo: repo.nullable(), text, ask: job.optional() }),
  z.strictObject({ kind: z.literal("ready"), repo, issue, size }),
  z.strictObject({ kind: z.literal("unready"), repo, issue }),
  z.strictObject({ kind: z.literal("approve"), repo, issue, textHash: z.string().length(64) }),
  z.strictObject({ kind: z.literal("build"), repo, issue, text: optionalText, model }),
  z.strictObject({ kind: z.literal("fix"), repo, issue, text }),
  z.strictObject({ kind: z.literal("answer"), job, text }),
  z.strictObject({ kind: z.literal("retry"), job, text: optionalText, model }),
  z.strictObject({ kind: z.literal("stop"), job }),
  z.strictObject({ kind: z.literal("plan"), repo, issue, text: optionalText, model }),
  z.strictObject({ kind: z.literal("say"), repo, issue, text }),
  z.strictObject({ kind: z.literal("maketickets"), repo, issue }),
  z.strictObject({ kind: z.literal("endplan"), repo, issue }),
  z.strictObject({
    kind: z.literal("file"),
    job,
    issues: z.array(z.strictObject({ key: z.int(), title: z.string().trim().min(1).max(MAX_TITLE), body: text, size })).min(1).max(MAX_PLANNED),
  }),
  z.strictObject({ kind: z.literal("refile"), job }),
  z.strictObject({ kind: z.literal("buildall"), repo, issue }),
  z.strictObject({ kind: z.literal("stopall"), repo, issue }),
  z.strictObject({ kind: z.literal("takeover"), repo, issue }),
  z.strictObject({ kind: z.literal("handback"), repo, issue }),
  z.strictObject({ kind: z.literal("followup"), job, index: z.int().min(0).max(9) }),
  z.strictObject({ kind: z.literal("pause") }),
  z.strictObject({ kind: z.literal("resume") }),
  z.strictObject({ kind: z.literal("dismiss"), filing: z.int().positive() }),
  z.strictObject({ kind: z.literal("notify"), endpoint, keys: z.strictObject({ p256dh: base64url, auth: base64url }) }),
  z.strictObject({ kind: z.literal("unnotify"), endpoint }),
  z.strictObject({ kind: z.literal("testnotify"), endpoint }),
]);

/** What a request must look like. Nothing else gets through. */
export const requestSchema = z.strictObject({ id: z.uuid(), action: actionSchema });

export interface ActionsOptions {
  db: Db;
  config: Config;
  queue: Queue;
  tickets: Tickets;
  outbox: Outbox;
  store: OrcaStore;
  /** Whether Orca answers right now */
  orca: () => "on" | "down" | "off";
  notifier: Notifier;
  now: () => number;
  onChange: () => void;
}

/** Does what the owner's buttons ask for. */
export class Actions {
  readonly #o: ActionsOptions;

  constructor(options: ActionsOptions) {
    this.#o = options;
  }

  /** Does an action once, however often it arrives. Throws a Refusal, having changed nothing, if it does not fit. */
  handle(id: string, action: Action): ActionResult {
    const { db, now, onChange } = this.#o;
    const result = db.transaction(() => {
      const before = db.prepare<[string], { result: string }>("SELECT result FROM actions WHERE id = ?").get(id);
      if (before) return JSON.parse(before.result) as ActionResult;
      const result = this.#do(action);
      db.prepare("INSERT INTO actions (id, received_at, kind, result) VALUES (?, ?, ?, ?)").run(
        id,
        new Date(now()).toISOString(),
        action.kind,
        JSON.stringify(result),
      );
      return result;
    })();
    onChange();
    return result;
  }

  /** For a ticket that asked for more as soon as it was filed. If that no longer fits, it just stays on the board. */
  startFiled(repo: string, issue: number, what: "build" | "plan"): void {
    try {
      const ticket = this.#ticket(repo, issue);
      if (what === "build") this.#build(ticket, {});
      else this.#plan(ticket, {});
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
    }
  }

  #do(action: Action): ActionResult {
    const { queue, tickets, outbox, notifier, store, config } = this.#o;
    switch (action.kind) {
      case "ticket":
        return this.#newTicket(action);
      case "ask":
        return this.#ask(action);
      case "ready": {
        const ticket = this.#ticket(action.repo, action.issue);
        const { can } = tickets.card(ticket);
        if (!can.includes("ready")) throw new Refusal("This ticket is past Planning, so its size stays as it is.");
        outbox.setLabels(ticket.repo, ticket.issue, { want: [READY, sizeLabel(action.size)] });
        return {};
      }
      case "unready": {
        const ticket = this.#ticket(action.repo, action.issue);
        if (!tickets.card(ticket).can.includes("unready")) throw new Refusal("This ticket is not in Ready.");
        outbox.setLabels(ticket.repo, ticket.issue, { want: ticket.size ? [sizeLabel(ticket.size)] : [] });
        return {};
      }
      case "approve": {
        const ticket = this.#ticket(action.repo, action.issue);
        if (ticket.textHash !== action.textHash) throw new Refusal("The text has just changed. Read it again first.");
        tickets.approve(ticket.repo, ticket.issue, ticket.textHash);
        return {};
      }
      case "build":
        this.#build(this.#ticket(action.repo, action.issue), action);
        return {};
      case "fix":
        this.#fix(this.#ticket(action.repo, action.issue), action.text);
        return {};
      case "answer":
      case "retry":
        this.#again(action);
        return {};
      case "stop": {
        if (!queue.stop(action.job)) throw new Refusal("That job is not queued or running any more.");
        return {};
      }
      case "plan":
        this.#plan(this.#ticket(action.repo, action.issue), action);
        return {};
      case "say": {
        const { plan } = this.#openPlan(action, "say", "Claude is still writing. Wait for it to finish first.");
        store.say(plan, action.text);
        return {};
      }
      case "maketickets": {
        const { ticket } = this.#openPlan(action, "maketickets", "Claude is still writing. Wait for it to finish first.");
        queue.add({ ...this.#base(ticket), kind: "plan", notes: "", model: config.models.plan });
        return {};
      }
      case "endplan": {
        const { ticket } = this.#openPlan(action, "endplan", "A plan is being made into tickets. Stop that first.");
        store.endPlan(ticket.repo, ticket.issue);
        const last = queue.forTicket(ticket.repo, ticket.issue).at(-1);
        const draft = last && queue.plan(last.id);
        if (draft?.state === "draft") queue.savePlan(last!.id, { ...draft, state: "dropped" });
        return {};
      }
      case "file":
        this.#file(action);
        return {};
      case "refile":
        if (!outbox.refile(action.job)) throw new Refusal("There is nothing left to try again.");
        return {};
      case "buildall":
        this.#buildAll(this.#ticket(action.repo, action.issue));
        return {};
      case "stopall": {
        const ticket = this.#ticket(action.repo, action.issue);
        const going = tickets.children(ticket.repo, ticket.issue).flatMap((child) => queue.forTicket(child.repo, child.issue).slice(-1));
        // The last one first, so none starts in between.
        const stopped = going.reverse().filter((last) => queue.stop(last.id));
        if (stopped.length === 0) throw new Refusal("None of its tickets is queued or running any more.");
        return {};
      }
      case "takeover": {
        const ticket = this.#ticket(action.repo, action.issue);
        this.#needOrca();
        const pr = tickets.pull(ticket.repo, ticket.issue);
        if (!tickets.card(ticket).can.includes("takeover") || !pr) throw new Refusal("There is no pull request to take over right now.");
        store.takeOver({ repo: ticket.repo, issue: ticket.issue, branch: pr.branch, pr: pr.number });
        return {};
      }
      case "handback": {
        const ticket = this.#ticket(action.repo, action.issue);
        if (!tickets.card(ticket).can.includes("handback")) throw new Refusal("This ticket is not in your hands right now.");
        this.#needOrca();
        store.updateTakeover(ticket, { state: "closing", error: null });
        return {};
      }
      case "followup": {
        const repo = queue.get(action.job)?.repo;
        if (!repo) throw new Refusal("There is no such job.");
        const found = queue.takeFollowUp(action.job, action.index);
        if (!found) throw new Refusal("That one is filed already.");
        return this.#newTicket({ kind: "ticket", repo, text: `${found.title.replace(/\s+/g, " ").trim()}\n${found.body}` });
      }
      case "pause":
        queue.pauseByOwner();
        return {};
      case "resume": {
        const reason = queue.pause()?.reason;
        if (reason === "CONFIG") throw new Refusal("The server's config file says paused: true. Change it there, then restart Bellhop.");
        if (reason === "AUTH_FAILED") throw new Refusal("Renew the token on the server first, then restart Bellhop.");
        queue.resume();
        return {};
      }
      case "dismiss":
        this.#dismiss(action.filing);
        return {};
      case "notify":
        if (!notifier.publicKey) throw new Refusal("This server has no keys for notifications yet. Run its setup script again.");
        notifier.add(action);
        return {};
      case "unnotify":
        notifier.remove(action.endpoint);
        return {};
      case "testnotify":
        if (!notifier.test(action.endpoint)) throw new Refusal("The server no longer knows this device. Turn notifications off and on again.");
        return {};
    }
  }

  #newTicket(action: Extract<Action, { kind: "ticket" }>): ActionResult {
    this.#checkRepo(action.repo);
    const [first = "", ...rest] = action.text.split(/\r?\n/);
    const long = first.length > MAX_TITLE;
    this.#o.outbox.addTicket(action.repo, {
      marker: `<!-- bellhop:ticket id=${randomUUID()} -->`,
      title: long ? `${first.slice(0, MAX_TITLE - 1)}…` : first,
      body: long ? action.text : rest.join("\n").trim(),
      ...(action.then ? { then: action.then } : {}),
    });
    return {};
  }

  /** A new question, or the next one in a conversation. */
  #ask(action: Extract<Action, { kind: "ask" }>): ActionResult {
    const { queue, config } = this.#o;
    if (action.repo !== null) this.#checkRepo(action.repo);
    let title = action.text.split(/\r?\n/)[0]!.slice(0, MAX_TITLE);
    if (action.ask !== undefined) {
      const last = queue.forAsk(action.ask).at(-1);
      if (!last || last.repo !== action.repo) throw new Refusal("That conversation is gone.");
      if (isActive(last)) throw new Refusal("Bellhop is still working on your last question.");
      title = last.title;
    }
    const added = queue.add({
      repo: action.repo,
      issue: null,
      ask_id: action.ask ?? null,
      kind: "run",
      notes: action.text,
      title,
      model: config.models.ask,
    });
    return { ask: added.ask_id! };
  }

  #needOrca(): void {
    const { orca } = this.#o;
    if (orca() === "off") throw new Refusal("This server has no Orca yet. Run its setup script again.");
    if (orca() === "down") throw new Refusal("Orca is not answering right now, so this has to wait. Everything else still works.");
  }

  #plan(ticket: Ticket, options: { text?: string; model?: string }): void {
    const { store, tickets, config } = this.#o;
    this.#needOrca();
    if (store.openPlan(ticket.repo, ticket.issue)) throw new Refusal("There is a planning chat for this ticket already.");
    if (!ticket.approved) throw new Refusal("Someone else wrote this ticket. Allow its text first.");
    if (!tickets.card(ticket).can.includes("plan")) throw new Refusal("This ticket cannot be planned right now.");
    store.addPlan({ ...ticket, model: options.model ? this.#model(options.model, null) : config.models.plan, opening: options.text ?? "" });
  }

  #openPlan(action: { repo: string; issue: number }, can: "say" | "maketickets" | "endplan", otherwise: string) {
    const ticket = this.#ticket(action.repo, action.issue);
    const plan = this.#o.store.openPlan(ticket.repo, ticket.issue);
    if (!plan || plan.state === "closing") throw new Refusal("That planning chat has ended.");
    if (!this.#o.tickets.card(ticket).can.includes(can)) throw new Refusal(otherwise);
    return { ticket, plan };
  }

  /** Sends the tickets of a plan to GitHub, as the owner left them. */
  #file(action: Extract<Action, { kind: "file" }>): void {
    const { queue, outbox, store } = this.#o;
    const old = queue.get(action.job);
    const plan = queue.plan(action.job);
    if (!old || !plan || old.repo === null || old.issue === null) throw new Refusal("There is no such plan.");
    const ticket = this.#ticket(old.repo, old.issue);
    if (plan.state !== "draft") throw new Refusal("Those tickets are filed already.");
    if (queue.siblings(old).at(-1)!.id !== old.id) throw new Refusal("There is a newer plan. Look again first.");
    if (!ticket.open) throw new Refusal("That ticket is closed.");
    const wanted = new Map(action.issues.map((one) => [one.key, one]));
    if ([...wanted.keys()].some((key) => !plan.issues.some((one) => one.key === key))) throw new Refusal("The plan has just changed. Look again first.");

    const issues = keep(plan.issues, new Set(wanted.keys())).map((one) => {
      const { title, body, size } = wanted.get(one.key)!;
      return { ...one, title: cleanTitle(title), body: cleanBody(body), size };
    });
    if (issues.some((one) => !one.body)) throw new Refusal("One of the tickets has no text.");
    queue.savePlan(old.id, { state: "filing", issues });
    store.endPlan(ticket.repo, ticket.issue);
    // A plan of one is the ticket itself, better described. Someone else's words are left alone.
    const itself = plan.issues.length === 1 && ticket.mine;
    for (const one of issues) {
      const { key, title, body, size } = one;
      const next: NewTicket = { marker: childMarker(ticket.issue, one), title, body, planned: { job: old.id, key, size } };
      if (itself) outbox.editTicket(ticket.repo, ticket.issue, next);
      else outbox.addTicket(ticket.repo, next);
    }
  }

  /** Forgets a ticket GitHub refused. If it came from a plan, the others go on without it. */
  #dismiss(filing: number): void {
    const { outbox, queue } = this.#o;
    const ticket = outbox.dismiss(filing);
    if (!ticket) throw new Refusal("That ticket is no longer waiting.");
    if (!ticket.planned) return;
    const { job, key } = ticket.planned;
    const plan = queue.plan(job)!;
    const issues = keep(plan.issues, new Set(plan.issues.map((one) => one.key).filter((other) => other !== key)));
    queue.savePlan(job, settled({ ...plan, issues }));
  }

  /** Queues every part of a bigger ticket that still has to be built. The queue holds back those that wait for another. */
  #buildAll(parent: Ticket): void {
    const { queue, tickets } = this.#o;
    let queued = 0;
    const children = tickets.children(parent.repo, parent.issue);
    const planned = children.find((child) => child.open && this.#planning(child));
    if (planned) throw new Refusal(`#${planned.issue} is being planned. End that planning chat first.`);
    for (const child of children) {
      const { stage, job } = tickets.card(child);
      if (!child.open || job?.state === "queued" || job?.state === "running" || (stage !== "planning" && stage !== "ready")) continue;
      queue.add({ ...this.#base(child), kind: "build", notes: "", model: this.#model(undefined, child.size), parent_issue: parent.issue, depends_on: JSON.stringify(child.dependsOn) });
      queued++;
    }
    if (queued === 0) throw new Refusal("There is nothing left to build here.");
  }

  #build(ticket: Ticket, options: { text?: string; model?: string }): void {
    const { queue, tickets } = this.#o;
    const { stage, job: last, pr } = tickets.card(ticket);
    if (!ticket.open) throw new Refusal("That ticket is closed.");
    if (last && (last.state === "queued" || last.state === "running")) throw new Refusal(`This ticket already has a ${last.state} job.`);
    if (stage === "pr") throw new Refusal(`PR #${pr!.number} is already open for this ticket. Use Fix to change it.`);
    if (!ticket.approved && !options.text) throw new Refusal("Someone else wrote this ticket. Allow its text first, or say what to do.");
    if (this.#planning(ticket)) throw new Refusal("This ticket is being planned. End the planning chat first.");
    queue.add({
      ...this.#base(ticket),
      kind: "build",
      notes: options.text ?? "",
      model: this.#model(options.model, ticket.size),
      depends_on: JSON.stringify(ticket.dependsOn),
    });
  }

  #planning(ticket: Ticket): boolean {
    const plan = this.#o.store.openPlan(ticket.repo, ticket.issue);
    return plan !== undefined && plan.state !== "closing";
  }

  #notTaken({ repo, issue }: Ticket): void {
    if (isTaken(this.#o.store.takeover(repo, issue))) throw new Refusal("This branch is in your hands in Orca. Hand it back first.");
  }

  #fix(ticket: Ticket, notes: string): void {
    const { queue, tickets, config } = this.#o;
    const last = queue.forTicket(ticket.repo, ticket.issue).at(-1);
    if (last && isActive(last)) throw new Refusal(`This ticket already has a ${last.state} job.`);
    const pr = tickets.pull(ticket.repo, ticket.issue);
    if (pr?.state !== "open") throw new Refusal("That PR is no longer open, so there is nothing to fix.");
    this.#notTaken(ticket);
    const max = config.max_fix_rounds_per_pr;
    const done = queue.fixRounds(pr.url);
    if (done >= max) {
      throw new Refusal(`This PR already had ${done} fix rounds, and the limit is ${max}. Finish it by hand, or close it and build again.`);
    }
    queue.add({
      ...this.#base(ticket),
      kind: "fix",
      notes,
      model: this.#model(undefined, ticket.size),
      branch: pr.branch,
      pr_url: pr.url,
      fix_round: done + 1,
    });
  }

  /** Runs a job again: with an answer to Claude's question, or just another try. */
  #again(action: Extract<Action, { kind: "answer" | "retry" }>): void {
    const { queue, tickets } = this.#o;
    const old = queue.get(action.job);
    if (!old) throw new Refusal("There is no such job.");
    if (old.repo !== null) this.#checkRepo(old.repo);
    const last = queue.siblings(old).at(-1)!;
    if (last.id !== old.id) throw new Refusal("Something newer has happened here. Look again first.");
    if (!jobCan(old).includes(action.kind)) {
      throw new Refusal(isActive(old) ? "That job is still going." : "That job has finished, so there is nothing to run again.");
    }
    const chosen = action.kind === "retry" ? action.model : undefined;
    const next: NewJob = {
      repo: old.repo,
      issue: old.issue,
      ask_id: old.ask_id,
      kind: old.kind,
      notes: action.text ?? "",
      title: old.title,
      model: chosen ? this.#model(chosen, null) : old.model,
      size: old.size,
      parent_issue: old.parent_issue,
      // Trying again after a dependency was dropped means: build it anyway.
      depends_on: old.code === "DEPENDENCY_DROPPED" ? "[]" : old.depends_on,
    };
    if (old.issue !== null) {
      const ticket = this.#ticket(old.repo!, old.issue);
      const pr = tickets.pull(old.repo!, old.issue);
      if (old.kind === "build" && pr?.state === "open") throw new Refusal(`PR #${pr.number} is already open for this ticket.`);
      if (old.kind === "build" && !ticket.open) throw new Refusal("That ticket is closed.");
      if (old.kind === "plan" && !this.#planning(ticket)) throw new Refusal("The planning chat has ended. Plan it again first.");
      if (old.kind === "build" && this.#planning(ticket)) throw new Refusal("This ticket is being planned. End the planning chat first.");
      if (old.kind === "fix") {
        this.#notTaken(ticket);
        if (pr?.state !== "open") throw new Refusal("That PR is no longer open, so there is nothing to fix.");
        Object.assign(next, { branch: pr.branch, pr_url: pr.url, fix_round: old.fix_round });
      }
    }
    queue.add(next);
  }

  #base(ticket: Ticket) {
    return { repo: ticket.repo, issue: ticket.issue, title: ticket.title, size: ticket.size };
  }

  #ticket(repo: string, issue: number): Ticket {
    this.#checkRepo(repo);
    const ticket = this.#o.tickets.get(repo, issue);
    if (!ticket) throw new Refusal("Bellhop does not know that ticket.");
    return ticket;
  }

  #checkRepo(repo: string): void {
    if (!this.#o.config.repos.some((r) => r.full_name === repo)) throw new Refusal("That repo is not on Bellhop's list.");
  }

  #model(chosen: string | undefined, size: Size | null): string {
    const { models } = this.#o.config;
    if (chosen === undefined) return models[size ?? "medium"];
    if (!modelChoices(this.#o.config).includes(chosen)) throw new Refusal("That model is not one of the choices.");
    return chosen;
  }
}

export function modelChoices(config: Config): string[] {
  return [...new Set([...MODELS, ...SIZES.map((size) => config.models[size]), config.models.plan, config.models.ask])];
}

/** A plan is filed once every ticket in it has its number. */
export const settled = (plan: JobPlan): JobPlan => ({
  ...plan,
  state: plan.issues.length === 0 ? "dropped" : plan.issues.every((one) => one.issue !== undefined) ? "filed" : plan.state,
});
