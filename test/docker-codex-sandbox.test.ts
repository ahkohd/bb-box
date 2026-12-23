import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { DockerBackend } from "../src/backends/docker/backend.ts";
import { DockerCli, type DockerResult, type RunOptions } from "../src/backends/docker/cli.ts";
import { codexSandboxArgs, requireMatchingCodexSandbox } from "../src/backends/docker/codex-sandbox.ts";
import { parseDockerPart } from "../src/backends/docker/config.ts";
import { type AcquireHooks, type BoxIdentity, type FieldValue } from "../src/backends/types.ts";
import { Boxes, SPARES, describeError, describeErrorForAgent, errorForAgent } from "../src/core/boxes.ts";
import type { GeneralConfig } from "../src/core/config.ts";
import { boundedDoctor } from "../src/plugin/configuration.ts";
import { bbAppDigest } from "../src/plugin/docker-images.ts";
import { doctorText } from "../src/plugin/views.ts";
import { dockerConfig, fakeDockerHost } from "./fake-docker.ts";
import { MemoryStorage, tempDir, testContext } from "./helpers.ts";
import { COMMAND, readyBox, standing, world } from "./snapshot-world.ts";

const PROFILE = "bbbox-codex";
const POLICY = { defaultAction: "SCMP_ACT_ERRNO", syscalls: [] };
const BACKEND_FIELDS = { privileged: false, "desktop-image": "", "wayland-desktop-image": "" };
const CHECK = "docker.codex-sandbox";
const PROC_DENIAL = "bwrap: Can't mount proc on /newroot/proc: Operation not permitted";
const PADDED_POLICY = JSON.stringify(POLICY).padEnd(1024 * 1024 + 1, " ");
const ISOLATION = [
  "--new-session", "--die-with-parent", "--unshare-user", "--unshare-ipc", "--unshare-pid", "--unshare-net",
  "--ro-bind", "/", "/", "--dev", "/dev",
];
const PROBE_WITH_PROC = [...ISOLATION, "--proc", "/proc", "--", "/bin/true"];
const PROBE_WITHOUT_PROC = [...ISOLATION, "--", "/bin/true"];
const SHARED_WITH_PROC = PROBE_WITH_PROC.filter((arg) => arg !== "--unshare-net").join(" ");
const SHARED_WITHOUT_PROC = PROBE_WITHOUT_PROC.filter((arg) => arg !== "--unshare-net").join(" ");
const CLAUDE_PROBE = ["--unshare-user", "--unshare-net", "--dev-bind", "/", "/", "--", "socat", "-V"].join(" ");
const CLAUDE_ISOLATION = ISOLATION.filter((arg) => arg !== "--unshare-ipc");
const CLAUDE_WITH_PROC = [...CLAUDE_ISOLATION, "--proc", "/proc", "--", "/bin/true"].join(" ");
const BOX: BoxIdentity = {
  boxId: "bx000000000001", threadId: "thr_123", name: "calm-otter", kind: "linux", createdAt: 1,
  size: { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "none" },
};
const hooks: AcquireHooks = { claim: async () => {}, starting: async () => {}, timing: () => {} };
const signal = () => AbortSignal.timeout(30_000);

function setup(host: Record<string, unknown> = {}, backend: Record<string, FieldValue> = {}) {
  const fake = fakeDockerHost({ apparmor: true, ...host });
  const path = join(tempDir("codex-sandbox"), "seccomp profile.json");
  writeFileSync(path, JSON.stringify(POLICY, null, 2));
  const fields = { ...BACKEND_FIELDS, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE, ...backend };
  const make = (config = dockerConfig(fields), context = testContext()) =>
    new DockerBackend(config, context, { binary: fake.binary, readyTimeoutMs: 2_000 });
  return { fake, fields, path, make };
}

function options(args: readonly string[]): string[] {
  return args.flatMap((arg, i) => args[i - 1] === "--security-opt" ? [arg] : []);
}

function assertUnprivileged(args: readonly string[]): void {
  for (const flag of ["--privileged", "--cap-add", "--volume"]) assert.ok(!args.includes(flag), flag);
  assert.doesNotMatch(args.join(" "), /unconfined|\/var\/run\/docker\.sock/);
}

test("sandbox profiles are opt-in, paired, named and for unprivileged Docker boxes only", () => {
  const parse = (fields: Record<string, FieldValue>) => parseDockerPart({ id: "docker", hosts: [], fields });
  const seccomp = { "sandbox-seccomp-profile": "/etc/bb-box/seccomp.json" };
  const apparmor = { "sandbox-apparmor-profile": PROFILE };
  assert.equal(dockerConfig().codexSandbox, null);
  assert.equal(dockerConfig({ privileged: false }).codexSandbox, null);
  assert.deepEqual(dockerConfig({ privileged: false, ...seccomp, ...apparmor }).codexSandbox, { seccomp: seccomp["sandbox-seccomp-profile"], apparmor: PROFILE });
  for (const [fields, problem] of [
    [{ ...seccomp, ...apparmor }, "privileged"],
    [{ privileged: false, ...seccomp }, "sandbox-apparmor-profile"],
    [{ privileged: false, ...apparmor }, "sandbox-seccomp-profile"],
    [{ privileged: false, ...apparmor, "sandbox-seccomp-profile": "unconfined" }, "sandbox-seccomp-profile"],
    [{ privileged: false, ...apparmor, "sandbox-seccomp-profile": true }, "sandbox-seccomp-profile"],
    [{ privileged: false, ...seccomp, "sandbox-apparmor-profile": "unconfined" }, "sandbox-apparmor-profile"],
    [{ privileged: false, ...seccomp, "sandbox-apparmor-profile": "/etc/apparmor.d/example" }, "sandbox-apparmor-profile"],
    [{ privileged: false, ...seccomp, "sandbox-apparmor-profile": "docker-default" }, "sandbox-apparmor-profile"],
  ] as const) {
    const parsed = parse(fields);
    assert.ok(!parsed.ok && parsed.problems.some((each) => each.path === problem), JSON.stringify(parsed));
  }
});

test("an ordinary unprivileged box keeps Docker's defaults and runs no sandbox probe", async () => {
  const { fake, make } = setup();
  const backend = make(dockerConfig(BACKEND_FIELDS));
  const guest = await backend.acquire(BOX, null, hooks, signal());
  assert.equal(fake.inspect(guest.ref).HostConfig.Privileged, false);
  assert.deepEqual(fake.inspect(guest.ref).HostConfig.SecurityOpt, []);
  assert.ok(!(await backend.doctor(signal())).checks.some((check) => check.id === CHECK));
  assert.ok(!fake.calls().some((args) => args.includes("bbbox-codex-sandbox")));
});

