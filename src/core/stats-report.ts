import { BOX_ORIGINS, type BoxOrigin, type FactSize } from "./box-log.ts";
import { emptyBins, mostAtOnce, sizeKey } from "./box-months.ts";
import { FAILED_COUNT, failuresOf, madeEntries, readyBin, READY_BIN_SECONDS, type BoxFailure, type BoxLife, type BoxSpan, type BoxTransfer, type Holder, type MadeEntry, type MonthRow, type StatsData } from "./box-stats.ts";
import { NOT_KNOWN, noTransfers, TRANSFER_WAYS, type TransferCounts, type TransferWay } from "./stats-figures.ts";
import { addDays, civilOf, dayKey, nextPeriod, parseMonthKey, periodOf, startOfCivil, type CivilDate, type PeriodUnit } from "./calendar.ts";
import { addCost, addMoney, addPricedPiece, billedWhile, DayShares, moneyList, newCostTally, type CostTally } from "./box-cost.ts";

export const STATS_GROUPS = ["os", "kind", "backend", "project", "size", "thread", "model"] as const;
export type StatsGroup = (typeof STATS_GROUPS)[number];
export const STATS_UNITS = ["day", "week", "month", "year"] as const;
export const HOLDERS: readonly Holder[] = ["threads", "machines", "spares"];
const ONLY_IN_LIVES: ReadonlySet<StatsGroup> = new Set(["thread", "model"]);
const FINE_UNITS: ReadonlySet<PeriodUnit> = new Set(["day", "week"]);

export interface StatsFilters {
  readonly backend?: string;
  readonly os?: string;
  readonly project?: string;
}

export interface StatsQuery {
  readonly from: CivilDate | "all";
  readonly to: CivilDate;
  readonly by: PeriodUnit;
  readonly group: StatsGroup | null;
  readonly filters: StatsFilters;
}

export interface ReadyFigures {
  readonly count: number;
  readonly medianSeconds: number | null;
  readonly p90Seconds: number | null;
}

export interface StatsTotals {
  readonly made: number;
  readonly from: Readonly<Record<BoxOrigin, number>>;
  readonly failed: { readonly acquires: number; readonly starts: number; readonly releases: number };
  readonly transfers: TransferCounts;
  readonly boxHours: number;
  readonly backfilledHours: number;
  readonly unpricedHours: number;
  readonly notBilledHours: number;
  readonly peak: number | null;
  readonly ready: Partial<Record<BoxOrigin, ReadyFigures>>;
  readonly cost: readonly StatsCost[];
}

export interface StatsCost {
  readonly currency: string;
  readonly amount: number;
  readonly estimated: boolean;
}

export interface NotSharedCharge {
  readonly backend: string;
  readonly label: string;
  readonly currency: string;
  readonly amount: number;
}

export interface NotSharedGroup {
  readonly key: string;
  readonly label: string;
  readonly cost: readonly StatsCost[];
}

export interface NotSharedPeriod {
  readonly start: string;
  readonly end: string;
  readonly cost: readonly StatsCost[];
  readonly groups: readonly NotSharedGroup[];
}

export interface CostEstimate {
  readonly backend: string;
  readonly label: string;
  readonly words: string;
}

export interface StatsGroupRow {
  readonly key: string | null;
  readonly label: string;
  readonly totals: StatsTotals;
}

export interface StatsPeriod {
  readonly start: string;
  readonly end: string;
  readonly totals: StatsTotals;
  readonly groups?: readonly StatsGroupRow[];
}

export interface HolderStats {
  readonly holder: Holder;
  readonly totals: StatsTotals;
  readonly allTime: StatsTotals;
  readonly periods: readonly StatsPeriod[];
  readonly groups?: readonly StatsGroupRow[];
}

export interface StatsReport {
  readonly from: string;
  readonly to: string;
  readonly by: PeriodUnit;
  readonly group: StatsGroup | null;
  readonly timeZone: string;
  readonly filters: StatsFilters;
  readonly filterLabels: StatsFilters;
  readonly history: { readonly startsAt: string | null; readonly completeFrom: string | null; readonly livesFrom: string | null };
  readonly holders: readonly HolderStats[];
  readonly peakAcrossHolders: readonly { readonly start: string; readonly end: string; readonly peak: number | null }[];
  readonly notShared: readonly NotSharedCharge[];
  readonly notSharedPeriods?: readonly NotSharedPeriod[];
  readonly costEstimates: readonly CostEstimate[];
}

