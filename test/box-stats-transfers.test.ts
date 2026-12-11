import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { BY_COMMAND, type BoxEvent, type BoxEventKind, type BoxFacts } from "../src/core/box-log.ts";
import { OPERATOR, SPARES } from "../src/core/boxes.ts";
import { parseDayKey } from "../src/core/calendar.ts";
import { statsReport, type HolderStats, type StatsQuery } from "../src/core/stats-report.ts";
import { openBoxFiles } from "../src/plugin/attached-files.ts";
import { BOX_LOG_MIGRATIONS, BoxLogStore } from "../src/plugin/box-log-store.ts";
import { BOX_TRANSFERS_MIGRATION } from "../src/plugin/box-stats-store.ts";
import { boxStats, statsText } from "../src/plugin/stats.ts";
import { tempDir } from "./helpers.ts";
import { storage } from "./box-files.ts";

const THREAD = "thr_one";
const OTHER = "thr_two";
const at = (text: string) => Date.parse(text);
const day = (text: string) => parseDayKey(text)!;

const FACTS: BoxFacts = { backend: "fake", kind: "linux", os: "linux", size: { cores: 2, memoryMiB: 4096, diskGiB: 20, gpu: "none" }, thread: THREAD, project: "prj_one", from: "cold" };

function event(box: string, when: number, kind: BoxEventKind, more: Partial<BoxEvent> = {}): BoxEvent {
  return { box, thread: THREAD, name: "amber-fox", at: when, kind, by: BY_COMMAND, ...more };
}

function world() {
  const source = storage(tempDir("box-stats-transfers"));
  const files = openBoxFiles(source, { log: BOX_LOG_MIGRATIONS, history: [] });
  const clock = { now: at("2026-12-10T12:00:00Z") };
  const log = new BoxLogStore({ file: files.log, now: () => clock.now, timeZone: () => "UTC" });
  const made = (box: string, when: number, facts: Partial<BoxFacts> = {}) => {
    log.record(event(box, when, "made", { thread: facts.thread ?? THREAD, power: "running", facts: { ...FACTS, ...facts } }));
    log.record(event(box, when + 30_000, "ready", { thread: facts.thread ?? THREAD }));
  };
  const transferred = (box: string, when: number, from: string, to: string, project: string | null = null) => log.record(event(box, when, "transferred", { thread: from, facts: { thread: to, project } }));
  const query = (more: Partial<StatsQuery> = {}): StatsQuery => ({ from: day("2026-12-01"), to: day("2026-12-10"), by: "month", group: null, filters: {}, ...more });
  const report = (more: Partial<StatsQuery> = {}) => statsReport(log.statsData(), query(more), clock.now, "UTC");
  return { log, clock, made, transferred, report, source };
}

const holderOf = (report: { readonly holders: readonly HolderStats[] }, holder: HolderStats["holder"]) => report.holders.find((each) => each.holder === holder)!;

function busyWorld() {
  const w = world();
  w.made("bxa", at("2026-12-02T09:00:00Z"));
  w.transferred("bxa", at("2026-12-02T10:00:00Z"), THREAD, OTHER, "prj_two");
  w.made("bxb", at("2026-12-03T09:00:00Z"), { backend: "other", kind: "macos", os: "macos" });
  w.transferred("bxb", at("2026-12-03T10:00:00Z"), THREAD, OPERATOR);
  w.transferred("bxb", at("2026-12-04T10:00:00Z"), OPERATOR, OTHER, "prj_two");
  w.made("bxspare", at("2026-12-05T09:00:00Z"), { thread: SPARES, project: null });
  w.transferred("bxspare", at("2026-12-05T10:00:00Z"), SPARES, OPERATOR);
  w.made("bxsame", at("2026-12-06T09:00:00Z"));
  w.transferred("bxsame", at("2026-12-06T10:00:00Z"), THREAD, THREAD, "prj_one");
  return w;
}

