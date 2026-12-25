import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DockerBackend } from "../src/backends/docker/backend.ts";
import { boxVolumeName, containerName, createArgs, dockerVolumeCreateArgs, homeVolumeCreateArgs, homeVolumeName, parkedName, type BoxContainerSettings } from "../src/backends/docker/box-container.ts";
import type { Backend, BoxIdentity, FieldValue, ReleaseHooks } from "../src/backends/types.ts";
import { BY_COMMAND } from "../src/core/box-log.ts";
import { foldMonths } from "../src/core/box-months.ts";
import { BoxError, Boxes, OPERATOR, SPARES, usersMachineWarning, type BoxRecord, type BoxesDeps } from "../src/core/boxes.ts";
import { keptHomeThreadNotice } from "../src/core/kept-home.ts";
import { statsReport } from "../src/core/stats-report.ts";
import Database from "better-sqlite3";
import { openBoxFiles } from "../src/plugin/attached-files.ts";
import { BOX_HISTORY_MIGRATIONS, BoxHistoryStore } from "../src/plugin/box-history-store.ts";
import { BOX_LOG_MIGRATIONS, BoxLogStore } from "../src/plugin/box-log-store.ts";
import { BOX_LIVES_REUSE_MIGRATION } from "../src/plugin/box-stats-store.ts";
import { setAsideOtherMachines } from "../src/plugin/enrol.ts";
import { newBoxProvider } from "../src/plugin/new-box.ts";
import { boxView, transferWords } from "../src/plugin/views.ts";
import { FakeBackend } from "./fake-backend.ts";
import { dockerConfig, fakeDockerHost, type FakeDockerHost } from "./fake-docker.ts";
import { MemoryStorage, tempDir, testContext } from "./helpers.ts";
import { COMMAND, THREAD, readyBox, rejection, standing, world, type World } from "./snapshot-world.ts";

const ON = { "home-volume": true };
const OFF = { "home-volume": false };
const signal = () => AbortSignal.timeout(30_000);

type Volumes = Record<string, { Labels: Record<string, string> | null; Files?: Record<string, string> }>;

