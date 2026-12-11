import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AcquireHooks, BoxIdentity, KindSettings, MachineSize } from "../src/backends/types.ts";
import { MemoryStorage } from "./helpers.ts";
import { FAKE_HETZNER_TOKEN, respond } from "./fake-hetzner.ts";
import { CPX42_MEMORY_MiB, hetznerConfig, hetznerWorld } from "./fake-hetzner-world.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DockerCli } from "../src/backends/docker/cli.ts";
import type { HostRecord } from "../src/backends/hetzner/hosts.ts";
import { fakeDockerHost, type FakeDockerHost } from "./fake-docker.ts";

const GiB = 1024;
const box4: MachineSize = { cores: 2, memoryMiB: 4 * GiB, diskGiB: null };
const box4half: MachineSize = { cores: 2, memoryMiB: 4.5 * GiB, diskGiB: null };
const tooLarge: MachineSize = { cores: 4, memoryMiB: 32 * GiB, diskGiB: null };
const hooks: AcquireHooks = { claim: async () => {}, starting: async () => {}, timing: () => {} };
const signal = () => AbortSignal.timeout(30_000);
const SHARED_CORES = "shared core limit exceeded";
const at = (ms: number) => new Date(ms).toISOString();

let counter = 0;
function identity(size: MachineSize = box4, kind = "linux"): BoxIdentity {
  counter++;
  return { boxId: `bxlim${String(counter).padStart(9, "0")}`, threadId: "thr_abc123", name: `calm-otter-${counter}`, kind, createdAt: 1_790_000_000_000, size: { ...size, gpu: "none" } };
}

function serversAskedFor(api: { calls: readonly { method: string; path: string }[] }): number {
  return api.calls.filter((call) => call.method === "POST" && call.path === "/servers").length;
}

async function serversAskedForWithin(api: { calls: readonly { method: string; path: string }[] }, before: number, ms = 2_000): Promise<number> {
  for (let waited = 0; waited < ms && serversAskedFor(api) === before; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  return serversAskedFor(api);
}

test("after Hetzner refuses a host for the account's limit, every Hetzner kind is refused at once with Hetzner's words and when it is asked again; after 15 minutes the next acquire asks again, and a host made clears the refusal (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend(hetznerConfig({ armServerType: "cax31" }));
  api.accountRefuses = SHARED_CORES;
  const refusedAt = api.now;
  await assert.rejects(hetzner.acquire(identity(), null, hooks, signal()), (error: Error & { code?: string }) => error.code === "no_capacity");
  assert.equal(serversAskedFor(api), 1);
  const kinds = hetzner.kinds().map((kind) => kind.id);
  assert.ok(kinds.includes("linux-arm64"));
  for (const kind of kinds) {
    const offer = await hetzner.capacity(kind, box4, [], signal());
    assert.equal(offer.ok, false, kind);
    assert.equal(offer.largestItHolds, undefined, "waiting can give room, so it is no matter of size");
    assert.equal(offer.message, `Hetzner Cloud cannot take this ${kind} box: Hetzner Cloud refused a new server for the account's limit at ${at(refusedAt)}, saying "${SHARED_CORES}", and is asked for one again after ${at(refusedAt + 15 * 60_000)}.`);
  }
  await assert.rejects(hetzner.acquire(identity(), null, hooks, signal()), /is asked for one again after/);
  assert.equal(serversAskedFor(api), 1, "no server is asked for while the cool-down lasts");
  api.accountRefuses = null;
  api.advanceClock(15 * 60_000);
  assert.equal((await hetzner.capacity("linux", box4, [], signal())).ok, true);
  await hetzner.acquire(identity(), null, hooks, signal());
  assert.equal(serversAskedFor(api), 2, "the next acquire asks Hetzner again");
  const limit = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.limit")!;
  assert.equal(limit.status, "ok");
  assert.equal(limit.detail, "Hetzner Cloud refused no server for the account's limit since it last made one.");
});

