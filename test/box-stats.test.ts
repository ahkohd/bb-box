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
import { BOX_LOG_MIGRATIONS, BoxLogStore } from "../src/plugin/box-log-store.ts";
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
  return read.spans.filter((span) => box === undefined || span.box === box).map((span) => [span.holder, span.start, span.end]);
}

function boxesWorld(deps: Partial<BoxesDeps> = {}) {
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
    backend: new FakeBackend({ root, storage: backendStorage }),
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
  const spans = state.log.lives(0, ALL_TIME).spans.filter((span) => span.box === box.id);
  assert.ok(spans.length > 0);
  assert.ok(spans.every((span) => span.end !== null), "no stretch runs on");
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
  log.record(event("bxnew", 100, "made", { power: "running", facts: MADE_FACTS }));
  now = 100;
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
  assert.match(check.detail, /^Box stats missed 1 event, from 1970-01-01T00:00:00\.500Z to 1970-01-01T00:00:00\.500Z: no such table: boxlog\.box_spans\. The box log kept them\.$/);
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
  assert.deepEqual([life("bxlive").madeAt, life("bxlive").partial, life("bxlive").backfilled, life("bxlive").failedStarts, life("bxlive").size?.cores], [100, false, true, 2, 2], "events from before the fold began are read once");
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

test("lives are kept 400 days after they end, and the oldest ended go past the cap (115)", () => {
  const day = 24 * 60 * 60_000;
  let now = 0;
  const { files } = opened();
  const log = new BoxLogStore({ file: files.log, now: () => now, lifeCap: 2 });
  for (const [box, end] of [["bxa", 1 * day], ["bxb", 2 * day], ["bxc", 3 * day]] as const) {
    log.record(event(box, 0, "made", { power: "running", facts: MADE_FACTS }));
    log.record(event(box, end, "released", { power: "none" }));
  }
  log.record(event("bxrun", 0, "made", { power: "running", facts: MADE_FACTS }));
  now = 4 * day;
  log.prune(new Set(["bxrun"]));
  assert.deepEqual(log.lives(0, ALL_TIME).lives.map((each) => each.box).sort(), ["bxc", "bxrun"], "the oldest ended lives go past the cap; a running one stays");
  now = 3 * day + 400 * day + 1;
  log.prune(new Set(["bxrun"]));
  assert.deepEqual(log.lives(0, ALL_TIME).lives.map((each) => each.box), ["bxrun"]);
  assert.deepEqual(log.lives(0, ALL_TIME).spans.map((span) => span.box), ["bxrun"], "their stretches go with them");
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
  assert.deepEqual([life("bxspare").from, life("bxspare").failedStarts, life("bxspare").ended, life("bxspare").holder], ["spare", 1, null, "threads"], "a failed claim is a made from a spare, then a failed start");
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
    { backend: box.backend, kind: "linux", os: "linux", size: undefined, thread: THREAD, project: null, from: "cold", price: null, provider: "claude-code", model: "a-model" },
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
