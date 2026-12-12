import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { BY_COMMAND, type BoxEvent, type BoxEventKind, type BoxFacts } from "../src/core/box-log.ts";
import { OPERATOR, SPARES } from "../src/core/boxes.ts";
import { parseDayKey } from "../src/core/calendar.ts";
import { statsReport, type StatsQuery, type StatsTotals } from "../src/core/stats-report.ts";
import { openBoxFiles } from "../src/plugin/attached-files.ts";
import { BOX_LOG_MIGRATIONS, BoxLogStore } from "../src/plugin/box-log-store.ts";
import { BOX_BACKEND_NAMES_MIGRATION } from "../src/plugin/box-stats-store.ts";
import { boxStats, statsText } from "../src/plugin/stats.ts";
import { tempDir } from "./helpers.ts";
import { storage } from "./box-files.ts";

const THREAD = "thr_one";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const at = (text: string) => Date.parse(text);
const day = (text: string) => parseDayKey(text)!;

const FACTS: BoxFacts = { backend: "fake", kind: "linux", os: "linux", size: { cores: 2, memoryMiB: 4096, diskGiB: 20, gpu: "none" }, thread: THREAD, project: "prj_one", from: "cold" };

function event(box: string, when: number, kind: BoxEventKind, more: Partial<BoxEvent> = {}): BoxEvent {
  return { box, thread: THREAD, name: "amber-fox", at: when, kind, by: BY_COMMAND, ...more };
}

function world(timeZone = "UTC", lifeCap?: number) {
  const source = storage(tempDir("box-stats-report"));
  const files = openBoxFiles(source, { log: BOX_LOG_MIGRATIONS, history: [] });
  const clock = { now: 0 };
  const log = new BoxLogStore({ file: files.log, now: () => clock.now, timeZone: () => timeZone, ...(lifeCap !== undefined ? { lifeCap } : {}) });
  const made = (box: string, when: number, facts: Partial<BoxFacts> = {}, readyAfter = 30_000) => {
    log.record(event(box, when, "made", { thread: facts.thread ?? THREAD, power: "running", facts: { ...FACTS, ...facts } }));
    log.record(event(box, when + readyAfter, "ready", { thread: facts.thread ?? THREAD }));
  };
  const released = (box: string, when: number, thread = THREAD) => log.record(event(box, when, "released", { thread, power: "none" }));
  const query = (more: Partial<StatsQuery> = {}): StatsQuery => ({ from: "all", to: day("2026-12-10"), by: "month", group: null, filters: {}, ...more });
  const report = (more: Partial<StatsQuery> = {}) => statsReport(log.statsData(), query(more), clock.now, timeZone);
  const rows = () => source.handle().prepare("SELECT month, holder, os, project, time_zone, made, box_ms FROM boxlog.box_months ORDER BY month, holder").all() as { month: string; holder: string; os: string; project: string; time_zone: string; made: number; box_ms: number }[];
  return { log, clock, made, released, report, rows, source };
}

const threads = (report: ReturnType<ReturnType<typeof world>["report"]>) => report.holders.find((each) => each.holder === "threads")!;
const hours = (totals: StatsTotals) => totals.boxHours;

test("a machine running for two years is counted once: the month fold cuts its stretch at a month boundary and remembers how far it folded (115)", () => {
  const w = world();
  w.made("bxkept", at("2025-01-15T00:00:00Z"), { thread: OPERATOR, project: null }, 0);
  w.clock.now = at("2026-12-10T00:00:00Z");
  const before = w.report();
  w.log.prune(new Set(["bxkept"]));
  const folded = w.rows();
  assert.deepEqual(folded[0], { month: "2025-01", holder: "machines", os: "linux", project: "", time_zone: "UTC", made: 1, box_ms: 17 * DAY });
  assert.equal(folded.at(-1)!.month, "2025-10", "whole months up to 400 days ago are folded");
  assert.equal(w.log.lives(0, Number.MAX_SAFE_INTEGER).spans[0]!.start, at("2025-11-01T00:00:00Z"), "the stretch is cut at the month boundary");
  w.clock.now += DAY;
  w.log.prune(new Set(["bxkept"]));
  assert.deepEqual(w.rows(), folded, "a second fold adds nothing");
  w.clock.now -= DAY;
  const after = w.report();
  const machines = (report: typeof after) => report.holders.find((each) => each.holder === "machines")!;
  assert.equal(machines(after).allTime.boxHours, machines(before).allTime.boxHours);
  assert.equal(machines(after).allTime.boxHours, Math.round(((at("2026-12-10T00:00:00Z") - at("2025-01-15T00:00:00Z")) / HOUR) * 100) / 100);
  assert.equal(machines(after).allTime.made, 1, "made once");
  assert.equal(after.history.livesFrom, "2025-11-01");
});

test("the month fold saves the time zone it folded in, and cuts at that zone's month boundaries (115)", () => {
  const w = world("Pacific/Auckland");
  w.made("bxone", at("2025-01-31T00:00:00Z"), {}, 0);
  w.released("bxone", at("2025-01-31T12:00:00Z"));
  w.clock.now = at("2026-12-10T00:00:00Z");
  w.log.prune(new Set());
  assert.deepEqual(
    w.rows().map((row) => [row.month, row.time_zone, row.box_ms / HOUR]),
    [
      ["2025-01", "Pacific/Auckland", 11],
      ["2025-02", "Pacific/Auckland", 1],
    ],
    "11:00 UTC on 31 January is midnight on 1 February in Auckland",
  );
  assert.deepEqual(w.log.lives(0, Number.MAX_SAFE_INTEGER).lives, [], "the ended life is folded away");
});

test("past the cap of lives, the fold takes whole months early, and stats still count them by month (115)", () => {
  const w = world("UTC", 2);
  w.made("bxa", at("2026-09-02T00:00:00Z"));
  w.released("bxa", at("2026-09-02T02:00:00Z"));
  w.made("bxb", at("2026-10-05T00:00:00Z"));
  w.released("bxb", at("2026-10-05T03:00:00Z"));
  w.made("bxc", at("2026-11-05T00:00:00Z"));
  w.released("bxc", at("2026-11-05T01:00:00Z"));
  w.made("bxrun", at("2026-12-01T00:00:00Z"));
  w.clock.now = at("2026-12-10T00:00:00Z");
  w.log.prune(new Set(["bxrun"]));
  assert.deepEqual(w.log.lives(0, Number.MAX_SAFE_INTEGER).lives.map((each) => each.box).sort(), ["bxc", "bxrun"]);
  assert.deepEqual(w.rows().map((row) => row.month), ["2026-09", "2026-10"]);
  const report = w.report();
  assert.equal(report.history.livesFrom, "2026-11-01");
  assert.deepEqual(threads(report).periods.map((period) => [period.start, period.totals.made, hours(period.totals)]), [
    ["2026-09-01", 1, 2],
    ["2026-10-01", 1, 3],
    ["2026-11-01", 1, 1],
    ["2026-12-01", 1, 216],
  ]);
  const days = w.report({ by: "day", from: day("2026-09-01") });
  assert.equal(threads(days).periods[0]!.start, "2026-11-01", "days start where lives do");
  assert.match(statsText(days), /Before 1 November 2026, box stats are kept by month only/);
});

