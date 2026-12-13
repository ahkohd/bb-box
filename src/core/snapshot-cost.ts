import type { Price, SnapshotBill } from "../backends/types.ts";
import { heldByProvider, type SnapshotRecord, type Verdict } from "./snapshot.ts";
import { PRODUCT } from "../brand.ts";

export const DAYS_A_MONTH = 30;
export const BILL_FRESH_MS = 10 * 60_000;

export const CEILING_CHANGES = ["take", "undo", "keep", "renew", "held-copy"] as const;
export type CeilingChange = (typeof CEILING_CHANGES)[number];

export type Currency = Price["currency"];

export interface HeldRate {
  readonly currency: Currency | null;
  readonly count: number;
  readonly monthly: number;
  readonly unknown: number;
  readonly billed?: BilledCount;
  readonly unread?: boolean;
}

export interface BilledCount {
  readonly included: number;
  readonly used: number;
  readonly dailyEach: number;
}

export function billedRate(bill: SnapshotBill, pending: number): HeldRate {
  const used = Math.max(bill.used, bill.refs.length) + Math.max(0, pending);
  return { currency: bill.currency, count: used, monthly: Math.max(0, used - bill.included) * bill.dailyEach * DAYS_A_MONTH, unknown: 0, billed: { included: bill.included, used, dailyEach: bill.dailyEach } };
}

export function billUnread(records: readonly SnapshotRecord[], backendId: string): HeldRate {
  const held = records.filter((record) => record.backend.id === backendId && heldByProvider(record));
  return { currency: held.find((record) => record.price)?.price?.currency ?? null, count: held.length, monthly: 0, unknown: held.length, unread: true };
}

export function billPrice(bill: SnapshotBill): Price {
  return { amount: bill.dailyEach, currency: bill.currency, per: "day", known: true, included: bill.included };
}

export const UNKNOWN_DAILY: Pick<Price, "currency" | "per"> = { currency: "USD", per: "day" };

export function priceNotKnown(price: Pick<Price, "currency" | "per">): Price {
  return { amount: 0, currency: price.currency, per: price.per, known: false };
}

export function pendingOn(records: readonly SnapshotRecord[], bill: SnapshotBill): number {
  const counted = new Set(bill.refs);
  return records.filter((record) => heldByProvider(record) && !(record.ref !== null && counted.has(record.ref))).length;
}

export function billedWords(held: HeldRate): string | null {
  const billed = held.billed;
  if (!billed) return null;
  const over = Math.max(0, billed.used - billed.included);
  return over ? `${billed.used} saved, ${over} billed, about ${moneyWords(held.monthly, held.currency)} a month` : `${billed.used} saved, none billed`;
}

export function dailyPrice(price: Price, bytes: number | null): number | null {
  if (!price.known) return null;
  switch (price.per) {
    case "day":
      return price.amount;
    case "month":
      return price.amount / DAYS_A_MONTH;
    case "GB-month":
      return bytes === null ? null : (price.amount * bytes) / 1e9 / DAYS_A_MONTH;
  }
}

export function monthlyRate(price: Price, bytes: number | null): number | null {
  const daily = dailyPrice(price, bytes);
  return daily === null ? null : daily * DAYS_A_MONTH;
}

function sizeOf(record: Pick<SnapshotRecord, "size">): number | null {
  return record.size?.bytes ?? null;
}

export function heldRate(records: readonly SnapshotRecord[], backendId: string): HeldRate {
  let count = 0;
  let monthly = 0;
  let unknown = 0;
  let currency: Currency | null = null;
  for (const record of records) {
    if (record.backend.id !== backendId || !record.price || !heldByProvider(record)) continue;
    count++;
    currency ??= record.price.currency;
    const rate = monthlyRate(record.price, sizeOf(record));
    if (rate === null) unknown++;
    else monthly += rate;
  }
  return { currency, count, monthly, unknown };
}

function cents(amount: number): number {
  return Math.round(amount * 100);
}

export function moneyWords(amount: number, currency: Currency | null): string {
  const figure = (cents(amount) / 100).toFixed(2);
  return currency === "EUR" ? `EUR ${figure}` : `$${figure}`;
}

