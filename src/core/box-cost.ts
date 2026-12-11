import type { Rounding } from "./box-log.ts";
import type { BoxSpan } from "./box-stats.ts";

const HOUR_MS = 3_600_000;
const ROUNDING_MS: Readonly<Record<Rounding, number>> = { second: 1_000, minute: 60_000, hour: HOUR_MS };

export interface DayCharge {
  readonly backend: string;
  readonly day: string;
  readonly start: number;
  readonly end: number;
  readonly currency: string;
  readonly amount: number;
  readonly shared: boolean;
}

export interface MonthCharge {
  readonly month: string;
  readonly backend: string;
  readonly currency: string;
  readonly amount: number;
  readonly timeZone: string;
}

export type Money = Readonly<Record<string, number>>;

export interface CostTally {
  money: Record<string, number>;
  unpricedMs: number;
  notBilledMs: number;
}

export function newCostTally(): CostTally {
  return { money: {}, unpricedMs: 0, notBilledMs: 0 };
}

export function addMoney(into: Record<string, number>, currency: string, amount: number): void {
  if (amount) into[currency] = (into[currency] ?? 0) + amount;
}

export function addCost(into: CostTally, from: Pick<CostTally, "unpricedMs" | "notBilledMs"> & { readonly money: Money }): void {
  for (const [currency, amount] of Object.entries(from.money)) addMoney(into.money, currency, amount);
  into.unpricedMs += from.unpricedMs;
  into.notBilledMs += from.notBilledMs;
}

export function billedWhile(span: Pick<BoxSpan, "running" | "price">): boolean {
  return span.running || span.price?.bills === "existing";
}

function roundedUp(ms: number, rounds: Rounding): number {
  return Math.ceil(ms / ROUNDING_MS[rounds]) * ROUNDING_MS[rounds];
}

export function addPricedPiece(into: CostTally, span: Pick<BoxSpan, "start" | "running" | "price">, spanEnd: number, start: number, end: number): void {
  const piece = end - start;
  const price = span.price;
  if (piece <= 0 || !price || !billedWhile(span)) return;
  if (price.is === "unpriced") into.unpricedMs += piece;
  else if (price.is === "not-billed") into.notBilledMs += piece;
  else {
    const whole = spanEnd - span.start;
    addMoney(into.money, price.currency, ((price.perHour * roundedUp(whole, price.rounds)) / HOUR_MS) * (piece / whole));
  }
}

interface SharedCharge extends DayCharge {
  readonly perBoxMs: number;
}

export interface SpanOfBackend {
  readonly backend: string | null;
  readonly start: number;
  readonly end: number;
  readonly running: boolean;
}

function overlap(start: number, end: number, from: number, to: number): number {
  return Math.max(0, Math.min(end, to) - Math.max(start, from));
}

export class DayShares {
  readonly #shared = new Map<string, SharedCharge[]>();
  readonly notShared: readonly DayCharge[];

  constructor(charges: readonly DayCharge[], spans: readonly SpanOfBackend[]) {
    const running = new Map<string, SpanOfBackend[]>();
    for (const span of spans) {
      if (!span.running || span.backend === null) continue;
      const list = running.get(span.backend);
      if (list) list.push(span);
      else running.set(span.backend, [span]);
    }
    const notShared: DayCharge[] = [];
    for (const charge of charges) {
      const boxMs = charge.shared ? (running.get(charge.backend) ?? []).reduce((sum, span) => sum + overlap(span.start, span.end, charge.start, charge.end), 0) : 0;
      if (boxMs <= 0) {
        notShared.push(charge);
        continue;
      }
      const list = this.#shared.get(charge.backend) ?? [];
      list.push({ ...charge, perBoxMs: charge.amount / boxMs });
      this.#shared.set(charge.backend, list);
    }
    for (const list of this.#shared.values()) list.sort((a, b) => a.start - b.start);
    this.notShared = notShared;
  }

  addShare(into: CostTally, backend: string | null, start: number, end: number): void {
    if (backend === null || end <= start) return;
    for (const charge of this.#shared.get(backend) ?? []) {
      if (charge.start >= end) break;
      addMoney(into.money, charge.currency, charge.perBoxMs * overlap(start, end, charge.start, charge.end));
    }
  }
}

export function moneyList(money: Money): { readonly currency: string; readonly amount: number; readonly estimated: true }[] {
  return Object.entries(money)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => ({ currency, amount: Math.round(amount * 10_000) / 10_000, estimated: true }));
}
