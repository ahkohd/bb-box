import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AcquireHooks, BoxIdentity, KindSettings, MachineSize } from "../src/backends/types.ts";
import { MemoryStorage } from "./helpers.ts";
import { respond } from "./fake-hetzner.ts";
import { hetznerConfig, hetznerWorld } from "./fake-hetzner-world.ts";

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
  assert.match(roomy.detail, /^A cpx42 host holds linux.* boxes at the default sizes?\.$/);
  const mediumByDefault: KindSettings = { enabled: true, defaultSize: { cores: 4, memoryMiB: 8 * GiB, diskGiB: null }, presets: [{ cores: 2, memoryMiB: 4 * GiB, diskGiB: null }, { cores: 4, memoryMiB: 8 * GiB, diskGiB: null }] };
  const report = await backend(hetznerConfig({ serverType: "cpx32" }), new MemoryStorage(), "test", {}, { kind: () => mediumByDefault }).doctor(signal());
  const small = report.checks.find((each) => each.id === "hetzner.sizes")!;
  assert.equal(small.status, "warn");
  assert.match(small.detail, /^A cpx32 host has 4 cores and 8 GB memory, and keeps 3 GiB free\. It cannot hold a linux box at its default size, 4 cores, 8 GiB memory, only at 2 cores, 4 GiB memory\./);
  assert.equal(small.fix, "Choose a larger server type in the backend's settings, or make the kinds' presets smaller in BB Box's settings, under Kinds.");
});
