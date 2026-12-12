import type { SizePart } from "../backends/types.ts";
import { PRODUCT } from "../brand.ts";

export type Actor =
  | { readonly is: "person" }
  | { readonly is: "agent"; readonly threadId: string }
  | { readonly is: "command" }
  | { readonly is: "bb-box"; readonly why: string }
  | { readonly is: "outside" }
  | { readonly is: "unknown" };

export const BY_PERSON: Actor = { is: "person" };
export const BY_COMMAND: Actor = { is: "command" };
export const BY_OUTSIDE: Actor = { is: "outside" };
export const UNKNOWN_ACTOR: Actor = { is: "unknown" };

export function byAgent(threadId: string): Actor {
  return { is: "agent", threadId };
}

export function byBbBox(why: string): Actor {
  return { is: "bb-box", why };
}

export const BOX_EVENT_KINDS = [
  "made",
  "ready",
  "start-asked",
  "started",
  "start-failed",
  "stop-asked",
  "stopped",
  "stop-failed",
  "stopped-unasked",
  "resize-asked",
  "resized",
  "resize-failed",
  "release-asked",
  "released",
  "release-failed",
  "forgotten",
  "snapshot-taken",
  "snapshot-failed",
  "snapshot-deleted",
  "snapshot-lost",
  "snapshot-unavailable",
  "snapshot-kept",
  "snapshot-unkept",
  "restore-asked",
  "restored",
  "restore-failed",
  "restored-outside",
  "restore-outside-failed",
  "restore-outside-running",
  "fork-asked",
  "forked",
  "fork-failed",
  "held-copy-made",
  "held-copy-started",
  "identity-reset",
  "enrolled-again",
  "transferred",
  "acquire-failed",
  "gone",
] as const;

export type BoxEventKind = (typeof BOX_EVENT_KINDS)[number];

export const EVENT_WHAT: Readonly<Record<BoxEventKind, string>> = {
  made: "Acquired",
  ready: "Ready",
  "start-asked": "Asked to start",
  started: "Started",
  "start-failed": "Start failed",
  "stop-asked": "Asked to stop",
  stopped: "Stopped",
  "stop-failed": "Stop failed",
  "stopped-unasked": "Stopped without being asked",
  "resize-asked": "Asked to resize",
  resized: "Resized",
  "resize-failed": "Resize failed",
  "release-asked": "Asked to release",
  released: "Released",
  "release-failed": "Release failed",
  forgotten: "Forgotten",
  "snapshot-taken": "Snapshot taken",
  "snapshot-failed": "Snapshot failed",
  "snapshot-deleted": "Snapshot deleted",
  "snapshot-lost": "Snapshot lost",
  "snapshot-unavailable": "Snapshot unavailable",
  "snapshot-kept": "Snapshot kept",
  "snapshot-unkept": "Snapshot no longer kept",
  "restore-asked": "Asked to restore",
  restored: "Restored from a snapshot",
  "restore-failed": "Restore failed",
  "restored-outside": `Restored outside ${PRODUCT}`,
  "restore-outside-failed": `Restore outside ${PRODUCT} failed`,
  "restore-outside-running": `Restore outside ${PRODUCT} under way`,
  "fork-asked": "Asked to fork",
  forked: "Forked",
  "fork-failed": "Fork failed",
  "held-copy-made": "Kept copy made",
  "held-copy-started": "Kept copy started",
  "identity-reset": "Identity reset",
  "enrolled-again": "Joined BB again",
  transferred: "Transferred",
  "acquire-failed": "Acquire failed",
  gone: `Deleted outside ${PRODUCT}`,
};

function endedSentence(words: string): string {
  const trimmed = words.trim();
  const endsWithOutputLines = trimmed.includes("\n");
  return /[.!?]$/.test(trimmed) || endsWithOutputLines ? trimmed : `${trimmed}.`;
}

const WHAT_NAMES_WHO: ReadonlySet<BoxEventKind> = new Set(["gone"]);
const FOUND_WHAT: Readonly<Partial<Record<BoxEventKind, string>>> = { stopped: "Found stopped", started: "Found running" };

