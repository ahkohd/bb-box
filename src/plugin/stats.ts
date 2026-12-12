import { KIND_INFO } from "../backends/kinds.ts";
import type { BoxOrigin } from "../core/box-log.ts";
import type { Holder, StatsData } from "../core/box-stats.ts";
import { OPERATOR, SPARES } from "../core/boxes.ts";
import { addDays, civilOf, dayKey, longDay, nextPeriod, parseDayKey, periodOf, type CivilDate, type PeriodUnit } from "../core/calendar.ts";
import { formatMiB } from "../core/sizes.ts";
import { heavierFirst, HOLDERS, statsReport, STATS_GROUPS, STATS_UNITS, type HolderStats, type StatsCost, type StatsFilters, type StatsGroup, type StatsGroupRow, type StatsLabels, type StatsPeriod, type StatsQuery, type StatsReport, type StatsTotals } from "../core/stats-report.ts";
import { completeFromWords, givesTransfers, notKnownWords, transferParts, transferredCount } from "../core/stats-figures.ts";
import { PRODUCT } from "../brand.ts";
import type { BoxLogStore } from "./box-log-store.ts";
import type { ProjectChoice } from "./config-edits.ts";
import type { BbBox } from "./setup.ts";
import { chosenThreadTitle, type BbThread } from "./thread-on-box.ts";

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

export interface StatsChoice {
  readonly id: string;
  readonly label: string;
}

export interface StatsChoices {
  readonly backends: readonly StatsChoice[];
  readonly systems: readonly StatsChoice[];
  readonly projects: readonly StatsChoice[];
}

export interface StatsAnswer extends StatsReport {
  readonly choices: StatsChoices;
}

export class StatsRefusal extends Error {
  readonly hint: string | null;

  constructor(message: string, hint: string | null) {
    super(message);
    this.hint = hint;
  }
}

export interface StatsSources {
  readonly boxLog: Pick<BoxLogStore, "statsData" | "timeZone">;
  readonly backends: () => readonly { readonly id: string; readonly label: string; readonly state?: string; readonly inSettings?: boolean }[];
  readonly projects: () => Promise<readonly ProjectChoice[]>;
  readonly costEstimates?: () => readonly { readonly backend: string; readonly words: string }[];
  readonly driverLabel?: (backendId: string) => string;
  readonly threadTitle?: (threadId: string) => Promise<string | null>;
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

export function statsSources(threads: { get(input: { threadId: string }): Promise<BbThread> }, app: Pick<BbBox, "boxLog" | "backendsAsBoxesNameThem" | "projects" | "costEstimates" | "driverLabel">): StatsSources {
  return {
    boxLog: app.boxLog,
    backends: () => app.backendsAsBoxesNameThem(),
    projects: () => app.projects(),
    costEstimates: () => app.costEstimates(),
    driverLabel: (backendId) => app.driverLabel(backendId),
    threadTitle: async (threadId) => chosenThreadTitle(await threads.get({ threadId })),
  };
}

interface Named {
  readonly id: string;
  readonly label: string;
}

interface SeenInStats {
  readonly backend: Set<string>;
  readonly os: Set<string>;
  readonly project: Set<string>;
}

function seenIn(data: StatsData): SeenInStats {
  const seen: SeenInStats = { backend: new Set(), os: new Set(), project: new Set() };
  const add = (field: keyof SeenInStats, value: string | null) => {
    if (value) seen[field].add(value);
  };
  for (const each of [...data.lives, ...data.months]) {
    add("backend", each.backend);
    add("os", each.os);
    add("project", each.project);
  }
  for (const life of data.lives) add("project", life.madeUnder.project);
  for (const each of [...data.spans, ...data.failures, ...data.transfers]) add("project", each.project);
  return seen;
}

function withSeen(named: readonly Named[], seen: ReadonlySet<string>, nameOf: (id: string) => string = (id) => id): Named[] {
  const ids = new Set(named.map((each) => each.id));
  return [...named, ...[...seen].filter((id) => !ids.has(id)).map((id) => ({ id, label: nameOf(id) }))];
}

function backendNamesBefore(data: StatsData): Map<string, string> {
  const names = new Map(data.backendNamesInEvents.map((each) => [each.backend, each.name]));
  for (const each of [...data.months, ...data.lives]) if (each.backend !== null && each.backendName !== null) names.set(each.backend, each.backendName);
  return names;
}

function countsOf(labels: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label.toLowerCase(), (counts.get(label.toLowerCase()) ?? 0) + 1);
  return counts;
}