test("refusals in a row make the cool-down 15, 30, 60 and then 120 minutes, and it outlasts a reload (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const storage = new MemoryStorage();
  api.accountRefuses = SHARED_CORES;
  for (const minutes of [15, 30, 60, 120, 120]) {
    const reloaded = backend(hetznerConfig(), storage);
    const before = serversAskedFor(api);
    await assert.rejects(reloaded.acquire(identity(), null, hooks, signal()), /the account is at Hetzner's limit/);
    assert.equal(serversAskedFor(api), before + 1);
    const offer = await backend(hetznerConfig(), storage).capacity("linux", box4, [], signal());
    assert.match(offer.message!, new RegExp(`is asked for one again after ${at(api.now + minutes * 60_000)}\\.$`), `${minutes} minutes`);
    api.advanceClock(minutes * 60_000);
  }
});

test("a refusal more than 24 hours after the last one starts the cool-down again at 15 minutes (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend();
  api.accountRefuses = SHARED_CORES;
  for (const minutes of [15, 30, 60, 120]) {
    await assert.rejects(hetzner.acquire(identity(), null, hooks, signal()), /the account is at Hetzner's limit/);
    api.advanceClock(minutes * 60_000);
  }
  api.advanceClock(24 * 3_600_000 - 120 * 60_000);
  await assert.rejects(hetzner.acquire(identity(), null, hooks, signal()), /the account is at Hetzner's limit/);
  assert.match((await hetzner.capacity("linux", box4, [], signal())).message!, new RegExp(`is asked for one again after ${at(api.now + 120 * 60_000)}\\.$`), "within 24 hours it is still in a row");
  api.advanceClock(24 * 3_600_000 + 60_000);
  await assert.rejects(hetzner.acquire(identity(), null, hooks, signal()), /the account is at Hetzner's limit/);
  assert.match((await hetzner.capacity("linux", box4, [], signal())).message!, new RegExp(`is asked for one again after ${at(api.now + 15 * 60_000)}\\.$`));
});

test("a refusal during a cool-down, as from a build already asking, does not lengthen it (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend();
  api.accountRefuses = SHARED_CORES;
  const refusedAt = api.now;
  await assert.rejects(hetzner.acquire(identity(), null, hooks, signal()));
  api.advanceClock(5 * 60_000);
  await hetzner.buildHostImage("there is no host image yet", signal());
  const offer = await hetzner.capacity("linux", box4, [], signal());
  assert.match(offer.message!, new RegExp(`is asked for one again after ${at(refusedAt + 15 * 60_000)}\\.$`));
});

test("during the cool-down a box still goes on a ready host with room, and no host is made ahead (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend();
  const first = await hetzner.acquire(identity(box4half), null, hooks, signal());
  await hetzner.acquire(identity(box4half), null, hooks, signal());
  api.accountRefuses = SHARED_CORES;
  await hetzner.buildHostImage("there is no host image yet", signal());
  const asked = serversAskedFor(api);
  api.accountRefuses = null;
  const third = await hetzner.acquire(identity(box4half), null, hooks, signal());
  assert.equal(third.host, first.host, "the host has room for a third");
  assert.equal(await serversAskedForWithin(api, asked), asked, "a host more than three quarters full makes none ahead while the cool-down lasts");
});

test("the doctor's Account's limit check fails during the cool-down with Hetzner's words and the next try, and is ok after it (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend();
  api.accountRefuses = SHARED_CORES;
  const refusedAt = api.now;
  await assert.rejects(hetzner.acquire(identity(), null, hooks, signal()));
  const report = await hetzner.doctor(signal());
  const limit = report.checks.find((each) => each.id === "hetzner.limit")!;
  assert.equal(limit.status, "fail");
  assert.equal(
    limit.detail,
    `Hetzner Cloud refused a new server for the account's limit at ${at(refusedAt)}, saying "${SHARED_CORES}", and is asked for one again after ${at(refusedAt + 15 * 60_000)}. Until then BB Box makes no new host and builds no host image: a box goes on a host with room, or to another backend.`,
  );
  assert.match(limit.fix!, /ask Hetzner for more on the account's Limits page/);
  assert.equal(report.ok, false);
  api.advanceClock(15 * 60_000);
  const after = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.limit")!;
  assert.equal(after.status, "ok");
  assert.equal(after.detail, `Hetzner Cloud refused a new server for the account's limit at ${at(refusedAt)}, saying "${SHARED_CORES}". The next box that needs a new host asks Hetzner Cloud again.`);
});

