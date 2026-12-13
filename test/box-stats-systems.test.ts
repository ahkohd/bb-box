import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { BY_COMMAND, type BoxEvent, type BoxEventKind, type BoxFacts } from "../src/core/box-log.ts";
import { openBoxFiles } from "../src/plugin/attached-files.ts";
import { BOX_LOG_MIGRATIONS, BoxLogStore } from "../src/plugin/box-log-store.ts";
import { whatDriversMake } from "../src/plugin/setup.ts";
import { boxStats, statsText } from "../src/plugin/stats.ts";
import { tempDir } from "./helpers.ts";
import { storage } from "./box-files.ts";

const THREAD = "thr_one";
const ALL_TIME = Number.MAX_SAFE_INTEGER;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function event(box: string, at: number, kind: BoxEventKind, more: Partial<BoxEvent> = {}): BoxEvent {
  return { box, thread: THREAD, name: "amber-fox", at, kind, by: BY_COMMAND, ...more };
}

function stored() {
  const source = storage(tempDir("box-stats-systems"));
  const files = openBoxFiles(source, { log: BOX_LOG_MIGRATIONS, history: [] });
  const db = source.handle();
  db.prepare("INSERT INTO boxlog.box_stats_marks (name, value) VALUES ('backfilled', 500)").run();
  const life = db.prepare("INSERT INTO boxlog.box_lives (box, thread, made_at, ready_at, ended_at, ended, seen_at, backend, kind, os, backfilled) VALUES (?, ?, 100, 200, 900, 'released', 900, ?, ?, ?, 1)");
  const kindEvent = db.prepare("INSERT INTO boxlog.box_events (box, thread, name, at, kind, who, facts) VALUES (?, ?, 'amber-fox', ?, 'made', 'command', ?)");
  return { source, files, db, life, kindEvent };
}

test("a stored life with no OS takes it from a backend whose kinds all have one OS, and from a kind an event names, and stays unknown otherwise, on the next reconcile (#1604)", () => {
  const { files, db, life, kindEvent } = stored();
  for (const [box, backend, kind, os] of [
    ["bxdocker", "docker:build-1", null, null],
    ["bxlxc", "proxmox-lxc", null, null],
    ["bxmsb", "microsandbox", null, null],
    ["bxboat", "boat", null, null],
    ["bxqemu", "proxmox-qemu", null, null],
    ["bxtart", "tart:build-2", null, null],
    ["bxpool", "ssh-pool", null, null],
    ["bxqemukind", "proxmox-qemu", null, null],
    ["bxearlier", "ssh-pool", null, null],
    ["bxtwokinds", "tart", null, null],
    ["bxkindknown", null, "macos-desktop", null],
    ["bxnothing", null, null, null],
    ["bxretired", "retired-type:a", null, null],
    ["bxknown", "proxmox-qemu", "windows-desktop", "windows"],
  ] as const) life.run(box, THREAD, backend, kind, os);
  kindEvent.run("bxqemukind", THREAD, 100, JSON.stringify({ kind: "windows-desktop" }));
  kindEvent.run("bxearlier", THREAD, 100, JSON.stringify({ kind: "linux-headless" }));
  kindEvent.run("bxtwokinds", THREAD, 100, JSON.stringify({ kind: "macos" }));
  kindEvent.run("bxtwokinds", THREAD, 150, JSON.stringify({ kind: "linux-arm64" }));
  const log = new BoxLogStore({ file: files.log, now: () => 1_000 });
  const told = () => Object.fromEntries(log.lives(0, ALL_TIME).lives.map((each) => [each.box, [each.kind, each.os]]));
  log.reconcile([], () => [], 1_000, [], whatDriversMake());
  const filled = {
    bxdocker: [null, "linux"],
    bxlxc: [null, "linux"],
    bxmsb: [null, "linux"],
    bxboat: [null, "linux"],
    bxqemu: [null, null],
    bxtart: [null, null],
    bxpool: [null, null],
    bxqemukind: ["windows-desktop", "windows"],
    bxearlier: ["linux", "linux"],
    bxtwokinds: [null, null],
    bxkindknown: ["macos-desktop", "macos"],
    bxnothing: [null, null],
    bxretired: [null, null],
    bxknown: ["windows-desktop", "windows"],
  };
  assert.deepEqual(told(), filled);
  assert.equal(log.statsBackfilledAt(), 500, "the fill needs no new backfill");
  const before = log.lives(0, ALL_TIME);
  log.reconcile([], () => [], 1_000, [], whatDriversMake());
  assert.deepEqual(log.lives(0, ALL_TIME), before, "a second reconcile changes nothing");
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM boxlog.box_lives").get() as { count: number }).count, 14);
});

