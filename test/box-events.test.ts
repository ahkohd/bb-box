import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { scopedStorage } from "../src/backends/index.ts";
import { BackendError, type Backend, type PowerState, type ReleaseHooks } from "../src/backends/types.ts";
import { BY_COMMAND, BY_PERSON, byAgent, type BoxEvent, type BoxEventKind } from "../src/core/box-log.ts";
import { Boxes, COLLECT_AFTER_MS, SETTLE_BACK_AFTER_MS, SPARES, type BoxRecord, type BoxState, type BoxesDeps, type ForkOrigin, type ResizeRecord } from "../src/core/boxes.ts";
import { recordSeen } from "../src/core/box-stats.ts";
import type { UserspaceUpdate } from "../src/core/gpu-userspace.ts";
import type { GeneralConfig } from "../src/core/config.ts";
import { REACH_DELAYS_MS, ReachCheck } from "../src/core/reach.ts";
import { openBoxFiles } from "../src/plugin/attached-files.ts";
import { BOX_LOG_MIGRATIONS, BoxLogStore } from "../src/plugin/box-log-store.ts";
import { FakeBackend } from "./fake-backend.ts";
import { eventForAgent, eventLine, historyText, RECENT_EVENTS } from "../src/plugin/views.ts";
import { MemoryStorage, tempDir } from "./helpers.ts";

const THREAD = "thr_one";

function writable(backend: FakeBackend): { -readonly [K in keyof Backend]: Backend[K] } {
  return backend as unknown as { -readonly [K in keyof Backend]: Backend[K] };
}
const QUIET: ReleaseHooks = { resetting: async () => {}, timing: () => {} };

function world(deps: Partial<BoxesDeps> = {}) {
  const root = tempDir("box-events");
  const kv = new MemoryStorage();
  const backendStorage = scopedStorage(kv, "backend/fake/");
  let handle: Database.Database | null = null;
  const files = openBoxFiles({ database: () => (handle?.open ? handle : (handle = new Database(join(root, "data.db")))) as never }, { log: BOX_LOG_MIGRATIONS, history: [] });
  let clock: number | null = null;
  const now = () => clock ?? Date.now();
  const log = new BoxLogStore({ file: files.log, now });
  const state = {
    root,
    kv,
    log,
    backend: new FakeBackend({ root, storage: backendStorage }),
    active: true,
    listedInSettings: false,
    errors: [] as string[],
    unenrolled: [] as string[],
    powers: 0,
    boxes: null as unknown as Boxes,
    general: { perThreadLimit: null, enrol: false, sizes: {}, spares: {} } as GeneralConfig,
    setClock(at: number | null) {
      clock = at;
    },
    restart() {
      state.backend = new FakeBackend({ root, storage: backendStorage });
      state.boxes = registry();
      return state.boxes;
    },
    kinds(id: string): BoxEventKind[] {
      return log.events(id).map((event) => event.kind);
    },
    async guestGone(box: BoxRecord): Promise<void> {
      await backendStorage.delete(`guest/${box.guest!.ref}`);
    },
    async guestPower(box: BoxRecord, power: PowerState): Promise<void> {
      const key = `guest/${box.guest!.ref}`;
      const record = await backendStorage.get<Record<string, unknown>>(key);
      await backendStorage.set(key, { ...record, power });
    },
  };
  const backends = {
    get: (id: string): Backend | null => (state.active && id === state.backend.id ? state.backend : null),
    active: (): Backend[] => (state.active ? [state.backend] : []),
    on: (): Backend[] => (state.active ? [state.backend] : []),
    kinds: () => (state.active ? state.backend.kinds().map((kind) => ({ kind, backend: state.backend as Backend })) : []),
    inSettings: () => state.active || state.listedInSettings,
  };
  const registry = () =>
    new Boxes({
      kv,
      backends,
      general: async () => state.general,
      notify: () => {},
      thread: async () => ({ state: "live", said: "live" }),
      logError: (operation, error) => state.errors.push(`${operation}: ${error instanceof Error ? error.message : String(error)}`),
      unenrol: async (box) => void state.unenrolled.push(box.enrol.hostId!),
      events: log,
      now,
      ...deps,
    });
  state.boxes = registry();
  return state;
}

async function readyBox(state: ReturnType<typeof world>, who = byAgent(THREAD)): Promise<BoxRecord> {
  const box = await state.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who });
  const settled = await state.boxes.settled(box);
  assert.equal(settled?.state, "ready");
  return settled!;
}

test("a stop and a start are logged with who asked: the person, an agent, a command, bb-box, or outside bb-box (069)", async () => {
  const state = world();
  const box = await readyBox(state);
  assert.deepEqual(state.kinds(box.id), ["made", "ready"]);
  assert.deepEqual(state.log.view(box.id).lastStart?.by, { is: "agent", threadId: THREAD });

  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  assert.deepEqual(state.log.view(box.id).lastStop, { at: state.log.view(box.id).lastStop!.at, by: { is: "person" }, asked: true });
  await state.boxes.start(THREAD, box.id, undefined, BY_COMMAND);
  const start = state.log.view(box.id).lastStart!;
  assert.equal(start.first, false);
  assert.deepEqual(start.by, { is: "command" });
  assert.ok(start.readyAt! >= start.askedAt, "a start asked and finished");

  await state.boxes.stop(THREAD, box.id, undefined, byAgent("thr_other"));
  assert.deepEqual(state.log.view(box.id).lastStop?.by, { is: "agent", threadId: "thr_other" });
  await state.boxes.start(THREAD, box.id, undefined, BY_PERSON);

  await state.guestPower(box, "stopped");
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "stopped");
  const outside = state.log.view(box.id).lastStop!;
  assert.deepEqual(outside.by, { is: "outside" });
  assert.equal(outside.asked, false);
  assert.deepEqual(state.kinds(box.id), ["made", "ready", "stop-asked", "stopped", "start-asked", "started", "stop-asked", "stopped", "start-asked", "started", "stopped-unasked"]);

  await state.guestPower(box, "running");
  await state.boxes.sweep();
  assert.deepEqual(state.log.view(box.id).lastStart?.by, { is: "outside" }, "a start outside BB Box is the outside's");
});

test("BB Box's own stops say why: a spare is made, then waits stopped (069)", async () => {
  const state: ReturnType<typeof world> = world({
    enrol: async (box) => {
      await state.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
    },
  });
  state.general = { ...state.general, enrol: true, spares: { linux: 1 } };
  writable(state.backend).keepsSession = (kind: string) => kind === "linux";
  await state.boxes.keepSpares();
  await state.boxes.idle();
  for (let i = 0; i < 200 && (await state.boxes.list(SPARES))[0]?.enrol.state !== "enrolled"; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  await state.boxes.keepSpares();
  await state.boxes.idle();
  const [spare] = await state.boxes.list(SPARES);
  assert.equal(spare?.state, "stopped");
  const made = state.log.events(spare!.id)[0]!;
  assert.equal(made.kind, "made");
  assert.deepEqual(made.by, { is: "bb-box", why: "BB Box keeps 1 spare linux box" });
  assert.deepEqual(state.log.view(spare!.id).lastStop?.by, { is: "bb-box", why: "a spare waits stopped until a thread claims it" });
});

test("a stop that fails records what BB Box then saw, and a stop that times out and then succeeds is stopped from the confirmed time, by its asker (069 G6)", async () => {
  const state = world();
  const box = await readyBox(state);
  const stop = state.backend.stop!.bind(state.backend);
  writable(state.backend).stop = async () => {
    throw new Error("The provider timed out stopping it.");
  };
  state.setClock(1_000_000);
  await assert.rejects(state.boxes.stop(THREAD, box.id, undefined, BY_PERSON), /timed out/);
  const failed = state.log.view(box.id).lastFailed!;
  assert.equal(failed.operation, "stop");
  assert.match(failed.words ?? "", /timed out/);
  assert.deepEqual(failed.observed, { state: "running", at: 1_000_000, from: "Fake host" }, "it is still running, checked then");
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
  assert.equal(state.log.view(box.id).lastStop, null, "a failed stop makes no stopped interval");

  writable(state.backend).stop = stop;
  await state.guestPower(box, "stopped");
  state.setClock(1_000_000 + 60_000);
  await state.boxes.sweep();
  const after = await state.boxes.find(box.id);
  assert.equal(after?.state, "stopped");
  assert.equal(after?.unrequestedStop ?? null, null, "not a stop BB Box did not ask for");
  assert.deepEqual(state.log.view(box.id).lastStop, { at: 1_060_000, by: { is: "person" }, asked: true }, "stopped from when BB Box confirmed it");
  assert.equal(state.log.view(box.id).lastFailed, null);
  assert.ok(!state.kinds(box.id).includes("stopped-unasked"));
});

test("a VM that boots but never answers SSH is logged as started, or as unconfirmed, never as still stopped (069 G6)", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  const start = state.backend.start!.bind(state.backend);
  writable(state.backend).start = async (guest, signal) => {
    await start(guest, signal);
    throw new Error("The box did not answer on SSH within 120 s.");
  };
  await assert.rejects(state.boxes.start(THREAD, box.id, undefined, BY_PERSON), /SSH/);
  const failed = state.log.latest(box.id, ["start-failed"])!;
  assert.equal(failed.observed?.state, "running");
  assert.equal(state.log.view(box.id).lastStart?.failedAt, failed.at);
  assert.equal(state.log.view(box.id).lastStart?.readyAt, state.log.latest(box.id, ["started"])?.at, "BB Box found it running after the start failed");
  assert.equal(state.log.view(box.id).lastFailed, null, "the start ended with the box running");

  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON).catch(() => null);
  await state.boxes.refresh(THREAD, box.id);
  const power = state.backend.power.bind(state.backend);
  state.backend.power = async () => "unknown";
  await assert.rejects(state.boxes.start(THREAD, box.id, undefined, BY_PERSON));
  assert.equal(state.log.view(box.id).lastFailed?.observed?.state, "unknown", "BB Box could not confirm its state");
  state.backend.power = power;
});

