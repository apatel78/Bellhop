import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Redact } from "../log.js";

const KEEP_MS = 14 * 24 * 60 * 60 * 1000;

export interface LogLine {
  at: string;
  stage: string;
  message: string;
}

/** The run log the app shows: one JSON line per event. */
export class JobLog {
  readonly #path: string;
  readonly #redact: Redact;
  readonly #now: () => number;
  #shown: string | undefined;

  /** "shown" is a folder for a plain copy that other users of this server may read, for Orca. */
  constructor(folder: string, jobId: number, redact: Redact, now: () => number, shown?: string) {
    mkdirSync(folder, { recursive: true });
    this.#path = join(folder, `job-${jobId}.log`);
    this.#redact = redact;
    this.#now = now;
    if (shown) {
      this.#shown = join(shown, `job-${jobId}.txt`);
      this.#show(`Job ${jobId}. Closing this tab does not stop it.\n`, true);
    }
  }

  /** The last line. A tab that follows the log stops there. */
  end(): void {
    this.#show("-- This job has ended. The result is in Bellhop.\n");
  }

  /** A copy that cannot be written is no reason to fail the job. */
  #show(text: string, first = false): void {
    if (!this.#shown) return;
    try {
      if (first) rmSync(this.#shown, { force: true });
      appendFileSync(this.#shown, text);
      if (first) chmodSync(this.#shown, 0o644);
    } catch {
      this.#shown = undefined;
    }
  }

  add(stage: string, message: string): void {
    const at = new Date(this.#now()).toISOString();
    const text = this.#redact(message).replace(/\s+/g, " ").trim();
    appendFileSync(this.#path, `${JSON.stringify({ at, stage, message: text })}\n`, { mode: 0o600 });
    // A terminal obeys control characters, and a file's name can hold them.
    this.#show(`${at.slice(11, 19)}  ${stage.padEnd(7)} ${text.replace(/[\p{Cc}\p{Cf}]/gu, "")}\n`);
  }
}

/** Reads a job's log, or returns undefined if there is none. */
export function readLog(folder: string, jobId: number): LogLine[] | undefined {
  try {
    const source = readFileSync(join(folder, `job-${jobId}.log`), "utf8");
    return source.split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogLine);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function pruneLogs(folder: string, now: number): void {
  mkdirSync(folder, { recursive: true });
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (/^job-\d+\.(log|txt)$/.test(name) && now - statSync(path).mtimeMs > KEEP_MS) rmSync(path);
  }
}
