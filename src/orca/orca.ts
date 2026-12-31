import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { Plan, Said } from "./store.js";

/** Orca did not answer. Trying again later may help. */
export class OrcaDown extends Error {}
/** Orca answered, and said no. */
export class OrcaRefused extends Error {}

export interface Chat {
  said: Said[];
  /** Older messages were left out */
  limited: boolean;
  /** undefined when Orca does not know */
  working: boolean | undefined;
}

export interface Worktree {
  path: string;
  branch: string;
}

/** What a worktree holds that would be lost with it. */
export type WorkState = "clean" | "uncommitted" | "unpushed" | "gone";

/** Everything Bellhop asks of Orca. Each call ends, one way or the other. */
export interface Orca {
  isUp(): Promise<boolean>;
  /** Gives Orca the newest copy of a repo that Bellhop shared. */
  takeRepo(repo: string): Promise<void>;
  openChat(chat: { repo: string; name: string; base: string; issue: number; model: string; prompt: string }): Promise<{ session: string; path: string }>;
  /** Returns undefined if the chat is gone. */
  readChat(session: string): Promise<Chat | undefined>;
  send(session: string, text: string): Promise<void>;
  openBranch(work: { repo: string; name: string; branch: string; issue: number; pr: number }): Promise<string>;
  workState(path: string): Promise<WorkState>;
  /** Removes a worktree. Orca refuses if it has uncommitted changes. */
  remove(path: string): Promise<void>;
  /** Every worktree there is, or undefined if the list is not complete. */
  worktrees(): Promise<Worktree[] | undefined>;
  /** Opens a tab with a job's log, and returns its name for closing it. */
  follow(job: number, title: string): Promise<string>;
  closeTab(tab: string): Promise<void>;
}

export const chatName = ({ issue, id }: Pick<Plan, "issue" | "id">): string => `plan-${issue}-${id}`;
export const branchFolder = (issue: number): string => `issue-${issue}`;

/** The only parts of Orca that Bellhop uses. */
const ALLOWED = [
  "status", "repo add", "worktree create", "worktree list", "worktree rm",
  "terminal create", "terminal read", "terminal close", "agent send", "agent read",
] as const;

const TIMEOUT_MS = 30_000;
const CREATE_TIMEOUT_MS = 120_000;
const TAB_TIMEOUT_MS = 5 * 60_000;
const TAB_LOOK_MS = 400;
const READ_LIMIT = 100;
const LIST_LIMIT = 500;

export interface OrcaCliOptions {
  /** The name the pairing is saved under */
  environment: string;
  /** Bellhop's own Orca profile. It holds the pairing, so it is as secret as a password. */
  profile: string;
  command?: string;
  /** The home folder of the user Orca runs as */
  home?: string;
  /** deploy/orca-tab.sh, as that user sees it */
  helper?: string;
}

interface Reply {
  ok?: boolean;
  result?: Record<string, any>;
  error?: { code?: string; message?: string };
}

/** Works Orca through its own command, as a paired client. */
export class OrcaCli implements Orca {
  readonly #o: Required<OrcaCliOptions>;

  constructor(options: OrcaCliOptions) {
    this.#o = { command: "orca-ide", home: "/home/orca", helper: "/opt/bellhop/deploy/orca-tab.sh", ...options };
  }

  async isUp(): Promise<boolean> {
    try {
      // The list needs the server itself, where "status" may only look at this computer.
      await this.#call("worktree list", ["--limit=1"], 10_000);
      return true;
    } catch {
      return false;
    }
  }

