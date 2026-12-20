import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { scopedStorage } from "../src/backends/index.ts";
import type { Backend, PowerState } from "../src/backends/types.ts";
import { BY_COMMAND, BY_PERSON, byAgent, type BoxEvent, type BoxEventKind, type BoxFacts } from "../src/core/box-log.ts";
import type { LivesRead, RecordSeen } from "../src/core/box-stats.ts";
import { Boxes, OPERATOR, SPARES, type BoxRecord, type BoxesDeps } from "../src/core/boxes.ts";
import type { GeneralConfig } from "../src/core/config.ts";
import { openBoxFiles, type AttachedFile } from "../src/plugin/attached-files.ts";
import { askerOf } from "../src/plugin/asker.ts";
import { ATTACHED_LIFE_CAP, BOX_LOG_MIGRATIONS, BoxLogStore } from "../src/plugin/box-log-store.ts";
import { BOX_FAILURES_MIGRATION, BOX_MADE_UNDER_MIGRATION, BOX_NO_COST_MIGRATION } from "../src/plugin/box-stats-store.ts";
import { parseDayKey } from "../src/core/calendar.ts";
import { statsReport } from "../src/core/stats-report.ts";
import { eventLine, type BoxView } from "../src/plugin/views.ts";
import { headline } from "../src/app/box-words.ts";
import { FakeBackend } from "./fake-backend.ts";
import { MemoryStorage, tempDir } from "./helpers.ts";
import { COMMAND, readyBox as readySnapshotBox, rejection, standing, world as snapshotWorld } from "./snapshot-world.ts";
import { storage } from "./box-files.ts";

const THREAD = "thr_one";
const ALL_TIME = Number.MAX_SAFE_INTEGER;
const MB = 1024 * 1024;

function opened(migrations: readonly string[] = BOX_LOG_MIGRATIONS) {
  const folder = tempDir("box-stats");
  const source = storage(folder);
  const files = openBoxFiles(source, { log: migrations, history: [] });
  return { folder, source, files };
}

function event(box: string, at: number, kind: BoxEventKind, more: Partial<BoxEvent> = {}): BoxEvent {
  return { box, thread: THREAD, name: "amber-fox", at, kind, by: BY_COMMAND, ...more };
}

const MADE_FACTS: BoxFacts = { backend: "fake", kind: "linux", os: "linux", size: { cores: 2, memoryMiB: 4096, diskGiB: 20, gpu: "none" }, thread: THREAD, project: null, from: "cold" };

function stretches(read: LivesRead, box?: string): [string, number, number | null][] {
  return read.spans.filter((span) => span.running && (box === undefined || span.box === box)).map((span) => [span.holder, span.start, span.end]);
}

function failed(read: LivesRead, box: string): [string, number, string][] {
  return read.failures.filter((failure) => failure.box === box).map((failure) => [failure.holder, failure.at, failure.kind]);
}

function boxesWorld(deps: Partial<BoxesDeps> = {}, backendOptions: Partial<ConstructorParameters<typeof FakeBackend>[0]> = {}) {
  const root = tempDir("box-stats-boxes");
  const kv = new MemoryStorage();
  const backendStorage = scopedStorage(kv, "backend/fake/");
  let handle: Database.Database | null = null;
  const files = openBoxFiles({ database: () => (handle?.open ? handle : (handle = new Database(join(root, "data.db")))) as never }, { log: BOX_LOG_MIGRATIONS, history: [] });
  let clock: number | null = null;
  const now = () => clock ?? Date.now();
  const log = new BoxLogStore({ file: files.log, now });
  const state = {
    kv,
    log,
    backend: new FakeBackend({ root, storage: backendStorage, ...backendOptions }),
    errors: [] as string[],
    boxes: null as unknown as Boxes,
    general: { perThreadLimit: null, enrol: false, sizes: {}, spares: {} } as GeneralConfig,
    setClock(at: number | null) {
      clock = at;
    },
    async guestPower(box: BoxRecord, power: PowerState): Promise<void> {
      const key = `guest/${box.guest!.ref}`;
      await backendStorage.set(key, { ...(await backendStorage.get<Record<string, unknown>>(key)), power });
    },
  };
  const backends = {
    get: (id: string): Backend | null => (id === state.backend.id ? state.backend : null),
    active: (): Backend[] => [state.backend],
    on: (): Backend[] => [state.backend],
    kinds: () => state.backend.kinds().map((kind) => ({ kind, backend: state.backend as Backend })),
  };
  state.boxes = new Boxes({
    kv,
    backends,
    general: async () => state.general,
    notify: () => {},
    thread: async () => ({ state: "live", said: "live" }),
    logError: (operation, error) => state.errors.push(`${operation}: ${error instanceof Error ? error.message : String(error)}`),
    unenrol: async () => {},
    events: log,
    now,
    ...deps,
  });
  return state;
}

async function readyBox(state: ReturnType<typeof boxesWorld>): Promise<BoxRecord> {
  const box = await state.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: byAgent(THREAD) });
  const settled = await state.boxes.settled(box);
  assert.equal(settled?.state, "ready");
  return settled!;
}

test("a box resized while stopped gathers no hours (115)", async () => {
  const state = boxesWorld();
  state.setClock(1_000);
  const box = await readyBox(state);
  state.setClock(2_000);
  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  state.backend.resizeWays = { cores: "live", memory: "live", disk: "no", shrinks: true };
  state.setClock(3_000);
  await state.boxes.resize(THREAD, box.id, { cores: 4, memoryGiB: 8 }, { who: BY_PERSON });
  assert.equal(state.log.latest(box.id, ["resized"])?.power, "stopped", "the resize says the box stayed stopped");
  const read = state.log.lives(0, ALL_TIME);
  assert.equal(read.lives[0]?.size?.cores, 4, "the life has the new size");
  assert.deepEqual(stretches(read), [["threads", 1_000, 2_000]], "no hours after the stop");
  assert.deepEqual(state.errors, []);
});

test("a restore that leaves the box stopped closes its stretch of running time (115)", async () => {
  const state = snapshotWorld();
  const box = await readySnapshotBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  state.tick(60_000);
  state.provider.rollback = "failed";
  await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.equal((await state.boxes.find(box.id))?.state, "stopped");
  const failed = state.log.latest(box.id, ["restore-failed"])!;
  assert.equal(failed.power, "stopped");
  const spans = state.log.lives(0, ALL_TIME).spans.filter((span) => span.box === box.id && span.running);
  assert.ok(spans.length > 0);
  assert.ok(spans.every((span) => span.end !== null), "no stretch of running time runs on");
  assert.equal(spans.at(-1)!.end, failed.at);
});

test("a spare claim makes no second life or open stretch, and keeps the time the thread waited as its time to ready (115)", async () => {
  const state = boxesWorld();
  state.general = { ...state.general, spares: { linux: 1 } };
  await state.boxes.keepSpares();
  await state.boxes.idle();
  const [spare] = await state.boxes.list(SPARES);
  assert.equal(spare?.state, "ready");
  const box = await state.boxes.acquire({ threadId: THREAD, projectId: "prj_one", kind: "linux", who: byAgent(THREAD) });
  assert.equal(box.id, spare!.id, "the spare was claimed");
  assert.deepEqual(state.log.events(box.id).map((each) => each.kind).filter((kind) => kind === "made" || kind === "ready"), ["made", "ready", "made", "ready"], "the claim keeps its made and ready");
  const read = state.log.lives(0, ALL_TIME);
  assert.equal(read.lives.length, 1, "one life");
  const [life] = read.lives;
  assert.equal(life!.holder, "threads");
  assert.equal(life!.project, "prj_one");
  assert.equal(life!.from, "spare", "it counts as made from a spare");
  assert.ok(life!.claimedAt !== null, "it was claimed from the spares");
  assert.equal(life!.waitedMs, box.timings.spare, "the wait bb-box timed is its time to ready");
  assert.ok(life!.readyMs !== null, "the spare's own time to ready stays");
  const open = read.spans.filter((span) => span.end === null);
  assert.equal(open.length, 1, "one stretch runs");
  assert.equal(open[0]!.holder, "threads");
  assert.deepEqual(read.spans.map((span) => span.holder), ["spares", "threads"]);
  assert.equal(state.log.foldFailures, null);
});

