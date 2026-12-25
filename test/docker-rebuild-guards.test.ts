import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DockerBackend } from "../src/backends/docker/backend.ts";
import { homeVolumeName, parkedName } from "../src/backends/docker/box-container.ts";
import type { AcquireHooks, BoxIdentity, Guest, ReleaseHooks } from "../src/backends/types.ts";
import { identity, type BoxRecord } from "../src/core/boxes.ts";
import { BY_COMMAND } from "../src/core/box-log.ts";
import { dockerConfig, fakeDockerHost, type FakeDockerHost } from "./fake-docker.ts";
import { tempDir, testContext } from "./helpers.ts";
import { COMMAND, THREAD, readyBox, rejection, standing, world, type World } from "./snapshot-world.ts";

const BOX: BoxIdentity = {
  boxId: "bx000000000001", threadId: "thr_123", name: "calm-otter", kind: "linux", createdAt: 1,
  size: { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "none" },
};
const hooks: AcquireHooks = { claim: async () => {}, starting: async () => {}, timing: () => {} };
const release: ReleaseHooks = { resetting: async () => {}, timing: () => {} };
const signal = () => AbortSignal.timeout(30_000);
const ON = { "home-volume": true };
const ATTEMPT = "00000000-0000-4000-8000-000000000001";

function backendOn(fake: FakeDockerHost, binary = fake.binary) {
  return new DockerBackend(dockerConfig(ON), testContext(), { binary, readyTimeoutMs: 2_000 });
}

function worldOn(fake: FakeDockerHost, fields: Record<string, boolean> = ON, binary = fake.binary): World {
  return world({ markersOn: false, backend: (storage) => new DockerBackend(dockerConfig(fields), testContext(storage, "test", { id: "fake" }), { binary, readyTimeoutMs: 2_000 }) as never });
}

function docker(fake: FakeDockerHost, ...args: string[]): void {
  execFileSync(fake.binary, args);
}

function volumeNames(fake: FakeDockerHost): string[] {
  return Object.keys(JSON.parse(readFileSync(join(fake.root, "volumes.json"), "utf8")) as Record<string, unknown>).sort();
}

function writeOwnFile(fake: FakeDockerHost, ref: string, text: string): void {
  writeFileSync(join(fake.root, "containers", ref, "etc", "mine"), text);
}

function ownFile(fake: FakeDockerHost, ref: string): string {
  return readFileSync(join(fake.root, "containers", ref, "etc", "mine"), "utf8");
}

function makeContainer(fake: FakeDockerHost, name: string, boxId: string, extra: readonly string[] = []): string {
  docker(fake, "container", "create", "--name", name, "--label", "bbbox.backend=docker", "--label", "bbbox.install=test", "--label", `bbbox.box=${boxId}`, "--cpus", "2", "--memory", "4096m", "--network", "bbbox", ...extra, "bbbox/linux:1");
  writeOwnFile(fake, name, "someone else's work");
  return fake.inspect(name).Id;
}

function replaceContainer(fake: FakeDockerHost, name: string, boxId: string, extra: readonly string[] = []): string {
  docker(fake, "container", "rm", "--force", name);
  return makeContainer(fake, name, boxId, extra);
}

function containersById(fake: FakeDockerHost): Record<string, string> {
  return Object.fromEntries(fake.containers().map((name) => [name, fake.inspect(name).Id]));
}

async function stoppedBox(fake: FakeDockerHost) {
  const backend = backendOn(fake);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  await backend.stop(guest, signal());
  writeOwnFile(fake, guest.ref, "original work");
  return { backend, guest, ref: guest.ref, parked: parkedName(guest.ref), original: fake.inspect(guest.ref).Id };
}

async function stagedRebuild(fake: FakeDockerHost) {
  const box = await stoppedBox(fake);
  const rebuilt = await box.backend.rebuild(box.guest, { ...BOX, attempt: ATTEMPT }, signal());
  writeOwnFile(fake, box.ref, "replacement work");
  return { ...box, staged: rebuilt.guest, replacement: fake.inspect(box.ref).Id };
}