export interface StatsLabels {
  readonly os?: (os: string) => string;
  readonly kind?: (kind: string) => string;
  readonly backend?: (backend: string) => string;
  readonly project?: (project: string) => string;
  readonly thread?: (thread: string) => string;
  readonly size?: (size: FactSize) => string;
}

interface Span {
  readonly start: number;
  readonly end: number;
}

interface Tally {
  made: number;
  from: Record<BoxOrigin, number>;
  failed: { acquires: number; starts: number; releases: number };
  transfers: Record<TransferWay, number>;
  boxMs: number;
  backfilledMs: number;
  readyMs: Partial<Record<BoxOrigin, number[]>>;
  readyBins: Partial<Record<BoxOrigin, number[]>>;
  peakKnown: boolean;
  monthPeak: number;
  stretches: Span[];
  cost: CostTally;
}

function newTally(): Tally {
  return {
    made: 0,
    from: Object.fromEntries(BOX_ORIGINS.map((origin) => [origin, 0])) as Record<BoxOrigin, number>,
    failed: { acquires: 0, starts: 0, releases: 0 },
    transfers: noTransfers(),
    boxMs: 0,
    backfilledMs: 0,
    readyMs: {},
    readyBins: {},
    peakKnown: true,
    monthPeak: 0,
    stretches: [],
    cost: newCostTally(),
  };
}

const HOUR_MS = 60 * 60_000;
const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;

function nearestRank(sorted: readonly number[], share: number): number {
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]!;
}

function binSeconds(index: number): number {
  const upper = READY_BIN_SECONDS[index]!;
  return Number.isFinite(upper) ? upper : READY_BIN_SECONDS[index - 1]!;
}

function fromBins(bins: readonly number[], share: number): number {
  const total = bins.reduce((sum, count) => sum + count, 0);
  let seen = 0;
  for (let index = 0; index < bins.length; index++) {
    seen += bins[index]!;
    if (seen >= Math.ceil(share * total)) return binSeconds(index);
  }
  return binSeconds(bins.length - 1);
}

export function readyFigures(values: readonly number[], bins: readonly number[] | undefined): ReadyFigures {
  const binned = bins?.reduce((sum, count) => sum + count, 0) ?? 0;
  if (!binned) {
    if (!values.length) return { count: 0, medianSeconds: null, p90Seconds: null };
    const sorted = [...values].sort((a, b) => a - b);
    return { count: values.length, medianSeconds: round(nearestRank(sorted, 0.5) / 1000, 3), p90Seconds: round(nearestRank(sorted, 0.9) / 1000, 3) };
  }
  const all = [...bins!];
  for (const value of values) all[readyBin(value)]!++;
  return { count: binned + values.length, medianSeconds: fromBins(all, 0.5), p90Seconds: fromBins(all, 0.9) };
}

function totalsOf(tally: Tally): StatsTotals {
  const ready: Partial<Record<BoxOrigin, ReadyFigures>> = {};
  for (const origin of BOX_ORIGINS) {
    const values = tally.readyMs[origin] ?? [];
    const bins = tally.readyBins[origin];
    if (values.length || bins?.some(Boolean)) ready[origin] = readyFigures(values, bins);
  }
  return {
    made: tally.made,
    from: tally.from,
    failed: tally.failed,
    transfers: tally.transfers,
    boxHours: round(tally.boxMs / HOUR_MS, 2),
    backfilledHours: round(tally.backfilledMs / HOUR_MS, 2),
    unpricedHours: round(tally.cost.unpricedMs / HOUR_MS, 2),
    notBilledHours: round(tally.cost.notBilledMs / HOUR_MS, 2),
    peak: tally.peakKnown ? Math.max(tally.monthPeak, mostAtOnce(tally.stretches)) : null,
    ready,
    cost: moneyList(tally.cost.money),
  };
}

interface Items {
  readonly entries: { readonly entry: MadeEntry; readonly keyed: Keyed }[];
  readonly spans: { readonly span: BoxSpan; readonly keyed: Keyed; readonly end: number }[];
  readonly failures: { readonly failure: BoxFailure; readonly keyed: Keyed }[];
  readonly transfers: { readonly transfer: BoxTransfer; readonly keyed: Keyed }[];
}

