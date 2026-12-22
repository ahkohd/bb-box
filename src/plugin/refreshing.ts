// Values that are slow to fetch and seldom change, such as the names of BB's
// machine variables: kept per key, and once stale, refreshed in the
// background while callers keep getting the last value.

export interface RefreshingOptions<T> {
  readonly load: (key: string) => Promise<T>;
  /** How long a value is fresh. The first get after that refreshes it in the background. */
  readonly freshMs: number;
  /** A refresh in the background failed. The last value stays until a get finds it stale again. */
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
}

interface Entry<T> {
  value: Promise<T>;
  settled: { readonly value: T } | null;
  /** When the value arrived, or the last refresh failed. Null while the first fetch runs. */
  at: number | null;
  refreshing: boolean;
  failed: boolean;
  generation: number;
}

export interface ReadResult<T> {
  readonly value: T | undefined;
  readonly known: boolean;
}

export class Refreshing<T> {
  readonly #options: RefreshingOptions<T>;
  readonly #entries = new Map<string, Entry<T>>();
  readonly #freshRuns = new Map<string, { readonly token: symbol; readonly run: Promise<ReadResult<T>> }>();

  constructor(options: RefreshingOptions<T>) {
    this.#options = options;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /** The value for `key`. Callers wait only for the first fetch; when it fails, the next get tries again. */
  get(key: string): Promise<T> {
    const entry = this.#entries.get(key);
    if (!entry) {
      const first: Entry<T> = { value: this.#options.load(key), settled: null, at: null, refreshing: false, failed: false, generation: 0 };
      this.#entries.set(key, first);
      first.value.then(
        (value) => {
          if (this.#entries.get(key) !== first || first.generation !== 0) return;
          first.settled = { value };
          first.at = this.#now();
          first.failed = false;
        },
        () => {
          if (this.#entries.get(key) === first) this.#entries.delete(key);
        },
      );
      return first.value;
    }
    if (entry.at !== null && !entry.refreshing && this.#now() - entry.at >= this.#options.freshMs) {
      entry.refreshing = true;
      const started = entry.generation;
      this.#options.load(key).then(
        (value) => {
          if (this.#entries.get(key) !== entry || entry.generation !== started) return;
          entry.value = Promise.resolve(value);
          entry.settled = { value };
          entry.at = this.#now();
          entry.refreshing = false;
          entry.failed = false;
        },
        (error) => {
          if (this.#entries.get(key) !== entry || entry.generation !== started) return;
          entry.at = this.#now();
          entry.refreshing = false;
          entry.failed = true;
          this.#options.onError(error);
        },
      );
    }
    return entry.value;
  }

  async read(key: string, options?: { readonly fresh?: symbol }): Promise<ReadResult<T>> {
    const token = options?.fresh;
    if (token !== undefined) {
      const existing = this.#freshRuns.get(key);
      if (existing?.token === token) return existing.run;
      const run = this.#loadFresh(key);
      this.#freshRuns.set(key, { token, run });
      return run;
    }
    try {
      const value = await this.get(key);
      const entry = this.#entries.get(key);
      return { value, known: !(entry?.failed ?? false) };
    } catch (error) {
      this.#options.onError(error);
      return { value: this.#entries.get(key)?.settled?.value, known: false };
    }
  }

  async #loadFresh(key: string): Promise<ReadResult<T>> {
    try {
      const value = await this.#options.load(key);
      const entry = this.#entries.get(key);
      if (entry) {
        entry.generation++;
        entry.value = Promise.resolve(value);
        entry.settled = { value };
        entry.at = this.#now();
        entry.refreshing = false;
        entry.failed = false;
      } else {
        this.#entries.set(key, { value: Promise.resolve(value), settled: { value }, at: this.#now(), refreshing: false, failed: false, generation: 1 });
      }
      return { value, known: true };
    } catch (error) {
      this.#options.onError(error);
      const entry = this.#entries.get(key);
      if (entry?.settled) {
        entry.at = this.#now();
        entry.failed = true;
      }
      return { value: entry?.settled?.value, known: false };
    }
  }
}