for (const host of ["ssh://box@docker.example", "tcp://192.0.2.10:2376", "bb:host_m1"]) {
  test(`the calling Docker CLI reads seccomp and passes the AppArmor name for ${host}`, async () => {
    const { fake, make, path, fields } = setup();
    const relay = "unix:///tmp/bb-box-relay/host_m1.sock";
    let relayed = 0;
    const context = { ...testContext(), machines: {
      dockerHost: () => relay, ready: async () => { relayed++; }, name: () => "Docker server", connected: async () => true,
    } };
    const backend = make(dockerConfig({ ...fields, host }), context);
    const guest = await backend.acquire(BOX, null, hooks, signal());
    const raw = readFileSync(join(fake.root, "log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    const create = raw.find((args) => args[2] === "container" && args[3] === "create");
    assert.ok(create);
    assert.deepEqual(create.slice(0, 2), ["-H", host.startsWith("bb:") ? relay : host]);
    assert.deepEqual(options(create), [`seccomp=${path}`, `apparmor=${PROFILE}`]);
    assertUnprivileged(create);
    const container = fake.inspect(guest.ref);
    assert.equal(container.HostConfig.Privileged, false);
    assert.deepEqual(container.HostConfig.SecurityOpt, [`seccomp=${JSON.stringify(POLICY)}`, `apparmor=${PROFILE}`]);
    assert.equal(container.Config.Labels["bbbox.sandbox-apparmor"], PROFILE);
    assert.ok(fake.calls().some((args) => args[0] === "exec" && args[1] === "--user" && args[2] === "box" && args.includes("bbbox-codex-sandbox")));
    assert.equal(relayed > 0, host.startsWith("bb:"));
    const recovered = await backend.acquire(BOX, guest, hooks, signal());
    assert.equal(fake.inspect(recovered.ref).Id, container.Id);
  });
}

for (const change of ["enabled", "disabled", "AppArmor changed", "seccomp changed", "unverifiable", "unreadable", "named image", "unchanged"] as const) {
  test("ready spare policy eligibility: " + change, async () => {
    const { fake, fields, make, path } = setup();
    const named = change === "named image";
    const image = "project:built";
    if (named) {
      const images = join(fake.root, "images.json");
      writeFileSync(images, JSON.stringify({ ...JSON.parse(readFileSync(images, "utf8")), [image]: {} }));
    }
    const config = (optedIn: boolean) => dockerConfig(optedIn ? fields : BACKEND_FIELDS);
    let backend = make(config(change !== "enabled"));
    const boxes = new Boxes({
      kv: new MemoryStorage(),
      backends: {
        get: (id) => id === backend.id ? backend : null,
        active: () => [backend],
        kinds: () => backend.kinds().map((kind) => ({ kind, backend })),
      },
      general: async () => ({ perThreadLimit: null, enrol: false, sizes: {}, spares: named ? {} : { linux: 1 } }) as GeneralConfig,
      ...(named ? {
        image: () => ({ name: "project", image: { script: "true", kinds: ["linux"], projects: [] } }),
        baked: async () => ({ ref: image, build: null }),
        imageSpares: async () => [{ name: "project", backend: backend.id, kind: "linux", ref: image }],
      } : {}),
      notify: () => {},
      thread: async () => ({ state: "live", said: "live" }),
      logError: () => {},
    });
    try {
      await boxes.keepSpares();
      await boxes.idle();
      const [old] = await boxes.list(SPARES);
      assert.equal(old?.state, "ready", old?.error ?? "");
      assert.ok(old.guest);
      if (named) assert.equal(old.image?.from, image);

      if (change === "enabled" || change === "disabled") backend = make(config(change === "enabled"));
      if (change === "AppArmor changed") backend = make(dockerConfig({ ...fields, "sandbox-apparmor-profile": "another-profile" }));
      if (change === "seccomp changed" || named) writeFileSync(path, JSON.stringify({ ...POLICY, defaultErrnoRet: 13 }));
      if (change === "unverifiable") {
        const stored = fake.inspect(old.guest.ref);
        writeFileSync(join(fake.root, "containers", old.guest.ref, "config.json"), JSON.stringify({
          ...stored, HostConfig: { ...stored.HostConfig, SecurityOpt: null },
        }));
      }

      if (change === "unreadable") unlinkSync(path);

      const acquired = await boxes.acquire({ threadId: BOX.threadId, projectId: null, kind: "linux", ...(named ? { image: "project" } : {}) });
      const ready = await boxes.settled(acquired);
      if (change === "unreadable") {
        assert.equal(ready?.state, "failed");
        assert.match(ready.error ?? "", /opening seccomp profile/);
        writeFileSync(path, JSON.stringify(POLICY));
      } else {
        assert.equal(ready?.state, "ready", ready?.error ?? "");
      }
      if (change === "unchanged") {
        assert.equal(acquired.id, old.id);
        assert.equal(typeof acquired.timings.spare, "number");
      } else {
        assert.notEqual(acquired.id, old.id);
        assert.equal(acquired.timings.spare, undefined);
        await boxes.keepSpares();
        await boxes.idle();
        const [replacement] = await boxes.list(SPARES);
        assert.equal(replacement?.state, "ready", replacement?.error ?? "");
        assert.notEqual(replacement.id, old.id);
        assert.ok(!fake.containers().includes(old.guest.ref));
        assert.ok(replacement.guest);
        const security = fake.inspect(replacement.guest.ref).HostConfig.SecurityOpt;
        assert.deepEqual(security, change === "disabled" ? [] : [
          "seccomp=" + JSON.stringify(JSON.parse(readFileSync(path, "utf8"))),
          "apparmor=" + (change === "AppArmor changed" ? "another-profile" : PROFILE),
        ]);
        if (named) {
          const claimed = await boxes.acquire({ threadId: "thr_next", projectId: null, kind: "linux", image: "project" });
          assert.equal(claimed.id, replacement.id, "a compatible named spare uses its own build");
        }
      }
    } finally {
      await boxes.keepSpares();
      await boxes.dispose();
    }
  });
}

for (const optedIn of [false, true]) {
  test(`a brief Docker outage keeps ready spares (${optedIn ? "sandbox on" : "sandbox off"})`, async () => {
    const { fake, fields, make } = setup();
    const backend = make(dockerConfig(optedIn ? fields : BACKEND_FIELDS));
    const logs: string[] = [];
    const boxes = new Boxes({
      kv: new MemoryStorage(),
      backends: {
        get: (id) => id === backend.id ? backend : null,
        active: () => [backend],
        kinds: () => backend.kinds().map((kind) => ({ kind, backend })),
      },
      general: async () => ({ perThreadLimit: null, enrol: false, defaultKind: "linux", sizes: {}, spares: { linux: 1 } }),
      notify: () => {},
      thread: async () => ({ state: "live", said: "live" }),
      log: (line) => logs.push(line),
      logError: () => {},
    });
    try {
      await boxes.keepSpares();
      await boxes.idle();
      const [ready] = await boxes.list(SPARES);
      assert.equal(ready?.state, "ready", ready?.error ?? "");
      assert.ok(ready.guest);

      if (!optedIn) {
        const before = fake.calls().length;
        assert.deepEqual(await backend.spareMatchesSettings(ready.guest), { is: "matches" });
        assert.equal(fake.calls().length, before, "unset sandbox fields skip container inspection");
      }

      fake.set({ down: true });
      await boxes.keepSpares();
      await boxes.idle();
      const [duringOutage] = await boxes.list(SPARES);
      assert.equal(duringOutage?.id, ready.id);
      assert.equal(duringOutage?.state, "ready");
      assert.ok(!logs.some((line) => line.includes("Releasing spare box")));

      fake.set({ down: false });
      await boxes.keepSpares();
      await boxes.idle();
      const [afterOutage] = await boxes.list(SPARES);
      assert.equal(afterOutage?.id, ready.id);
      assert.equal(afterOutage?.state, "ready");
      assert.ok(fake.containers().includes(ready.guest.ref));

      if (optedIn) {
        fake.set({ down: true });
        await assert.rejects(boxes.acquire({ threadId: BOX.threadId, projectId: null, kind: "linux" }));
        assert.ok(logs.some((line) => line.includes(`Skipped spare box ${ready.name}: its settings could not be checked.`)), logs.join("\n"));
        assert.ok(!logs.some((line) => line.includes("does not match its backend's settings")), logs.join("\n"));
        assert.ok(!logs.some((line) => line.includes("The upkeep replaces it")), logs.join("\n"));
      }
    } finally {
      fake.set({ down: false });
      await boxes.dispose();
    }
  });
}

for (const fault of [
  { name: "missing", breakFile: (file: string) => unlinkSync(file), expected: /is unreadable where the Docker CLI runs/ },
  { name: "BOM", breakFile: (file: string) => writeFileSync(file, "\uFEFF" + JSON.stringify(POLICY)), expected: /starts with a UTF-8 byte order mark \(BOM\), which Docker rejects/ },
  { name: "not JSON", breakFile: (file: string) => writeFileSync(file, "not json"), expected: /is not a JSON profile where the Docker CLI runs/ },
] as const) {
  test(`upkeep names the unreadable seccomp file when releasing a spare (${fault.name})`, async () => {
    const { fields, make, path } = setup();
    const backend = make(dockerConfig(fields));
    const logs: string[] = [];
    const boxes = new Boxes({
      kv: new MemoryStorage(),
      backends: {
        get: (id) => id === backend.id ? backend : null,
        active: () => [backend],
        kinds: () => backend.kinds().map((kind) => ({ kind, backend })),
      },
      general: async () => ({ perThreadLimit: null, enrol: false, defaultKind: "linux", sizes: {}, spares: { linux: 1 } }),
      notify: () => {},
      thread: async () => ({ state: "live", said: "live" }),
      log: (line) => logs.push(line),
      logError: () => {},
    });
    try {
      await boxes.keepSpares();
      await boxes.idle();
      const [ready] = await boxes.list(SPARES);
      assert.equal(ready?.state, "ready", ready?.error ?? "");

      fault.breakFile(path);
      await boxes.keepSpares();
      await boxes.idle();
      const releaseLog = logs.find((line) => line.includes(`Releasing spare box ${ready.name}:`));
      assert.ok(releaseLog, logs.join("\n"));
      assert.ok(releaseLog.includes(path), releaseLog);
      assert.match(releaseLog, fault.expected);
    } finally {
      writeFileSync(path, JSON.stringify(POLICY));
      await boxes.dispose();
    }
  });
}

test("a direct WSL backend passes the unchanged profile path to the CLI in its distribution", () => {
  const path = "/etc/bb-box/seccomp profile.json";
  const args = new DockerCli("wsl://box@docker").argv([
    "container", "create", ...codexSandboxArgs({ seccomp: path, apparmor: PROFILE }), "bbbox/linux:1",
  ]);
  assert.deepEqual(args, [
    "wsl.exe", "-d", "docker", "-u", "box", "-e", "docker", "container", "create",
    "--security-opt", `seccomp=${path}`, "--security-opt", `apparmor=${PROFILE}`, "bbbox/linux:1",
  ]);
});

test("a direct WSL backend verifies recovery using the CLI distribution and user", { skip: process.platform === "win32" }, async () => {
  const { fake, fields } = setup();
  const previous = await new DockerBackend(dockerConfig(fields), testContext(), { binary: fake.binary }).acquire(BOX, null, hooks, signal());
  const [container] = await new DockerCli(null, fake.binary).inspect([previous.ref], signal());
  assert.ok(container);
  const bin = tempDir("fake-wsl-cli");
  const remotePath = "/etc/bb-box/cli-only seccomp.json";
  const call = join(bin, "call.json");
  const fixture = join(bin, "policy.json");
  writeFileSync(fixture, PADDED_POLICY);
  writeFileSync(join(bin, "wsl.exe"), [
    `#!${process.execPath}`,
    'const { readFileSync, writeFileSync } = require("node:fs");',
    `writeFileSync(${JSON.stringify(call)}, JSON.stringify(process.argv.slice(2)));`,
    `process.stdout.write(readFileSync(${JSON.stringify(fixture)}));`,
  ].join("\n"), { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = bin + (savedPath ? delimiter + savedPath : "");
  try {
    const cli = new DockerCli("wsl://box@docker");
    const profiles = { seccomp: remotePath, apparmor: PROFILE };
    await requireMatchingCodexSandbox(cli, container, profiles, signal());
    const args = JSON.parse(readFileSync(call, "utf8")) as string[];
    assert.deepEqual(args.slice(0, 7), ["-d", "docker", "-u", "box", "-e", "sh", "-c"]);
    assert.ok(args.slice(8).includes(remotePath));
    writeFileSync(fixture, JSON.stringify({ ...POLICY, defaultErrnoRet: 13 }));
    await assert.rejects(requireMatchingCodexSandbox(cli, container, profiles, signal()), /different seccomp policy/);
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
});

function recoveryWords(reason: RegExp): (error: unknown) => boolean {
  return (error) => {
    const person = describeError(error, "Acquiring the box");
    const agent = describeErrorForAgent(error, "Acquiring the box");
    assert.match(person, reason);
    assert.match(person, /check the sandbox profile settings, then create a new box/i);
    assert.match(agent, reason);
    assert.doesNotMatch(agent, /check the sandbox profile settings|create a new box|use a readable JSON profile/i);
    return true;
  };
}

test("recovery cannot verify a client file that vanished", async () => {
  const { fake, make, path } = setup();
  const previous = await make().acquire(BOX, null, hooks, signal());
  const cli = new DockerCli(null, fake.binary);
  const [container] = await cli.inspect([previous.ref], signal());
  assert.ok(container);
  const profiles = { seccomp: path, apparmor: PROFILE };
  unlinkSync(path);
  await assert.rejects(requireMatchingCodexSandbox(cli, container, profiles, signal()), recoveryWords(/seccomp policy cannot be checked/));
});

function writeInspectedContainer(root: string, name: string, id: string, policy: string, labels: Record<string, string>) {
  const dir = join(root, "containers", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    Id: id, Name: "/" + name, Config: { Labels: labels },
    HostConfig: { Privileged: false, SecurityOpt: ["seccomp=" + policy, "apparmor=" + PROFILE] },
  }));
}

test("Docker splits truncated multi-container inspect output without splitting normal calls", async () => {
  const fake = fakeDockerHost();
  const large = JSON.stringify({ ...POLICY, comment: "x".repeat(900 * 1024) });
  const refs = Array.from({ length: 10 }, (_, index) => "box-" + index);
  for (const [index, ref] of refs.entries()) {
    writeInspectedContainer(fake.root, ref, (index + 1).toString(16).padStart(64, "0"), large, { "bbbox.install": "test" });
  }
  const cli = new DockerCli(null, fake.binary);
  const inspected = await cli.list({ "bbbox.install": "test" }, signal());
  assert.deepEqual(inspected.map(({ name }) => name).sort(), refs);
  assert.ok(inspected.every(({ securityOptions }) => securityOptions?.includes("seccomp=" + large)));

  const inspectCalls = () => fake.calls().filter((args) => args[0] === "container" && args[1] === "inspect");
  assert.deepEqual(inspectCalls().map((args) => args.length - 2), [10, 5, 5]);
  assert.deepEqual((await cli.inspect(refs.slice(0, 2), signal())).map(({ name }) => name), refs.slice(0, 2));
  assert.deepEqual(inspectCalls().map((args) => args.length - 2), [10, 5, 5, 2]);
});

test("Docker retries a single large inspect with a bounded larger capture", async () => {
  const { fake, path } = setup();
  const putPolicy = (commentMiB: number) => {
    const policy = JSON.stringify({ ...POLICY, comment: "x".repeat(commentMiB * 1024 * 1024) });
    writeFileSync(path, policy);
    writeInspectedContainer(fake.root, "big", "b".repeat(64), policy, { "bbbox.sandbox-apparmor": PROFILE });
  };
  const cli = new DockerCli(null, fake.binary);
  putPolicy(9);
  const [found] = await cli.inspect(["big"], signal());
  assert.equal(found?.name, "big");
  await requireMatchingCodexSandbox(cli, found!, { seccomp: path, apparmor: PROFILE }, signal());

  putPolicy(17);
  await assert.rejects(cli.inspect(["big"], signal()), /inspecting one Docker container.*16 MiB/i);
  assert.equal(fake.calls().filter((args) => args[0] === "container" && args[1] === "inspect").length, 4);
});

test("acquire cleans up a box when Docker's escaped policy exceeds the inspect limit", async () => {
  const { fake, make, path } = setup();
  const policy = JSON.stringify({ ...POLICY, comment: "\\".repeat(4.5 * 1024 * 1024) });
  assert.ok(Buffer.byteLength(policy) < 16 * 1024 * 1024);
  writeFileSync(path, policy);

  const state = world({ backend: (storage) => make(undefined, testContext(storage, "test", { id: "fake" })) });
  const box = await state.boxes.acquire({ threadId: BOX.threadId, projectId: null, kind: "linux" });
  const failed = await state.boxes.settled(box);
  assert.equal(failed?.state, "failed");
  assert.match(failed.error ?? "", /returned more than 16 MiB.*smaller seccomp JSON.*save.*release/i);
  assert.match(errorForAgent(failed) ?? "", /returned more than 16 MiB/i);
  assert.doesNotMatch(errorForAgent(failed) ?? "", /smaller seccomp|save|release|create a new box/i);
  assert.ok(fake.calls().some((args) => args[0] === "container" && args[1] === "start"));
  assert.deepEqual(fake.containers(), []);
});

test("an existing oversized box stays listed and can only be removed with matching ownership", async () => {
  const { fake, make } = setup();
  const backend = make();
  const guest = await backend.acquire(BOX, null, hooks, signal());
  const normal = await backend.acquire({ ...BOX, boxId: "bx000000000002", name: "other-box" }, null, hooks, signal());
  const stored = fake.inspect(guest.ref);
  assert.equal("Mounts" in stored.HostConfig, false, "mountless container omits HostConfig.Mounts as Docker does");
  const policy = JSON.stringify({ ...POLICY, comment: "x".repeat(17 * 1024 * 1024) });
  writeFileSync(join(fake.root, "containers", guest.ref, "config.json"), JSON.stringify({
    ...stored, HostConfig: { ...stored.HostConfig, SecurityOpt: ["seccomp=" + policy, "apparmor=" + PROFILE] },
  }));

  const cli = new DockerCli(null, fake.binary);
  const directMissing = await cli.run(["container", "inspect", "--format", "{{json .HostConfig.Mounts}}", guest.ref], { signal: signal() });
  assert.notEqual(directMissing.exitCode, 0);
  assert.match(directMissing.stderr, /map has no entry for key "Mounts"/);
  const indexedMissing = await cli.ok(["container", "inspect", "--format", '{{json (index .HostConfig "Mounts")}}', guest.ref], { signal: signal() });
  assert.equal(indexedMissing.trim(), "null");
  const listed = await cli.list({ "bbbox.install": "test" }, signal());
  assert.deepEqual(listed.map((entry) => entry.name).sort(), [guest.ref, normal.ref].sort());
  const oversized = listed.find((entry) => entry.name === guest.ref);
  assert.equal(oversized?.status, "running");
  assert.equal(oversized?.labels["bbbox.box"], BOX.boxId);
  assert.equal(oversized?.memoryMiB, BOX.size.memoryMiB);
  assert.equal(oversized?.securityOptions, null, "inventory must not claim to have verified the policy");
  assert.ok(listed.find((entry) => entry.name === normal.ref)?.securityOptions?.includes("apparmor=" + PROFILE));
  await assert.rejects(cli.inspect([guest.ref], signal()), /returned more than 16 MiB/i);

  await backend.release({ ...guest, data: { box: "bx-other" } }, { resetting: async () => {}, timing: () => {} }, signal());
  assert.equal(fake.inspect(guest.ref).Id, stored.Id);
  await backend.release(guest, { resetting: async () => {}, timing: () => {} }, signal());
  const removed = fake.calls().filter((args) => args[0] === "container" && args[1] === "rm");
  assert.deepEqual(removed.map((args) => args.at(-1)), [stored.Id]);
  assert.deepEqual(fake.containers(), [normal.ref]);
});

test("doctor tries the configured profiles as box, offline, and requires a confirmed result", async () => {
  const { fake, make, path } = setup();
  const backend = make();
  const check = async () => {
    const report = await backend.doctor(signal());
    const found = report.checks.find((entry) => entry.id === CHECK);
    assert.ok(found);
    return found;
  };
  const result = await check();
  assert.equal(result.status, "ok");
  assert.match(result.detail, /Network-isolated Bubblewrap: .*fresh procfs/);
  assert.match(result.detail, /Shared-network Bubblewrap: .*fresh procfs/);
  const [probe, claudeProbe, sharedProbe] = fake.calls().filter((args) => args.includes("bbbox-codex-sandbox"));
  assert.ok(probe && claudeProbe && sharedProbe);
  assert.equal(probe.at(-1), "box");
  assert.equal(claudeProbe.at(-1), "claude");
  assert.equal(sharedProbe.at(-1), "shared");
  for (const runArgs of [probe, claudeProbe, sharedProbe]) {
    assert.deepEqual(runArgs.slice(0, 7), ["container", "run", "--rm", "--pull", "never", "--network", "none"]);
    assert.match(runArgs[runArgs.indexOf("--name") + 1] ?? "", /^bbbox-sandbox-probe-[0-9a-f]{12}$/);
    const labels = runArgs.flatMap((arg, i) => runArgs[i - 1] === "--label" ? [arg] : []);
    assert.deepEqual(labels, ["bbbox.backend=docker", "bbbox.install=test", "bbbox.sandbox-probe=test"]);
    assert.deepEqual(options(runArgs), [`seccomp=${path}`, `apparmor=${PROFILE}`]);
    assertUnprivileged(runArgs);
  }
  assert.deepEqual(readFileSync(join(fake.root, "bwrap-attempts"), "utf8").trim().split("\n"), [
    PROBE_WITH_PROC.join(" "), CLAUDE_PROBE, CLAUDE_WITH_PROC, SHARED_WITH_PROC,
  ]);

  for (const [host, reason] of [
    [{ sandboxMissing: true }, /Bubblewrap \(bwrap\) is missing/],
    [{ sandboxMissing: false, sandboxError: "bwrap: creating namespaces: Operation not permitted" }, /Operation not permitted/],
    [{ apparmor: false, sandboxError: null }, /AppArmor profile .* is not enforcing/],
    [{ apparmor: true, sandboxNoSeccomp: true }, /Seccomp filter mode is not active/],
    [{ sandboxNoSeccomp: false, sandboxDropsOutput: true }, /ended without confirming/],
  ] as const) {
    fake.set(host);
    const failed = await check();
    assert.equal(failed.status, "fail");
    assert.match(failed.detail, reason);
    assert.match(failed.fix ?? "", /where the Docker CLI runs.*on the Docker host/);
  }

  writeFileSync(path, "not JSON");
  const badJson = await check();
  assert.match(badJson.detail, /compacting json for seccomp profile.*failed/);
  assert.doesNotMatch(badJson.detail, /Run 'docker .*--help'/);
});

test("timed-out doctor probes remove their labelled container by name directly and isolate optional trials", async () => {
  const { fake, fields } = setup();
  let hangMode: "box" | "claude" | "shared" | null = null;
  const timedOutNames: string[] = [];

  class ProbeTimeoutCli extends DockerCli {
    override async run(args: readonly string[], options: RunOptions = {}): Promise<DockerResult> {
      const mode = args.at(-1);
      const nameAt = args.indexOf("--name");
      const name = nameAt >= 0 ? args[nameAt + 1] : null;
      if (args.includes("bbbox-codex-sandbox") && name && mode === hangMode) {
        const controller = new AbortController();
        const combined = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
        const watcher = setInterval(() => {
          if (fake.containers().includes(name)) {
            clearInterval(watcher);
            timedOutNames.push(name);
            controller.abort();
          }
        }, 5);
        try {
          return await super.run(args, { ...options, signal: combined });
        } catch (error) {
          if (controller.signal.aborted && !options.signal?.aborted) {
            return { exitCode: null, stdout: "", stdoutTruncated: false, stderr: "", timedOut: true };
          }
          throw error;
        } finally {
          clearInterval(watcher);
        }
      }
      return super.run(args, options);
    }
  }

  const backend = new DockerBackend(dockerConfig(fields), testContext(), {
    cliReachingAHostAnotherBackendMade: new ProbeTimeoutCli(null, fake.binary),
    readyTimeoutMs: 2_000,
  });

  hangMode = "claude";
  fake.set({ sandboxHangMode: "claude" });
  const claudeTimedOut = (await backend.doctor(signal())).checks.find((entry) => entry.id === CHECK);
  assert.equal(claudeTimedOut?.status, "ok");
  assert.match(claudeTimedOut.detail, /Network-isolated Bubblewrap: Ran with fresh procfs\./);
  assert.match(claudeTimedOut.detail, /Claude Code: The Bubblewrap check did not finish in time\./);
  assert.match(claudeTimedOut.detail, /Shared-network Bubblewrap: Ran with fresh procfs\./);
  assert.deepEqual(fake.containers(), []);
  assert.equal(timedOutNames.length, 1);
  assert.ok(fake.calls().some((args) => args[0] === "container" && args[1] === "rm" && args[2] === "--force" && args[3] === timedOutNames[0]));
  assert.ok(!fake.calls().some((args) => args[0] === "container" && args[1] === "inspect" && args.includes(timedOutNames[0]!)));

  hangMode = "shared";
  fake.set({ sandboxHangMode: "shared" });
  const sharedTimedOut = (await backend.doctor(signal())).checks.find((entry) => entry.id === CHECK);
  assert.equal(sharedTimedOut?.status, "ok");
  assert.match(sharedTimedOut.detail, /Shared-network Bubblewrap: Unavailable\. The Bubblewrap check did not finish in time\./);
  assert.deepEqual(fake.containers(), []);
  assert.equal(timedOutNames.length, 2);
  assert.ok(fake.calls().some((args) => args[0] === "container" && args[1] === "rm" && args[2] === "--force" && args[3] === timedOutNames[1]));
  assert.ok(!fake.calls().some((args) => args[0] === "container" && args[1] === "inspect" && args.includes(timedOutNames[1]!)));

  hangMode = "box";
  fake.set({ sandboxHangMode: "box" });
  const requiredTimedOut = (await backend.doctor(signal())).checks.find((entry) => entry.id === CHECK);
  assert.equal(requiredTimedOut?.status, "fail");
  assert.match(requiredTimedOut.detail, /The Bubblewrap check did not finish within doctor's time limit\./);
  assert.match(requiredTimedOut.fix ?? "", /Docker connection is slow or Bubblewrap hangs.*setup\/docker\/README\.md/);
  assert.deepEqual(fake.containers(), []);
  assert.equal(timedOutNames.length, 3);
  assert.ok(fake.calls().some((args) => args[0] === "container" && args[1] === "rm" && args[2] === "--force" && args[3] === timedOutNames[2]));
  assert.ok(!fake.calls().some((args) => args[0] === "container" && args[1] === "inspect" && args.includes(timedOutNames[2]!)));
});

interface RecordedProbe {
  readonly mode: string;
  readonly image: string;
  readonly timeoutMs: number | undefined;
}

const TEST_PROCESS_GUARD_MS = 30_000;

function createTestClock(initialMs = 1_000_000) {
  let currentMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, { readonly at: number; readonly fn: () => void }>();

  const fireDue = () => {
    while (true) {
      let earliest: [number, { readonly at: number; readonly fn: () => void }] | null = null;
      for (const entry of timers.entries()) {
        if (entry[1].at <= currentMs && (!earliest || entry[1].at < earliest[1].at)) earliest = entry;
      }
      if (!earliest) break;
      timers.delete(earliest[0]);
      earliest[1].fn();
    }
  };

  return {
    now: () => currentMs,
    schedule: (fn: () => void, delayMs: number) => {
      const id = nextId++;
      const at = currentMs + Math.max(0, delayMs);
      timers.set(id, { at, fn });
      if (delayMs <= 0) queueMicrotask(fireDue);
      return () => { timers.delete(id); };
    },
    advance: (ms: number) => {
      currentMs += Math.max(0, ms);
      fireDue();
    },
    advanceTo: (targetMs: number) => {
      if (targetMs > currentMs) currentMs = targetMs;
      fireDue();
    },
  };
}

function controlledDoctorCli(
  fake: ReturnType<typeof fakeDockerHost>,
  options: {
    readonly advance: (ms: number) => void;
    readonly stepMs?: (args: readonly string[]) => number;
    readonly hangMode?: "box" | "claude" | "shared";
    readonly hangImage?: string;
    readonly failPolicyImage?: string;
    readonly onHang?: (info: { readonly name: string; readonly id: string; readonly sliceMs: number }) => "timeout" | "outer-abort";
    readonly onProbeRmStart?: (name: string) => Promise<void> | void;
    readonly onProbeRm?: () => void;
  },
) {
  const probes: RecordedProbe[] = [];
  const timedOutIds: string[] = [];
  const timedOutNames: string[] = [];

  class ControlledDoctorCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const removedProbe = args[0] === "container" && args[1] === "rm"
        ? args.find((arg) => arg.startsWith("bbbox-sandbox-probe-"))
        : undefined;
      if (removedProbe && options.onProbeRmStart) {
        await options.onProbeRmStart(removedProbe);
      }

      const processGuardOptions: RunOptions = {
        ...runOptions,
        timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS),
      };

      if (args.includes("bbbox-codex-sandbox")) {
        const mode = args.at(-1) ?? "";
        const image = args[args.indexOf("-c") - 1] ?? "";
        probes.push({ mode, image, timeoutMs: runOptions.timeoutMs });
        if (options.failPolicyImage && image === options.failPolicyImage) {
          fake.set({ sandboxMissing: true });
          try {
            const failed = await super.run(args, processGuardOptions);
            options.advance(options.stepMs ? options.stepMs(args) : 50);
            return failed;
          } finally {
            fake.set({ sandboxMissing: false });
          }
        }
        const nameAt = args.indexOf("--name");
        const name = nameAt >= 0 ? args[nameAt + 1] : null;
        const shouldHang = Boolean(name && mode === options.hangMode && (!options.hangImage || image === options.hangImage));
        if (shouldHang && name) {
          fake.set({ sandboxHangMode: options.hangMode });
          const controller = new AbortController();
          const combined = processGuardOptions.signal
            ? AbortSignal.any([processGuardOptions.signal, controller.signal])
            : controller.signal;
          const watcher = setInterval(() => {
            if (fake.containers().includes(name)) {
              clearInterval(watcher);
              const id = fake.inspect(name).Id;
              timedOutIds.push(id);
              timedOutNames.push(name);
              const sliceMs = runOptions.timeoutMs ?? 0;
              const outcome = options.onHang ? options.onHang({ name, id, sliceMs }) : "timeout";
              if (outcome === "timeout") {
                options.advance(sliceMs);
                controller.abort();
              }
            }
          }, 5);
          try {
            return await super.run(args, { ...processGuardOptions, signal: combined });
          } catch (error) {
            if (controller.signal.aborted && !processGuardOptions.signal?.aborted) {
              return { exitCode: null, stdout: "", stdoutTruncated: false, stderr: "", timedOut: true };
            }
            throw error;
          } finally {
            clearInterval(watcher);
            if (options.hangImage) fake.set({ sandboxHangMode: null });
          }
        }
      }

      const result = await super.run(args, processGuardOptions);
      if (args[0] === "container" && args[1] === "rm") options.onProbeRm?.();
      const elapsed = options.stepMs ? options.stepMs(args) : 50;
      if (args.includes("bbbox-codex-sandbox") && runOptions.timeoutMs !== undefined && elapsed > runOptions.timeoutMs) {
        assert.fail(`simulated probe succeeded after ${elapsed} ms with only ${runOptions.timeoutMs} ms slice`);
      }
      options.advance(elapsed);
      return result;
    }
  }

  return { cli: new ControlledDoctorCli(null, fake.binary), probes, timedOutIds, timedOutNames };
}

test("boundedDoctor returns all required results for three default images when optional Claude trials stall", async () => {
  const { fake, path } = setup({ sandboxHangMode: "claude" });
  const clock = createTestClock();
  const { cli, probes, timedOutNames } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    hangMode: "claude",
  });
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.deepEqual(probes.slice(0, 3).map((entry) => entry.mode), ["box", "box", "box"]);
  assert.ok(probes.slice(3).every((entry) => entry.mode === "claude" || entry.mode === "shared"));
  assert.equal(probes[3]?.timeoutMs, 3_000);
  assert.ok((probes.at(-1)?.timeoutMs ?? 0) < 3_000);
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "ok");
  for (const image of ["bbbox/linux:1", "bbbox/linux-desktop:1", "bbbox/linux-desktop-wayland:1"]) {
    assert.match(check.detail, new RegExp(`${image.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: Network-isolated Bubblewrap: Ran with fresh procfs\\. Claude Code: The Bubblewrap check did not finish in time\\. Shared-network Bubblewrap: Ran with fresh procfs\\.`));
  }
  assert.ok(report.checks.some((entry) => entry.id === "docker.snapshots" && entry.status !== "warn"));
  assert.ok(report.checks.some((entry) => entry.id === "docker.snapshot-leftovers" && entry.status === "ok"));
  assert.deepEqual(fake.containers(), []);
  assert.equal(timedOutNames.length, 3);
  for (const name of timedOutNames) {
    assert.ok(fake.calls().some((args) => args[0] === "container" && args[1] === "rm" && args[2] === "--force" && args[3] === name));
  }
});