function nameInId(id: string): string | null {
  return id.includes(":") ? id.slice(id.indexOf(":") + 1) : null;
}

function toldApart(named: readonly Named[]): Named[] {
  const sharing = countsOf(named.map((each) => each.label));
  const shared = (each: Named) => sharing.get(each.label.toLowerCase())! > 1;
  const byNameInId = named.map((each) => (shared(each) && nameInId(each.id) ? `${each.label} (${nameInId(each.id)})` : each.label));
  const after = countsOf(byNameInId);
  const stillShared = new Set(named.filter((each, index) => shared(each) && (!nameInId(each.id) || after.get(byNameInId[index]!.toLowerCase())! > 1)).map((each) => each.label.toLowerCase()));
  return named.map((each, index) => {
    if (!shared(each)) return each;
    return { ...each, label: stillShared.has(each.label.toLowerCase()) ? `${each.label} (${each.id})` : byNameInId[index]! };
  });
}

function chosen(text: string | undefined, choices: readonly Named[], what: string, option: string, namedBefore: readonly Named[] = choices): string | undefined {
  if (text === undefined) return undefined;
  const wanted = text.trim().toLowerCase();
  const found = choices.find((each) => each.id.toLowerCase() === wanted || each.label.toLowerCase() === wanted);
  if (found) return found.id;
  const sharing = choices.filter((each) => namedBefore.find((before) => before.id === each.id)?.label.toLowerCase() === wanted);
  if (sharing.length > 1) {
    throw new StatsRefusal(`"${text}" is the name of ${sharing.length} ${what}s. Give the name box stats print for one of them, or its ID: ${sharing.map((each) => `${each.label}, ID ${each.id}`).join("; ")}.`, `${option} "${sharing[0]!.label}"`);
  }
  const names = [...new Set(choices.map((each) => each.label))].sort((a, b) => a.localeCompare(b));
  if (!names.length) throw new StatsRefusal(`No ${what} called "${text}" is known to box stats, and they know of no ${what} yet. Leave out ${option}.`, null);
  throw new StatsRefusal(`No ${what} called "${text}" is known to box stats. Give one of these: ${names.join(", ")}.`, `${option} "${names[0]}"`);
}

function checkedRange(from: CivilDate | "all", to: CivilDate, untilGiven: boolean): void {
  if (from === "all" || dayKey(from) <= dayKey(to)) return;
  const until = untilGiven ? `--until ${dayKey(to)}` : `today, ${dayKey(to)}`;
  throw new StatsRefusal(`--since ${dayKey(from)} is after ${until}. Give a --since on or before the --until.`, `--since ${dayKey(to)} --until ${dayKey(from)}`);
}

function threadWords(threadId: string, titles: ReadonlyMap<string, string>): string {
  if (threadId === OPERATOR) return HOLDER_TITLES.machines;
  if (threadId === SPARES) return HOLDER_TITLES.spares;
  return titles.get(threadId) ?? threadId;
}

