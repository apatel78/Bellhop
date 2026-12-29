import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Redact } from "../log.js";

const KEEP_MS = 14 * 24 * 60 * 60 * 1000;

/** The run log the app will show: one JSON line per event. */
export class JobLog {
  readonly #path: string;
  readonly #redact: Redact;
  readonly #now: () => number;

  constructor(folder: string, jobId: number, redact: Redact, now: () => number) {
    mkdirSync(folder, { recursive: true });
    this.#path = join(folder, `job-${jobId}.log`);
    this.#redact = redact;
    this.#now = now;
  }

  add(stage: string, message: string): void {
    const at = new Date(this.#now()).toISOString();
    const text = this.#redact(message).replace(/\s+/g, " ").trim();
    appendFileSync(this.#path, `${JSON.stringify({ at, stage, message: text })}\n`, { mode: 0o600 });
  }
}

export function pruneLogs(folder: string, now: number): void {
  mkdirSync(folder, { recursive: true });
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (/^job-\d+\.log$/.test(name) && now - statSync(path).mtimeMs > KEEP_MS) rmSync(path);
  }
}
