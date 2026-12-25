import { KIND_INFO, currentKindId } from "../backends/kinds.ts";
import type { BoxOrigin, BoxFacts, FactSize, Power } from "./box-log.ts";
import { SPARES, type BoxRecord, type BoxState } from "./boxes.ts";
import type { SnapshotRecord } from "./snapshot.ts";
import type { TransferCounts, TransferWay } from "./stats-figures.ts";

export type Holder = "threads" | "machines" | "spares";

export const LIFE_ENDS = ["released", "forgotten", "acquire-failed", "not-known"] as const;
export type LifeEnd = (typeof LIFE_ENDS)[number];

export interface Asker {
  readonly provider: string | null;
  readonly model: string | null;
}

const POWER_OF_STATE: Readonly<Record<BoxState, Power>> = {
  acquiring: "running",
  starting: "running",
  ready: "running",
  stopping: "running",
  releasing: "running",
  stopped: "stopped",
  failed: "none",
  gone: "none",
};

export function powerOfState(state: BoxState): Power {
  return POWER_OF_STATE[state];
}

export function factSize(size: BoxRecord["size"] | null | undefined): FactSize | null {
  return size ? { cores: size.cores, memoryMiB: size.memoryMiB, diskGiB: size.diskGiB, gpu: size.gpu ?? "none" } : null;
}

function statsOs(kind: string | null, os: string | null): string | null {
  const device = kind === null ? null : (KIND_INFO[currentKindId(kind)]?.device ?? null);
  return device ?? os;
}

function withRowOs<T extends { readonly kind: string | null; readonly os: string | null }>(row: T): T {
  const os = statsOs(row.kind, row.os);
  return os === row.os ? row : { ...row, os };
}

export function withDerivedSystems(data: StatsData): StatsData {
  return {
    ...data,
    lives: data.lives.map(withRowOs),
    months: data.months.map(withRowOs),
  };
}

export function madeFacts(box: BoxRecord, from: BoxOrigin, asker: Asker | null, more: Partial<BoxFacts> = {}): BoxFacts {
  return {
    backend: box.backend,
    kind: box.kind,
    os: box.capabilities.os,
    size: factSize(box.size),
    thread: box.threadId,
    project: box.projectId,
    from,
    provider: asker?.provider ?? null,
    model: asker?.model ?? null,
    ...more,
  };
}

export interface Held {
  readonly holder: Holder;
  readonly thread: string;
  readonly project: string | null;
}

export type LifeKey = number | string;

export function lifeKeyOf(item: { readonly life?: number; readonly box: string }): LifeKey {
  return item.life ?? item.box;
}

export interface BoxLife extends Held {
  readonly life?: number;
  readonly box: string;
  readonly madeUnder: Held;
  readonly madeAt: number | null;
  readonly claimedAt: number | null;
  readonly readyAt: number | null;
  readonly readyMs: number | null;
  readonly waitedMs: number | null;
  readonly endedAt: number | null;
  readonly ended: LifeEnd | null;
  readonly goneAt: number | null;
  readonly seenAt: number;
  readonly backend: string | null;
  readonly backendName: string | null;
  readonly kind: string | null;
  readonly os: string | null;
  readonly size: FactSize | null;
  readonly from: BoxOrigin | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly partial: boolean;
  readonly backfilled: boolean;
  readonly foldedTo: number | null;
}

export interface BoxSpan {
  readonly life?: number;
  readonly box: string;
  readonly holder: Holder;
  readonly thread: string;
  readonly project: string | null;
  readonly start: number;
  readonly end: number | null;
  readonly running: boolean;
  readonly backfilled: boolean;
}

export const RECORDED_FAILURES = ["start-failed", "release-failed"] as const;
export type RecordedFailure = (typeof RECORDED_FAILURES)[number];
export type FailureKind = "acquire-failed" | RecordedFailure;

export interface BoxFailure {
  readonly life?: number;
  readonly box: string;
  readonly holder: Holder;
  readonly thread: string;
  readonly project: string | null;
  readonly at: number;
  readonly kind: FailureKind;
}

export interface BoxTransfer {
  readonly life?: number;
  readonly box: string;
  readonly holder: Holder;
  readonly thread: string;
  readonly project: string | null;
  readonly at: number;
  readonly way: TransferWay;
}

export interface LivesRead {
  readonly lives: BoxLife[];
  readonly spans: BoxSpan[];
  readonly failures: BoxFailure[];
  readonly transfers: BoxTransfer[];
}

export const FAILED_COUNT: Readonly<Record<FailureKind, "acquires" | "starts" | "releases">> = {
  "acquire-failed": "acquires",
  "start-failed": "starts",
  "release-failed": "releases",
};

