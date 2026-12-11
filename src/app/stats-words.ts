import type { Holder } from "../core/box-stats.ts";
import { notKnownWords, transferParts, transferredCount } from "../core/stats-figures.ts";
import type { StatsFilters, StatsGroup, StatsPeriod, StatsTotals } from "../core/stats-report.ts";
import type { StatsAnswer } from "../plugin/stats.ts";

export const SPANS = ["day", "month", "year"] as const;

export type StatsSpan = (typeof SPANS)[number];

export const SPAN_LABELS: Readonly<Record<StatsSpan, string>> = { day: "Day", month: "Month", year: "Year" };

export const SPAN_WORDS: Readonly<Record<StatsSpan, string>> = { day: "the last 30 days", month: "the last 12 months", year: "every year since history starts" };

export const HOLDER_ORDER: readonly Holder[] = ["threads", "machines", "spares"];

export const HOLDER_LABELS: Readonly<Record<Holder, string>> = { threads: "Thread boxes", machines: "Your machines", spares: "Spares" };

interface HolderNone {
  readonly inDates: string;
  readonly sinceHistory: string;
}

const HOLDER_NONE: Readonly<Record<Holder, HolderNone>> = {
  threads: { inDates: "no thread had a box", sinceHistory: "no thread has had a box" },
  machines: { inDates: "none of your machines ran", sinceHistory: "none of your machines has run" },
  spares: { inDates: "no spare was made or ran", sinceHistory: "no spare has been made or run" },
};

const EMPTY_WHEN: Readonly<Record<StatsSpan, string>> = { day: "in the last 30 days", month: "in the last 12 months", year: "since history began" };

function sentence(words: string): string {
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
}

export function emptyWords(holder: Holder, span: StatsSpan, filtered: boolean): string {
  const none = HOLDER_NONE[holder];
  const said = `${span === "year" ? none.sinceHistory : none.inDates} ${EMPTY_WHEN[span]}`;
  return sentence(filtered ? `with these filters, ${said}` : said);
}

export const MEASURES = ["made", "hours"] as const;

export type StatsMeasure = (typeof MEASURES)[number];

export const MEASURE_LABELS: Readonly<Record<StatsMeasure, string>> = { made: "Boxes made", hours: "Box hours" };

export const TABLE_GROUPS: readonly StatsGroup[] = ["os", "kind", "backend", "project", "size", "thread", "model"];

export const TABLE_GROUP_LABELS: Readonly<Record<StatsGroup, string>> = { os: "OS", kind: "Kind", backend: "Backend", project: "Project", size: "Size", thread: "Thread", model: "Model" };

export const TABLE_GROUP_HEADINGS: Readonly<Record<StatsGroup, string>> = { os: "By OS", kind: "By kind", backend: "By backend", project: "By project", size: "By size", thread: "By thread", model: "By model" };

export const CHART_GROUP: StatsGroup = "os";

const MONTHS_SHOWN = 12;

export interface StatsAsk {
  readonly by: StatsSpan;
  readonly since?: string;
  readonly group: StatsGroup;
  readonly backend?: string;
  readonly os?: string;
  readonly project?: string;
}

function dayKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function firstOfMonthsBack(today: string, months: number): string {
  const [year, month] = today.split("-").map(Number) as [number, number];
  const index = year * 12 + (month - 1) - months;
  return dayKey(Math.floor(index / 12), (index % 12) + 1, 1);
}

