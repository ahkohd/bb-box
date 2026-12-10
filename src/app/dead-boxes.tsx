import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { useId, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { BoxView } from "../plugin/views.ts";
import { StatusDot } from "./common.tsx";

const DEAD_STATES = ["failed", "gone"] as const;
type DeadState = (typeof DEAD_STATES)[number];

function isDead(box: Pick<BoxView, "state">): boolean {
  return (DEAD_STATES as readonly string[]).includes(box.state);
}

export function deadWords(boxes: readonly Pick<BoxView, "state">[]): string {
  const count = (state: DeadState) => boxes.filter((box) => box.state === state).length;
  return DEAD_STATES.flatMap((state) => (count(state) ? [`${count(state)} ${state}`] : [])).join(", ");
}

const FOLDS_FROM = 2;

function splitDead<Row extends { readonly box: BoxView }>(rows: readonly Row[], kept: (row: Row) => boolean): { readonly live: Row[]; readonly dead: Row[] } {
  const dead = rows.filter((row) => isDead(row.box) && !kept(row));
  if (dead.length < FOLDS_FROM) return { live: [...rows], dead: [] };
  return { live: rows.filter((row) => !dead.includes(row)), dead };
}

export function FoldedBoxRows<Row extends { readonly box: BoxView }>({ rows, row, kept = () => false, page }: { rows: readonly Row[]; row: (row: Row) => ReactNode; kept?: (row: Row, foldOpen: boolean) => boolean; page?: boolean }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const { live, dead } = splitDead(rows, (each) => kept(each, open));
  const words = deadWords(dead.map((each) => each.box));
  return (
    <>
      {live.map(row)}
      {dead.length ? (
        <button
          type="button"
          aria-label={`Dead boxes: ${words}`}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onClick={() => setOpen((current) => !current)}
          className={cn(
            "grid w-full min-w-0 cursor-pointer grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-3 py-2.5 text-left text-sm text-foreground transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
            page && "-mx-4 w-[calc(100%+2rem)] px-4 hover:bg-state-hover/40",
          )}
        >
          <span className="flex size-6 items-center justify-center">
            <StatusDot tone="bad" />
          </span>
          <span className="min-w-0 break-words">{words}</span>
          <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
        </button>
      ) : null}
      {dead.length && open ? (
        <div id={listId} className="divide-y divide-border">
          {dead.map(row)}
        </div>
      ) : null}
    </>
  );
}