test("a box whose released event was lost is ended by the sweep's reconcile, at the last time it was seen (115)", () => {
  let now = 0;
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log, now: () => now });
  log.record(event("bxlost", 10, "made", { power: "running", facts: MADE_FACTS }));
  log.record(event("bxlost", 40, "ready"));
  log.record(event("bxkept", 10, "made", { power: "running", facts: MADE_FACTS }));
  now = 100;
  log.record(event("bxnew", 100, "made", { power: "running", facts: MADE_FACTS }));
  const kept: RecordSeen = { box: "bxkept", thread: THREAD, project: null, madeAt: 10, readyAt: 20, stoppedAt: null, power: "running", dead: null, backend: "fake", kind: "linux", os: "linux", size: null, from: "cold" };
  log.reconcile([kept], () => [], 100);
  const read = log.lives(0, ALL_TIME);
  const lost = read.lives.find((life) => life.box === "bxlost")!;
  assert.deepEqual([lost.ended, lost.endedAt], ["not-known", 40]);
  assert.deepEqual(stretches(read, "bxlost"), [["threads", 10, 40]]);
  assert.equal(read.lives.find((life) => life.box === "bxkept")!.ended, null, "a box with a record runs on");
  assert.deepEqual(stretches(read, "bxkept"), [["threads", 10, null]]);
  assert.equal(read.lives.find((life) => life.box === "bxnew")!.ended, null, "a box made while the records were listed runs on");
  log.record(event("bxlost", 120, "released", { power: "none" }));
  assert.deepEqual(log.lives(0, ALL_TIME).lives.find((life) => life.box === "bxlost")!.ended, "not-known", "a late release changes nothing");
});

test("the sweep's reconcile starts and stops a stretch where the record's power disagrees (115)", () => {
  let now = 0;
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log, now: () => now });
  log.record(event("bxone", 10, "made", { power: "running", facts: MADE_FACTS }));
  const record: RecordSeen = { box: "bxone", thread: THREAD, project: null, madeAt: 10, readyAt: 20, stoppedAt: 50, power: "stopped", dead: null, backend: "fake", kind: "linux", os: "linux", size: null, from: "cold" };
  now = 100;
  log.reconcile([record], () => [], 100);
  assert.deepEqual(stretches(log.lives(0, ALL_TIME)), [["threads", 10, 50]]);
  now = 200;
  log.reconcile([{ ...record, power: "running", stoppedAt: null }], () => [], 200);
  assert.deepEqual(stretches(log.lives(0, ALL_TIME)), [["threads", 10, 50], ["threads", 200, null]]);
});

test("a box that stopped, went missing from its records and came back running counts no box hours for the time it was stopped (129)", () => {
  const hour = 60 * 60_000;
  const midnight = Date.parse("2026-12-01T00:00:00Z");
  let now = midnight + hour;
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log, now: () => now, timeZone: () => "UTC" });
  const facts: BoxFacts = { ...MADE_FACTS, backend: "namespace:a", kind: "macos", os: "macos" };
  log.record(event("bxmac", now, "made", { power: "running", facts }));
  now = midnight + 2 * hour;
  log.record(event("bxmac", now, "stopped", { power: "stopped" }));
  const record: RecordSeen = { box: "bxmac", thread: THREAD, project: null, madeAt: midnight + hour, readyAt: midnight + hour, stoppedAt: now, power: "stopped", dead: null, backend: "namespace:a", kind: "macos", os: "macos", size: null, from: "cold" };
  log.reconcile([record], () => [], now);
  now = midnight + 3 * hour;
  log.reconcile([], () => [], now);
  assert.equal(log.lives(0, ALL_TIME).lives[0]!.ended, "not-known", "the sweep ends a life whose record went missing");
  now = midnight + 5 * hour;
  log.reconcile([{ ...record, power: "running", stoppedAt: null }], () => [], now);
  now = midnight + 6 * hour;
  const report = statsReport(log.statsData(), { from: parseDayKey("2026-12-01")!, to: parseDayKey("2026-12-01")!, by: "day", group: null, filters: {} }, now, "UTC");
  const threads = report.holders.find((each) => each.holder === "threads")!;
  assert.equal(threads.totals.boxHours, 2, "1 hour running before the stop and 1 since it came back");
  assert.match(log.checks().find((each) => each.id === "box-stats")!.detail, /^1 box life and 2 stretches of running time, /);
  log.record(event("bxmac", now, "released", { power: "none" }));
  now = Date.parse("2027-01-15T00:00:00Z");
  const folding = new BoxLogStore({ file: files.log, now: () => now, timeZone: () => "UTC", lifeCap: 0 });
  folding.prune(new Set());
  assert.deepEqual(folding.lives(0, ALL_TIME).spans, [], "the month fold took the box's stretches");
  const folded = statsReport(folding.statsData(), { from: parseDayKey("2026-12-01")!, to: parseDayKey("2026-12-31")!, by: "month", group: null, filters: {} }, now, "UTC");
  assert.equal(folded.holders.find((each) => each.holder === "threads")!.totals.boxHours, 2, "the month total counts running time only");
});

test("a fold that fails keeps its event, and the Box stats check says how many events stats missed (115)", () => {
  let now = 500;
  const { source, files } = opened();
  const log = new BoxLogStore({ file: files.log, now: () => now });
  source.handle().exec("DROP TABLE boxlog.box_spans");
  log.record(event("bxone", 10, "made", { power: "running", facts: MADE_FACTS }));
  now = 600;
  log.record(event("bxone", 20, "ready"));
  assert.deepEqual(log.events("bxone").map((each) => each.kind), ["made", "ready"], "the events are kept");
  assert.equal(log.failures, null, "the box log wrote them");
  assert.equal(log.foldFailures?.count, 1);
  const check = log.checks().find((each) => each.id === "box-stats")!;
  assert.equal(check.status, "warn");
  assert.equal(check.detail, "Box stats missed 1 event, from 1 January 1970 at 00:00 UTC to 1 January 1970 at 00:00 UTC: no such table: boxlog.box_spans. The box log kept them.");
  const lives = source.handle().prepare("SELECT made_at, ready_at, partial FROM boxlog.box_lives").all();
  assert.deepEqual(lives, [{ made_at: null, ready_at: 20, partial: 1 }], "the failed fold left no part of its life, and the next event began a partial one");
});