test("an acquire for a box larger than a host holds is refused as unsupported before any host is made, even after another acquire made one (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend();
  const making = hetzner.acquire(identity(), null, hooks, signal());
  await assert.rejects(hetzner.acquire(identity(tooLarge), null, hooks, signal()), (error: Error & { code?: string }) => {
    assert.equal(error.code, "unsupported");
    assert.equal(error.message, "Hetzner Cloud cannot take this linux box: the largest box a cpx42 host holds is 8 cores and 13 GiB memory, and this one asks for 4 cores and 32 GiB memory.");
    return true;
  });
  await making;
  assert.equal(serversAskedFor(api), 1);
});

test("when the server type cannot be read, a box that fits on a ready host goes there, and one that needs a new host is refused as no room now, with no host made (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const storage = new MemoryStorage();
  const first = await backend(hetznerConfig(), storage).acquire(identity(), null, hooks, signal());
  api.intercept = (call) => (call.path === "/server_types" ? { respond: respond(503, "Service Unavailable", { error: { code: "unavailable", message: "service unavailable" } }) } : undefined);
  const reloaded = backend(hetznerConfig(), storage);
  assert.equal((await reloaded.capacity("linux", box4, [], signal())).ok, true, "the ready host has room");
  const second = await reloaded.acquire(identity(), null, hooks, signal());
  assert.equal(second.host, first.host);
  const needsAHost: MachineSize = { cores: 2, memoryMiB: 7 * GiB, diskGiB: null };
  const offer = await reloaded.capacity("linux", needsAHost, [], signal());
  assert.equal(offer.ok, false);
  assert.equal(offer.largestItHolds, undefined, "waiting can help, so it is no matter of size");
  assert.match(offer.message!, /^Hetzner Cloud cannot take this linux box: .*BB Box could not read the cpx42 server type from Hetzner Cloud, so it cannot tell whether the box fits on a host: /);
  await assert.rejects(reloaded.acquire(identity(needsAHost), null, hooks, signal()), (error: Error & { code?: string }) => error.code === "no_capacity");
  await reloaded.acquire(identity(box4half), null, hooks, signal());
  assert.equal(await serversAskedForWithin(api, 1), 1, "no host is made, ahead or for a box");
});

test("a resize past what a host holds is refused with the largest that fits (#1572)", async () => {
  const { backend } = hetznerWorld();
  const hetzner = backend();
  const guest = await hetzner.acquire(identity(), null, hooks, signal());
  const plan = await hetzner.planResize(guest, "linux", { cores: 4, memoryMiB: 20 * GiB, diskGiB: null }, [], signal());
  assert.equal(plan.room.ok, false);
  assert.deepEqual(plan.room.largestItHolds, { cores: 8, memoryMiB: 13 * GiB, diskGiB: null });
  assert.equal(plan.room.message, "Hetzner Cloud cannot resize this linux box: the largest box a cpx42 host holds is 8 cores and 13 GiB memory, and this one asks for 4 cores and 20 GiB memory.");
  const fine = await hetzner.planResize(guest, "linux", { cores: 4, memoryMiB: 6 * GiB, diskGiB: null }, [], signal());
  assert.equal(fine.room.largestItHolds, undefined);
});

