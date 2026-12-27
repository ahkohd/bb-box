import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { ProxmoxQemuBackend, type QemuBackendOptions } from "../src/backends/proxmox-qemu/backend.ts";
import { parseQemuPart } from "../src/backends/proxmox-qemu/config.ts";
import { scopedStorage } from "../src/backends/index.ts";
import { AudienceError, type Backend, type PowerState } from "../src/backends/types.ts";
import { BY_OUTSIDE, BY_PERSON } from "../src/core/box-log.ts";
import { Boxes, SETTLE_BACK_AFTER_MS, isFailedStartUnknown, isPendingBoot, isUnansweredStart, type BoxRecord, type BoxesDeps, type ResizeRecord } from "../src/core/boxes.ts";
import { factsOnly } from "../src/core/advice.ts";
import type { GeneralConfig } from "../src/core/config.ts";
import { BOOT_CHECK_DELAYS_MS, REACH_DELAYS_MS, REACH_RESUME_MS, ReachCheck } from "../src/core/reach.ts";
import { openBoxFiles } from "../src/plugin/attached-files.ts";
import { BOX_LOG_MIGRATIONS, BoxLogStore } from "../src/plugin/box-log-store.ts";
import { boxDetail, boxLine, historyText } from "../src/plugin/views.ts";
import { FakeBackend } from "./fake-backend.ts";
import { FAKE_TOKEN, FakeProxmox } from "./fake-proxmox.ts";
import { FAKE_SSH_BINARY, KEY, MemoryStorage, fakeSsh, tempDir, testContext, windowsWithExpiringPassword } from "./helpers.ts";

const THREAD = "thr_silent";
const BASE_TIME = Date.UTC(2026, 9, 3, 12, 0, 0);

function writable(backend: FakeBackend): { -readonly [K in keyof Backend]: Backend[K] } {
  return backend as unknown as { -readonly [K in keyof Backend]: Backend[K] };
}

function makeClock(start = BASE_TIME) {
  let now = start;
  let ids = 0;
  const timers: { at: number; task: () => void; id: number }[] = [];
  const inflight = new Set<Promise<unknown>>();
  return {
    now: () => now,
    set(at: number) {
      now = at;
    },
    track<T>(promise: Promise<T>): Promise<T> {
      inflight.add(promise);
      void promise.finally(() => inflight.delete(promise));
      return promise;
    },
    setTimer(task: () => void, ms: number) {
      const id = ++ids;
      timers.push({ at: now + ms, task, id });
      return id;
    },
    clearTimer(id: unknown) {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
    pending: () => timers.length,
    async settle() {
      for (let i = 0; i < 10; i++) {
        await Promise.resolve();
        if (inflight.size) await Promise.allSettled([...inflight]);
      }
    },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift();
        now = next.at;
        next.task();
        await this.settle();
      }
      now = end;
    },
  };
}

function harness(extra: Partial<BoxesDeps> = {}) {
  const root = tempDir("unanswered-start");
  const kv = new MemoryStorage();
  const backendStorage = scopedStorage(kv, "backend/fake/");
  let handle: Database.Database | null = null;
  const files = openBoxFiles(
    { database: () => (handle?.open ? handle : (handle = new Database(join(root, "data.db")))) as never },
    { log: BOX_LOG_MIGRATIONS, history: [] },
  );
  const clock = makeClock();
  const log = new BoxLogStore({ file: files.log, now: clock.now });
  const reconnected: string[] = [];
  let threadLive = true;
  let backend = new FakeBackend({ root, storage: backendStorage });
  let boxes: Boxes;
  let reach: ReachCheck;

  const build = () => {
    reach = new ReachCheck({
      find: (boxId) => boxes.find(boxId),
      checkable: (box) => !!box.guest && (isUnansweredStart(box) || isPendingBoot(box) || isFailedStartUnknown(box) || (box.state === "ready" && box.capabilities.command !== null)),
      attempt: (box, signal) =>
        clock.track(
          (async () => {
            if (isFailedStartUnknown(box)) return boxes.probeFailedStart(box, signal);
            if (isUnansweredStart(box) || isPendingBoot(box)) return boxes.probeUnanswered(box, signal);
            const { command } = await boxes.transports(box);
            if (!command) return null;
            return (await command.probe(signal)) ? null : "It did not answer a command.";
          })(),
        ),
      recovered: (box, signal) =>
        clock.track(
          (async () => {
            if (isUnansweredStart(box) || isPendingBoot(box) || isFailedStartUnknown(box)) return boxes.settleAnswering(box.id, signal);
          })(),
        ),
      persist: (boxId, silence) => clock.track(boxes.recordSilence(boxId, silence)),
      confirmBoot: (boxId, error, agentError) => clock.track(boxes.confirmUnanswered(boxId, error, agentError)),
      changed: () => {},
      log: () => {},
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    const general = { perThreadLimit: null, enrol: false, sizes: {}, spares: {} } as GeneralConfig;
    boxes = new Boxes({
      kv,
      events: log,
      reach,
      backends: {
        active: () => [backend],
        get: (id) => (id === backend.id ? backend : null),
        inSettings: (id) => id === backend.id,
        kinds: () => backend.kinds().map((kind) => ({ kind, backend })),
      },
      general: async () => general,
      notify: () => {},
      logError: () => {},
      thread: async () => (threadLive ? { state: "live", said: "active" } : { state: "ended", said: "archived" }),
      enrol: async () => {},
      unenrol: async () => {},
      reconnect: async (box) => {
        reconnected.push(box.id);
      },
      now: clock.now,
      ...extra,
    });
  };
  build();

  return {
    clock,
    log,
    reconnected,
    get backend() {
      return backend;
    },
    get boxes() {
      return boxes;
    },
    get reach() {
      return reach;
    },
    setThreadLive(live: boolean) {
      threadLive = live;
    },
    async setGuestPower(box: BoxRecord, power: PowerState) {
      const key = `guest/${box.guest!.ref}`;
      const record = await backendStorage.get<Record<string, unknown>>(key);
      await backendStorage.set(key, { ...record, power });
    },
    async deleteGuest(box: BoxRecord) {
      await backendStorage.delete(`guest/${box.guest!.ref}`);
    },
    restart() {
      reach.dispose();
      backend = new FakeBackend({ root, storage: backendStorage });
      build();
    },
    dispose() {
      reach.dispose();
      handle?.close();
    },
  };
}

async function readyBox(h: ReturnType<typeof harness>): Promise<BoxRecord> {
  const made = await h.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_PERSON });
  const settled = (await h.boxes.settled(made))!;
  assert.equal(settled.state, "ready");
  return settled;
}

async function makeSilentStart(h: ReturnType<typeof harness>, error = new Error("Port 22 never opened within 180 s.")): Promise<BoxRecord> {
  const box = await readyBox(h);
  await h.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  h.backend.faults.silent = box.guest!.ref;
  h.backend.startFailsAfterPower = error;
  await assert.rejects(h.boxes.start(THREAD, box.id, undefined, BY_PERSON), /Port 22|closed|timed out/i);
  const current = (await h.boxes.find(box.id))!;
  assert.equal(current.state, "starting");
  assert.ok(isUnansweredStart(current));
  return current;
}

test("start whose guest runs with port never opening stays starting with unanswered, logs no started, runs no reconnect, and becomes ready once it answers", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const silent = await makeSilentStart(h);

  assert.equal(silent.state, "starting");
  assert.equal(silent.unanswered?.since, BASE_TIME);
  assert.match(silent.unanswered?.error ?? "", /Port 22 never opened/);
  assert.deepEqual(h.reconnected, []);
  assert.deepEqual(
    h.log.events(silent.id).map((event) => event.kind).slice(-2),
    ["start-asked", "start-failed"],
  );
  assert.equal(h.reach.notAnswering(silent.id), true);

  await assert.rejects(
    h.boxes.run(THREAD, silent.id, "true"),
    (error: unknown) => {
      assert.match(String(error), /is running but has not answered since 2026-10-03 12:00:00 UTC/);
      assert.doesNotMatch(String(error), /is still starting/);
      return true;
    },
  );

  await h.clock.advance(REACH_DELAYS_MS[0]);
  const stillSilent = (await h.boxes.find(silent.id))!;
  assert.equal(stillSilent.state, "starting");
  assert.ok(isUnansweredStart(stillSilent));

  h.backend.faults.silent = undefined;
  await h.clock.advance(REACH_DELAYS_MS[1]);
  await h.boxes.idle();

  const recovered = (await h.boxes.find(silent.id))!;
  assert.equal(recovered.state, "ready");
  assert.equal(recovered.unanswered, null);
  assert.equal(h.reach.reach(recovered).is, "answers");
  assert.deepEqual(h.reconnected, [silent.id]);
  const events = h.log.events(silent.id);
  assert.deepEqual(events.map((event) => event.kind).slice(-3), ["start-asked", "start-failed", "started"]);
  const history = historyText(recovered, events);
  assert.match(history, /Start failed/);
  assert.match(history, /found it answering after its start failed/);
  assert.doesNotMatch(history, /found it running after its start failed/);
  assert.doesNotMatch(boxLine(recovered, h.reach.reach(recovered)), /does not answer/);
  assert.doesNotMatch(boxDetail(recovered, undefined, h.reach.reach(recovered)), /does not answer/);
});

