// A source of the thread's access in every box that is a BB machine. BB's
// daemon gives GH_TOKEN, the git identity and the machine variables only to
// the processes it starts, and its workers come and go. So before a box's
// first command, bb-box calls its host entry's "access" on the box's machine
// (src/host/access.ts), which keeps a process holding the current values
// below the daemon, for the env file's loader. bb-box calls it again after
// CHECK_MS, which brings any changed value, or after RETRY_MS while a call
// brings no GH_TOKEN, in the background: commands take the values held
// meanwhile. A command waits for the call only when nothing holds its names
// yet: on a new machine, for other names, or after a reload, since the
// worker and its process go with the plugin.
//
// Before, bb-box kept a BB terminal titled RETIRED_TITLE for this (#217).
// Each machine's are closed once, after the first call there that works.

/** The title of the BB terminal that held the access before the host entry. */
import { PRODUCT } from "../brand.ts";
export const RETIRED_TITLE = `${PRODUCT} access`;
/** How long bb-box trusts its last call, before calling again. */
const CHECK_MS = 30_000;
/**
 * How soon a call that failed is made again. A new box's first commands run
 * as BB shows its machine connected, and a call a moment too early fails;
 * BB's own workers carry the variables meanwhile.
 */
const RETRY_MS = 2_000;
/** BB's answer for a machine whose daemon has not connected yet, or is away. */
const NOT_CONNECTED = /not connected/i;
/** How long a call may take before the command goes on without it. */
export const CALL_TIMEOUT_MS = 10_000;

/** The parts of BB's terminal API used to close the terminals bb-box no longer keeps. */
export interface RetiredTerminals {
  list(args: { scope: { kind: "host_path"; hostId: string } }): Promise<{ sessions: readonly { id: string; title: string; status: string }[] }>;
  close(args: { terminalId: string; mode: "force" }): Promise<unknown>;
}

/** Names the holder asks again for soon when its call did not bring them: git needs GH_TOKEN. */
const AWAITED = ["GH_TOKEN"];

export interface HolderTarget {
  readonly names: readonly string[];
  readonly allOf?: readonly (readonly string[])[];
}

export interface FreshHolderTarget extends HolderTarget {
  readonly known: boolean;
}

export interface AccessAnswer {
  readonly started?: boolean;
  readonly missing?: readonly string[];
}

export interface HoldersDeps {
  /** Calls the host entry's "access" on machine `hostId`. It says which names the call did not bring. */
  access(hostId: string, target: HolderTarget): Promise<AccessAnswer | void>;
  readonly terminals: () => RetiredTerminals;
  logError(operation: string, error: unknown): void;
  /** A line for the plugin's log that is not an error. */
  log?(message: string): void;
  now?(): number;
}

function normalizeGroups(allOf: readonly (readonly string[])[] | undefined): string[][] {
  if (!allOf?.length) return [];
  const seen = new Set<string>();
  const groups: string[][] = [];
  for (const group of allOf) {
    const normalized = [...new Set(group)].sort();
    if (!normalized.length) continue;
    const key = normalized.join("\0");
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push(normalized);
  }
  return groups.sort((a, b) => a.join("\0").localeCompare(b.join("\0")));
}

function normalizeTarget(target: HolderTarget): { readonly names: string[]; readonly allOf: string[][] } {
  return {
    names: [...new Set(target.names)].sort(),
    allOf: normalizeGroups(target.allOf),
  };
}

function targetKey(target: HolderTarget): string {
  const normalized = normalizeTarget(target);
  return JSON.stringify([normalized.names, normalized.allOf]);
}

const EMPTY_TARGET_KEY = targetKey({ names: [], allOf: [] });

function isEmptyTarget(target: HolderTarget): boolean {
  return target.names.length === 0 && (target.allOf?.length ?? 0) === 0;
}

function toTargetInput(target: HolderTarget): HolderTarget {
  const normalized = normalizeTarget(target);
  return normalized.allOf.length ? { names: normalized.names, allOf: normalized.allOf } : { names: normalized.names };
}

export type FreshReader = () => Promise<FreshHolderTarget>;

export class Holders {
  readonly #deps: HoldersDeps;
  /** Until when bb-box trusts its last call on each machine, and with which names. */
  readonly #called = new Map<string, { until: number; key: string }>();
  /** The names a process holds on each machine, from a call that worked until its worker ends. */
  readonly #held = new Map<string, string>();
  readonly #pending = new Map<string, { key: string; done: Promise<FreshHolderTarget | null> }>();
  readonly #generation = new Map<string, number>();
  readonly #retired = new Set<string>();
  /** Machines bb-box said were not connected yet, until a call there works. */
  readonly #unconnected = new Set<string>();

  constructor(deps: HoldersDeps) {
    this.#deps = deps;
  }

  hasNonEmpty(hostId: string): boolean {
    const held = this.#held.get(hostId);
    return held !== undefined && held !== EMPTY_TARGET_KEY;
  }