test("the doctor says whether a host of the server type holds each kind at its default size (#1572)", async () => {
  const { backend } = hetznerWorld();
  const roomy = (await backend().doctor(signal())).checks.find((each) => each.id === "hetzner.sizes")!;
  assert.equal(roomy.status, "ok");
  assert.equal(
    roomy.detail,
    "A cpx42 host holds linux, linux-desktop-cpu and linux-desktop-wayland-cpu boxes at the default sizes. The largest box it holds is 8 cores and 13 GiB memory, so these presets never fit: linux large (8 cores, 16 GiB memory); linux-desktop-cpu medium (8 cores, 16 GiB memory) and large (16 cores, 32 GiB memory); linux-desktop-wayland-cpu medium (8 cores, 16 GiB memory) and large (16 cores, 32 GiB memory).",
  );
  const roomier = (await backend(hetznerConfig({ serverType: "cpx52" })).doctor(signal())).checks.find((each) => each.id === "hetzner.sizes")!;
  assert.doesNotMatch(roomier.detail, /linux large/, "a cpx52 holds a large linux box");
  const mediumByDefault: KindSettings = { enabled: true, defaultSize: { cores: 4, memoryMiB: 8 * GiB, diskGiB: null }, presets: [{ cores: 2, memoryMiB: 4 * GiB, diskGiB: null }, { cores: 4, memoryMiB: 8 * GiB, diskGiB: null }] };
  const report = await backend(hetznerConfig({ serverType: "cpx32" }), new MemoryStorage(), "test", {}, { kind: () => mediumByDefault }).doctor(signal());
  const small = report.checks.find((each) => each.id === "hetzner.sizes")!;
  assert.equal(small.status, "warn");
  assert.match(small.detail, /^A cpx32 host has 4 cores and 8 GB memory, and keeps 3 GiB free\. It cannot hold a linux box at its default size, 4 cores, 8 GiB memory, only at 2 cores, 4 GiB memory\./);
  assert.equal(small.fix, "Choose a larger server type in the backend's settings, or make the kinds' presets smaller in BB Box's settings, under Kinds.");
});

test("the largest box a host holds is known for each kind once the sweep has read the server types, and is none for a kind Hetzner Cloud does not offer (#1572)", async () => {
  const { backend } = hetznerWorld();
  const hetzner = backend(hetznerConfig({ armServerType: "cax31" }));
  assert.equal(hetzner.largestBox("linux"), null, "nothing is read before the first sweep");
  await hetzner.maintain(signal());
  assert.deepEqual(hetzner.largestBox("linux"), { cores: 8, memoryMiB: 13 * GiB, diskGiB: null });
  assert.deepEqual(hetzner.largestBox("linux-arm64"), { cores: 8, memoryMiB: 13 * GiB, diskGiB: null });
  assert.equal(hetzner.largestBox("macos"), null);
});

