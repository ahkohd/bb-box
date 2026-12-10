import { useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { eventSentence, KEPT_FOR_A_BOX_MS, type BoxEvent } from "../core/box-log.ts";
import type { Contract } from "../plugin/contract.ts";
import { useThreadTitles } from "./desktop.tsx";
import { actorWords, ago, dayAndClock, type ThreadTitles } from "./box-words.ts";
import { UNTITLED_THREAD } from "./thread-title.ts";

const KEPT_DAYS = Math.round(KEPT_FOR_A_BOX_MS / (24 * 60 * 60_000));

const THREAD_NAMED_IN_WORDS = /\bthread (thr_[A-Za-z0-9_]+)/g;

function threadsInWords(words: string | null | undefined): string[] {
  return [...(words ?? "").matchAll(THREAD_NAMED_IN_WORDS)].map((match) => match[1]!);
}

export function eventThreads(events: readonly BoxEvent[] | undefined): string[] {
  return [...new Set((events ?? []).flatMap((event) => [...(event.by.is === "agent" ? [event.by.threadId] : []), ...threadsInWords(event.words)]))];
}

export function titledWords(words: string, titles: ThreadTitles): string {
  return words.replace(THREAD_NAMED_IN_WORDS, (said, threadId: string) => {
    const title = titles[threadId]?.trim();
    return title && title !== UNTITLED_THREAD ? `the thread "${title}"` : said;
  });
}

function historySentence(event: BoxEvent, titles: ThreadTitles): string {
  const by = actorWords(event.by, titles);
  const fromTheAgentsThread = event.by.is === "agent" ? `From thread ${event.by.threadId} ` : null;
  if (event.kind === "transferred" && fromTheAgentsThread && event.words?.startsWith(fromTheAgentsThread)) {
    const what = eventSentence({ kind: event.kind, words: null }, by).replace(/\.$/, "");
    return `${what} ${titledWords(event.words.slice(fromTheAgentsThread.length), titles)}`;
  }
  return eventSentence({ kind: event.kind, words: event.words ? titledWords(event.words, titles) : null }, by);
}

function withEarlier(newest: readonly BoxEvent[], earlier: readonly BoxEvent[] | null): readonly BoxEvent[] {
  if (!earlier) return newest;
  const last = earlier.at(-1)?.seq ?? -Infinity;
  return [...earlier, ...newest.filter((event) => (event.seq ?? Infinity) > last)];
}

function leavesAGap(newest: readonly BoxEvent[], total: number, earlier: readonly BoxEvent[] | null): boolean {
  if (!earlier || total <= newest.length) return false;
  const lastHeld = earlier.at(-1)?.seq;
  const oldestNew = newest[0]?.seq;
  return lastHeld !== undefined && oldestNew !== undefined && oldestNew > lastHeld;
}

const EARLIER_UNREAD = "BB Box could not read the earlier events. Try again.";

export function BoxEvents({ boxId, events, total, now, titles }: { boxId: string; events: readonly BoxEvent[]; total: number; now: number; titles: ThreadTitles }) {
  const rpc = useRpc<Contract>();
  const [earlier, setEarlier] = useState<readonly BoxEvent[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [unread, setUnread] = useState(false);
  const known = withEarlier(events, earlier);
  const newest = [...known].reverse();
  const more = earlier ? 0 : Math.max(0, total - known.length);
  const earlierTitles = useThreadTitles(eventThreads(earlier ?? []).filter((threadId) => titles[threadId] === undefined));
  const named = { ...earlierTitles, ...titles };
  const readAll = () => {
    setLoading(true);
    void rpc
      .call("boxEvents", { box: boxId })
      .then((all) => {
        const readNothing = all.length === 0;
        setUnread(readNothing);
        if (!readNothing) setEarlier(all);
      })
      .catch(() => setUnread(true))
      .finally(() => setLoading(false));
  };
  const gap = leavesAGap(events, total, earlier);
  useEffect(() => {
    if (gap) readAll();
  }, [gap, events]);
  return (
    <section aria-labelledby="events-heading" className="rounded-lg border border-border bg-card px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h2 id="events-heading" className="text-sm font-normal text-foreground">
          History
        </h2>
        <span className="text-xs text-muted-foreground">Newest first, for {KEPT_DAYS} days</span>
      </div>
      <ol className="mt-2">
        {newest.map((event, index) => (
          <li key={event.seq ?? `${event.at}-${index}`} className="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5">
            <p className="min-w-0 flex-1 break-words text-xs text-foreground">{historySentence(event, named)}</p>
            <time dateTime={new Date(event.at).toISOString()} title={dayAndClock(event.at, now)} className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {ago(event.at, now)}
            </time>
          </li>
        ))}
      </ol>
      {more > 0 ? (
        <Button type="button" variant="ghost" size="sm" className="-ml-3 mt-1 text-muted-foreground" disabled={loading} onClick={readAll}>
          Show {more} earlier {more === 1 ? "event" : "events"}
        </Button>
      ) : null}
      {unread ? <p className="mt-1 text-xs text-muted-foreground">{EARLIER_UNREAD}</p> : null}
    </section>
  );
}