  /**
   * Makes sure machine `hostId` holds values of `target`, at most CHECK_MS
   * and a call old. Never rejects: a failure is logged, and commands then
   * take what BB's workers have.
   */
  ensure(hostId: string, target: HolderTarget, readFresh?: FreshReader): Promise<FreshHolderTarget | null> {
    if (isEmptyTarget(target) && !this.hasNonEmpty(hostId)) return Promise.resolve(null);
    const key = targetKey(target);
    const called = this.#called.get(hostId);
    if (called && called.key === key && this.#now() < called.until) return Promise.resolve(null);
    const pending = this.#pending.get(hostId);
    if (pending) {
      if (this.#held.get(hostId) === key) return Promise.resolve(null);
      if (pending.key !== key) return pending.done.then(() => this.ensure(hostId, target, readFresh));
      return pending.done;
    }
    const done = this.#call(hostId, target, key, readFresh, false).finally(() => {
      if (this.#pending.get(hostId)?.done === done) this.#pending.delete(hostId);
    });
    this.#pending.set(hostId, { key, done });
    return this.#held.get(hostId) === key ? Promise.resolve(null) : done;
  }

  refresh(hostId: string, target: HolderTarget, readFresh?: FreshReader): Promise<FreshHolderTarget | null> {
    if (isEmptyTarget(target) && !this.hasNonEmpty(hostId)) return Promise.resolve(null);
    const key = targetKey(target);
    const pending = this.#pending.get(hostId);
    if (pending) return pending.done.then(() => this.refresh(hostId, target, readFresh));
    const done = this.#call(hostId, target, key, readFresh, true).finally(() => {
      if (this.#pending.get(hostId)?.done === done) this.#pending.delete(hostId);
    });
    this.#pending.set(hostId, { key, done });
    return done;
  }

  /** Forgets a machine whose worker ended, or that is gone, so the next command calls it. */
  forget(hostId: string): void {
    this.#generation.set(hostId, (this.#generation.get(hostId) ?? 0) + 1);
    this.#called.delete(hostId);
    this.#held.delete(hostId);
    this.#pending.delete(hostId);
  }

  async #readFreshTarget(readFresh: FreshReader): Promise<FreshHolderTarget | null> {
    try {
      return await readFresh();
    } catch (error) {
      this.#deps.logError("access holder", error);
      return null;
    }
  }

  async #call(hostId: string, fallback: HolderTarget, requestedKey: string, readFresh: FreshReader | undefined, isRefresh: boolean): Promise<FreshHolderTarget | null> {
    const gen = this.#generation.get(hostId) ?? 0;
    const stale = () => (this.#generation.get(hostId) ?? 0) !== gen;
    const hadHolder = this.#held.has(hostId);
    let effective: HolderTarget = fallback;
    let freshKnown = true;
    let resolvedFresh: FreshHolderTarget | null = null;
    if (readFresh) {
      const fresh = await this.#readFreshTarget(readFresh);
      if (stale()) return null;
      if (fresh?.known) {
        effective = fresh;
        resolvedFresh = fresh;
      } else {
        freshKnown = false;
        if (hadHolder || isRefresh) {
          this.#called.set(hostId, { until: this.#now() + RETRY_MS, key: requestedKey });
          return null;
        }
      }
    }
    if (isEmptyTarget(effective) && !this.hasNonEmpty(hostId)) {
      if (stale()) return null;
      this.#called.set(hostId, { until: this.#now() + (freshKnown ? CHECK_MS : RETRY_MS), key: targetKey(effective) });
      return resolvedFresh;
    }
    const input = toTargetInput(effective);
    let effectiveKey = targetKey(input);
    let held = false;
    let complete = true;
    try {
      let answer = await this.#deps.access(hostId, input);
      if (stale()) return null;
      held = true;
      this.#held.set(hostId, effectiveKey);
      if (answer?.started && hadHolder && freshKnown && readFresh) {
        const after = await this.#readFreshTarget(readFresh);
        if (stale()) return null;
        if (after?.known) {
          const afterInput = toTargetInput(after);
          const afterKey = targetKey(afterInput);
          if (afterKey !== effectiveKey) {
            answer = await this.#deps.access(hostId, afterInput);
            if (stale()) return null;
            effective = afterInput;
            effectiveKey = afterKey;
            resolvedFresh = after;
            this.#held.set(hostId, effectiveKey);
          }
        }
      }
      const missing = answer?.missing;
      const awaitedMissing = AWAITED.some((name) => effective.names.includes(name) && missing?.includes(name));
      const noneArrived = effective.names.length > 0 && missing !== undefined && effective.names.every((name) => missing.includes(name));
      complete = !awaitedMissing && !noneArrived;
      this.#unconnected.delete(hostId);
    } catch (error) {
      if (stale()) return null;
      if (!(error instanceof Error && NOT_CONNECTED.test(error.message))) this.#deps.logError("access holder", error);
      else if (!this.#unconnected.has(hostId)) {
        this.#unconnected.add(hostId);
        this.#deps.log?.(`BB's machine ${hostId} was not connected yet for bb-box's access holder, which commands call again until it is.`);
      }
    }
    if (stale()) return null;
    const nextKey = held ? effectiveKey : requestedKey;
    this.#called.set(hostId, { until: this.#now() + (held && complete && freshKnown ? CHECK_MS : RETRY_MS), key: nextKey });
    if (held && !this.#retired.has(hostId)) {
      this.#retired.add(hostId);
      void this.#retire(hostId);
    }
    return resolvedFresh;
  }

  async #retire(hostId: string): Promise<void> {
    try {
      const terminals = this.#deps.terminals();
      const { sessions } = await terminals.list({ scope: { kind: "host_path", hostId } });
      for (const session of sessions) {
        if (session.title !== RETIRED_TITLE || session.status === "exited") continue;
        await terminals.close({ terminalId: session.id, mode: "force" });
      }
    } catch (error) {
      this.#deps.logError("access holder", error);
    }
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }
}
