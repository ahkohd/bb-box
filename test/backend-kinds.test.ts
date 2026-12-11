import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Backends } from "../src/backends/index.ts";
import type { BackendContext, BackendDriver, WithheldKind } from "../src/backends/types.ts";
import { BoxError, Boxes, SPARES, type BoxRecord } from "../src/core/boxes.ts";
import type { GeneralConfig } from "../src/core/config.ts";
import { readDraft, type BackendConfig, type ConfigDocument } from "../src/core/document.ts";
import { kindsSetChecks } from "../src/core/backend-kinds.ts";
import { desktopsOnDemand } from "../src/plugin/docker-hosts.ts";
import { DOCKER_KEYS } from "../src/backends/docker/config.ts";
import { FakeBackend, fakeDriver } from "./fake-backend.ts";
import { MemoryStorage, tempDir } from "./helpers.ts";

const WORK = "proj_work";
const WORK_THREAD = "thr_work";
const MACS_ONLY = ["linux-desktop"];

interface Seen {
  readonly contexts: Map<string, BackendContext>;
  readonly withheldAsked: string[];
}

function kindsDriver(seen: Seen = { contexts: new Map(), withheldAsked: [] }): BackendDriver<{ address: string }> {
  const driver = fakeDriver(tempDir("backend-kinds-driver"));
  return {
    ...driver,
    create: (_config, context) => {
      seen.contexts.set(context.id, context);
      const made = new FakeBackend({ root: tempDir(`backend-kinds-${context.id.replace(":", "-")}`), id: context.id, storage: context.storage, installId: context.installId, warm: context.warm });
      return Object.assign(made, { withheldKinds: async (kind: string): Promise<WithheldKind[]> => (seen.withheldAsked.push(`${context.id} ${kind}`), []) });
    },
  };
}

function documentWith(kept: Partial<BackendConfig>): ConfigDocument {
  return {
    schema: 1,
    revision: 1,
    backends: [
      { id: "fake:work", type: "fake", enabled: true, fields: {}, projects: [WORK], ...kept },
      { id: "fake", type: "fake", enabled: true, fields: {} },
    ],
    kinds: {},
    general: {},
  };
}

async function world(kept: Partial<BackendConfig> = { kinds: MACS_ONLY }) {
  const seen: Seen = { contexts: new Map(), withheldAsked: [] };
  const registry = new Backends({ storage: new MemoryStorage(), installId: "test", logError: () => {}, drivers: [kindsDriver(seen)] });
  await registry.configure(documentWith(kept), {});
  const state = { general: { perThreadLimit: null, enrol: true, sizes: {}, spares: {} } as GeneralConfig };
  const boxes: Boxes = new Boxes({
    kv: new MemoryStorage(),
    backends: registry,
    general: async () => state.general,
    notify: () => {},
    thread: async () => ({ state: "live", said: "the test says live" }),
    projectOf: async (threadId) => (threadId === WORK_THREAD ? WORK : null),
    enrol: async (box) => {
      await boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
    },
    unenrol: async () => {},
    reconnect: async () => {},
    logError: () => {},
  });
  return { registry, boxes, state, seen };
}

async function spares(boxes: Boxes): Promise<BoxRecord[]> {
  await boxes.idle();
  return (await boxes.list(SPARES)).filter((spare) => spare.state !== "gone" && spare.state !== "releasing");
}

test("a backend kept for a project and set to some kinds still takes those kinds first, and the next backend takes the others (#1587)", async () => {
  const { boxes } = await world();

  const linux = await boxes.acquire({ threadId: WORK_THREAD, projectId: WORK, kind: "linux" });
  const desktop = await boxes.acquire({ threadId: WORK_THREAD, projectId: WORK, kind: "linux-desktop" });

  assert.equal(linux.backend, "fake", "the kept backend does not offer linux, so the next one makes it");
  assert.equal(desktop.backend, "fake:work", "a kind it offers still goes to the kept backend first");
  await boxes.idle();
});

test("naming a backend for a kind its kinds field leaves out is refused with what it offers, and a fork of that kind there is refused (#1587)", async () => {
  const { boxes } = await world();

  await assert.rejects(boxes.acquire({ threadId: WORK_THREAD, projectId: WORK, kind: "linux", on: "fake:work" }), (error: unknown) => error instanceof BoxError && error.code === "unknown_provider" && /has no linux; it has: linux-desktop\./.test(error.message));
  await assert.rejects(
    boxes.admitFork({ threadId: WORK_THREAD, backend: "fake:work", backendLabel: "Fake host on work-1", kind: "linux", size: null }),
    (error: unknown) => error instanceof BoxError && error.code === "unknown_kind" && /offers no linux boxes now/.test(error.message),
  );
});

test("no spare of a kind a backend does not offer is made there, and one made before its kinds were set is released (#1587)", async () => {
  const { boxes, state, registry } = await world({});
  state.general = { ...state.general, spares: { linux: 1 } };
  await boxes.keepSpares();
  assert.deepEqual((await spares(boxes)).map((spare) => spare.backend), ["fake:work"], "with every kind offered, the spare goes to the first backend");

  await registry.configure(documentWith({ kinds: MACS_ONLY }), {});
  await boxes.keepSpares();

  assert.deepEqual((await spares(boxes)).map((spare) => spare.backend), ["fake"], "the spare on the kept backend goes, and the next backend keeps it");
  await boxes.idle();
});

