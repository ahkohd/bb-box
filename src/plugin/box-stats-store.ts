import { BOX_ORIGINS, POWERS, utf8Prefix, type BoxEvent, type BoxEventKind, type BoxFacts, type BoxOrigin, type BoxPrice, type FactSize, type Power } from "../core/box-log.ts";
import type { DayChargesRead } from "../core/box-charges.ts";
import { addMoney, type DayCharge, type Money, type MonthCharge } from "../core/box-cost.ts";
import { LIFE_ENDS, RECORDED_FAILURES, type BackendName, type BoxFailure, type BoxLife, type BoxSpan, type BoxTransfer, type Holder, type LifeEnd, type LivesRead, type MonthKey, type MonthPeak, type MonthRow, type ReadyBins, type RecordedFailure, type RecordSeen, type ReleasedSeen, type StatsData } from "../core/box-stats.ts";
import { TRANSFER_WAYS, transferWay, type TransferWay } from "../core/stats-figures.ts";
import { foldMonths } from "../core/box-months.ts";
import { monthStart, nextMonthStart } from "../core/calendar.ts";
import { OPERATOR, SPARES } from "../core/boxes.ts";
import { SCHEMA, type AttachedFile, type Database } from "./attached-files.ts";

const SHORT_BYTES = 128;
export const FACTS_BYTES = 1024;
const PRICE_BYTES = 256;
const READY_BYTES = 1024;
const DAY_MS = 24 * 60 * 60_000;
export const LIVES_KEPT_MS = 400 * DAY_MS;
export const SHARED_LIFE_CAP = 2_000;
export const STATS_BACKFILLED = "backfilled";
export const LIVES_FROM = "lives-from";
export const CHARGES_COPIED_TO = "charges-copied-to:";
const UNPRICED_BEFORE_METERS: BoxPrice = { is: "unpriced", bills: "running" };

export interface KnownKind {
  readonly id: string;
  readonly os: string;
}

export interface WhatBackendsMake {
  kindsOf(backend: string): readonly string[] | null;
  kind(id: string): KnownKind | null;
}

const NOTHING_TOLD: WhatBackendsMake = { kindsOf: () => null, kind: () => null };

function onlyOne<T>(values: Iterable<T>): T | null {
  const distinct = new Set(values);
  return distinct.size === 1 ? distinct.values().next().value! : null;
}

function kindNamed(id: string, made: WhatBackendsMake): string {
  return made.kind(id)?.id ?? id;
}

function toldOf(known: { readonly backend: string | null; readonly kind: string | null; readonly os: string | null }, kindsInEvents: readonly string[], made: WhatBackendsMake): { readonly kind: string | null; readonly os: string | null } {
  const declared = known.backend === null ? [] : (made.kindsOf(known.backend) ?? []);
  const kind = known.kind ?? onlyOne(kindsInEvents.map((id) => kindNamed(id, made))) ?? onlyOne(declared.map((id) => kindNamed(id, made)));
  const declaredSystems = declared.map((id) => made.kind(id)?.os ?? null);
  const os = known.os ?? (kind === null ? null : (made.kind(kind)?.os ?? null)) ?? (declaredSystems.includes(null) ? null : onlyOne(declaredSystems));
  return { kind, os };
}

export type BackendInSettings =
  | { readonly id: string; readonly built: true; readonly label: string }
  | { readonly id: string; readonly built: false; readonly driverLabel: string };

const shortText = (column: string) => `${column} TEXT CHECK(${column} IS NULL OR length(CAST(${column} AS BLOB)) <= ${SHORT_BYTES})`;
const oneOf = (column: string, values: readonly string[]) => `${column} TEXT CHECK(${column} IS NULL OR ${column} IN (${values.map((value) => `'${value}'`).join(", ")}))`;

export const BOX_STATS_MIGRATION = [
  `ALTER TABLE ${SCHEMA}.box_events ADD COLUMN ${oneOf("power", POWERS)}`,
  `ALTER TABLE ${SCHEMA}.box_events ADD COLUMN facts TEXT CHECK(facts IS NULL OR length(CAST(facts AS BLOB)) <= ${FACTS_BYTES})`,
  `CREATE TABLE ${SCHEMA}.box_lives (
    id INTEGER PRIMARY KEY,
    box TEXT NOT NULL UNIQUE CHECK(length(CAST(box AS BLOB)) <= ${SHORT_BYTES}),
    thread TEXT NOT NULL CHECK(length(CAST(thread AS BLOB)) <= ${SHORT_BYTES}),
    ${shortText("project")},
    made_at INTEGER,
    claimed_at INTEGER,
    ready_at INTEGER,
    ready_ms INTEGER,
    waited_ms INTEGER,
    ended_at INTEGER,
    ${oneOf("ended", LIFE_ENDS)},
    gone_at INTEGER,
    seen_at INTEGER NOT NULL,
    first_at INTEGER,
    ${shortText("backend")},
    ${shortText("kind")},
    ${shortText("os")},
    ${shortText("size")},
    ${oneOf("origin", BOX_ORIGINS)},
    price TEXT CHECK(price IS NULL OR length(CAST(price AS BLOB)) <= ${PRICE_BYTES}),
    ${shortText("provider")},
    ${shortText("model")},
    failed_starts INTEGER NOT NULL DEFAULT 0,
    failed_releases INTEGER NOT NULL DEFAULT 0,
    partial INTEGER NOT NULL DEFAULT 0,
    backfilled INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX ${SCHEMA}.box_lives_by_end ON box_lives(ended_at)`,
  `CREATE TABLE ${SCHEMA}.box_spans (
    life INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER CHECK(ended_at IS NULL OR ended_at >= started_at),
    thread TEXT NOT NULL CHECK(length(CAST(thread AS BLOB)) <= ${SHORT_BYTES}),
    ${shortText("project")},
    price TEXT CHECK(price IS NULL OR length(CAST(price AS BLOB)) <= ${PRICE_BYTES}),
    backfilled INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX ${SCHEMA}.box_spans_by_life ON box_spans(life, ended_at)`,
  `CREATE TABLE ${SCHEMA}.box_stats_marks (name TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID`,
].join(";\n");

const monthKeyText = (column: string) => `${column} TEXT NOT NULL DEFAULT '' CHECK(length(CAST(${column} AS BLOB)) <= ${SHORT_BYTES})`;

export const BOX_MONTHS_MIGRATION = [
  `ALTER TABLE ${SCHEMA}.box_lives ADD COLUMN folded_at INTEGER`,
  `ALTER TABLE ${SCHEMA}.box_lives ADD COLUMN folded_to INTEGER`,
  `CREATE TABLE ${SCHEMA}.box_months (
    month TEXT NOT NULL CHECK(length(month) = 7),
    holder TEXT NOT NULL CHECK(holder IN ('threads', 'machines', 'spares')),
    ${monthKeyText("os")},
    ${monthKeyText("kind")},
    ${monthKeyText("backend")},
    ${monthKeyText("size")},
    ${monthKeyText("project")},
    time_zone TEXT NOT NULL CHECK(length(CAST(time_zone AS BLOB)) <= ${SHORT_BYTES}),
    made INTEGER NOT NULL DEFAULT 0,
    from_cold INTEGER NOT NULL DEFAULT 0,
    from_spare INTEGER NOT NULL DEFAULT 0,
    from_warm INTEGER NOT NULL DEFAULT 0,
    from_fork INTEGER NOT NULL DEFAULT 0,
    failed_acquires INTEGER NOT NULL DEFAULT 0,
    failed_starts INTEGER NOT NULL DEFAULT 0,
    failed_releases INTEGER NOT NULL DEFAULT 0,
    box_ms INTEGER NOT NULL DEFAULT 0,
    backfilled_ms INTEGER NOT NULL DEFAULT 0,
    ready TEXT CHECK(ready IS NULL OR length(CAST(ready AS BLOB)) <= ${READY_BYTES}),
    PRIMARY KEY (month, holder, os, kind, backend, size, project)
  ) WITHOUT ROWID`,
  `CREATE TABLE ${SCHEMA}.box_month_peaks (
    month TEXT NOT NULL CHECK(length(month) = 7),
    holder TEXT NOT NULL CHECK(holder IN ('threads', 'machines', 'spares', 'all')),
    peak INTEGER NOT NULL,
    time_zone TEXT NOT NULL CHECK(length(CAST(time_zone AS BLOB)) <= ${SHORT_BYTES}),
    PRIMARY KEY (month, holder)
  ) WITHOUT ROWID`,
].join(";\n");

