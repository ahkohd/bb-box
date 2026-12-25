import type { DoctorCheck, SizePart } from "../backends/types.ts";
import {
  BOX_EVENT_KINDS,
  EVENT_WORDS_BYTES,
  KEPT_AFTER_THE_END_MS,
  KEPT_FOR_A_BOX_MS,
  summarize,
  utf8Prefix,
  type Actor,
  type BoxEvent,
  type BoxEventKind,
  type BoxLog,
  type BoxLogView,
  type EndedBox,
  type EventsRead,
  type TransferredAway,
  type ObservedState,
  type Power,
} from "../core/box-log.ts";
import { withDerivedSystems, type LivesRead, type RecordSeen, type ReleasedSeen, type StatsData } from "../core/box-stats.ts";
import { SCHEMA, type AttachedFile } from "./attached-files.ts";
import { BOX_BACKEND_NAMES_MIGRATION, BOX_COST_MIGRATION, BOX_FAILURES_MIGRATION, BOX_LIVES_REUSE_MIGRATION, BOX_MADE_UNDER_MIGRATION, BOX_MONTHS_MIGRATION, BOX_NO_COST_MIGRATION, BOX_STATS_MIGRATION, BOX_TRANSFERS_MIGRATION, BoxStatsTables, SHARED_LIFE_CAP, storedFacts, type BackendInSettings, type WhatBackendsMake } from "./box-stats-store.ts";
import { PRODUCT } from "../brand.ts";
import { addDays, civilOf, longMoment, startOfCivil } from "../core/calendar.ts";
import { DEFAULT_DAYS } from "./stats.ts";

const thousands = (value: number) => value.toLocaleString("en-GB");

const HOUR_MS = 3_600_000;

function boxHoursWords(ms: number): string {
  const rounded = Math.round((ms / HOUR_MS) * 10) / 10;
  if (rounded === 0) return "under 0.1 box hours";
  return `${rounded.toLocaleString("en-GB", { maximumFractionDigits: 1, minimumFractionDigits: 1 })} box ${rounded === 1 ? "hour" : "hours"}`;
}

const FIELD_WORDS: Readonly<Record<"backend" | "os", string>> = { backend: "backend", os: "OS" };

export const BOX_LOG_GAPS_KEY = "box-log/gaps";
const WHY_BYTES = 256;
const SHORT_BYTES = 128;

const FIRST_EVENT_KINDS = [
  "made",
  "ready",
  "start-asked",
  "started",
  "start-failed",
  "stop-asked",
  "stopped",
  "stop-failed",
  "stopped-unasked",
  "resize-asked",
  "resized",
  "resize-failed",
  "release-asked",
  "released",
  "release-failed",
  "forgotten",
] as const;

export const STORED_EVENT_KINDS = [
  ...FIRST_EVENT_KINDS,
  "snapshot-taken",
  "snapshot-failed",
  "restore-asked",
  "restored",
  "restore-failed",
  "restored-outside",
  "restore-outside-failed",
  "restore-outside-running",
  "fork-asked",
  "forked",
  "fork-failed",
  "snapshot-deleted",
  "snapshot-kept",
  "snapshot-unkept",
  "snapshot-lost",
  "snapshot-unavailable",
  "held-copy-made",
  "held-copy-started",
] as const;

export const IDENTITY_EVENT_KINDS = [...STORED_EVENT_KINDS, "identity-reset", "enrolled-again"] as const;

export const TRANSFER_EVENT_KINDS = [...IDENTITY_EVENT_KINDS, "transferred"] as const;

export const ENDING_EVENT_KINDS = [...TRANSFER_EVENT_KINDS, "acquire-failed", "gone"] as const;

