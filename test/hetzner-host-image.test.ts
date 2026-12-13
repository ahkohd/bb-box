import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { HetznerBackend } from "../src/backends/hetzner/backend.ts";
import type { HostRecord } from "../src/backends/hetzner/hosts.ts";
import { HOST_IMAGE_REBUILT_AFTER_MS, PREPARE_FOR_SNAPSHOT, progressScript, readProgress, setupFingerprint, startBuildScript, type RemoteBuild } from "../src/backends/hetzner/host-image.ts";
import { setupDir } from "../src/backends/setup-dir.ts";
import type { AcquireHooks, BoxIdentity } from "../src/backends/types.ts";
import { MemoryStorage, tempDir } from "./helpers.ts";
import { DockerCli } from "../src/backends/docker/cli.ts";
import { fakeDockerHost } from "./fake-docker.ts";
import { respond } from "./fake-hetzner.ts";
import { hetznerConfig, hetznerWorld } from "./fake-hetzner-world.ts";

const signal = () => AbortSignal.timeout(30_000);
const hooks: AcquireHooks = { claim: async () => {}, starting: async () => {}, timing: () => {} };

function builder(options: { failOn?: string } = {}) {
  const built: string[] = [];
  const ran: { host: string; script: string }[] = [];
  return {
    built,
    ran,
    options: {
      buildImage: async (host: HostRecord, _cli: unknown, image: string, target: string) => {
        if (options.failOn === target) throw new Error(`build.sh failed on ${target}`);
        built.push(`${host.serverName} ${image} ${target}`);
      },
      runOnHost: async (host: HostRecord, script: string) => {
        ran.push({ host: host.serverName, script });
        return { exitCode: 0, stderr: "" };
      },
      hostImageFingerprint: () => "fp1",
    },
  };
}

let counter = 0;
const box = (): BoxIdentity => ({ boxId: `bximg${String(++counter).padStart(8, "0")}`, threadId: "thr_abc123", name: `calm-otter-${counter}`, kind: "linux", createdAt: 1_790_000_000_000, size: { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "none" } });

async function wantBoxes(hetzner: HetznerBackend, kinds: readonly string[] = ["linux"]): Promise<void> {
  const noHostHoldsIt = { cores: 64, memoryMiB: 4096, diskGiB: null, gpu: "none" } as const;
  for (const kind of kinds) await assert.rejects(hetzner.acquire({ ...box(), kind, size: noHostHoldsIt }, null, hooks, signal()), /the largest box a \S+ host holds/);
}

test("a host image is built on a server of its own from the base image, with every kind's image, cleaned, shut down, snapshotted with its labels, and the server deleted", async () => {
  const { api, backend } = hetznerWorld();
  const { built, ran, options } = builder();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", options);
  const serversSeen: { name: string; labels: Record<string, string>; image: number | null }[] = [];
  api.intercept = (call) => {
    if (call.method === "POST" && call.path.endsWith("/actions/create_image")) for (const server of api.servers.values()) serversSeen.push({ name: server.name, labels: server.labels, image: server.image });
    return undefined;
  };
  await hetzner.buildHostImage("there is no host image yet", signal());
  const [buildServer] = serversSeen;
  assert.equal(buildServer!.labels["bbbox-role"], "image-build");
  assert.equal(buildServer!.labels["bbbox-install"], "test");
  assert.deepEqual(built.map((line) => line.split(" ").slice(1).join(" ")), ["bbbox/linux:1 linux", "bbbox/linux-desktop:1 desktop", "bbbox/linux-desktop-wayland:1 desktop-wayland"]);
  assert.deepEqual(ran.map((each) => each.script), [PREPARE_FOR_SNAPSHOT]);
  assert.equal(api.shutdownsAsked, 1);
  assert.equal(api.servers.size, 0, "the build server is gone");
  const [snapshot] = api.images.values();
  assert.deepEqual(snapshot!.labels, { "bbbox-install": "test", "bbbox-role": "host-image", "bbbox-build": buildServer!.labels["bbbox-host"], "bbbox-setup": "fp1", "bbbox-arch": "x86" });
  assert.deepEqual(await hetzner.hostRecords.records(), []);
  const guest = await hetzner.acquire(box(), null, hooks, signal());
  const host = [...api.servers.values()].find((each) => each.name === guest.host)!;
  assert.equal(host.image, snapshot!.id, "a new host starts from the snapshot");
  assert.equal(host.labels["bbbox-image"], `build-${buildServer!.labels["bbbox-host"]}`);
});

test("the cleaning before a snapshot forgets the build's tailnet node, SSH host keys and cloud-init's state, so each host from it starts as itself", () => {
  for (const step of ["cloud-init clean --logs --machine-id", "rm -f /etc/ssh/ssh_host_*", "tailscale logout", "rm -rf /var/lib/tailscale/tailscaled.state", "rm -f /root/.ssh/authorized_keys"]) assert.ok(PREPARE_FOR_SNAPSHOT.includes(step), step);
  assert.ok(PREPARE_FOR_SNAPSHOT.indexOf("tailscale logout") > PREPARE_FOR_SNAPSHOT.indexOf("cloud-init clean"), "the tailnet goes last, after a moment, so the SSH session ends first");
});

test("maintain builds a host image when none is there, and keeps the two newest", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 }), new MemoryStorage(), "test", options);
  await wantBoxes(hetzner);
  await hetzner.maintain(signal());
  for (let i = 0; i < 200 && api.images.size === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(api.images.size, 1);
  for (let i = 0; i < 3; i++) {
    api.advanceClock(HOST_IMAGE_REBUILT_AFTER_MS + 60_000);
    await hetzner.buildHostImage("the host image is more than a week old", signal());
  }
  assert.equal(api.images.size, 2);
  const newest = Math.max(...[...api.images.keys()]);
  assert.ok(api.images.has(newest));
});

test("a host image is due when there is none, when BB Box's scripts changed, or after a week, and not otherwise", async () => {
  const { api, backend } = hetznerWorld();
  let fingerprint = "fp1";
  const { options } = builder();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", { ...options, hostImageFingerprint: () => fingerprint });
  await hetzner.buildHostImage("there is no host image yet", signal());
  const report = async () => (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!.detail;
  assert.match(await report(), /Hosts start from snapshot \d+, built 0 days ago\. 1 kept, 4\.2 GB, about EUR 0\.05 a month\.$/);
  fingerprint = "fp2";
  assert.match(await report(), /A new one is due, as BB Box's image scripts changed since the host image was built\./);
  fingerprint = "fp1";
  api.advanceClock(HOST_IMAGE_REBUILT_AFTER_MS + 60_000);
  assert.match(await report(), /A new one is due, as the host image is more than a week old\./);
});

test("a failed build deletes its server, keeps no snapshot, says so in the doctor, and is tried again after 10 minutes, then 20, 40 and every hour", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder({ failOn: "desktop" });
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 }), new MemoryStorage(), "test", options);
  await assert.rejects(hetzner.buildHostImage("there is no host image yet", signal()), /build\.sh failed on desktop/);
  assert.equal(api.servers.size, 0);
  assert.equal(api.images.size, 0);
  const detail = async () => (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!;
  const failedAt = api.now;
  assert.equal((await detail()).status, "warn");
  assert.match((await detail()).detail, new RegExp(`The last build failed at ${new Date(failedAt).toISOString()}; BB Box tries again at ${new Date(failedAt + 10 * 60_000).toISOString()}\\.`));
  const creates = () => api.calls.filter((call) => call.method === "POST" && call.path === "/servers").length;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  await wantBoxes(hetzner);
  let before = creates();
  api.advanceClock(9 * 60_000);
  await hetzner.maintain(signal());
  await settle();
  assert.equal(creates(), before, "not again within 10 minutes");
  api.advanceClock(2 * 60_000);
  await hetzner.maintain(signal());
  await settle();
  assert.equal(creates(), before + 1, "again after them");
  for (let i = 0; i < 300 && /A new one is being built/.test((await detail()).detail); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match((await detail()).detail, /, the 2nd failure in a row; BB Box tries again at /);
  const secondAt = api.now;
  assert.match((await detail()).detail, new RegExp(`tries again at ${new Date(secondAt + 20 * 60_000).toISOString()}\\.`));
  before = creates();
  api.advanceClock(19 * 60_000);
  await hetzner.maintain(signal());
  await settle();
  assert.equal(creates(), before, "then not within 20 minutes");
});