test("the text's closing lines say counts are complete from a date when the dates start on or before that day, and stats before a date are kept by month only when they start before that date, and are left out otherwise (129)", () => {
  const w = world("UTC", 2);
  w.made("bxa", at("2026-09-02T00:00:00Z"));
  w.released("bxa", at("2026-09-02T02:00:00Z"));
  w.made("bxb", at("2026-10-05T00:00:00Z"));
  w.released("bxb", at("2026-10-05T03:00:00Z"));
  w.made("bxc", at("2026-11-05T00:00:00Z"));
  w.released("bxc", at("2026-11-05T01:00:00Z"));
  w.made("bxrun", at("2026-12-01T00:00:00Z"));
  w.clock.now = at("2026-12-10T00:00:00Z");
  w.log.prune(new Set(["bxrun"]));
  w.source.handle().prepare("INSERT INTO boxlog.box_stats_marks (name, value) VALUES ('backfilled', ?)").run(at("2026-11-20T10:00:00Z"));
  const complete = /^Counts are complete from 20 November 2026\. Before then, they count only the boxes the box log still held\.$/m;
  const monthsOnly = /^Before 1 November 2026, box stats are kept by month only: /m;
  const after = statsText(w.report({ from: day("2026-11-21"), by: "day" }));
  assert.match(after, /\nMost running at once, across all three\nDay +Most at once(?:\n\d+ [A-Z][a-z]+ 2026 +\d+)+(?:\n\nDays with no boxes are left out\.[^\n]*)?$/, "the text ends with the last table and the days left out, with no closing lines");
  assert.doesNotMatch(after, complete);
  assert.doesNotMatch(after, monthsOnly);
  const fromComplete = statsText(w.report({ from: day("2026-11-20"), by: "day" }));
  assert.match(fromComplete, complete);
  assert.doesNotMatch(fromComplete, monthsOnly);
  const fromMonthsOnly = statsText(w.report({ from: day("2026-11-01"), by: "month" }));
  assert.match(fromMonthsOnly, complete);
  assert.doesNotMatch(fromMonthsOnly, monthsOnly, "dates that start on the months-only date hold nothing before it");
  const fromTheDayBefore = statsText(w.report({ from: day("2026-10-31"), by: "month" }));
  assert.match(fromTheDayBefore, monthsOnly, "dates that start the day before the months-only date hold a day before it");
  const fromMonths = statsText(w.report({ from: day("2026-10-01"), by: "month" }));
  assert.match(fromMonths, complete);
  assert.match(fromMonths, monthsOnly);
  assert.doesNotMatch(fromMonths, /History starts|refused|Days are in/);
  const daysFromMonthsOnly = w.report({ from: day("2026-11-01"), by: "day" });
  assert.equal(daysFromMonthsOnly.from, "2026-11-01");
  assert.doesNotMatch(statsText(daysFromMonthsOnly), monthsOnly, "days asked for from the months-only date leave out no day asked for");
  const daysFromBefore = w.report({ from: day("2026-10-15"), by: "day" });
  assert.deepEqual([daysFromBefore.askedFrom, daysFromBefore.from], ["2026-10-15", "2026-11-01"], "days asked for before the months-only date start on it");
  assert.match(statsText(daysFromBefore), monthsOnly, "days asked for before the months-only date leave out the days before it");
});

test("a report over more lives and stretches than a call takes as arguments says where history starts (129)", () => {
  const w = world();
  w.made("bxone", at("2026-12-01T00:00:00Z"));
  w.clock.now = at("2026-12-10T00:00:00Z");
  const data = w.log.statsData();
  const later = at("2026-12-02T00:00:00Z");
  const stopped = Array.from({ length: 500_000 }, (_, index) => ({ ...data.spans[0]!, start: later + index, end: later + index + 1, running: false }));
  const report = statsReport({ ...data, spans: [...stopped, ...data.spans] }, { from: "all", to: day("2026-12-10"), by: "month", group: null, filters: {} }, w.clock.now, "UTC");
  assert.equal(report.history.startsAt, "2026-12-01T00:00:00.000Z");
  assert.equal(threads(report).totals.boxHours, 9 * 24);
});

test("the text gives a table with more rows than a call takes as arguments (129)", () => {
  const w = world();
  w.made("bxone", at("2026-12-01T00:00:00Z"));
  w.clock.now = at("2026-12-10T00:00:00Z");
  const report = w.report({ from: day("2026-12-01"), by: "day" });
  const rows = 200_000;
  const big = { ...report, holders: report.holders.map((each) => (each.holder === "threads" ? { ...each, periods: Array.from({ length: rows }, () => each.periods[0]!) } : each)) };
  const lines = statsText(big).split("\n");
  assert.equal(lines.filter((line) => line.startsWith("1 December 2026")).length, rows + 1, "each day in the threads' table, and the first in the most at once");
});

test("the month fold keeps the most running at once by holder and across holders, and not with a filter (115)", () => {
  const w = world();
  w.made("bxa", at("2025-03-01T00:00:00Z"), {}, 0);
  w.made("bxb", at("2025-03-01T01:00:00Z"), {}, 0);
  w.made("bxm", at("2025-03-01T01:30:00Z"), { thread: OPERATOR, project: null }, 0);
  for (const box of ["bxa", "bxb"]) w.released(box, at("2025-03-01T05:00:00Z"));
  w.released("bxm", at("2025-03-01T05:00:00Z"), OPERATOR);
  w.clock.now = at("2026-12-10T00:00:00Z");
  w.log.prune(new Set());
  const peaks = w.source.handle().prepare("SELECT holder, peak FROM boxlog.box_month_peaks WHERE month = '2025-03' ORDER BY holder").all();
  assert.deepEqual(peaks, [
    { holder: "all", peak: 3 },
    { holder: "machines", peak: 1 },
    { holder: "threads", peak: 2 },
  ]);
  const march = (report: ReturnType<typeof w.report>) => threads(report).periods.find((period) => period.start === "2025-03-01")!;
  const report = w.report();
  assert.equal(march(report).totals.peak, 2);
  assert.equal(report.peakAcrossHolders.find((each) => each.start === "2025-03-01")!.peak, 3);
  assert.equal(march(w.report({ filters: { os: "linux" } })).totals.peak, null, "peaks with a filter are not kept past lives");
  const grouped = march(w.report({ group: "thread" }));
  assert.deepEqual(grouped.groups!.map((group) => [group.key, group.label, group.totals.made]), [[null, "Not known", 2]], "threads are not kept past lives");
});