test("boundedDoctor preserves completed required results on a slow Docker connection and skips optional trials", async () => {
  const { fake, path } = setup();
  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  const { cli, probes } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "network" && args[1] === "inspect") {
        clock.advanceTo(deadline - 11_700);
        return 0;
      }
      if (args.includes("bbbox-codex-sandbox")) return 2_200;
      return 50;
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.deepEqual(probes.map((entry) => entry.mode), ["box", "box", "box"]);
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "ok");
  for (const image of ["bbbox/linux:1", "bbbox/linux-desktop:1", "bbbox/linux-desktop-wayland:1"]) {
    assert.match(check.detail, new RegExp(`${image.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: Network-isolated Bubblewrap: Ran with fresh procfs\\. Claude Code: skipped after the optional checks reached their time limit\\. Shared-network Bubblewrap: Skipped after the optional checks reached their time limit\\.`));
  }
  assert.ok(report.checks.some((entry) => entry.id === "docker.snapshots" && entry.status !== "warn"));
  assert.ok(report.checks.some((entry) => entry.id === "docker.snapshot-leftovers" && entry.status === "ok"));
  assert.deepEqual(fake.containers(), []);
});

test("required doctor probes use the remaining outer deadline instead of a fixed 10 s slice", async () => {
  const { fake, path } = setup();
  const clock = createTestClock();
  const { cli, probes } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => (args.includes("bbbox-codex-sandbox") && args.at(-1) === "box" ? 5_000 : 50),
  });
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  const required = probes.filter((entry) => entry.mode === "box");
  assert.equal(required.length, 3);
  for (const entry of required) {
    assert.ok((entry.timeoutMs ?? 0) > 7_000, `expected > 7 s fair share, got ${entry.timeoutMs}`);
  }
  assert.ok((required[1]?.timeoutMs ?? 0) > (required[0]?.timeoutMs ?? 0));
  assert.ok((required[2]?.timeoutMs ?? 0) > (required[1]?.timeoutMs ?? 0));
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "ok");
  for (const image of ["bbbox/linux:1", "bbbox/linux-desktop:1", "bbbox/linux-desktop-wayland:1"]) {
    assert.match(check.detail, new RegExp(`${image.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: Network-isolated Bubblewrap: Ran with fresh procfs\\.`));
  }
  assert.deepEqual(fake.containers(), []);
});

test("boundedDoctor preserves completed required results when timed-out optional probe cleanup outruns the deadline", async () => {
  const { fake, path } = setup({ sandboxHangMode: "claude" });
  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  let releaseCleanup!: () => void;
  const cleanupGate = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  let finishRemoval!: () => void;
  const removalDone = new Promise<void>((resolve) => {
    finishRemoval = resolve;
  });
  let probeName: string | null = null;

  const { cli, probes } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    hangMode: "claude",
    onProbeRmStart: async (name) => {
      probeName = name;
      clock.advanceTo(deadline - 1_020);
      queueMicrotask(() => clock.advance(750));
      await cleanupGate;
    },
    onProbeRm: () => finishRemoval(),
  });

  const backend = new DockerBackend(
    dockerConfig({ privileged: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  try {
    const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
    assert.equal(report.ok, true, JSON.stringify(report.checks));
    assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than/);
    assert.deepEqual(probes.map((entry) => entry.mode), ["box", "box", "box", "claude"]);
    const check = report.checks.find((entry) => entry.id === CHECK);
    assert.equal(check?.status, "ok");
    for (const image of ["bbbox/linux:1", "bbbox/linux-desktop:1", "bbbox/linux-desktop-wayland:1"]) {
      assert.match(check.detail, new RegExp(`${image.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: Network-isolated Bubblewrap: Ran with fresh procfs\\.`));
    }
    assert.match(check.detail, /Claude Code: The Bubblewrap check did not finish in time\./);
    assert.match(check.detail, /Shared-network Bubblewrap: Skipped after the optional checks reached their time limit\./);
    assert.ok(report.checks.some((entry) => entry.id === "docker.snapshots" && entry.status !== "warn"));
    assert.ok(report.checks.some((entry) => entry.id === "docker.snapshot-leftovers" && entry.status === "ok"));
    assert.ok(probeName && fake.containers().includes(probeName));
  } finally {
    releaseCleanup();
  }
  await removalDone;
  assert.deepEqual(fake.containers(), []);
  assert.ok(probeName && fake.calls().some((args) => args[0] === "container" && args[1] === "rm" && args[2] === "--force" && args[3] === probeName));
});

for (const imageSet of [
  { name: "one image", extra: BACKEND_FIELDS, expected: ["bbbox/linux:1"] },
  { name: "three images", extra: { privileged: false }, expected: ["bbbox/linux:1", "bbbox/linux-desktop:1", "bbbox/linux-desktop-wayland:1"] },
] as const) {
  test(`boundedDoctor keeps all checks and reports Nested Bubblewrap timeout when a required probe hangs (${imageSet.name})`, async () => {
    const { fake, path } = setup({ sandboxHangMode: "box" });
    const clock = createTestClock();
    const { cli, probes, timedOutNames } = controlledDoctorCli(fake, {
      advance: (ms) => clock.advance(ms),
      hangMode: "box",
    });
    const backend = new DockerBackend(
      dockerConfig({ ...imageSet.extra, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
      testContext(),
      { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
    );
    const outer = new AbortController();
    const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
    assert.equal(report.ok, false);
    assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
    assert.ok(probes.every((entry) => entry.mode === "box"));
    const check = report.checks.find((entry) => entry.id === CHECK);
    assert.equal(check?.status, "fail");
    for (const image of imageSet.expected) {
      assert.match(check.detail, new RegExp(`${image.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: The Bubblewrap check did not finish within doctor's time limit\\.`));
    }
    assert.match(check.fix ?? "", /Docker connection is slow or Bubblewrap hangs.*setup\/docker\/README\.md/);
    assert.ok(report.checks.some((entry) => entry.id === "docker.cli" && entry.status === "ok"));
    assert.ok(report.checks.some((entry) => entry.id === "docker.daemon" && entry.status === "ok"));
    assert.ok(report.checks.some((entry) => entry.id === "docker.snapshots" && entry.status !== "warn"));
    assert.ok(report.checks.some((entry) => entry.id === "docker.snapshot-leftovers" && entry.status === "ok"));
    assert.deepEqual(fake.containers(), []);
    assert.equal(timedOutNames.length, imageSet.expected.length);
    for (const name of timedOutNames) {
      assert.ok(fake.calls().some((args) => args[0] === "container" && args[1] === "rm" && args[2] === "--force" && args[3] === name));
    }
  });
}

test("when the first image hangs on the required check, later healthy images are still probed and reported", async () => {
  const { fake, path } = setup();
  const clock = createTestClock();
  const { cli, probes, timedOutNames } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    hangMode: "box",
    hangImage: "bbbox/linux:1",
  });
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.equal(report.ok, false);
  assert.deepEqual(
    probes.map((entry) => `${entry.mode}:${entry.image}`),
    ["box:bbbox/linux:1", "box:bbbox/linux-desktop:1", "box:bbbox/linux-desktop-wayland:1"],
  );
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "fail");
  assert.match(check.detail, /bbbox\/linux:1: The Bubblewrap check did not finish within doctor's time limit\./);
  assert.match(check.detail, /bbbox\/linux-desktop:1: Network-isolated Bubblewrap: Ran with fresh procfs\./);
  assert.match(check.detail, /bbbox\/linux-desktop-wayland:1: Network-isolated Bubblewrap: Ran with fresh procfs\./);
  assert.match(check.fix ?? "", /Docker connection is slow or Bubblewrap hangs.*setup\/docker\/README\.md/);
  assert.deepEqual(fake.containers(), []);
  assert.equal(timedOutNames.length, 1);
  assert.ok(fake.calls().some((args) => args[0] === "container" && args[1] === "rm" && args[2] === "--force" && args[3] === timedOutNames[0]));
});

test("an image that gets no required probe time before doctor's time limit reports that it did not run", async () => {
  const { fake, path } = setup();
  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  const { cli, probes, timedOutNames } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    hangMode: "box",
    hangImage: "bbbox/linux:1",
    stepMs: (args) => {
      if (args[0] === "network" && args[1] === "inspect") {
        clock.advanceTo(deadline - 7_000);
        return 0;
      }
      if (args[0] === "container" && args[1] === "rm") return 1_500;
      return 50;
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.equal(report.ok, false);
  assert.deepEqual(probes.map((entry) => `${entry.mode}:${entry.image}`), ["box:bbbox/linux:1"]);
  assert.equal(timedOutNames.length, 1);
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "fail");
  assert.match(check.detail, /bbbox\/linux:1: The Bubblewrap check did not finish within doctor's time limit\./);
  assert.match(check.detail, /bbbox\/linux-desktop:1: The Bubblewrap check did not run before doctor's time limit\./);
  assert.match(check.detail, /bbbox\/linux-desktop-wayland:1: The Bubblewrap check did not run before doctor's time limit\./);
  assert.match(check.fix ?? "", /Docker connection is slow or Bubblewrap hangs.*setup\/docker\/README\.md/);
  assert.deepEqual(fake.containers(), []);
});

function slowHostRoundTripMs(callMs: number): (args: readonly string[]) => number {
  return (args) => {
    if (args[0] === "--version") return 50;
    if (args[0] === "container" && args[1] === "ls") return 0;
    if (args[0] === "image" && args[1] === "ls") return 0;
    if (args[0] === "container" && args[1] === "run" && args.at(-1) === "df -Pk /") return 0;
    return callMs;
  };
}

test("boundedDoctor scales the required probe reserve from measured Docker latency so snapshots finish on a slow host", async () => {
  const { fake, path } = setup({ sandboxHangMode: "box" });
  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  const roundTripMs = slowHostRoundTripMs(1_250);
  const { cli, timedOutIds } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "container" && args[1] === "ls" && clock.now() > 1_015_000) return 1_250;
      if (args[0] === "image" && args[1] === "ls" && clock.now() > 1_015_000) return 1_250;
      return roundTripMs(args);
    },
    hangMode: "box",
  });
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.ok(clock.now() < deadline, `expected doctor to finish before ${deadline}, finished at ${clock.now()}`);
  assert.equal(report.ok, false);
  assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
  const sandbox = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(sandbox?.status, "fail");
  assert.match(sandbox.detail, /did not finish within doctor's time limit/);
  assert.ok(report.checks.some((entry) => entry.id === "docker.snapshots" && entry.status === "skipped" && /Make a box/.test(entry.detail)));
  assert.ok(report.checks.some((entry) => entry.id === "docker.snapshot-leftovers" && entry.status === "ok"));
  assert.ok(report.checks.some((entry) => entry.id === "docker.kept-snapshots" && entry.status === "ok"));
  assert.ok(report.checks.some((entry) => entry.id === "docker.snapshot-layers" && entry.status === "ok"));
  assert.deepEqual(fake.containers(), []);
  assert.ok(timedOutIds.length >= 1);
});

test("boundedDoctor marks later checks skipped with a reason before the outer timer fires on a very slow host", async () => {
  const { fake, path } = setup({ gpus: ["nvidia.com/gpu=GPU-11111111-1111-1111-1111-111111111111"] });
  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  const roundTripMs = slowHostRoundTripMs(1_250);
  const { cli } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args.includes("bbbox-codex-sandbox")) {
        clock.advanceTo(deadline - 2_500);
        return 0;
      }
      return roundTripMs(args);
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, gpus: true, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.ok(clock.now() < deadline, `expected doctor to return before ${deadline}, returned at ${clock.now()}`);
  assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
  for (const id of ["docker.snapshots", "docker.snapshot-leftovers", "docker.kept-snapshots", "docker.snapshot-layers"] as const) {
    const check = report.checks.find((entry) => entry.id === id);
    assert.equal(check?.status, "skipped", JSON.stringify(report.checks));
    assert.match(check.detail, /time limit/i);
  }
  const gpus = report.checks.find((entry) => entry.id === "docker.gpus");
  assert.equal(gpus?.status, "skipped");
  assert.match(gpus.detail, /time limit/i);
});

test("boundedDoctor accounts for snapshot space calls when a box exists on a slow GPU host", async () => {
  const cardId = "11111111-1111-1111-1111-111111111111";
  const gpuDevice = `nvidia.com/gpu=GPU-${cardId}`;
  const { fake, fields, path } = setup({
    gpus: [gpuDevice],
    cards: [{ index: 0, uuid: cardId, name: "RTX", totalMiB: 24576, freeMiB: 20000, device: gpuDevice }],
  });
  await new DockerBackend(dockerConfig(fields), testContext(), { binary: fake.binary, readyTimeoutMs: 2_000 })
    .acquire(BOX, null, hooks, signal());

  const clock = createTestClock();
  const start = clock.now();
  const deadline = start + 30_000;
  let passedNetworkInspect = false;
  const { cli, probes, timedOutIds } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    hangMode: "box",
    hangImage: "bbbox/linux:1",
    stepMs: (args) => {
      if (args[0] === "image" && args[1] === "inspect" && !passedNetworkInspect) return 1_250;
      if (args[0] === "network" && args[1] === "inspect") {
        passedNetworkInspect = true;
        clock.advanceTo(start + 12_000 - 1_250);
        return 1_250;
      }
      if (passedNetworkInspect) return 1_250;
      return 50;
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, gpus: true, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.ok(clock.now() < deadline, `expected doctor to finish before ${deadline}, finished at ${clock.now()}`);
  assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
  assert.deepEqual(probes.map((entry) => `${entry.mode}:${entry.image}`), ["box:bbbox/linux:1"]);
  assert.equal(timedOutIds.length, 1);
  const sandbox = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(sandbox?.status, "fail");
  assert.match(sandbox.detail, /did not finish within doctor's time limit/);
  assert.equal(report.checks.find((entry) => entry.id === "docker.gpus")?.status, "ok");
  const snapshots = report.checks.find((entry) => entry.id === "docker.snapshots");
  assert.ok(snapshots && snapshots.status === "skipped" && /time limit/i.test(snapshots.detail), JSON.stringify(snapshots));
  assert.deepEqual(fake.containers(), [`bbbox-${BOX.boxId}`]);
});

test("boundedDoctor lets a healthy required probe, GPU check and snapshot checks all finish on a slow one-box host", async () => {
  const cardId = "11111111-1111-1111-1111-111111111111";
  const gpuDevice = `nvidia.com/gpu=GPU-${cardId}`;
  const { fake, fields, path } = setup({
    gpus: [gpuDevice],
    cards: [{ index: 0, uuid: cardId, name: "RTX", totalMiB: 24576, freeMiB: 20000, device: gpuDevice }],
  });
  await new DockerBackend(dockerConfig(fields), testContext(), { binary: fake.binary, readyTimeoutMs: 2_000 })
    .acquire(BOX, null, hooks, signal());

  const clock = createTestClock();
  const start = clock.now();
  const deadline = start + 30_000;
  let passedNetworkInspect = false;
  const { cli, probes } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "image" && args[1] === "inspect" && !passedNetworkInspect) return 1_250;
      if (args[0] === "network" && args[1] === "inspect") {
        passedNetworkInspect = true;
        clock.advanceTo(start + 12_000 - 1_250);
        return 1_250;
      }
      if (passedNetworkInspect) return 1_250;
      return 50;
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, gpus: true, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.ok(clock.now() < deadline, `expected doctor to finish before ${deadline}, finished at ${clock.now()}`);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.deepEqual(probes.map((entry) => `${entry.mode}:${entry.image}`), ["box:bbbox/linux:1"]);
  assert.equal(report.checks.find((entry) => entry.id === CHECK)?.status, "ok");
  assert.equal(report.checks.find((entry) => entry.id === "docker.gpus")?.status, "ok");
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshots")?.status, "ok");
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshot-leftovers")?.status, "ok");
  assert.equal(report.checks.find((entry) => entry.id === "docker.kept-snapshots")?.status, "ok");
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshot-layers")?.status, "ok");
});

test("snapshot volume removal that crosses doctor's deadline stays bounded inside boundedDoctor's grace period", async () => {
  const cardId = "11111111-1111-1111-1111-111111111111";
  const gpuDevice = `nvidia.com/gpu=GPU-${cardId}`;
  const { fake, fields, path } = setup({
    gpus: [gpuDevice],
    cards: [{ index: 0, uuid: cardId, name: "RTX", totalMiB: 24576, freeMiB: 20000, device: gpuDevice }],
  });
  await new DockerBackend(dockerConfig(fields), testContext(), { binary: fake.binary, readyTimeoutMs: 2_000 })
    .acquire(BOX, null, hooks, signal());

  const clock = createTestClock();
  const start = clock.now();
  const deadline = start + 30_000;
  let passedNetworkInspect = false;
  let releaseVolumeRm!: () => void;
  const volumeRmGate = new Promise<void>((resolve) => {
    releaseVolumeRm = resolve;
  });
  let finishVolumeRm!: () => void;
  const volumeRmDone = new Promise<void>((resolve) => {
    finishVolumeRm = resolve;
  });
  let volumeRmStartedAt: number | null = null;
  let doctorSettled = false;

  class SlowVolumeRmCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const guarded = { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) };
      if (args[0] === "volume" && args[1] === "rm") {
        volumeRmStartedAt = clock.now();
        queueMicrotask(() => {
          clock.advanceTo(deadline);
          queueMicrotask(() => {
            clock.advance(750);
            setImmediate(() => {
              if (!doctorSettled) clock.advance(300);
            });
          });
        });
        await volumeRmGate;
        const removed = await super.run(args, guarded);
        clock.advance(500);
        finishVolumeRm();
        return removed;
      }
      const result = await super.run(args, guarded);
      if (args[0] === "image" && args[1] === "inspect" && !passedNetworkInspect) {
        clock.advance(1_250);
      } else if (args[0] === "network" && args[1] === "inspect") {
        passedNetworkInspect = true;
        clock.advanceTo(start + 12_000 - 1_250);
        clock.advance(1_250);
      } else if (args.at(-1) === "df -Pk /space") {
        clock.advanceTo(deadline - 100);
      } else if (passedNetworkInspect) {
        clock.advance(1_250);
      } else {
        clock.advance(50);
      }
      return result;
    }
  }

  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, gpus: true, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new SlowVolumeRmCli(null, fake.binary), readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  try {
    const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
    doctorSettled = true;
    assert.equal(volumeRmStartedAt, deadline - 100);
    assert.ok(clock.now() < deadline + 1_000, `expected return before grace expires at ${deadline + 1_000}, got ${clock.now()}`);
    assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
    assert.equal(report.checks.find((entry) => entry.id === CHECK)?.status, "ok");
    assert.equal(report.checks.find((entry) => entry.id === "docker.snapshots")?.status, "ok");
  } finally {
    releaseVolumeRm();
  }
  await volumeRmDone;

  class FailingVolumeRmCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      if (args[0] === "volume" && args[1] === "rm") {
        return { exitCode: 1, stdout: "", stdoutTruncated: false, stderr: "volume rm failed on host", timedOut: false };
      }
      return super.run(args, runOptions);
    }
  }
  const failingBackend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new FailingVolumeRmCli(null, fake.binary), readyTimeoutMs: 2_000 },
  );
  const failedRemoval = await failingBackend.doctor(signal());
  const snapshotsCheck = failedRemoval.checks.find((entry) => entry.id === "docker.snapshots");
  assert.equal(snapshotsCheck?.status, "warn");
  assert.match(snapshotsCheck.detail, /volume rm failed on host/);
});

