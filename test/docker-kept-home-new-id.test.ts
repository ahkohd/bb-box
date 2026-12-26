import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DockerBackend } from "../src/backends/docker/backend.ts";
import { boxVolumeName, containerName, dockerVolumeCreateArgs, homeClaimName, homeVolumeCreateArgs, homeVolumeName, parkedName } from "../src/backends/docker/box-container.ts";
import { LABELS } from "../src/backends/docker/cli.ts";
import type { Backend, FieldValue, ReleaseHooks } from "../src/backends/types.ts";
import { BY_COMMAND } from "../src/core/box-log.ts";
import { BoxError, Boxes, OPERATOR, usersMachineWarning, type BoxRecord, type BoxesDeps } from "../src/core/boxes.ts";
import { setAsideOtherMachines } from "../src/plugin/enrol.ts";
import { boxLine, boxView } from "../src/plugin/views.ts";
import { dockerConfig, fakeDockerHost, type FakeDockerHost } from "./fake-docker.ts";
import { MemoryStorage, tempDir, testContext } from "./helpers.ts";
import { THREAD, rejection } from "./snapshot-world.ts";

const ON = { "home-volume": true };
const OFF = { "home-volume": false };
const signal = () => AbortSignal.timeout(30_000);

type Volumes = Record<string, { Labels: Record<string, string> | null }>;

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

test("create, rebuild, release and second attach with a new box ID mount and delete the kept volumes by recorded name", async () => {
  const fake = fakeDockerHost();
  const backendOn = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend: backendOn }]);

  const original = await addMachine(boxes, { name: "orig-one" });
  assert.equal(original.state, "ready", original.error ?? "");
  const homeVol = homeVolumeName(original.id);
  writeFileSync(join(fake.home(original.guest!.ref), "work.txt"), "kept-across-ids\n");
  await boxes.release(OPERATOR, original.id, "remove keeping home", BY_COMMAND);
  assert.ok(homeVol in readVolumes(fake));

  const backendOff = new DockerBackend(dockerConfig(OFF), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes: boxesOff } = multiBackendWorld([{ id: "docker", backend: backendOff }]);
  const dockerVol = boxVolumeName(containerName(original.id));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName(original.id), "test")]);

  const attached = await addMachine(boxesOff, { home: original.id, name: "reborn-one" });
  assert.equal(attached.state, "ready", attached.error ?? "");
  assert.notEqual(attached.id, original.id, "attached machine must get a new box ID");
  assert.equal(attached.keptHomeRef, original.id);
  assert.equal(attached.guest?.homeVolume, homeVol);
  assert.equal(readFileSync(join(fake.home(attached.guest!.ref), "work.txt"), "utf8"), "kept-across-ids\n");

  const view = boxView(attached, true, { owner: "agent", holder: null }, null, { log: null, reach: null }, backendOff);
  assert.equal(view.homeVolume, homeVol);
  assert.equal(view.keptHome, true);
  assert.match(boxLine(attached), new RegExp(`home volume ${homeVol}`));

  const report = await backendOff.doctor(signal());
  assert.ok(report.notes.some((note) => note.includes("reborn-one") && note.includes(homeVol)), JSON.stringify(report.notes));

  await boxesOff.sweep();
  assert.ok(dockerVol in readVolumes(fake), "maintenance must not drop attached external Docker data");
  assert.equal(await backendOff.homeVolumeNow(attached.guest, attached.id, signal()), homeVol);

  const idsPath = join(fake.root, "image-ids.json");
  const ids = existsSync(idsPath) ? (JSON.parse(readFileSync(idsPath, "utf8")) as Record<string, string>) : {};
  ids["bbbox/linux:1"] = "sha256:newimage";
  writeFileSync(idsPath, JSON.stringify(ids));
  const rebuilt = await boxesOff.rebuild(OPERATOR, attached.name, BY_COMMAND);
  assert.equal(rebuilt.home, true);
  assert.equal(rebuilt.to, "sha256:newimage");
  const afterRebuild = (await boxesOff.find(attached.id))!;
  assert.equal(afterRebuild.guest?.homeVolume, homeVol);
  assert.equal(afterRebuild.guest?.data?.dockerVolume, dockerVol);
  assert.equal(readFileSync(join(fake.home(afterRebuild.guest!.ref), "work.txt"), "utf8"), "kept-across-ids\n");
  assert.ok(!fake.containers().some((name) => name.startsWith("bbbox-home-claim-")));

  await boxesOff.release(OPERATOR, attached.id, "remove keeping home again", BY_COMMAND);
  assert.ok(homeVol in readVolumes(fake));

  const second = await addMachine(boxesOff, { home: original.id, name: "reborn-two" });
  assert.equal(second.state, "ready", second.error ?? "");
  assert.notEqual(second.id, original.id);
  assert.notEqual(second.id, attached.id);
  assert.equal(second.guest?.homeVolume, homeVol);
  assert.equal(readFileSync(join(fake.home(second.guest!.ref), "work.txt"), "utf8"), "kept-across-ids\n");

  await boxesOff.release(OPERATOR, second.id, "remove deleting home", BY_COMMAND, { deleteHome: true });
  assert.ok(!(homeVol in readVolumes(fake)), "--delete-home must delete the volume by its recorded name");
});

test("gone thread record is taken off the list with home kept, and a stale release stops retrying once another box mounts the volume", async () => {
  const fake = fakeDockerHost();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes, setThreadState } = multiBackendWorld([{ id: "docker", backend }]);

  const tBox = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_COMMAND });
  const settled = (await boxes.settled(tBox))!;
  const homeVol = homeVolumeName(settled.id);
  writeFileSync(join(fake.home(settled.guest!.ref), "thread.txt"), "from-thread\n");
  execFileSync(fake.binary, ["container", "rm", "--force", settled.guest!.ref]);
  await boxes.sweep();
  assert.equal((await boxes.find(settled.id))?.state, "gone");

  const refused = await rejection(addMachine(boxes, { home: settled.id, name: "needs-force" }));
  assert.equal((refused as BoxError).code, "in_use");

  const recovered = await addMachine(boxes, { home: settled.id, name: "recovered", force: true });
  assert.equal(recovered.state, "ready", recovered.error ?? "");
  assert.notEqual(recovered.id, settled.id);
  assert.equal(await boxes.find(settled.id), null, "old gone record must be taken off the list");
  assert.equal(recovered.replacedThread, THREAD);

  setThreadState("ended");
  await boxes.releaseThread(THREAD, "archived");
  assert.ok(homeVol in readVolumes(fake));
  assert.deepEqual(fake.containers(), [recovered.guest!.ref]);

  const staleHooks: ReleaseHooks = { timing: () => {}, resetting: async () => {}, home: "delete" };
  await backend.release(settled.guest!, staleHooks, signal());
  assert.ok(homeVol in readVolumes(fake), "stale delete-home release must leave mounted volume intact without throwing forever");
  assert.deepEqual(fake.containers(), [recovered.guest!.ref]);
});

test("crash between create and rename is cleaned up by sweep without adopting, and retry clears dead claims while refusing live ones", async () => {
  const fake = fakeDockerHost();
  execFileSync(fake.binary, ["network", "create", "bbbox"]);
  const homeVol = seedHomeVolume(fake, "bxcrash01");
  const dockerVol = boxVolumeName(containerName("bxcrash01"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxcrash01"), "test")]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes, kv } = multiBackendWorld([{ id: "docker", backend }]);
  const capabilities = backend.kinds()[0]!.capabilities;

  const claimName = homeClaimName("bxcrash01");
  const makeClaim = (claimBoxId: string, extraArgs: readonly string[] = []) => {
    execFileSync(fake.binary, [
      "container", "create", "--name", claimName, "--network", "bbbox",
      "--label", `${LABELS.backend}=docker`,
      "--label", `${LABELS.install}=test`,
      "--label", `${LABELS.box}=${claimBoxId}`,
      "--label", `${LABELS.thread}=${OPERATOR}`,
      "--label", `${LABELS.name}=crashed-one`,
      "--label", `${LABELS.kind}=linux`,
      "--label", `${LABELS.homeVolume}=${homeVol}`,
      "--label", `${LABELS.homeBox}=bxcrash01`,
      "--label", `${LABELS.dockerVolume}=${dockerVol}`,
      "--label", `${LABELS.dockerVolumeOf}=${containerName("bxcrash01")}`,
      ...extraArgs,
      "--mount", `type=volume,source=${homeVol},target=/home/box,volume-nocopy`,
      "--volume", `${dockerVol}:/var/lib/docker`,
      "bbbox/linux:1",
    ]);
  };

  makeClaim("bxdeadclaim");
  await boxes.sweep();
  assert.deepEqual(fake.containers(), [], "sweep must remove orphaned claim container");
  assert.equal(await boxes.find("bxdeadclaim"), null, "sweep must never adopt an unstarted claim container");
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));

  makeClaim("bxotherlive", ["--label", `${LABELS.homeClaimProcess}=other-process-uuid`]);
  const otherAcquiring: BoxRecord = {
    id: "bxotherlive",
    threadId: OPERATOR,
    projectId: null,
    name: "other-live",
    kind: "linux",
    kindLabel: "Linux",
    requires: [],
    capabilities,
    backend: "docker",
    backendLabel: "Docker",
    nature: "virtual",
    role: "box",
    size: { cores: 2, memoryMiB: 4096, diskGiB: null },
    guest: null,
    state: "acquiring",
    error: null,
    createdAt: 1,
    readyAt: null,
    releaseRequestedAt: null,
    keepHome: true,
    keptHomeRef: "bxcrash01",
    keptHomeVolume: homeVol,
    acquireProcess: "other-process-uuid",
    resetAt: null,
    timings: {},
    enrol: { state: "off", hostId: null, error: null },
  };
  await kv.set(`box/${OPERATOR}/${otherAcquiring.id}`, otherAcquiring);
  await kv.set(`index/${otherAcquiring.id}`, OPERATOR);
  const blockedByLive = await rejection(addMachine(boxes, { home: "bxcrash01", name: "while-live-claim" }));
  assert.equal((blockedByLive as BoxError).code, "box_exists");
  assert.match(blockedByLive.message, /within 3 minutes/);
  assert.deepEqual(fake.containers(), [claimName], "must not delete a claim whose attempt may still run");

  await kv.set(`box/${OPERATOR}/${otherAcquiring.id}`, { ...otherAcquiring, state: "failed", error: "crashed" });
  const clearedFailed = await addMachine(boxes, { home: "bxcrash01", name: "cleared-failed-claim" });
  assert.equal(clearedFailed.state, "ready", clearedFailed.error ?? "");
  assert.equal(clearedFailed.guest?.homeVolume, homeVol);
  assert.ok(dockerVol in readVolumes(fake));
  await boxes.release(OPERATOR, clearedFailed.id, "keep for next check", BY_COMMAND);

  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxcrash01"), "test")]);
  makeClaim("bxgoneclaim");
  const clearedGone = await addMachine(boxes, { home: "bxcrash01", name: "cleared-gone-claim" });
  assert.equal(clearedGone.state, "ready", clearedGone.error ?? "");
  assert.equal(await boxes.find("bxgoneclaim"), null, "must never adopt a dead claim container");
  assert.ok(dockerVol in readVolumes(fake));
  await boxes.release(OPERATOR, clearedGone.id, "keep for started check", BY_COMMAND);

  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxcrash01"), "test")]);
  makeClaim("bxstartedclaim");
  execFileSync(fake.binary, ["container", "start", claimName]);
  const blockedStarted = await rejection(addMachine(boxes, { home: "bxcrash01", name: "while-started-claim" }));
  assert.equal((blockedStarted as BoxError).code, "home_in_use");
  assert.deepEqual(fake.containers(), [claimName], "must never auto-clear a claim container that started");
  execFileSync(fake.binary, ["container", "rm", "--force", claimName]);

  const ownSeed = await addMachine(boxes, { home: "bxcrash01", name: "read-own-proc" });
  const ownProc = ownSeed.acquireProcess!;
  assert.ok(ownProc, "record should record acquireProcess");
  await boxes.release(OPERATOR, ownSeed.id, "keep for own-process dead claim", BY_COMMAND);
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxcrash01"), "test")]);
  makeClaim("bxowndead", ["--label", `${LABELS.homeClaimProcess}=${ownProc}`]);
  await kv.set(`box/${OPERATOR}/bxowndead`, { ...otherAcquiring, id: "bxowndead", name: "own-dead", acquireProcess: ownProc });
  await kv.set(`index/bxowndead`, OPERATOR);
  const clearedOwn = await addMachine(boxes, { home: "bxcrash01", name: "cleared-own-claim" });
  assert.equal(clearedOwn.state, "ready", clearedOwn.error ?? "");
  assert.equal(clearedOwn.guest?.homeVolume, homeVol);
});

test("failed attach with failed container removal keeps home and pre-existing Docker data through sweep, and retry succeeds with a new ID", async () => {
  const fake = fakeDockerHost({ failStart: true, failRemoveMatching: "^bbbox-" });
  const homeVol = seedHomeVolume(fake, "bxfailrem");
  const dockerVol = boxVolumeName(containerName("bxfailrem"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxfailrem"), "test")]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const failed = await addMachine(boxes, { home: "bxfailrem", name: "fail-one" });
  assert.equal(failed.state, "failed");
  assert.ok(failed.guest, "failed attach with failed cleanup retains guest until cleaned up");
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  delete host.failStart;
  delete host.failRemoveMatching;
  writeFileSync(hostPath, JSON.stringify(host));

  await boxes.sweep();
  assert.equal((await boxes.find(failed.id))?.guest, null, "sweep clears guest once leftover container is removed");
  assert.deepEqual(fake.containers(), []);
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));

  const retried = await addMachine(boxes, { home: "bxfailrem", name: "retry-two" });
  assert.equal(retried.state, "ready", retried.error ?? "");
  assert.notEqual(retried.id, failed.id);
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));
});

