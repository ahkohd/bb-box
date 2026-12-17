import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Backends, scopedStorage } from "../src/backends/index.ts";
import type { Backend, BackendContext, BackendDriver, BoxKind } from "../src/backends/types.ts";
import { BoxError, Boxes, SPARES, type BoxRecord } from "../src/core/boxes.ts";
import { factsOnly } from "../src/core/advice.ts";
import type { GeneralConfig } from "../src/core/config.ts";
import { readDraft, type BackendConfig, type ConfigDocument } from "../src/core/document.ts";
import { namedOnlyRefusal, onlyWhenNamedChecks } from "../src/core/only-when-named.ts";
import type { SlotKind } from "../src/core/device-host.ts";
import { DOCKER_KEYS } from "../src/backends/docker/config.ts";
import { addBackend, setBackend } from "../src/plugin/config-edits.ts";
import { desktopsOnDemand } from "../src/plugin/docker-hosts.ts";
import { newBoxProvider } from "../src/plugin/new-box.ts";
import { kindViews } from "../src/plugin/views.ts";
import { FAKE_KINDS, FakeBackend, fakeDriver } from "./fake-backend.ts";
import { MemoryStorage, tempDir } from "./helpers.ts";

const WORK = "proj_work";
const HOME = "proj_home";
const WORK_THREAD = "thr_work";
const HOME_THREAD = "thr_home";
const LOOSE_THREAD = "thr_loose";

const MACOS_KIND: BoxKind = { ...FAKE_KINDS[0]!, id: "macos", label: "macOS" };

function slotKind(id: SlotKind): BoxKind {
  if (id === "macos") return MACOS_KIND;
  return { ...FAKE_KINDS[0]!, id: "ios", label: "iOS", capabilities: { ...FAKE_KINDS[0]!.capabilities, enrol: false } };
}

interface Provider {
  readonly id: string;
  readonly hosts?: readonly string[];
  readonly maxGuests?: number;
  readonly kinds?: readonly BoxKind[];
  readonly projects?: readonly string[];
  readonly onlyWhenNamed?: boolean;
  readonly slots?: { readonly kinds: readonly SlotKind[]; readonly most: number };
}

function world(providers: readonly Provider[], options: { readonly imageSpares?: () => Promise<readonly { readonly name: string; readonly backend: string; readonly kind: string; readonly ref: string }[]> } = {}) {
  const kv = new MemoryStorage();
  const built = providers.map(
    (provider) =>
      new FakeBackend({
        root: tempDir(`named-only-${provider.id.replace(":", "-")}`),
        storage: scopedStorage(kv, `backend/${provider.id}/`),
        id: provider.id,
        ...(provider.hosts ? { hosts: provider.hosts } : {}),
        ...(provider.maxGuests !== undefined ? { maxGuests: provider.maxGuests } : {}),
        ...(provider.kinds ? { kinds: provider.kinds } : {}),
        ...(provider.slots ? { slots: provider.slots } : {}),
      }),
  );
  const projects = new Map(providers.map((provider) => [provider.id, provider.projects ?? []]));
  const namedOnly = new Map(providers.map((provider) => [provider.id, provider.onlyWhenNamed === true]));
  const asBackends = built as unknown as Backend[];
  const state = { general: { perThreadLimit: null, enrol: true, sizes: {}, spares: {} } as GeneralConfig };
  const boxes = new Boxes({
    kv,
    backends: {
      get: (id) => asBackends.find((backend) => backend.id === id) ?? null,
      active: () => asBackends,
      on: () => asBackends,
      kinds: () => asBackends.flatMap((backend) => backend.kinds().map((kind) => ({ kind, backend }))),
      driverLabel: (id) => (id.startsWith("fake") ? "Fake host" : id),
      projects: (id) => projects.get(id) ?? [],
      onlyWhenNamed: (id) => namedOnly.get(id) === true,
    },
    general: async () => state.general,
    ...(options.imageSpares ? { imageSpares: options.imageSpares } : {}),
    image: (_project, _kind, name) => (name === "ci" ? { name: "ci", image: { kinds: ["macos"], script: "true", projects: [WORK] } } : null),
    baked: async (name) => (name === "ci" ? { ref: "ci:v1", build: "b1" } : null),
    notify: () => {},
    thread: async () => ({ state: "live", said: "the test says live" }),
    projectOf: async (threadId) => (threadId === WORK_THREAD ? WORK : threadId === HOME_THREAD ? HOME : null),
    enrol: async (box) => {
      await boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
    },
    unenrol: async () => {},
    reconnect: async () => {},
    logError: () => {},
  });
  return { boxes, state, projects, namedOnly, built, asBackends };
}