test("months kept as totals with no OS take it from the backend the same way, and join the month's row for that OS (#1604)", () => {
  const { files, db } = stored();
  const month = db.prepare("INSERT INTO boxlog.box_months (month, holder, os, kind, backend, size, project, time_zone, made, box_ms, transfers_thread_to_thread, ready) VALUES ('2025-01', 'threads', ?, '', ?, '', '', 'UTC', ?, ?, ?, ?)");
  month.run("", "docker", 2, 3 * HOUR, 1, JSON.stringify({ cold: [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }));
  month.run("linux", "docker", 1, HOUR, 0, JSON.stringify({ cold: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }));
  month.run("", "tart", 4, 5 * HOUR, 0, null);
  const log = new BoxLogStore({ file: files.log, now: () => 1_000 });
  log.reconcile([], () => [], 1_000, [], whatDriversMake());
  const rows = db.prepare("SELECT os, backend, made, box_ms, transfers_thread_to_thread AS moved, ready FROM boxlog.box_months ORDER BY backend, os").all();
  assert.deepEqual(rows, [
    { os: "linux", backend: "docker", made: 3, box_ms: 4 * HOUR, moved: 1, ready: JSON.stringify({ cold: [1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }) },
    { os: "", backend: "tart", made: 4, box_ms: 5 * HOUR, moved: 0, ready: null },
  ]);
  log.reconcile([], () => [], 1_000, [], whatDriversMake());
  assert.deepEqual(db.prepare("SELECT os, backend, made, box_ms, transfers_thread_to_thread AS moved, ready FROM boxlog.box_months ORDER BY backend, os").all(), rows, "a second reconcile changes nothing");
});

test("a month total whose stored size does not read back the same moves to its OS once, and does not grow on each sweep (#1604)", () => {
  const { files, db } = stored();
  db.prepare("INSERT INTO boxlog.box_months (month, holder, os, kind, backend, size, project, time_zone, made, box_ms) VALUES ('2025-01', 'threads', '', '', 'docker', 'odd', '', 'UTC', 2, ?)").run(3 * HOUR);
  const log = new BoxLogStore({ file: files.log, now: () => 1_000 });
  const totals = () => db.prepare("SELECT COUNT(*) AS rows, SUM(made) AS made, SUM(box_ms) AS ms, SUM(os = 'linux') AS linux FROM boxlog.box_months").get();
  log.reconcile([], () => [], 1_000, [], whatDriversMake());
  assert.deepEqual(totals(), { rows: 1, made: 2, ms: 3 * HOUR, linux: 1 });
  log.reconcile([], () => [], 1_000, [], whatDriversMake());
  assert.deepEqual(totals(), { rows: 1, made: 2, ms: 3 * HOUR, linux: 1 }, "a second reconcile changes nothing");
});

test("the Box stats check says how many lives with no known OS ran in the last 30 days, and for how many box hours (#1604)", () => {
  const now = 100 * DAY;
  const { files } = stored();
  const log = new BoxLogStore({ file: files.log, now: () => now, timeZone: () => "UTC" });
  const detail = () => log.checks().find((each) => each.id === "box-stats")!.detail;
  const lived = (box: string, from: number, to: number, facts: BoxFacts) => {
    log.record(event(box, from, "made", { power: "running", facts }));
    log.record(event(box, to, "released", { power: "none" }));
  };
  lived("bxknown", now - 5 * DAY, now - 5 * DAY + 3 * HOUR, { backend: "fake", kind: "linux", os: "linux", thread: THREAD, project: null, from: "cold" });
  assert.doesNotMatch(detail(), /known OS/);
  lived("bxnoos", now - 5 * DAY, now - 5 * DAY + 2 * HOUR, { backend: "fake", thread: THREAD, project: null, from: "cold" });
  lived("bxneither", now - 4 * DAY, now - 4 * DAY + HOUR / 2, { thread: THREAD, project: null, from: "cold" });
  assert.match(detail(), / In the last 30 days, 1 box life with no known backend ran for 0\.5 box hours, so box stats show it under "Not known"\. In the last 30 days, 2 box lives with no known OS ran for 2\.5 box hours, so box stats show them under "Not known"\.$/);
});

test("bb box stats grouped by OS, kind, backend or size says what Not known means, from when counts became complete, and only when a group is not known (#1604)", async () => {
  const now = Date.parse("2026-12-11T12:00:00Z");
  const { files, life } = stored();
  life.run("bxold", THREAD, null, null, null);
  const log = new BoxLogStore({ file: files.log, now: () => now, timeZone: () => "UTC" });
  const sources = { boxLog: log, backends: () => [], projects: async () => [], now: () => now };
  log.record(event("bxnew", Date.parse("2026-12-10T09:00:00Z"), "made", { power: "running", facts: { backend: "fake", kind: "linux", os: "linux", thread: THREAD, project: null, from: "cold" } }));
  const words = async (group: string) => statsText(await boxStats(sources, { since: "all", by: "year", group }));
  assert.match(await words("os"), /^"Not known" counts boxes from before 1 January 1970 whose OS was not recorded\.$/m, "the backfill's mark, at 500 ms after the epoch, says when");
  assert.match(await words("backend"), /^"Not known" counts boxes from before .* whose backend was not recorded\.$/m);
  assert.match(await words("os"), /^Counts are complete from 1 January 1970\. Before then, they count only the boxes the box log still held\.$/m, "the line above says what was counted before then");
  assert.match(await words("size"), /^"Not known" counts boxes whose size was not recorded: boxes from before 1 January 1970, and boxes whose record was rebuilt after it was lost\.$/m, "a box made after the backfill can have no size");
  assert.doesNotMatch(await words("project"), /"Not known" counts/);
  const knownOnly = stored();
  const knownLog = new BoxLogStore({ file: knownOnly.files.log, now: () => now, timeZone: () => "UTC" });
  knownLog.record(event("bxnew", Date.parse("2026-12-10T09:00:00Z"), "made", { power: "running", facts: { backend: "fake", kind: "linux", os: "linux", thread: THREAD, project: null, from: "cold" } }));
  assert.doesNotMatch(statsText(await boxStats({ ...sources, boxLog: knownLog }, { since: "all", by: "year", group: "os" })), /"Not known" counts/, "with every OS known, nothing is said");
});

test("box stats count device kinds as iOS and Android, including older lives and month rows stored as macOS or Linux, without changing stored data", async () => {
  const now = Date.parse("2026-12-11T12:00:00Z");
  const { files, db } = stored();
  const insertLife = db.prepare("INSERT INTO boxlog.box_lives (box, thread, made_at, ready_at, ended_at, ended, seen_at, backend, kind, os, origin, backfilled) VALUES (?, ?, ?, ?, ?, 'released', ?, 'fake', ?, ?, 'cold', 1)");
  const insertSpan = db.prepare("INSERT INTO boxlog.box_spans (life, started_at, ended_at, thread, running) VALUES ((SELECT id FROM boxlog.box_lives WHERE box = ?), ?, ?, ?, 1)");
  const recent = Date.parse("2026-12-10T10:00:00Z");
  insertLife.run("bxoldios", THREAD, recent, recent + 1_000, recent + 2 * HOUR, recent + 2 * HOUR, "ios", "macos");
  insertSpan.run("bxoldios", recent + 1_000, recent + 2 * HOUR, THREAD);
  insertLife.run("bxoldandroid", THREAD, recent, recent + 1_000, recent + HOUR, recent + HOUR, "android", "linux");
  insertSpan.run("bxoldandroid", recent + 1_000, recent + HOUR, THREAD);
  insertLife.run("bxoldmac", THREAD, recent, recent + 1_000, recent + 3 * HOUR, recent + 3 * HOUR, null, "macos");
  insertSpan.run("bxoldmac", recent + 1_000, recent + 3 * HOUR, THREAD);
  insertLife.run("bxlinux", THREAD, recent, recent + 1_000, recent + 4 * HOUR, recent + 4 * HOUR, "linux", "linux");
  insertSpan.run("bxlinux", recent + 1_000, recent + 4 * HOUR, THREAD);
  const insertMonth = db.prepare("INSERT INTO boxlog.box_months (month, holder, os, kind, backend, size, project, time_zone, made, box_ms) VALUES ('2025-01', 'threads', ?, ?, 'fake', '', '', 'UTC', ?, ?)");
  insertMonth.run("macos", "ios", 2, 5 * HOUR);
  insertMonth.run("linux", "android", 1, 3 * HOUR);
  insertMonth.run("linux", "", 3, 6 * HOUR);

  const log = new BoxLogStore({ file: files.log, now: () => now, timeZone: () => "UTC" });
  const sources = { boxLog: log, backends: () => [], projects: async () => [], now: () => now };
  const grouped = await boxStats(sources, { since: "all", by: "year", group: "os" });
  assert.deepEqual(grouped.choices.systems, [
    { id: "android", label: "Android" },
    { id: "ios", label: "iOS" },
    { id: "linux", label: "Linux" },
    { id: "macos", label: "macOS" },
  ]);
  const summary = (report: typeof grouped) =>
    Object.fromEntries((report.holders.find((each) => each.holder === "threads")!.groups ?? []).map((row) => [row.key, { label: row.label, made: row.totals.made, hours: Math.round(row.totals.boxHours) }]));
  assert.deepEqual(summary(grouped), {
    android: { label: "Android", made: 2, hours: 4 },
    ios: { label: "iOS", made: 3, hours: 7 },
    linux: { label: "Linux", made: 4, hours: 10 },
    macos: { label: "macOS", made: 1, hours: 3 },
  });
  const iosOnly = await boxStats(sources, { since: "all", by: "year", os: "ios" });
  const androidOnly = await boxStats(sources, { since: "all", by: "year", os: "android" });
  const macOnly = await boxStats(sources, { since: "all", by: "year", os: "macos" });
  const linuxOnly = await boxStats(sources, { since: "all", by: "year", os: "linux" });
  assert.equal(iosOnly.holders.find((each) => each.holder === "threads")!.totals.made, 3);
  assert.equal(androidOnly.holders.find((each) => each.holder === "threads")!.totals.made, 2);
  assert.equal(macOnly.holders.find((each) => each.holder === "threads")!.totals.made, 1);
  assert.equal(linuxOnly.holders.find((each) => each.holder === "threads")!.totals.made, 4);
  assert.equal((db.prepare("SELECT os FROM boxlog.box_lives WHERE box = 'bxoldios'").get() as { os: string }).os, "macos");
  assert.equal((db.prepare("SELECT os FROM boxlog.box_lives WHERE box = 'bxoldandroid'").get() as { os: string }).os, "linux");
  assert.equal((db.prepare("SELECT os FROM boxlog.box_months WHERE month = '2025-01' AND kind = 'ios'").get() as { os: string }).os, "macos");
});

test("a stored life with a device kind and no OS keeps its host's OS on reconcile, and box stats count it as iOS or Android", async () => {
  const { files, life } = stored();
  life.run("bxiosnull", THREAD, "tart", "ios", null);
  life.run("bxandroidnull", THREAD, "proxmox-qemu", "android", null);
  const log = new BoxLogStore({ file: files.log, now: () => 1_000, timeZone: () => "UTC" });
  log.reconcile([], () => [], 1_000, [], whatDriversMake());
  const byBox = Object.fromEntries(log.lives(0, ALL_TIME).lives.map((each) => [each.box, [each.kind, each.os]]));
  assert.deepEqual(byBox, { bxiosnull: ["ios", "macos"], bxandroidnull: ["android", "linux"] });
  const report = await boxStats({ boxLog: log, backends: () => [], projects: async () => [], now: () => 1_000 }, { since: "all", by: "year", group: "os" });
  assert.deepEqual(report.choices.systems.map((each) => each.id), ["android", "ios"]);
});
