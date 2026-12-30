/** A time limit that can be put on hold. Its signal fires when the time is used up. */
export class Deadline {
  readonly #abort = new AbortController();
  readonly signal = this.#abort.signal;
  #left: number;
  #startedAt = 0;
  #timer: NodeJS.Timeout | undefined;

  constructor(ms: number) {
    this.#left = ms;
    this.start();
  }

  start(): void {
    this.hold();
    this.#startedAt = performance.now();
    this.#timer = setTimeout(() => this.#abort.abort(new Error("out of time")), this.#left);
  }

  /** Stops the clock until start() is called. */
  hold(): void {
    if (!this.#timer) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#left = Math.max(0, this.#left - (performance.now() - this.#startedAt));
  }
}