test("the backfill reads box records, released boxes' snapshots and the earlier events, merges with lives folded since, and is idempotent (115)", () => {
  const folder = tempDir("box-stats-backfill");
  const before = storage(folder);
  const old = openBoxFiles(before, { log: BOX_LOG_MIGRATIONS.slice(0, -1), history: [] });
  const insert = before.handle().prepare("INSERT INTO boxlog.box_events (box, thread, name, at, kind, who) VALUES (?, ?, 'amber-fox', ?, ?, 'command')");
  for (const [box, at, kind] of [
    ["bxold", 100, "made"],
    ["bxold", 200, "ready"],
    ["bxold", 900, "stopped"],
    ["bxlive", 100, "made"],
    ["bxlive", 150, "ready"],
    ["bxlive", 160, "start-failed"],
    ["bxgone", 50, "made"],
    ["bxgone", 60, "ready"],
    ["bxgone", 500, "released"],
    ["bxdead", 100, "made"],
    ["bxdead", 110, "ready"],
    ["bxdead", 700, "stopped"],
  ] as const) insert.run(box, THREAD, at, kind);
  assert.equal(old.log.problem, null);
  before.close();

  const after = storage(folder);
  const files = openBoxFiles(after, { log: BOX_LOG_MIGRATIONS, history: [] });
  assert.equal(files.log.migrationsRun, 1);
  let now = 1_000;
  const log = new BoxLogStore({ file: files.log, now: () => now });
  log.record(event("bxlive", 1_000, "stopped", { power: "stopped" }));
  log.record(event("bxlive", 1_500, "start-failed"));
  log.record(event("bxlive", 2_000, "started", { power: "running" }));
  const records: RecordSeen[] = [
    { box: "bxold", thread: THREAD, project: "prj_one", madeAt: 100, readyAt: 200, stoppedAt: null, power: "stopped", dead: null, backend: "fake", kind: "linux", os: "linux", size: null, from: "cold" },
    { box: "bxlive", thread: THREAD, project: "prj_one", madeAt: 100, readyAt: 150, stoppedAt: null, power: "running", dead: null, backend: "fake", kind: "linux", os: "linux", size: { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "none" }, from: "cold" },
    { box: "bxfailed", thread: THREAD, project: null, madeAt: 300, readyAt: null, stoppedAt: null, power: "none", dead: "acquire-failed", backend: "fake", kind: "linux", os: "linux", size: null, from: "cold" },
    { box: "bxdead", thread: THREAD, project: null, madeAt: 100, readyAt: 110, stoppedAt: null, power: "none", dead: "gone", backend: "fake", kind: "linux", os: "linux", size: null, from: "cold" },
  ];
  const released = () => [{ box: "bxsnap", thread: "thr_two", kind: "linux-desktop", os: "linux", at: 400, how: "released" as const }];
  assert.equal(log.statsBackfilledAt(), null);
  now = 3_000;
  log.reconcile(records, released, now);
  assert.equal(log.statsBackfilledAt(), 3_000, "the mark is saved");
  const first = log.lives(0, ALL_TIME);
  const life = (box: string) => first.lives.find((each) => each.box === box)!;
  assert.deepEqual(first.lives.map((each) => each.box).sort(), ["bxdead", "bxfailed", "bxgone", "bxlive", "bxold", "bxsnap"]);
  assert.deepEqual([life("bxold").madeAt, life("bxold").readyAt, life("bxold").ended, life("bxold").backfilled], [100, 200, null, true]);
  assert.deepEqual(stretches(first, "bxold"), [["threads", 200, 900]]);
  assert.deepEqual([life("bxlive").madeAt, life("bxlive").partial, life("bxlive").backfilled, life("bxlive").size?.cores], [100, false, true, 2], "events from before the fold began are read once");
  assert.deepEqual(failed(first, "bxlive"), [["threads", 160, "start-failed"], ["threads", 1_500, "start-failed"]], "each failed start keeps its own time");
  assert.deepEqual(stretches(first, "bxlive"), [["threads", 150, 1_000], ["threads", 2_000, null]], "the backfill ends where the fold began");
  assert.deepEqual([life("bxgone").ended, life("bxgone").endedAt], ["released", 500]);
  assert.deepEqual(stretches(first, "bxgone"), [["threads", 60, 500]]);
  assert.deepEqual([life("bxsnap").ended, life("bxsnap").endedAt, life("bxsnap").partial, life("bxsnap").kind], ["released", 400, true, "linux-desktop"]);
  assert.deepEqual(stretches(first, "bxsnap"), []);
  assert.deepEqual([life("bxfailed").ended, life("bxfailed").endedAt], ["acquire-failed", 300], "a record that already failed ends as a failed acquire");
  assert.deepEqual([life("bxdead").ended, life("bxdead").goneAt], [null, 700], "a record that is already gone is marked gone");
  assert.deepEqual(stretches(first, "bxdead"), [["threads", 110, 700]]);

  const without = (read: LivesRead) => ({ lives: read.lives.map(({ seenAt: _, ...rest }) => rest), spans: read.spans });
  now = 4_000;
  after.handle().exec("DELETE FROM boxlog.box_stats_marks WHERE name = 'backfilled'");
  log.reconcile(records, released, now);
  assert.deepEqual(without(log.lives(0, ALL_TIME)), without(first), "a second backfill changes nothing");
  now = 5_000;
  log.reconcile(records, released, now);
  assert.deepEqual(without(log.lives(0, ALL_TIME)), without(first), "a later reconcile changes nothing");
  assert.equal(log.statsBackfilledAt(), 4_000);
});

test("a backfilled life with no backend takes it from its events where they carry one name that one backend has now, on every reconcile, and only once (#1571)", () => {
  const { source, files } = opened();
  const insert = source.handle().prepare("INSERT INTO boxlog.box_events (box, thread, name, at, kind, who, backend) VALUES (?, ?, 'amber-fox', ?, ?, 'command', ?)");
  for (const [box, at, kind, backend] of [
    ["bxone", 100, "made", null],
    ["bxone", 200, "ready", null],
    ["bxone", 800, "release-asked", "Proxmox LXC on build-1"],
    ["bxone", 900, "released", "Proxmox LXC on build-1"],
    ["bxexample", 100, "made", null],
    ["bxexample", 900, "released", "Namespace (example)"],
    ["bxnone", 100, "made", null],
    ["bxnone", 900, "released", null],
    ["bxshared", 100, "made", null],
    ["bxshared", 900, "released", "Namespace"],
    ["bxunknown", 100, "made", null],
    ["bxunknown", 900, "released", "Tart on build-2"],
    ["bxtwo", 100, "made", null],
    ["bxtwo", 800, "release-asked", "Namespace (example)"],
    ["bxtwo", 900, "released", "Proxmox LXC on build-1"],
    ["bxkept", 100, "made", null],
    ["bxkept", 900, "release-asked", "Proxmox LXC on build-1"],
  ] as const) insert.run(box, THREAD, at, kind, backend);
  let now = 1_000;
  const log = new BoxLogStore({ file: files.log, now: () => now });
  const kept: RecordSeen = { box: "bxkept", thread: THREAD, project: null, madeAt: 100, readyAt: 150, stoppedAt: null, power: "running", dead: null, backend: "docker", kind: "linux", os: "linux", size: null, from: "cold" };
  const backendOf = () => Object.fromEntries(log.lives(0, ALL_TIME).lives.map((life) => [life.box, life.backend]));
  log.reconcile([kept], () => [], now);
  assert.ok(log.statsBackfilledAt() !== null, "the backfill has run and saved its mark, as on an install from before this change");
  assert.deepEqual(backendOf(), { bxone: null, bxexample: null, bxnone: null, bxshared: null, bxunknown: null, bxtwo: null, bxkept: "docker" });
  assert.deepEqual(
    Object.fromEntries(log.lives(0, ALL_TIME).lives.map((life) => [life.box, life.backendName])),
    { bxone: "Proxmox LXC on build-1", bxexample: "Namespace (example)", bxnone: null, bxshared: "Namespace", bxunknown: "Tart on build-2", bxtwo: "Proxmox LXC on build-1", bxkept: "Proxmox LXC on build-1" },
    "the backfill keeps with each life the newest name its events carry (#1584)",
  );

  const named = [
    { id: "proxmox-lxc", built: true, label: "Proxmox LXC on build-1" },
    { id: "namespace:a", built: true, label: "Namespace" },
    { id: "namespace:b", built: true, label: "Namespace" },
    { id: "namespace:c", built: true, label: "Namespace (example)" },
  ] as const;
  now = 2_000;
  log.reconcile([kept], () => [], now, named);
  const filled = { bxone: "proxmox-lxc", bxexample: "namespace:c", bxnone: null, bxshared: null, bxunknown: null, bxtwo: null, bxkept: "docker" };
  assert.deepEqual(backendOf(), filled, "one name one backend has fills the backend; no name, a shared name, an unknown name or two names leave it unknown; a known backend stays");
  const before = log.lives(0, ALL_TIME);
  now = 3_000;
  log.reconcile([kept], () => [], now, named);
  assert.deepEqual(log.lives(0, ALL_TIME).lives.map(({ seenAt: _, ...rest }) => rest), before.lives.map(({ seenAt: _, ...rest }) => rest), "a second reconcile changes nothing");
});