test("kept snapshot budget and local timeout handling preserve already measured disk warnings", async () => {
  const { fake, fields, path } = setup();
  fake.withIdentityReset("bbbox/linux:1");
  const state = world({
    backend: (kv) => new DockerBackend(dockerConfig(fields), testContext(kv, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }),
  });
  const box = await readyBox(state);
  const taken = (await state.snapshots.take(COMMAND, box, standing(box), { name: "saved" })).snapshot!;
  await state.snapshots.keep(COMMAND, standing(box), taken.id, { days: 7 });
  fake.set({ snapshotUsedKiB: 900_000 });

  const clock = createTestClock();
  const start = clock.now();
  const deadline = start + 30_000;
  let passedNetworkInspect = false;
  let sawKeptHistoryCall = false;
  const { cli } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "image" && args[1] === "history") sawKeptHistoryCall = true;
      if (args[0] === "image" && args[1] === "inspect" && !passedNetworkInspect) return 1_000;
      if (args[0] === "network" && args[1] === "inspect") {
        passedNetworkInspect = true;
        clock.advanceTo(start + 11_750 - 1_000);
        return 1_000;
      }
      if (passedNetworkInspect) return 1_000;
      return 50;
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(new MemoryStorage(), "test", { id: "fake" }),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.ok(clock.now() < deadline, `expected doctor to finish before ${deadline}, finished at ${clock.now()}`);
  assert.equal(sawKeptHistoryCall, false, "kept snapshot check should be skipped before starting when < 5.5 s remain");
  const snapshots = report.checks.find((entry) => entry.id === "docker.snapshots");
  assert.equal(snapshots?.status, "warn", JSON.stringify(report.checks));
  assert.match(snapshots.detail, /90\.0% full/);
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshot-leftovers")?.status, "ok");
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshot-layers")?.status, "ok");
  const kept = report.checks.find((entry) => entry.id === "docker.kept-snapshots");
  assert.equal(kept?.status, "skipped");
  assert.match(kept.detail, /time limit/i);

  const inflightClock = createTestClock();
  const inflightDeadline = inflightClock.now() + 30_000;
  let abortedInRetained = false;
  class AbortedKeptCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      if (args[0] === "container" && args[1] === "ls" && args.some((arg) => arg.startsWith("ancestor="))) {
        abortedInRetained = true;
        inflightClock.advanceTo(inflightDeadline);
        runOptions.signal?.throwIfAborted();
      }
      const result = await super.run(args, { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) });
      inflightClock.advance(50);
      return result;
    }
  }
  const inflightBackend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(new MemoryStorage(), "test", { id: "fake" }),
    { cliReachingAHostAnotherBackendMade: new AbortedKeptCli(null, fake.binary), readyTimeoutMs: 2_000, now: inflightClock.now, schedule: inflightClock.schedule },
  );
  const inflightReport = await boundedDoctor((bounded, deadlineMs) => inflightBackend.doctor(bounded, deadlineMs), 30_000, undefined, inflightClock);
  assert.equal(abortedInRetained, true);
  assert.equal(inflightReport.checks.find((entry) => entry.id === "docker.snapshots")?.status, "warn");
  assert.match(inflightReport.checks.find((entry) => entry.id === "docker.snapshots")?.detail ?? "", /90\.0% full/);
  assert.equal(inflightReport.checks.find((entry) => entry.id === "docker.snapshot-leftovers")?.status, "ok");
  assert.equal(inflightReport.checks.find((entry) => entry.id === "docker.snapshot-layers")?.status, "ok");
  assert.equal(inflightReport.checks.find((entry) => entry.id === "docker.kept-snapshots")?.status, "skipped");
});

test("snapshot doctor skips the space probe volume before creating it when remaining time drops mid-check", async () => {
  const { fake, fields, path } = setup();
  await new DockerBackend(dockerConfig(fields), testContext(), { binary: fake.binary, readyTimeoutMs: 2_000 })
    .acquire(BOX, null, hooks, signal());

  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  let inSnapshots = false;
  const { cli } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "volume" && args[1] === "ls") {
        inSnapshots = true;
        clock.advanceTo(deadline - 5_000);
        return 0;
      }
      if (args[0] === "image" && args[1] === "inspect") return 1_250;
      if (args[0] === "network" && args[1] === "inspect") return 1_250;
      return inSnapshots ? 1_250 : 50;
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.ok(clock.now() < deadline, `expected doctor to finish before ${deadline}, finished at ${clock.now()}`);
  assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
  assert.ok(!fake.calls().some((args) => args[0] === "volume" && args[1] === "create"));
  const snapshots = report.checks.find((entry) => entry.id === "docker.snapshots");
  assert.equal(snapshots?.status, "skipped");
  assert.match(snapshots.detail, /time limit/i);
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshot-leftovers")?.status, "ok");
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshot-layers")?.status, "ok");
});

test("an in-flight GPU probe aborted at doctor's deadline reports docker.gpus skipped instead of failing", async () => {
  const cardId = "11111111-1111-1111-1111-111111111111";
  const { fake } = setup({
    allGpus: true,
    kernelVersion: "6.6.87.2-microsoft-standard-WSL2",
    cards: [{ index: 0, uuid: cardId, name: "RTX", totalMiB: 24576, freeMiB: 20000, device: "nvidia.com/gpu=all" }],
  });
  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  let abortedGpuProbe = false;

  class AbortedGpuProbeCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const isGpuProbe = args[0] === "container" && args[1] === "run" && args.includes("nvidia.com/gpu=all");
      if (isGpuProbe && !abortedGpuProbe) {
        abortedGpuProbe = true;
        clock.advanceTo(deadline);
        runOptions.signal?.throwIfAborted();
      }
      const result = await super.run(args, { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) });
      if (args[0] === "network" && args[1] === "inspect" && !abortedGpuProbe) {
        clock.advance(100);
        clock.advanceTo(deadline - 1_000);
      } else {
        clock.advance(100);
      }
      return result;
    }
  }

  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, gpus: true }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new AbortedGpuProbeCli(null, fake.binary), readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.equal(abortedGpuProbe, true);
  assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
  const gpus = report.checks.find((entry) => entry.id === "docker.gpus");
  assert.equal(gpus?.status, "skipped", JSON.stringify(gpus));
  assert.match(gpus.detail, /time limit/i);
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshots")?.status, "skipped");

  const healthy = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.equal(healthy.checks.find((entry) => entry.id === "docker.gpus")?.status, "ok", JSON.stringify(healthy.checks));
});

test("doctor's GPU timeout does not fail a concurrent box acquire sharing the card reading", async () => {
  const cardId = "11111111-1111-1111-1111-111111111111";
  const gpuDevice = `nvidia.com/gpu=GPU-${cardId}`;
  const { fake } = setup({
    gpus: [gpuDevice],
    cards: [{ index: 0, uuid: cardId, name: "RTX", totalMiB: 24576, freeMiB: 20000, device: gpuDevice }],
  });
  const clock = createTestClock();
  const start = clock.now();
  const deadline = start + 30_000;
  let markGpuProbeStarted!: () => void;
  const gpuProbeStarted = new Promise<void>((resolve) => {
    markGpuProbeStarted = resolve;
  });
  let releaseGpuProbe!: () => void;
  const gpuProbeGate = new Promise<void>((resolve) => {
    releaseGpuProbe = resolve;
  });
  let infoDoneCount = 0;
  let containerLsDoneCount = 0;
  let markAcquireStateDone!: () => void;
  const acquireStateDone = new Promise<void>((resolve) => {
    markAcquireStateDone = resolve;
  });
  let gpuProbeAborted = false;

  class SharedGpuProbeCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const guarded = { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) };
      const isGpuProbe = args[0] === "container" && args[1] === "run" && args.includes("--device") && args.some((arg) => arg.includes("nvidia-smi"));
      if (isGpuProbe) {
        markGpuProbeStarted();
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            gpuProbeAborted = true;
            reject(runOptions.signal?.reason);
          };
          if (runOptions.signal?.aborted) {
            onAbort();
            return;
          }
          runOptions.signal?.addEventListener("abort", onAbort, { once: true });
          gpuProbeGate.then(() => {
            runOptions.signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      }
      const result = await super.run(args, guarded);
      if (args[0] === "info") infoDoneCount++;
      if (args[0] === "container" && args[1] === "ls") containerLsDoneCount++;
      if (infoDoneCount >= 2 && containerLsDoneCount >= 2) markAcquireStateDone();
      if (args[0] === "network" && args[1] === "inspect") {
        clock.advanceTo(start + 27_000);
      } else {
        clock.advance(50);
      }
      return result;
    }
  }

  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, gpus: true }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new SharedGpuProbeCli(null, fake.binary), readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );

  const doctorPromise = boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  await gpuProbeStarted;

  const acquireController = new AbortController();
  const acquirePromise = backend.acquire(
    { ...BOX, size: { ...BOX.size, gpu: "shared" } },
    null,
    hooks,
    acquireController.signal,
  );
  await acquireStateDone;
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  clock.advanceTo(deadline);
  const report = await doctorPromise;
  assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
  assert.equal(report.checks.find((entry) => entry.id === "docker.gpus")?.status, "skipped");
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshots")?.status, "skipped");
  assert.equal(acquireController.signal.aborted, false);
  assert.equal(gpuProbeAborted, false);

  releaseGpuProbe();
  const guest = await acquirePromise;
  assert.equal(acquireController.signal.aborted, false);
  assert.equal(guest.claim?.part, "shared");
  assert.ok(fake.inspect(guest.ref).HostConfig.Devices.includes(gpuDevice));
});

test("doctor joining an unsignalled GPU reading still stops at its own deadline without aborting the first caller", async () => {
  const cardId = "11111111-1111-1111-1111-111111111111";
  const gpuDevice = `nvidia.com/gpu=GPU-${cardId}`;
  const { fake } = setup({
    gpus: [gpuDevice],
    cards: [{ index: 0, uuid: cardId, name: "RTX", totalMiB: 24576, freeMiB: 20000, device: gpuDevice }],
  });
  const clock = createTestClock();
  const start = clock.now();
  const deadline = start + 30_000;
  let markGpuProbeStarted!: () => void;
  const gpuProbeStarted = new Promise<void>((resolve) => {
    markGpuProbeStarted = resolve;
  });
  let releaseGpuProbe!: () => void;
  const gpuProbeGate = new Promise<void>((resolve) => {
    releaseGpuProbe = resolve;
  });
  let markNetworkDone!: () => void;
  const networkDone = new Promise<void>((resolve) => {
    markNetworkDone = resolve;
  });
  let gpuProbeAborted = false;

  class ReverseOrderGpuCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const guarded = { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) };
      const isGpuProbe = args[0] === "container" && args[1] === "run" && args.includes("--device") && args.some((arg) => arg.includes("nvidia-smi"));
      if (isGpuProbe) {
        markGpuProbeStarted();
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            gpuProbeAborted = true;
            reject(runOptions.signal?.reason);
          };
          if (runOptions.signal?.aborted) {
            onAbort();
            return;
          }
          runOptions.signal?.addEventListener("abort", onAbort, { once: true });
          gpuProbeGate.then(() => {
            runOptions.signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      }
      const result = await super.run(args, guarded);
      if (args[0] === "network" && args[1] === "inspect") {
        clock.advanceTo(start + 27_000);
        markNetworkDone();
      } else {
        clock.advance(50);
      }
      return result;
    }
  }

  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, gpus: true }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new ReverseOrderGpuCli(null, fake.binary), readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );

  const roomPromise = backend.gpuRoom("linux");
  await gpuProbeStarted;

  let doctorSettled = false;
  let doctorDeadline = deadline;
  const doctorPromise = boundedDoctor((bounded, deadlineMs) => {
    doctorDeadline = deadlineMs;
    return backend.doctor(bounded, deadlineMs);
  }, 30_000, undefined, clock)
    .then((report) => {
      doctorSettled = true;
      return report;
    });
  await networkDone;
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  clock.advanceTo(doctorDeadline);
  setImmediate(() => {
    if (!doctorSettled) clock.advance(1_100);
  });
  const report = await doctorPromise;
  assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
  assert.equal(report.checks.find((entry) => entry.id === "docker.gpus")?.status, "skipped");
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshots")?.status, "skipped");
  assert.equal(gpuProbeAborted, false);

  releaseGpuProbe();
  const room = await roomPromise;
  assert.equal(room.withheld, null);
  assert.equal(room.cards?.length, 1);
});

test("a mixed required probe result reports both policy failure and timeout causes with both fixes", async () => {
  const { fake, path } = setup();
  const clock = createTestClock();
  const { cli, timedOutIds } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    failPolicyImage: "bbbox/linux:1",
    hangMode: "box",
    hangImage: "bbbox/linux-desktop:1",
  });
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.equal(report.ok, false);
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "fail");
  assert.match(check.detail, /bbbox\/linux:1: .*Bubblewrap \(bwrap\) is missing/);
  assert.match(check.detail, /bbbox\/linux-desktop:1: The Bubblewrap check did not finish within doctor's time limit\./);
  assert.match(check.detail, /bbbox\/linux-desktop-wayland:1: Network-isolated Bubblewrap: Ran with fresh procfs\./);
  assert.match(check.fix ?? "", /For the check that failed.*where the Docker CLI runs.*on the Docker host.*setup\/docker\/README\.md/);
  assert.match(check.fix ?? "", /For the check that did not finish in time.*Docker connection is slow or Bubblewrap hangs/);
  assert.equal(timedOutIds.length, 1);
  assert.deepEqual(fake.containers(), []);
});

test("when doctor's deadline is reached during a probe, doctor waits within a short bound for container removal", async () => {
  const { fake, path } = setup({ sandboxHangMode: "box" });
  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  let removedAtDeadline = false;
  const { cli, timedOutNames } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    hangMode: "box",
    hangImage: "bbbox/linux:1",
    onHang: () => {
      clock.advanceTo(deadline);
      return "outer-abort";
    },
    onProbeRmStart: async () => {
      removedAtDeadline = true;
      await Promise.resolve();
      clock.advance(200);
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
  assert.equal(removedAtDeadline, true);
  assert.equal(report.ok, false);
  assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
  assert.deepEqual(fake.containers(), [], "probe container must already be removed when doctor returns");
  assert.equal(timedOutNames.length, 1);
  assert.ok(fake.calls().some((args) => args[0] === "container" && args[1] === "rm" && args[2] === "--force" && args[3] === timedOutNames[0]));
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshots")?.status, "skipped");
});

test("when doctor's deadline is reached and probe removal hangs, doctor still returns inside boundedDoctor's grace period", async () => {
  const { fake, path } = setup({ sandboxHangMode: "box" });
  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  let releaseCleanup!: () => void;
  const cleanupGate = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  let finishRemoval!: () => void;
  const removalDone = new Promise<void>((resolve) => {
    finishRemoval = resolve;
  });
  const { cli, timedOutNames } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    hangMode: "box",
    hangImage: "bbbox/linux:1",
    onHang: () => {
      clock.advanceTo(deadline);
      return "outer-abort";
    },
    onProbeRmStart: async () => {
      queueMicrotask(() => clock.advance(750));
      await cleanupGate;
    },
    onProbeRm: () => finishRemoval(),
  });
  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  try {
    const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, outer.signal, clock);
    assert.equal(report.ok, false);
    assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
    assert.equal(report.checks.find((entry) => entry.id === CHECK)?.status, "fail");
    assert.equal(report.checks.find((entry) => entry.id === "docker.snapshots")?.status, "skipped");
    assert.ok(clock.now() < deadline + 1_000);
  } finally {
    releaseCleanup();
  }
  await removalDone;
  assert.equal(timedOutNames.length, 1);
  assert.deepEqual(fake.containers(), []);
});

