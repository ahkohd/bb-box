export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export class Wait {
  readonly #now: () => number;
  readonly #sleep: Sleep;
  readonly #startedMs: number;
  readonly #withinMs: number;
  #sleptMs = 0;

  constructor(options: { readonly now: () => number; readonly sleep: Sleep; readonly withinMs: number }) {
    this.#now = options.now;
    this.#sleep = options.sleep;
    this.#withinMs = options.withinMs;
    this.#startedMs = options.now();
  }

  get waitedMs(): number {
    return Math.max(this.#now() - this.#startedMs, this.#sleptMs);
  }

  get over(): boolean {
    return this.waitedMs >= this.#withinMs;
  }

  async pause(ms: number, signal?: AbortSignal): Promise<void> {
    await this.#sleep(ms, signal);
    this.#sleptMs += ms;
  }
}
