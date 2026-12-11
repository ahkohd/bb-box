import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BilledCharge, BoxMeter } from "../src/backends/types.ts";
import { copyBilledCharges } from "../src/core/box-charges.ts";
import { BY_COMMAND, type BoxEvent, type BoxEventKind, type BoxFacts, type BoxPrice } from "../src/core/box-log.ts";
import type { RecordSeen } from "../src/core/box-stats.ts";
import { parseDayKey } from "../src/core/calendar.ts";
import { statsReport, type StatsQuery, type StatsTotals } from "../src/core/stats-report.ts";
import { openBoxFiles } from "../src/plugin/attached-files.ts";
import { BOX_LOG_MIGRATIONS, BoxLogStore } from "../src/plugin/box-log-store.ts";
import { boxStats, statsText } from "../src/plugin/stats.ts";
import { storage } from "./box-files.ts";
import { tempDir } from "./helpers.ts";

const THREAD = "thr_one";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const at = (text: string) => Date.parse(text);
const day = (text: string) => parseDayKey(text)!;

const BOAT_SMALL: BoxPrice = { is: "priced", perHour: 0.018, currency: "USD", bills: "running", rounds: "second" };
const BOAT_DEFAULT: BoxPrice = { is: "priced", perHour: 0.036, currency: "USD", bills: "running", rounds: "second" };
const NAMESPACE_MAC: BoxPrice = { is: "priced", perHour: 0.42, currency: "USD", bills: "existing", rounds: "minute" };

const FACTS: BoxFacts = { backend: "boat", kind: "linux", os: "linux", size: { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "none" }, thread: THREAD, project: "prj_one", from: "cold" };

function event(box: string, when: number, kind: BoxEventKind, more: Partial<BoxEvent> = {}): BoxEvent {
  return { box, thread: THREAD, name: "amber-fox", at: when, kind, by: BY_COMMAND, ...more };
}

function world(timeZone = "UTC") {
  const source = storage(tempDir("box-cost"));
  const files = openBoxFiles(source, { log: BOX_LOG_MIGRATIONS, history: [] });
  const clock = { now: at("2026-12-10T00:00:00Z") };
  const log = new BoxLogStore({ file: files.log, now: () => clock.now, timeZone: () => timeZone });
  const made = (box: string, when: number, facts: Partial<BoxFacts> = {}) => log.record(event(box, when, "made", { power: "running", facts: { ...FACTS, ...facts } }));
  const stopped = (box: string, when: number) => log.record(event(box, when, "stopped", { power: "stopped" }));
  const started = (box: string, when: number) => log.record(event(box, when, "started", { power: "running" }));
  const released = (box: string, when: number) => log.record(event(box, when, "released", { power: "none" }));
  const query = (more: Partial<StatsQuery> = {}): StatsQuery => ({ from: "all", to: day("2026-12-10"), by: "month", group: null, filters: {}, ...more });
  const report = (more: Partial<StatsQuery> = {}) => statsReport(log.statsData(), query(more), clock.now, timeZone, { backend: (id) => (id === "hetzner" ? "Hetzner Cloud" : id) });
  const threads = (more: Partial<StatsQuery> = {}) => report(more).holders.find((each) => each.holder === "threads")!.totals;
  return { log, clock, made, stopped, started, released, report, threads, source };
}

const usd = (totals: StatsTotals) => totals.cost.find((each) => each.currency === "USD")?.amount ?? 0;
const eur = (totals: StatsTotals) => totals.cost.find((each) => each.currency === "EUR")?.amount ?? 0;

test("a box billed while it runs costs its price for its running hours only: 3 hours of boat's small size are $0.054 (115)", () => {
  const w = world();
  const start = at("2026-12-01T00:00:00Z");
  w.made("bxboat", start, { price: BOAT_SMALL });
  w.stopped("bxboat", start + 2 * HOUR);
  w.started("bxboat", start + 5 * HOUR);
  w.released("bxboat", start + 6 * HOUR);
  const totals = w.threads();
  assert.equal(totals.boxHours, 3);
  assert.deepEqual(totals.cost, [{ currency: "USD", amount: 0.054, estimated: true }]);
  assert.equal(totals.unpricedHours, 0);
});