test("a resize refused after its memory changed names memory as changed (069 G6)", async () => {
  const state = world();
  const box = await readyBox(state);
  state.backend.resizeWays = { cores: "live", memory: "live", disk: "no", shrinks: true };
  state.backend.resizeFault = new BackendError("unsupported", "The host refused the new cores.");
  const held = state.backend.held.bind(state.backend);
  state.backend.held = async () => (await held()).map((guest) => (guest.ref === box.guest!.ref ? { ...guest, size: { ...guest.size!, memoryMiB: 8192 } } : guest));
  await assert.rejects(state.boxes.resize(THREAD, box.id, { cores: 4, memoryGiB: 8 }, { who: BY_PERSON }), /refused/);
  const failed = state.log.view(box.id).lastFailed!;
  assert.equal(failed.operation, "resize");
  assert.deepEqual(failed.parts, ["memory"]);
  assert.match(failed.words ?? "", /Its memory changed/);
  assert.equal((await state.boxes.find(box.id))?.guest?.size?.memoryMiB, 8192, "the record has the size BB Box read back");
  assert.deepEqual(state.kinds(box.id).slice(-2), ["resize-asked", "resize-failed"]);
});

test("released is written only once the backend confirms; a failed release keeps its record (069 G5)", async () => {
  const state = world();
  const box = await readyBox(state);
  state.backend.faults.release = new Error("Proxmox refused: the container is locked by a backup.");
  const left = await state.boxes.release(THREAD, box.id, "released with bb box release", BY_COMMAND);
  assert.equal(left?.state, "releasing");
  assert.ok(await state.boxes.find(box.id), "the record stays");
  assert.deepEqual(state.kinds(box.id).slice(-2), ["release-asked", "release-failed"]);
  assert.equal(state.log.view(box.id).lastFailed?.operation, "release");
  assert.equal(state.log.view(box.id).lastFailed?.observed?.state, "running");
  assert.equal(state.log.ended(box.id), null, "no released until the backend confirms");

  await state.boxes.sweep();
  assert.equal(await state.boxes.find(box.id), null);
  assert.deepEqual(state.kinds(box.id).slice(-1), ["released"]);
  assert.deepEqual(state.log.ended(box.id)?.by, { is: "command" }, "by who asked");
  assert.equal(state.log.ended(box.id)?.how, "released");
});

test("BB Box restarted after the backend deleted a guest but before the record went finishes the release at start, by observing (069 G5)", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.boxes.update(box, () => ({ state: "releasing", releaseRequestedAt: Date.now(), enrol: { state: "enrolled", hostId: "host-gone", error: null } }));
  state.log.record({ box: box.id, thread: THREAD, name: box.name, at: Date.now(), kind: "release-asked", by: BY_PERSON });
  await state.backend.release(box.guest!, QUIET);
  const boxes = state.restart();
  const calls = state.backend.calls.length;
  await boxes.sweep();
  assert.equal(await boxes.find(box.id), null, "the release is finished");
  assert.ok(!state.backend.calls.slice(calls).some((call) => call.startsWith("release")), "by observing the guest gone, with no second release");
  assert.deepEqual(state.unenrolled, ["host-gone"], "its BB machine is removed too");
  assert.deepEqual(state.kinds(box.id).slice(-2), ["release-asked", "released"]);
  assert.deepEqual(state.log.ended(box.id)?.by, { is: "person" });
});

test("forget removes a box whose backend is gone from the settings, says forgotten, never released, and makes no stopped interval (069 G5)", async () => {
  const state = world();
  const box = await readyBox(state);
  await assert.rejects(state.boxes.forget(THREAD, box.id, BY_PERSON), /release the box instead/, "a box whose backend is there is released, not forgotten");
  state.active = false;
  await state.boxes.forget(THREAD, box.id, BY_PERSON);
  assert.equal(await state.boxes.find(box.id), null);
  const kinds = state.kinds(box.id);
  assert.equal(kinds.at(-1), "forgotten");
  assert.ok(!kinds.includes("released") && !kinds.includes("stopped") && !kinds.includes("stopped-unasked"));
  const ended = state.log.ended(box.id)!;
  assert.equal(ended.how, "forgotten");
  assert.equal(ended.name, box.name);
  assert.equal(ended.backend, "Fake host");
  assert.equal(ended.state, "ready");
  assert.deepEqual(ended.by, { is: "person" });
});

test("a box that stops answering is checked after 1, 5, then every 15 minutes, by one command, and never by its backend (069 G7)", async () => {
  let now = 0;
  const timers: { at: number; task: () => void; id: number }[] = [];
  let ids = 0;
  const lines: string[] = [];
  let answers = false;
  let attempts = 0;
  const attemptTimes: number[] = [];
  let box: BoxRecord | null = null;
  const reach = new ReachCheck({
    find: async () => box,
    attempt: async () => {
      attempts++;
      attemptTimes.push(now);
      return answers ? null : "connect to host 10.0.0.9 port 22: No route to host";
    },
    checkable: () => true,
    changed: () => {},
    log: (line) => lines.push(line),
    now: () => now,
    setTimer: (task, ms) => {
      const timer = { at: now + ms, task, id: ids++ };
      timers.push(timer);
      return timer.id;
    },
    clearTimer: (id) => {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
  });
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      now = next.at;
      next.task();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }
    now = end;
  };
  const state = world({ reach });
  box = await readyBox(state);
  state.backend.faults.silent = box.guest!.ref;
  const power = state.backend.power.bind(state.backend);
  state.backend.power = async (guest) => {
    state.powers++;
    return power(guest);
  };
  await assert.rejects(state.boxes.run(THREAD, box.id, "true"), /does not answer/);
  const powersAtFirst = state.powers;
  await assert.rejects(state.boxes.run(THREAD, box.id, "true"), /does not answer/);
  assert.equal(state.powers, powersAtFirst, "a box known not to answer costs its backend nothing more");
  assert.equal(reach.reach(box).is, "not-answering");
  const predicted: number[] = [];
  const first = reach.reach(box);
  if (first.is === "not-answering" && first.nextCheckAt !== null) predicted.push(first.nextCheckAt - first.since);
  for (let minute = 0; minute < 60; minute++) {
    const before = attempts;
    await advance(60_000);
    const shown = reach.reach(box);
    if (attempts > before && shown.is === "not-answering" && shown.nextCheckAt !== null) predicted.push(shown.nextCheckAt - shown.since);
  }
  const at = attemptTimes.map((time) => time - attemptTimes[0]! + 60_000);
  assert.deepEqual(at.map((time) => time / 60_000), [1, 6, 21, 36, 51], `checked at ${at.map((time) => time / 60_000).join(", ")} minutes`);
  assert.deepEqual(predicted.slice(0, at.length), at, "the next check shown is when it comes");
  assert.ok(lines.length <= 6, `${lines.length} lines logged in the hour`);
  assert.equal(state.powers, powersAtFirst, "no backend call in the hour");
  const shown = reach.reach(box);
  assert.equal(shown.is, "not-answering");
  if (shown.is === "not-answering") assert.equal(shown.nextCheckAt, 51 * 60_000 + REACH_DELAYS_MS[2]);

  state.backend.faults.silent = undefined;
  await state.boxes.refresh(THREAD, box.id);
  const powersAtCheck = state.powers;
  await state.boxes.refresh(THREAD, box.id);
  assert.equal(state.powers, powersAtCheck, "Check now reads its power at most once a minute");
  answers = true;
  await reach.checkNow(box);
  assert.equal(reach.reach(box).is, "answers");
  reach.dispose();
});