test("stats count a spare as made for the spares and a claim as made from a spare for threads, with failed acquires and times to ready by origin (115)", () => {
  const w = world();
  w.made("bxcold", at("2026-12-01T10:00:00Z"), {}, 40_000);
  w.made("bxcold2", at("2026-12-01T11:00:00Z"), {}, 60_000);
  w.released("bxcold", at("2026-12-01T12:00:00Z"));
  w.made("bxspare", at("2026-12-01T09:00:00Z"), { thread: SPARES, project: null }, 20_000);
  w.log.record(event("bxspare", at("2026-12-02T10:00:00Z"), "made", { power: "running", facts: { ...FACTS, from: "spare", waitedMs: 3_000 } }));
  w.log.record(event("bxfail", at("2026-12-03T10:00:00Z"), "made", { power: "running", facts: FACTS }));
  w.log.record(event("bxfail", at("2026-12-03T10:01:00Z"), "acquire-failed", { power: "none" }));
  w.clock.now = at("2026-12-10T12:00:00Z");
  const report = w.report({ from: day("2026-12-01"), by: "week" });
  assert.deepEqual(report.holders.map((each) => each.holder), ["threads", "machines", "spares"]);
  assert.equal(report.from, "2026-12-01", "the first week starts on --since, not on its Monday");
  const totals = threads(report).totals;
  assert.equal(totals.made, 4);
  assert.deepEqual(totals.from, { cold: 3, spare: 1, warm: 0, fork: 0 });
  assert.deepEqual(totals.failed, { acquires: 1, starts: 0, releases: 0 });
  assert.deepEqual(totals.ready.cold, { count: 2, medianSeconds: 40, p90Seconds: 60 });
  assert.deepEqual(totals.ready.spare, { count: 1, medianSeconds: 3, p90Seconds: 3 });
  assert.deepEqual(Object.keys(totals).sort(), ["backfilledHours", "boxHours", "failed", "from", "made", "peak", "ready", "transfers"], "totals carry no cost (129)");
  const spares = report.holders.find((each) => each.holder === "spares")!.totals;
  assert.deepEqual([spares.made, spares.from.cold, spares.ready.cold?.medianSeconds], [1, 1, 20]);
  assert.equal(report.history.startsAt, "2026-12-01T09:00:00.000Z");
  assert.deepEqual(Object.keys(report).sort(), ["askedFrom", "by", "filterLabels", "filters", "from", "group", "history", "holders", "peakAcrossHolders", "timeZone", "to"], "the report carries no cost (129)");
});

test("bb box stats defaults to the last 30 days by day, takes names for backends and projects, and refuses a date it cannot read (115)", async () => {
  const w = world("Europe/London");
  w.made("bxone", at("2026-12-09T10:00:00Z"));
  w.clock.now = at("2026-12-10T12:00:00Z");
  const sources = { boxLog: w.log, backends: () => [{ id: "fake", label: "Fake host" }], projects: async () => [{ id: "prj_one", name: "Garden" }], now: () => w.clock.now };
  const report = await boxStats(sources, {});
  assert.deepEqual([report.from, report.to, report.by, report.timeZone, threads(report).periods.length], ["2026-11-11", "2026-12-10", "day", "Europe/London", 30]);
  const filtered = await boxStats(sources, { backend: "Fake host", project: "garden", group: "project" });
  assert.deepEqual(filtered.filters, { backend: "fake", project: "prj_one" });
  assert.deepEqual(threads(filtered).periods.at(-2)!.groups!.map((group) => group.label), ["Garden"]);
  await assert.rejects(boxStats(sources, { since: "last week" }), /--since takes a date as YYYY-MM-DD/);
  const text = statsText(report);
  assert.match(text, /^Box stats from 11 November 2026 to 10 December 2026, by day\.$/m);
  assert.match(text, /^Thread boxes\nDay +Made +Failed +Transferred +Box hours +Most at once +Median ready \(new, spare\)$/m);
  assert.match(text, /^9 December 2026 +1 +0 +0 +14\.0 +1 +30 s, -$/m);
  assert.match(text, /^All time +1 +0 +0 +26\.0 +1 +30 s, -$/m);
  assert.match(text, /^Most running at once, across all three\nDay +Most at once\n9 December 2026 +1$/m, "the text ends with the last table");
  assert.doesNotMatch(text, /cost|VAT|price|bill|History starts|Days are in|refused/i, "no cost, and no line on history, refused acquires or time zone (129)");
});

test("bb box stats keeps a spare's claim time to the millisecond and names a group as people see it (115)", async () => {
  const w = world();
  w.log.record(event("bxclaim", at("2026-12-09T10:00:00Z"), "made", { power: "running", facts: { ...FACTS, from: "spare", waitedMs: 36 } }));
  w.clock.now = at("2026-12-10T12:00:00Z");
  const sources = { boxLog: w.log, backends: () => [], projects: async () => [], now: () => w.clock.now };
  const report = await boxStats(sources, { group: "os" });
  assert.deepEqual(threads(report).totals.ready.spare, { count: 1, medianSeconds: 0.036, p90Seconds: 0.036 });
  const text = statsText(report);
  assert.match(text, /^Box stats from 11 November 2026 to 10 December 2026, by day, grouped by OS\.$/m);
  assert.match(text, /^All time +1 +0 +0 +[\d.]+ +1 +-, 36 ms$/m);
});

const machines = (report: ReturnType<ReturnType<typeof world>["report"]>) => report.holders.find((each) => each.holder === "machines")!;
const failedIn = (holder: ReturnType<typeof machines>) => holder.periods.filter((period) => period.totals.failed.starts + period.totals.failed.releases + period.totals.failed.acquires).map((period) => [period.start, period.totals.failed]);

