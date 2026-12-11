export type PeriodUnit = "day" | "week" | "month" | "year";

export interface CivilDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

const formats = new Map<string, Intl.DateTimeFormat>();

function formatIn(timeZone: string): Intl.DateTimeFormat {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" });
    formats.set(timeZone, format);
  }
  return format;
}

function wallClock(at: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = Object.fromEntries(formatIn(timeZone).formatToParts(at).map((part) => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour) % 24, minute: Number(parts.minute), second: Number(parts.second) };
}

function offsetAt(at: number, timeZone: string): number {
  const wall = wallClock(at, timeZone);
  const whole = at - (((at % 1000) + 1000) % 1000);
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - whole;
}

export function civilOf(at: number, timeZone: string): CivilDate {
  const { year, month, day } = wallClock(at, timeZone);
  return { year, month, day };
}

export function startOfCivil(date: CivilDate, timeZone: string): number {
  const asUtc = Date.UTC(date.year, date.month - 1, date.day);
  const first = asUtc - offsetAt(asUtc, timeZone);
  const second = asUtc - offsetAt(first, timeZone);
  return second;
}

function normalized(year: number, month: number, day: number): CivilDate {
  const at = new Date(Date.UTC(year, month - 1, day));
  return { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() };
}

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

export function dayKey(date: CivilDate): string {
  return `${pad(date.year, 4)}-${pad(date.month)}-${pad(date.day)}`;
}

export function monthKey(date: Pick<CivilDate, "year" | "month">): string {
  return `${pad(date.year, 4)}-${pad(date.month)}`;
}

export function parseDayKey(text: string): CivilDate | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  const check = normalized(date.year, date.month, date.day);
  return check.year === date.year && check.month === date.month && check.day === date.day ? date : null;
}

export function parseMonthKey(text: string): CivilDate {
  const [year, month] = text.split("-").map(Number);
  return { year: year!, month: month!, day: 1 };
}

export function addDays(date: CivilDate, days: number): CivilDate {
  return normalized(date.year, date.month, date.day + days);
}

const MONDAY_FIRST = [6, 0, 1, 2, 3, 4, 5];

export function periodOf(date: CivilDate, unit: PeriodUnit): CivilDate {
  switch (unit) {
    case "day":
      return date;
    case "week":
      return addDays(date, -MONDAY_FIRST[new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()]!);
    case "month":
      return { year: date.year, month: date.month, day: 1 };
    case "year":
      return { year: date.year, month: 1, day: 1 };
  }
}

export function nextPeriod(start: CivilDate, unit: PeriodUnit): CivilDate {
  switch (unit) {
    case "day":
      return addDays(start, 1);
    case "week":
      return addDays(start, 7);
    case "month":
      return normalized(start.year, start.month + 1, 1);
    case "year":
      return { year: start.year + 1, month: 1, day: 1 };
  }
}

export function monthStart(at: number, timeZone: string): number {
  return startOfCivil(periodOf(civilOf(at, timeZone), "month"), timeZone);
}

export function nextMonthStart(at: number, timeZone: string): number {
  return startOfCivil(nextPeriod(periodOf(civilOf(at, timeZone), "month"), "month"), timeZone);
}

export function longDay(date: CivilDate): string {
  return `${date.day} ${new Date(Date.UTC(date.year, date.month - 1, 1)).toLocaleString("en-GB", { month: "long", timeZone: "UTC" })} ${date.year}`;
}

export function longMoment(at: number): string {
  const date = new Date(at);
  return `${longDay({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() })} at ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}
