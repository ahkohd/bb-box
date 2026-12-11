import { KIND_INFO } from "../backends/kinds.ts";
import type { BoxOrigin } from "../core/box-log.ts";
import type { Holder } from "../core/box-stats.ts";
import { addDays, civilOf, dayKey, longDay, parseDayKey, type CivilDate, type PeriodUnit } from "../core/calendar.ts";
import { formatMiB } from "../core/sizes.ts";
import { HOLDERS, statsReport, STATS_GROUPS, STATS_UNITS, type StatsFilters, type StatsGroup, type StatsLabels, type StatsQuery, type StatsReport, type StatsTotals } from "../core/stats-report.ts";
import type { BoxLogStore } from "./box-log-store.ts";
import type { ProjectChoice } from "./config-edits.ts";

export const DEFAULT_DAYS = 30;

export interface StatsOptions {
  readonly since?: string;
  readonly until?: string;
  readonly by?: string;
  readonly group?: string;
  readonly backend?: string;
  readonly os?: string;
  readonly project?: string;
}

export class StatsRefusal extends Error {
  readonly hint: string;

  constructor(message: string, hint: string) {
    super(message);
    this.hint = hint;
  }
}

export interface StatsSources {
  readonly boxLog: Pick<BoxLogStore, "statsData" | "timeZone">;
  readonly backends: () => readonly { readonly id: string; readonly label: string }[];
  readonly projects: () => Promise<readonly ProjectChoice[]>;
  readonly now?: () => number;
}

const OS_NAMES: Readonly<Record<string, string>> = { linux: "Linux", macos: "macOS", windows: "Windows", ios: "iOS", android: "Android" };

function dayOption(text: string, option: string): CivilDate {
  const day = parseDayKey(text);
  if (!day) throw new StatsRefusal(`${option} takes a date as YYYY-MM-DD, such as 2026-11-01.`, `${option} 2026-11-01`);
  return day;
}

function oneOf<T extends string>(text: string | undefined, values: readonly T[], option: string): T | undefined {
  if (text === undefined) return undefined;
  if ((values as readonly string[]).includes(text)) return text as T;
  throw new StatsRefusal(`${option} takes ${values.slice(0, -1).join(", ")} or ${values.at(-1)}.`, `${option} ${values[0]}`);
}

function sizeWords(size: { cores: number; memoryMiB: number; diskGiB: number | null; gpu: string }): string {
  const parts = [`${size.cores} ${size.cores === 1 ? "core" : "cores"}`, `${formatMiB(size.memoryMiB)} memory`];
  if (size.diskGiB !== null) parts.push(`${size.diskGiB} GiB disk`);
  if (size.gpu !== "none") parts.push(`GPU ${size.gpu}`);
  return parts.join(", ");
}

export async function boxStats(sources: StatsSources, options: StatsOptions): Promise<StatsReport> {
  const now = (sources.now ?? Date.now)();
  const timeZone = sources.boxLog.timeZone;
  const to = options.until !== undefined ? dayOption(options.until, "--until") : civilOf(now, timeZone);
  const from = options.since === "all" ? "all" : options.since !== undefined ? dayOption(options.since, "--since") : addDays(to, 1 - DEFAULT_DAYS);
  const by: PeriodUnit = oneOf(options.by, STATS_UNITS, "--by") ?? "day";
  const group: StatsGroup | null = oneOf(options.group, STATS_GROUPS, "--group") ?? null;
  const backends = sources.backends();
  const projects = options.project !== undefined || group === "project" ? await sources.projects().catch(() => []) : [];
  const backend = options.backend === undefined ? undefined : (backends.find((each) => each.id === options.backend || each.label.toLowerCase() === options.backend!.toLowerCase())?.id ?? options.backend);
  const project = options.project === undefined ? undefined : (projects.find((each) => each.id === options.project || each.name.toLowerCase() === options.project!.toLowerCase())?.id ?? options.project);
  const os = options.os?.toLowerCase();
  const filters: StatsFilters = { ...(backend !== undefined ? { backend } : {}), ...(os !== undefined ? { os } : {}), ...(project !== undefined ? { project } : {}) };
  const query: StatsQuery = { from, to, by, group, filters };
  const labels: StatsLabels = {
    os: (id) => OS_NAMES[id] ?? id,
    kind: (id) => KIND_INFO[id]?.label ?? id,
    backend: (id) => backends.find((each) => each.id === id)?.label ?? id,
    project: (id) => projects.find((each) => each.id === id)?.name ?? id,
    size: sizeWords,
  };
  return statsReport(sources.boxLog.statsData(), query, now, timeZone, labels);
}