function readVolumes(fake: FakeDockerHost): Volumes {
  const path = join(fake.root, "volumes.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Volumes) : {};
}

function seedHomeVolume(fake: FakeDockerHost, boxId: string, files: Record<string, string> = { "notes.txt": "hello\n" }, installId = "test"): string {
  const volume = homeVolumeName(boxId);
  execFileSync(fake.binary, [...homeVolumeCreateArgs(volume, boxId, installId)]);
  const dir = join(fake.root, "volume-homes", volume);
  mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  return volume;
}

function multiBackendWorld(
  entries: readonly { readonly id: string; readonly backend: Backend }[],
  extra?: Partial<BoxesDeps> & { readonly onlyWhenNamed?: (id: string) => boolean },
) {
  const kv = new MemoryStorage();
  let threadState: "live" | "ended" | "missing" | "unknown" = "live";
  const byId = new Map(entries.map((entry) => [entry.id, entry.backend]));
  const { onlyWhenNamed, ...boxExtra } = extra ?? {};
  const backends: BoxesDeps["backends"] = {
    get: (id) => byId.get(id) ?? null,
    active: () => entries.map((entry) => entry.backend),
    kinds: () => entries.flatMap((entry) => entry.backend.kinds().map((kind) => ({ backend: entry.backend, kind }))),
    on: () => entries.map((entry) => entry.backend),
    ...(onlyWhenNamed ? { onlyWhenNamed } : {}),
  };
  const boxes = new Boxes({
    kv,
    backends,
    general: async () => ({
      defaultKind: "linux",
      perThreadLimit: 10,
      enrol: true,
      spares: {},
      sizes: {},
      sharedIosByDefault: true,
      wholeCards: false,
      identityResetBackends: [],
      files: [],
    }),
    notify: () => {},
    thread: async () => ({ state: threadState, said: threadState }),
    logError: () => {},
    ...boxExtra,
  });
  return {
    kv,
    boxes,
    setThreadState: (state: "live" | "ended" | "missing" | "unknown") => {
      threadState = state;
    },
  };
}

function dockerWorld(fake: FakeDockerHost, fields: Record<string, FieldValue> = ON, boxDeps?: Partial<BoxesDeps>): World {
  return world({
    markersOn: false,
    boxDeps,
    backend: (storage) => new DockerBackend(dockerConfig(fields), testContext(storage, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }) as never,
  });
}

async function addMachine(boxes: Boxes, options: { kind?: string; home?: string; name?: string; on?: string; force?: boolean } = {}): Promise<BoxRecord> {
  const box = await boxes.acquire({
    threadId: OPERATOR,
    projectId: null,
    kind: options.kind ?? "linux",
    ...(options.name ? { name: options.name } : {}),
    ...(options.on ? { on: options.on } : {}),
    ...(options.home !== undefined ? { home: options.home } : {}),
    ...(options.force ? { force: true } : {}),
    who: BY_COMMAND,
  });
  return (await boxes.settled(box)) ?? box;
}

test("createArgs uses volume-nocopy only when homeVolumeNoCopy is set", () => {
  const box: BoxIdentity = {
    boxId: "bx000000000001",
    threadId: OPERATOR,
    name: "worker",
    kind: "linux",
    createdAt: 1,
    size: { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "none" },
    keptHome: true,
    enrolKey: "bx000000000001-h-abcdef",
  };
  const base: BoxContainerSettings = {
    box,
    installId: "test",
    name: containerName(box.boxId),
    image: "bbbox/linux:1",
    dockerVolume: null,
    homeVolume: homeVolumeName(box.boxId),
    placement: { gpu: null, card: null, part: "none", cpus: null },
    lxcfs: null,
    privileged: false,
    codexSandbox: null,
    network: "bbbox",
    firstStart: "runs-its-services",
    fromSnapshot: null,
  };
  const nocopy = createArgs({ ...base, homeVolumeNoCopy: true });
  assert.ok(nocopy.includes("type=volume,source=bbbox-bx000000000001-home,target=/home/box,volume-nocopy"), nocopy.join(" "));
  assert.ok(nocopy.includes("bbbox.enrol-key=bx000000000001-h-abcdef"), nocopy.join(" "));
  const normal = createArgs(base);
  assert.ok(normal.includes("bbbox-bx000000000001-home:/home/box"), normal.join(" "));
});

test("round trip after machines remove works with home-volume on or off, preserves files, uses fresh enrolKey, and removes as any machine", async () => {
  const fake = fakeDockerHost();
  const state = dockerWorld(fake, ON);
  const first = await addMachine(state.boxes, { name: "alpha" });
  assert.equal(first.state, "ready", first.error ?? "");
  writeFileSync(join(fake.home(first.guest!.ref), "secret.txt"), "keep-me\n");
  await state.boxes.release(OPERATOR, first.id, "removed", BY_COMMAND);
  assert.deepEqual(fake.containers(), []);
  assert.ok(homeVolumeName(first.id) in readVolumes(fake));

  const backendOff = new DockerBackend(dockerConfig(OFF), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const offWorld = multiBackendWorld([{ id: "docker", backend: backendOff }]);
  const restored = await addMachine(offWorld.boxes, { home: first.id, name: "beta" });
  assert.equal(restored.state, "ready", restored.error ?? "");
  assert.equal(restored.id, first.id);
  assert.equal(restored.threadId, OPERATOR);
  assert.ok(restored.enrolKey && restored.enrolKey !== first.id);
  assert.equal(readFileSync(join(fake.home(restored.guest!.ref), "secret.txt"), "utf8"), "keep-me\n");
  assert.ok(fake.calls().some((args) => args[0] === "container" && args[1] === "create" && args.includes(`type=volume,source=${homeVolumeName(first.id)},target=/home/box,volume-nocopy`)));

  await offWorld.boxes.release(OPERATOR, restored.id, "removed again", BY_COMMAND);
  assert.ok(homeVolumeName(first.id) in readVolumes(fake));

  const third = await addMachine(offWorld.boxes, { home: first.id, name: "gamma" });
  assert.equal(third.state, "ready", third.error ?? "");
  await offWorld.boxes.release(OPERATOR, third.id, "delete home", BY_COMMAND, { deleteHome: true });
  assert.ok(!(homeVolumeName(first.id) in readVolumes(fake)));
});

test("recovers a machine after docker rm with the record still listed as gone and again after it left", async () => {
  const fake = fakeDockerHost();
  const unenrolled: string[] = [];
  const state = dockerWorld(fake, ON, {
    unenrol: async (box) => {
      if (box.enrol.hostId) unenrolled.push(box.enrol.hostId);
    },
  });
  const first = await addMachine(state.boxes, { name: "worker" });
  writeFileSync(join(fake.home(first.guest!.ref), "data.txt"), "persisted\n");
  await state.boxes.update(first, () => ({ enrol: { state: "enrolled", hostId: "host-old", error: null } }));

  execFileSync(fake.binary, ["container", "rm", "--force", first.guest!.ref]);
  await state.boxes.sweep();
  const gone = await state.boxes.find(first.id);
  assert.equal(gone?.state, "gone");

  const replaced = await addMachine(state.boxes, { home: first.id, name: "worker" });
  assert.equal(replaced.state, "ready", replaced.error ?? "");
  assert.equal(replaced.id, first.id);
  assert.deepEqual(unenrolled, ["host-old"]);
  assert.equal(readFileSync(join(fake.home(replaced.guest!.ref), "data.txt"), "utf8"), "persisted\n");

  execFileSync(fake.binary, ["container", "rm", "--force", replaced.guest!.ref]);
  await state.boxes.sweep();
  await state.boxes.release(OPERATOR, replaced.id, "collect", BY_COMMAND);
  assert.equal(await state.boxes.find(first.id), null);

  const afterLeft = await addMachine(state.boxes, { home: first.id, name: "worker-again" });
  assert.equal(afterLeft.state, "ready", afterLeft.error ?? "");
  assert.equal(readFileSync(join(fake.home(afterLeft.guest!.ref), "data.txt"), "utf8"), "persisted\n");
});

test("refuses missing volume, wrong or missing labels, empty volume, and UID mismatch with stable codes", async () => {
  const fake = fakeDockerHost();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const missing = await rejection(addMachine(boxes, { home: "bxmissing" }));
  assert.equal((missing as BoxError).code, "not_found");
  assert.match(missing.message, /bbbox-bxmissing-home/);

  execFileSync(fake.binary, ["volume", "create", "--label", "bbbox.install=other", "--label", "bbbox.box=bxbadinst", "--label", "bbbox.home=true", homeVolumeName("bxbadinst")]);
  const badInstall = await rejection(addMachine(boxes, { home: "bxbadinst" }));
  assert.equal((badInstall as BoxError).code, "home_not_owned");
  assert.match(badInstall.message, /bbbox-bxbadinst-home/);

  execFileSync(fake.binary, ["volume", "create", "--label", "bbbox.install=test", "--label", "bbbox.box=bxother", "--label", "bbbox.home=true", homeVolumeName("bxbadbox")]);
  const badBox = await rejection(addMachine(boxes, { home: "bxbadbox" }));
  assert.equal((badBox as BoxError).code, "home_not_owned");
  assert.match(badBox.message, /bbbox-bxbadbox-home/);

  execFileSync(fake.binary, ["volume", "create", "--label", "bbbox.install=test", "--label", "bbbox.box=bxnohome", homeVolumeName("bxnohome")]);
  const noHomeLabel = await rejection(addMachine(boxes, { home: "bxnohome" }));
  assert.equal((noHomeLabel as BoxError).code, "home_not_owned");
  assert.match(noHomeLabel.message, /bbbox\.home/);

  execFileSync(fake.binary, [...homeVolumeCreateArgs(homeVolumeName("bxempty"), "bxempty", "test")]);
  const empty = await rejection(addMachine(boxes, { home: "bxempty" }));
  assert.equal((empty as BoxError).code, "home_empty");
  assert.match(empty.message, /bbbox-bxempty-home/);
  assert.deepEqual(fake.containers(), []);

  const uidVol = seedHomeVolume(fake, "bxuid");
  fake.set({ homeVolumeUid: { [uidVol]: 2000 }, boxUid: 1000 });
  const badUid = await rejection(addMachine(boxes, { home: "bxuid" }));
  assert.equal((badUid as BoxError).code, "home_owner_mismatch");
  assert.match(badUid.message, /2000/);
  assert.match(badUid.message, /1000/);
  assert.match(badUid.message, /bbbox-bxuid-home/);
  assert.deepEqual(fake.containers(), []);

  fake.set({ rootless: true, homeVolumeUid: { [uidVol]: 65534 }, boxUid: 1000 });
  const rootlessBadUid = await rejection(addMachine(boxes, { home: "bxuid" }));
  assert.equal((rootlessBadUid as BoxError).code, "home_owner_mismatch");
  assert.match(rootlessBadUid.message, /65534/);
});

test("refuses any container mounting the volume: running, stopped, parked -rebuilding, or outside BB Box", async () => {
  const fake = fakeDockerHost();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);
  execFileSync(fake.binary, ["network", "create", "bbbox"]);

  const volOut = seedHomeVolume(fake, "bxoutside");
  execFileSync(fake.binary, ["container", "create", "--name", "backup-job", "--network", "bbbox", "--volume", `${volOut}:/mnt`, "bbbox/linux:1"]);
  const stoppedOutside = await rejection(addMachine(boxes, { home: "bxoutside" }));
  assert.equal((stoppedOutside as BoxError).code, "home_in_use");
  assert.match(stoppedOutside.message, /backup-job/);

  execFileSync(fake.binary, ["container", "start", "backup-job"]);
  const runningOutside = await rejection(addMachine(boxes, { home: "bxoutside" }));
  assert.equal((runningOutside as BoxError).code, "home_in_use");
  assert.match(runningOutside.message, /backup-job/);

  const volParked = seedHomeVolume(fake, "bxparked");
  const parked = parkedName(containerName("bxparked"));
  execFileSync(fake.binary, ["container", "create", "--name", parked, "--network", "bbbox", "--volume", `${volParked}:/home/box`, "bbbox/linux:1"]);
  const parkedErr = await rejection(addMachine(boxes, { home: "bxparked" }));
  assert.equal((parkedErr as BoxError).code, "home_in_use");
  assert.match(parkedErr.message, new RegExp(parked));
});

test("refuses existing box records that are live, stopped, acquiring, rebuilding, or releasing (including owed delete-home)", async () => {
  const fake = fakeDockerHost();
  const state = dockerWorld(fake, ON);

  const live = await addMachine(state.boxes, { name: "live-one" });
  writeFileSync(join(fake.home(live.guest!.ref), "f.txt"), "x");
  const errLive = await rejection(addMachine(state.boxes, { home: live.id }));
  assert.equal((errLive as BoxError).code, "box_exists");
  assert.match(errLive.message, new RegExp(live.id));

  await state.boxes.stop(OPERATOR, live.id, undefined, BY_COMMAND);
  const errStopped = await rejection(addMachine(state.boxes, { home: live.id }));
  assert.equal((errStopped as BoxError).code, "box_exists");

  await state.boxes.update(live, () => ({ state: "acquiring" }));
  const errAcquiring = await rejection(addMachine(state.boxes, { home: live.id }));
  assert.equal((errAcquiring as BoxError).code, "box_exists");

  await state.boxes.update(live, () => ({ state: "stopped", rebuilding: { phase: "checking", request: { boxId: live.id, threadId: OPERATOR, name: live.name, kind: "linux", createdAt: 1, size: { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "none" } }, wasRunning: false } }));
  const errRebuilding = await rejection(addMachine(state.boxes, { home: live.id }));
  assert.equal((errRebuilding as BoxError).code, "box_exists");

  await state.boxes.update(live, () => ({ rebuilding: null, state: "releasing", deleteHome: true }));
  const errReleasing = await rejection(addMachine(state.boxes, { home: live.id }));
  assert.equal((errReleasing as BoxError).code, "release_pending");
  assert.match(errReleasing.message, /deletes its home volume/);
  assert.ok(homeVolumeName(live.id) in readVolumes(fake));
});

test("refuses unsupported backend or kind and missing image", async () => {
  const fakeBackend = new FakeBackend({ id: "plain", root: tempDir("plain"), storage: new MemoryStorage(), nature: "virtual" });
  const { boxes: plainBoxes } = multiBackendWorld([{ id: "plain", backend: fakeBackend }]);
  const errUnsupported = await rejection(addMachine(plainBoxes, { home: "bx1" }));
  assert.equal((errUnsupported as BoxError).code, "unsupported");

  const fake = fakeDockerHost();
  seedHomeVolume(fake, "bxnoimg");
  const noImgBackend = new DockerBackend(dockerConfig({ ...ON, "linux-image": "missing-image:9" }), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes: noImgBoxes } = multiBackendWorld([{ id: "docker", backend: noImgBackend }]);
  const errNoImg = await rejection(addMachine(noImgBoxes, { home: "bxnoimg" }));
  assert.equal((errNoImg as BoxError).code, "no_image");
  assert.match(errNoImg.message, /missing-image:9/);
});

test("mounts existing Docker data volume including restored container name, refuses volume_not_remounted when Docker is off, and never deletes pre-existing Docker data on failure", async () => {
  const fake = fakeDockerHost();
  const boxId = "bxrestored1";
  seedHomeVolume(fake, boxId);
  const restoredContainer = `${containerName(boxId)}-ab12cd34`;
  const dockerVol = boxVolumeName(restoredContainer);
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, restoredContainer, "test")]);
  fake.writeVolumeFiles(dockerVol, { "layers.dat": "docker-state" });

  const noDockerBackend = new DockerBackend(dockerConfig({ ...ON, privileged: false }), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const noDockerWorld = multiBackendWorld([{ id: "docker", backend: noDockerBackend }]);
  const refused = await rejection(addMachine(noDockerWorld.boxes, { home: boxId }));
  assert.equal((refused as BoxError).code, "volume_not_remounted");
  assert.match(refused.message, new RegExp(dockerVol));
  assert.ok(dockerVol in readVolumes(fake));

  const fencedStorage = new MemoryStorage();
  await fencedStorage.set(`docker-restore-copy:${dockerVol}`, { op: "op1", volume: dockerVol, container: restoredContainer, createBy: Date.now() + 60_000 });
  const fencedBackend = new DockerBackend(dockerConfig({ ...ON, privileged: true }), testContext(fencedStorage, "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const fencedWorld = multiBackendWorld([{ id: "docker", backend: fencedBackend }]);
  const fencedRefusal = await rejection(addMachine(fencedWorld.boxes, { home: boxId }));
  assert.equal((fencedRefusal as BoxError).code, "home_in_use");
  assert.match(fencedRefusal.message, new RegExp(dockerVol));

  fake.set({ failStart: true });
  const dockerOn = new DockerBackend(dockerConfig({ ...ON, privileged: true }), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const failWorld = multiBackendWorld([{ id: "docker", backend: dockerOn }]);
  const failed = await addMachine(failWorld.boxes, { home: boxId, name: "try1" });
  assert.equal(failed.state, "failed");
  assert.ok(homeVolumeName(boxId) in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));
  assert.deepEqual(fake.volumeFiles(dockerVol), { "layers.dat": "docker-state" });

  fake.set({ failStart: false });
  const retried = await addMachine(failWorld.boxes, { home: boxId, name: "try2" });
  assert.equal(retried.state, "ready", retried.error ?? "");
  assert.equal(retried.guest!.ref, restoredContainer);
  const mounts = fake.inspect(restoredContainer).HostConfig.Mounts ?? [];
  assert.equal(mounts.find((m) => m.Target === "/var/lib/docker")?.Name, dockerVol);
  assert.equal(mounts.find((m) => m.Target === "/home/box")?.Name, homeVolumeName(boxId));

  const freshBoxId = "bxfreshdocker";
  seedHomeVolume(fake, freshBoxId);
  fake.set({ failStart: true });
  const freshFailed = await addMachine(failWorld.boxes, { home: freshBoxId, name: "fresh-fail" });
  assert.equal(freshFailed.state, "failed");
  assert.ok(homeVolumeName(freshBoxId) in readVolumes(fake));
  assert.ok(!(boxVolumeName(containerName(freshBoxId)) in readVolumes(fake)));
});

test("refuses when more than one Docker backend has the volume or when a backend cannot be read, and succeeds with --on", async () => {
  const fakeA = fakeDockerHost({ name: "host-a" });
  const fakeB = fakeDockerHost({ name: "host-b" });
  seedHomeVolume(fakeA, "bxdup");
  seedHomeVolume(fakeB, "bxdup");

  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fakeA.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker:b" }), { binary: fakeB.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([
    { id: "docker", backend: backendA },
    { id: "docker:b", backend: backendB },
  ]);

  const multi = await rejection(addMachine(boxes, { home: "bxdup" }));
  assert.equal((multi as BoxError).code, "multiple_backends");
  assert.match(multi.message, /docker/);
  assert.match(multi.message, /docker:b/);

  const chosen = await addMachine(boxes, { home: "bxdup", on: "docker:b", name: "on-b" });
  assert.equal(chosen.state, "ready", chosen.error ?? "");
  assert.equal(chosen.backend, "docker:b");

  const fakeC = fakeDockerHost({ name: "host-c" });
  const fakeDown = fakeDockerHost({ name: "host-down", down: true });
  seedHomeVolume(fakeC, "bxdown");
  const backendC = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fakeC.binary, readyTimeoutMs: 2_000 });
  const backendDown = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker:down" }), { binary: fakeDown.binary, readyTimeoutMs: 2_000 });
  const downWorld = multiBackendWorld([
    { id: "docker", backend: backendC },
    { id: "docker:down", backend: backendDown },
  ]);

  const unread = await rejection(addMachine(downWorld.boxes, { home: "bxdown" }));
  assert.equal((unread as BoxError).code, "unreachable");
  assert.match(unread.message, /docker:down/);

  const onReachable = await addMachine(downWorld.boxes, { home: "bxdown", on: "docker", name: "on-c" });
  assert.equal(onReachable.state, "ready", onReachable.error ?? "");
  assert.equal(onReachable.backend, "docker");
});

