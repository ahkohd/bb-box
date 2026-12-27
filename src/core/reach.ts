import { isFailedStartUnknown, isPendingBoot, isUnansweredStart, pendingBootOf, silenceOf, unansweredOf, type BoxRecord, type ReadySilence } from "./boxes.ts";
import { factsOnly } from "./advice.ts";

export const REACH_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
export const BOOT_CHECK_DELAYS_MS = [60_000, 60_000, 60_000, 60_000, 60_000, 5 * 60_000, 15 * 60_000] as const;
export const CONFIRM_FAILURES = 2;
export const REACH_RESUME_MS = 10_000;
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
  readonly agentError?: string | null;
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
  readonly persist?: (boxId: string, silence: ReadySilence | null) => Promise<void> | void;
  readonly confirmBoot?: (boxId: string, error: string, agentError: string | null) => Promise<void> | void;
  readonly changed: (box: BoxRecord) => void;
  readonly log: (message: string) => void;
  readonly now?: () => number;
  readonly setTimer?: (task: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
}

interface Unanswered {
  readonly since: number;
  error: string;
  agentError: string | null;
  lastAnswered: number | null;
  attempts: number;
  failedChecks: number;
  confirmed: boolean;
  ready: boolean;
  booting: boolean;
  nextAt: number | null;
  timer: unknown;
  checking: Promise<void> | null;
  host: string | null;
  name: string;
  thread: string;
}

function delayAfter(attempts: number, booting = false): number {
  const schedule = booting ? BOOT_CHECK_DELAYS_MS : REACH_DELAYS_MS;
  return schedule[Math.min(attempts, schedule.length - 1)]!;
}

function boxWords(box: Pick<BoxRecord, "name" | "threadId">): string {
  return `box ${box.name} of thread ${box.threadId}`;
}

function trackableState(box: BoxRecord): boolean {
  return box.state === "ready" || isUnansweredStart(box) || isPendingBoot(box) || isFailedStartUnknown(box);
}

export class ReachCheck {
  readonly #deps: ReachDeps;
  readonly #now: () => number;
  readonly #setTimer: (task: () => void, ms: number) => unknown;
  readonly #clearTimer: (timer: unknown) => void;
  readonly #unanswered = new Map<string, Unanswered>();
  readonly #lastAnswered = new Map<string, number>();
  readonly #clearedInMemory = new Set<string>();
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

  reach(box: Pick<BoxRecord, "id"> & Partial<Pick<BoxRecord, "state" | "guest" | "silence">>): Reach {
    const known = this.#unanswered.get(box.id);
    if (known) {
      return {
        is: "not-answering",
        since: known.since,
        lastAnswered: this.#lastAnswered.get(box.id) ?? known.lastAnswered,
        nextCheckAt: known.nextAt,
        checking: known.checking !== null,
        attempts: known.attempts,
        error: known.error,
        host: known.host,
        confirmed: known.confirmed,
      };
    }
    if (!box.silence) this.#clearedInMemory.delete(box.id);
    const persisted =
      box.state === "ready" && box.guest && box.silence && !this.#clearedInMemory.has(box.id)
        ? box.silence
        : null;
    if (persisted) {
      return {
        is: "not-answering",
        since: persisted.since,
        lastAnswered: this.#lastAnswered.get(box.id) ?? persisted.lastAnswered,
        nextCheckAt: null,
        checking: false,
        attempts: 0,
        error: persisted.error,
        host: box.guest?.host ?? null,
        confirmed: persisted.confirmed,
      };
    }
    return { is: "answers", lastAnswered: this.#lastAnswered.get(box.id) ?? null };
  }

  answered(box: BoxRecord): void {
    this.#lastAnswered.set(box.id, this.#now());
    const known = this.#unanswered.get(box.id);
    if (known) {
      this.#cleared(box.id, known, "it answered a command", box);
    } else if (box.silence) {
      this.#clearedInMemory.add(box.id);
      this.#persist(box.id, null);
    }
  }

  settled(box: BoxRecord): void {
    const known = this.#unanswered.get(box.id);
    if (known && !trackableState(box)) {
      this.#cleared(box.id, known, `it is ${box.state} now`, box, false);
    }
  }

  resume(box: BoxRecord, silence: ReadySilence): void {
    if (this.#disposed || !this.#deps.checkable(box) || this.#unanswered.has(box.id)) return;
    if (silence.lastAnswered !== null && !this.#lastAnswered.has(box.id)) {
      this.#lastAnswered.set(box.id, silence.lastAnswered);
    }
    const now = this.#now();
    const initialDelayMs = silence.confirmed
      ? REACH_RESUME_MS
      : Math.max(REACH_RESUME_MS, silence.since + REACH_DELAYS_MS[0] - now);
    this.#track(box, silence.error, 0, silence.since, silence.confirmed, {
      agentError: silence.agentError ?? null,
      lastAnswered: silence.lastAnswered,
      persist: false,
      initialDelayMs,
    });
  }