export function localToday(at: number): string {
  const date = new Date(at);
  return dayKey(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

export function sinceFor(span: StatsSpan, today: string): string | undefined {
  if (span === "year") return "all";
  if (span === "month") return firstOfMonthsBack(today, MONTHS_SHOWN - 1);
  return undefined;
}

export function askFor(span: StatsSpan, today: string, filters: StatsFilters, group: StatsGroup): StatsAsk {
  const since = sinceFor(span, today);
  return { by: span, group, ...(since !== undefined ? { since } : {}), ...filters };
}

export function askedAgain(ask: StatsAsk, answer: Pick<StatsAnswer, "to">): StatsAsk | null {
  const since = sinceFor(ask.by, answer.to);
  return since === ask.since ? null : { ...ask, ...(since !== undefined ? { since } : {}) };
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

interface Day {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function dayOf(key: string): Day {
  const [year, month, day] = key.split("-").map(Number) as [number, number, number];
  return { year, month, day };
}

function lastDayOf(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function longDay(key: string): string {
  const { year, month, day } = dayOf(key);
  return `${day} ${MONTH_NAMES[month - 1]} ${year}`;
}

function wholeMonth(first: Day, last: Day): boolean {
  return first.day === 1 && first.year === last.year && first.month === last.month && last.day === lastDayOf(last.year, last.month);
}

function wholeYear(first: Day, last: Day): boolean {
  return first.year === last.year && first.month === 1 && first.day === 1 && last.month === 12 && last.day === 31;
}

export function periodWords(period: Pick<StatsPeriod, "start" | "end">): string {
  const first = dayOf(period.start);
  const last = dayOf(period.end);
  if (period.start === period.end) return longDay(period.start);
  if (wholeYear(first, last)) return String(first.year);
  if (wholeMonth(first, last)) return `${MONTH_NAMES[first.month - 1]} ${first.year}`;
  if (first.year !== last.year) return `${longDay(period.start)} to ${longDay(period.end)}`;
  if (first.month !== last.month) return `${first.day} ${MONTH_NAMES[first.month - 1]} to ${longDay(period.end)}`;
  return `${first.day} to ${longDay(period.end)}`;
}

export function periodTick(period: Pick<StatsPeriod, "start">, span: StatsSpan): string {
  const first = dayOf(period.start);
  if (span === "year") return String(first.year);
  if (span === "month") return `${MONTH_NAMES[first.month - 1]!.slice(0, 3)} ${String(first.year).slice(2)}`;
  return `${first.day} ${MONTH_NAMES[first.month - 1]!.slice(0, 3)}`;
}

export function countWords(count: number): string {
  return count.toLocaleString("en-GB");
}

export function hoursWords(hours: number): string {
  return hours.toLocaleString("en-GB", { maximumFractionDigits: 1 });
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${countWords(count)} ${count === 1 ? one : many}`;
}

export function secondsWords(seconds: number): string {
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
  if (seconds < 120) return `${seconds.toLocaleString("en-GB", { maximumFractionDigits: 1 })} s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toLocaleString("en-GB", { maximumFractionDigits: 1 })} h`;
}

export function failedCount(totals: StatsTotals): number {
  return totals.failed.acquires + totals.failed.starts + totals.failed.releases;
}

export function failedWords(totals: StatsTotals): string {
  const parts = [
    totals.failed.acquires ? plural(totals.failed.acquires, "acquire") : null,
    totals.failed.starts ? plural(totals.failed.starts, "start") : null,
    totals.failed.releases ? plural(totals.failed.releases, "release") : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "Nothing failed";
}

export function transfersWords(totals: StatsTotals): string {
  const parts = transferParts(totals.transfers);
  return parts.length ? parts.join(", ") : "None handed on";
}

export function transfersCount(totals: StatsTotals): number {
  return transferredCount(totals.transfers);
}

const ORIGIN_WORDS = { cold: "new", spare: "from a spare", warm: "from a warm pool", fork: "forked" } as const;

export function originWords(totals: StatsTotals): string | null {
  const parts = (Object.entries(totals.from) as [keyof typeof ORIGIN_WORDS, number][]).filter(([, count]) => count > 0).map(([origin, count]) => `${countWords(count)} ${ORIGIN_WORDS[origin]}`);
  return parts.length ? parts.join(", ") : null;
}

export interface ReadyShown {
  readonly value: string;
  readonly foot: string;
}

export function readyShown(totals: StatsTotals): ReadyShown {
  const cold = totals.ready.cold?.medianSeconds ?? null;
  const spare = totals.ready.spare?.medianSeconds ?? null;
  if (cold !== null) return { value: secondsWords(cold), foot: spare !== null ? `New boxes. ${secondsWords(spare)} from a spare` : "New boxes" };
  if (spare !== null) return { value: secondsWords(spare), foot: "From a spare" };
  return { value: "None", foot: "No box was ready in these dates" };
}

export function readyCell(totals: StatsTotals): string {
  const cold = totals.ready.cold?.medianSeconds ?? null;
  const spare = totals.ready.spare?.medianSeconds ?? null;
  if (cold === null && spare === null) return "-";
  if (spare === null) return secondsWords(cold!);
  if (cold === null) return `${secondsWords(spare)} from a spare`;
  return `${secondsWords(cold)}, ${secondsWords(spare)} from a spare`;
}

export function peakWords(peak: number | null): string {
  return peak === null ? "Not kept" : countWords(peak);
}

export function costWords(cost: StatsTotals["cost"]): string | null {
  if (!cost.length) return null;
  return cost.map((each) => new Intl.NumberFormat("en-GB", { style: "currency", currency: each.currency }).format(each.amount)).join(", ");
}

export function quiet(totals: StatsTotals): boolean {
  return totals.made === 0 && failedCount(totals) === 0 && transfersCount(totals) === 0 && totals.boxHours === 0 && !totals.peak;
}

export function measureOf(totals: StatsTotals, measure: StatsMeasure): number {
  return measure === "made" ? totals.made : totals.boxHours;
}

const NICE_STEPS = [1, 2, 2.5, 5, 10];

export function niceCeiling(most: number): number {
  if (most <= 0) return 1;
  const scale = 10 ** Math.floor(Math.log10(most));
  const step = NICE_STEPS.find((each) => each * scale >= most) ?? 10;
  return step * scale;
}

export interface ChartAxis {
  readonly ceiling: number;
  readonly ticks: readonly [top: string, middle: string, bottom: string];
}

const MINUTES_PER_HOUR = 60;

const LEAST_HALF_HOUR_SHOWN_IN_HOURS = 0.5;

function axisOver(half: number, perUnit: number, unitWords: (value: number) => string): ChartAxis {
  return { ceiling: (half * 2) / perUnit, ticks: [unitWords(half * 2), unitWords(half), unitWords(0)] };
}

export function chartAxis(most: number, measure: StatsMeasure): ChartAxis {
  if (measure === "made") return axisOver(Math.ceil(niceCeiling(most / 2)), 1, countWords);
  const halfHours = niceCeiling(most / 2);
  if (halfHours >= LEAST_HALF_HOUR_SHOWN_IN_HOURS) return axisOver(halfHours, 1, (hours) => `${hoursWords(hours)} h`);
  return axisOver(Math.ceil(niceCeiling((most * MINUTES_PER_HOUR) / 2)), MINUTES_PER_HOUR, (minutes) => `${countWords(minutes)} min`);
}

export function measureWords(value: number, measure: StatsMeasure): string {
  return measure === "made" ? plural(value, "box", "boxes") : `${hoursWords(value)} ${value === 1 ? "hour" : "hours"}`;
}

function dayKeyIn(at: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(at));
  const part = (type: string) => parts.find((each) => each.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function historyWords(answer: Pick<StatsAnswer, "history" | "timeZone">): string[] {
  const { startsAt, completeFrom, livesFrom } = answer.history;
  if (startsAt === null) return [];
  const starts = dayKeyIn(startsAt, answer.timeZone);
  const lines = [`History starts on ${longDay(starts)}.`];
  if (completeFrom !== null) lines.push(`Counts are complete from ${longDay(dayKeyIn(completeFrom, answer.timeZone))}. Boxes released before then are not counted.`);
  if (livesFrom !== null && livesFrom > starts) lines.push(`Before ${longDay(livesFrom)}, stats are kept by month only.`);
  lines.push(`Acquires refused before a box was made are not counted. Days are in ${answer.timeZone}.`);
  return lines;
}

export function notKnownMeaning(answer: Pick<StatsAnswer, "history" | "timeZone">, group: StatsGroup): string | null {
  const { completeFrom } = answer.history;
  return notKnownWords(group, completeFrom === null ? null : longDay(dayKeyIn(completeFrom, answer.timeZone)));
}

export const NOT_SHARED_TITLE = "Charges not shared to any box";

export const NOT_SHARED_WORDS = "Charges no box carries, such as an image build. They belong to no holder, so the rows above do not count them. A backend's cost in the table and its line here make up its estimated bill.";

export const COST_LEFT_OUT = "Cost is an estimate before VAT, in each backend's own currency. It leaves out plan allowances and snapshot storage.";

export function anyCost(answer: Pick<StatsAnswer, "holders">): boolean {
  return answer.holders.some((holder) => holder.totals.cost.length > 0);
}