test("doctor honours an explicit deadline even when called with a derived abort signal", async () => {
  const { fake, path } = setup();
  const clock = createTestClock();
  const { cli, probes } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: () => 50,
  });
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const outer = new AbortController();
  const report = await boundedDoctor((bounded, deadlineMs) => {
    clock.advance(15_000);
    return backend.doctor(AbortSignal.any([bounded]), deadlineMs);
  }, 30_000, outer.signal, clock);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  const firstRequired = probes.find((entry) => entry.mode === "box");
  assert.ok(firstRequired?.timeoutMs !== undefined);
  assert.ok(firstRequired.timeoutMs < 4_000, `expected explicit deadline to leave < 4 s per image, got ${firstRequired.timeoutMs}`);
});

test("when one image fails the required check, Nested Bubblewrap includes passing images' details too", async () => {
  const { fake, path } = setup();
  class DesktopMissingBwrapCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const desktopProbe = args.includes("bbbox-codex-sandbox") && args[args.indexOf("-c") - 1] === "bbbox/linux-desktop:1";
      if (desktopProbe) fake.set({ sandboxMissing: true });
      try {
        return await super.run(args, runOptions);
      } finally {
        if (desktopProbe) fake.set({ sandboxMissing: false });
      }
    }
  }
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new DesktopMissingBwrapCli(null, fake.binary), readyTimeoutMs: 2_000 },
  );
  const report = await backend.doctor(signal());
  assert.equal(report.ok, false);
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "fail");
  assert.match(check.detail, /bbbox\/linux:1: Network-isolated Bubblewrap: Ran with fresh procfs\./);
  assert.match(check.detail, /bbbox\/linux-desktop:1: .*Bubblewrap \(bwrap\) is missing/);
  assert.match(check.detail, /bbbox\/linux-desktop-wayland:1: Network-isolated Bubblewrap: Ran with fresh procfs\./);
  assert.doesNotMatch(check.fix ?? "", /Docker connection is slow/);
  assert.ok(!fake.calls().some((args) => args.includes("bbbox-codex-sandbox") && args.at(-1) !== "box"));
});

test("doctor and recovery refuse a UTF-8 BOM in the seccomp file with a plain message", async () => {
  const { fake, make, path } = setup();
  const backend = make();
  const previous = await backend.acquire(BOX, null, hooks, signal());
  const cli = new DockerCli(null, fake.binary);
  const [container] = await cli.inspect([previous.ref], signal());
  assert.ok(container);

  writeFileSync(path, "\uFEFF" + JSON.stringify(POLICY));
  const probesBefore = fake.calls().filter((args) => args.includes("bbbox-codex-sandbox")).length;
  const check = (await backend.doctor(signal())).checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "fail");
  assert.match(check.detail, /UTF-8 byte order mark \(BOM\)/);
  assert.match(check.fix ?? "", /without a byte order mark/);
  assert.equal(fake.calls().filter((args) => args.includes("bbbox-codex-sandbox")).length, probesBefore);

  await assert.rejects(
    requireMatchingCodexSandbox(cli, container, { seccomp: path, apparmor: PROFILE }, signal()),
    recoveryWords(/UTF-8 byte order mark \(BOM\)/),
  );
});

test("shared-network denial is informational and does not change the required lifecycle probe", async () => {
  const { fake, make } = setup({ sandboxSharedError: "bwrap: creating namespaces: Operation not permitted" });
  const backend = make();
  const check = (await backend.doctor(signal())).checks.find((each) => each.id === CHECK);
  assert.equal(check?.status, "ok");
  assert.match(check.detail, /Network-isolated Bubblewrap: .*fresh procfs/);
  assert.match(check.detail, /Shared-network Bubblewrap: .*creating namespaces: Operation not permitted/);
  const attempts = () => readFileSync(join(fake.root, "bwrap-attempts"), "utf8").trim().split("\n");
  assert.deepEqual(attempts(), [PROBE_WITH_PROC.join(" "), CLAUDE_PROBE, CLAUDE_WITH_PROC, SHARED_WITH_PROC]);
  await backend.acquire(BOX, null, hooks, signal());
  assert.deepEqual(attempts().slice(4), [PROBE_WITH_PROC.join(" ")]);
});

test("doctor reports existing procfs when only shared-network Bubblewrap needs the retry", async () => {
  const { fake, make } = setup({ sandboxSharedProcError: PROC_DENIAL });
  const check = (await make().doctor(signal())).checks.find((each) => each.id === CHECK);
  assert.equal(check?.status, "ok");
  assert.match(check.detail, /Network-isolated Bubblewrap: .*fresh procfs/);
  assert.match(check.detail, /Shared-network Bubblewrap: .*existing procfs.*outer container's processes/);
  const attempts = readFileSync(join(fake.root, "bwrap-attempts"), "utf8").trim().split("\n");
  assert.deepEqual(attempts.slice(-2), [SHARED_WITH_PROC, SHARED_WITHOUT_PROC]);
});

test("known fresh procfs denials allow a probe retry with the same namespaces and mounts", async () => {
  const { fake, make } = setup();
  const backend = make();
  for (const mount of ["/proc", "/newroot/proc"]) {
    for (const reason of ["Operation not permitted", "Permission denied", "Invalid argument"]) {
      fake.set({ sandboxProcError: "bwrap: Can't mount proc on " + mount + ": " + reason });
      const check = (await backend.doctor(signal())).checks.find((each) => each.id === CHECK);
      assert.ok(check);
      assert.equal(check.status, "ok", check.detail);
      assert.match(check.detail, /existing procfs.*outer container's processes/i);
    }
  }
  const before = readFileSync(join(fake.root, "bwrap-attempts"), "utf8").trim().split("\n").length;
  await backend.acquire(BOX, null, hooks, signal());
  assert.deepEqual(readFileSync(join(fake.root, "bwrap-attempts"), "utf8").trim().split("\n").slice(before), [
    PROBE_WITH_PROC.join(" "), PROBE_WITHOUT_PROC.join(" "),
  ]);
  assert.equal(fake.calls().filter((args) => args[0] === "container" && args[1] === "create").length, 1);
});

for (const denial of [
  "bwrap: creating namespaces: Operation not permitted",
  "bwrap: Can't mount tmpfs on /newroot/dev: Operation not permitted",
  "bwrap: Can't mount proc on /newroot/proc-other: Invalid argument",
  "bwrap: Can't mount proc on /newroot/proc: Input/output error",
  `${PROC_DENIAL}\nbwrap: Failed to make / slave: Permission denied`,
]) {
  test(`the sandbox probe does not retry an unrelated failure: ${denial.replaceAll("\n", "; ")}`, async () => {
    const { fake, make } = setup({ sandboxProcError: denial });
    await assert.rejects(make().acquire(BOX, null, hooks, signal()), (error: Error) => error.message.includes(denial.split("\n")[0]!));
    assert.deepEqual(readFileSync(join(fake.root, "bwrap-attempts"), "utf8").trim().split("\n"), [PROBE_WITH_PROC.join(" ")]);
    assert.deepEqual(fake.containers(), []);
  });
}

test("a failure on the procfs retry reports both denials and does not hand over a box", async () => {
  const denial = "bwrap: Failed to make / slave: Permission denied";
  const { fake, make } = setup({ sandboxProcError: PROC_DENIAL, sandboxError: denial });
  await assert.rejects(make().acquire(BOX, null, hooks, signal()), (error: Error) =>
    error.message.includes(PROC_DENIAL) && error.message.includes(denial));
  assert.deepEqual(readFileSync(join(fake.root, "bwrap-attempts"), "utf8").trim().split("\n"), [
    PROBE_WITH_PROC.join(" "), PROBE_WITHOUT_PROC.join(" "),
  ]);
  assert.deepEqual(fake.containers(), []);
});

test("Claude-specific prerequisites are informational in doctor and never gate acquire", async () => {
  const { fake, make } = setup();
  const backend = make();
  for (const [host, why] of [
    [{ sandboxMissingSocat: true }, /Claude Code.*socat is missing/],
    [{ sandboxMissingSocat: false, sandboxClaudeError: "namespace denied" }, /Claude Code.*dependency trial failed/],
    [{ sandboxClaudeError: null, sandboxClaudeBashError: "namespace denied" }, /Claude Code.*Bash namespace or mount probe failed/],
    [{ sandboxClaudeBashError: null, sandboxClaudeProcError: PROC_DENIAL }, /Claude Code.*Bash probe could not mount fresh procfs/],
  ] as const) {
    fake.set(host);
    const check = (await backend.doctor(signal())).checks.find((each) => each.id === CHECK);
    assert.ok(check);
    assert.equal(check.status, "ok", check.detail);
    assert.match(check.detail, why);
  }
  fake.set({ sandboxMissingSocat: true, sandboxClaudeBashError: "namespace denied" });
  const guest = await backend.acquire(BOX, null, hooks, signal());
  assert.equal(fake.inspect(guest.ref).State.Status, "running");
});

test("a failed Bubblewrap acquire stores repair advice only for people", async () => {
  const { fake, fields } = setup({ sandboxMissing: true });
  const state = world({ backend: (storage) => new DockerBackend(
    dockerConfig(fields), testContext(storage, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 },
  ) });
  const box = await state.boxes.acquire({ threadId: BOX.threadId, projectId: null, kind: "linux" });
  const failed = await state.boxes.settled(box);
  assert.equal(failed?.state, "failed");
  assert.match(failed.error ?? "", /Bubblewrap .* is missing.*Rebuild the box image.*seccomp file where the Docker CLI runs/);
  const agent = errorForAgent(failed) ?? "";
  assert.match(agent, /Bubblewrap .* is missing/);
  assert.doesNotMatch(agent, /Rebuild|install|seccomp file where the Docker CLI runs/);
  assert.deepEqual(fake.containers(), []);
});

test("a policy denial fails acquire, removes the failed box and does not retry without the profiles", async () => {
  const { fake, make } = setup({ sandboxError: "bwrap: Failed to make / slave: Permission denied" });
  await assert.rejects(make().acquire(BOX, null, hooks, signal()), (error: unknown) => {
    assert.match(describeError(error, "Acquiring the box"), /Permission denied.*Check the host audit log.*seccomp file where the Docker CLI runs/);
    const agent = describeErrorForAgent(error, "Acquiring the box");
    assert.match(agent, /Bubblewrap could not create the required namespaces and mounts/);
    assert.doesNotMatch(agent, /Check the host audit log|Failed to make|seccomp file where the Docker CLI runs/);
    return true;
  });
  assert.deepEqual(fake.containers(), []);
  const creates = fake.calls().filter((args) => args[0] === "container" && args[1] === "create");
  assert.equal(creates.length, 1);
  assert.equal(options(creates[0]!).length, 2);
  assertUnprivileged(creates[0]!);
});

test("a restart of an opted-in box still tests its original policy and stops on failure", async () => {
  const { fake, make } = setup();
  const backend = make();
  const guest = await backend.acquire(BOX, null, hooks, signal());
  await backend.stop(guest, signal());
  fake.set({ apparmor: false });
  await assert.rejects(make(dockerConfig(BACKEND_FIELDS)).start(guest, signal()), (error: unknown) => {
    assert.match(describeError(error, "Starting the box"), /AppArmor profile .* is not enforcing.*Load it in enforce mode/);
    const agent = describeErrorForAgent(error, "Starting the box");
    assert.match(agent, /AppArmor profile .* is not enforcing/);
    assert.doesNotMatch(agent, /Load it|seccomp file where the Docker CLI runs/);
    return true;
  });
  assert.equal(fake.inspect(guest.ref).State.Status, "exited");
});

test("a lifecycle probe with missing output reports an unconfirmed sandbox to agents", async () => {
  const { make } = setup({ sandboxDropsOutput: true });
  await assert.rejects(make().acquire(BOX, null, hooks, signal()), (error: unknown) => {
    assert.match(describeError(error, "Acquiring the box"), /ended without confirming.*seccomp file where the Docker CLI runs/);
    assert.equal(describeErrorForAgent(error, "Acquiring the box"), "Acquiring the box failed: The required Bubblewrap check did not confirm that the sandbox started.");
    return true;
  });
});

test("a build box applies the same profiles before it runs a project image script", async () => {
  const { fake, make, path } = setup();
  const images = make().images;
  const [build] = (await images.list(signal())).builds;
  assert.ok(build);
  const started = await images.box(build, "a project image", signal());
  const create = fake.calls().find((args) => args[0] === "container" && args[1] === "create" && args.includes(started.ref));
  assert.ok(create);
  assertUnprivileged(create);
  assert.deepEqual(options(create), [`seccomp=${path}`, `apparmor=${PROFILE}`]);
  assert.ok(fake.calls().some((args) => args[0] === "exec" && args.includes(started.ref) && args.includes("bbbox-codex-sandbox")));
});

test("resuming an acquire does not adopt a box made without its requested profiles", async () => {
  const { fake, make } = setup();
  const previous = await make(dockerConfig(BACKEND_FIELDS)).acquire(BOX, null, hooks, signal());
  await assert.rejects(make().acquire(BOX, previous, hooks, signal()), recoveryWords(/configured sandbox profiles/));
  assert.deepEqual(fake.containers(), []);
});

for (const samePath of [true, false]) {
  test(`resuming rejects changed seccomp content ${samePath ? "at the same path" : "at another path"} with the same AppArmor name`, async () => {
    const { fake, make, fields, path } = setup();
    const previous = await make().acquire(BOX, null, hooks, signal());
    const changed = samePath ? path : join(tempDir("codex-sandbox"), "another profile.json");
    writeFileSync(changed, JSON.stringify({ ...POLICY, defaultErrnoRet: 13 }));
    const before = fake.calls().length;
    await assert.rejects(
      make(dockerConfig({ ...fields, "sandbox-seccomp-profile": changed })).acquire(BOX, previous, hooks, signal()),
      recoveryWords(/existing container.*seccomp/i),
    );
    assert.ok(!fake.calls().slice(before).some((args) => args[0] === "container" && args[1] === "start"));
    assert.deepEqual(fake.containers(), []);
  });
}

test("resuming accepts the same seccomp JSON at a different path with more than 1 MiB of padding", async () => {
  const { fake, make, fields, path } = setup();
  const policy = { ...POLICY, syscalls: [{ names: ["read"], action: "SCMP_ACT_ALLOW" }] };
  const spellWithEscape = (json: string) => json.replace('"read"', '"\\u0072ead"');
  const compact = spellWithEscape(JSON.stringify(policy));
  writeFileSync(path, compact.padEnd(1024 * 1024 + compact.length, " "));
  const previous = await make().acquire(BOX, null, hooks, signal());
  const created = fake.inspect(previous.ref);
  assert.deepEqual(created.HostConfig.SecurityOpt, ["seccomp=" + compact, "apparmor=" + PROFILE]);
  const equivalent = join(tempDir("codex-sandbox"), "same policy.json");
  writeFileSync(equivalent, spellWithEscape(JSON.stringify(policy, null, "\t")) + "\n");
  const guest = await make(dockerConfig({ ...fields, "sandbox-seccomp-profile": equivalent })).acquire(BOX, previous, hooks, signal());
  assert.equal(fake.inspect(guest.ref).Id, created.Id);
});

for (const bad of ["missing seccomp", "unknown seccomp", "different AppArmor", "privileged"] as const) {
  test(`resuming refuses unverifiable or inconsistent daemon metadata: ${bad}`, async () => {
    const { fake, make } = setup();
    const previous = await make().acquire(BOX, null, hooks, signal());
    const stored = fake.inspect(previous.ref);
    const security = {
      Privileged: bad === "privileged",
      SecurityOpt: [
        ...(bad === "missing seccomp" ? [] : [bad === "unknown seccomp" ? "seccomp=default" : `seccomp=${JSON.stringify(POLICY)}`]),
        `apparmor=${bad === "different AppArmor" ? "another-profile" : PROFILE}`,
      ],
    };
    writeFileSync(join(fake.root, "containers", previous.ref, "config.json"), JSON.stringify({
      ...stored, HostConfig: { ...stored.HostConfig, ...security },
    }));
    const before = fake.calls().length;
    await assert.rejects(make().acquire(BOX, previous, hooks, signal()), recoveryWords(/existing container.*(profiles|seccomp)/i));
    assert.ok(!fake.calls().slice(before).some((args) => args[0] === "container" && args[1] === "start"));
  });
}

test("resuming refuses a previously opted-in container when the profiles are removed", async () => {
  const { fake, make } = setup();
  const previous = await make().acquire(BOX, null, hooks, signal());
  const before = fake.calls().length;
  await assert.rejects(make(dockerConfig(BACKEND_FIELDS)).acquire(BOX, previous, hooks, signal()), recoveryWords(/existing container.*profiles/i));
  assert.ok(!fake.calls().slice(before).some((args) => args[0] === "container" && args[1] === "start"));
});

test("a restored snapshot is created with the current sandbox settings and is checked before use", async () => {
  const { fake, fields, path } = setup();
  const state = world({ markersOn: false, backend: (storage) => new DockerBackend(
    dockerConfig(fields), testContext(storage, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 },
  ) });
  const box = await readyBox(state);
  const target = (await state.snapshots.take(COMMAND, box, standing(box), { name: "saved" })).snapshot!;
  const before = fake.calls().length;
  await state.snapshots.restore(COMMAND, box, standing(box), target.id);
  const fresh = (await state.boxes.find(box.id))!.guest!.ref;
  assert.notEqual(fresh, box.guest!.ref);
  const calls = fake.calls().slice(before);
  const create = calls.find((args) => args[0] === "container" && args[1] === "create" && args.includes(fresh));
  assert.ok(create);
  assertUnprivileged(create);
  assert.deepEqual(options(create), [`seccomp=${path}`, `apparmor=${PROFILE}`]);
  const inspected = fake.inspect(fresh);
  assert.ok(calls.some((args) => args[0] === "exec" && args.includes(inspected.Id) && args.includes("bbbox-codex-sandbox")));
});

test("a fork checks the sandbox while the first start still holds its services", async () => {
  const { fake, fields } = setup();
  fake.withIdentityReset("bbbox/linux:1");
  const state = world({ backend: (storage) => new DockerBackend(
    dockerConfig(fields), testContext(storage, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 },
  ) });
  const box = await readyBox(state);
  const target = (await state.snapshots.take(COMMAND, box, standing(box), { name: "saved" })).snapshot!;
  const result = await state.snapshots.fork(COMMAND, box, standing(box), target.id, { name: "fork" });
  assert.ok(result.box);
  const fork = await state.boxes.settled(result.box);
  assert.equal(fork?.state, "ready", fork?.error ?? "");
  const ref = fork!.guest!.ref;
  const inspected = fake.inspect(ref);
  const index = fake.calls().findIndex((args) => args[0] === "exec" && args.includes(inspected.Id) && args.includes("bbbox-codex-sandbox"));
  const [services] = fake.servicesStarted(ref);
  assert.ok(index >= 0 && services !== undefined && index + 1 < services, "the probe runs before the fork's services");
});

test("the standard Docker images install Bubblewrap and socat", () => {
  const customise = readFileSync(new URL("../setup/docker/customize.sh", import.meta.url), "utf8");
  assert.match(customise, /apt_install [^\n]*\bbubblewrap\b/);
  const baseline = readFileSync(new URL("../setup/proxmox-lxc/template/baseline-packages.txt", import.meta.url), "utf8");
  assert.match(baseline, /^socat$/m);
});

for (const imageSet of [
  { name: "one image", extra: BACKEND_FIELDS, expected: ["bbbox/linux:1"] },
  { name: "three images", extra: { privileged: false }, expected: ["bbbox/linux:1", "bbbox/linux-desktop:1", "bbbox/linux-desktop-wayland:1"] },
] as const) {
  test(`boundedDoctor passes Nested Bubblewrap at 1.25 s per Docker call and 4 s per container run (${imageSet.name})`, async () => {
    const { fake, path } = setup();
    const clock = createTestClock();
    const deadline = clock.now() + 30_000;
    const { cli, probes } = controlledDoctorCli(fake, {
      advance: (ms) => clock.advance(ms),
      stepMs: (args) => {
        if (args[0] === "--version") return 50;
        if (args[0] === "container" && args[1] === "run") return 4_000;
        if (args[0] === "run") return 4_000;
        return 1_250;
      },
    });
    const backend = new DockerBackend(
      dockerConfig({ ...imageSet.extra, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
      testContext(),
      { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
    );
    const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
    assert.ok(clock.now() < deadline, `expected doctor to finish before ${deadline}, finished at ${clock.now()}`);
    assert.equal(report.ok, true, JSON.stringify(report.checks));
    assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
    const sandbox = report.checks.find((entry) => entry.id === CHECK);
    assert.equal(sandbox?.status, "ok", JSON.stringify(sandbox));
    for (const image of imageSet.expected) {
      assert.match(sandbox.detail, new RegExp(`${image.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: Network-isolated Bubblewrap: Ran with fresh procfs\\.`));
    }
    const requiredProbes = probes.filter((entry) => entry.mode === "box");
    assert.equal(requiredProbes.length, imageSet.expected.length);
    for (const entry of requiredProbes) {
      assert.ok((entry.timeoutMs ?? 0) >= 5_000, `expected >= 5 s slice for 4 s container run, got ${entry.timeoutMs}`);
    }
    const skippedForTimeLimit = report.checks.filter((entry) => entry.status === "skipped" && /time limit/i.test(entry.detail));
    assert.ok(skippedForTimeLimit.length > 0, `expected later checks skipped by name on slow host: ${JSON.stringify(report.checks)}`);
    assert.deepEqual(fake.containers(), []);
  });
}

test("boundedDoctor returns a whole report with skipped checks at 3 s per Docker call and never collapses", async () => {
  for (const withSandbox of [false, true] as const) {
    const { fake, path } = setup();
    const clock = createTestClock();
    const deadline = clock.now() + 30_000;
    const { cli } = controlledDoctorCli(fake, {
      advance: (ms) => clock.advance(ms),
      stepMs: () => 3_000,
    });
    const configFields = withSandbox
      ? { ...BACKEND_FIELDS, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }
      : { privileged: false };
    const backend = new DockerBackend(
      dockerConfig(configFields),
      testContext(),
      { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
    );
    const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
    assert.ok(clock.now() < deadline + 1_000, `expected return inside grace, got ${clock.now()}`);
    assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
    assert.equal(report.checks.find((entry) => entry.id === "docker.cli")?.status, "ok");
    assert.equal(report.checks.find((entry) => entry.id === "docker.daemon")?.status, "ok");
    assert.equal(report.checks.find((entry) => entry.id === "docker.limits")?.status, "ok");
    assert.equal(report.checks.find((entry) => entry.id === "docker.capacity")?.status, "ok");
    if (withSandbox) {
      assert.equal(report.checks.find((entry) => entry.id === CHECK)?.status, "ok");
    }
    assert.ok(report.checks.some((entry) => entry.id === "docker.image-storage" && entry.status === "skipped" && /time limit/i.test(entry.detail)), JSON.stringify(report.checks));
    assert.ok(report.checks.length >= 15, `expected whole report, got ${report.checks.length} checks`);
  }

  const { fake: slowImageFake, path: slowImagePath } = setup();
  const slowImageClock = createTestClock();
  const slowImageDeadline = slowImageClock.now() + 30_000;
  let abortedImageStorage = false;
  class AbortedImageStorageCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      if (args[0] === "system" && args[1] === "df") {
        abortedImageStorage = true;
        slowImageClock.advanceTo(slowImageDeadline);
        runOptions.signal?.throwIfAborted();
      }
      const result = await super.run(args, { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) });
      slowImageClock.advance(50);
      return result;
    }
  }
  const imageStorageBackend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, "sandbox-seccomp-profile": slowImagePath, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new AbortedImageStorageCli(null, slowImageFake.binary), readyTimeoutMs: 2_000, now: slowImageClock.now, schedule: slowImageClock.schedule },
  );
  const abortedReport = await boundedDoctor((bounded, deadlineMs) => imageStorageBackend.doctor(bounded, deadlineMs), 30_000, undefined, slowImageClock);
  assert.equal(abortedImageStorage, true);
  assert.doesNotMatch(JSON.stringify(abortedReport.checks), /The checks took longer than 30 s\./);
  assert.equal(abortedReport.checks.find((entry) => entry.id === CHECK)?.status, "ok");
  const storageCheck = abortedReport.checks.find((entry) => entry.id === "docker.image-storage");
  assert.equal(storageCheck?.status, "skipped");
  assert.match(storageCheck.detail, /time limit/i);

  const { fake: hangFake, path: hangPath } = setup();
  const hangClock = createTestClock();
  const hangDeadline = hangClock.now() + 30_000;
  const { cli: hangCli } = controlledDoctorCli(hangFake, {
    advance: (ms) => hangClock.advance(ms),
    hangMode: "box",
    hangImage: "bbbox/linux:1",
    stepMs: () => 2_000,
  });
  const hangBackend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, "sandbox-seccomp-profile": hangPath, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: hangCli, readyTimeoutMs: 2_000, now: hangClock.now, schedule: hangClock.schedule },
  );
  const hangReport = await boundedDoctor((bounded, deadlineMs) => hangBackend.doctor(bounded, deadlineMs), 30_000, undefined, hangClock);
  assert.ok(hangClock.now() < hangDeadline + 1_000);
  assert.doesNotMatch(JSON.stringify(hangReport.checks), /The checks took longer than 30 s\./);
  assert.equal(hangReport.checks.find((entry) => entry.id === CHECK)?.status, "fail");
  assert.ok(hangReport.checks.some((entry) => entry.status === "skipped" && /time limit/i.test(entry.detail)));

  const { fake: daemonFake } = setup();
  const daemonClock = createTestClock();
  const daemonDeadline = daemonClock.now() + 30_000;
  class AbortedDaemonCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      if (args[0] === "info") {
        daemonClock.advanceTo(daemonDeadline);
        runOptions.signal?.throwIfAborted();
      }
      const result = await super.run(args, { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) });
      daemonClock.advance(50);
      return result;
    }
  }
  const daemonBackend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new AbortedDaemonCli(null, daemonFake.binary), readyTimeoutMs: 2_000, now: daemonClock.now, schedule: daemonClock.schedule },
  );
  const daemonReport = await boundedDoctor((bounded, deadlineMs) => daemonBackend.doctor(bounded, deadlineMs), 30_000, undefined, daemonClock);
  assert.equal(daemonReport.ok, false);
  assert.doesNotMatch(JSON.stringify(daemonReport.checks), /The checks took longer than 30 s\./);
  assert.deepEqual(
    daemonReport.checks.map((entry) => [entry.id, entry.status]),
    [
      ["docker.cli", "ok"],
      ["docker.daemon", "skipped"],
      ["docker.limits", "skipped"],
      ["docker.cpuset", "skipped"],
      ["docker.lxcfs", "skipped"],
      ["docker.apparmor", "skipped"],
      ["image.bbbox/linux:1", "skipped"],
      ["docker.image-storage", "skipped"],
      ["docker.network", "skipped"],
      ["docker.privileged", "ok"],
      ["docker.capacity", "skipped"],
      ["docker.sizes", "skipped"],
      ["docker.snapshots", "skipped"],
      ["docker.snapshot-leftovers", "skipped"],
      ["docker.kept-snapshots", "skipped"],
      ["docker.snapshot-layers", "skipped"],
    ],
  );
  assert.equal(
    daemonReport.checks.find((entry) => entry.id === "docker.privileged")?.detail,
    "Off: boxes run unprivileged and say No Docker.",
  );
  for (const skipped of daemonReport.checks.filter((entry) => entry.status === "skipped")) {
    assert.match(skipped.detail, /time limit/i, JSON.stringify(skipped));
  }

  const privilegedClock = createTestClock();
  const privilegedDeadline = privilegedClock.now() + 30_000;
  class AbortedPrivilegedDaemonCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      if (args[0] === "info") {
        privilegedClock.advanceTo(privilegedDeadline);
        runOptions.signal?.throwIfAborted();
      }
      const result = await super.run(args, { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) });
      privilegedClock.advance(50);
      return result;
    }
  }
  const privilegedBackend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, privileged: true }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new AbortedPrivilegedDaemonCli(null, daemonFake.binary), readyTimeoutMs: 2_000, now: privilegedClock.now, schedule: privilegedClock.schedule },
  );
  const privilegedReport = await boundedDoctor((bounded, deadlineMs) => privilegedBackend.doctor(bounded, deadlineMs), 30_000, undefined, privilegedClock);
  const privilegedCheck = privilegedReport.checks.find((entry) => entry.id === "docker.privileged");
  assert.equal(privilegedCheck?.status, "skipped");
  assert.match(privilegedCheck.detail, /time limit/i);
});

