import type { BoxOrigin, BoxFacts, BoxPrice, FactSize, Power } from "./box-log.ts";
import type { BoxRecord, BoxState } from "./boxes.ts";
import type { SnapshotRecord } from "./snapshot.ts";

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

export function madeFacts(box: BoxRecord, from: BoxOrigin, asker: Asker | null, more: Partial<BoxFacts> = {}): BoxFacts {
  return {
    backend: box.backend,
    kind: box.kind,
    os: box.capabilities.os,
    size: factSize(box.size),
    thread: box.threadId,
    project: box.projectId,
    from,
    price: null,
    provider: asker?.provider ?? null,
    model: asker?.model ?? null,
    ...more,
  };
}

export interface BoxLife {
  readonly box: string;
  readonly holder: Holder;
  readonly thread: string;
  readonly project: string | null;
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
  readonly kind: string | null;
  readonly os: string | null;
  readonly size: FactSize | null;
  readonly from: BoxOrigin | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly failedStarts: number;
  readonly failedReleases: number;
  readonly partial: boolean;
  readonly backfilled: boolean;
}

export interface BoxSpan {
  readonly box: string;
  readonly holder: Holder;
  readonly thread: string;
  readonly project: string | null;
  readonly start: number;
  readonly end: number | null;
  readonly price: BoxPrice | null;
  readonly backfilled: boolean;
}

export interface LivesRead {
  readonly lives: BoxLife[];
  readonly spans: BoxSpan[];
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