test("two concurrent adds from separate processes let only one win and loser touches nothing of the winner", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxrace01");
  const dockerVol = boxVolumeName(containerName("bxrace01"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxrace01"), "test")]);
  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const worldA = multiBackendWorld([{ id: "docker", backend: backendA }]);
  const worldB = multiBackendWorld([{ id: "docker", backend: backendB }]);

  const results = await Promise.allSettled([
    addMachine(worldA.boxes, { home: "bxrace01", name: "racer-a" }),
    addMachine(worldB.boxes, { home: "bxrace01", name: "racer-b" }),
  ]);
  const ready = results.filter((entry): entry is PromiseFulfilledResult<BoxRecord> => entry.status === "fulfilled" && entry.value.state === "ready");
  assert.equal(ready.length, 1, `expected exactly 1 ready winner, got ${JSON.stringify(results.map((r) => (r.status === "fulfilled" ? r.value.state : r.reason?.code)))}`);
  const winner = ready[0]!.value;
  assert.deepEqual(fake.containers(), [winner.guest!.ref]);
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));

  await worldA.boxes.sweep();
  await worldB.boxes.sweep();
  assert.deepEqual(fake.containers(), [winner.guest!.ref]);
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));
});

test("refusals: missing volume, wrong labels, empty volume, UID mismatch, mounted container, volume_not_remounted, multiple backends, only-when-named", async () => {
  const fake = fakeDockerHost({ homeVolumeUid: { [homeVolumeName("bxuid")]: 2000 } });
  execFileSync(fake.binary, ["network", "create", "bbbox"]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  assert.equal(((await rejection(addMachine(boxes, { home: "bxabsent", name: "m1" }))) as BoxError).code, "not_found");

  execFileSync(fake.binary, ["volume", "create", homeVolumeName("bxunlabelled")]);
  assert.equal(((await rejection(addMachine(boxes, { home: "bxunlabelled", name: "m2" }))) as BoxError).code, "home_not_owned");

  execFileSync(fake.binary, [...homeVolumeCreateArgs(homeVolumeName("bxempty"), "bxempty", "test")]);
  assert.equal(((await rejection(addMachine(boxes, { home: "bxempty", name: "m3" }))) as BoxError).code, "home_empty");

  seedHomeVolume(fake, "bxuid");
  assert.equal(((await rejection(addMachine(boxes, { home: "bxuid", name: "m4" }))) as BoxError).code, "home_owner_mismatch");

  const mountedVol = seedHomeVolume(fake, "bxmounted");
  execFileSync(fake.binary, ["container", "create", "--name", "ext-holder", "--network", "bbbox", "--volume", `${mountedVol}:/mnt`, "bbbox/linux:1"]);
  const mountedErr = (await rejection(addMachine(boxes, { home: "bxmounted", name: "m5" }))) as BoxError;
  assert.equal(mountedErr.code, "home_in_use");
  assert.match(mountedErr.message, /ext-holder/);
  execFileSync(fake.binary, ["container", "rm", "--force", "ext-holder"]);

  seedHomeVolume(fake, "bxnodocker");
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(boxVolumeName(containerName("bxnodocker")), containerName("bxnodocker"), "test")]);
  const noDockerBackend = new DockerBackend(dockerConfig({ "home-volume": true, privileged: false }), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes: noDockerBoxes } = multiBackendWorld([{ id: "docker", backend: noDockerBackend }]);
  assert.equal(((await rejection(addMachine(noDockerBoxes, { home: "bxnodocker", name: "m6" }))) as BoxError).code, "volume_not_remounted");

  const fake2 = fakeDockerHost();
  seedHomeVolume(fake, "bxmulti");
  seedHomeVolume(fake2, "bxmulti");
  const b1 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "d1" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const b2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "d2" }), { binary: fake2.binary, readyTimeoutMs: 2_000 });
  const { boxes: multiBoxes } = multiBackendWorld([{ id: "d1", backend: b1 }, { id: "d2", backend: b2 }]);
  assert.equal(((await rejection(addMachine(multiBoxes, { home: "bxmulti", name: "m7" }))) as BoxError).code, "multiple_backends");

  seedHomeVolume(fake, "bxonlynamed");
  const { boxes: namedOnlyBoxes } = multiBackendWorld([{ id: "docker", backend }], { onlyWhenNamed: (id) => id === "docker" });
  assert.equal(((await rejection(addMachine(namedOnlyBoxes, { home: "bxonlynamed", name: "m8" }))) as BoxError).code, "unknown_provider");
  const namedOk = await addMachine(namedOnlyBoxes, { home: "bxonlynamed", on: "docker", name: "m8" });
  assert.equal(namedOk.state, "ready", namedOk.error ?? "");
});

test("owed delete-home release refuses with release_pending, and an in-flight or other-worker release never deletes the home even after the new machine is removed keeping it", async () => {
  const fake = fakeDockerHost();
  const sharedKv = new MemoryStorage();
  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });

  let enteredBefore!: () => void;
  const waitBefore = new Promise<void>((resolve) => {
    enteredBefore = resolve;
  });
  let releaseBefore!: () => void;
  const gateBefore = new Promise<void>((resolve) => {
    releaseBefore = resolve;
  });

  const worldA = multiBackendWorld([{ id: "docker", backend: backendA }], { kv: sharedKv });
  const worldB = multiBackendWorld([{ id: "docker", backend: backendB }], {
    kv: sharedKv,
    beforeRelease: async () => {
      enteredBefore();
      await gateBefore;
    },
  });

  const first = await addMachine(worldB.boxes, { name: "owed-orig" });
  const homeVol = homeVolumeName(first.id);
  writeFileSync(join(fake.home(first.guest!.ref), "data.txt"), "precious\n");

  const pendingDelete = worldB.boxes.release(OPERATOR, first.id, "owed delete home", BY_COMMAND, { deleteHome: true });
  await waitBefore;

  const refused = await rejection(addMachine(worldA.boxes, { home: first.id, name: "blocked-by-owed" }));
  assert.equal((refused as BoxError).code, "release_pending");

  releaseBefore();
  await pendingDelete;
  assert.ok(!(homeVol in readVolumes(fake)));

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

  const threadBox = await worldB2.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_COMMAND });
  const settled = (await worldB2.boxes.settled(threadBox))!;
  const homeVol2 = homeVolumeName(settled.id);
  writeFileSync(join(fake2.home(settled.guest!.ref), "data.txt"), "precious-2\n");
  execFileSync(fake2.binary, ["container", "rm", "--force", settled.guest!.ref]);
  await worldB2.boxes.sweep();

  worldB2.setThreadState("ended");
  const oldRelease = worldB2.boxes.releaseThread(THREAD, "archived");
  await waitBefore2;

  await sharedKv2.delete(`box/${THREAD}/${settled.id}`);
  await sharedKv2.delete(`index/${settled.id}`);
  const attached = await addMachine(worldA2.boxes, { home: settled.id, name: "attached-2" });
  assert.equal(attached.state, "ready", attached.error ?? "");
  await worldA2.boxes.release(OPERATOR, attached.id, "remove keeping home", BY_COMMAND);
  assert.ok(homeVol2 in readVolumes(fake2));

  releaseBefore2();
  await oldRelease;
  assert.ok(homeVol2 in readVolumes(fake2), "resumed old release must not delete home after new machine was removed keeping it");

  const fake3 = fakeDockerHost();
  const backend3 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake3.binary, readyTimeoutMs: 2_000 });
  const world3 = multiBackendWorld([{ id: "docker", backend: backend3 }]);
  const orig3 = await addMachine(world3.boxes, { name: "orig-3" });
  const homeVol3 = homeVolumeName(orig3.id);
  writeFileSync(join(fake3.home(orig3.guest!.ref), "data.txt"), "precious-3\n");
  execFileSync(fake3.binary, ["container", "rm", "--force", orig3.guest!.ref]);
  await world3.boxes.sweep();
  const reborn3 = await addMachine(world3.boxes, { home: orig3.id, name: "reborn-3" });
  assert.equal(reborn3.state, "ready", reborn3.error ?? "");
  await backend3.release(orig3.guest!, { timing: () => {}, resetting: async () => {}, home: "delete" }, signal());
  await world3.boxes.release(OPERATOR, reborn3.id, "remove keeping home", BY_COMMAND);
  await world3.boxes.sweep();
  assert.ok(homeVol3 in readVolumes(fake3), "volume must remain after stale release ran during mount and new machine was later removed keeping home");
});

test("delete-home when container is gone deletes recorded home and Docker data, lost-record path restores and keeps home, and held survives volume ls failure", async () => {
  const fake = fakeDockerHost();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const orig = await addMachine(boxes, { name: "orig-gone" });
  const homeVol = homeVolumeName(orig.id);
  const dockerVol = boxVolumeName(containerName(orig.id));
  writeFileSync(join(fake.home(orig.guest!.ref), "f.txt"), "1\n");
  await boxes.release(OPERATOR, orig.id, "keep home", BY_COMMAND);
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName(orig.id), "test")]);

  const attached = await addMachine(boxes, { home: orig.id, name: "attached-gone" });
  assert.equal(attached.state, "ready", attached.error ?? "");
  assert.equal(attached.guest?.homeVolume, homeVol);

  const freshKv = new MemoryStorage();
  const restoredWorld = multiBackendWorld([{ id: "docker", backend }], { kv: freshKv });
  await restoredWorld.boxes.sweep();
  const restored = (await restoredWorld.boxes.find(attached.id))!;
  assert.ok(restored, "lost-record sweep must restore the attached machine");
  assert.equal(restored.keptHomeRef, orig.id);
  assert.equal(restored.keptHomeVolume, homeVol);
  assert.equal(restored.guest?.homeVolume, homeVol);

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.failVolumeList = true;
  writeFileSync(hostPath, JSON.stringify(host));
  const heldFailed = await backend.held(signal());
  const heldEntry = heldFailed.find((each) => each.owner?.boxId === attached.id);
  assert.equal(heldEntry?.data?.home, "volume");
  assert.equal(heldEntry?.homeVolume, undefined);
  delete host.failVolumeList;
  writeFileSync(hostPath, JSON.stringify(host));

  execFileSync(fake.binary, ["container", "rm", "--force", restored.guest!.ref]);
  await restoredWorld.boxes.release(OPERATOR, restored.id, "delete recorded home and docker data after container gone", BY_COMMAND, { deleteHome: true });
  assert.ok(!(homeVol in readVolumes(fake)), "delete-home when container is gone must delete recorded home volume");
  assert.ok(!(dockerVol in readVolumes(fake)), "delete-home when container is gone must delete recorded Docker data volume");
});