const eventsTable = (name: string, kinds: readonly string[]) => `CREATE TABLE ${SCHEMA}.${name} (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    box TEXT NOT NULL CHECK(length(CAST(box AS BLOB)) <= ${SHORT_BYTES}),
    thread TEXT NOT NULL CHECK(length(CAST(thread AS BLOB)) <= ${SHORT_BYTES}),
    name TEXT NOT NULL CHECK(length(CAST(name AS BLOB)) <= ${SHORT_BYTES}),
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN (${kinds.map((kind) => `'${kind}'`).join(", ")})),
    who TEXT NOT NULL CHECK(who IN ('person', 'agent', 'command', 'bb-box', 'outside', 'unknown')),
    agent TEXT CHECK(agent IS NULL OR length(CAST(agent AS BLOB)) <= ${SHORT_BYTES}),
    why TEXT CHECK(why IS NULL OR length(CAST(why AS BLOB)) <= ${WHY_BYTES}),
    words TEXT CHECK(words IS NULL OR length(CAST(words AS BLOB)) <= ${EVENT_WORDS_BYTES}),
    observed TEXT CHECK(observed IS NULL OR observed IN ('running', 'stopped', 'gone', 'unknown')),
    observed_at INTEGER,
    observed_from TEXT CHECK(observed_from IS NULL OR length(CAST(observed_from AS BLOB)) <= ${SHORT_BYTES}),
    parts TEXT CHECK(parts IS NULL OR length(CAST(parts AS BLOB)) <= ${SHORT_BYTES}),
    backend TEXT CHECK(backend IS NULL OR length(CAST(backend AS BLOB)) <= ${SHORT_BYTES}),
    state TEXT CHECK(state IS NULL OR length(CAST(state AS BLOB)) <= ${SHORT_BYTES})
  )`;

export const BOX_LOG_MIGRATIONS: readonly string[] = [
  eventsTable("box_events", FIRST_EVENT_KINDS),
  `CREATE INDEX ${SCHEMA}.box_events_by_box ON box_events(box, kind, seq)`,
  `CREATE INDEX ${SCHEMA}.box_events_by_time ON box_events(at)`,
  [
    eventsTable("box_events_070", STORED_EVENT_KINDS),
    `INSERT INTO ${SCHEMA}.box_events_070 SELECT * FROM ${SCHEMA}.box_events`,
    `DROP TABLE ${SCHEMA}.box_events`,
    `ALTER TABLE ${SCHEMA}.box_events_070 RENAME TO box_events`,
    `CREATE INDEX ${SCHEMA}.box_events_by_box ON box_events(box, kind, seq)`,
    `CREATE INDEX ${SCHEMA}.box_events_by_time ON box_events(at)`,
  ].join(";\n"),
  [
    eventsTable("box_events_identity", IDENTITY_EVENT_KINDS),
    `INSERT INTO ${SCHEMA}.box_events_identity SELECT * FROM ${SCHEMA}.box_events`,
    `DROP TABLE ${SCHEMA}.box_events`,
    `ALTER TABLE ${SCHEMA}.box_events_identity RENAME TO box_events`,
    `CREATE INDEX ${SCHEMA}.box_events_by_box ON box_events(box, kind, seq)`,
    `CREATE INDEX ${SCHEMA}.box_events_by_time ON box_events(at)`,
  ].join(";\n"),
  [
    eventsTable("box_events_transfer", TRANSFER_EVENT_KINDS),
    `INSERT INTO ${SCHEMA}.box_events_transfer SELECT * FROM ${SCHEMA}.box_events`,
    `DROP TABLE ${SCHEMA}.box_events`,
    `ALTER TABLE ${SCHEMA}.box_events_transfer RENAME TO box_events`,
    `CREATE INDEX ${SCHEMA}.box_events_by_box ON box_events(box, kind, seq)`,
    `CREATE INDEX ${SCHEMA}.box_events_by_time ON box_events(at)`,
  ].join(";\n"),
  [
    eventsTable("box_events_ending", ENDING_EVENT_KINDS),
    `INSERT INTO ${SCHEMA}.box_events_ending SELECT * FROM ${SCHEMA}.box_events`,
    `DROP TABLE ${SCHEMA}.box_events`,
    `ALTER TABLE ${SCHEMA}.box_events_ending RENAME TO box_events`,
    `CREATE INDEX ${SCHEMA}.box_events_by_box ON box_events(box, kind, seq)`,
    `CREATE INDEX ${SCHEMA}.box_events_by_time ON box_events(at)`,
  ].join(";\n"),
  BOX_STATS_MIGRATION,
  BOX_MONTHS_MIGRATION,
  BOX_FAILURES_MIGRATION,
  BOX_MADE_UNDER_MIGRATION,
  BOX_COST_MIGRATION,
  BOX_TRANSFERS_MIGRATION,
  BOX_BACKEND_NAMES_MIGRATION,
  BOX_NO_COST_MIGRATION,
  `ALTER TABLE ${SCHEMA}.box_events ADD COLUMN agent_words TEXT CHECK(agent_words IS NULL OR length(CAST(agent_words AS BLOB)) <= ${EVENT_WORDS_BYTES})`,
  BOX_LIVES_REUSE_MIGRATION,
];