test("replacing a thread-held gone box requires --force while the thread is not finished and reports user ownership", async () => {
  const fake = fakeDockerHost();
  const state = dockerWorld(fake, ON);
  const threadBox = await readyBox(state);
  writeFileSync(join(fake.home(threadBox.guest!.ref), "work.txt"), "thread-work\n");
  execFileSync(fake.binary, ["container", "rm", "--force", threadBox.guest!.ref]);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(threadBox.id))?.state, "gone");

  state.threadState = "live";
  const refusedLive = await rejection(addMachine(state.boxes, { home: threadBox.id, name: "mine" }));
  assert.equal((refusedLive as BoxError).code, "in_use");
  assert.match(refusedLive.message, new RegExp(THREAD));
  assert.match(refusedLive.message, /deletes its home volume/i);
  assert.match(refusedLive.message, /--force/);
  assert.doesNotMatch(refusedLive.message, /Archive or delete that thread first/i);

  const forced = await addMachine(state.boxes, { home: threadBox.id, name: "mine", force: true });
  assert.equal(forced.state, "ready", forced.error ?? "");
  assert.equal(forced.threadId, OPERATOR);
  assert.equal(forced.replacedThread, THREAD);
  assert.match(keptHomeThreadNotice(forced.replacedThread ?? null) ?? "", /one of your machines/);
  assert.equal(readFileSync(join(fake.home(forced.guest!.ref), "work.txt"), "utf8"), "thread-work\n");

  const secondThreadBox = await readyBox(state);
  writeFileSync(join(fake.home(secondThreadBox.guest!.ref), "work2.txt"), "done\n");
  execFileSync(fake.binary, ["container", "rm", "--force", secondThreadBox.guest!.ref]);
  await state.boxes.sweep();
  state.threadState = "ended";
  const withoutForce = await addMachine(state.boxes, { home: secondThreadBox.id, name: "mine-two" });
  assert.equal(withoutForce.state, "ready", withoutForce.error ?? "");
  assert.equal(withoutForce.replacedThread, THREAD);

  const fakeUnknown = fakeDockerHost();
  const unknownBackend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fakeUnknown.binary, readyTimeoutMs: 2_000 });
  const unknownWorld = multiBackendWorld([{ id: "docker", backend: unknownBackend }]);
  const tBox = await unknownWorld.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_COMMAND });
  const settledTBox = (await unknownWorld.boxes.settled(tBox))!;
  writeFileSync(join(fakeUnknown.home(settledTBox.guest!.ref), "u.txt"), "u\n");
  execFileSync(fakeUnknown.binary, ["container", "rm", "--force", settledTBox.guest!.ref]);
  await unknownWorld.boxes.sweep();
  unknownWorld.setThreadState("unknown");
  const refusedUnknown = await rejection(addMachine(unknownWorld.boxes, { home: settledTBox.id, name: "mine-u" }));
  assert.equal((refusedUnknown as BoxError).code, "in_use");
});

test("two concurrent adds for one volume let only one win, and a second process never adopts or removes the winner's container", async () => {
  const fake = fakeDockerHost();
  seedHomeVolume(fake, "bxrace");
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const [first, second] = await Promise.allSettled([
    addMachine(boxes, { home: "bxrace", name: "race-a" }),
    addMachine(boxes, { home: "bxrace", name: "race-b" }),
  ]);
  const won = [first, second].filter((each): each is PromiseFulfilledResult<BoxRecord> => each.status === "fulfilled");
  const lost = [first, second].filter((each): each is PromiseRejectedResult => each.status === "rejected");
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.equal(won[0]!.value.state, "ready");
  assert.equal((lost[0]!.reason as BoxError).code, "box_exists");

  const secondProcessBackend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const secondProcess = multiBackendWorld([{ id: "docker", backend: secondProcessBackend }]);
  const proc2Err = await rejection(addMachine(secondProcess.boxes, { home: "bxrace", name: "race-c" }));
  assert.equal((proc2Err as BoxError).code, "home_in_use");
  assert.deepEqual(fake.containers(), [won[0]!.value.guest!.ref]);
});