test("a box billed while it exists costs its price from made to its end, whatever its power, rounded up to the minute (115)", () => {
  const w = world();
  const start = at("2026-12-01T00:00:00Z");
  w.made("bxmac", start, { backend: "namespace", kind: "macos", os: "macos", price: NAMESPACE_MAC });
  w.stopped("bxmac", start + HOUR);
  w.released("bxmac", start + 3 * HOUR + 30_000);
  const totals = w.threads();
  assert.equal(totals.boxHours, 1, "box hours count only the hour it ran");
  assert.equal(usd(totals), 1.267, "1 hour running is $0.42, and 2 hours 30 seconds stopped round up to 121 minutes, $0.847");
});

test("a box on a backend that bills but has no price counts as unpriced, and one on a free trial as not billed (115)", () => {
  const w = world();
  const start = at("2026-12-01T00:00:00Z");
  w.made("bxmac", start, { backend: "namespace", kind: "macos", os: "macos", price: { is: "unpriced", bills: "existing" } });
  w.stopped("bxmac", start + HOUR);
  w.released("bxmac", start + 3 * HOUR);
  w.made("bxtrial", start, { price: { is: "not-billed", bills: "running", why: "boat.dev's free trial" } });
  w.released("bxtrial", start + 2 * HOUR);
  w.made("bxfree", start, { backend: "docker", price: null });
  w.released("bxfree", start + 4 * HOUR);
  const totals = w.threads();
  assert.deepEqual([totals.boxHours, totals.unpricedHours, totals.notBilledHours, totals.cost], [7, 3, 2, []], "a backend with no bill counts neither");
});

test("a resize records the new size's price on the running hours after it, and leaves the hours before at the old price (115)", () => {
  const w = world();
  const start = at("2026-12-01T00:00:00Z");
  w.made("bxboat", start, { price: BOAT_SMALL });
  w.log.record(event("bxboat", start + HOUR, "resized", { power: "running", facts: { size: { cores: 4, memoryMiB: 8192, diskGiB: null, gpu: "none" }, price: BOAT_DEFAULT } }));
  w.released("bxboat", start + 2 * HOUR);
  const spans = w.log.lives(0, Number.MAX_SAFE_INTEGER).spans.map((span) => [span.end! - span.start, span.price]);
  assert.deepEqual(spans, [
    [HOUR, BOAT_SMALL],
    [HOUR, BOAT_DEFAULT],
  ]);
  assert.equal(usd(w.threads()), 0.054, "$0.018 for the first hour and $0.036 for the second");
});

test("the reconcile prices a box made before its backend had a meter from then on, and marks its earlier hours unpriced (115)", () => {
  const w = world();
  const start = at("2026-12-01T00:00:00Z");
  w.clock.now = start;
  w.made("bxold", start, { price: null });
  w.clock.now = start + 2 * HOUR;
  const record: RecordSeen = { box: "bxold", thread: THREAD, project: "prj_one", madeAt: start, readyAt: start, stoppedAt: null, power: "running", dead: null, backend: "boat", kind: "linux", os: "linux", size: null, from: "cold", price: BOAT_SMALL };
  w.log.reconcile([record], () => [], w.clock.now - 1, new Set(["boat"]));
  w.clock.now = start + 3 * HOUR;
  w.released("bxold", start + 3 * HOUR);
  const totals = w.threads();
  assert.deepEqual([totals.unpricedHours, usd(totals)], [2, 0.018]);
  w.clock.now = start + 4 * HOUR;
  w.log.reconcile([], () => [], w.clock.now - 1, new Set(["boat"]));
  assert.deepEqual([w.threads().unpricedHours, usd(w.threads())], [2, 0.018], "a later reconcile changes no price");
});

test("the reconcile prices a live box made unpriced from when it first sees its price, and a price that goes again unprices nothing (115)", () => {
  const w = world();
  const start = at("2026-12-01T00:00:00Z");
  const mac = { backend: "namespace", kind: "macos", os: "macos" };
  w.clock.now = start;
  w.made("bxmac", start, { ...mac, price: { is: "unpriced", bills: "existing" } });
  const seen = (price: BoxPrice): RecordSeen => ({ box: "bxmac", thread: THREAD, project: "prj_one", madeAt: start, readyAt: start, stoppedAt: null, power: "running", dead: null, ...mac, size: null, from: "cold", price });
  w.clock.now = start + HOUR;
  w.log.reconcile([seen(NAMESPACE_MAC)], () => [], w.clock.now - 1, new Set(["namespace"]));
  w.clock.now = start + 2 * HOUR;
  w.log.reconcile([seen({ is: "unpriced", bills: "existing" })], () => [], w.clock.now - 1, new Set(["namespace"]));
  w.clock.now = start + 3 * HOUR;
  w.log.reconcile([seen(NAMESPACE_MAC)], () => [], w.clock.now - 1, new Set(["namespace"]));
  w.released("bxmac", start + 3 * HOUR);
  const totals = w.threads();
  assert.deepEqual([totals.unpricedHours, totals.cost], [1, [{ currency: "USD", amount: 0.84, estimated: true }]], "the hour before the price is unpriced, and the 2 hours after are $0.42 each");
});