test("no host image is built past the monthly limit, nor when the hosts' image is a snapshot set in the settings", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  await backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 0.1 }), new MemoryStorage(), "test", options).maintain(signal());
  await backend(hetznerConfig({ hostImage: 4242, hostImageLabel: "snapshot-4242", monthlyLimitEurosBeforeVat: 50 }), new MemoryStorage(), "test", options).maintain(signal());
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(api.calls.filter((call) => call.method === "POST" && call.path === "/servers").length, 0);
});

test("the hosts' sweep leaves a build server alone, and the builds' own sweep deletes one a crash left", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const storage = new MemoryStorage();
  const config = hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: null });
  let crashed = false;
  api.intercept = (call) => {
    if (!crashed && call.method === "POST" && call.path.endsWith("/actions/shutdown")) {
      crashed = true;
      return "hang";
    }
    return undefined;
  };
  const first = backend(config, storage, "test", options);
  await wantBoxes(first);
  void first.buildHostImage("there is no host image yet");
  for (let i = 0; i < 200 && !crashed; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  api.intercept = undefined;
  const left = [...api.servers.values()].find((each) => each.labels["bbbox-role"] === "image-build")!.name;
  const restarted = backend(config, storage, "test", { ...options, hostImageFingerprint: () => "fp1" });
  await restarted.hostRecords.sweep(signal());
  assert.equal(api.servers.size, 1, "the hosts' sweep leaves the build server alone");
  api.advanceClock(11 * 60_000);
  await restarted.maintain(signal());
  assert.equal([...api.servers.values()].filter((each) => each.labels["bbbox-role"] === "image-build").length, 1, "a build may run for hours");
  api.advanceClock(3 * 3_600_000);
  await restarted.maintain(signal());
  assert.ok(![...api.servers.values()].some((each) => each.name === left && each.status !== "deleting"), "the builds' sweep deleted the one the crash left");
});

test("the setup's fingerprint changes with what the image build reads, setup/docker and Proxmox's template and common.sh, and not with docs or anything else", () => {
  const copy = tempDir("setup-copy");
  for (const part of ["docker", "proxmox-lxc/host", "proxmox-lxc/template"]) cpSync(join(setupDir(), part), join(copy, part), { recursive: true });
  const before = setupFingerprint(copy);
  assert.equal(setupFingerprint(copy), before);
  writeFileSync(join(copy, "docker", "README.md"), "a docs change\n");
  assert.equal(setupFingerprint(copy), before, "the build reads no Markdown");
  writeFileSync(join(copy, "proxmox-lxc", "host", "other.sh"), "not read by the build\n");
  assert.equal(setupFingerprint(copy), before, "of proxmox-lxc/host, the build reads only common.sh");
  writeFileSync(join(copy, "docker", "extra.txt"), "changed\n");
  const docker = setupFingerprint(copy);
  assert.notEqual(docker, before);
  writeFileSync(join(copy, "proxmox-lxc", "template", "guest", "extra.sh"), "changed\n");
  assert.notEqual(setupFingerprint(copy), docker, "the template is mounted into the build");
  writeFileSync(join(copy, "proxmox-lxc", "host", "common.sh"), "changed\n");
  assert.notEqual(setupFingerprint(copy), docker);
});

test("a host image is built with BB's app in it, labelled with its digest, and is due again once BB's server gives another", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  let app = "a".repeat(64);
  const context = { bbUrl: () => "https://bb.example.test", images: { pins: async () => null, bbApp: async () => app } };
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", options, context);
  await hetzner.buildHostImage("there is no host image yet", signal());
  assert.equal([...api.images.values()][0]!.labels["bbbox-app"], "a".repeat(16));
  const detail = async () => (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!.detail;
  assert.doesNotMatch(await detail(), /A new one is due/);
  app = "b".repeat(64);
  assert.match(await detail(), /A new one is due, as BB's server gives another build of its app than the host image has\./);
});

test("build.sh is given BB's URL, so the images carry BB's app, and the image's name and target", async () => {
  const setup = tempDir("setup-args");
  const { mkdirSync, readFileSync } = await import("node:fs");
  mkdirSync(join(setup, "docker"));
  writeFileSync(join(setup, "docker", "build.sh"), `echo "$DOCKER_HOST $*" > '${join(setup, "args")}'\n`);
  const { runBuildScript } = await import("../src/backends/hetzner/host-image.ts");
  const { DockerCli } = await import("../src/backends/docker/cli.ts");
  const lines: string[] = [];
  assert.equal(await runBuildScript(new DockerCli("unix:///tmp/h1.sock"), "bbbox/linux:1", "linux", "https://bb.example.test", (line) => lines.push(line), signal(), setup), 0);
  assert.equal(readFileSync(join(setup, "args"), "utf8").trim(), "unix:///tmp/h1.sock --bb-url https://bb.example.test --tag bbbox/linux:1 linux");
  await runBuildScript(new DockerCli("unix:///tmp/h1.sock"), "bbbox/linux:1", "linux", null, () => {}, signal(), setup);
  assert.equal(readFileSync(join(setup, "args"), "utf8").trim(), "unix:///tmp/h1.sock --tag bbbox/linux:1 linux");
});

test("a build Hetzner refuses a server for the account's limit keeps no failure, the doctor says no build starts until the cool-down ends, and the first maintain after it builds (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 }), new MemoryStorage(), "test", options);
  await wantBoxes(hetzner);
  api.projectServerLimit = 0;
  const refusedAt = api.now;
  await hetzner.buildHostImage("there is no host image yet", signal());
  const check = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!;
  assert.equal(check.status, "ok");
  assert.match(check.detail, new RegExp(`No build starts until ${new Date(refusedAt + 15 * 60_000).toISOString()}, as Hetzner Cloud refused a new server for the account's limit at ${new Date(refusedAt).toISOString()}, saying "server limit exceeded"\\.$`));
  assert.doesNotMatch(check.detail, /failed/);
  api.projectServerLimit = 10;
  const creates = () => api.calls.filter((call) => call.method === "POST" && call.path === "/servers").length;
  const before = creates();
  api.advanceClock(14 * 60_000);
  await hetzner.maintain(signal());
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(creates(), before, "no build within the cool-down");
  api.advanceClock(2 * 60_000);
  await wantBoxes(hetzner);
  await hetzner.maintain(signal());
  for (let i = 0; i < 200 && api.images.size === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(api.images.size, 1, "the next maintain built it");
  assert.doesNotMatch((await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!.detail, /waited for room/);
});

test("a snapshot that takes longer than ten minutes, as a 320 GB disk's can, is waited for while Hetzner Cloud makes it", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", options);
  api.pollsUntilSnapshotMade = 200;
  await hetzner.buildHostImage("there is no host image yet", signal());
  assert.deepEqual([...api.images.values()].map((each) => each.status), ["available"]);
  assert.equal(api.servers.size, 0, "the build server goes once its snapshot is made");
});

test("when BB Box stops waiting for a snapshot Hetzner Cloud is still making, it keeps the build server, builds no other, and takes the snapshot once made, saying so", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const lines: string[] = [];
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", options, { log: (line: string) => void lines.push(line) });
  api.pollsUntilSnapshotMade = 5_000;
  await hetzner.buildHostImage("there is no host image yet", signal());
  const [snapshot] = api.images.values();
  assert.equal(snapshot!.status, "creating");
  assert.equal(api.servers.size, 1, "the build server stays while its snapshot is made");
  assert.ok(lines.some((line) => /^Snapshot \d+ of bb-box-hz-\S+ is still being made, so bb-box keeps the build server/.test(line)));
  const check = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!;
  assert.equal(check.status, "ok", "not a failure");
  assert.match(check.detail, new RegExp(`Hetzner Cloud is making a new one, snapshot ${snapshot!.id}, which BB Box takes once it is ready\\.`));

  const creates = () => api.calls.filter((call) => call.method === "POST" && call.path === "/servers").length;
  const before = creates();
  await hetzner.maintain(signal());
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(creates(), before, "no other build while one is being made");
  assert.ok(lines.some((line) => line === `Host image snapshot ${snapshot!.id} of build ${snapshot!.labels["bbbox-build"]} (x86) is creating, no size yet: bb-box waits for Hetzner Cloud to finish it, and keeps its build server until then.`));
  assert.equal(api.servers.size, 1);

  snapshot!.status = "available";
  snapshot!.imageSize = 31.5;
  await hetzner.maintain(signal());
  assert.ok(lines.some((line) => line === `Host image snapshot ${snapshot!.id} of build ${snapshot!.labels["bbbox-build"]} (x86) is available, 31.5 GB: bb-box adopts it as the host image, the newest build for its current scripts.`));
  assert.ok(lines.some((line) => /^The build server bb-box-hz-\S+ waited for its snapshot, which is no longer being made: BB Box deletes it\.$/.test(line)));
  assert.equal(api.servers.size, 0);
  const guest = await hetzner.acquire(box(), null, hooks, signal());
  assert.equal([...api.servers.values()].find((each) => each.name === guest.host)!.image, snapshot!.id, "the next host starts from it");
});