test("a failed start or release counts on the day and in the month it happened, not when its box was made (115)", () => {
  const w = world();
  w.made("bxmachine", at("2026-11-01T09:00:00Z"), { thread: OPERATOR, project: null });
  w.log.record(event("bxmachine", at("2026-12-11T08:00:00Z"), "start-failed", { thread: OPERATOR }));
  w.log.record(event("bxmachine", at("2026-12-11T09:00:00Z"), "release-failed", { thread: OPERATOR }));
  w.log.record(event("bxpartial", at("2026-12-04T10:00:00Z"), "start-failed", { thread: OPERATOR }));
  w.clock.now = at("2026-12-11T12:00:00Z");
  const lastThirtyDays = machines(w.report({ from: day("2026-11-12"), to: day("2026-12-11"), by: "day" }));
  assert.deepEqual(lastThirtyDays.totals.failed, { acquires: 0, starts: 2, releases: 1 }, "failures in the last 30 days count, though the machine was made before them");
  assert.deepEqual(failedIn(lastThirtyDays), [
    ["2026-12-04", { acquires: 0, starts: 1, releases: 0 }],
    ["2026-12-11", { acquires: 0, starts: 1, releases: 1 }],
  ], "a failure on a box with no made time still counts, on its own day");
  assert.deepEqual(failedIn(machines(w.report({ from: day("2026-11-01"), to: day("2026-12-11"), by: "day" }))).map(([start]) => start), ["2026-12-04", "2026-12-11"], "1 November shows no failure");
  assert.deepEqual(failedIn(machines(w.report({ from: day("2026-11-01"), to: day("2026-12-11"), by: "month" }))), [["2026-12-01", { acquires: 0, starts: 2, releases: 1 }]]);
});

test("a failed acquire counts when it failed, and its box when it was made (115)", () => {
  const w = world();
  w.log.record(event("bxfail", at("2026-11-30T23:58:00Z"), "made", { power: "running", facts: FACTS }));
  w.log.record(event("bxfail", at("2026-12-01T00:03:00Z"), "acquire-failed", { power: "none" }));
  w.clock.now = at("2026-12-10T12:00:00Z");
  const byMonth = threads(w.report({ from: day("2026-11-01") }));
  assert.deepEqual(byMonth.periods.map((period) => [period.start, period.totals.made, period.totals.failed.acquires]), [
    ["2026-11-01", 1, 0],
    ["2026-12-01", 0, 1],
  ]);
});

test("a failure after a life's made entry was folded counts in its own period, and the month fold counts it in its month once (115)", () => {
  const w = world();
  w.made("bxkept", at("2025-01-15T00:00:00Z"), { thread: OPERATOR, project: null }, 0);
  w.clock.now = at("2026-12-10T00:00:00Z");
  w.log.prune(new Set(["bxkept"]));
  assert.equal(w.report().history.livesFrom, "2025-11-01", "the machine's made entry is folded");
  w.log.record(event("bxkept", at("2026-11-20T10:00:00Z"), "start-failed", { thread: OPERATOR }));
  const fails = () => failedIn(machines(w.report()));
  assert.deepEqual(fails(), [["2026-11-01", { acquires: 0, starts: 1, releases: 0 }]], "by month");
  assert.deepEqual(failedIn(machines(w.report({ from: day("2026-11-11"), by: "day" }))), [["2026-11-20", { acquires: 0, starts: 1, releases: 0 }]], "by day");

  w.clock.now = at("2028-02-10T00:00:00Z");
  w.log.prune(new Set(["bxkept"]));
  w.log.prune(new Set(["bxkept"]));
  const counted = w.source.handle().prepare("SELECT month, failed_starts FROM boxlog.box_months WHERE failed_starts > 0").all();
  assert.deepEqual(counted, [{ month: "2026-11", failed_starts: 1 }], "the fold counts it in November, once");
  const after = w.report({ to: day("2028-02-10") });
  assert.deepEqual(failedIn(machines(after)), [["2026-11-01", { acquires: 0, starts: 1, releases: 0 }]]);
  assert.equal(machines(after).allTime.failed.starts, 1);
});

const sourcesOf = (w: ReturnType<typeof world>) => ({
  boxLog: w.log,
  backends: () => [
    { id: "docker-1", label: "Docker on build-1", state: "active" },
    { id: "cloud-1", label: "A cloud", state: "off" },
  ],
  projects: async () => [
    { id: "prj_one", name: "Garden" },
    { id: "prj_two", name: "Orchard" },
  ],
  threadTitle: async (threadId: string) => (threadId === THREAD ? "Fix the build" : null),
  now: () => w.clock.now,
});

const madeAndEnded = (w: ReturnType<typeof world>, box: string, from: string, facts: Partial<BoxFacts> = {}) => {
  w.made(box, at(from), facts);
  w.released(box, at(from) + HOUR, facts.thread ?? THREAD);
};

test("stats count only inside --since and --until: a period they cut short counts its own days and says which they are (115)", async () => {
  const w = world();
  madeAndEnded(w, "bxbefore", "2026-11-30T10:00:00Z");
  madeAndEnded(w, "bxinside", "2026-12-02T10:00:00Z");
  madeAndEnded(w, "bxafter", "2026-12-11T10:00:00Z");
  w.clock.now = at("2026-12-12T12:00:00Z");
  const sources = sourcesOf(w);
  const shape = (report: Awaited<ReturnType<typeof boxStats>>) => threads(report).periods.map((period) => [period.start, period.end, period.totals.made, period.totals.boxHours]);

  const month = await boxStats(sources, { since: "2026-12-01", until: "2026-12-10", by: "month" });
  assert.deepEqual([month.from, month.to], ["2026-12-01", "2026-12-10"]);
  assert.deepEqual(shape(month), [["2026-12-01", "2026-12-10", 1, 1]], "the box made on 11 December is not counted");
  assert.equal(threads(month).totals.made, 1);
  assert.match(statsText(month), /^1 to 10 December 2026 +1 +0 +0 +1\.0 /m);

  const week = await boxStats(sources, { since: "2026-12-01", until: "2026-12-10", by: "week" });
  assert.equal(week.from, "2026-12-01");
  assert.deepEqual(shape(week), [
    ["2026-12-01", "2026-12-06", 1, 1],
    ["2026-12-07", "2026-12-10", 0, 0],
  ], "the box made on Monday 30 November is not counted");
  assert.deepEqual(week.peakAcrossHolders.map((each) => [each.start, each.end]), [["2026-12-01", "2026-12-06"], ["2026-12-07", "2026-12-10"]]);
  assert.match(statsText(week), /^Week +Made /m);
  assert.match(statsText(week), /^1 to 6 December 2026 +1 /m);

  const whole = await boxStats(sources, { since: "2026-11-01", until: "2026-12-31", by: "month" });
  assert.deepEqual(shape(whole), [["2026-11-01", "2026-11-30", 1, 1], ["2026-12-01", "2026-12-31", 2, 2]]);
  assert.match(statsText(whole), /^November 2026 +1 /m);
  assert.match(statsText(whole), /^December 2026 +2 /m);
  const years = await boxStats(sources, { since: "2026-11-29", until: "2026-12-10", by: "year" });
  assert.match(statsText(years), /^29 November to 10 December 2026 +2 /m);
});

