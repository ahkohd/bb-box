import { useState } from "react";
import { Button } from "@/components/ui/button";
import { eventSentence, KEPT_FOR_A_BOX_MS, type BoxEvent } from "../core/box-log.ts";
import { actorWords, ago, dayAndClock, type ThreadTitles } from "./box-words.ts";

export const EVENTS_AT_FIRST = 8;

const KEPT_DAYS = Math.round(KEPT_FOR_A_BOX_MS / (24 * 60 * 60_000));

export function eventThreads(events: readonly BoxEvent[] | undefined): string[] {
  return [...new Set((events ?? []).flatMap((event) => (event.by.is === "agent" ? [event.by.threadId] : [])))];
}

export function BoxEvents({ events, now, titles }: { events: readonly BoxEvent[]; now: number; titles: ThreadTitles }) {
  const [all, setAll] = useState(false);
  const newest = [...events].reverse();
  const shown = all ? newest : newest.slice(0, EVENTS_AT_FIRST);
  const more = newest.length - shown.length;
  return (
    <section aria-labelledby="events-heading" className="rounded-lg border border-border bg-card px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h2 id="events-heading" className="text-sm font-normal text-foreground">
          History
        </h2>
        <span className="text-xs text-muted-foreground">Newest first, for {KEPT_DAYS} days</span>
      </div>
      <ol className="mt-2">
        {shown.map((event, index) => (
          <li key={event.seq ?? `${event.at}-${index}`} className="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5">
            <p className="min-w-0 flex-1 break-words text-xs text-foreground">{eventSentence(event, actorWords(event.by, titles))}</p>
            <time dateTime={new Date(event.at).toISOString()} title={dayAndClock(event.at, now)} className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {ago(event.at, now)}
            </time>
          </li>
        ))}
      </ol>
      {more > 0 ? (
        <Button type="button" variant="ghost" size="sm" className="-ml-3 mt-1 text-muted-foreground" onClick={() => setAll(true)}>
          Show {more} earlier {more === 1 ? "event" : "events"}
        </Button>
      ) : null}
    </section>
  );
}