async function settled(boxes: Boxes, box: BoxRecord): Promise<BoxRecord> {
  return (await boxes.settled(box)) ?? box;
}

test("unnamed macOS acquire skips onlyWhenNamed backend even when first or kept for the thread's project; named acquire reaches it", async () => {
  const { boxes } = world([
    { id: "fake:pool-1", hosts: ["pool-1"], kinds: [MACOS_KIND], projects: [WORK], onlyWhenNamed: true },
    { id: "fake:shared", hosts: ["mac-1"], kinds: [MACOS_KIND] },
  ]);

  const unnamed = await settled(boxes, await boxes.acquire({ threadId: WORK_THREAD, projectId: WORK, kind: "macos" }));
  assert.equal(unnamed.backend, "fake:shared");

  const named = await settled(boxes, await boxes.acquire({ threadId: WORK_THREAD, projectId: WORK, kind: "macos", on: "fake:pool-1" }));
  assert.equal(named.backend, "fake:pool-1");
});

test("onlyWhenNamed without projects allows named acquires from any project, while projects still refuses other projects", async () => {
  const open = world([
    { id: "fake:pool-1", hosts: ["pool-1"], kinds: [MACOS_KIND], onlyWhenNamed: true },
    { id: "fake:shared", hosts: ["mac-1"], kinds: [MACOS_KIND] },
  ]);
  const fromHome = await settled(open.boxes, await open.boxes.acquire({ threadId: HOME_THREAD, projectId: HOME, kind: "macos", on: "fake:pool-1" }));
  assert.equal(fromHome.backend, "fake:pool-1");
  const fromLoose = await settled(open.boxes, await open.boxes.acquire({ threadId: LOOSE_THREAD, projectId: null, kind: "macos", on: "fake:pool-1" }));
  assert.equal(fromLoose.backend, "fake:pool-1");

  const kept = world([
    { id: "fake:pool-1", hosts: ["pool-1"], kinds: [MACOS_KIND], projects: [WORK], onlyWhenNamed: true },
    { id: "fake:shared", hosts: ["mac-1"], kinds: [MACOS_KIND] },
  ]);
  await assert.rejects(
    kept.boxes.acquire({ threadId: HOME_THREAD, projectId: HOME, kind: "macos", on: "fake:pool-1" }),
    (error: unknown) => error instanceof BoxError && error.code === "unknown_provider" && /kept for certain projects/.test(error.message),
  );
  await assert.rejects(
    kept.boxes.acquire({ threadId: LOOSE_THREAD, projectId: null, kind: "macos", on: "fake:pool-1" }),
    (error: unknown) => error instanceof BoxError && error.code === "unknown_provider" && /kept for certain projects/.test(error.message),
  );
});

test("fallback after another backend is full skips onlyWhenNamed backend", async () => {
  const { boxes } = world([
    { id: "fake:shared", hosts: ["mac-1"], kinds: [MACOS_KIND], maxGuests: 0 },
    { id: "fake:pool-1", hosts: ["pool-1"], kinds: [MACOS_KIND], onlyWhenNamed: true, maxGuests: 2 },
  ]);

  await assert.rejects(
    boxes.acquire({ threadId: WORK_THREAD, projectId: WORK, kind: "macos" }),
    (error: unknown) => error instanceof BoxError && error.code === "no_capacity" && !/pool-1/.test(error.message),
  );

  const named = await settled(boxes, await boxes.acquire({ threadId: WORK_THREAD, projectId: WORK, kind: "macos", on: "fake:pool-1" }));
  assert.equal(named.backend, "fake:pool-1");
});