export function failuresOf(lives: readonly BoxLife[], recorded: readonly BoxFailure[]): BoxFailure[] {
  const acquires = lives.flatMap((life): BoxFailure[] =>
    life.ended === "acquire-failed" && life.endedAt !== null
      ? [{ ...(life.life !== undefined ? { life: life.life } : {}), box: life.box, ...life.madeUnder, at: life.endedAt, kind: "acquire-failed" }]
      : [],
  );
  return [...acquires, ...recorded];
}

export const READY_BIN_SECONDS = [2, 5, 10, 15, 30, 45, 60, 120, 300, 600, 1800, Infinity] as const;

export function readyBin(ms: number): number {
  return READY_BIN_SECONDS.findIndex((upper) => ms / 1000 <= upper);
}

export type ReadyBins = Partial<Record<BoxOrigin, number[]>>;

export interface MonthKey {
  readonly month: string;
  readonly holder: Holder;
  readonly os: string | null;
  readonly kind: string | null;
  readonly backend: string | null;
  readonly size: FactSize | null;
  readonly project: string | null;
}

export interface MonthTotals {
  readonly made: number;
  readonly from: Readonly<Record<BoxOrigin, number>>;
  readonly failed: { readonly acquires: number; readonly starts: number; readonly releases: number };
  readonly transfers: TransferCounts;
  readonly boxMs: number;
  readonly backfilledMs: number;
  readonly ready: ReadyBins;
}

export interface MonthRow extends MonthKey, MonthTotals {
  readonly backendName: string | null;
  readonly timeZone: string;
}

export interface MonthPeak {
  readonly month: string;
  readonly holder: Holder | "all";
  readonly peak: number;
  readonly timeZone: string;
}

export interface BackendName {
  readonly backend: string;
  readonly name: string;
}

export interface StatsData extends LivesRead {
  readonly backendNamesInEvents: BackendName[];
  readonly months: MonthRow[];
  readonly peaks: MonthPeak[];
  readonly backfilledAt: number | null;
  readonly livesFrom: number | null;
}

export interface MadeEntry {
  readonly holder: Holder;
  readonly at: number;
  readonly from: BoxOrigin | null;
  readonly readyMs: number | null;
  readonly project: string | null;
  readonly thread: string;
  readonly model: string | null;
}

export function madeEntries(life: BoxLife): MadeEntry[] {
  const claimed = life.claimedAt !== null;
  const asSpare: MadeEntry[] =
    claimed && life.madeAt !== null
      ? [{ holder: "spares", at: life.madeAt, from: "cold", readyMs: life.readyMs, project: null, thread: SPARES, model: null }]
      : [];
  const at = claimed ? life.claimedAt : life.madeAt;
  if (at === null) return asSpare;
  return [
    ...asSpare,
    {
      ...life.madeUnder,
      at,
      from: claimed ? "spare" : life.from,
      readyMs: life.ended === "acquire-failed" ? null : claimed ? life.waitedMs : life.readyMs,
      model: life.model,
    },
  ];
}

export interface RecordSeen {
  readonly box: string;
  readonly thread: string;
  readonly project: string | null;
  readonly madeAt: number;
  readonly readyAt: number | null;
  readonly stoppedAt: number | null;
  readonly power: Power;
  readonly dead: "acquire-failed" | "gone" | null;
  readonly backend: string;
  readonly kind: string;
  readonly os: string;
  readonly size: FactSize | null;
  readonly from: BoxOrigin;
}

export interface ReleasedSeen {
  readonly box: string;
  readonly thread: string;
  readonly kind: string;
  readonly os: string;
  readonly at: number;
  readonly how: "released" | "forgotten" | "not-known";
}

export function recordSeen(box: BoxRecord): RecordSeen {
  return {
    box: box.id,
    thread: box.threadId,
    project: box.projectId,
    madeAt: box.createdAt,
    readyAt: box.readyAt,
    stoppedAt: box.state === "stopped" ? (box.unrequestedStop?.at ?? null) : null,
    power: powerOfState(box.state),
    dead: box.state === "failed" ? "acquire-failed" : box.state === "gone" ? "gone" : null,
    backend: box.backend,
    kind: box.kind,
    os: box.capabilities.os,
    size: factSize(box.size),
    from: box.fork ? "fork" : box.timings.spare !== undefined ? "spare" : "cold",
  };
}

export function releasedSeen(records: readonly SnapshotRecord[]): ReleasedSeen[] {
  const released = new Map<string, ReleasedSeen>();
  for (const record of records) {
    if (!record.boxGone) continue;
    const how = record.boxGone.how === "unknown" ? "not-known" : record.boxGone.how;
    released.set(record.box.id, { box: record.box.id, thread: record.box.thread, kind: record.box.kind, os: record.box.system, at: record.boxGone.at, how });
  }
  return [...released.values()];
}