export const ATTACHED_ROW_CAP = 20_000;
export const SHARED_ROW_CAP = 1_000;
const MOST_LIVES = 50_000;
const STATS_BYTES = 12 * 1024 * 1024;
const MEASURED_BYTES_PER_LIFE = 656;
export const ATTACHED_LIFE_CAP = Math.min(MOST_LIVES, Math.floor(STATS_BYTES / MEASURED_BYTES_PER_LIFE));
const PRUNE_TO_SHARE = 0.6;
const FULL_PRUNE_TO_SHARE = PRUNE_TO_SHARE / 2;
const FOLD = "box_stats_fold";

class FoldLostTheWrite extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export function machineTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

interface Row {
  seq: number;
  box: string;
  thread: string;
  name: string;
  at: number;
  kind: BoxEventKind;
  who: Actor["is"];
  agent: string | null;
  why: string | null;
  words: string | null;
  agent_words: string | null;
  observed: ObservedState | null;
  observed_at: number | null;
  observed_from: string | null;
  parts: string | null;
  backend: string | null;
  state: string | null;
  power: Power | null;
  facts: string | null;
}

function actorOf(row: Row): Actor {
  switch (row.who) {
    case "agent":
      return { is: "agent", threadId: row.agent ?? "" };
    case "bb-box":
      return { is: "bb-box", why: row.why ?? "" };
    default:
      return { is: row.who };
  }
}

function eventOf(row: Row): BoxEvent {
  return {
    seq: row.seq,
    box: row.box,
    thread: row.thread,
    name: row.name,
    at: row.at,
    kind: row.kind,
    by: actorOf(row),
    words: row.words,
    ...(row.agent_words === null ? {} : { agentWords: row.agent_words }),
    observed: row.observed && row.observed_at !== null ? { state: row.observed, at: row.observed_at, from: row.observed_from ?? "" } : null,
    parts: row.parts ? (row.parts.split(",") as SizePart[]) : null,
    backend: row.backend,
    state: row.state,
    power: row.power,
    facts: row.facts ? JSON.parse(row.facts) : null,
  };
}

function shownEvent(row: Row): BoxEvent {
  const { facts: _held, ...shown } = eventOf(row);
  return shown;
}

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function short(text: string | null | undefined, bytes = SHORT_BYTES): string | null {
  return text === null || text === undefined ? null : utf8Prefix(text, bytes);
}

export interface WriteFailures {
  readonly count: number;
  readonly firstAt: number;
  readonly lastAt: number;
  readonly lastError: string;
}

export interface FoldFailures {
  readonly count: number;
  readonly firstAt: number;
  readonly lastAt: number;
  readonly lastError: string;
}

export interface BoxLogStoreDeps {
  readonly file: AttachedFile;
  readonly now?: () => number;
  readonly rowCap?: number;
  readonly lifeCap?: number;
  readonly timeZone?: () => string;
  readonly gaps?: Readonly<Record<string, number>>;
  readonly gapsChanged?: (gaps: Readonly<Record<string, number>>) => void;
  readonly logError?: (operation: string, error: unknown) => void;
}

