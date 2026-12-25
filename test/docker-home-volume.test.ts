import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DockerBackend } from "../src/backends/docker/backend.ts";
import { createArgs, homeVolumeName, type BoxContainerSettings } from "../src/backends/docker/box-container.ts";
import { parseDockerPart } from "../src/backends/docker/config.ts";
import { IMAGE_CONTENTS_FORMAT } from "../src/backends/docker/own-image.ts";
import { HOME_VOLUME_REFUSAL } from "../src/backends/docker/snapshots.ts";
import type { AcquireHooks, BoxIdentity, FieldValue, ReleaseHooks } from "../src/backends/types.ts";
import { BoxError, COLLECT_AFTER_MS, OPERATOR, SPARES, identity, type BoxRecord, type BoxesDeps } from "../src/core/boxes.ts";
import { BY_COMMAND } from "../src/core/box-log.ts";
import { recordSeen } from "../src/core/box-stats.ts";
import type { RunResult } from "../src/transports/types.ts";
import { dockerConfig, fakeDockerHost, type FakeDockerHost } from "./fake-docker.ts";
import { testContext } from "./helpers.ts";
import { COMMAND, THREAD, readyBox, rejection, standing, world, type World } from "./snapshot-world.ts";

const BOX: BoxIdentity = {
  boxId: "bx000000000001", threadId: "thr_123", name: "calm-otter", kind: "linux", createdAt: 1,
  size: { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "none" },
};
const hooks: AcquireHooks = { claim: async () => {}, starting: async () => {}, timing: () => {} };
const release = (home?: "keep" | "delete"): ReleaseHooks => ({ resetting: async () => {}, timing: () => {}, ...(home ? { home } : {}) });
const signal = () => AbortSignal.timeout(30_000);
const ON = { "home-volume": true };
const CUSTOM = "example.com/worker:1";
const ATTEMPT = "00000000-0000-4000-8000-000000000001";

type Volumes = Record<string, { Labels: Record<string, string> | null }>;

function volumes(fake: FakeDockerHost): Volumes {
  return JSON.parse(readFileSync(join(fake.root, "volumes.json"), "utf8")) as Volumes;
}

function homes(fake: FakeDockerHost): string[] {
  return Object.keys(volumes(fake)).filter((name) => name.endsWith("-home")).sort();
}

function backendOn(fake: FakeDockerHost, fields: Record<string, FieldValue> = ON) {
  return new DockerBackend(dockerConfig(fields), testContext(), { binary: fake.binary, readyTimeoutMs: 2_000 });
}

function worldOn(fake: FakeDockerHost, fields: Record<string, FieldValue> = ON, boxDeps?: Pick<BoxesDeps, "image" | "baked" | "reconnect">): World {
  return world({ markersOn: false, boxDeps, backend: (storage) => new DockerBackend(dockerConfig(fields), testContext(storage, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }) as never });
}

async function machine(state: World) {
  const box = await state.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", who: BY_COMMAND });
  const settled = await state.boxes.settled(box);
  assert.equal(settled?.state, "ready", settled?.error ?? "");
  return settled!;
}

function rebuildRequest(box: BoxRecord) {
  return { ...identity(box, box.guest!.size ?? box.size!), attempt: ATTEMPT };
}

function newBuild(fake: FakeDockerHost, image: string, id: string): void {
  const path = join(fake.root, "image-ids.json");
  const known = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string>) : {};
  const replaced = known[image] ?? `sha256:${createHash("sha256").update(image).digest("hex")}`;
  const labels = (JSON.parse(readFileSync(join(fake.root, "images.json"), "utf8")) as Record<string, unknown>)[image];
  const leftPath = join(fake.root, "dangling-images.json");
  const left = existsSync(leftPath) ? (JSON.parse(readFileSync(leftPath, "utf8")) as Record<string, unknown>) : {};
  writeFileSync(leftPath, JSON.stringify({ ...left, [replaced]: labels }));
  writeFileSync(path, JSON.stringify({ ...known, [image]: id }));
}

function addImage(fake: FakeDockerHost, image: string): void {
  const path = join(fake.root, "images.json");
  const images = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...images, [image]: images["bbbox/linux:1"] }));
}

function homeOf(fake: FakeDockerHost, ref: string): string {
  return fake.home(ref);
}

function homeMount(fake: FakeDockerHost, ref: string) {
  return fake.inspect(ref).HostConfig.Mounts?.find((mount) => mount.Target === "/home/box");
}

test("home-volume is off unless set, and takes true or false only", () => {
  const parse = (fields: Record<string, FieldValue>) => parseDockerPart({ id: "docker", hosts: [], fields });
  assert.equal(dockerConfig().homeVolume, false);
  assert.equal(dockerConfig({ "home-volume": true }).homeVolume, true);
  assert.equal(dockerConfig({ "home-volume": false }).homeVolume, false);
  const bad = parse({ "home-volume": "yes" });
  assert.ok(!bad.ok && bad.problems.some((problem) => problem.path === "home-volume"), JSON.stringify(bad));
});

test("a container mounts a home volume named from the box only when it is given one, and an image box never is", () => {
  const settings = (homeVolume: string | null): BoxContainerSettings => ({
    box: BOX, installId: "test", name: "bbbox-bx000000000001-ab12cd34", image: "bbbox/linux:1", dockerVolume: null, homeVolume,
    placement: { gpu: null, card: null, part: "none", cpus: null }, lxcfs: null, privileged: false, codexSandbox: null,
    network: "bbbox", firstStart: "runs-its-services", fromSnapshot: null,
  });
  assert.equal(homeVolumeName(BOX.boxId), "bbbox-bx000000000001-home");
  assert.ok(createArgs(settings(homeVolumeName(BOX.boxId))).join(" ").includes("--volume bbbox-bx000000000001-home:/home/box"));
  assert.ok(!createArgs(settings(null)).includes("/home/box"));
  const image = createArgs({ imageBox: true, name: "i", image: "bbbox/linux:1", installId: "test", kind: "linux", label: "l", cores: 1, memoryMiB: 1024, privileged: false, codexSandbox: null, network: "bbbox" });
  assert.ok(!image.join(" ").includes("/home/box"));
});

test("acquire makes one labelled home volume for the box, mounted at its home, and uses none when the field is off", async () => {
  const fake = fakeDockerHost();
  const guest = await backendOn(fake).acquire(BOX, null, hooks, signal());
  const name = homeVolumeName(BOX.boxId);
  assert.deepEqual(homes(fake), [name]);
  assert.deepEqual(volumes(fake)[name]!.Labels, { "bbbox.install": "test", "bbbox.box": BOX.boxId, "bbbox.home": "true" });
  assert.equal(homeMount(fake, guest.ref)?.Name, name);

  const other = fakeDockerHost();
  const plain = await backendOn(other, {}).acquire(BOX, null, hooks, signal());
  assert.deepEqual(homes(other), []);
  assert.equal(homeMount(other, plain.ref), undefined);
});

test("another install's release of this install's guest leaves its home volume alone, and so does a release over a volume nobody labelled", async () => {
  const fake = fakeDockerHost();
  const mine = await backendOn(fake).acquire(BOX, null, hooks, signal());
  const other = new DockerBackend(dockerConfig(ON), testContext(undefined, "other"), { binary: fake.binary, readyTimeoutMs: 2_000 });
  await other.release(mine, release("delete"), signal());
  assert.deepEqual(homes(fake), [homeVolumeName(BOX.boxId)]);
  assert.deepEqual(fake.containers(), [mine.ref]);

  await backendOn(fake).release(mine, release("delete"), signal());
  assert.deepEqual(homes(fake), []);
  const name = homeVolumeName(BOX.boxId);
  execFileSync(fake.binary, ["volume", "create", name]);
  await backendOn(fake).release(mine, release("delete"), signal());
  assert.deepEqual(homes(fake), [name]);
});

test("acquire refuses a volume of the home's name that BB Box did not label, and leaves it", async () => {
  const fake = fakeDockerHost();
  const name = homeVolumeName(BOX.boxId);
  execFileSync(fake.binary, ["volume", "create", name]);
  await assert.rejects(backendOn(fake).acquire(BOX, null, hooks, signal()), /not labelled as box bx000000000001's home/);
  assert.deepEqual(homes(fake), [name]);
  assert.deepEqual(fake.containers(), []);
});

test("a failed acquire leaves no home volume", async () => {
  const fake = fakeDockerHost({ failStart: true });
  await assert.rejects(backendOn(fake).acquire(BOX, null, hooks, signal()));
  assert.deepEqual(homes(fake), []);
  assert.deepEqual(fake.containers(), []);

  const missing = fakeDockerHost();
  await assert.rejects(backendOn(missing, { ...ON, "linux-image": "absent:1" }).acquire(BOX, null, hooks, signal()), /no image absent:1/);
  assert.deepEqual(homes(missing), []);
});

test("a release deletes the home volume unless it is told to keep it, and touches no other box's", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const other = { ...BOX, boxId: "bx000000000002", name: "other" };
  const first = await backend.acquire(BOX, null, hooks, signal());
  const second = await backend.acquire(other, null, hooks, signal());
  await backend.release(first, release());
  assert.deepEqual(homes(fake), [homeVolumeName(other.boxId)]);
  await backend.release(second, release("keep"));
  assert.deepEqual(homes(fake), [homeVolumeName(other.boxId)]);
  assert.deepEqual(fake.containers(), []);
  const again = await backend.acquire(other, null, hooks, signal());
  await backend.release(again, release("delete"));
  assert.deepEqual(homes(fake), []);
});

test("a spare's and a thread box's release delete the home volume, and a machine's removal keeps it unless asked", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const thread = await readyBox(state);
  const spare = await state.boxes.acquire({ threadId: SPARES, projectId: null, kind: "linux", who: BY_COMMAND });
  assert.equal((await state.boxes.settled(spare))?.state, "ready");
  const kept = await machine(state);
  const dropped = await machine(state);
  assert.equal(homes(fake).length, 4);

  await state.boxes.release(THREAD, thread.id, "done", BY_COMMAND);
  await state.boxes.release(SPARES, spare.id, "replaced", BY_COMMAND);
  assert.deepEqual(homes(fake), [homeVolumeName(kept.id), homeVolumeName(dropped.id)].sort());

  await state.boxes.release(OPERATOR, kept.id, "removed", BY_COMMAND);
  assert.deepEqual(homes(fake), [homeVolumeName(kept.id), homeVolumeName(dropped.id)].sort());
  assert.deepEqual(fake.containers().length, 1);
  await state.boxes.release(OPERATOR, dropped.id, "removed", BY_COMMAND, { deleteHome: true });
  assert.deepEqual(homes(fake), [homeVolumeName(kept.id)]);
  assert.deepEqual(fake.containers(), []);
});

async function transferredMachine(state: World) {
  const box = await machine(state);
  const { box: moved } = await state.boxes.transfer(OPERATOR, box.id, THREAD, BY_COMMAND);
  assert.equal(moved.threadId, THREAD);
  return moved;
}

async function keptHomesCheck(fake: FakeDockerHost) {
  return (await backendOn(fake).doctor(signal())).checks.find((each) => each.id === "docker.home-volumes");
}

async function sweepEndedThreads(state: World) {
  state.threadState = "ended";
  await state.boxes.sweep();
  await state.boxes.sweep();
}

test("a machine transferred to a thread keeps its home volume when the thread ends, and the doctor lists it, while the thread's own box loses its", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const transferred = await transferredMachine(state);
  await readyBox(state);
  assert.equal(homes(fake).length, 2);

  await sweepEndedThreads(state);

  assert.deepEqual(fake.containers(), []);
  assert.deepEqual(homes(fake), [homeVolumeName(transferred.id)]);
  const check = await keptHomesCheck(fake);
  assert.ok(check?.detail.includes(homeVolumeName(transferred.id)), check?.detail);
});

test("a machine transferred to a thread keeps its home volume when the user releases it there, unless the user asks to delete it", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const kept = await transferredMachine(state);
  const dropped = await transferredMachine(state);

  await state.boxes.release(THREAD, kept.id, "released", BY_COMMAND);
  await state.boxes.release(THREAD, dropped.id, "released", BY_COMMAND, { deleteHome: true });

  assert.deepEqual(fake.containers(), []);
  assert.deepEqual(homes(fake), [homeVolumeName(kept.id)]);
  assert.ok((await keptHomesCheck(fake))?.detail.includes(homeVolumeName(kept.id)));
});