test("start whose provider connection closes early moves straight to ready when the guest already answers", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);
  await h.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);

  h.backend.startFailsAfterPower = new Error("Provider connection closed early.");
  await assert.rejects(h.boxes.start(THREAD, box.id, undefined, BY_PERSON), /closed early/);
  await h.boxes.idle();

  const found = (await h.boxes.find(box.id))!;
  assert.equal(found.state, "ready");
  assert.equal(found.unanswered, null);
  assert.deepEqual(h.reconnected, [box.id]);
  const started = h.log.latest(box.id, ["started"])!;
  assert.equal(started.words, "BB Box found it answering after its start failed.");
});

test("a silent box can be stopped, started without restarting its guest, released, and released when its thread ends", async (t) => {
  const h = harness();
  t.after(() => h.dispose());

  const first = await makeSilentStart(h);
  const stopped = await h.boxes.stop(THREAD, first.id, undefined, BY_PERSON);
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.unanswered, null);
  assert.equal(h.reach.reach(stopped).is, "answers");

  const second = await makeSilentStart(h);
  let startPowerAtEntry: PowerState | null = null;
  const origStart = h.backend.start!.bind(h.backend);
  writable(h.backend).start = async (guest, signal, timing) => {
    startPowerAtEntry = await h.backend.power(guest);
    h.backend.faults.silent = undefined;
    return origStart(guest, signal, timing);
  };
  const started = await h.boxes.start(THREAD, second.id, undefined, BY_PERSON);
  assert.equal(startPowerAtEntry, "running");
  assert.equal(started.state, "ready");
  assert.equal(started.unanswered, null);
  writable(h.backend).start = origStart;

  const third = await makeSilentStart(h);
  const released = await h.boxes.release(THREAD, third.id, "test release", BY_PERSON);
  assert.equal(released, null);
  assert.equal(await h.boxes.find(third.id), null);

  const fourth = await makeSilentStart(h);
  h.setThreadLive(false);
  await h.boxes.sweep();
  assert.ok(await h.boxes.find(fourth.id));
  await h.boxes.sweep();
  assert.equal(await h.boxes.find(fourth.id), null);
});

test("a failed stop on a silent box whose guest still runs returns to starting with unanswered, not ready", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const silent = await makeSilentStart(h);

  h.backend.stopFault = new Error("Task timed out waiting for guest stop.");
  await assert.rejects(h.boxes.stop(THREAD, silent.id, undefined, BY_PERSON), /timed out/);

  const after = (await h.boxes.find(silent.id))!;
  assert.equal(after.state, "starting");
  assert.ok(isUnansweredStart(after));
  assert.equal(after.unanswered.since, silent.unanswered?.since);
  assert.equal(h.reach.notAnswering(silent.id), true);
  assert.deepEqual(h.reconnected, []);
});

test("BB Box restart while silent keeps unanswered on the record, resumes reach checks, and settles once it answers", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const silent = await makeSilentStart(h);

  h.restart();
  h.backend.faults.silent = silent.guest!.ref;
  const persisted = (await h.boxes.find(silent.id))!;
  assert.equal(persisted.state, "starting");
  assert.ok(isUnansweredStart(persisted));
  assert.equal(persisted.unanswered.since, BASE_TIME);
  assert.match(boxLine(persisted), /running, does not answer; since 2026-10-03 12:00:00 UTC/);

  await h.boxes.sweep();
  assert.equal((await h.boxes.find(silent.id))?.state, "starting");
  assert.equal(h.reach.notAnswering(silent.id), true);

  h.backend.faults.silent = undefined;
  await h.clock.advance(REACH_DELAYS_MS[0]);
  await h.boxes.idle();
  const ready = (await h.boxes.find(silent.id))!;
  assert.equal(ready.state, "ready");
  assert.equal(ready.unanswered, null);
});

test("sweep never turns a silent box to ready on power alone, handles stopped, gone and unknown, and does not claim unanswered before checking a cut-short start", async (t) => {
  const h = harness();
  t.after(() => h.dispose());

  const silent = await makeSilentStart(h);
  await h.boxes.sweep();
  assert.equal((await h.boxes.find(silent.id))?.state, "starting");
  assert.ok(isUnansweredStart((await h.boxes.find(silent.id))!));

  const origPower = h.backend.power.bind(h.backend);
  writable(h.backend).power = async () => "unknown";
  await h.boxes.refresh(THREAD, silent.id);
  assert.equal((await h.boxes.find(silent.id))?.state, "starting");
  assert.ok(isUnansweredStart((await h.boxes.find(silent.id))!));
  writable(h.backend).power = origPower;

  await h.setGuestPower(silent, "stopped");
  await h.boxes.sweep();
  const nowStopped = (await h.boxes.find(silent.id))!;
  assert.equal(nowStopped.state, "stopped");
  assert.equal(nowStopped.unanswered, null);

  const goneSilent = await makeSilentStart(h);
  await h.deleteGuest(goneSilent);
  await h.boxes.sweep();
  const nowGone = (await h.boxes.find(goneSilent.id))!;
  assert.equal(nowGone.state, "gone");
  assert.equal(nowGone.unanswered, null);

  const cutShort = await readyBox(h);
  await h.boxes.update(cutShort, () => ({ state: "starting" }));
  assert.equal(isUnansweredStart((await h.boxes.find(cutShort.id))!), false);
  assert.doesNotMatch(boxLine((await h.boxes.find(cutShort.id))!), /does not answer/);
  h.backend.faults.silent = cutShort.guest!.ref;
  await h.boxes.sweep();
  const afterSweep = (await h.boxes.find(cutShort.id))!;
  assert.equal(afterSweep.state, "starting");
  assert.ok(isUnansweredStart(afterSweep));
  assert.equal(h.reach.notAnswering(cutShort.id), true);

  const resizeCut = await readyBox(h);
  const resize: ResizeRecord = {
    from: { cores: 2, memoryMiB: 4096, diskGiB: 20 },
    to: { cores: 4, memoryMiB: 8192, diskGiB: 20 },
    at: BASE_TIME,
    state: "resizing",
    ms: null,
    restart: true,
    error: null,
  };
  h.log.record({ box: resizeCut.id, thread: THREAD, name: resizeCut.name, kind: "resize-asked", by: BY_PERSON, at: BASE_TIME });
  await h.boxes.update(resizeCut, () => ({ state: "starting", resize }));
  h.backend.faults.silent = resizeCut.guest!.ref;
  h.clock.set(BASE_TIME + 60_000);
  await h.boxes.sweep();
  assert.equal(isUnansweredStart((await h.boxes.find(resizeCut.id))!), false);
  h.clock.set(BASE_TIME + SETTLE_BACK_AFTER_MS);
  await h.boxes.sweep();
  const afterResizeCut = (await h.boxes.find(resizeCut.id))!;
  assert.equal(afterResizeCut.state, "starting");
  assert.ok(isUnansweredStart(afterResizeCut));
  assert.equal(afterResizeCut.resize?.state, "failed");
});

test("a failed resize restart whose guest runs and does not answer stays starting with unanswered, not ready", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  h.backend.resizeWays = { cores: "restart", memory: "restart", disk: "live", shrinks: true };
  const box = await readyBox(h);

  h.backend.resizeFault = new Error("Guest did not answer after restart.");
  h.backend.resizeFailsSilent = true;
  await assert.rejects(
    h.boxes.resize(THREAD, box.id, { cores: 4 }, { restart: true, who: BY_PERSON }),
    /did not answer after restart/,
  );

  const after = (await h.boxes.find(box.id))!;
  assert.equal(after.state, "starting");
  assert.ok(isUnansweredStart(after));
  assert.equal(after.resize?.state, "failed");
  assert.equal(h.reach.notAnswering(box.id), true);

  h.backend.faults.silent = undefined;
  await h.clock.advance(REACH_DELAYS_MS[0]);
  await h.boxes.idle();
  assert.equal((await h.boxes.find(box.id))?.state, "ready");
});

test("a late reach check racing a stop or release never overwrites the newer state", async (t) => {
  const h = harness();
  t.after(() => h.dispose());

  const stoppedBox = await makeSilentStart(h);
  let releaseProbe!: () => void;
  const probeHeld = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  let probeEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    probeEntered = resolve;
  });
  const origTransports = h.backend.transports.bind(h.backend);
  writable(h.backend).transports = async (guest, kind) => {
    const t0 = await origTransports(guest, kind);
    if (guest.ref !== stoppedBox.guest!.ref || !t0.command) return t0;
    const origProbe = t0.command.probe.bind(t0.command);
    return {
      ...t0,
      command: {
        ...t0.command,
        probe: async (signal) => {
          probeEntered();
          await probeHeld;
          return origProbe(signal);
        },
      },
    };
  };

  h.backend.faults.silent = undefined;
  const checking = h.reach.checkNow(stoppedBox);
  await entered;
  await h.boxes.stop(THREAD, stoppedBox.id, undefined, BY_PERSON);
  releaseProbe();
  await checking;
  await h.boxes.idle();

  assert.equal((await h.boxes.find(stoppedBox.id))?.state, "stopped");
  assert.equal(h.log.latest(stoppedBox.id, ["started"])?.at ?? 0, 0);

  writable(h.backend).transports = origTransports;

  const releasedBox = await makeSilentStart(h);
  h.backend.faults.silent = undefined;
  let releaseStopGate!: () => void;
  const releaseGate = new Promise<void>((resolve) => {
    releaseStopGate = resolve;
  });
  const origRelease = h.backend.release.bind(h.backend);
  writable(h.backend).release = async (guest, hooks) => {
    await releaseGate;
    return origRelease(guest, hooks);
  };
  const releasing = h.boxes.release(THREAD, releasedBox.id, "race release", BY_PERSON);
  const settling = h.boxes.settleAnswering(releasedBox.id);
  releaseStopGate();
  await Promise.all([releasing, settling]);
  assert.equal(await h.boxes.find(releasedBox.id), null);
});