test("every crash point (before create, after create before rename, after rename before start) recovers cleanly and rebuild parked container blocks attach without clashing", async () => {
  const fake = fakeDockerHost();
  execFileSync(fake.binary, ["network", "create", "bbbox"]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes, kv } = multiBackendWorld([{ id: "docker", backend }]);

  const homeVol = seedHomeVolume(fake, "bxpts01");
  const capabilities = backend.kinds()[0]!.capabilities;
  const makeAcquiring = (id: string, name: string): BoxRecord => ({
    id,
    threadId: OPERATOR,
    projectId: null,
    name,
    kind: "linux",
    kindLabel: "Linux",
    requires: [],
    capabilities,
    backend: "docker",
    backendLabel: "Docker",
    nature: "virtual",
    role: "box",
    size: { cores: 2, memoryMiB: 4096, diskGiB: null },
    guest: { ref: containerName(id), host: "fake-docker", address: null, size: null, homeVolume: homeVol, data: { box: id, keptHomeRef: "bxpts01", homeVolume: homeVol } },
    state: "acquiring",
    error: null,
    createdAt: 1,
    readyAt: null,
    releaseRequestedAt: null,
    keepHome: true,
    keptHomeRef: "bxpts01",
    keptHomeVolume: homeVol,
    resetAt: null,
    timings: {},
    enrol: { state: "off", hostId: null, error: null },
  });

  const beforeCreate = makeAcquiring("bxcrashbefore1", "before-create");
  await kv.set(`box/${OPERATOR}/${beforeCreate.id}`, beforeCreate);
  await kv.set(`index/${beforeCreate.id}`, OPERATOR);
  await boxes.sweep();
  const resumedBefore = (await boxes.settled(beforeCreate))!;
  assert.equal(resumedBefore.state, "ready", resumedBefore.error ?? "");
  await boxes.release(OPERATOR, resumedBefore.id, "keep", BY_COMMAND);

  const dockerVol = boxVolumeName(containerName("bxpts01"));
  assert.ok(dockerVol in readVolumes(fake), "plain removal of recovered machine keeps taken-over Docker data");

  const claimAfterCreate = makeAcquiring("bxcrashclaim1", "after-create");
  execFileSync(fake.binary, [
    "container", "create", "--name", homeClaimName("bxpts01"), "--network", "bbbox",
    "--label", `${LABELS.backend}=docker`, "--label", `${LABELS.install}=test`, "--label", `${LABELS.box}=${claimAfterCreate.id}`,
    "--label", `${LABELS.thread}=${OPERATOR}`, "--label", `${LABELS.name}=${claimAfterCreate.name}`, "--label", `${LABELS.kind}=linux`,
    "--label", `${LABELS.homeVolume}=${homeVol}`, "--label", `${LABELS.homeBox}=bxpts01`,
    "--label", `${LABELS.dockerVolume}=${dockerVol}`, "--label", `${LABELS.dockerVolumeOf}=${containerName("bxpts01")}`,
    "--mount", `type=volume,source=${homeVol},target=/home/box,volume-nocopy`,
    "--mount", `type=volume,source=${dockerVol},target=/var/lib/docker`,
    "bbbox/linux:1",
  ]);
  await kv.set(`box/${OPERATOR}/${claimAfterCreate.id}`, claimAfterCreate);
  await kv.set(`index/${claimAfterCreate.id}`, OPERATOR);
  await boxes.sweep();
  const resumedClaim = (await boxes.settled(claimAfterCreate))!;
  assert.equal(resumedClaim.state, "ready", resumedClaim.error ?? "");
  assert.deepEqual(fake.containers(), [containerName(claimAfterCreate.id)]);
  await boxes.release(OPERATOR, resumedClaim.id, "keep", BY_COMMAND);

  const afterRename = makeAcquiring("bxcrashrename1", "after-rename");
  execFileSync(fake.binary, [
    "container", "create", "--name", containerName(afterRename.id), "--network", "bbbox",
    "--label", `${LABELS.backend}=docker`, "--label", `${LABELS.install}=test`, "--label", `${LABELS.box}=${afterRename.id}`,
    "--label", `${LABELS.thread}=${OPERATOR}`, "--label", `${LABELS.name}=${afterRename.name}`, "--label", `${LABELS.kind}=linux`,
    "--label", `${LABELS.homeVolume}=${homeVol}`, "--label", `${LABELS.homeBox}=bxpts01`,
    "--label", `${LABELS.dockerVolume}=${dockerVol}`, "--label", `${LABELS.dockerVolumeOf}=${containerName("bxpts01")}`,
    "--mount", `type=volume,source=${homeVol},target=/home/box,volume-nocopy`,
    "--mount", `type=volume,source=${dockerVol},target=/var/lib/docker`,
    "bbbox/linux:1",
  ]);
  await kv.set(`box/${OPERATOR}/${afterRename.id}`, afterRename);
  await kv.set(`index/${afterRename.id}`, OPERATOR);
  await boxes.sweep();
  const resumedRename = (await boxes.settled(afterRename))!;
  assert.equal(resumedRename.state, "ready", resumedRename.error ?? "");
  assert.deepEqual(fake.containers(), [containerName(afterRename.id)]);

  execFileSync(fake.binary, ["container", "rename", containerName(afterRename.id), parkedName(containerName(afterRename.id))]);
  const blockedByParked = await rejection(addMachine(boxes, { home: "bxpts01", name: "during-parked" }));
  assert.equal((blockedByParked as BoxError).code, "box_exists");
  await kv.delete(`box/${OPERATOR}/${afterRename.id}`);
  await kv.delete(`index/${afterRename.id}`);
  const blockedByParkedContainer = await rejection(addMachine(boxes, { home: "bxpts01", name: "during-parked-2" }));
  assert.equal((blockedByParkedContainer as BoxError).code, "home_in_use");
  assert.match(blockedByParkedContainer.message, /-rebuilding/);
});

test("attaching twice in a row works, doctor names the exact --home ID, and setAsideOtherMachines preserves earlier folders", async () => {
  const fake = fakeDockerHost();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const orig = await addMachine(boxes, { name: "chain-0" });
  const homeVol = homeVolumeName(orig.id);
  writeFileSync(join(fake.home(orig.guest!.ref), "chain.txt"), "v0\n");
  await boxes.release(OPERATOR, orig.id, "keep 0", BY_COMMAND);

  const check0 = (await backend.doctor(signal())).checks.find((each) => each.id === "docker.home-volumes");
  assert.equal(check0?.status, "ok");
  assert.ok(check0?.detail.includes(`--home ${orig.id}`), check0?.detail);

  const r1 = await addMachine(boxes, { home: orig.id, name: "chain-1" });
  assert.equal(r1.state, "ready", r1.error ?? "");
  assert.notEqual(r1.id, orig.id);
  writeFileSync(join(fake.home(r1.guest!.ref), "chain.txt"), "v1\n");
  await boxes.release(OPERATOR, r1.id, "keep 1", BY_COMMAND);

  const check1 = (await backend.doctor(signal())).checks.find((each) => each.id === "docker.home-volumes");
  assert.ok(check1?.detail.includes(`--home ${orig.id}`), check1?.detail);

  const r2 = await addMachine(boxes, { home: orig.id, name: "chain-2" });
  assert.equal(r2.state, "ready", r2.error ?? "");
  assert.notEqual(r2.id, orig.id);
  assert.notEqual(r2.id, r1.id);
  assert.equal(readFileSync(join(fake.home(r2.guest!.ref), "chain.txt"), "utf8"), "v1\n");
  await boxes.release(OPERATOR, r2.id, "keep 2", BY_COMMAND);

  const r3 = await addMachine(boxes, { home: orig.id, name: "chain-3" });
  assert.equal(r3.state, "ready", r3.error ?? "");
  assert.equal(r3.guest?.homeVolume, homeVol);

  const homeDir = tempDir("set-aside-twice");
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
  assert.deepEqual(readdirSync(join(homeDir, ".bb-machines", ".set-aside")).sort(), ["bb.example.com-host-1", "bb.example.com-host-1-2"]);
});

test("existing non-recovered boxes keep exact volume names, labels and Docker calls across acquire, stop, start, rebuild, release and sweep", async () => {
  const fake = fakeDockerHost();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const box = await addMachine(boxes, { name: "ordinary-one" });
  assert.equal(box.state, "ready", box.error ?? "");
  const inspected = JSON.parse(execFileSync(fake.binary, ["container", "inspect", box.guest!.ref], { encoding: "utf8" }))[0] as { Config: { Labels: Record<string, string> } };
  assert.equal(inspected.Config.Labels[LABELS.homeVolume], undefined);
  assert.equal(inspected.Config.Labels[LABELS.homeBox], undefined);
  assert.equal(inspected.Config.Labels[LABELS.dockerVolume], undefined);
  assert.equal(inspected.Config.Labels[LABELS.dockerVolumeOf], undefined);
  assert.equal(box.guest?.homeVolume, homeVolumeName(box.id));

  await boxes.stop(OPERATOR, box.id, undefined, BY_COMMAND);
  await boxes.start(OPERATOR, box.id, undefined, BY_COMMAND);

  const beforeSweep = fake.calls().length;
  await boxes.sweep();
  const sweepCalls = fake.calls().slice(beforeSweep);
  const homeLsInSweep = sweepCalls.filter((args) => args[0] === "volume" && args[1] === "ls" && args.includes("label=bbbox.home=true"));
  assert.equal(homeLsInSweep.length, 1, "sweep should only run held()'s single home volume list, no extra call in #removeOrphanVolumes");

  const idsPath = join(fake.root, "image-ids.json");
  const ids = existsSync(idsPath) ? (JSON.parse(readFileSync(idsPath, "utf8")) as Record<string, string>) : {};
  ids["bbbox/linux:1"] = "sha256:ordinary-v2";
  writeFileSync(idsPath, JSON.stringify(ids));
  await boxes.rebuild(OPERATOR, box.id, BY_COMMAND);

  await boxes.release(OPERATOR, box.id, "done", BY_COMMAND, { deleteHome: true });
  assert.ok(!(homeVolumeName(box.id) in readVolumes(fake)));
});

test("if the kept home disappears before docker create, the auto-created empty volume is rejected before start without deleting unlabelled volumes", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxvanish01");
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.deleteVolumeBeforeCreate = homeVol;
  writeFileSync(hostPath, JSON.stringify(host));

  const box = await addMachine(boxes, { home: "bxvanish01", name: "vanished-home" });
  assert.equal(box.state, "failed");
  assert.equal(box.errorCode, "not_found");
  assert.deepEqual(fake.containers(), [], "claim container must be removed before start");
  assert.equal(
    fake.calls().some((args) => args[0] === "container" && args[1] === "start"),
    false,
    "container must never start when volume vanished before create",
  );
});

test("removing a starting --home machine after container creation keeps both home and pre-existing Docker data", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxstarting01");
  const dockerVol = boxVolumeName(containerName("bxstarting01"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxstarting01"), "test")]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  let releaseAcquire!: () => void;
  let reachedAfterReadyClaim!: () => void;
  const afterReadyClaim = new Promise<void>((resolve) => {
    reachedAfterReadyClaim = resolve;
  });
  const realAcquire = backend.acquire.bind(backend);
  backend.acquire = async (identity, previous, hooks, sig) => {
    const guest = await realAcquire(identity, previous, hooks, sig);
    reachedAfterReadyClaim();
    await new Promise<void>((resolve) => {
      releaseAcquire = resolve;
    });
    return guest;
  };

  const started = await boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "cancel-starting", home: "bxstarting01", who: BY_COMMAND });
  await afterReadyClaim;

  const removing = boxes.release(OPERATOR, started.id, "remove while starting", BY_COMMAND, { deleteHome: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseAcquire();
  await removing;

  assert.deepEqual(fake.containers(), []);
  assert.ok(homeVol in readVolumes(fake), "removing a starting --home machine must keep its home volume");
  assert.ok(dockerVol in readVolumes(fake), "removing a starting --home machine must keep pre-existing Docker data");
});

test("a second process sweeping during an active --home add neither deletes the winner nor overwrites its ready record", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxsweepadd01");
  const dockerVol = boxVolumeName(containerName("bxsweepadd01"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxsweepadd01"), "test")]);
  const sharedKv = new MemoryStorage();

  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const worldA = multiBackendWorld([{ id: "docker", backend: backendA }], { kv: sharedKv });
  const worldB = multiBackendWorld([{ id: "docker", backend: backendB }], { kv: sharedKv });

  let resumeA!: () => void;
  let reachedA!: () => void;
  const aPaused = new Promise<void>((resolve) => {
    reachedA = resolve;
  });
  const realAcquireA = backendA.acquire.bind(backendA);
  backendA.acquire = async (identity, previous, hooks, sig) => {
    reachedA();
    await new Promise<void>((resolve) => {
      resumeA = resolve;
    });
    return realAcquireA(identity, previous, hooks, sig);
  };

  let resumeB!: () => void;
  let reachedB!: () => void;
  const bPaused = new Promise<void>((resolve) => {
    reachedB = resolve;
  });
  const realAcquireB = backendB.acquire.bind(backendB);
  backendB.acquire = async (identity, previous, hooks, sig) => {
    reachedB();
    await new Promise<void>((resolve) => {
      resumeB = resolve;
    });
    return realAcquireB(identity, previous, hooks, sig);
  };

  const added = await worldA.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "sweep-race", home: "bxsweepadd01", who: BY_COMMAND });
  await aPaused;

  const sweepB = worldB.boxes.sweep();
  await bPaused;

  resumeA();
  const winner = (await worldA.boxes.settled(added))!;
  assert.equal(winner.state, "ready", winner.error ?? "");
  const winnerContainerId = fake.inspect(winner.guest!.ref).Id;

  resumeB();
  await sweepB;
  await worldB.boxes.settled(added);

  const finalRecord = await worldA.boxes.find(winner.id);
  assert.equal(finalRecord?.state, "ready", "second worker must not overwrite ready record with failed");
  assert.deepEqual(fake.containers(), [winner.guest!.ref], "second worker must not delete the winning container");
  assert.equal(fake.inspect(winner.guest!.ref).Id, winnerContainerId);
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));
});

test("delayed old thread release paused before writing releasing cannot delete home after new machine kept it", async () => {
  const fake = fakeDockerHost();
  const baseKv = new MemoryStorage();
  let interceptWrite = false;
  let releaseWrite!: () => void;
  let reachedWrite!: () => void;
  const writePaused = new Promise<void>((resolve) => {
    reachedWrite = resolve;
  });
  const kvA: BoxesDeps["kv"] = {
    get: (key) => baseKv.get(key),
    list: (prefix) => baseKv.list(prefix),
    delete: (key) => baseKv.delete(key),
    set: async (key, value) => {
      if (interceptWrite && key.startsWith(`box/${THREAD}/`) && (value as BoxRecord)?.state === "releasing") {
        interceptWrite = false;
        reachedWrite();
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
      }
      await baseKv.set(key, value);
    },
  };
  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const worldA = multiBackendWorld([{ id: "docker", backend: backendA }], { kv: kvA });
  const worldB = multiBackendWorld([{ id: "docker", backend: backendB }], { kv: baseKv });

  const tBox = await worldA.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_COMMAND });
  const settled = (await worldA.boxes.settled(tBox))!;
  const homeVol = homeVolumeName(settled.id);
  writeFileSync(join(fake.home(settled.guest!.ref), "keep-me.txt"), "precious\n");
  execFileSync(fake.binary, ["container", "rm", "--force", settled.guest!.ref]);
  await worldA.boxes.sweep();
  assert.equal((await baseKv.get<BoxRecord>(`box/${THREAD}/${settled.id}`))?.state, "gone");

  worldA.setThreadState("ended");
  interceptWrite = true;
  const delayedRelease = worldA.boxes.releaseThread(THREAD, "archived");
  await writePaused;

  const attached = await addMachine(worldB.boxes, { home: settled.id, name: "took-over", force: true });
  assert.equal(attached.state, "ready", attached.error ?? "");
  await worldB.boxes.release(OPERATOR, attached.id, "remove keeping home", BY_COMMAND);
  assert.ok(homeVol in readVolumes(fake));

  releaseWrite();
  await delayedRelease;
  assert.ok(homeVol in readVolumes(fake), "delayed old release must not delete home after handover");
  assert.equal(readFileSync(join(fake.root, "volume-homes", homeVol, "keep-me.txt"), "utf8"), "precious\n");
});