test("unnamed acquire is refused with unknown_provider and factual agent message when only onlyWhenNamed backends offer the kind", async () => {
  const { boxes } = world([
    { id: "fake:pool-1", hosts: ["pool-1"], kinds: [MACOS_KIND], onlyWhenNamed: true },
  ]);

  await assert.rejects(
    boxes.acquire({ threadId: WORK_THREAD, projectId: WORK, kind: "macos" }),
    (error: unknown) => {
      assert.ok(error instanceof BoxError);
      assert.equal(error.code, "unknown_provider");
      assert.match(error.message, /Fake host on pool-1/);
      assert.match(error.message, /only when named/);
      assert.ok(error.agentMessage);
      assert.equal(factsOnly(error.agentMessage!), error.agentMessage);
      return true;
    },
  );
});

test("shared macOS and iOS slots skip onlyWhenNamed backend unless named", async () => {
  const { boxes } = world([
    { id: "fake:pool-1", hosts: ["pool-1"], kinds: [slotKind("macos")], slots: { kinds: ["macos"], most: 2 }, projects: [WORK], onlyWhenNamed: true },
    { id: "fake:shared", hosts: ["mac-1"], kinds: [slotKind("macos")], slots: { kinds: ["macos"], most: 2 } },
  ]);

  const unnamed = await settled(boxes, await boxes.acquire({ threadId: WORK_THREAD, projectId: WORK, kind: "macos", shared: true }));
  assert.equal(unnamed.backend, "fake:shared");

  const named = await settled(boxes, await boxes.acquire({ threadId: WORK_THREAD, projectId: WORK, kind: "macos", shared: true, on: "fake:pool-1" }));
  assert.equal(named.backend, "fake:pool-1");
});

test("spares are not kept on, claimed from, or left on an onlyWhenNamed backend", async () => {
  const { boxes, state, namedOnly } = world(
    [
      { id: "fake:pool-1", hosts: ["pool-1"], kinds: [MACOS_KIND], onlyWhenNamed: false },
      { id: "fake:shared", hosts: ["mac-1"], kinds: [MACOS_KIND] },
    ],
    {
      imageSpares: async () => [{ name: "ci", backend: "fake:pool-1", kind: "macos", ref: "ci:v1" }],
    },
  );

  const preExisting = await settled(boxes, await boxes.acquire({ threadId: SPARES, projectId: null, kind: "macos", on: "fake:pool-1" }));
  assert.equal(preExisting.backend, "fake:pool-1");

  namedOnly.set("fake:pool-1", true);
  state.general = { ...state.general, spares: { macos: 1 } };

  const claimed = await settled(boxes, await boxes.acquire({ threadId: HOME_THREAD, projectId: HOME, kind: "macos" }));
  assert.equal(claimed.backend, "fake:shared");

  await boxes.keepSpares();
  const spares = await boxes.list(SPARES);
  assert.ok(spares.every((spare) => spare.backend !== "fake:pool-1"), `expected no spares on fake:pool-1, got ${spares.map((s) => s.backend).join(", ")}`);
  assert.ok(spares.some((spare) => spare.backend === "fake:shared" && spare.kind === "macos"));
});