test("a short silence of a healthy ready box does not appear in views until a later check fails at least a minute after the first", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);

  h.backend.faults.silent = box.guest!.ref;
  await assert.rejects(h.boxes.run(THREAD, box.id, "true"), /does not answer/);

  const firstReach = h.reach.reach(box);
  assert.equal(firstReach.is, "not-answering");
  assert.equal(firstReach.is === "not-answering" && firstReach.confirmed, false);
  assert.doesNotMatch(boxLine(box, firstReach), /does not answer/);
  assert.doesNotMatch(boxDetail(box, undefined, firstReach), /does not answer/);

  h.clock.set(BASE_TIME + 30_000);
  await assert.rejects(h.boxes.run(THREAD, box.id, "true"), /does not answer/);
  const earlyReach = h.reach.reach(box);
  assert.equal(earlyReach.is === "not-answering" && earlyReach.confirmed, false);
  assert.doesNotMatch(boxLine(box, earlyReach), /does not answer/);

  await h.clock.advance(REACH_DELAYS_MS[0]);
  const confirmedReach = h.reach.reach(box);
  assert.equal(confirmedReach.is, "not-answering");
  assert.equal(confirmedReach.is === "not-answering" && confirmedReach.confirmed, true);
  assert.match(boxLine(box, confirmedReach), /does not answer since 2026-10-03 12:00:00 UTC/);
  assert.match(boxDetail(box, undefined, confirmedReach), /Reach: does not answer since 2026-10-03 12:00:00 UTC/);

  h.backend.faults.silent = undefined;
  await h.clock.advance(REACH_DELAYS_MS[2]);
  const backReach = h.reach.reach(box);
  assert.equal(backReach.is, "answers");
  assert.doesNotMatch(boxLine(box, backReach), /does not answer/);
  assert.doesNotMatch(boxDetail(box, undefined, backReach), /does not answer/);
});

