import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { scopedStorage } from "../src/backends/index.ts";
import { BackendError, GuestStartExitedError } from "../src/backends/types.ts";
import { DockerError } from "../src/backends/docker/cli.ts";
import { Boxes, SPARES } from "../src/core/boxes.ts";
import type { GeneralConfig } from "../src/core/config.ts";
import {
  SPARE_BACKOFF_LADDER_MS,
  SPARE_BACKOFF_LONG_CAP_MS,
  SPARE_BACKOFF_SHORT_CAP_MS,
  SPARE_BACKOFF_STREAK_MS,
  classifySpareStartFault,
  parseImageSpareBackoff,
  type ImageSpareBackoff,
} from "../src/core/spare-backoff.ts";
import { TransportError } from "../src/transports/types.ts";
import { FakeBackend } from "./fake-backend.ts";
import { MemoryStorage, tempDir } from "./helpers.ts";

const THREAD = "thr_spare_backoff";
const FAILED_KEY = "spares/image-failed/rust/fake/linux";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function makeSpareWorld(options: {
  readonly maxGuests?: number;
  readonly enrolMode?: "succeed" | "fail-network" | "fail-installer" | "manual";
} = {}) {
  let now = Date.UTC(2026, 11, 26, 12, 0, 0);
  const kv = new MemoryStorage();
  const root = tempDir("spare-backoff");
  const backend = new FakeBackend({ root, storage: scopedStorage(kv, "backend/fake/"), maxGuests: options.maxGuests });
  Object.defineProperty(backend, "images", { value: { startsFrom: true, spares: true } });
  const image = { kinds: ["linux"], script: "true\n", projects: ["prj"] };
  const build = { ref: "rust-1", wanted: true, bakedRef: "rust-1" };
  let acquireFault: (() => Error | null) | null = null;
  let tryingSet = new Set<string>();
  const started: (string | undefined)[] = [];
  const logs: string[] = [];
  let general: GeneralConfig = { defaultKind: "linux", perThreadLimit: null, enrol: true, sizes: {}, spares: {} };
  const backends = {
    get: (id: string) => (id === backend.id ? backend : null),
    active: () => [backend],
    kinds: () => backend.kinds().map((kind) => ({ kind, backend })),
  };
  const origAcquire = backend.acquire.bind(backend);
  backend.acquire = async (box, previous, hooks, signal) => {
    started.push(box.from);
    const fault = acquireFault?.();
    if (fault) throw fault;
    return origAcquire(box, previous, hooks, signal);
  };
  let boxes!: Boxes;
  boxes = new Boxes({
    kv,
    backends,
    general: async () => general,
    notify: () => {},
    thread: async () => ({ state: "live" as const, said: "live" }),
    image: (projectId, kind, name) => ((name ?? (projectId === "prj" ? "rust" : null)) === "rust" && kind === "linux" ? { name: "rust", image } : null),
    baked: async (name, _backend, kind) => (name === "rust" && kind === "linux" ? { ref: build.bakedRef, build: `build.${build.bakedRef}` } : null),
    imageSpares: async () => (build.wanted ? [{ name: "rust", backend: backend.id, kind: "linux", ref: build.ref }] : []),
    enrol: async (box) => {
      const mode = options.enrolMode ?? "succeed";
      if (mode === "manual") return;
      if (mode === "succeed") {
        await boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
      } else if (mode === "fail-network") {
        await boxes.update(box, () => ({
          enrol: {
            state: "failed",
            hostId: null,
            error: "BB Box's own request to BB's server failed (ECONNRESET: read ECONNRESET). It failed 5 tries.",
          },
          joinTries: {
            failed: 5,
            next: now + 30 * MINUTE,
            words: "BB Box's own request to BB's server failed (ECONNRESET: read ECONNRESET).",
            problem: "server",
            setup: false,
            machine: null,
            since: now,
          },
        }));
      } else {
        await boxes.update(box, () => ({
          enrol: { state: "failed", hostId: null, error: "Enrolling the box failed: installer exited with 1" },
          joinTries: null,
        }));
      }
    },
    unenrol: async () => {},
    tryingToJoin: (boxId) => tryingSet.has(boxId),
    logError: () => {},
    log: (line) => logs.push(line),
    now: () => now,
  });

  return {
    boxes,
    backend,
    kv,
    build,
    setSpares(spares: Readonly<Record<string, number>>) {
      general = { ...general, spares };
    },
    started,
    logs,
    tryingSet,
    setFault(fn: (() => Error | null) | null) {
      acquireFault = fn;
    },
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
    async backoff(): Promise<ImageSpareBackoff | null> {
      return parseImageSpareBackoff(await kv.get<unknown>(FAILED_KEY));
    },
  };
}