test("image-storage df probe carries install and doctor-probe labels, held excludes it, and doctor and maintain remove only expired leftovers by daemon time", async () => {
  const baseMs = Date.UTC(2026, 11, 21, 12, 0, 0);
  const { fake, fields } = setup({ systemTime: new Date(baseMs).toISOString() });
  const clock = createTestClock(baseMs);
  const backend = new DockerBackend(dockerConfig(fields), testContext(), { binary: fake.binary, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule });
  const report = await backend.doctor(signal());
  assert.equal(report.ok, true);

  const dfCall = fake.calls().find((args) => args[0] === "container" && args[1] === "run" && args.at(-1) === "df -Pk /");
  assert.ok(dfCall, "expected image-storage df probe call");
  assert.ok(dfCall.includes("bbbox.backend=docker"));
  assert.ok(dfCall.includes("bbbox.install=test"));
  assert.ok(dfCall.includes("bbbox.doctor-probe=test"));

  let nextSeedId = 1;
  const seedLeftover = (name: string, labels: Record<string, string>, status: "created" | "running", createdAtMs: number | null) => {
    const dirPath = join(fake.root, "containers", name);
    mkdirSync(dirPath, { recursive: true });
    writeFileSync(join(dirPath, "config.json"), JSON.stringify({
      Id: `deadbeef${String(nextSeedId++).padStart(56, "0")}`,
      ...(createdAtMs !== null ? { Created: new Date(createdAtMs).toISOString() } : {}),
      Name: `/${name}`,
      Image: "bbbox/linux:1",
      Config: { Labels: labels, Env: [] },
      State: { Status: status, Running: status === "running", ExitCode: 0 },
      HostConfig: { AutoRemove: true, Privileged: false, NanoCpus: 0, Memory: 0, CpusetCpus: "" },
      NetworkSettings: { Networks: {} },
    }));
  };

  const ownSandbox = { "bbbox.backend": "docker", "bbbox.install": "test", "bbbox.sandbox-probe": "test" };
  const ownDisk = { "bbbox.backend": "docker", "bbbox.install": "test", "bbbox.doctor-probe": "test" };
  const foreignSandbox = { "bbbox.backend": "docker", "bbbox.install": "other", "bbbox.sandbox-probe": "other" };

  seedLeftover("bbbox-sandbox-probe-youngcreated", ownSandbox, "created", baseMs - 10_000);
  seedLeftover("bbbox-sandbox-probe-youngrunning", ownSandbox, "running", baseMs - 15_000);
  seedLeftover("bbbox-disk-probe-youngcreated", ownDisk, "created", baseMs - 20_000);
  seedLeftover("bbbox-sandbox-probe-oldcreated", ownSandbox, "created", baseMs - 130_000);
  seedLeftover("bbbox-sandbox-probe-oldrunning", ownSandbox, "running", baseMs - 130_000);
  seedLeftover("bbbox-disk-probe-oldcreated", ownDisk, "created", baseMs - 130_000);
  seedLeftover("bbbox-disk-probe-oldrunning", ownDisk, "running", baseMs - 130_000);
  seedLeftover("bbbox-sandbox-probe-nocreated", ownSandbox, "created", null);
  seedLeftover("bbbox-sandbox-probe-other", foreignSandbox, "created", baseMs - 300_000);

  assert.deepEqual(await backend.held(signal()), []);

  const afterDoctor = await backend.doctor(signal());
  assert.equal(afterDoctor.ok, true);
  assert.deepEqual(fake.containers().sort(), [
    "bbbox-disk-probe-youngcreated",
    "bbbox-sandbox-probe-nocreated",
    "bbbox-sandbox-probe-other",
    "bbbox-sandbox-probe-youngcreated",
    "bbbox-sandbox-probe-youngrunning",
  ]);

  const laterMs = baseMs + 130_000;
  clock.advanceTo(laterMs);
  fake.set({ systemTime: new Date(laterMs).toISOString() });
  await backend.maintain(signal());
  assert.deepEqual(fake.containers().sort(), [
    "bbbox-sandbox-probe-nocreated",
    "bbbox-sandbox-probe-other",
  ]);
});

test("an in-process active probe is not removed by concurrent maintain even if daemon time advances past the leftover lifetime", async () => {
  const baseMs = Date.UTC(2026, 11, 21, 12, 0, 0);
  const { fake, fields } = setup({ systemTime: new Date(baseMs).toISOString() });
  const clock = createTestClock(baseMs);
  let markProbeActive!: () => void;
  const probeActive = new Promise<void>((resolve) => {
    markProbeActive = resolve;
  });
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  let activeProbeName: string | null = null;

  class HoldingProbeCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const nameAt = args.indexOf("--name");
      const name = nameAt >= 0 ? args[nameAt + 1] : null;
      if (args.includes("bbbox-codex-sandbox") && args.at(-1) === "box" && name && !activeProbeName) {
        activeProbeName = name;
        const dirPath = join(fake.root, "containers", name);
        mkdirSync(dirPath, { recursive: true });
        writeFileSync(join(dirPath, "config.json"), JSON.stringify({
          Id: "a".repeat(64),
          Created: new Date(baseMs).toISOString(),
          Name: `/${name}`,
          Image: "bbbox/linux:1",
          Config: { Labels: { "bbbox.backend": "docker", "bbbox.install": "test", "bbbox.sandbox-probe": "test" }, Env: [] },
          State: { Status: "running", Running: true, ExitCode: 0 },
          HostConfig: { AutoRemove: true, Privileged: false, NanoCpus: 0, Memory: 0, CpusetCpus: "" },
          NetworkSettings: { Networks: {} },
        }));
        markProbeActive();
        await probeGate;
      }
      return super.run(args, runOptions);
    }
  }

  const backendA = new DockerBackend(dockerConfig(fields), testContext(), {
    cliReachingAHostAnotherBackendMade: new HoldingProbeCli(null, fake.binary),
    readyTimeoutMs: 2_000,
    now: clock.now,
    schedule: clock.schedule,
  });
  const backendB = new DockerBackend(dockerConfig(fields), testContext(), {
    binary: fake.binary,
    readyTimeoutMs: 2_000,
    now: clock.now,
    schedule: clock.schedule,
  });

  const doctorA = backendA.doctor(signal());
  await probeActive;
  assert.ok(activeProbeName && fake.containers().includes(activeProbeName));

  const expiredMs = baseMs + 180_000;
  clock.advanceTo(expiredMs);
  fake.set({ systemTime: new Date(expiredMs).toISOString() });
  await backendB.maintain(signal());
  assert.ok(fake.containers().includes(activeProbeName!), "active in-process probe must stay");

  releaseProbe();
  const reportA = await doctorA;
  assert.equal(reportA.ok, true, JSON.stringify(reportA.checks));
  assert.equal(reportA.checks.find((entry) => entry.id === CHECK)?.status, "ok");
});

test("probe containers of local and foreign installs do not count against Docker host box room", async () => {
  const baseMs = Date.UTC(2026, 11, 21, 12, 0, 0);
  const { fake, fields } = setup({ systemTime: new Date(baseMs).toISOString() });
  const clock = createTestClock(baseMs);
  const backend = new DockerBackend(
    dockerConfig({ ...fields, boxes: 2 }),
    testContext(),
    { binary: fake.binary, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  await backend.acquire(BOX, null, hooks, signal());

  const seedProbe = (name: string, labels: Record<string, string>) => {
    const dirPath = join(fake.root, "containers", name);
    mkdirSync(dirPath, { recursive: true });
    writeFileSync(join(dirPath, "config.json"), JSON.stringify({
      Id: `cafe${name.replace(/[^a-f0-9]/gi, "").padEnd(60, "0").slice(0, 60)}`,
      Created: new Date(baseMs - 5_000).toISOString(),
      Name: `/${name}`,
      Image: "bbbox/linux:1",
      Config: { Labels: labels, Env: [] },
      State: { Status: "running", Running: true, ExitCode: 0 },
      HostConfig: { AutoRemove: true, Privileged: false, NanoCpus: 0, Memory: 0, CpusetCpus: "" },
      NetworkSettings: { Networks: {} },
    }));
  };

  seedProbe("bbbox-sandbox-probe-local1", { "bbbox.backend": "docker", "bbbox.install": "test", "bbbox.sandbox-probe": "test" });
  seedProbe("bbbox-disk-probe-local1", { "bbbox.backend": "docker", "bbbox.install": "test", "bbbox.doctor-probe": "test" });
  seedProbe("bbbox-sandbox-probe-foreign1", { "bbbox.backend": "docker", "bbbox.install": "other", "bbbox.sandbox-probe": "other" });
  seedProbe("bbbox-disk-probe-foreign1", { "bbbox.backend": "docker", "bbbox.install": "other", "bbbox.doctor-probe": "other" });

  const capacity = await backend.capacity("linux", BOX.size, [], signal());
  assert.equal(capacity.ok, true, capacity.message ?? "");
  const guestLimit = capacity.hosts[0]?.limits.find((limit) => limit.resource === "guests");
  assert.deepEqual(guestLimit, { resource: "guests", used: 1, total: 2, reserve: 0, unit: "count" });

  const report = await backend.doctor(signal());
  const roomCheck = report.checks.find((entry) => entry.id === "docker.capacity");
  assert.equal(roomCheck?.status, "ok");
  assert.match(roomCheck.detail, /guests 1 of 2/);
});

test("a timeout before a required image check stops the report passing and gives plain guidance for CLI output", async () => {
  const { fake, fields } = setup();
  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  class StallingImageInspectCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      if (args[0] === "image" && args[1] === "inspect") {
        clock.advanceTo(deadline);
        runOptions.signal?.throwIfAborted();
      }
      const result = await super.run(args, { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) });
      clock.advance(50);
      return result;
    }
  }
  const backend = new DockerBackend(
    dockerConfig(fields),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new StallingImageInspectCli(null, fake.binary), readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.equal(report.ok, false, JSON.stringify(report));
  assert.ok(!report.checks.some((entry) => entry.status === "fail"), JSON.stringify(report.checks));
  const imageCheck = report.checks.find((entry) => entry.id === "image.bbbox/linux:1");
  assert.equal(imageCheck?.status, "skipped");
  assert.match(imageCheck.detail, /time limit/i);
  assert.match(imageCheck.fix ?? "", /Check the Docker connection, then run the checks again\./);
  const sandboxCheck = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(sandboxCheck?.status, "skipped");
  assert.match(sandboxCheck.detail, /time limit/i);
  assert.match(sandboxCheck.fix ?? "", /Check the Docker connection, then run the checks again\./);
  const cliText = doctorText({ ok: report.ok, sections: [{ title: "Docker on fake-docker", report }] });
  assert.match(cliText, /\[skipped\] Image bbbox\/linux:1: Skipped because doctor did not have enough time left before its time limit\./);
  assert.match(cliText, /Fix: Check the Docker connection, then run the checks again\./);
});