test("cancelled acquire whose record disappears before ready keeps both home and pre-existing Docker data", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxdisappear1");
  const dockerVol = boxVolumeName(containerName("bxdisappear1"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxdisappear1"), "test")]);
  const sharedKv = new MemoryStorage();

  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const worldA = multiBackendWorld([{ id: "docker", backend: backendA }], { kv: sharedKv });
  const worldB = multiBackendWorld([{ id: "docker", backend: backendB }], { kv: sharedKv });

  let resumeA!: () => void;
  let reachedMark!: () => void;
  const markPaused = new Promise<void>((resolve) => {
    reachedMark = resolve;
  });
  let releaseCalled = false;
  const realAcquire = backendA.acquire.bind(backendA);
  backendA.acquire = async (identity, previous, hooks, sig) => {
    const guest = await realAcquire(identity, previous, hooks, sig);
    reachedMark();
    await new Promise<void>((resolve) => {
      resumeA = resolve;
    });
    return guest;
  };
  const realReleaseA = backendA.release.bind(backendA);
  backendA.release = async (guest, hooks, sig) => {
    releaseCalled = true;
    return realReleaseA(guest, hooks, sig);
  };

  const started = await worldA.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "vanished-rec", home: "bxdisappear1", who: BY_COMMAND });
  await markPaused;

  await worldB.boxes.release(OPERATOR, started.id, "remove while starting", BY_COMMAND);
  assert.equal(await worldB.boxes.find(started.id), null);

  resumeA();
  await worldA.boxes.settled(started);
  assert.equal(releaseCalled, true, "acquiring worker must have run its no-record cleanup release");

  assert.ok(homeVol in readVolumes(fake), "cancelled acquire whose record disappeared must not delete home");
  assert.ok(dockerVol in readVolumes(fake), "cancelled acquire whose record disappeared must not delete pre-existing Docker data");
});

test("pre-existing Docker data disappearing before docker create is rejected before start", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxdvanish01");
  const dockerVol = boxVolumeName(containerName("bxdvanish01"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxdvanish01"), "test")]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.deleteVolumeBeforeCreate = dockerVol;
  writeFileSync(hostPath, JSON.stringify(host));

  const box = await addMachine(boxes, { home: "bxdvanish01", name: "vanished-docker" });
  assert.equal(box.state, "failed");
  assert.equal(box.errorCode, "volume_not_remounted");
  assert.deepEqual(fake.containers(), []);
  assert.ok(homeVol in readVolumes(fake), "home volume must remain intact");
  assert.equal(
    fake.calls().some((args) => args[0] === "container" && args[1] === "start"),
    false,
    "container must never start when Docker data vanished before create",
  );
});

test("second recovery preserves Docker data created under first recovery through container deletion and sweep", async () => {
  const fake = fakeDockerHost();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const orig = await addMachine(boxes, { name: "orig-a" });
  const homeVol = homeVolumeName(orig.id);
  const dockerVol = boxVolumeName(containerName(orig.id));
  writeFileSync(join(fake.home(orig.guest!.ref), "data.txt"), "keep-data\n");
  await boxes.release(OPERATOR, orig.id, "remove keeping home", BY_COMMAND);
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(!(dockerVol in readVolumes(fake)));

  const first = await addMachine(boxes, { home: orig.id, name: "reborn-b" });
  assert.equal(first.state, "ready", first.error ?? "");
  assert.ok(dockerVol in readVolumes(fake), "new Docker data volume should be linked to the home's original box ID");
  const mountsB = fake.inspect(first.guest!.ref).HostConfig.Mounts ?? [];
  assert.equal(mountsB.find((mount) => mount.Target === "/var/lib/docker")?.Name, dockerVol);

  execFileSync(fake.binary, ["container", "rm", "--force", first.guest!.ref]);
  await boxes.sweep();
  assert.equal((await boxes.find(first.id))?.state, "gone");
  assert.ok(dockerVol in readVolumes(fake), "maintenance must keep Docker data volume associated with kept home");

  const second = await addMachine(boxes, { home: orig.id, name: "reborn-c" });
  assert.equal(second.state, "ready", second.error ?? "");
  const mountsC = fake.inspect(second.guest!.ref).HostConfig.Mounts ?? [];
  assert.equal(mountsC.find((mount) => mount.Target === "/var/lib/docker")?.Name, dockerVol, "second recovery must remount first recovery's Docker data");
});

test("maintenance skips deleting unmounted Docker data when home volume listing fails or home-volume is on", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxfailhome01");
  const dockerVol = boxVolumeName(containerName("bxfailhome01"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxfailhome01"), "test")]);
  const backend = new DockerBackend(dockerConfig(OFF), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.failVolumeList = true;
  writeFileSync(hostPath, JSON.stringify(host));

  await boxes.sweep();
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake), "maintenance must not delete recoverable Docker data when volume listing failed");
});

test("removing a failed attach before sweep deletes its leftover container without adopting it or deleting original storage", async () => {
  const fake = fakeDockerHost({ failStart: true, failRemoveMatching: "^bbbox-" });
  const homeVol = seedHomeVolume(fake, "bxremfail01");
  const dockerVol = boxVolumeName(containerName("bxremfail01"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxremfail01"), "test")]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const failed = await addMachine(boxes, { home: "bxremfail01", name: "failed-early-remove" });
  assert.equal(failed.state, "failed");
  assert.equal(fake.containers().length, 1);
  assert.ok(failed.guest, "failed attach with failed cleanup must retain guest until container is removed");

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  delete host.failStart;
  delete host.failRemoveMatching;
  writeFileSync(hostPath, JSON.stringify(host));

  await boxes.release(OPERATOR, failed.id, "remove failed record before sweep", BY_COMMAND);
  assert.equal(await boxes.find(failed.id), null);
  assert.deepEqual(fake.containers(), [], "removing failed record must remove leftover container");
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));

  await boxes.sweep();
  assert.equal((await boxes.list(OPERATOR)).length, 0, "sweep must not adopt a container from a removed failed attempt");
  assert.ok(dockerVol in readVolumes(fake));

  const retried = await addMachine(boxes, { home: "bxremfail01", name: "retry-after-remove" });
  assert.equal(retried.state, "ready", retried.error ?? "");
  assert.equal(retried.guest?.homeVolume, homeVol);
  assert.ok(dockerVol in readVolumes(fake));
});

test("an unrelated reachable Docker provider that does not offer the requested kind does not block automatic discovery", async () => {
  const fakeGpu = fakeDockerHost({ gpus: ["nvidia.com/gpu=0"] });
  const fakeCpu = fakeDockerHost();
  const homeVol = seedHomeVolume(fakeGpu, "bxgpuonly01");

  const gpuBackend = new DockerBackend(
    dockerConfig({ ...ON, gpus: true, "desktop-image": "bbbox/linux-desktop:1" }),
    testContext(new MemoryStorage(), "test", { id: "docker-gpu" }),
    { binary: fakeGpu.binary, readyTimeoutMs: 2_000 },
  );
  const cpuBackend = new DockerBackend(
    dockerConfig({ ...ON, gpus: false, "desktop-image": "" }),
    testContext(new MemoryStorage(), "test", { id: "docker-cpu" }),
    { binary: fakeCpu.binary, readyTimeoutMs: 2_000 },
  );
  const { boxes } = multiBackendWorld([
    { id: "docker-gpu", backend: gpuBackend },
    { id: "docker-cpu", backend: cpuBackend },
  ]);

  const added = await addMachine(boxes, { kind: "linux-desktop", home: "bxgpuonly01", name: "gpu-desk" });
  assert.equal(added.state, "ready", added.error ?? "");
  assert.equal(added.backend, "docker-gpu");
  assert.equal(added.guest?.homeVolume, homeVol);
});

test("old release already inside DockerBackend.release and add paused before handover mutually exclude each other", async () => {
  const fake = fakeDockerHost();
  const baseKv = new MemoryStorage();
  let pauseRelinquish = false;
  let resumeAdd!: () => void;
  let reachedRelinquish!: () => void;
  const addPaused = new Promise<void>((resolve) => {
    reachedRelinquish = resolve;
  });
  const kvAdd: BoxesDeps["kv"] = {
    get: (key) => baseKv.get(key),
    list: (prefix) => baseKv.list(prefix),
    delete: (key) => baseKv.delete(key),
    set: async (key, value) => {
      if (pauseRelinquish && key.startsWith("kept-home-relinquished/")) {
        pauseRelinquish = false;
        reachedRelinquish();
        await new Promise<void>((resolve) => {
          resumeAdd = resolve;
        });
      }
      await baseKv.set(key, value);
    },
  };
  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const worldA = multiBackendWorld([{ id: "docker", backend: backendA }], { kv: baseKv });
  const worldB = multiBackendWorld([{ id: "docker", backend: backendB }], { kv: kvAdd });

  const tBox = await worldA.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_COMMAND });
  const settled = (await worldA.boxes.settled(tBox))!;
  const homeVol = homeVolumeName(settled.id);
  writeFileSync(join(fake.home(settled.guest!.ref), "data.txt"), "safe\n");
  execFileSync(fake.binary, ["container", "rm", "--force", settled.guest!.ref]);
  await worldA.boxes.sweep();
  assert.equal((await baseKv.get<BoxRecord>(`box/${THREAD}/${settled.id}`))?.state, "gone");

  let resumeRelease!: () => void;
  let releaseInsideDocker!: () => void;
  const releasePaused = new Promise<void>((resolve) => {
    releaseInsideDocker = resolve;
  });
  const realRelease = backendA.release.bind(backendA);
  backendA.release = async (guest, hooks, sig) => {
    releaseInsideDocker();
    await new Promise<void>((resolve) => {
      resumeRelease = resolve;
    });
    return realRelease(guest, hooks, sig);
  };

  pauseRelinquish = true;
  const adding = addMachine(worldB.boxes, { home: settled.id, name: "racing-add", force: true });
  await addPaused;

  worldA.setThreadState("ended");
  const releasing = worldA.boxes.releaseThread(THREAD, "archived");
  await releasePaused;

  resumeAdd();
  const addErr = await rejection(adding);
  assert.equal((addErr as BoxError).code, "release_pending", "add must refuse rather than delete a releasing record already inside Docker");
  assert.equal((await baseKv.get<BoxRecord>(`box/${THREAD}/${settled.id}`))?.state, "releasing");

  resumeRelease();
  await releasing;
});

test("handover prevents a delayed old release from deleting pre-existing Docker data after a failed attach", async () => {
  const fake = fakeDockerHost();
  const baseKv = new MemoryStorage();
  let interceptWrite = false;
  let releaseWrite!: () => void;
  let reachedWrite!: () => void;
  const writePaused = new Promise<void>((resolve) => {
    reachedWrite = resolve;
  });
  const kvA: BoxesDeps["kv"] = {
    get: (key) => baseKv.get(key),
    list: (prefix) => baseKv.list(prefix),
    delete: (key) => baseKv.delete(key),
    set: async (key, value) => {
      if (interceptWrite && key.startsWith(`box/${THREAD}/`) && (value as BoxRecord)?.state === "releasing") {
        interceptWrite = false;
        reachedWrite();
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
      }
      await baseKv.set(key, value);
    },
  };
  const backendA = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const worldA = multiBackendWorld([{ id: "docker", backend: backendA }], { kv: kvA });
  const worldB = multiBackendWorld([{ id: "docker", backend: backendB }], { kv: baseKv });

  const tBox = await worldA.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux", who: BY_COMMAND });
  const settled = (await worldA.boxes.settled(tBox))!;
  const homeVol = homeVolumeName(settled.id);
  const dockerVol = boxVolumeName(containerName(settled.id));
  writeFileSync(join(fake.home(settled.guest!.ref), "keep.txt"), "yes\n");
  execFileSync(fake.binary, ["container", "rm", "--force", settled.guest!.ref]);
  await worldA.boxes.sweep();
  assert.ok(dockerVol in readVolumes(fake));

  worldA.setThreadState("ended");
  interceptWrite = true;
  const delayedRelease = worldA.boxes.releaseThread(THREAD, "archived");
  await writePaused;

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.failStart = true;
  writeFileSync(hostPath, JSON.stringify(host));
  const failedAttach = await addMachine(worldB.boxes, { home: settled.id, name: "failed-attach", force: true });
  assert.equal(failedAttach.state, "failed");
  delete host.failStart;
  writeFileSync(hostPath, JSON.stringify(host));

  releaseWrite();
  await delayedRelease;
  assert.ok(homeVol in readVolumes(fake), "delayed old release must keep handed-over home");
  assert.ok(dockerVol in readVolumes(fake), "delayed old release must keep handed-over pre-existing Docker data");
});