test("start failure classification distinguishes host, build (known code other than 137 or 143) and unknown faults", () => {
  assert.equal(classifySpareStartFault(new BackendError("no_capacity", "No host memory")), "host");
  assert.equal(classifySpareStartFault(new DockerError("Cannot connect to the Docker daemon", true)), "host");
  assert.equal(classifySpareStartFault(new TransportError("unreachable", "The box did not answer")), "host");
  assert.equal(classifySpareStartFault(new GuestStartExitedError("The container stopped as it started (exited, exit code 1).", 1)), "build");
  assert.equal(classifySpareStartFault(new GuestStartExitedError("The container stopped as it started (exited, exit code unknown).", null)), "unknown");
  assert.equal(classifySpareStartFault(new GuestStartExitedError("The container stopped as it started (exited, exit code 137).", 137)), "unknown");
  assert.equal(classifySpareStartFault(new GuestStartExitedError("The container stopped as it started (exited, exit code 143).", 143)), "unknown");
  assert.equal(classifySpareStartFault(new Error("SSH timed out after 30 s")), "unknown");
});

test("acquire refused at once with no_capacity writes no backoff record and retries at next upkeep", async (t) => {
  const world = makeSpareWorld({ maxGuests: 1 });
  t.after(() => world.boxes.dispose());
  const blocker = await world.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux-desktop" });
  await world.boxes.idle();

  await world.boxes.keepSpares();
  assert.equal(await world.backoff(), null);
  assert.equal(world.started.filter((from) => from === "rust-1").length, 0);

  await world.boxes.release(THREAD, blocker.name, "free room");
  await world.boxes.keepSpares();
  await world.boxes.idle();
  assert.equal((await world.boxes.list(SPARES)).length, 1);
  assert.equal(await world.backoff(), null);
});

test("Proxmox-shaped start no_capacity after recording (busy queue, no host memory) and unreachable errors follow the 4 h ladder", async (t) => {
  const hostFaults = [
    () => new BackendError("no_capacity", "Proxmox task queue is busy on node pve1"),
    () => new BackendError("no_capacity", "Not enough host memory on node pve1"),
    () => new DockerError("Cannot connect to the Docker daemon", true),
    () => new TransportError("unreachable", "The box at 192.0.2.20 did not answer on SSH."),
    () => new BackendError("no_capacity", "No free VMID in range"),
  ];
  const world = makeSpareWorld();
  t.after(() => world.boxes.dispose());

  const expectedWaits = [...SPARE_BACKOFF_LADDER_MS, SPARE_BACKOFF_SHORT_CAP_MS];
  for (let i = 0; i < hostFaults.length; i++) {
    world.setFault(hostFaults[i]!);
    await world.boxes.keepSpares();
    await world.boxes.idle();
    await world.boxes.keepSpares();
    const record = await world.backoff();
    assert.ok(record);
    assert.equal(record.stage, "start");
    assert.equal(record.fault, "host");
    assert.equal(record.inARow, i + 1);
    assert.equal(record.until - record.at, expectedWaits[i]);

    const triesBefore = world.started.length;
    world.advance(expectedWaits[i]! - 1);
    await world.boxes.keepSpares();
    assert.equal(world.started.length, triesBefore, "held off until wait ends");

    world.advance(1);
  }
});

