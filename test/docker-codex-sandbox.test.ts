import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { DockerBackend } from "../src/backends/docker/backend.ts";
import { DockerCli } from "../src/backends/docker/cli.ts";
import { codexSandboxArgs, requireMatchingCodexSandbox } from "../src/backends/docker/codex-sandbox.ts";
import { parseDockerPart } from "../src/backends/docker/config.ts";
import type { AcquireHooks, BoxIdentity, FieldValue } from "../src/backends/types.ts";
import { dockerConfig, fakeDockerHost } from "./fake-docker.ts";
import { tempDir, testContext } from "./helpers.ts";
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
const CLAUDE_PROBE = ["--unshare-user", "--unshare-net", "--dev-bind", "/", "/", "--", "socat", "-V"].join(" ");
const CLAUDE_ISOLATION = ISOLATION.filter((arg) => arg !== "--unshare-ipc");
const CLAUDE_WITH_PROC = [...CLAUDE_ISOLATION, "--proc", "/proc", "--", "/bin/true"].join(" ");
const CLAUDE_WITHOUT_PROC = [...CLAUDE_ISOLATION, "--", "/bin/true"].join(" ");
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

test("recovery cannot verify a client file that vanished", async () => {
  const { fake, make, path } = setup();
  const previous = await make().acquire(BOX, null, hooks, signal());
  const cli = new DockerCli(null, fake.binary);
  const [container] = await cli.inspect([previous.ref], signal());
  assert.ok(container);
  const profiles = { seccomp: path, apparmor: PROFILE };
  unlinkSync(path);
  await assert.rejects(requireMatchingCodexSandbox(cli, container, profiles, signal()), /seccomp policy cannot be checked/);
});

test("a padded seccomp file that Docker accepts on create also works on recovery", async () => {
  const { fake, make, path } = setup();
  writeFileSync(path, PADDED_POLICY);
  const backend = make();
  const previous = await backend.acquire(BOX, null, hooks, signal());
  const created = fake.inspect(previous.ref);
  assert.deepEqual(created.HostConfig.SecurityOpt, [`seccomp=${JSON.stringify(POLICY)}`, `apparmor=${PROFILE}`]);
  const recovered = await backend.acquire(BOX, previous, hooks, signal());
  assert.equal(fake.inspect(recovered.ref).Id, created.Id);
});

test("Docker splits truncated multi-container inspect output without splitting normal calls", async () => {
  const fake = fakeDockerHost();
  const large = `seccomp=${JSON.stringify({ ...POLICY, comment: "x".repeat(900 * 1024) })}`;
  const refs = Array.from({ length: 10 }, (_, index) => `box-${index}`);
  for (const [index, ref] of refs.entries()) {
    const dir = join(fake.root, "containers", ref);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      Id: (index + 1).toString(16).padStart(64, "0"), Name: `/${ref}`,
      Config: { Labels: { "bbbox.install": "test" } },
      HostConfig: { Privileged: false, SecurityOpt: [large, `apparmor=${PROFILE}`] },
    }));
  }
  const cli = new DockerCli(null, fake.binary);
  const inspected = await cli.list({ "bbbox.install": "test" }, signal());
  assert.deepEqual(inspected.map(({ name }) => name).sort(), refs);
  assert.ok(inspected.every(({ securityOptions }) => securityOptions?.includes(large)));

  const inspectCalls = () => fake.calls().filter((args) => args[0] === "container" && args[1] === "inspect");
  assert.deepEqual(inspectCalls().map((args) => args.length - 2), [10, 5, 5]);
  assert.deepEqual((await cli.inspect(refs.slice(0, 2), signal())).map(({ name }) => name), refs.slice(0, 2));
  assert.deepEqual(inspectCalls().map((args) => args.length - 2), [10, 5, 5, 2]);
});