export function foundBy(event: Pick<BoxEvent, "kind" | "by" | "observed">): boolean {
  return event.by.is === "bb-box" && event.observed !== null && event.observed !== undefined && FOUND_WHAT[event.kind] !== undefined;
}

export function eventSentence(event: Pick<BoxEvent, "kind" | "words"> & Partial<Pick<BoxEvent, "by" | "observed">>, by: string | null): string {
  const what = event.by && foundBy({ kind: event.kind, by: event.by, observed: event.observed }) ? FOUND_WHAT[event.kind]! : EVENT_WHAT[event.kind];
  const who = by && !WHAT_NAMES_WHO.has(event.kind) ? ` ${by}` : "";
  return `${what}${who}.${event.words ? ` ${endedSentence(event.words)}` : ""}`;
}

export type ObservedState = "running" | "stopped" | "gone" | "unknown";

export interface Observation {
  readonly state: ObservedState;
  readonly at: number;
  readonly from: string;
}

export const POWERS = ["running", "stopped", "none"] as const;
export type Power = (typeof POWERS)[number];

export const BOX_ORIGINS = ["cold", "spare", "warm", "fork"] as const;
export type BoxOrigin = (typeof BOX_ORIGINS)[number];

export const BILLINGS = ["running", "existing"] as const;
export type Billing = (typeof BILLINGS)[number];
export const ROUNDINGS = ["second", "minute", "hour"] as const;
export type Rounding = (typeof ROUNDINGS)[number];

export type BoxPrice =
  | { readonly is: "priced"; readonly perHour: number; readonly currency: string; readonly bills: Billing; readonly rounds: Rounding }
  | { readonly is: "unpriced"; readonly bills: Billing }
  | { readonly is: "not-billed"; readonly bills: Billing; readonly why: string };

export interface FactSize {
  readonly cores: number;
  readonly memoryMiB: number;
  readonly diskGiB: number | null;
  readonly gpu: string;
}

export interface BoxFacts {
  readonly backend?: string;
  readonly kind?: string;
  readonly os?: string;
  readonly size?: FactSize | null;
  readonly thread?: string;
  readonly project?: string | null;
  readonly from?: BoxOrigin;
  readonly price?: BoxPrice | null;
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly waitedMs?: number;
}

export const POWER_OF_KIND: Readonly<Partial<Record<BoxEventKind, Power>>> = {
  started: "running",
  stopped: "stopped",
  "stopped-unasked": "stopped",
  released: "none",
  forgotten: "none",
};

export interface BoxEvent {
  readonly seq?: number;
  readonly box: string;
  readonly thread: string;
  readonly name: string;
  readonly at: number;
  readonly kind: BoxEventKind;
  readonly by: Actor;
  readonly words?: string | null;
  readonly observed?: Observation | null;
  readonly parts?: readonly SizePart[] | null;
  readonly backend?: string | null;
  readonly state?: string | null;
  readonly power?: Power | null;
  readonly facts?: BoxFacts | null;
}

export const EVENTS_AT_FIRST = 8;

export interface EventsRead {
  readonly events: BoxEvent[];
  readonly total: number;
}

export interface TransferredAway {
  readonly box: string;
  readonly name: string;
}

export interface BoxLog {
  record(event: BoxEvent): void;
  latest(boxId: string, kinds: readonly BoxEventKind[]): BoxEvent | null;
  transferredAway?(threadId: string, ref: string): TransferredAway | null;
  statsBackfilledAt?(): number | null;
}

export const EVENT_WORDS_BYTES = 1024;
export const KEPT_FOR_A_BOX_MS = 7 * 24 * 60 * 60_000;
export const KEPT_AFTER_THE_END_MS = 24 * 60 * 60_000;
export const OPEN_STOP_MS = 5 * 60_000;

export type FailedOperation = "stop" | "start" | "resize" | "release";

export interface LastStart {
  readonly askedAt: number;
  readonly readyAt: number | null;
  readonly failedAt: number | null;
  readonly by: Actor | null;
  readonly first: boolean;
}

export interface LastStop {
  readonly at: number;
  readonly by: Actor | null;
  readonly asked: boolean;
  readonly found?: boolean;
}

export interface LastFailed {
  readonly operation: FailedOperation;
  readonly at: number;
  readonly words: string | null;
  readonly observed: Observation | null;
  readonly parts: readonly SizePart[];
}