test("warm pool context returns 0 while onlyWhenNamed is true and resumes when turned off", async () => {
  const contexts = new Map<string, BackendContext>();
  const baseDriver = fakeDriver(tempDir("named-only-warm-driver"));
  const driver: BackendDriver<{ address: string }> = {
    ...baseDriver,
    create: (_config, context) => {
      contexts.set(context.id, context);
      return new FakeBackend({ root: tempDir(`named-only-warm-${context.id.replace(":", "-")}`), id: context.id, storage: context.storage, installId: context.installId, warm: context.warm });
    },
  };
  const registry = new Backends({ storage: new MemoryStorage(), installId: "test", logError: () => {}, drivers: [driver] });
  const doc = (onlyWhenNamed: boolean): ConfigDocument => ({
    schema: 1,
    revision: onlyWhenNamed ? 1 : 2,
    backends: [{ id: "fake:pool-1", type: "fake", enabled: true, fields: {}, warm: { linux: 2 }, ...(onlyWhenNamed ? { onlyWhenNamed: true } : {}) }],
    kinds: {},
    general: {},
  });

  await registry.configure(doc(true), {});
  assert.equal(registry.onlyWhenNamed("fake:pool-1"), true);
  assert.equal(contexts.get("fake:pool-1")!.warm("linux"), 0);

  await registry.configure(doc(false), {});
  assert.equal(registry.onlyWhenNamed("fake:pool-1"), false);
  assert.equal(contexts.get("fake:pool-1")!.warm("linux"), 2);
});

test("readDraft and config-edits validate and store onlyWhenNamed", () => {
  const driver = fakeDriver(tempDir("named-only-doc"));
  const valid = readDraft({ schema: 1, revision: 1, backends: [{ id: "fake", type: "fake", enabled: true, fields: {}, onlyWhenNamed: true }], kinds: {}, general: {} }, [driver]);
  assert.equal(valid.problems.length, 0);
  assert.equal(valid.document.backends[0]!.onlyWhenNamed, true);

  const omitted = readDraft({ schema: 1, revision: 1, backends: [{ id: "fake", type: "fake", enabled: true, fields: {}, onlyWhenNamed: false }], kinds: {}, general: {} }, [driver]);
  assert.equal(omitted.problems.length, 0);
  assert.equal(omitted.document.backends[0]!.onlyWhenNamed, undefined);

  const invalid = readDraft({ schema: 1, revision: 1, backends: [{ id: "fake", type: "fake", enabled: true, fields: {}, onlyWhenNamed: "yes" }], kinds: {}, general: {} }, [driver]);
  assert.ok(invalid.problems.some((problem) => problem.path === "backends.fake.onlyWhenNamed"));

  const added = addBackend({ schema: 1, revision: 1, backends: [], kinds: {}, general: {} }, [{ type: "fake", label: "Fake host", kinds: ["linux"], fields: [], hostFields: [] }], "fake", "fake", { onlyWhenNamed: true });
  assert.equal(added.document.backends[0]!.onlyWhenNamed, true);
  assert.ok(added.changes.some((change) => change.path === "backends.fake.onlyWhenNamed" && change.words === "off → on"));

  const cleared = setBackend(added.document, [{ type: "fake", label: "Fake host", kinds: ["linux"], fields: [], hostFields: [] }], "fake", { onlyWhenNamed: false });
  assert.equal(cleared.document.backends[0]!.onlyWhenNamed, undefined);
  assert.ok(cleared.changes.some((change) => change.path === "backends.fake.onlyWhenNamed" && change.words === "on → off"));
});

test("desktopsOnDemand skips onlyWhenNamed backends and newBoxProvider refuses named-only kinds", async () => {
  const doc: ConfigDocument = {
    schema: 1,
    revision: 1,
    backends: [
      { id: "docker:pool-1", type: "docker", enabled: true, onlyWhenNamed: true, fields: { [DOCKER_KEYS.host]: "bb:host-1", [DOCKER_KEYS.desktopImage]: "" } },
      { id: "docker:shared", type: "docker", enabled: true, fields: { [DOCKER_KEYS.host]: "bb:host-2", [DOCKER_KEYS.desktopImage]: "" } },
    ],
    kinds: {},
    general: {},
  };
  const found = desktopsOnDemand(doc);
  assert.deepEqual(found.map((entry) => entry.backend), ["docker:shared"]);

  const { boxes } = world([{ id: "fake:pool-1", hosts: ["pool-1"], kinds: [MACOS_KIND], onlyWhenNamed: true }]);
  const provider = newBoxProvider({ boxes, thread: async () => null, bootstrap: async () => ({ hostId: "h1" }) });
  const verdict = await provider.validate!({ inputs: { kind: "macos" }, key: "k", signal: new AbortController().signal } as never);
  assert.equal(verdict.action, "refuse");
  if (verdict.action === "refuse") {
    assert.match(verdict.message, /^A thread cannot start on a new macOS box:/);
    assert.match(verdict.message, /Start the thread elsewhere/);
    assert.match(verdict.message, /bb box acquire macos --on/);
  }
});