async function withThreadTitles(report: StatsReport, title: ((threadId: string) => Promise<string | null>) | undefined): Promise<StatsReport> {
  const keys = new Set(report.holders.flatMap((holder) => [...(holder.groups ?? []), ...holder.periods.flatMap((period) => period.groups ?? [])].flatMap((group) => (group.key === null ? [] : [group.key]))));
  const asked = [...keys].filter((key) => key !== OPERATOR && key !== SPARES);
  const found = await Promise.all(asked.map(async (key) => [key, (await title?.(key).catch(() => null)) ?? null] as const));
  const titles = new Map(found.flatMap(([key, words]) => (words ? [[key, words] as const] : [])));
  const titledGroups = (groups: readonly StatsGroupRow[]) => groups.map((group) => (group.key === null ? group : { ...group, label: threadWords(group.key, titles) })).sort(heavierFirst);
  const titled = (period: StatsPeriod): StatsPeriod => (period.groups ? { ...period, groups: titledGroups(period.groups) } : period);
  return { ...report, holders: report.holders.map((holder) => ({ ...holder, periods: holder.periods.map(titled), ...(holder.groups ? { groups: titledGroups(holder.groups) } : {}) })) };
}

function choicesSeen(seen: ReadonlySet<string>, named: readonly Named[]): StatsChoice[] {
  return [...seen].map((id) => ({ id, label: named.find((each) => each.id === id)?.label ?? id })).sort((a, b) => a.label.localeCompare(b.label));
}

export async function boxStats(sources: StatsSources, options: StatsOptions): Promise<StatsAnswer> {
  const now = (sources.now ?? Date.now)();
  const timeZone = sources.boxLog.timeZone;
  const to = options.until !== undefined ? dayOption(options.until, "--until") : civilOf(now, timeZone);
  const from = options.since === "all" ? "all" : options.since !== undefined ? dayOption(options.since, "--since") : addDays(to, 1 - DEFAULT_DAYS);
  checkedRange(from, to, options.until !== undefined);
  const by: PeriodUnit = oneOf(options.by, STATS_UNITS, "--by") ?? "day";
  const group: StatsGroup | null = oneOf(options.group, STATS_GROUPS, "--group") ?? null;
  const data = sources.boxLog.statsData();
  const seen = seenIn(data);
  const charged = new Set([...data.charges, ...data.monthCharges].map((charge) => charge.backend));
  const inUse = sources.backends().filter((each) => each.state !== "off" || seen.backend.has(each.id) || charged.has(each.id));
  const namesBefore = backendNamesBefore(data);
  const backendsInSettings = withSeen(inUse.map((each) => ({ id: each.id, label: each.inSettings === false ? (namesBefore.get(each.id) ?? each.label) : each.label })), new Set([...seen.backend, ...charged]), (id) => namesBefore.get(id) ?? sources.driverLabel?.(id) ?? id);
  const backends = toldApart(backendsInSettings);
  const projects = withSeen(seen.project.size || options.project !== undefined ? (await sources.projects().catch(() => [])).map((each) => ({ id: each.id, label: each.name })) : [], seen.project);
  const systems = withSeen(Object.entries(OS_NAMES).map(([id, label]) => ({ id, label })), seen.os);
  const backend = chosen(options.backend, backends, "backend", "--backend", backendsInSettings);
  const os = chosen(options.os, systems, "OS", "--os");
  const project = chosen(options.project, projects, "project", "--project");
  const filters: StatsFilters = { ...(backend !== undefined ? { backend } : {}), ...(os !== undefined ? { os } : {}), ...(project !== undefined ? { project } : {}) };
  const query: StatsQuery = { from, to, by, group, filters };
  const labelIn = (named: readonly Named[]) => (id: string) => named.find((each) => each.id === id)?.label ?? id;
  const labels: StatsLabels = {
    os: labelIn(systems),
    kind: (id) => KIND_INFO[id]?.label ?? id,
    backend: labelIn(backends),
    project: labelIn(projects),
    thread: (id) => threadWords(id, new Map()),
    size: sizeWords,
  };
  const made = withCostEstimates(statsReport(data, query, now, timeZone, labels), sources.costEstimates?.() ?? [], labels, seen.backend);
  const report = group === "thread" ? await withThreadTitles(made, sources.threadTitle) : made;
  return { ...report, choices: { backends: choicesSeen(seen.backend, backends), systems: choicesSeen(seen.os, systems), projects: choicesSeen(seen.project, projects) } };
}