interface Window {
  readonly key: string;
  readonly lastKey: string;
  readonly start: number;
  readonly end: number;
}

const later = (one: CivilDate, other: CivilDate) => (dayKey(one) >= dayKey(other) ? one : other);
const earlier = (one: CivilDate, other: CivilDate) => (dayKey(one) <= dayKey(other) ? one : other);

function windowsOf(from: CivilDate, to: CivilDate, by: PeriodUnit, timeZone: string): Window[] {
  const windows: Window[] = [];
  for (let at = periodOf(from, by); dayKey(at) <= dayKey(to); at = nextPeriod(at, by)) {
    const first = later(at, from);
    const last = earlier(addDays(nextPeriod(at, by), -1), to);
    windows.push({ key: dayKey(first), lastKey: dayKey(last), start: startOfCivil(first, timeZone), end: startOfCivil(addDays(last, 1), timeZone) });
  }
  return windows;
}

function monthWithin(month: string, window: Pick<Window, "key" | "lastKey">): boolean {
  const first = parseMonthKey(month);
  return dayKey(first) >= window.key && dayKey(addDays(nextPeriod(first, "month"), -1)) <= window.lastKey;
}

interface Keyed {
  readonly os: string | null;
  readonly kind: string | null;
  readonly backend: string | null;
  readonly size: BoxLife["size"];
  readonly project: string | null;
  readonly thread: string | null;
  readonly model: string | null;
}

function groupKey(keyed: Keyed, group: StatsGroup): string | null {
  return group === "size" ? sizeKey(keyed.size) || null : keyed[group];
}

function matches(keyed: Keyed, filters: StatsFilters): boolean {
  return (filters.backend === undefined || keyed.backend === filters.backend) && (filters.os === undefined || keyed.os === filters.os) && (filters.project === undefined || keyed.project === filters.project);
}

function labelOf(group: StatsGroup, key: string | null, keyed: Keyed | null, labels: StatsLabels): string {
  if (key === null) return NOT_KNOWN;
  switch (group) {
    case "size":
      return keyed?.size && labels.size ? labels.size(keyed.size) : key;
    case "model":
      return key;
    default:
      return labels[group]?.(key) ?? key;
  }
}

function entryKeyed(life: BoxLife, entry: MadeEntry): Keyed {
  return { os: life.os, kind: life.kind, backend: life.backend, size: life.size, project: entry.project, thread: entry.thread, model: entry.model };
}

function heldKeyed(life: BoxLife, held: { readonly holder: Holder; readonly project: string | null; readonly thread: string }): Keyed {
  return { os: life.os, kind: life.kind, backend: life.backend, size: life.size, project: held.project, thread: held.thread, model: held.holder === "spares" ? null : life.model };
}

function monthKeyed(row: MonthRow): Keyed {
  return { os: row.os, kind: row.kind, backend: row.backend, size: row.size, project: row.project, thread: null, model: null };
}

export function heavierFirst(a: StatsGroupRow, b: StatsGroupRow): number {
  return b.totals.boxHours - a.totals.boxHours || b.totals.made - a.totals.made || a.label.localeCompare(b.label);
}

function filterLabels(filters: StatsFilters, labels: StatsLabels): StatsFilters {
  const label = (field: keyof StatsFilters) => {
    const value = filters[field];
    return value === undefined ? {} : { [field]: labels[field]?.(value) ?? value };
  };
  return { ...label("backend"), ...label("os"), ...label("project") };
}

function addEntry(tally: Tally, entry: MadeEntry): void {
  tally.made++;
  if (entry.from) tally.from[entry.from]++;
  if (entry.from && entry.readyMs !== null) (tally.readyMs[entry.from] ??= []).push(entry.readyMs);
}

function addSpan(tally: Tally, span: BoxSpan, spanEnd: number, backend: string | null, shares: DayShares, start: number, end: number): void {
  if (end <= start) return;
  if (billedWhile(span)) addPricedPiece(tally.cost, span, spanEnd, start, end);
  if (!span.running) return;
  shares.addShare(tally.cost, backend, start, end);
  tally.boxMs += end - start;
  if (span.backfilled) tally.backfilledMs += end - start;
  tally.stretches.push({ start, end });
}