test("Docker retries a single large inspect with a bounded larger capture", async () => {
  const { fake, path } = setup();
  const dir = join(fake.root, "containers", "big");
  mkdirSync(dir, { recursive: true });
  const putPolicy = (commentMiB: number) => {
    const policy = JSON.stringify({ ...POLICY, comment: "x".repeat(commentMiB * 1024 * 1024) });
    writeFileSync(path, policy);
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      Id: "b".repeat(64), Name: "/big",
      Config: { Labels: { "bbbox.sandbox-apparmor": PROFILE } },
      HostConfig: { Privileged: false, SecurityOpt: ["seccomp=" + policy, "apparmor=" + PROFILE] },
    }));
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

test("doctor tries the configured profiles as box, offline, and requires a confirmed result", async () => {
  const { fake, make, path } = setup();
  const backend = make();
  const check = async () => {
    const report = await backend.doctor(signal());
    const found = report.checks.find((entry) => entry.id === CHECK);
    assert.ok(found);
    return found;
  };
  assert.equal((await check()).status, "ok");
  const probe = fake.calls().find((args) => args.includes("bbbox-codex-sandbox"));
  assert.ok(probe);
  assert.deepEqual(probe.slice(0, 11), ["container", "run", "--rm", "--pull", "never", "--network", "none", "--user", "box", "--entrypoint", "/bin/sh"]);
  assert.deepEqual(options(probe), [`seccomp=${path}`, `apparmor=${PROFILE}`]);
  assertUnprivileged(probe);
  assert.deepEqual(readFileSync(join(fake.root, "bwrap-attempts"), "utf8").trim().split("\n"), [
    PROBE_WITH_PROC.join(" "), CLAUDE_PROBE, CLAUDE_WITH_PROC,
  ]);

  for (const [host, reason] of [
    [{ sandboxMissing: true }, /Bubblewrap \(bwrap\) is missing/],
    [{ sandboxMissing: false, sandboxError: "bwrap: creating namespaces: Operation not permitted" }, /Operation not permitted/],
    [{ apparmor: false, sandboxError: null }, /AppArmor profile .* is not enforcing/],
    [{ apparmor: true, sandboxNoSeccomp: true }, /Seccomp filter mode is not active/],
    [{ sandboxNoSeccomp: false, sandboxMissingSocat: true }, /socat is missing.*Claude Code/],
    [{ sandboxMissingSocat: false, sandboxDropsOutput: true }, /ended without confirming/],
  ] as const) {
    fake.set(host);
    const failed = await check();
    assert.equal(failed.status, "fail");
    assert.match(failed.detail, reason);
    assert.match(failed.fix ?? "", /where the Docker CLI runs.*on the Docker host/);
  }

  writeFileSync(path, "not JSON");
  assert.match((await check()).detail, /opening seccomp profile.*failed/);
});

