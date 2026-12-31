import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

const TRIES = 3;

/** Work taken out of a job's folder, in a clean copy where nothing the job did can run. */
export interface Work {
  /** A bare repo with the work in it */
  folder: string;
  commit: string;
  /** Files that differ from where the job started */
  files: string[];
  hasSecret: boolean;
}

/** GitHub said no to a push. Trying again will not help. */
export class PushRefused extends Error {}

/** Copies of the owner's repos. */
export interface Repos {
  /**
   * Makes a fresh copy of a branch in a new folder and returns its commit. The copy knows nothing about where
   * it came from.
   */
  clone(repo: string, branch: string, folder: string, signal: AbortSignal): Promise<string>;
  /** Starts a branch for an issue in a fresh copy, under a name GitHub does not have yet. Returns the name. */
  startBranch(repo: string, issue: number, title: string, folder: string, signal: AbortSignal): Promise<string>;
  /** What a branch changes. Uses what the last clone fetched. */
  diff(repo: string, base: string, branch: string, signal: AbortSignal): Promise<string>;
  /**
   * Reads the bundle a container made of its commits. "start" is the commit they were made on. The same folder can
   * take a second bundle, made on top of the first.
   */
  unpack(repo: string, bundle: string, start: string, folder: string, signal: AbortSignal): Promise<Work>;
  /** Brings a copy of a repo up to date that Orca can read, and nobody can change. */
  share(repo: string, base: string, signal: AbortSignal): Promise<void>;
  /** Like billingRisk, for a branch as the last look at GitHub found it. */
  settingsRisk(repo: string, branch: string, signal: AbortSignal): Promise<string | undefined>;
  /** What some unpacked work changes. */
  workDiff(work: Work, start: string, signal: AbortSignal): Promise<string>;
  /** Puts the work on top of "start", each part as one commit, and pushes it. All parts are in the same folder. */
  publish(repo: string, parts: Part[], start: string, branch: string, by: Author, signal: AbortSignal): Promise<void>;
}

export interface Part {
  work: Work;
  message: string;
}

export interface Author {
  name: string;
  email: string;
}

export class GitRepos implements Repos {
  readonly #mirrors: string;
  readonly #auth: string;
  readonly #secrets: string[];
  readonly #url: (repo: string) => string;
  readonly #waitMs: number;
  readonly #shared: string | undefined;
  readonly #updating = new Map<string, Promise<unknown>>();

  /** "secrets" must never be pushed. */
  constructor(
    dataDir: string,
    githubToken: string,
    secrets: string[] = [],
    { url = (repo: string) => `https://github.com/${repo}.git`, waitMs = 2000, shared }: { url?: (repo: string) => string; waitMs?: number; shared?: string } = {},
  ) {
    this.#mirrors = join(dataDir, "mirrors");
    this.#auth = basicAuth(githubToken);
    this.#secrets = [githubToken, this.#auth, ...secrets].filter(Boolean);
    this.#url = url;
    this.#waitMs = waitMs;
    this.#shared = shared;
  }

  async clone(repo: string, branch: string, folder: string, signal: AbortSignal): Promise<string> {
    const mirror = await this.#update(repo, signal);
    await git(["clone", "--quiet", "--no-hardlinks", "--branch", branch, "--single-branch", "--", mirror, folder], signal);
    await git(["-C", folder, "remote", "remove", "origin"], signal);
    return (await git(["-C", folder, "rev-parse", "HEAD"], signal)).trim();
  }