test("a machine passed on by a thread, or transferred back and removed, keeps its home volume", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const passedOn = await transferredMachine(state);
  await state.boxes.transfer(THREAD, passedOn.id, "thr_two", BY_COMMAND);
  const back = await transferredMachine(state);
  await state.boxes.transfer(THREAD, back.id, OPERATOR, BY_COMMAND);

  await state.boxes.release("thr_two", passedOn.id, "released", BY_COMMAND);
  await state.boxes.release(OPERATOR, back.id, "removed", BY_COMMAND);

  assert.deepEqual(fake.containers(), []);
  assert.deepEqual(homes(fake), [homeVolumeName(passedOn.id), homeVolumeName(back.id)].sort());
});

async function losesRelabel(state: World, change: () => Promise<BoxRecord>): Promise<BoxRecord> {
  const relabel = state.backend.relabel;
  state.backend.relabel = async () => { throw new Error("the Docker host did not answer"); };
  try {
    return await change();
  } finally {
    state.backend.relabel = relabel;
  }
}

async function threadBoxMadeAMachineWithoutARelabel(state: World): Promise<BoxRecord> {
  const box = await readyBox(state);
  return losesRelabel(state, async () => (await state.boxes.transfer(THREAD, box.id, OPERATOR, BY_COMMAND)).box);
}

test("a container whose box record was lost loses no home volume when the sweep releases it, whatever its labels say of its owner", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const boxes = [await transferredMachine(state), await threadBoxMadeAMachineWithoutARelabel(state), await readyBox(state)];
  for (const box of boxes) await state.forgetBox(box);

  await sweepEndedThreads(state);

  assert.deepEqual(fake.containers(), []);
  assert.deepEqual(homes(fake), boxes.map((box) => homeVolumeName(box.id)).sort());
});

test("a box restored from its container after its record was lost keeps its home volume when its thread ends, unless the user asks to delete it", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const kept = await threadBoxMadeAMachineWithoutARelabel(state);
  const keptOnceEnrolled = await threadBoxMadeAMachineWithoutARelabel(state);
  const dropped = await threadBoxMadeAMachineWithoutARelabel(state);
  for (const box of [kept, keptOnceEnrolled, dropped]) await state.forgetBox(box);
  await state.boxes.sweep();
  assert.equal(typeof (await state.boxes.find(kept.id))?.restoredAt, "number");
  await state.boxes.update((await state.boxes.find(keptOnceEnrolled.id))!, () => ({ restoredAt: null }));
  assert.deepEqual([(await state.boxes.find(kept.id))?.threadId, (await state.boxes.find(kept.id))?.usersMachine], [THREAD, false], "the labels name the thread that made it");

  await state.boxes.release(THREAD, dropped.id, "released", BY_COMMAND, { deleteHome: true });
  await sweepEndedThreads(state);

  assert.deepEqual(fake.containers(), []);
  assert.deepEqual(homes(fake), [homeVolumeName(kept.id), homeVolumeName(keptOnceEnrolled.id)].sort());
});

test("the sweep that releases a container its box no longer uses keeps the home volume made for the box", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake, {});
  const box = await readyBox(state);
  const name = homeVolumeName(box.id);
  execFileSync(fake.binary, ["volume", "create", "--label", "bbbox.install=test", "--label", `bbbox.box=${box.id}`, "--label", "bbbox.home=true", name]);
  const left = `${box.guest!.ref}-left`;
  execFileSync(fake.binary, ["container", "create", "--name", left, "--label", "bbbox.backend=docker", "--label", "bbbox.install=test", "--label", `bbbox.box=${box.id}`, "--label", `bbbox.thread=${THREAD}`, "--cpus", "2", "--memory", "4096m", "--network", "bbbox", "bbbox/linux:1"]);

  await state.boxes.sweep();

  assert.deepEqual(fake.containers(), [box.guest!.ref]);
  assert.deepEqual(homes(fake), [name]);
});

test("the doctor lists a kept home volume with its size, and not one a box holds", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const gone = await machine(state);
  const held = await machine(state);
  await state.boxes.release(OPERATOR, gone.id, "removed", BY_COMMAND);
  const check = (await backendOn(fake).doctor(signal())).checks.find((each) => each.id === "docker.home-volumes");
  assert.ok(check, "a check for kept home volumes");
  assert.equal(check.status, "ok");
  assert.equal(check.fix, null);
  assert.ok(check.detail.includes(`${homeVolumeName(gone.id)} (0.0 GiB)`), check.detail);
  assert.ok(check.detail.includes("docker volume rm <name>"), check.detail);
  assert.ok(!check.detail.includes(homeVolumeName(held.id)), check.detail);
  execFileSync(fake.binary, ["volume", "rm", homeVolumeName(gone.id)]);
  assert.ok(!(await backendOn(fake).doctor(signal())).checks.some((each) => each.id === "docker.home-volumes"));
});

test("a rebuild makes the container again on the new image, keeping its ref, labels, size, volumes and home files, and nothing else", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const before = fake.inspect(ref);
  writeFileSync(join(homeOf(fake, ref), "signed-in"), "token");
  writeFileSync(join(fake.root, "containers", ref, "etc", "installed-by-apt"), "x");
  const dockerVolume = before.HostConfig.Mounts!.find((mount) => mount.Target === "/var/lib/docker")!.Name!;
  fake.writeVolumeFiles(dockerVolume, { "image/layer": "kept" });
  newBuild(fake, "bbbox/linux:1", "sha256:new-build");

  const done = await state.boxes.rebuild(THREAD, box.id, BY_COMMAND);

  const after = fake.inspect(ref);
  assert.equal(done.box.state, "ready");
  assert.equal(done.box.guest!.ref, ref);
  assert.equal(done.to, "sha256:new-build");
  assert.equal(done.from, before.Image);
  assert.equal(done.home, true);
  assert.notEqual(after.Id, before.Id);
  assert.equal(after.Image, "sha256:new-build");
  assert.equal(after.State.Status, "running");
  const { "bbbox.rebuild-attempt": attempt, "bbbox.rebuild-from": original, ...labels } = after.Config.Labels;
  assert.ok(attempt);
  assert.equal(original, before.Id);
  assert.deepEqual(labels, before.Config.Labels);
  assert.deepEqual([after.HostConfig.NanoCpus, after.HostConfig.Memory], [before.HostConfig.NanoCpus, before.HostConfig.Memory]);
  assert.equal(homeMount(fake, ref)?.Name, homeVolumeName(box.id));
  assert.equal(readFileSync(join(homeOf(fake, ref), "signed-in"), "utf8"), "token");
  assert.equal(existsSync(join(fake.root, "containers", ref, "etc", "installed-by-apt")), false);
  assert.equal(after.HostConfig.Mounts?.find((mount) => mount.Target === "/var/lib/docker")?.Name, dockerVolume);
  assert.deepEqual(fake.volumeFiles(dockerVolume), { "image/layer": "kept" });
  assert.deepEqual(fake.containers(), [ref]);
});

function markersOn(fake: FakeDockerHost): World {
  fake.withIdentityReset("bbbox/linux:1");
  return world({ backend: (storage) => new DockerBackend(dockerConfig(ON), testContext(storage, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }) as never });
}

async function rebuildKeepingTheMachine(stopped: boolean) {
  const fake = fakeDockerHost();
  const state = markersOn(fake);
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const marker = join(fake.identityRoot(ref), "etc/bb-box/identity");
  assert.ok(existsSync(marker), "the first container has its marker");
  const machine = join(homeOf(fake, ref), ".bb-machines", "host_worker");
  mkdirSync(machine, { recursive: true });
  writeFileSync(join(machine, "host-id"), "host_worker");
  if (stopped) await state.boxes.stop(THREAD, box.id);
  const done = await state.boxes.rebuild(THREAD, box.id, BY_COMMAND);
  return { fake, state, box, ref, marker, machine, done };
}

test("a rebuild onto an image that does not start restarts the original container with its writable layer, home and marker", async () => {
  const fake = fakeDockerHost();
  const state = markersOn(fake);
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const before = fake.inspect(ref);
  writeFileSync(join(homeOf(fake, ref), "mine"), "kept");
  const localFile = join(fake.root, "containers", ref, "etc", "installed-by-apt");
  writeFileSync(localFile, "kept");
  newBuild(fake, "bbbox/linux:1", "sha256:broken");
  fake.set({ failStartImage: "^sha256:broken$" });

  const refused = await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));

  assert.equal(refused.code, "failed");
  assert.match(refused.message, /did not start on its new image/);
  assert.match(refused.message, /running on its old image again/);
  const after = fake.inspect(ref);
  assert.equal(after.Id, before.Id);
  assert.equal(after.Image, before.Image);
  assert.equal(after.State.Status, "running");
  assert.equal(homeMount(fake, ref)?.Name, homeVolumeName(box.id));
  assert.equal(readFileSync(join(homeOf(fake, ref), "mine"), "utf8"), "kept");
  assert.equal(readFileSync(localFile, "utf8"), "kept");
  assert.ok(existsSync(join(fake.identityRoot(ref), "etc/bb-box/identity")), "the old image's container has a marker again");
  assert.equal((await state.boxes.get(THREAD, box.id)).state, "ready");
  assert.deepEqual(fake.containers(), [ref]);
});

test("a rebuild makes a newly configured network before it stops the box", async () => {
  const fake = fakeDockerHost();
  const fields: Record<string, FieldValue> = { ...ON };
  const state = worldOn(fake, fields);
  const box = await readyBox(state);
  fields.network = "bbbox-new";
  await state.restart();
  const from = fake.calls().length;

  const { box: after } = await state.boxes.rebuild(THREAD, box.id, BY_COMMAND);

  assert.equal(after.state, "ready");
  assert.deepEqual(Object.keys(fake.inspect(box.guest!.ref).NetworkSettings!.Networks), ["bbbox-new"]);
  const calls = fake.calls().slice(from).map((args) => args.slice(0, 2).join(" "));
  assert.ok(calls.indexOf("network create") >= 0 && calls.indexOf("network create") < calls.indexOf("container stop"), calls.join("\n"));
});

test("a rebuilt box, and one whose rebuild was undone, keeps the address people see", async () => {
  const fake = fakeDockerHost();
  fake.set({ name: hostname() });
  const state = worldOn(fake);
  const box = await readyBox(state);
  assert.match(box.guest!.address ?? "", /^172\.30\.0\.\d+$/);

  const { box: rebuilt } = await state.boxes.rebuild(THREAD, box.id, BY_COMMAND);
  assert.equal(rebuilt.guest!.address, fake.inspect(box.guest!.ref).NetworkSettings!.Networks.bbbox!.IPAddress);

  const backend = state.backend as unknown as DockerBackend;
  const start = backend.start.bind(backend);
  let failed = false;
  backend.start = async (guest, stops) => {
    if (failed) return start(guest, stops);
    failed = true;
    throw new Error("No space left on device.");
  };
  await assert.rejects(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));
  assert.equal((await state.boxes.get(THREAD, box.id)).guest!.address, rebuilt.guest!.address);
});

test("a rebuild writes the identity marker in the new container, and its first boot keeps the BB machine in the volume", async () => {
  const { fake, state, box, ref, marker, machine, done } = await rebuildKeepingTheMachine(false);
  assert.equal(done.box.state, "ready");
  assert.equal(done.started, false);
  assert.match(readFileSync(marker, "utf8"), new RegExp(`^box ${box.id}$`, "m"));
  assert.equal(readFileSync(join(machine, "host-id"), "utf8"), "host_worker");
  const resets = join(fake.identityRoot(ref), "var/lib/bb-box/identity-resets");
  assert.equal(existsSync(resets) ? readFileSync(resets, "utf8") : "", "", "no reset ran");
  assert.ok((await state.boxes.find(box.id))!.identityMarkedAt);
  const stopped = await state.boxes.stop(THREAD, box.id);
  await state.boxes.start(THREAD, stopped.id);
  assert.equal(readFileSync(join(machine, "host-id"), "utf8"), "host_worker", "a later start still keeps it");
  assert.equal(existsSync(join(fake.identityRoot(ref), "var/lib/bb-box/identity-resets")) && readFileSync(join(fake.identityRoot(ref), "var/lib/bb-box/identity-resets"), "utf8") !== "", false);
});