function rejoinClock() {
  const now = 0;
  const timers: { at: number; task: () => void; id: number }[] = [];
  let ids = 0;
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return {
    now: () => now,
    setTimer: (task: () => void, ms: number) => {
      const timer = { at: now + ms, task, id: ids++ };
      timers.push(timer);
      return timer.id;
    },
    clearTimer: (id: unknown) => {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
    pending: () => timers.length,
    settle,
  };
}

function rejoin(): { promise: Promise<void>; done: () => void } {
  let done = () => {};
  const promise = new Promise<void>((resolve) => (done = resolve));
  return { promise, done };
}

test("a box that does not answer while it rejoins BB, as after a restore, is not said not to answer, and is checked again as soon as it has rejoined", async () => {
  const clock = rejoinClock();
  const lines: string[] = [];
  let answers = false;
  let attempts = 0;
  let rejoining: ReturnType<typeof rejoin> | null = rejoin();
  let box: BoxRecord | null = null;
  const reach = new ReachCheck({
    find: async () => box,
    attempt: async () => {
      attempts++;
      return answers ? null : "Its BB machine is not connected.";
    },
    checkable: () => true,
    rejoining: () => rejoining?.promise ?? null,
    changed: () => {},
    log: (line) => lines.push(line),
    ...clock,
  });
  const state = world({ reach });
  box = await readyBox(state);
  reach.failed(box, "Its BB machine is not connected.");
  reach.failed(box, "Its BB machine is not connected.");
  assert.equal(reach.reach(box).is, "answers", "not said not to answer while it rejoins");
  assert.equal(reach.notAnswering(box.id), false);
  assert.equal(clock.pending(), 0, "no check a minute later");
  assert.equal(attempts, 0);
  assert.equal(lines.length, 1, "said once in the log");
  assert.match(lines[0]!, /did not answer while it rejoins BB: Its BB machine is not connected\. bb-box checks it again once it has rejoined\.$/);
  assert.equal((await reach.checkNow(box)).is, "answers", "a check now while it rejoins waits for the rejoin too");
  assert.equal(attempts, 1);

  answers = true;
  const joined = rejoining;
  rejoining = null;
  joined.done();
  await clock.settle();
  assert.equal(attempts, 2, "checked again at once once it has rejoined");
  const shown = reach.reach(box);
  assert.equal(shown.is, "answers");
  assert.equal(shown.lastAnswered, clock.now());
  reach.dispose();
});

test("a box that still does not answer once it has rejoined BB is said not to answer then, and checked again a minute later", async () => {
  const clock = rejoinClock();
  let attempts = 0;
  let rejoining: ReturnType<typeof rejoin> | null = rejoin();
  let box: BoxRecord | null = null;
  const reach = new ReachCheck({
    find: async () => box,
    attempt: async () => {
      attempts++;
      return "It did not answer a command.";
    },
    checkable: () => true,
    rejoining: () => rejoining?.promise ?? null,
    changed: () => {},
    log: () => {},
    ...clock,
  });
  const state = world({ reach });
  box = await readyBox(state);
  reach.failed(box, "Its BB machine is not connected.");
  const joined = rejoining;
  rejoining = null;
  joined.done();
  await clock.settle();
  assert.equal(attempts, 1);
  const shown = reach.reach(box);
  assert.equal(shown.is, "not-answering");
  if (shown.is === "not-answering") {
    assert.equal(shown.error, "It did not answer a command.");
    assert.equal(shown.nextCheckAt, clock.now() + REACH_DELAYS_MS[1]);
  }
  reach.dispose();
});

test("a box whose BB machine BB Box reconnects, as a restore's last step does, is rejoining until the reconnect ends, and the reach check waits for it", async () => {
  const clock = rejoinClock();
  const reconnect = rejoin();
  let attempts = 0;
  let answers = false;
  const holder: { boxes: Boxes | null } = { boxes: null };
  const reach = new ReachCheck({
    find: async (id) => holder.boxes!.find(id),
    attempt: async () => {
      attempts++;
      return answers ? null : "Its BB machine is not connected.";
    },
    checkable: (box) => box.state === "ready",
    rejoining: (box) => holder.boxes!.rejoining(box.id),
    changed: () => {},
    log: () => {},
    ...clock,
  });
  const state = world({ reach, reconnect: () => reconnect.promise });
  holder.boxes = state.boxes;
  const made = await readyBox(state);
  const box = (await state.boxes.update(made, (current) => ({ enrol: { ...current.enrol, state: "enrolled", hostId: "host_box" } })))!;
  assert.equal(state.boxes.rejoining(box.id), null);
  assert.equal(state.boxes.machineBack(box), true);
  assert.ok(state.boxes.rejoining(box.id), "rejoining while its machine reconnects");
  reach.failed(box, "Its BB machine is not connected.");
  assert.equal(reach.reach(box).is, "answers");
  answers = true;
  reconnect.done();
  await clock.settle();
  assert.equal(state.boxes.rejoining(box.id), null);
  assert.equal(attempts, 1);
  assert.equal(reach.reach(box).is, "answers");
  reach.dispose();
});

test("a VM that crashes after a failed stop is a stop BB Box did not ask for, and is started again (069 G6)", async () => {
  const state = world();
  const box = await readyBox(state);
  const stop = state.backend.stop!.bind(state.backend);
  writable(state.backend).stop = async () => {
    throw new Error("The provider timed out stopping it.");
  };
  await assert.rejects(state.boxes.stop(THREAD, box.id, undefined, BY_PERSON));
  writable(state.backend).stop = stop;
  state.backend.stopReason = { at: Date.now(), reason: "The VM's process was killed.", crashed: true };
  await state.guestPower(box, "stopped");
  await state.boxes.sweep();
  await state.boxes.idle();
  assert.deepEqual(state.log.latest(box.id, ["stopped", "stopped-unasked"])?.kind, "stopped-unasked");
  assert.deepEqual(state.log.latest(box.id, ["stopped-unasked"])?.by, { is: "outside" });
  assert.equal(state.log.latest(box.id, ["start-asked"])?.by.is, "bb-box", "BB Box starts a crashed VM again");
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
});

test("a claimed spare names who asked for the box, and when it was ready (069)", async () => {
  const state = world();
  state.general = { ...state.general, spares: { linux: 1 } };
  await state.boxes.keepSpares();
  await state.boxes.idle();
  const [spare] = await state.boxes.list(SPARES);
  assert.equal(spare?.state, "ready");
  const box = await state.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: byAgent(THREAD) });
  assert.equal(box.id, spare!.id, "the spare was claimed");
  const start = state.log.view(box.id).lastStart!;
  assert.deepEqual(start.by, { is: "agent", threadId: THREAD });
  assert.equal(start.first, true);
  assert.ok(start.readyAt !== null);
  assert.match(state.log.latest(box.id, ["made"])?.words ?? "", new RegExp(`Claimed from BB Box's spare boxes, as ${spare!.name}\\.`));
});