test("kindViews marks onlyWhenNamed offers last and sets onlyWhenNamed on kind only when every offer is onlyWhenNamed", () => {
  const { asBackends } = world([
    { id: "fake:pool-1", hosts: ["pool-1"], kinds: [MACOS_KIND, FAKE_KINDS[1]!], onlyWhenNamed: true },
    { id: "fake:shared", hosts: ["mac-1"], kinds: [MACOS_KIND] },
  ]);
  const offered = asBackends.flatMap((backend) => backend.kinds().map((kind) => ({ kind, backend })));
  const views = kindViews(offered, {}, {}, {}, {}, {}, () => "Fake host", {}, {}, {}, (id) => id === "fake:pool-1");

  const macos = views.find((view) => view.id === "macos")!;
  assert.equal(macos.onlyWhenNamed, undefined);
  assert.deepEqual(macos.offers.map((offer) => offer.backend), ["fake:shared", "fake:pool-1"]);
  assert.equal(macos.offers[1]!.onlyWhenNamed, true);

  const desktop = views.find((view) => view.id === FAKE_KINDS[1]!.id)!;
  assert.equal(desktop.onlyWhenNamed, true);
});

test("onlyWhenNamedChecks reports placement and paused warm counts", () => {
  const checks = onlyWhenNamedChecks([
    { id: "ssh-pool", label: "SSH host pool (ssh-pool)", onlyWhenNamed: true, warm: { macos: 1, linux: 2 }, kinds: ["macos"] },
    { id: "docker", label: "Docker (docker)", onlyWhenNamed: false, warm: { linux: 1 } },
  ]);
  assert.equal(checks.length, 1);
  assert.equal(checks[0]!.id, "only-when-named.ssh-pool");
  assert.match(checks[0]!.detail, /offered only when named/);
  assert.match(checks[0]!.detail, /warm macos count is kept, unused/);
  assert.doesNotMatch(checks[0]!.detail, /linux/);

  const refusal = namedOnlyRefusal("macos", ["Fake host on pool-1"]);
  assert.equal(factsOnly(refusal.agent), refusal.agent);
});

test("spare upkeep skips a kind offered only by onlyWhenNamed backends without recording a shortfall and spareChecks states the fact", async () => {
  const { boxes, state } = world([
    { id: "fake:pool-1", hosts: ["pool-1"], kinds: [MACOS_KIND], onlyWhenNamed: true },
  ]);
  state.general = { ...state.general, spares: { macos: 1 } };

  await boxes.keepSpares();
  assert.equal((await boxes.list(SPARES)).length, 0);

  const checks = await boxes.spareChecks();
  assert.equal(checks.length, 1);
  assert.equal(checks[0]!.id, "spares.macos");
  assert.equal(checks[0]!.status, "ok");
  assert.equal(checks[0]!.fix, null);
  assert.equal(checks[0]!.detail, "No spare macos box is kept because its backend is offered only when named.");
  assert.equal(factsOnly(checks[0]!.detail), checks[0]!.detail);

  const two = world([
    { id: "fake:pool-1", hosts: ["pool-1"], kinds: [MACOS_KIND], onlyWhenNamed: true },
    { id: "fake:pool-2", hosts: ["pool-2"], kinds: [MACOS_KIND], onlyWhenNamed: true },
  ]);
  two.state.general = { ...two.state.general, spares: { macos: 1 } };
  await two.boxes.keepSpares();
  const twoChecks = await two.boxes.spareChecks();
  assert.equal(twoChecks[0]!.status, "ok");
  assert.equal(twoChecks[0]!.fix, null);
  assert.equal(twoChecks[0]!.detail, "No spare macos box is kept because its backends are offered only when named.");
});