test("a transfer counts once, under the holder that gave the box, as thread to thread, thread to your machines or your machines to a thread; a spare claim and a transfer to the same thread are not transfers (#1604)", () => {
  const w = busyWorld();
  const report = w.report();
  assert.deepEqual(holderOf(report, "threads").totals.transfers, { threadToThread: 1, threadToMachines: 1, machinesToThread: 0 });
  assert.deepEqual(holderOf(report, "machines").totals.transfers, { threadToThread: 0, threadToMachines: 0, machinesToThread: 1 });
  assert.deepEqual(holderOf(report, "spares").totals.transfers, { threadToThread: 0, threadToMachines: 0, machinesToThread: 0 });
  assert.deepEqual(holderOf(report, "threads").allTime.transfers, { threadToThread: 1, threadToMachines: 1, machinesToThread: 0 });
  const byDay = w.report({ by: "day" });
  const days = (holder: HolderStats) => holder.periods.filter((period) => Object.values(period.totals.transfers).some(Boolean)).map((period) => [period.start, period.totals.transfers]);
  assert.deepEqual(days(holderOf(byDay, "threads")), [
    ["2026-12-02", { threadToThread: 1, threadToMachines: 0, machinesToThread: 0 }],
    ["2026-12-03", { threadToThread: 0, threadToMachines: 1, machinesToThread: 0 }],
  ]);
  assert.deepEqual(days(holderOf(byDay, "machines")), [["2026-12-04", { threadToThread: 0, threadToMachines: 0, machinesToThread: 1 }]]);
});

test("the backend, OS and project filters keep a transfer by its box's backend and OS and the giver's project (#1604)", () => {
  const w = busyWorld();
  const threadsWith = (filters: StatsQuery["filters"]) => holderOf(w.report({ filters }), "threads").totals.transfers;
  const machinesWith = (filters: StatsQuery["filters"]) => holderOf(w.report({ filters }), "machines").totals.transfers;
  assert.deepEqual(threadsWith({ backend: "fake" }), { threadToThread: 1, threadToMachines: 0, machinesToThread: 0 }, "the backend filter");
  assert.deepEqual(threadsWith({ backend: "other" }), { threadToThread: 0, threadToMachines: 1, machinesToThread: 0 });
  assert.deepEqual(threadsWith({ os: "macos" }), { threadToThread: 0, threadToMachines: 1, machinesToThread: 0 }, "the OS filter");
  assert.deepEqual(machinesWith({ os: "linux" }), { threadToThread: 0, threadToMachines: 0, machinesToThread: 0 });
  assert.deepEqual(threadsWith({ project: "prj_one" }), { threadToThread: 1, threadToMachines: 1, machinesToThread: 0 }, "the project filter takes the giver's project");
  assert.deepEqual(threadsWith({ project: "prj_two" }), { threadToThread: 0, threadToMachines: 0, machinesToThread: 0 }, "not the receiver's");
  assert.deepEqual(machinesWith({ project: "prj_two" }), { threadToThread: 0, threadToMachines: 0, machinesToThread: 0 });
});

test("grouped by thread, a transfer counts under the thread that handed the box on; grouped by OS, under its box's OS (#1604)", () => {
  const w = busyWorld();
  const groups = (group: StatsQuery["group"], holder: HolderStats["holder"]) => holderOf(w.report({ group }), holder).groups!.map((each) => [each.key, each.totals.transfers] as const);
  assert.deepEqual(new Map(groups("thread", "threads")).get(THREAD), { threadToThread: 1, threadToMachines: 1, machinesToThread: 0 });
  assert.deepEqual(new Map(groups("thread", "threads")).get(OTHER), { threadToThread: 0, threadToMachines: 0, machinesToThread: 0 }, "the receiver handed nothing on");
  assert.deepEqual(new Map(groups("thread", "machines")).get(OPERATOR), { threadToThread: 0, threadToMachines: 0, machinesToThread: 1 });
  assert.deepEqual(new Map(groups("os", "threads")).get("macos"), { threadToThread: 0, threadToMachines: 1, machinesToThread: 0 });
  assert.deepEqual(new Map(groups("os", "threads")).get("linux"), { threadToThread: 1, threadToMachines: 0, machinesToThread: 0 });
  const byDay = holderOf(w.report({ group: "project", by: "day" }), "threads").periods.find((period) => period.start === "2026-12-02")!;
  const byProject = new Map(byDay.groups!.map((each) => [each.key, each.totals.transfers.threadToThread] as const));
  assert.deepEqual([byProject.get("prj_one"), byProject.get("prj_two")], [1, 0], "a period's groups count them too, under the giver's project");
});