function only(state: ReturnType<typeof world>, boxId: string, kind: BoxEventKind) {
  const found = state.log.events(boxId).filter((event) => event.kind === kind);
  assert.equal(found.length, 1, `one ${kind} in ${state.kinds(boxId).join(", ")}`);
  return found[0]!;
}

test("an acquire that fails writes acquire-failed once, by who asked, with the error its record keeps and its backend", async () => {
  const state = world();
  state.backend.faults.acquire = { at: "started", error: new BackendError("no_capacity", "The host ran out of memory.") };
  const box = await state.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_PERSON });
  const failed = await state.boxes.settled(box);
  assert.equal(failed?.state, "failed");
  assert.deepEqual(state.kinds(box.id), ["made", "acquire-failed"]);
  assert.deepEqual(state.log.lives(0, Number.MAX_SAFE_INTEGER).spans.filter((span) => span.box === box.id && span.end === null), [], "a failed acquire leaves no running time open");
  const event = only(state, box.id, "acquire-failed");
  assert.deepEqual(event.by, BY_PERSON, "by who asked for the box");
  assert.equal(event.words, failed!.error);
  assert.equal(event.backend, "Fake host");
  assert.equal(eventLine(event).replace(/^.* UTC: /, ""), "Acquire failed by you. The host ran out of memory.");

  await state.boxes.update(failed!, () => ({ enrol: { state: "failed", hostId: null, error: "It never joined BB." } }));
  await state.boxes.sweep();
  only(state, box.id, "acquire-failed");
});

test("an event whose words end with a script's last lines gets no full stop after them, in bb box history and box_status", () => {
  const event: BoxEvent = { box: "box_1", thread: THREAD, name: "bold-heron", at: Date.UTC(2026, 0, 1), kind: "acquire-failed", by: BY_PERSON, words: "standard's script exited with 1. Its last lines:\nsetting up" };
  const line = "2026-01-01 00:00 UTC: Acquire failed by you. standard's script exited with 1. Its last lines:\nsetting up";
  assert.equal(historyText(event, [event]), `Box bold-heron's events, newest first:\n  ${line}`);
  assert.equal(historyText(event, [eventForAgent(event)], RECENT_EVENTS), `Recent events, newest first:\n  ${line}`);
});

test("an acquire cut short by a restart and finished by the next one writes no acquire-failed", async () => {
  const state = world();
  state.backend.gate = new Promise(() => {});
  const box = await state.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: byAgent(THREAD) });
  for (let i = 0; i < 200 && !(await state.boxes.find(box.id))?.guest; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const boxes = state.restart();
  await boxes.sweep();
  assert.equal((await boxes.settled(box))?.state, "ready");
  assert.deepEqual(state.kinds(box.id), ["made", "ready"]);
});

async function stoppedSpare(state: ReturnType<typeof world>): Promise<BoxRecord> {
  state.general = { ...state.general, enrol: true, spares: { linux: 1 } };
  writable(state.backend).keepsSession = (kind: string) => kind === "linux";
  await state.boxes.keepSpares();
  await state.boxes.idle();
  for (let i = 0; i < 200 && (await state.boxes.list(SPARES))[0]?.enrol.state !== "enrolled"; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  await state.boxes.keepSpares();
  await state.boxes.idle();
  const [spare] = await state.boxes.list(SPARES);
  assert.equal(spare?.state, "stopped");
  return spare!;
}

function enrolling(state: () => ReturnType<typeof world>): Partial<BoxesDeps> {
  return {
    enrol: async (box) => {
      await state().boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
    },
  };
}

test("a claimed spare that cannot start stays the thread's box, with start-failed and no acquire-failed", async () => {
  const state: ReturnType<typeof world> = world(enrolling(() => state));
  const spare = await stoppedSpare(state);
  writable(state.backend).start = async () => {
    throw new Error("The host refused to start it.");
  };
  const box = await state.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: byAgent(THREAD) });
  assert.equal(box.id, spare.id, "the spare was claimed");
  await state.boxes.idle();
  const held = await state.boxes.find(box.id);
  assert.equal(held?.threadId, THREAD, "the thread still holds the box");
  assert.notEqual(held?.state, "failed");
  const kinds = state.kinds(box.id);
  assert.ok(kinds.includes("start-failed"), kinds.join(", "));
  assert.ok(!kinds.includes("acquire-failed"), kinds.join(", "));
});

test("a box whose guest is deleted outside BB Box writes gone once, from outside, with what its backend said", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.backend.release(box.guest!, QUIET);
  state.setClock(2_000_000);
  assert.equal((await state.boxes.refresh(THREAD, box.id)).state, "gone");
  const event = only(state, box.id, "gone");
  assert.deepEqual(event.by, { is: "outside" });
  assert.deepEqual(event.observed, { state: "gone", at: 2_000_000, from: "Fake host" });
  assert.equal(event.backend, "Fake host");
  assert.equal(event.at, 2_000_000);
  assert.equal(eventLine(event).replace(/^.* UTC: /, ""), "Deleted outside BB Box.");
  const spans = state.log.lives(0, Number.MAX_SAFE_INTEGER).spans.filter((span) => span.box === box.id);
  assert.ok(spans.length === 1 && spans[0]!.end !== null, "a box gone outside BB Box stops counting running time when it goes");

  await state.boxes.refresh(THREAD, box.id);
  await state.boxes.sweep();
  only(state, box.id, "gone");
});

test("a stopped box whose guest the sweep finds deleted writes gone", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  await state.backend.release(box.guest!, QUIET);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "gone");
  assert.equal(state.kinds(box.id).at(-1), "gone");
});

const UPKEEP_SETTLES = { is: "bb-box", why: "its upkeep settles a box whose stop, start or restart did not finish" };

function powerUnreadable(state: ReturnType<typeof world>): () => void {
  const power = state.backend.power.bind(state.backend);
  state.backend.power = async () => {
    throw new Error("The provider did not answer.");
  };
  return () => {
    state.backend.power = power;
  };
}

async function leftStopping(state: ReturnType<typeof world>): Promise<BoxRecord> {
  const box = await readyBox(state);
  const stop = state.backend.stop!.bind(state.backend);
  writable(state.backend).stop = async () => {
    throw new Error("The provider timed out stopping it.");
  };
  const powerBack = powerUnreadable(state);
  state.setClock(1_000_000);
  await assert.rejects(state.boxes.stop(THREAD, box.id, undefined, BY_PERSON), /timed out/);
  writable(state.backend).stop = stop;
  powerBack();
  assert.equal((await state.boxes.find(box.id))?.state, "stopping");
  return box;
}

test("upkeep settles a box a failed stop left stopping, once its guest reads as stopped, from when upkeep saw it", async () => {
  const state = world();
  const box = await leftStopping(state);
  await state.guestPower(box, "stopped");
  state.setClock(2_000_000);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "stopped");
  const stopped = state.log.latest(box.id, ["stopped"])!;
  assert.deepEqual(stopped.by, UPKEEP_SETTLES);
  assert.equal(stopped.at, 2_000_000, "from the sweep, not from the failed stop");
  assert.equal(stopped.words, "BB Box's upkeep found it stopped after its stop failed or was cut short.");
  assert.deepEqual(state.kinds(box.id).slice(-3), ["stop-asked", "stop-failed", "stopped"]);
});

test("upkeep settles a box a failed start left starting, once its guest reads as running", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  const start = state.backend.start!.bind(state.backend);
  let powerBack = () => {};
  writable(state.backend).start = async (guest, signal) => {
    await start(guest, signal);
    powerBack = powerUnreadable(state);
    throw new Error("The box did not answer on SSH within 120 s.");
  };
  state.setClock(1_000_000);
  await assert.rejects(state.boxes.start(THREAD, box.id, undefined, BY_PERSON), /SSH/);
  writable(state.backend).start = start;
  powerBack();
  assert.equal((await state.boxes.find(box.id))?.state, "starting");

  state.setClock(2_000_000);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
  const started = state.log.latest(box.id, ["started"])!;
  assert.deepEqual(started.by, UPKEEP_SETTLES);
  assert.equal(started.at, 2_000_000);
  assert.equal(started.words, "BB Box's upkeep found it answering after its start failed or was cut short.");
});