const COUNTED_FAILURES = (column: "failed_starts" | "failed_releases", kind: RecordedFailure) =>
  `SELECT id, COALESCE(claimed_at, made_at, first_at, seen_at), '${kind}', thread, project FROM ${SCHEMA}.box_lives JOIN counted ON counted.n <= ${column}`;

export const BOX_FAILURES_MIGRATION = [
  `CREATE TABLE ${SCHEMA}.box_failures (
    life INTEGER NOT NULL,
    at INTEGER NOT NULL,
    ${oneOf("kind", RECORDED_FAILURES)} NOT NULL,
    thread TEXT NOT NULL CHECK(length(CAST(thread AS BLOB)) <= ${SHORT_BYTES}),
    ${shortText("project")}
  )`,
  `CREATE INDEX ${SCHEMA}.box_failures_by_time ON box_failures(at)`,
  `WITH RECURSIVE counted(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM counted WHERE n < (SELECT MAX(MAX(failed_starts), MAX(failed_releases)) FROM ${SCHEMA}.box_lives))
   INSERT INTO ${SCHEMA}.box_failures (life, at, kind, thread, project) ${COUNTED_FAILURES("failed_starts", "start-failed")} UNION ALL ${COUNTED_FAILURES("failed_releases", "release-failed")}`,
  `UPDATE ${SCHEMA}.box_lives SET failed_starts = 0, failed_releases = 0`,
].join(";\n");

const FIRST_HELD_SPAN = (column: "thread" | "project") =>
  `(SELECT s.${column} FROM ${SCHEMA}.box_spans AS s WHERE s.life = box_lives.id AND s.started_at >= COALESCE(box_lives.claimed_at, box_lives.made_at) ORDER BY s.started_at, s.rowid LIMIT 1)`;

export const BOX_MADE_UNDER_MIGRATION = [
  `ALTER TABLE ${SCHEMA}.box_lives ADD COLUMN ${shortText("made_thread")}`,
  `ALTER TABLE ${SCHEMA}.box_lives ADD COLUMN ${shortText("made_project")}`,
  `UPDATE ${SCHEMA}.box_lives SET made_thread = ${FIRST_HELD_SPAN("thread")}, made_project = ${FIRST_HELD_SPAN("project")}`,
].join(";\n");

export const BOX_COST_MIGRATION = [
  `ALTER TABLE ${SCHEMA}.box_spans ADD COLUMN running INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE ${SCHEMA}.box_months ADD COLUMN cost TEXT CHECK(cost IS NULL OR length(CAST(cost AS BLOB)) <= ${PRICE_BYTES})`,
  `ALTER TABLE ${SCHEMA}.box_months ADD COLUMN unpriced_ms INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE ${SCHEMA}.box_months ADD COLUMN not_billed_ms INTEGER NOT NULL DEFAULT 0`,
  `CREATE TABLE ${SCHEMA}.box_charges (
    backend TEXT NOT NULL CHECK(length(CAST(backend AS BLOB)) <= ${SHORT_BYTES}),
    day TEXT NOT NULL CHECK(length(day) = 10),
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL CHECK(ended_at >= started_at),
    currency TEXT NOT NULL CHECK(length(CAST(currency AS BLOB)) <= 8),
    shared INTEGER NOT NULL CHECK(shared IN (0, 1)),
    amount REAL NOT NULL,
    PRIMARY KEY (backend, day, currency, shared)
  ) WITHOUT ROWID`,
  `CREATE TABLE ${SCHEMA}.box_month_charges (
    month TEXT NOT NULL CHECK(length(month) = 7),
    backend TEXT NOT NULL CHECK(length(CAST(backend AS BLOB)) <= ${SHORT_BYTES}),
    currency TEXT NOT NULL CHECK(length(CAST(currency AS BLOB)) <= 8),
    amount REAL NOT NULL,
    time_zone TEXT NOT NULL CHECK(length(CAST(time_zone AS BLOB)) <= ${SHORT_BYTES}),
    PRIMARY KEY (month, backend, currency)
  ) WITHOUT ROWID`,
].join(";\n");

const TRANSFER_COLUMNS: Readonly<Record<TransferWay, string>> = {
  threadToThread: "transfers_thread_to_thread",
  threadToMachines: "transfers_thread_to_machines",
  machinesToThread: "transfers_machines_to_thread",
};

type TransferTable = "box_events" | "box_spans" | "box_lives" | "box_transfers";

function backendNamesInLog(t: (name: "box_lives" | "box_events") => string): string {
  return `UPDATE ${t("box_lives")} SET backend_name = (SELECT e.backend FROM ${t("box_events")} AS e WHERE e.box = box_lives.box AND e.backend IS NOT NULL ORDER BY e.at DESC, e.seq DESC LIMIT 1) WHERE backend_name IS NULL`;
}

function transfersInLog(t: (name: TransferTable) => string): string {
  const giverProjectInEvents = `(SELECT json_extract(p.facts, '$.project') FROM ${t("box_events")} AS p
    WHERE p.box = e.box AND p.seq < e.seq AND p.kind IN ('made', 'transferred') AND json_valid(p.facts) AND json_extract(p.facts, '$.thread') = e.thread AND json_type(p.facts, '$.project') IS NOT NULL
    ORDER BY p.seq DESC LIMIT 1)`;
  const giverProjectInSpans = `(SELECT s.project FROM ${t("box_spans")} AS s WHERE s.life = l.id AND s.thread = e.thread AND s.started_at <= e.at ORDER BY s.started_at DESC, s.rowid DESC LIMIT 1)`;
  return `INSERT INTO ${t("box_transfers")} (life, at, thread, project, to_thread)
   SELECT l.id, e.at, e.thread, COALESCE(${giverProjectInEvents}, ${giverProjectInSpans}), json_extract(e.facts, '$.thread')
   FROM ${t("box_events")} AS e JOIN ${t("box_lives")} AS l ON l.box = e.box
   WHERE e.kind = 'transferred' AND json_valid(e.facts) AND json_type(e.facts, '$.thread') = 'text' AND length(CAST(json_extract(e.facts, '$.thread') AS BLOB)) <= ${SHORT_BYTES}
     AND e.thread <> json_extract(e.facts, '$.thread') AND e.thread <> '${SPARES}' AND (l.folded_to IS NULL OR e.at >= l.folded_to)
     AND NOT EXISTS (SELECT 1 FROM ${t("box_transfers")} AS counted WHERE counted.life = l.id AND counted.at = e.at AND counted.thread = e.thread)
   ORDER BY e.seq`;
}

export const BOX_TRANSFERS_MIGRATION = [
  `CREATE TABLE ${SCHEMA}.box_transfers (
    life INTEGER NOT NULL,
    at INTEGER NOT NULL,
    thread TEXT NOT NULL CHECK(length(CAST(thread AS BLOB)) <= ${SHORT_BYTES}),
    ${shortText("project")},
    to_thread TEXT NOT NULL CHECK(length(CAST(to_thread AS BLOB)) <= ${SHORT_BYTES})
  )`,
  `CREATE INDEX ${SCHEMA}.box_transfers_by_time ON box_transfers(at)`,
  ...Object.values(TRANSFER_COLUMNS).map((column) => `ALTER TABLE ${SCHEMA}.box_months ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`),
  transfersInLog((name) => `${SCHEMA}.${name}`),
].join(";\n");