test("a month kept only as a month total counts only when the dates take in all of it (115)", () => {
  const w = world();
  w.made("bxkept", at("2025-01-15T00:00:00Z"), { thread: OPERATOR, project: null }, 0);
  w.clock.now = at("2026-12-10T00:00:00Z");
  w.log.prune(new Set(["bxkept"]));
  const report = machines(w.report({ from: day("2025-01-10"), to: day("2025-02-28") }));
  assert.deepEqual(report.periods.map((period) => [period.start, period.end, period.totals.made, period.totals.boxHours]), [
    ["2025-01-10", "2025-01-31", 0, 0],
    ["2025-02-01", "2025-02-28", 0, 28 * 24],
  ]);
});

test("a transfer does not move a box's made, its time to ready or its group to the new holder, in lives or in folded months (115)", () => {
  const w = world();
  w.made("bxmoved", at("2026-12-01T10:00:00Z"), { thread: "thr_a2", project: "prj_one" }, 40_000);
  w.made("bxstays", at("2026-12-01T11:00:00Z"), { thread: OPERATOR, project: null }, 20_000);
  w.log.record(event("bxmoved", at("2026-12-02T10:00:00Z"), "transferred", { thread: "thr_a2", facts: { thread: OPERATOR, project: null } }));
  w.clock.now = at("2026-12-10T10:00:00Z");
  const report = w.report({ from: day("2026-12-01"), group: "thread" });
  const made = (holder: ReturnType<typeof threads>) => [holder.totals.made, holder.totals.ready.cold?.count ?? 0, holder.totals.ready.cold?.medianSeconds ?? null];
  assert.deepEqual(made(threads(report)), [1, 1, 40], "the thread that made it keeps it");
  assert.deepEqual(made(machines(report)), [1, 1, 20], "your machines count only the machine made for them");
  assert.equal(machines(report).totals.boxHours, 8 * 24 + (8 * 24 + 23), "the hours after the transfer are your machines'");
  assert.deepEqual(threads(report).periods[0]!.groups!.map((group) => [group.key, group.totals.made]), [["thr_a2", 1]]);
  assert.deepEqual(machines(report).periods[0]!.groups!.map((group) => [group.key, group.totals.made]), [[OPERATOR, 1]]);
  const byProject = w.report({ from: day("2026-12-01"), group: "project" });
  assert.deepEqual(threads(byProject).periods[0]!.groups!.map((group) => [group.key, group.totals.made]), [["prj_one", 1]]);

  w.clock.now = at("2028-02-10T00:00:00Z");
  w.log.prune(new Set(["bxmoved", "bxstays"]));
  const december = w.source.handle().prepare("SELECT holder, project, made, ready FROM boxlog.box_months WHERE month = '2026-12' AND made > 0 ORDER BY holder").all();
  assert.deepEqual(december, [
    { holder: "machines", project: "", made: 1, ready: JSON.stringify({ cold: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0] }) },
    { holder: "threads", project: "prj_one", made: 1, ready: JSON.stringify({ cold: [0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0] }) },
  ], "the folded month agrees");
});

test("bb box stats refuses a backend, OS or project it does not know, naming the ones it knows, and takes a name it knows with no boxes (115)", async () => {
  const w = world();
  w.made("bxone", at("2026-12-09T10:00:00Z"), { backend: "docker-1" });
  w.made("bxold", at("2026-12-09T11:00:00Z"), { backend: "removed-1", project: "prj_gone" });
  w.clock.now = at("2026-12-10T12:00:00Z");
  const sources = sourcesOf(w);
  await assert.rejects(boxStats(sources, { backend: "dokcer" }), { message: 'No backend called "dokcer" is known to box stats. Give one of these: Docker on build-1, removed-1.', hint: '--backend "Docker on build-1"' });
  await assert.rejects(boxStats(sources, { os: "linnux" }), { message: 'No OS called "linnux" is known to box stats. Give one of these: Android, iOS, Linux, macOS, Windows.' });
  await assert.rejects(boxStats(sources, { project: "Gamma" }), { message: 'No project called "Gamma" is known to box stats. Give one of these: Garden, Orchard, prj_gone.' });
  const empty = world();
  await assert.rejects(boxStats({ ...sourcesOf(empty), backends: () => [] }, { backend: "docker" }), { message: 'No backend called "docker" is known to box stats, and they know of no backend yet. Leave out --backend.', hint: null });

  assert.equal(threads(await boxStats(sources, { backend: "removed-1" })).totals.made, 1, "a backend with boxes in stats is known after it is removed");
  await assert.rejects(boxStats(sources, { backend: "A cloud" }), /No backend called "A cloud" is known to box stats\./, "a backend that is off and never had a box is not known");
  assert.equal(threads(await boxStats(sources, { os: "macOS" })).totals.made, 0, "an OS with no boxes is known");
  assert.equal(threads(await boxStats(sources, { project: "orchard" })).totals.made, 0, "a project with no boxes is known");
});