test("upkeep marks a box a failed stop left stopping as gone when its guest is no longer there", async () => {
  const state = world();
  const box = await leftStopping(state);
  await state.guestGone(box);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "gone");
});

test("upkeep leaves a stopping box alone while its stop is still running", async () => {
  const state = world();
  const box = await readyBox(state);
  const stop = state.backend.stop!.bind(state.backend);
  let finish = () => {};
  const finishes = new Promise<void>((resolve) => (finish = resolve));
  writable(state.backend).stop = async (guest) => {
    await finishes;
    await stop(guest);
  };
  const stopping = state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  while ((await state.boxes.find(box.id))?.state !== "stopping") await new Promise((resolve) => setImmediate(resolve));
  await state.guestPower(box, "stopped");
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "stopping", "the stop still runs");
  assert.equal(state.log.latest(box.id, ["stopped"]), null);
  finish();
  await stopping;
  assert.equal((await state.boxes.find(box.id))?.state, "stopped");
  assert.deepEqual(state.log.latest(box.id, ["stopped"])?.by, { is: "person" });
});

function upkeepSettles(state: ReturnType<typeof world>, box: BoxRecord): { kind: BoxEventKind; at: number; words: string | null }[] {
  return state.log
    .events(box.id)
    .filter((event) => event.by.is === "bb-box" && event.by.why === UPKEEP_SETTLES.why)
    .map((event) => ({ kind: event.kind, at: event.at, words: event.words ?? null }));
}

function resizeLeftRunning(box: BoxRecord): ResizeRecord {
  return { from: box.size!, to: { ...box.size!, cores: box.size!.cores + 2 }, at: 1_000_000, state: "resizing", ms: null, restart: true, error: null };
}

const UPDATE_LEFT_RESTARTING: UserspaceUpdate = { from: "570.86", to: "580.142", at: 1_000_000, state: "updating", step: "restart", ms: null, error: null };

interface CutShortCase {
  readonly left: string;
  readonly state: "stopping" | "starting";
  readonly record?: (box: BoxRecord) => Partial<BoxRecord>;
  readonly guest: PowerState | "gone";
  readonly settles: BoxState;
  readonly event: { readonly kind: BoxEventKind; readonly words: string } | null;
}

const CUT_SHORT: readonly CutShortCase[] = [
  { left: "a stop", state: "stopping", guest: "stopped", settles: "stopped", event: { kind: "stopped", words: "BB Box's upkeep found it stopped after its stop failed or was cut short." } },
  { left: "a stop", state: "stopping", guest: "running", settles: "ready", event: null },
  { left: "a stop", state: "stopping", guest: "gone", settles: "gone", event: null },
  { left: "a start", state: "starting", guest: "running", settles: "ready", event: { kind: "started", words: "BB Box's upkeep found it answering after its start failed or was cut short." } },
  { left: "a start", state: "starting", guest: "stopped", settles: "stopped", event: null },
  { left: "a start", state: "starting", guest: "gone", settles: "gone", event: null },
  { left: "a restart for a resize", state: "starting", record: (box) => ({ resize: resizeLeftRunning(box) }), guest: "stopped", settles: "stopped", event: { kind: "stopped", words: "BB Box's upkeep found it stopped after its restart for a resize failed or was cut short." } },
  { left: "a restart for a resize", state: "starting", record: (box) => ({ resize: resizeLeftRunning(box) }), guest: "running", settles: "ready", event: null },
  { left: "the stop in a restart for a GPU userspace update", state: "stopping", record: () => ({ userspaceUpdate: UPDATE_LEFT_RESTARTING }), guest: "stopped", settles: "stopped", event: { kind: "stopped", words: "BB Box's upkeep found it stopped after its restart for a GPU userspace update failed or was cut short." } },
  { left: "the stop in a restart for a GPU userspace update", state: "stopping", record: () => ({ userspaceUpdate: UPDATE_LEFT_RESTARTING }), guest: "running", settles: "ready", event: null },
  { left: "the start in a restart for a GPU userspace update", state: "starting", record: () => ({ userspaceUpdate: UPDATE_LEFT_RESTARTING }), guest: "running", settles: "ready", event: { kind: "started", words: "BB Box's upkeep found it answering after its restart for a GPU userspace update failed or was cut short." } },
  { left: "the start in a restart for a GPU userspace update", state: "starting", record: () => ({ userspaceUpdate: UPDATE_LEFT_RESTARTING }), guest: "stopped", settles: "stopped", event: null },
];

for (const each of CUT_SHORT) {
  test(`upkeep settles a box ${each.left} left ${each.state} to ${each.settles} when its guest is ${each.guest}, and logs ${each.event ? `"${each.event.kind}", from when it saw it` : "nothing, as its power did not change"}`, async () => {
    const state = world();
    const box = await readyBox(state);
    await state.boxes.update(box, () => ({ state: each.state, ...each.record?.(box) }));
    if (each.guest === "gone") await state.guestGone(box);
    else await state.guestPower(box, each.guest);
    state.setClock(2_000_000);
    await state.boxes.sweep();
    assert.equal((await state.boxes.find(box.id))?.state, each.settles);
    assert.deepEqual(upkeepSettles(state, box), each.event ? [{ ...each.event, at: 2_000_000 }] : []);
  });
}

function powerReadHeldAfterListing(state: ReturnType<typeof world>): { readonly reading: Promise<void>; readonly answer: () => void } {
  const power = state.backend.power.bind(state.backend);
  let listed = false;
  let held = false;
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  let read = () => {};
  const reading = new Promise<void>((resolve) => (read = resolve));
  writable(state.backend).held = async () => {
    listed = true;
    return [];
  };
  writable(state.backend).power = async (guest) => {
    const seen = await power(guest);
    if (listed && !held) {
      held = true;
      read();
      await answered;
    }
    return seen;
  };
  return { reading, answer };
}

async function untilState(state: ReturnType<typeof world>, box: BoxRecord, wanted: BoxState): Promise<void> {
  while ((await state.boxes.find(box.id))?.state !== wanted) await new Promise((resolve) => setImmediate(resolve));
}

function gated(): { readonly gate: Promise<void>; readonly open: () => void } {
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  return { gate, open };
}

test("upkeep leaves a box alone when a start begins while it reads the guest's power", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  const start = state.backend.start!.bind(state.backend);
  const starts = gated();
  writable(state.backend).start = async (guest, signal) => {
    await starts.gate;
    return start(guest, signal);
  };
  const read = powerReadHeldAfterListing(state);
  const sweeping = state.boxes.sweep();
  await read.reading;
  const starting = state.boxes.start(THREAD, box.id, undefined, BY_PERSON);
  await untilState(state, box, "starting");
  read.answer();
  await sweeping;
  assert.equal((await state.boxes.find(box.id))?.state, "starting", "the start still runs");
  starts.open();
  await starting;
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
  assert.deepEqual(upkeepSettles(state, box), []);
  assert.deepEqual(state.kinds(box.id).slice(-2), ["start-asked", "started"]);
});

test("upkeep leaves a box alone when a stop begins while it reads the guest's power", async () => {
  const state = world();
  const box = await readyBox(state);
  const stop = state.backend.stop!.bind(state.backend);
  const stops = gated();
  writable(state.backend).stop = async (guest) => {
    await stops.gate;
    return stop(guest);
  };
  const read = powerReadHeldAfterListing(state);
  const sweeping = state.boxes.sweep();
  await read.reading;
  const stopping = state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  await untilState(state, box, "stopping");
  read.answer();
  await sweeping;
  assert.equal((await state.boxes.find(box.id))?.state, "stopping", "the stop still runs");
  stops.open();
  await stopping;
  assert.equal((await state.boxes.find(box.id))?.state, "stopped");
  assert.deepEqual(upkeepSettles(state, box), []);
  assert.deepEqual(state.kinds(box.id).slice(-2), ["stop-asked", "stopped"]);
});