export const BOX_BACKEND_NAMES_MIGRATION = [
  `ALTER TABLE ${SCHEMA}.box_lives ADD COLUMN ${shortText("backend_name")}`,
  `ALTER TABLE ${SCHEMA}.box_months ADD COLUMN ${shortText("backend_name")}`,
  backendNamesInLog((name) => `${SCHEMA}.${name}`),
].join(";\n");

const ENDS_A_LIFE: ReadonlySet<string> = new Set<LifeEnd>(["released", "forgotten", "acquire-failed"]);
const GONE: string = "gone";
const RECORDED: ReadonlySet<string> = new Set<string>(RECORDED_FAILURES);
const ABOUT_A_SNAPSHOT: ReadonlySet<string> = new Set<BoxEventKind>(["snapshot-taken", "snapshot-failed", "snapshot-deleted", "snapshot-lost", "snapshot-unavailable", "snapshot-kept", "snapshot-unkept"]);

export function holderOf(threadId: string): Holder {
  return threadId === SPARES ? "spares" : threadId === OPERATOR ? "machines" : "threads";
}

interface LifeRow {
  id: number;
  box: string;
  thread: string;
  project: string | null;
  made_at: number | null;
  claimed_at: number | null;
  ready_at: number | null;
  ready_ms: number | null;
  waited_ms: number | null;
  ended_at: number | null;
  ended: LifeEnd | null;
  gone_at: number | null;
  seen_at: number;
  first_at: number | null;
  backend: string | null;
  backend_name: string | null;
  kind: string | null;
  os: string | null;
  size: string | null;
  origin: BoxOrigin | null;
  price: string | null;
  provider: string | null;
  model: string | null;
  partial: number;
  backfilled: number;
  folded_at: number | null;
  folded_to: number | null;
  made_thread: string | null;
  made_project: string | null;
}

interface SpanRow {
  rowid: number;
  life: number;
  started_at: number;
  ended_at: number | null;
  thread: string;
  project: string | null;
  price: string | null;
  running: number;
  backfilled: number;
}

interface Stretch {
  readonly thread: string;
  readonly project: string | null;
  readonly price: string | null;
}

function short(text: string | null | undefined): string | null {
  return text === null || text === undefined ? null : utf8Prefix(text, SHORT_BYTES);
}

export function sizeText(size: FactSize | null | undefined): string | null {
  return size ? `${size.cores}/${size.memoryMiB}/${size.diskGiB ?? ""}/${size.gpu}` : null;
}

function sizeOf(text: string | null): FactSize | null {
  if (!text) return null;
  const [cores, memoryMiB, diskGiB, gpu] = text.split("/");
  return { cores: Number(cores), memoryMiB: Number(memoryMiB), diskGiB: diskGiB ? Number(diskGiB) : null, gpu: gpu ?? "none" };
}

function couldGiveName(backend: BackendInSettings, name: string): boolean {
  return backend.built ? short(backend.label) === name : name.startsWith(short(backend.driverLabel)!);
}

function onlyBuiltBackendNamed(inSettings: readonly BackendInSettings[], name: string): string | undefined {
  const could = inSettings.filter((backend) => couldGiveName(backend, name));
  return could.length === 1 && could[0]!.built ? could[0]!.id : undefined;
}

function priceText(price: BoxPrice | null | undefined): string | null {
  return price ? JSON.stringify(price) : null;
}

function priceOf(text: string | null): BoxPrice | null {
  return text ? (JSON.parse(text) as BoxPrice) : null;
}

function priceArrives(held: string | null, seen: BoxPrice): boolean {
  return held === null || (priceOf(held)?.is === "unpriced" && seen.is === "priced");
}

export function storedFacts(facts: BoxFacts | null | undefined): string | null {
  if (!facts) return null;
  const kept: BoxFacts = {
    ...facts,
    ...(facts.backend !== undefined ? { backend: short(facts.backend)! } : {}),
    ...(facts.kind !== undefined ? { kind: short(facts.kind)! } : {}),
    ...(facts.os !== undefined ? { os: short(facts.os)! } : {}),
    ...(facts.thread !== undefined ? { thread: short(facts.thread)! } : {}),
    ...(facts.project !== undefined ? { project: short(facts.project) } : {}),
    ...(facts.provider !== undefined ? { provider: short(facts.provider) } : {}),
    ...(facts.model !== undefined ? { model: short(facts.model) } : {}),
  };
  const text = JSON.stringify(kept);
  return new TextEncoder().encode(text).length <= FACTS_BYTES ? text : null;
}

function madeUnder(row: LifeRow): { readonly thread: string; readonly project: string | null } {
  return row.made_thread === null ? { thread: row.thread, project: row.project } : { thread: row.made_thread, project: row.made_project };
}

function lifeOf(row: LifeRow): BoxLife {
  const made = madeUnder(row);
  return {
    box: row.box,
    holder: holderOf(row.thread),
    thread: row.thread,
    project: row.project,
    madeUnder: { holder: holderOf(made.thread), ...made },
    madeAt: row.made_at,
    claimedAt: row.claimed_at,
    readyAt: row.ready_at,
    readyMs: row.ready_ms,
    waitedMs: row.waited_ms,
    endedAt: row.ended_at,
    ended: row.ended,
    goneAt: row.gone_at,
    seenAt: row.seen_at,
    backend: row.backend,
    backendName: row.backend_name,
    kind: row.kind,
    os: row.os,
    size: sizeOf(row.size),
    from: row.origin,
    provider: row.provider,
    model: row.model,
    partial: row.partial === 1,
    backfilled: row.backfilled === 1,
    foldedTo: row.folded_to,
  };
}

interface FailureRow {
  life: number;
  at: number;
  kind: RecordedFailure;
  thread: string;
  project: string | null;
  box: string;
}

interface TransferRow {
  life: number;
  at: number;
  thread: string;
  project: string | null;
  to_thread: string;
  box: string;
}

function transfersOf(rows: readonly TransferRow[]): BoxTransfer[] {
  return rows.flatMap((row) => {
    const holder = holderOf(row.thread);
    const way = transferWay({ holder, thread: row.thread }, { holder: holderOf(row.to_thread), thread: row.to_thread });
    return way ? [{ box: row.box, holder, thread: row.thread, project: row.project, at: row.at, way }] : [];
  });
}

function failureOf(row: FailureRow): BoxFailure {
  return { box: row.box, holder: holderOf(row.thread), thread: row.thread, project: row.project, at: row.at, kind: row.kind };
}

function spanOf(row: SpanRow & { box: string }): BoxSpan {
  return {
    box: row.box,
    holder: holderOf(row.thread),
    thread: row.thread,
    project: row.project,
    start: row.started_at,
    end: row.ended_at,
    price: priceOf(row.price),
    running: row.running === 1,
    backfilled: row.backfilled === 1,
  };
}

interface OldBox {
  thread: string;
  goneAt: number | null;
  madeAt: number | null;
  readyAt: number | null;
  stopAt: number | null;
  failures: { readonly at: number; readonly kind: RecordedFailure; readonly thread: string }[];
  end: { at: number; how: LifeEnd } | null;
  lastAt: number;
}

interface OldEventRow {
  box: string;
  thread: string;
  at: number;
  kind: string;
}