function qemuHarness(extra: Partial<BoxesDeps> = {}) {
  const root = tempDir("unanswered-qemu");
  const kv = new MemoryStorage();
  const backendStorage = scopedStorage(kv, "backend/proxmox-qemu/");
  let handle: Database.Database | null = null;
  const files = openBoxFiles(
    { database: () => (handle?.open ? handle : (handle = new Database(join(root, "data.db")))) as never },
    { log: BOX_LOG_MIGRATIONS, history: [] },
  );
  const clock = makeClock();
  const log = new BoxLogStore({ file: files.log, now: clock.now });
  const ssh = fakeSsh();
  let guestAnswers = true;
  const applySshState = (answering: boolean) => {
    guestAnswers = answering;
    for (let last = 150; last <= 159; last++) {
      const host = `192.0.2.${last}`;
      ssh.windows(host);
      ssh.powershell(host, answering ? windowsWithExpiringPassword() : "echo 'ssh timed out' >&2; exit 255\n");
    }
  };
  applySshState(true);
  const proxmox = new FakeProxmox();
  proxmox.addVmTemplate(9104);
  const parsed = parseQemuPart({
    id: "proxmox-qemu",
    fields: {
      url: "https://pve.example.com:8006/api2/json",
      "token-id": FAKE_TOKEN.tokenId,
      "token-secret": FAKE_TOKEN.tokenSecret,
      "windows-templates": "9104",
      bridge: "vmbr1",
      subnet: "192.0.2.0/24",
      gateway: "192.0.2.1",
      addresses: "192.0.2.150-192.0.2.159",
      "vmid-first": 9700,
      "vmid-last": 9709,
      "ssh-private-key": KEY,
    } as never,
    hosts: [],
  });
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const options: QemuBackendOptions = {
    fetch: proxmox.fetch,
    now: () => proxmox.now(),
    sleep: async (ms) => {
      if (ms >= 1_000) proxmox.passOnNodeClockAndUptime(Math.ceil(ms / 1000));
    },
    sshBinary: FAKE_SSH_BINARY,
    portCheck: async () => guestAnswers,
    readyTimeoutMs: 0,
  };
  const backend = new ProxmoxQemuBackend(parsed.config, testContext(backendStorage, "test", { id: "proxmox-qemu" }), options);
  const backends = new Map<string, Backend>([["proxmox-qemu", backend]]);
  let boxes!: Boxes;
  const reach = new ReachCheck({
    find: (boxId) => boxes.find(boxId),
    checkable: (box) => !!box.guest && (isUnansweredStart(box) || (box.state === "ready" && box.capabilities.command !== null)),
    attempt: (box, signal) =>
      clock.track(
        (async () => {
          if (isUnansweredStart(box)) return boxes.probeUnanswered(box, signal);
          const { command } = await boxes.transports(box);
          if (!command) return null;
          return (await command.probe(signal)) ? null : "It did not answer a command.";
        })(),
      ),
    recovered: (box, signal) =>
      clock.track(
        (async () => {
          if (isUnansweredStart(box)) await boxes.settleAnswering(box.id, signal);
        })(),
      ),
    changed: () => {},
    log: () => {},
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const general = { perThreadLimit: null, enrol: false, sizes: {}, spares: {} } as GeneralConfig;
  boxes = new Boxes({
    kv,
    events: log,
    reach,
    backends: {
      active: () => [backend],
      get: (id) => backends.get(id) ?? null,
      inSettings: (id) => backends.has(id),
      kinds: () => backend.kinds().map((kind) => ({ backend, kind })),
    },
    general: async () => general,
    notify: () => {},
    thread: async () => ({ state: "live", said: "active" }),
    enrol: async () => {},
    unenrol: async () => {},
    logError: () => {},
    now: clock.now,
    ...extra,
  });
  return {
    backend,
    proxmox,
    boxes,
    reach,
    log,
    clock,
    setGuestAnswers: applySshState,
    async dispose() {
      reach.dispose();
      await backend.dispose();
      handle?.close();
    },
  };
}

test("on Proxmox QEMU, stopping an unanswered box after a failed start turns the guest off instead of hibernating so the next start cold boots to ready", async (t) => {
  const h = qemuHarness();
  t.after(() => h.dispose());

  const acquired = await h.boxes.acquire({ threadId: THREAD, projectId: null, kind: "windows-desktop", who: BY_PERSON });
  const ready = (await h.boxes.settled(acquired))!;
  assert.equal(ready.state, "ready");
  const vmid = Number(ready.guest!.ref);

  await h.boxes.stop(THREAD, ready.id, undefined, BY_PERSON);
  assert.equal(h.proxmox.guests.get(vmid)!.config.lock, "suspended");
  assert.ok(h.proxmox.guests.get(vmid)!.config.vmstate);

  h.setGuestAnswers(false);
  await assert.rejects(
    h.boxes.start(THREAD, ready.id, undefined, BY_PERSON),
    /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop; its disk stays and its next start boots it\./,
  );

  const unanswered = (await h.boxes.find(ready.id))!;
  assert.equal(unanswered.state, "starting");
  assert.equal(isUnansweredStart(unanswered), true);
  assert.equal(h.boxes.stopTurnsOff(unanswered), true);
  assert.match(
    boxLine(unanswered, h.reach.reach(unanswered), h.boxes.stopTurnsOff(unanswered)),
    /stopping turns it off and loses its memory unless it answers at the stop/,
  );
  assert.match(
    boxDetail(unanswered, undefined, h.reach.reach(unanswered), h.boxes.stopTurnsOff(unanswered)),
    /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop; its disk stays and its next start boots it\./,
  );
  await assert.rejects(
    h.boxes.run(THREAD, unanswered.id, "echo hi"),
    /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop; its disk stays and its next start boots it\./,
  );

  h.proxmox.calls.length = 0;
  const { box: stopped, how } = await h.boxes.stopResult(THREAD, unanswered.id, undefined, BY_PERSON);
  assert.equal(stopped.state, "stopped");
  assert.equal(how, "turned-off");
  assert.equal(stopped.stopForkSafety ?? null, null);
  assert.equal(
    h.proxmox.calls.filter((call) => call.method === "POST" && call.path === `/nodes/pve/qemu/${vmid}/status/stop`).length,
    1,
  );
  assert.equal(
    h.proxmox.calls.filter((call) => call.method === "POST" && call.path === `/nodes/pve/qemu/${vmid}/status/suspend`).length,
    0,
  );
  const vm = h.proxmox.guests.get(vmid)!;
  assert.equal(vm.status, "stopped");
  assert.equal(vm.config.lock, undefined);
  assert.equal(vm.config.vmstate, undefined);
  const stoppedEvent = h.log.latest(unanswered.id, ["stopped"]);
  assert.match(stoppedEvent?.words ?? "", /It did not answer at the stop, so it was turned off and what was in its memory was lost/);

  h.setGuestAnswers(true);
  const started = await h.boxes.start(THREAD, unanswered.id, undefined, BY_PERSON);
  assert.equal(started.state, "ready");
  assert.ok(started.timings["start.boot"] !== undefined);
  assert.equal(started.timings["start.resume"], undefined);
  assert.equal(h.reach.reach(started).is, "answers");
});

test("on Proxmox QEMU, full path: ready, silent, stop hibernates, start fails, stop turns off, start cold boots to ready", async (t) => {
  const h = qemuHarness();
  t.after(() => h.dispose());

  const acquired = await h.boxes.acquire({ threadId: THREAD, projectId: null, kind: "windows-desktop", who: BY_PERSON });
  const ready = (await h.boxes.settled(acquired))!;
  assert.equal(ready.state, "ready");
  const vmid = Number(ready.guest!.ref);

  h.setGuestAnswers(false);
  h.reach.failed(ready, "SSH did not answer.");
  await h.clock.advance(REACH_DELAYS_MS[1]);
  const confirmed = h.reach.reach(ready);
  assert.equal(confirmed.is, "not-answering");
  assert.equal(confirmed.is === "not-answering" && confirmed.confirmed, true);
  assert.equal(h.boxes.stopTurnsOff(ready), false);

  h.proxmox.calls.length = 0;
  const { box: hibernated, how: firstHow } = await h.boxes.stopResult(THREAD, ready.id, undefined, BY_PERSON);
  assert.equal(hibernated.state, "stopped");
  assert.equal(firstHow, "ordinary");
  assert.equal(
    h.proxmox.calls.filter((call) => call.method === "POST" && call.path === `/nodes/pve/qemu/${vmid}/status/suspend`).length,
    1,
  );
  assert.equal(
    h.proxmox.calls.filter((call) => call.method === "POST" && call.path === `/nodes/pve/qemu/${vmid}/status/stop`).length,
    0,
  );
  assert.equal(h.proxmox.guests.get(vmid)!.config.lock, "suspended");
  assert.ok(h.proxmox.guests.get(vmid)!.config.vmstate);

  await assert.rejects(
    h.boxes.start(THREAD, ready.id, undefined, BY_PERSON),
    /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop/,
  );
  const unanswered = (await h.boxes.find(ready.id))!;
  assert.equal(isUnansweredStart(unanswered), true);
  assert.equal(h.boxes.stopTurnsOff(unanswered), true);

  h.proxmox.calls.length = 0;
  const { box: poweredOff, how: secondHow } = await h.boxes.stopResult(THREAD, unanswered.id, undefined, BY_PERSON);
  assert.equal(poweredOff.state, "stopped");
  assert.equal(secondHow, "turned-off");
  assert.equal(
    h.proxmox.calls.filter((call) => call.method === "POST" && call.path === `/nodes/pve/qemu/${vmid}/status/stop`).length,
    1,
  );
  assert.equal(
    h.proxmox.calls.filter((call) => call.method === "POST" && call.path === `/nodes/pve/qemu/${vmid}/status/suspend`).length,
    0,
  );
  assert.equal(h.proxmox.guests.get(vmid)!.config.lock, undefined);
  assert.equal(h.proxmox.guests.get(vmid)!.config.vmstate, undefined);

  h.setGuestAnswers(true);
  const booted = await h.boxes.start(THREAD, unanswered.id, undefined, BY_PERSON);
  assert.equal(booted.state, "ready");
  assert.ok(booted.timings["start.boot"] !== undefined);
  assert.equal(booted.timings["start.resume"], undefined);
});

test("on Proxmox QEMU, if an unanswered box answers at the stop, ordinary stop hibernates it and the next start resumes its session", async (t) => {
  const h = qemuHarness();
  t.after(() => h.dispose());

  const acquired = await h.boxes.acquire({ threadId: THREAD, projectId: null, kind: "windows-desktop", who: BY_PERSON });
  const ready = (await h.boxes.settled(acquired))!;
  const vmid = Number(ready.guest!.ref);
  await h.boxes.stop(THREAD, ready.id, undefined, BY_PERSON);

  h.setGuestAnswers(false);
  await assert.rejects(h.boxes.start(THREAD, ready.id, undefined, BY_PERSON));
  const unanswered = (await h.boxes.find(ready.id))!;
  assert.equal(isUnansweredStart(unanswered), true);

  h.setGuestAnswers(true);
  h.proxmox.calls.length = 0;
  const { box: stopped, how } = await h.boxes.stopResult(THREAD, unanswered.id, undefined, BY_PERSON);
  assert.equal(stopped.state, "stopped");
  assert.equal(how, "kept-session");
  assert.equal(
    h.proxmox.calls.filter((call) => call.method === "POST" && call.path === `/nodes/pve/qemu/${vmid}/status/suspend`).length,
    1,
  );
  assert.equal(
    h.proxmox.calls.filter((call) => call.method === "POST" && call.path === `/nodes/pve/qemu/${vmid}/status/stop`).length,
    0,
  );
  assert.equal(h.proxmox.guests.get(vmid)!.config.lock, "suspended");
  assert.ok(h.proxmox.guests.get(vmid)!.config.vmstate);
  assert.match(h.log.latest(unanswered.id, ["stopped"])?.words ?? "", /It answered at the stop, so its session was kept/);

  const resumed = await h.boxes.start(THREAD, unanswered.id, undefined, BY_PERSON);
  assert.equal(resumed.state, "ready");
  assert.ok(resumed.timings["start.resume"] !== undefined);
  assert.equal(resumed.timings["start.boot"], undefined);
});

test("on Proxmox QEMU, a hanging stop probe ends at its limit and turns the guest off, and caller cancel during the probe stops nothing", async (t) => {
  const h = qemuHarness({ stopProbeMs: 60 });
  t.after(() => h.dispose());

  const acquired = await h.boxes.acquire({ threadId: THREAD, projectId: null, kind: "windows-desktop", who: BY_PERSON });
  const ready = (await h.boxes.settled(acquired))!;
  const vmid = Number(ready.guest!.ref);
  await h.boxes.stop(THREAD, ready.id, undefined, BY_PERSON);

  h.setGuestAnswers(false);
  await assert.rejects(h.boxes.start(THREAD, ready.id, undefined, BY_PERSON));
  const unanswered = (await h.boxes.find(ready.id))!;
  assert.equal(isUnansweredStart(unanswered), true);

  const origCommandTransport = h.backend.commandTransport.bind(h.backend);
  let onProbeEnter: (() => void) | null = null;
  let probeAborted = false;
  (h.backend as unknown as { -readonly [K in keyof Backend]: Backend[K] }).commandTransport = async (guest) => {
    const command = await origCommandTransport(guest);
    if (!command) return command;
    return {
      ...command,
      probe: (sig?: AbortSignal) =>
        new Promise<boolean>(() => {
          onProbeEnter?.();
          sig?.addEventListener("abort", () => {
            probeAborted = true;
          });
        }),
    };
  };

  h.proxmox.calls.length = 0;
  const entered = new Promise<void>((resolve) => {
    onProbeEnter = resolve;
  });
  const caller = new AbortController();
  const cancelling = h.boxes.stopResult(THREAD, unanswered.id, caller.signal, BY_PERSON);
  await Promise.race([entered, cancelling.catch(() => undefined)]);
  caller.abort(new Error("caller cancelled"));
  await assert.rejects(cancelling, /caller cancelled/);
  assert.equal(probeAborted, true);
  assert.equal(
    h.proxmox.calls.filter((call) => call.method === "POST" && (call.path.endsWith("/status/stop") || call.path.endsWith("/status/suspend"))).length,
    0,
  );
  const stillUnanswered = (await h.boxes.find(unanswered.id))!;
  assert.equal(stillUnanswered.state, "starting");
  assert.equal(isUnansweredStart(stillUnanswered), true);
  assert.equal(h.proxmox.guests.get(vmid)!.status, "running");

  probeAborted = false;
  onProbeEnter = null;
  h.proxmox.calls.length = 0;
  const startedAt = Date.now();
  const { box: stopped, how } = await h.boxes.stopResult(THREAD, unanswered.id, undefined, BY_PERSON);
  assert.ok(Date.now() - startedAt < 2_000);
  assert.equal(probeAborted, true);
  assert.equal(stopped.state, "stopped");
  assert.equal(how, "turned-off");
  assert.equal(
    h.proxmox.calls.filter((call) => call.method === "POST" && call.path === `/nodes/pve/qemu/${vmid}/status/stop`).length,
    1,
  );
  assert.equal(
    h.proxmox.calls.filter((call) => call.method === "POST" && call.path === `/nodes/pve/qemu/${vmid}/status/suspend`).length,
    0,
  );
  assert.equal(h.proxmox.guests.get(vmid)!.config.lock, undefined);
  assert.equal(h.proxmox.guests.get(vmid)!.config.vmstate, undefined);
});

test("a transport local timeout does not count as answering and triggers an immediate check, while an in-box timeout still counts as answering", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);

  const t0 = BASE_TIME;
  h.clock.set(t0);
  await h.boxes.run(THREAD, box.id, "true");
  assert.equal(h.reach.reach(box).lastAnswered, t0);

  let mode: "local-timeout" | "in-box-timeout" = "local-timeout";
  let probeAnswers = false;
  let probeCalls = 0;
  const origTransports = h.backend.transports.bind(h.backend);
  writable(h.backend).transports = async (guest, kind) => {
    const found = await origTransports(guest, kind);
    if (!found.command) return found;
    return {
      ...found,
      command: {
        ...found.command,
        run: async () =>
          mode === "local-timeout"
            ? { exitCode: null, stdout: "", stderr: "", timedOut: true, truncated: false, durationMs: 30_000 }
            : { exitCode: 124, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 5_000 },
        probe: async () => {
          probeCalls++;
          return probeAnswers;
        },
      },
    };
  };

  const t1 = t0 + 30_000;
  h.clock.set(t1);
  mode = "local-timeout";
  probeAnswers = false;
  probeCalls = 0;
  const deadRun = await h.boxes.run(THREAD, box.id, "panic", { timeoutMs: 25_000 });
  assert.equal(deadRun.result.timedOut, true);
  await h.clock.settle();
  assert.equal(probeCalls, 1);
  const afterDead = h.reach.reach(box);
  assert.equal(afterDead.is, "not-answering");
  assert.equal(afterDead.lastAnswered, t0);

  const t2 = t1 + 90_000;
  h.clock.set(t2);
  probeCalls = 0;
  await h.boxes.run(THREAD, box.id, "still-dead", { timeoutMs: 25_000 });
  await h.clock.settle();
  assert.equal(probeCalls, 1);
  const stillSilent = h.reach.reach(box);
  assert.equal(stillSilent.is, "not-answering");
  assert.equal(stillSilent.is === "not-answering" && stillSilent.confirmed, true);
  assert.equal(stillSilent.lastAnswered, t0);

  const t3 = t2 + 10_000;
  h.clock.set(t3);
  mode = "in-box-timeout";
  probeCalls = 0;
  const inBoxRun = await h.boxes.run(THREAD, box.id, "sleep 10", { timeoutMs: 5_000 });
  assert.equal(inBoxRun.result.timedOut, true);
  assert.equal(inBoxRun.result.exitCode, 124);
  await h.clock.settle();
  assert.equal(probeCalls, 0);
  const afterInBox = h.reach.reach(box);
  assert.equal(afterInBox.is, "answers");
  assert.equal(afterInBox.lastAnswered, t3);

  const t4 = t3 + 30_000;
  h.clock.set(t4);
  mode = "local-timeout";
  probeAnswers = true;
  probeCalls = 0;
  const slowHealthy = await h.boxes.run(THREAD, box.id, "slow-but-healthy", { timeoutMs: 25_000 });
  assert.equal(slowHealthy.result.timedOut, true);
  await h.clock.settle();
  assert.equal(probeCalls, 1);
  const afterHealthy = h.reach.reach(box);
  assert.equal(afterHealthy.is, "answers");
  assert.equal(afterHealthy.lastAnswered, t4);
  assert.doesNotMatch(boxLine(box, afterHealthy), /does not answer/);
  assert.doesNotMatch(boxDetail(box, undefined, afterHealthy), /does not answer/);
});

