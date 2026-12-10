import { BOX_ORIGINS, type BoxOrigin } from "./box-log.ts";
import { madeEntries, readyBin, READY_BIN_SECONDS, type BoxLife, type BoxSpan, type Holder, type MonthKey, type MonthPeak, type MonthRow, type ReadyBins } from "./box-stats.ts";
import { civilOf, monthKey, nextMonthStart } from "./calendar.ts";

interface MonthAccount {
  key: MonthKey;
  made: number;
  from: Record<BoxOrigin, number>;
  failed: { acquires: number; starts: number; releases: number };
  boxMs: number;
  backfilledMs: number;
  ready: ReadyBins;
}

export interface MonthFold {
  readonly rows: MonthRow[];
  readonly peaks: MonthPeak[];
}

const noOrigins = (): Record<BoxOrigin, number> => Object.fromEntries(BOX_ORIGINS.map((origin) => [origin, 0])) as Record<BoxOrigin, number>;

export function emptyBins(): number[] {
  return READY_BIN_SECONDS.map(() => 0);
}

export function sizeKey(size: BoxLife["size"]): string {
  return size ? `${size.cores}/${size.memoryMiB}/${size.diskGiB ?? ""}/${size.gpu}` : "";
}

function accountKey(key: MonthKey): string {
  return JSON.stringify([key.month, key.holder, key.os, key.kind, key.backend, sizeKey(key.size), key.project]);
}

export interface Concurrency {
  readonly start: number;
  readonly end: number;
}

export function mostAtOnce(stretches: readonly Concurrency[]): number {
  const edges = stretches.filter((each) => each.end > each.start).flatMap((each) => [{ at: each.start, change: 1 }, { at: each.end, change: -1 }]);
  edges.sort((a, b) => a.at - b.at || a.change - b.change);
  let running = 0;
  let most = 0;
  for (const edge of edges) {
    running += edge.change;
    most = Math.max(most, running);
  }
  return most;
}

export function monthsOf(start: number, end: number, timeZone: string): { readonly month: string; readonly start: number; readonly end: number }[] {
  const pieces: { month: string; start: number; end: number }[] = [];
  let at = start;
  while (at < end) {
    const next = Math.min(nextMonthStart(at, timeZone), end);
    pieces.push({ month: monthKey(civilOf(at, timeZone)), start: at, end: next });
    at = next;
  }
  return pieces;
}

export function foldMonths(lives: readonly BoxLife[], spans: readonly BoxSpan[], boundary: number, timeZone: string): MonthFold {
  const accounts = new Map<string, MonthAccount>();
  const lifeOf = new Map(lives.map((life) => [life.box, life]));
  const accountOf = (key: MonthKey): MonthAccount => {
    const id = accountKey(key);
    let account = accounts.get(id);
    if (!account) {
      account = { key, made: 0, from: noOrigins(), failed: { acquires: 0, starts: 0, releases: 0 }, boxMs: 0, backfilledMs: 0, ready: {} };
      accounts.set(id, account);
    }
    return account;
  };
  const keyOf = (life: BoxLife, at: number, holder: Holder, project: string | null): MonthKey => ({
    month: monthKey(civilOf(at, timeZone)),
    holder,
    os: life.os,
    kind: life.kind,
    backend: life.backend,
    size: life.size,
    project,
  });
  const lastMonth = boundary - 1;
  for (const life of lives) {
    const entries = madeEntries(life);
    const folded = life.foldedTo ?? -Infinity;
    const last = entries.at(-1);
    for (const entry of entries) {
      if (entry.at < folded || entry.at >= boundary) continue;
      const account = accountOf(keyOf(life, entry.at, entry.holder, entry.project));
      account.made++;
      if (entry.from) account.from[entry.from]++;
      if (entry.failedAcquire) account.failed.acquires++;
      if (entry.from && entry.readyMs !== null && !entry.failedAcquire) (account.ready[entry.from] ??= emptyBins())[readyBin(entry.readyMs)]!++;
    }
    const failures = life.failedStarts + life.failedReleases;
    if (!failures || !last || last.at >= boundary) continue;
    const account = accountOf(keyOf(life, last.at < folded ? lastMonth : last.at, last.holder, last.project));
    account.failed.starts += life.failedStarts;
    account.failed.releases += life.failedReleases;
  }
  const pieces: { holder: Holder; start: number; end: number }[] = [];
  for (const span of spans) {
    const life = lifeOf.get(span.box);
    const end = Math.min(span.end ?? boundary, boundary);
    if (!life || span.start >= end) continue;
    for (const piece of monthsOf(span.start, end, timeZone)) {
      const account = accountOf({ ...keyOf(life, piece.start, span.holder, span.project), month: piece.month });
      account.boxMs += piece.end - piece.start;
      if (span.backfilled) account.backfilledMs += piece.end - piece.start;
      pieces.push({ holder: span.holder, start: piece.start, end: piece.end });
    }
  }
  const byMonth = new Map<string, typeof pieces>();
  for (const piece of pieces) {
    const month = monthKey(civilOf(piece.start, timeZone));
    byMonth.set(month, [...(byMonth.get(month) ?? []), piece]);
  }
  const peaks: MonthPeak[] = [];
  for (const [month, inMonth] of byMonth) {
    peaks.push({ month, holder: "all", peak: mostAtOnce(inMonth), timeZone });
    for (const holder of ["threads", "machines", "spares"] as const) {
      const held = inMonth.filter((piece) => piece.holder === holder);
      if (held.length) peaks.push({ month, holder, peak: mostAtOnce(held), timeZone });
    }
  }
  const rows: MonthRow[] = [...accounts.values()].map((account) => ({ ...account.key, timeZone, made: account.made, from: account.from, failed: account.failed, boxMs: account.boxMs, backfilledMs: account.backfilledMs, ready: account.ready }));
  return { rows, peaks };
}