test("transfers outlast their lives: the month fold keeps them by month, and stats still count them (#1604)", () => {
  const w = world();
  w.made("bxold", at("2025-01-10T09:00:00Z"));
  w.transferred("bxold", at("2025-01-10T10:00:00Z"), THREAD, OPERATOR);
  w.transferred("bxold", at("2025-01-11T10:00:00Z"), OPERATOR, OTHER);
  w.log.record(event("bxold", at("2025-01-12T10:00:00Z"), "released", { thread: OTHER, power: "none" }));
  w.clock.now = at("2026-12-10T12:00:00Z");
  const before = w.report({ from: day("2025-01-01") });
  w.log.prune(new Set());
  assert.equal(w.log.lives(0, Number.MAX_SAFE_INTEGER).lives.length, 0, "the life was folded away");
  assert.equal((w.source.handle().prepare("SELECT COUNT(*) AS count FROM boxlog.box_transfers").get() as { count: number }).count, 0, "and its transfers with it");
  const after = w.report({ from: day("2025-01-01") });
  assert.deepEqual(holderOf(after, "threads").totals.transfers, { threadToThread: 0, threadToMachines: 1, machinesToThread: 0 });
  assert.deepEqual(holderOf(after, "machines").totals.transfers, { threadToThread: 0, threadToMachines: 0, machinesToThread: 1 });
  assert.deepEqual(holderOf(after, "threads").totals.transfers, holderOf(before, "threads").totals.transfers);
  assert.deepEqual(holderOf(after, "machines").totals.transfers, holderOf(before, "machines").totals.transfers);
});

test("the migration counts the transfers the box log already holds, with the giver's project from its events or its stretches, once (#1604)", () => {
  const folder = tempDir("box-stats-transfers-migration");
  const before = storage(folder);
  openBoxFiles(before, { log: BOX_LOG_MIGRATIONS.slice(0, BOX_LOG_MIGRATIONS.indexOf(BOX_TRANSFERS_MIGRATION)), history: [] });
  const db = before.handle();
  const insertEvent = db.prepare("INSERT INTO boxlog.box_events (box, thread, name, at, kind, who, facts) VALUES (?, ?, 'amber-fox', ?, ?, 'command', ?)");
  const facts = (value: object | null) => (value ? JSON.stringify(value) : null);
  const life = db.prepare("INSERT INTO boxlog.box_lives (box, thread, project, made_at, seen_at, first_at, backend, kind, os) VALUES (?, ?, ?, ?, ?, ?, 'fake', 'linux', 'linux')");
  const span = db.prepare("INSERT INTO boxlog.box_spans (life, started_at, ended_at, thread, project) VALUES ((SELECT id FROM boxlog.box_lives WHERE box = ?), ?, ?, ?, ?)");
  life.run("bxgiven", OTHER, "prj_two", at("2026-12-11T07:00:00Z"), at("2026-12-11T09:00:00Z"), at("2026-12-11T07:00:00Z"));
  insertEvent.run("bxgiven", THREAD, at("2026-12-11T07:00:00Z"), "made", facts({ ...FACTS }));
  insertEvent.run("bxgiven", THREAD, at("2026-12-11T08:30:00Z"), "transferred", facts({ thread: OTHER, project: "prj_two" }));
  life.run("bxspan", OPERATOR, null, at("2026-12-09T07:00:00Z"), at("2026-12-11T09:00:00Z"), at("2026-12-09T07:00:00Z"));
  span.run("bxspan", at("2026-12-09T07:00:00Z"), at("2026-12-10T07:00:00Z"), THREAD, "prj_three");
  insertEvent.run("bxspan", THREAD, at("2026-12-10T07:00:00Z"), "transferred", facts({ thread: OPERATOR, project: null }));
  life.run("bxclaim", OPERATOR, null, at("2026-12-09T07:00:00Z"), at("2026-12-11T09:00:00Z"), at("2026-12-09T07:00:00Z"));
  insertEvent.run("bxclaim", SPARES, at("2026-12-10T07:00:00Z"), "transferred", facts({ thread: OPERATOR, project: null }));
  insertEvent.run("bxnolife", THREAD, at("2026-12-10T07:00:00Z"), "transferred", facts({ thread: OTHER, project: null }));
  insertEvent.run("bxnofacts", THREAD, at("2026-12-10T07:00:00Z"), "transferred", null);
  before.close();

  const after = storage(folder);
  const files = openBoxFiles(after, { log: BOX_LOG_MIGRATIONS, history: [] });
  assert.equal(files.log.migrationsRun, BOX_LOG_MIGRATIONS.length - BOX_LOG_MIGRATIONS.indexOf(BOX_TRANSFERS_MIGRATION));
  const log = new BoxLogStore({ file: files.log, now: () => at("2026-12-11T12:00:00Z") });
  const transfers = log.lives(0, Number.MAX_SAFE_INTEGER).transfers.map((each) => [each.box, each.holder, each.thread, each.project, each.at, each.way]);
  assert.deepEqual(transfers, [
    ["bxspan", "threads", THREAD, "prj_three", at("2026-12-10T07:00:00Z"), "threadToMachines"],
    ["bxgiven", "threads", THREAD, "prj_one", at("2026-12-11T08:30:00Z"), "threadToThread"],
  ]);
  after.close();
  const again = storage(folder);
  const reopened = openBoxFiles(again, { log: BOX_LOG_MIGRATIONS, history: [] });
  assert.equal(reopened.log.migrationsRun, 0);
  assert.equal(new BoxLogStore({ file: reopened.log }).lives(0, Number.MAX_SAFE_INTEGER).transfers.length, 2, "opening again adds none");
});