test("a rebuild of a stopped box starts it to write the marker, stops it again and says so", async () => {
  const { marker, machine, done, ref, fake } = await rebuildKeepingTheMachine(true);
  assert.equal(done.box.state, "stopped");
  assert.equal(done.started, true);
  assert.ok(existsSync(marker));
  assert.equal(readFileSync(join(machine, "host-id"), "utf8"), "host_worker");
  assert.equal(fake.inspect(ref).State.Status, "exited");
});

test("a rebuild of a stopped box leaves it stopped, and one of a machine works the same", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await machine(state);
  await state.boxes.stop(OPERATOR, box.id);
  newBuild(fake, "bbbox/linux:1", "sha256:second");
  const done = await state.boxes.rebuild(OPERATOR, box.id, BY_COMMAND);
  assert.equal(done.box.state, "stopped");
  assert.equal(fake.inspect(box.guest!.ref).State.Status, "created");
  assert.equal(done.to, "sha256:second");
});

test("a rebuild uses exactly the configured tag, including one BB Box did not build", async () => {
  const fake = fakeDockerHost();
  addImage(fake, CUSTOM);
  newBuild(fake, CUSTOM, "sha256:custom-one");
  const state = worldOn(fake, { ...ON, "linux-image": CUSTOM });
  const box = await readyBox(state);
  assert.equal(fake.inspect(box.guest!.ref).Config.Image, CUSTOM);
  newBuild(fake, CUSTOM, "sha256:custom-two");
  newBuild(fake, "bbbox/linux:1", "sha256:standard-moved");
  const done = await state.boxes.rebuild(THREAD, box.id, BY_COMMAND);
  assert.equal(done.to, "sha256:custom-two");
  assert.equal(fake.inspect(box.guest!.ref).Config.Image, CUSTOM);
});

test("a rebuild refuses, before it removes anything, a box whose home is in its container", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake, {});
  const box = await readyBox(state);
  const id = fake.inspect(box.guest!.ref).Id;
  const refused = await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));
  assert.equal(refused.code, "home_in_container");
  assert.match(refused.message, /keeps its home in its container/);
  assert.equal(fake.inspect(box.guest!.ref).Id, id);
  assert.equal(fake.inspect(box.guest!.ref).State.Status, "running");
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
});

test("a rebuild refuses a missing image, leaving the container as it was", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const id = fake.inspect(box.guest!.ref).Id;
  const images = JSON.parse(readFileSync(join(fake.root, "images.json"), "utf8")) as Record<string, unknown>;
  delete images["bbbox/linux:1"];
  writeFileSync(join(fake.root, "images.json"), JSON.stringify(images));
  const refused = await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));
  assert.equal(refused.code, "no_image");
  assert.equal(fake.inspect(box.guest!.ref).Id, id);
  assert.equal(fake.inspect(box.guest!.ref).State.Status, "running");
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
});

test("a backend without a rebuild refuses it as unsupported", async () => {
  const state = world();
  const box = await readyBox(state);
  const refused = await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));
  assert.equal(refused.code, "unsupported");
});

test("a rebuild of a box migrated by hand, whose container has none, mounts the volume made for it", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake, {});
  const guest = await backend.acquire(BOX, null, hooks, signal());
  writeFileSync(join(homeOf(fake, guest.ref), "mine"), "kept");
  const name = makeHomeVolume(fake, BOX.boxId);
  await backend.stop(guest, signal());
  copyHomeInto(fake, guest.ref, name);
  const rebuilt = await backend.rebuild(guest, BOX, signal());
  await backend.endRebuild(rebuilt.guest, BOX, "keep", signal());
  assert.equal(rebuilt.home, true);
  assert.equal(homeMount(fake, guest.ref)?.Name, name);
});

test("a rebuild with the field off keeps mounting a home volume the container had", async () => {
  const fake = fakeDockerHost();
  const guest = await backendOn(fake).acquire(BOX, null, hooks, signal());
  writeFileSync(join(homeOf(fake, guest.ref), "mine"), "kept");
  const backend = backendOn(fake, {});
  await backend.stop(guest, signal());
  const rebuilt = await backend.rebuild(guest, BOX, signal());
  await backend.endRebuild(rebuilt.guest, BOX, "keep", signal());
  assert.equal(rebuilt.home, true);
  assert.equal(readFileSync(join(homeOf(fake, guest.ref), "mine"), "utf8"), "kept");
});

test("a rebuild makes the container again when it was lost before, and puts the old image back when the new one cannot be made", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  writeFileSync(join(homeOf(fake, guest.ref), "mine"), "kept");
  execFileSync(fake.binary, ["container", "rm", "--force", guest.ref]);
  const rebuilt = await backend.rebuild(guest, BOX, signal());
  const replacement = await backend.endRebuild(rebuilt.guest, BOX, "keep", signal());
  assert.equal(rebuilt.from, null);
  assert.equal(readFileSync(join(homeOf(fake, guest.ref), "mine"), "utf8"), "kept");

  const before = fake.inspect(guest.ref).Image;
  fake.set({ failCreateMatching: "^bbbox/linux:1$" });
  newBuild(fake, "bbbox/linux:1", "sha256:broken");
  await assert.rejects(backend.rebuild(replacement, BOX, signal()));
  assert.equal(fake.inspect(guest.ref).Image, before);
  assert.equal(homeMount(fake, guest.ref)?.Name, homeVolumeName(BOX.boxId));
});

test("a rebuild whose new container cannot be made gives the old container its name back, the same container with its volumes", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  const old = fake.inspect(guest.ref);
  fake.set({ failCreateMatching: "^bbbox/linux:1$" });
  await assert.rejects(backend.rebuild(guest, BOX, signal()));
  assert.equal(fake.inspect(guest.ref).Id, old.Id);
  assert.deepEqual(fake.containers(), [guest.ref]);
  assert.ok(`${guest.ref}-docker` in volumes(fake));
  assert.ok(homeVolumeName(BOX.boxId) in volumes(fake));
});

test("a replacement that cannot be inspected leaves the original container and frees the rebuild reservation", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  await backend.stop(guest, signal());
  const before = fake.inspect(guest.ref);
  const limits = (await backend.capacity(BOX.kind, BOX.size, [], signal())).hosts[0]?.limits;
  assert.ok(limits?.length);
  newBuild(fake, "bbbox/linux:1", "sha256:new-build");
  fake.set({ failContainerInspectOnceOnImage: "sha256:new-build" });

  await assert.rejects(backend.rebuild(guest, BOX, signal()), /could not inspect the new container/);

  assert.deepEqual(fake.containers(), [guest.ref]);
  assert.equal(fake.inspect(guest.ref).Id, before.Id);
  assert.deepEqual((await backend.capacity(BOX.kind, BOX.size, [], signal())).hosts[0]?.limits, limits);
  const rebuilt = await backend.rebuild(guest, BOX, signal());
  await backend.endRebuild(rebuilt.guest, BOX, "keep", signal());
  assert.equal(fake.inspect(guest.ref).Image, "sha256:new-build");
  assert.deepEqual(fake.containers(), [guest.ref]);
});

test("a running box whose rebuild could not make its new container runs again on its old one", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const id = fake.inspect(box.guest!.ref).Id;
  fake.set({ failCreateMatching: "^bbbox/linux:1$" });
  await assert.rejects(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));
  assert.equal(fake.inspect(box.guest!.ref).Id, id);
  assert.equal(fake.inspect(box.guest!.ref).State.Status, "running");
  assert.equal((await state.boxes.find(box.id))?.state, "ready");
});

test("a container parked by a rebuild that was cut short keeps the box's volumes through a sweep, is no guest, and gets its name back", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  await backend.stop(guest, signal());
  const id = fake.inspect(guest.ref).Id;
  execFileSync(fake.binary, ["container", "rename", guest.ref, `${guest.ref}-rebuilding`]);
  await backend.maintain(signal());
  assert.ok(`${guest.ref}-docker` in volumes(fake));
  assert.ok(homeVolumeName(BOX.boxId) in volumes(fake));
  assert.deepEqual((await backend.held(signal())).map((held) => held.ref), []);
  assert.equal(await backend.power(guest, signal()), "stopped");
  assert.equal(fake.inspect(guest.ref).Id, id);
  assert.deepEqual(fake.containers(), [guest.ref]);
});

test("power and start preserve the live container when an older container was left parked", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  await backend.stop(guest, signal());
  const ref = guest.ref;
  const parked = `${ref}-rebuilding`;
  const old = fake.inspect(ref).Id;
  newBuild(fake, "bbbox/linux:1", "sha256:new-build");
  execFileSync(fake.binary, ["container", "rename", ref, parked]);
  execFileSync(fake.binary, ["container", "create", "--name", ref, "--label", "bbbox.backend=docker", "--label", "bbbox.install=test", "--label", `bbbox.box=${BOX.boxId}`, "--cpus", "2", "--memory", "4096m", "--network", "bbbox", "bbbox/linux:1"]);
  execFileSync(fake.binary, ["container", "start", ref]);
  const live = fake.inspect(ref).Id;
  const localFile = join(fake.root, "containers", ref, "etc", "local-settings");
  writeFileSync(localFile, "kept");

  const resumed = backendOn(fake);
  const legacyGuest = { ...guest, data: { box: BOX.boxId } };
  await resumed.maintain(signal());
  assert.deepEqual(fake.containers(), [ref, parked]);
  assert.ok(`${ref}-docker` in volumes(fake));
  assert.ok(homeVolumeName(BOX.boxId) in volumes(fake));
  assert.equal(await resumed.power(legacyGuest, signal()), "running");
  assert.deepEqual((await resumed.held(signal())).map((held) => held.ref), [ref]);
  await resumed.start(legacyGuest, signal());
  assert.equal(fake.inspect(ref).Id, live);
  assert.equal(readFileSync(localFile, "utf8"), "kept");
  assert.equal(fake.inspect(parked).Id, old);
  assert.deepEqual(fake.containers(), [ref, parked]);
});

test("a transport captured before rebuild cannot run commands in the staged replacement", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  const legacyGuest = { ...guest, data: { box: BOX.boxId } };
  const captured = (await backend.transports(guest, BOX.kind)).command!;
  await backend.stop(guest, signal());
  newBuild(fake, "bbbox/linux:1", "sha256:new-build");
  const rebuilt = await backend.rebuild(guest, BOX, signal());
  await backend.start(rebuilt.guest, signal());

  await assert.rejects(captured.run('echo stale > "$HOME/stale-command"'));
  await assert.rejects(backend.transports(guest, BOX.kind));
  await assert.rejects(backend.transports(legacyGuest, BOX.kind));
  assert.equal(existsSync(join(homeOf(fake, guest.ref), "stale-command")), false);
  const staged = (await backend.transports(rebuilt.guest, BOX.kind)).command!;
  assert.equal((await staged.run("echo staged")).stdout, "staged\n");
  await backend.endRebuild(rebuilt.guest, BOX, "keep", signal());
  await assert.rejects(captured.run('echo stale > "$HOME/stale-command"'));
});

test("the sweep keeps a checked replacement after a rebuild is interrupted before it can keep it", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const parked = `${ref}-rebuilding`;
  const original = fake.inspect(ref).Id;
  newBuild(fake, "bbbox/linux:1", "sha256:new-build");
  const backend = state.backend as unknown as DockerBackend;
  backend.endRebuild = async () => {
    throw new Error("could not keep the replacement");
  };

  await assert.rejects(state.boxes.rebuild(THREAD, box.id, BY_COMMAND), /could not keep the replacement/);
  const replacement = fake.inspect(ref);
  assert.equal(replacement.Image, "sha256:new-build");
  assert.equal(fake.inspect(parked).Id, original);
  assert.equal((await state.boxes.get(THREAD, box.id)).state, "starting");

  await state.restart();
  await state.boxes.sweep();

  assert.equal((await state.boxes.get(THREAD, box.id)).state, "ready");
  assert.equal(fake.inspect(ref).Id, replacement.Id);
  assert.deepEqual(fake.containers(), [ref]);
});