test("failed kept-home release never deletes the volume even with deleteHome, and retry after create failure works", async () => {
  const fake = fakeDockerHost({ failCreateOnce: true });
  seedHomeVolume(fake, "bxfail");
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const failed = await addMachine(boxes, { home: "bxfail", name: "fail-first" });
  assert.equal(failed.state, "failed");
  assert.ok(homeVolumeName("bxfail") in readVolumes(fake));

  await boxes.update(failed, () => ({ guest: { ref: containerName("bxfail"), host: "fake-docker", address: null, size: null, data: { box: "bxfail" } } }));
  await boxes.release(OPERATOR, failed.id, "remove failed", BY_COMMAND, { deleteHome: true });
  assert.ok(homeVolumeName("bxfail") in readVolumes(fake));

  const ok = await addMachine(boxes, { home: "bxfail", name: "succeed-second" });
  assert.equal(ok.state, "ready", ok.error ?? "");
});

test("reusing a box ID opens a new life in box stats, scopes box log view, clears history and legacy relabels, and preserves earlier set-aside folders", async () => {
  const dir = tempDir("reused-id");
  const mainDb = new Database(join(dir, "main.db"));
  const files = openBoxFiles({ database: () => mainDb as never }, { log: BOX_LOG_MIGRATIONS, history: BOX_HISTORY_MIGRATIONS, snapshots: [] });
  const logStore = new BoxLogStore({ file: files.log, now: () => 20_000 });
  const historyStore = new BoxHistoryStore({ file: files.history, now: () => 20_000 });

  const fake = fakeDockerHost();
  const storage = new MemoryStorage();
  const backend = new DockerBackend(dockerConfig(ON), testContext(storage, "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }], {
    events: logStore,
    resetBoxState: (boxId) => historyStore.forget(boxId),
  });

  const first = await addMachine(boxes, { name: "orig" });
  writeFileSync(join(fake.home(first.guest!.ref), "file.txt"), "kept");
  await boxes.stop(OPERATOR, first.id, undefined, BY_COMMAND);
  historyStore.keep(first.id, { at: 1000, tick: 1, reading: { os: "linux", bootAt: 1, visibleCores: 2, memoryTotalBytes: 2, cpu: { idle: 1, total: 2 }, memoryUsedBytes: 1, container: null, load: [0, 0, 0], disk: { totalBytes: 2, usedBytes: 1 }, network: null, gpus: null, own: null } });
  await storage.set(`relabel/${containerName(first.id)}`, { threadId: "thr_stale", name: "stale-name" });
  await boxes.release(OPERATOR, first.id, "done", BY_COMMAND);
  assert.equal(logStore.statsData().lives.filter((life) => life.box === first.id).length, 1);

  const second = await addMachine(boxes, { home: first.id, name: "reborn" });
  assert.equal(second.state, "ready", second.error ?? "");
  assert.equal(historyStore.counters().has(first.id), false);
  const held = await backend.held(signal());
  assert.equal(held.find((guest) => guest.owner?.boxId === first.id)?.owner?.threadId, OPERATOR);
  assert.equal(held.find((guest) => guest.owner?.boxId === first.id)?.owner?.name, "reborn");

  const lives = logStore.statsData().lives.filter((life) => life.box === first.id);
  assert.equal(lives.length, 2);
  assert.ok(lives[0]!.ended !== null);
  assert.equal(lives[1]!.ended, null);
  assert.equal(logStore.view(first.id).lastStop, null);

  const homeDir = tempDir("set-aside");
  const stubBin = join(homeDir, "bin");
  mkdirSync(stubBin, { recursive: true });
  writeFileSync(join(stubBin, "systemctl"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(stubBin, "uname"), "#!/bin/sh\necho Linux\n");
  chmodSync(join(stubBin, "systemctl"), 0o755);
  chmodSync(join(stubBin, "uname"), 0o755);
  const stubEnv = { HOME: homeDir, PATH: `${stubBin}:/usr/bin:/bin` };
  const serverDir = join(homeDir, ".bb-machines", "bb.example.com");
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(join(serverDir, "host-id"), "host-1");
  writeFileSync(join(serverDir, "marker"), "first");
  execFileSync("/bin/sh", ["-c", setAsideOtherMachines(null)], { env: stubEnv });
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(join(serverDir, "host-id"), "host-1");
  writeFileSync(join(serverDir, "marker"), "second");
  execFileSync("/bin/sh", ["-c", setAsideOtherMachines(null)], { env: stubEnv });
  const aside = readdirSync(join(homeDir, ".bb-machines", ".set-aside")).sort();
  assert.deepEqual(aside, ["bb.example.com-host-1", "bb.example.com-host-1-2"]);
  assert.equal(readFileSync(join(homeDir, ".bb-machines", ".set-aside", "bb.example.com-host-1", "marker"), "utf8"), "first");
  assert.equal(readFileSync(join(homeDir, ".bb-machines", ".set-aside", "bb.example.com-host-1-2", "marker"), "utf8"), "second");
});

test("never claims a spare when adding a machine from a kept home volume, and doctor names machines add --home", async () => {
  const fake = fakeDockerHost();
  const state = dockerWorld(fake, ON);
  const spare = await state.boxes.acquire({ threadId: SPARES, projectId: null, kind: "linux", who: BY_COMMAND });
  assert.equal((await state.boxes.settled(spare))?.state, "ready");
  const vol = seedHomeVolume(fake, "bxnospare");
  const box = await addMachine(state.boxes, { home: "bxnospare", name: "not-a-spare" });
  assert.equal(box.state, "ready", box.error ?? "");
  assert.equal(box.id, "bxnospare");
  assert.equal((await state.boxes.find(spare.id))?.threadId, SPARES);

  await state.boxes.release(OPERATOR, box.id, "keep home", BY_COMMAND);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const check = (await backend.doctor(signal())).checks.find((each) => each.id === "docker.home-volumes");
  assert.equal(check?.status, "ok");
  assert.equal(check?.fix, null);
  assert.ok(check?.detail.includes(vol));
  assert.match(check?.detail ?? "", /bb box machines add <kind> --home <box ID>/);
});

test("helper probe containers of this install do not block mount checks, while other containers still refuse", async () => {
  const fake = fakeDockerHost();
  execFileSync(fake.binary, ["network", "create", "bbbox"]);
  const vol = seedHomeVolume(fake, "bxhelper");
  const { boxes } = dockerWorld(fake, ON);

  execFileSync(fake.binary, [
    "container", "create", "--name", "bbbox-home-probe-other-install", "--network", "bbbox",
    "--label", "bbbox.backend=docker", "--label", "bbbox.install=other", "--label", "bbbox.home-probe=other",
    "--mount", `type=volume,source=${vol},target=/from,readonly,volume-nocopy`,
    "bbbox/linux:1",
  ]);
  const otherErr = await rejection(addMachine(boxes, { home: "bxhelper", name: "blocked-other" }));
  assert.equal((otherErr as BoxError).code, "home_in_use");
  assert.match(otherErr.message, /bbbox-home-probe-other-install/);
  execFileSync(fake.binary, ["container", "rm", "--force", "bbbox-home-probe-other-install"]);

  execFileSync(fake.binary, [
    "container", "create", "--name", "bbbox-home-probe-own-live", "--network", "bbbox",
    "--label", "bbbox.backend=docker", "--label", "bbbox.install=test", "--label", "bbbox.home-probe=test",
    "--mount", `type=volume,source=${vol},target=/from,readonly,volume-nocopy`,
    "bbbox/linux:1",
  ]);
  execFileSync(fake.binary, ["container", "start", "bbbox-home-probe-own-live"]);
  const box = await addMachine(boxes, { home: "bxhelper", name: "past-helper" });
  assert.equal(box.state, "ready", box.error ?? "");
  execFileSync(fake.binary, ["container", "rm", "--force", "bbbox-home-probe-own-live"]);
});

test("attempt label keeps a losing process from removing the winner's container, Docker data volume or box record", async () => {
  const fake = fakeDockerHost();
  seedHomeVolume(fake, "bxattempt");
  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });

  const dockerVol = boxVolumeName(containerName("bxattempt"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxattempt"), "test", "bxattempt-winner")]);
  const deleteHooks: ReleaseHooks = { timing: () => {}, resetting: async () => {}, home: "delete" };
  await backendB.release(
    { ref: containerName("bxattempt"), host: "fake-docker", address: null, size: null, data: { box: "bxattempt", keptHome: true, enrolKey: "bxattempt-loser" } },
    deleteHooks,
    signal(),
  );
  assert.ok(dockerVol in readVolumes(fake), "loser release before winner create must not delete winner's Docker data volume");
  assert.ok(homeVolumeName("bxattempt") in readVolumes(fake));

  const kv = new MemoryStorage();
  const { boxes: boxesA } = multiBackendWorld([{ id: "docker", backend: backendA }], { kv });
  const winner = await addMachine(boxesA, { home: "bxattempt", name: "winner" });
  assert.equal(winner.state, "ready", winner.error ?? "");

  await backendB.release(
    { ref: containerName("bxattempt"), host: "fake-docker", address: null, size: null, data: { box: "bxattempt", keptHome: true, enrolKey: "bxattempt-loser" } },
    deleteHooks,
    signal(),
  );
  assert.deepEqual(fake.containers(), [winner.guest!.ref]);
  assert.ok(dockerVol in readVolumes(fake));
  assert.equal((await boxesA.find("bxattempt"))?.enrolKey, winner.enrolKey);
  assert.equal((await boxesA.find("bxattempt"))?.state, "ready");
});

test("replacing a failed record is refused while any container of that box remains on the backend, parked included", async () => {
  const fake = fakeDockerHost();
  execFileSync(fake.binary, ["network", "create", "bbbox"]);
  seedHomeVolume(fake, "bxfailedbox");
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes, kv } = multiBackendWorld([{ id: "docker", backend }]);

  const failedRecord: BoxRecord = {
    id: "bxfailedbox",
    threadId: OPERATOR,
    projectId: null,
    name: "old-failed",
    kind: "linux",
    kindLabel: "Linux",
    requires: [],
    capabilities: backend.kinds()[0]!.capabilities,
    backend: "docker",
    backendLabel: "Docker",
    nature: "virtual",
    role: "box",
    size: { cores: 2, memoryMiB: 4096, diskGiB: null },
    guest: null,
    state: "failed",
    error: "earlier create failed",
    createdAt: 1,
    readyAt: null,
    releaseRequestedAt: null,
    keepHome: true,
    keptHome: true,
    resetAt: null,
    timings: {},
    enrol: { state: "off", hostId: null, error: null },
  };
  await kv.set(`box/${failedRecord.threadId}/${failedRecord.id}`, failedRecord);
  await kv.set(`index/${failedRecord.id}`, failedRecord.threadId);

  execFileSync(fake.binary, [
    "container", "create", "--name", parkedName(`${containerName("bxfailedbox")}-deadbeef`), "--network", "bbbox",
    "--label", "bbbox.backend=docker", "--label", "bbbox.install=test", "--label", "bbbox.box=bxfailedbox",
    "bbbox/linux:1",
  ]);
  const err = await rejection(addMachine(boxes, { home: "bxfailedbox", name: "retry-failed" }));
  assert.equal((err as BoxError).code, "home_in_use");
  assert.match(err.message, /deadbeef-rebuilding/);

  execFileSync(fake.binary, ["container", "rm", "--force", parkedName(`${containerName("bxfailedbox")}-deadbeef`)]);
  const ok = await addMachine(boxes, { home: "bxfailedbox", name: "retry-failed" });
  assert.equal(ok.state, "ready", ok.error ?? "");
});