export class BoxLogStore implements BoxLog {
  readonly #file: AttachedFile;
  readonly #now: () => number;
  readonly #rowCap: number;
  readonly #lifeCap: number;
  readonly #timeZone: () => string;
  readonly #stats: BoxStatsTables;
  readonly #gaps: Map<string, number>;
  readonly #gapsChanged: (gaps: Readonly<Record<string, number>>) => void;
  readonly #logError: (operation: string, error: unknown) => void;
  #failures: WriteFailures | null = null;
  #foldFailures: FoldFailures | null = null;
  #rows: number | null = null;

  constructor(deps: BoxLogStoreDeps) {
    this.#file = deps.file;
    this.#now = deps.now ?? Date.now;
    this.#rowCap = deps.rowCap ?? (deps.file.attached ? ATTACHED_ROW_CAP : SHARED_ROW_CAP);
    this.#lifeCap = deps.lifeCap ?? (deps.file.attached ? ATTACHED_LIFE_CAP : SHARED_LIFE_CAP);
    this.#timeZone = deps.timeZone ?? machineTimeZone;
    this.#stats = new BoxStatsTables(deps.file);
    this.#gaps = new Map(Object.entries(deps.gaps ?? {}));
    this.#gapsChanged = deps.gapsChanged ?? (() => {});
    this.#logError = deps.logError ?? (() => {});
  }

  get file(): AttachedFile {
    return this.#file;
  }

  get failures(): WriteFailures | null {
    return this.#failures;
  }

  get foldFailures(): FoldFailures | null {
    return this.#foldFailures;
  }

