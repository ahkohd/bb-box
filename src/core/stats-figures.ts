import type { Holder } from "./box-stats.ts";
import type { StatsGroup, StatsReport } from "./stats-report.ts";
import type { PeriodUnit } from "./calendar.ts";

export const NOT_KNOWN = "Not known";

export const TRANSFER_WAYS = ["threadToThread", "threadToMachines", "machinesToThread"] as const;
export type TransferWay = (typeof TRANSFER_WAYS)[number];
export type TransferCounts = Readonly<Record<TransferWay, number>>;

const WAY_BETWEEN: Readonly<Partial<Record<`${Holder}>${Holder}`, TransferWay>>> = {
  "threads>threads": "threadToThread",
  "threads>machines": "threadToMachines",
  "machines>threads": "machinesToThread",
};

export function transferWay(from: { readonly holder: Holder; readonly thread: string }, to: { readonly holder: Holder; readonly thread: string }): TransferWay | null {
  return from.thread === to.thread ? null : (WAY_BETWEEN[`${from.holder}>${to.holder}`] ?? null);
}

const GIVERS: ReadonlySet<string> = new Set(Object.keys(WAY_BETWEEN).map((between) => between.split(">")[0]!));

export function givesTransfers(holder: Holder): boolean {
  return GIVERS.has(holder);
}

export function noTransfers(): Record<TransferWay, number> {
  return { threadToThread: 0, threadToMachines: 0, machinesToThread: 0 };
}

export function transferredCount(transfers: TransferCounts): number {
  return TRANSFER_WAYS.reduce((sum, way) => sum + transfers[way], 0);
}

const TRANSFER_WORDS: Readonly<Record<TransferWay, string>> = { threadToThread: "to another thread", threadToMachines: "to your machines", machinesToThread: "to a thread" };

export function transferParts(transfers: TransferCounts): string[] {
  return TRANSFER_WAYS.filter((way) => transfers[way] > 0).map((way) => `${transfers[way].toLocaleString("en-GB")} ${TRANSFER_WORDS[way]}`);
}

export const UNITS_KEPT_ONLY_WITH_LIVES: ReadonlySet<PeriodUnit> = new Set(["day", "week"]);

export interface DaysBeforeTheRange {
  readonly completeFrom: string | null;
  readonly monthsOnlyBefore: string | null;
}

export function daysBeforeTheRange(report: Pick<StatsReport, "from" | "by" | "history">, dayOf: (at: string) => string): DaysBeforeTheRange {
  const { startsAt, completeFrom, livesFrom } = report.history;
  if (startsAt === null) return { completeFrom: null, monthsOnlyBefore: null };
  const complete = completeFrom === null ? null : dayOf(completeFrom);
  const monthsOnly = livesFrom !== null && livesFrom > dayOf(startsAt) ? livesFrom : null;
  const startsOnOrBefore = (day: string | null) => (day !== null && report.from <= day ? day : null);
  const startsBefore = (day: string) => report.from < day;
  const daysAndWeeksCutAt = (day: string) => UNITS_KEPT_ONLY_WITH_LIVES.has(report.by) && report.from === day;
  const monthsOnlyBefore = monthsOnly !== null && (startsBefore(monthsOnly) || daysAndWeeksCutAt(monthsOnly)) ? monthsOnly : null;
  return { completeFrom: startsOnOrBefore(complete), monthsOnlyBefore };
}

export function completeFromWords(completeFrom: string): string {
  return `Counts are complete from ${completeFrom}. Before then, they count only the boxes the box log still held.`;
}

const RECORDED_FIELDS: Readonly<Partial<Record<StatsGroup, string>>> = { os: "OS", kind: "kind", backend: "backend", size: "size" };

const UNRECORDED_SINCE_COMPLETE: Readonly<Partial<Record<StatsGroup, string>>> = { size: "boxes whose record was rebuilt after it was lost" };

export function notKnownWords(group: StatsGroup, completeFrom: string | null): string | null {
  const field = RECORDED_FIELDS[group];
  if (!field) return null;
  if (completeFrom === null) return `"${NOT_KNOWN}" counts boxes whose ${field} was not recorded.`;
  const since = UNRECORDED_SINCE_COMPLETE[group];
  return since ? `"${NOT_KNOWN}" counts boxes whose ${field} was not recorded: boxes from before ${completeFrom}, and ${since}.` : `"${NOT_KNOWN}" counts boxes from before ${completeFrom} whose ${field} was not recorded.`;
}
