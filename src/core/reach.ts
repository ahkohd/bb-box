import { isFailedStartUnknown, isUnansweredStart, unansweredOf, type BoxRecord } from "./boxes.ts";

export const REACH_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
export const REACH_ATTEMPT_MS = 10_000;
export const POWER_CHECK_GAP_MS = 60_000;

export type Reach =
  | { readonly is: "answers"; readonly lastAnswered: number | null }
  | {
      readonly is: "not-answering";
      readonly since: number;
      readonly lastAnswered: number | null;
      readonly nextCheckAt: number | null;
      readonly checking: boolean;
      readonly attempts: number;
      readonly error: string;
      readonly host: string | null;
      readonly confirmed?: boolean;
    };

export interface ReachFailedOptions {
  readonly since?: number;
  readonly confirmed?: boolean;
}

export interface ReachCheckOptions {
  readonly confirm?: boolean;
}

export interface ReachDeps {
  readonly find: (boxId: string) => Promise<BoxRecord | null>;
  readonly attempt: (box: BoxRecord, signal: AbortSignal) => Promise<string | null>;
  readonly checkable: (box: BoxRecord) => boolean;
  readonly rejoining?: (box: BoxRecord) => Promise<void> | null;
  readonly recovered?: (box: BoxRecord, signal: AbortSignal) => Promise<boolean | void> | boolean | void;
  readonly changed: (box: BoxRecord) => void;
  readonly log: (message: string) => void;
  readonly now?: () => number;
  readonly setTimer?: (task: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
}

interface Unanswered {
  readonly since: number;
  error: string;
  attempts: number;
  confirmed: boolean;
  nextAt: number | null;
  timer: unknown;
  checking: Promise<void> | null;
  host: string | null;
  name: string;
  thread: string;
}

function delayAfter(attempts: number): number {
  return REACH_DELAYS_MS[Math.min(attempts, REACH_DELAYS_MS.length - 1)]!;
}

function boxWords(box: Pick<BoxRecord, "name" | "threadId">): string {
  return `box ${box.name} of thread ${box.threadId}`;
}

function trackableState(box: BoxRecord): boolean {
  return box.state === "ready" || isUnansweredStart(box) || isFailedStartUnknown(box);
}

export class ReachCheck {
  readonly #deps: ReachDeps;
  readonly #now: () => number;
  readonly #setTimer: (task: () => void, ms: number) => unknown;
  readonly #clearTimer: (timer: unknown) => void;
  readonly #unanswered = new Map<string, Unanswered>();
  readonly #lastAnswered = new Map<string, number>();
  readonly #checkAfterRejoin = new Set<string>();
  #disposed = false;

  constructor(deps: ReachDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#setTimer =
      deps.setTimer ??
      ((task, ms) => {
        const timer = setTimeout(task, ms);
        timer.unref?.();
        return timer;
      });
    this.#clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  notAnswering(boxId: string): boolean {
    return this.#unanswered.has(boxId);
  }

  reach(box: Pick<BoxRecord, "id">): Reach {
    const lastAnswered = this.#lastAnswered.get(box.id) ?? null;
    const known = this.#unanswered.get(box.id);
    if (!known) return { is: "answers", lastAnswered };
    return {
      is: "not-answering",
      since: known.since,
      lastAnswered,
      nextCheckAt: known.nextAt,
      checking: known.checking !== null,
      attempts: known.attempts,
      error: known.error,
      host: known.host,
      confirmed: known.confirmed,
    };
  }

  answered(box: BoxRecord): void {
    this.#lastAnswered.set(box.id, this.#now());
    const known = this.#unanswered.get(box.id);
    if (known) this.#cleared(box.id, known, "it answered a command", box);
  }

  settled(box: BoxRecord): void {
    const known = this.#unanswered.get(box.id);
    if (known && !trackableState(box)) this.#cleared(box.id, known, `it is ${box.state} now`, box);
  }