test("stop probe uses commandTransport to avoid slow display setup, and bounds setup itself when commandTransport is absent", async (t) => {
  const h = harness({ stopProbeMs: 60 });
  t.after(() => h.dispose());
  writable(h.backend).keepsSession = () => true;
  let powerOffCalls = 0;
  let stopCalls = 0;
  const origStop = h.backend.stop!.bind(h.backend);
  writable(h.backend).stop = async (guest) => {
    stopCalls++;
    return origStop(guest);
  };
  writable(h.backend).powerOff = async (guest) => {
    powerOffCalls++;
    return origStop(guest);
  };

  const box = await makeSilentStart(h);
  const origTransports = h.backend.transports.bind(h.backend);
  let transportsCalls = 0;
  writable(h.backend).transports = async (guest, kind) => {
    transportsCalls++;
    await new Promise((resolve) => setTimeout(resolve, 400));
    return origTransports(guest, kind);
  };
  writable(h.backend).commandTransport = async (guest, kind) => (await origTransports(guest, kind)).command;

  h.backend.faults.silent = undefined;
  transportsCalls = 0;
  const kept = await h.boxes.stopResult(THREAD, box.id, undefined, BY_PERSON);
  assert.equal(kept.how, "kept-session");
  assert.equal(transportsCalls, 0);
  assert.equal(stopCalls, 2);
  assert.equal(powerOffCalls, 0);

  h.backend.faults.silent = box.guest!.ref;
  h.backend.startFailsAfterPower = new Error("Port 22 never opened.");
  await assert.rejects(h.boxes.start(THREAD, box.id, undefined, BY_PERSON));

  writable(h.backend).commandTransport = undefined;
  let setupEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    setupEntered = resolve;
  });
  writable(h.backend).transports = async () => {
    setupEntered();
    return new Promise(() => {});
  };
  const caller = new AbortController();
  const cancelling = h.boxes.stopResult(THREAD, box.id, caller.signal, BY_PERSON);
  await Promise.race([entered, cancelling.catch(() => undefined)]);
  caller.abort(new Error("cancelled during setup"));
  await assert.rejects(cancelling, /cancelled during setup/);
  assert.equal(powerOffCalls, 0);
  assert.equal((await h.boxes.find(box.id))?.state, "starting");

  const startedAt = Date.now();
  const powered = await h.boxes.stopResult(THREAD, box.id, undefined, BY_PERSON);
  assert.ok(Date.now() - startedAt < 2_000);
  assert.equal(powered.how, "turned-off");
  assert.equal(powerOffCalls, 1);
});

test("a failed resize restart whose recovery power read is unknown stays starting and sweep marks it unanswered while SSH stays down", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  h.backend.resizeWays = { cores: "restart", memory: "restart", disk: "live", shrinks: true };
  const box = await readyBox(h);

  const origResize = h.backend.resize!.bind(h.backend);
  const origPower = h.backend.power.bind(h.backend);
  let powerUnknown = false;
  writable(h.backend).power = async (guest) => (powerUnknown ? "unknown" : origPower(guest));
  writable(h.backend).resize = async (guest) => {
    h.backend.faults.silent = guest.ref;
    powerUnknown = true;
    throw new Error("VM booted after resize but SSH timed out.");
  };

  await assert.rejects(h.boxes.resize(THREAD, box.id, { cores: 4 }, { restart: true }), /SSH timed out/);
  const pending = (await h.boxes.find(box.id))!;
  assert.equal(pending.state, "starting");
  assert.equal(isUnansweredStart(pending), false);
  assert.equal(isFailedStartUnknown(pending), true);

  powerUnknown = false;
  writable(h.backend).resize = origResize;
  await h.boxes.sweep();

  const afterSweep = (await h.boxes.find(box.id))!;
  assert.equal(afterSweep.state, "starting");
  assert.equal(isPendingBoot(afterSweep), true);
  assert.equal(isUnansweredStart(afterSweep), false);
  await h.clock.advance(REACH_DELAYS_MS[0]!);
  const afterConfirm = (await h.boxes.find(box.id))!;
  assert.equal(isUnansweredStart(afterConfirm), true);
  assert.equal(h.reach.reach(afterConfirm).is, "not-answering");
  h.backend.startFailsAfterPower = new Error("Port 22 never opened.");
  await assert.rejects(h.boxes.start(THREAD, box.id, undefined, BY_PERSON), /Port 22 never opened/);
});

test("a failed resize restart whose rollback already answers logs started and schedules BB reconnection while keeping the resize failure", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  h.backend.resizeWays = { cores: "restart", memory: "restart", disk: "live", shrinks: true };
  const box = await readyBox(h);
  await h.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: "host_resize_rollback", error: null } }));

  writable(h.backend).resize = async () => {
    throw new Error("New memory size failed to boot; rolled back to original size.");
  };

  await assert.rejects(h.boxes.resize(THREAD, box.id, { memoryGiB: 8 }, { restart: true }), /rolled back to original size/);
  await h.boxes.idle();

  const after = (await h.boxes.find(box.id))!;
  assert.equal(after.state, "ready");
  assert.equal(after.resize?.state, "failed");
  assert.ok(h.reconnected.includes(box.id));
  const started = h.log.latest(box.id, ["started"]);
  assert.match(started?.words ?? "", /found it answering after its resize failed/);
  assert.equal(h.log.view(box.id).lastFailed?.operation, "resize");
});

test("retrying stop on an unanswered box after a hibernation whose reply and power read were lost preserves the saved session", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const origStop = h.backend.stop!.bind(h.backend);
  let stopCalls = 0;
  let powerOffCalls = 0;
  writable(h.backend).keepsSession = () => true;
  writable(h.backend).stop = async (guest) => {
    stopCalls++;
    await origStop(guest);
    if (stopCalls === 2) {
      h.backend.powerFault = new Error("host unreachable after hibernate");
      throw new Error("reply dropped after hibernate");
    }
  };
  writable(h.backend).powerOff = async () => {
    powerOffCalls++;
  };

  const box = await readyBox(h);
  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);

  h.backend.faults.silent = box.guest!.ref;
  h.backend.startFailsAfterPower = new Error("Port 22 never opened.");
  await assert.rejects(h.boxes.start(THREAD, box.id, undefined, BY_PERSON));

  h.backend.faults.silent = undefined;
  await assert.rejects(h.boxes.stopResult(THREAD, box.id, undefined, BY_PERSON), /reply dropped after hibernate/);
  const stillUnanswered = (await h.boxes.find(box.id))!;
  assert.equal(isUnansweredStart(stillUnanswered), true);

  h.backend.powerFault = null;
  const retried = await h.boxes.stopResult(THREAD, box.id, undefined, BY_PERSON);
  assert.equal(retried.box.state, "stopped");
  assert.equal(retried.how, "ordinary");
  assert.equal(powerOffCalls, 0);
});