function withCostEstimates(report: StatsReport, estimates: readonly { readonly backend: string; readonly words: string }[], labels: StatsLabels, seen: ReadonlySet<string>): StatsReport {
  const wanted = report.filters.backend;
  const costEstimates = estimates
    .filter((each) => (wanted === undefined ? seen.has(each.backend) : wanted === each.backend))
    .map((each) => ({ backend: each.backend, label: labels.backend?.(each.backend) ?? each.backend, words: each.words }));
  return { ...report, costEstimates };
}

const HOLDER_TITLES: Readonly<Record<Holder, string>> = { threads: "Thread boxes", machines: "Your machines", spares: "Spares" };
const PERIOD_WORDS: Readonly<Record<PeriodUnit, string>> = { day: "Day", week: "Week", month: "Month", year: "Year" };
const LEFT_OUT_WORDS: Readonly<Record<PeriodUnit, string>> = { day: "Days", week: "Weeks", month: "Months", year: "Years" };
const GROUP_WORDS: Readonly<Record<StatsGroup, string>> = { os: "OS", kind: "kind", backend: "backend", project: "project", size: "size", thread: "thread", model: "model" };

const withoutYear = (day: CivilDate) => longDay(day).replace(/ \d+$/, "");

function datesBetween(first: CivilDate, last: CivilDate): string {
  if (dayKey(first) === dayKey(last)) return longDay(first);
  if (first.year !== last.year) return `${longDay(first)} to ${longDay(last)}`;
  if (first.month !== last.month) return `${withoutYear(first)} to ${longDay(last)}`;
  return `${first.day} to ${longDay(last)}`;
}

function periodName(period: Pick<StatsPeriod, "start" | "end">, by: PeriodUnit): string {
  const first = parseDayKey(period.start)!;
  const last = parseDayKey(period.end)!;
  const whole = dayKey(periodOf(first, by)) === period.start && dayKey(addDays(nextPeriod(first, by), -1)) === period.end;
  if (whole && by === "year") return String(first.year);
  if (whole && by === "month") return longDay(first).replace(/^1 /, "");
  return datesBetween(first, last);
}

function quiet(totals: StatsTotals): boolean {
  return totals.made === 0 && totals.failed.acquires + totals.failed.starts + totals.failed.releases === 0 && transferredCount(totals.transfers) === 0 && totals.boxHours === 0 && !totals.peak && !totals.cost.some((each) => each.amount > 0);
}

const CURRENCY_SIGNS: Readonly<Record<string, string>> = { USD: "$" };