test("first worker paused after rename before starting does not remove the container after a second worker finishes it", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxsweepfin01");
  const sharedKv = new MemoryStorage();
  const backend1 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backend2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const world1 = multiBackendWorld([{ id: "docker", backend: backend1 }], { kv: sharedKv });
  const world2 = multiBackendWorld([{ id: "docker", backend: backend2 }], { kv: sharedKv });

  let resumeWorker1!: () => void;
  let worker1BeforeStarting!: () => void;
  const pausedBeforeStarting = new Promise<void>((resolve) => {
    worker1BeforeStarting = resolve;
  });
  const realAcquire1 = backend1.acquire.bind(backend1);
  backend1.acquire = async (identity, previous, hooks, sig) => {
    const wrappedHooks = {
      ...hooks,
      starting: async () => {
        worker1BeforeStarting();
        await new Promise<void>((resolve) => {
          resumeWorker1 = resolve;
        });
        return hooks.starting();
      },
    };
    return realAcquire1(identity, previous, wrappedHooks, sig);
  };

  const added = await world1.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "sweep-fin", home: "bxsweepfin01", who: BY_COMMAND });
  await pausedBeforeStarting;

  await world2.boxes.sweep();
  const finished = (await world2.boxes.settled(added))!;
  assert.equal(finished.state, "ready", finished.error ?? "");
  const containerId = fake.inspect(finished.guest!.ref).Id;

  resumeWorker1();
  await world1.boxes.settled(added);

  assert.equal((await world2.boxes.find(finished.id))?.state, "ready");
  assert.deepEqual(fake.containers(), [finished.guest!.ref], "worker 1 must not delete the container worker 2 already started");
  assert.equal(fake.inspect(finished.guest!.ref).Id, containerId);
  assert.ok(homeVol in readVolumes(fake));
});

test("rebuild enabling Docker for the first time on a recovered machine links Docker data to the kept home for the next recovery", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxrebdoc01");
  const dockerVol = boxVolumeName(containerName("bxrebdoc01"));

  const backendOff = new DockerBackend(dockerConfig({ ...ON, privileged: false }), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const sharedKv = new MemoryStorage();
  const worldOff = multiBackendWorld([{ id: "docker", backend: backendOff }], { kv: sharedKv });

  const b = await addMachine(worldOff.boxes, { home: "bxrebdoc01", name: "no-docker-yet" });
  assert.equal(b.state, "ready", b.error ?? "");
  assert.ok(!(dockerVol in readVolumes(fake)));

  const idsPath = join(fake.root, "image-ids.json");
  const ids = existsSync(idsPath) ? (JSON.parse(readFileSync(idsPath, "utf8")) as Record<string, string>) : {};
  ids["bbbox/linux:1"] = "sha256:with-docker-v2";
  writeFileSync(idsPath, JSON.stringify(ids));

  const backendOn = new DockerBackend(dockerConfig({ ...ON, privileged: true }), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const worldOn = multiBackendWorld([{ id: "docker", backend: backendOn }], { kv: sharedKv });
  await worldOn.boxes.rebuild(OPERATOR, b.id, BY_COMMAND);
  assert.ok(dockerVol in readVolumes(fake), "rebuild enabling Docker must create Docker volume linked to kept home");
  const rebuiltMounts = fake.inspect(b.guest!.ref).HostConfig.Mounts ?? [];
  assert.equal(rebuiltMounts.find((mount) => mount.Target === "/var/lib/docker")?.Name, dockerVol);

  execFileSync(fake.binary, ["container", "rm", "--force", b.guest!.ref]);
  await worldOn.boxes.sweep();
  assert.ok(dockerVol in readVolumes(fake), "maintenance must keep rebuild-created Docker data linked to kept home");

  const c = await addMachine(worldOn.boxes, { home: "bxrebdoc01", name: "recovered-with-docker" });
  assert.equal(c.state, "ready", c.error ?? "");
  const cMounts = fake.inspect(c.guest!.ref).HostConfig.Mounts ?? [];
  assert.equal(cMounts.find((mount) => mount.Target === "/var/lib/docker")?.Name, dockerVol);
  assert.ok(homeVol in readVolumes(fake));
});

test("boxView exposes distinct homeVolumeBoxId values for two recovered machines instead of a boolean", async () => {
  const fake = fakeDockerHost();
  const homeA = seedHomeVolume(fake, "bxbackupa1");
  const homeC = seedHomeVolume(fake, "bxbackupc2");
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const b = await addMachine(boxes, { home: "bxbackupa1", name: "rec-b" });
  const d = await addMachine(boxes, { home: "bxbackupc2", name: "rec-d" });
  const viewB = boxView(b, true, { owner: "agent", holder: null }, null, { log: null, reach: null }, backend);
  const viewD = boxView(d, true, { owner: "agent", holder: null }, null, { log: null, reach: null }, backend);
  assert.equal(viewB.homeVolume, homeA);
  assert.equal(viewB.homeVolumeBoxId, "bxbackupa1");
  assert.equal(viewD.homeVolume, homeC);
  assert.equal(viewD.homeVolumeBoxId, "bxbackupc2");
  assert.notEqual(viewB.homeVolumeBoxId, viewD.homeVolumeBoxId);
});

test("two simultaneous adds with shared KV let the Docker claim winner succeed and do not block --delete-home", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxsharedrace1");
  const sharedKv = new MemoryStorage();
  let bothReadyToWrite = 0;
  let releaseWriters!: () => void;
  const writersGate = new Promise<void>((resolve) => {
    releaseWriters = resolve;
  });
  const wrapKv = (): BoxesDeps["kv"] => ({
    get: (key) => sharedKv.get(key),
    list: (prefix) => sharedKv.list(prefix),
    delete: (key) => sharedKv.delete(key),
    set: async (key, value) => {
      if (key.startsWith(`box/${OPERATOR}/`) && (value as BoxRecord)?.state === "acquiring" && (value as BoxRecord)?.guest === null) {
        bothReadyToWrite++;
        if (bothReadyToWrite === 2) releaseWriters();
        await writersGate;
      }
      await sharedKv.set(key, value);
    },
  });
  const backend1 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backend2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const world1 = multiBackendWorld([{ id: "docker", backend: backend1 }], { kv: wrapKv() });
  const world2 = multiBackendWorld([{ id: "docker", backend: backend2 }], { kv: wrapKv() });

  let resume2!: () => void;
  let reached2!: () => void;
  const paused2 = new Promise<void>((resolve) => {
    reached2 = resolve;
  });
  const realAcquire2 = backend2.acquire.bind(backend2);
  backend2.acquire = async (identity, previous, hooks, sig) => {
    reached2();
    await new Promise<void>((resolve) => {
      resume2 = resolve;
    });
    return realAcquire2(identity, previous, hooks, sig);
  };

  let resume1!: () => void;
  let reached1!: () => void;
  const paused1 = new Promise<void>((resolve) => {
    reached1 = resolve;
  });
  const realAcquire1 = backend1.acquire.bind(backend1);
  backend1.acquire = async (identity, previous, hooks, sig) => {
    reached1();
    await new Promise<void>((resolve) => {
      resume1 = resolve;
    });
    return realAcquire1(identity, previous, hooks, sig);
  };

  const p1 = world1.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "contender-1", home: "bxsharedrace1", who: BY_COMMAND });
  const p2 = world2.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "contender-2", home: "bxsharedrace1", who: BY_COMMAND });
  const [r1, r2] = await Promise.all([p1, p2]);
  await Promise.all([paused1, paused2]);

  resume1();
  const settled1 = (await world1.boxes.settled(r1))!;
  assert.equal(settled1.state, "ready", "winner owning the Docker claim must not fail because contender 2 is still acquiring");

  resume2();
  const settled2 = (await world2.boxes.settled(r2))!;
  assert.equal(settled2.state, "failed");

  await world1.boxes.release(OPERATOR, settled1.id, "explicit delete-home on winner", BY_COMMAND, { deleteHome: true });
  assert.ok(!(homeVol in readVolumes(fake)), "losing contender must not prevent --delete-home on the winner");
});

test("restart refuses an unstarted claim container whose pre-existing Docker data was replaced with an unlabelled volume", async () => {
  const fake = fakeDockerHost();
  execFileSync(fake.binary, ["network", "create", "bbbox"]);
  const homeVol = seedHomeVolume(fake, "bxresdoc01");
  const dockerVol = boxVolumeName(containerName("bxresdoc01"));
  const sharedKv = new MemoryStorage();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }], { kv: sharedKv });
  const capabilities = backend.kinds()[0]!.capabilities;

  const claimName = homeClaimName("bxresdoc01");
  execFileSync(fake.binary, [
    "container", "create", "--name", claimName, "--network", "bbbox",
    "--label", `${LABELS.backend}=docker`, "--label", `${LABELS.install}=test`, "--label", `${LABELS.box}=bxresclaim01`,
    "--label", `${LABELS.thread}=${OPERATOR}`, "--label", `${LABELS.name}=resumed-bad-docker`, "--label", `${LABELS.kind}=linux`,
    "--label", `${LABELS.homeVolume}=${homeVol}`, "--label", `${LABELS.homeBox}=bxresdoc01`,
    "--label", `${LABELS.dockerVolume}=${dockerVol}`, "--label", `${LABELS.dockerVolumeOf}=${containerName("bxresdoc01")}`,
    "--mount", `type=volume,source=${homeVol},target=/home/box,volume-nocopy`,
    "--volume", `${dockerVol}:/var/lib/docker`,
    "bbbox/linux:1",
  ]);
  const acquiring: BoxRecord = {
    id: "bxresclaim01",
    threadId: OPERATOR,
    projectId: null,
    name: "resumed-bad-docker",
    kind: "linux",
    kindLabel: "Linux",
    requires: [],
    capabilities,
    backend: "docker",
    backendLabel: "Docker",
    nature: "virtual",
    role: "box",
    size: { cores: 2, memoryMiB: 4096, diskGiB: null },
    guest: {
      ref: containerName("bxresclaim01"),
      host: "fake-docker",
      address: null,
      size: null,
      homeVolume: homeVol,
      data: { box: "bxresclaim01", keptHomeRef: "bxresdoc01", homeVolume: homeVol, dockerVolume: dockerVol, dockerVolumeOf: containerName("bxresdoc01") },
    },
    state: "acquiring",
    error: null,
    createdAt: 1,
    readyAt: null,
    releaseRequestedAt: null,
    keepHome: true,
    keptHomeRef: "bxresdoc01",
    keptHomeVolume: homeVol,
    resetAt: null,
    timings: {},
    enrol: { state: "off", hostId: null, error: null },
  };
  await sharedKv.set(`box/${OPERATOR}/${acquiring.id}`, acquiring);
  await sharedKv.set(`index/${acquiring.id}`, OPERATOR);

  await boxes.sweep();
  const settled = (await boxes.settled(acquiring))!;
  assert.equal(settled.state, "failed");
  assert.equal(settled.errorCode, "volume_not_remounted");
  assert.deepEqual(fake.containers(), [], "unstarted claim with unlabelled Docker data must be removed, never started");
});

test("failed restart when Docker is unreachable retains guest so early remove cleans container without adoption", async () => {
  const fake = fakeDockerHost();
  execFileSync(fake.binary, ["network", "create", "bbbox"]);
  const homeVol = seedHomeVolume(fake, "bxunreach01");
  const dockerVol = boxVolumeName(containerName("bxunreach01"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxunreach01"), "test")]);
  const sharedKv = new MemoryStorage();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }], { kv: sharedKv });
  const capabilities = backend.kinds()[0]!.capabilities;

  const finalName = containerName("bxunreachbox");
  execFileSync(fake.binary, [
    "container", "create", "--name", finalName, "--network", "bbbox",
    "--label", `${LABELS.backend}=docker`, "--label", `${LABELS.install}=test`, "--label", `${LABELS.box}=bxunreachbox`,
    "--label", `${LABELS.thread}=${OPERATOR}`, "--label", `${LABELS.name}=interrupted-rename`, "--label", `${LABELS.kind}=linux`,
    "--label", `${LABELS.homeVolume}=${homeVol}`, "--label", `${LABELS.homeBox}=bxunreach01`,
    "--label", `${LABELS.dockerVolume}=${dockerVol}`, "--label", `${LABELS.dockerVolumeOf}=${containerName("bxunreach01")}`,
    "--mount", `type=volume,source=${homeVol},target=/home/box,volume-nocopy`,
    "--volume", `${dockerVol}:/var/lib/docker`,
    "bbbox/linux:1",
  ]);
  const acquiring: BoxRecord = {
    id: "bxunreachbox",
    threadId: OPERATOR,
    projectId: null,
    name: "interrupted-rename",
    kind: "linux",
    kindLabel: "Linux",
    requires: [],
    capabilities,
    backend: "docker",
    backendLabel: "Docker",
    nature: "virtual",
    role: "box",
    size: { cores: 2, memoryMiB: 4096, diskGiB: null },
    guest: {
      ref: finalName,
      host: "fake-docker",
      address: null,
      size: null,
      homeVolume: homeVol,
      data: { box: "bxunreachbox", keptHomeRef: "bxunreach01", homeVolume: homeVol, dockerVolume: dockerVol, dockerVolumeOf: containerName("bxunreach01") },
    },
    state: "acquiring",
    error: null,
    createdAt: 1,
    readyAt: null,
    releaseRequestedAt: null,
    keepHome: true,
    keptHomeRef: "bxunreach01",
    keptHomeVolume: homeVol,
    resetAt: null,
    timings: {},
    enrol: { state: "off", hostId: null, error: null },
  };
  await sharedKv.set(`box/${OPERATOR}/${acquiring.id}`, acquiring);
  await sharedKv.set(`index/${acquiring.id}`, OPERATOR);

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.down = true;
  writeFileSync(hostPath, JSON.stringify(host));

  await boxes.sweep();
  const failed = (await boxes.settled(acquiring))!;
  assert.equal(failed.state, "failed");
  assert.ok(failed.guest, "failed resumed attach must retain guest when Docker was unreachable");

  delete host.down;
  writeFileSync(hostPath, JSON.stringify(host));

  await boxes.release(OPERATOR, failed.id, "remove failed after Docker returns", BY_COMMAND);
  assert.deepEqual(fake.containers(), [], "removing failed record must remove leftover container");
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));

  await boxes.sweep();
  assert.equal((await boxes.list(OPERATOR)).length, 0, "sweep must not adopt any container");
  assert.ok(dockerVol in readVolumes(fake));
});