test("box_lives migration keeps old rows, is safe to run twice, and lets main's code still open and write", () => {
  const dir = tempDir("box-lives-compat");
  const mainDb = new Database(join(dir, "main.db"));
  const mainMigrations = BOX_LOG_MIGRATIONS.slice(0, -1);

  const beforeFiles = openBoxFiles({ database: () => mainDb as never }, { log: mainMigrations, history: BOX_HISTORY_MIGRATIONS, snapshots: [] });
  assert.equal(beforeFiles.log.problem, null);
  const beforeStore = new BoxLogStore({ file: beforeFiles.log, now: () => 10_000 });
  beforeStore.record({ box: "bxold", thread: OPERATOR, name: "old-one", kind: "made", at: 1000, by: BY_COMMAND, backend: "docker", power: "running", facts: { from: "cold", kind: "linux", os: "linux", backend: "docker" } });
  beforeStore.record({ box: "bxold", thread: OPERATOR, name: "old-one", kind: "ready", at: 2000, by: BY_COMMAND, backend: "docker", power: "running" });
  beforeStore.record({ box: "bxold", thread: OPERATOR, name: "old-one", kind: "released", at: 3000, by: BY_COMMAND, backend: "docker", power: "none" });
  const livesTable = beforeFiles.log.table("box_lives");
  const beforeRows = beforeFiles.log.db().prepare(`SELECT id, box, ended FROM ${livesTable}`).all() as { id: number; box: string; ended: string | null }[];
  assert.equal(beforeRows.length, 1);

  const upgraded = openBoxFiles({ database: () => mainDb as never }, { log: BOX_LOG_MIGRATIONS, history: BOX_HISTORY_MIGRATIONS, snapshots: [] });
  assert.equal(upgraded.log.problem, null);
  assert.equal(upgraded.log.migrationsRun, 1);
  const afterRows = upgraded.log.db().prepare(`SELECT id, box, ended FROM ${upgraded.log.table("box_lives")}`).all() as { id: number; box: string; ended: string | null }[];
  assert.deepEqual(afterRows, beforeRows);

  const secondOpen = openBoxFiles({ database: () => mainDb as never }, { log: BOX_LOG_MIGRATIONS, history: BOX_HISTORY_MIGRATIONS, snapshots: [] });
  assert.equal(secondOpen.log.problem, null);
  assert.equal(secondOpen.log.migrationsRun, 0);
  upgraded.log.db().exec(BOX_LIVES_REUSE_MIGRATION.replaceAll("$schema", upgraded.log.schema));
  const afterRepeat = upgraded.log.db().prepare(`SELECT id, box, ended FROM ${upgraded.log.table("box_lives")}`).all() as { id: number; box: string; ended: string | null }[];
  assert.deepEqual(afterRepeat, beforeRows);

  const downgraded = openBoxFiles({ database: () => mainDb as never }, { log: mainMigrations, history: BOX_HISTORY_MIGRATIONS, snapshots: [] });
  assert.equal(downgraded.log.problem, null);
  assert.equal(downgraded.log.migrationsRun, 0);
  const db = downgraded.log.db();
  const table = downgraded.log.table("box_lives");
  const existing = db.prepare(`SELECT id FROM ${table} WHERE box = ?`).get("bxold") as { id: number } | undefined;
  assert.equal(existing?.id, beforeRows[0]!.id);
  db.prepare(`INSERT INTO ${table} (box, thread, seen_at, backend, kind, os, origin) VALUES (?, ?, ?, ?, ?, ?, ?)`).run("bxmainnew", OPERATOR, 25_000, "docker", "linux", "linux", "cold");
  const inserted = db.prepare(`SELECT id, box FROM ${table} WHERE box = ?`).get("bxmainnew") as { id: number; box: string } | undefined;
  assert.equal(inserted?.box, "bxmainnew");
  db.prepare(`UPDATE ${table} SET ended_at = ?, ended = ? WHERE id = ?`).run(26_000, "released", inserted!.id);
  mainDb.close();
});

test("old BB machine is removed only after every refusal passes, and a failed removal never reuses the old machine", async () => {
  const fake = fakeDockerHost();
  execFileSync(fake.binary, ["network", "create", "bbbox"]);
  const vol = seedHomeVolume(fake, "bxoldbb");
  const unenrolCalls: string[] = [];
  const enrolCalls: Array<{ id: string; enrolKey: string | undefined; hostId: string | null }> = [];
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes, kv } = multiBackendWorld([{ id: "docker", backend }], {
    unenrol: async (box) => {
      unenrolCalls.push(box.enrol.hostId ?? "");
      throw new Error("BB server unavailable");
    },
    enrol: async (box) => {
      enrolCalls.push({ id: box.id, enrolKey: box.enrolKey, hostId: box.enrol.hostId });
    },
  });

  const goneRecord: BoxRecord = {
    id: "bxoldbb",
    threadId: OPERATOR,
    projectId: null,
    name: "prior-bb",
    kind: "linux",
    kindLabel: "Linux",
    requires: [],
    capabilities: backend.kinds()[0]!.capabilities,
    backend: "docker",
    backendLabel: "Docker",
    nature: "virtual",
    role: "box",
    size: { cores: 2, memoryMiB: 4096, diskGiB: null },
    guest: null,
    state: "gone",
    error: null,
    createdAt: 1,
    readyAt: 2,
    releaseRequestedAt: null,
    keepHome: true,
    resetAt: null,
    timings: {},
    enrol: { state: "enrolled", hostId: "host_old_bb", error: null },
  };
  await kv.set(`box/${goneRecord.threadId}/${goneRecord.id}`, goneRecord);
  await kv.set(`index/${goneRecord.id}`, goneRecord.threadId);

  execFileSync(fake.binary, ["container", "create", "--name", "blocker", "--network", "bbbox", "--volume", `${vol}:/mnt`, "bbbox/linux:1"]);
  await rejection(addMachine(boxes, { home: "bxoldbb", name: "still-blocked" }));
  assert.deepEqual(unenrolCalls, [], "unenrol must not run when a refusal stops the add");
  execFileSync(fake.binary, ["container", "rm", "--force", "blocker"]);

  await rejection(addMachine(boxes, { home: "bxoldbb", name: "BAD NAME" }));
  assert.deepEqual(unenrolCalls, [], "unenrol must not run when the machine name is refused");

  const ok = await addMachine(boxes, { home: "bxoldbb", name: "fresh-bb" });
  assert.equal(ok.state, "ready", ok.error ?? "");
  assert.deepEqual(unenrolCalls, ["host_old_bb"]);
  assert.ok(ok.enrolKey && ok.enrolKey !== ok.id);
  assert.equal(enrolCalls.length, 1);
  assert.equal(enrolCalls[0]!.enrolKey, ok.enrolKey);
  assert.notEqual(enrolCalls[0]!.hostId, "host_old_bb");
});