test("a host image snapshot Hetzner Cloud did not make, or one still creating after two hours, is deleted, and BB Box says which", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const lines: string[] = [];
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", options, { log: (line: string) => void lines.push(line) });
  const labels = (build: string) => ({ "bbbox-install": "test", "bbbox-role": "host-image", "bbbox-build": build, "bbbox-setup": "fp1", "bbbox-arch": "x86" });
  const old = new Date(api.now - 3 * 3_600_000).toISOString();
  api.images.set(9001, { id: 9001, description: "BB Box host image dead1", status: "unavailable", created: old, labels: labels("dead1"), imageSize: null, createdFrom: 1 });
  api.images.set(9002, { id: 9002, description: "BB Box host image slow1", status: "creating", created: old, labels: labels("slow1"), imageSize: null, createdFrom: 2 });
  await hetzner.maintain(signal());
  assert.equal(api.images.has(9001), false);
  assert.equal(api.images.has(9002), false);
  assert.ok(lines.includes("Host image snapshot 9001 of build dead1 (x86) is unavailable, no size yet: bb-box deletes it, as Hetzner Cloud did not make it."));
  assert.ok(lines.includes("Host image snapshot 9002 of build slow1 (x86) is creating, no size yet: bb-box deletes it, as it has been creating for over 2 hours."));
});

test("a host image build runs on its server, so a restart of BB Box does not end it: the next run carries on with the same server, and its snapshot is the host image (#1083)", async () => {
  const { api, backend } = hetznerWorld();
  const { ran, options } = builder();
  const storage = new MemoryStorage();
  const runs = new Map<string, { starts: number; exitCode: number | null }>();
  const remote: RemoteBuild = {
    start: async (record) => {
      const run = runs.get(record.hostId);
      if (run) run.starts++;
      else runs.set(record.hostId, { starts: 1, exitCode: null });
    },
    progress: async (record, fromByte) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return { exitCode: runs.get(record.hostId)?.exitCode ?? null, log: fromByte === 0 ? "building bbbox/linux:1\n" : "", nextByte: fromByte + (fromByte === 0 ? 23 : 0) };
    },
  };
  const lines: string[] = [];
  const config = hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" });
  const first = backend(config, storage, "test", { ...options, remoteBuild: remote }, { log: (line: string) => void lines.push(line) });
  const stopping = new AbortController();
  const building = first.buildHostImage("there is no host image yet", stopping.signal).catch((error: unknown) => error);
  for (let i = 0; i < 400 && runs.size === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  stopping.abort();
  assert.equal(await building, undefined, "a build BB Box left as it stopped is no error");
  assert.equal(await storage.get("host-image-failed-at:x86"), undefined, "nor a failure, which would put off the next try");
  assert.equal(api.servers.size, 1, "the build server keeps running");
  assert.ok(lines.some((line) => /^bb-box stopped while it built the x86 host image on bb-box-hz-\S+, at its building step: it leaves the build server running/.test(line)));

  const [buildId] = runs.keys();
  runs.get(buildId!)!.exitCode = 0;
  const next = backend(config, storage, "test", { ...options, remoteBuild: remote }, { log: (line: string) => void lines.push(line) });
  await next.buildHostImage("there is no host image yet", signal());
  assert.equal(api.calls.filter((call) => call.method === "POST" && call.path === "/servers").length, 1, "no second build server");
  assert.ok(lines.some((line) => /^bb-box carries on with the x86 host image build on bb-box-hz-\S+, from its building step/.test(line)));
  assert.deepEqual(ran.map((each) => each.script), [PREPARE_FOR_SNAPSHOT]);
  const [snapshot] = api.images.values();
  assert.equal(snapshot!.status, "available");
  assert.equal(snapshot!.labels["bbbox-build"], buildId);
  assert.equal(api.servers.size, 0, "the build server goes once its snapshot is made");
});

test("the build script starts once, unpacks BB Box's setup on the server, runs build.sh for each image with BB's URL and the architecture, and keeps its log and exit code there; its progress reads from where it left off (#1083)", () => {
  const script = startBuildScript({ images: [{ image: "bbbox/linux:1", target: "linux" }, { image: "bbbox/linux-desktop:1", target: "desktop" }], architecture: "arm", bbUrl: "https://bb.example.test" }, "QUJD");
  assert.match(script, /\[ ! -e "\$d\/started" \] \|\| exit 0/);
  assert.match(script, /base64 -d > "\$d\/setup\.tgz" <<'BB_BOX_SETUP'\nQUJD\nBB_BOX_SETUP/);
  assert.match(script, /bash "\$d\/setup\/docker\/build\.sh" --bb-url 'https:\/\/bb\.example\.test' --arch arm64 --tag 'bbbox\/linux:1' 'linux' \|\| \{ echo \$\? > "\$d\/exit"; exit 1; \}/);
  assert.match(script, /setsid nohup bash "\$d\/run\.sh" >> "\$d\/log" 2>&1 < \/dev\/null &\n$/);
  assert.match(progressScript(120), /tail -c \+121 "\$d\/log"/);
  assert.deepEqual(readProgress("exit=\nline one\nline two\n", 100), { exitCode: null, log: "line one\nline two\n", nextByte: 118 });
  assert.deepEqual(readProgress("exit=3\n", 5), { exitCode: 3, log: "", nextByte: 5 });
});