test("failed post-create verification never deletes an unlabelled populated replacement volume", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxreplace01");
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const realProbe = backend.probeKeptHome.bind(backend);
  backend.probeKeptHome = async (homeRef, kind, sig, opts) => {
    return realProbe(homeRef, kind, sig, opts);
  };
  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.replaceVolumeBeforeCreate = homeVol;
  writeFileSync(hostPath, JSON.stringify(host));

  const box = await addMachine(boxes, { home: "bxreplace01", name: "replaced-unlabelled" });
  assert.equal(box.state, "failed");
  assert.equal(box.errorCode, "not_found");
  assert.deepEqual(fake.containers(), []);
  assert.ok(homeVol in readVolumes(fake), "must never delete an unlabelled replacement volume");
  assert.equal(readFileSync(join(fake.root, "volume-homes", homeVol, "restored.txt"), "utf8"), "user-restored\n");
});

test("R3-F1: sweep preserves original Docker data after missing home fails verification and doctor lists unmounted Docker data", async () => {
  for (const cfg of [ON, OFF]) {
    const fake = fakeDockerHost();
    const homeVol = seedHomeVolume(fake, "bxr3f1");
    const dockerVol = boxVolumeName(containerName("bxr3f1"));
    execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxr3f1"), "test")]);
    const backend = new DockerBackend(dockerConfig(cfg), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
    const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

    const hostPath = join(fake.root, "host.json");
    const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
    host.deleteVolumeBeforeCreate = homeVol;
    writeFileSync(hostPath, JSON.stringify(host));

    const failed = await addMachine(boxes, { home: "bxr3f1", name: "vanished-r3f1" });
    assert.equal(failed.state, "failed");
    assert.equal(failed.errorCode, "not_found");
    assert.ok(dockerVol in readVolumes(fake));

    await boxes.sweep();
    assert.ok(dockerVol in readVolumes(fake), "orphan maintenance must not delete original Docker data after home vanished");

    const check = (await backend.doctor(signal())).checks.find((each) => each.id === "docker.home-volumes");
    assert.equal(check?.status, "ok");
    assert.ok(check?.detail.includes(dockerVol), `doctor must list unmounted Docker data volume ${dockerVol}: ${check?.detail}`);
  }
});

test("R3-F1b: plain removal of a recovered machine keeps both its home and its taken-over Docker data volume", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxkeepboth1");
  const dockerVol = boxVolumeName(containerName("bxkeepboth1"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxkeepboth1"), "test")]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const b = await addMachine(boxes, { home: "bxkeepboth1", name: "plain-remove-b" });
  assert.equal(b.state, "ready", b.error ?? "");
  await boxes.release(OPERATOR, b.id, "plain removal", BY_COMMAND);
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake), "plain removal must keep taken-over Docker data beside kept home");

  await boxes.sweep();
  assert.ok(dockerVol in readVolumes(fake));

  const c = await addMachine(boxes, { home: "bxkeepboth1", name: "plain-remove-c" });
  assert.equal(c.state, "ready", c.error ?? "");
  await boxes.release(OPERATOR, c.id, "explicit delete-home", BY_COMMAND, { deleteHome: true });
  assert.ok(!(homeVol in readVolumes(fake)));
  assert.ok(!(dockerVol in readVolumes(fake)));
});

test("R3-F2: disposing creator paused at verifyAfterCreate cannot remove a container worker 2 already renamed and started", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxr3f2");
  const sharedKv = new MemoryStorage();
  const backend1 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backend2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const world1 = multiBackendWorld([{ id: "docker", backend: backend1 }], { kv: sharedKv });
  const world2 = multiBackendWorld([{ id: "docker", backend: backend2 }], { kv: sharedKv });

  let openGate!: () => void;
  let reachedGate!: () => void;
  const gateReached = new Promise<void>((resolve) => {
    reachedGate = resolve;
  });
  const realAcquire1 = backend1.acquire.bind(backend1);
  backend1.acquire = async (identity, previous, hooks, sig) => {
    const wrappedHooks = {
      ...hooks,
      verifyAfterCreate: async () => {
        await hooks.verifyAfterCreate?.();
        reachedGate();
        await new Promise<void>((resolve) => {
          openGate = resolve;
        });
      },
    };
    return realAcquire1(identity, previous, wrappedHooks, sig);
  };

  const added = await world1.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "dispose-race", home: "bxr3f2", who: BY_COMMAND });
  await gateReached;

  await world2.boxes.sweep();
  const ready = (await world2.boxes.settled(added))!;
  assert.equal(ready.state, "ready", ready.error ?? "");
  const markerPath = join(fake.root, "containers", ready.guest!.ref, "etc", "live-marker");
  writeFileSync(markerPath, "still-running\n");

  const disposing = world1.boxes.dispose();
  openGate();
  await disposing;

  assert.equal((await world2.boxes.find(ready.id))?.state, "ready");
  assert.deepEqual(fake.containers(), [ready.guest!.ref], "aborted creator must never remove a running container");
  assert.equal(readFileSync(markerPath, "utf8"), "still-running\n");
  assert.ok(homeVol in readVolumes(fake));
});

test("R3-F3: lost rename reply leaves an unstarted container that sweep never restores as a machine and never deletes original storage", async () => {
  const fake = fakeDockerHost({ failAfterRename: true, downAfterRename: true });
  const homeVol = seedHomeVolume(fake, "bxr3f3");
  const dockerVol = boxVolumeName(containerName("bxr3f3"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxr3f3"), "test")]);
  const sharedKv = new MemoryStorage();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }], { kv: sharedKv });

  const failed = await addMachine(boxes, { home: "bxr3f3", name: "lost-rename" });
  assert.equal(failed.state, "failed");

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  delete host.down;
  delete host.failAfterRename;
  delete host.downAfterRename;
  writeFileSync(hostPath, JSON.stringify(host));

  assert.deepEqual(fake.containers(), [containerName(failed.id)], "container was renamed on daemon before disconnect");
  assert.equal(fake.inspect(containerName(failed.id)).State.Status, "created");

  await sharedKv.delete(`box/${OPERATOR}/${failed.id}`);
  await sharedKv.delete(`index/${failed.id}`);

  await boxes.sweep();
  assert.equal((await boxes.list(OPERATOR)).length, 0, "sweep must never restore a never-started container as a machine");
  assert.deepEqual(fake.containers(), [], "sweep removes orphaned never-started container");
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));

  const retried = await addMachine(boxes, { home: "bxr3f3", name: "retry-after-lost-rename" });
  assert.equal(retried.state, "ready", retried.error ?? "");
  assert.ok(dockerVol in readVolumes(fake));
});

test("R3-F4: changing an interrupted --delete-home removal to keep clears the deletion mark, and a dangling mark with no record or container is void", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxr3f4");
  const sharedKv = new MemoryStorage();
  const backend1 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backend2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const world1 = multiBackendWorld([{ id: "docker", backend: backend1 }], { kv: sharedKv });
  const world2 = multiBackendWorld([{ id: "docker", backend: backend2 }], { kv: sharedKv });

  const b = await addMachine(world1.boxes, { home: "bxr3f4", name: "interrupted-del" });
  assert.equal(b.state, "ready", b.error ?? "");

  let reachedRelease1!: () => void;
  const release1Paused = new Promise<void>((resolve) => {
    reachedRelease1 = resolve;
  });
  backend1.release = async () => {
    reachedRelease1();
    await new Promise<void>(() => {});
  };

  void world1.boxes.release(OPERATOR, b.id, "remove deleting home", BY_COMMAND, { deleteHome: true });
  await release1Paused;
  assert.ok(await sharedKv.get("kept-home-deleting/bxr3f4"));

  await world2.boxes.release(OPERATOR, b.id, "remove again keeping home", BY_COMMAND, { deleteHome: false });
  assert.equal(await world2.boxes.find(b.id), null);
  assert.equal(await sharedKv.get("kept-home-deleting/bxr3f4"), undefined, "forgetting the machine must clear its deletion mark");
  assert.ok(homeVol in readVolumes(fake));

  await world2.boxes.sweep();
  const reattached = await addMachine(world2.boxes, { home: "bxr3f4", name: "reattached-after-clear" });
  assert.equal(reattached.state, "ready", reattached.error ?? "");
  await world2.boxes.release(OPERATOR, reattached.id, "keep", BY_COMMAND);

  await sharedKv.set("kept-home-deleting/bxr3f4", { byBoxId: "bxghostdel", at: 1, backend: "docker", guestRef: "bbbox-bxghostdel" });
  const afterVoid = await addMachine(world2.boxes, { home: "bxr3f4", name: "after-void-mark" });
  assert.equal(afterVoid.state, "ready", afterVoid.error ?? "");
  assert.equal(await sharedKv.get("kept-home-deleting/bxr3f4"), undefined);
});

test("R3-F5 and F8(a): two servers on one install, B --delete-home meets C unstarted claim, ends at once naming claim, and server 1 sweep never deletes C's kept home or Docker data", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxr3f5");
  const dockerVol = boxVolumeName(containerName("bxr3f5"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxr3f5"), "test")]);

  const logs1: string[] = [];
  const kv1 = new MemoryStorage();
  const kv2 = new MemoryStorage();
  const backend1 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backend2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const world1 = multiBackendWorld([{ id: "docker", backend: backend1 }], { kv: kv1, log: (line) => logs1.push(line) });
  const world2 = multiBackendWorld([{ id: "docker", backend: backend2 }], { kv: kv2 });

  const b = await addMachine(world1.boxes, { home: "bxr3f5", name: "winner-b" });
  assert.equal(b.state, "ready", b.error ?? "");
  execFileSync(fake.binary, ["container", "rm", "--force", b.guest!.ref]);

  const createdFile = join(fake.root, "c-claim-created");
  const releaseFile = join(fake.root, "c-claim-release");
  let cId = "";
  const realAcquire2 = backend2.acquire.bind(backend2);
  backend2.acquire = async (identity, previous, hooks, sig) => {
    cId = identity.boxId;
    fake.set({ holdAfterCreate: { boxId: cId, createdFile, releaseFile } });
    return realAcquire2(identity, previous, hooks, sig);
  };
  const recC = await world2.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "contender-c", home: "bxr3f5", who: BY_COMMAND });
  while (!existsSync(createdFile)) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(fake.containers().includes(homeClaimName("bxr3f5")), "C created its unstarted claim container");

  const leftB = await world1.boxes.release(OPERATOR, b.id, "delete home", BY_COMMAND, { deleteHome: true });
  assert.equal(leftB, null, "B's --delete-home must end at once when our own unstarted claim holds the volume");
  assert.equal(await world1.boxes.find(b.id), null, "nothing owed on server 1");
  assert.equal(await kv1.get("kept-home-deleting/bxr3f5"), undefined, "deletion mark cleared on server 1");
  assert.ok(logs1.some((line) => line.includes(homeVol) && line.includes(homeClaimName("bxr3f5"))), `server 1 must log non-deletion naming claim: ${logs1.join(" | ")}`);
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));

  writeFileSync(releaseFile, "go");
  const readyC = (await world2.boxes.settled(recC))!;
  assert.equal(readyC.state, "ready", readyC.error ?? "");

  await world2.boxes.release(OPERATOR, readyC.id, "remove keeping home", BY_COMMAND);
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));

  await world1.boxes.sweep();
  assert.ok(homeVol in readVolumes(fake), "server 1 sweep must not delete home C kept");
  assert.ok(dockerVol in readVolumes(fake), "server 1 sweep must not delete Docker data C kept");
});

test("F8(b): two servers on one install, B --delete-home meets C already started, ends at once naming C, and server 1 sweep leaves C's kept home and Docker data", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxf8b01");
  const dockerVol = boxVolumeName(containerName("bxf8b01"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxf8b01"), "test")]);

  const logs1: string[] = [];
  const kv1 = new MemoryStorage();
  const kv2 = new MemoryStorage();
  const backend1 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backend2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const world1 = multiBackendWorld([{ id: "docker", backend: backend1 }], { kv: kv1, log: (line) => logs1.push(line) });
  const world2 = multiBackendWorld([{ id: "docker", backend: backend2 }], { kv: kv2 });

  const b = await addMachine(world1.boxes, { home: "bxf8b01", name: "server1-b" });
  assert.equal(b.state, "ready", b.error ?? "");
  execFileSync(fake.binary, ["container", "rm", "--force", b.guest!.ref]);

  const c = await addMachine(world2.boxes, { home: "bxf8b01", name: "server2-c" });
  assert.equal(c.state, "ready", c.error ?? "");

  const leftB = await world1.boxes.release(OPERATOR, b.id, "delete home", BY_COMMAND, { deleteHome: true });
  assert.equal(leftB, null, "B's --delete-home must end at once when C is already started");
  assert.equal(await world1.boxes.find(b.id), null);
  assert.equal(await kv1.get("kept-home-deleting/bxf8b01"), undefined);
  assert.ok(logs1.some((line) => line.includes(homeVol) && line.includes(c.guest!.ref)), `server 1 must log non-deletion naming C: ${logs1.join(" | ")}`);
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));

  await world2.boxes.release(OPERATOR, c.id, "remove keeping home", BY_COMMAND);
  await world1.boxes.sweep();
  assert.ok(homeVol in readVolumes(fake), "server 1 sweep must not delete home C kept");
  assert.ok(dockerVol in readVolumes(fake), "server 1 sweep must not delete Docker data C kept");
});