const HOLDER_TITLES: Readonly<Record<Holder, string>> = { threads: "Thread boxes", machines: "Your machines", spares: "Spares" };
const PERIOD_WORDS: Readonly<Record<PeriodUnit, string>> = { day: "Day", week: "Week of", month: "Month", year: "Year" };
const GROUP_WORDS: Readonly<Record<StatsGroup, string>> = { os: "OS", kind: "kind", backend: "backend", project: "project", size: "size", thread: "thread", model: "model" };
const COLUMNS = ["Made", "Failed", "Box hours", "Most at once", "Median ready (cold, spare)", "Cost"];

function periodName(start: string, by: PeriodUnit): string {
  const day = parseDayKey(start)!;
  if (by === "year") return String(day.year);
  if (by === "month") return longDay(day).replace(/^1 /, "");
  return longDay(day);
}

function seconds(value: number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  if (value >= 120) return `${Math.round(value / 60)} min`;
  if (value < 1) return `${Math.round(value * 1000)} ms`;
  return `${value.toLocaleString("en-GB", { maximumFractionDigits: 1 })} s`;
}

function readyCell(ready: StatsTotals["ready"]): string {
  const cold = ready.cold?.medianSeconds;
  const spare = ready.spare?.medianSeconds;
  if (cold === undefined && spare === undefined) return "-";
  return `${seconds(cold)}, ${seconds(spare)}`;
}

function cells(name: string, totals: StatsTotals): string[] {
  const failed = totals.failed.acquires + totals.failed.starts + totals.failed.releases;
  return [name, totals.made.toLocaleString("en-GB"), failed.toLocaleString("en-GB"), totals.boxHours.toLocaleString("en-GB", { maximumFractionDigits: 1, minimumFractionDigits: 1 }), totals.peak === null ? "not kept" : String(totals.peak), readyCell(totals.ready), "-"];
}

function table(rows: readonly string[][]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join("  ").trimEnd());
}

function originsLine(totals: StatsTotals): string | null {
  const from = (Object.entries(totals.from) as [BoxOrigin, number][]).filter(([, count]) => count > 0);
  if (!from.length) return null;
  const words: Readonly<Record<BoxOrigin, string>> = { cold: "made new", spare: "from a spare", warm: "from a warm pool", fork: "forked" };
  return `Of the ${totals.made.toLocaleString("en-GB")} made: ${from.map(([origin, count]) => `${count.toLocaleString("en-GB")} ${words[origin]}`).join(", ")}.`;
}

export function statsText(report: StatsReport): string {
  const range = report.from === report.to ? longDay(parseDayKey(report.from)!) : `${longDay(parseDayKey(report.from)!)} to ${longDay(parseDayKey(report.to)!)}`;
  const filters = [report.filters.backend && `backend ${report.filters.backend}`, report.filters.os && `OS ${report.filters.os}`, report.filters.project && `project ${report.filters.project}`].filter(Boolean);
  const lines = [`Box stats from ${range}, by ${report.by}${report.group ? `, grouped by ${GROUP_WORDS[report.group]}` : ""}${filters.length ? `, for ${filters.join(", ")} only` : ""}. Days are in ${report.timeZone}.`];
  for (const holder of HOLDERS) {
    const stats = report.holders.find((each) => each.holder === holder)!;
    const rows = [[PERIOD_WORDS[report.by], ...COLUMNS]];
    for (const period of stats.periods) {
      rows.push(cells(periodName(period.start, report.by), period.totals));
      for (const group of period.groups ?? []) rows.push(cells(`  ${group.label}`, group.totals));
    }
    rows.push(cells("Total", stats.totals), cells("All time", stats.allTime));
    lines.push("", HOLDER_TITLES[holder], ...table(rows));
    const origins = originsLine(stats.totals);
    if (origins) lines.push(origins);
  }
  lines.push("", "Most running at once, across all three", ...table([[PERIOD_WORDS[report.by], "Most at once"], ...report.peakAcrossHolders.map((each) => [periodName(each.start, report.by), each.peak === null ? "not kept" : String(each.peak)])]));
  lines.push("", ...historyLines(report));
  return lines.join("\n");
}

function historyLines(report: StatsReport): string[] {
  const { startsAt, completeFrom, livesFrom } = report.history;
  if (startsAt === null) return ["There is no history yet: no box has been made since box stats began."];
  const lines = [`History starts on ${longDay(civilOf(Date.parse(startsAt), report.timeZone))}.`];
  if (completeFrom !== null) lines.push(`Counts are complete from ${longDay(civilOf(Date.parse(completeFrom), report.timeZone))}. Boxes released before then are not counted.`);
  const livesDay = livesFrom !== null ? parseDayKey(livesFrom) : null;
  if (livesDay && livesFrom! > dayKey(civilOf(Date.parse(startsAt), report.timeZone))) {
    lines.push(`Before ${longDay(livesDay)}, box stats are kept by month only: days, weeks, threads, models and most at once with a filter or group start then.`);
  }
  lines.push("Cost is not counted yet.");
  return lines;
}