  async takeRepo(repo: string): Promise<void> {
    if ((await this.#helper(`get ${checked(repo, /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/)}`, `Copy ${repo}`)) !== "ok") {
      throw new OrcaRefused(`Orca could not copy ${repo}.`);
    }
    await this.#call("repo add", [`--path=${this.#folder(repo)}`]);
  }

  async openChat({ repo, name, base, issue, model, prompt }: Parameters<Orca["openChat"]>[0]) {
    const result = await this.#create(repo, [
      `--name=${name}`, `--base-branch=origin/${base}`, `--issue=${issue}`,
      "--agent=claude", "--surface=chat", `--model=${model}`, `--prompt=${prompt}`,
    ]);
    const path = String(result.worktree?.path ?? "");
    const session = result.launch?.outcome?.sessionId;
    if (typeof session === "string" && path) return { session, path };
    if (path) await this.remove(path);
    throw new OrcaRefused("Orca did not open a Claude chat. Is Claude Code installed for it?");
  }

  async openBranch({ repo, name, branch, issue, pr }: Parameters<Orca["openBranch"]>[0]): Promise<string> {
    const { worktree } = await this.#create(repo, [
      `--name=${name}`, `--branch=${branch}`, `--base-branch=origin/${branch}`, `--issue=${issue}`, `--pr=${pr}`,
    ]);
    if (!worktree?.path) throw new OrcaRefused("Orca did not say where it put the branch.");
    if (worktree.branch !== `refs/heads/${branch}`) {
      // Orca picks another name when one is in use, and pushing that would miss the pull request.
      await this.remove(worktree.path);
      throw new OrcaRefused("Orca still has an older copy of this branch with work that was never pushed.");
    }
    return worktree.path as string;
  }

  async readChat(session: string): Promise<Chat | undefined> {
    let result: Record<string, any>;
    try {
      result = await this.#call("agent read", [`--id=orca_session_id:${session}`, `--limit=${READ_LIMIT}`]);
    } catch (error) {
      if (error instanceof OrcaRefused && error.cause === "agent_unknown") return undefined;
      throw error;
    }
    const entries = (Array.isArray(result.entries) ? result.entries : []) as { kind?: string; role?: string; text?: string }[];
    const said = entries.flatMap(({ kind, role, text }): Said[] => {
      if (!text?.trim()) return [];
      if (kind === "error") return [{ from: "error", text }];
      return kind === "message" ? [{ from: role === "user" ? "me" : "bellhop", text }] : [];
    });
    const working = result.state === "working" ? true : result.state === "done" ? false : undefined;
    return { said, limited: result.limited === true, working };
  }

  async send(session: string, text: string): Promise<void> {
    await this.#call("agent send", [`--id=orca_session_id:${session}`, `--text=${text}`]);
  }

  async workState(path: string): Promise<WorkState> {
    const said = await this.#helper(`check ${checked(path, /^\/[A-Za-z0-9._/-]+$/)}`, "Check for work");
    if (said === "failed") throw new OrcaRefused("Orca could not tell whether that work is saved.");
    return said as WorkState;
  }

  async remove(path: string): Promise<void> {
    await this.#call("worktree rm", [`--worktree=path:${path}`, "--delete-branch"], CREATE_TIMEOUT_MS);
  }

  async worktrees(): Promise<Worktree[] | undefined> {
    const result = await this.#call("worktree list", [`--limit=${LIST_LIMIT}`]);
    if (result.truncated !== false || !Array.isArray(result.worktrees)) return undefined;
    return (result.worktrees as Worktree[]).map(({ path, branch }) => ({ path, branch }));
  }

  follow(job: number, title: string): Promise<string> {
    return this.#tab(`follow ${job}`, title);
  }

  async closeTab(tab: string): Promise<void> {
    await this.#call("terminal close", [`--terminal=${tab}`, "--tab"]);
  }

  #folder(repo: string): string {
    return `${this.#o.home}/projects/${repo}`;
  }

  #create(repo: string, more: string[]): Promise<Record<string, any>> {
    return this.#call("worktree create", [`--repo=path:${this.#folder(repo)}`, "--no-parent", "--setup=skip", ...more], CREATE_TIMEOUT_MS);
  }

  /** Opens a tab that runs the helper. Its arguments are typed into a shell, so they are only ever checked names. */
  async #tab(work: string, title: string): Promise<string> {
    const { home, helper } = this.#o;
    const place = `${home}/bellhop`;
    const open = () => this.#call("terminal create", [`--worktree=path:${place}`, `--title=${title}`, `--command=${helper} ${work}`]);
    const result = await open().catch(async (error: Error) => {
      if (error.cause !== "selector_not_found") throw error;
      await this.#call("repo add", [`--path=${place}`]); // the first time, or after the owner removed it
      return open();
    });
    const tab = result.terminal?.handle;
    if (typeof tab !== "string") throw new OrcaRefused("Orca did not open a tab.");
    return tab;
  }

  /** Runs the helper to its end and returns its answer. */
  async #helper(work: string, title: string): Promise<string> {
    const tab = await this.#tab(work, title);
    try {
      const until = Date.now() + TAB_TIMEOUT_MS;
      while (Date.now() < until) {
        await sleep(TAB_LOOK_MS);
        const { terminal } = await this.#call("terminal read", [`--terminal=${tab}`]);
        const lines = (Array.isArray(terminal?.tail) ? terminal.tail : []) as string[];
        const answer = lines.map((line) => /^BELLHOP=(\w+)/.exec(line)?.[1]).findLast(Boolean);
        if (answer) return answer;
      }
      throw new OrcaDown("Orca took too long.");
    } finally {
      await this.closeTab(tab).catch(() => {});
    }
  }

  #call(command: (typeof ALLOWED)[number], options: string[] = [], timeout = TIMEOUT_MS): Promise<Record<string, any>> {
    if (!ALLOWED.includes(command)) throw new Error(`Bellhop does not use "orca-ide ${command}"`);
    const args = [...command.split(" "), ...options, `--environment=${this.#o.environment}`, "--json"];
    const env = {
      PATH: process.env.PATH,
      HOME: this.#o.profile,
      ORCA_USER_DATA_PATH: this.#o.profile,
      DO_NOT_TRACK: "1",
      ORCA_TELEMETRY_DISABLED: "1",
    };
    return new Promise((resolve, reject) => {
      execFile(this.#o.command, args, { env, timeout, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
        let reply: Reply | undefined;
        try {
          reply = JSON.parse(stdout) as Reply;
        } catch {
          // Not an answer. The error's own text would hold the whole command, prompt included.
          return reject(new OrcaDown(`"orca-ide ${command}" gave no answer (${error?.killed ? "out of time" : (error?.code ?? "no reason")}).`));
        }
        if (reply.ok) return resolve(reply.result ?? {});
        const { code = "unknown", message = code } = reply.error ?? {};
        const text = message.split("\n")[0]!.slice(0, 300);
        reject(DOWN.test(`${code} ${message}`) ? new OrcaDown(text) : new OrcaRefused(text, { cause: code }));
      });
    });
  }
}

const DOWN = /unavailable|unreachable|not[_ ]running|timed?[_ ]?out|ECONN|EHOST|ENET|disconnect|could not connect|connection/i;

function checked(text: string, form: RegExp): string {
  if (!form.test(text) || text.split("/").includes("..")) throw new OrcaRefused(`${text} is not a name Bellhop can pass on.`);
  return text;
}