test("upkeep leaves a box alone when a resize's restart begins while it reads the guest's power", async () => {
  const state = world();
  const box = await readyBox(state);
  state.backend.resizeWays = { cores: "restart", memory: "restart", disk: "live", shrinks: true };
  const resizes = gated();
  state.backend.boxResizeGate = resizes.gate;
  const read = powerReadHeldAfterListing(state);
  const sweeping = state.boxes.sweep();
  await read.reading;
  const resizing = state.boxes.resize(THREAD, box.name, { cores: box.size!.cores + 2 }, { restart: true, by: "the panel" });
  await untilState(state, box, "starting");
  read.answer();
  await sweeping;
  assert.equal((await state.boxes.find(box.id))?.state, "starting", "the resize still runs");
  resizes.open();
  await resizing;
  const resized = (await state.boxes.find(box.id))!;
  assert.equal(resized.state, "ready");
  assert.equal(resized.resize?.state, "done");
  assert.deepEqual(upkeepSettles(state, box), []);
});

test("upkeep does not mark a resize that began while it read a cut-short resize's GPU as cut short, nor log that it was", async () => {
  const logs: string[] = [];
  const state = world({ log: (line) => void logs.push(line) });
  const box = await readyBox(state);
  state.backend.resizeWays = { cores: "live", memory: "live", disk: "live", shrinks: true };
  await state.boxes.update(box, () => ({ resize: { ...resizeLeftRunning(box), restart: false, to: { ...box.size!, gpu: "shared" } } }));
  const claims = gated();
  let claimRead = () => {};
  const claimReading = new Promise<void>((resolve) => (claimRead = resolve));
  let claimsRead = 0;
  writable(state.backend).readGpuClaim = async () => {
    claimsRead++;
    if (claimsRead === 1) {
      claimRead();
      await claims.gate;
    }
    return { part: "none", card: null, generation: 1, index: null };
  };
  const resizes = gated();
  state.backend.boxResizeGate = resizes.gate;
  const sweeping = state.boxes.sweep();
  await claimReading;
  const cores = box.size!.cores + 2;
  const resizing = state.boxes.resize(THREAD, box.name, { cores }, { by: "the panel" });
  while ((await state.boxes.find(box.id))?.resize?.to.cores !== cores) await new Promise((resolve) => setImmediate(resolve));
  claims.open();
  await sweeping;
  const during = (await state.boxes.find(box.id))!;
  assert.equal(during.resize?.state, "resizing", "the new resize still runs");
  assert.equal(during.resize?.error, null);
  assert.equal(logs.filter((line) => line.includes("restarted before the resize finished")).length, 1, "only the new resize's own settle of the one cut short");
  resizes.open();
  await resizing;
  assert.equal((await state.boxes.find(box.id))?.resize?.state, "done");
});

const ASKED_AT = 1_000_000;

async function stopCutShortByRestart(state: ReturnType<typeof world>): Promise<BoxRecord> {
  const box = await readyBox(state);
  writable(state.backend).stop = () => new Promise(() => {});
  state.setClock(ASKED_AT);
  void state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  await untilState(state, box, "stopping");
  state.restart();
  return box;
}

async function startCutShortByRestart(state: ReturnType<typeof world>): Promise<BoxRecord> {
  const box = await readyBox(state);
  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  writable(state.backend).start = () => new Promise(() => {});
  state.setClock(ASKED_AT);
  void state.boxes.start(THREAD, box.id, undefined, BY_PERSON);
  await untilState(state, box, "starting");
  state.restart();
  return box;
}

test("upkeep waits before it settles a stop cut short back to running, so a stop the backend finishes on its own logs as asked for", async () => {
  const state = world();
  const box = await stopCutShortByRestart(state);
  state.setClock(ASKED_AT + 60_000);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "stopping", "the guest still runs, but the stop may yet finish");
  assert.deepEqual(upkeepSettles(state, box), []);

  await state.guestPower(box, "stopped");
  state.setClock(ASKED_AT + 120_000);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "stopped");
  assert.deepEqual(upkeepSettles(state, box), [{ kind: "stopped", at: ASKED_AT + 120_000, words: "BB Box's upkeep found it stopped after its stop failed or was cut short." }]);
  assert.ok(!state.kinds(box.id).includes("stopped-unasked"));
});

test("upkeep waits before it settles a start cut short back to stopped, so a start the backend finishes on its own logs as asked for", async () => {
  const state = world();
  const box = await startCutShortByRestart(state);
  state.setClock(ASKED_AT + 60_000);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "starting", "the guest is still stopped, but the start may yet finish");
  assert.deepEqual(upkeepSettles(state, box), []);

  await state.guestPower(box, "running");
  state.setClock(ASKED_AT + 120_000);
  await state.boxes.sweep();
  await state.boxes.idle();
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
  assert.deepEqual(upkeepSettles(state, box), [{ kind: "started", at: ASKED_AT + 120_000, words: "BB Box's upkeep found it answering after its start failed or was cut short." }]);
  assert.deepEqual(state.log.events(box.id).filter((event) => event.by.is === "outside"), []);
});

test("upkeep settles a stop cut short back to running once the stop was asked for 10 minutes before, and logs nothing", async () => {
  const state = world();
  const box = await stopCutShortByRestart(state);
  state.setClock(ASKED_AT + SETTLE_BACK_AFTER_MS - 1);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "stopping");
  state.setClock(ASKED_AT + SETTLE_BACK_AFTER_MS);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
  assert.deepEqual(upkeepSettles(state, box), []);
  assert.deepEqual(state.kinds(box.id).slice(-1), ["stop-asked"]);
});

test("upkeep settles a start cut short back to stopped once the start was asked for 10 minutes before, and logs nothing", async () => {
  const state = world();
  const box = await startCutShortByRestart(state);
  state.setClock(ASKED_AT + SETTLE_BACK_AFTER_MS);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "stopped");
  assert.deepEqual(upkeepSettles(state, box), []);
});

test("upkeep settles a box left stopping back to running at once when its log has no stop asked for", async () => {
  const state = world();
  const box = await readyBox(state);
  state.setClock(ASKED_AT);
  await state.boxes.update(box, () => ({ state: "stopping" }));
  await state.boxes.sweep();
  assert.equal(state.log.latest(box.id, ["stop-asked"]), null);
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
});

test("upkeep settles a box left stopping back to running at once when it keeps no box log", async () => {
  const state = world({ events: undefined });
  const box = await readyBox(state);
  writable(state.backend).stop = () => new Promise(() => {});
  void state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  await untilState(state, box, "stopping");
  state.restart();
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
});

test("upkeep reconnects the BB machine of a box it settles from a start cut short, as a start does", async () => {
  const reconnected: string[] = [];
  const state = world({ reconnect: async (box) => void reconnected.push(box.id) });
  const box = await readyBox(state);
  await state.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  writable(state.backend).start = () => new Promise(() => {});
  void state.boxes.start(THREAD, box.id, undefined, BY_PERSON);
  await untilState(state, box, "starting");
  state.restart();
  await state.guestPower(box, "running");
  await state.boxes.sweep();
  await state.boxes.idle();
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
  assert.deepEqual(reconnected, [box.id]);
});

test("upkeep reads the power of a box left starting in the restart of an update once per sweep", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.boxes.update(box, () => ({ state: "starting", userspaceUpdate: { ...UPDATE_LEFT_RESTARTING, state: "unknown" } }));
  await state.guestPower(box, "stopped");
  state.setClock(ASKED_AT);
  let reads = 0;
  const power = state.backend.power.bind(state.backend);
  const held = state.backend.held.bind(state.backend);
  writable(state.backend).held = async () => {
    const listed = await held();
    reads = 0;
    return listed;
  };
  writable(state.backend).power = async (guest) => {
    reads++;
    return power(guest);
  };
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "stopped");
  assert.equal(reads, 1, "one read after the listing, to check what it says");
});

async function resizeRestartCutShortByRestart(state: ReturnType<typeof world>, box: BoxRecord): Promise<void> {
  state.backend.resizeWays = { cores: "restart", memory: "restart", disk: "live", shrinks: true };
  state.backend.boxResizeGate = new Promise(() => {});
  state.setClock(ASKED_AT);
  void state.boxes.resize(THREAD, box.name, { cores: box.size!.cores + 2 }, { restart: true, by: "the panel" });
  while (!state.log.latest(box.id, ["resize-asked"])) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await state.boxes.find(box.id))?.state, "starting");
  state.restart();
}