test("New box remove callback does not release a machine recovered with --home --force", async () => {
  const fake = fakeDockerHost();
  const state = dockerWorld(fake, ON);
  const provider = newBoxProvider({
    boxes: state.boxes,
    thread: async (threadId) => ({ id: threadId, projectId: "proj_1" }),
    bootstrap: async () => ({ hostId: "host_thread_orig" }),
  });
  const created = (await provider.create({
    inputs: { kind: "linux" },
    key: THREAD,
    checkpoint: async () => {},
    report: { step: () => {} },
    signal: signal(),
  } as never)) as unknown as { status: string; resource: { boxId: string } };
  assert.equal(created.status, "created");
  const boxId = created.resource.boxId;
  const orig = (await state.boxes.find(boxId))!;
  assert.equal(orig.role, "machine");
  writeFileSync(join(fake.home(orig.guest!.ref), "kept.txt"), "safe\n");

  execFileSync(fake.binary, ["container", "rm", "--force", orig.guest!.ref]);
  await state.boxes.sweep();
  assert.equal((await state.boxes.find(boxId))?.state, "gone");

  const recovered = await addMachine(state.boxes, { home: boxId, name: "recovered", force: true });
  assert.equal(recovered.state, "ready", recovered.error ?? "");
  assert.equal(recovered.threadId, OPERATOR);
  assert.equal(recovered.role, "box");

  await provider.remove({ resource: created.resource, hostId: "host_thread_orig" } as never);
  const after = await state.boxes.find(boxId);
  assert.equal(after?.state, "ready");
  assert.deepEqual(fake.containers(), [recovered.guest!.ref]);
});

test("a losing process with a failed record never deletes the winner at sweep or overwrites its record on shared KV", async () => {
  const fake = fakeDockerHost();
  seedHomeVolume(fake, "bxsweepwin");
  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const worldA = multiBackendWorld([{ id: "docker", backend: backendA }]);

  let releaseAcquireB!: () => void;
  const holdAcquireB = new Promise<void>((resolve) => {
    releaseAcquireB = resolve;
  });
  let acquireBEntered!: () => void;
  const waitAcquireB = new Promise<void>((resolve) => {
    acquireBEntered = resolve;
  });
  const origAcquireB = backendB.acquire.bind(backendB);
  backendB.acquire = async (box, previous, hooks, sig) => {
    acquireBEntered();
    await holdAcquireB;
    return origAcquireB(box, previous, hooks, sig);
  };
  const worldB = multiBackendWorld([{ id: "docker", backend: backendB }]);

  const pendingB = worldB.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", home: "bxsweepwin", name: "loser-b", who: BY_COMMAND });
  await waitAcquireB;
  const boxB = await pendingB;
  assert.equal(boxB.state, "acquiring");

  const winner = await addMachine(worldA.boxes, { home: "bxsweepwin", name: "winner-a" });
  assert.equal(winner.state, "ready", winner.error ?? "");

  releaseAcquireB();
  const settledB = (await worldB.boxes.settled(boxB))!;
  assert.equal(settledB.state, "failed");
  assert.equal(settledB.guest, null);

  await worldB.boxes.sweep();
  assert.deepEqual(fake.containers(), [winner.guest!.ref]);
  assert.ok(boxVolumeName(winner.guest!.ref) in readVolumes(fake));

  const overwritten = await worldA.boxes.update(
    { threadId: OPERATOR, id: winner.id, keptHome: true, enrolKey: settledB.enrolKey },
    () => ({ state: "failed", guest: null }),
  );
  assert.equal(overwritten, null);
  assert.equal((await worldA.boxes.find(winner.id))?.state, "ready");
});

test("maintenance sweep does not delete pre-existing Docker data after a failed attach", async () => {
  const fake = fakeDockerHost({ failStart: true });
  seedHomeVolume(fake, "bxsweepdocker");
  const dockerVol = boxVolumeName(containerName("bxsweepdocker"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxsweepdocker"), "test")]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const failed = await addMachine(boxes, { home: "bxsweepdocker", name: "fail-start" });
  assert.equal(failed.state, "failed");
  assert.ok(dockerVol in readVolumes(fake));
  assert.ok(homeVolumeName("bxsweepdocker") in readVolumes(fake));

  await boxes.sweep();
  assert.ok(dockerVol in readVolumes(fake), "sweep maintenance must keep pre-existing Docker data while home volume is kept");
  assert.ok(homeVolumeName("bxsweepdocker") in readVolumes(fake));

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  delete host.failStart;
  writeFileSync(hostPath, JSON.stringify(host));

  const retried = await addMachine(boxes, { home: "bxsweepdocker", name: "retry-ok" });
  assert.equal(retried.state, "ready", retried.error ?? "");
  assert.ok(dockerVol in readVolumes(fake));
});

test("thread release starting during capacity check cannot delete the home or forget the operator record", async () => {
  const fake = fakeDockerHost();
  const baseBackend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  let holdCapacity = false;
  let capacityEntered!: () => void;
  const waitCapacity = new Promise<void>((resolve) => {
    capacityEntered = resolve;
  });
  let releaseCapacity!: () => void;
  const gateCapacity = new Promise<void>((resolve) => {
    releaseCapacity = resolve;
  });
  const origCapacity = baseBackend.capacity.bind(baseBackend);
  baseBackend.capacity = async (...args) => {
    if (holdCapacity) {
      capacityEntered();
      await gateCapacity;
    }
    return origCapacity(...args);
  };

  const { boxes, setThreadState } = multiBackendWorld([{ id: "docker", backend: baseBackend }]);
  const tBox = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_COMMAND });
  const settled = (await boxes.settled(tBox))!;
  writeFileSync(join(fake.home(settled.guest!.ref), "data.txt"), "keep\n");
  execFileSync(fake.binary, ["container", "rm", "--force", settled.guest!.ref]);
  await boxes.sweep();
  assert.equal((await boxes.find(settled.id))?.state, "gone");

  holdCapacity = true;
  const addPromise = addMachine(boxes, { home: settled.id, name: "takeover", force: true });
  await waitCapacity;

  setThreadState("ended");
  const releasePromise = boxes.releaseThread(THREAD, "archived");
  await new Promise((resolve) => setTimeout(resolve, 25));
  releaseCapacity();

  const [addResult] = await Promise.allSettled([addPromise, releasePromise]);
  assert.equal(addResult.status, "rejected");
  assert.equal((addResult.reason as BoxError).code, "release_pending");
  assert.equal(await boxes.find(settled.id), null);
});

test("reconciliation keeps old kept snapshots marked boxGone and unkeepForRelease skips them", async () => {
  const fake = fakeDockerHost();
  fake.withIdentityReset("bbbox/linux:1", 9);
  const state = world({
    markersOn: true,
    backend: (storage) => new DockerBackend(dockerConfig(OFF), testContext(storage, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }) as never,
  });
  const first = await addMachine(state.boxes, { name: "snap-orig" });
  assert.equal(first.state, "ready", first.error ?? "");
  const taken = await state.snapshots.take(COMMAND, first, standing(first));
  const snapId = taken.snapshot!.id;
  await state.snapshots.keep({ is: "person" }, standing(first), snapId, { days: 7 });

  await state.boxes.release(OPERATOR, first.id, "remove keeping snapshot", BY_COMMAND);
  const afterRelease = state.store.record(snapId);
  assert.ok(afterRelease?.boxGone !== null);
  assert.ok(afterRelease?.keptUntil !== null);

  seedHomeVolume(fake, first.id);
  state.tick(60_000);
  const replacement = await addMachine(state.boxes, { home: first.id, name: "snap-reborn" });
  assert.equal(replacement.state, "ready", replacement.error ?? "");

  state.tick(60_000);
  await state.snapshots.sweep();
  const afterSweep = state.store.record(snapId);
  assert.ok(afterSweep?.boxGone !== null, "reconciliation must not clear boxGone for an earlier life's snapshot");

  const unkept = await state.snapshots.unkeepForRelease(replacement, BY_COMMAND);
  assert.deepEqual(unkept, []);
  const finalRecord = state.store.record(snapId);
  assert.ok(finalRecord?.keptUntil !== null, "earlier life's kept snapshot must remain kept");
});

test("unnamed --home add refuses a backend marked only-when-named and succeeds with --on", async () => {
  const fake = fakeDockerHost();
  seedHomeVolume(fake, "bxnamedonly");
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }], {
    onlyWhenNamed: (id) => id === "docker",
  });

  const refused = await rejection(addMachine(boxes, { home: "bxnamedonly", name: "no-on" }));
  assert.equal((refused as BoxError).code, "unknown_provider");

  const ok = await addMachine(boxes, { home: "bxnamedonly", on: "docker", name: "with-on" });
  assert.equal(ok.state, "ready", ok.error ?? "");
  assert.equal(ok.backend, "docker");
});