function gate(t: TestContext, fake: FakeDockerHost) {
  const dir = tempDir("docker-gate");
  const binary = join(dir, "docker");
  const armed = join(dir, "armed.json");
  const taken = join(dir, "taken");
  const reached = join(dir, "reached");
  const opened = join(dir, "opened");
  writeFileSync(binary, `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
const forward = () => spawnSync(${JSON.stringify(fake.binary)}, args, { stdio: "inherit" }).status ?? 1;
const trigger = fs.existsSync(${JSON.stringify(armed)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(armed)}, "utf8")) : null;
let holds = !!trigger && new RegExp(trigger.call).test(args.join(" "));
if (holds) try { fs.mkdirSync(${JSON.stringify(taken)}); } catch { holds = false; }
const hold = async () => {
  fs.writeFileSync(${JSON.stringify(reached)}, "");
  while (!fs.existsSync(${JSON.stringify(opened)})) await new Promise((resolve) => setTimeout(resolve, 10));
};
(async () => {
  if (holds && trigger.when === "before") await hold();
  const status = forward();
  if (holds && trigger.when === "after") await hold();
  process.exitCode = status;
})();
`, { mode: 0o755 });
  const open = () => writeFileSync(opened, "");
  t.after(open);
  return {
    binary,
    arm(when: "before" | "after", call: string) {
      writeFileSync(armed, JSON.stringify({ when, call }));
    },
    async reached(work: Promise<unknown>) {
      let settled = false;
      void work.then(() => (settled = true), () => (settled = true));
      while (!existsSync(reached)) {
        if (settled) assert.fail(`the work ended before it reached the held docker call: ${await work.then(() => "it succeeded", String)}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    open,
  };
}

test("a rebuild leaves alone a container, or a parked one, that is not the one recorded for the box", async () => {
  for (const where of ["at the box's name", "parked"] as const) {
    const fake = fakeDockerHost();
    const { backend, guest, ref, parked } = await stoppedBox(fake);
    replaceContainer(fake, ref, BOX.boxId, ["--volume", `${homeVolumeName(BOX.boxId)}:/home/box`]);
    if (where === "parked") docker(fake, "container", "rename", ref, parked);
    const before = containersById(fake);

    await assert.rejects(backend.rebuild(guest, BOX, signal()), /no longer exists/, where);

    assert.deepEqual(containersById(fake), before, where);
  }
});

test("a rebuild that finds another container at the box's name, where it put its replacement, keeps both that one and the original", async (t) => {
  for (const when of ["before", "after"] as const) {
    const fake = fakeDockerHost();
    const held = gate(t, fake);
    const { guest, ref, parked, original } = await stoppedBox(fake);
    const backend = backendOn(fake, held.binary);
    held.arm(when, `^container create .*--name ${ref} `);
    const rebuilding = backend.rebuild(guest, { ...BOX, attempt: ATTEMPT }, signal());
    const refused = assert.rejects(rebuilding);
    await held.reached(rebuilding);
    const other = when === "before" ? makeContainer(fake, ref, BOX.boxId) : replaceContainer(fake, ref, BOX.boxId);
    held.open();

    await refused;

    assert.deepEqual(containersById(fake), { [ref]: other, [parked]: original }, when);
    assert.equal(ownFile(fake, parked), "original work", when);
  }
});

test("keeping a replacement keeps the original when the replacement is gone or is another container", async () => {
  for (const became of ["gone", "another container"] as const) {
    const fake = fakeDockerHost();
    const { backend, staged, ref, parked } = await stagedRebuild(fake);
    if (became === "gone") docker(fake, "container", "rm", "--force", ref);
    else replaceContainer(fake, ref, BOX.boxId);
    const before = containersById(fake);

    await assert.rejects(backend.endRebuild(staged, BOX, "keep", signal()), /no longer exists/, became);

    assert.deepEqual(containersById(fake), before, became);
    assert.equal(ownFile(fake, parked), "original work", became);
  }
});

test("keeping a replacement leaves a parked container that is not the original", async () => {
  const fake = fakeDockerHost();
  const { backend, staged, parked } = await stagedRebuild(fake);
  replaceContainer(fake, parked, BOX.boxId);
  const before = containersById(fake);

  await assert.rejects(backend.endRebuild(staged, BOX, "keep", signal()), /changed during its rebuild/);

  assert.deepEqual(containersById(fake), before);
});

test("undoing a rebuild removes nothing when the name has another container or the original is gone", async () => {
  const fake = fakeDockerHost();
  const another = await stagedRebuild(fake);
  replaceContainer(fake, another.ref, BOX.boxId);
  const withAnother = containersById(fake);
  await assert.rejects(another.backend.endRebuild(another.staged, BOX, "undo", signal()), /does not match/);
  assert.deepEqual(containersById(fake), withAnother);

  for (const parkedNow of ["nothing", "another container"] as const) {
    const lost = fakeDockerHost();
    const { backend, staged, parked } = await stagedRebuild(lost);
    if (parkedNow === "nothing") docker(lost, "container", "rm", "--force", parked);
    else replaceContainer(lost, parked, BOX.boxId);
    const before = containersById(lost);

    await assert.rejects(backend.endRebuild(staged, BOX, "undo", signal()), /original container is gone/, parkedNow);

    assert.deepEqual(containersById(lost), before, parkedNow);
  }
});

test("undoing a rebuild a second time, when the original already has its name back, gives the original again", async () => {
  const fake = fakeDockerHost();
  const { backend, staged, ref, original } = await stagedRebuild(fake);
  await backend.endRebuild(staged, BOX, "undo", signal());

  const again = await backend.endRebuild(staged, BOX, "undo", signal());

  assert.equal(again.data?.containerId, original);
  assert.deepEqual(containersById(fake), { [ref]: original });
  assert.equal(ownFile(fake, ref), "original work");
});

test("recovering a rebuild cut short keeps the replacement when the original is gone, and puts back no other parked container", async () => {
  for (const [replacementLeft, parkedNow] of [[true, "nothing"], [true, "another container"], [false, "another container"]] as const) {
    const about = `replacement ${replacementLeft ? "there" : "gone"}, ${parkedNow} parked`;
    const fake = fakeDockerHost();
    const { guest, ref, parked } = await stagedRebuild(fake);
    if (parkedNow === "nothing") docker(fake, "container", "rm", "--force", parked);
    else replaceContainer(fake, parked, BOX.boxId);
    if (!replacementLeft) docker(fake, "container", "rm", "--force", ref);
    const before = containersById(fake);

    const recovered = await backendOn(fake).recoverRebuild(guest, { ...BOX, attempt: ATTEMPT }, signal());

    assert.equal(recovered?.is, replacementLeft ? "replacement" : undefined, about);
    assert.deepEqual(containersById(fake), before, about);
  }
});

test("a power reading and a start leave a parked container that is not the recorded one where it is", async () => {
  const fake = fakeDockerHost();
  const { guest, ref, parked } = await stoppedBox(fake);
  docker(fake, "container", "rm", "--force", ref);
  const other = makeContainer(fake, parked, BOX.boxId);

  assert.equal(await backendOn(fake).power(guest, signal()), null);
  await assert.rejects(backendOn(fake).start(guest, signal()), /no longer exists/);

  assert.deepEqual(containersById(fake), { [parked]: other });
  assert.equal(fake.inspect(parked).State.Status, "created");
});

test("a start refuses a container that may not be the box's, and a power reading does not take another rebuild's for it", async () => {
  const home = ["--volume", `${homeVolumeName(BOX.boxId)}:/home/box`];
  const fromRebuild = [...home, "--label", "bbbox.rebuild-attempt=someone-elses"];
  const cases = [
    { about: "made again outside BB Box", extra: home, recorded: true, parkedToo: false, power: "stopped" },
    { about: "another rebuild's", extra: fromRebuild, recorded: true, parkedToo: false, power: "unknown" },
    { about: "an unrecorded replacement beside the original", extra: fromRebuild, recorded: false, parkedToo: true, power: "unknown" },
  ] as const;
  for (const { about, extra, recorded, parkedToo, power } of cases) {
    const fake = fakeDockerHost();
    const { backend, guest, ref, parked } = await stoppedBox(fake);
    if (parkedToo) docker(fake, "container", "rename", ref, parked);
    else docker(fake, "container", "rm", "--force", ref);
    makeContainer(fake, ref, BOX.boxId, extra);
    const asked: Guest = recorded ? guest : { ...guest, data: { box: BOX.boxId, home: "volume" } };
    const before = containersById(fake);

    assert.equal(await backend.power(asked, signal()), power, about);
    await assert.rejects(backend.start(asked, signal()), /no longer exists/, about);

    assert.deepEqual(containersById(fake), before, about);
    assert.equal(fake.inspect(ref).State.Status, "created", about);
  }
});

test("keeping a replacement removes the original container and keeps a volume its image made with no name", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const ref = `bbbox-${BOX.boxId}`;
  const home = homeVolumeName(BOX.boxId);
  docker(fake, "network", "create", "bbbox");
  docker(fake, "volume", "create", "--label", "bbbox.install=test", "--label", `bbbox.box=${BOX.boxId}`, "--label", "bbbox.home=true", home);
  makeContainer(fake, ref, BOX.boxId, ["--volume", `${home}:/home/box`, "--volume", "/srv/data"]);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  const unnamed = fake.inspect(ref).HostConfig.Mounts!.find((mount) => mount.Target === "/srv/data")!.Name!;
  await backend.stop(guest, signal());
  const rebuilt = await backend.rebuild(guest, BOX, signal());

  await backend.endRebuild(rebuilt.guest, BOX, "keep", signal());

  assert.deepEqual(fake.containers(), [ref]);
  assert.ok(volumeNames(fake).includes(unnamed), volumeNames(fake).join(" "));
});

test("a volume of the home's name that is another box's, or no home, is never mounted by a rebuild or deleted by a release", async () => {
  const mislabelled = [
    ["--label", "bbbox.box=bx000000000009", "--label", "bbbox.home=true"],
    ["--label", `bbbox.box=${BOX.boxId}`],
  ];
  for (const labels of mislabelled) {
    const about = labels.join(" ");
    const fake = fakeDockerHost();
    const { backend, guest, ref } = await stoppedBox(fake);
    const home = homeVolumeName(BOX.boxId);
    docker(fake, "container", "rm", "--force", ref);
    docker(fake, "volume", "rm", home);
    docker(fake, "volume", "create", "--label", "bbbox.install=test", ...labels, home);
    await assert.rejects(backend.acquire(BOX, null, hooks, signal()), /not labelled as box/, about);
    const id = makeContainer(fake, ref, BOX.boxId, ["--volume", `${home}:/home/box`]);
    const recorded: Guest = { ...guest, data: { ...guest.data, containerId: id } };

    await assert.rejects(backend.rebuild(recorded, BOX, signal()), /not labelled as its home/, about);
    assert.deepEqual(containersById(fake), { [ref]: id }, about);
    await backend.release(recorded, release, signal());

    assert.deepEqual(volumeNames(fake).filter((name) => name === home), [home], about);
  }
});

test("a restore that releases the old guest keeps a home volume made for the box and not yet mounted", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake, {});
  const box = await readyBox(state);
  const home = homeVolumeName(box.id);
  docker(fake, "volume", "create", "--label", "bbbox.install=test", "--label", `bbbox.box=${box.id}`, "--label", "bbbox.home=true", home);
  const target = (await state.snapshots.take(COMMAND, box, standing(box), { name: "A" })).snapshot!;

  await state.snapshots.restore(COMMAND, box, standing(box), target.id);

  assert.notEqual((await state.boxes.get(THREAD, box.id)).guest!.ref, box.guest!.ref);
  assert.equal(fake.containers().includes(box.guest!.ref), false);
  assert.ok(volumeNames(fake).includes(home), volumeNames(fake).join(" "));
});

test("no snapshot is taken of a box whose home is a folder shared into it", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  fake.set({ snapshotMounts: [{ Type: "bind", Destination: "/home/box", RW: true }] });

  const refused = await rejection(state.snapshots.take(COMMAND, box, standing(box), { name: "A" }));

  assert.match(refused.message, /shared storage at \/home\/box/);
});

test("while a rebuild makes its new container, nothing else on the same backend changes or removes either container", async (t) => {
  const fake = fakeDockerHost();
  const held = gate(t, fake);
  const { guest, ref, parked, original } = await stoppedBox(fake);
  const backend = backendOn(fake, held.binary);
  held.arm("before", `^container create .*--name ${ref} `);
  const rebuilding = backend.rebuild(guest, { ...BOX, attempt: ATTEMPT }, signal());
  await held.reached(rebuilding);
  const stale: Guest = { ...guest, data: { ...guest.data, rebuildFrom: original, rebuildTo: "an earlier replacement" } };

  await assert.rejects(backend.rebuild(guest, BOX, signal()), /already has a rebuild in progress/);
  await assert.rejects(backend.recoverRebuild(guest, BOX, signal()), /container change in progress/);
  await assert.rejects(backend.endRebuild(stale, BOX, "undo", signal()), /another container change in progress/);
  await assert.rejects(backend.release(guest, release, signal()), /is changing and cannot be released/);
  await assert.rejects(backend.start(guest, signal()));
  assert.equal(await backend.power(guest, signal()), "unknown");
  assert.deepEqual(containersById(fake), { [parked]: original });
  assert.equal(volumeNames(fake).includes(homeVolumeName(BOX.boxId)), true);

  held.open();
  const rebuilt = await rebuilding;
  await backend.endRebuild(rebuilt.guest, BOX, "keep", signal());
  assert.deepEqual(fake.containers(), [ref]);
});

test("a start while a rebuild is about to park the original does not start it", async (t) => {
  const fake = fakeDockerHost();
  const held = gate(t, fake);
  const { guest, ref } = await stoppedBox(fake);
  const backend = backendOn(fake, held.binary);
  held.arm("before", "^container rename ");
  const rebuilding = backend.rebuild(guest, BOX, signal());
  await held.reached(rebuilding);

  await assert.rejects(backend.start(guest, signal()), /is changing/);

  assert.equal(fake.inspect(ref).State.Status, "exited");
  held.open();
  await rebuilding;
});

test("a rebuild's containers are not listed as guests while they are unchecked", async () => {
  const fake = fakeDockerHost();
  await stagedRebuild(fake);
  assert.deepEqual((await backendOn(fake).held(signal())).map((each) => each.ref), [], "a replacement beside its original, after a restart");

  const lost = fakeDockerHost();
  const box = await stoppedBox(lost);
  docker(lost, "container", "rm", "--force", box.ref);
  await box.backend.rebuild(box.guest, BOX, signal());
  assert.deepEqual((await box.backend.held(signal())).map((each) => each.ref), [], "a replacement with no original, while its rebuild runs");
  assert.deepEqual(lost.containers(), [box.ref]);
});

async function rebuildHeldAtItsStart(t: TestContext) {
  const fake = fakeDockerHost();
  const held = gate(t, fake);
  const state = worldOn(fake, ON, held.binary);
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const original = fake.inspect(ref).Id;
  writeOwnFile(fake, ref, "original work");
  held.arm("before", "^container start ");
  const rebuilding = state.boxes.rebuild(THREAD, box.id, BY_COMMAND);
  await held.reached(rebuilding);
  return { fake, held, state, box, ref, parked: parkedName(ref), original, rebuilding };
}

function startsOf(fake: FakeDockerHost): number {
  return fake.calls().filter((args) => args[0] === "container" && args[1] === "start").length;
}

test("a sweep, a status refresh, a start, a command and a second rebuild during a rebuild leave both containers alone", { timeout: 120_000 }, async (t) => {
  const { fake, held, state, box, ref, parked, original, rebuilding } = await rebuildHeldAtItsStart(t);
  const both = containersById(fake);
  assert.equal(both[parked], original);

  await state.boxes.sweep();
  assert.deepEqual(containersById(fake), both);
  const second = state.boxes.rebuild(THREAD, box.id, BY_COMMAND).then(() => "rebuilt again", () => "refused");
  const started = state.boxes.start(THREAD, box.id).then(() => "started", () => "refused");
  await assert.rejects(state.boxes.transports(box));
  await state.boxes.refresh(THREAD, box.id);
  assert.deepEqual(containersById(fake), both);

  held.open();
  assert.equal((await rebuilding).box.state, "ready");
  await Promise.all([second, started]);
  assert.deepEqual(fake.containers(), [ref]);
});

test("releasing a box stops its rebuild before the new container starts, and leaves no container", async (t) => {
  const { fake, held, state, box, rebuilding } = await rebuildHeldAtItsStart(t);
  const starts = startsOf(fake);
  const refused = rejection(rebuilding);

  const released = state.boxes.release(THREAD, box.id, "done", BY_COMMAND);
  while (!state.kinds(box.id).includes("release-asked")) await new Promise((resolve) => setImmediate(resolve));
  held.open();

  assert.equal((await refused).code, "released");
  await released;
  assert.equal(startsOf(fake), starts);
  assert.deepEqual(fake.containers(), []);
});

test("BB Box stopping stops a rebuild and leaves the original container alone at the box's name", async (t) => {
  const { fake, held, state, ref, original, rebuilding } = await rebuildHeldAtItsStart(t);
  const refused = assert.rejects(rebuilding);

  const stopping = state.boxes.dispose();
  held.open();

  await refused;
  await stopping;
  assert.deepEqual(containersById(fake), { [ref]: original });
  assert.equal(ownFile(fake, ref), "original work");
});

test("a replacement lost before it is kept gives the box its original container back", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const original = fake.inspect(ref).Id;
  writeOwnFile(fake, ref, "original work");
  const backend = state.backend as unknown as DockerBackend;
  const end = backend.endRebuild.bind(backend);
  backend.endRebuild = async (guest, request, outcome, stops) => {
    if (outcome === "keep") docker(fake, "container", "rm", "--force", ref);
    return end(guest, request, outcome, stops);
  };

  await assert.rejects(state.boxes.rebuild(THREAD, box.id, BY_COMMAND), /could not keep its replacement/);

  assert.deepEqual(containersById(fake), { [ref]: original });
  assert.equal(ownFile(fake, ref), "original work");
  assert.equal((await state.boxes.get(THREAD, box.id)).state, "ready");
});

async function cutShortAfterItsStop() {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box: BoxRecord = await readyBox(state);
  const rebuilding = { phase: "checking" as const, request: { ...identity(box, box.guest!.size ?? box.size!), attempt: ATTEMPT }, wasRunning: true };
  await state.boxes.stop(THREAD, box.id);
  await state.boxes.update(box, () => ({ rebuilding }));
  await state.restart();
  return { fake, state, box, rebuilding, ref: box.guest!.ref };
}

test("a box whose rebuild was cut short is not started, rebuilt again or given commands until the sweep has settled it", async () => {
  const { fake, state, box, rebuilding, ref } = await cutShortAfterItsStop();
  const id = fake.inspect(ref).Id;

  assert.equal((await rejection(state.boxes.start(THREAD, box.id))).code, "not_ready");
  assert.equal((await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND))).code, "not_ready");
  assert.equal((await rejection(state.boxes.transports(box))).code, "not_ready");

  assert.deepEqual(containersById(fake), { [ref]: id });
  assert.equal(fake.inspect(ref).State.Status, "exited");
  assert.deepEqual((await state.boxes.get(THREAD, box.id)).rebuilding, rebuilding);
});