test("upkeep waits 10 minutes from a resize before it settles a restart for it that was cut short running, so the guest going down and up again logs nothing", async () => {
  const state = world();
  const box = await readyBox(state);
  await resizeRestartCutShortByRestart(state, box);
  state.setClock(ASKED_AT + 60_000);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "starting", "the backend may not have shut the guest down yet");

  await state.guestPower(box, "stopped");
  state.setClock(ASKED_AT + 120_000);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "starting", "the backend may yet start the guest again");

  await state.guestPower(box, "running");
  state.setClock(ASKED_AT + SETTLE_BACK_AFTER_MS);
  await state.boxes.sweep();
  await state.boxes.idle();
  const settled = (await state.boxes.find(box.id))!;
  assert.equal(settled.state, "ready");
  assert.equal(settled.resize?.state, "failed");
  assert.deepEqual(upkeepSettles(state, box), []);
  assert.ok(!state.kinds(box.id).includes("stopped-unasked"));
  assert.deepEqual(state.log.events(box.id).filter((event) => event.by.is === "outside"), []);
});

test("upkeep waits 10 minutes from a resize before it settles a restart for it that was cut short stopped, then logs it stopped", async () => {
  const state = world();
  const box = await readyBox(state);
  await resizeRestartCutShortByRestart(state, box);
  await state.guestPower(box, "stopped");
  state.setClock(ASKED_AT + SETTLE_BACK_AFTER_MS - 1);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "starting");
  assert.deepEqual(upkeepSettles(state, box), []);

  state.setClock(ASKED_AT + SETTLE_BACK_AFTER_MS);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "stopped");
  assert.deepEqual(upkeepSettles(state, box), [{ kind: "stopped", at: ASKED_AT + SETTLE_BACK_AFTER_MS, words: "BB Box's upkeep found it stopped after its restart for a resize failed or was cut short." }]);
});

test("upkeep settles a restart for a resize cut short to gone at once", async () => {
  const state = world();
  const box = await readyBox(state);
  await resizeRestartCutShortByRestart(state, box);
  await state.guestGone(box);
  state.setClock(ASKED_AT + 60_000);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "gone");
});

test("upkeep finishes a restart for a resize it settles running as a resize does: it marks the resize cut short and reconnects the BB machine", async () => {
  const reconnected: string[] = [];
  const state = world({ reconnect: async (box) => void reconnected.push(box.id) });
  const box = await readyBox(state);
  await state.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
  await resizeRestartCutShortByRestart(state, box);
  state.setClock(ASKED_AT + SETTLE_BACK_AFTER_MS);
  await state.boxes.sweep();
  await state.boxes.idle();
  const settled = (await state.boxes.find(box.id))!;
  assert.equal(settled.state, "ready");
  assert.equal(settled.resize?.state, "failed", "marked cut short in the same sweep");
  assert.deepEqual(reconnected, [box.id]);
  assert.deepEqual(upkeepSettles(state, box), []);
});

test("a start that fails but leaves the guest running is logged as started, by who asked, and finishes as a start does", async () => {
  const reconnected: string[] = [];
  const state = world({ reconnect: async (box) => void reconnected.push(box.id) });
  const box = await readyBox(state);
  await state.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
  await state.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  const start = state.backend.start!.bind(state.backend);
  writable(state.backend).start = async (guest, signal) => {
    await start(guest, signal);
    throw new Error("The guest did not answer in time.");
  };
  await assert.rejects(state.boxes.start(THREAD, box.id, undefined, BY_PERSON), /did not answer in time/);
  await state.boxes.idle();
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
  assert.deepEqual(state.kinds(box.id).slice(-3), ["start-asked", "start-failed", "started"]);
  const started = state.log.latest(box.id, ["started"])!;
  assert.deepEqual(started.by, { is: "person" });
  assert.equal(started.words, "BB Box found it answering after its start failed.");
  assert.deepEqual(reconnected, [box.id]);
});

test("upkeep still marks a resize cut short when it cannot read the guest's power", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.boxes.update(box, () => ({ resize: { ...resizeLeftRunning(box), restart: false } }));
  await state.guestPower(box, "stopped");
  const held = state.backend.held.bind(state.backend);
  let listed = false;
  writable(state.backend).held = async () => {
    const guests = await held();
    listed = true;
    return guests;
  };
  const power = state.backend.power.bind(state.backend);
  writable(state.backend).power = async (guest) => {
    if (listed) throw new Error("The host did not answer.");
    return power(guest);
  };
  await state.boxes.sweep();
  const swept = (await state.boxes.find(box.id))!;
  assert.equal(swept.resize?.state, "failed");
  assert.equal(swept.state, "ready");
  assert.deepEqual(state.errors, ["sweep: The host did not answer."]);
});

const DIED_AT = 5_000_000;

async function statsCounted(state: ReturnType<typeof world>, at: number): Promise<void> {
  state.log.reconcile((await state.boxes.all()).map(recordSeen), () => [], at);
}

async function failedBox(state: ReturnType<typeof world>, at: number): Promise<BoxRecord> {
  state.setClock(at);
  state.backend.faults.acquire = { at: "started", error: new BackendError("no_capacity", "The host ran out of memory.") };
  const box = await state.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_PERSON });
  const failed = await state.boxes.settled(box);
  assert.equal(failed?.state, "failed");
  return failed!;
}

async function goneBox(state: ReturnType<typeof world>, at: number): Promise<BoxRecord> {
  const box = await readyBox(state);
  await state.backend.release(box.guest!, QUIET);
  state.setClock(at);
  assert.equal((await state.boxes.refresh(THREAD, box.id)).state, "gone");
  return (await state.boxes.find(box.id))!;
}

test("a failed box that holds nothing is dropped an hour after it failed, not before, with release asked and released by BB Box (#1530)", async () => {
  const state = world();
  const box = await failedBox(state, DIED_AT);
  await statsCounted(state, DIED_AT);
  state.setClock(DIED_AT + COLLECT_AFTER_MS - 1);
  assert.equal((await state.boxes.sweep()).collected, 0);
  assert.equal((await state.boxes.find(box.id))?.state, "failed", "kept for an hour, so its error can be read");
  state.setClock(DIED_AT + COLLECT_AFTER_MS);
  assert.equal((await state.boxes.sweep()).collected, 1);
  assert.equal(await state.boxes.find(box.id), null);
  assert.deepEqual(state.kinds(box.id), ["made", "acquire-failed", "release-asked", "released"]);
  const asked = only(state, box.id, "release-asked");
  assert.deepEqual(asked.by, { is: "bb-box", why: "collected an hour after it failed, with nothing left on Fake host" });
  assert.equal(asked.state, "failed");
  assert.deepEqual(only(state, box.id, "released").by, asked.by);
  assert.equal(state.log.ended(box.id)?.how, "released");
});

test("a gone box is dropped an hour after it went, by observing its guest gone, with no delete asked of its backend (#1530)", async () => {
  const state = world();
  const box = await goneBox(state, DIED_AT);
  await statsCounted(state, DIED_AT);
  state.setClock(DIED_AT + COLLECT_AFTER_MS - 1);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "gone");
  state.setClock(DIED_AT + COLLECT_AFTER_MS);
  const calls = state.backend.calls.length;
  assert.equal((await state.boxes.sweep()).collected, 1);
  assert.equal(await state.boxes.find(box.id), null);
  assert.ok(!state.backend.calls.slice(calls).some((call) => call.startsWith("release")), state.backend.calls.slice(calls).join(", "));
  assert.deepEqual(state.kinds(box.id).slice(-3), ["gone", "release-asked", "released"]);
  const asked = only(state, box.id, "release-asked");
  assert.deepEqual(asked.by, { is: "bb-box", why: "collected an hour after it was deleted outside BB Box, with nothing left on Fake host" });
  assert.equal(asked.state, "gone");
  assert.equal(only(state, box.id, "released").words, "BB Box found its guest gone.");
});