  failed(box: BoxRecord, error: string, options?: ReachFailedOptions): void {
    if (this.#disposed || !this.#deps.checkable(box)) return;
    const known = this.#unanswered.get(box.id);
    if (known) {
      known.error = error;
      if (options?.confirmed) known.confirmed = true;
      if (known.host === null && box.guest?.host) known.host = box.guest.host;
      return;
    }
    const confirmed = options?.confirmed === true || isUnansweredStart(box) || isFailedStartUnknown(box);
    if (!confirmed && this.#waitedForRejoin(box, error)) return;
    this.#track(box, error, 0, options?.since, confirmed);
  }

  #waitedForRejoin(box: BoxRecord, error: string): boolean {
    const rejoin = this.#deps.rejoining?.(box) ?? null;
    if (!rejoin) return false;
    if (this.#checkAfterRejoin.has(box.id)) return true;
    this.#checkAfterRejoin.add(box.id);
    this.#deps.log(`${boxWords(box)} did not answer while it rejoins BB: ${error} bb-box checks it again once it has rejoined.`);
    const checkAgain = async () => {
      this.#checkAfterRejoin.delete(box.id);
      if (this.#disposed) return;
      const current = await this.#deps.find(box.id).catch(() => null);
      if (current) await this.checkNow(current);
    };
    void rejoin.then(checkAgain, checkAgain);
    return true;
  }

  #track(box: BoxRecord, error: string, attempts: number, since?: number, confirmed = false): void {
    const now = this.#now();
    const entry: Unanswered = {
      since: since ?? now,
      error,
      attempts,
      confirmed,
      nextAt: null,
      timer: null,
      checking: null,
      host: box.guest?.host ?? null,
      name: box.name,
      thread: box.threadId,
    };
    this.#unanswered.set(box.id, entry);
    this.#deps.log(`${attempts ? `Check ${attempts} of ` : ""}${boxWords(box)}: it does not answer: ${error} bb-box checks again in ${delayAfter(attempts) / 60_000} min.`);
    this.#schedule(box.id, entry, now);
    this.#deps.changed(box);
  }

  async checkNow(box: BoxRecord, options?: ReachCheckOptions): Promise<Reach> {
    if (this.#disposed || !this.#deps.checkable(box)) return this.reach(box);
    const known = this.#unanswered.get(box.id);
    if (!known) {
      const error = await this.#try(box);
      if (this.#disposed) return this.reach(box);
      const latest = await this.#deps.find(box.id).catch(() => null);
      if (!latest || !trackableState(latest) || !this.#deps.checkable(latest)) return this.reach(box);
      if (error === null) {
        this.#lastAnswered.set(latest.id, this.#now());
        if ((isUnansweredStart(latest) || isFailedStartUnknown(latest)) && this.#deps.recovered) {
          let settled: boolean | void = true;
          try {
            settled = await this.#deps.recovered(latest, AbortSignal.timeout(REACH_ATTEMPT_MS));
          } catch {
            settled = false;
          }
          if (settled === false && !this.#disposed && !this.#unanswered.has(latest.id)) {
            const unanswered = unansweredOf(latest);
            this.#track(latest, unanswered?.error ?? latest.startFailed?.error ?? "It did not answer a command.", 1, unanswered?.since ?? latest.startFailed?.since, true);
          }
        }
      } else if (!this.#unanswered.has(latest.id) && !this.#waitedForRejoin(latest, error)) {
        const unanswered = unansweredOf(latest);
        const startIssue = unanswered ?? (isFailedStartUnknown(latest) ? latest.startFailed : null);
        this.#track(latest, error, 1, startIssue?.since, options?.confirm === true || startIssue !== null);
      }
      return this.reach(latest);
    }
    await this.#attempt(box.id, known, options?.confirm === true);
    return this.reach(box);
  }

  forget(boxId: string): void {
    const known = this.#unanswered.get(boxId);
    if (known) this.#clearTimer(known.timer);
    this.#unanswered.delete(boxId);
    this.#lastAnswered.delete(boxId);
    this.#checkAfterRejoin.delete(boxId);
  }

  dispose(): void {
    this.#disposed = true;
    for (const known of this.#unanswered.values()) this.#clearTimer(known.timer);
    this.#unanswered.clear();
  }

  #schedule(boxId: string, known: Unanswered, from = this.#now()): void {
    this.#clearTimer(known.timer);
    const delay = delayAfter(known.attempts);
    known.nextAt = from + delay;
    known.timer = this.#setTimer(() => void this.#attempt(boxId, known), delay);
  }

  async #try(box: BoxRecord): Promise<string | null> {
    const signal = AbortSignal.timeout(REACH_ATTEMPT_MS);
    try {
      return await this.#deps.attempt(box, signal);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  #attempt(boxId: string, known: Unanswered, confirm = false): Promise<void> {
    if (known.checking) return known.checking;
    this.#clearTimer(known.timer);
    known.timer = null;
    known.nextAt = null;
    const run = (async () => {
      const box = await this.#deps.find(boxId).catch(() => null);
      if (this.#unanswered.get(boxId) !== known || this.#disposed) return;
      if (!box || !trackableState(box) || !this.#deps.checkable(box)) {
        this.#cleared(boxId, known, box ? `it is ${box.state} now` : "it is gone");
        return;
      }
      known.attempts++;
      const error = await this.#try(box);
      if (this.#unanswered.get(boxId) !== known || this.#disposed) return;
      if (error === null) {
        this.#lastAnswered.set(box.id, this.#now());
        let settled: boolean | void = true;
        if (this.#deps.recovered) {
          try {
            settled = await this.#deps.recovered(box, AbortSignal.timeout(REACH_ATTEMPT_MS));
          } catch {
            settled = !isUnansweredStart(box) && !isFailedStartUnknown(box);
          }
        }
        if (this.#unanswered.get(boxId) !== known || this.#disposed) return;
        if (settled === false) {
          known.confirmed = true;
          this.#schedule(boxId, known);
          this.#deps.changed(box);
          return;
        }
        this.#cleared(boxId, known, `it answered check ${known.attempts}`, box);
        return;
      }
      known.error = error;
      if (!known.confirmed && (confirm || this.#now() - known.since >= REACH_DELAYS_MS[0])) known.confirmed = true;
      this.#schedule(boxId, known);
      this.#deps.log(`Check ${known.attempts} of ${boxWords(box)}: it does not answer: ${error} bb-box checks again in ${delayAfter(known.attempts) / 60_000} min.`);
      this.#deps.changed(box);
    })().finally(() => {
      known.checking = null;
    });
    known.checking = run;
    return run;
  }

  #cleared(boxId: string, known: Unanswered, why: string, box?: BoxRecord): void {
    this.#clearTimer(known.timer);
    this.#unanswered.delete(boxId);
    this.#deps.log(`${boxWords({ name: known.name, threadId: known.thread })} answers again, or no longer needs checking: ${why}.`);
    if (box) this.#deps.changed(box);
  }
}