test("the sweep retries an unchecked rebuild whose first rollback could not reach Docker", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const parked = `${ref}-rebuilding`;
  const original = fake.inspect(ref).Id;
  const localFile = join(fake.root, "containers", ref, "etc", "local-settings");
  writeFileSync(localFile, "kept");
  newBuild(fake, "bbbox/linux:1", "sha256:broken");
  fake.set({ failStartImage: "^sha256:broken$" });
  const backend = state.backend as unknown as DockerBackend;
  const end = backend.endRebuild?.bind(backend);
  backend.endRebuild = async (guest, request, outcome, stops) => {
    if (outcome === "undo") throw new Error("Docker did not answer the rollback");
    return end!(guest, request, outcome, stops);
  };

  await assert.rejects(state.boxes.rebuild(THREAD, box.id, BY_COMMAND), /Docker did not answer the rollback/);
  const interrupted = await state.boxes.get(THREAD, box.id);
  assert.equal(interrupted.state, "starting");
  assert.equal(interrupted.rebuilding?.phase, "checking");
  assert.deepEqual(fake.containers(), [ref, parked]);

  await state.restart();
  await state.boxes.sweep();

  const recovered = await state.boxes.get(THREAD, box.id);
  assert.equal(recovered.state, "ready");
  assert.equal(recovered.rebuilding, null);
  assert.equal(fake.inspect(ref).Id, original);
  assert.equal(readFileSync(localFile, "utf8"), "kept");
  assert.deepEqual(fake.containers(), [ref]);
});

test("the sweep restarts a running box whose rebuild was interrupted after stopping it", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const original = fake.inspect(ref).Id;
  await state.boxes.update(box, () => ({
    state: "stopping",
    rebuilding: { phase: "checking", request: rebuildRequest(box), wasRunning: true },
  }));
  const backend = state.backend as unknown as DockerBackend;
  await backend.stop(box.guest!, signal());

  await state.restart();
  await state.boxes.sweep();

  const recovered = await state.boxes.get(THREAD, box.id);
  assert.equal(recovered.state, "ready");
  assert.equal(recovered.rebuilding, null);
  assert.equal(fake.inspect(ref).Id, original);
  assert.equal(fake.inspect(ref).State.Status, "running");
});

test("a start owed by an undone rebuild survives BB Box being killed before the original starts, and the next sweep does it", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const original = fake.inspect(ref).Id;
  await state.boxes.stop(THREAD, box.id);
  await state.boxes.update(box, () => ({ state: "starting", rebuilding: { phase: "checking", request: rebuildRequest(box), wasRunning: true } }));
  await state.restart();
  const backend = state.backend as unknown as DockerBackend;
  let asked = () => {};
  const startAsked = new Promise<void>((resolve) => (asked = resolve));
  let kill = (_error: Error) => {};
  backend.start = () => {
    asked();
    return new Promise((_, reject) => (kill = reject));
  };
  const sweeping = state.boxes.sweep();
  await startAsked;
  const atTheKill = (await state.boxes.find(box.id))!;
  const disposing = state.boxes.dispose();
  kill(new Error("BB Box was killed."));
  await Promise.allSettled([sweeping, disposing]);

  await state.restart();
  await state.boxes.update(box, () => ({ state: atTheKill.state, rebuilding: atTheKill.rebuilding ?? null }));
  await state.boxes.sweep();

  const recovered = await state.boxes.get(THREAD, box.id);
  assert.equal(recovered.state, "ready");
  assert.equal(recovered.rebuilding, null);
  assert.equal(fake.inspect(ref).Id, original);
  assert.equal(fake.inspect(ref).State.Status, "running");
});

test("an original that does not start after its rebuild is undone is left stopped, and a person can start it", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  await state.boxes.stop(THREAD, box.id);
  await state.boxes.update(box, () => ({ state: "starting", rebuilding: { phase: "checking", request: rebuildRequest(box), wasRunning: true } }));
  const backend = state.backend as unknown as DockerBackend;
  const start = backend.start.bind(backend);
  backend.start = async () => {
    throw new Error("No space left on device.");
  };
  await state.boxes.sweep();
  const left = await state.boxes.get(THREAD, box.id);
  assert.equal(left.state, "stopped");
  assert.equal(left.rebuilding, null);
  backend.start = start;
  assert.equal((await state.boxes.start(THREAD, box.id)).state, "ready");
});

test("a thread's own box whose container was deleted outside BB Box leaves its home volume when the sweep drops its record, also after a restart, and not when it is released", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const dropped = await readyBox(state);
  const released = await readyBox(state);
  for (const box of [dropped, released]) execFileSync(fake.binary, ["container", "rm", "--force", box.guest!.ref]);
  await state.boxes.sweep();
  assert.equal((await state.boxes.get(THREAD, dropped.id)).state, "gone");
  await state.boxes.release(THREAD, released.id, "done", BY_COMMAND);
  assert.deepEqual(homes(fake), [homeVolumeName(dropped.id)]);
  state.log.reconcile((await state.boxes.all()).map(recordSeen), () => [], state.now);

  const backend = state.backend as unknown as DockerBackend;
  backend.releaseStorage = async () => {
    throw new Error("Docker did not answer.");
  };
  state.tick(COLLECT_AFTER_MS);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(dropped.id))?.state, "releasing");
  await state.restart();
  await state.boxes.sweep();
  assert.equal(await state.boxes.find(dropped.id), null);
  assert.deepEqual(homes(fake), [homeVolumeName(dropped.id)]);
});

test("the sweep removes an unchecked replacement made before its guest was recorded when the original is gone", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const guest = box.guest!;
  execFileSync(fake.binary, ["container", "rm", "--force", guest.ref]);
  newBuild(fake, "bbbox/linux:1", "sha256:new-build");
  const request = rebuildRequest(box);
  await state.boxes.update(box, () => ({
    state: "starting",
    rebuilding: { phase: "checking", request, wasRunning: true },
  }));
  const backend = state.backend as unknown as DockerBackend;
  await backend.rebuild(guest, request, signal());
  assert.deepEqual(fake.containers(), [guest.ref]);

  await state.restart();
  await state.boxes.sweep();

  const recovered = await state.boxes.get(THREAD, box.id);
  assert.equal(recovered.state, "failed");
  assert.equal(recovered.rebuilding, null);
  assert.deepEqual(fake.containers(), []);
});

for (const wasRunning of [true, false]) {
  test(`the sweep keeps the replacement of a cut-short rebuild of a ${wasRunning ? "running" : "stopped"} box when it is the only container left`, async () => {
    const fake = fakeDockerHost();
    const state = worldOn(fake);
    const box = await readyBox(state);
    const ref = box.guest!.ref;
    if (!wasRunning) await state.boxes.stop(THREAD, box.id);
    const request = rebuildRequest(box);
    await state.boxes.update(box, () => ({ state: "starting", rebuilding: { phase: "checking", request, wasRunning } }));
    const backend = state.backend as unknown as DockerBackend;
    await backend.stop(box.guest!, signal());
    await backend.rebuild(box.guest!, request, signal());
    execFileSync(fake.binary, ["container", "rm", "--force", `${ref}-rebuilding`]);
    execFileSync(fake.binary, ["container", "start", ref]);
    const replacement = fake.inspect(ref).Id;
    writeFileSync(join(fake.root, "containers", ref, "etc", "made-since"), "kept");

    await state.restart();
    await state.boxes.sweep();
    await state.boxes.sweep();

    const kept = await state.boxes.get(THREAD, box.id);
    assert.equal(kept.state, "ready");
    assert.equal(kept.rebuilding, null);
    assert.equal(fake.inspect(ref).Id, replacement);
    assert.equal(readFileSync(join(fake.root, "containers", ref, "etc", "made-since"), "utf8"), "kept");
    await state.boxes.stop(THREAD, box.id);
    assert.equal((await state.boxes.rebuild(THREAD, box.id, BY_COMMAND)).box.state, "stopped");
  });
}

test("rebuild recovery leaves a live container from a different attempt alone", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  const ref = guest.ref;
  await backend.stop(guest, signal());
  await backend.rebuild(guest, { ...BOX, attempt: ATTEMPT }, signal());
  const live = fake.inspect(ref).Id;
  const parked = `${ref}-rebuilding`;
  const original = fake.inspect(parked).Id;

  const otherAttempt = { ...BOX, attempt: "00000000-0000-4000-8000-000000000002" };
  await assert.rejects(backendOn(fake).recoverRebuild(guest, otherAttempt, signal()), /does not match this rebuild/);

  assert.deepEqual(fake.containers(), [ref, parked]);
  assert.equal(fake.inspect(ref).Id, live);
  assert.equal(fake.inspect(parked).Id, original);
});

test("a rebuild refuses an existing pair, and a release removes both containers", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  await backend.stop(guest, signal());
  const parked = `${guest.ref}-rebuilding`;
  await backend.rebuild(guest, BOX, signal());
  assert.deepEqual(fake.containers(), [guest.ref, parked]);

  const resumed = backendOn(fake);
  const original = fake.inspect(parked).Id;
  const replacement = fake.inspect(guest.ref).Id;
  await assert.rejects(resumed.rebuild(guest, BOX, signal()), /already has a parked container/);
  assert.equal(fake.inspect(parked).Id, original);
  assert.equal(fake.inspect(guest.ref).Id, replacement);
  assert.deepEqual(fake.containers(), [guest.ref, parked]);
  await resumed.release(guest, release(), signal());
  assert.deepEqual(fake.containers(), []);
});

test("releasing a box leaves a parked container labelled for another install", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  const parked = `${guest.ref}-rebuilding`;
  execFileSync(fake.binary, ["container", "create", "--name", parked, "--label", "bbbox.backend=docker", "--label", "bbbox.install=other", "--label", `bbbox.box=${BOX.boxId}`, "--cpus", "2", "--memory", "4096m", "--network", "bbbox", "bbbox/linux:1"]);
  const foreign = fake.inspect(parked).Id;
  await backend.release(guest, release(), signal());
  assert.deepEqual(fake.containers(), [parked]);
  assert.equal(fake.inspect(parked).Id, foreign);
});

test("a rebuild refuses, before it changes anything, a box whose home is in its container while a volume of its home's name is not its", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake, {});
  const guest = await backend.acquire(BOX, null, hooks, signal());
  writeFileSync(join(homeOf(fake, guest.ref), "mine"), "kept");
  const id = fake.inspect(guest.ref).Id;
  execFileSync(fake.binary, ["volume", "create", "--label", "bbbox.install=other", homeVolumeName(BOX.boxId)]);
  await assert.rejects(backend.rebuild(guest, BOX, signal()), (error: Error & { code?: string }) => error.code === "home_in_container" && /is not labelled as its home/.test(error.message));
  assert.equal(fake.inspect(guest.ref).Id, id);
  assert.equal(readFileSync(join(homeOf(fake, guest.ref), "mine"), "utf8"), "kept");
});

test("a rebuild refuses, before it changes anything, a box whose Docker data is in an unnamed volume", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const name = `bbbox-${BOX.boxId}`;
  const home = homeVolumeName(BOX.boxId);
  execFileSync(fake.binary, ["network", "create", "bbbox"]);
  execFileSync(fake.binary, ["volume", "create", "--label", "bbbox.install=test", "--label", `bbbox.box=${BOX.boxId}`, "--label", "bbbox.home=true", home]);
  execFileSync(fake.binary, ["container", "create", "--name", name, "--label", "bbbox.backend=docker", "--label", "bbbox.install=test", "--label", `bbbox.box=${BOX.boxId}`, "--cpus", "2", "--memory", "4096m", "--network", "bbbox", "--volume", "/var/lib/docker", "--volume", `${home}:/home/box`, "bbbox/linux:1"]);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  const id = fake.inspect(guest.ref).Id;
  const anonymous = fake.inspect(guest.ref).HostConfig.Mounts?.find((mount) => mount.Target === "/var/lib/docker")?.Name;
  await assert.rejects(backend.rebuild(guest, BOX, signal()), (error: Error & { code?: string }) => error.code === "volume_not_remounted");
  assert.equal(fake.inspect(guest.ref).Id, id);
  assert.equal(fake.inspect(guest.ref).HostConfig.Mounts?.find((mount) => mount.Target === "/var/lib/docker")?.Name, anonymous);
});