test("a name a backend in settings that is not built could give is never used to fill a life's backend, as its lives may carry that name (#1571)", () => {
  const { source, files } = opened();
  const insert = source.handle().prepare("INSERT INTO boxlog.box_events (box, thread, name, at, kind, who, backend) VALUES (?, ?, 'amber-fox', ?, ?, 'command', ?)");
  for (const [box, at, kind, backend] of [
    ["bxexample", 100, "made", null],
    ["bxexample", 900, "released", "Namespace (example)"],
    ["bxlab", 100, "made", null],
    ["bxlab", 900, "released", "Proxmox LXC on build-1"],
  ] as const) insert.run(box, THREAD, at, kind, backend);
  const log = new BoxLogStore({ file: files.log, now: () => 1_000 });
  log.reconcile([], () => [], 1_000, [
    { id: "namespace:a", built: true, label: "Namespace (example)" },
    { id: "namespace:b", built: false, driverLabel: "Namespace" },
    { id: "proxmox-lxc", built: true, label: "Proxmox LXC on build-1" },
  ]);
  const backendOf = Object.fromEntries(log.lives(0, ALL_TIME).lives.map((life) => [life.box, life.backend]));
  assert.deepEqual(backendOf, { bxexample: null, bxlab: "proxmox-lxc" }, "a Namespace backend not built could carry the name too, so only the Proxmox life is filled");
});

test("the migration for failures gives each failed start and release a life already counted a row at the time it was made or claimed (115)", () => {
  const folder = tempDir("box-stats-failures");
  const before = storage(folder);
  openBoxFiles(before, { log: BOX_LOG_MIGRATIONS.slice(0, BOX_LOG_MIGRATIONS.indexOf(BOX_FAILURES_MIGRATION)), history: [] });
  const life = before.handle().prepare("INSERT INTO boxlog.box_lives (box, thread, project, made_at, claimed_at, first_at, seen_at, failed_starts, failed_releases) VALUES (?, ?, 'prj_one', ?, ?, ?, 900, ?, ?)");
  life.run("bxmade", THREAD, 100, null, 100, 2, 1);
  life.run("bxclaim", THREAD, 50, 300, 50, 0, 1);
  life.run("bxpartial", OPERATOR, null, null, 700, 1, 0);
  life.run("bxfine", THREAD, 100, null, 100, 0, 0);
  before.close();

  const after = storage(folder);
  const files = openBoxFiles(after, { log: BOX_LOG_MIGRATIONS, history: [] });
  assert.equal(files.log.migrationsRun, BOX_LOG_MIGRATIONS.length - BOX_LOG_MIGRATIONS.indexOf(BOX_FAILURES_MIGRATION));
  const read = new BoxLogStore({ file: files.log }).lives(0, ALL_TIME);
  assert.deepEqual(
    read.failures.map((failure) => [failure.box, failure.holder, failure.at, failure.kind, failure.project]).sort(),
    [
      ["bxclaim", "threads", 300, "release-failed", "prj_one"],
      ["bxmade", "threads", 100, "release-failed", "prj_one"],
      ["bxmade", "threads", 100, "start-failed", "prj_one"],
      ["bxmade", "threads", 100, "start-failed", "prj_one"],
      ["bxpartial", "machines", 700, "start-failed", "prj_one"],
    ],
  );
});

test("event pruning counts event rows only: lives filling the file do not prune events (115)", () => {
  const { source, files } = opened();
  const small: AttachedFile = { ...files.log, spec: { ...files.log.spec, capBytes: 2 * MB } };
  const db = source.handle();
  const life = db.prepare(`INSERT INTO boxlog.box_lives (box, thread, project, seen_at, made_at, ended_at, ended, backend, kind, os) VALUES (?, ?, ?, 1, 1, 2, 'released', ?, 'linux', 'linux')`);
  db.transaction(() => {
    for (let i = 0; small.usedBytes()! < 1.8 * MB; i++) life.run(`bx${i}`.padEnd(32, "x"), "t".repeat(64), "p".repeat(64), "b".repeat(64));
  })();
  const log = new BoxLogStore({ file: small });
  for (let i = 0; i < 500; i++) log.record(event(`bx${i % 20}`, i, "stopped"));
  assert.equal(log.failures, null);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM boxlog.box_events").get() as { count: number }).count, 500, "every event is kept");
});

test("acquire-failed ends a life once; gone stops its stretch and marks it gone, and a later event means it goes on (115)", () => {
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log });
  const life = (box: string) => log.lives(0, ALL_TIME).lives.find((each) => each.box === box)!;
  log.record(event("bxgone", 10, "made", { power: "running", facts: MADE_FACTS }));
  log.record(event("bxgone", 20, "gone", { power: "none" }));
  assert.deepEqual([life("bxgone").ended, life("bxgone").goneAt], [null, 20], "gone does not end the life");
  assert.deepEqual(stretches(log.lives(0, ALL_TIME), "bxgone"), [["threads", 10, 20]]);
  log.record(event("bxgone", 30, "started", { power: "running" }));
  assert.equal(life("bxgone").goneAt, null, "a later event means the life goes on");
  log.record(event("bxgone", 40, "gone", { power: "none" }));
  assert.equal(life("bxgone").goneAt, 40, "it can go again");
  log.record(event("bxgone", 50, "released", { power: "none" }));
  log.record(event("bxgone", 60, "started", { power: "running" }));
  assert.deepEqual([life("bxgone").ended, life("bxgone").endedAt], ["released", 50], "dropping the record ends it, once");
  assert.deepEqual(stretches(log.lives(0, ALL_TIME), "bxgone"), [["threads", 10, 20], ["threads", 30, 40]]);

  log.record(event("bxfail", 10, "made", { power: "running", facts: MADE_FACTS }));
  log.record(event("bxfail", 12, "acquire-failed", { power: "none" }));
  log.record(event("bxfail", 13, "started", { power: "running" }));
  assert.deepEqual([life("bxfail").ended, life("bxfail").endedAt], ["acquire-failed", 12]);
  assert.deepEqual(stretches(log.lives(0, ALL_TIME), "bxfail"), [["threads", 10, 12]]);

  log.record(event("bxspare", 10, "made", { thread: SPARES, power: "stopped", facts: { ...MADE_FACTS, thread: SPARES } }));
  log.record(event("bxspare", 20, "made", { power: "stopped", facts: { ...MADE_FACTS, from: "spare", waitedMs: 5 } }));
  log.record(event("bxspare", 30, "start-failed"));
  assert.deepEqual([life("bxspare").from, life("bxspare").ended, life("bxspare").holder], ["spare", null, "threads"]);
  assert.deepEqual(failed(log.lives(0, ALL_TIME), "bxspare"), [["threads", 30, "start-failed"]], "a failed claim is a made from a spare, then a failed start");
  assert.equal(log.failures, null);
});

test("a resize or transfer splits a stretch only while the box runs, and a transfer moves it to the new holder (115)", () => {
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log });
  log.record(event("bxone", 10, "made", { power: "running", facts: MADE_FACTS }));
  log.record(event("bxone", 20, "transferred", { facts: { thread: OPERATOR, project: null } }));
  log.record(event("bxone", 30, "stopped", { power: "stopped" }));
  log.record(event("bxone", 40, "transferred", { facts: { thread: "thr_two", project: "prj_two" } }));
  log.record(event("bxone", 50, "resized", { power: "stopped", facts: { size: { cores: 8, memoryMiB: 8192, diskGiB: 20, gpu: "none" } } }));
  log.record(event("bxone", 60, "started", { power: "running" }));
  log.record(event("bxone", 60, "started", { power: "running" }));
  log.record(event("bxone", 55, "stopped", { power: "stopped" }));
  const read = log.lives(0, ALL_TIME);
  assert.deepEqual(stretches(read), [["threads", 10, 20], ["machines", 20, 30], ["threads", 60, 60]], "a repeated start opens nothing, and an end before the start is the start");
  assert.deepEqual([read.lives[0]!.thread, read.lives[0]!.project, read.lives[0]!.size?.cores], ["thr_two", "prj_two", 8]);
});