  async startBranch(repo: string, issue: number, title: string, folder: string, signal: AbortSignal): Promise<string> {
    const refs = await git(["-C", this.#mirror(repo), "for-each-ref", "--format=%(refname:short)", "refs/heads/bellhop/"], signal);
    const taken = new Set(refs.split("\n"));
    const first = branchName(issue, title);
    let name = first;
    for (let n = 2; taken.has(name); n++) name = `${first}-${n}`;
    await git(["-C", folder, "switch", "--quiet", "-c", name], signal);
    return name;
  }

  async diff(repo: string, base: string, branch: string, signal: AbortSignal): Promise<string> {
    const range = `refs/heads/${base}...refs/heads/${branch}`;
    return git(["-C", this.#mirror(repo), "diff", "--no-ext-diff", "--no-textconv", range, "--"], signal);
  }

  async share(repo: string, base: string, signal: AbortSignal): Promise<void> {
    if (!this.#shared) throw new Error("there is no folder to share repos in");
    const mirror = await this.#update(repo, signal);
    const folder = join(this.#shared, `${repo}.git`);
    if (!existsSync(join(folder, "HEAD"))) {
      const [owner] = repo.split("/");
      mkdirSync(join(this.#shared, owner!), { recursive: true });
      chmodSync(join(this.#shared, owner!), 0o755);
      const format = (await git(["-C", mirror, "rev-parse", "--show-object-format"], signal)).trim();
      // The folder around it lets in only Orca. In here everything may be read.
      await git(["init", "--quiet", "--bare", "--shared=0644", `--object-format=${format}`, "--", folder], signal);
    }
    await git(["-C", folder, "fetch", "--quiet", "--no-tags", "--", mirror, "+refs/heads/*:refs/heads/*"], signal);
    await git(["-C", folder, "symbolic-ref", "HEAD", `refs/heads/${base}`], signal);
  }

  async settingsRisk(repo: string, branch: string, signal: AbortSignal): Promise<string | undefined> {
    const mirror = this.#mirror(repo);
    const list = await git(["-C", mirror, "ls-tree", "-z", `refs/heads/${branch}`, "--", ".claude", ...SETTINGS], signal);
    for (const entry of list.split("\0").filter(Boolean)) {
      const [, mode, id, name] = /^(\d+) \w+ (\w+)\t(.*)$/s.exec(entry)!;
      if (name === ".claude" ? mode !== "040000" : !mode!.startsWith("100")) return `${name}, which is not a plain file or folder`;
      const risk = name === ".claude" ? undefined : riskIn(name!, await git(["-C", mirror, "cat-file", "blob", id!], signal));
      if (risk) return risk;
    }
    return undefined;
  }

  async workDiff(work: Work, start: string, signal: AbortSignal): Promise<string> {
    return git(["-C", work.folder, "diff", "--no-ext-diff", "--no-textconv", start, work.commit, "--"], signal);
  }

  async unpack(repo: string, bundle: string, start: string, folder: string, signal: AbortSignal): Promise<Work> {
    if (!existsSync(folder)) await git(["clone", "--quiet", "--bare", "--shared", "--", this.#mirror(repo), folder], signal);
    await git(["-C", folder, "-c", "transfer.fsckObjects=true", "fetch", "--quiet", "--no-tags", bundle, "+HEAD:refs/bellhop/work"], signal);
    const commit = (await git(["-C", folder, "rev-parse", "refs/bellhop/work"], signal)).trim();
    // Each entry is ":<old mode> <new mode> <old id> <new id> <status>", then the file's name.
    const raw = await git(["-C", folder, "diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", start, commit], signal);
    const parts = raw.split("\0").filter(Boolean);
    const files = parts.filter((_, i) => i % 2 === 1);
    const blobs = parts.filter((_, i) => i % 2 === 0).map((entry) => entry.split(" "));
    const ids = blobs.filter(([, mode]) => mode !== "000000" && mode !== "160000").map((entry) => entry[3]!); // not deleted, not a submodule
    const named = files.some((name) => this.#secrets.some((secret) => name.includes(secret)));
    return { folder, commit, files, hasSecret: named || (await this.#anySecret(folder, ids, signal)) };
  }

  async publish(repo: string, parts: Part[], start: string, branch: string, { name, email }: Author, signal: AbortSignal): Promise<void> {
    const env = {
      GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email,
    };
    let tip = start;
    for (const { work, message } of parts) {
      tip = (await git(["-C", work.folder, "commit-tree", `${work.commit}^{tree}`, "-p", tip, "-m", message], signal, { env })).trim();
    }
    await this.#push(repo, parts[0]!.work.folder, tip, branch, signal);
  }

  /** The only way anything leaves for GitHub: to a bellhop/ branch, and never by force. */
  async #push(repo: string, folder: string, commit: string, branch: string, signal: AbortSignal): Promise<void> {
    if (!/^bellhop\/[a-z0-9][a-z0-9-]*$/.test(branch)) throw new PushRefused(`${branch} is not one of Bellhop's branches`);
    await this.#patiently(signal, async () => {
      try {
        await git(["-C", folder, "push", "--quiet", this.#url(repo), `${commit}:refs/heads/${branch}`], signal, { auth: this.#auth });
      } catch (error) {
        const text = (error as Error).message;
        throw /rejected|\b40[134]\b|denied/i.test(text) ? new PushRefused(text) : error;
      }
    });
  }

  /** Looks for secrets in files as they are stored, so binary files count too. */
  async #anySecret(folder: string, ids: string[], signal: AbortSignal): Promise<boolean> {
    if (ids.length === 0 || this.#secrets.length === 0) return false;
    const child = spawn("git", ["-C", folder, "cat-file", "--batch"], { env: gitEnv(), signal, stdio: ["pipe", "pipe", "ignore"] });
    const ended = new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
    ended.catch(() => {}); // reported below
    child.stdin.on("error", () => {});
    child.stdin.end(`${ids.join("\n")}\n`);
    const longest = Math.max(...this.#secrets.map((secret) => secret.length));
    let found = false;
    let tail = "";
    for await (const chunk of child.stdout) {
      const text = tail + (chunk as Buffer).toString("latin1");
      found ||= this.#secrets.some((secret) => text.includes(secret));
      tail = text.slice(-longest);
    }
    if ((await ended) !== 0) throw new Error("git could not read the changed files");
    return found;
  }

  #mirror(repo: string): string {
    return join(this.#mirrors, `${repo.replace("/", "__")}.git`);
  }

  /** Brings the local mirror up to date, so each job does not fetch the whole history again. One at a time per repo. */
  #update(repo: string, signal: AbortSignal): Promise<string> {
    const mine = (this.#updating.get(repo) ?? Promise.resolve()).then(() => this.#fetch(repo, signal));
    this.#updating.set(repo, mine.catch(() => {}));
    return mine;
  }

  async #fetch(repo: string, signal: AbortSignal): Promise<string> {
    mkdirSync(this.#mirrors, { recursive: true });
    const mirror = this.#mirror(repo);
    await this.#patiently(signal, async () => {
      if (existsSync(mirror)) {
        await git(["-C", mirror, "fetch", "--quiet", "--prune", this.#url(repo), "+refs/heads/*:refs/heads/*"], signal, { auth: this.#auth });
      } else {
        const partial = `${mirror}.partial`;
        rmSync(partial, { recursive: true, force: true });
        await git(["clone", "--quiet", "--bare", "--", this.#url(repo), partial], signal, { auth: this.#auth });
        renameSync(partial, mirror);
      }
    });
    return mirror;
  }

  /** Tries three times, for a network that comes and goes. */
  async #patiently(signal: AbortSignal, work: () => Promise<void>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        signal.throwIfAborted();
        if (attempt === TRIES || error instanceof PushRefused) throw error;
        await sleep(this.#waitMs * 4 ** (attempt - 1), undefined, { signal });
      }
    }
  }
}

export function branchName(issue: number, title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");
  return `bellhop/issue-${issue}-${slug || "ticket"}`;
}

/** The form the token takes in a request. It is as secret as the token itself. */
export const basicAuth = (token: string): string => Buffer.from(`x-access-token:${token}`).toString("base64");

/**
 * Runs git with none of the computer's own settings. The token goes in through the environment, for this
 * one command, so it is never in a git config or the process list.
 */
async function git(args: string[], signal: AbortSignal, more: { auth?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const env = { ...gitEnv(), ...more.env };
  if (more.auth) {
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${more.auth}`;
  }
  return (await exec("git", args, { env, signal, maxBuffer: 256 * 1024 * 1024 })).stdout;
}

const gitEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: "/nonexistent",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
});

/**
 * Looks for settings in a repo that would make Claude Code bill an API account instead of using the
 * subscription. Returns what was found, without its value.
 */
export function billingRisk(folder: string): string | undefined {
  // The repo's setup command may have run here. A link means something else in a container than it does here.
  for (const name of [".claude", ".claude/settings.json", ".claude/settings.local.json"]) {
    const found = lstatSync(join(folder, name), { throwIfNoEntry: false });
    if (found && !(name === ".claude" ? found.isDirectory() : found.isFile())) return `${name}, which is not a plain file or folder`;
  }
  for (const name of SETTINGS) {
    let source: string;
    try {
      source = readFileSync(join(folder, name), "utf8");
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      return `${name}, which cannot be read`;
    }
    const risk = riskIn(name, source);
    if (risk) return risk;
  }
  return undefined;
}

const SETTINGS = [".claude/settings.json", ".claude/settings.local.json"];

function riskIn(name: string, source: string): string | undefined {
  let settings: { apiKeyHelper?: unknown; env?: object } | null;
  try {
    settings = JSON.parse(source) as typeof settings;
  } catch {
    return `${name}, which is not valid JSON`;
  }
  if (settings?.apiKeyHelper !== undefined) return `apiKeyHelper in ${name}`;
  const key = Object.keys(settings?.env ?? {}).find((k) => /^(ANTHROPIC_|CLAUDE_CODE_USE_)/i.test(k));
  return key && `${key} in ${name}`;
}