function hetznerDay(w: ReturnType<typeof world>, dayText: string, charges: readonly BilledCharge[]) {
  const start = at(`${dayText}T00:00:00Z`);
  w.log.copyCharges("hetzner", [{ day: dayText, start, end: start + DAY, charges }], start + DAY);
}

test("a day's shared charges are shared among that day's boxes of the backend by their hours; a host with no boxes is not shared (115)", () => {
  const w = world();
  const start = at("2026-12-01T00:00:00Z");
  const onHetzner = { backend: "hetzner", price: null };
  w.made("bxone", start + 8 * HOUR, { ...onHetzner, project: "prj_one" });
  w.released("bxone", start + 11 * HOUR);
  w.made("bxtwo", start + 9 * HOUR, { ...onHetzner, project: "prj_two" });
  w.released("bxtwo", start + 10 * HOUR);
  hetznerDay(w, "2026-12-01", [
    { amount: 2.4, currency: "EUR", sharedAmongTheDaysBoxes: true },
    { amount: 0.5, currency: "EUR", sharedAmongTheDaysBoxes: false },
  ]);
  hetznerDay(w, "2026-12-02", [{ amount: 1, currency: "EUR", sharedAmongTheDaysBoxes: true }]);
  const all = w.report();
  assert.equal(eur(all.holders[0]!.totals), 2.4, "the day's EUR 2.40 goes to its 4 box hours");
  assert.equal(all.holders[0]!.totals.unpricedHours, 0, "hours priced by shared charges are not unpriced");
  assert.equal(eur(w.threads({ filters: { project: "prj_one" } })), 1.8, "3 of the 4 hours, EUR 1.80");
  assert.equal(eur(w.threads({ filters: { project: "prj_two" } })), 0.6, "1 of the 4 hours, EUR 0.60");
  assert.deepEqual(all.notShared, [{ backend: "hetzner", label: "Hetzner Cloud", currency: "EUR", amount: 1.5 }], "the build's EUR 0.50, and the EUR 1.00 of a day with no boxes");
  assert.deepEqual(w.report({ filters: { project: "prj_one" } }).notShared, [], "charges of no box belong to no project");
  assert.deepEqual(w.report({ filters: { backend: "boat" } }).notShared, []);
  hetznerDay(w, "2026-12-01", [{ amount: 1.2, currency: "EUR", sharedAmongTheDaysBoxes: true }]);
  assert.equal(eur(w.threads()), 1.2, "copying a day again replaces it");
});

test("grouped by backend, each period lists the charges not shared to any box whose day falls in it, by backend, apart from the holders, whose totals stay as they are (118)", async () => {
  const w = world();
  const start = at("2026-12-01T00:00:00Z");
  w.made("bxone", start + 8 * HOUR, { backend: "hetzner", price: null });
  w.released("bxone", start + 11 * HOUR);
  hetznerDay(w, "2026-11-30", [{ amount: 0.5, currency: "EUR", sharedAmongTheDaysBoxes: false }]);
  hetznerDay(w, "2026-12-01", [
    { amount: 1.8, currency: "EUR", sharedAmongTheDaysBoxes: true },
    { amount: 0.84, currency: "EUR", sharedAmongTheDaysBoxes: false },
  ]);
  hetznerDay(w, "2026-12-02", [{ amount: 1, currency: "EUR", sharedAmongTheDaysBoxes: true }]);
  const days = { from: day("2026-11-30"), to: day("2026-12-02"), by: "day" as const };
  const byBackend = w.report({ ...days, group: "backend" });
  const euros = (amount: number) => [{ currency: "EUR", amount, estimated: true }];
  assert.deepEqual(byBackend.notSharedPeriods, [
    { start: "2026-11-30", end: "2026-11-30", cost: euros(0.5), groups: [{ key: "hetzner", label: "Hetzner Cloud", cost: euros(0.5) }] },
    { start: "2026-12-01", end: "2026-12-01", cost: euros(0.84), groups: [{ key: "hetzner", label: "Hetzner Cloud", cost: euros(0.84) }] },
    { start: "2026-12-02", end: "2026-12-02", cost: euros(1), groups: [{ key: "hetzner", label: "Hetzner Cloud", cost: euros(1) }] },
  ], "each day's charges no box carries, the shared EUR 1.00 of a day with no boxes too");
  const ungrouped = w.report(days);
  assert.deepEqual(byBackend.holders.map((holder) => holder.totals), ungrouped.holders.map((holder) => holder.totals), "the holders' totals are as they are without the group");
  assert.deepEqual(eur(byBackend.holders[0]!.totals), 1.8, "thread boxes carry only the shared charge of a day with their box");
  assert.equal(ungrouped.notSharedPeriods, undefined, "only grouped by backend");

  const text = statsText(byBackend);
  assert.match(text, /\nCharges not shared to any box\nDay +Estimated cost\n30 November 2026 +EUR 0\.50\n {2}Hetzner Cloud +EUR 0\.50\n1 December 2026 +EUR 0\.84\n {2}Hetzner Cloud +EUR 0\.84\n2 December 2026 +EUR 1\.00\n {2}Hetzner Cloud +EUR 1\.00\nTotal +EUR 2\.34\n/);
  assert.doesNotMatch(text, /Charges not shared to any box: /, "the table replaces the line");
  assert.match(statsText(w.report({ ...days, group: "os" })), /Charges not shared to any box: Hetzner Cloud EUR 2\.34\./, "other groups keep the line");
  assert.doesNotMatch(statsText(w.report({ ...days, group: "os" })), /\nCharges not shared to any box\n/);
});