test("F8(c): two servers on one install, B --delete-home meets C's probe, ends at once naming probe and keeping home and Docker data, and server 1 sweep leaves them after C keeps them", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxf8c01");
  const dockerVol = boxVolumeName(containerName("bxf8c01"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxf8c01"), "test")]);

  const logs1: string[] = [];
  const kv1 = new MemoryStorage();
  const kv2 = new MemoryStorage();
  const backend1 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backend2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const world1 = multiBackendWorld([{ id: "docker", backend: backend1 }], { kv: kv1, log: (line) => logs1.push(line) });
  const world2 = multiBackendWorld([{ id: "docker", backend: backend2 }], { kv: kv2 });

  const b = await addMachine(world1.boxes, { home: "bxf8c01", name: "server1-b-probe" });
  assert.equal(b.state, "ready", b.error ?? "");
  execFileSync(fake.binary, ["container", "rm", "--force", b.guest!.ref]);

  const probeName = "bbbox-home-probe-server2";
  execFileSync(fake.binary, [
    "container", "create", "--name", probeName, "--network", "bbbox",
    "--label", `${LABELS.backend}=docker`,
    "--label", `${LABELS.install}=test`,
    "--label", `${LABELS.homeProbe}=test`,
    "--mount", `type=volume,source=${homeVol},target=/from,readonly,volume-nocopy`,
    "bbbox/linux:1",
  ]);

  const leftB = await world1.boxes.release(OPERATOR, b.id, "delete home", BY_COMMAND, { deleteHome: true });
  assert.equal(leftB, null, "B's --delete-home must end at once when our own probe mounts the home");
  assert.equal(await world1.boxes.find(b.id), null);
  assert.equal(await kv1.get("kept-home-deleting/bxf8c01"), undefined);
  assert.ok(logs1.some((line) => line.includes(homeVol) && line.includes(probeName)), `server 1 must log non-deletion naming probe: ${logs1.join(" | ")}`);
  assert.ok(homeVol in readVolumes(fake), "home volume must stay when probe blocks --delete-home");
  assert.ok(dockerVol in readVolumes(fake), "Docker data volume must stay when probe blocks --delete-home");

  execFileSync(fake.binary, ["container", "rm", "--force", probeName]);
  const c = await addMachine(world2.boxes, { home: "bxf8c01", name: "server2-c-probe" });
  assert.equal(c.state, "ready", c.error ?? "");
  await world2.boxes.release(OPERATOR, c.id, "remove keeping home", BY_COMMAND);

  await world1.boxes.sweep();
  assert.ok(homeVol in readVolumes(fake), "server 1 sweep must not delete home C kept");
  assert.ok(dockerVol in readVolumes(fake), "server 1 sweep must not delete Docker data C kept");
});

test("F8: sweep finishing an owed --delete-home that meets another own box clears it and logs the holder name", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxf8swp1");
  const dockerVol = boxVolumeName(containerName("bxf8swp1"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxf8swp1"), "test")]);

  const logs: string[] = [];
  const kv = new MemoryStorage();
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }], { kv, log: (line) => logs.push(line) });

  const b = await addMachine(boxes, { home: "bxf8swp1", name: "owed-b" });
  assert.equal(b.state, "ready", b.error ?? "");
  execFileSync(fake.binary, [
    "container", "create", "--name", "external-backup-1", "--network", "bbbox",
    "--mount", `type=volume,source=${homeVol},target=/from,readonly`,
    "bbbox/linux:1",
  ]);
  const owed = await boxes.release(OPERATOR, b.id, "delete home", BY_COMMAND, { deleteHome: true });
  assert.equal(owed?.state, "releasing", "external container must keep --delete-home owed");
  assert.equal(owed?.deleteHome, true);
  assert.match(owed?.error ?? "", /external-backup-1/);

  execFileSync(fake.binary, ["container", "rm", "--force", "external-backup-1"]);
  const otherRef = containerName("bxotherown1");
  execFileSync(fake.binary, [
    "container", "create", "--name", otherRef, "--network", "bbbox",
    "--label", `${LABELS.backend}=docker`, "--label", `${LABELS.install}=test`, "--label", `${LABELS.box}=bxotherown1`,
    "--mount", `type=volume,source=${homeVol},target=/home/box,volume-nocopy`,
    "bbbox/linux:1",
  ]);

  await boxes.sweep();
  assert.equal(await boxes.find(b.id), null, "sweep must end the owed removal once our own box holds the volume");
  assert.equal(await kv.get("kept-home-deleting/bxf8swp1"), undefined);
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));
  assert.ok(logs.some((line) => line.includes(homeVol) && line.includes(otherRef)), `sweep must log non-deletion naming ${otherRef}: ${logs.join(" | ")}`);
});

for (const cfg of [OFF, ON]) {
  const label = cfg === OFF ? "home-volume off" : "home-volume on";
  test(`ordinary created container with lost record on a live thread is restored as stopped with volumes intact (${label})`, async () => {
    const fake = fakeDockerHost();
    execFileSync(fake.binary, ["network", "create", "bbbox"]);
    const backend = new DockerBackend(dockerConfig(cfg), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
    const { boxes, kv } = multiBackendWorld([{ id: "docker", backend }]);

    const boxId = cfg === OFF ? "bxordoff1" : "bxordon1";
    const name = containerName(boxId);
    const dockerVol = boxVolumeName(name);
    execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, name, "test")]);
    const homeVol = cfg === ON ? seedHomeVolume(fake, boxId) : null;
    execFileSync(fake.binary, [
      "container", "create", "--name", name, "--cpus", "2", "--memory", "4096m", "--network", "bbbox",
      "--label", `${LABELS.backend}=docker`, "--label", `${LABELS.install}=test`, "--label", `${LABELS.box}=${boxId}`,
      "--label", `${LABELS.thread}=${THREAD}`, "--label", `${LABELS.name}=ordinary-created`, "--label", `${LABELS.kind}=linux`,
      "--mount", `type=volume,source=${dockerVol},target=/var/lib/docker`,
      ...(homeVol ? ["--mount", `type=volume,source=${homeVol},target=/home/box,volume-nocopy`] : []),
      "bbbox/linux:1",
    ]);
    assert.equal(fake.inspect(name).State.Status, "created");
    assert.equal(await kv.get(`box/${THREAD}/${boxId}`), undefined);

    await boxes.sweep();

    const restored = await boxes.find(boxId);
    assert.ok(restored, `ordinary created box must be restored when ${label}`);
    assert.equal(restored!.state, "stopped");
    assert.equal(restored!.threadId, THREAD);
    assert.deepEqual(fake.containers(), [name]);
    assert.ok(dockerVol in readVolumes(fake), "ordinary box Docker data volume must stay");
    if (homeVol) assert.ok(homeVol in readVolumes(fake), "ordinary box home volume must stay");
  });
}

test("R3-F1c: home-seen guard alone preserves original Docker data when home-volume is off and the unlabelled replacement home is removed before sweep", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxr3f1c");
  const dockerVol = boxVolumeName(containerName("bxr3f1c"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxr3f1c"), "test")]);
  const backend = new DockerBackend(dockerConfig(OFF), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.deleteVolumeBeforeCreate = homeVol;
  writeFileSync(hostPath, JSON.stringify(host));

  const failed = await addMachine(boxes, { home: "bxr3f1c", name: "vanished-r3f1c" });
  assert.equal(failed.state, "failed");
  assert.equal(failed.errorCode, "not_found");
  assert.ok(dockerVol in readVolumes(fake));

  execFileSync(fake.binary, ["volume", "rm", homeVol]);
  assert.ok(!(homeVol in readVolumes(fake)), "unlabelled replacement home must be gone before sweep");

  await boxes.sweep();
  assert.ok(dockerVol in readVolumes(fake), "home-seen guard must keep original Docker data even after home volume is gone");
});

test("orphan maintenance: home-volume on early return alone preserves unmounted Docker data when no home volume, home-box label or home-seen note exists", async () => {
  const fake = fakeDockerHost();
  const dockerVol = boxVolumeName(containerName("bxonlyon1"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxonlyon1"), "test")]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });

  await backend.maintain(signal());
  assert.ok(dockerVol in readVolumes(fake), "home-volume on early return must keep unmounted Docker data");
});

test("orphan maintenance: bbbox.home-box label alone preserves unmounted Docker data linked to another box ID's kept home", async () => {
  const fake = fakeDockerHost();
  const dockerVol = boxVolumeName(containerName("bxnewrec1"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxnewrec1"), "test", "bxorig1")]);
  const backend = new DockerBackend(dockerConfig(OFF), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });

  await backend.maintain(signal());
  assert.ok(dockerVol in readVolumes(fake), "bbbox.home-box label must keep unmounted Docker data");
});

test("orphan maintenance: existing <base>-home volume name alone preserves unmounted Docker data on fresh backend storage with home-volume off", async () => {
  const fake = fakeDockerHost();
  const dockerVol = boxVolumeName(containerName("bxonlyname1"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxonlyname1"), "test")]);
  execFileSync(fake.binary, ["volume", "create", homeVolumeName("bxonlyname1")]);
  const backend = new DockerBackend(dockerConfig(OFF), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });

  await backend.maintain(signal());
  assert.ok(dockerVol in readVolumes(fake), "existing <base>-home volume name must keep unmounted Docker data");
});

test("F1: ordinary add with home-volume on still reaches ready when another worker marks the record failed during container create", async () => {
  const fake = fakeDockerHost();
  const sharedKv = new MemoryStorage();
  const backend1 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backend2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const world1 = multiBackendWorld([{ id: "docker", backend: backend1 }], { kv: sharedKv });
  const world2 = multiBackendWorld([{ id: "docker", backend: backend2 }], { kv: sharedKv });

  let createdResolve!: () => void;
  const createdReached = new Promise<void>((resolve) => {
    createdResolve = resolve;
  });
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  const realAcquire1 = backend1.acquire.bind(backend1);
  backend1.acquire = (identity, previous, hooks, sig) =>
    realAcquire1(
      identity,
      previous,
      {
        ...hooks,
        starting: async () => {
          createdResolve();
          await createGate;
          return hooks.starting();
        },
      },
      sig,
    );

  const rec = await world1.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "ordinary-race", who: BY_COMMAND });
  await createdReached;
  assert.equal(fake.inspect(containerName(rec.id)).State.Status, "created");

  const current = (await world2.boxes.find(rec.id))!;
  await sharedKv.set(`box/${OPERATOR}/${rec.id}`, {
    ...current,
    state: "failed",
    guest: null,
    error: `Acquiring the box failed: The container ${containerName(rec.id)} on fake-docker belongs to another box, so BB Box left it alone.`,
  });

  releaseCreate();
  const final = (await world1.boxes.settled(rec))!;
  assert.equal(final.state, "ready", final.error ?? "");
  assert.equal(fake.inspect(containerName(rec.id)).State.Status, "running");
});

test("F2: expired home probe of this install is removed by sweep after 2 minutes while younger and other-install probes stay, and later --delete-home finishes", async () => {
  const startIso = "2026-12-26T00:00:00.000Z";
  const fake = fakeDockerHost({ systemTime: startIso });
  let now = Date.parse(startIso);
  const logs: string[] = [];
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000, now: () => now });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }], { now: () => now, log: (line) => logs.push(line) });

  const machine = await addMachine(boxes, { name: "f2-probe-host" });
  assert.equal(machine.state, "ready", machine.error ?? "");
  const homeVol = homeVolumeName(machine.id);
  writeFileSync(join(fake.home(machine.guest!.ref), "keep.txt"), "data\n");

  const mkProbe = (probeName: string, installId: string) => {
    execFileSync(fake.binary, [
      "container", "create", "--name", probeName, "--network", "bbbox",
      "--label", `${LABELS.backend}=docker`,
      "--label", `${LABELS.install}=${installId}`,
      "--label", `${LABELS.homeProbe}=${installId}`,
      "--mount", `type=volume,source=${homeVol},target=/from,readonly,volume-nocopy`,
      "bbbox/linux:1",
    ]);
  };
  mkProbe("bbbox-home-probe-old1", "test");
  mkProbe("bbbox-home-probe-other1", "other-install");

  const ended = await boxes.release(OPERATOR, machine.id, "delete home", BY_COMMAND, { deleteHome: true });
  assert.equal(ended, null, "our own probe ends the first --delete-home immediately, keeping the home");
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(logs.some((line) => line.includes(homeVol) && line.includes("bbbox-home-probe-old1")), `error must name the probe: ${logs.join(" | ")}`);

  now = Date.parse("2026-12-26T00:00:45.000Z");
  fake.set({ systemTime: "2026-12-26T00:00:45.000Z" });
  await boxes.sweep();
  assert.ok(fake.containers().includes("bbbox-home-probe-old1"), "probe younger than 2 minutes must be left alone");
  assert.ok(fake.containers().includes("bbbox-home-probe-other1"), "other install probe must be left alone");

  now = Date.parse("2026-12-26T00:02:30.000Z");
  fake.set({ systemTime: "2026-12-26T00:02:30.000Z" });
  mkProbe("bbbox-home-probe-young1", "test");

  now = Date.parse("2026-12-26T00:03:00.000Z");
  fake.set({ systemTime: "2026-12-26T00:03:00.000Z" });
  await boxes.sweep();
  assert.ok(!fake.containers().includes("bbbox-home-probe-old1"), "expired home probe of this install must be removed");
  assert.ok(fake.containers().includes("bbbox-home-probe-young1"), "fresh home probe younger than 2 minutes must stay");
  assert.ok(fake.containers().includes("bbbox-home-probe-other1"), "expired home probe of another install must stay");

  execFileSync(fake.binary, ["container", "rm", "--force", "bbbox-home-probe-young1", "bbbox-home-probe-other1"]);
  const next = await addMachine(boxes, { home: machine.id, name: "f2-after-sweep" });
  assert.equal(next.state, "ready", next.error ?? "");
  const deleted = await boxes.release(OPERATOR, next.id, "delete home", BY_COMMAND, { deleteHome: true });
  assert.equal(deleted, null);
  assert.ok(!(homeVol in readVolumes(fake)), "later --delete-home after expired probe is swept must delete the home");
});