test("a stalled image metadata lookup is bounded by doctor's deadline and keeps completed checks", async () => {
  const { fake, fields } = setup();
  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  let bbAppSignalAborted = false;
  let unblockedBbApp!: () => void;
  const stallingBbApp = new Promise<string | null>((resolve) => {
    unblockedBbApp = () => resolve(null);
  });
  const baseContext = testContext();
  const context = {
    ...baseContext,
    images: {
      pins: async () => null,
      bbApp: async (bbSignal?: AbortSignal) => {
        bbSignal?.addEventListener("abort", () => {
          bbAppSignalAborted = true;
        }, { once: true });
        return stallingBbApp;
      },
      chrome: async () => null,
    },
  };
  const { cli } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "--version") return 600;
      if (args[0] === "info") return 600;
      return 50;
    },
  });
  const backendSchedule = (fn: () => void, delayMs: number) => {
    const cancel = clock.schedule(fn, delayMs);
    if (delayMs === 2_000) queueMicrotask(() => clock.advance(2_000));
    return cancel;
  };
  const backend = new DockerBackend(
    dockerConfig(fields),
    context,
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: backendSchedule },
  );
  try {
    const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
    assert.ok(clock.now() < deadline, `expected doctor to finish before ${deadline}, finished at ${clock.now()}`);
    assert.equal(bbAppSignalAborted, true);
    assert.equal(report.ok, true, JSON.stringify(report.checks));
    assert.doesNotMatch(JSON.stringify(report.checks), /The checks took longer than 30 s\./);
    assert.equal(report.checks.find((entry) => entry.id === "image.bbbox/linux:1")?.status, "ok");
    assert.equal(report.checks.find((entry) => entry.id === CHECK)?.status, "ok");
  } finally {
    unblockedBbApp();
  }

  const server = createServer((_req, _res) => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const controller = new AbortController();
    const pending = bbAppDigest(`http://127.0.0.1:${address.port}`, controller.signal);
    controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    await assert.rejects(pending, { name: "TimeoutError" });
  } finally {
    server.close();
  }
});

test("attach and ssh checks appear as skipped when doctor's deadline lands before or during them", { skip: process.platform === "win32" }, async () => {
  const { fake } = setup();
  const dir = tempDir("ssh-timeout");
  const ssh = join(dir, "ssh");
  writeFileSync(ssh, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  let stateDone = false;
  class BeforeSshAbortCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const result = await super.run(args, { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) });
      if (args[0] === "info") stateDone = true;
      if (args[0] === "container" && args[1] === "ls" && stateDone) {
        clock.advanceTo(deadline);
      } else {
        clock.advance(50);
      }
      return result;
    }
  }
  const sshBackend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, host: "ssh://box@docker.example" }),
    testContext(),
    {
      cliReachingAHostAnotherBackendMade: new BeforeSshAbortCli("ssh://box@docker.example", fake.binary),
      ssh,
      readyTimeoutMs: 2_000,
      now: clock.now,
      schedule: clock.schedule,
    },
  );
  const sshReport = await boundedDoctor((bounded, deadlineMs) => sshBackend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.doesNotMatch(JSON.stringify(sshReport.checks), /The checks took longer than 30 s\./);
  const sshCheck = sshReport.checks.find((entry) => entry.id === "docker.ssh");
  assert.equal(sshCheck?.status, "skipped", JSON.stringify(sshReport.checks));
  assert.match(sshCheck.detail, /time limit/i);

  const inFlightClock = createTestClock();
  const inFlightDeadline = inFlightClock.now() + 30_000;
  const sshStartedFile = join(dir, "ssh-started");
  const blockingSsh = join(dir, "ssh-blocking");
  writeFileSync(blockingSsh, `#!/bin/sh\nprintf ok > "${sshStartedFile}"\nexec sleep 60\n`, { mode: 0o755 });
  const inFlightBackend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, host: "ssh://box@docker.example" }),
    testContext(),
    {
      cliReachingAHostAnotherBackendMade: new DockerCli("ssh://box@docker.example", fake.binary),
      ssh: blockingSsh,
      readyTimeoutMs: 2_000,
      now: inFlightClock.now,
      schedule: inFlightClock.schedule,
    },
  );
  const inFlightPending = boundedDoctor((bounded, deadlineMs) => inFlightBackend.doctor(bounded, deadlineMs), 30_000, undefined, inFlightClock);
  await new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      try {
        if (readFileSync(sshStartedFile, "utf8") === "ok") {
          clearInterval(timer);
          resolve();
        }
      } catch {
        if (Date.now() - started > 5_000) {
          clearInterval(timer);
          reject(new Error("blocking ssh stub did not start"));
        }
      }
    }, 10);
  });
  inFlightClock.advanceTo(inFlightDeadline);
  const inFlightReport = await inFlightPending;
  assert.doesNotMatch(JSON.stringify(inFlightReport.checks), /The checks took longer than 30 s\./);
  const inFlightSshCheck = inFlightReport.checks.find((entry) => entry.id === "docker.ssh");
  assert.equal(inFlightSshCheck?.status, "skipped", JSON.stringify(inFlightReport.checks));
  assert.match(inFlightSshCheck.detail, /time limit/i);

  const attachClock = createTestClock();
  const attachDeadline = attachClock.now() + 30_000;
  class BeforeAttachAbortCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      if (args[0] === "info") {
        attachClock.advanceTo(attachDeadline);
        runOptions.signal?.throwIfAborted();
      }
      const result = await super.run(args, { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) });
      attachClock.advance(50);
      return result;
    }
  }
  const baseContext = testContext();
  const attachBackend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, host: "bb:win-host" }),
    {
      ...baseContext,
      machines: {
        name: () => "win-host",
        platform: () => "windows",
        connected: async () => true,
        dockerEndpoint: async () => "tcp://127.0.0.1:2375",
        dockerProbe: async () => ({ endpoint: "tcp://127.0.0.1:2375", attached: true }),
      } as never,
    },
    {
      cliReachingAHostAnotherBackendMade: new BeforeAttachAbortCli("tcp://127.0.0.1:2375", fake.binary),
      readyTimeoutMs: 2_000,
      now: attachClock.now,
      schedule: attachClock.schedule,
    },
  );
  const attachReport = await boundedDoctor((bounded, deadlineMs) => attachBackend.doctor(bounded, deadlineMs), 30_000, undefined, attachClock);
  assert.equal(attachReport.ok, false);
  assert.doesNotMatch(JSON.stringify(attachReport.checks), /The checks took longer than 30 s\./);
  const attachCheck = attachReport.checks.find((entry) => entry.id === "docker.attach");
  assert.equal(attachCheck?.status, "skipped", JSON.stringify(attachReport.checks));
  assert.match(attachCheck.detail, /time limit/i);
});

test("snapshot space budget weights unsampled container runs above one inspection", async () => {
  const { fake } = setup();
  await new DockerBackend(dockerConfig(BACKEND_FIELDS), testContext(), { binary: fake.binary, readyTimeoutMs: 2_000 })
    .acquire(BOX, null, hooks, signal());

  const clock = createTestClock();
  const deadline = clock.now() + 30_000;
  let inSpace = false;
  const { cli } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "image" && args[1] === "inspect") return 1_250;
      if (args[0] === "network" && args[1] === "inspect") return 1_250;
      if (args[0] === "container" && args[1] === "inspect" && args.includes("--size")) {
        inSpace = true;
        clock.advanceTo(deadline - 7_250);
        return 0;
      }
      if (inSpace && args[0] === "run" && args.at(-1) === "df -Pk /space") return 2_500;
      return inSpace ? 1_250 : 50;
    },
  });
  const backend = new DockerBackend(
    dockerConfig(BACKEND_FIELDS),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.ok(clock.now() < deadline, `expected doctor to finish before ${deadline}, finished at ${clock.now()}`);
  assert.ok(!fake.calls().some((args) => args[0] === "volume" && args[1] === "create"));
  const snapshots = report.checks.find((entry) => entry.id === "docker.snapshots");
  assert.equal(snapshots?.status, "skipped", JSON.stringify(snapshots));
  assert.match(snapshots.detail, /time limit/i);
});

test("boundedDoctor keeps a healthy probe passing on a slow GPU one-box host when the probe costs twice an inspect", async () => {
  const cardId = "11111111-1111-1111-1111-111111111111";
  const gpuDevice = `nvidia.com/gpu=GPU-${cardId}`;
  const { fake, fields, path } = setup({
    gpus: [gpuDevice],
    cards: [{ index: 0, uuid: cardId, name: "RTX", totalMiB: 24576, freeMiB: 20000, device: gpuDevice }],
  });
  await new DockerBackend(dockerConfig(fields), testContext(), { binary: fake.binary, readyTimeoutMs: 2_000 })
    .acquire(BOX, null, hooks, signal());

  const clock = createTestClock();
  const start = clock.now();
  const deadline = start + 30_000;
  let passedNetworkInspect = false;
  const { cli, probes } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "image" && args[1] === "inspect" && !passedNetworkInspect) return 1_250;
      if (args[0] === "network" && args[1] === "inspect") {
        passedNetworkInspect = true;
        clock.advanceTo(start + 15_500 - 1_250);
        return 1_250;
      }
      if (args.includes("bbbox-codex-sandbox")) return 2_500;
      if (passedNetworkInspect) return 1_250;
      return 50;
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, gpus: true, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.ok(clock.now() < deadline, `expected doctor to finish before ${deadline}, finished at ${clock.now()}`);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.equal(report.checks.find((entry) => entry.id === CHECK)?.status, "ok");
  const required = probes.find((entry) => entry.mode === "box");
  assert.ok((required?.timeoutMs ?? 0) >= 2_500, `expected >= 2.5 s slice, got ${required?.timeoutMs}`);
});

test("boundedDoctor caps the reserve for later checks even with 100 distinct box containers and deduplicates image layer inspects", async () => {
  const { fake, path } = setup();
  const imagesPath = join(fake.root, "images.json");
  const existing = JSON.parse(readFileSync(imagesPath, "utf8")) as Record<string, Record<string, string>>;
  const imageIds: Record<string, string> = {};
  for (let i = 0; i < 100; i++) {
    const ref = `bbbox/distinct-${i}:1`;
    const imageId = `sha256:${String(i + 1).padStart(64, "0")}`;
    existing[ref] = {};
    imageIds[ref] = imageId;
    const name = `bbbox-bx${String(i).padStart(12, "0")}`;
    const dirPath = join(fake.root, "containers", name);
    mkdirSync(dirPath, { recursive: true });
    writeFileSync(join(dirPath, "config.json"), JSON.stringify({
      Id: `aa${String(i + 1).padStart(62, "0")}`,
      Created: "2026-12-21T12:00:00Z",
      Name: `/${name}`,
      Image: imageId,
      Config: { Labels: { "bbbox.backend": "docker", "bbbox.install": "test", "bbbox.box": `bx${String(i).padStart(12, "0")}` }, Env: [] },
      State: { Status: "running", Running: true, ExitCode: 0 },
      HostConfig: { AutoRemove: false, Privileged: false, NanoCpus: 0, Memory: 0, CpusetCpus: "" },
      NetworkSettings: { Networks: {} },
    }));
  }
  writeFileSync(imagesPath, JSON.stringify(existing));
  writeFileSync(join(fake.root, "image-ids.json"), JSON.stringify(imageIds));

  const clock = createTestClock();
  const { cli, probes } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "--version") return 50;
      if (args.includes("bbbox-codex-sandbox")) return 2_000;
      return 250;
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.equal(report.checks.find((entry) => entry.id === CHECK)?.status, "ok");
  const required = probes.filter((entry) => entry.mode === "box");
  assert.equal(required.length, 3);
  for (const entry of required) {
    assert.ok((entry.timeoutMs ?? 0) >= 3_500, `expected bounded reserve to leave >= 3.5 s per image, got ${entry.timeoutMs}`);
  }

  const sharedFake = setup().fake;
  for (let i = 0; i < 10; i++) {
    const name = `bbbox-shared-${i}`;
    const dirPath = join(sharedFake.root, "containers", name);
    mkdirSync(dirPath, { recursive: true });
    writeFileSync(join(dirPath, "config.json"), JSON.stringify({
      Id: `bb${String(i + 1).padStart(62, "0")}`,
      Created: "2026-12-21T12:00:00Z",
      Name: `/${name}`,
      Image: "bbbox/linux:1",
      Config: { Labels: { "bbbox.backend": "docker", "bbbox.install": "test", "bbbox.box": `bxshared${i}` }, Env: [] },
      State: { Status: "running", Running: true, ExitCode: 0 },
      HostConfig: { AutoRemove: false, Privileged: false, NanoCpus: 0, Memory: 0, CpusetCpus: "" },
      NetworkSettings: { Networks: {} },
    }));
  }
  const sharedBackend = new DockerBackend(dockerConfig(BACKEND_FIELDS), testContext(), { binary: sharedFake.binary, readyTimeoutMs: 2_000 });
  const sharedReport = await sharedBackend.doctor(signal());
  assert.equal(sharedReport.ok, true);
  const layerInspects = sharedFake.calls().filter((args) => args[0] === "image" && args[1] === "inspect" && !args.includes("--format") && args.length === 3 && args[2] === "bbbox/linux:1");
  assert.equal(layerInspects.length, 2, "one inspect for snapshot facts and one deduplicated inspect for all 10 containers");
});

test("doctor gates later checks only when an explicit deadline is passed", async () => {
  const cardId = "11111111-1111-1111-1111-111111111111";
  const gpuDevice = `nvidia.com/gpu=GPU-${cardId}`;
  const { fake } = setup({
    gpus: [gpuDevice],
    cards: [{ index: 0, uuid: cardId, name: "RTX", totalMiB: 24576, freeMiB: 20000, device: gpuDevice }],
  });
  await new DockerBackend(dockerConfig(BACKEND_FIELDS), testContext(), { binary: fake.binary, readyTimeoutMs: 2_000 })
    .acquire(BOX, null, hooks, signal());

  const clock = createTestClock();
  const { cli } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "network" && args[1] === "inspect") return 35_000;
      return 50;
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, gpus: true }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await backend.doctor(signal());
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  for (const id of ["docker.gpus", "docker.snapshots", "docker.snapshot-leftovers", "docker.kept-snapshots", "docker.snapshot-layers", "docker.cpuset", "docker.apparmor", "docker.image-storage"] as const) {
    const check = report.checks.find((entry) => entry.id === id);
    assert.ok(check && check.status !== "skipped", `expected ${id} not skipped without explicit deadline: ${JSON.stringify(check)}`);
  }
});

test("boundedDoctor skips kept-snapshots cleanly when a hanging probe leaves no time for kept snapshots", async () => {
  const { fake, fields, path } = setup();
  fake.withIdentityReset("bbbox/linux:1");
  const state = world({
    backend: (kv) => new DockerBackend(dockerConfig(fields), testContext(kv, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }),
  });
  const box = await readyBox(state);
  const taken = (await state.snapshots.take(COMMAND, box, standing(box), { name: "saved" })).snapshot!;
  await state.snapshots.keep(COMMAND, standing(box), taken.id, { days: 7 });
  await state.boxes.release(box.threadId, box.id, "done with it");

  const clock = createTestClock();
  const start = clock.now();
  const deadline = start + 30_000;
  let passedNetworkInspect = false;
  const { cli } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    hangMode: "box",
    hangImage: "bbbox/linux:1",
    stepMs: (args) => {
      if (args[0] === "image" && args[1] === "inspect" && !passedNetworkInspect) return 1_000;
      if (args[0] === "network" && args[1] === "inspect") {
        passedNetworkInspect = true;
        clock.advanceTo(start + 12_000 - 1_000);
        return 1_000;
      }
      if (passedNetworkInspect) return 1_000;
      return 50;
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(new MemoryStorage(), "test", { id: "fake" }),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.ok(clock.now() < deadline, `expected doctor to finish before ${deadline}, finished at ${clock.now()}`);
  assert.equal(report.checks.find((entry) => entry.id === CHECK)?.status, "fail");
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshot-leftovers")?.status, "ok");
  assert.equal(report.checks.find((entry) => entry.id === "docker.snapshot-layers")?.status, "ok");
  const kept = report.checks.find((entry) => entry.id === "docker.kept-snapshots");
  assert.equal(kept?.status, "skipped", JSON.stringify(kept));
  assert.match(kept.detail, /time limit/i);
});

test("leftover probe removal removes each expired probe separately and keeps a busy probe in doctor's container state", async () => {
  const baseMs = Date.UTC(2026, 11, 21, 12, 0, 0);
  const { fake, fields } = setup({
    systemTime: new Date(baseMs).toISOString(),
    failRemoveMatching: "bbbox-sandbox-probe-busy",
  });
  const danglingId = "sha256:" + "d".repeat(64);
  writeFileSync(join(fake.root, "dangling-images.json"), JSON.stringify({
    [danglingId]: { "bbbox.image-version": "1", "bbbox.image-record": JSON.stringify({ build: "build.20261221-old" }) },
  }));

  const seedExpired = (name: string, idHex: string, image: string) => {
    const dirPath = join(fake.root, "containers", name);
    mkdirSync(dirPath, { recursive: true });
    writeFileSync(join(dirPath, "config.json"), JSON.stringify({
      Id: idHex.padEnd(64, "0"),
      Created: new Date(baseMs - 180_000).toISOString(),
      Name: `/${name}`,
      Image: image,
      Config: { Labels: { "bbbox.backend": "docker", "bbbox.install": "test", "bbbox.sandbox-probe": "test" }, Env: [] },
      State: { Status: "created", Running: false, ExitCode: 0 },
      HostConfig: { AutoRemove: true, Privileged: false, NanoCpus: 0, Memory: 0, CpusetCpus: "" },
      NetworkSettings: { Networks: {} },
    }));
  };
  seedExpired("bbbox-sandbox-probe-gone", "1111", "bbbox/linux:1");
  seedExpired("bbbox-sandbox-probe-busy", "2222", danglingId);
  seedExpired("bbbox-sandbox-probe-clean", "3333", "bbbox/linux:1");

  const rmCalls: string[][] = [];
  class PartialRmCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      if (args[0] === "container" && args[1] === "rm") {
        rmCalls.push([...args]);
        if (args.includes("1111".padEnd(64, "0"))) {
          return { exitCode: 1, stdout: "", stdoutTruncated: false, stderr: `Error response from daemon: No such container: ${"1111".padEnd(64, "0")}`, timedOut: false };
        }
      }
      if (args[0] === "container" && args[1] === "ls" && args.some((arg) => arg.startsWith("ancestor="))) {
        return { exitCode: 1, stdout: "", stdoutTruncated: false, stderr: "ancestor filter failed", timedOut: false };
      }
      return super.run(args, runOptions);
    }
  }
  const backend = new DockerBackend(
    dockerConfig(fields),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new PartialRmCli(null, fake.binary), readyTimeoutMs: 2_000, now: () => baseMs },
  );
  const report = await backend.doctor(signal());
  assert.equal(rmCalls.length, 3);
  assert.ok(rmCalls.every((args) => args.length === 4), JSON.stringify(rmCalls));
  assert.ok(fake.containers().includes("bbbox-sandbox-probe-busy"));
  assert.ok(!fake.containers().includes("bbbox-sandbox-probe-clean"));
  const storage = report.checks.find((entry) => entry.id === "docker.image-storage");
  assert.ok(storage, JSON.stringify(report.checks));
  assert.match(storage.detail, /used by container bbbox-sandbox-probe-busy/);
});