function heldBuilder() {
  const { options } = builder();
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const started: string[] = [];
  const setup = { fingerprint: "fp1" };
  return {
    started,
    setup,
    release: () => release(),
    options: {
      ...options,
      hostImageFingerprint: () => setup.fingerprint,
      buildImage: async (host: HostRecord, _cli: unknown, _image: string, target: string) => {
        if (!started.includes(host.serverName)) started.push(host.serverName);
        if (target === "linux" && host.serverName === started[0]) await held;
      },
    },
  };
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
};
const buildServers = (api: ReturnType<typeof hetznerWorld>["api"]) => [...api.servers.values()].filter((server) => server.labels["bbbox-role"] === "image-build");

test("BB Box builds one host image at a time: while the x86 build runs, the Arm one waits, and the doctor says so (#1075)", async () => {
  const { api, backend } = hetznerWorld();
  const { started, release, options } = heldBuilder();
  const hetzner = backend(hetznerConfig({ armServerType: "cax31", hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 }), new MemoryStorage(), "test", options);
  await wantBoxes(hetzner, ["linux", "linux-arm64"]);
  await hetzner.maintain(signal());
  await until(() => started.length > 0);
  await hetzner.maintain(signal());
  assert.deepEqual(buildServers(api).map((server) => server.serverType), ["cpx42"]);
  const arm = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.arm-image")!;
  assert.match(arm.detail, /It waits for the x86 host image's build to finish, as BB Box builds one at a time\./);
  release();
  await until(() => api.images.size === 1 && api.servers.size === 0);
  await hetzner.maintain(signal());
  await until(() => api.images.size === 2);
  assert.deepEqual([...api.images.values()].map((image) => image.labels["bbbox-arch"]), ["x86", "arm"]);
});

test("after a box Hetzner refuses for room, no build starts for 30 minutes (#1075)", async () => {
  const { api, backend } = hetznerWorld();
  const { started, setup, release, options } = heldBuilder();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 }), new MemoryStorage(), "test", options);
  await wantBoxes(hetzner);
  await hetzner.maintain(signal());
  await until(() => started.length > 0);
  release();
  await until(() => api.images.size === 1 && api.servers.size === 0);
  api.projectServerLimit = 0;
  await assert.rejects(hetzner.acquire(box(), null, hooks, signal()), /the account is at Hetzner's limit/);
  api.projectServerLimit = 10;
  setup.fingerprint = "fp2";
  api.advanceClock(29 * 60_000);
  await hetzner.maintain(signal());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(buildServers(api).length, 0, "no build while boxes waited for room within 30 minutes");
  assert.match((await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!.detail, /A new one is due, as .*\. It waits until .*, as boxes waited for room at .*, and they come first\./);
  api.advanceClock(2 * 60_000);
  await hetzner.maintain(signal());
  await until(() => api.images.size === 2);
  assert.equal(api.images.size, 2, "the build starts once boxes have not waited for 30 minutes");
});

test("while a build runs after a failure, the doctor names the failure but no time to try again, as that time has passed", async () => {
  const { api, backend } = hetznerWorld();
  const { started, release, options } = heldBuilder();
  const storage = new MemoryStorage();
  const failedAt = api.now - 20 * 60_000;
  await storage.set("host-image-failed-at:x86", { atMs: failedAt, inARow: 1 });
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 }), storage, "test", options);
  await wantBoxes(hetzner);
  await hetzner.maintain(signal());
  await until(() => started.length > 0);
  const detail = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!.detail;
  assert.match(detail, new RegExp(`A new one is being built\\. The last build failed at ${new Date(failedAt).toISOString()}\\.$`));
  release();
  await until(() => api.images.size === 1 && api.servers.size === 0);
});

test("a build that meets BB Box's reload, as its API handle goes stale, is left for the next run: no failure is kept and none is logged as an error", async () => {
  const { api, backend } = hetznerWorld();
  const storage = new MemoryStorage();
  const errors: string[] = [];
  const remote: RemoteBuild = {
    start: async () => {},
    progress: async () => {
      throw new Error('plugin "bb-box" used a stale API handle — it was reloaded or disabled; re-entry happens via a fresh factory call');
    },
  };
  const { options } = builder();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), storage, "test", { ...options, remoteBuild: remote }, { logError: (what: string) => void errors.push(what) });
  await hetzner.buildHostImage("there is no host image yet", signal());
  assert.equal(await storage.get("host-image-failed-at:x86"), undefined);
  assert.deepEqual(errors, []);
  assert.equal(api.servers.size, 1, "the build server keeps running for the next run");
});

test("a backend BB Box disposes, as a reload does, stops following its build at once: no more calls to the build server, no failure, and the server is left for the next run", async () => {
  const { api, backend } = hetznerWorld();
  const storage = new MemoryStorage();
  let progressCalls = 0;
  const remote: RemoteBuild = {
    start: async () => {},
    progress: async () => {
      progressCalls++;
      await new Promise((resolve) => setTimeout(resolve, 2));
      throw new Error("ssh: connect to host 192.0.2.10 port 22: Connection refused");
    },
  };
  const { options } = builder();
  const lines: string[] = [];
  const errors: string[] = [];
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), storage, "test", { ...options, remoteBuild: remote }, { log: (line: string) => void lines.push(line), logError: (what: string) => void errors.push(what) });
  const building = hetzner.buildHostImage("there is no host image yet");
  await until(() => progressCalls >= 3);
  await hetzner.dispose();
  assert.equal(await building, undefined);
  const callsWhenDisposed = progressCalls;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(progressCalls, callsWhenDisposed, "no call to the build server after dispose");
  assert.equal(api.servers.size, 1, "the build server is left for the next run");
  assert.equal(await storage.get("host-image-failed-at:x86"), undefined);
  assert.deepEqual(errors, []);
  assert.ok(lines.some((line) => /^bb-box stopped while it built the x86 host image on bb-box-hz-\S+, at its building step/.test(line)));
});

test("a box refused room while BB Box's own build is still building takes that room: the build stops, its server goes, the box's host is made, and no failure is kept", async () => {
  const { api, backend } = hetznerWorld();
  const { started, release, options } = heldBuilder();
  const storage = new MemoryStorage();
  const lines: string[] = [];
  const errors: string[] = [];
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 }), storage, "test", options, { log: (line: string) => void lines.push(line), logError: (what: string) => void errors.push(what) });
  await wantBoxes(hetzner);
  await hetzner.maintain(signal());
  await until(() => started.length > 0);
  const [build] = buildServers(api);
  api.projectServerLimit = 1;
  const guest = await hetzner.acquire(box(), null, hooks, signal());
  release();
  assert.equal(buildServers(api).length, 0, "the build server is gone");
  assert.ok(api.servers.size === 1 && [...api.servers.values()][0]!.name === guest.host, "the box's host has the room");
  assert.ok(lines.includes(`bb-box stopped its host image build on ${build!.name}, a cpx42, and deleted the server, so a cpx42 host for a box gets its room.`));
  await until(() => lines.some((line) => line.startsWith(`BB Box stopped the x86 host image build on ${build!.name}, at its building step, and deleted the server, so a box gets its room.`)));
  assert.equal(await storage.get("host-image-failed-at:x86"), undefined);
  assert.deepEqual(errors, []);
  api.projectServerLimit = 10;
  await hetzner.maintain(signal());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(buildServers(api).length, 0, "no new build while boxes waited for room within 30 minutes");
});