for (const mount of ["/proc", "/newroot/proc"]) {
  for (const reason of ["Operation not permitted", "Permission denied", "Invalid argument"]) {
    test(`a fresh procfs mount failure permits a retry without changing namespaces or other mounts: ${mount}: ${reason}`, async () => {
      const { fake, make } = setup({ sandboxProcError: `bwrap: Can't mount proc on ${mount}: ${reason}` });
      const backend = make();
      const report = await backend.doctor(signal());
      const check = report.checks.find((each) => each.id === CHECK);
      assert.ok(check);
      assert.equal(check.status, "warn", check.detail);
      assert.match(check.detail, /used the container's existing procfs/i);
      await backend.acquire(BOX, null, hooks, signal());
      assert.deepEqual(readFileSync(join(fake.root, "bwrap-attempts"), "utf8").trim().split("\n"), [
        PROBE_WITH_PROC.join(" "), PROBE_WITHOUT_PROC.join(" "), CLAUDE_PROBE, CLAUDE_WITH_PROC, CLAUDE_WITHOUT_PROC,
        PROBE_WITH_PROC.join(" "), PROBE_WITHOUT_PROC.join(" "), CLAUDE_PROBE, CLAUDE_WITH_PROC, CLAUDE_WITHOUT_PROC,
      ]);
      assert.equal(fake.calls().filter((args) => args[0] === "container" && args[1] === "create").length, 1);
    });
  }
}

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

test("a Claude Code trial denial fails acquire after the Codex probe passed", async () => {
  const { fake, make } = setup({ sandboxClaudeError: "bwrap: No permissions to create new namespace" });
  await assert.rejects(make().acquire(BOX, null, hooks, signal()), /No permissions to create new namespace.*Claude Code.*trial/);
  assert.deepEqual(readFileSync(join(fake.root, "bwrap-attempts"), "utf8").trim().split("\n"), [
    PROBE_WITH_PROC.join(" "), CLAUDE_PROBE,
  ]);
  assert.deepEqual(fake.containers(), []);
});

test("doctor and acquire fail if only the Claude Code Bash namespace combination is denied", async () => {
  const { fake, make } = setup({ sandboxClaudeBashError: "bwrap: creating namespaces: Operation not permitted" });
  const backend = make();
  const report = await backend.doctor(signal());
  const check = report.checks.find((each) => each.id === CHECK);
  assert.ok(check);
  assert.equal(check.status, "fail");
  const why = /creating namespaces: Operation not permitted.*Claude Code Bash/;
  assert.match(check.detail, why);
  await assert.rejects(backend.acquire(BOX, null, hooks, signal()), why);
  assert.deepEqual(readFileSync(join(fake.root, "bwrap-attempts"), "utf8").trim().split("\n"), [
    PROBE_WITH_PROC.join(" "), CLAUDE_PROBE, CLAUDE_WITH_PROC,
    PROBE_WITH_PROC.join(" "), CLAUDE_PROBE, CLAUDE_WITH_PROC,
  ]);
  assert.deepEqual(fake.containers(), []);
});

test("doctor warns when only Claude Code Bash cannot mount fresh procfs", async () => {
  const { make } = setup({ sandboxClaudeProcError: PROC_DENIAL });
  const report = await make().doctor(signal());
  const check = report.checks.find((each) => each.id === CHECK);
  assert.ok(check);
  assert.equal(check.status, "warn");
  assert.match(check.detail, /Claude Code's default sandbox may fail/);
  assert.match(check.fix ?? "", /enableWeakerNestedSandbox.*process/);
});

test("a policy denial fails acquire, removes the failed box and does not retry without the profiles", async () => {
  const { fake, make } = setup({ sandboxError: "bwrap: Failed to make / slave: Permission denied" });
  await assert.rejects(make().acquire(BOX, null, hooks, signal()), /Permission denied.*seccomp file where the Docker CLI runs/);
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
  await assert.rejects(make(dockerConfig(BACKEND_FIELDS)).start(guest, signal()), /AppArmor profile .* is not enforcing/);
  assert.equal(fake.inspect(guest.ref).State.Status, "exited");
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
  await assert.rejects(make().acquire(BOX, previous, hooks, signal()), /made without the configured Codex sandbox profiles/);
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
      /existing container.*seccomp/i,
    );
    assert.ok(!fake.calls().slice(before).some((args) => args[0] === "container" && args[1] === "start"));
    assert.deepEqual(fake.containers(), []);
  });
}

test("resuming accepts the same seccomp JSON at a different path with different whitespace", async () => {
  const { fake, make, fields, path } = setup();
  const policy = { ...POLICY, syscalls: [{ names: ["read"], action: "SCMP_ACT_ALLOW" }] };
  const spellWithEscape = (json: string) => json.replace('"read"', '"\\u0072ead"');
  const compact = spellWithEscape(JSON.stringify(policy));
  writeFileSync(path, compact);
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
    await assert.rejects(make().acquire(BOX, previous, hooks, signal()), /existing container.*(profiles|seccomp)/i);
    assert.ok(!fake.calls().slice(before).some((args) => args[0] === "container" && args[1] === "start"));
  });
}

test("resuming refuses a previously opted-in container when the profiles are removed", async () => {
  const { fake, make } = setup();
  const previous = await make().acquire(BOX, null, hooks, signal());
  const before = fake.calls().length;
  await assert.rejects(make(dockerConfig(BACKEND_FIELDS)).acquire(BOX, previous, hooks, signal()), /existing container.*profiles/i);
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
