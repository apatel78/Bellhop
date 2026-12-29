import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

const TRIES = 3;

/** Copies of the owner's repos. */
export interface Repos {
  /** Makes a fresh copy of a branch in a new folder. The copy knows nothing about where it came from. */
  clone(repo: string, branch: string, folder: string, signal: AbortSignal): Promise<void>;
}

export class GitRepos implements Repos {
  readonly #mirrors: string;
  readonly #auth: string;
  readonly #url: (repo: string) => string;
  readonly #waitMs: number;

  constructor(
    dataDir: string,
    githubToken: string,
    { url = (repo: string) => `https://github.com/${repo}.git`, waitMs = 2000 } = {},
  ) {
    this.#mirrors = join(dataDir, "mirrors");
    this.#auth = basicAuth(githubToken);
    this.#url = url;
    this.#waitMs = waitMs;
  }

  async clone(repo: string, branch: string, folder: string, signal: AbortSignal): Promise<void> {
    const mirror = await this.#update(repo, signal);
    await git(["clone", "--quiet", "--no-hardlinks", "--branch", branch, "--single-branch", "--", mirror, folder], signal);
    await git(["-C", folder, "remote", "remove", "origin"], signal);
  }

  /** Brings the local mirror up to date, so each job does not fetch the whole history again. */
  async #update(repo: string, signal: AbortSignal): Promise<string> {
    mkdirSync(this.#mirrors, { recursive: true });
    const mirror = join(this.#mirrors, `${repo.replace("/", "__")}.git`);
    for (let attempt = 1; ; attempt++) {
      try {
        if (existsSync(mirror)) {
          await git(["-C", mirror, "fetch", "--quiet", "--prune", this.#url(repo), "+refs/heads/*:refs/heads/*"], signal, this.#auth);
        } else {
          const partial = `${mirror}.partial`;
          rmSync(partial, { recursive: true, force: true });
          await git(["clone", "--quiet", "--bare", "--", this.#url(repo), partial], signal, this.#auth);
          renameSync(partial, mirror);
        }
        return mirror;
      } catch (error) {
        signal.throwIfAborted();
        if (attempt === TRIES) throw error;
        await sleep(this.#waitMs * 4 ** (attempt - 1), undefined, { signal });
      }
    }
  }
}

/** The form the token takes in a request. It is as secret as the token itself. */
export const basicAuth = (token: string): string => Buffer.from(`x-access-token:${token}`).toString("base64");

/**
 * Runs git with none of the computer's own settings. The token goes in through the environment, for this
 * one command, so it is never in a git config or the process list.
 */
async function git(args: string[], signal: AbortSignal, auth?: string): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: "/nonexistent",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  if (auth) {
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${auth}`;
  }
  await exec("git", args, { env, signal });
}

/**
 * Looks for settings in a repo that would make Claude Code bill an API account instead of using the
 * subscription. Returns what was found, without its value.
 */
export function billingRisk(folder: string): string | undefined {
  for (const name of [".claude/settings.json", ".claude/settings.local.json"]) {
    let source: string;
    try {
      source = readFileSync(join(folder, name), "utf8");
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      return `${name}, which cannot be read`;
    }
    let settings: { apiKeyHelper?: unknown; env?: object } | null;
    try {
      settings = JSON.parse(source) as typeof settings;
    } catch {
      return `${name}, which is not valid JSON`;
    }
    if (settings?.apiKeyHelper !== undefined) return `apiKeyHelper in ${name}`;
    const key = Object.keys(settings?.env ?? {}).find((k) => /^(ANTHROPIC_|CLAUDE_CODE_USE_)/i.test(k));
    if (key) return `${key} in ${name}`;
  }
  return undefined;
}
