import { useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { Holder } from "../core/box-stats.ts";
import { givesTransfers } from "../core/stats-figures.ts";
import type { NotSharedCharge, StatsFilters, StatsGroup, StatsGroupRow, StatsTotals } from "../core/stats-report.ts";
import type { Contract } from "../plugin/contract.ts";
import type { StatsAnswer, StatsChoice } from "../plugin/stats.ts";
import { CHART_COLOURS, CHART_TONES } from "./activity.tsx";
import { EmptyPanel, message } from "./common.tsx";
import { LoadFailed, WhileLoading } from "./loading-states.tsx";
import { StatsChart, type StatsBar } from "./stats-chart.tsx";
import {
  anyCost,
  askedAgain,
  askFor,
  CHART_GROUP,
  chartAxis,
  COST_LEFT_OUT,
  costWords,
  countWords,
  emptyWords,
  failedCount,
  failedWords,
  historyWords,
  HOLDER_LABELS,
  HOLDER_ORDER,
  hoursWords,
  localToday,
  MEASURE_LABELS,
  measureOf,
  measureWords,
  MEASURES,
  notKnownMeaning,
  NOT_SHARED_TITLE,
  NOT_SHARED_WORDS,
  originWords,
  peakWords,
  periodTick,
  periodWords,
  quiet,
  readyCell,
  readyShown,
  SPAN_LABELS,
  SPAN_WORDS,
  SPANS,
  TABLE_GROUP_HEADINGS,
  TABLE_GROUP_LABELS,
  TABLE_GROUPS,
  transfersCount,
  transfersWords,
  type StatsAsk,
  type StatsMeasure,
  type StatsSpan,
} from "./stats-words.ts";

const CARD = "overflow-hidden rounded-lg border border-border bg-card";

const FIGURE_GRID = "-mb-px -mr-px grid grid-cols-2 @2xl:grid-cols-3 [&>*]:border-b [&>*]:border-r [&>*]:border-border @max-2xl:[&>*:last-child:nth-child(odd)]:col-span-2 @2xl:[&>*:last-child:nth-child(3n+2)]:col-span-2";

const CHART_HEIGHT = 160;

const ALL = "all";

const OS_COLOURS: Readonly<Record<string, string>> = {
  linux: CHART_COLOURS.cpu,
  macos: CHART_COLOURS.up,
  windows: CHART_COLOURS.down,
  ios: CHART_COLOURS.memory,
  android: CHART_COLOURS.gpu2,
};

const OS_ORDER = ["linux", "macos", "windows", "ios", "android"];

function osColour(key: string | null): string {
  return (key !== null ? OS_COLOURS[key] : undefined) ?? CHART_COLOURS.host;
}

function osRank(key: string | null): number {
  const at = key === null ? -1 : OS_ORDER.indexOf(key);
  return at < 0 ? OS_ORDER.length : at;
}

interface Read {
  readonly answer: StatsAnswer | null;
  readonly error: string | null;
  readonly reading: boolean;
  readonly retry: () => void;
}

function useStats(ask: StatsAsk, onAnswer: (answer: StatsAnswer) => void): Read {
  const rpc = useRpc<Contract>();
  const key = JSON.stringify(ask);
  const [answer, setAnswer] = useState<{ key: string; answer: StatsAnswer } | null>(null);
  const [error, setError] = useState<{ key: string; error: string } | null>(null);
  const [round, setRound] = useState(0);
  const latest = useRef(onAnswer);
  latest.current = onAnswer;
  useEffect(() => {
    let current = true;
    rpc
      .call("stats", JSON.parse(key) as StatsAsk)
      .then((found) => {
        if (!current) return;
        setAnswer({ key, answer: found });
        setError(null);
        latest.current(found);
      })
      .catch((caught: unknown) => {
        if (current) setError({ key, error: message(caught) });
      });
    return () => {
      current = false;
    };
  }, [key, round, rpc]);
  return {
    answer: answer?.answer ?? null,
    error: error?.key === key ? error.error : null,
    reading: answer?.key !== key && error?.key !== key,
    retry: () => setRound((each) => each + 1),
  };
}

function ChoiceGroup<T extends string>({ label, options, value, onChange }: { label: string; options: readonly { id: T; label: string }[]; value: T; onChange: (value: T) => void }) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const at = options.findIndex((option) => option.id === value);
    const next = (at + step + options.length) % options.length;
    onChange(options[next]!.id);
    buttons.current[next]?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} onKeyDown={keys} className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md bg-surface-recessed p-0.5">
      {options.map((option, index) => (
        <button
          key={option.id}
          ref={(element) => {
            buttons.current[index] = element;
          }}
          type="button"
          role="radio"
          aria-checked={value === option.id}
          tabIndex={value === option.id ? 0 : -1}
          onClick={() => onChange(option.id)}
          className={cn("h-6 cursor-pointer rounded-[5px] px-2 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", value === option.id ? "bg-card text-foreground" : "text-muted-foreground hover:text-foreground")}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function FilterSelect({ label, every, choices, value, onChange }: { label: string; every: string; choices: readonly StatsChoice[]; value: string | undefined; onChange: (value: string | undefined) => void }) {
  return (
    <Select value={value ?? ALL} onValueChange={(next) => onChange(next === ALL ? undefined : next)}>
      <SelectTrigger aria-label={label} className="h-8 w-auto min-w-0 max-w-full gap-2 text-xs">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL} className="text-xs">
          {every}
        </SelectItem>
        {choices.map((choice) => (
          <SelectItem key={choice.id} value={choice.id} className="text-xs">
            {choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Figure({ label, value, unit, foot }: { label: string; value: string; unit?: string; foot: ReactNode }) {
  return (
    <section aria-label={label} className="min-w-0 space-y-1.5 px-4 py-3">
      <p className="text-xs text-foreground">{label}</p>
      <p className="flex flex-wrap items-baseline gap-x-1 leading-none">
        <span className="text-xl tabular-nums text-foreground">{value}</span>
        {unit ? <span className="text-xs text-muted-foreground">{unit}</span> : null}
      </p>
      <p className="break-words text-xs text-subtle-foreground">{foot}</p>
    </section>
  );
}

function Figures({ totals, transfers }: { totals: StatsTotals; transfers: boolean }) {
  const ready = readyShown(totals);
  const failed = failedCount(totals);
  const cost = costWords(totals.cost);
  return (
    <div className={CARD}>
      <div className="overflow-hidden">
        <div data-figures className={FIGURE_GRID}>
          <Figure label="Boxes made" value={countWords(totals.made)} foot={originWords(totals) ?? "None made"} />
          <Figure label="Box hours" value={hoursWords(totals.boxHours)} unit={totals.boxHours === 1 ? "hour" : "hours"} foot={totals.backfilledHours > 0 ? `${hoursWords(totals.backfilledHours)} of them from box records` : "Time boxes ran"} />
          <Figure label="Most at once" value={peakWords(totals.peak)} foot={totals.peak === null ? "Not kept with a filter for months kept as totals" : "Running at the same moment"} />
          <Figure label="Median time to ready" value={ready.value} foot={ready.foot} />
          <Figure label="Failed" value={countWords(failed)} foot={failedWords(totals)} />
          {transfers ? <Figure label="Transferred" value={countWords(transfersCount(totals))} foot={transfersWords(totals)} /> : null}
          {cost ? <Figure label="Estimated cost" value={cost} foot="Before VAT" /> : null}
        </div>
      </div>
    </div>
  );
}

function chartBars(answer: StatsAnswer, holder: Holder, measure: StatsMeasure, span: StatsSpan): StatsBar[] {
  const periods = answer.holders.find((each) => each.holder === holder)?.periods ?? [];
  return periods.map((period) => ({
    key: period.start,
    words: periodWords(period),
    tick: periodTick(period, span),
    parts: [...(period.groups ?? [])]
      .sort((a, b) => osRank(a.key) - osRank(b.key))
      .map((group) => ({ key: group.key ?? "unknown", label: group.label, color: osColour(group.key), value: measureOf(group.totals, measure) })),
  }));
}

function legendOf(bars: readonly StatsBar[]): { key: string; label: string; color: string }[] {
  const seen = new Map<string, { key: string; label: string; color: string }>();
  for (const bar of bars) for (const part of bar.parts) if (part.value > 0 && !seen.has(part.key)) seen.set(part.key, { key: part.key, label: part.label, color: part.color });
  return [...seen.values()].sort((a, b) => osRank(a.key === "unknown" ? null : a.key) - osRank(b.key === "unknown" ? null : b.key));
}

function ChartCard({ answer, holder, span, measure, onMeasure, history }: { answer: StatsAnswer; holder: Holder; span: StatsSpan; measure: StatsMeasure; onMeasure: (measure: StatsMeasure) => void; history: readonly string[] }) {
  const bars = chartBars(answer, holder, measure, span);
  const legend = legendOf(bars);
  const format = (value: number) => measureWords(value, measure);
  return (
    <section aria-labelledby="stats-chart-heading" className={CARD}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border px-4 py-2">
        <h2 id="stats-chart-heading" className="text-sm font-normal text-foreground">
          Over time, by OS
        </h2>
        <ChoiceGroup label="Chart shows" options={MEASURES.map((id) => ({ id, label: MEASURE_LABELS[id] }))} value={measure} onChange={onMeasure} />
      </div>
      <div className="space-y-3 px-4 py-3">
        {legend.length ? (
          <ul aria-label="OS" className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {legend.map((each) => (
              <li key={each.key} className="flex items-center gap-1.5">
                <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: each.color }} />
                {each.label}
              </li>
            ))}
          </ul>
        ) : null}
        <StatsChart bars={bars} label={`${MEASURE_LABELS[measure]}, ${SPAN_WORDS[span]}`} summary={`${HOLDER_LABELS[holder]}: ${MEASURE_LABELS[measure].toLowerCase()} for each ${span}, stacked by OS.`} format={format} axisFor={(most) => chartAxis(most, measure)} height={CHART_HEIGHT} />
        {history.length ? (
          <p data-history-line className="text-xs text-subtle-foreground">
            {history.join(" ")}
          </p>
        ) : null}
      </div>
    </section>
  );
}

function NotSharedCharges({ charges }: { charges: readonly NotSharedCharge[] }) {
  const backends = [...new Map(charges.map((charge) => [charge.backend, charge.label]))].map(([backend, label]) => ({
    backend,
    label,
    cost: charges.filter((charge) => charge.backend === backend).map((charge) => ({ currency: charge.currency, amount: charge.amount, estimated: true })),
  }));
  return (
    <div data-not-shared className="border-t border-border px-4 py-2 text-xs">
      <h3 className="text-xs font-normal text-foreground">{NOT_SHARED_TITLE}</h3>
      <p className="mt-0.5 text-subtle-foreground">{NOT_SHARED_WORDS}</p>
      <dl className="mt-1.5 space-y-1">
        {backends.map((each) => (
          <div key={each.backend} className="flex flex-wrap justify-between gap-x-3">
            <dt className="min-w-0 break-words text-foreground">{each.label}</dt>
            <dd className="ml-auto tabular-nums text-foreground">{costWords(each.cost)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function GroupTable({ rows, group, onGroup, withCost, withTransfers, reading, notShared, notKnown }: { rows: readonly StatsGroupRow[]; group: StatsGroup; onGroup: (group: StatsGroup) => void; withCost: boolean; withTransfers: boolean; reading: boolean; notShared: readonly NotSharedCharge[]; notKnown: string | null }) {
  const columns = ["Made", "Box hours", "Most at once", "Median ready", "Failed", ...(withTransfers ? ["Transferred"] : []), ...(withCost ? ["Cost"] : [])];
  const cells = (totals: StatsTotals) => [countWords(totals.made), hoursWords(totals.boxHours), peakWords(totals.peak), readyCell(totals), countWords(failedCount(totals)), ...(withTransfers ? [countWords(transfersCount(totals))] : []), ...(withCost ? [costWords(totals.cost) ?? "-"] : [])];
  return (
    <section aria-labelledby="stats-table-heading" aria-busy={reading || undefined} className={CARD}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border px-4 py-2">
        <h2 id="stats-table-heading" className="text-sm font-normal text-foreground">
          {TABLE_GROUP_HEADINGS[group]}
        </h2>
        <Select value={group} onValueChange={(next) => onGroup(next as StatsGroup)}>
          <SelectTrigger aria-label="Group by" className="h-7 w-auto gap-2 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TABLE_GROUPS.map((each) => (
              <SelectItem key={each} value={each} className="text-xs">
                {TABLE_GROUP_LABELS[each]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {rows.length ? (
        <table className="w-full text-xs">
          <thead className="@max-2xl:sr-only">
            <tr className="text-left text-subtle-foreground">
              <th scope="col" className="px-4 py-2 font-normal">
                {TABLE_GROUP_LABELS[group]}
              </th>
              {columns.map((column) => (
                <th key={column} scope="col" className="px-3 py-2 text-right font-normal last:pr-4">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row) => (
              <tr key={row.key ?? "unknown"} className="@max-2xl:flex @max-2xl:flex-wrap @max-2xl:gap-x-3 @max-2xl:gap-y-0.5 @max-2xl:px-4 @max-2xl:py-2">
                <th scope="row" className="break-words px-4 py-2 text-left font-normal text-foreground @max-2xl:w-full @max-2xl:p-0">
                  {row.label}
                </th>
                {cells(row.totals).map((cell, index) => (
                  <td key={columns[index]} className="px-3 py-2 text-right tabular-nums text-foreground last:pr-4 @max-2xl:p-0 @max-2xl:text-left">
                    <span className="text-subtle-foreground @2xl:hidden">{columns[index]} </span>
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="px-4 py-3 text-xs text-subtle-foreground">No boxes in these dates.</p>
      )}
      {notKnown && rows.some((row) => row.key === null) ? (
        <p data-not-known className="border-t border-border px-4 py-2 text-xs text-subtle-foreground">
          {notKnown}
        </p>
      ) : null}
      {group === "backend" && notShared.length ? <NotSharedCharges charges={notShared} /> : null}
    </section>
  );
}

function StatsSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-36 w-full motion-reduce:animate-none" />
      <Skeleton className="h-56 w-full motion-reduce:animate-none" />
    </div>
  );
}

function filtered(filters: StatsFilters): boolean {
  return filters.backend !== undefined || filters.os !== undefined || filters.project !== undefined;
}

export function StatsView() {
  const [span, setSpan] = useState<StatsSpan>("day");
  const [holder, setHolder] = useState<Holder>("threads");
  const [measure, setMeasure] = useState<StatsMeasure>("made");
  const [group, setGroup] = useState<StatsGroup>(CHART_GROUP);
  const [filters, setFilters] = useState<StatsFilters>({});
  const [today, setToday] = useState(() => localToday(Date.now()));
  const chartAsk = askFor(span, today, filters, CHART_GROUP);
  const settle = (answer: StatsAnswer) => {
    if (askedAgain(chartAsk, answer)) setToday(answer.to);
  };
  const chart = useStats(chartAsk, settle);
  const table = useStats(group === CHART_GROUP ? chartAsk : askFor(span, today, filters, group), settle);
  const answer = chart.answer;
  if (!answer) {
    if (chart.error) return <LoadFailed what="Box stats" error={chart.error} onRetry={chart.retry} />;
    return (
      <WhileLoading words="Reading box stats…">
        <StatsSkeleton />
      </WhileLoading>
    );
  }
  if (answer.history.startsAt === null) {
    return (
      <EmptyPanel title="No box stats yet">
        <p className="mt-1">Stats count every box BB Box makes, from the first one on. Make a box and it shows here.</p>
      </EmptyPanel>
    );
  }
  const stats = answer.holders.find((each) => each.holder === holder)!;
  const withCost = anyCost(answer);
  const history = [...historyWords(answer), ...(withCost ? [COST_LEFT_OUT] : [])];
  const tableRows = table.answer?.holders.find((each) => each.holder === holder)?.groups ?? [];
  const setFilter = (field: keyof StatsFilters) => (value: string | undefined) => setFilters((current) => ({ ...current, [field]: value }));
  return (
    <div data-stats className={cn("@container space-y-4", CHART_TONES)} aria-busy={chart.reading || undefined}>
      <div className="flex flex-wrap items-center gap-2">
        <ChoiceGroup label="Dates" options={SPANS.map((id) => ({ id, label: SPAN_LABELS[id] }))} value={span} onChange={setSpan} />
        <FilterSelect label="Backend" every="All backends" choices={answer.choices.backends} value={filters.backend} onChange={setFilter("backend")} />
        <FilterSelect label="OS" every="All OSes" choices={answer.choices.systems} value={filters.os} onChange={setFilter("os")} />
        <FilterSelect label="Project" every="All projects" choices={answer.choices.projects} value={filters.project} onChange={setFilter("project")} />
      </div>
      {chart.error ? <LoadFailed what="Box stats" error={chart.error} onRetry={chart.retry} /> : null}
      <ChoiceGroup label="Whose boxes" options={HOLDER_ORDER.map((id) => ({ id, label: HOLDER_LABELS[id] }))} value={holder} onChange={setHolder} />
      {quiet(stats.totals) ? (
        <EmptyPanel title={emptyWords(holder, span, filtered(filters))}>
          {history.length ? <p className="mt-1">{history[0]}</p> : null}
        </EmptyPanel>
      ) : (
        <>
          <Figures totals={stats.totals} transfers={givesTransfers(holder)} />
          <ChartCard answer={answer} holder={holder} span={span} measure={measure} onMeasure={setMeasure} history={history} />
          {table.error ? <LoadFailed what="The table" error={table.error} onRetry={table.retry} /> : <GroupTable rows={tableRows} group={group} onGroup={setGroup} withCost={withCost} withTransfers={givesTransfers(holder)} reading={table.reading} notShared={table.answer?.notShared ?? []} notKnown={notKnownMeaning(answer, group)} />}
        </>
      )}
    </div>
  );
}