  failed(box: BoxRecord, error: string, options?: ReachFailedOptions): void {
    if (this.#disposed || !this.#deps.checkable(box)) return;
    const known = this.#unanswered.get(box.id);
    if (known) {
      known.error = error;
      if (options?.agentError !== undefined) known.agentError = options.agentError;
      if (options?.confirmed) known.confirmed = true;
      if (known.host === null && box.guest?.host) known.host = box.guest.host;
      if (known.ready) this.#persistEntry(box.id, known);
      return;
    }
    const persisted = silenceOf(box);
    const confirmed =
      options?.confirmed !== undefined
        ? options.confirmed
        : isUnansweredStart(box) || isFailedStartUnknown(box) || persisted?.confirmed === true;
    if (!confirmed && !isPendingBoot(box) && this.#waitedForRejoin(box, error)) return;
    this.#track(box, error, 0, options?.since ?? persisted?.since, confirmed, {
      agentError: options?.agentError ?? null,
      lastAnswered: persisted?.lastAnswered,
    });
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

  #track(
    box: BoxRecord,
    error: string,
    attempts: number,
    since?: number,
    confirmed = false,
    options?: {
      readonly agentError?: string | null;
      readonly lastAnswered?: number | null;
      readonly persist?: boolean;
      readonly initialDelayMs?: number;
    },
  ): void {
    const now = this.#now();
    this.#clearedInMemory.delete(box.id);
    const lastAnswered =
      this.#lastAnswered.get(box.id) ??
      (options?.lastAnswered !== undefined ? options.lastAnswered : (box.silence?.lastAnswered ?? null));
    const ready = box.state === "ready";
    const entry: Unanswered = {
      since: since ?? now,
      error,
      agentError: options?.agentError ?? null,
      lastAnswered,
      attempts,
      failedChecks: confirmed ? CONFIRM_FAILURES : 1,
      confirmed,
      ready,
      booting: !ready,
      nextAt: null,
      timer: null,
      checking: null,
      host: box.guest?.host ?? null,
      name: box.name,
      thread: box.threadId,
    };
    this.#unanswered.set(box.id, entry);
    const delay = options?.initialDelayMs ?? this.#delayFor(entry);
    this.#deps.log(`${attempts ? `Check ${attempts} of ` : ""}${boxWords(box)}: it does not answer: ${error} bb-box checks again in ${delay / 60_000} min.`);
    this.#schedule(box.id, entry, now, options?.initialDelayMs);
    if (options?.persist !== false && entry.ready) this.#persistEntry(box.id, entry);
    this.#deps.changed(box);
  }