function addMonth(tally: Tally, row: MonthRow, peaksKept: boolean, peak: number | undefined): void {
  tally.made += row.made;
  for (const origin of BOX_ORIGINS) tally.from[origin] += row.from[origin];
  tally.failed.acquires += row.failed.acquires;
  tally.failed.starts += row.failed.starts;
  tally.failed.releases += row.failed.releases;
  for (const way of TRANSFER_WAYS) tally.transfers[way] += row.transfers[way];
  tally.boxMs += row.boxMs;
  tally.backfilledMs += row.backfilledMs;
  addCost(tally.cost, { money: row.cost, unpricedMs: row.unpricedMs, notBilledMs: row.notBilledMs });
  for (const [origin, bins] of Object.entries(row.ready) as [BoxOrigin, number[]][]) {
    const into = (tally.readyBins[origin] ??= emptyBins());
    bins.forEach((count, index) => (into[index]! += count));
  }
  if (!peaksKept) tally.peakKnown = false;
  else tally.monthPeak = Math.max(tally.monthPeak, peak ?? 0);
}

function earliest(data: StatsData): number | null {
  const times = [
    ...data.lives.map((life) => life.madeAt ?? life.claimedAt ?? life.readyAt ?? life.endedAt ?? life.seenAt),
    ...data.spans.map((span) => span.start),
  ];
  const fromLives = times.length ? Math.min(...times) : null;
  const firstMonth = data.months[0];
  const fromMonths = firstMonth ? startOfCivil(parseMonthKey(firstMonth.month), firstMonth.timeZone) : null;
  return fromLives === null ? fromMonths : fromMonths === null ? fromLives : Math.min(fromLives, fromMonths);
}