test("a backend's context says a kind its kinds field leaves out is off, and a backend is not asked why it withholds a kind it does not offer (#1587)", async () => {
  const { registry, seen } = await world();
  const kept = seen.contexts.get("fake:work")!;

  assert.deepEqual([kept.kind("linux").enabled, kept.kind("linux-desktop").enabled, seen.contexts.get("fake")!.kind("linux").enabled], [false, true, true]);
  await registry.withheld("linux");
  await registry.withheld("linux-desktop");
  assert.deepEqual(seen.withheldAsked, ["fake linux", "fake:work linux-desktop", "fake linux-desktop"]);
});

test("a box of a kind its backend no longer offers still grows there, as the kinds field governs only new boxes (#1587)", async () => {
  const { boxes, registry } = await world({});
  const box = await boxes.acquire({ threadId: WORK_THREAD, projectId: WORK, kind: "linux" });
  assert.equal(box.backend, "fake:work");
  await boxes.idle();

  await registry.configure(documentWith({ kinds: MACS_ONLY }), {});
  const kept = registry.get("fake:work") as FakeBackend;
  kept.resizeWays = { cores: "live", memory: "live", disk: "live", shrinks: true };
  const guest = (await boxes.find(box.id))!.guest!;
  const before = guest.size!.diskGiB!;
  await boxes.resize(WORK_THREAD, box.id, { diskGiB: before + 10 });

  assert.deepEqual(kept.resized.map((each) => [each.ref, each.to.diskGiB]), [[guest.ref, before + 10]]);
  await boxes.idle();
});

test("a backend keeps no warm box of a kind it does not offer, and keeps its count for when it offers it again (#1587)", async () => {
  const { registry } = await world({ kinds: MACS_ONLY, warm: { linux: 1, "linux-desktop": 2 } });
  const kept = registry.get("fake:work") as FakeBackend;

  await kept.maintain();

  assert.deepEqual([...kept.warmGuests], [["linux-desktop", 2]]);
  assert.deepEqual(kindsSetChecks([{ id: "fake:work", label: "Fake host (fake:work)", kinds: MACS_ONLY, warm: { linux: 1, "linux-desktop": 2 } }]), [
    {
      id: "kinds.fake:work",
      name: "Kinds of Fake host (fake:work)",
      status: "ok",
      detail: "fake:work offers linux-desktop (set in its kinds field). Other kinds come from the next backend that offers them. Its warm linux count is kept, unused, while it does not offer that kind.",
      fix: null,
    },
  ]);
});

test("a backend's kinds must be kinds its type can make, and an empty list offers every kind (#1587)", () => {
  const drivers = [kindsDriver()];
  const read = (kinds: unknown) => readDraft({ ...documentWith({}), backends: [{ id: "fake", type: "fake", enabled: true, fields: {}, kinds }] }, drivers);

  assert.deepEqual(read(["linux-desktop", " linux-desktop "]).document.backends[0]!.kinds, ["linux-desktop"]);
  assert.equal(read([]).document.backends[0]!.kinds, undefined);
  assert.deepEqual(
    read(["macos"]).problems.map((problem) => [problem.path, problem.message]),
    [["backends.fake.kinds", "Fake host cannot offer macos boxes. Fake host can offer linux, linux-desktop."]],
  );
  const unknown = read(["made-up"]).problems;
  assert.equal(unknown[0]?.message, 'There is no kind "made-up". Fake host can offer linux, linux-desktop.');
  assert.match(unknown[0]?.unnamed?.message ?? "", /^One of the kinds given is not a kind\. Fake host can offer linux, linux-desktop\./);
  assert.equal(read("linux").problems[0]?.message, "kinds is a list of kind IDs, or empty for every kind the backend can offer.");
  const lending = readDraft({ ...documentWith({}), backends: [{ id: "fake", type: "fake", enabled: true, fields: {}, kinds: ["linux-desktop", "ios"] }] }, [{ ...kindsDriver(), sharedKinds: ["ios"] }]);
  assert.deepEqual([lending.problems, lending.document.backends[0]!.kinds], [[], ["linux-desktop", "ios"]], "a kind the type lends on shared hosts, as Namespace lends ios, can be listed");
});

test("a desktop is not built on demand on a Docker machine whose kinds field leaves it out (#1587)", () => {
  const machine = (kinds?: string[]): ConfigDocument => ({
    schema: 1,
    revision: 1,
    backends: [{ id: "docker", type: "docker", enabled: true, fields: { host: "bb:host-1", [DOCKER_KEYS.desktopImage]: "" }, ...(kinds ? { kinds } : {}) }],
    kinds: {},
    general: {},
  });

  assert.deepEqual(desktopsOnDemand(machine()).map((one) => one.kind), ["linux-desktop-cpu"]);
  assert.deepEqual(desktopsOnDemand(machine(["linux"])), []);
});