function oldBoxes(rows: readonly OldEventRow[]): Map<string, OldBox> {
  const boxes = new Map<string, OldBox>();
  for (const row of rows) {
    const box = boxes.get(row.box) ?? { thread: row.thread, goneAt: null, madeAt: null, readyAt: null, stopAt: null, failures: [], end: null, lastAt: row.at };
    box.thread = row.thread;
    box.lastAt = Math.max(box.lastAt, row.at);
    if (row.kind === "made" && box.madeAt === null) box.madeAt = row.at;
    if (row.kind === "ready" && box.readyAt === null) box.readyAt = row.at;
    if (row.kind === "stopped" || row.kind === "stopped-unasked") box.stopAt = Math.max(box.stopAt ?? row.at, row.at);
    if (RECORDED.has(row.kind)) box.failures.push({ at: row.at, kind: row.kind as RecordedFailure, thread: row.thread });
    if (ENDS_A_LIFE.has(row.kind)) box.end = { at: row.at, how: row.kind as LifeEnd };
    box.goneAt = row.kind === GONE ? row.at : null;
    boxes.set(row.box, box);
  }
  return boxes;
}

function earliest(...times: (number | null | undefined)[]): number | null {
  const known = times.filter((time): time is number => typeof time === "number");
  return known.length ? Math.min(...known) : null;
}

interface MonthDbRow {
  month: string;
  holder: Holder;
  os: string;
  kind: string;
  backend: string;
  size: string;
  project: string;
  time_zone: string;
  made: number;
  from_cold: number;
  from_spare: number;
  from_warm: number;
  from_fork: number;
  failed_acquires: number;
  failed_starts: number;
  failed_releases: number;
  transfers_thread_to_thread: number;
  transfers_thread_to_machines: number;
  transfers_machines_to_thread: number;
  box_ms: number;
  backfilled_ms: number;
  ready: string | null;
  cost: string | null;
  unpriced_ms: number;
  not_billed_ms: number;
  backend_name: string | null;
}

const orNull = (text: string) => (text === "" ? null : text);

function monthOf(row: MonthDbRow): MonthRow {
  return {
    month: row.month,
    holder: row.holder,
    os: orNull(row.os),
    kind: orNull(row.kind),
    backend: orNull(row.backend),
    backendName: row.backend_name,
    size: sizeOf(orNull(row.size)),
    project: orNull(row.project),
    timeZone: row.time_zone,
    made: row.made,
    from: { cold: row.from_cold, spare: row.from_spare, warm: row.from_warm, fork: row.from_fork },
    failed: { acquires: row.failed_acquires, starts: row.failed_starts, releases: row.failed_releases },
    transfers: { threadToThread: row.transfers_thread_to_thread, threadToMachines: row.transfers_thread_to_machines, machinesToThread: row.transfers_machines_to_thread },
    boxMs: row.box_ms,
    backfilledMs: row.backfilled_ms,
    ready: row.ready ? (JSON.parse(row.ready) as ReadyBins) : {},
    cost: row.cost ? (JSON.parse(row.cost) as Money) : {},
    unpricedMs: row.unpriced_ms,
    notBilledMs: row.not_billed_ms,
  };
}

interface ChargeRow {
  backend: string;
  day: string;
  started_at: number;
  ended_at: number;
  currency: string;
  shared: number;
  amount: number;
}

function chargeOf(row: ChargeRow): DayCharge {
  return { backend: row.backend, day: row.day, start: row.started_at, end: row.ended_at, currency: row.currency, amount: row.amount, shared: row.shared === 1 };
}

function monthDbKey(row: MonthKey): string[] {
  return [row.month, row.holder, row.os ?? "", row.kind ?? "", row.backend ?? "", sizeText(row.size) ?? "", row.project ?? ""];
}

function addedBins(one: ReadyBins, other: ReadyBins): ReadyBins {
  const sum: ReadyBins = { ...one };
  for (const [origin, bins] of Object.entries(other) as [BoxOrigin, number[]][]) sum[origin] = bins.map((count, index) => count + (one[origin]?.[index] ?? 0));
  return sum;
}

export class BoxStatsTables {
  readonly #file: AttachedFile;

  constructor(file: AttachedFile) {
    this.#file = file;
  }