export function statsReport(data: StatsData, query: StatsQuery, now: number, timeZone: string, labels: StatsLabels = {}): StatsReport {
  const startsAt = earliest(data);
  const from = query.from === "all" ? (startsAt === null ? query.to : civilOf(startsAt, timeZone)) : query.from;
  const livesFrom = data.livesFrom ?? null;
  const windows = windowsOf(from, query.to, query.by, timeZone).filter((window) => !FINE_UNITS.has(query.by) || livesFrom === null || window.end > livesFrom);
  const filtered = query.filters.backend !== undefined || query.filters.os !== undefined || query.filters.project !== undefined;
  const lifeOf = new Map(data.lives.map((life) => [life.box, life]));
  const entries = data.lives.flatMap((life) => madeEntries(life).filter((entry) => entry.at >= (life.foldedTo ?? -Infinity)).map((entry) => ({ entry, keyed: entryKeyed(life, entry) }))).filter(({ keyed }) => matches(keyed, query.filters));
  const spans = data.spans
    .flatMap((span) => {
      const life = lifeOf.get(span.box);
      return life ? [{ span, keyed: heldKeyed(life, span), end: span.end ?? now }] : [];
    })
    .filter(({ keyed }) => matches(keyed, query.filters));
  const failures = failuresOf(data.lives, data.failures)
    .flatMap((failure) => {
      const life = lifeOf.get(failure.box);
      return life ? [{ failure, keyed: heldKeyed(life, failure) }] : [];
    })
    .filter(({ keyed }) => matches(keyed, query.filters));
  const transfers = data.transfers
    .flatMap((transfer) => {
      const life = lifeOf.get(transfer.box);
      return life && transfer.at >= (life.foldedTo ?? -Infinity) ? [{ transfer, keyed: heldKeyed(life, transfer) }] : [];
    })
    .filter(({ keyed }) => matches(keyed, query.filters));
  const shares = new DayShares(
    data.charges,
    data.spans.map((span) => ({ backend: lifeOf.get(span.box)?.backend ?? null, start: span.start, end: span.end ?? now, running: span.running })),
  );
  const all: Items = { entries, spans, failures, transfers };
  const inWindow: Items[] = windows.map(() => ({ entries: [], spans: [], failures: [], transfers: [] }));
  const windowAt = (at: number): number => {
    let low = 0;
    let high = windows.length - 1;
    let found = -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (windows[middle]!.start <= at) {
        found = middle;
        low = middle + 1;
      } else high = middle - 1;
    }
    return found >= 0 && at < windows[found]!.end ? found : -1;
  };
  for (const item of entries) {
    const index = windowAt(item.entry.at);
    if (index >= 0) inWindow[index]!.entries.push(item);
  }
  for (const item of failures) {
    const index = windowAt(item.failure.at);
    if (index >= 0) inWindow[index]!.failures.push(item);
  }
  for (const item of transfers) {
    const index = windowAt(item.transfer.at);
    if (index >= 0) inWindow[index]!.transfers.push(item);
  }
  for (const item of spans) {
    for (let index = Math.max(0, windowAt(item.span.start)); index < windows.length && windows[index]!.start < Math.min(item.end, now); index++) {
      if (windows[index]!.end > item.span.start) inWindow[index]!.spans.push(item);
    }
  }
  const peakOf = new Map(data.peaks.map((peak) => [`${peak.month}|${peak.holder}`, peak.peak]));
  const peaksKept = !filtered;

  const tallyFor = (items: Items, holder: Holder | null, start: number, end: number, monthsIn: (month: string) => boolean, group: string | null | undefined, monthPeaks = peaksKept && group === undefined): Tally => {
    const tally = newTally();
    const inGroup = (keyed: Keyed) => group === undefined || groupKey(keyed, query.group!) === group;
    for (const { entry, keyed } of items.entries) {
      if ((holder === null || entry.holder === holder) && entry.at >= start && entry.at < end && inGroup(keyed)) addEntry(tally, entry);
    }
    for (const { span, keyed, end: spanEnd } of items.spans) {
      if ((holder === null || span.holder === holder) && inGroup(keyed)) addSpan(tally, span, spanEnd, keyed.backend, shares, Math.max(span.start, start), Math.min(spanEnd, end, now));
    }
    for (const { failure, keyed } of items.failures) {
      if ((holder === null || failure.holder === holder) && failure.at >= start && failure.at < end && inGroup(keyed)) tally.failed[FAILED_COUNT[failure.kind]]++;
    }
    for (const { transfer, keyed } of items.transfers) {
      if ((holder === null || transfer.holder === holder) && transfer.at >= start && transfer.at < end && inGroup(keyed)) tally.transfers[transfer.way]++;
    }
    const months = data.months.filter((row) => monthsIn(row.month) && (holder === null || row.holder === holder) && matches(monthKeyed(row), query.filters));
    const groupedMonths = group === undefined ? months : ONLY_IN_LIVES.has(query.group!) ? (group === null ? months : []) : months.filter((row) => groupKey(monthKeyed(row), query.group!) === group);
    for (const row of groupedMonths) addMonth(tally, row, monthPeaks, undefined);
    const touched = new Set(data.months.filter((row) => monthsIn(row.month)).map((row) => row.month));
    for (const month of touched) {
      if (!monthPeaks) tally.peakKnown = false;
      else tally.monthPeak = Math.max(tally.monthPeak, peakOf.get(`${month}|${holder ?? "all"}`) ?? 0);
    }
    return tally;
  };

  const groupsOf = (items: Items, holder: Holder, window: Window, monthsIn: (month: string) => boolean): StatsGroupRow[] => {
    const group = query.group!;
    const keys = new Map<string | null, Keyed>();
    for (const { entry, keyed } of items.entries) if (entry.holder === holder) keys.set(groupKey(keyed, group), keyed);
    for (const { span, keyed } of items.spans) if (span.holder === holder) keys.set(groupKey(keyed, group), keyed);
    for (const { failure, keyed } of items.failures) if (failure.holder === holder) keys.set(groupKey(keyed, group), keyed);
    for (const { transfer, keyed } of items.transfers) if (transfer.holder === holder) keys.set(groupKey(keyed, group), keyed);
    for (const row of data.months) if (row.holder === holder && monthsIn(row.month) && matches(monthKeyed(row), query.filters)) keys.set(ONLY_IN_LIVES.has(group) ? null : groupKey(monthKeyed(row), group), monthKeyed(row));
    return [...keys]
      .map(([key, keyed]) => ({ key, label: labelOf(group, key, keyed, labels), totals: totalsOf(tallyFor(items, holder, window.start, window.end, monthsIn, key)) }))
      .sort(heavierFirst);
  };

  const range = windows.length ? { start: windows[0]!.start, end: windows.at(-1)!.end } : { start: 0, end: 0 };
  const monthsInRange = (month: string) => windows.some((window) => monthWithin(month, window));
  const inRange: Items = {
    entries: entries.filter(({ entry }) => entry.at >= range.start && entry.at < range.end),
    spans: spans.filter(({ span, end }) => span.start < Math.min(range.end, now) && end > range.start),
    failures: failures.filter(({ failure }) => failure.at >= range.start && failure.at < range.end),
    transfers: transfers.filter(({ transfer }) => transfer.at >= range.start && transfer.at < range.end),
  };
  const holders: HolderStats[] = HOLDERS.map((holder) => {
    const periods = windows.map((window, index) => {
      const monthsIn = (month: string) => monthWithin(month, window);
      const totals = totalsOf(tallyFor(inWindow[index]!, holder, window.start, window.end, monthsIn, undefined));
      return query.group ? { start: window.key, end: window.lastKey, totals, groups: groupsOf(inWindow[index]!, holder, window, monthsIn) } : { start: window.key, end: window.lastKey, totals };
    });
    const totals = totalsOf(tallyFor(all, holder, range.start, range.end, monthsInRange, undefined));
    const allTime = totalsOf(tallyFor(all, holder, -Infinity, Infinity, () => true, undefined));
    if (!query.group) return { holder, totals, allTime, periods };
    const wholeRange: Window = { key: windows[0]?.key ?? dayKey(from), lastKey: windows.at(-1)?.lastKey ?? dayKey(query.to), start: range.start, end: range.end };
    return { holder, totals, allTime, periods, groups: groupsOf(inRange, holder, wholeRange, monthsInRange) };
  });
  const notSharedPeriods = query.group === "backend" ? windows.map((window) => notSharedPeriod(window, notSharedIn(data, shares, query.filters, window, (month) => monthWithin(month, window), labels))) : null;
  const peakAcrossHolders = windows.map((window, index) => ({ start: window.key, end: window.lastKey, peak: totalsOf(tallyFor(inWindow[index]!, null, window.start, window.end, (month) => monthWithin(month, window), undefined)).peak }));
  return {
    from: windows[0]?.key ?? dayKey(from),
    to: dayKey(query.to),
    by: query.by,
    group: query.group,
    timeZone,
    filters: query.filters,
    filterLabels: filterLabels(query.filters, labels),
    history: {
      startsAt: startsAt === null ? null : new Date(startsAt).toISOString(),
      completeFrom: data.backfilledAt === null ? null : new Date(data.backfilledAt).toISOString(),
      livesFrom: livesFrom !== null ? dayKey(civilOf(livesFrom, timeZone)) : startsAt !== null ? dayKey(civilOf(startsAt, timeZone)) : null,
    },
    holders,
    peakAcrossHolders,
    notShared: notSharedIn(data, shares, query.filters, range, monthsInRange, labels),
    ...(notSharedPeriods ? { notSharedPeriods } : {}),
    costEstimates: [],
  };
}