export function heldPriceWords(held: Pick<HeldRate, "currency" | "count" | "monthly" | "unknown">): string {
  const known = held.count - held.unknown;
  const figure = `about ${moneyWords(held.monthly, held.currency)} a month${held.unknown ? ` for ${known} of them` : ""}`;
  if (!held.unknown) return figure;
  if (!known) return `at ${held.unknown === 1 ? "a price" : "prices"} ${PRODUCT} does not know`;
  return `${figure}, and ${held.unknown} at a price ${PRODUCT} does not know`;
}

const A_CHANGE: Readonly<Record<CeilingChange, string>> = {
  take: "a take",
  undo: "an undo",
  keep: "a keep",
  renew: "a renewal",
  "held-copy": "a held copy",
};

function unknownPriceWords(input: CeilingInput): string {
  return `${PRODUCT} does not know what a snapshot on ${input.backend} costs, so ${A_CHANGE[input.change]} there is a person's to make, not an agent's.`;
}

function unknownHeldWords(input: CeilingInput, unknown: number): string {
  return `${PRODUCT} does not know what ${unknown === 1 ? "1 snapshot" : `${unknown} snapshots`} held on ${input.backend} ${unknown === 1 ? "costs" : "cost"}, so it cannot tell whether ${A_CHANGE[input.change]} keeps within your ceiling, and ${A_CHANGE[input.change]} there is a person's to make, not an agent's.`;
}

const ONLY_YOU_CAN: Readonly<Record<CeilingChange, string>> = {
  take: "take one",
  undo: "take an undo",
  keep: "keep one",
  renew: "renew one",
  "held-copy": "make a held copy",
};

export interface CeilingInput {
  readonly change: CeilingChange;
  readonly backend: string;
  readonly held: HeldRate | null;
  readonly price: Price | null;
  readonly bytes: number | null;
  readonly ceiling: number;
  readonly byPerson: boolean;
  readonly bills: boolean;
}

const RAISE_IT = "Delete one, or raise the ceiling in Settings, Snapshots, Paid snapshots.";

export function ceilingVerdict(input: CeilingInput): Verdict {
  if (!input.price && !input.bills) return { ok: true };
  if (!input.held) return { ok: false, why: `${PRODUCT} cannot read what ${input.backend} bills for snapshots just now, so it cannot tell what this would cost, and does not ${ONLY_YOU_CAN[input.change]} there now. It reads the bill again each time.` };
  if (input.price && !input.price.known && !input.byPerson) return { ok: false, why: unknownPriceWords(input) };
  if (input.held.unknown && !input.byPerson) return { ok: false, why: unknownHeldWords(input, input.held.unknown) };
  const addsNothing = input.change === "keep" || input.change === "renew";
  const billed = input.held.billed;
  const adds = addsNothing ? 0 : billed ? (billed.used + 1 > billed.included ? billed.dailyEach * DAYS_A_MONTH : 0) : input.price ? monthlyRate(input.price, input.bytes) : null;
  if (adds === null) {
    if (input.byPerson) return { ok: true };
    return { ok: false, why: unknownPriceWords(input) };
  }
  const currency = input.held.currency ?? input.price?.currency ?? null;
  const after = input.held.monthly + adds;
  if (cents(after) <= cents(input.ceiling)) return { ok: true };
  const ceiling = moneyWords(input.ceiling, currency);
  if (addsNothing) {
    return { ok: false, why: `Snapshots held on ${input.backend} cost about ${moneyWords(input.held.monthly, currency)} a month, past your ceiling of ${ceiling}, so ${PRODUCT} does not ${input.change} a paid snapshot there. ${RAISE_IT}` };
  }
  const past = billed ? ` It would be saved snapshot ${billed.used + 1} there, and the plan includes ${billed.included}.` : "";
  return { ok: false, why: `It would bring snapshots held on ${input.backend} to about ${moneyWords(after, currency)} a month, past your ceiling of ${ceiling}.${past} ${RAISE_IT}` };
}

export function pastCeiling(held: HeldRate, ceiling: number): boolean {
  return cents(held.monthly) > cents(ceiling);
}