test("a box keeps the holder, thread and project it was made under through transfers, and a spare claim or a late made sets them (115)", () => {
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log });
  log.record(event("bxmade", 10, "made", { power: "running", facts: { ...MADE_FACTS, project: "prj_one" } }));
  log.record(event("bxmade", 20, "transferred", { facts: { thread: OPERATOR, project: null } }));
  log.record(event("bxmade", 30, "transferred", { facts: { thread: "thr_two", project: "prj_two" } }));
  log.record(event("bxspare", 10, "made", { thread: SPARES, power: "running", facts: { ...MADE_FACTS, thread: SPARES } }));
  log.record(event("bxspare", 20, "made", { power: "running", facts: { ...MADE_FACTS, from: "spare", project: "prj_one" } }));
  log.record(event("bxspare", 30, "transferred", { facts: { thread: OPERATOR, project: null } }));
  log.record(event("bxlate", 10, "started", { thread: "thr_two", power: "running" }));
  log.record(event("bxlate", 20, "made", { power: "running", facts: { ...MADE_FACTS, project: "prj_one" } }));
  log.record(event("bxlate", 30, "transferred", { facts: { thread: OPERATOR, project: null } }));
  const madeUnder = Object.fromEntries(log.lives(0, ALL_TIME).lives.map((life) => [life.box, [life.madeUnder.holder, life.madeUnder.thread, life.madeUnder.project, life.holder]]));
  assert.deepEqual(madeUnder, {
    bxmade: ["threads", THREAD, "prj_one", "threads"],
    bxspare: ["threads", THREAD, "prj_one", "machines"],
    bxlate: ["threads", THREAD, "prj_one", "machines"],
  });
});

test("the migration for made holders takes each life's from its first stretch after it was made or claimed, and the life's own where it has none (115)", () => {
  const folder = tempDir("box-stats-made-under");
  const before = storage(folder);
  openBoxFiles(before, { log: BOX_LOG_MIGRATIONS.slice(0, BOX_LOG_MIGRATIONS.indexOf(BOX_MADE_UNDER_MIGRATION)), history: [] });
  const db = before.handle();
  const life = db.prepare("INSERT INTO boxlog.box_lives (box, thread, project, made_at, claimed_at, first_at, seen_at) VALUES (?, ?, NULL, 10, ?, 10, 40)");
  const span = db.prepare("INSERT INTO boxlog.box_spans (life, started_at, ended_at, thread, project) VALUES ((SELECT id FROM boxlog.box_lives WHERE box = ?), ?, ?, ?, ?)");
  life.run("bxmoved", OPERATOR, null);
  span.run("bxmoved", 10, 20, THREAD, "prj_one");
  span.run("bxmoved", 20, null, OPERATOR, null);
  life.run("bxspare", OPERATOR, 20);
  span.run("bxspare", 10, 20, SPARES, null);
  span.run("bxspare", 20, 30, THREAD, "prj_one");
  span.run("bxspare", 30, null, OPERATOR, null);
  life.run("bxstopped", OPERATOR, null);
  before.close();

  const after = storage(folder);
  const files = openBoxFiles(after, { log: BOX_LOG_MIGRATIONS, history: [] });
  assert.equal(files.log.migrationsRun, BOX_LOG_MIGRATIONS.length - BOX_LOG_MIGRATIONS.indexOf(BOX_MADE_UNDER_MIGRATION));
  const lives = new BoxLogStore({ file: files.log }).lives(0, ALL_TIME).lives;
  assert.deepEqual(Object.fromEntries(lives.map((life) => [life.box, [life.madeUnder.holder, life.madeUnder.project]])), {
    bxmoved: ["threads", "prj_one"],
    bxspare: ["threads", "prj_one"],
    bxstopped: ["machines", null],
  });
});

test("a spare a thread starts on from BB's picker is transferred to your machines by BB Box, and its stretch moves with it (115)", async () => {
  let picker: string | null = null;
  const state: ReturnType<typeof boxesWorld> = boxesWorld({
    spareThread: async () => picker,
    enrol: async (box) => {
      await state.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
    },
  });
  state.general = { ...state.general, enrol: true, spares: { linux: 1 } };
  await state.boxes.keepSpares();
  await state.boxes.idle();
  const [spare] = await state.boxes.list(SPARES);
  assert.equal(spare?.enrol.state, "enrolled");
  picker = "thr_picker";
  await state.boxes.keepSpares();
  await state.boxes.idle();
  const [yours] = await state.boxes.list(OPERATOR);
  assert.equal(yours?.id, spare!.id);
  const transferred = state.log.latest(spare!.id, ["transferred"])!;
  assert.deepEqual(transferred.by, { is: "bb-box", why: "a thread started on its BB machine from BB's picker" });
  assert.equal(transferred.facts?.thread, OPERATOR);
  const read = state.log.lives(0, ALL_TIME);
  const life = read.lives.find((each) => each.box === spare!.id)!;
  assert.equal(life.holder, "machines");
  assert.equal(life.from, "spare");
  assert.ok(life.claimedAt !== null);
  assert.deepEqual(stretches(read, spare!.id).map(([holder, , end]) => [holder, end === null]), [["spares", false], ["machines", true]]);
});

test("a lost record the sweep restores from a running guest writes started by BB Box, which opens a stretch (115)", async () => {
  const state = boxesWorld();
  const box = await readyBox(state);
  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  assert.deepEqual(stretches(state.log.lives(0, ALL_TIME)).map(([, , end]) => end === null), [false]);
  await state.guestPower(box, "running");
  await state.kv.delete(`box/${THREAD}/${box.id}`);
  await state.kv.delete(`index/${box.id}`);
  assert.equal((await state.boxes.sweep()).adopted, 1);
  await state.boxes.idle();
  const started = state.log.latest(box.id, ["started", "stopped"])!;
  assert.equal(started.kind, "started");
  assert.deepEqual(started.by, { is: "bb-box", why: "it restored the box's lost record from its guest" });
  assert.deepEqual(stretches(state.log.lives(0, ALL_TIME)).map(([, , end]) => end === null), [false, true]);
});

test("a made event carries what the box is and the asking agent's provider and model (115)", async () => {
  const state = boxesWorld({ askerOf: async (threadId) => (threadId === THREAD ? { provider: "claude-code", model: "a-model" } : null) });
  const box = await readyBox(state);
  const made = state.log.latest(box.id, ["made"])!;
  assert.equal(made.power, "running");
  assert.deepEqual(
    { ...made.facts, size: undefined },
    { backend: box.backend, kind: "linux", os: "linux", size: undefined, thread: THREAD, project: null, from: "cold", provider: "claude-code", model: "a-model" },
  );
  const [life] = state.log.lives(0, ALL_TIME).lives;
  assert.deepEqual([life!.provider, life!.model, life!.backend, life!.from, life!.partial], ["claude-code", "a-model", box.backend, "cold", false]);
});

test("the asker's provider and model are left empty when BB does not answer in time (115)", async () => {
  const never = new Promise<never>(() => {});
  const sdk = { threads: { get: () => never, defaultExecutionOptions: () => never } };
  assert.equal(await askerOf(sdk as never, THREAD, 10), null);
  const answering = { threads: { get: async () => ({ providerId: "codex" }), defaultExecutionOptions: async () => ({ model: "b-model" }) } };
  assert.deepEqual(await askerOf(answering as never, THREAD, 1_000), { provider: "codex", model: "b-model" });
});