  #table(): string {
    return this.#file.table("box_events");
  }

  record(event: BoxEvent): void {
    try {
      if (this.#file.problem) throw new Error(this.#file.problem);
      this.#insert(event);
    } catch (error) {
      this.#failed(event, error);
    }
  }

  #insert(event: BoxEvent): void {
    const db = this.#file.db();
    const by = event.by;
    const values = [
      event.box,
      event.thread,
      short(event.name),
      event.at,
      event.kind,
      by.is,
      by.is === "agent" ? short(by.threadId) : null,
      by.is === "bb-box" ? short(by.why, WHY_BYTES) : null,
      short(event.words, EVENT_WORDS_BYTES),
      event.observed?.state ?? null,
      event.observed?.at ?? null,
      short(event.observed?.from),
      event.parts?.length ? event.parts.join(",") : null,
      short(event.backend),
      short(event.state),
      event.power ?? null,
      storedFacts(event.facts),
      short(event.agentWords, EVENT_WORDS_BYTES),
    ];
    const insert = () => {
      const result = db
        .prepare(
          `INSERT INTO ${this.#table()} (box, thread, name, at, kind, who, agent, why, words, observed, observed_at, observed_from, parts, backend, state, power, facts, agent_words) VALUES (${values.map(() => "?").join(", ")})`,
        )
        .run(...values);
      if (event.kind === "made") this.#recordLifeStart(event.box, Number(result.lastInsertRowid));
    };
    const folding = db.transaction(() => {
      insert();
      this.#fold(event);
    });
    const alone = db.transaction(insert);
    const write = () => {
      try {
        folding();
      } catch (error) {
        if (!(error instanceof FoldLostTheWrite)) throw error;
        this.#foldFailed(error.cause);
        alone();
      }
    };
    try {
      write();
    } catch (error) {
      if (!(error instanceof Error && /full/i.test(error.message))) throw error;
      this.#makeRoom();
      write();
    }
    this.#rows = this.#rows === null ? this.#count() : this.#rows + 1;
    if (this.#rows > this.#rowCap) this.#trim(this.#rows - Math.floor(this.#rowCap * PRUNE_TO_SHARE));
  }

  #fold(event: BoxEvent): void {
    const db = this.#file.db();
    db.exec(`SAVEPOINT ${FOLD}`);
    try {
      this.#stats.fold(event, this.#now());
      db.exec(`RELEASE ${FOLD}`);
    } catch (error) {
      if (!db.inTransaction) throw new FoldLostTheWrite(error);
      db.exec(`ROLLBACK TO ${FOLD}`);
      db.exec(`RELEASE ${FOLD}`);
      this.#foldFailed(error);
    }
  }

  #foldFailed(error: unknown): void {
    const at = this.#now();
    if (this.#foldFailures === null) this.#logError("fold an event into box stats", error);
    this.#foldFailures = {
      count: (this.#foldFailures?.count ?? 0) + 1,
      firstAt: this.#foldFailures?.firstAt ?? at,
      lastAt: at,
      lastError: error instanceof Error ? error.message : String(error),
    };
  }

  #failed(event: BoxEvent, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const at = this.#now();
    const first = this.#failures === null;
    this.#failures = { count: (this.#failures?.count ?? 0) + 1, firstAt: this.#failures?.firstAt ?? at, lastAt: at, lastError: message };
    if (first) this.#logError("write the box log", error);
    this.#gaps.set(event.box, Math.max(event.at, at));
    this.#gapsChanged(Object.fromEntries(this.#gaps));
  }

  #count(): number {
    return (this.#file.db().prepare(`SELECT COUNT(*) AS count FROM ${this.#table()}`).get() as { count: number }).count;
  }

  #makeRoom(): void {
    this.#foldMonths();
    const count = this.#count();
    this.#trim(Math.max(1, count - Math.floor(count * FULL_PRUNE_TO_SHARE)));
  }

  #trim(rows: number): void {
    const db = this.#file.db();
    const table = this.#table();
    const superseded = db
      .prepare(`DELETE FROM ${table} WHERE seq IN (SELECT seq FROM ${table} AS e WHERE seq < (SELECT MAX(seq) FROM ${table} AS f WHERE f.box = e.box AND f.kind = e.kind) ORDER BY seq LIMIT ?)`)
      .run(rows).changes;
    if (superseded < rows) db.prepare(`DELETE FROM ${table} WHERE seq IN (SELECT seq FROM ${table} ORDER BY seq LIMIT ?)`).run(rows - superseded);
    this.#rows = this.#count();
  }

  #lifeStartMark(boxId: string): number {
    try {
      const row = this.#file
        .db()
        .prepare(`SELECT value FROM ${this.#file.table("box_stats_marks")} WHERE name = ?`)
        .get(`life-start:${boxId}`) as { value: number } | undefined;
      return row?.value ?? 0;
    } catch {
      return 0;
    }
  }

  #recordLifeStart(boxId: string, madeSeq: number): void {
    try {
      const db = this.#file.db();
      const table = this.#table();
      const mark = this.#lifeStartMark(boxId);
      const endedEvent = db
        .prepare(`SELECT 1 AS hit FROM ${table} WHERE box = ? AND seq >= ? AND seq < ? AND kind IN ('released', 'forgotten', 'acquire-failed', 'gone') LIMIT 1`)
        .get(boxId, mark, madeSeq) as { hit: number } | undefined;
      const endedLife = endedEvent
        ? endedEvent
        : (db
            .prepare(`SELECT 1 AS hit FROM ${this.#file.table("box_lives")} WHERE box = ? AND (ended IS NOT NULL OR gone_at IS NOT NULL) ORDER BY id DESC LIMIT 1`)
            .get(boxId) as { hit: number } | undefined);
      if (!endedLife) return;
      db.prepare(
        `INSERT INTO ${this.#file.table("box_stats_marks")} (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)`,
      ).run(`life-start:${boxId}`, madeSeq);
    } catch {
      return;
    }
  }

  #currentLifeStartSeq(boxId: string): number {
    const mark = this.#lifeStartMark(boxId);
    const table = this.#table();
    const ended = this.#file
      .db()
      .prepare(
        `SELECT MAX(e.seq) AS seq FROM ${table} AS e WHERE e.box = ? AND e.kind IN ('released', 'forgotten', 'acquire-failed', 'gone') AND EXISTS (SELECT 1 FROM ${table} AS m WHERE m.box = e.box AND m.kind = 'made' AND m.seq > e.seq)`,
      )
      .get(boxId) as { seq: number | null };
    if (ended.seq === null) return mark;
    const made = this.#file
      .db()
      .prepare(`SELECT MIN(seq) AS seq FROM ${table} WHERE box = ? AND kind = 'made' AND seq > ?`)
      .get(boxId, ended.seq) as { seq: number | null };
    return Math.max(mark, made.seq ?? 0);
  }

  #latestOfEach(boxId: string): Map<BoxEventKind, BoxEvent> {
    const table = this.#table();
    const startSeq = this.#currentLifeStartSeq(boxId);
    const rows = this.#file.db().prepare(`SELECT * FROM ${table} WHERE seq IN (SELECT MAX(seq) FROM ${table} WHERE box = ? AND seq >= ? GROUP BY kind)`).all(boxId, startSeq) as Row[];
    return new Map(rows.map((row) => [row.kind, eventOf(row)]));
  }

  latestOfEach(boxId: string): Map<BoxEventKind, BoxEvent> {
    if (this.#file.problem) return new Map();
    try {
      return this.#latestOfEach(boxId);
    } catch (error) {
      this.#logError("read the box log", error);
      return new Map();
    }
  }

  latest(boxId: string, kinds: readonly BoxEventKind[]): BoxEvent | null {
    if (this.#file.problem) return null;
    try {
      const startSeq = this.#currentLifeStartSeq(boxId);
      const row = this.#file
        .db()
        .prepare(`SELECT * FROM ${this.#table()} WHERE box = ? AND seq >= ? AND kind IN (${kinds.map(() => "?").join(", ")}) ORDER BY seq DESC LIMIT 1`)
        .get(boxId, startSeq, ...kinds) as Row | undefined;
      return row ? eventOf(row) : null;
    } catch (error) {
      this.#logError("read the box log", error);
      return null;
    }
  }

  transferredAway(threadId: string, ref: string): TransferredAway | null {
    if (this.#file.problem) return null;
    try {
      const row = this.#file
        .db()
        .prepare(`SELECT box, name FROM ${this.#table()} WHERE kind = 'transferred' AND thread = ? AND (box = ? OR name = ?) ORDER BY seq DESC LIMIT 1`)
        .get(threadId, ref, ref) as { box: string; name: string } | undefined;
      return row ?? null;
    } catch (error) {
      this.#logError("read the box log", error);
      return null;
    }
  }

  events(boxId: string): BoxEvent[] {
    return this.newestEvents(boxId, null)?.events ?? [];
  }

  newestEvents(boxId: string, most: number | null): EventsRead | null {
    if (this.#file.problem) return null;
    try {
      const db = this.#file.db();
      const table = this.#table();
      const startSeq = this.#currentLifeStartSeq(boxId);
      const rows = (most === null
        ? db.prepare(`SELECT * FROM ${table} WHERE box = ? AND seq >= ? ORDER BY seq`).all(boxId, startSeq)
        : db.prepare(`SELECT * FROM (SELECT * FROM ${table} WHERE box = ? AND seq >= ? ORDER BY seq DESC LIMIT ?) ORDER BY seq`).all(boxId, startSeq, most)) as Row[];
      const total = most === null || rows.length < most ? rows.length : (db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE box = ? AND seq >= ?`).get(boxId, startSeq) as { count: number }).count;
      return { events: rows.map(shownEvent), total };
    } catch (error) {
      this.#logError("read the box log", error);
      return null;
    }
  }

  view(boxId: string): BoxLogView {
    return summarize(this.latestOfEach(boxId), this.#gaps.get(boxId) ?? null);
  }

  ended(boxId: string): EndedBox | null {
    const last = this.latest(boxId, BOX_EVENT_KINDS);
    if (!last || (last.kind !== "released" && last.kind !== "forgotten") || this.#now() - last.at > KEPT_AFTER_THE_END_MS) return null;
    if ((this.#gaps.get(boxId) ?? -Infinity) >= last.at) return null;
    return { box: last.box, thread: last.thread, name: last.name, how: last.kind, at: last.at, by: last.by.is === "unknown" ? null : last.by, backend: last.backend ?? null, state: last.state ?? null };
  }

  prune(live: ReadonlySet<string>): number {
    try {
      const db = this.#file.db();
      const table = this.#table();
      const now = this.#now();
      let removed = 0;
      db.transaction(() => {
        removed += db
          .prepare(`DELETE FROM ${table} WHERE box IN (SELECT box FROM ${table} AS e WHERE kind IN ('released', 'forgotten') AND at < ? AND seq = (SELECT MAX(seq) FROM ${table} AS f WHERE f.box = e.box))`)
          .run(now - KEPT_AFTER_THE_END_MS).changes;
        const old = db.prepare(`SELECT seq, box, kind FROM ${table} WHERE at < ?`).all(now - KEPT_FOR_A_BOX_MS) as { seq: number; box: string; kind: string }[];
        const remove = db.prepare(`DELETE FROM ${table} WHERE seq = ?`);
        const newest = db.prepare(`SELECT MAX(seq) AS seq FROM ${table} WHERE box = ? AND kind = ?`);
        for (const row of old) {
          if (live.has(row.box) && (newest.get(row.box, row.kind) as { seq: number }).seq === row.seq) continue;
          removed += remove.run(row.seq).changes;
        }
      })();
      for (const [box, at] of this.#gaps) if (!live.has(box) && now - at > KEPT_FOR_A_BOX_MS) this.#gaps.delete(box);
      this.#rows = null;
      this.#foldMonths();
      return removed;
    } catch (error) {
      this.#logError("prune the box log", error);
      return 0;
    }
  }

  #foldMonths(): void {
    try {
      this.#stats.foldMonths(this.#now(), this.#lifeCap, this.#timeZone());
    } catch (error) {
      this.#logError("fold box stats into months", error);
    }
  }

  statsBackfilledAt(): number | null {
    if (this.#file.problem) return null;
    try {
      return this.#stats.backfilledAt();
    } catch (error) {
      this.#logError("read box stats", error);
      return null;
    }
  }

  reconcile(records: readonly RecordSeen[], released: () => readonly ReleasedSeen[], listedAt: number, inSettings: readonly BackendInSettings[] = [], made?: WhatBackendsMake): void {
    this.#stats.reconcile(records, released, listedAt, this.#now(), inSettings, made);
  }

  lives(from: number, until: number): LivesRead {
    return this.#stats.lives(from, until);
  }

  statsData(): StatsData {
    if (this.#file.problem) throw new Error(this.#file.problem);
    return withDerivedSystems(this.#stats.statsData());
  }

  get timeZone(): string {
    return this.#timeZone();
  }

  #withNothingKnownLately(field: "backend" | "os"): string | null {
    const now = this.#now();
    const timeZone = this.#timeZone();
    const from = startOfCivil(addDays(civilOf(now, timeZone), 1 - DEFAULT_DAYS), timeZone);
    const { lives, ms } = this.#stats.withNothingKnown(field, from, now);
    if (ms <= 0) return null;
    return `In the last ${DEFAULT_DAYS} days, ${thousands(lives)} box ${lives === 1 ? "life" : "lives"} with no known ${FIELD_WORDS[field]} ran for ${boxHoursWords(ms)}, so box stats show ${lives === 1 ? "it" : "them"} under "Not known".`;
  }

  #statsCheck(): DoctorCheck {
    const missed = this.#foldFailures;
    const fix = `Check that BB's data folder has room and that ${PRODUCT}'s files in it are writable. The sweep corrects box stats from the box records within a few minutes.`;
    if (missed) {
      return {
        id: "box-stats",
        name: "Box stats",
        status: "warn",
        detail: `Box stats missed ${thousands(missed.count)} ${missed.count === 1 ? "event" : "events"}, from ${longMoment(missed.firstAt)} to ${longMoment(missed.lastAt)}: ${sentence(missed.lastError)} The box log kept them.`,
        fix,
      };
    }
    if (this.#file.problem) return { id: "box-stats", name: "Box stats", status: "fail", detail: `${PRODUCT} keeps no box stats, as its box log is not set up: ${sentence(this.#file.problem)}`, fix };
    try {
      const { lives, spans } = this.#stats.counts();
      const backfilled = this.#stats.backfilledAt();
      const since = backfilled === null ? "The sweep reads the box records into them when it first runs." : `Counts are complete from ${longMoment(backfilled)}.`;
      const notKnown = (["backend", "os"] as const).flatMap((field) => this.#withNothingKnownLately(field) ?? []);
      return { id: "box-stats", name: "Box stats", status: "ok", detail: [`${thousands(lives)} box ${lives === 1 ? "life" : "lives"} and ${thousands(spans)} ${spans === 1 ? "stretch" : "stretches"} of running time, at most ${thousands(this.#lifeCap)} lives.`, since, ...notKnown].join(" "), fix: null };
    } catch (error) {
      return { id: "box-stats", name: "Box stats", status: "fail", detail: `${PRODUCT} could not read its box stats: ${sentence(error instanceof Error ? error.message : String(error))}`, fix };
    }
  }

  checks(): DoctorCheck[] {
    return [...this.#logChecks(), this.#statsCheck()];
  }

  #logChecks(): DoctorCheck[] {
    const file = this.#file;
    const where = file.attached ? `${file.spec.file}, attached to ${PRODUCT}'s database` : `${PRODUCT}'s database, as ${file.refusal ? `its handle refused to attach ${file.spec.file}: ${file.refusal}` : "it could not attach its own file"}`;
    const failures = this.#failures;
    if (failures) {
      return [
        {
          id: "box-log",
          name: "Box log",
          status: "fail",
          detail: `${PRODUCT} could not write ${failures.count} ${failures.count === 1 ? "event" : "events"} to its box log in ${where}, from ${new Date(failures.firstAt).toISOString()} to ${new Date(failures.lastAt).toISOString()}: ${sentence(failures.lastError)} Boxes, stops, starts and releases still work, and pages say nothing the log would have said about those boxes.`,
          fix: `Check that BB's data folder has room and that ${PRODUCT}'s files in it are writable, then restart ${PRODUCT}.`,
        },
      ];
    }
    if (file.problem) {
      return [{ id: "box-log", name: "Box log", status: "fail", detail: `${PRODUCT} could not set up its box log in ${where}: ${sentence(file.problem)}`, fix: `Check that BB's data folder has room and that ${PRODUCT}'s files in it are writable, then restart ${PRODUCT}.` }];
    }
    let rows: number | null = null;
    try {
      rows = this.#count();
    } catch {
      rows = null;
    }
    const used = file.usedBytes();
    const cap = (() => {
      try {
        return file.capBytes();
      } catch {
        return null;
      }
    })();
    const capWords = cap !== null ? `${(cap / 1024 / 1024).toFixed(1)} MB` : "unknown";
    const size = used !== null ? `, ${Math.ceil(used / 1024)} KB used of its cap of ${capWords}` : `, at most ${this.#rowCap} events, in a file capped at ${capWords}`;
    return [
      {
        id: "box-log",
        name: "Box log",
        status: file.attached ? "ok" : "warn",
        detail: `Who stopped, started and released each box, and when, in ${where}: ${rows ?? "an unknown number of"} events${size}.`,
        fix: file.attached ? null : `Nothing is lost: the box log keeps fewer events in ${PRODUCT}'s database.`,
      },
    ];
  }
}
