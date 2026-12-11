import type { Backend, BilledCharge, MachineSize } from "../backends/types.ts";
import type { BoxPrice } from "./box-log.ts";
import { addDays, civilOf, dayKey, periodOf, startOfCivil, type CivilDate } from "./calendar.ts";

export interface DayChargesRead {
  readonly day: string;
  readonly start: number;
  readonly end: number;
  readonly charges: readonly BilledCharge[];
}

export interface ChargeLedger {
  chargesCopiedTo(backend: string): number | null;
  copyCharges(backend: string, days: readonly DayChargesRead[], copiedTo: number): void;
  readonly timeZone: string;
}

export function priceFromMeter(backend: Pick<Backend, "meter"> | null | undefined, kind: string, size: MachineSize | null | undefined): BoxPrice | null {
  const meter = backend?.meter;
  return size && meter?.price ? meter.price(kind, size) : null;
}

export function backendsThatPriceBoxes(backends: readonly Pick<Backend, "id" | "meter">[]): Set<string> {
  return new Set(backends.filter((backend) => backend.meter?.price).map((backend) => backend.id));
}

export function firstDayToCopy(now: number, timeZone: string): CivilDate {
  const thisMonth = periodOf(civilOf(now, timeZone), "month");
  return periodOf(addDays(thisMonth, -1), "month");
}

export async function copyBilledCharges(backends: readonly Pick<Backend, "id" | "meter">[], ledger: ChargeLedger, now: number, signal?: AbortSignal): Promise<void> {
  const timeZone = ledger.timeZone;
  const today = civilOf(now, timeZone);
  const failed: unknown[] = [];
  for (const backend of backends) {
    const read = backend.meter?.chargesForTheDay?.bind(backend.meter);
    if (!read) continue;
    await copyOne(backend.id, read, ledger, today, now, signal).catch((error: unknown) => failed.push(error));
  }
  if (failed.length) throw new AggregateError(failed, `Box stats could not copy the billed charges of ${failed.length} ${failed.length === 1 ? "backend" : "backends"}.`);
}

async function copyOne(backend: string, read: NonNullable<NonNullable<Backend["meter"]>["chargesForTheDay"]>, ledger: ChargeLedger, today: CivilDate, now: number, signal?: AbortSignal): Promise<void> {
  const timeZone = ledger.timeZone;
  const copiedTo = ledger.chargesCopiedTo(backend);
  const earliest = firstDayToCopy(now, timeZone);
  const from = copiedTo === null ? earliest : civilOf(Math.max(copiedTo, startOfCivil(earliest, timeZone)), timeZone);
  const days: DayChargesRead[] = [];
  for (let day = from; dayKey(day) <= dayKey(today); day = addDays(day, 1)) {
    const start = startOfCivil(day, timeZone);
    const end = startOfCivil(addDays(day, 1), timeZone);
    days.push({ day: dayKey(day), start, end, charges: await read(start, Math.min(end, now), signal) });
  }
  ledger.copyCharges(backend, days, startOfCivil(today, timeZone));
}