test("one server: owed --delete-home after container loss and Docker outage refuses --home with release_pending across restart before sweep, then not_found after sweep", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxonedel1");
  const dockerVol = boxVolumeName(containerName("bxonedel1"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxonedel1"), "test")]);
  const sharedKv = new MemoryStorage();

  const backend1 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const world1 = multiBackendWorld([{ id: "docker", backend: backend1 }], { kv: sharedKv });

  const b = await addMachine(world1.boxes, { home: "bxonedel1", name: "one-server-b" });
  assert.equal(b.state, "ready", b.error ?? "");
  execFileSync(fake.binary, ["container", "rm", "--force", b.guest!.ref]);

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.down = true;
  writeFileSync(hostPath, JSON.stringify(host));

  const owed = await world1.boxes.release(OPERATOR, b.id, "delete home during outage", BY_COMMAND, { deleteHome: true });
  assert.equal(owed?.state, "releasing");
  assert.equal(owed?.deleteHome, true);
  assert.ok(await sharedKv.get("kept-home-deleting/bxonedel1"));
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake));

  const backend2 = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const world2 = multiBackendWorld([{ id: "docker", backend: backend2 }], { kv: sharedKv });

  const whileDown = await rejection(world2.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "while-down", home: "bxonedel1", who: BY_COMMAND }));
  assert.equal((whileDown as BoxError).code, "release_pending", "must refuse with release_pending after restart before sweep while Docker is down");
  assert.equal((await world2.boxes.list(OPERATOR)).length, 1);

  delete host.down;
  writeFileSync(hostPath, JSON.stringify(host));

  const whileBack = await rejection(world2.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "while-back", home: "bxonedel1", who: BY_COMMAND }));
  assert.equal((whileBack as BoxError).code, "release_pending", "must still refuse with release_pending after Docker is back before sweep");
  assert.equal((await world2.boxes.list(OPERATOR)).length, 1);
  assert.deepEqual(fake.containers(), []);
  assert.ok(homeVol in readVolumes(fake));

  await world2.boxes.sweep();
  assert.equal(await world2.boxes.find(b.id), null);
  assert.equal(await sharedKv.get("kept-home-deleting/bxonedel1"), undefined);
  assert.ok(!(homeVol in readVolumes(fake)));
  assert.ok(!(dockerVol in readVolumes(fake)));

  const afterSweep = await rejection(world2.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "after-sweep", home: "bxonedel1", who: BY_COMMAND }));
  assert.equal((afterSweep as BoxError).code, "not_found", "after sweep deletes the home, add --home must answer not_found");
});

test("one server: an add already past the first check when --delete-home starts is refused after create by verifyAfterCreate without starting", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxpostchk1");
  const dockerVol = boxVolumeName(containerName("bxpostchk1"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxpostchk1"), "test")]);
  const sharedKv = new MemoryStorage();

  let bothReadyToWrite = 0;
  let releaseWriters!: () => void;
  const writersGate = new Promise<void>((resolve) => {
    releaseWriters = resolve;
  });
  const wrapKv = (): BoxesDeps["kv"] => ({
    get: (key) => sharedKv.get(key),
    list: (prefix) => sharedKv.list(prefix),
    delete: (key) => sharedKv.delete(key),
    set: async (key, value) => {
      if (key.startsWith(`box/${OPERATOR}/`) && (value as BoxRecord)?.state === "acquiring" && (value as BoxRecord)?.guest === null) {
        bothReadyToWrite++;
        if (bothReadyToWrite === 2) releaseWriters();
        await writersGate;
      }
      await sharedKv.set(key, value);
    },
  });

  const backendB = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const backendC = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const worldB = multiBackendWorld([{ id: "docker", backend: backendB }], { kv: wrapKv() });
  const worldC = multiBackendWorld([{ id: "docker", backend: backendC }], { kv: wrapKv() });

  let cPaused!: () => void;
  const cAtPreCreate = new Promise<void>((resolve) => {
    cPaused = resolve;
  });
  let allowC!: () => void;
  const cCanProceed = new Promise<void>((resolve) => {
    allowC = resolve;
  });
  const realAcquireC = backendC.acquire.bind(backendC);
  backendC.acquire = async (identity, previous, hooks, sig) => {
    cPaused();
    await cCanProceed;
    return realAcquireC(identity, previous, hooks, sig);
  };

  let bPaused!: () => void;
  const bAtPreCreate = new Promise<void>((resolve) => {
    bPaused = resolve;
  });
  let allowB!: () => void;
  const bCanProceed = new Promise<void>((resolve) => {
    allowB = resolve;
  });
  const realAcquireB = backendB.acquire.bind(backendB);
  backendB.acquire = async (identity, previous, hooks, sig) => {
    bPaused();
    await bCanProceed;
    return realAcquireB(identity, previous, hooks, sig);
  };

  const pB = worldB.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "postchk-b", home: "bxpostchk1", who: BY_COMMAND });
  const pC = worldC.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "postchk-c", home: "bxpostchk1", who: BY_COMMAND });
  const [recB, recC] = await Promise.all([pB, pC]);
  await Promise.all([bAtPreCreate, cAtPreCreate]);

  allowB();
  const readyB = (await worldB.boxes.settled(recB))!;
  assert.equal(readyB.state, "ready", readyB.error ?? "");
  execFileSync(fake.binary, ["container", "rm", "--force", readyB.guest!.ref]);

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.down = true;
  writeFileSync(hostPath, JSON.stringify(host));

  const owedB = await worldB.boxes.release(OPERATOR, readyB.id, "delete home during outage", BY_COMMAND, { deleteHome: true });
  assert.equal(owedB?.state, "releasing");
  assert.equal(owedB?.deleteHome, true);
  assert.ok(await sharedKv.get("kept-home-deleting/bxpostchk1"));

  delete host.down;
  writeFileSync(hostPath, JSON.stringify(host));

  allowC();
  const settledC = (await worldC.boxes.settled(recC))!;
  assert.equal(settledC.state, "failed", "add already past first check must fail after create when deletion is owed");
  assert.equal(settledC.errorCode, "release_pending", "verifyAfterCreate must refuse with release_pending");
  assert.deepEqual(fake.containers(), [], "unstarted claim container must be removed without starting");
  assert.ok(homeVol in readVolumes(fake));

  await worldB.boxes.sweep();
  assert.equal(await worldB.boxes.find(readyB.id), null);
  assert.ok(!(homeVol in readVolumes(fake)));
  assert.ok(!(dockerVol in readVolumes(fake)));

  const afterSweep = await rejection(worldB.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "postchk-after", home: "bxpostchk1", who: BY_COMMAND }));
  assert.equal((afterSweep as BoxError).code, "not_found");
});

async function stoppedRecoveredMachine(homeBox: string, setting: Record<string, FieldValue>) {
  const fake = fakeDockerHost();
  const home = seedHomeVolume(fake, homeBox);
  const backend = new DockerBackend(dockerConfig(setting), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);
  const machine = await addMachine(boxes, { home: homeBox, name: "recovered" });
  assert.equal(machine.state, "ready", machine.error ?? "");
  await boxes.stop(OPERATOR, machine.id, undefined, BY_COMMAND);
  const ref = machine.guest!.ref;
  const shown = async () => {
    const box = await boxes.get(OPERATOR, machine.id);
    return { box, line: boxLine(box), view: boxView(box, true, { owner: "agent", holder: null }, null, { log: null, reach: null }, backend), warning: usersMachineWarning(box, backend) };
  };
  return { fake, home, boxes, machine, ref, shown };
}

for (const [words, setting] of [["on", ON], ["off", OFF]] as const) {
  test(`with home-volume ${words}, a rebuild of a recovered machine whose container and home volume are both gone is refused, makes nothing, and no text says the home is kept`, async () => {
    const { fake, home, boxes, machine, ref, shown } = await stoppedRecoveredMachine(`bxhomegone${words}`, setting);
    assert.equal((await shown()).view.homeVolume, home);
    execFileSync(fake.binary, ["container", "rm", "--force", ref]);
    execFileSync(fake.binary, ["volume", "rm", home]);
    const volumesBefore = readVolumes(fake);

    for (const attempt of ["first", "second"]) {
      const refused = (await rejection(boxes.rebuild(OPERATOR, machine.id, BY_COMMAND))) as BoxError;
      assert.equal(refused.code, "volume_not_remounted", attempt);
      assert.match(refused.message, new RegExp(`home is gone: neither its container nor its home volume ${home} is on `));
      assert.match(refused.message, new RegExp(`Remove this machine\\. If you have a backup of that home, restore it into a volume named ${home}, .* bb box machines add linux --home bxhomegone${words}\\. If not, add one with bb box machines add linux\\.`));
    }

    assert.deepEqual(readVolumes(fake), volumesBefore);
    assert.throws(() => execFileSync(fake.binary, ["container", "inspect", ref], { stdio: "pipe" }));
    const { box, line, view, warning } = await shown();
    assert.equal(box.state, "stopped");
    assert.equal(view.homeVolume, null);
    assert.equal(view.homeVolumeUnknown, undefined);
    assert.doesNotMatch(line, /home volume/);
    assert.doesNotMatch(warning, /keeps/);
  });
}

test("a rebuild of a recovered machine whose container is gone leaves a volume alone that is not labelled as its home", async () => {
  const { fake, home, boxes, machine, ref } = await stoppedRecoveredMachine("bxhomeother", OFF);
  execFileSync(fake.binary, ["container", "rm", "--force", ref]);
  execFileSync(fake.binary, ["volume", "rm", home]);
  execFileSync(fake.binary, ["volume", "create", home]);
  const refused = (await rejection(boxes.rebuild(OPERATOR, machine.id, BY_COMMAND))) as BoxError;
  assert.equal(refused.code, "volume_not_remounted");
  assert.match(refused.message, new RegExp(`the volume ${home} there is not labelled as its home`));
  assert.ok(home in readVolumes(fake));
  assert.throws(() => execFileSync(fake.binary, ["container", "inspect", ref], { stdio: "pipe" }));
});

for (const [words, setting] of [["on", ON], ["off", OFF]] as const) {
  test(`with home-volume ${words}, a rebuild of a recovered machine whose container alone is gone mounts its kept home`, async () => {
    const { fake, home, boxes, machine, ref, shown } = await stoppedRecoveredMachine(`bxhomestays${words}`, setting);
    execFileSync(fake.binary, ["container", "rm", "--force", ref]);
    const rebuilt = await boxes.rebuild(OPERATOR, machine.id, BY_COMMAND);
    assert.equal(rebuilt.home, true);
    assert.equal(fake.inspect(ref).HostConfig.Mounts?.find((mount) => mount.Target === "/home/box")?.Name, home);
    assert.equal(readFileSync(join(fake.home(ref), "notes.txt"), "utf8"), "hello\n");
    assert.equal((await shown()).view.homeVolume, home);
  });
}

test("a recovered machine whose home was gone rebuilds once the home is restored, and names it again", async () => {
  const { fake, home, boxes, machine, ref, shown } = await stoppedRecoveredMachine("bxhomeback", OFF);
  execFileSync(fake.binary, ["container", "rm", "--force", ref]);
  execFileSync(fake.binary, ["volume", "rm", home]);
  await rejection(boxes.rebuild(OPERATOR, machine.id, BY_COMMAND));
  assert.equal((await shown()).view.homeVolume, null);
  seedHomeVolume(fake, "bxhomeback", { "notes.txt": "restored\n" });
  const rebuilt = await boxes.rebuild(OPERATOR, machine.id, BY_COMMAND);
  assert.equal(rebuilt.home, true);
  assert.equal(readFileSync(join(fake.home(ref), "notes.txt"), "utf8"), "restored\n");
  assert.equal((await shown()).view.homeVolume, home);
});

test("after a rebuild is refused because the home is gone, removing the machine, restoring the home and adding a machine with --home gives the restored home", async () => {
  const { fake, home, boxes, machine, ref } = await stoppedRecoveredMachine("bxhomeadvice", OFF);
  execFileSync(fake.binary, ["container", "rm", "--force", ref]);
  execFileSync(fake.binary, ["volume", "rm", home]);
  await rejection(boxes.rebuild(OPERATOR, machine.id, BY_COMMAND));
  assert.equal(await boxes.release(OPERATOR, machine.id, "removed", BY_COMMAND), null);
  seedHomeVolume(fake, "bxhomeadvice", { "notes.txt": "restored\n" });
  const added = await addMachine(boxes, { home: "bxhomeadvice", name: "restored" });
  assert.equal(added.state, "ready", added.error ?? "");
  assert.equal(added.guest?.homeVolume, home);
  assert.equal(readFileSync(join(fake.home(added.guest!.ref), "notes.txt"), "utf8"), "restored\n");
});