test("bb box stats names backends, OSes, projects and threads as people see them, and keeps the IDs in the JSON (115)", async () => {
  const w = world();
  madeAndEnded(w, "bxone", "2026-12-09T10:00:00Z", { backend: "docker-1" });
  madeAndEnded(w, "bxmachine", "2026-12-09T11:00:00Z", { backend: "docker-1", thread: OPERATOR, project: null });
  w.clock.now = at("2026-12-10T12:00:00Z");
  const sources = sourcesOf(w);
  const filtered = await boxStats(sources, { backend: "docker on BUILD-1", os: "linux", project: "Garden" });
  assert.deepEqual(filtered.filters, { backend: "docker-1", os: "linux", project: "prj_one" });
  assert.deepEqual(filtered.filterLabels, { backend: "Docker on build-1", os: "Linux", project: "Garden" });
  assert.match(statsText(filtered), /, for backend Docker on build-1, OS Linux, project Garden only\.$/m);

  const byThread = await boxStats(sources, { group: "thread" });
  const groups = byThread.holders.map((holder) => holder.periods.flatMap((period) => (period.groups ?? []).map((group) => [group.key, group.label])));
  assert.deepEqual(groups, [[[THREAD, "Fix the build"]], [[OPERATOR, "Your machines"]], []]);
  assert.match(statsText(byThread), /^ {2}Fix the build +1 /m);
  assert.match(statsText(byThread), /^ {2}Your machines +1 /m);
});

test("bb box stats tells apart backends that have the same name by the part of their IDs after the colon, else their IDs, in groups and choices, and takes the name it prints (#1571)", async () => {
  const w = world();
  madeAndEnded(w, "bxa", "2026-12-09T10:00:00Z", { backend: "namespace:a" });
  madeAndEnded(w, "bxb", "2026-12-09T11:00:00Z", { backend: "namespace:b" });
  madeAndEnded(w, "bxdocker", "2026-12-09T12:00:00Z", { backend: "docker-1" });
  madeAndEnded(w, "bxdocker2", "2026-12-09T13:00:00Z", { backend: "docker-2" });
  w.clock.now = at("2026-12-10T12:00:00Z");
  const sources = {
    ...sourcesOf(w),
    backends: () => [
      { id: "namespace:a", label: "Namespace", state: "active" },
      { id: "namespace:b", label: "Namespace", state: "active" },
      { id: "docker-1", label: "Docker on build-1", state: "active" },
      { id: "docker-2", label: "DOCKER on build-1", state: "active" },
    ],
  };
  const report = await boxStats(sources, { by: "month", group: "backend" });
  assert.deepEqual(threads(report).groups!.map((group) => [group.key, group.label]).sort(), [
    ["docker-1", "Docker on build-1 (docker-1)"],
    ["docker-2", "DOCKER on build-1 (docker-2)"],
    ["namespace:a", "Namespace (a)"],
    ["namespace:b", "Namespace (b)"],
  ]);
  assert.deepEqual(report.choices.backends.map((each) => each.label), ["Docker on build-1 (docker-1)", "DOCKER on build-1 (docker-2)", "Namespace (a)", "Namespace (b)"], "names that differ only in case are told apart too, as --backend takes either case");
  const text = statsText(report);
  assert.match(text, /^ {2}Namespace \(a\) +1 /m);
  assert.match(text, /^ {2}Namespace \(b\) +1 /m);

  assert.equal((await boxStats(sources, { backend: "Namespace (b)" })).filters.backend, "namespace:b", "the name it prints is taken");
  assert.equal((await boxStats(sources, { backend: "namespace:a" })).filters.backend, "namespace:a", "the ID is taken");
  await assert.rejects(boxStats(sources, { backend: "Namespace" }), {
    message: '"Namespace" is the name of 2 backends. Give the name box stats print for one of them, or its ID: Namespace (a), ID namespace:a; Namespace (b), ID namespace:b.',
    hint: '--backend "Namespace (a)"',
  });
  await assert.rejects(boxStats(sources, { backend: "docker on build-1" }), { message: /^"docker on build-1" is the name of 2 backends\. .*: Docker on build-1 \(docker-1\), ID docker-1; DOCKER on build-1 \(docker-2\), ID docker-2\.$/ }, "names that differ only in case are shared");
  await assert.rejects(boxStats(sources, { backend: "Namespace (c)" }), /^Error: No backend called "Namespace \(c\)" is known to box stats\./);
});

test("bb box stats tells apart backends with one name by their IDs where the part after the colon would read as another backend's name (#1571)", async () => {
  const w = world();
  madeAndEnded(w, "bxa", "2026-12-09T10:00:00Z", { backend: "namespace:a" });
  w.clock.now = at("2026-12-10T12:00:00Z");
  const sources = {
    ...sourcesOf(w),
    backends: () => [
      { id: "namespace:a", label: "Namespace", state: "active" },
      { id: "namespace:b", label: "Namespace", state: "active" },
      { id: "namespace:c", label: "Namespace (b)", state: "active" },
    ],
  };
  const report = await boxStats(sources, { by: "month", group: "backend" });
  assert.deepEqual(report.choices.backends.map((each) => each.label), ["Namespace (namespace:a)"]);
  assert.equal((await boxStats(sources, { backend: "Namespace (namespace:b)" })).filters.backend, "namespace:b");
  assert.equal((await boxStats(sources, { backend: "Namespace (b)" })).filters.backend, "namespace:c");
});

const madeNamed = (w: ReturnType<typeof world>, box: string, from: string, backend: string, madeAs: string, readyAs: string | null = madeAs) => {
  w.log.record(event(box, at(from), "made", { power: "running", backend: madeAs, facts: { ...FACTS, backend } }));
  w.log.record(event(box, at(from) + 30_000, "ready", { backend: readyAs }));
  w.released(box, at(from) + HOUR);
};

test("bb box stats name a backend removed from settings by the newest name stored with its lives, told apart from a name it shares, in groups, choices, the JSON and --backend (#1584)", async () => {
  const w = world();
  madeNamed(w, "bxa", "2026-12-09T10:00:00Z", "namespace:a", "Namespace (old)", "Namespace");
  madeAndEnded(w, "bxb", "2026-12-09T11:00:00Z", { backend: "namespace:b" });
  madeNamed(w, "bxold", "2026-12-09T12:00:00Z", "docker-old", "Docker on build-9");
  madeAndEnded(w, "bxcloud", "2026-12-09T13:00:00Z", { backend: "cloud:old" });
  w.clock.now = at("2026-12-10T12:00:00Z");
  const sources = { ...sourcesOf(w), backends: () => [{ id: "namespace:b", label: "Namespace", state: "active" }] };
  const report = await boxStats(sources, { by: "month", group: "backend" });
  const named = [
    { id: "cloud:old", label: "cloud:old" },
    { id: "docker-old", label: "Docker on build-9" },
    { id: "namespace:a", label: "Namespace (a)" },
    { id: "namespace:b", label: "Namespace (b)" },
  ];
  assert.deepEqual(threads(report).groups!.map((group) => ({ id: group.key, label: group.label })).sort((a, b) => a.id!.localeCompare(b.id!)), named, "a removed backend whose events carry no name keeps its ID");
  assert.deepEqual(JSON.parse(JSON.stringify(report)).choices.backends, named, "the JSON and the Stats view read the same names");
  const text = statsText(report);
  assert.match(text, /^ {2}Docker on build-9 +1 /m);
  assert.match(text, /^ {2}Namespace \(a\) +1 /m);
  assert.equal((await boxStats(sources, { backend: "Docker on build-9" })).filters.backend, "docker-old");
  assert.equal((await boxStats(sources, { backend: "Namespace (a)" })).filterLabels.backend, "Namespace (a)");
  await assert.rejects(boxStats(sources, { backend: "Namespace" }), { message: '"Namespace" is the name of 2 backends. Give the name box stats print for one of them, or its ID: Namespace (b), ID namespace:b; Namespace (a), ID namespace:a.' });
});