test("the reconcile leaves alone a box whose made was folded after the records were listed, though the box was made before (115)", () => {
  let now = 0;
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log, now: () => now });
  now = 150;
  log.record(event("bxflight", 10, "made", { power: "running", facts: MADE_FACTS }));
  log.reconcile([], () => [], 100);
  const life = log.lives(0, ALL_TIME).lives.find((each) => each.box === "bxflight")!;
  assert.equal(life.ended, null, "an acquire in flight is not ended");
  assert.deepEqual(stretches(log.lives(0, ALL_TIME)), [["threads", 10, null]]);
});

test("the reconcile reopens a life it ended as not known once the box has a record again, as when the sweep restores a lost record (115)", () => {
  let now = 0;
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log, now: () => now });
  log.record(event("bxback", 10, "made", { power: "running", facts: MADE_FACTS }));
  log.record(event("bxback", 40, "ready"));
  now = 100;
  log.reconcile([], () => [], 100);
  assert.deepEqual([log.lives(0, ALL_TIME).lives[0]!.ended, log.lives(0, ALL_TIME).lives[0]!.endedAt], ["not-known", 40]);
  const record: RecordSeen = { box: "bxback", thread: THREAD, project: null, madeAt: 10, readyAt: 40, stoppedAt: null, power: "running", dead: null, backend: "fake", kind: "linux", os: "linux", size: null, from: "cold" };
  now = 200;
  log.reconcile([record], () => [], 200);
  const read = log.lives(0, ALL_TIME);
  assert.deepEqual([read.lives[0]!.ended, read.lives[0]!.endedAt], [null, null], "the life goes on");
  assert.deepEqual(stretches(read), [["threads", 10, null]], "its stretch runs on from where it was cut");
  now = 300;
  log.reconcile([{ ...record, power: "stopped", stoppedAt: 250 }], () => [], 300);
  assert.deepEqual(stretches(log.lives(0, ALL_TIME)), [["threads", 10, 250]]);
});

test("the reconcile ends a live life whose record has failed, as a failed acquire (115)", () => {
  let now = 0;
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log, now: () => now });
  log.record(event("bxfail", 10, "made", { power: "running", facts: MADE_FACTS }));
  const failed: RecordSeen = { box: "bxfail", thread: THREAD, project: null, madeAt: 10, readyAt: null, stoppedAt: null, power: "none", dead: "acquire-failed", backend: "fake", kind: "linux", os: "linux", size: null, from: "cold" };
  now = 50;
  log.reconcile([{ ...failed, power: "running", dead: null }], () => [], 50);
  assert.ok(log.statsBackfilledAt() !== null, "the backfill has run, so the next reconcile is the sweep's own");
  now = 100;
  log.reconcile([failed], () => [], 100);
  const [life] = log.lives(0, ALL_TIME).lives;
  assert.deepEqual([life!.ended, life!.endedAt], ["acquire-failed", 50]);
  assert.deepEqual(stretches(log.lives(0, ALL_TIME)), [["threads", 10, 50]]);
});

test("a spare claim does not wait for BB to say the asker's provider and model, and its made event still carries them (115)", { timeout: 20_000 }, async () => {
  let claimed!: () => void;
  const afterTheClaim = new Promise<void>((resolve) => (claimed = resolve));
  const state = boxesWorld({
    askerOf: async () => {
      await afterTheClaim;
      return { provider: "claude-code", model: "a-model" };
    },
    spareClaimed: () => claimed(),
  });
  state.general = { ...state.general, spares: { linux: 1 } };
  await state.boxes.keepSpares();
  await state.boxes.idle();
  const [spare] = await state.boxes.list(SPARES);
  const box = await state.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: byAgent(THREAD) });
  assert.equal(box.id, spare!.id);
  await state.boxes.idle();
  const kinds = state.log.events(box.id).map((each) => each.kind);
  assert.deepEqual(kinds.slice(-2), ["made", "ready"], "the claim's made comes before its ready");
  const made = state.log.latest(box.id, ["made"])!;
  assert.deepEqual([made.facts?.from, made.facts?.provider, made.facts?.model], ["spare", "claude-code", "a-model"]);
  assert.equal(state.log.lives(0, ALL_TIME).lives[0]!.holder, "threads");
});

test("a claimed spare that waited stopped and whose start fails counts as made from a spare, then a failed start (115)", async () => {
  const state: ReturnType<typeof boxesWorld> = boxesWorld(
    {
      enrol: async (box) => {
        await state.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
      },
    },
    { keepsSession: () => true },
  );
  state.general = { ...state.general, enrol: true, spares: { linux: 1 } };
  for (let pass = 0; pass < 3 && (await state.boxes.list(SPARES))[0]?.state !== "stopped"; pass++) {
    await state.boxes.keepSpares();
    await state.boxes.idle();
  }
  const [spare] = await state.boxes.list(SPARES);
  assert.equal(spare?.state, "stopped", "the spare waits stopped");
  state.backend.startFault = new Error("the host is out of memory");
  const box = await state.boxes.acquire({ threadId: THREAD, projectId: "prj_one", kind: "linux", who: byAgent(THREAD) });
  assert.equal(box.id, spare!.id, "the stopped spare was claimed");
  await state.boxes.idle();
  assert.ok(state.log.latest(box.id, ["start-failed"]), "its start failed");
  const [life] = state.log.lives(0, ALL_TIME).lives;
  assert.deepEqual([life!.holder, life!.from, life!.ended, life!.claimedAt !== null], ["threads", "spare", null, true]);
  assert.deepEqual(failed(state.log.lives(0, ALL_TIME), box.id).map(([holder, , kind]) => [holder, kind]), [["threads", "start-failed"]]);
  assert.deepEqual(stretches(state.log.lives(0, ALL_TIME)).map(([holder, , end]) => [holder, end === null]), [["spares", false]], "no running time as the thread's box");
});

test("a lost record restored from a stopped guest says BB Box found the box stopped, in its history and on its page (115)", async () => {
  const state = boxesWorld();
  const box = await readyBox(state);
  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  await state.kv.delete(`box/${THREAD}/${box.id}`);
  await state.kv.delete(`index/${box.id}`);
  assert.equal((await state.boxes.sweep()).adopted, 1);
  await state.boxes.idle();
  const found = state.log.latest(box.id, ["started", "stopped"])!;
  assert.equal(found.kind, "stopped");
  assert.match(eventLine(found), /UTC: Found stopped by BB Box: it restored the box's lost record from its guest\.$/);
  const page = headline({ state: "stopped", log: state.log.view(box.id), reach: null, error: null } as unknown as BoxView, found.at + 60_000, {});
  assert.equal(page.words, "Stopped");
  assert.match(page.detail[0]!, /, found stopped by BB Box: it restored the box's lost record from its guest$/);
  assert.match(eventLine(state.log.latest(box.id, ["stop-asked"]) ?? found), /UTC: /);
  const asked = state.log.events(box.id).find((each) => each.kind === "stopped" && each.by.is === "person")!;
  assert.match(eventLine(asked), /UTC: Stopped by you\.$/, "a stop someone asked for still says who stopped it");
});

test("events shown to a thread or a person carry no facts, so a new holder cannot read an old holder's project, provider or model (115)", () => {
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log });
  log.record(event("bxone", 10, "made", { power: "running", facts: { ...MADE_FACTS, project: "prj_secret", provider: "claude-code", model: "a-model" } }));
  log.record(event("bxone", 20, "transferred", { facts: { thread: "thr_two", project: "prj_two" } }));
  const shown = log.newestEvents("bxone", null)!.events;
  assert.deepEqual(shown.map((each) => each.kind), ["made", "transferred"]);
  assert.ok(shown.every((each) => !("facts" in each)), "no event shows its facts");
  assert.equal(shown[0]!.power, "running", "power is still shown");
  assert.equal(log.latest("bxone", ["made"])?.facts?.project, "prj_secret", "box stats still read them");
});