test("factsOnly strips Check that imperatives and Proxmox QEMU SSH timeout carries a factual agentMessage", async (t) => {
  assert.equal(
    factsOnly(
      "Nothing answered on port 22 of 192.0.2.150 within 120 s. Check that BB's server can reach the boxes' subnet, and how the template set the box's address, in journalctl -u bb-box-boot from the VM's console in Proxmox.",
      "It did not answer.",
    ),
    "Nothing answered on port 22 of 192.0.2.150 within 120 s.",
  );

  const h = qemuHarness();
  t.after(() => h.dispose());
  const acquired = await h.boxes.acquire({ threadId: THREAD, projectId: null, kind: "windows-desktop", who: BY_PERSON });
  const ready = (await h.boxes.settled(acquired))!;
  assert.equal(ready.state, "ready");
  await h.boxes.stop(THREAD, ready.id, undefined, BY_PERSON);
  h.setGuestAnswers(false);
  const caught = await h.backend.start!(ready.guest!, AbortSignal.timeout(10_000)).catch((error: unknown) => error);
  assert.ok(caught instanceof AudienceError);
  assert.match(caught.message, /Check that/);
  assert.doesNotMatch(caught.agentMessage, /Check that|journalctl|Proxmox console/i);
  assert.match(caught.agentMessage, /Nothing answered on port|SSH as/);
});

test("start fails while power read lags stopped, then a running halted guest becomes unanswered without outside history and logs started only once it answers", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);
  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);

  h.backend.faults.silent = box.guest!.ref;
  h.backend.startLagsPower = { error: new Error("Proxmox connection dropped on task status."), stoppedReads: 1 };
  await assert.rejects(h.boxes.start(THREAD, box.id, undefined, BY_PERSON), /Proxmox connection dropped/);

  const afterFail = (await h.boxes.find(box.id))!;
  assert.equal(afterFail.state, "stopped");

  const refreshed = await h.boxes.refresh(THREAD, box.id);
  assert.equal(refreshed.state, "starting");
  assert.equal(isPendingBoot(refreshed), true);
  assert.equal(isUnansweredStart(refreshed), false);
  assert.equal(refreshed.unanswered?.origin, "start");
  assert.match(refreshed.unanswered?.error ?? "", /Proxmox connection dropped/);
  assert.doesNotMatch(boxLine(refreshed), /does not answer/);
  assert.equal(h.reach.notAnswering(box.id), true);

  const midEvents = h.log.events(box.id);
  assert.equal(midEvents.some((event) => event.by.is === "outside"), false);
  assert.equal(midEvents.at(-1)?.kind, "start-failed");

  await h.clock.advance(REACH_DELAYS_MS[0]!);
  const confirmed = (await h.boxes.find(box.id))!;
  assert.equal(isUnansweredStart(confirmed), true);
  assert.match(boxLine(confirmed), /running, does not answer/);

  h.backend.faults.silent = undefined;
  await h.clock.advance(BOOT_CHECK_DELAYS_MS[1]!);
  const settled = (await h.boxes.find(box.id))!;
  assert.equal(settled.state, "ready");
  assert.equal(settled.unanswered, null);

  const endEvents = h.log.events(box.id);
  assert.equal(endEvents.some((event) => event.by.is === "outside"), false);
  assert.equal(endEvents.at(-1)?.kind, "started");
  assert.match(historyText(settled, endEvents), /found it answering after its start failed/);
});

test("start fails while power read lags stopped, then an answering guest becomes ready with failed-start history and not outside", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);
  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);

  h.backend.startLagsPower = { error: new Error("Proxmox connection dropped on task status."), stoppedReads: 1 };
  await assert.rejects(h.boxes.start(THREAD, box.id, undefined, BY_PERSON), /Proxmox connection dropped/);
  assert.equal((await h.boxes.find(box.id))?.state, "stopped");

  const refreshed = await h.boxes.refresh(THREAD, box.id);
  assert.equal(refreshed.state, "ready");
  const events = h.log.events(box.id);
  assert.equal(events.some((event) => event.by.is === "outside"), false);
  assert.deepEqual(events.map((event) => event.kind).slice(-3), ["start-asked", "start-failed", "started"]);
});

test("an outside start of a silent guest stays starting unanswered until ReachCheck sees it answer, and logs outside start-asked then outside started", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);
  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);

  await h.backend.start!(box.guest!);
  h.backend.faults.silent = box.guest!.ref;

  const refreshed = await h.boxes.refresh(THREAD, box.id);
  assert.equal(refreshed.state, "starting");
  assert.equal(isPendingBoot(refreshed), true);
  assert.equal(isUnansweredStart(refreshed), false);
  assert.doesNotMatch(boxLine(refreshed), /does not answer/);
  assert.equal(refreshed.unanswered?.origin, "outside");
  const mid = h.log.events(box.id);
  assert.equal(mid.at(-1)?.kind, "start-asked");
  assert.deepEqual(mid.at(-1)?.by, BY_OUTSIDE);

  await h.clock.advance(REACH_DELAYS_MS[0]!);
  const confirmed = (await h.boxes.find(box.id))!;
  assert.equal(isUnansweredStart(confirmed), true);
  assert.match(boxLine(confirmed), /running, does not answer/);

  h.backend.faults.silent = undefined;
  await h.clock.advance(BOOT_CHECK_DELAYS_MS[1]!);
  const settled = (await h.boxes.find(box.id))!;
  assert.equal(settled.state, "ready");
  const end = h.log.events(box.id);
  assert.deepEqual(end.map((event) => event.kind).slice(-2), ["start-asked", "started"]);
  assert.deepEqual(end.at(-1)?.by, BY_OUTSIDE);
});

test("an outside start of an answering guest becomes ready and logs outside start-asked and started", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);
  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);

  await h.backend.start!(box.guest!);
  const refreshed = await h.boxes.refresh(THREAD, box.id);
  assert.equal(refreshed.state, "ready");
  const end = h.log.events(box.id);
  assert.deepEqual(end.map((event) => event.kind).slice(-2), ["start-asked", "started"]);
  assert.deepEqual(end.at(-2)?.by, BY_OUTSIDE);
  assert.deepEqual(end.at(-1)?.by, BY_OUTSIDE);
});

test("when the provider is wholly out of reach at a failed start, startFailed records unknown power and settles within 1 minute once the provider answers", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);
  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);

  h.backend.startFault = new Error("Proxmox API did not answer.");
  h.backend.powerFault = new Error("Proxmox API did not answer.");
  await assert.rejects(h.boxes.start(THREAD, box.id, undefined, BY_PERSON), /Proxmox API did not answer/);

  const unknown = (await h.boxes.find(box.id))!;
  assert.equal(unknown.state, "starting");
  assert.equal(isUnansweredStart(unknown), false);
  assert.equal(isFailedStartUnknown(unknown), true);
  assert.match(boxLine(unknown), /start failed, power unknown/);
  assert.match(boxLine(unknown), /does not know whether its guest runs/);
  assert.doesNotMatch(boxLine(unknown), /running, does not answer/);
  assert.match(boxDetail(unknown), /Start failed:/);
  assert.match(boxDetail(unknown), /does not know whether its guest runs/);
  await assert.rejects(h.boxes.run(THREAD, box.id, "true"), (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    assert.match(text, /start failed at .*does not know whether its guest runs/);
    assert.doesNotMatch(text, /is still starting/);
    return true;
  });

  h.backend.powerFault = null;
  await h.backend.start!(box.guest!);
  await h.clock.advance(REACH_DELAYS_MS[0]!);
  assert.ok(REACH_DELAYS_MS[0]! < SETTLE_BACK_AFTER_MS);
  const recovered = (await h.boxes.find(box.id))!;
  assert.equal(recovered.state, "ready");
  assert.equal(recovered.startFailed, null);
  assert.equal(h.log.events(box.id).at(-1)?.kind, "started");

  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  h.backend.startFault = new Error("Proxmox API did not answer.");
  h.backend.powerFault = new Error("Proxmox API did not answer.");
  await assert.rejects(h.boxes.start(THREAD, box.id, undefined, BY_PERSON));
  assert.equal(isFailedStartUnknown((await h.boxes.find(box.id))!), true);

  h.backend.powerFault = null;
  const settledStopped = await h.boxes.refresh(THREAD, box.id);
  assert.equal(settledStopped.state, "stopped");
  assert.equal(settledStopped.startFailed, null);

  h.backend.startFault = new Error("Proxmox API did not answer.");
  h.backend.powerFault = new Error("Proxmox API did not answer.");
  await assert.rejects(h.boxes.start(THREAD, box.id, undefined, BY_PERSON));
  h.backend.powerFault = null;
  await h.backend.start!(box.guest!);
  h.backend.faults.silent = box.guest!.ref;
  await h.clock.advance(REACH_DELAYS_MS[0]!);
  const becamePending = (await h.boxes.find(box.id))!;
  assert.equal(becamePending.state, "starting");
  assert.equal(isPendingBoot(becamePending), true);
  assert.equal(becamePending.startFailed, null);

  await h.clock.advance(REACH_DELAYS_MS[0]!);
  const becameUnanswered = (await h.boxes.find(box.id))!;
  assert.equal(becameUnanswered.state, "starting");
  assert.equal(isUnansweredStart(becameUnanswered), true);
  assert.equal(becameUnanswered.startFailed, null);
});

