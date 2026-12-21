import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DockerBackend } from "../src/backends/docker/backend.ts";
import { createArgs, homeVolumeName, type BoxContainerSettings } from "../src/backends/docker/box-container.ts";
import { parseDockerPart } from "../src/backends/docker/config.ts";
import { HOME_VOLUME_REFUSAL } from "../src/backends/docker/snapshots.ts";
import type { AcquireHooks, BoxIdentity, FieldValue, ReleaseHooks } from "../src/backends/types.ts";
import { BoxError, OPERATOR, SPARES, type BoxesDeps } from "../src/core/boxes.ts";
import { BY_COMMAND } from "../src/core/box-log.ts";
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

function worldOn(fake: FakeDockerHost, fields: Record<string, FieldValue> = ON, images?: Pick<BoxesDeps, "image" | "baked">): World {
  return world({ markersOn: false, ...(images ? { images } : {}), backend: (storage) => new DockerBackend(dockerConfig(fields), testContext(storage, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }) as never });
}

async function machine(state: World) {
  const box = await state.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", who: BY_COMMAND });
  const settled = await state.boxes.settled(box);
  assert.equal(settled?.state, "ready", settled?.error ?? "");
  return settled!;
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

test("the doctor lists a kept home volume with its size, and not one a box holds", async () => {
  const fake = fakeDockerHost();
  const state = worldOn(fake);
  const gone = await machine(state);
  const held = await machine(state);
  await state.boxes.release(OPERATOR, gone.id, "removed", BY_COMMAND);
  const check = (await backendOn(fake).doctor(signal())).checks.find((each) => each.id === "docker.home-volumes");
  assert.ok(check, "a check for kept home volumes");
  assert.equal(check.status, "warn");
  assert.ok(check.detail.includes(`${homeVolumeName(gone.id)} (0.0 GiB)`), check.detail);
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
  assert.deepEqual(after.Config.Labels, before.Config.Labels);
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

test("a rebuild onto an image that does not start puts the old image back, started, with its home and marker, and says so", async () => {
  const fake = fakeDockerHost();
  const state = markersOn(fake);
  const box = await readyBox(state);
  const ref = box.guest!.ref;
  const before = fake.inspect(ref);
  writeFileSync(join(homeOf(fake, ref), "mine"), "kept");
  newBuild(fake, "bbbox/linux:1", "sha256:broken");
  fake.set({ failStartImage: "^sha256:broken$" });

  const refused = await rejection(state.boxes.rebuild(THREAD, box.id, BY_COMMAND));

  assert.equal(refused.code, "failed");
  assert.match(refused.message, /did not start on its new image/);
  assert.match(refused.message, /running on its old image again/);
  const after = fake.inspect(ref);
  assert.equal(after.Image, before.Image);
  assert.equal(after.State.Status, "running");
  assert.equal(homeMount(fake, ref)?.Name, homeVolumeName(box.id));
  assert.equal(readFileSync(join(homeOf(fake, ref), "mine"), "utf8"), "kept");
  assert.ok(existsSync(join(fake.identityRoot(ref), "etc/bb-box/identity")), "the old image's container has a marker again");
  assert.equal((await state.boxes.get(THREAD, box.id)).state, "ready");
  assert.deepEqual(fake.containers(), [ref]);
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
  const name = homeVolumeName(BOX.boxId);
  execFileSync(fake.binary, ["volume", "create", "--label", "bbbox.install=test", "--label", `bbbox.box=${BOX.boxId}`, "--label", "bbbox.home=true", name]);
  const rebuilt = await backend.rebuild(guest, BOX, signal());
  assert.equal(rebuilt.home, true);
  assert.equal(homeMount(fake, guest.ref)?.Name, name);
});

test("a rebuild with the field off keeps mounting a home volume the container had", async () => {
  const fake = fakeDockerHost();
  const guest = await backendOn(fake).acquire(BOX, null, hooks, signal());
  writeFileSync(join(homeOf(fake, guest.ref), "mine"), "kept");
  const rebuilt = await backendOn(fake, {}).rebuild(guest, BOX, signal());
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
  assert.equal(rebuilt.from, null);
  assert.equal(readFileSync(join(homeOf(fake, guest.ref), "mine"), "utf8"), "kept");

  const before = fake.inspect(guest.ref).Image;
  fake.set({ failCreateMatching: "^bbbox/linux:1$" });
  newBuild(fake, "bbbox/linux:1", "sha256:broken");
  await assert.rejects(backend.rebuild(guest, BOX, signal()));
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

test("a rebuild removes a container a cut-short rebuild left parked once the box has a new one, and a release removes a parked one with the box", async () => {
  const fake = fakeDockerHost();
  const backend = backendOn(fake);
  const guest = await backend.acquire(BOX, null, hooks, signal());
  await backend.stop(guest, signal());
  execFileSync(fake.binary, ["container", "rename", guest.ref, `${guest.ref}-rebuilding`]);
  await backend.rebuild(guest, BOX, signal());
  execFileSync(fake.binary, ["container", "create", "--name", `${guest.ref}-rebuilding`, "--label", "bbbox.backend=docker", "--label", "bbbox.install=test", "--label", `bbbox.box=${BOX.boxId}`, "--cpus", "2", "--memory", "4096m", "--network", "bbbox", "bbbox/linux:1"]);
  await backend.rebuild(guest, BOX, signal());
  assert.deepEqual(fake.containers(), [guest.ref]);
  execFileSync(fake.binary, ["container", "create", "--name", `${guest.ref}-rebuilding`, "--label", "bbbox.backend=docker", "--label", "bbbox.install=test", "--label", `bbbox.box=${BOX.boxId}`, "--cpus", "2", "--memory", "4096m", "--network", "bbbox", "bbbox/linux:1"]);
  await backend.release(guest, release(), signal());
  assert.deepEqual(fake.containers(), []);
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
  const offered = async () => {
    const displays = (await backend.transports(guest, kind)).displays;
    return [displays.map((display) => display.protocol), displays[0]!.followPointer !== undefined];
  };
  assert.deepEqual(await offered(), [["rfb", "selkies"], true]);
  await backend.stop(guest, signal());
  await backend.rebuild(guest, wayland, signal());
  assert.deepEqual(await offered(), [["rfb"], false]);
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
  await assert.rejects(strangeBackend.rebuild(guest, BOX, signal()), (error: Error & { code?: string }) => error.code === "volume_not_remounted" && /not labelled as its home/.test(error.message));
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

test("a rebuild of a box of a project's image with no current build runs the image's script again on the standard image", async () => {
  const fake = fakeDockerHost();
  const image = { kinds: ["linux"], script: 'echo ran >>"$HOME/runs"\n', projects: ["prj"] };
  const state = worldOn(fake, ON, {
    image: (projectId, kind) => (projectId === "prj" && kind === "linux" ? { name: "rust", image } : null),
    baked: async () => null,
  });
  const asked = await state.boxes.acquire({ threadId: THREAD, projectId: "prj", kind: "linux", who: BY_COMMAND });
  const box = (await state.boxes.settled(asked))!;
  assert.equal(box.state, "ready", box.error ?? "");
  assert.equal(readFileSync(join(homeOf(fake, box.guest!.ref), "runs"), "utf8"), "ran\n");
  await state.boxes.rebuild(THREAD, box.id, BY_COMMAND);
  assert.equal(fake.inspect(box.guest!.ref).Config.Image, "bbbox/linux:1");
  assert.equal(readFileSync(join(homeOf(fake, box.guest!.ref), "runs"), "utf8"), "ran\nran\n");
  assert.equal((await state.boxes.find(box.id))?.image?.state, "done");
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

test("an unlabelled image with a name of its own is custom too, and one with a standard name is BB Box's as before", async () => {
  const fake = fakeDockerHost();
  labelImage(fake, CUSTOM, "bbbox/linux:1", {});
  assert.deepEqual((await backendOn(fake, { ...ONLY_LINUX, "linux-image": CUSTOM }).images!.list(signal())).builds.map((build) => [build.ref, build.builtElsewhere]), [[CUSTOM, true]]);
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