test("a fold whose full file makes SQLite roll the whole write back keeps the event, and only stats miss it (115)", () => {
  const { source, files } = opened();
  const log = new BoxLogStore({ file: files.log });
  source.handle().exec("CREATE TRIGGER boxlog.file_full BEFORE INSERT ON box_spans BEGIN SELECT RAISE(ROLLBACK, 'database or disk is full'); END");
  log.record(event("bxone", 10, "made", { power: "running", facts: MADE_FACTS }));
  assert.deepEqual(log.events("bxone").map((each) => each.kind), ["made"], "the event is kept");
  assert.equal(log.failures, null, "the box log wrote it");
  assert.equal(log.foldFailures?.count, 1);
  assert.match(log.foldFailures!.lastError, /full/);
});

test("a snapshot event for a box with no life starts none (115)", () => {
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log });
  log.record(event("bxgone", 10, "snapshot-deleted"));
  log.record(event("bxgone", 20, "snapshot-lost"));
  assert.deepEqual(log.lives(0, ALL_TIME).lives, []);
  log.record(event("bxlive", 10, "made", { power: "running", facts: MADE_FACTS }));
  log.record(event("bxlive", 20, "snapshot-taken"));
  assert.deepEqual(log.lives(0, ALL_TIME).lives.map((each) => [each.box, each.seenAt]), [["bxlive", 20]], "a box with a life still notes it");
});

test("pruning says how many events it removed even when folding box stats fails (115)", () => {
  let now = 0;
  const { source, files } = opened();
  const errors: string[] = [];
  const log = new BoxLogStore({ file: files.log, now: () => now, logError: (operation) => errors.push(operation) });
  log.record(event("bxold", 0, "made", { power: "running", facts: MADE_FACTS }));
  log.record(event("bxold", 1, "released", { power: "none" }));
  source.handle().exec("DROP TABLE boxlog.box_months");
  now = 500 * 24 * 60 * 60_000;
  assert.equal(log.prune(new Set()), 2);
  assert.deepEqual(errors, ["fold box stats into months"]);
});

test("where BB refuses to attach the file, the stats migration runs in BB's database and the fold works there (115)", () => {
  const folder = tempDir("box-stats-shared");
  const source = storage(folder, true);
  const files = openBoxFiles(source, { log: BOX_LOG_MIGRATIONS, history: [] });
  assert.equal(files.shared, true);
  assert.equal(files.log.problem, null);
  const tables = (source.handle().prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name);
  for (const table of ["box_events", "box_lives", "box_spans", "box_stats_marks", "box_months", "box_month_peaks"]) assert.ok(tables.includes(table), `${table} is in BB's database`);
  let now = 0;
  const log = new BoxLogStore({ file: files.log, now: () => now });
  log.record(event("bxone", 10, "made", { power: "running", facts: MADE_FACTS }));
  log.record(event("bxone", 50, "released", { power: "none" }));
  assert.equal(log.foldFailures, null);
  assert.deepEqual(stretches(log.lives(0, ALL_TIME)), [["threads", 10, 50]]);
  now = 100;
  log.reconcile([], () => [], 100);
  assert.equal(log.statsBackfilledAt(), 100);
  const check = log.checks().find((each) => each.id === "box-stats")!;
  assert.equal(check.detail, "1 box life and 1 stretch of running time, at most 2,000 lives. Counts are complete from 1 January 1970 at 00:00 UTC.");
});

test("the Box stats check gives the cap with thousands separators, as the code sets it (115)", () => {
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log });
  assert.equal(ATTACHED_LIFE_CAP, 19_181);
  assert.match(log.checks().find((each) => each.id === "box-stats")!.detail, /^0 box lives and 0 stretches of running time, at most 19,181 lives\. /);
});

test("the Box stats check says how many lives with no known backend ran in the last 30 days, and for how many box hours, counting only running time, and nothing when none ran (#1571)", () => {
  const day = 24 * 60 * 60_000;
  const hour = 60 * 60_000;
  const now = 100 * day;
  const firstDay = now - 29 * day;
  const noBackend: BoxFacts = { kind: "linux", os: "linux", thread: THREAD, project: null, from: "cold" };
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log, now: () => now, timeZone: () => "UTC" });
  const detail = () => log.checks().find((each) => each.id === "box-stats")!.detail;
  const lived = (box: string, from: number, to: number | null, facts: BoxFacts) => {
    log.record(event(box, from, "made", { power: "running", facts }));
    if (to !== null) log.record(event(box, to, "released", { power: "none" }));
  };
  lived("bxknown", now - 5 * day, now - 5 * day + 3 * hour, MADE_FACTS);
  lived("bxbefore", firstDay - 3 * hour, firstDay - hour, noBackend);
  assert.doesNotMatch(detail(), /known backend/, "a known backend, and lives before the 30 days, say nothing");
  lived("bxacross", firstDay - hour, firstDay + 2 * hour, noBackend);
  lived("bxrunning", now - hour / 2, null, noBackend);
  log.record(event("bxstopped", now - 10 * hour, "made", { power: "running", facts: noBackend }));
  log.record(event("bxstopped", now - 9 * hour, "stopped", { power: "stopped" }));
  log.record(event("bxstopped", now - 4 * hour, "released", { power: "none" }));
  assert.match(detail(), / In the last 30 days, 3 box lives with no known backend ran for 3\.5 box hours, so box stats show them under "Not known"\.$/);
});

test("when the file is full, the box log folds old lives into months before it prunes events (115)", () => {
  const day = 24 * 60 * 60_000;
  let now = 500 * day;
  const { source, files } = opened();
  const db = source.handle();
  const life = db.prepare(`INSERT INTO boxlog.box_lives (box, thread, project, seen_at, made_at, ended_at, ended, backend, kind, os) VALUES (?, ?, ?, 1, 1, ?, 'released', 'fake', 'linux', 'linux')`);
  db.transaction(() => {
    for (let i = 0; i < 3_000; i++) life.run(`bx${i}`.padEnd(32, "x"), THREAD, "p".repeat(64), day);
  })();
  db.pragma(`boxlog.max_page_count = ${Number(db.pragma("boxlog.page_count", { simple: true })) + 2}`);
  const log = new BoxLogStore({ file: files.log, now: () => now });
  let written = 0;
  while (written < 2_000 && (db.prepare("SELECT COUNT(*) AS count FROM boxlog.box_months").get() as { count: number }).count === 0) {
    log.record(event("bxnow", now + written, "stopped", { words: "w".repeat(500) }));
    written++;
  }
  assert.ok(written < 2_000, "the file filled");
  assert.equal(log.failures, null, "every event was written");
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM boxlog.box_lives WHERE box != 'bxnow'").get() as { count: number }).count, 0, "the old lives were folded into months");
  assert.equal((db.prepare("SELECT made FROM boxlog.box_months").get() as { made: number }).made, 3_000);
});

