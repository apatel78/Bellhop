import type { Check } from "../queue/queue.js";

const LINES_KEPT = 40;
const MAX_TAIL = 6000;
const MAX_FAILURES = 10;

type Found = Pick<Check, "passed" | "failed" | "skipped" | "output_tail">;

/** Keeps the end of a command's output, and picks out what Vitest and Jest say about the tests. */
export class CheckOutput {
  readonly #last: string[] = [];
  readonly #failures = new Set<string>();
  #totals: string | undefined;

  line(raw: string): void {
    // Without colors and other terminal codes
    const line = raw.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").trimEnd();
    this.#last.push(line);
    if (this.#last.length > LINES_KEPT) this.#last.shift();
    // "Tests  1 failed | 2 passed (3)" in Vitest, "Tests:  1 failed, 2 passed, 3 total" in Jest
    if (/^\s*Tests:?\s+\d+ (failed|passed|skipped|todo)\b/.test(line)) this.#totals = line;
    // "FAIL  test/a.test.ts > adds" in Vitest, "● math › adds" in Jest
    const failure = /^\s*FAIL\s+(\S+ > .+)$/.exec(line)?.[1] ?? /^\s*● (.+ › .+)$/.exec(line)?.[1];
    if (failure && this.#failures.size < MAX_FAILURES) this.#failures.add(failure.trim());
  }

  /** The end of everything printed. */
  get tail(): string {
    return this.#last.join("\n").trim().slice(-MAX_TAIL);
  }

  finish(): Found {
    const count = (word: string) => {
      if (!this.#totals) return null;
      return Number(new RegExp(`(\\d+) ${word}`).exec(this.#totals)?.[1] ?? 0);
    };
    const failures = this.#totals ? [...this.#failures].join("\n") : "";
    return { passed: count("passed"), failed: count("failed"), skipped: count("skipped"), output_tail: failures || this.tail };
  }
}