test("a rebuild forgets what the old container's image had for video and the pointer, so the new image's helpers decide", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const kind = "linux-desktop-wayland-cpu";
  const wayland: BoxIdentity = { ...BOX, kind, size: { cores: 4, memoryMiB: 8192, diskGiB: null, gpu: "none" } };
  const guest = await backend.acquire(wayland, null, hooks, signal());
  const helpers = join(fake.root, "containers", guest.ref, "libexec", "bb-box");
  mkdirSync(helpers, { recursive: true });
  for (const helper of ["selkies", "cursor"]) {
    writeFileSync(join(helpers, helper), "#!/bin/sh\n");
    chmodSync(join(helpers, helper), 0o755);
  }
  const offered = async (target: typeof guest) => {
    const displays = (await backend.transports(target, kind)).displays;
    return [displays.map((display) => display.protocol), displays[0]!.followPointer !== undefined];
  };
  assert.deepEqual(await offered(guest), [["rfb", "selkies"], true]);
  await backend.stop(guest, signal());
  const rebuilt = await backend.rebuild(guest, wayland, signal());
  const kept = await backend.endRebuild(rebuilt.guest, wayland, "keep", signal());
  assert.deepEqual(await offered(kept), [["rfb"], false]);
});

test("a rebuild refuses, before it changes anything, a box whose home is a volume a new container would not mount", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const name = `bbbox-${BOX.boxId}`;
  execFileSync(fake.binary, ["network", "create", "bbbox"]);
  execFileSync(fake.binary, ["volume", "create", "--label", `bbbox.volume-of=${name}`, "--label", "bbbox.install=test", `${name}-docker`]);
  execFileSync(fake.binary, ["volume", "create", "--label", "bbbox.install=test", "--label", `bbbox.box=${BOX.boxId}`, "--label", "bbbox.home=true", "old-home"]);
  execFileSync(fake.binary, ["container", "create", "--name", name, "--label", "bbbox.backend=docker", "--label", "bbbox.install=test", "--label", `bbbox.box=${BOX.boxId}`, "--cpus", "2", "--memory", "4096m", "--network", "bbbox", "--volume", `${name}-docker:/var/lib/docker`, "--volume", "old-home:/home/box", "bbbox/linux:1"]);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  const id = fake.inspect(guest.ref).Id;
  await assert.rejects(backend.rebuild(guest, BOX, signal()), (error: Error & { code?: string }) => error.code === "volume_not_remounted" && /old-home/.test(error.message));
  assert.equal(fake.inspect(guest.ref).Id, id);
  assert.equal(homeMount(fake, guest.ref)?.Name, "old-home");
  assert.equal(homeVolumeName(BOX.boxId) in volumes(fake), false);

  const strange = fakeDockerHost();
  const strangeBackend = backendOn(strange);
  execFileSync(strange.binary, ["network", "create", "bbbox"]);
  execFileSync(strange.binary, ["volume", "create", "--label", "bbbox.install=other", homeVolumeName(BOX.boxId)]);
  execFileSync(strange.binary, ["container", "create", "--name", name, "--label", "bbbox.backend=docker", "--label", "bbbox.install=test", "--label", `bbbox.box=${BOX.boxId}`, "--cpus", "2", "--memory", "4096m", "--network", "bbbox", "--volume", `${name}-docker:/var/lib/docker`, "--volume", `${homeVolumeName(BOX.boxId)}:/home/box`, "bbbox/linux:1"]);
  const [strangeGuest] = await strangeBackend.held(signal());
  assert.ok(strangeGuest);
  await assert.rejects(strangeBackend.rebuild(strangeGuest, BOX, signal()), (error: Error & { code?: string }) => error.code === "volume_not_remounted" && /not labelled as its home/.test(error.message));
});

test("a rebuild of a box of a project's image starts it from the image's current build, not the one it was made from", async () => {
  const fake = fakeDockerHost();
  const image = { kinds: ["linux"], script: "true\n", projects: ["prj"] };
  const current = { build: "bbbox-image/rust:build1" };
  addImage(fake, "bbbox-image/rust:build1");
  const state = worldOn(fake, ON, {
    image: (projectId, kind) => (projectId === "prj" && kind === "linux" ? { name: "rust", image } : null),
    baked: async (name, backend, kind) => (name === "rust" && backend === "fake" && kind === "linux" ? { ref: current.build, build: current.build.split(":")[1]! } : null),
  });
  const asked = await state.boxes.acquire({ threadId: THREAD, projectId: "prj", kind: "linux", who: BY_COMMAND });
  const box = (await state.boxes.settled(asked))!;
  assert.equal(box.state, "ready", box.error ?? "");
  assert.equal(fake.inspect(box.guest!.ref).Config.Image, "bbbox-image/rust:build1");
  addImage(fake, "bbbox-image/rust:build2");
  current.build = "bbbox-image/rust:build2";
  await state.boxes.rebuild(THREAD, box.id, BY_COMMAND);
  assert.equal(fake.inspect(box.guest!.ref).Config.Image, "bbbox-image/rust:build2");
  assert.deepEqual((await state.boxes.find(box.id))?.image, { name: "rust", state: "baked", build: "build2", from: "bbbox-image/rust:build2" });
});

async function enrolledProjectBox(state: World) {
  const asked = await state.boxes.acquire({ threadId: THREAD, projectId: "prj", kind: "linux", who: BY_COMMAND });
  const box = (await state.boxes.settled(asked))!;
  assert.equal(box.state, "ready", box.error ?? "");
  const enrolled = await state.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: "host-worker", error: null } }));
  assert.ok(enrolled);
  return enrolled;
}

function watchProjectCommands(state: World, during: (step: string, run: () => Promise<RunResult>) => Promise<RunResult>): void {
  const transports = state.backend.transports.bind(state.backend);
  state.backend.transports = async (guest, kind) => {
    const found = await transports(guest, kind);
    const command = found.command!;
    const run = command.run.bind(command);
    command.run = (script, options) => {
      const step = script.match(/\/(setup|check)\.sh"/)?.[1];
      return step ? during(step, () => run(script, options)) : run(script, options);
    };
    return found;
  };
}

for (const failure of ["failed setup", "failed check", "cancellation during the check"] as const) {
  test(`a rebuild restores the original container and its project setup after ${failure}`, async () => {
    const fake = fakeDockerHost();
    const image = {
      kinds: ["linux"],
      script: 'echo original > "${BBBOX_IDENTITY_ROOT%/identity}/etc/project-tool"\n',
      check: 'test -s "${BBBOX_IDENTITY_ROOT%/identity}/etc/project-tool"\n',
      projects: ["prj"],
    };
    const abort = new AbortController();
    const reconnected: string[] = [];
    const state = worldOn(fake, ON, {
      image: (projectId, kind) => (projectId === "prj" && kind === "linux" ? { name: "rust", image } : null),
      baked: async () => null,
      reconnect: async (box) => {
        reconnected.push(fake.inspect(box.guest!.ref).Id);
      },
    });
    const box = await enrolledProjectBox(state);
    const ref = box.guest!.ref;
    const before = fake.inspect(ref);
    const layer = join(fake.root, "containers", ref, "etc");
    const tool = join(layer, "project-tool");
    const localFile = join(layer, "local-settings");
    assert.equal(box.image?.state, "done");
    assert.equal(readFileSync(tool, "utf8"), "original\n");
    writeFileSync(localFile, "kept");
    newBuild(fake, "bbbox/linux:1", "sha256:new-build");
    image.script = image.script.replace("original", "replacement");
    const failed = 'echo project command refused; exit 23\n';
    let message = /project command refused/;
    switch (failure) {
      case "failed setup":
        image.script += failed;
        break;
      case "failed check":
        image.check += failed;
        break;
      case "cancellation during the check":
        message = /cancelled during the project check/;
        watchProjectCommands(state, async (step, run) => {
          if (step === "check") abort.abort(new Error("cancelled during the project check"));
          abort.signal.throwIfAborted();
          return run();
        });
        break;
    }

    await assert.rejects(state.boxes.rebuild(THREAD, box.id, BY_COMMAND, abort.signal), message);

    const after = fake.inspect(ref);
    assert.equal(after.Id, before.Id);
    assert.equal(after.Image, before.Image);
    assert.equal(after.State.Status, "running");
    assert.equal(readFileSync(tool, "utf8"), "original\n");
    assert.equal(readFileSync(localFile, "utf8"), "kept");
    const restored = await state.boxes.get(THREAD, box.id);
    assert.equal(restored.state, "ready");
    assert.equal(restored.guest?.ref, ref);
    assert.deepEqual(restored.image, box.image);
    assert.deepEqual(restored.enrol, box.enrol);
    assert.deepEqual(reconnected, [before.Id]);
    assert.equal(existsSync(join(homeOf(fake, ref), ".bb-box-image")), false);
    assert.deepEqual(fake.containers(), [ref]);
  });
}

test("a rebuild of an unbaked project image waits for setup and check before ready, access and reconnect", async () => {
  const fake = fakeDockerHost();
  const image = { kinds: ["linux"], script: 'echo ran >>"$HOME/runs"\n', check: 'test -s "$HOME/runs"\n', projects: ["prj"] };
  const order: string[] = [];
  const state = worldOn(fake, ON, {
    image: (projectId, kind) => (projectId === "prj" && kind === "linux" ? { name: "rust", image } : null),
    baked: async () => null,
    reconnect: async (box) => {
      order.push(`reconnect ${box.state} ${box.image?.state}`);
    },
  });
  const box = await enrolledProjectBox(state);
  const ref = box.guest!.ref;
  assert.equal(readFileSync(join(homeOf(fake, ref), "runs"), "utf8"), "ran\n");
  newBuild(fake, "bbbox/linux:1", "sha256:new-build");
  const backend = state.backend as unknown as DockerBackend;
  const stop = backend.stop.bind(backend);
  let recordedBeforeStop: BoxRecord["rebuilding"];
  backend.stop = async (guest, stops) => {
    recordedBeforeStop = (await state.boxes.get(THREAD, box.id)).rebuilding;
    await stop(guest, stops);
  };
  const during: { step: string; ready: boolean; access: string }[] = [];
  watchProjectCommands(state, async (step, run) => {
    const current = await state.boxes.get(THREAD, box.id);
    const access = await state.boxes.reach(THREAD, box.id, async () => undefined).then(
      () => "available",
      (error: unknown) => error instanceof BoxError ? error.code : String(error),
    );
    during.push({ step, ready: current.state === "ready", access });
    const result = await run();
    order.push(step);
    return result;
  });

  const done = await state.boxes.rebuild(THREAD, box.id, BY_COMMAND);

  assert.deepEqual(during, [
    { step: "setup", ready: false, access: "not_ready" },
    { step: "check", ready: false, access: "not_ready" },
  ]);
  assert.deepEqual(order, ["setup", "check", "reconnect ready done"]);
  assert.ok(recordedBeforeStop?.phase === "checking");
  assert.equal(recordedBeforeStop.wasRunning, true);
  assert.ok(recordedBeforeStop.request.attempt);
  assert.equal(done.box.state, "ready");
  assert.equal(done.box.image?.state, "done");
  assert.equal(fake.inspect(ref).Image, "sha256:new-build");
  assert.deepEqual(fake.containers(), [ref]);
  const { result } = await state.boxes.reach(THREAD, box.id, (command) => command.run('cat "$HOME/runs"'));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "ran\nran\n");
});

const HOME_LABELS = (boxId: string) => ["--label", "bbbox.install=test", "--label", `bbbox.box=${boxId}`, "--label", "bbbox.home=true"];

function makeHomeVolume(fake: FakeDockerHost, boxId: string): string {
  const name = homeVolumeName(boxId);
  execFileSync(fake.binary, ["volume", "create", ...HOME_LABELS(boxId), name]);
  return name;
}

function copyHomeInto(fake: FakeDockerHost, ref: string, volume: string): void {
  const to = join(fake.root, "volume-homes", volume);
  mkdirSync(to, { recursive: true });
  execFileSync("sh", ["-c", 'tar -C "$1" -cpf - . | tar -C "$2" -xpf -', "copy", homeOf(fake, ref), to]);
}