test("a box refused room while BB Box's own build is taking its snapshot waits for it, says until when, and gets the room once the snapshot is made", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const lines: string[] = [];
  let snapshotMade = true;
  const sleep = async () => {
    do await new Promise((resolve) => setTimeout(resolve, 5));
    while (!snapshotMade);
  };
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", { ...options, sleep }, { log: (line: string) => void lines.push(line) });
  api.pollsUntilSnapshotMade = 5_000;
  await hetzner.buildHostImage("there is no host image yet", signal());
  snapshotMade = false;
  const [snapshot] = api.images.values();
  const [build] = buildServers(api);
  assert.equal(snapshot!.status, "creating");
  api.projectServerLimit = 1;
  const acquiring = hetzner.acquire(box(), null, hooks, signal());
  await until(() => lines.some((line) => line.startsWith("A cpx42 host for a box waits for room: bb-box's own host image build on")));
  assert.ok(lines.some((line) => new RegExp(`^A cpx42 host for a box waits for room: bb-box's own host image build on ${build!.name} is taking its snapshot, which ends by about \\S+, and its room then goes to the box\\.$`).test(line)));
  assert.ok(api.servers.has(build!.id), "the build server stays while its snapshot is made");
  snapshot!.status = "available";
  snapshot!.imageSize = 31.5;
  await hetzner.maintain(signal());
  snapshotMade = true;
  const guest = await acquiring;
  assert.equal(buildServers(api).length, 0);
  assert.ok([...api.servers.values()].some((server) => server.name === guest.host));
});

test("the 30 minutes' hold after boxes waited for room stops new builds only: a build left by an earlier run is carried on", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const storage = new MemoryStorage();
  const runs = new Map<string, number | null>();
  const remote: RemoteBuild = {
    start: async (record) => void runs.set(record.hostId, runs.get(record.hostId) ?? null),
    progress: async (record, fromByte) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return { exitCode: runs.get(record.hostId) ?? null, log: "", nextByte: fromByte };
    },
  };
  const lines: string[] = [];
  const config = hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 });
  const first = backend(config, storage, "test", { ...options, remoteBuild: remote });
  await wantBoxes(first);
  const building = first.buildHostImage("there is no host image yet");
  await until(() => runs.size > 0);
  await first.dispose();
  await building;
  await storage.set("boxes-refused-for-room-at", api.now);
  const [buildId] = runs.keys();
  runs.set(buildId!, 0);
  const next = backend(config, storage, "test", { ...options, remoteBuild: remote }, { log: (line: string) => void lines.push(line) });
  await next.maintain(signal());
  await until(() => api.images.size === 1);
  assert.equal(api.images.size, 1);
  assert.ok(lines.some((line) => /^bb-box carries on with the x86 host image build on bb-box-hz-\S+, from its building step/.test(line)));
});

test("a box refused room that a snapshotting build holds past the wait is refused, naming BB Box's own build server and when it ends", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", options);
  api.pollsUntilSnapshotMade = 5_000;
  await hetzner.buildHostImage("there is no host image yet", signal());
  const [server] = buildServers(api);
  api.projectServerLimit = 1;
  await assert.rejects(hetzner.acquire(box(), null, hooks, signal()), (error: Error) => {
    assert.match(error.message, new RegExp(`BB Box's own host image build holds some of that room: ${server!.name}, a cpx42 of \\d+ vCPUs, since .*, which ends by about .*\\. BB Box starts no other build while boxes wait for room\\.`));
    return true;
  });
  assert.ok(api.servers.has(server!.id), "a server taking its snapshot is never deleted for a box");
});

test("a box refused room waits at most 10 minutes for BB Box's own build taking its snapshot, asking Hetzner Cloud for no server meanwhile (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  let slept = 0;
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", { ...options, sleep: async (ms: number) => void (slept += ms) });
  api.pollsUntilSnapshotMade = 5_000;
  await hetzner.buildHostImage("there is no host image yet", signal());
  slept = 0;
  api.accountRefuses = "shared core limit exceeded";
  const creates = () => api.calls.filter((call) => call.method === "POST" && call.path === "/servers").length;
  const before = creates();
  await assert.rejects(hetzner.acquire(box(), null, hooks, signal()), /the account is at Hetzner's limit/);
  assert.equal(creates(), before + 1, "only the first ask");
  assert.ok(slept <= 10 * 60_000, `waited ${slept} ms`);
});

test("once BB Box's own build has freed its room, a box refused room is asked for only within the minute Hetzner Cloud takes to free it (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  let slept = 0;
  let acquiring = false;
  let snapshotDone = false;
  let hetzner: HetznerBackend | null = null;
  const sleep = async (ms: number) => {
    slept += ms;
    if (!acquiring || snapshotDone || !hetzner) return;
    snapshotDone = true;
    for (const image of api.images.values()) Object.assign(image, { status: "available", imageSize: 31.5 });
    await hetzner.maintain(signal());
  };
  hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", { ...options, sleep });
  api.pollsUntilSnapshotMade = 5_000;
  await hetzner.buildHostImage("there is no host image yet", signal());
  slept = 0;
  acquiring = true;
  api.accountRefuses = "shared core limit exceeded";
  await assert.rejects(hetzner.acquire(box(), null, hooks, signal()), /the account is at Hetzner's limit/);
  assert.equal(buildServers(api).length, 0, "the build's server went once its snapshot was made");
  assert.ok(slept <= 15_000 + 60_000, `waited ${slept} ms`);
});

const buildsStarted = (lines: readonly string[]) => lines.filter((line) => line.startsWith("Building a Hetzner Cloud ")).length;

test("no host image build starts while no host runs and no box was asked for in the last 3 days, and the doctor says so; a box asked for starts one at the next maintain (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  let fingerprint = "fp1";
  const { options } = builder();
  const lines: string[] = [];
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 }), new MemoryStorage(), "test", { ...options, hostImageFingerprint: () => fingerprint }, { log: (line: string) => void lines.push(line) });
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), 0, "no build while nothing wants Hetzner Cloud boxes");
  const image = async () => (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!.detail;
  assert.match(await image(), /No build starts, as no host runs and no box was asked for in the last 3 days\. The next box asked for starts one\.$/);
  await wantBoxes(hetzner);
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), 1, "a box asked for starts one");
  await until(() => api.images.size === 1 && api.servers.size === 0);
  api.advanceClock(3 * 24 * 3_600_000 + 60_000);
  fingerprint = "fp2";
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), 1, "a due build waits once no box was asked for in 3 days");
  assert.match(await image(), /A new one is due, as BB Box's image scripts changed since the host image was built\. No build starts, as no host runs/);
});