test("no dead box is dropped until box stats have counted the boxes recorded before them, and the sweep says so once (#1530)", async () => {
  const logs: string[] = [];
  const state = world({ log: (message) => logs.push(message) });
  const box = await failedBox(state, DIED_AT);
  state.setClock(DIED_AT + COLLECT_AFTER_MS);
  assert.equal((await state.boxes.sweep()).collected, 0);
  assert.equal((await state.boxes.sweep()).collected, 0);
  assert.equal((await state.boxes.find(box.id))?.state, "failed");
  assert.equal(logs.filter((line) => line.includes("box stats have not yet counted")).length, 1, logs.join("\n"));
  await statsCounted(state, DIED_AT + COLLECT_AFTER_MS);
  assert.equal((await state.boxes.sweep()).collected, 1);
  assert.equal(await state.boxes.find(box.id), null);
});

test("dead boxes stay while their backend does not answer or is in the settings but not loaded, and go once it is no longer in the settings, with nothing asked of it (#1530)", async () => {
  const state = world();
  const failed = await failedBox(state, DIED_AT);
  const gone = await goneBox(state, DIED_AT);
  await statsCounted(state, DIED_AT);
  state.setClock(DIED_AT + COLLECT_AFTER_MS);
  state.backend.faults.held = new Error("The host did not answer.");
  assert.equal((await state.boxes.sweep()).collected, 0);
  assert.equal((await state.boxes.find(failed.id))?.state, "failed");
  assert.equal((await state.boxes.find(gone.id))?.state, "gone");
  state.active = false;
  state.listedInSettings = true;
  assert.equal((await state.boxes.sweep()).collected, 0, "a backend whose settings did not load still holds what it held");
  assert.equal((await state.boxes.find(failed.id))?.state, "failed");
  assert.equal((await state.boxes.find(gone.id))?.state, "gone");
  state.listedInSettings = false;
  assert.equal((await state.boxes.sweep()).collected, 2);
  assert.equal(await state.boxes.find(failed.id), null);
  assert.equal(await state.boxes.find(gone.id), null);
  assert.deepEqual(state.kinds(gone.id).slice(-2), ["release-asked", "released"]);
  assert.deepEqual(only(state, gone.id, "release-asked").by, { is: "bb-box", why: "collected an hour after it was deleted outside BB Box, as its backend Fake host is no longer in BB Box's settings" });
  assert.equal(only(state, gone.id, "released").words, "Its backend is no longer in BB Box's settings, so BB Box deleted nothing.");
  assert.deepEqual(state.kinds(failed.id).slice(-2), ["release-asked", "released"]);
});

test("a failed acquire whose guest its backend still lists is dropped only at a sweep after the leftover release removed it (#1530)", async () => {
  const state = world();
  const box = await readyBox(state);
  state.setClock(DIED_AT);
  await state.boxes.update(box, () => ({ state: "failed", guest: null, error: "The acquire failed." }));
  await statsCounted(state, DIED_AT);
  state.setClock(DIED_AT + COLLECT_AFTER_MS);
  const first = await state.boxes.sweep();
  assert.deepEqual([first.leftovers, first.collected], [1, 0]);
  assert.equal((await state.boxes.find(box.id))?.state, "failed", "its guest was listed at this sweep");
  assert.equal((await state.boxes.sweep()).collected, 1);
  assert.equal(await state.boxes.find(box.id), null);
});

test("a failed fork whose guest BB Box cannot delete is never dropped (#1530)", async () => {
  const state = world();
  const box = await readyBox(state);
  writable(state.backend).release = async () => {
    throw new Error("The host refused to delete it.");
  };
  state.setClock(DIED_AT);
  await state.boxes.update(box, () => ({ state: "failed", fork: { operation: "op_fork" } as unknown as ForkOrigin, forkFailure: "The fork failed." }));
  await statsCounted(state, DIED_AT);
  state.setClock(DIED_AT + 3 * COLLECT_AFTER_MS);
  assert.equal((await state.boxes.sweep()).collected, 0);
  assert.equal((await state.boxes.sweep()).collected, 0);
  const kept = await state.boxes.find(box.id);
  assert.equal(kept?.state, "failed");
  assert.equal(kept?.guest?.ref, box.guest!.ref);
  assert.ok(!state.kinds(box.id).includes("release-asked"), state.kinds(box.id).join(", "));
});

test("a dead box from before BB Box recorded when boxes die is dropped an hour after the first sweep that finds it (#1530)", async () => {
  const state = world();
  const box = await failedBox(state, DIED_AT);
  await state.boxes.update(box, () => ({ diedAt: undefined }));
  const upgradedAt = DIED_AT + 5 * COLLECT_AFTER_MS;
  await statsCounted(state, upgradedAt);
  state.setClock(upgradedAt);
  assert.equal((await state.boxes.sweep()).collected, 0);
  assert.equal((await state.boxes.find(box.id))?.diedAt, upgradedAt);
  state.setClock(upgradedAt + COLLECT_AFTER_MS - 1);
  assert.equal((await state.boxes.sweep()).collected, 0);
  state.setClock(upgradedAt + COLLECT_AFTER_MS);
  assert.equal((await state.boxes.sweep()).collected, 1);
  assert.equal(await state.boxes.find(box.id), null);
});

test("a dead box that changed while the sweep collected others is not released (#1530)", async () => {
  const dead: BoxRecord[] = [];
  let revived: BoxRecord | null = null;
  const state: ReturnType<typeof world> = world({
    ended: (box) => {
      if (revived || dead.length < 2) return;
      revived = dead.find((other) => other.id !== box.id)!;
      void state.boxes.update(revived, () => ({ state: "ready", error: null }));
    },
  });
  dead.push(await failedBox(state, DIED_AT), await failedBox(state, DIED_AT));
  await statsCounted(state, DIED_AT);
  state.setClock(DIED_AT + COLLECT_AFTER_MS);
  assert.equal((await state.boxes.sweep()).collected, 1);
  const kept = revived as BoxRecord | null;
  assert.ok(kept, "the first box collected revived the other");
  assert.equal((await state.boxes.find(kept.id))?.state, "ready");
  assert.ok(!state.kinds(kept.id).includes("release-asked"), state.kinds(kept.id).join(", "));
});

test("a gone box whose guest's power cannot be read is kept, with nothing asked of its backend and no release logged (#1530)", async () => {
  const state = world();
  const box = await goneBox(state, DIED_AT);
  await statsCounted(state, DIED_AT);
  state.setClock(DIED_AT + COLLECT_AFTER_MS);
  const power = state.backend.power.bind(state.backend);
  state.backend.power = async () => {
    throw new Error("The provider did not answer.");
  };
  const calls = state.backend.calls.length;
  assert.equal((await state.boxes.sweep()).collected, 0);
  assert.equal((await state.boxes.find(box.id))?.state, "gone");
  assert.ok(!state.backend.calls.slice(calls).some((call) => call.startsWith("release")));
  assert.ok(!state.kinds(box.id).includes("release-asked"), state.kinds(box.id).join(", "));
  state.backend.power = power;
  assert.equal((await state.boxes.sweep()).collected, 1);
});

test("a gone box whose guest's power reads as gone and then cannot be read is put back as it was, with nothing deleted (#1530)", async () => {
  const state = world();
  const box = await goneBox(state, DIED_AT);
  await statsCounted(state, DIED_AT);
  state.setClock(DIED_AT + COLLECT_AFTER_MS);
  const power = state.backend.power.bind(state.backend);
  let reads = 0;
  state.backend.power = async (guest) => {
    if (++reads > 1) return "unknown";
    return power(guest);
  };
  const calls = state.backend.calls.length;
  assert.equal((await state.boxes.sweep()).collected, 0);
  const kept = await state.boxes.find(box.id);
  assert.deepEqual([kept?.state, kept?.diedAt, kept?.releaseRequestedAt], ["gone", DIED_AT, null]);
  assert.ok(!state.backend.calls.slice(calls).some((call) => call.startsWith("release")), state.backend.calls.slice(calls).join(", "));
  assert.deepEqual(state.kinds(box.id).slice(-2), ["release-asked", "release-failed"]);
  assert.equal(only(state, box.id, "gone").at, DIED_AT, "no second gone event");
  state.backend.power = power;
  assert.equal((await state.boxes.sweep()).collected, 1);
  assert.equal(await state.boxes.find(box.id), null);
});