  #db(): Database {
    return this.#file.db();
  }

  #t(name: "box_lives" | "box_spans" | "box_failures" | "box_transfers" | "box_stats_marks" | "box_events" | "box_months" | "box_month_peaks" | "box_charges" | "box_month_charges"): string {
    return this.#file.table(name);
  }

  #life(box: string): LifeRow | null {
    return (this.#db().prepare(`SELECT * FROM ${this.#t("box_lives")} WHERE box = ?`).get(box) as LifeRow | undefined) ?? null;
  }

  #openSpan(life: number): SpanRow | null {
    return (this.#db().prepare(`SELECT rowid, * FROM ${this.#t("box_spans")} WHERE life = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`).get(life) as SpanRow | undefined) ?? null;
  }

  #openAt(life: number, at: number, stretch: Stretch, running: boolean): void {
    this.#db()
      .prepare(`INSERT INTO ${this.#t("box_spans")} (life, started_at, ended_at, thread, project, price, running, backfilled) VALUES (?, ?, NULL, ?, ?, ?, ?, 0)`)
      .run(life, at, stretch.thread, stretch.project, stretch.price, running ? 1 : 0);
  }

  #failed(life: number, at: number, kind: RecordedFailure, held: { readonly thread: string; readonly project: string | null }): void {
    this.#db().prepare(`INSERT INTO ${this.#t("box_failures")} (life, at, kind, thread, project) VALUES (?, ?, ?, ?, ?)`).run(life, at, kind, held.thread, held.project);
  }

  #transferred(life: number, event: BoxEvent, facts: BoxFacts, before: LifeRow | null): void {
    const to = short(facts.thread);
    if (to === null || !transferWay({ holder: holderOf(event.thread), thread: event.thread }, { holder: holderOf(to), thread: to })) return;
    const project = before?.thread === event.thread ? before.project : null;
    this.#db().prepare(`INSERT INTO ${this.#t("box_transfers")} (life, at, thread, project, to_thread) VALUES (?, ?, ?, ?, ?)`).run(life, event.at, event.thread, project, to);
  }

  #closeAt(span: SpanRow, at: number): void {
    this.#db().prepare(`UPDATE ${this.#t("box_spans")} SET ended_at = ? WHERE rowid = ?`).run(Math.max(at, span.started_at), span.rowid);
  }

  #split(life: number, at: number, stretch: Stretch): void {
    const open = this.#openSpan(life);
    if (!open) return;
    this.#closeAt(open, at);
    this.#openAt(life, Math.max(at, open.started_at), stretch, open.running === 1);
  }

  #follow(life: number, power: Power, at: number, stretch: Stretch): void {
    const open = this.#openSpan(life);
    const wanted = power === "running" ? "running" : power === "stopped" && priceOf(stretch.price)?.bills === "existing" ? "existing" : null;
    const now = open === null ? null : open.running === 1 ? "running" : "existing";
    if (wanted === now) return;
    if (open) this.#closeAt(open, at);
    if (wanted) this.#openAt(life, open ? Math.max(at, open.started_at) : at, stretch, wanted === "running");
  }

  #end(life: LifeRow, at: number, how: LifeEnd): void {
    const open = this.#openSpan(life.id);
    if (open) this.#closeAt(open, at);
    this.#db().prepare(`UPDATE ${this.#t("box_lives")} SET ended_at = ?, ended = ?, seen_at = MAX(seen_at, ?) WHERE id = ?`).run(at, how, at, life.id);
  }

  #fillFacts(id: number, facts: BoxFacts): void {
    this.#db()
      .prepare(
        `UPDATE ${this.#t("box_lives")} SET backend = COALESCE(backend, ?), kind = COALESCE(kind, ?), os = COALESCE(os, ?), size = COALESCE(size, ?), origin = COALESCE(origin, ?), provider = COALESCE(provider, ?), model = COALESCE(model, ?), price = COALESCE(price, ?) WHERE id = ?`,
      )
      .run(short(facts.backend), short(facts.kind), short(facts.os), sizeText(facts.size), facts.from ?? null, short(facts.provider), short(facts.model), priceText(facts.price), id);
  }

  #begin(event: BoxEvent, facts: BoxFacts): LifeRow {
    const made = event.kind === "made";
    const claim = made && facts.from === "spare";
    this.#db()
      .prepare(
        `INSERT INTO ${this.#t("box_lives")} (box, thread, project, made_thread, made_project, made_at, claimed_at, waited_ms, seen_at, first_at, backend, backend_name, kind, os, size, origin, price, provider, model, partial) VALUES (${Array(20).fill("?").join(", ")})`,
      )
      .run(
        event.box,
        short(facts.thread) ?? event.thread,
        short(facts.project),
        short(facts.thread) ?? event.thread,
        short(facts.project),
        made && !claim ? event.at : null,
        claim ? event.at : null,
        claim ? (facts.waitedMs ?? null) : null,
        event.at,
        event.at,
        short(facts.backend),
        short(event.backend),
        short(facts.kind),
        short(facts.os),
        sizeText(facts.size),
        facts.from ?? null,
        priceText(facts.price),
        short(facts.provider),
        short(facts.model),
        made && !claim ? 0 : 1,
      );
    return this.#life(event.box)!;
  }

  #changeHands(life: LifeRow, event: BoxEvent, facts: BoxFacts): LifeRow {
    const thread = short(facts.thread) ?? event.thread;
    const project = "project" in facts ? short(facts.project) : life.project;
    const fromSpares = holderOf(life.thread) === "spares" && holderOf(thread) !== "spares";
    const claimedAt = fromSpares && life.claimed_at === null ? event.at : life.claimed_at;
    const waitedMs = fromSpares && event.kind === "made" ? (facts.waitedMs ?? null) : life.waited_ms;
    const origin = fromSpares ? "spare" : life.origin;
    const madeHere = fromSpares || (event.kind === "made" && life.made_at === null);
    const made = madeHere ? { thread, project } : madeUnder(life);
    if (thread !== life.thread || project !== life.project) this.#split(life.id, event.at, { thread, project, price: life.price });
    this.#db()
      .prepare(`UPDATE ${this.#t("box_lives")} SET thread = ?, project = ?, made_thread = ?, made_project = ?, claimed_at = ?, waited_ms = ?, origin = ? WHERE id = ?`)
      .run(thread, project, made.thread, made.project, claimedAt, waitedMs, origin, life.id);
    return this.#life(life.box)!;
  }

  fold(event: BoxEvent, now: number): void {
    const facts = event.facts ?? {};
    const found = this.#life(event.box);
    if (found && found.ended !== null) return;
    if (!found && ABOUT_A_SNAPSHOT.has(event.kind)) return;
    let life = found ?? this.#begin(event, facts);
    const db = this.#db();
    const lives = this.#t("box_lives");
    db.prepare(`UPDATE ${lives} SET folded_at = ? WHERE id = ?`).run(now, life.id);
    if (found) db.prepare(`UPDATE ${lives} SET seen_at = MAX(seen_at, ?), gone_at = NULL, backend_name = COALESCE(?, backend_name) WHERE id = ?`).run(event.at, short(event.backend), life.id);
    if (event.kind === "transferred") this.#transferred(life.id, event, facts, found);
    if (found && (event.kind === "made" || event.kind === "transferred")) life = this.#changeHands(life, event, facts);
    if (found && event.kind === "made" && life.made_at === null && facts.from !== "spare") {
      db.prepare(`UPDATE ${lives} SET made_at = ?, partial = 0 WHERE id = ?`).run(event.at, life.id);
    }
    if (found) this.#fillFacts(life.id, facts);
    if (event.kind === "resized") {
      const price = "price" in facts ? priceText(facts.price) : life.price;
      db.prepare(`UPDATE ${lives} SET size = COALESCE(?, size), price = ? WHERE id = ?`).run(sizeText(facts.size), price, life.id);
      if (price !== life.price) this.#split(life.id, event.at, { thread: life.thread, project: life.project, price });
      life = this.#life(life.box)!;
    }
    if (event.kind === "ready" && life.ready_at === null) {
      db.prepare(`UPDATE ${lives} SET ready_at = ?, ready_ms = ? WHERE id = ?`).run(event.at, life.made_at === null ? null : Math.max(0, event.at - life.made_at), life.id);
    }
    if (RECORDED.has(event.kind)) this.#failed(life.id, event.at, event.kind as RecordedFailure, life);
    if (ENDS_A_LIFE.has(event.kind)) {
      this.#end(life, event.at, event.kind as LifeEnd);
      return;
    }
    if (event.kind === GONE) {
      this.#follow(life.id, "none", event.at, { thread: life.thread, project: life.project, price: life.price });
      db.prepare(`UPDATE ${lives} SET gone_at = ? WHERE id = ?`).run(event.at, life.id);
      return;
    }
    if (event.power) this.#follow(life.id, event.power, event.at, { thread: life.thread, project: life.project, price: life.price });
  }

  #mark(name: string): number | null {
    const row = this.#db().prepare(`SELECT value FROM ${this.#t("box_stats_marks")} WHERE name = ?`).get(name) as { value: number } | undefined;
    return row?.value ?? null;
  }

  backfilledAt(): number | null {
    return this.#mark(STATS_BACKFILLED);
  }

  reconcile(records: readonly RecordSeen[], released: () => readonly ReleasedSeen[], listedAt: number, now: number, billing: ReadonlySet<string> = new Set(), inSettings: readonly BackendInSettings[] = [], made: WhatBackendsMake = NOTHING_TOLD): void {
    const db = this.#db();
    db.transaction(() => {
      if (this.backfilledAt() === null) {
        this.#backfill(records, released(), now);
        db.prepare(`INSERT INTO ${this.#t("box_stats_marks")} (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value`).run(STATS_BACKFILLED, now);
      }
      this.#reconcile(records, listedAt, now);
      this.#backendsFromEvents(inSettings);
      this.#systemsTold(made);
      this.#unpricedOn(billing);
    })();
  }

  #backendsFromEvents(inSettings: readonly BackendInSettings[]): void {
    if (!inSettings.some((backend) => backend.built)) return;
    const db = this.#db();
    const lives = this.#t("box_lives");
    const unnamed = db
      .prepare(
        `SELECT l.id, MIN(e.backend) AS name FROM ${lives} AS l JOIN ${this.#t("box_events")} AS e ON e.box = l.box WHERE l.backend IS NULL AND e.backend IS NOT NULL GROUP BY l.id HAVING COUNT(DISTINCT e.backend) = 1`,
      )
      .all() as { id: number; name: string }[];
    const setBackend = db.prepare(`UPDATE ${lives} SET backend = ? WHERE id = ?`);
    for (const life of unnamed) {
      const id = onlyBuiltBackendNamed(inSettings, life.name);
      if (id !== undefined) setBackend.run(id, life.id);
    }
  }

  #systemsTold(made: WhatBackendsMake): void {
    const db = this.#db();
    const lives = this.#t("box_lives");
    const untold = db.prepare(`SELECT id, backend, kind, os FROM ${lives} WHERE os IS NULL OR kind IS NULL`).all() as Pick<LifeRow, "id" | "backend" | "kind" | "os">[];
    if (untold.length) {
      const named = db
        .prepare(
          `SELECT DISTINCT l.id, json_extract(e.facts, '$.kind') AS kind FROM ${lives} AS l JOIN ${this.#t("box_events")} AS e ON e.box = l.box WHERE (l.os IS NULL OR l.kind IS NULL) AND json_valid(e.facts) AND json_type(e.facts, '$.kind') = 'text'`,
        )
        .all() as { id: number; kind: string }[];
      const kindsOf = new Map<number, string[]>();
      for (const each of named) kindsOf.set(each.id, [...(kindsOf.get(each.id) ?? []), each.kind]);
      const fill = db.prepare(`UPDATE ${lives} SET kind = COALESCE(kind, ?), os = COALESCE(os, ?) WHERE id = ?`);
      for (const life of untold) {
        const told = toldOf(life, kindsOf.get(life.id) ?? [], made);
        if (told.kind !== life.kind || told.os !== life.os) fill.run(short(told.kind), short(told.os), life.id);
      }
    }
    const months = this.#t("box_months");
    const untoldMonths = db.prepare(`SELECT * FROM ${months} WHERE os = '' OR kind = ''`).all() as MonthDbRow[];
    const forget = db.prepare(`DELETE FROM ${months} WHERE month = ? AND holder = ? AND os = ? AND kind = ? AND backend = ? AND size = ? AND project = ?`);
    for (const stored of untoldMonths) {
      const row = monthOf(stored);
      const told = toldOf(row, [], made);
      if (told.kind === row.kind && told.os === row.os) continue;
      forget.run(stored.month, stored.holder, stored.os, stored.kind, stored.backend, stored.size, stored.project);
      this.#addMonth({ ...row, kind: short(told.kind), os: short(told.os) });
    }
  }

  #unpricedOn(billing: ReadonlySet<string>): void {
    if (!billing.size) return;
    this.#db()
      .prepare(`UPDATE ${this.#t("box_spans")} SET price = ? WHERE price IS NULL AND life IN (SELECT id FROM ${this.#t("box_lives")} WHERE backend IN (${[...billing].map(() => "?").join(", ")}))`)
      .run(priceText(UNPRICED_BEFORE_METERS), ...billing);
  }

  #priceFromNow(life: LifeRow, price: BoxPrice, now: number): LifeRow {
    const text = priceText(price);
    this.#db().prepare(`UPDATE ${this.#t("box_lives")} SET price = ? WHERE id = ?`).run(text, life.id);
    this.#split(life.id, now, { thread: life.thread, project: life.project, price: text });
    return this.#life(life.box)!;
  }

  #reopen(life: LifeRow, record: RecordSeen, now: number): void {
    const db = this.#db();
    const closedAtTheEnd = db.prepare(`SELECT rowid, * FROM ${this.#t("box_spans")} WHERE life = ? AND ended_at = ? ORDER BY started_at DESC LIMIT 1`).get(life.id, life.ended_at) as SpanRow | undefined;
    if (closedAtTheEnd && record.power === "running") db.prepare(`UPDATE ${this.#t("box_spans")} SET ended_at = NULL WHERE rowid = ?`).run(closedAtTheEnd.rowid);
    db.prepare(`UPDATE ${this.#t("box_lives")} SET ended = NULL, ended_at = NULL, seen_at = MAX(seen_at, ?) WHERE id = ?`).run(now, life.id);
  }

  #reconcile(records: readonly RecordSeen[], listedAt: number, now: number): void {
    const db = this.#db();
    const lives = this.#t("box_lives");
    const byBox = new Map(records.map((record) => [record.box, record]));
    for (const record of records) {
      const life = this.#life(record.box);
      if (life?.ended === "not-known" && !record.dead) this.#reopen(life, record, now);
    }
    const open = db.prepare(`SELECT * FROM ${lives} WHERE ended IS NULL`).all() as LifeRow[];
    for (const life of open) {
      if (life.folded_at !== null && life.folded_at >= listedAt) continue;
      const record = byBox.get(life.box);
      if (!record) {
        this.#end(life, life.seen_at, "not-known");
        continue;
      }
      if (record.dead === "acquire-failed") {
        this.#end(life, life.seen_at, "acquire-failed");
        continue;
      }
      const priced = record.price && priceArrives(life.price, record.price) ? this.#priceFromNow(life, record.price, now) : life;
      this.#follow(life.id, record.power, record.power === "running" ? now : Math.max(record.stoppedAt ?? now, life.seen_at), { thread: life.thread, project: life.project, price: priced.price });
      this.#fillFacts(life.id, { backend: record.backend, kind: record.kind, os: record.os, size: record.size, from: record.from });
      db.prepare(`UPDATE ${lives} SET seen_at = MAX(seen_at, ?), project = COALESCE(project, ?) WHERE id = ?`).run(now, record.project, life.id);
    }
    for (const record of records) if (!this.#life(record.box)) this.#backfilled(record, null, null, now);
  }

  #backfill(records: readonly RecordSeen[], released: readonly ReleasedSeen[], now: number): void {
    const db = this.#db();
    const lives = this.#t("box_lives");
    const old = oldBoxes(
      db
        .prepare(`SELECT e.box, e.thread, e.at, e.kind FROM ${this.#t("box_events")} AS e LEFT JOIN ${lives} AS l ON l.box = e.box WHERE l.first_at IS NULL OR e.at < l.first_at ORDER BY e.at, e.seq`)
        .all() as OldEventRow[],
    );
    const recordOf = new Map(records.map((record) => [record.box, record]));
    const releasedOf = new Map(released.map((each) => [each.box, each]));
    const boxes = new Set([...recordOf.keys(), ...releasedOf.keys(), ...old.keys()]);
    for (const box of boxes) {
      const life = this.#life(box);
      if (life?.backfilled) continue;
      const record = recordOf.get(box) ?? null;
      const oldBox = old.get(box) ?? null;
      if (life) this.#merge(life, record, oldBox);
      else this.#backfilled(record, releasedOf.get(box) ?? null, oldBox, now, box);
    }
    db.prepare(transfersInLog((name) => this.#t(name))).run();
    db.prepare(backendNamesInLog((name) => this.#t(name))).run();
  }

  #merge(life: LifeRow, record: RecordSeen | null, old: OldBox | null): void {
    const madeAt = life.made_at ?? record?.madeAt ?? old?.madeAt ?? null;
    const readyAt = life.ready_at ?? record?.readyAt ?? old?.readyAt ?? null;
    this.#db()
      .prepare(
        `UPDATE ${this.#t("box_lives")} SET made_at = ?, ready_at = ?, ready_ms = COALESCE(ready_ms, ?), partial = ?, backfilled = 1 WHERE id = ?`,
      )
      .run(madeAt, readyAt, madeAt !== null && readyAt !== null ? Math.max(0, readyAt - madeAt) : null, madeAt === null ? 1 : 0, life.id);
    for (const failure of old?.failures ?? []) this.#failed(life.id, failure.at, failure.kind, { thread: failure.thread, project: life.project ?? record?.project ?? null });
    if (record) this.#fillFacts(life.id, { backend: record.backend, kind: record.kind, os: record.os, size: record.size, from: record.from });
    const end = earliest(old?.stopAt !== null && old?.stopAt !== undefined && readyAt !== null && old.stopAt >= readyAt ? old.stopAt : null, old?.end?.at, life.first_at);
    if (readyAt !== null && end !== null && end > readyAt) this.#insertSpan(life.id, readyAt, end, life);
    if (record?.dead === "gone" && life.gone_at === null) {
      this.#follow(life.id, "none", life.seen_at, life);
      this.#db().prepare(`UPDATE ${this.#t("box_lives")} SET gone_at = ? WHERE id = ?`).run(life.seen_at, life.id);
    }
    if (record?.dead === "acquire-failed") this.#end(life, life.seen_at, "acquire-failed");
  }

  #insertSpan(life: number, start: number, end: number | null, stretch: { readonly thread: string; readonly project: string | null }): void {
    this.#db()
      .prepare(`INSERT INTO ${this.#t("box_spans")} (life, started_at, ended_at, thread, project, price, backfilled) VALUES (?, ?, ?, ?, ?, NULL, 1)`)
      .run(life, start, end, stretch.thread, stretch.project);
  }

  #backfilled(record: RecordSeen | null, released: ReleasedSeen | null, old: OldBox | null, now: number, box = record?.box ?? released?.box ?? ""): void {
    const thread = record?.thread ?? old?.thread ?? released?.thread ?? "";
    const madeAt = record?.madeAt ?? old?.madeAt ?? null;
    const readyAt = record?.readyAt ?? old?.readyAt ?? null;
    const end: { at: number; how: LifeEnd } | null = record
      ? record.dead === "acquire-failed"
        ? { at: madeAt ?? now, how: "acquire-failed" }
        : null
      : (old?.end ?? (released ? { at: released.at, how: released.how } : { at: old?.lastAt ?? now, how: "not-known" }));
    const goneAt = record?.dead === "gone" ? (old?.goneAt ?? old?.lastAt ?? now) : null;
    const project = record?.project ?? null;
    this.#db()
      .prepare(
        `INSERT INTO ${this.#t("box_lives")} (box, thread, project, made_at, ready_at, ready_ms, ended_at, ended, gone_at, seen_at, backend, kind, os, size, origin, partial, backfilled) VALUES (${Array(16).fill("?").join(", ")}, 1)`,
      )
      .run(
        box,
        thread,
        project,
        madeAt,
        readyAt,
        madeAt !== null && readyAt !== null ? Math.max(0, readyAt - madeAt) : null,
        end?.at ?? null,
        end?.how ?? null,
        goneAt,
        end ? Math.max(end.at, old?.lastAt ?? end.at) : now,
        record?.backend ?? null,
        record?.kind ?? released?.kind ?? null,
        record?.os ?? released?.os ?? null,
        sizeText(record?.size),
        record?.from ?? null,
        madeAt === null ? 1 : 0,
      );
    const id = this.#life(box)!.id;
    for (const failure of old?.failures ?? []) this.#failed(id, failure.at, failure.kind, { thread: failure.thread, project });
    if (readyAt === null) return;
    if (record && !end && record.power === "running") {
      this.#insertSpan(id, readyAt, null, { thread, project });
      return;
    }
    const stop = earliest(record?.stoppedAt, old?.stopAt !== null && old?.stopAt !== undefined && old.stopAt >= readyAt ? old.stopAt : null, end?.at, goneAt);
    if (stop !== null && stop >= readyAt) this.#insertSpan(id, readyAt, stop, { thread, project });
  }

  lives(from: number, until: number): LivesRead {
    const db = this.#db();
    const lives = this.#t("box_lives");
    const rows = db
      .prepare(`SELECT * FROM ${lives} WHERE COALESCE(made_at, claimed_at, first_at, seen_at) < ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY COALESCE(made_at, claimed_at, first_at, seen_at), id`)
      .all(until, from) as LifeRow[];
    const spans = db
      .prepare(
        `SELECT s.rowid, s.*, l.box FROM ${this.#t("box_spans")} AS s JOIN ${lives} AS l ON l.id = s.life WHERE s.started_at < ? AND (s.ended_at IS NULL OR s.ended_at >= ?) ORDER BY s.started_at, s.rowid`,
      )
      .all(until, from) as (SpanRow & { box: string })[];
    const failures = db
      .prepare(`SELECT f.*, l.box FROM ${this.#t("box_failures")} AS f JOIN ${lives} AS l ON l.id = f.life WHERE f.at < ? AND f.at >= ? ORDER BY f.at, f.rowid`)
      .all(until, from) as FailureRow[];
    const transfers = db
      .prepare(`SELECT t.*, l.box FROM ${this.#t("box_transfers")} AS t JOIN ${lives} AS l ON l.id = t.life WHERE t.at < ? AND t.at >= ? ORDER BY t.at, t.rowid`)
      .all(until, from) as TransferRow[];
    return { lives: rows.map(lifeOf), spans: spans.map(spanOf), failures: failures.map(failureOf), transfers: transfersOf(transfers) };
  }

  counts(): { readonly lives: number; readonly spans: number } {
    const db = this.#db();
    const count = (table: "box_lives" | "box_spans") => (db.prepare(`SELECT COUNT(*) AS count FROM ${this.#t(table)}`).get() as { count: number }).count;
    return { lives: count("box_lives"), spans: count("box_spans") };
  }

  withNothingKnown(field: "backend" | "os", from: number, until: number): { readonly lives: number; readonly ms: number } {
    const row = this.#db()
      .prepare(
        `SELECT COUNT(DISTINCT s.life) AS lives, COALESCE(SUM(MIN(COALESCE(s.ended_at, ?), ?) - MAX(s.started_at, ?)), 0) AS ms FROM ${this.#t("box_spans")} AS s JOIN ${this.#t("box_lives")} AS l ON l.id = s.life WHERE l.${field} IS NULL AND s.running = 1 AND s.started_at < ? AND (s.ended_at IS NULL OR s.ended_at > ?)`,
      )
      .get(until, until, from, until, from) as { lives: number; ms: number };
    return { lives: row.lives, ms: row.ms };
  }

  #livesAfter(boundary: number): number {
    return (this.#db().prepare(`SELECT COUNT(*) AS count FROM ${this.#t("box_lives")} WHERE ended_at IS NULL OR ended_at >= ?`).get(boundary) as { count: number }).count;
  }

  livesFrom(): number | null {
    return this.#mark(LIVES_FROM);
  }

  #boundary(now: number, cap: number, timeZone: string): number {
    const current = monthStart(now, timeZone);
    let boundary = Math.max(this.livesFrom() ?? -Infinity, monthStart(now - LIVES_KEPT_MS, timeZone));
    while (boundary < current && this.#livesAfter(boundary) > cap) boundary = nextMonthStart(boundary, timeZone);
    return boundary;
  }

  foldMonths(now: number, cap: number, timeZone: string): number {
    const db = this.#db();
    const lives = this.#t("box_lives");
    const spans = this.#t("box_spans");
    const failures = this.#t("box_failures");
    const transfers = this.#t("box_transfers");
    let removed = 0;
    db.transaction(() => {
      const boundary = this.#boundary(now, cap, timeZone);
      const rows = db.prepare(`SELECT * FROM ${lives} WHERE folded_to IS NULL OR folded_to < ?`).all(boundary) as LifeRow[];
      const spanRows = db.prepare(`SELECT s.rowid, s.*, l.box FROM ${spans} AS s JOIN ${lives} AS l ON l.id = s.life WHERE s.started_at < ?`).all(boundary) as (SpanRow & { box: string })[];
      const failureRows = db.prepare(`SELECT f.*, l.box FROM ${failures} AS f JOIN ${lives} AS l ON l.id = f.life WHERE f.at < ?`).all(boundary) as FailureRow[];
      const transferRows = db.prepare(`SELECT t.*, l.box FROM ${transfers} AS t JOIN ${lives} AS l ON l.id = t.life WHERE t.at < ?`).all(boundary) as TransferRow[];
      const chargeRows = db.prepare(`SELECT * FROM ${this.#t("box_charges")} WHERE started_at < ?`).all(boundary) as ChargeRow[];
      const folded = foldMonths(rows.map(lifeOf), spanRows.map(spanOf), failureRows.map(failureOf), transfersOf(transferRows), boundary, timeZone, chargeRows.map(chargeOf));
      if (!folded.rows.length && !folded.peaks.length && !folded.notShared.length && !chargeRows.length && !rows.some((row) => row.ended_at !== null && row.ended_at < boundary)) return;
      for (const row of folded.rows) this.#addMonth(row);
      const notShared = db.prepare(
        `INSERT INTO ${this.#t("box_month_charges")} (month, backend, currency, amount, time_zone) VALUES (?, ?, ?, ?, ?) ON CONFLICT (month, backend, currency) DO UPDATE SET amount = amount + excluded.amount`,
      );
      for (const each of folded.notShared) notShared.run(each.month, each.backend, each.currency, each.amount, each.timeZone);
      db.prepare(`DELETE FROM ${this.#t("box_charges")} WHERE started_at < ?`).run(boundary);
      const peak = db.prepare(`INSERT INTO ${this.#t("box_month_peaks")} (month, holder, peak, time_zone) VALUES (?, ?, ?, ?) ON CONFLICT (month, holder) DO UPDATE SET peak = MAX(peak, excluded.peak)`);
      for (const each of folded.peaks) peak.run(each.month, each.holder, each.peak, each.timeZone);
      db.prepare(`DELETE FROM ${spans} WHERE ended_at IS NOT NULL AND ended_at <= ?`).run(boundary);
      db.prepare(`UPDATE ${spans} SET started_at = ? WHERE started_at < ?`).run(boundary, boundary);
      removed = db.prepare(`DELETE FROM ${lives} WHERE ended_at IS NOT NULL AND ended_at < ?`).run(boundary).changes;
      db.prepare(`DELETE FROM ${spans} WHERE life NOT IN (SELECT id FROM ${lives})`).run();
      db.prepare(`DELETE FROM ${failures} WHERE at < ? OR life NOT IN (SELECT id FROM ${lives})`).run(boundary);
      db.prepare(`DELETE FROM ${transfers} WHERE at < ? OR life NOT IN (SELECT id FROM ${lives})`).run(boundary);
      db.prepare(`UPDATE ${lives} SET folded_to = ? WHERE folded_to IS NULL OR folded_to < ?`).run(boundary, boundary);
      db.prepare(`INSERT INTO ${this.#t("box_stats_marks")} (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)`).run(LIVES_FROM, boundary);
    })();
    return removed;
  }

  #addMonth(row: MonthRow): void {
    const db = this.#db();
    const months = this.#t("box_months");
    const key = monthDbKey(row);
    const before = db.prepare(`SELECT ready, cost FROM ${months} WHERE month = ? AND holder = ? AND os = ? AND kind = ? AND backend = ? AND size = ? AND project = ?`).get(...key) as { ready: string | null; cost: string | null } | undefined;
    const ready = addedBins(before?.ready ? (JSON.parse(before.ready) as ReadyBins) : {}, row.ready);
    const cost: Record<string, number> = before?.cost ? (JSON.parse(before.cost) as Record<string, number>) : {};
    for (const [currency, amount] of Object.entries(row.cost)) addMoney(cost, currency, amount);
    const transferColumns = TRANSFER_WAYS.map((way) => TRANSFER_COLUMNS[way]);
    db.prepare(
      `INSERT INTO ${months} (month, holder, os, kind, backend, size, project, time_zone, made, from_cold, from_spare, from_warm, from_fork, failed_acquires, failed_starts, failed_releases, ${transferColumns.join(", ")}, box_ms, backfilled_ms, ready, cost, unpriced_ms, not_billed_ms, backend_name)
       VALUES (${Array(26).fill("?").join(", ")})
       ON CONFLICT (month, holder, os, kind, backend, size, project) DO UPDATE SET made = made + excluded.made, from_cold = from_cold + excluded.from_cold, from_spare = from_spare + excluded.from_spare,
         from_warm = from_warm + excluded.from_warm, from_fork = from_fork + excluded.from_fork, failed_acquires = failed_acquires + excluded.failed_acquires, failed_starts = failed_starts + excluded.failed_starts,
         failed_releases = failed_releases + excluded.failed_releases, ${transferColumns.map((column) => `${column} = ${column} + excluded.${column}`).join(", ")},
         box_ms = box_ms + excluded.box_ms, backfilled_ms = backfilled_ms + excluded.backfilled_ms, ready = excluded.ready,
         cost = excluded.cost, unpriced_ms = unpriced_ms + excluded.unpriced_ms, not_billed_ms = not_billed_ms + excluded.not_billed_ms, backend_name = COALESCE(excluded.backend_name, backend_name)`,
    ).run(
      ...key,
      row.timeZone,
      row.made,
      row.from.cold,
      row.from.spare,
      row.from.warm,
      row.from.fork,
      row.failed.acquires,
      row.failed.starts,
      row.failed.releases,
      ...TRANSFER_WAYS.map((way) => row.transfers[way]),
      row.boxMs,
      row.backfilledMs,
      Object.keys(ready).length ? JSON.stringify(ready) : null,
      Object.keys(cost).length ? JSON.stringify(cost) : null,
      row.unpricedMs,
      row.notBilledMs,
      short(row.backendName),
    );
  }

  months(): { readonly months: MonthRow[]; readonly peaks: MonthPeak[] } {
    const db = this.#db();
    const months = (db.prepare(`SELECT * FROM ${this.#t("box_months")} ORDER BY month`).all() as MonthDbRow[]).map(monthOf);
    const peaks = (db.prepare(`SELECT * FROM ${this.#t("box_month_peaks")} ORDER BY month`).all() as { month: string; holder: MonthPeak["holder"]; peak: number; time_zone: string }[]).map((row) => ({ month: row.month, holder: row.holder, peak: row.peak, timeZone: row.time_zone }));
    return { months, peaks };
  }

  charges(): { readonly charges: DayCharge[]; readonly monthCharges: MonthCharge[] } {
    const db = this.#db();
    const charges = (db.prepare(`SELECT * FROM ${this.#t("box_charges")} ORDER BY started_at, backend`).all() as ChargeRow[]).map(chargeOf);
    const monthCharges = (db.prepare(`SELECT * FROM ${this.#t("box_month_charges")} ORDER BY month, backend`).all() as { month: string; backend: string; currency: string; amount: number; time_zone: string }[]).map((row) => ({
      month: row.month,
      backend: row.backend,
      currency: row.currency,
      amount: row.amount,
      timeZone: row.time_zone,
    }));
    return { charges, monthCharges };
  }

  chargesCopiedTo(backend: string): number | null {
    return this.#mark(CHARGES_COPIED_TO + backend);
  }

  copyCharges(backend: string, days: readonly DayChargesRead[], copiedTo: number): void {
    const db = this.#db();
    const charges = this.#t("box_charges");
    db.transaction(() => {
      const forget = db.prepare(`DELETE FROM ${charges} WHERE backend = ? AND day = ?`);
      const add = db.prepare(`INSERT INTO ${charges} (backend, day, started_at, ended_at, currency, shared, amount) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (backend, day, currency, shared) DO UPDATE SET amount = amount + excluded.amount`);
      for (const day of days) {
        forget.run(backend, day.day);
        for (const charge of day.charges) if (charge.amount > 0) add.run(backend, day.day, day.start, day.end, charge.currency, charge.sharedAmongTheDaysBoxes ? 1 : 0, charge.amount);
      }
      db.prepare(`INSERT INTO ${this.#t("box_stats_marks")} (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value`).run(CHARGES_COPIED_TO + backend, copiedTo);
    })();
  }

  #backendNamesInEvents(): BackendName[] {
    return this.#db()
      .prepare(
        `SELECT backend, name FROM (SELECT l.backend, e.backend AS name, ROW_NUMBER() OVER (PARTITION BY l.backend ORDER BY e.at DESC, e.seq DESC) AS newest FROM ${this.#t("box_lives")} AS l JOIN ${this.#t("box_events")} AS e ON e.box = l.box WHERE l.backend IS NOT NULL AND e.backend IS NOT NULL) WHERE newest = 1 ORDER BY backend`,
      )
      .all() as BackendName[];
  }

  statsData(): StatsData {
    return { ...this.lives(-Infinity, Infinity), backendNamesInEvents: this.#backendNamesInEvents(), ...this.months(), ...this.charges(), backfilledAt: this.backfilledAt(), livesFrom: this.livesFrom() };
  }

}
