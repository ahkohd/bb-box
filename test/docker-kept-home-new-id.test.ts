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
import { BoxError, Boxes, OPERATOR, type BoxRecord, type BoxesDeps } from "../src/core/boxes.ts";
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

  const claimAfterCreate = makeAcquiring("bxcrashclaim1", "after-create");
  execFileSync(fake.binary, [
    "container", "create", "--name", homeClaimName("bxpts01"), "--network", "bbbox",
    "--label", `${LABELS.backend}=docker`, "--label", `${LABELS.install}=test`, "--label", `${LABELS.box}=${claimAfterCreate.id}`,
    "--label", `${LABELS.thread}=${OPERATOR}`, "--label", `${LABELS.name}=${claimAfterCreate.name}`, "--label", `${LABELS.kind}=linux`,
    "--label", `${LABELS.homeVolume}=${homeVol}`, "--label", `${LABELS.homeBox}=bxpts01`,
    "--mount", `type=volume,source=${homeVol},target=/home/box,volume-nocopy`,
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
    "--mount", `type=volume,source=${homeVol},target=/home/box,volume-nocopy`,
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

test("if the kept home disappears before docker create, the auto-created empty volume is rejected and removed before start", async () => {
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
  assert.ok(!(homeVol in readVolumes(fake)), "unlabelled empty volume auto-created by docker create must be removed");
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

test("pre-existing Docker data disappearing before docker create is rejected and its empty auto-created volume is cleaned up", async () => {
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
  assert.ok(!(dockerVol in readVolumes(fake)), "unlabelled empty Docker volume auto-created by docker create must be removed");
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

test("maintenance skips deleting unmounted Docker data when home volume listing fails", async () => {
  const fake = fakeDockerHost();
  const homeVol = seedHomeVolume(fake, "bxfailhome01");
  const dockerVol = boxVolumeName(containerName("bxfailhome01"));
  execFileSync(fake.binary, [...dockerVolumeCreateArgs(dockerVol, containerName("bxfailhome01"), "test")]);
  const backend = new DockerBackend(dockerConfig(ON), testContext(new MemoryStorage(), "test", { id: "docker" }), { binary: fake.binary, readyTimeoutMs: 2_000 });
  const { boxes } = multiBackendWorld([{ id: "docker", backend }]);

  const hostPath = join(fake.root, "host.json");
  const host = JSON.parse(readFileSync(hostPath, "utf8")) as Record<string, unknown>;
  host.failHomeVolumeList = true;
  writeFileSync(hostPath, JSON.stringify(host));

  await boxes.sweep();
  assert.ok(homeVol in readVolumes(fake));
  assert.ok(dockerVol in readVolumes(fake), "maintenance must not delete recoverable Docker data when home listing failed");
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
