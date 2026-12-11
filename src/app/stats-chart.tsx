import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { cn } from "@/lib/utils";
import { AXIS_WIDTH } from "./history-chart.tsx";
import type { ChartAxis } from "./stats-words.ts";

export interface BarPart {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly value: number;
}

export interface StatsBar {
  readonly key: string;
  readonly words: string;
  readonly tick: string;
  readonly parts: readonly BarPart[];
}

const MOVES: Readonly<Record<string, number>> = { ArrowLeft: -1, ArrowRight: 1, PageDown: -10, PageUp: 10 };

const TIP_GAP_PX = 10;

function tipLeft(barCentre: number, tipWidth: number, surfaceWidth: number): number {
  const right = barCentre + TIP_GAP_PX;
  if (right + tipWidth <= surfaceWidth) return right;
  const left = barCentre - TIP_GAP_PX - tipWidth;
  if (left >= 0) return left;
  return Math.max(0, surfaceWidth - tipWidth);
}

function totalOf(bar: StatsBar): number {
  return bar.parts.reduce((sum, part) => sum + part.value, 0);
}

export function barReadOut(bar: StatsBar, format: (value: number) => string): string {
  const shown = bar.parts.filter((part) => part.value > 0);
  if (!shown.length) return `${bar.words}: none.`;
  const each = shown.map((part) => `${part.label} ${format(part.value)}`).join(", ");
  return shown.length === 1 ? `${bar.words}: ${each}.` : `${bar.words}: ${each}. ${format(totalOf(bar))} in all.`;
}

function tickIndexes(count: number): number[] {
  if (!count) return [];
  return [...new Set([0, Math.floor((count - 1) / 2), count - 1])];
}

export function StatsChart({ bars, label, summary, format, axisFor, height }: { bars: readonly StatsBar[]; label: string; summary: string; format: (value: number) => string; axisFor: (most: number) => ChartAxis; height: number }) {
  const summaryId = useId();
  const surface = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<number | null>(null);
  const [tipAt, setTipAt] = useState<number | null>(null);
  const count = bars.length;
  const { ceiling, ticks } = axisFor(Math.max(0, ...bars.map(totalOf)));
  const chosen = at === null || !count ? null : Math.min(at, count - 1);
  const bar = chosen === null ? null : bars[chosen]!;
  const track = (event: PointerEvent<HTMLDivElement>) => {
    const box = surface.current?.getBoundingClientRect();
    if (!box || !count || !box.width) return;
    setAt(Math.max(0, Math.min(count - 1, Math.floor(((event.clientX - box.left) / box.width) * count))));
  };
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!count) return;
    if (event.key === "Escape") {
      if (at !== null) event.preventDefault();
      setAt(null);
      return;
    }
    const jump: Record<string, number> = { Home: 0, End: count - 1 };
    if (event.key in jump) {
      event.preventDefault();
      setAt(jump[event.key]!);
      return;
    }
    const move = MOVES[event.key];
    if (move === undefined) return;
    event.preventDefault();
    setAt((current) => Math.max(0, Math.min(count - 1, (current ?? count - 1) + move)));
  };
  const share = chosen === null ? 0 : (chosen + 0.5) / count;
  useLayoutEffect(() => {
    const surfaceWidth = surface.current?.getBoundingClientRect().width ?? 0;
    const tipWidth = tip.current?.getBoundingClientRect().width ?? 0;
    setTipAt(tip.current ? tipLeft(share * surfaceWidth, tipWidth, surfaceWidth) : null);
  });
  return (
    <div className="flex gap-2">
      <div data-axis className={cn("flex shrink-0 flex-col justify-between py-0.5 text-right text-2xs tabular-nums text-subtle-foreground", AXIS_WIDTH)} style={{ height }} aria-hidden>
        {ticks.map((tick, index) => (
          <span key={index} className="leading-none">
            {tick}
          </span>
        ))}
      </div>
      <div className="min-w-0 flex-1">
        <div
          ref={surface}
          data-stats-chart
          className="relative touch-none select-none rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          style={{ height }}
          onPointerMove={track}
          onPointerDown={track}
          onPointerLeave={() => setAt(null)}
          onFocus={() => setAt((current) => current ?? (count ? count - 1 : null))}
          onBlur={() => setAt(null)}
          onKeyDown={keys}
          tabIndex={0}
          role="application"
          aria-roledescription="chart"
          aria-label={label}
          aria-describedby={summaryId}
        >
          <span id={summaryId} className="sr-only">
            {summary} With focus, Left and Right read each bar, Home and End the first and last.
          </span>
          <span data-read-out className="sr-only" aria-live="polite" aria-atomic="true">
            {bar ? barReadOut(bar, format) : ""}
          </span>
          <div aria-hidden className="absolute inset-x-0 top-0 border-t border-dashed border-border" />
          <div aria-hidden className="absolute inset-x-0 top-1/2 border-t border-dashed border-border" />
          <div aria-hidden className="absolute inset-x-0 bottom-0 border-t border-border" />
          <div aria-hidden className="absolute inset-0 flex items-stretch gap-px">
            {bars.map((each, index) => (
              <div key={each.key} data-bar={each.key} className={cn("flex min-w-0 flex-1 flex-col-reverse rounded-sm", index === chosen && "bg-state-hover")}>
                {each.parts.map((part) =>
                  part.value > 0 ? <div key={part.key} data-part={part.key} className="mx-[15%] shrink-0 last:rounded-t-[2px]" style={{ height: `${(part.value / ceiling) * 100}%`, backgroundColor: part.color }} /> : null,
                )}
              </div>
            ))}
          </div>
          {bar ? (
            <div ref={tip} aria-hidden data-chart-tip className={cn("pointer-events-none absolute left-0 top-0 z-10 min-w-36 rounded-md border border-border bg-popover px-2.5 py-2 text-xs", tipAt === null && "invisible")} style={tipAt === null ? undefined : { left: tipAt }}>
              <p className="mb-1 text-subtle-foreground">{bar.words}</p>
              {bar.parts.some((part) => part.value > 0) ? (
                bar.parts
                  .filter((part) => part.value > 0)
                  .map((part) => (
                    <p key={part.key} className="flex items-center justify-between gap-4 tabular-nums">
                      <span className="flex items-center gap-1.5 text-muted-foreground">
                        <span className="size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: part.color }} />
                        {part.label}
                      </span>
                      <span className="text-foreground">{format(part.value)}</span>
                    </p>
                  ))
              ) : (
                <p className="text-muted-foreground">None</p>
              )}
            </div>
          ) : null}
        </div>
        <div aria-hidden data-ticks className="relative mt-1.5 h-4 text-2xs tabular-nums text-subtle-foreground">
          {tickIndexes(count).map((index) => {
            const part = (index + 0.5) / count;
            return (
              <span key={index} className={cn("absolute whitespace-nowrap", index === 0 ? "" : index === count - 1 ? "-translate-x-full" : "-translate-x-1/2")} style={{ left: index === 0 ? 0 : index === count - 1 ? "100%" : `${part * 100}%` }}>
                {bars[index]!.tick}
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );
}