test("a rebuild refuses a home volume that does not hold all of the container's home as it is now, and keeps the original container", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake, {});
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const id = fake.inspect(ref).Id;
  writeFileSync(join(homeOf(fake, ref), "early"), "kept");
  await state.boxes.stop(THREAD, box.id);
  const volume = makeHomeVolume(fake, box.id);
  copyHomeInto(fake, ref, volume);
  writeFileSync(join(homeOf(fake, ref), "late"), "written after the copy");

  const refused = await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));

  assert.equal(refused.code, "home_in_container");
  assert.match(refused.message, /does not hold all of it as it is now: .*late/);
  assert.equal(fake.inspect(ref).Id, id);
  assert.deepEqual(fake.containers(), [ref]);
  assert.equal(readFileSync(join(homeOf(fake, ref), "late"), "utf8"), "written after the copy");
  assert.equal((await state.boxes.get(THREAD, box.id)).state, "stopped");

  copyHomeInto(fake, ref, volume);
  const done = await state.boxes.rebuild(THREAD, box.id, BY_COMMAND);
  assert.equal(done.home, true);
  assert.equal(readFileSync(join(homeOf(fake, ref), "late"), "utf8"), "written after the copy");
});

for (const refusal of ["its home is in its container", "its home is in its container beside a volume made for it", "its image is missing", "its project image is no longer set", "Docker in boxes was turned off"] as const) {
  test(`a rebuild refused because ${refusal} never stops the running box`, async () => {
    const fake = fakeDockerHost();
    const fields: Record<string, FieldValue> = refusal.startsWith("its home") ? {} : { ...ON };
    let hasImage = true;
    const image = { kinds: ["linux"], script: "true\n", projects: ["prj"] };
    const state = world({
      markersOn: false,
      boxDeps: { image: (projectId, kind) => (hasImage && projectId === "prj" && kind === "linux" ? { name: "rust", image } : null), baked: async () => null },
      backend: (storage) => new DockerBackend(dockerConfig(fields), testContext(storage, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }) as never,
    });
    const box = refusal === "its project image is no longer set" ? await enrolledProjectBox(state) : await readyBox(state);
    const expected = { code: "home_in_container" };
    if (refusal.includes("beside a volume")) makeHomeVolume(fake, box.id);
    if (refusal === "its image is missing") {
      expected.code = "no_image";
      writeFileSync(join(fake.root, "images.json"), "{}");
    }
    if (refusal === "its project image is no longer set") {
      expected.code = "failed";
      hasImage = false;
    }
    if (refusal === "Docker in boxes was turned off") {
      expected.code = "volume_not_remounted";
      fields.privileged = false;
      await state.restart();
    }
    const before = fake.calls().length;

    const refused = await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));

    assert.equal(refused.code, expected.code, refused.message);
    assert.deepEqual(fake.calls().slice(before).filter((args) => ["stop", "kill", "start", "rename", "create", "rm"].includes(args[1]!)), []);
    const after = await state.boxes.get(THREAD, box.id);
    assert.equal(after.state, "ready");
    assert.equal(after.rebuilding ?? null, null);
  });
}

test("a home volume that could not be deleted with its machine is deleted by a later sweep", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await machine(state);
  const name = homeVolumeName(box.id);
  execFileSync(fake.binary, ["container", "create", "--name", "backup", "--cpus", "1", "--memory", "1024m", "--network", "bbbox", "--volume", `${name}:/from:ro`, "bbbox/linux:1"]);

  const left = await state.boxes.release(OPERATOR, box.id, "removed", BY_COMMAND, { deleteHome: true });
  assert.equal(left?.state, "releasing");
  assert.deepEqual(homes(fake), [name]);
  await state.restart();
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(box.id))?.state, "releasing", "it waits while the volume is in use");

  execFileSync(fake.binary, ["container", "rm", "--force", "backup"]);
  await state.boxes.sweep();
  assert.deepEqual(homes(fake), []);
  assert.equal(await state.boxes.find(box.id), null);
});

test("a spare made before the home volume was turned on, or off, does not match the settings, so no box is made from it", async () => {
  const fake = fakeDockerHost();
  const without = await backendOn(fake, {}).acquire(BOX, null, hooks, signal());
  const having = await backendOn(fake).acquire({ ...BOX, boxId: "bx000000000002" }, null, hooks, signal());
  const answers = async (fields: Record<string, FieldValue>) => [await backendOn(fake, fields).spareMatchesSettings(without), await backendOn(fake, fields).spareMatchesSettings(having)].map((answer) => answer.is);
  assert.deepEqual(await answers({}), ["matches", "mismatch"]);
  assert.deepEqual(await answers(ON), ["mismatch", "matches"]);
});

test("a failed project setup in a rebuild leaves the box user's own files in the home, whatever their name", async () => {
  const fake = fakeDockerHost();
  const image = { kinds: ["linux"], script: "true\n", check: "true\n", projects: ["prj"] };
  const state = worldOn(fake, ON, { image: (projectId, kind) => (projectId === "prj" && kind === "linux" ? { name: "rust", image } : null), baked: async () => null });
  const box = await enrolledProjectBox(state);
  const home = homeOf(fake, box.guest!.ref);
  mkdirSync(join(home, ".bb-box-image"), { recursive: true });
  writeFileSync(join(home, ".bb-box-image", "mine"), "kept");
  image.check = "exit 9\n";
  await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));
  assert.equal(readFileSync(join(home, ".bb-box-image", "mine"), "utf8"), "kept");
  assert.deepEqual(readdirSync(home).filter((name) => name.startsWith(".bb-box-image")), [".bb-box-image"]);
});

test("a rebuild whose box is released while the original goes says it was released", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const backend = state.backend as unknown as DockerBackend;
  const end = backend.endRebuild.bind(backend);
  let released: Promise<unknown> = Promise.resolve();
  backend.endRebuild = async (guest, request, outcome, stops) => {
    released = state.boxes.release(THREAD, box.id, "done", BY_COMMAND);
    while ((await state.boxes.find(box.id))?.state !== "releasing") await new Promise((resolve) => setImmediate(resolve));
    return end(guest, request, outcome, stops);
  };
  const refused = await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));
  await released;
  assert.equal(refused.code, "released");
  assert.deepEqual(fake.containers(), []);
  assert.deepEqual(homes(fake), []);
});

test("a box without a home volume is reached by its container's name, so one made again outside BB Box still works", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake, {});
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const first = fake.inspect(ref);
  const created = fake.calls().find((args) => args[0] === "container" && args[1] === "create" && args.includes(ref))!;
  execFileSync(fake.binary, ["container", "rm", "--force", ref]);
  execFileSync(fake.binary, created);
  execFileSync(fake.binary, ["container", "start", ref]);
  assert.notEqual(fake.inspect(ref).Id, first.Id);
  await state.boxes.sweep();

  const said = async () => (await state.boxes.reach(THREAD, box.id, (command) => command.run("echo works"))).result.stdout;
  assert.equal(await said(), "works\n");
  await state.boxes.stop(THREAD, box.id);
  assert.equal((await state.boxes.start(THREAD, box.id)).state, "ready");
  assert.equal(await said(), "works\n");
});

test("a rebuilt box whose record names no container ID, as an older version writes it, stops, starts and rebuilds", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  await state.boxes.rebuild(THREAD, box.id, BY_COMMAND);
  await state.boxes.update(box, (current) => ({ guest: { ...current.guest!, data: { box: box.id } } }));
  await state.restart();
  await state.boxes.sweep();
  await state.boxes.stop(THREAD, box.id);
  assert.equal((await state.boxes.start(THREAD, box.id)).state, "ready");
  assert.equal((await state.boxes.rebuild(THREAD, box.id, BY_COMMAND)).box.state, "ready");
  assert.deepEqual(fake.containers(), [box.guest!.ref]);
});

test("commands of a box recorded before container IDs inspect nothing first", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake, {});
  const guest = await backend.acquire(BOX, null, hooks, signal());
  const before = fake.calls().length;
  await backend.transports({ ...guest, data: { box: BOX.boxId } }, BOX.kind);
  assert.deepEqual(fake.calls().slice(before), []);
});

test("no snapshot of a box with a home volume is taken, and none is restored onto one", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const taken = await rejection(state.snapshots.take(COMMAND, box, standing(box), { name: "A" }));
  assert.equal(taken.message.includes(HOME_VOLUME_REFUSAL), true, taken.message);

  fake.set({ snapshotMounts: [] });
  const target = (await state.snapshots.take(COMMAND, box, standing(box), { name: "earlier" })).snapshot!;
  fake.set({ snapshotMounts: null });
  const restored = await rejection(state.snapshots.restore(COMMAND, box, standing(box), target.id));
  assert.equal(restored.message.includes(HOME_VOLUME_REFUSAL), true, restored.message);
});

test("a fork of an older snapshot mounts no home volume and makes none, with the field on", async () => {
  const fake = fakeDockerHost();
  fake.withIdentityReset("bbbox/linux:1");
  const state = world({ backend: (storage) => new DockerBackend(dockerConfig(ON), testContext(storage, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }) as never });
  const box = await readyBox(state);
  fake.set({ snapshotMounts: [] });
  const target = (await state.snapshots.take(COMMAND, box, standing(box), { name: "earlier" })).snapshot!;
  fake.set({ snapshotMounts: null });
  const result = await state.snapshots.fork(COMMAND, box, standing(box), target.id, { name: "fork" });
  const fork = await state.boxes.settled(result.box!);
  assert.equal(fork?.state, "ready", fork?.error ?? "");
  assert.equal(homeMount(fake, fork!.guest!.ref), undefined);
  assert.deepEqual(homes(fake), [homeVolumeName(box.id)]);
});