test("bb box stats keep a removed backend's name with its lives once the prune has removed its boxes' events, and with the month rows its lives fold into (#1584)", async () => {
  const w = world();
  madeNamed(w, "bxfolded", "2025-01-15T10:00:00Z", "docker-gone", "Docker on build-8");
  madeNamed(w, "bxrecent", "2026-12-07T10:00:00Z", "docker-old", "Docker on build-9", null);
  const handle = w.source.handle();
  handle.prepare("INSERT INTO boxlog.box_months (month, holder, os, kind, backend, size, project, time_zone, made) VALUES ('2025-01', 'threads', 'linux', 'linux', 'docker-gone', '2/4096/20/none', 'prj_one', 'UTC', 1)").run();
  w.clock.now = at("2026-12-10T12:00:00Z");
  w.log.prune(new Set());
  assert.equal((handle.prepare("SELECT COUNT(*) AS count FROM boxlog.box_events").get() as { count: number }).count, 0, "the prune removed the released boxes' events");
  assert.deepEqual(w.log.lives(0, Number.MAX_SAFE_INTEGER).lives.map((life) => [life.box, life.backendName]), [["bxrecent", "Docker on build-9"]], "the older life was folded into its month");
  assert.deepEqual(handle.prepare("SELECT month, backend, backend_name, made FROM boxlog.box_months").all(), [{ month: "2025-01", backend: "docker-gone", backend_name: "Docker on build-8", made: 2 }], "a month row from before it kept names takes the name the fold brings");
  const report = await boxStats({ ...sourcesOf(w), backends: () => [] }, { since: "all", by: "year", group: "backend" });
  assert.deepEqual(report.choices.backends, [
    { id: "docker-gone", label: "Docker on build-8" },
    { id: "docker-old", label: "Docker on build-9" },
  ]);
});

test("bb box stats name a removed backend whose ID is its type by the name its boxes carried, not its driver's name, while a backend in settings keeps its own name (#1584)", async () => {
  const w = world();
  madeNamed(w, "bxdocker", "2026-12-09T10:00:00Z", "docker", "Docker on build-9");
  w.clock.now = at("2026-12-10T12:00:00Z");
  const labelOf = async (backend: { id: string; label: string; state: string; inSettings: boolean }) => (await boxStats({ ...sourcesOf(w), backends: () => [backend] }, { group: "backend" })).choices.backends;
  assert.deepEqual(await labelOf({ id: "docker", label: "Docker", state: "off", inSettings: false }), [{ id: "docker", label: "Docker on build-9" }]);
  assert.deepEqual(await labelOf({ id: "docker", label: "Docker on build-1", state: "active", inSettings: true }), [{ id: "docker", label: "Docker on build-1" }]);
});

test("bb box stats name a removed backend from its boxes' events where its lives keep no name (#1584)", async () => {
  const w = world();
  madeNamed(w, "bxold", "2026-12-09T10:00:00Z", "docker-old", "Docker on build-9");
  w.source.handle().prepare("UPDATE boxlog.box_lives SET backend_name = NULL").run();
  w.clock.now = at("2026-12-10T12:00:00Z");
  assert.deepEqual(w.log.lives(0, Number.MAX_SAFE_INTEGER).lives.map((life) => life.backendName), [null]);
  const report = await boxStats({ ...sourcesOf(w), backends: () => [] }, { group: "backend" });
  assert.deepEqual(report.choices.backends, [{ id: "docker-old", label: "Docker on build-9" }]);
});

test("bb box stats name a removed backend with no stored name and no events by its driver's name, told apart from the backends in settings, and by its ID only when no driver is known (#1584)", async () => {
  const w = world();
  madeAndEnded(w, "bxfolded", "2025-01-15T10:00:00Z", { backend: "namespace:a" });
  madeAndEnded(w, "bxrecent", "2026-12-07T10:00:00Z", { backend: "namespace:a" });
  madeAndEnded(w, "bxunknown", "2026-12-07T12:00:00Z", { backend: "cloud:old" });
  w.clock.now = at("2026-12-10T12:00:00Z");
  w.log.prune(new Set());
  const handle = w.source.handle();
  assert.equal((handle.prepare("SELECT COUNT(*) AS count FROM boxlog.box_events").get() as { count: number }).count, 0, "the prune removed the released boxes' events");
  assert.deepEqual(handle.prepare("SELECT backend, backend_name FROM boxlog.box_months").all(), [{ backend: "namespace:a", backend_name: null }]);
  assert.deepEqual(w.log.lives(0, Number.MAX_SAFE_INTEGER).lives.map((life) => [life.box, life.backendName]), [
    ["bxrecent", null],
    ["bxunknown", null],
  ]);
  const sources = { ...sourcesOf(w), backends: () => [{ id: "namespace:b", label: "Namespace", state: "active" }], driverLabel: (id: string) => (id.startsWith("namespace:") ? "Namespace" : id) };
  const report = await boxStats(sources, { since: "all", by: "year", group: "backend" });
  assert.deepEqual(report.choices.backends, [
    { id: "cloud:old", label: "cloud:old" },
    { id: "namespace:a", label: "Namespace (a)" },
  ]);
  assert.deepEqual(threads(report).groups!.map((group) => group.label).sort(), ["Namespace (a)", "cloud:old"]);
});

