import { BOX_ORIGINS, type BoxOrigin } from "./box-log.ts";
import { FAILED_COUNT, failuresOf, madeEntries, readyBin, READY_BIN_SECONDS, type BoxFailure, type BoxLife, type BoxSpan, type BoxTransfer, type Holder, type MonthKey, type MonthPeak, type MonthRow, type ReadyBins } from "./box-stats.ts";
import { noTransfers, type TransferWay } from "./stats-figures.ts";
import { civilOf, monthKey, nextMonthStart } from "./calendar.ts";
import { addPricedPiece, billedWhile, DayShares, newCostTally, type CostTally, type DayCharge, type MonthCharge } from "./box-cost.ts";

interface MonthAccount {
  key: MonthKey;
  made: number;
  from: Record<BoxOrigin, number>;
  failed: { acquires: number; starts: number; releases: number };
  transfers: Record<TransferWay, number>;
  boxMs: number;
  backfilledMs: number;
  ready: ReadyBins;
  cost: CostTally;
}

export interface MonthFold {
  readonly rows: MonthRow[];
  readonly peaks: MonthPeak[];
  readonly notShared: MonthCharge[];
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

export function foldMonths(lives: readonly BoxLife[], spans: readonly BoxSpan[], failures: readonly BoxFailure[], transfers: readonly BoxTransfer[], boundary: number, timeZone: string, charges: readonly DayCharge[] = []): MonthFold {
  const accounts = new Map<string, MonthAccount>();
  const lifeOf = new Map(lives.map((life) => [life.box, life]));
  const backendNames = new Map(lives.flatMap((life) => (life.backend !== null && life.backendName !== null ? [[life.backend, life.backendName] as const] : [])));
  const accountOf = (key: MonthKey): MonthAccount => {
    const id = accountKey(key);
    let account = accounts.get(id);
    if (!account) {
      account = { key, made: 0, from: noOrigins(), failed: { acquires: 0, starts: 0, releases: 0 }, transfers: noTransfers(), boxMs: 0, backfilledMs: 0, ready: {}, cost: newCostTally() };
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
  for (const life of lives) {
    const folded = life.foldedTo ?? -Infinity;
    for (const entry of madeEntries(life)) {
      if (entry.at < folded || entry.at >= boundary) continue;
      const account = accountOf(keyOf(life, entry.at, entry.holder, entry.project));
      account.made++;
      if (entry.from) account.from[entry.from]++;
      if (entry.from && entry.readyMs !== null) (account.ready[entry.from] ??= emptyBins())[readyBin(entry.readyMs)]!++;
    }
  }
  for (const failure of failuresOf(lives, failures)) {
    const life = lifeOf.get(failure.box);
    if (!life || failure.at < (life.foldedTo ?? -Infinity) || failure.at >= boundary) continue;
    accountOf(keyOf(life, failure.at, failure.holder, failure.project)).failed[FAILED_COUNT[failure.kind]]++;
  }
  for (const transfer of transfers) {
    const life = lifeOf.get(transfer.box);
    if (!life || transfer.at < (life.foldedTo ?? -Infinity) || transfer.at >= boundary) continue;
    accountOf(keyOf(life, transfer.at, transfer.holder, transfer.project)).transfers[transfer.way]++;
  }
  const shares = new DayShares(
    charges,
    spans.map((span) => ({ backend: lifeOf.get(span.box)?.backend ?? null, start: span.start, end: Math.min(span.end ?? boundary, boundary), running: span.running })),
  );
  const pieces: { holder: Holder; start: number; end: number }[] = [];
  for (const span of spans) {
    const life = lifeOf.get(span.box);
    const end = Math.min(span.end ?? boundary, boundary);
    if (!life || span.start >= end) continue;
    for (const piece of monthsOf(span.start, end, timeZone)) {
      const account = accountOf({ ...keyOf(life, piece.start, span.holder, span.project), month: piece.month });
      if (billedWhile(span)) addPricedPiece(account.cost, span, span.end ?? boundary, piece.start, piece.end);
      if (!span.running) continue;
      shares.addShare(account.cost, life.backend, piece.start, piece.end);
      account.boxMs += piece.end - piece.start;
      if (span.backfilled) account.backfilledMs += piece.end - piece.start;
      pieces.push({ holder: span.holder, start: piece.start, end: piece.end });
    }
  }
  const notSharedByMonth = new Map<string, MonthCharge>();
  for (const charge of shares.notShared) {
    const month = monthKey(civilOf(charge.start, timeZone));
    const id = JSON.stringify([month, charge.backend, charge.currency]);
    const before = notSharedByMonth.get(id);
    notSharedByMonth.set(id, { month, backend: charge.backend, currency: charge.currency, amount: (before?.amount ?? 0) + charge.amount, timeZone });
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
  const rows: MonthRow[] = [...accounts.values()].map((account) => ({
    ...account.key,
    backendName: account.key.backend === null ? null : (backendNames.get(account.key.backend) ?? null),
    timeZone,
    made: account.made,
    from: account.from,
    failed: account.failed,
    transfers: account.transfers,
    boxMs: account.boxMs,
    backfilledMs: account.backfilledMs,
    ready: account.ready,
    cost: account.cost.money,
    unpricedMs: account.cost.unpricedMs,
    notBilledMs: account.cost.notBilledMs,
  }));
  return { rows, peaks, notShared: [...notSharedByMonth.values()] };
}