test("sweep runs observed-running probes concurrently and observeProbeMs bounds refresh on a hung guest", async (t) => {
  const h = harness({ observeProbeMs: 80 });
  t.after(() => h.dispose());
  const first = await readyBox(h);
  const second = await readyBox(h);
  await h.boxes.stop(THREAD, first.id, undefined, BY_PERSON);
  await h.boxes.stop(THREAD, second.id, undefined, BY_PERSON);

  await h.backend.start!(first.guest!);
  await h.backend.start!(second.guest!);
  const origTransports = h.backend.transports.bind(h.backend);
  writable(h.backend).transports = async (guest, kind) => {
    const found = await origTransports(guest, kind);
    if (guest.ref !== first.guest!.ref || !found.command) return found;
    return {
      ...found,
      command: {
        ...found.command,
        probe: () => new Promise<boolean>(() => {}),
      },
    };
  };

  const startedAt = Date.now();
  await h.boxes.sweep();
  assert.ok(Date.now() - startedAt < 1_000);
  const firstAfter = (await h.boxes.find(first.id))!;
  const secondAfter = (await h.boxes.find(second.id))!;
  assert.equal(firstAfter.state, "starting");
  assert.equal(isPendingBoot(firstAfter), true);
  assert.equal(secondAfter.state, "ready");
});

test("a ready box's silence persists across a BB Box restart, checks soon after restart, keeps unconfirmed unconfirmed, and clears on answer, stop or release", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);
  const answeredAt = h.clock.now();

  h.clock.set(answeredAt + 120_000);
  h.backend.faults.silent = box.guest!.ref;
  await assert.rejects(h.boxes.run(THREAD, box.id, "true"), /does not answer/);
  await h.clock.settle();

  const unconfirmed = (await h.boxes.find(box.id))!;
  assert.equal(unconfirmed.silence?.confirmed, false);
  assert.equal(unconfirmed.silence?.since, answeredAt + 120_000);
  assert.equal(unconfirmed.silence?.lastAnswered, answeredAt);

  h.restart();
  h.backend.faults.silent = box.guest!.ref;
  const afterRestartUnconfirmed = (await h.boxes.find(box.id))!;
  const reachBeforeResume = h.reach.reach(afterRestartUnconfirmed);
  assert.equal(reachBeforeResume.is, "not-answering");
  assert.equal(reachBeforeResume.is === "not-answering" && reachBeforeResume.confirmed, false);
  assert.doesNotMatch(boxLine(afterRestartUnconfirmed, reachBeforeResume), /does not answer/);

  await h.boxes.resumeUnanswered();
  await h.clock.advance(REACH_DELAYS_MS[0]);
  await h.clock.settle();
  const confirmed = (await h.boxes.find(box.id))!;
  assert.equal(confirmed.silence?.confirmed, true);
  assert.equal(confirmed.silence?.since, answeredAt + 120_000);
  assert.equal(confirmed.silence?.lastAnswered, answeredAt);

  h.clock.set(answeredAt + 35 * 60_000);
  h.restart();
  h.backend.faults.silent = box.guest!.ref;
  const afterRestartConfirmed = (await h.boxes.find(box.id))!;
  const immediateReach = h.reach.reach(afterRestartConfirmed);
  assert.equal(immediateReach.is, "not-answering");
  assert.equal(immediateReach.is === "not-answering" && immediateReach.confirmed, true);
  assert.equal(immediateReach.is === "not-answering" ? immediateReach.since : null, answeredAt + 120_000);
  assert.equal(immediateReach.lastAnswered, answeredAt);
  assert.match(boxLine(afterRestartConfirmed, immediateReach), /does not answer since 2026-10-03 12:02:00 UTC, last answered 2026-10-03 12:00:00 UTC/);
  assert.match(boxDetail(afterRestartConfirmed, undefined, immediateReach), /Reach: does not answer since 2026-10-03 12:02:00 UTC\. Last answered 2026-10-03 12:00:00 UTC\./);

  h.backend.faults.silent = undefined;
  await h.boxes.resumeUnanswered();
  await h.clock.advance(REACH_RESUME_MS);
  await h.clock.settle();
  const clearedByAnswer = (await h.boxes.find(box.id))!;
  assert.equal(clearedByAnswer.silence ?? null, null);
  assert.equal(h.reach.reach(clearedByAnswer).is, "answers");

  h.backend.faults.silent = box.guest!.ref;
  await assert.rejects(h.boxes.run(THREAD, box.id, "true"), /does not answer/);
  await h.clock.advance(REACH_DELAYS_MS[0]);
  await h.clock.settle();
  assert.equal((await h.boxes.find(box.id))?.silence?.confirmed, true);

  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  assert.equal((await h.boxes.find(box.id))?.silence ?? null, null);

  h.backend.faults.silent = undefined;
  await h.boxes.start(THREAD, box.id, undefined, BY_PERSON);
  h.backend.faults.silent = box.guest!.ref;
  await assert.rejects(h.boxes.run(THREAD, box.id, "true"), /does not answer/);
  await h.clock.advance(REACH_DELAYS_MS[0]);
  await h.clock.settle();
  assert.equal((await h.boxes.find(box.id))?.silence?.confirmed, true);

  await h.boxes.release(THREAD, box.id, "done", BY_PERSON);
  assert.equal(await h.boxes.find(box.id), null);
  assert.equal(h.reach.notAnswering(box.id), false);
});

test("a new silence discovered by checkNow schedules its confirming check after 1 minute, then 5 minutes, then 15 minutes", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);
  const startAt = h.clock.now();

  h.backend.faults.silent = box.guest!.ref;
  const first = await h.reach.checkNow(box);
  assert.equal(first.is, "not-answering");
  assert.equal(first.is === "not-answering" && first.confirmed, false);
  assert.equal(first.is === "not-answering" ? first.nextCheckAt : null, startAt + REACH_DELAYS_MS[0]);

  await h.clock.advance(REACH_DELAYS_MS[0]);
  const second = h.reach.reach((await h.boxes.find(box.id))!);
  assert.equal(second.is, "not-answering");
  assert.equal(second.is === "not-answering" && second.confirmed, true);
  assert.equal(second.is === "not-answering" ? second.nextCheckAt : null, startAt + REACH_DELAYS_MS[0] + REACH_DELAYS_MS[1]);

  await h.clock.advance(REACH_DELAYS_MS[1]);
  const third = h.reach.reach((await h.boxes.find(box.id))!);
  assert.equal(third.is, "not-answering");
  assert.equal(third.is === "not-answering" ? third.nextCheckAt : null, startAt + REACH_DELAYS_MS[0] + REACH_DELAYS_MS[1] + REACH_DELAYS_MS[2]);
});

test("an interrupted Stop on an unanswered box never turns the silent guest ready on power alone, while a healthy stopping box still settles ready", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const silent = await makeSilentStart(h);
  writable(h.backend).keepsSession = () => true;
  let cancelDuringStop: AbortController | null = null;
  writable(h.backend).powerOff = async () => {
    cancelDuringStop?.abort(new Error("caller cancelled"));
    throw new Error("VM is locked.");
  };

  cancelDuringStop = new AbortController();
  await assert.rejects(h.boxes.stopResult(THREAD, silent.id, cancelDuringStop.signal, BY_PERSON), /VM is locked/);
  const afterCancel = (await h.boxes.find(silent.id))!;
  assert.equal(afterCancel.state, "starting");
  assert.equal(isUnansweredStart(afterCancel), true);

  await h.boxes.update(afterCancel, () => ({ state: "stopping" }));
  h.log.record({ box: silent.id, thread: THREAD, name: silent.name, kind: "stop-asked", by: BY_PERSON, at: h.clock.now() });
  const leftStopping = (await h.boxes.find(silent.id))!;
  assert.equal(leftStopping.state, "stopping");
  assert.ok(leftStopping.unanswered);

  h.restart();
  h.backend.faults.silent = silent.guest!.ref;
  h.clock.set(h.clock.now() + SETTLE_BACK_AFTER_MS);
  await h.boxes.sweep();
  const afterSweep = (await h.boxes.find(silent.id))!;
  assert.equal(afterSweep.state, "starting");
  assert.equal(isUnansweredStart(afterSweep), true);
  assert.equal(h.reach.notAnswering(silent.id), true);

  const healthy = await readyBox(h);
  await h.boxes.update(healthy, () => ({ state: "stopping" }));
  h.log.record({ box: healthy.id, thread: THREAD, name: healthy.name, kind: "stop-asked", by: BY_PERSON, at: h.clock.now() });
  h.clock.set(h.clock.now() + SETTLE_BACK_AFTER_MS);
  await h.boxes.sweep();
  assert.equal((await h.boxes.find(healthy.id))?.state, "ready");
});