export function moneyWords(currency: string, amount: number): string {
  const sign = CURRENCY_SIGNS[currency] ?? `${currency} `;
  if (amount > 0 && amount < 0.005) return `under ${sign}0.01`;
  return `${sign}${amount.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function costCell(cost: readonly StatsCost[]): string {
  return cost.length ? cost.map((each) => moneyWords(each.currency, each.amount)).join(", ") : "-";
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

interface Column {
  readonly heading: string;
  readonly cell: (totals: StatsTotals) => string;
  readonly shownFor?: (holder: Holder) => boolean;
}

const COLUMNS: readonly Column[] = [
  { heading: "Made", cell: (totals) => totals.made.toLocaleString("en-GB") },
  { heading: "Failed", cell: (totals) => (totals.failed.acquires + totals.failed.starts + totals.failed.releases).toLocaleString("en-GB") },
  { heading: "Transferred", cell: (totals) => transferredCount(totals.transfers).toLocaleString("en-GB"), shownFor: givesTransfers },
  { heading: "Box hours", cell: (totals) => totals.boxHours.toLocaleString("en-GB", { maximumFractionDigits: 1, minimumFractionDigits: 1 }) },
  { heading: "Most at once", cell: (totals) => (totals.peak === null ? "not kept" : String(totals.peak)) },
  { heading: "Median ready (new, spare)", cell: (totals) => readyCell(totals.ready) },
  { heading: "Estimated cost", cell: (totals) => costCell(totals.cost) },
];

function columnsFor(holder: Holder): readonly Column[] {
  return COLUMNS.filter((column) => column.shownFor?.(holder) ?? true);
}

function table(rows: readonly string[][]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join("  ").trimEnd());
}

function originsLine(totals: StatsTotals): string | null {
  const from = (Object.entries(totals.from) as [BoxOrigin, number][]).filter(([, count]) => count > 0);
  if (!from.length) return null;
  const words: Readonly<Record<BoxOrigin, string>> = { cold: "new", spare: "from a spare", warm: "from a warm pool", fork: "forked" };
  return `Of the ${totals.made.toLocaleString("en-GB")} made: ${from.map(([origin, count]) => `${count.toLocaleString("en-GB")} ${words[origin]}`).join(", ")}.`;
}

function transfersLine(totals: StatsTotals): string | null {
  const parts = transferParts(totals.transfers);
  return parts.length ? `Of the ${transferredCount(totals.transfers).toLocaleString("en-GB")} transferred: ${parts.join(", ")}.` : null;
}

function joinedNames(names: readonly string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
}

function leftOutLine(report: StatsReport, periodsLeftOut: boolean, holdersLeftOut: readonly Holder[]): string | null {
  const sentences = [
    ...(periodsLeftOut ? [`${LEFT_OUT_WORDS[report.by]} with no boxes are left out.`] : []),
    ...(holdersLeftOut.length ? [`${joinedNames(holdersLeftOut.map((holder) => HOLDER_TITLES[holder]))} had no boxes in these dates.`] : []),
  ];
  return sentences.length ? sentences.join(" ") : null;
}

export function statsText(report: StatsReport): string {
  const range = report.from === report.to ? longDay(parseDayKey(report.from)!) : `${longDay(parseDayKey(report.from)!)} to ${longDay(parseDayKey(report.to)!)}`;
  const named = report.filterLabels;
  const filters = [named.backend && `backend ${named.backend}`, named.os && `OS ${named.os}`, named.project && `project ${named.project}`].filter(Boolean);
  const lines = [`Box stats from ${range}, by ${report.by}${report.group ? `, grouped by ${GROUP_WORDS[report.group]}` : ""}${filters.length ? `, for ${filters.join(", ")} only` : ""}. Days are in ${report.timeZone}.`];
  const shown = report.holders.filter((stats) => !quiet(stats.totals));
  const busy = new Set(report.peakAcrossHolders.map((_, index) => index).filter((index) => shown.some((stats) => !quiet(stats.periods[index]!.totals))));
  let periodsLeftOut = false;
  for (const holder of HOLDERS) {
    const stats = shown.find((each) => each.holder === holder);
    if (!stats) continue;
    const columns = columnsFor(holder);
    const cells = (name: string, totals: StatsTotals) => [name, ...columns.map((column) => column.cell(totals))];
    const rows = [[PERIOD_WORDS[report.by], ...columns.map((column) => column.heading)]];
    for (const period of stats.periods) {
      if (quiet(period.totals)) {
        periodsLeftOut = true;
        continue;
      }
      rows.push(cells(periodName(period, report.by), period.totals));
      for (const group of period.groups ?? []) rows.push(cells(`  ${group.label}`, group.totals));
    }
    rows.push(cells("Total", stats.totals), cells("All time", stats.allTime));
    lines.push("", HOLDER_TITLES[holder], ...table(rows));
    lines.push(...[originsLine(stats.totals), transfersLine(stats.totals)].filter((line): line is string => line !== null));
  }
  if (!shown.length) lines.push("", "No boxes were made or ran in these dates.");
  lines.push(...notSharedTable(report));
  const peaks = report.peakAcrossHolders.filter((_, index) => busy.has(index));
  if (peaks.length) lines.push("", "Most running at once, across all three", ...table([[PERIOD_WORDS[report.by], "Most at once"], ...peaks.map((each) => [periodName(each, report.by), each.peak === null ? "not kept" : String(each.peak)])]));
  const leftOut = shown.length ? leftOutLine(report, periodsLeftOut, HOLDERS.filter((holder) => !shown.some((stats) => stats.holder === holder))) : null;
  lines.push(...(leftOut ? ["", leftOut] : []), "", ...historyLines(report), "", ...costLines(report, shown));
  return lines.join("\n");
}

function notSharedTable(report: StatsReport): string[] {
  const periods = (report.notSharedPeriods ?? []).filter((period) => period.cost.length);
  if (!periods.length) return [];
  const total: Record<string, number> = {};
  for (const charge of report.notShared) total[charge.currency] = (total[charge.currency] ?? 0) + charge.amount;
  const rows = [[PERIOD_WORDS[report.by], "Estimated cost"]];
  for (const period of periods) {
    rows.push([periodName(period, report.by), costCell(period.cost)]);
    for (const group of period.groups) rows.push([`  ${group.label}`, costCell(group.cost)]);
  }
  rows.push(["Total", costCell(Object.entries(total).sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount, estimated: true })))]);
  return ["", "Charges not shared to any box", ...table(rows), "These are each backend's charges that no box carries, such as an image build. They belong to no holder, so the tables above do not count them. A backend's cost in those tables and its line here make up its estimated bill."];
}

function historyLines(report: StatsReport): string[] {
  const { startsAt, completeFrom, livesFrom } = report.history;
  if (startsAt === null) return ["There is no history yet: no box has been made since box stats began."];
  const lines = [`History starts on ${longDay(civilOf(Date.parse(startsAt), report.timeZone))}.`];
  if (completeFrom !== null) lines.push(completeFromWords(longDay(civilOf(Date.parse(completeFrom), report.timeZone))));
  const notKnown = report.group && report.holders.some((holder) => (holder.groups ?? []).some((group) => group.key === null)) ? notKnownWords(report.group, completeFrom === null ? null : longDay(civilOf(Date.parse(completeFrom), report.timeZone))) : null;
  if (notKnown) lines.push(notKnown);
  const livesDay = livesFrom !== null ? parseDayKey(livesFrom) : null;
  if (livesDay && livesFrom! > dayKey(civilOf(Date.parse(startsAt), report.timeZone))) {
    lines.push(`Before ${longDay(livesDay)}, box stats are kept by month only: days, weeks, threads, models and most at once with a filter or group start then. A month kept that way counts only when the dates take in all of it.`);
  }
  return lines;
}

const hoursWords = (hours: number) => `${hours.toLocaleString("en-GB", { maximumFractionDigits: 1, minimumFractionDigits: 1 })} box ${hours === 1 ? "hour" : "hours"}`;

function costShown(report: StatsReport, shown: readonly HolderStats[]): boolean {
  return report.notShared.length > 0 || shown.some((stats) => stats.totals.cost.length > 0 || stats.allTime.cost.length > 0);
}

function costLines(report: StatsReport, shown: readonly HolderStats[]): string[] {
  const lines = ["Cost is an estimate before VAT, in each backend's own currency. Costs in different currencies are never added. Snapshot storage is not in it: the snapshot ledger shows it."];
  if (!report.costEstimates.length && !costShown(report, shown)) lines.push(`No backend in these stats has a bill ${PRODUCT} can see, so no cost is counted.`);
  for (const each of report.costEstimates) lines.push(`${each.label}: ${each.words}`);
  const unpriced = shown.reduce((sum, stats) => sum + stats.totals.unpricedHours, 0);
  if (unpriced > 0) lines.push(`${hoursWords(unpriced)} on backends that bill have no price, so they are not in the cost. Set their price in the backend's settings to count them from then on.`);
  const notBilled = shown.reduce((sum, stats) => sum + stats.totals.notBilledHours, 0);
  if (notBilled > 0) lines.push(`${hoursWords(notBilled)} were not billed, such as on a free trial.`);
  if (report.notShared.length && !report.notSharedPeriods) lines.push(`Charges not shared to any box: ${joinedNames(report.notShared.map((each) => `${each.label} ${moneyWords(each.currency, each.amount)}`))}.`);
  return lines;
}