test("the migration keeps with each life the newest backend name its events carry (#1584)", () => {
  const folder = tempDir("box-stats-backend-names-migration");
  const before = storage(folder);
  openBoxFiles(before, { log: BOX_LOG_MIGRATIONS.slice(0, BOX_LOG_MIGRATIONS.indexOf(BOX_BACKEND_NAMES_MIGRATION)), history: [] });
  const db = before.handle();
  const life = db.prepare("INSERT INTO boxlog.box_lives (box, thread, seen_at, first_at, backend) VALUES (?, ?, 100, 100, ?)");
  const insertEvent = db.prepare("INSERT INTO boxlog.box_events (box, thread, name, at, kind, who, backend) VALUES (?, ?, 'amber-fox', ?, ?, 'command', ?)");
  life.run("bxnamed", THREAD, "namespace:a");
  insertEvent.run("bxnamed", THREAD, 100, "made", "Namespace (old)");
  insertEvent.run("bxnamed", THREAD, 900, "released", "Namespace");
  insertEvent.run("bxnamed", THREAD, 950, "ready", null);
  life.run("bxunnamed", THREAD, "docker-old");
  insertEvent.run("bxunnamed", THREAD, 100, "made", null);
  before.close();

  const after = storage(folder);
  const files = openBoxFiles(after, { log: BOX_LOG_MIGRATIONS, history: [] });
  assert.equal(files.log.migrationsRun, BOX_LOG_MIGRATIONS.length - BOX_LOG_MIGRATIONS.indexOf(BOX_BACKEND_NAMES_MIGRATION));
  const log = new BoxLogStore({ file: files.log, now: () => 1_000 });
  assert.deepEqual(Object.fromEntries(log.lives(0, Number.MAX_SAFE_INTEGER).lives.map((each) => [each.box, each.backendName])), { bxnamed: "Namespace", bxunnamed: null });
});

test("bb box stats refuses --until before --since and says what to give (115)", async () => {
  const w = world();
  w.clock.now = at("2026-12-10T12:00:00Z");
  const sources = sourcesOf(w);
  await assert.rejects(boxStats(sources, { since: "2026-12-10", until: "2026-12-01" }), { message: "--since 2026-12-10 is after --until 2026-12-01. Give a --since on or before the --until.", hint: "--since 2026-12-01 --until 2026-12-10" });
  await assert.rejects(boxStats(sources, { since: "2026-12-11" }), { message: "--since 2026-12-11 is after today, 2026-12-10. Give a --since on or before the --until." });
  assert.equal((await boxStats(sources, { since: "2026-12-10", until: "2026-12-10" })).from, "2026-12-10");
});

test("the text leaves out periods and holders with no boxes and says so, and calls a box made from nothing new; the JSON keeps every period (115)", async () => {
  const w = world();
  madeAndEnded(w, "bxone", "2026-12-09T10:00:00Z");
  w.log.record(event("bxspare", at("2026-12-09T12:00:00Z"), "made", { power: "running", facts: { ...FACTS, from: "spare", waitedMs: 3_000 } }));
  w.log.record(event("bxspare", at("2026-12-09T13:00:00Z"), "released", { power: "none" }));
  w.clock.now = at("2026-12-10T12:00:00Z");
  const report = await boxStats(sourcesOf(w), {});
  assert.equal(threads(report).periods.length, 30);
  const text = statsText(report);
  const dayRows = text.split("\n").filter((line) => /^\d+ (November|December) 2026 /.test(line));
  assert.deepEqual(dayRows.map((line) => line.split(/ {2,}/)[0]), ["9 December 2026", "9 December 2026"], "one day for thread boxes and one for the most at once");
  assert.doesNotMatch(text, /^Your machines$/m);
  assert.doesNotMatch(text, /^Spares$/m);
  assert.match(text, /Median ready \(new, spare\)/);
  assert.match(text, /^Of the 2 made: 1 new, 1 from a spare\.$/m);
  assert.match(text, /^Days with no boxes are left out\. Your machines and Spares had no boxes in these dates\.$/m);
  assert.ok(text.split("\n").length < 25, `the text is short:\n${text}`);

  const none = await boxStats(sourcesOf(w), { since: "2026-11-01", until: "2026-11-30" });
  assert.match(statsText(none), /^No boxes were made or ran in these dates\.$/m);
  assert.doesNotMatch(statsText(none), /left out|Most running at once/);
});

test("each holder has totals by group over the whole dates, for the Stats view's table, holding only the groups inside them (115)", async () => {
  const w = world();
  madeAndEnded(w, "bxbefore", "2026-11-20T10:00:00Z", { os: "windows" });
  madeAndEnded(w, "bxone", "2026-12-02T10:00:00Z");
  madeAndEnded(w, "bxtwo", "2026-12-05T10:00:00Z");
  madeAndEnded(w, "bxmac", "2026-12-05T12:00:00Z", { os: "macos" });
  w.clock.now = at("2026-12-10T12:00:00Z");
  const report = await boxStats(sourcesOf(w), { since: "2026-12-01", until: "2026-12-10", by: "day", group: "os" });
  const groups = threads(report).groups!.map((group) => [group.key, group.label, group.totals.made, group.totals.boxHours]);
  assert.deepEqual(groups, [
    ["linux", "Linux", 2, 2],
    ["macos", "macOS", 1, 1],
  ]);
  assert.equal(threads(report).groups![0]!.totals.ready.cold!.medianSeconds, 30, "a group's median time to ready is over the whole dates");
  assert.equal((await boxStats(sourcesOf(w), { since: "2026-12-01", until: "2026-12-10" })).holders[0]!.groups, undefined, "no groups without --group");
  const byThread = await boxStats(sourcesOf(w), { since: "2026-12-01", until: "2026-12-10", group: "thread" });
  assert.deepEqual(threads(byThread).groups!.map((group) => group.label), ["Fix the build"], "threads are named by their titles");
});

test("the stats JSON lists the backends, OSes and projects that stats know, as people see them, for the Stats view's filters (115)", async () => {
  const w = world();
  madeAndEnded(w, "bxone", "2026-12-09T10:00:00Z", { backend: "docker-1" });
  madeAndEnded(w, "bxmac", "2026-12-09T11:00:00Z", { backend: "removed-1", os: "macos", project: "prj_gone" });
  w.clock.now = at("2026-12-10T12:00:00Z");
  const report = await boxStats(sourcesOf(w), { since: "2026-12-10" });
  assert.deepEqual(report.choices, {
    backends: [
      { id: "docker-1", label: "Docker on build-1" },
      { id: "removed-1", label: "removed-1" },
    ],
    systems: [
      { id: "linux", label: "Linux" },
      { id: "macos", label: "macOS" },
    ],
    projects: [
      { id: "prj_one", label: "Garden" },
      { id: "prj_gone", label: "prj_gone" },
    ],
  });
});