test("container main process exit blocks for 24 h at once as build fault, while exit code 137 and SSH timeouts follow the 24 h ladder", async (t) => {
  const buildWorld = makeSpareWorld();
  t.after(() => buildWorld.boxes.dispose());
  buildWorld.setFault(() => new GuestStartExitedError("The container stopped as it started (exited, exit code 1).", 1));
  await buildWorld.boxes.keepSpares();
  await buildWorld.boxes.idle();
  await buildWorld.boxes.keepSpares();
  const buildRecord = await buildWorld.backoff();
  assert.equal(buildRecord?.stage, "start");
  assert.equal(buildRecord?.fault, "build");
  assert.equal(buildRecord!.until - buildRecord!.at, SPARE_BACKOFF_LONG_CAP_MS);
  const [buildCheck] = await buildWorld.boxes.imageSpareChecks();
  assert.match(buildCheck!.detail, /did not start/);
  assert.match(buildCheck!.detail, /The build appears at fault/);
  assert.match(buildCheck!.detail, new RegExp(buildRecord!.boxName));
  assert.doesNotMatch(buildCheck!.fix ?? "", /bb box list --all/);

  const unknownWorld = makeSpareWorld();
  t.after(() => unknownWorld.boxes.dispose());
  const unknownFaults = [
    () => new GuestStartExitedError("The container stopped as it started (exited, exit code unknown).", null),
    () => new GuestStartExitedError("The container stopped as it started (exited, exit code 137).", 137),
    () => new GuestStartExitedError("The container stopped as it started (exited, exit code 143).", 143),
    () => new Error("SSH timed out after 30 s waiting for guest"),
    () => new Error("The container was not ready within 60 s."),
  ];
  const expected = [...SPARE_BACKOFF_LADDER_MS, SPARE_BACKOFF_LONG_CAP_MS];
  for (let i = 0; i < unknownFaults.length; i++) {
    unknownWorld.setFault(unknownFaults[i]!);
    await unknownWorld.boxes.keepSpares();
    await unknownWorld.boxes.idle();
    await unknownWorld.boxes.keepSpares();
    const record = await unknownWorld.backoff();
    assert.equal(record?.stage, "start");
    assert.equal(record?.fault, "unknown");
    assert.equal(record?.inARow, i + 1);
    assert.equal(record!.until - record!.at, expected[i]);
    if (i === 0) {
      const [check] = await unknownWorld.boxes.imageSpareChecks();
      assert.doesNotMatch(check!.detail, /build appears at fault/i);
      assert.match(check!.detail, /did not start/);
    }
    unknownWorld.advance(expected[i]!);
  }
});

test("spare that did not start from the current build uses the 24 h ladder", async (t) => {
  const world = makeSpareWorld();
  t.after(() => world.boxes.dispose());
  world.build.ref = "rust-2";
  world.build.bakedRef = "rust-1";
  await world.boxes.keepSpares();
  await world.boxes.idle();
  const record = await world.backoff();
  assert.equal(record?.stage, "start");
  assert.equal(record?.fault, "unknown");
  assert.equal(record?.inARow, 1);
  assert.equal(record!.until - record!.at, SPARE_BACKOFF_LADDER_MS[0]);
});

test("join failures: network/server uses 4 h ladder, other join failure uses 24 h ladder, doctor never says did not start", async (t) => {
  const netWorld = makeSpareWorld({ enrolMode: "fail-network" });
  t.after(() => netWorld.boxes.dispose());
  for (let i = 0; i < 5; i++) {
    await netWorld.boxes.keepSpares();
    await netWorld.boxes.idle();
    await netWorld.boxes.keepSpares();
    const record = await netWorld.backoff();
    assert.equal(record?.stage, "join");
    assert.equal(record?.fault, "join");
    const want = SPARE_BACKOFF_LADDER_MS[i] ?? SPARE_BACKOFF_SHORT_CAP_MS;
    assert.equal(record!.until - record!.at, want);
    if (i === 0) {
      const [check] = await netWorld.boxes.imageSpareChecks();
      assert.match(check!.detail, /started, then did not join BB/);
      assert.doesNotMatch(check!.detail, /did not start|failed to start|build appears at fault/i);
      assert.match(check!.detail, /ECONNRESET/);
      assert.doesNotMatch(check!.fix ?? "", /bb box list --all/);
    }
    netWorld.advance(want);
  }

  const installerWorld = makeSpareWorld({ enrolMode: "fail-installer" });
  t.after(() => installerWorld.boxes.dispose());
  for (let i = 0; i < 5; i++) {
    await installerWorld.boxes.keepSpares();
    await installerWorld.boxes.idle();
    await installerWorld.boxes.keepSpares();
    const record = await installerWorld.backoff();
    assert.equal(record?.stage, "join");
    assert.equal(record?.fault, "unknown");
    const want = SPARE_BACKOFF_LADDER_MS[i] ?? SPARE_BACKOFF_LONG_CAP_MS;
    assert.equal(record!.until - record!.at, want);
    installerWorld.advance(want);
  }
});