test("a box's room asked for alone, as the new box form does, starts no build; an acquire does (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const lines: string[] = [];
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 }), new MemoryStorage(), "test", options, { log: (line: string) => void lines.push(line) });
  await hetzner.capacity("linux", { cores: 2, memoryMiB: 4096, diskGiB: null }, [], signal());
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), 0, "no build for a look at the room");
  await wantBoxes(hetzner);
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), 1, "an acquire starts one");
  await until(() => api.images.size === 1);
});

test("after three failed builds in a row no build starts until something changes: BB Box's image scripts at once, or a box asked for since the last failure at most once in 24 hours (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  let fingerprint = "fp1";
  const { options } = builder({ failOn: "desktop" });
  const lines: string[] = [];
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 }), new MemoryStorage(), "test", { ...options, hostImageFingerprint: () => fingerprint }, { log: (line: string) => void lines.push(line) });
  const failedBuildEnds = async () => {
    for (let i = 0; i < 400 && /A new one is being built/.test((await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!.detail); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  const HOUR = 61 * 60_000;
  await wantBoxes(hetzner);
  for (let i = 0; i < 3; i++) {
    api.advanceClock(HOUR);
    await assert.rejects(hetzner.buildHostImage("there is no host image yet", signal()), /build\.sh failed on desktop/);
  }
  const thirdFailedAt = api.now;
  let before = buildsStarted(lines);
  api.advanceClock(HOUR);
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), before, "no fourth build with nothing changed");
  const detail = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!.detail;
  assert.match(detail, new RegExp(`No build starts, as the last 3 builds failed\\. BB Box builds again once its image scripts, BB's app or the backend's settings change, or after ${new Date(thirdFailedAt + 24 * 3_600_000).toISOString()} once a box has been asked for since the last failure\\.`));
  assert.match(detail, /, the 3rd failure in a row\.$/, "no time to try again is given");
  fingerprint = "fp2";
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), before + 1, "a change to the image scripts starts one at once");
  await failedBuildEnds();
  before = buildsStarted(lines);
  api.advanceClock(HOUR);
  await wantBoxes(hetzner);
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), before, "a box asked for within 24 hours of the last failure starts none");
  api.advanceClock(22 * HOUR);
  await wantBoxes(hetzner);
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), before, "nor one just under 24 hours after it");
  api.advanceClock(HOUR);
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), before + 1, "24 hours after the last failure, a box asked for since starts one");
  await failedBuildEnds();
  before = buildsStarted(lines);
  api.advanceClock(HOUR);
  await wantBoxes(hetzner);
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), before, "stopped again after that failure, though boxes are still asked for");
});

test("after three failed builds, a failure to read BB's app is no change, and a new build of the app starts one (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder({ failOn: "desktop" });
  let app: string | Error = "a".repeat(64);
  const lines: string[] = [];
  const context = { bbUrl: () => "https://bb.example.test", images: { pins: async () => null, bbApp: async () => (app instanceof Error ? Promise.reject(app) : app) }, log: (line: string) => void lines.push(line) };
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 }), new MemoryStorage(), "test", options, context);
  const HOUR = 61 * 60_000;
  await wantBoxes(hetzner);
  for (let i = 0; i < 3; i++) {
    api.advanceClock(HOUR);
    await assert.rejects(hetzner.buildHostImage("there is no host image yet", signal()), /build\.sh failed on desktop/);
  }
  const before = buildsStarted(lines);
  app = new Error("BB's server did not answer");
  api.advanceClock(HOUR);
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), before, "an unread app starts no build");
  app = "b".repeat(64);
  await hetzner.maintain(signal());
  assert.equal(buildsStarted(lines), before + 1, "another build of BB's app starts one");
});

test("a failed build deletes the snapshot Hetzner Cloud did not make, with its server (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", options);
  api.pollsUntilSnapshotMade = 5;
  api.intercept = (call) => {
    const action = call.method === "GET" && call.path.startsWith("/actions/") ? api.actions.get(Number(call.path.split("/")[2])) : undefined;
    if (action?.command === "create_image" && !action.error) {
      for (const image of api.images.values()) image.status = "unavailable";
      api.failActionOnNextPoll(action.id, "image_failed", "the snapshot could not be made");
    }
    return undefined;
  };
  await assert.rejects(hetzner.buildHostImage("there is no host image yet", signal()), /the snapshot could not be made/);
  assert.equal(api.images.size, 0, "the unmade snapshot is gone");
  assert.equal(api.servers.size, 0, "the build server is gone");
});

async function leftBuild(options: { wanted?: boolean; context?: Record<string, unknown> } = {}) {
  const world = hetznerWorld();
  const { options: built } = builder();
  const storage = new MemoryStorage();
  const runs = new Set<string>();
  const remote: RemoteBuild = {
    start: async (record) => void runs.add(record.hostId),
    progress: async (_record, fromByte) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return { exitCode: null, log: "", nextByte: fromByte };
    },
  };
  const config = hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04", monthlyLimitEurosBeforeVat: 50 });
  const first = world.backend(config, storage, "test", { ...built, remoteBuild: remote }, options.context ?? {});
  if (options.wanted ?? true) await wantBoxes(first);
  const building = first.buildHostImage("there is no host image yet");
  await until(() => runs.size > 0);
  await first.dispose();
  await building;
  const [server] = buildServers(world.api);
  return { ...world, options: { ...built, remoteBuild: remote }, storage, config, server: server! };
}

test("a build server a stopped run left is deleted at the first sweep after 10 minutes once the next run cannot carry on with it: its scripts, BB's app or its architecture changed, or no box wants it (#1572)", async () => {
  let app = "a".repeat(64);
  const appContext = { bbUrl: () => "https://bb.example.test", images: { pins: async () => null, bbApp: async () => app } };
  const cases = [
    { why: "BB Box's image scripts changed since the build started", next: { hostImageFingerprint: () => "fp2" } },
    { why: "BB's server gives another build of its app than the build started with", context: appContext, change: () => void (app = "b".repeat(64)) },
    { why: "BB Box builds no x86 host image now", config: { hostImage: 4242, hostImageLabel: "build-old" } },
    { why: "no x86 host runs and no x86 box was asked for in the last 3 days", wanted: false },
  ];
  for (const each of cases) {
    app = "a".repeat(64);
    const left = await leftBuild({ wanted: each.wanted, context: each.context });
    each.change?.();
    const lines: string[] = [];
    const next = left.backend({ ...left.config, ...each.config }, left.storage, "test", { ...left.options, ...each.next }, { ...each.context, log: (line: string) => void lines.push(line) });
    await next.maintain(signal());
    assert.ok(left.api.servers.has(left.server.id), `${each.why}: kept within 10 minutes`);
    left.api.advanceClock(11 * 60_000);
    await next.maintain(signal());
    assert.ok(!left.api.servers.has(left.server.id), `${each.why}: deleted`);
    assert.ok(lines.includes(`Deleting host image build server ${left.server.name}, which an earlier run of BB Box left, as ${each.why}.`), lines.join("\n"));
    await next.dispose();
  }
});