test("AppArmor and LXCFS report that no box image is on the host before checking the remaining time budget", async () => {
  for (const mode of ["unconfigured", "missing-on-host"] as const) {
    const { fake } = setup({ apparmor: true });
    if (mode === "missing-on-host") {
      writeFileSync(join(fake.root, "images.json"), JSON.stringify({}));
    }
    const clock = createTestClock();
    const deadline = clock.now() + 30_000;
    const { cli } = controlledDoctorCli(fake, {
      advance: (ms) => clock.advance(ms),
      stepMs: (args) => {
        if (args[0] === "network" && args[1] === "inspect") {
          clock.advanceTo(deadline - 200);
          return 0;
        }
        return 50;
      },
    });
    const baseConfig = dockerConfig(BACKEND_FIELDS);
    const config = mode === "unconfigured"
      ? { ...baseConfig, images: { linux: null, "linux-desktop": null, "linux-desktop-cpu": null, "linux-desktop-wayland-cpu": null } }
      : baseConfig;
    const backend = new DockerBackend(
      config,
      testContext(),
      { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
    );
    const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
    const apparmor = report.checks.find((entry) => entry.id === "docker.apparmor");
    const lxcfs = report.checks.find((entry) => entry.id === "docker.lxcfs");
    assert.equal(apparmor?.status, "skipped", `${mode}: ${JSON.stringify(apparmor)}`);
    assert.match(apparmor.detail, /Skipped until a box image is on the host/);
    assert.doesNotMatch(apparmor.detail, /time limit/i);
    assert.equal(lxcfs?.status, "skipped", `${mode}: ${JSON.stringify(lxcfs)}`);
    assert.match(lxcfs.detail, /Skipped until a box image is on the host/);
    assert.doesNotMatch(lxcfs.detail, /time limit/i);
  }
});

test("doctor fails a GPU backend with no CDI devices even when remaining time is below the GPU container budget", async () => {
  const { fake, path } = setup({ gpus: [] });
  const clock = createTestClock();
  let stateLsSeen = false;
  const { cli } = controlledDoctorCli(fake, {
    advance: (ms) => clock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "--version") return 50;
      if (args[0] === "info") return 2_000;
      if (args[0] === "container" && args[1] === "ls" && !stateLsSeen) {
        stateLsSeen = true;
        return 0;
      }
      if (args[0] === "container" && args[1] === "run") return 4_500;
      if (args[0] === "run") return 4_500;
      return 2_000;
    },
  });
  const backend = new DockerBackend(
    dockerConfig({ privileged: false, gpus: true, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: cli, readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.equal(report.ok, false, JSON.stringify(report.checks));
  assert.equal(report.checks.find((entry) => entry.id === CHECK)?.status, "ok");
  const gpus = report.checks.find((entry) => entry.id === "docker.gpus");
  assert.equal(gpus?.status, "fail", JSON.stringify(gpus));
  assert.match(gpus.detail, /lists no NVIDIA card as a CDI device/);

  const tightFake = setup({ gpus: [] }).fake;
  const tightClock = createTestClock();
  const tightDeadline = tightClock.now() + 30_000;
  const { cli: tightCli } = controlledDoctorCli(tightFake, {
    advance: (ms) => tightClock.advance(ms),
    stepMs: (args) => {
      if (args[0] === "image" && args[1] === "inspect") return 2_000;
      if (args[0] === "network" && args[1] === "inspect") {
        tightClock.advanceTo(tightDeadline - 4_450);
        return 0;
      }
      return 50;
    },
  });
  const tightBackend = new DockerBackend(
    dockerConfig({ ...BACKEND_FIELDS, gpus: true }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: tightCli, readyTimeoutMs: 2_000, now: tightClock.now, schedule: tightClock.schedule },
  );
  const tightReport = await boundedDoctor((bounded, deadlineMs) => tightBackend.doctor(bounded, deadlineMs), 30_000, undefined, tightClock);
  assert.equal(tightReport.ok, false, JSON.stringify(tightReport.checks));
  const tightGpus = tightReport.checks.find((entry) => entry.id === "docker.gpus");
  assert.equal(tightGpus?.status, "fail", JSON.stringify(tightGpus));
  assert.match(tightGpus.detail, /lists no NVIDIA card as a CDI device/);
});

test("boundedDoctor skips keptCount when it cannot affect the sandbox reserve so healthy required probes keep their time", async () => {
  const { fake, path } = setup();
  const clock = createTestClock();
  let stateLsSeen = false;
  const probes: RecordedProbe[] = [];

  class SlowHealthyProbeCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const guarded = { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) };
      if (args.includes("bbbox-codex-sandbox")) {
        const mode = args.at(-1) ?? "";
        const image = args[args.indexOf("-c") - 1] ?? "";
        probes.push({ mode, image, timeoutMs: runOptions.timeoutMs });
        if (runOptions.timeoutMs !== undefined && runOptions.timeoutMs < 4_600) {
          clock.advance(runOptions.timeoutMs);
          return { exitCode: null, stdout: "", stdoutTruncated: false, stderr: "", timedOut: true };
        }
        const result = await super.run(args, guarded);
        clock.advance(4_600);
        return result;
      }
      const result = await super.run(args, guarded);
      if (args[0] === "--version") clock.advance(50);
      else if (args[0] === "info") clock.advance(2_300);
      else if (args[0] === "container" && args[1] === "ls" && !stateLsSeen) stateLsSeen = true;
      else clock.advance(2_300);
      return result;
    }
  }

  const backend = new DockerBackend(
    dockerConfig({ privileged: false, gpus: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new SlowHealthyProbeCli(null, fake.binary), readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "ok", JSON.stringify(check));
  const required = probes.filter((entry) => entry.mode === "box");
  assert.equal(required.length, 3);
  assert.equal(required[0]?.timeoutMs, 5_216);
  for (const image of ["bbbox/linux:1", "bbbox/linux-desktop:1", "bbbox/linux-desktop-wayland:1"]) {
    assert.match(check.detail, new RegExp(`${image.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: Network-isolated Bubblewrap: Ran with fresh procfs\\.`));
  }
  const keptQuery = fake.calls().find((args) => args[0] === "image" && args[1] === "ls" && args.some((arg) => arg.includes("bbbox-kept")));
  assert.equal(keptQuery, undefined, "keptCount must not run when it cannot affect the sandbox reserve");
});

test("deferring expired leftover probe removal keeps three healthy required probes passing on a slow host", async () => {
  const baseMs = Date.UTC(2026, 11, 21, 12, 0, 0);
  const { fake, path } = setup({ systemTime: new Date(baseMs).toISOString() });
  const seedExpired = (name: string, idHex: string) => {
    const dirPath = join(fake.root, "containers", name);
    mkdirSync(dirPath, { recursive: true });
    writeFileSync(join(dirPath, "config.json"), JSON.stringify({
      Id: idHex.padEnd(64, "0"),
      Created: new Date(baseMs - 180_000).toISOString(),
      Name: `/${name}`,
      Image: "bbbox/linux:1",
      Config: { Labels: { "bbbox.backend": "docker", "bbbox.install": "test", "bbbox.sandbox-probe": "test" }, Env: [] },
      State: { Status: "created", Running: false, ExitCode: 0 },
      HostConfig: { AutoRemove: true, Privileged: false, NanoCpus: 0, Memory: 0, CpusetCpus: "" },
      NetworkSettings: { Networks: {} },
    }));
  };
  seedExpired("bbbox-sandbox-probe-stale1", "aaaa");
  seedExpired("bbbox-sandbox-probe-stale2", "bbbb");

  const clock = createTestClock(baseMs);
  let stateLsSeen = false;
  const probes: RecordedProbe[] = [];

  class SlowLeftoverCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const guarded = { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) };
      if (args.includes("bbbox-codex-sandbox")) {
        const mode = args.at(-1) ?? "";
        const image = args[args.indexOf("-c") - 1] ?? "";
        probes.push({ mode, image, timeoutMs: runOptions.timeoutMs });
        if (runOptions.timeoutMs !== undefined && runOptions.timeoutMs < 4_200) {
          clock.advance(runOptions.timeoutMs);
          return { exitCode: null, stdout: "", stdoutTruncated: false, stderr: "", timedOut: true };
        }
        const result = await super.run(args, guarded);
        clock.advance(4_200);
        return result;
      }
      const result = await super.run(args, guarded);
      if (args[0] === "--version") clock.advance(50);
      else if (args[0] === "info") clock.advance(2_000);
      else if (args[0] === "container" && args[1] === "ls" && !stateLsSeen) stateLsSeen = true;
      else clock.advance(2_000);
      return result;
    }
  }

  const backend = new DockerBackend(
    dockerConfig({ privileged: false, gpus: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new SlowLeftoverCli(null, fake.binary), readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "ok", JSON.stringify(check));
  const required = probes.filter((entry) => entry.mode === "box");
  assert.equal(required.length, 3);
  assert.ok((required[0]?.timeoutMs ?? 0) >= 4_200, `expected >= 4.2 s first slice, got ${required[0]?.timeoutMs}`);
  assert.deepEqual(fake.containers(), []);
});

test("cold first required Bubblewrap probe can borrow from optional kept-snapshot reserve while kept-snapshots still passes", async () => {
  const { fake, fields, path } = setup();
  fake.withIdentityReset("bbbox/linux:1");
  const state = world({
    backend: (kv) => new DockerBackend(dockerConfig(fields), testContext(kv, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }),
  });
  const box = await readyBox(state);
  for (const name of ["saved-one", "saved-two", "saved-three"]) {
    const taken = (await state.snapshots.take(COMMAND, box, standing(box), { name })).snapshot!;
    await state.snapshots.keep(COMMAND, standing(box), taken.id, { days: 7 });
  }
  await state.boxes.release(box.threadId, box.id, "done with it");

  const clock = createTestClock();
  let stateLsSeen = false;
  let requiredRunCount = 0;
  const probes: RecordedProbe[] = [];

  class ColdFirstStartCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const guarded = { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) };
      if (args.includes("bbbox-codex-sandbox")) {
        const mode = args.at(-1) ?? "";
        const image = args[args.indexOf("-c") - 1] ?? "";
        probes.push({ mode, image, timeoutMs: runOptions.timeoutMs });
        const costMs = mode === "box" && requiredRunCount++ === 0 ? 4_500 : 1_500;
        if (runOptions.timeoutMs !== undefined && runOptions.timeoutMs < costMs) {
          clock.advance(runOptions.timeoutMs);
          return { exitCode: null, stdout: "", stdoutTruncated: false, stderr: "", timedOut: true };
        }
        const result = await super.run(args, guarded);
        clock.advance(costMs);
        return result;
      }
      const result = await super.run(args, guarded);
      if (args[0] === "--version") clock.advance(50);
      else if (args[0] === "info") clock.advance(750);
      else if (args[0] === "container" && args[1] === "ls" && !stateLsSeen) stateLsSeen = true;
      else clock.advance(750);
      return result;
    }
  }

  const backend = new DockerBackend(
    dockerConfig({ privileged: false, gpus: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(new MemoryStorage(), "test", { id: "fake" }),
    { cliReachingAHostAnotherBackendMade: new ColdFirstStartCli(null, fake.binary), readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "ok", JSON.stringify(check));
  const required = probes.filter((entry) => entry.mode === "box");
  assert.equal(required.length, 3);
  assert.ok((required[0]?.timeoutMs ?? 0) >= 4_500, `expected >= 4.5 s first slice, got ${required[0]?.timeoutMs}`);
  const kept = report.checks.find((entry) => entry.id === "docker.kept-snapshots");
  assert.equal(kept?.status, "ok", JSON.stringify(kept));
  assert.match(kept.detail, /3 snapshots are kept/);
});

test("boundedDoctor keeps main's reserve for an unsampled container run on a one-box host so a 4.3 s first probe passes", async () => {
  const { fake, fields, path } = setup();
  await new DockerBackend(dockerConfig(fields), testContext(), { binary: fake.binary, readyTimeoutMs: 2_000 })
    .acquire(BOX, null, hooks, signal());

  const clock = createTestClock();
  let stateLsSeen = false;
  let requiredRunCount = 0;
  const probes: RecordedProbe[] = [];

  class OneBoxSlowFirstProbeCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const guarded = { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) };
      if (args.includes("bbbox-codex-sandbox")) {
        const mode = args.at(-1) ?? "";
        const image = args[args.indexOf("-c") - 1] ?? "";
        probes.push({ mode, image, timeoutMs: runOptions.timeoutMs });
        const costMs = mode === "box" && requiredRunCount++ === 0 ? 4_300 : 1_500;
        if (runOptions.timeoutMs !== undefined && runOptions.timeoutMs < costMs) {
          clock.advance(runOptions.timeoutMs);
          return { exitCode: null, stdout: "", stdoutTruncated: false, stderr: "", timedOut: true };
        }
        const result = await super.run(args, guarded);
        clock.advance(costMs);
        return result;
      }
      const result = await super.run(args, guarded);
      if (args[0] === "--version") clock.advance(50);
      else if (args[0] === "info") clock.advance(750);
      else if (args[0] === "container" && args[1] === "ls" && !stateLsSeen) stateLsSeen = true;
      else clock.advance(750);
      return result;
    }
  }

  const backend = new DockerBackend(
    dockerConfig({ privileged: false, gpus: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(),
    { cliReachingAHostAnotherBackendMade: new OneBoxSlowFirstProbeCli(null, fake.binary), readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "ok", JSON.stringify(check));
  const required = probes.filter((entry) => entry.mode === "box");
  assert.equal(required.length, 3);
  assert.ok((required[0]?.timeoutMs ?? 0) >= 4_300, `expected >= 4.3 s first slice, got ${required[0]?.timeoutMs}`);
});

test("boundedDoctor holds back no kept-snapshot reserve from required probes when a later image takes 4.8 s", async () => {
  const { fake, fields, path } = setup();
  fake.withIdentityReset("bbbox/linux:1");
  const state = world({
    backend: (kv) => new DockerBackend(dockerConfig(fields), testContext(kv, "test", { id: "fake" }), { binary: fake.binary, readyTimeoutMs: 2_000 }),
  });
  const box = await readyBox(state);
  for (const name of ["saved-one", "saved-two", "saved-three"]) {
    const taken = (await state.snapshots.take(COMMAND, box, standing(box), { name })).snapshot!;
    await state.snapshots.keep(COMMAND, standing(box), taken.id, { days: 7 });
  }
  await state.boxes.release(box.threadId, box.id, "done with it");

  const clock = createTestClock();
  let stateLsSeen = false;
  const runCosts = [3_300, 4_800, 1_500];
  let requiredRunCount = 0;
  const probes: RecordedProbe[] = [];

  class SlowSecondProbeCli extends DockerCli {
    override async run(args: readonly string[], runOptions: RunOptions = {}): Promise<DockerResult> {
      const guarded = { ...runOptions, timeoutMs: Math.max(runOptions.timeoutMs ?? 0, TEST_PROCESS_GUARD_MS) };
      if (args.includes("bbbox-codex-sandbox")) {
        const mode = args.at(-1) ?? "";
        const image = args[args.indexOf("-c") - 1] ?? "";
        probes.push({ mode, image, timeoutMs: runOptions.timeoutMs });
        const costMs = mode === "box" ? (runCosts[requiredRunCount++] ?? 1_500) : 1_500;
        if (runOptions.timeoutMs !== undefined && runOptions.timeoutMs < costMs) {
          clock.advance(runOptions.timeoutMs);
          return { exitCode: null, stdout: "", stdoutTruncated: false, stderr: "", timedOut: true };
        }
        const result = await super.run(args, guarded);
        clock.advance(costMs);
        return result;
      }
      const result = await super.run(args, guarded);
      if (args[0] === "--version") clock.advance(50);
      else if (args[0] === "info") clock.advance(750);
      else if (args[0] === "container" && args[1] === "ls" && !stateLsSeen) stateLsSeen = true;
      else clock.advance(750);
      return result;
    }
  }

  const backend = new DockerBackend(
    dockerConfig({ privileged: false, gpus: false, "sandbox-seccomp-profile": path, "sandbox-apparmor-profile": PROFILE }),
    testContext(new MemoryStorage(), "test", { id: "fake" }),
    { cliReachingAHostAnotherBackendMade: new SlowSecondProbeCli(null, fake.binary), readyTimeoutMs: 2_000, now: clock.now, schedule: clock.schedule },
  );
  const report = await boundedDoctor((bounded, deadlineMs) => backend.doctor(bounded, deadlineMs), 30_000, undefined, clock);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  const check = report.checks.find((entry) => entry.id === CHECK);
  assert.equal(check?.status, "ok", JSON.stringify(check));
  const required = probes.filter((entry) => entry.mode === "box");
  assert.equal(required.length, 3);
  assert.ok((required[1]?.timeoutMs ?? 0) >= 4_800, `expected >= 4.8 s second slice, got ${required[1]?.timeoutMs}`);
  const kept = report.checks.find((entry) => entry.id === "docker.kept-snapshots");
  assert.equal(kept?.status, "ok", JSON.stringify(kept));
  assert.match(kept.detail, /3 snapshots are kept/);
});