const until = async (done: () => boolean) => {
  for (let i = 0; i < 2_000 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
};

function heldFirstImageBuild() {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let builds = 0;
  let images = "";
  const prepare = (host: { root: string }) => {
    images = readFileSync(join(host.root, "images.json"), "utf8");
    writeFileSync(join(host.root, "images.json"), "{}");
  };
  const buildImage = async (root: string) => {
    builds++;
    if (builds === 1) await held;
    writeFileSync(join(root, "images.json"), images);
  };
  return { prepare, buildImage, release: () => release(), builds: () => builds };
}

test("a box placed on a host counts against its room until its acquire ends, so a box after it that does not fit beside it gets another host (#1572)", async () => {
  const held = heldFirstImageBuild();
  const { api, dockerHosts, backend } = hetznerWorld({}, held.prepare);
  const hetzner = backend(hetznerConfig({ mostHosts: 3 }), new MemoryStorage(), "test", { buildImage: async (record: HostRecord) => held.buildImage(dockerHosts.get(record.hostId)!.root) });
  try {
    const first = hetzner.acquire(identity(box4), null, hooks, signal());
    await until(() => held.builds() === 1);
    const large = hetzner.acquire(identity({ cores: 8, memoryMiB: 11 * GiB, diskGiB: null }), null, hooks, signal());
    await until(() => held.builds() === 2 || serversAskedFor(api) === 2);
    held.release();
    const [small, big] = await Promise.all([first, large]);
    assert.notEqual(big.host, small.host, "4 GiB and 11 GiB do not fit together on a host that holds 13 GiB");
    assert.equal(serversAskedFor(api), 2);
  } finally {
    held.release();
  }
});

test("a box that joined a host being made counts against its room once it is ready, so the box after it that does not fit beside it gets another host (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hosts = new Map<string, FakeDockerHost>();
  const order: string[] = [];
  let firstRuns = { pending: 0, gate: Promise.resolve() };
  class FirstHostCli extends DockerCli {
    async run(args: readonly string[], options?: Parameters<DockerCli["run"]>[1]) {
      firstRuns.pending++;
      try {
        await firstRuns.gate;
        return await super.run(args, options);
      } finally {
        firstRuns.pending--;
      }
    }
  }
  const reachHost = (record: HostRecord) => {
    if (!hosts.has(record.hostId)) {
      const host = fakeDockerHost({ name: record.serverName, cpus: 8, memoryMiB: CPX42_MEMORY_MiB });
      if (order.length === 1) writeFileSync(join(host.root, "images.json"), "{}");
      hosts.set(record.hostId, host);
      order.push(record.hostId);
    }
    const socket = `unix:///run/bb-box/hetzner/${record.hostId}.sock`;
    return record.hostId === order[0] ? new FirstHostCli(socket, hosts.get(record.hostId)!.binary, async () => {}) : new DockerCli(socket, hosts.get(record.hostId)!.binary, async () => {});
  };
  const images = readFileSync(join(fakeDockerHost().root, "images.json"), "utf8");
  let releaseBuild: () => void = () => {};
  const build = new Promise<void>((resolve) => (releaseBuild = resolve));
  let builds = 0;
  const buildImage = async (record: HostRecord) => {
    builds++;
    await build;
    writeFileSync(join(hosts.get(record.hostId)!.root, "images.json"), images);
  };
  let creating = false;
  let heldSleeps = 0;
  const sleep = async () => {
    while (creating) {
      heldSleeps++;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const hetzner = backend(hetznerConfig({ mostHosts: 3 }), new MemoryStorage(), "test", { reachHost, buildImage, sleep });
  try {
    await hetzner.acquire(identity({ cores: 2, memoryMiB: 8 * GiB, diskGiB: null }), null, hooks, signal());
    creating = true;
    await hetzner.acquire(identity({ cores: 2, memoryMiB: 5 * GiB, diskGiB: null }), null, hooks, signal());
    await until(() => serversAskedFor(api) === 2 && heldSleeps > 0);
    let openFirst: () => void = () => {};
    firstRuns = { pending: 0, gate: new Promise<void>((resolve) => (openFirst = resolve)) };
    const joins = hetzner.acquire(identity(box4), null, hooks, signal());
    await until(() => firstRuns.pending > 0);
    const large = hetzner.acquire(identity({ cores: 8, memoryMiB: 11 * GiB, diskGiB: null }), null, hooks, signal());
    openFirst();
    for (let quiet = 0; quiet < 3; ) {
      await settled();
      quiet = firstRuns.pending === 0 ? quiet + 1 : 0;
    }
    creating = false;
    await until(() => builds > 0 && serversAskedFor(api) === 3);
    releaseBuild();
    const [small, big] = await Promise.all([joins, large]);
    assert.notEqual(big.host, small.host, "4 GiB and 11 GiB do not fit together on a host that holds 13 GiB");
  } finally {
    creating = false;
    releaseBuild();
  }
});

test("a host's wait for its Docker to answer is measured by the clock, so probes that each take 10 s end it near its limit, not after as many probes as the limit holds polls (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const down = fakeDockerHost({ down: true });
  class SlowCli extends DockerCli {
    async run(args: readonly string[], options?: Parameters<DockerCli["run"]>[1]) {
      api.advanceClock(10_000);
      return super.run(args, options);
    }
  }
  const within = 60_000;
  const hetzner = backend(hetznerConfig(), new MemoryStorage(), "test", { reachHost: (record) => new SlowCli(`unix:///run/bb-box/hetzner/${record.hostId}.sock`, down.binary, async () => {}), hostAnswersWithinMs: within, pollMs: 2_000 });
  const started = api.now;
  await assert.rejects(hetzner.acquire(identity(), null, hooks, signal()), /did not answer within 60 s/);
  const took = api.now - started;
  assert.ok(took < 2 * within, `gave up after ${took / 1000} s on the clock`);
});

test("a server made of another type than the one Hetzner refused keeps the refusals in a row, so the next refusal of the refused type cools down for longer (#1572)", async () => {
  const { api, dockerHosts, backend } = hetznerWorld();
  const buildImage = async (record: HostRecord, _cli: unknown, image: string) => {
    const path = join(dockerHosts.get(record.hostId)!.root, "images.json");
    const images = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...images, [image]: images[image.replace(/-arm64$/, "")] }));
  };
  const hetzner = backend(hetznerConfig({ armServerType: "cax31" }), new MemoryStorage(), "test", { buildImage });
  api.accountRefuses = SHARED_CORES;
  await assert.rejects(hetzner.acquire(identity(), null, hooks, signal()), /the account is at Hetzner's limit/);
  api.advanceClock(15 * 60_000);
  api.accountRefuses = null;
  await hetzner.acquire(identity(box4, "linux-arm64"), null, hooks, signal());
  const limit = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.limit")!;
  assert.match(limit.detail, /^Hetzner Cloud refused a new server for the account's limit at /, "an Arm host made says nothing of room for an x86 one");
  api.accountRefuses = SHARED_CORES;
  await assert.rejects(hetzner.acquire(identity(), null, hooks, signal()), /the account is at Hetzner's limit/);
  assert.match((await hetzner.capacity("linux", box4, [], signal())).message!, new RegExp(`is asked for one again after ${at(api.now + 30 * 60_000)}\\.$`));
  api.advanceClock(30 * 60_000);
  api.accountRefuses = null;
  await hetzner.acquire(identity(), null, hooks, signal());
  assert.equal((await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.limit")!.detail, "Hetzner Cloud refused no server for the account's limit since it last made one.");
});

test("the Hosts check says a new host was made less than a minute ago, then 1 minute old, not 1 minutes (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend();
  await hetzner.acquire(identity(), null, hooks, signal());
  api.advanceClock(59_000);
  assert.match((await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.hosts")!.detail, /: ready, made less than a minute ago, 1 box, /);
  api.advanceClock(1_000);
  assert.match((await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.hosts")!.detail, /: ready, 1 minute old, 1 box, /);
});

const PROBES_BEFORE_A_SILENT_HOST_GIVES_UP = 100;

function silentHosts() {
  const world = hetznerWorld({ down: true });
  const hetzner = world.backend(hetznerConfig({ mostHosts: 3 }), new MemoryStorage(), "test", { hostAnswersWithinMs: PROBES_BEFORE_A_SILENT_HOST_GIVES_UP, pollMs: 1 });
  return { ...world, hetzner };
}

test("an acquire queued behind a host being made leaves the queue as soon as its box is released, and the boxes after it keep their place (#1572)", async () => {
  const { api, hetzner } = silentHosts();
  const first = hetzner.acquire(identity(), null, hooks, signal()).then(
    () => "the first host answered",
    () => "the first host wait ended",
  );
  await until(() => serversAskedFor(api) === 1);
  const released = new AbortController();
  const queued = hetzner.acquire(identity(), null, hooks, released.signal);
  const after = hetzner.acquire(identity(), null, hooks, signal()).then(
    () => "placed",
    () => "refused",
  );
  for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setImmediate(resolve));
  released.abort(new Error("Box calm-otter was released."));
  const left = await Promise.race([queued.then(() => "placed", (error: Error) => error.message), first]);
  assert.equal(left, "Box calm-otter was released.", "the released box leaves while the first host is still being made");
  assert.equal(serversAskedFor(api), 1, "the released box asked for no server");
  assert.equal(await Promise.race([after.then(() => "the box after it went first"), first]), "the first host wait ended", "the box queued after it still waits its turn");
  await after;
});

test("the sweep does not wait for a host being made: it deletes a build server no build uses at once, leaves an idle host for a sweep after the placement, and keeps the host being made (#1572)", async () => {
  const { api, hetzner } = silentHosts();
  const raw = await import("../src/backends/hetzner/api.ts");
  await new raw.Hetzner({ token: FAKE_HETZNER_TOKEN, fetch: api.fetch, sleep: async () => {} }).createServer({
    name: "bb-box-hz-test-silent01",
    serverType: "cpx42",
    location: "nbg1",
    imageNameOrSnapshotId: "ubuntu-24.04",
    labels: { "bbbox-install": "test", "bbbox-host": "silent01", "bbbox-role": "host" },
  });
  await hetzner.maintain(signal());
  api.advanceClock(31 * 60_000);
  const leftBuild = api.addServer({ name: "bb-box-hz-test-left0001", serverType: "cpx42", location: "nbg1", ipv4: "192.0.2.40", labels: { "bbbox-install": "test", "bbbox-host": "left0001", "bbbox-role": "image-build" }, createdAtMs: api.now - 11 * 60_000 });
  const first = hetzner.acquire(identity(), null, hooks, signal()).then(
    () => "the host answered",
    () => "the host wait ended",
  );
  await until(() => serversAskedFor(api) === 2);
  const made = [...api.servers.values()].find((server) => server.labels["bbbox-role"] === "host" && server.labels["bbbox-host"] !== "silent01")!;
  const swept = await Promise.race([hetzner.maintain(signal()).then(() => "swept"), first]);
  assert.equal(swept, "swept", "the sweep ended while the host was still being made");
  assert.ok(!api.servers.has(leftBuild.id), "the build server no build uses is deleted");
  assert.ok(api.servers.has(made.id), "the host being made is kept");
  assert.ok([...api.servers.values()].some((server) => server.name === "bb-box-hz-test-silent01"), "the idle host waits for a sweep after the placement");
  assert.equal(await first, "the host wait ended");
  await hetzner.maintain(signal());
  assert.ok(![...api.servers.values()].some((server) => server.name === "bb-box-hz-test-silent01"), "the next sweep deletes the idle host");
});

test("boxes join a host made ahead only while all of them fit a host together, a released one leaves it at once, and until its Docker answers it takes boxes only by joining, and the sweep keeps it (#1572)", async () => {
  const hosts: FakeDockerHost[] = [];
  const prepare = (host: FakeDockerHost) => {
    hosts.push(host);
    if (hosts.length === 2) host.set({ down: true });
  };
  const { api, backend } = hetznerWorld({}, prepare);
  const DOCKER_POLL_MS = 7;
  let openDocker: () => void = () => {};
  const dockerAnswers = new Promise<void>((resolve) => (openDocker = resolve));
  let awaitingDocker = false;
  const sleep = async (ms: number) => {
    if (ms !== DOCKER_POLL_MS) return;
    awaitingDocker = true;
    await dockerAnswers;
  };
  const hetzner = backend(hetznerConfig({ mostHosts: 3, idleMinutes: 5 }), new MemoryStorage(), "test", { sleep, pollMs: DOCKER_POLL_MS, hostAnswersWithinMs: 3_600_000 });
  const sized = (memoryGiB: number): MachineSize => ({ cores: 2, memoryMiB: memoryGiB * GiB, diskGiB: null });
  try {
    for (let i = 0; i < 3; i++) await hetzner.acquire(identity(box4half), null, hooks, signal());
    await until(() => awaitingDocker);
    assert.equal(serversAskedFor(api), 2, "the host made ahead waits for its Docker");
    const ahead = [...api.servers.values()][1]!.name;
    api.advanceClock(6 * 60_000);
    await hetzner.maintain(signal());
    assert.equal(api.servers.size, 2, "the host made ahead is kept while its Docker is awaited");
    const small = hetzner.acquire(identity(sized(4)), null, hooks, signal());
    const released = new AbortController();
    const leaving = hetzner.acquire(identity(sized(4)), null, hooks, released.signal);
    const placedBefore = () => assert.rejects(hetzner.acquire(identity(tooLarge), null, hooks, signal()), /the largest box a cpx42 host holds/);
    await placedBefore();
    released.abort(new Error("Box calm-otter was released."));
    const eventLoopTurns = async (count: number) => {
      for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve));
      return "still waiting";
    };
    assert.equal(await Promise.race([leaving.then(() => "placed", (error: Error) => error.message), eventLoopTurns(10)]), "Box calm-otter was released.", "a released box leaves the host it joined before that host answers");
    const medium = hetzner.acquire(identity(sized(9)), null, hooks, signal());
    hosts[1]!.set({ down: false });
    const large = hetzner.acquire(identity(sized(11)), null, hooks, signal());
    await placedBefore();
    openDocker();
    const [smallGuest, mediumGuest, largeGuest] = await Promise.all([small, medium, large]);
    assert.equal(smallGuest.host, ahead, "the 4 GiB box joined the host made ahead");
    assert.equal(mediumGuest.host, ahead, "the 9 GiB box joined it too, as the released box no longer counts there");
    assert.notEqual(largeGuest.host, ahead, "4, 9 and 11 GiB do not fit together on a host that holds 13 GiB");
  } finally {
    hosts[1]?.set({ down: false });
    openDocker();
  }
});

test("a box looks at the hosts again when a host made ahead answers while it is placed, so it takes room there and is not refused (#1572)", async () => {
  const hosts: FakeDockerHost[] = [];
  const prepare = (host: FakeDockerHost) => {
    hosts.push(host);
    if (hosts.length === 2) host.set({ down: true });
  };
  const { api, backend, dockerHosts, reachHost } = hetznerWorld({}, prepare);
  const DOCKER_POLL_MS = 7;
  let openDocker: () => void = () => {};
  const dockerAnswers = new Promise<void>((resolve) => (openDocker = resolve));
  let awaitingDocker = false;
  const sleep = async (ms: number) => {
    if (ms !== DOCKER_POLL_MS) return;
    awaitingDocker = true;
    await dockerAnswers;
  };
  let heldHostId: string | null = null;
  let roomAsked = false;
  let answerRoom: () => void = () => {};
  const roomAnswered = new Promise<void>((resolve) => (answerRoom = resolve));
  const holdRoomOf = (record: HostRecord) => async () => {
    if (record.hostId !== heldHostId) return;
    roomAsked = true;
    await roomAnswered;
  };
  const heldReach = (record: HostRecord) => new DockerCli(reachHost(record).host, dockerHosts.get(record.hostId)!.binary, holdRoomOf(record));
  const hetzner = backend(hetznerConfig({ mostHosts: 3 }), new MemoryStorage(), "test", { sleep, pollMs: DOCKER_POLL_MS, hostAnswersWithinMs: 3_600_000, reachHost: heldReach });
  const sized = (memoryGiB: number): MachineSize => ({ cores: 2, memoryMiB: memoryGiB * GiB, diskGiB: null });
  try {
    for (let i = 0; i < 3; i++) await hetzner.acquire(identity(box4half), null, hooks, signal());
    await until(() => awaitingDocker);
    const ahead = [...api.servers.values()][1]!.name;
    api.advanceClock(1_000);
    const joining = hetzner.acquire(identity(sized(9)), null, hooks, signal());
    const full = await hetzner.acquire(identity(sized(11)), null, hooks, signal());
    assert.notEqual(full.host, ahead);
    heldHostId = (await hetzner.hostRecords.records()).find((record) => record.serverName === full.host)!.hostId;
    const late = hetzner.acquire(identity(sized(4)), null, hooks, signal());
    await until(() => roomAsked);
    hosts[1]!.set({ down: false });
    openDocker();
    assert.equal((await joining).host, ahead);
    answerRoom();
    assert.equal((await late).host, ahead, "the host made ahead answered while the box was placed, and it has room");
    assert.equal(api.servers.size, 3);
  } finally {
    hosts[1]?.set({ down: false });
    openDocker();
    answerRoom();
  }
});