test("a backend that is off with no lives but with charges not shared is named in their table by its name, not its ID (118)", async () => {
  const w = world();
  hetznerDay(w, "2026-12-01", [{ amount: 0.84, currency: "EUR", sharedAmongTheDaysBoxes: false }]);
  const sources = { boxLog: w.log, backends: () => [{ id: "hetzner", label: "Hetzner Cloud", state: "off" }], projects: async () => [], now: () => w.clock.now };
  const report = await boxStats(sources, { since: "2026-12-01", until: "2026-12-01", group: "backend" });
  assert.deepEqual(report.notSharedPeriods?.[0]?.groups.map((group) => group.label), ["Hetzner Cloud"]);
  assert.match(statsText(report), /\n {2}Hetzner Cloud +EUR 0\.84\n/);
});

test("the month fold keeps cost: priced hours, shared charges and charges not shared count the same before and after (115)", () => {
  const w = world();
  const start = at("2025-01-10T00:00:00Z");
  w.made("bxboat", start, { price: BOAT_SMALL });
  w.released("bxboat", start + 10 * HOUR);
  w.made("bxmac", start, { backend: "namespace", price: { is: "unpriced", bills: "existing" } });
  w.stopped("bxmac", start + HOUR);
  w.released("bxmac", start + 2 * HOUR);
  w.made("bxhz", start, { backend: "hetzner", price: null });
  w.released("bxhz", start + 2 * HOUR);
  hetznerDay(w, "2025-01-10", [
    { amount: 0.3, currency: "EUR", sharedAmongTheDaysBoxes: true },
    { amount: 0.2, currency: "EUR", sharedAmongTheDaysBoxes: false },
  ]);
  const before = w.report();
  w.log.prune(new Set());
  const folded = (w.source.handle().prepare("SELECT backend, cost, unpriced_ms FROM boxlog.box_months ORDER BY backend").all() as { backend: string; cost: string | null; unpriced_ms: number }[]).map((row) => [
    row.backend,
    Object.entries(JSON.parse(row.cost ?? "{}") as Record<string, number>).map(([currency, amount]) => [currency, Math.round(amount * 10_000) / 10_000]),
    row.unpriced_ms,
  ]);
  assert.deepEqual(folded, [
    ["boat", [["USD", 0.18]], 0],
    ["hetzner", [["EUR", 0.3]], 0],
    ["namespace", [], 2 * HOUR],
  ]);
  assert.equal(w.log.lives(0, Number.MAX_SAFE_INTEGER).lives.length, 0, "the lives are folded");
  const after = w.report();
  assert.deepEqual(after.holders[0]!.allTime.cost, before.holders[0]!.allTime.cost);
  assert.deepEqual(after.holders[0]!.allTime.cost, [
    { currency: "EUR", amount: 0.3, estimated: true },
    { currency: "USD", amount: 0.18, estimated: true },
  ]);
  assert.equal(after.holders[0]!.allTime.unpricedHours, 2);
  assert.deepEqual(after.notShared, before.notShared);
  assert.deepEqual(after.notShared, [{ backend: "hetzner", label: "Hetzner Cloud", currency: "EUR", amount: 0.2 }]);
});