test("the image scripts put nothing in the box user's home beyond the seed folders", () => {
  const scripts = ["setup/docker/customize.sh", "setup/docker/Dockerfile"].map((path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")).join("\n");
  const writes = scripts.split("\n").filter((line) => /\/home\/box\//.test(line) && !/\/home\/box\/\.(npm|cache)\b|rm -rf/.test(line));
  assert.deepEqual(writes, [], "image steps that write under /home/box");
});

test("a box error carries a stable code for each rebuild refusal", () => {
  for (const code of ["in_use", "unsupported", "no_image", "home_in_container", "volume_not_remounted", "not_found", "not_ready"] as const) assert.equal(new BoxError(code, "x").code, code);
});

function labelImage(fake: FakeDockerHost, image: string, from: string, over: Record<string, string | null>): void {
  const path = join(fake.root, "images.json");
  const images = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, string>>;
  const labels: Record<string, string> = { ...images[from]!, "bbbox.image-record": JSON.stringify({ contract: 1, image: "standard", kind: "linux", arch: "x86_64", build: "build.old", built: "2020-01-01T00:00:00Z", os: "Ubuntu 24.04.5 LTS", tools: {} }) };
  for (const [key, value] of Object.entries(over)) if (value === null) delete labels[key];
  else labels[key] = value;
  writeFileSync(path, JSON.stringify({ ...images, [image]: labels }));
}

const ONLY_LINUX = { "desktop-image": "", "wayland-desktop-image": "" };

test("an image BB Box did not build, inherited labels and all, is listed as built elsewhere, so baking can use it and no refresh rebuilds or retags it", async () => {
  const fake = fakeDockerHost();
  labelImage(fake, CUSTOM, "bbbox/linux:1", { "bbbox.built-as": "bbbox/linux:1" });
  const custom = backendOn(fake, { ...ONLY_LINUX, "linux-image": CUSTOM });
  assert.deepEqual((await custom.images!.list(signal())).builds.map((build) => [build.ref, build.current, build.builtElsewhere]), [[CUSTOM, true, true]]);

  const standard = backendOn(fake, ONLY_LINUX);
  assert.deepEqual((await standard.images!.list(signal())).builds.map((build) => [build.ref, build.current]), [["bbbox/linux:1", true]]);
  labelImage(fake, "bbbox/linux:1", "bbbox/linux:1", { "bbbox.built-as": "bbbox/linux:1" });
  assert.deepEqual((await standard.images!.list(signal())).builds.map((build) => build.ref), ["bbbox/linux:1"], "an image labelled with its own name is BB Box's");
  assert.ok(!fake.calls().some((args) => args[0] === "image" && ["tag", "rm", "build"].includes(args[1]!)), "nothing was retagged or removed");
});

test("an image labelled with its configured name is BB Box's, however Docker spells that name", async () => {
  for (const [label, configured] of [[CUSTOM, CUSTOM], ["example.com/worker", "example.com/worker:latest"], ["docker.io/acme/worker:1", "acme/worker:1"], ["library/worker:1", "worker:1"]] as const) {
    const fake = fakeDockerHost();
    labelImage(fake, configured, "bbbox/linux:1", { "bbbox.built-as": label });
    assert.deepEqual((await backendOn(fake, { ...ONLY_LINUX, "linux-image": configured }).images!.list(signal())).builds.map((build) => [build.ref, build.builtElsewhere]), [[configured, undefined]], label);
  }
});

test("an image with no label is BB Box's whatever its name, so it is refreshed and judged as before the label", async () => {
  const fake = fakeDockerHost();
  labelImage(fake, CUSTOM, "bbbox/linux:1", {});
  const backend = backendOn(fake, { ...ONLY_LINUX, "linux-image": CUSTOM });
  assert.deepEqual((await backend.images!.list(signal())).builds.map((build) => [build.ref, build.builtElsewhere]), [[CUSTOM, undefined]]);
  const check = (await backend.doctor(signal())).checks.find((each) => each.id === `image.${CUSTOM}`)!;
  assert.notEqual(check.status, "ok", check.detail);
  assert.doesNotMatch(check.detail, /did not build/);
});

test("a refresh of an image under a name of its own labels the new build with that name, so it stays BB Box's", async () => {
  const fake = fakeDockerHost();
  labelImage(fake, CUSTOM, "bbbox/linux:1", {});
  const backend = new DockerBackend(dockerConfig({ ...ONLY_LINUX, "linux-image": CUSTOM }), testContext(), {
    binary: fake.binary,
    script: async (_script, args) => {
      labelImage(fake, args[args.indexOf("--tag") + 1]!, CUSTOM, { "bbbox.built-as": args[args.indexOf("--built-as") + 1]! });
      return 0;
    },
  });
  const [current] = (await backend.images.list(signal())).builds;
  const built = await backend.images.build!(current!, "/plugin/setup", { bbUrl: null, log: () => {}, signal: signal() });
  await backend.images.replace(built, current!, signal());
  assert.deepEqual((await backend.images.list(signal())).builds.map((build) => [build.ref, build.builtElsewhere]), [[CUSTOM, undefined]]);
});

const STANDARD = "bbbox/linux:1";

function builtByTheScript(fake: FakeDockerHost, image: string, builtAs: string): void {
  labelImage(fake, image, STANDARD, { "bbbox.built-as": builtAs });
  const contents = execFileSync(fake.binary, ["image", "inspect", "--format", `{{.Size}} {{json .Config.Labels}}\n${IMAGE_CONTENTS_FORMAT}`, image], { encoding: "utf8" }).trim().split("\n")[1]!;
  labelImage(fake, image, image, { "bbbox.built-as": builtAs, "bbbox.built-contents": createHash("sha256").update(contents).digest("hex") });
}

function customBuiltFrom(fake: FakeDockerHost, image: string, standard: string): void {
  labelImage(fake, image, standard, { ...labelsOf(fake, standard), "com.example.tools": "added" });
}

function labelsOf(fake: FakeDockerHost, image: string): Record<string, string> {
  return (JSON.parse(readFileSync(join(fake.root, "images.json"), "utf8")) as Record<string, Record<string, string>>)[image]!;
}

function refreshingBackend(fake: FakeDockerHost, during: () => void = () => {}) {
  return new DockerBackend(dockerConfig({ ...ONLY_LINUX, "linux-image": CUSTOM }), testContext(), {
    binary: fake.binary,
    readyTimeoutMs: 2_000,
    script: async (_script, args) => {
      builtByTheScript(fake, args[args.indexOf("--tag") + 1]!, args[args.indexOf("--built-as") + 1]!);
      during();
      return 0;
    },
  });
}

async function refreshLinux(backend: DockerBackend) {
  const [current] = (await backend.images.list(signal())).builds;
  const built = await backend.images.build!(current!, "/plugin/setup", { bbUrl: null, log: () => {}, signal: signal() });
  return backend.images.replace(built, current!, signal());
}

test("a standard image under another name from docker tag is refreshed and judged as BB Box's, also once its first name is gone, and one built on it is not", async () => {
  const fake = fakeDockerHost();
  builtByTheScript(fake, STANDARD, STANDARD);
  execFileSync(fake.binary, ["image", "tag", STANDARD, CUSTOM]);
  const backend = refreshingBackend(fake);
  const listed = async () => (await backend.images.list(signal())).builds.map((build) => [build.ref, build.builtElsewhere]);
  assert.deepEqual(await listed(), [[CUSTOM, undefined]]);
  const check = (await backend.doctor(signal())).checks.find((each) => each.id === `image.${CUSTOM}`)!;
  assert.doesNotMatch(check.detail, /did not build/);

  customBuiltFrom(fake, CUSTOM, STANDARD);
  assert.deepEqual(await listed(), [[CUSTOM, true]]);

  execFileSync(fake.binary, ["image", "tag", STANDARD, CUSTOM]);
  execFileSync(fake.binary, ["image", "rm", STANDARD]);
  assert.deepEqual(await listed(), [[CUSTOM, undefined]]);
});

test("a refresh of a renamed standard image moves that name alone, and leaves the first name on the old build", async () => {
  const fake = fakeDockerHost();
  builtByTheScript(fake, STANDARD, STANDARD);
  execFileSync(fake.binary, ["image", "tag", STANDARD, CUSTOM]);

  await refreshLinux(refreshingBackend(fake));

  assert.equal(labelsOf(fake, CUSTOM)["bbbox.built-as"], CUSTOM);
  assert.equal(labelsOf(fake, STANDARD)["bbbox.built-as"], STANDARD);
});

test("a refresh removes no image when Docker does not say what names the old build has", async () => {
  const fake = fakeDockerHost({ failTagRead: true });
  builtByTheScript(fake, STANDARD, STANDARD);
  execFileSync(fake.binary, ["image", "tag", STANDARD, CUSTOM]);

  await refreshLinux(refreshingBackend(fake));

  assert.equal(labelsOf(fake, STANDARD)["bbbox.built-as"], STANDARD);
});

test("an image built on BB Box's own build and given that build's name is custom", async () => {
  const fake = fakeDockerHost();
  builtByTheScript(fake, CUSTOM, CUSTOM);
  customBuiltFrom(fake, CUSTOM, CUSTOM);
  assert.deepEqual((await refreshingBackend(fake).images.list(signal())).builds.map((build) => [build.ref, build.builtElsewhere]), [[CUSTOM, true]]);
});

test("a refresh leaves a custom image that took the name while the new build ran", async () => {
  const fake = fakeDockerHost();
  builtByTheScript(fake, STANDARD, STANDARD);
  execFileSync(fake.binary, ["image", "tag", STANDARD, CUSTOM]);
  const backend = refreshingBackend(fake, () => customBuiltFrom(fake, CUSTOM, STANDARD));

  await assert.rejects(refreshLinux(backend), /example\.com\/worker:1 on .* was replaced during its refresh by one BB Box did not build, so BB Box left it/);

  assert.equal(labelsOf(fake, CUSTOM)["com.example.tools"], "added");
});

test("the doctor judges an image BB Box built by its age, and one it did not build only by the labels every image keeps", async () => {
  const fake = fakeDockerHost();
  labelImage(fake, "bbbox/linux:1", "bbbox/linux:1", {});
  labelImage(fake, CUSTOM, "bbbox/linux:1", { "bbbox.built-as": "bbbox/linux:1" });
  const checkOf = async (image: string) => (await backendOn(fake, { ...ONLY_LINUX, "linux-image": image }).doctor(signal())).checks.find((check) => check.id === `image.${image}`)!;

  const standard = await checkOf("bbbox/linux:1");
  assert.notEqual(standard.status, "ok", standard.detail);
  const custom = await checkOf(CUSTOM);
  assert.equal(custom.status, "ok", custom.detail);
  assert.match(custom.detail, /never rebuilds, retags or judges it/);
  assert.doesNotMatch(custom.detail, /days|older|pins/);

  labelImage(fake, "example.com/nolabels:1", "bbbox/linux:1", { "bbbox.built-as": "bbbox/linux:1", "bbbox.image-version": null, "bbbox.fork-hold": null });
  const lacking = await checkOf("example.com/nolabels:1");
  assert.equal(lacking.status, "fail");
  assert.match(lacking.detail, /lacks the label bbbox\.image-version and bbbox\.fork-hold/);
  labelImage(fake, "example.com/nohold:1", "bbbox/linux:1", { "bbbox.built-as": "bbbox/linux:1", "bbbox.fork-hold": null });
  const noHold = await checkOf("example.com/nohold:1");
  assert.equal(noHold.status, "ok");
  assert.match(noHold.detail, /fork of a box on it is refused/);
});

test("a box is made on exactly the configured tag, and the standard tag moving changes nothing for it", async () => {
  const fake = fakeDockerHost();
  addImage(fake, CUSTOM);
  const guest = await backendOn(fake, { ...ON, "linux-image": CUSTOM }).acquire(BOX, null, hooks, signal());
  assert.equal(fake.inspect(guest.ref).Config.Image, CUSTOM);
  const create = fake.calls().find((args) => args[0] === "container" && args[1] === "create")!;
  assert.equal(create.at(-2), CUSTOM);
});

test("a rebuild refuses a home volume that holds a file the container's home no longer has, as after a second copy over the first", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake, {});
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  mkdirSync(join(homeOf(fake, ref), ".config"), { recursive: true });
  writeFileSync(join(homeOf(fake, ref), ".config", "old.conf"), "old");
  await state.boxes.stop(THREAD, box.id);
  const volume = makeHomeVolume(fake, box.id);
  copyHomeInto(fake, ref, volume);
  rmSync(join(homeOf(fake, ref), ".config", "old.conf"));
  copyHomeInto(fake, ref, volume);
  const copied = join(fake.root, "volume-homes", volume);
  utimesSync(join(homeOf(fake, ref), ".config"), new Date(0), new Date(0));
  utimesSync(join(copied, ".config"), new Date(0), new Date(0));

  const refused = await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));

  assert.equal(refused.code, "home_in_container");
  assert.match(refused.message, /old\.conf: only in the volume/);
  assert.equal((await state.boxes.get(THREAD, box.id)).state, "stopped");
  rmSync(join(copied, ".config", "old.conf"));
  utimesSync(join(copied, ".config"), new Date(0), new Date(0));
  assert.equal((await state.boxes.rebuild(THREAD, box.id, BY_COMMAND)).home, true);
});

test("a rebuild never starts a second container on the volumes of an original that runs although BB Box had the box stopped", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const id = fake.inspect(ref).Id;
  await state.boxes.stop(THREAD, box.id);
  execFileSync(fake.binary, ["container", "start", ref]);
  const creates = () => fake.calls().filter((args) => args[0] === "container" && args[1] === "create").length;
  const created = creates();

  const refused = await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));

  assert.equal(refused.code, "not_ready", refused.message);
  assert.equal(creates(), created);
  assert.equal(fake.inspect(ref).Id, id);
  assert.equal(fake.inspect(ref).State.Status, "running");
  assert.deepEqual(fake.containers(), [ref]);
});

const DESKTOP = "bbbox/linux-desktop:1";

function relabel(fake: FakeDockerHost, image: string, labels: Record<string, string | null>): void {
  const path = join(fake.root, "images.json");
  const images = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, string>>;
  const next = { ...images[image]! };
  for (const [key, value] of Object.entries(labels)) if (value === null) delete next[key];
  else next[key] = value;
  writeFileSync(path, JSON.stringify({ ...images, [image]: next }));
}

async function desktopWithDockerData() {
  const device = "nvidia.com/gpu=GPU-11111111-2222-3333-4444-555555555555";
  const fake = fakeDockerHost({ gpus: [device], cards: [{ index: 0, uuid: "GPU-11111111-2222-3333-4444-555555555555", device, name: "NVIDIA GeForce RTX 4070", totalMiB: 12282, usedMiB: 10, freeMiB: 12000 }] });
  relabel(fake, DESKTOP, { "bbbox.gpu-bus-id": "1" });
  const backend = backendOn(fake, { ...ON, gpus: true });
  const request = { ...BOX, kind: "linux-desktop", size: { ...BOX.size, gpu: "shared" as const } };
  const guest = await backend.acquire(request, null, hooks, signal());
  await backend.stop(guest, signal());
  return { fake, backend, guest, request: { ...request, attempt: ATTEMPT } };
}