test("stats report and monthly folding attribute each reused box life's running time to its own size", () => {
  const dir = tempDir("stats-life-id");
  const mainDb = new Database(join(dir, "main.db"));
  const files = openBoxFiles({ database: () => mainDb as never }, { log: BOX_LOG_MIGRATIONS, history: BOX_HISTORY_MIGRATIONS, snapshots: [] });
  const hour = 60 * 60_000;
  const day = Date.UTC(2026, 5, 10, 8, 0, 0);
  const store = new BoxLogStore({ file: files.log, now: () => day + 6 * hour });

  const small = { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "none" };
  const large = { cores: 8, memoryMiB: 16384, diskGiB: null, gpu: "none" };
  store.record({ box: "bxstatsize", thread: OPERATOR, name: "small-one", kind: "made", at: day, by: BY_COMMAND, backend: "docker", power: "running", facts: { from: "cold", kind: "linux", os: "linux", backend: "docker", size: small } });
  store.record({ box: "bxstatsize", thread: OPERATOR, name: "small-one", kind: "ready", at: day + 1_000, by: BY_COMMAND, backend: "docker", power: "running" });
  store.record({ box: "bxstatsize", thread: OPERATOR, name: "small-one", kind: "released", at: day + 1_000 + 2 * hour, by: BY_COMMAND, backend: "docker", power: "none" });

  store.record({ box: "bxstatsize", thread: OPERATOR, name: "large-two", kind: "made", at: day + 3 * hour, by: BY_COMMAND, backend: "docker", power: "running", facts: { from: "cold", kind: "linux", os: "linux", backend: "docker", size: large } });
  store.record({ box: "bxstatsize", thread: OPERATOR, name: "large-two", kind: "ready", at: day + 3 * hour + 1_000, by: BY_COMMAND, backend: "docker", power: "running" });
  store.record({ box: "bxstatsize", thread: OPERATOR, name: "large-two", kind: "released", at: day + 3 * hour + 1_000 + hour, by: BY_COMMAND, backend: "docker", power: "none" });

  const data = store.statsData();
  const report = statsReport(
    data,
    { from: { year: 2026, month: 6, day: 10 }, to: { year: 2026, month: 6, day: 10 }, by: "day", group: "size", filters: {} },
    day + 6 * hour,
    "UTC",
  );
  const machines = report.holders.find((holder) => holder.holder === "machines")!;
  const bySize = new Map(machines.groups!.map((group) => [group.key, group.totals.boxHours]));
  assert.equal(bySize.get("2/4096//none"), 2);
  assert.equal(bySize.get("8/16384//none"), 1);

  const folded = foldMonths(data.lives, data.spans, data.failures, data.transfers, day + 6 * hour, "UTC");
  const foldedByCores = new Map(folded.rows.map((row) => [row.size?.cores, row.boxMs]));
  assert.equal(foldedByCores.get(2), 2 * hour + 1_000);
  assert.equal(foldedByCores.get(8), hour + 1_000);
  mainDb.close();
});

test("box history stays scoped to the replacement life after the replacement goes away or fails", async () => {
  const dir = tempDir("history-after-gone");
  const mainDb = new Database(join(dir, "main.db"));
  const files = openBoxFiles({ database: () => mainDb as never }, { log: BOX_LOG_MIGRATIONS, history: BOX_HISTORY_MIGRATIONS, snapshots: [] });
  const logStore = new BoxLogStore({ file: files.log, now: () => 20_000 });

  const fake = fakeDockerHost();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }], { events: logStore });

  const first = await addMachine(boxes, { name: "first" });
  writeFileSync(join(fake.home(first.guest!.ref), "f.txt"), "1");
  await boxes.stop(OPERATOR, first.id, undefined, BY_COMMAND);
  await boxes.release(OPERATOR, first.id, "keep", BY_COMMAND);

  const second = await addMachine(boxes, { home: first.id, name: "second" });
  assert.equal(second.state, "ready", second.error ?? "");
  assert.ok(logStore.events(first.id).every((event) => event.name === "second"));
  assert.equal(logStore.latest(first.id, ["stopped"]), null);

  execFileSync(fake.binary, ["container", "rm", "--force", second.guest!.ref]);
  await boxes.sweep();
  assert.equal((await boxes.find(first.id))?.state, "gone");

  const afterGone = logStore.events(first.id);
  assert.ok(afterGone.length > 0);
  assert.ok(afterGone.every((event) => event.name === "second"), `found earlier life events: ${afterGone.map((e) => `${e.name}:${e.kind}`).join(", ")}`);
  assert.equal(logStore.latest(first.id, ["stopped"]), null);
  mainDb.close();
});

test("failed container removal during attach lets sweep remove the leftover without deleting pre-existing Docker data", async () => {
  const fake = fakeDockerHost({ failStart: true, failRemoveMatching: "^bbbox-bxsweeprem$" });
  seedHomeVolume(fake, "bxsweeprem");
  const dockerVol = boxVolumeName(containerName("bxsweeprem"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxsweeprem"), "test")]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const failed = await addMachine(boxes, { home: "bxsweeprem", name: "fail-rem" });
  assert.equal(failed.state, "failed");
  assert.equal(failed.guest, null);
  assert.deepEqual(fake.containers(), [containerName("bxsweeprem")]);
  assert.ok(dockerVol in readVolumes(fake));

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  delete host.failStart;
  delete host.failRemoveMatching;
  writeFileSync(hostPath, JSON.stringify(host));

  await boxes.sweep();
  assert.deepEqual(fake.containers(), []);
  assert.ok(dockerVol in readVolumes(fake), "sweep must preserve pre-existing Docker data when cleaning up a failed attach leftover");
  assert.ok(homeVolumeName("bxsweeprem") in readVolumes(fake));

  const retried = await addMachine(boxes, { home: "bxsweeprem", name: "retry-rem" });
  assert.equal(retried.state, "ready", retried.error ?? "");
  assert.ok(dockerVol in readVolumes(fake));
});

test("two adds sharing KV cannot run under the same enrolKey or let the loser remove the winner", async () => {
  const fake = fakeDockerHost();
  seedHomeVolume(fake, "bxsharedkv");
  const sharedKv = new MemoryStorage();
  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });

  let enteredA!: () => void;
  let enteredB!: () => void;
  const waitA = new Promise<void>((resolve) => {
    enteredA = resolve;
  });
  const waitB = new Promise<void>((resolve) => {
    enteredB = resolve;
  });
  let releaseA!: () => void;
  let releaseB!: () => void;
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  const gateB = new Promise<void>((resolve) => {
    releaseB = resolve;
  });

  const worldA = multiBackendWorld([{ id: "docker", backend: backendA }], {
    kv: sharedKv,
    resetBoxState: async () => {
      enteredA();
      await gateA;
    },
  });
  const worldB = multiBackendWorld([{ id: "docker", backend: backendB }], {
    kv: sharedKv,
    resetBoxState: async () => {
      enteredB();
      await gateB;
    },
  });

  const addA = addMachine(worldA.boxes, { home: "bxsharedkv", name: "win-a" });
  const addB = addMachine(worldB.boxes, { home: "bxsharedkv", name: "lose-b" });
  await Promise.all([waitA, waitB]);

  releaseA();
  const winner = await addA;
  assert.equal(winner.state, "ready", winner.error ?? "");

  releaseB();
  const loserErr = await rejection(addB);
  assert.equal((loserErr as BoxError).code, "box_exists");
  assert.deepEqual(fake.containers(), [winner.guest!.ref]);
  assert.equal((await worldA.boxes.find("bxsharedkv"))?.state, "ready");
  assert.equal((await worldA.boxes.find("bxsharedkv"))?.name, "win-a");
});