test("ready spare that went or stopped uses after-ready stage and 4 h ladder; hand release or replacement sets no backoff", async (t) => {
  const world = makeSpareWorld();
  t.after(() => world.boxes.dispose());
  await world.boxes.keepSpares();
  await world.boxes.idle();
  const [spare] = await world.boxes.list(SPARES);
  assert.ok(spare);

  await world.boxes.update(spare, () => ({ state: "stopped", error: null, unrequestedStop: { reason: "Host rebooted.", crashed: true, at: world.now(), restart: null } }));
  await world.boxes.keepSpares();
  const stoppedRecord = await world.backoff();
  assert.equal(stoppedRecord?.stage, "after-ready");
  assert.equal(stoppedRecord?.fault, "not-the-build");
  assert.equal(stoppedRecord!.until - stoppedRecord!.at, SPARE_BACKOFF_LADDER_MS[0]);
  const [check] = await world.boxes.imageSpareChecks();
  assert.match(check!.detail, /was ready, then stopped or went/);
  assert.match(check!.detail, /Host rebooted\./);
  assert.doesNotMatch(check!.detail, /did not start|build appears at fault/i);

  world.advance(SPARE_BACKOFF_LADDER_MS[0]!);
  await world.boxes.keepSpares();
  await world.boxes.idle();
  const [second] = await world.boxes.list(SPARES);
  await world.boxes.update(second!, () => ({ state: "gone", error: "The container was deleted outside BB Box." }));
  await world.boxes.keepSpares();
  const goneRecord = await world.backoff();
  assert.equal(goneRecord?.stage, "after-ready");
  assert.equal(goneRecord?.fault, "not-the-build");
  assert.equal(goneRecord?.inARow, 2);
  assert.equal(goneRecord!.until - goneRecord!.at, SPARE_BACKOFF_LADDER_MS[1]);

  world.advance(SPARE_BACKOFF_LADDER_MS[1]!);
  await world.boxes.keepSpares();
  await world.boxes.idle();
  const [third] = await world.boxes.list(SPARES);
  await world.boxes.release(SPARES, third!.name, "person asked");
  await world.boxes.idle();
  assert.equal((await world.backoff())?.inARow, 2, "hand release does not advance backoff");
});

test("streak resets after 24 h past last wait, claim deletes backoff, new ref tries at once, and 0.5.2 records are ignored", async (t) => {
  const world = makeSpareWorld();
  t.after(() => world.boxes.dispose());

  await world.kv.set(FAILED_KEY, { ref: "rust-1", at: world.now() });
  assert.deepEqual(await world.boxes.imageSpareChecks(), [], "0.5.2 record produces no doctor check");
  await world.boxes.keepSpares();
  await world.boxes.idle();
  assert.equal((await world.boxes.list(SPARES)).length, 1, "0.5.2 record is ignored and build is tried at once");

  const [readySpare] = await world.boxes.list(SPARES);
  await world.boxes.release(SPARES, readySpare!.name, "reset");
  await world.boxes.idle();

  world.setFault(() => new BackendError("no_capacity", "No host memory"));
  await world.boxes.keepSpares();
  await world.boxes.idle();
  await world.boxes.keepSpares();
  const first = await world.backoff();
  assert.equal(first?.inARow, 1);

  world.advance(SPARE_BACKOFF_LADDER_MS[0]! + SPARE_BACKOFF_STREAK_MS + 1);
  await world.boxes.keepSpares();
  await world.boxes.idle();
  await world.boxes.keepSpares();
  const resetStreak = await world.backoff();
  assert.equal(resetStreak?.inARow, 1, "failure more than 24 h after last wait resets streak");

  world.setFault(null);
  world.advance(SPARE_BACKOFF_LADDER_MS[0]!);
  await world.boxes.keepSpares();
  await world.boxes.idle();
  assert.ok(await world.backoff(), "record stays until claimed");
  const claimed = await world.boxes.acquire({ threadId: THREAD, projectId: "prj", kind: "linux" });
  assert.equal(claimed.image?.from, "rust-1");
  assert.equal(await world.backoff(), null, "claiming a spare of that build deletes the backoff record");

  world.setFault(() => new GuestStartExitedError("exited", 1));
  await world.boxes.keepSpares();
  await world.boxes.idle();
  await world.boxes.keepSpares();
  assert.equal((await world.backoff())?.fault, "build");
  world.setFault(null);
  world.build.ref = "rust-2";
  world.build.bakedRef = "rust-2";
  await world.boxes.keepSpares();
  await world.boxes.idle();
  assert.equal((await world.boxes.list(SPARES))[0]?.image?.from, "rust-2", "new ref is tried at once");
});