test("a build server a stopped run left is deleted by the build sweep even when the hosts' sweep fails (#1572)", async () => {
  const left = await leftBuild();
  const next = left.backend(left.config, left.storage, "test", { ...left.options, hostImageFingerprint: () => "fp2" });
  left.api.advanceClock(11 * 60_000);
  left.api.intercept = (call) => (call.method === "GET" && call.path === "/servers" && !String(call.query.label_selector ?? "").includes("bbbox-role") ? { respond: respond(422, "Unprocessable Entity", { error: { code: "invalid_input", message: "the hosts could not be listed" } }) } : undefined);
  await assert.rejects(next.maintain(signal()), /the hosts could not be listed/);
  assert.ok(!left.api.servers.has(left.server.id));
  await next.dispose();
});

test("the doctor names each host image build server with its state and cost, and warns of one no build uses (#1572)", async () => {
  const left = await leftBuild();
  const doctor = async (hetzner: HetznerBackend) => {
    const checks = (await hetzner.doctor(signal())).checks;
    return { resources: checks.find((each) => each.id === "hetzner.resources")!, unclaimed: checks.find((each) => each.id === "hetzner.unclaimed")! };
  };
  const lines: string[] = [];
  const same = left.backend(left.config, left.storage, "test", left.options, { log: (line: string) => void lines.push(line) });
  const kept = await doctor(same);
  assert.match(kept.resources.detail, new RegExp(`${left.server.name} \\(cpx42, a host image build left for the next run to carry on with\\), EUR [\\d.]+ an hour`));
  assert.equal(kept.unclaimed.status, "ok");
  const building = same.buildHostImage("there is no host image yet");
  await until(() => lines.some((line) => line.startsWith("bb-box carries on with the x86 host image build")));
  assert.match((await doctor(same)).resources.detail, new RegExp(`${left.server.name} \\(cpx42, a host image build being built now\\), EUR`));
  await same.dispose();
  await building;
  const changed = left.backend(left.config, left.storage, "test", { ...left.options, hostImageFingerprint: () => "fp2" });
  const unused = await doctor(changed);
  assert.match(unused.resources.detail, new RegExp(`${left.server.name} \\(cpx42, a host image build left with no build to take it\\), EUR`));
  assert.equal(unused.unclaimed.status, "warn");
  assert.match(unused.unclaimed.detail, new RegExp(`${left.server.name} \\(made \\S+\\), as BB Box's image scripts changed since the build started: a host image build server no build uses\\. The sweep deletes it 10 minutes after it was made\\.`));
});

test("when Hetzner Cloud refuses a build for the account's limit, the log and the doctor's limit check name BB Box's own build servers that hold vCPUs (#1572)", async () => {
  const left = await leftBuild();
  const lines: string[] = [];
  const next = left.backend(left.config, left.storage, "test", { ...left.options, hostImageFingerprint: () => "fp2" }, { log: (line: string) => void lines.push(line) });
  left.api.accountRefuses = "shared core limit exceeded";
  await next.buildHostImage("BB Box's image scripts changed since the host image was built", signal());
  const named = `BB Box's own host image build servers hold some of the account's vCPUs: ${left.server.name}, a cpx42 of 8 vCPUs, since \\S+, left with no build to take it, so the sweep deletes it\\.`;
  assert.ok(lines.some((line) => new RegExp(`^The x86 host image waits for room in the Hetzner Cloud project: .*shared core limit exceeded.* ${named}$`).test(line)), lines.join("\n"));
  const limit = (await next.doctor(signal())).checks.find((each) => each.id === "hetzner.limit")!;
  assert.equal(limit.status, "fail");
  assert.match(limit.detail, new RegExp(` ${named}$`));
});

test("the build servers' sweep runs even when the hosts' sweep fails, and the build sweep's own failure does not keep the sweep from deleting a build server no build uses; maintain then throws each failure (#1572)", async () => {
  const left = await leftBuild();
  const next = left.backend(left.config, left.storage, "test", { ...left.options, hostImageFingerprint: () => "fp2" });
  left.api.advanceClock(11 * 60_000);
  const listsBuilds = (call: { method: string; path: string; query: Record<string, string> }) => call.method === "GET" && call.path === "/servers" && String(call.query.label_selector ?? "").includes("bbbox-role=image-build");
  const listsHosts = (call: { method: string; path: string; query: Record<string, string> }) => call.method === "GET" && call.path === "/servers" && !String(call.query.label_selector ?? "").includes("bbbox-role");
  const refused = (said: string) => ({ respond: respond(422, "Unprocessable Entity", { error: { code: "invalid_input", message: said } }) });
  let buildListsRefused = 0;
  left.api.intercept = (call) => {
    if (listsHosts(call)) return refused("the hosts could not be listed");
    if (listsBuilds(call) && buildListsRefused++ === 0) return refused("the build servers could not be listed");
    return undefined;
  };
  await assert.rejects(next.maintain(signal()), (error: Error) => {
    assert.match(error.message, /the hosts could not be listed.* Also: .*the build servers could not be listed/);
    return true;
  });
  assert.ok(!left.api.servers.has(left.server.id), "the build server no build uses is deleted");
  await next.dispose();
});

test("a build Hetzner Cloud refuses a snapshot for a limit is a failed build, not one waiting for room, and starts no cool-down (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const storage = new MemoryStorage();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), storage, "test", options);
  api.intercept = (call) => (call.method === "POST" && call.path.endsWith("/actions/create_image") ? { respond: respond(403, "Forbidden", { error: { code: "resource_limit_exceeded", message: "image limit exceeded" } }) } : undefined);
  await assert.rejects(hetzner.buildHostImage("there is no host image yet", signal()), /image limit exceeded/);
  assert.equal((await storage.get<{ inARow: number }>("host-image-failed-at:x86"))?.inARow, 1);
  assert.equal(await storage.get("host-image-waiting"), undefined);
  assert.equal(buildServers(api).length, 0, "the build server is deleted");
  assert.equal((await hetzner.capacity("linux", { cores: 2, memoryMiB: 4096, diskGiB: null }, [], signal())).ok, true, "no cool-down");
});

test("a build server a stopped run left is deleted at the first sweep after 10 minutes when its build would not be carried on now: past the monthly limit, or while the last failure's wait runs (#1572)", async () => {
  const cases = [
    { why: /as a build would take the hours of hosts and image builds so far this month at list price, with IPv4, past the EUR 0\.01 limit\.$/, config: { monthlyLimitEurosBeforeVat: 0.01 } },
    { why: /as the last build failed, and BB Box builds again after \S+\.$/, failed: true },
  ];
  for (const each of cases) {
    const left = await leftBuild();
    left.api.advanceClock(11 * 60_000);
    if (each.failed) await left.storage.set("host-image-failed-at:x86", { atMs: left.api.now, inARow: 1 });
    const lines: string[] = [];
    const next = left.backend({ ...left.config, ...each.config }, left.storage, "test", left.options, { log: (line: string) => void lines.push(line) });
    await next.maintain(signal());
    assert.ok(!left.api.servers.has(left.server.id), String(each.why));
    assert.ok(lines.some((line) => line.startsWith(`Deleting host image build server ${left.server.name}, which an earlier run of BB Box left, `) && each.why.test(line)), lines.join("\n"));
    await next.dispose();
  }
});

