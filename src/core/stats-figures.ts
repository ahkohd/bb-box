import type { Holder } from "./box-stats.ts";
import type { StatsGroup } from "./stats-report.ts";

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

const RECORDED_FIELDS: Readonly<Partial<Record<StatsGroup, string>>> = { os: "OS", kind: "kind", backend: "backend", size: "size" };

export function notKnownWords(group: StatsGroup, completeFrom: string | null): string | null {
  const field = RECORDED_FIELDS[group];
  if (!field) return null;
  return completeFrom === null ? `"${NOT_KNOWN}" counts boxes whose ${field} was not recorded.` : `"${NOT_KNOWN}" counts boxes from before ${completeFrom} whose ${field} was not recorded.`;
}