test("an install that had no box stats counts the transfers its box log holds when its first sweep backfills, and a transfer folded as it was written once (#1604)", () => {
  const source = storage(tempDir("box-stats-transfers-backfill"));
  const files = openBoxFiles(source, { log: BOX_LOG_MIGRATIONS, history: [] });
  const db = source.handle();
  const insertEvent = db.prepare("INSERT INTO boxlog.box_events (box, thread, name, at, kind, who, power, facts) VALUES (?, ?, 'amber-fox', ?, ?, 'command', ?, ?)");
  insertEvent.run("bxold", THREAD, at("2026-12-08T09:00:00Z"), "made", "running", JSON.stringify({ ...FACTS }));
  insertEvent.run("bxold", THREAD, at("2026-12-08T10:00:00Z"), "transferred", null, JSON.stringify({ thread: OTHER, project: "prj_two" }));
  insertEvent.run("bxold", OTHER, at("2026-12-08T11:00:00Z"), "released", "none", null);
  const clock = { now: at("2026-12-10T12:00:00Z") };
  const log = new BoxLogStore({ file: files.log, now: () => clock.now, timeZone: () => "UTC" });
  log.record(event("bxnew", at("2026-12-09T09:00:00Z"), "made", { power: "running", facts: { ...FACTS } }));
  log.record(event("bxnew", at("2026-12-09T10:00:00Z"), "transferred", { facts: { thread: OPERATOR, project: null } }));
  log.reconcile([], () => [], clock.now);
  const transfers = () => log.lives(0, Number.MAX_SAFE_INTEGER).transfers.map((each) => [each.box, each.thread, each.project, each.way]);
  const counted = [
    ["bxold", THREAD, "prj_one", "threadToThread"],
    ["bxnew", THREAD, "prj_one", "threadToMachines"],
  ];
  assert.deepEqual(transfers(), counted);
  log.reconcile([], () => [], clock.now);
  assert.deepEqual(transfers(), counted, "a later sweep adds none");
});

test("bb box stats shows transfers as a column and a line for each holder, and its JSON splits them three ways (#1604)", async () => {
  const w = busyWorld();
  const sources = { boxLog: w.log, backends: () => [{ id: "fake", label: "Fake host" }], projects: async () => [], now: () => w.clock.now };
  const report = await boxStats(sources, { since: "2026-12-01", until: "2026-12-10", by: "month" });
  assert.deepEqual(JSON.parse(JSON.stringify(holderOf(report, "threads").totals)).transfers, { threadToThread: 1, threadToMachines: 1, machinesToThread: 0 });
  const text = statsText(report);
  assert.match(text, /^Thread boxes\nMonth +Made +Failed +Transferred +Box hours +Most at once +Median ready \(new, spare\) +Estimated cost$/m);
  assert.match(text, /^Of the 2 transferred: 1 to another thread, 1 to your machines\.$/m);
  assert.match(text, /^Your machines\nMonth +Made +Failed +Transferred /m);
  assert.match(text, /^Of the 1 transferred: 1 to a thread\.$/m);
  assert.match(text, /^Spares\nMonth +Made +Failed +Box hours +Most at once /m, "a spare is never handed on, so Spares have no Transferred column");
  const quietBut = world();
  quietBut.made("bxquiet", at("2026-11-02T09:00:00Z"), { thread: OPERATOR, project: null });
  quietBut.log.record(event("bxquiet", at("2026-11-02T10:00:00Z"), "stopped", { thread: OPERATOR, power: "stopped" }));
  quietBut.transferred("bxquiet", at("2026-12-04T10:00:00Z"), OPERATOR, OTHER);
  const onlyATransfer = statsText(await boxStats({ ...sources, boxLog: quietBut.log }, { since: "2026-12-01", until: "2026-12-10", by: "month" }));
  assert.match(onlyATransfer, /^Your machines\n/m, "a holder whose only figure is a transfer is shown");
});