test("the sweep copies each day's charges from the start of last month on its first run, then again from today, and one backend failing does not stop another (115)", async () => {
  const w = world();
  const asked: [string, string][] = [];
  const meter = (amount: number): BoxMeter => ({
    howEstimated: "",
    chargesForTheDay: async (from, to) => {
      asked.push([new Date(from).toISOString(), new Date(to).toISOString()]);
      return [{ amount, currency: "EUR", sharedAmongTheDaysBoxes: false }];
    },
  });
  const failing: BoxMeter = { howEstimated: "", chargesForTheDay: async () => Promise.reject(new Error("the provider did not answer")) };
  const now = at("2026-12-10T12:00:00Z");
  await assert.rejects(copyBilledCharges([{ id: "broken", meter: failing }, { id: "hetzner", meter: meter(0.1) }, { id: "docker" }], w.log, now), /could not copy the billed charges of 1 backend/);
  assert.equal(asked.length, 40, "1 November to 10 December");
  assert.deepEqual(asked[0], ["2026-11-01T00:00:00.000Z", "2026-11-02T00:00:00.000Z"]);
  assert.deepEqual(asked.at(-1), ["2026-12-10T00:00:00.000Z", "2026-12-10T12:00:00.000Z"], "today counts up to now");
  asked.length = 0;
  await copyBilledCharges([{ id: "hetzner", meter: meter(0.2) }], w.log, at("2026-12-11T01:00:00Z"));
  assert.deepEqual(asked.map(([from]) => from.slice(0, 10)), ["2026-12-10", "2026-12-11"]);
  const charges = w.log.statsData().charges;
  assert.equal(charges.length, 41);
  assert.deepEqual(charges.filter((each) => each.day >= "2026-12-09").map((each) => [each.day, each.amount]), [
    ["2026-12-09", 0.1],
    ["2026-12-10", 0.2],
    ["2026-12-11", 0.2],
  ]);
});

test("bb box stats shows estimated cost before VAT per currency, never adding currencies, and says what it leaves out (115)", async () => {
  const w = world();
  const start = at("2026-12-01T00:00:00Z");
  w.made("bxboat", start, { price: BOAT_SMALL });
  w.released("bxboat", start + 3 * HOUR);
  w.made("bxhz", start, { backend: "hetzner", price: null });
  w.released("bxhz", start + 2 * HOUR);
  w.made("bxmac", start, { backend: "namespace", price: { is: "unpriced", bills: "existing" } });
  w.released("bxmac", start + 90 * MINUTE);
  hetznerDay(w, "2026-12-01", [
    { amount: 1.8, currency: "EUR", sharedAmongTheDaysBoxes: true },
    { amount: 0.84, currency: "EUR", sharedAmongTheDaysBoxes: false },
  ]);
  const report = await boxStats(
    {
      boxLog: w.log,
      backends: () => [
        { id: "boat", label: "boat.dev" },
        { id: "hetzner", label: "Hetzner Cloud" },
        { id: "namespace", label: "Namespace" },
      ],
      projects: async () => [],
      costEstimates: () => [
        { backend: "boat", words: "the list price while it runs." },
        { backend: "unused", words: "never shown." },
      ],
      now: () => w.clock.now,
    },
    { by: "month" },
  );
  const threads = report.holders.find((each) => each.holder === "threads")!;
  assert.deepEqual(threads.totals.cost, [
    { currency: "EUR", amount: 1.8, estimated: true },
    { currency: "USD", amount: 0.054, estimated: true },
  ]);
  assert.equal(threads.totals.unpricedHours, 1.5);
  assert.deepEqual(report.costEstimates, [{ backend: "boat", label: "boat.dev", words: "the list price while it runs." }]);
  const text = statsText(report);
  assert.match(text, /Estimated cost/);
  assert.match(text, /December 2026 .*EUR 1\.80, \$0\.05\n/);
  assert.match(text, /Cost is an estimate before VAT, in each backend's own currency\. Costs in different currencies are never added\./);
  assert.match(text, /boat\.dev: the list price while it runs\./);
  assert.match(text, /1\.5 box hours on backends that bill have no price, so they are not in the cost\./);
  assert.match(text, /Charges not shared to any box: Hetzner Cloud EUR 0\.84\./);
  assert.doesNotMatch(text, /never shown|Cost is not counted yet/);
});