export interface BoxLogView {
  readonly lastStart: LastStart | null;
  readonly lastStop: LastStop | null;
  readonly lastFailed: LastFailed | null;
}

export interface EndedBox {
  readonly box: string;
  readonly thread: string;
  readonly name: string;
  readonly how: "released" | "forgotten";
  readonly at: number;
  readonly by: Actor | null;
  readonly backend: string | null;
  readonly state: string | null;
}

const OPERATIONS: Readonly<Record<FailedOperation, readonly BoxEventKind[]>> = {
  stop: ["stop-asked", "stopped", "stop-failed"],
  start: ["start-asked", "started", "start-failed"],
  resize: ["resize-asked", "resized", "resize-failed"],
  release: ["release-asked", "released", "release-failed"],
};

export function utf8Prefix(text: string, bytes: number): string {
  const encoded = new TextEncoder().encode(text);
  if (encoded.length <= bytes) return text;
  return new TextDecoder().decode(encoded.subarray(0, bytes)).replace(/�$/u, "");
}

function known(by: Actor): Actor | null {
  return by.is === "unknown" ? null : by;
}

function later(event: BoxEvent, than: BoxEvent): boolean {
  return event.at !== than.at ? event.at > than.at : (event.seq ?? 0) >= (than.seq ?? 0);
}

function newest(events: readonly (BoxEvent | undefined)[]): BoxEvent | null {
  return events.reduce<BoxEvent | null>((best, event) => (event && (!best || later(event, best)) ? event : best), null);
}

function trusted(event: BoxEvent | undefined, gapAt: number | null): BoxEvent | undefined {
  return event && (gapAt === null || event.at > gapAt) ? event : undefined;
}

function lastStart(of: (kind: BoxEventKind) => BoxEvent | undefined): LastStart | null {
  const asked = of("start-asked");
  const made = of("made");
  if (asked && (!made || later(asked, made))) {
    const started = of("started");
    const failed = of("start-failed");
    return {
      askedAt: asked.at,
      readyAt: started && later(started, asked) ? started.at : null,
      failedAt: failed && later(failed, asked) ? failed.at : null,
      by: known(asked.by),
      first: false,
    };
  }
  if (!made) return null;
  const ready = of("ready");
  return { askedAt: made.at, readyAt: ready && later(ready, made) ? ready.at : null, failedAt: null, by: known(made.by), first: true };
}

function lastStop(of: (kind: BoxEventKind) => BoxEvent | undefined): LastStop | null {
  const stop = newest([of("stopped"), of("stopped-unasked")]);
  if (!stop) return null;
  return { at: stop.at, by: known(stop.by), asked: stop.kind === "stopped", ...(foundBy(stop) ? { found: true } : {}) };
}

function lastFailed(of: (kind: BoxEventKind) => BoxEvent | undefined): LastFailed | null {
  let found: LastFailed | null = null;
  for (const [operation, kinds] of Object.entries(OPERATIONS) as [FailedOperation, readonly BoxEventKind[]][]) {
    const latest = newest(kinds.map(of));
    if (!latest || latest.kind !== kinds[2] || (found && found.at > latest.at)) continue;
    found = { operation, at: latest.at, words: latest.words ?? null, observed: latest.observed ?? null, parts: latest.parts ?? [] };
  }
  return found;
}

export function summarize(latest: ReadonlyMap<BoxEventKind, BoxEvent>, gapAt: number | null): BoxLogView {
  const of = (kind: BoxEventKind) => trusted(latest.get(kind), gapAt);
  return { lastStart: lastStart(of), lastStop: lastStop(of), lastFailed: lastFailed(of) };
}

export function openStop(latest: ReadonlyMap<BoxEventKind, BoxEvent>, now: number): BoxEvent | null {
  const asked = latest.get("stop-asked");
  const failed = latest.get("stop-failed");
  if (!asked || !failed || !later(failed, asked) || now - failed.at > OPEN_STOP_MS) return null;
  const after = [latest.get("stopped"), latest.get("stopped-unasked"), latest.get("start-asked"), latest.get("started")];
  return after.some((event) => event && later(event, asked)) ? null : asked;
}