test("a store holding box stats' old cost columns and rows opens, reads and sweeps, with box hours from running time only and no cost left (129)", () => {
  const hour = 60 * 60_000;
  const start = Date.parse("2026-12-01T00:00:00Z");
  const folder = tempDir("box-stats-no-cost");
  const before = storage(folder);
  openBoxFiles(before, { log: BOX_LOG_MIGRATIONS.slice(0, BOX_LOG_MIGRATIONS.indexOf(BOX_NO_COST_MIGRATION)), history: [] });
  const db = before.handle();
  const price = JSON.stringify({ is: "priced", perHour: 0.42, currency: "USD", bills: "existing", rounds: "minute" });
  db.prepare("INSERT INTO boxlog.box_events (box, thread, name, at, kind, who, power, facts) VALUES ('bxmac', ?, 'amber-fox', ?, ?, 'command', ?, ?)").run(THREAD, start, "made", "running", JSON.stringify({ ...MADE_FACTS, backend: "namespace:a", price: JSON.parse(price) }));
  db.prepare("INSERT INTO boxlog.box_events (box, thread, name, at, kind, who, power) VALUES ('bxmac', ?, 'amber-fox', ?, 'stopped', 'command', 'stopped')").run(THREAD, start + 2 * hour);
  db.prepare("INSERT INTO boxlog.box_lives (box, thread, made_at, first_at, seen_at, backend, kind, os, origin, price) VALUES ('bxmac', ?, ?, ?, ?, 'namespace:a', 'macos', 'macos', 'cold', ?)").run(THREAD, start, start, start + 2 * hour, price);
  const span = db.prepare("INSERT INTO boxlog.box_spans (life, started_at, ended_at, thread, price, running) VALUES ((SELECT id FROM boxlog.box_lives WHERE box = 'bxmac'), ?, ?, ?, ?, ?)");
  span.run(start, start + 2 * hour, THREAD, price, 1);
  span.run(start + 2 * hour, null, THREAD, price, 0);
  db.prepare("INSERT INTO boxlog.box_months (month, holder, os, kind, backend, size, project, time_zone, made, box_ms, cost, unpriced_ms, not_billed_ms) VALUES ('2026-11', 'threads', 'linux', 'linux', 'hetzner', '', '', 'UTC', 1, ?, '{\"EUR\":0.73}', ?, ?)").run(3 * hour, hour, hour);
  db.prepare("INSERT INTO boxlog.box_charges (backend, day, started_at, ended_at, currency, shared, amount) VALUES ('hetzner', '2026-11-30', ?, ?, 'EUR', 0, 2.69)").run(start - 24 * hour, start);
  db.prepare("INSERT INTO boxlog.box_month_charges (month, backend, currency, amount, time_zone) VALUES ('2026-11', 'hetzner', 'EUR', 45.79, 'UTC')").run();
  db.prepare("INSERT INTO boxlog.box_stats_marks (name, value) VALUES ('charges-copied-to:hetzner', ?), ('backfilled', ?)").run(start, start);
  before.close();

  const after = storage(folder);
  const files = openBoxFiles(after, { log: BOX_LOG_MIGRATIONS, history: [] });
  assert.equal(files.log.problem, null);
  assert.equal(files.log.migrationsRun, BOX_LOG_MIGRATIONS.length - BOX_LOG_MIGRATIONS.indexOf(BOX_NO_COST_MIGRATION));
  const handle = after.handle();
  const columns = (table: string) => (handle.prepare(`PRAGMA boxlog.table_info(${table})`).all() as { name: string }[]).map((column) => column.name);
  assert.deepEqual([columns("box_spans"), columns("box_lives"), columns("box_months")].flat().filter((column) => /price|cost|unpriced|billed/.test(column)), [], "no cost column is left");
  assert.deepEqual(handle.prepare("SELECT name FROM boxlog.sqlite_master WHERE name LIKE '%charges%'").all(), [], "no charges table is left");
  assert.deepEqual(handle.prepare("SELECT name FROM boxlog.box_stats_marks").all(), [{ name: "backfilled" }]);
  assert.deepEqual(handle.prepare("SELECT facts FROM boxlog.box_events WHERE facts LIKE '%price%'").all(), [], "no event keeps a price");

  const now = start + 5 * hour;
  const errors: string[] = [];
  const log = new BoxLogStore({ file: files.log, now: () => now, timeZone: () => "UTC", lifeCap: 0, logError: (operation, error) => errors.push(`${operation}: ${String(error)}`) });
  const spans = () => log.lives(0, ALL_TIME).spans.map((each) => [each.start, each.end, each.running]);
  assert.deepEqual(spans(), [[start, start + 2 * hour, true], [start + 2 * hour, null, false]], "the stretch the box was stopped stays, apart from its running time");
  log.record(event("bxmac", start + 4 * hour, "started", { power: "running" }));
  assert.deepEqual(spans(), [[start, start + 2 * hour, true], [start + 2 * hour, start + 4 * hour, false], [start + 4 * hour, null, true]], "a start ends the stopped stretch and opens one of running time");
  const record: RecordSeen = { box: "bxmac", thread: THREAD, project: null, madeAt: start, readyAt: start, stoppedAt: null, power: "running", dead: null, backend: "namespace:a", kind: "macos", os: "macos", size: null, from: "cold" };
  log.reconcile([record], () => [], now);
  log.prune(new Set(["bxmac"]));
  assert.deepEqual([log.failures, errors], [null, []], "the sweep and the month fold read and write the store");
  const report = statsReport(log.statsData(), { from: "all", to: parseDayKey("2026-12-01")!, by: "month", group: null, filters: {} }, now, "UTC");
  const threads = report.holders.find((each) => each.holder === "threads")!;
  assert.deepEqual(threads.periods.map((period) => [period.start, period.totals.made, period.totals.boxHours]), [["2026-11-01", 1, 3], ["2026-12-01", 1, 3]], "a month total keeps its box hours, and a life counts 2 running hours and 1 since its start");
  assert.equal(JSON.stringify(report).match(/cost|price|charge|unpriced|billed/i), null);
});

test("a box with no price that stopped before the no-cost migration has no stretch while stopped, so when it goes missing and comes back running its stopped time counts as before the migration (129)", () => {
  const hour = 60 * 60_000;
  const midnight = Date.parse("2026-12-01T00:00:00Z");
  const folder = tempDir("box-stats-old-stop");
  const before = storage(folder);
  openBoxFiles(before, { log: BOX_LOG_MIGRATIONS.slice(0, BOX_LOG_MIGRATIONS.indexOf(BOX_NO_COST_MIGRATION)), history: [] });
  const db = before.handle();
  db.prepare("INSERT INTO boxlog.box_events (box, thread, name, at, kind, who, power, facts) VALUES ('bxold', ?, 'amber-fox', ?, 'made', 'command', 'running', ?)").run(THREAD, midnight + hour, JSON.stringify(MADE_FACTS));
  db.prepare("INSERT INTO boxlog.box_events (box, thread, name, at, kind, who, power) VALUES ('bxold', ?, 'amber-fox', ?, 'stopped', 'command', 'stopped')").run(THREAD, midnight + 2 * hour);
  db.prepare("INSERT INTO boxlog.box_lives (box, thread, made_at, first_at, seen_at, backend, kind, os, origin) VALUES ('bxold', ?, ?, ?, ?, 'fake', 'linux', 'linux', 'cold')").run(THREAD, midnight + hour, midnight + hour, midnight + 2 * hour);
  db.prepare("INSERT INTO boxlog.box_spans (life, started_at, ended_at, thread, running) VALUES ((SELECT id FROM boxlog.box_lives WHERE box = 'bxold'), ?, ?, ?, 1)").run(midnight + hour, midnight + 2 * hour, THREAD);
  before.close();

  const files = openBoxFiles(storage(folder), { log: BOX_LOG_MIGRATIONS, history: [] });
  let now = midnight + 3 * hour;
  const log = new BoxLogStore({ file: files.log, now: () => now, timeZone: () => "UTC" });
  log.reconcile([], () => [], now);
  assert.equal(log.lives(0, ALL_TIME).lives[0]!.ended, "not-known", "the sweep ends a life whose record went missing");
  now = midnight + 5 * hour;
  const record: RecordSeen = { box: "bxold", thread: THREAD, project: null, madeAt: midnight + hour, readyAt: midnight + hour, stoppedAt: null, power: "running", dead: null, backend: "fake", kind: "linux", os: "linux", size: null, from: "cold" };
  log.reconcile([record], () => [], now);
  now = midnight + 6 * hour;
  const report = statsReport(log.statsData(), { from: parseDayKey("2026-12-01")!, to: parseDayKey("2026-12-01")!, by: "day", group: null, filters: {} }, now, "UTC");
  assert.equal(report.holders.find((each) => each.holder === "threads")!.totals.boxHours, 5, "the stop has no stretch to mark it, so the hours from 01:00 to 06:00 count, as they did before the migration");
});