  async checkNow(box: BoxRecord, options?: ReachCheckOptions): Promise<Reach> {
    if (this.#disposed || !this.#deps.checkable(box)) return this.reach(box);
    const known = this.#unanswered.get(box.id);
    if (!known) {
      const persisted = silenceOf(box);
      const error = await this.#try(box);
      if (this.#disposed) return this.reach(box);
      const latest = await this.#deps.find(box.id).catch(() => null);
      if (!latest || !trackableState(latest) || !this.#deps.checkable(latest)) return this.reach(latest ?? box);
      if (error === null) {
        this.#lastAnswered.set(latest.id, this.#now());
        if (latest.silence) {
          this.#clearedInMemory.add(latest.id);
          this.#persist(latest.id, null);
        }
        if ((isUnansweredStart(latest) || isPendingBoot(latest) || isFailedStartUnknown(latest)) && this.#deps.recovered) {
          let settled: boolean | void = true;
          try {
            settled = await this.#deps.recovered(latest, AbortSignal.timeout(REACH_ATTEMPT_MS));
          } catch {
            settled = false;
          }
          if (settled === false && !this.#disposed && !this.#unanswered.has(latest.id)) {
            const unanswered = unansweredOf(latest) ?? pendingBootOf(latest);
            this.#track(latest, unanswered?.error ?? latest.startFailed?.error ?? "It did not answer a command.", 0, unanswered?.since ?? latest.startFailed?.since, !isPendingBoot(latest));
          }
        }
      } else if (!this.#unanswered.has(latest.id) && (isPendingBoot(latest) || !this.#waitedForRejoin(latest, error))) {
        const unanswered = unansweredOf(latest);
        const pending = pendingBootOf(latest);
        const startIssue = unanswered ?? (isFailedStartUnknown(latest) ? latest.startFailed : null);
        const since = startIssue?.since ?? pending?.since ?? persisted?.since;
        const confirmed =
          options?.confirm === true ||
          startIssue !== null ||
          persisted?.confirmed === true;
        if (pending && confirmed) {
          void Promise.resolve(this.#deps.confirmBoot?.(latest.id, error, factsOnly(error, "It did not answer."))).catch(() => undefined);
        }
        this.#track(latest, error, 0, since, confirmed, { lastAnswered: persisted?.lastAnswered });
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
    this.#clearedInMemory.delete(boxId);
    this.#checkAfterRejoin.delete(boxId);
  }

  dispose(): void {
    this.#disposed = true;
    for (const known of this.#unanswered.values()) this.#clearTimer(known.timer);
    this.#unanswered.clear();
  }

  #delayFor(known: Unanswered): number {
    return delayAfter(known.attempts, known.booting);
  }

  #schedule(boxId: string, known: Unanswered, from = this.#now(), overrideDelayMs?: number): void {
    this.#clearTimer(known.timer);
    const delay = overrideDelayMs ?? this.#delayFor(known);
    known.nextAt = from + delay;
    known.timer = this.#setTimer(() => void this.#attempt(boxId, known), delay);
  }

  #persist(boxId: string, silence: ReadySilence | null): void {
    void Promise.resolve(this.#deps.persist?.(boxId, silence)).catch(() => undefined);
  }

  #persistEntry(boxId: string, known: Unanswered): void {
    this.#persist(boxId, {
      since: known.since,
      error: known.error,
      agentError: known.agentError ?? factsOnly(known.error, "It did not answer."),
      lastAnswered: this.#lastAnswered.get(boxId) ?? known.lastAnswered,
      confirmed: known.confirmed,
    });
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
        this.#cleared(boxId, known, box ? `it is ${box.state} now` : "it is gone", undefined, false);
        return;
      }
      const wasFailedStart = isFailedStartUnknown(box);
      const error = await this.#try(box);
      if (this.#unanswered.get(boxId) !== known || this.#disposed) return;
      if (error === null) {
        this.#lastAnswered.set(box.id, this.#now());
        let settled: boolean | void = true;
        if (this.#deps.recovered) {
          try {
            settled = await this.#deps.recovered(box, AbortSignal.timeout(REACH_ATTEMPT_MS));
          } catch {
            settled = !isUnansweredStart(box) && !isPendingBoot(box) && !isFailedStartUnknown(box);
          }
        }
        if (this.#unanswered.get(boxId) !== known || this.#disposed) return;
        if (settled === false) {
          known.confirmed = true;
          known.failedChecks = Math.max(known.failedChecks, CONFIRM_FAILURES);
          known.attempts++;
          this.#schedule(boxId, known);
          if (known.ready) this.#persistEntry(boxId, known);
          this.#deps.changed(box);
          return;
        }
        this.#cleared(boxId, known, `it answered check ${known.attempts + 1}`, box);
        return;
      }
      const latest = (await this.#deps.find(boxId).catch(() => null)) ?? box;
      if (this.#unanswered.get(boxId) !== known || this.#disposed) return;
      if (!trackableState(latest) || !this.#deps.checkable(latest)) {
        this.#cleared(boxId, known, `it is ${latest.state} now`, undefined, false);
        return;
      }
      known.error = error;
      known.agentError = factsOnly(error, "It did not answer.");
      known.ready = latest.state === "ready";
      known.booting = !known.ready;
      if (wasFailedStart && isPendingBoot(latest)) {
        known.confirmed = confirm;
        known.failedChecks = confirm ? CONFIRM_FAILURES : 1;
        known.attempts = 0;
        if (confirm) {
          void Promise.resolve(this.#deps.confirmBoot?.(latest.id, error, known.agentError)).catch(() => undefined);
        }
      } else {
        known.failedChecks++;
        if (confirm || known.failedChecks >= CONFIRM_FAILURES) known.confirmed = true;
        known.attempts++;
        if (known.confirmed && isPendingBoot(latest)) {
          void Promise.resolve(this.#deps.confirmBoot?.(latest.id, error, known.agentError)).catch(() => undefined);
        }
      }
      if (known.ready) this.#persistEntry(boxId, known);
      const delay = this.#delayFor(known);
      this.#schedule(boxId, known);
      this.#deps.log(`Check ${Math.max(1, known.attempts)} of ${boxWords(latest)}: it does not answer: ${error} bb-box checks again in ${delay / 60_000} min.`);
      this.#deps.changed(latest);
    })().finally(() => {
      known.checking = null;
    });
    known.checking = run;
    return run;
  }

  #cleared(boxId: string, known: Unanswered, why: string, box?: BoxRecord, clearPersisted = true): void {
    this.#clearTimer(known.timer);
    this.#unanswered.delete(boxId);
    if (clearPersisted && known.ready) {
      this.#clearedInMemory.add(boxId);
      this.#persist(boxId, null);
    }
    this.#deps.log(`${boxWords({ name: known.name, threadId: known.thread })} answers again, or no longer needs checking: ${why}.`);
    if (box) this.#deps.changed(box);
  }
}