test("a GPU desktop's rebuild onto an image that cannot give it Docker is refused, whatever the backend last saw of the image", async () => {
  const { fake, backend, guest, request } = await desktopWithDockerData();
  const id = fake.inspect(guest.ref).Id;
  assert.ok(fake.inspect(guest.ref).HostConfig.Mounts!.some((mount) => mount.Target === "/var/lib/docker"));
  relabel(fake, DESKTOP, { "bbbox.gpu-bus-id": null });

  await assert.rejects(backend.rebuild(guest, request, signal()), /cannot give a GPU desktop Docker/);

  assert.equal(fake.inspect(guest.ref).Id, id);
});

test("a GPU desktop's rebuild by a backend that has not read its image keeps its Docker data", async () => {
  const { fake, guest, request } = await desktopWithDockerData();
  const restarted = backendOn(fake, { ...ON, gpus: true });
  const rebuilt = await restarted.rebuild(guest, request, signal());
  assert.ok(fake.inspect(rebuilt.guest.ref).HostConfig.Mounts!.some((mount) => mount.Target === "/var/lib/docker"));
});

test("each build of a custom image is another build to bake on, though it inherits the standard image's record", async () => {
  const fake = fakeDockerHost();
  labelImage(fake, CUSTOM, "bbbox/linux:1", { "bbbox.built-as": "bbbox/linux:1" });
  const backend = backendOn(fake, { ...ONLY_LINUX, "linux-image": CUSTOM });
  const buildNow = async () => (await backend.images!.list(signal())).builds[0]!.build;
  newBuild(fake, CUSTOM, `sha256:${"1".repeat(64)}`);
  const first = await buildNow();
  newBuild(fake, CUSTOM, `sha256:${"2".repeat(64)}`);
  assert.equal(first, "build.old+111111111111");
  assert.equal(await buildNow(), "build.old+222222222222");
});

test("every Docker guest path records homeVolume, and sweep fills it in after a restart", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const withVolume = await machine(state);
  assert.equal(withVolume.guest?.homeVolume, homeVolumeName(withVolume.id));
  assert.equal(withVolume.guest?.data?.home, "volume");

  const { homeVolume: _dropped, ...withoutField } = withVolume.guest!;
  const legacyData = { ...withoutField.data };
  delete legacyData.home;
  await state.boxes.update(withVolume, () => ({ guest: { ...withoutField, data: legacyData } }));
  const beforeSweep = (await state.boxes.find(withVolume.id))!;
  assert.equal(beforeSweep.guest?.homeVolume, undefined);
  await state.boxes.sweep();
  const afterSweep = (await state.boxes.find(withVolume.id))!;
  assert.equal(afterSweep.guest?.homeVolume, homeVolumeName(withVolume.id));

  newBuild(fake, "bbbox/linux:1", "sha256:rebuilt-home");
  const rebuilt = await state.boxes.rebuild(OPERATOR, withVolume.id, BY_COMMAND);
  assert.equal(rebuilt.box.guest?.homeVolume, homeVolumeName(withVolume.id));

  const offState = worldOn(fake, { "home-volume": false });
  const withoutVolume = await machine(offState);
  assert.equal(withoutVolume.guest?.homeVolume, null);
});

test("a manual retry without deleteHome clears a failed deleteHome attempt and keeps the home volume", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const box = await machine(state);
  const name = homeVolumeName(box.id);
  execFileSync(fake.binary, ["container", "create", "--name", "backup", "--cpus", "1", "--memory", "1024m", "--network", "bbbox", "--volume", `${name}:/from:ro`, "bbbox/linux:1"]);

  const failed = await state.boxes.release(OPERATOR, box.id, "removed", BY_COMMAND, { deleteHome: true });
  assert.equal(failed?.state, "releasing");
  assert.equal(failed?.deleteHome, true);
  assert.deepEqual(homes(fake), [name]);

  execFileSync(fake.binary, ["container", "rm", "--force", "backup"]);
  const retried = await state.boxes.release(OPERATOR, box.id, "removed again", BY_COMMAND, { deleteHome: false });
  assert.equal(retried, null);
  assert.deepEqual(homes(fake), [name]);
  assert.equal(await state.boxes.find(box.id), null);
});

test("an anonymous VOLUME at /home/box is never reported as a kept home volume on acquire, held or legacy backfill", async () => {
  const fake = fakeDockerHost();
  writeFileSync(join(fake.root, "image-volumes.json"), JSON.stringify({ "bbbox/linux:1": ["/home/box"] }));
  const state = worldOn(fake, { "home-volume": false });
  const box = await machine(state);
  const inspected = fake.inspect(box.guest!.ref);
  const anonymous = inspected.HostConfig.Mounts!.find((mount) => mount.Target === "/home/box");
  assert.ok(anonymous && anonymous.Name !== homeVolumeName(box.id));
  assert.equal(box.guest?.homeVolume, null);
  assert.equal(box.guest?.data?.home, undefined);

  const backend = backendOn(fake, { "home-volume": false });
  const [held] = await backend.held(signal());
  assert.equal(held?.homeVolume, null);
  assert.equal(held?.data?.home, undefined);

  const { homeVolume: _dropped, ...legacyGuest } = box.guest!;
  await state.boxes.update(box, () => ({ guest: { ...legacyGuest, data: { ...legacyGuest.data, home: "volume" } } }));
  assert.equal(backend.homeVolume((await state.boxes.find(box.id))!.guest!), undefined);
  assert.equal(await backend.homeVolumeNow((await state.boxes.find(box.id))!.guest!, box.id, signal()), null);

  await state.boxes.sweep();
  const afterSweep = (await state.boxes.find(box.id))!;
  assert.equal(afterSweep.guest?.homeVolume, null);

  await state.boxes.release(OPERATOR, box.id, "removed", BY_COMMAND, { deleteHome: false });
  assert.ok(!(anonymous.Name! in volumes(fake)));
});

test("an unchecked retry during an in-progress sweep keeps the home volume, and a conflicting retry after deletion starts is refused", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const backend = state.backend as unknown as DockerBackend;

  const first = await machine(state);
  const firstVolume = homeVolumeName(first.id);
  execFileSync(fake.binary, ["container", "create", "--name", "backup-1", "--cpus", "1", "--memory", "1024m", "--network", "bbbox", "--volume", `${firstVolume}:/from:ro`, "bbbox/linux:1"]);

  const failedFirst = await state.boxes.release(OPERATOR, first.id, "removed", BY_COMMAND, { deleteHome: true });
  assert.equal(failedFirst?.state, "releasing");
  assert.equal(failedFirst?.deleteHome, true);
  assert.deepEqual(homes(fake), [firstVolume]);

  const originalPower = backend.power.bind(backend);
  let powerEntered!: () => void;
  const waitingInPower = new Promise<void>((resolve) => {
    powerEntered = resolve;
  });
  let resumePower!: () => void;
  const powerGate = new Promise<void>((resolve) => {
    resumePower = resolve;
  });
  let heldPowerOnce = false;
  backend.power = async (guest, stops) => {
    if (!heldPowerOnce && guest.ref === first.guest!.ref) {
      heldPowerOnce = true;
      powerEntered();
      await powerGate;
    }
    return originalPower(guest, stops);
  };

  const sweepFirst = state.boxes.sweep();
  await waitingInPower;

  const uncheckedRetry = state.boxes.release(OPERATOR, first.id, "removed again", BY_COMMAND, { deleteHome: false });
  while ((await state.boxes.find(first.id))?.deleteHome !== false) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  execFileSync(fake.binary, ["container", "rm", "--force", "backup-1"]);
  resumePower();

  const [retriedResult] = await Promise.all([uncheckedRetry, sweepFirst]);
  backend.power = originalPower;
  assert.equal(retriedResult, null);
  assert.equal(await state.boxes.find(first.id), null);
  assert.ok(homes(fake).includes(firstVolume), "home volume was kept when unchecked retry arrived before deletion started");

  const second = await machine(state);
  const secondVolume = homeVolumeName(second.id);
  execFileSync(fake.binary, ["container", "create", "--name", "backup-2", "--cpus", "1", "--memory", "1024m", "--network", "bbbox", "--volume", `${secondVolume}:/from:ro`, "bbbox/linux:1"]);

  const failedSecond = await state.boxes.release(OPERATOR, second.id, "removed", BY_COMMAND, { deleteHome: true });
  assert.equal(failedSecond?.state, "releasing");
  execFileSync(fake.binary, ["container", "rm", "--force", "backup-2"]);

  const originalReleaseStorage = backend.releaseStorage.bind(backend);
  let storageEntered!: () => void;
  const waitingInStorage = new Promise<void>((resolve) => {
    storageEntered = resolve;
  });
  let resumeStorage!: () => void;
  const storageGate = new Promise<void>((resolve) => {
    resumeStorage = resolve;
  });
  let heldStorageOnce = false;
  backend.releaseStorage = async (guest, releaseHooks) => {
    if (!heldStorageOnce && guest.ref === second.guest!.ref) {
      heldStorageOnce = true;
      assert.equal(releaseHooks?.home, "delete");
      storageEntered();
      await storageGate;
    }
    return originalReleaseStorage(guest, releaseHooks);
  };

  const sweepSecond = state.boxes.sweep();
  await waitingInStorage;

  await assert.rejects(
    state.boxes.release(OPERATOR, second.id, "removed again", BY_COMMAND, { deleteHome: false }),
    (error: unknown) =>
      error instanceof BoxError &&
      error.code === "not_ready" &&
      error.message.includes("Wait for that removal to finish") &&
      typeof error.agentMessage === "string" &&
      !error.agentMessage.includes("Wait"),
  );
  resumeStorage();
  await sweepSecond;
  backend.releaseStorage = originalReleaseStorage;
  assert.ok(!homes(fake).includes(secondVolume), "in-flight deletion finished");
});

test("held runs no volume command without home mounts, uses one labelled volume ls otherwise, and survives a failed volume ls", async () => {
  const fake = fakeDockerHost();
  const offState = worldOn(fake, { "home-volume": false });
  await machine(offState);
  await machine(offState);
  const offBackend = offState.backend as unknown as DockerBackend;
  const beforeOff = fake.calls().length;
  const offHeld = await offBackend.held(signal());
  const offVolumeCalls = fake.calls().slice(beforeOff).filter((call) => call[0] === "volume");
  assert.equal(offHeld.length, 2);
  assert.deepEqual(offVolumeCalls, []);
  for (const each of offHeld) assert.equal(each.homeVolume, null);

  const onFake = fakeDockerHost();
  const onState = worldOn(onFake, { "home-volume": true });
  const first = await machine(onState);
  const second = await machine(onState);
  const onBackend = onState.backend as unknown as DockerBackend;
  const beforeOn = onFake.calls().length;
  const onHeld = await onBackend.held(signal());
  const onVolumeCalls = onFake.calls().slice(beforeOn).filter((call) => call[0] === "volume");
  assert.equal(onHeld.length, 2);
  assert.equal(onVolumeCalls.length, 1);
  assert.equal(onVolumeCalls[0]?.[1], "ls");
  assert.deepEqual(
    onHeld.map((each) => each.homeVolume).sort(),
    [homeVolumeName(first.id), homeVolumeName(second.id)].sort(),
  );

  onFake.set({ failVolumeList: true });
  const failedHeld = await onBackend.held(signal());
  assert.equal(failedHeld.length, 2);
  for (const each of failedHeld) assert.equal(each.homeVolume, undefined);
  const { homeVolume: _dropped, ...unknownGuest } = first.guest!;
  await onState.boxes.update(first, () => ({ guest: unknownGuest }));
  await onState.boxes.sweep();
  assert.equal((await onState.boxes.find(first.id))?.guest?.homeVolume, undefined);
  assert.equal((await onState.boxes.find(second.id))?.guest?.homeVolume, homeVolumeName(second.id));
});