test("a box refused room does not wait on a build an earlier run left past its building step whose snapshot is not being made: the build server goes, and the box gets its room (#1572)", async () => {
  const left = await leftBuild();
  const hostId = left.server.labels["bbbox-host"]!;
  const saved = await left.storage.get<Record<string, unknown>>(`host-image-build:${hostId}`);
  await left.storage.set(`host-image-build:${hostId}`, { ...saved, phase: "prepared" });
  let slept = 0;
  const next = left.backend(left.config, left.storage, "test", { ...left.options, sleep: async (ms: number) => void (slept += ms) });
  left.api.projectServerLimit = 1;
  const guest = await next.acquire(box(), null, hooks, signal());
  assert.ok(!left.api.servers.has(left.server.id), "the build server is gone");
  assert.ok([...left.api.servers.values()].some((server) => server.name === guest.host));
  assert.ok(slept <= 60_000, `waited ${slept} ms`);
  await next.dispose();
});

test("the doctor says a build server being deleted is being deleted, not being built (#1572)", async () => {
  const left = await leftBuild();
  const next = left.backend(left.config, left.storage, "test", { ...left.options, hostImageFingerprint: () => "fp2" });
  left.api.advanceClock(11 * 60_000);
  left.api.intercept = (call) => (call.method === "DELETE" && call.path === `/servers/${left.server.id}` ? "hang" : undefined);
  const stop = new AbortController();
  const sweeping = next.maintain(stop.signal).catch(() => undefined);
  await until(() => left.api.calls.some((call) => call.method === "DELETE" && call.path === `/servers/${left.server.id}`));
  const resources = (await next.doctor(signal())).checks.find((each) => each.id === "hetzner.resources")!;
  assert.match(resources.detail, new RegExp(`${left.server.name} \\(cpx42, a host image build being deleted\\), EUR`));
  stop.abort();
  await sweeping;
  await next.dispose();
});

test("a build server's wait for its Docker to answer is measured by the clock, so probes that each take a minute end it near its 15 minutes (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const down = fakeDockerHost({ down: true });
  class SlowCli extends DockerCli {
    async run(args: readonly string[], runOptions?: Parameters<DockerCli["run"]>[1]) {
      api.advanceClock(60_000);
      return super.run(args, runOptions);
    }
  }
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", { ...options, reachHost: (record: HostRecord) => new SlowCli(`unix:///run/bb-box/hetzner/${record.hostId}.sock`, down.binary, async () => {}) });
  const started = api.now;
  await assert.rejects(hetzner.buildHostImage("there is no host image yet", signal()), /did not answer within 15 minutes/);
  const took = api.now - started;
  assert.ok(took < 30 * 60_000, `gave up after ${took / 60_000} minutes on the clock`);
});

test("a build server that stops answering while it builds is given up after 5 minutes on the clock, though each unanswered progress call takes a minute (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const remote: RemoteBuild = {
    start: async () => {},
    progress: async () => {
      api.advanceClock(60_000);
      throw new Error("ssh: connect to host timed out");
    },
  };
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", { ...options, remoteBuild: remote });
  const started = api.now;
  await assert.rejects(hetzner.buildHostImage("there is no host image yet", signal()), /did not answer for 5 minutes while it built the images/);
  const took = api.now - started;
  assert.ok(took < 10 * 60_000, `gave up after ${took / 60_000} minutes on the clock`);
});

test("a build started during the account limit's cool-down asks Hetzner Cloud for no server and keeps no failure, though no left build is there to carry on with (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const storage = new MemoryStorage();
  const lines: string[] = [];
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), storage, "test", options, { log: (line: string) => void lines.push(line) });
  api.accountRefuses = "shared core limit exceeded";
  await assert.rejects(hetzner.acquire(box(), null, hooks, signal()), /the account is at Hetzner's limit/);
  api.accountRefuses = null;
  const creates = () => api.calls.filter((call) => call.method === "POST" && call.path === "/servers").length;
  const before = creates();
  await hetzner.buildHostImage("there is no host image yet", signal());
  assert.equal(creates(), before, "no server is asked for while the cool-down lasts");
  assert.equal(await storage.get("host-image-failed-at:x86"), undefined);
  assert.ok(lines.some((line) => /^No x86 host image build starts until \S+, as Hetzner Cloud refused a new server for the account's limit at \S+, saying "shared core limit exceeded"\.$/.test(line)), lines.join("\n"));
});

test("a box refused room takes it from a build server whose delete failed: the delete is tried again, and the box's host is made (#1572)", async () => {
  const left = await leftBuild();
  const next = left.backend(left.config, left.storage, "test", { ...left.options, hostImageFingerprint: () => "fp2" });
  left.api.advanceClock(11 * 60_000);
  let locked = true;
  left.api.intercept = (call) => (locked && call.method === "DELETE" && call.path === `/servers/${left.server.id}` ? { respond: respond(423, "Locked", { error: { code: "locked", message: "server is locked" } }) } : undefined);
  await next.maintain(signal()).catch(() => undefined);
  const hostId = left.server.labels["bbbox-host"]!;
  assert.equal((await left.storage.get<{ state: string }>(`image-build:${hostId}`))?.state, "deleting", "the sweep's delete failed");
  locked = false;
  left.api.projectServerLimit = 1;
  const guest = await next.acquire(box(), null, hooks, signal());
  assert.ok(!left.api.servers.has(left.server.id), "the build server is gone");
  assert.ok([...left.api.servers.values()].some((server) => server.name === guest.host));
  await next.dispose();
});

test("a box refused room takes it from this install's build servers that no build here runs once they are 10 minutes old, with no record or one an earlier run left while it made the server, and leaves a younger one (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const buildServer = (hostId: string, createdAtMs: number) =>
    api.addServer({ name: `bb-box-hz-test-${hostId}`, serverType: "cpx42", location: "nbg1", ipv4: null, labels: { "bbbox-install": "test", "bbbox-host": hostId, "bbbox-role": "image-build" }, createdAtMs });
  const old = buildServer("old00001", api.now - 11 * 60_000);
  const young = buildServer("new00001", api.now - 60_000);
  const halfMade = buildServer("half0001", api.now - 11 * 60_000);
  const storage = new MemoryStorage();
  await storage.set("image-build:half0001", { hostId: "half0001", serverName: halfMade.name, state: "creating", serverId: null, claimedAtMs: api.now - 11 * 60_000, serverType: "cpx42", location: "nbg1", ipv4: null, ipv6: null, lastBusyAtMs: api.now - 11 * 60_000, answeredAtMs: null });
  const hetzner = backend(hetznerConfig(), storage, "test", { sleep: async () => {} });
  api.projectServerLimit = 3;
  const guest = await hetzner.acquire(box(), null, hooks, signal());
  assert.ok(!api.servers.has(old.id), "the build server with no record past its grace is deleted");
  assert.ok(!api.servers.has(halfMade.id), "the one an earlier run left while it made it is deleted");
  assert.ok(api.servers.has(young.id), "the one within its grace is kept");
  assert.ok([...api.servers.values()].some((server) => server.name === guest.host));
});

test("after a failed build, the Host image check gives the time it tries again, and once that time has passed says it tries again at its next sweep (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const { options } = builder();
  const storage = new MemoryStorage();
  const failedAt = api.now;
  await storage.set("host-image-failed-at:x86", { atMs: failedAt, inARow: 1 });
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), storage, "test", options);
  const image = async () => (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.image")!.detail;
  const retryAt = new Date(failedAt + 10 * 60_000).toISOString();
  assert.match(await image(), new RegExp(`; BB Box tries again at ${retryAt}\\.$`));
  api.advanceClock(11 * 60_000);
  assert.match(await image(), new RegExp(`; BB Box tries again at its next sweep, as ${retryAt} has passed\\.$`));
});