test("old thread release in another process sharing KV cannot delete the replacement or its kept home", async () => {
  const fake = fakeDockerHost();
  const sharedKv = new MemoryStorage();
  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });

  let holdReset = false;
  let resetEntered!: () => void;
  const waitReset = new Promise<void>((resolve) => {
    resetEntered = resolve;
  });
  let releaseReset!: () => void;
  const gateReset = new Promise<void>((resolve) => {
    releaseReset = resolve;
  });

  let beforeReleaseEntered!: () => void;
  const waitBeforeRelease = new Promise<void>((resolve) => {
    beforeReleaseEntered = resolve;
  });
  let releaseBeforeRelease!: () => void;
  const gateBeforeRelease = new Promise<void>((resolve) => {
    releaseBeforeRelease = resolve;
  });

  const worldA = multiBackendWorld([{ id: "docker", backend: backendA }], {
    kv: sharedKv,
    resetBoxState: async () => {
      if (holdReset) {
        holdReset = false;
        resetEntered();
        await gateReset;
      }
    },
  });
  const worldB = multiBackendWorld([{ id: "docker", backend: backendB }], {
    kv: sharedKv,
    beforeRelease: async () => {
      beforeReleaseEntered();
      await gateBeforeRelease;
    },
  });

  const tBox = await worldB.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_COMMAND });
  const settled = (await worldB.boxes.settled(tBox))!;
  writeFileSync(join(fake.home(settled.guest!.ref), "mine.txt"), "safe\n");
  execFileSync(fake.binary, ["container", "rm", "--force", settled.guest!.ref]);
  await worldB.boxes.sweep();
  assert.equal((await worldB.boxes.find(settled.id))?.state, "gone");

  holdReset = true;
  const addPromise = addMachine(worldA.boxes, { home: settled.id, name: "takeover-shared", force: true });
  await waitReset;

  worldB.setThreadState("ended");
  const releasePromise = worldB.boxes.releaseThread(THREAD, "archived");
  await waitBeforeRelease;

  releaseReset();
  const addResult = await rejection(addPromise);
  assert.equal((addResult as BoxError).code, "release_pending");
  releaseBeforeRelease();
  await releasePromise;

  const fake2 = fakeDockerHost();
  const sharedKv2 = new MemoryStorage();
  const backendA2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake2.binary, readyTimeoutMs: 2_000 });
  const backendB2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake2.binary, readyTimeoutMs: 2_000 });
  let enteredBefore2!: () => void;
  const waitBefore2 = new Promise<void>((resolve) => {
    enteredBefore2 = resolve;
  });
  let releaseBefore2!: () => void;
  const gateBefore2 = new Promise<void>((resolve) => {
    releaseBefore2 = resolve;
  });
  const worldA2 = multiBackendWorld([{ id: "docker", backend: backendA2 }], { kv: sharedKv2 });
  const worldB2 = multiBackendWorld([{ id: "docker", backend: backendB2 }], {
    kv: sharedKv2,
    beforeRelease: async () => {
      enteredBefore2();
      await gateBefore2;
    },
  });
  const tBox2 = await worldB2.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_COMMAND });
  const settled2 = (await worldB2.boxes.settled(tBox2))!;
  writeFileSync(join(fake2.home(settled2.guest!.ref), "mine.txt"), "still-safe\n");
  execFileSync(fake2.binary, ["container", "rm", "--force", settled2.guest!.ref]);
  await worldB2.boxes.sweep();

  worldB2.setThreadState("ended");
  const oldRelease2 = worldB2.boxes.releaseThread(THREAD, "archived");
  await waitBefore2;
  await sharedKv2.delete(`box/${THREAD}/${settled2.id}`);
  await sharedKv2.delete(`index/${settled2.id}`);
  const replacement2 = await addMachine(worldA2.boxes, { home: settled2.id, name: "reborn-shared" });
  assert.equal(replacement2.state, "ready", replacement2.error ?? "");

  releaseBefore2();
  await oldRelease2;
  assert.deepEqual(fake2.containers(), [replacement2.guest!.ref]);
  assert.ok(homeVolumeName(settled2.id) in readVolumes(fake2));
  assert.equal((await worldA2.boxes.find(settled2.id))?.state, "ready");
});

test("log pruning keeps a previous life's unique events hidden from the replacement", () => {
  const dir = tempDir("log-trim-life-boundary");
  const mainDb = new Database(join(dir, "main.db"));
  const files = openBoxFiles({ database: () => mainDb as never }, { log: BOX_LOG_MIGRATIONS, history: BOX_HISTORY_MIGRATIONS, snapshots: [] });
  const store = new BoxLogStore({ file: files.log, rowCap: 10, now: () => 50_000 });

  store.record({ box: "bxtrim", thread: OPERATOR, name: "first", kind: "made", at: 1000, by: BY_COMMAND, backend: "docker", power: "running" });
  store.record({ box: "bxtrim", thread: OPERATOR, name: "first", kind: "ready", at: 2000, by: BY_COMMAND, backend: "docker", power: "running" });
  store.record({ box: "bxtrim", thread: OPERATOR, name: "first", kind: "stopped", at: 3000, by: BY_COMMAND, backend: "docker", power: "stopped" });
  store.record({ box: "bxtrim", thread: OPERATOR, name: "first", kind: "gone", at: 4000, by: BY_COMMAND, backend: "docker", power: "none" });

  store.record({ box: "bxtrim", thread: OPERATOR, name: "second", kind: "made", at: 5000, by: BY_COMMAND, backend: "docker", power: "running" });
  store.record({ box: "bxtrim", thread: OPERATOR, name: "second", kind: "ready", at: 6000, by: BY_COMMAND, backend: "docker", power: "running" });
  store.record({ box: "bxtrim", thread: OPERATOR, name: "second", kind: "gone", at: 7000, by: BY_COMMAND, backend: "docker", power: "none" });

  for (let i = 0; i < 4; i++) {
    store.record({ box: "bxother", thread: OPERATOR, name: "other", kind: "ready", at: 8000 + i * 1000, by: BY_COMMAND, backend: "docker", power: "running" });
  }

  const events = store.events("bxtrim");
  assert.ok(events.length > 0);
  assert.ok(events.every((event) => event.name === "second"), `unexpected events: ${events.map((e) => `${e.name}:${e.kind}`).join(", ")}`);
  assert.equal(store.latest("bxtrim", ["stopped"]), null);
  mainDb.close();
});

test("forking a kept snapshot ignores a replacement machine holding the reused box ID", async () => {
  const fake = fakeDockerHost();
  fake.withIdentityReset("bbbox/linux:1", 9);
  const state = world({
    markersOn: true,
    backend: (storage) => new DockerBackend(dockerConfig(OFF), testContext(storage, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }) as never,
  });
  const first = await addMachine(state.boxes, { name: "snap-orig" });
  assert.equal(first.state, "ready", first.error ?? "");
  const taken = await state.snapshots.take(COMMAND, first, standing(first));
  const snapId = taken.snapshot!.id;
  await state.snapshots.keep({ is: "person" }, standing(first), snapId, { days: 7 });
  await state.boxes.release(OPERATOR, first.id, "remove keeping snapshot", BY_COMMAND);

  seedHomeVolume(fake, first.id);
  state.tick(60_000);
  const replacement = await addMachine(state.boxes, { home: first.id, name: "snap-reborn" });
  assert.equal(replacement.state, "ready", replacement.error ?? "");

  await state.boxes.transfer(OPERATOR, replacement.name, THREAD, BY_COMMAND);
  const goneSnapshot = state.store.record(snapId)!;
  assert.ok(goneSnapshot.boxGone !== null);
  const check = await state.snapshots.checkForkGone(goneSnapshot, { asMachine: true });
  assert.equal(check.asMachine, true);
  assert.equal(check.box, null);
  assert.equal(check.snapshot.box.name, "snap-orig");
});

test("failed --home machine reports kept home in boxView, transfer words and warnings, and sweep retry keeps the home", async () => {
  const fake = fakeDockerHost({ failStart: true });
  const vol = seedHomeVolume(fake, "bxfailedview");
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes, kv } = multiBackendWorld([{ id: "docker", backend }]);

  const failed = await addMachine(boxes, { home: "bxfailedview", name: "fail-view" });
  assert.equal(failed.state, "failed");
  assert.equal(failed.guest, null);
  assert.equal(failed.keptHome, true);
  assert.equal(failed.keptHomeVolume, vol);

  const view = boxView(failed, false, { owner: "agent", holder: null }, null, { log: null, reach: null }, backend);
  assert.equal(view.homeVolume, vol);
  assert.equal(view.keptHome, true);
  assert.match(usersMachineWarning(failed, backend), new RegExp(`keeps its home volume ${vol}`));
  const transferred = { box: { ...failed, threadId: THREAD, usersMachine: true }, from: OPERATOR, renamedFrom: null, renamedWhy: null };
  assert.match(transferWords(transferred, "person", backend), new RegExp(`Its home volume ${vol} is kept on release`));
  assert.match(transferWords(transferred, "agent", backend), new RegExp(`Its home volume ${vol} is kept on release`));

  await kv.set(`box/${OPERATOR}/${failed.id}`, {
    ...failed,
    guest: { ref: containerName(failed.id), host: "fake-docker", address: null, size: null, data: { box: failed.id, keptHome: true, containerId: "cid-1" }, homeVolume: vol },
    state: "releasing",
    deleteHome: true,
    releaseRequestedAt: Date.now(),
  });
  await boxes.sweep();
  assert.ok(vol in readVolumes(fake), "sweep retry on a failed --home machine must never delete its home volume");
});

test("DockerBackend.held preserves home volume metadata when listing home volumes fails", async () => {
  const fake = fakeDockerHost();
  const state = dockerWorld(fake, ON);
  const box = await addMachine(state.boxes, { name: "held-fallback" });
  assert.equal(box.state, "ready", box.error ?? "");

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.failVolumeList = true;
  writeFileSync(hostPath, JSON.stringify(host));

  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const held = await backend.held(signal());
  const found = held.find((guest) => guest.owner?.boxId === box.id);
  assert.ok(found);
  assert.equal(found.data?.home, "volume");
  assert.equal(found.homeVolume, undefined);
});