test("a cut-short resize whose guest runs silently reconciles size and retries unreadable GPU claim before closing the resize", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  h.backend.resizeWays = { cores: "restart", memory: "restart", disk: "live", shrinks: true };
  const box = await readyBox(h);
  const fourGiB = { cores: 2, memoryMiB: 4096, diskGiB: 20 };
  const eightGiB = { cores: 2, memoryMiB: 8192, diskGiB: 20 };
  await h.boxes.update(box, (current) => ({
    state: "starting",
    size: { ...fourGiB, gpu: "none" },
    guest: current.guest ? { ...current.guest, size: fourGiB } : null,
    resize: { from: fourGiB, to: eightGiB, at: BASE_TIME, state: "resizing", ms: null, restart: true, error: null },
  }));
  h.log.record({ box: box.id, thread: THREAD, name: box.name, kind: "resize-asked", by: BY_PERSON, at: BASE_TIME });
  h.backend.setSize(box.guest!.ref, eightGiB);
  h.backend.faults.silent = box.guest!.ref;

  h.clock.set(BASE_TIME + SETTLE_BACK_AFTER_MS);
  await h.boxes.sweep();
  const afterSweep = (await h.boxes.find(box.id))!;
  assert.equal(afterSweep.state, "starting");
  assert.equal(isUnansweredStart(afterSweep), true);
  assert.equal(afterSweep.resize?.state, "failed");
  assert.equal(afterSweep.guest?.size?.memoryMiB, 8192);
  assert.equal(afterSweep.size?.memoryMiB, 8192);

  h.backend.faults.silent = undefined;
  await h.clock.advance(BOOT_CHECK_DELAYS_MS[0]!);
  assert.equal((await h.boxes.find(box.id))?.state, "ready");
  const resizedBack = await h.boxes.resize(THREAD, box.id, { memoryGiB: 4 }, { restart: true, who: BY_PERSON });
  assert.equal(resizedBack.changed, true);
  assert.equal(resizedBack.box.guest?.size?.memoryMiB, 4096);

  const gpuBox = await readyBox(h);
  const gpuFrom = { cores: 2, memoryMiB: 4096, diskGiB: 20, gpu: "none" as const };
  const gpuTo = { cores: 2, memoryMiB: 4096, diskGiB: 20, gpu: "shared" as const };
  await h.boxes.update(gpuBox, (current) => ({
    state: "starting",
    size: gpuFrom,
    guest: current.guest ? { ...current.guest, size: fourGiB } : null,
    resize: { from: gpuFrom, to: gpuTo, at: h.clock.now(), state: "resizing", ms: null, restart: true, error: null },
  }));
  h.log.record({ box: gpuBox.id, thread: THREAD, name: gpuBox.name, kind: "resize-asked", by: BY_PERSON, at: h.clock.now() });
  h.backend.faults.silent = gpuBox.guest!.ref;
  let claimReadable = false;
  writable(h.backend).readGpuClaim = async () => {
    if (!claimReadable) throw new Error("claim read failed");
    return { part: "shared", card: "card-0", index: 0, generation: 1 };
  };

  h.clock.set(h.clock.now() + SETTLE_BACK_AFTER_MS);
  await h.boxes.sweep();
  const whileClaimUnreadable = (await h.boxes.find(gpuBox.id))!;
  assert.equal(isUnansweredStart(whileClaimUnreadable), true);
  assert.equal(whileClaimUnreadable.resize?.state, "resizing");

  claimReadable = true;
  await h.boxes.sweep();
  const afterClaimRead = (await h.boxes.find(gpuBox.id))!;
  assert.equal(afterClaimRead.resize?.state, "failed");
  assert.equal(afterClaimRead.guest?.claim?.part, "shared");
});

test("concurrent box_status refresh and settleAnswering log started and schedule reconnect only once", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);
  await h.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: "host_race_once", error: null } }));
  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);

  h.backend.startFault = new Error("API unreachable.");
  h.backend.powerFault = new Error("API unreachable.");
  await assert.rejects(h.boxes.start(THREAD, box.id, undefined, BY_PERSON));
  h.backend.powerFault = null;
  await h.backend.start!(box.guest!);

  const origTransports = h.backend.transports.bind(h.backend);
  let probeCalls = 0;
  let releaseRefreshProbe!: () => void;
  const refreshProbeGate = new Promise<void>((resolve) => {
    releaseRefreshProbe = resolve;
  });
  let releaseSettleProbe!: () => void;
  const settleProbeGate = new Promise<void>((resolve) => {
    releaseSettleProbe = resolve;
  });
  let refreshEntered!: () => void;
  const onRefreshEntered = new Promise<void>((resolve) => {
    refreshEntered = resolve;
  });
  let settleEntered!: () => void;
  const onSettleEntered = new Promise<void>((resolve) => {
    settleEntered = resolve;
  });
  writable(h.backend).transports = async (guest, kind) => {
    const found = await origTransports(guest, kind);
    if (!found.command) return found;
    return {
      ...found,
      command: {
        ...found.command,
        probe: async () => {
          const call = ++probeCalls;
          if (call === 1) {
            refreshEntered();
            await refreshProbeGate;
          } else if (call === 2) {
            settleEntered();
            await settleProbeGate;
          }
          return true;
        },
      },
    };
  };

  const refreshing = h.boxes.refresh(THREAD, box.id);
  await onRefreshEntered;
  const settling = h.boxes.settleAnswering(box.id);
  await onSettleEntered;
  releaseRefreshProbe();
  const refreshed = await refreshing;
  assert.equal(refreshed.state, "ready");
  releaseSettleProbe();
  await settling;
  await h.boxes.idle();

  const startedEvents = h.log.events(box.id).filter((event) => event.kind === "started");
  assert.equal(startedEvents.length, 1);
  assert.deepEqual(h.reconnected, [box.id]);
});

test("a guest started outside BB Box that takes 90 s to boot reads as starting for the first minute and settles within a minute of answering", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);
  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);

  await h.backend.start!(box.guest!);
  h.backend.faults.silent = box.guest!.ref;
  const at0 = await h.boxes.refresh(THREAD, box.id);
  assert.equal(at0.state, "starting");
  assert.equal(isPendingBoot(at0), true);
  assert.doesNotMatch(boxLine(at0), /does not answer/);

  await h.clock.advance(60_000);
  const at60 = (await h.boxes.find(box.id))!;
  assert.equal(isUnansweredStart(at60), true);
  assert.match(boxLine(at60), /running, does not answer/);

  h.clock.set(h.clock.now() + 30_000);
  h.backend.faults.silent = undefined;
  await h.clock.advance(30_000);
  const at120 = (await h.boxes.find(box.id))!;
  assert.equal(at120.state, "ready");
});

test("a ready box silence confirms on the second failed check even when the timer fires early", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  const box = await readyBox(h);

  h.backend.faults.silent = box.guest!.ref;
  await assert.rejects(h.boxes.run(THREAD, box.id, "true"), /does not answer/);
  const first = h.reach.reach(box);
  assert.equal(first.is === "not-answering" && first.confirmed, false);

  h.clock.set(BASE_TIME + REACH_DELAYS_MS[0] - 50);
  await h.reach.checkNow(box);
  const second = h.reach.reach(box);
  assert.equal(second.is, "not-answering");
  assert.equal(second.is === "not-answering" && second.confirmed, true);
});

test("an old failed resize with restart does not hijack cutShortOf for a later start, and delayed resize recovery logs started", async (t) => {
  const h = harness();
  t.after(() => h.dispose());
  h.backend.resizeWays = { cores: "restart", memory: "restart", disk: "live", shrinks: true };
  const box = await readyBox(h);

  const oldResize: ResizeRecord = {
    from: { cores: 2, memoryMiB: 4096, diskGiB: 20 },
    to: { cores: 4, memoryMiB: 8192, diskGiB: 20 },
    at: BASE_TIME - 3_600_000,
    state: "failed",
    ms: 1000,
    restart: true,
    error: "Old failure.",
  };
  await h.boxes.stop(THREAD, box.id, undefined, BY_PERSON);
  await h.boxes.update(box, () => ({ state: "starting", resize: oldResize }));
  h.log.record({ box: box.id, thread: THREAD, name: box.name, kind: "start-asked", by: BY_PERSON, at: BASE_TIME });

  h.clock.set(BASE_TIME + 60_000);
  await h.boxes.sweep();
  assert.equal((await h.boxes.find(box.id))?.state, "starting");

  await h.backend.start!(box.guest!);
  h.clock.set(BASE_TIME + SETTLE_BACK_AFTER_MS);
  await h.boxes.sweep();
  assert.equal((await h.boxes.find(box.id))?.state, "ready");
  assert.equal(h.log.events(box.id).at(-1)?.kind, "started");

  const origPower = h.backend.power.bind(h.backend);
  let powerUnknown = false;
  writable(h.backend).power = async (guest) => (powerUnknown ? "unknown" : origPower(guest));
  writable(h.backend).resize = async () => {
    powerUnknown = true;
    throw new Error("Resize restart timed out while provider dropped.");
  };
  await assert.rejects(h.boxes.resize(THREAD, box.id, { cores: 4 }, { restart: true }), /Resize restart timed out/);
  assert.equal(isFailedStartUnknown((await h.boxes.find(box.id))!), true);

  const startedBefore = h.log.events(box.id).filter((event) => event.kind === "started").length;
  powerUnknown = false;
  await h.clock.advance(REACH_DELAYS_MS[0]!);
  assert.equal((await h.boxes.find(box.id))?.state, "ready");
  assert.equal(h.log.events(box.id).filter((event) => event.kind === "started").length, startedBefore + 1);
});