function notSharedIn(data: StatsData, shares: DayShares, filters: StatsFilters, range: { readonly start: number; readonly end: number }, monthsIn: (month: string) => boolean, labels: StatsLabels): NotSharedCharge[] {
  if (filters.os !== undefined || filters.project !== undefined) return [];
  const sums = new Map<string, Record<string, number>>();
  const add = (backend: string, currency: string, amount: number) => {
    if (filters.backend !== undefined && filters.backend !== backend) return;
    const money = sums.get(backend) ?? {};
    addMoney(money, currency, amount);
    sums.set(backend, money);
  };
  for (const charge of shares.notShared) if (charge.start >= range.start && charge.start < range.end) add(charge.backend, charge.currency, charge.amount);
  for (const charge of data.monthCharges) if (monthsIn(charge.month)) add(charge.backend, charge.currency, charge.amount);
  return [...sums]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([backend, money]) => moneyList(money).map(({ currency, amount }) => ({ backend, label: labels.backend?.(backend) ?? backend, currency, amount })));
}

function notSharedPeriod(window: Window, charges: readonly NotSharedCharge[]): NotSharedPeriod {
  const total: Record<string, number> = {};
  const byBackend = new Map<string, { label: string; money: Record<string, number> }>();
  for (const charge of charges) {
    addMoney(total, charge.currency, charge.amount);
    const backend = byBackend.get(charge.backend) ?? { label: charge.label, money: {} };
    addMoney(backend.money, charge.currency, charge.amount);
    byBackend.set(charge.backend, backend);
  }
  const groups = [...byBackend].map(([key, { label, money }]) => ({ key, label, cost: moneyList(money) })).sort((a, b) => a.label.localeCompare(b.label));
  return { start: window.key, end: window.lastKey, cost: moneyList(total), groups };
}