test("keepSpares keeps a spare whose join is in progress (including the failed-to-plan gap) and no claim may take it", async (t) => {
  const world = makeSpareWorld({ enrolMode: "manual" });
  t.after(() => world.boxes.dispose());
  await world.boxes.keepSpares();
  await world.boxes.idle();
  const [spare] = await world.boxes.list(SPARES);
  assert.ok(spare);

  world.tryingSet.add(spare.id);
  await world.boxes.update(spare, () => ({ enrol: { state: "failed", hostId: "host-1", error: "BB Box's own request to BB's server failed (ECONNRESET: read ECONNRESET)." } }));
  await world.boxes.keepSpares();
  assert.equal((await world.boxes.list(SPARES)).length, 1, "not released during the gap while Enrolment.isTrying is true");

  const acquired = await world.boxes.acquire({ threadId: THREAD, projectId: "prj", kind: "linux" });
  assert.notEqual(acquired.id, spare.id, "claim does not take a spare whose join is still in progress");
  await world.boxes.idle();

  world.tryingSet.delete(spare.id);
  await world.boxes.update(spare, () => ({
    enrol: { state: "enrolling", hostId: null, error: null },
    joinTries: { failed: 1, next: world.now() + 30_000, words: "BB Box's own request to BB's server failed (ECONNRESET: read ECONNRESET).", problem: "server", setup: false, machine: null, since: world.now() },
  }));
  await world.boxes.keepSpares();
  assert.equal((await world.boxes.list(SPARES)).length, 1, "not released while waiting between join tries");

  const acquiredWhileWaiting = await world.boxes.acquire({ threadId: "thr_second", projectId: "prj", kind: "linux" });
  assert.notEqual(acquiredWhileWaiting.id, spare.id, "claim does not take a spare waiting between join tries");
  await world.boxes.idle();

  await world.boxes.update(spare, () => ({
    enrol: { state: "failed", hostId: null, error: "BB Box's own request to BB's server failed (ECONNRESET: read ECONNRESET). It failed 5 tries." },
    joinTries: { failed: 5, next: world.now() + 30 * MINUTE, words: "BB Box's own request to BB's server failed (ECONNRESET: read ECONNRESET).", problem: "server", setup: false, machine: null, since: world.now() },
  }));
  await world.boxes.keepSpares();
  assert.equal((await world.boxes.list(SPARES)).length, 0, "released after 5 tries gave up");
  const record = await world.backoff();
  assert.equal(record?.stage, "join");
  assert.equal(record?.fault, "join");
  assert.equal(record?.until, world.now() + SPARE_BACKOFF_LADDER_MS[0]!);
});

test("kind spares without an image keep their present behaviour and write no image-failed record", async (t) => {
  const world = makeSpareWorld();
  t.after(() => world.boxes.dispose());
  world.build.wanted = false;
  world.setSpares({ linux: 1 });
  world.setFault(() => new Error("temporary start error"));
  await world.boxes.keepSpares();
  await world.boxes.idle();
  await world.boxes.keepSpares();
  assert.equal(await world.backoff(), null);
  assert.deepEqual(await world.boxes.imageSpareChecks(), []);
});
