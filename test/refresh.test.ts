import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { pinsDigest, type ImageRecord } from "../src/backends/images.ts";
import { ALREADY_REMOVED, BackendError, type BackendImages, type ImageBox, type ImageBuild } from "../src/backends/types.ts";
import { buildScript, recordChecks, refreshImage, trialCheck, windowsRecord } from "../src/core/refresh.ts";
import { resolveVersions, type FetchText } from "../src/backends/versions.ts";
import { TransportError, type CommandTransport, type RunResult } from "../src/transports/types.ts";
import { tempDir } from "./helpers.ts";

const SETUP = fileURLToPath(new URL("../setup/", import.meta.url));
const APP = "a".repeat(64);

const record = (build: string, tools: Record<string, string>, changes: Partial<ImageRecord> = {}): ImageRecord => ({
  contract: 1,
  image: "standard",
  kind: "linux",
  arch: "x86_64",
  build,
  built: "2026-10-03T02:15:00Z",
  base: null,
  os: "Ubuntu 24.04.5 LTS",
  aptSnapshot: "20261003T000000Z",
  pins: "p".repeat(64),
  bbApp: APP,
  tools,
  nvidia: null,
  layer: null,
  sizeGiB: 2.4,
  devices: null,
  ...changes,
});
const OLD = record("build.20260926-060000-a1b2", { node: "24.21.0", "claude-code": "2.1.283" });
const CURRENT: ImageBuild = { ref: "9100", image: "standard", kind: "linux", build: OLD.build, record: OLD, current: true };

/**
 * Image operations on a fake backend that record what happens, with boxes
 * that answer the build script, the kind's check and BB's app, and a clock
 * that a box from the new build moves on by `slowerMs` more.
 */
function fake(options: { buildExit?: number; check?: string; app?: string; captured?: ImageRecord; slowerMs?: number; stalls?: number[]; full?: number; steps?: boolean } = {}) {
  // Each box's own stall, in the order the boxes are made, as a host's SSH can have one.
  const stalls = [...(options.stalls ?? [])];
  let full = options.full ?? 0;
  const events: string[] = [];
  let clock = 0;
  let next = 7000;
  const written = new Map<string, Uint8Array>();
  const command = (ref: string): CommandTransport => ({
    probe: async () => true,
    run: async (script) => {
      events.push(`run ${ref} ${script.includes("bb-box-check-headless") ? "check" : script.includes("host-artifact") ? "app" : script}`);
      // A check that is an echo prints what it echoes.
      const echoed = /^echo '(.*)'$/.exec(script)?.[1];
      const stdout = echoed !== undefined ? `${echoed}\n` : script.includes("bb-box-check") ? (options.check ?? "docker stopped after boot   ok   docker.socket active\nservices   ok   ssh\n") : script.includes("host-artifact") ? `${options.app ?? APP}\n` : "";
      return { exitCode: 0, stdout, stderr: "", timedOut: false, truncated: false, durationMs: 1 } satisfies RunResult;
    },
    stream: async (script, { onOutput }) => {
      events.push(`stream ${ref}`);
      assert.match(script, /customize-base\.sh/);
      onOutput(new TextEncoder().encode("fetched claude\ninstalled claude-code 2.1.288 in /opt/bb-box-tools/claude-code-2.1.288\n"), "stdout");
      onOutput(new TextEncoder().encode("finalize: done (linux)"), "stderr");
      return { exitCode: options.buildExit ?? 0, timedOut: false };
    },
    writeFile: async (path, data) => {
      events.push(`write ${ref} ${path}`);
      written.set(path, data);
    },
    readFile: async () => new Uint8Array(),
  });
  const images: BackendImages = {
    list: async () => ({ builds: [CURRENT], boxes: [] }),
    box: async (build, label) => {
      // The backend has no room for its first `full` boxes, as when threads' boxes take a Mac's two macOS slots.
      if (full-- > 0) throw new BackendError("no_capacity", "mac1 already runs as many VMs as macOS allows, two.");
      const ref = String(next++);
      events.push(`box ${ref} from ${build.ref}: ${label}`);
      const slower = build.ref === CURRENT.ref ? 0 : (options.slowerMs ?? 0);
      clock += 1_000 + slower + (stalls.shift() ?? 0);
      // A backend that times its steps: the new build's box is slower to come up.
      const steps = options.steps ? [{ name: "clone", ms: 400 }, { name: "ssh", ms: 600 + slower }] : undefined;
      return { ref, command: command(ref), ...(steps ? { steps } : {}) } satisfies ImageBox;
    },
    capture: async (box, from, image) => {
      events.push(`capture ${box.ref} from ${from.ref} as ${image}`);
      const captured = options.captured ?? record("build.20261003-021500-3f9c", { node: "24.21.0", "claude-code": "2.1.288" });
      return { ref: box.ref, image, kind: from.kind, build: captured.build, record: captured, current: false };
    },
    replace: async (build, current) => {
      events.push(`replace ${current.ref} with ${build.ref}`);
      return { ...build, ref: current.ref, current: true };
    },
    remove: async (ref) => void events.push(`remove ${ref}`),
  };
  return { images, events, written, now: () => clock };
}

const refresh = (made: ReturnType<typeof fake>, extra: { replace?: boolean; room?: { waitMs: number; pollMs: number } } = {}) =>
  refreshImage({ images: made.images, current: CURRENT, setup: SETUP, bbUrl: "https://bb.example.com", bbApp: APP, pinned: true, signal: AbortSignal.timeout(60_000), now: made.now, ...extra });

test("a refresh builds in a box of the image, captures it, checks a trial box against a box of the old build, and replaces the image (049)", async () => {
  const made = fake();
  const result = await refresh(made);
  assert.equal(result.ok, true, result.reason ?? "");
  assert.deepEqual([result.build?.ref, result.build?.build, result.build?.current], ["9100", "build.20261003-021500-3f9c", true]);
  assert.deepEqual(made.events, [
    "box 7000 from 9100: refresh of 9100",
    "write 7000 bb-box-setup.tgz",
    "stream 7000",
    "capture 7000 from 9100 as standard",
    "box 7001 from 9100: answer time of build.20260926-060000-a1b2",
    "remove 7001",
    "box 7002 from 7000: trial of build.20261003-021500-3f9c",
    "run 7002 check",
    "run 7002 app",
    "remove 7002",
    "replace 9100 with 7000",
  ]);
  assert.ok(made.written.get("bb-box-setup.tgz")!.length > 1000, "the staged setup, packed");
  assert.deepEqual(result.checks.map((check) => [check.name, check.ok]), [
    ["answers as quickly", true],
    ["the kind's check (bb-box-check-headless)", true],
    ["BB's app", true],
    ["the record", true],
    ["no tool older", true],
  ]);
  assert.ok(result.output.includes("installed claude-code 2.1.288 in /opt/bb-box-tools/claude-code-2.1.288"));
  assert.ok(result.output.includes("finalize: done (linux)"), "the last line, without a newline");
  assert.equal(result.output.at(-1), "replaced 9100 with build.20261003-021500-3f9c");
});

test("a refresh waits for room for its boxes, saying so, and times only the box that came; with no room in time it fails, and the image stays (#650)", async () => {
  const waited = fake({ full: 3 });
  const result = await refresh(waited, { room: { waitMs: 60_000, pollMs: 1 } });
  assert.equal(result.ok, true, result.reason ?? "");
  assert.equal(waited.events[0], "box 7000 from 9100: refresh of 9100");
  assert.deepEqual(
    result.output.filter((line) => line.startsWith("no room")),
    ["no room for the refresh of 9100 box: mac1 already runs as many VMs as macOS allows, two. Waiting for room, up to 1 more minutes."],
  );
  assert.equal(result.checks.find((check) => check.name === "answers as quickly")?.ok, true);

  const full = fake({ full: 1000 });
  const failed = await refresh(full, { room: { waitMs: 50, pollMs: 1 } });
  assert.equal(failed.ok, false);
  assert.match(failed.reason ?? "", /mac1 already runs as many VMs as macOS allows, two\./);
  assert.deepEqual(full.events, [], "no box was made, and nothing was replaced");
});

test("one stall on the host is not the build's: a second box of each, and the better of each, before answers as quickly fails (the nightly of 19 October 2026)", async () => {
  // The build's box, the old build's, then the new build's stalls 38 s, as a Mac's SSH did; its second does not.
  const stalled = fake({ stalls: [0, 0, 38_000] });
  const result = await refresh(stalled, { replace: false });
  assert.equal(result.ok, true, result.reason ?? "");
  assert.deepEqual(
    stalled.events.filter((event) => event.startsWith("box ")).map((event) => event.replace(/^box \d+ from \S+: /, "")),
    ["refresh of 9100", `answer time of ${OLD.build}`, "trial of build.20261003-021500-3f9c", `second answer time of ${OLD.build}`, "second answer time of build.20261003-021500-3f9c"],
  );
  // The old build's box stalls instead: the new one is not slower.
  const old = await refresh(fake({ stalls: [0, 38_000] }), { replace: false });
  assert.equal(old.ok, true);
});

test("a try builds and checks, then removes the build, and the image stays", async () => {
  const made = fake();
  const result = await refresh(made, { replace: false });
  assert.deepEqual([result.ok, result.build], [true, null]);
  assert.ok(!made.events.some((event) => event.startsWith("replace")));
  assert.equal(made.events.at(-1), "remove 7000", "the build goes");
});

test("a refresh whose box was removed by another says so as it cleans up", async () => {
  const failed = fake({ buildExit: 1 });
  const images: BackendImages = { ...failed.images, remove: async () => ALREADY_REMOVED };
  const lines: string[] = [];
  const result = await refreshImage({ images, current: CURRENT, setup: SETUP, bbUrl: "https://bb.example.com", bbApp: APP, pinned: true, signal: AbortSignal.timeout(60_000), now: failed.now, log: (line) => void lines.push(line) });
  assert.equal(result.ok, false);
  assert.ok(lines.includes("7000 was already removed"), lines.join("\n"));
});

test("a failed build, or a failed check, keeps the image and removes what the refresh made", async () => {
  const failed = fake({ buildExit: 1 });
  const build = await refresh(failed);
  assert.equal(build.ok, false);
  assert.match(build.reason!, /^The build failed with exit code 1: finalize: done \(linux\)\. Its whole output is in \S+\/bb-box-build-logs\/9100-\S+\.log\.$/);
  assert.deepEqual(failed.events.slice(-1), ["remove 7000"]);
  assert.ok(!failed.events.some((event) => event.startsWith("capture")));

  const check = fake({ check: "docker stopped after boot   FAIL dockerd runs\n" });
  const checked = await refresh(check);
  assert.equal(checked.ok, false);
  assert.match(checked.reason!, /^The new build failed the kind's check \(bb-box-check-headless\): docker stopped after boot +FAIL dockerd runs$/);
  assert.ok(!check.events.some((event) => event.startsWith("replace")));
  assert.deepEqual(check.events.slice(-2), ["remove 7002", "remove 7000"], "the trial box, then the build");

  const slow = await refresh(fake({ slowerMs: 5_001 }));
  // A build that is slower still fails on its second boxes, and says both of each.
  assert.match(slow.reason!, /answers as quickly: Boxes of the new build answered in 6\.0 s and 6\.0 s, of the old in 1\.0 s and 1\.0 s\./);
  // With the backend's steps, which of them took the time.
  const timedSteps = await refresh(fake({ slowerMs: 5_001, steps: true }));
  assert.match(timedSteps.reason!, /answered in 6\.0 s \(clone 0\.4 s, ssh 5\.6 s\) and 6\.0 s \(clone 0\.4 s, ssh 5\.6 s\), of the old in 1\.0 s \(clone 0\.4 s, ssh 0\.6 s\) and 1\.0 s \(clone 0\.4 s, ssh 0\.6 s\)\./);

  const app = await refresh(fake({ app: "b".repeat(64) }));
  assert.match(app.reason!, /BB's app: The box has BB's app bbbbbbbbbbbb, the record aaaaaaaaaaaa, the server aaaaaaaaaaaa\./);

  const older = await refresh(fake({ captured: record("build.x", { node: "24.21.0", "claude-code": "2.1.280" }) }));
  assert.match(older.reason!, /no tool older: claude-code 2\.1\.280 is older than 2\.1\.283\./);
});

test("a refresh on a backend whose standard images come from a build script, as Docker's do, builds with it and checks with the backend's own check", async () => {
  const made = fake();
  const staged: string[] = [];
  const images: BackendImages = {
    ...made.images,
    build: async (current, setup, { log }) => {
      made.events.push(`build from ${current.ref}`);
      staged.push(setup);
      log("built bbbox/linux:refresh-x");
      return { ref: "bbbox/linux:refresh-x", image: "standard", kind: current.kind, build: "build.20261003-021500-3f9c", record: record("build.20261003-021500-3f9c", { node: "24.21.0", "claude-code": "2.1.288" }), current: false };
    },
    check: () => "echo 'node ok   v24.21.0'",
  };
  const result = await refreshImage({ images, current: CURRENT, setup: SETUP, bbUrl: "https://bb.example.com", bbApp: APP, pinned: true, signal: AbortSignal.timeout(60_000), now: made.now });
  assert.equal(result.ok, true, result.reason ?? "");
  assert.deepEqual(made.events, [
    "build from 9100",
    "box 7000 from 9100: answer time of build.20260926-060000-a1b2",
    "remove 7000",
    "box 7001 from bbbox/linux:refresh-x: trial of build.20261003-021500-3f9c",
    "run 7001 echo 'node ok   v24.21.0'",
    "run 7001 app",
    "remove 7001",
    "replace 9100 with bbbox/linux:refresh-x",
  ]);
  assert.match(staged[0]!, /bb-box-refresh-.*\/setup$/, "a staged copy of setup/");
  assert.equal(result.checks[1]!.name, "the kind's check");
});

test("a refresh writes its build's output to the build's own file, and gives the plugin's log only the build's steps and its own lines (#1032)", async () => {
  const made = fake();
  const lines: string[] = [];
  const dir = tempDir("build-logs");
  const images: BackendImages = {
    ...made.images,
    build: async (current, _setup, { log }) => {
      log("#14 [linux 4/9] RUN apt-get update");
      for (let i = 0; i < 50; i++) log(`#14 ${i}.1 Get:${i} https://snapshot.ubuntu.com/ubuntu resolute/main amd64 package-${i}`);
      log("#14 DONE 98.1s");
      log("built bbbox/linux:refresh-x");
      return { ref: "bbbox/linux:refresh-x", image: "standard", kind: current.kind, build: "build.20261003-021500-3f9c", record: record("build.20261003-021500-3f9c", { node: "24.21.0", "claude-code": "2.1.288" }), current: false };
    },
    check: () => "echo 'node ok   v24.21.0'",
  };
  const result = await refreshImage({ images, current: CURRENT, setup: SETUP, bbUrl: "https://bb.example.com", bbApp: APP, pinned: true, signal: AbortSignal.timeout(60_000), now: made.now, log: (line) => void lines.push(line), buildLogDir: dir });
  assert.equal(result.ok, true, result.reason ?? "");
  assert.deepEqual(lines.filter((line) => /Get:|DONE/.test(line)), [], "no build output in the plugin's log");
  assert.ok(lines.includes("#14 [linux 4/9] RUN apt-get update") && lines.includes("built bbbox/linux:refresh-x"), "its steps are");
  const [file] = readdirSync(dir);
  assert.equal(readFileSync(join(dir, file!), "utf8").split("\n").filter((line) => line.includes("Get:")).length, 50, "the file has the whole output");
});

test("a desktop rebuild that cannot reach Google keeps the repository's Chrome pins, which are no older than the Chrome a resolved rebuild already gave the arm64 desktop image, so no tool older passes", async () => {
  const unreachable: FetchText = async () => {
    throw new TypeError("fetch failed");
  };
  const versions = await resolveVersions(SETUP, { fetch: unreachable, now: Date.parse("2026-10-31T10:56:30Z"), verify: async () => "", wait: async () => {} });
  const chrome = versions.tools.filter((tool) => tool.name === "chrome");
  assert.deepEqual(chrome.map((tool) => [tool.arch, tool.kept]), [
    ["x86_64", "upstream could not be read: fetch failed"],
    ["arm64", "upstream could not be read: fetch failed"],
  ]);
  const already = record("build.20261024-033635-7ca8", { chrome: "156.0.8078.47" }, { kind: "linux-arm64-desktop-cpu", arch: "arm64" });
  for (const tool of chrome) {
    const built = record("build.20261031-105630-5f45", { chrome: tool.version }, { kind: "linux-arm64-desktop-cpu", arch: "arm64" });
    const older = recordChecks(built, already, "linux-arm64-desktop-cpu").find((check) => check.name === "no tool older")!;
    assert.equal(older.ok, true, `${tool.arch}: ${older.detail}`);
  }
});

test("the record's checks: whole, and no tool older or missing than in the old build", () => {
  const ok = recordChecks(record("build.y", { node: "24.21.0", "claude-code": "2.1.288", pi: "1.0.0" }), OLD, "linux");
  assert.ok(ok.every((check) => check.ok), JSON.stringify(ok));
  const missing = recordChecks(record("build.y", { node: "24.21.0" }), OLD, "linux");
  assert.equal(missing[1]!.detail, "claude-code is missing.");
  assert.equal(recordChecks(null, OLD, "linux")[0]!.ok, false);
  assert.equal(recordChecks(record("build.y", {}, { os: "" }), null, "linux")[0]!.ok, false);
  // A tool named by a hash of its source has no order, so a new hash is not older (#771).
  const hashed = { ...OLD, tools: { ...OLD.tools, "bb-box-stream": "464979ceb555" } };
  const rebuilt = recordChecks(record("build.y", { node: "24.21.0", "claude-code": "2.1.288", pi: "1.0.0", "bb-box-stream": "bf343f0d36dc" }), hashed, "linux");
  assert.ok(rebuilt.every((check) => check.ok), JSON.stringify(rebuilt));
});

test("the build script runs the guest scripts as build.sh does for each kind", () => {
  const wayland = buildScript("linux-desktop-wayland-cpu", "https://bb.example.com", "build.20261003-021500-3f9c");
  for (const line of ["DESKTOP_GPU=none", "DESKTOP_SESSION=wayland", "BUILD_ID=build.20261003-021500-3f9c", "BB_URL='https://bb.example.com'", 'BOX_DNS="$dns"']) assert.ok(wayland.split("\n").includes(line), line);
  assert.match(wayland, /fetch-artifacts\.sh \S+ desktop-wayland-cpu "\$arch"/);
  assert.match(wayland, /customize-desktop\.sh/);
  assert.match(wayland, /^BOX_IDENTITY_RESET=on$/m);
  assert.match(wayland, /finalize\.sh \S+ desktop$/m);
  const gpu = buildScript("linux-desktop", null, "build.x");
  assert.ok(gpu.split("\n").includes("DESKTOP_GPU=nvidia"));
  assert.ok(gpu.split("\n").includes("BB_URL=''"));
  const linux = buildScript("linux", null, "build.x");
  assert.doesNotMatch(linux, /customize-desktop|DESKTOP_/);
  assert.match(linux, /finalize\.sh \S+ linux$/m);
  assert.throws(() => buildScript("macos", null, "build.x"), /BB Box refreshes no macos image/);
  const android = buildScript("android", null, "build.x");
  assert.match(android, /fetch-artifacts\.sh \S+ linux "\$arch"/);
  assert.doesNotMatch(android, /customize-desktop|DESKTOP_/);
  assert.match(android, /^sudo bash \S+\/android\/customize-android\.sh \S+$/m);
  assert.ok(android.indexOf("customize-android.sh") > android.indexOf("customize-vm.sh"), "the Android layer after the VM's");
  assert.ok(android.indexOf("customize-android.sh") < android.indexOf("finalize.sh"), "and before finalize.sh");
  assert.match(android, /finalize\.sh \S+ android$/m);
  assert.equal(trialCheck({} as never, "android").name, "the kind's check (bb-box-check-android)");
});

test("the build script runs the guest scripts in a VM's way in a VM, and in a container's in a container (057)", () => {
  const script = buildScript("linux", null, "build.x");
  assert.ok(script.split("\n").includes("BOX_RUNTIME=$runtime"));
  assert.match(script, /^\[ "\$runtime" != vm \] \|\| sudo bash \S+\/proxmox-qemu\/linux\/customize-vm\.sh \S+$/m);
  assert.ok(script.indexOf("customize-vm.sh") > script.indexOf("customize-base.sh"), "after customize-base.sh");
  // The runtime as systemd-detect-virt says: "none" in a VM, the container's name in one.
  const line = script.split("\n").find((one) => one.startsWith("runtime="))!;
  const bin = mkdtempSync(join(tmpdir(), "detect-virt-"));
  try {
    const runtime = (says: string) => {
      writeFileSync(join(bin, "systemd-detect-virt"), `#!/bin/sh\necho ${says}\n[ ${says} != none ]\n`, { mode: 0o755 });
      return execFileSync("bash", ["-c", `${line}; echo $runtime`], { env: { PATH: `${bin}:/usr/bin:/bin` } }).toString().trim();
    };
    assert.equal(runtime("none"), "vm");
    assert.equal(runtime("lxc"), "lxc");
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

function runBuildScript(kind: string, host: { readonly virt: string; readonly machine: string; readonly driver: string | null }) {
  const root = tempDir("refresh-build-script");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const driver = join(root, "nvidia-version");
  mkdirSync(bin);
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".ssh", "authorized_keys"), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIplugin bb-box\n");
  if (host.driver) writeFileSync(driver, `${host.driver}\n`);
  const calls = join(root, "calls");
  writeFileSync(
    join(bin, "sudo"),
    [
      "#!/bin/bash",
      'case "$1" in',
      '  tee) cat > "$CALLS.$(basename "$2")" ;;',
      '  env) shift; while [[ "$1" == *=* ]]; do shift; done; echo "$*" >> "$CALLS" ;;',
      '  bash) shift; echo "bash $*" >> "$CALLS" ;;',
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "systemd-detect-virt"), `#!/bin/sh\necho ${host.virt}\n[ ${host.virt} != none ]\n`, { mode: 0o755 });
  writeFileSync(join(bin, "uname"), `#!/bin/sh\necho ${host.machine}\n`, { mode: 0o755 });
  const script = buildScript(kind, null, "build.x").replaceAll("/sys/module/nvidia/version", driver);
  const out = execFileSync("bash", ["-c", script], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, CALLS: calls } }).toString();
  const env = readFileSync(`${calls}.build.env`, "utf8").split("\n");
  const ran = readFileSync(calls, "utf8").split("\n").filter(Boolean);
  const fetched = ran.find((line) => line.includes("fetch-artifacts.sh"))!.split(" ").slice(-2).join(" ");
  rmSync(root, { recursive: true, force: true });
  return { out, env, ran, fetched };
}

test("071 unit 7b: a Linux image's refresh in a container on a host with an NVIDIA driver installs that driver's userspace, as build.sh linux does; in a VM, on arm64 or with no driver it builds as before", () => {
  const gpu = runBuildScript("linux", { virt: "lxc", machine: "x86_64", driver: "580.142" });
  assert.ok(gpu.env.includes("LINUX_GPU=nvidia"), gpu.env.join("\n"));
  assert.equal(gpu.fetched, "linux-nvidia x86_64", "the Linux artifacts and NVIDIA's installer for the host's driver");
  assert.match(gpu.out, /^building with NVIDIA's userspace for the host's driver 580\.142$/m);
  assert.ok(gpu.ran.some((line) => /guest\/customize-base\.sh /.test(line)));
  for (const [host, fetched] of [
    [{ virt: "lxc", machine: "x86_64", driver: null }, "linux x86_64"],
    [{ virt: "none", machine: "x86_64", driver: "580.142" }, "linux x86_64"],
    [{ virt: "lxc", machine: "aarch64", driver: "580.142" }, "linux arm64"],
  ] as const) {
    const built = runBuildScript("linux", host);
    assert.ok(built.env.includes("LINUX_GPU=none"), `${JSON.stringify(host)}: ${built.env.join(" ")}`);
    assert.equal(built.fetched, fetched, JSON.stringify(host));
    assert.doesNotMatch(built.out, /NVIDIA/);
  }
  const desktop = runBuildScript("linux-desktop", { virt: "lxc", machine: "x86_64", driver: "580.142" });
  assert.ok(desktop.env.includes("DESKTOP_GPU=nvidia"));
  assert.equal(desktop.env.some((line) => line.startsWith("LINUX_GPU=")), false, "a desktop gets the userspace from customize-desktop.sh, as before");
  assert.equal(desktop.fetched, "desktop x86_64");
  const android = runBuildScript("android", { virt: "none", machine: "x86_64", driver: "580.142" });
  assert.equal(android.env.some((line) => line.startsWith("LINUX_GPU=")), false);
  assert.equal(android.fetched, "linux x86_64");
});

const WINDOWS_OLD = record("build.20260901-020000-77aa", { pwsh: "7.6.6", git: "2.56.0", "cua-driver": "0.30.4" }, { kind: "windows-desktop", os: "Windows 11 Pro", aptSnapshot: null, bbApp: null, sizeGiB: null });
const WINDOWS: ImageBuild = { ref: "9200", image: "standard", kind: "windows-desktop", build: WINDOWS_OLD.build, record: WINDOWS_OLD, current: true };

/**
 * A fake backend with Windows boxes: refresh.ps1 exits with each of `exits`
 * in turn, and each restart moves the box's boot time on.
 */
function fakeWindows(exits: number[], options: { readonly after?: (string | null)[]; readonly cut?: number; readonly drops?: number; readonly steadyMs?: number } = {}) {
  const made = fake();
  let boots = 0;
  const left = [...exits];
  // What the box answers when asked its boot time after a restart, in turn, before its own: null for no answer.
  let after: (string | null)[] = [];
  let streams = 0;
  let drops = options.drops ?? 0;
  // The detached run of refresh.ps1 (#707): its exit code, or null when it ended without one, and its log.
  let detached: { exit: number | null; log: string } = { exit: null, log: "" };
  const windowsCommand = (ref: string): CommandTransport => ({
    probe: async () => true,
    run: async (script) => {
      if (script.includes("Start-Detached")) {
        made.events.push(`start ${ref}`);
        assert.match(script, /Start-Detached -Command '& ''C:\\bb-box\\build\\refresh\.ps1'' -Pins ''C:\\bb-box\\build\\pins\.json'' -Record ''C:\\bb-box\\build\\image\.json''; Set-Content -LiteralPath ''C:\\bb-box\\build\\refresh\.exit'' -Value \$LASTEXITCODE' -Log 'C:\\bb-box\\build\\refresh\.log'/);
        if (++streams === options.cut) detached = { exit: null, log: "" };
        else {
          const exit = left.shift() ?? 0;
          detached = { exit, log: exit === 3010 ? "12:00:00 a restart, then this again\n" : exit ? "12:00:00 FAILED: no network\n" : "12:00:00 Done\n" };
        }
        return { exitCode: 0, stdout: "pid=4321 start=133000000000000000\n", stderr: "", timedOut: false, truncated: false, durationMs: 1 } satisfies RunResult;
      }
      if (script.includes("@alive")) {
        // The link drops for a few looks: the run goes on in the box.
        if (drops > 0) {
          drops--;
          throw new TransportError("unreachable", "The box at 192.0.2.9 did not answer on SSH.");
        }
        const offset = Number(/Seek\((\d+), 'Begin'\)/.exec(script)![1]);
        const bytes = Buffer.from(detached.log).subarray(offset);
        const stdout = `@alive=False\n@status=${detached.exit ?? ""}\n@size=${Buffer.byteLength(detached.log)}\n@log\n${bytes.length ? bytes.toString("base64") : ""}\n`;
        return { exitCode: 0, stdout, stderr: "", timedOut: false, truncated: false, durationMs: 1 } satisfies RunResult;
      }
      // check.ps1 reads the boot time too, in its boot line, so it is told first.
      // BB's app on the trial box, which refresh.ps1 installed (#916).
      if (script.includes("host-artifact.sha256")) {
        made.events.push(`run ${ref} BB's app`);
        return { exitCode: 0, stdout: `${APP}\n`, stderr: "", timedOut: false, truncated: false, durationMs: 1 } satisfies RunResult;
      }
      const what = script.includes("Check 'Node.js") ? "check.ps1" : script.includes("LastBootUpTime") ? "booted" : script.startsWith("Restart-Computer") ? "restart" : script.startsWith("Remove-Item") ? "clean" : script;
      made.events.push(`run ${ref} ${what}`);
      if (what === "restart") {
        boots++;
        after = [...(options.after ?? [])];
      }
      if (what === "booted" && after.length) {
        const said = after.shift()!;
        if (said === null) return { exitCode: 255, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 } satisfies RunResult;
        return { exitCode: 0, stdout: `${said}\n`, stderr: "", timedOut: false, truncated: false, durationMs: 1 } satisfies RunResult;
      }
      const stdout = what === "booted" ? `boot ${boots}\n` : what === "check.ps1" ? "ok    PowerShell 7 over SSH  7.6.6\nok    Node.js 22.19 or later on PATH  node v24.21.0, npm 11.6.2\n" : "";
      return { exitCode: 0, stdout, stderr: "", timedOut: false, truncated: false, durationMs: 1 } satisfies RunResult;
    },
    stream: async (script, { onOutput }) => {
      made.events.push(`stream ${ref}`);
      if (++streams === options.cut) throw new TransportError("unreachable", "The box at 192.0.2.9 did not answer on SSH.");
      assert.equal(script, "& 'C:\\bb-box\\build\\refresh.ps1' -Pins 'C:\\bb-box\\build\\pins.json' -Record 'C:\\bb-box\\build\\image.json'; exit $LASTEXITCODE");
      const exit = left.shift() ?? 0;
      onOutput(new TextEncoder().encode(exit === 3010 ? "12:00:00 a restart, then this again\n" : exit ? "12:00:00 FAILED: no network\n" : "12:00:00 Done\n"), "stdout");
      return { exitCode: exit, timedOut: false };
    },
    writeFile: async (path, data) => {
      made.events.push(`write ${ref} ${path}`);
      made.written.set(path, data);
    },
    readFile: async () => new Uint8Array(),
  });
  const images: BackendImages = {
    ...made.images,
    box: async (build, label) => {
      const box = await made.images.box(build, label, AbortSignal.timeout(1000));
      return { ref: box.ref, command: windowsCommand(box.ref) };
    },
    capture: async (box, from, image) => {
      made.events.push(`capture ${box.ref} from ${from.ref} as ${image}`);
      const written = JSON.parse(new TextDecoder().decode(made.written.get("C:\\bb-box\\build\\image.json"))) as ImageRecord;
      // As refresh.ps1 writes it: with the digest of the BB app it installed, given the server's URL.
      const bbApp = made.written.has("C:\\bb-box\\build\\bb-url") ? APP : written.bbApp;
      return { ref: box.ref, image, kind: from.kind, build: written.build, record: { ...written, bbApp }, current: false };
    },
    // Tart's builds its Linux and macOS images with a script: a Windows refresh still takes a box.
    build: async () => assert.fail("a Windows refresh does not build with the backend's script"),
  };
  const run = () =>
    refreshImage({ images, current: WINDOWS, setup: SETUP, bbUrl: "https://bb.example.com", bbApp: APP, signal: AbortSignal.timeout(60_000), now: made.now, restart: { timeoutMs: 1_000, pollMs: 0, steadyMs: options.steadyMs ?? 0 } });
  return { ...made, run };
}

test("a Windows refresh runs refresh.ps1 in a box of the image, restarts it while Windows asks, then captures, checks with check.ps1 and replaces (054)", async () => {
  const made = fakeWindows([3010, 0]);
  const result = await made.run();
  assert.equal(result.ok, true, result.reason ?? "");
  assert.deepEqual(made.events, [
    "box 7000 from 9200: refresh of 9200",
    "write 7000 C:\\bb-box\\build\\refresh.ps1",
    "write 7000 C:\\bb-box\\build\\bb-box-stream.cs",
    "write 7000 C:\\bb-box\\build\\install-stream.ps1",
    "write 7000 C:\\bb-box\\build\\hardware-cursor.ps1",
    "write 7000 C:\\bb-box\\build\\home-tools.ps1",
    "write 7000 C:\\bb-box\\build\\boot.ps1",
    "write 7000 C:\\bb-box\\build\\pins.json",
    "write 7000 C:\\bb-box\\build\\image.json",
    "write 7000 C:\\bb-box\\build\\bb-url",
    "start 7000",
    "run 7000 booted",
    "run 7000 restart",
    "run 7000 booted",
    "start 7000",
    "run 7000 clean",
    "capture 7000 from 9200 as standard",
    "box 7001 from 9200: answer time of build.20260901-020000-77aa",
    "remove 7001",
    `box 7002 from 7000: trial of ${result.build!.build}`,
    "run 7002 check.ps1",
    "run 7002 BB's app",
    "remove 7002",
    "replace 9200 with 7000",
  ]);
  assert.equal(new TextDecoder().decode(made.written.get("C:\\bb-box\\build\\bb-url")), "https://bb.example.com\n", "refresh.ps1 installs the server's BB app (#916)");
  assert.deepEqual(result.checks.map((check) => [check.name, check.ok]), [
    ["answers as quickly", true],
    ["the kind's check (check.ps1)", true],
    ["BB's app", true],
    ["the record", true],
    ["no tool older", true],
  ]);
  assert.ok(result.output.includes("restarting the box (round 1 of 5)"));

  const pins = JSON.parse(new TextDecoder().decode(made.written.get("C:\\bb-box\\build\\pins.json"))) as { tools: { name: string; arch: string; version: string }[] };
  assert.ok(pins.tools.length > 5 && pins.tools.every((pin) => pin.arch === "x86_64"), "the x86_64 pins alone");
  const written = result.build!.record!;
  assert.match(written.build, /^build\.\d{8}-\d{6}-[0-9a-f]{4}$/);
  assert.deepEqual([written.kind, written.arch, written.os, written.pins], ["windows-desktop", "x86_64", "Windows 11 Pro", await pinsDigest(SETUP, "windows")]);
  assert.equal(written.tools.node, "24.21.0");
  assert.equal(written.tools.pwsh, pins.tools.find((pin) => pin.name === "pwsh")!.version);
  assert.equal(written.tools["hardware-cursor"], "1", "refresh.ps1 turns on the hardware cursor, so the record lists it (060)");
  assert.equal(new TextDecoder().decode(made.written.get("C:\\bb-box\\build\\refresh.ps1")), readFileSync(join(SETUP, "windows", "refresh.ps1"), "utf8"));
  assert.equal(new TextDecoder().decode(made.written.get("C:\\bb-box\\build\\boot.ps1")), readFileSync(join(SETUP, "proxmox-qemu", "answer", "bb-box", "boot.ps1"), "utf8"));
});

test("a Windows refresh waits for the box to stay up after a restart, through the restart Windows makes by itself to finish its updates", async () => {
  // As live: the box answers started anew, then restarts by itself, then answers started anew once more, as "boot 1".
  const made = fakeWindows([3010, 0], { after: [null, "boot 0a", null, null], steadyMs: 30 });
  const result = await made.run();
  assert.equal(result.ok, true, result.reason ?? "");
  const said = result.output.join("\n");
  assert.match(said, /\nthe box answers again \d+ s after the restart; waiting for it to stay up 0 s, as Windows may restart again to finish its updates\nWindows restarted again by itself, as it finishes its updates: the box answers again \d+ s after the restart; waiting for it to stay up 0 s\n12:00:00 Done\n/);
  // The second round runs only once the box has answered with its last boot time.
  const events = made.events.filter((event) => event === "run 7000 booted" || event === "start 7000");
  assert.equal(events.filter((event) => event === "start 7000").length, 2);
  assert.ok(events.indexOf("start 7000", 1) > 5, events.join(", "));
});

test("a Windows refresh round that finds the box gone waits for it to stay up, then runs again", async () => {
  const made = fakeWindows([3010, 0], { cut: 2 });
  const result = await made.run();
  assert.equal(result.ok, true, result.reason ?? "");
  assert.ok(result.output.includes("refresh.ps1 ended without an exit code in round 2, as when Windows restarts by itself; waiting for the box"), result.output.join("\n"));
  assert.equal(made.events.filter((event) => event === "start 7000").length, 3);
});

test("a Windows refresh's refresh.ps1 runs detached, so a link that drops for a few looks costs no round, and its lines come once (#707)", async () => {
  const made = fakeWindows([0], { drops: 3 });
  const result = await made.run();
  assert.equal(result.ok, true, result.reason ?? "");
  assert.equal(made.events.filter((event) => event === "start 7000").length, 1, "one round");
  assert.equal(result.output.filter((line) => line === "12:00:00 Done").length, 1);
});

test("a Windows refresh takes 194, 3010 as ssh's 8-bit exit code gives it, as a restart (054)", async () => {
  const made = fakeWindows([194, 0]);
  const result = await made.run();
  assert.equal(result.ok, true, result.reason ?? "");
  assert.ok(result.output.includes("restarting the box (round 1 of 5)"));
});

test("a Windows refresh that fails, or that Windows keeps asking to restart, keeps the image", async () => {
  const failed = fakeWindows([1]);
  const result = await failed.run();
  assert.match(result.reason!, /^The build failed with exit code 1: 12:00:00 FAILED: no network\. Its whole output is in \S+\.log\.$/);
  assert.ok(!failed.events.some((event) => event.startsWith("capture")));
  assert.equal(failed.events.at(-1), "remove 7000");

  const restarts = fakeWindows([3010, 3010, 3010, 3010, 3010]);
  const looped = await restarts.run();
  assert.equal(looped.reason, "Windows still wanted a restart after 5 rounds of updates.");
  assert.equal(restarts.events.filter((event) => event === "run 7000 restart").length, 4);
});

test("the Windows refresh gives an image built before the OneDrive policy what the first logon gives a new one, and ends a running OneDrive (#707)", () => {
  const policy = /'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\OneDrive'[^\n]*\n?[^\n]*DisableFileSyncNGSC/;
  const refresh = readFileSync(join(SETUP, "windows", "refresh.ps1"), "utf8");
  assert.match(readFileSync(join(SETUP, "proxmox-qemu", "answer", "bb-box", "firstlogon.ps1"), "utf8"), policy);
  assert.match(refresh, /New-ItemProperty -Path \$onedrive -Name DisableFileSyncNGSC -Value 1 -PropertyType DWord -Force/);
  assert.match(refresh, /Get-Process OneDrive -ErrorAction SilentlyContinue \| Stop-Process -Force/);
  assert.match(readFileSync(join(SETUP, "windows", "check.ps1"), "utf8"), /Check 'no OneDrive'/);
});

test("a Windows image's first logon and its refresh turn on the VirtIO GPU's hardware cursor, its record lists it, and its check sees the pointer out of the captured image (060)", () => {
  const firstLogon = readFileSync(join(SETUP, "proxmox-qemu", "answer", "bb-box", "firstlogon.ps1"), "utf8");
  const refresh = readFileSync(join(SETUP, "windows", "refresh.ps1"), "utf8");
  const build = readFileSync(join(SETUP, "proxmox-qemu", "build.sh"), "utf8");
  const script = readFileSync(join(SETUP, "windows", "hardware-cursor.ps1"), "utf8");
  assert.match(firstLogon, /& C:\\bb-box\\hardware-cursor\.ps1/);
  assert.match(refresh, /& "\$dir\\hardware-cursor\.ps1"/);
  assert.match(build, /cp [^\n]*"\$here\/\.\.\/windows\/hardware-cursor\.ps1" "\$work\/answer\/bb-box\/"/);
  assert.match(build, /openh264: \$openh264, "hardware-cursor": "1", /);
  assert.match(script, /-Name HWCursor -Value 1 -PropertyType DWord/);
  assert.match(script, /Control\\Class\\\$driver/);
  assert.match(script, /Control\\Video\\\$video\\0000/);
  assert.match(script, /pnputil \/restart-device/);
  assert.match(readFileSync(join(SETUP, "windows", "check.ps1"), "utf8"), /Check 'pointer out of the captured image'[\s\S]*bb-box-stream\.exe[\s\S]*pointer > pointer\.txt/);
  assert.match(readFileSync(join(SETUP, "windows", "bb-box-stream.cs"), "utf8"), /if \(mode == "pointer"\) return PointerTest\(\);/);
});

test("bb-box-stream.exe says where the pointer is only to a client that follows it, as Proxmox's video draws it in (#865)", () => {
  const source = readFileSync(join(SETUP, "windows", "bb-box-stream.cs"), "utf8");
  assert.match(source, /case "BB_POINTER_FOLLOW":\n\s+client\.FollowsPointer = true;\n\s+client\.Text\(pointerMessage \?\? Capture\.PointerAt\(\)\);/, "it asks, and gets where it is at once");
  assert.match(source, /foreach \(Client client in all\) if \(client\.FollowsPointer\) client\.Text\(message\);/, "then each move, to followers only");
  assert.match(source, /return "BB_POINTER," \+ \(cursor\.at\.x - GetSystemMetrics\(76\)\) \+ "," \+ \(cursor\.at\.y - GetSystemMetrics\(77\)\);/, "in the desktop's pixels");
});

test("a Windows first logon builds bb-box-stream and sets the hardware cursor where its build pins OpenH264, as both builds do, Tart's arm64 one with its files copied (060)", () => {
  const firstLogon = readFileSync(join(SETUP, "proxmox-qemu", "answer", "bb-box", "firstlogon.ps1"), "utf8");
  const tart = readFileSync(join(SETUP, "tart", "prepare-windows-image.sh"), "utf8");
  const guarded = /\nif \(\$build\.openh264\) \{\n([\s\S]*?)\n\} else \{\n/.exec(firstLogon);
  assert.ok(guarded, "the stream's steps are inside if ($build.openh264)");
  const outside = firstLogon.replace(guarded[0], "\n");
  for (const file of ["install-stream.ps1", "hardware-cursor.ps1", "bb-box-stream.cs"]) {
    assert.ok(guarded[1]!.includes(`C:\\bb-box\\${file}`), `${file} inside`);
    assert.ok(!outside.includes(`C:\\bb-box\\${file}`), `${file} nowhere else`);
    assert.match(tart, new RegExp(`cp [^\n]*"\\$here/\\.\\./windows/${file.replace(".", "\\.")}"[^\n]*"\\$a/bb-box/"`), `Tart's build copies ${file} for the first logon`);
  }
  assert.match(tart, /^OPENH264_URL=https:\/\/ciscobinary\.openh264\.org\/openh264-2\.6\.0-win-arm64\.dll\.bz2$/m, "Tart's build pins Cisco's arm64 OpenH264");
  assert.match(tart, /pin openh264 "\$OPENH264_VERSION" "\$OPENH264_SHA256" "\$OPENH264_URL"/, "and hands it to the first logon");
});

test("a refreshed arm64 Windows record lists the hardware cursor once OpenH264 is pinned for it, as refresh.ps1 then turns it on (060)", () => {
  const current = { kind: "windows-arm64-desktop", record: null } as unknown as Parameters<typeof windowsRecord>[0];
  const pin = (name: string) => ({ name, arch: "arm64", version: "1", url: "https://example.invalid/x", sha256: "0" }) as unknown as Parameters<typeof windowsRecord>[1][number];
  const without = windowsRecord(current, [pin("git")], "build.1", 0, "digest");
  assert.equal(without.tools["hardware-cursor"], undefined, "no stream, no hardware cursor");
  const withStream = windowsRecord(current, [pin("git"), pin("openh264")], "build.2", 0, "digest");
  assert.equal(withStream.tools["hardware-cursor"], "1");
  assert.equal(withStream.arch, "arm64");
});

test("every Windows image sets the box user's password never to expire and the maximum password age to unlimited, records it, and its check fails one that expires", () => {
  const firstLogon = readFileSync(join(SETUP, "proxmox-qemu", "answer", "bb-box", "firstlogon.ps1"), "utf8");
  const refresh = readFileSync(join(SETUP, "windows", "refresh.ps1"), "utf8");
  const check = readFileSync(join(SETUP, "windows", "check.ps1"), "utf8");
  const build = readFileSync(join(SETUP, "proxmox-qemu", "build.sh"), "utf8");
  const tart = readFileSync(join(SETUP, "tart", "prepare-windows-image.sh"), "utf8");
  const current = { kind: "windows-arm64-desktop", record: null } as unknown as Parameters<typeof windowsRecord>[0];

  const settings = /Set-LocalUser -Name [^\n]+ -PasswordNeverExpires \$true\n\s*net\.exe accounts \/maxpwage:unlimited/;
  const firstStep = firstLogon.indexOf("-PasswordNeverExpires $true");
  assert.match(firstLogon, settings);
  assert.ok(firstStep > 0 && firstStep < firstLogon.indexOf("Step 'VirtIO drivers"), "before anything else the first logon does");
  assert.match(refresh, settings);
  assert.ok(refresh.indexOf("-PasswordNeverExpires $true") < refresh.indexOf("Update-Windows\n"), "before Windows Update, which may restart the box");
  assert.match(check, /Check "box user's password never expires" \{\n[^\n]*Get-LocalUser[^\n]*\n[^\n]*\$null -ne \$user\.PasswordExpires[^\n]*throw[^\n]*\n[^\n]*Maximum password age[^\n]*\n[^\n]*-ne 'Unlimited'[^\n]*throw/);
  assert.match(build, /"hardware-cursor": "1", "password-never-expires": "1"\}/);
  assert.match(tart, /"hardware-cursor":"1","password-never-expires":"1",/);
  assert.equal(windowsRecord(current, [], "build.1", 0, "digest").tools["password-never-expires"], "1", "a refresh records it, as refresh.ps1 sets it");
});

test("setup/windows/pins.json has the Windows build scripts' pins, Node.js included", () => {
  const pins = (JSON.parse(readFileSync(join(SETUP, "windows", "pins.json"), "utf8")) as { tools: { name: string; arch: string; version: string; url: string; sha256: string }[] }).tools;
  const common: Record<string, string> = { PWSH: "pwsh", GIT: "git", GH: "gh", CUA: "cua-driver", VS: "vs-buildtools", LLVM: "llvm", RUSTUP: "rustup", NODE: "node", CLAUDE: "claude-code", CODEX: "codex", PI: "pi", FFMPEG: "ffmpeg" };
  // bb-box-stream's encoder (060) on both: Cisco's x64 and arm64 builds.
  for (const [script, arch, names] of [
    ["proxmox-qemu/build.sh", "x86_64", { ...common, OPENH264: "openh264" }],
    ["tart/prepare-windows-image.sh", "arm64", { ...common, OPENH264: "openh264" }],
  ] as [string, string, Record<string, string>][]) {
    const lines = Object.fromEntries([...readFileSync(join(SETUP, script), "utf8").matchAll(/^([A-Z0-9]+)_(VERSION|SHA256|URL)=(\S+)$/gm)].map((match) => [`${match[1]}_${match[2]}`, match[3]!]));
    const ours = pins.filter((pin) => pin.arch === arch);
    assert.deepEqual(ours.map((pin) => pin.name).sort(), Object.values(names).sort(), `${arch}: one pin per tool`);
    for (const [prefix, name] of Object.entries(names)) {
      const pin = ours.find((one) => one.name === name)!;
      assert.equal(pin.version, lines[`${prefix}_VERSION`], `${script}'s ${name} version`);
      assert.equal(pin.sha256.toUpperCase(), lines[`${prefix}_SHA256`]?.toUpperCase(), `${script}'s ${name} SHA-256`);
      assert.ok(pin.url.startsWith("https://") && (name === "vs-buildtools" || pin.url.includes(pin.version)), `${name}'s URL names its version`);
      if (lines[`${prefix}_URL`] && name !== "vs-buildtools") assert.equal(pin.url, lines[`${prefix}_URL`], `${script}'s ${name} URL`);
    }
  }
});

const TOOL_ARCH = process.arch === "arm64" ? "arm64" : "x86_64";
const CODEX_TARGET = TOOL_ARCH === "arm64" ? "aarch64-unknown-linux-musl" : "x86_64-unknown-linux-musl";
const FAKE_NPM = `#!/bin/bash
set -e
[ "$1" = install ] || exit 0
prefix='' package=''
while [ $# -gt 0 ]; do
  case $1 in --prefix | --cache) [ "$1" != --prefix ] || prefix=$2; shift ;; *.tgz) package=$1 ;; esac
  shift
done
manifest=$(tar -xzOf "$package" package/package.json)
name=$(jq -r .name <<<"$manifest")
rm -rf "$prefix/lib/node_modules/$name" && mkdir -p "$prefix/lib/node_modules/$name" "$prefix/bin"
tar -xzf "$package" -C "$prefix/lib/node_modules/$name" --strip-components 1
jq -r '.bin | to_entries[] | "\\(.key) \\(.value)"' <<<"$manifest" | while read -r command file; do ln -sfn "../lib/node_modules/$name/$file" "$prefix/bin/$command"; done
`;

interface HomeTools {
  readonly home: string;
  readonly artifacts: string;
  readonly env: NodeJS.ProcessEnv;
  pins(claude: string, sha?: string): string;
  install(pins: string): ReturnType<typeof spawnSync>;
}

function homeTools(): HomeTools {
  const root = tempDir("home-tools");
  const home = join(root, "home");
  const stubs = join(root, "stubs");
  const artifacts = join(root, "artifacts");
  for (const dir of [home, stubs, artifacts]) mkdirSync(dir);
  writeFileSync(join(stubs, "runuser"), '#!/bin/sh\n[ "$1" != -u ] || shift 2\n[ "$1" != -- ] || shift\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(join(stubs, "getent"), `#!/bin/sh\necho "$2:x:1000:1000::${home}:/bin/bash"\n`, { mode: 0o755 });
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  writeFileSync(join(home, ".local", "bin", "npm"), FAKE_NPM, { mode: 0o755 });
  const env = { ...process.env, PATH: `${stubs}:${process.env.PATH}` };

  const codex = join(root, "codex");
  mkdirSync(join(codex, "bin"), { recursive: true });
  writeFileSync(join(codex, "bin", "codex"), "#!/bin/sh\necho 'codex-cli 0.157.1'\n", { mode: 0o755 });
  writeFileSync(join(codex, "bin", "codex-code-mode-host"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(codex, "codex-package.json"), JSON.stringify({ layoutVersion: 1, version: "0.157.1", target: CODEX_TARGET }));
  execFileSync("tar", ["-czf", join(artifacts, `codex-package-${CODEX_TARGET}.tar.gz`), "-C", codex, "bin", "codex-package.json"]);
  const pi = join(root, "pi", "package");
  mkdirSync(join(pi, "dist"), { recursive: true });
  writeFileSync(join(pi, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.87.1", bin: { pi: "dist/cli.js" } }));
  writeFileSync(join(pi, "dist", "cli.js"), "#!/bin/sh\necho 0.87.1\n", { mode: 0o755 });
  execFileSync("tar", ["-czf", join(artifacts, "pi-coding-agent-0.87.1.tgz"), "-C", join(root, "pi"), "package"]);

  const sha = (file: string) => execFileSync("sha256sum", [join(artifacts, file)], { encoding: "utf8" }).split(/\s+/)[0]!;
  let made = 0;
  return {
    home,
    artifacts,
    env,
    pins(claude, claudeSha) {
      mkdirSync(join(artifacts, claude), { recursive: true });
      writeFileSync(join(artifacts, claude, "claude"), `#!/bin/sh\necho '${claude} (Claude Code)'\n`, { mode: 0o755 });
      const pins = join(root, `pins-${made++}.json`);
      const tool = (name: string, version: string, url: string, file: string, home: string) => ({ name, version, arch: TOOL_ARCH, url, sha256: sha(file), source: "test", home });
      writeFileSync(
        pins,
        JSON.stringify({
          tools: [
            { ...tool("claude-code", claude, `https://example.com/${claude}/claude`, `${claude}/claude`, "claude-native"), ...(claudeSha ? { sha256: claudeSha } : {}) },
            tool("codex", "0.157.1", `https://example.com/codex-package-${CODEX_TARGET}.tar.gz`, `codex-package-${CODEX_TARGET}.tar.gz`, "codex-standalone"),
            tool("pi", "0.87.1", "https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-0.87.1.tgz", "pi-coding-agent-0.87.1.tgz", "npm-global"),
          ],
        }),
      );
      return pins;
    },
    install(pins) {
      const artifactsFor = join(root, `artifacts-for-${made}`);
      rmSync(artifactsFor, { recursive: true, force: true });
      mkdirSync(artifactsFor);
      for (const file of readdirSync(artifacts, { withFileTypes: true })) if (file.isFile()) execFileSync("cp", [join(artifacts, file.name), artifactsFor]);
      const claude = (JSON.parse(readFileSync(pins, "utf8")) as { tools: { version: string }[] }).tools[0]!.version;
      execFileSync("cp", [join(artifacts, claude, "claude"), artifactsFor]);
      return spawnSync("bash", [join(SETUP, "proxmox-lxc", "template", "guest", "install-home-tools.sh"), pins, artifactsFor, userInfo().username], { env, encoding: "utf8" });
    },
  };
}

test("install-home-tools.sh installs Claude Code, Codex and Pi in the box user's home, in the layouts their own updaters use (113)", () => {
  const tools = homeTools();
  const first = tools.install(tools.pins("2.1.283"));
  assert.equal(first.status, 0, String(first.stderr));
  const home = tools.home;
  const release = `.codex/packages/standalone/releases/0.157.1-${CODEX_TARGET}`;
  assert.match(String(first.stdout), new RegExp(`^installed claude-code 2\\.1\\.283 for \\S+ in ${home}/\\.local/share/claude/versions/2\\.1\\.283\\n`));
  assert.ok(String(first.stdout).includes(`installed codex 0.157.1 for ${userInfo().username} in ${home}/${release}\n`));
  assert.ok(String(first.stdout).includes(`installed pi 0.87.1 for ${userInfo().username} in ${home}/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent\n`), "npm's own folder, apart from Claude Code's (125)");

  assert.equal(readlinkSync(join(home, ".local/bin/claude")), "../share/claude/versions/2.1.283", "where claude update looks");
  assert.equal(readlinkSync(join(home, ".codex/packages/standalone/current")), `releases/0.157.1-${CODEX_TARGET}`, "where codex update looks");
  assert.equal(readlinkSync(join(home, release, "codex")), "bin/codex");
  assert.equal(statSync(join(home, release)).mode & 0o777, 0o755, "a release folder others may read, as Codex's own installer makes it");
  assert.equal(readlinkSync(join(home, ".local/bin/codex")), "../../.codex/packages/standalone/current/bin/codex");
  assert.equal(readlinkSync(join(home, ".npm-global/bin/pi")), "../lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js", "npm's own global install, so pi update --self uses npm");
  assert.equal(existsSync(join(home, ".local/bin/pi")), false, "nothing of npm's beside Claude Code's own command (125)");
  const bins = `${join(home, ".local/bin")}:${join(home, ".npm-global/bin")}`;
  const run = (command: string) => execFileSync(command, ["--version"], { env: { PATH: `${bins}:/usr/bin:/bin` }, encoding: "utf8" }).trim();
  assert.deepEqual([run("claude"), run("codex"), run("pi")], ["2.1.283 (Claude Code)", "codex-cli 0.157.1", "0.87.1"]);

  const headless = readFileSync(join(SETUP, "proxmox-lxc", "template", "guest", "check-headless.sh"), "utf8").split("\n");
  const helper = headless.find((line) => line.startsWith("t() "))!;
  const check = (name: string, path: string) =>
    execFileSync("bash", ["-c", `${helper}\n${headless.find((line) => line.startsWith(`t "${name}"`))!}`], { env: { HOME: home, PATH: `${path}:/usr/bin:/bin` }, encoding: "utf8" });
  assert.match(check("agent CLIs the box user owns", bins), /^agent CLIs the box user owns\s+ok   claude, codex and pi in /);
  assert.match(check("codex code-mode host", bins), new RegExp(`^codex code-mode host\\s+ok   ${home}/${release}/bin/codex-code-mode-host\\n$`));
  const shadow = join(tempDir("machine-bin"), "bin");
  mkdirSync(shadow);
  writeFileSync(join(shadow, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  assert.match(check("agent CLIs the box user owns", `${shadow}:${bins}`), new RegExp(`^agent CLIs the box user owns\\s+FAIL claude runs ${shadow}/claude, outside `));
  assert.ok(readFileSync(join(SETUP, "..", "src", "backends", "docker", "backend.ts"), "utf8").includes(headless.find((line) => line.startsWith('t "agent CLIs the box user owns"'))!), "Docker's image checks it too");

  mkdirSync(join(home, ".codex/packages/standalone/releases/.staging.left-by-a-failed-install/bin"), { recursive: true });
  const again = tools.install(tools.pins("2.1.300"));
  assert.equal(again.status, 0, String(again.stderr));
  assert.deepEqual(readdirSync(join(home, ".local/share/claude/versions")), ["2.1.300"], "a refresh leaves one version, as claude update does");
  assert.equal(run("claude"), "2.1.300 (Claude Code)");
  assert.deepEqual(readdirSync(join(home, ".codex/packages/standalone/releases")), [`0.157.1-${CODEX_TARGET}`], "one release, and no staging a failed install left");

  const refused = tools.install(tools.pins("2.1.301", "0".repeat(64)));
  assert.notEqual(refused.status, 0);
  assert.match(String(refused.stderr), /claude-code artifact does not match its pinned SHA-256/);
  assert.equal(run("claude"), "2.1.300 (Claude Code)", "a download that does not match its pin changes nothing");
});

test("install-home-tools.sh refuses a Codex package that lacks codex-code-mode-host", () => {
  const tools = homeTools();
  const broken = tempDir("codex-no-host");
  mkdirSync(join(broken, "bin"));
  writeFileSync(join(broken, "bin", "codex"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(broken, "codex-package.json"), JSON.stringify({ version: "0.157.1", target: CODEX_TARGET }));
  execFileSync("tar", ["-czf", join(tools.artifacts, `codex-package-${CODEX_TARGET}.tar.gz`), "-C", broken, "bin", "codex-package.json"]);
  const result = tools.install(tools.pins("2.1.283"));
  assert.notEqual(result.status, 0);
  assert.match(String(result.stderr), /codex 0\.157\.1 has no executable bin\/codex-code-mode-host/);
  assert.equal(existsSync(join(tools.home, ".local/bin/codex")), false);
});

test("install-tools.sh removes the root-owned copies and links an older image has of the tools now in the box user's home (113)", () => {
  const root = tempDir("root-owned-copies");
  const artifacts = join(root, "artifacts");
  const prefix = join(root, "prefix");
  const bindir = join(root, "bin");
  for (const dir of [artifacts, bindir, join(prefix, "codex-0.150.0", "bin"), join(prefix, "pi-0.80.0"), join(prefix, "codex-tools-1")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(artifacts, "kept"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(prefix, "codex-0.150.0", "bin", "codex"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(prefix, "pi-0.80.0", "pi"), "#!/bin/sh\n", { mode: 0o755 });
  execFileSync("ln", ["-s", join(prefix, "codex-0.150.0", "bin", "codex"), join(bindir, "codex")]);
  execFileSync("ln", ["-s", join(prefix, "pi-0.80.0", "pi"), join(bindir, "pi")]);
  const sha = execFileSync("sha256sum", [join(artifacts, "kept")], { encoding: "utf8" }).split(/\s+/)[0]!;
  const pins = join(root, "pins.json");
  writeFileSync(
    pins,
    JSON.stringify({
      tools: [
        { name: "kept", version: "1.0.0", arch: TOOL_ARCH, url: "https://example.com/kept", sha256: sha, strip: 0, file: "kept", links: { kept: "kept" } },
        { name: "codex", version: "0.157.1", arch: TOOL_ARCH, url: "https://example.com/codex.tar.gz", sha256: sha, home: "codex-standalone" },
        { name: "pi", version: "0.87.1", arch: TOOL_ARCH, url: "https://example.com/pi.tgz", sha256: sha, home: "npm-global" },
      ],
    }),
  );
  const out = execFileSync("bash", [join(SETUP, "proxmox-lxc", "template", "guest", "install-tools.sh"), pins, artifacts, prefix, bindir], { encoding: "utf8" });
  assert.match(out, /installed kept 1\.0\.0/);
  assert.deepEqual(readdirSync(bindir), ["kept"], "the box user's own copies are no longer shadowed");
  assert.deepEqual(readdirSync(prefix).sort(), ["codex-tools-1", "kept-1.0.0"]);
});

test("Windows scripts install Codex's complete package and check codex-code-mode-host.exe beside codex.exe", () => {
  const pins = JSON.parse(readFileSync(join(SETUP, "windows", "pins.json"), "utf8")) as { tools: { name: string; arch: string; url: string }[] };
  const codexPins = pins.tools.filter((tool) => tool.name === "codex");

  assert.deepEqual(
    codexPins.map((tool) => [tool.arch, tool.url.split("/").at(-1)]),
    [
      ["x86_64", "codex-package-x86_64-pc-windows-msvc.tar.gz"],
      ["arm64", "codex-package-aarch64-pc-windows-msvc.tar.gz"],
    ],
  );

  const firstLogon = readFileSync(join(SETUP, "proxmox-qemu", "answer", "bb-box", "firstlogon.ps1"), "utf8");
  const refresh = readFileSync(join(SETUP, "windows", "refresh.ps1"), "utf8");
  const check = readFileSync(join(SETUP, "windows", "check.ps1"), "utf8");
  const homeTools = readFileSync(join(SETUP, "windows", "home-tools.ps1"), "utf8");

  assert.match(homeTools, /System32\\tar\.exe" -xzf \$File -C \$staging/);
  assert.match(homeTools, /foreach \(\$program in 'bin\\codex\.exe', 'bin\\codex-code-mode-host\.exe'\) \{\n\s+if \(-not \(Test-Path -LiteralPath \(Join-Path \$staging \$program\) -PathType Leaf\)\) \{ throw "codex \$Version has no \$program" \}/);
  assert.match(check, /Check 'Codex code-mode host beside codex'[\s\S]*codex-code-mode-host\.exe/);
});

test("Windows images install Claude Code, Codex and Pi as the box user, where their updaters look, and drop the machine PATH's copies (113)", () => {
  const firstLogon = readFileSync(join(SETUP, "proxmox-qemu", "answer", "bb-box", "firstlogon.ps1"), "utf8");
  const refresh = readFileSync(join(SETUP, "windows", "refresh.ps1"), "utf8");
  const check = readFileSync(join(SETUP, "windows", "check.ps1"), "utf8");
  const homeTools = readFileSync(join(SETUP, "windows", "home-tools.ps1"), "utf8");

  assert.match(firstLogon, /foreach \(\$tool in @\(@\{ name = 'claude-code'; pin = \$build\.claude \}, @\{ name = 'codex'; pin = \$build\.codex \}, @\{ name = 'pi'; pin = \$build\.pi \}\)\) \{[\s\S]*?& C:\\bb-box\\home-tools\.ps1 -Name \$tool\.name -File \$file -Version \$tool\.pin\.version/);
  for (const name of ["claude-code", "codex", "pi"]) {
    assert.match(refresh, new RegExp(`'${name}' = \\{ param\\(\\$pin, \\$file\\) & "\\$dir\\\\home-tools\\.ps1" -Name ${name} -File \\$file -Version \\$pin\\.version`), `refresh.ps1 installs ${name} for the box user`);
  }
  assert.doesNotMatch(firstLogon + refresh, /Install-Tool (claude|codex|pi)\b/, "no machine-wide copies");
  for (const script of ["proxmox-qemu/build.sh", "tart/prepare-windows-image.sh"]) {
    assert.match(readFileSync(join(SETUP, script), "utf8"), /cp [^\n]*"\$here\/\.\.\/windows\/home-tools\.ps1"/, `${script} copies home-tools.ps1 for the first logon`);
  }

  assert.match(homeTools, /\$versions = Join-Path \$env:USERPROFILE '\.local\\share\\claude\\versions'/, "where claude update keeps versions");
  assert.match(homeTools, /\$root = Join-Path \$env:USERPROFILE '\.codex\\packages\\standalone'/, "where codex update keeps releases");
  assert.match(homeTools, /New-Item -ItemType Junction -Path \$current -Target \$release/);
  assert.match(homeTools, /'codex' = Join-Path \$env:LOCALAPPDATA 'Programs\\OpenAI\\Codex\\bin'/);
  assert.match(homeTools, /New-Item -ItemType Junction -Path \$visible -Target \(Join-Path \$current 'bin'\)/);
  assert.match(homeTools, /& \$Npm config set prefix \$prefix --location=user/, "npm installs and updates pi in the box user's prefix");
  assert.match(homeTools, /& \$Npm install -g --cache \$cache --ignore-scripts [^\n]*\$File/);
  assert.match(homeTools, /\$path = \(@\(\$dirs\) \+ \$rest\) -join ';'\n\s+if \(\$path -ne \(Get-ScopedPath 'User'\)\) \{ Set-ScopedPath 'User' \$path \}/, "the box user's copy first on its own PATH");
  assert.match(homeTools, /'codex' = @\(\$UserBinOf\['codex'\], \$CodexElevatedBin\)/, "elevated sessions find Codex's own bin first, then the folder that runs the release current names");
  assert.match(homeTools, /\$userPath = \$UserPathOf\[\$Name\][\s\S]*Set-FirstOnUserPath \$userPath/);
  assert.match(homeTools, /\$_ -and \$_\.TrimEnd\('\\'\) -ne \$dir -and -not \$_\.StartsWith\("\$dir\\", 'OrdinalIgnoreCase'\)/, "machine PATH entries in or under the old copy go");
  assert.match(homeTools, /Remove-MachineCopy \(Join-Path \$MachineCopies \$MachineCopyOf\[\$Name\]\)/);
  assert.match(homeTools, /\$MachineCopies = 'C:\\Program Files\\bb-box-tools'/);
  assert.match(check, /Check "Claude Code, Codex and Pi are the box user's own"[\s\S]*StartsWith\("\$env:USERPROFILE\\"[\s\S]*\\bb-box-tools\\\\\(claude\|codex\|pi\)/);
});

test("refresh.ps1 reads no version for Claude Code, Codex or Pi while the machine-wide copy is there, so a refresh moves an image whose pins did not change to the box user's copies (113)", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const root = tempDir("refresh-versions");
  const machineTools = join(root, "bb-box-tools");
  const env = { USERPROFILE: join(root, "profile"), LOCALAPPDATA: join(root, "local"), APPDATA: join(root, "roaming") };
  const program = (path: string, says: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `#!/bin/sh\necho '${says}'\n`, { mode: 0o755 });
  };
  program(join(env.USERPROFILE, ".local", "bin", "claude.exe"), "2.1.283 (Claude Code)");
  program(join(env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin", "codex.exe"), "codex-cli 0.157.1");
  program(join(env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin", "codex-code-mode-host.exe"), "");
  program(join(env.APPDATA, "npm", "pi.cmd"), "0.87.1");
  const harness = [
    "$ErrorActionPreference = 'Stop'",
    "$tokens = $null; $errors = $null",
    "$ast = [Management.Automation.Language.Parser]::ParseFile($env:REFRESH_SCRIPT, [ref]$tokens, [ref]$errors)",
    "if ($errors.Count) { throw ($errors -join '; ') }",
    "$versionOf = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Version-Of' }, $true)",
    "$assignment = $ast.Find({ param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$versions' }, $true)",
    ". ([scriptblock]::Create($versionOf.Extent.Text))",
    "$tools = $env:MACHINE_TOOLS",
    ". ([scriptblock]::Create($assignment.Extent.Text))",
    "$out = [ordered]@{}",
    "foreach ($name in 'claude-code', 'codex', 'pi') { $out[$name] = Version-Of $versions[$name] }",
    "$out | ConvertTo-Json -Compress",
  ].join("\n");
  const versions = () =>
    JSON.parse(
      execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", harness], {
        env: { ...process.env, ...env, REFRESH_SCRIPT: join(SETUP, "windows", "refresh.ps1"), MACHINE_TOOLS: machineTools },
        encoding: "utf8",
      }).trim(),
    ) as Record<string, string | null>;

  assert.deepEqual(versions(), { "claude-code": "2.1.283", codex: "0.157.1", pi: "0.87.1" }, "the box user's copies, at their pins");
  for (const folder of ["claude", "codex", "pi"]) mkdirSync(join(machineTools, folder), { recursive: true });
  assert.deepEqual(versions(), { "claude-code": null, codex: null, pi: null }, "with an older image's machine-wide copies, each is installed again, which removes them");
});

const REFRESH_FUNCTIONS_HARNESS = (names: string[], variables: string[], body: string[]) =>
  [
    "$ErrorActionPreference = 'Stop'",
    "$tokens = $null; $errors = $null",
    "$ast = [Management.Automation.Language.Parser]::ParseFile($env:REFRESH_SCRIPT, [ref]$tokens, [ref]$errors)",
    "if ($errors.Count) { throw ($errors -join '; ') }",
    `foreach ($name in ${names.map((name) => `'${name}'`).join(", ")}) { . ([scriptblock]::Create($ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true).Extent.Text)) }`,
    `foreach ($variable in ${variables.map((name) => `'$${name}'`).join(", ")}) { . ([scriptblock]::Create($ast.Find({ param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq $variable }, $false).Extent.Text)) }`,
    ...body,
  ].join("\n");

function runRefreshFunctions(harness: string, env: Record<string, string>) {
  return spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", harness], {
    env: { ...process.env, ...env, REFRESH_SCRIPT: join(SETUP, "windows", "refresh.ps1"), SystemDrive: "/" },
    encoding: "utf8",
  });
}

test("refresh.ps1 removes Windows' superseded components, and a restart comes first when Windows asks for one, as an image grew by each month's updates", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const root = tempDir("refresh-components");
  const said = join(root, "dism-args");
  const dism = join(root, "dism.ps1");
  writeFileSync(
    dism,
    `Set-Content -LiteralPath '${said}' -Value ($args -join ' ')\n'[==========================100.0%==========================]'\n'Error: 0x800f081f'\n'The source files could not be found.'\nexit [int]$env:DISM_EXIT\n`,
  );
  const harness = REFRESH_FUNCTIONS_HARNESS(
    ["Step", "Get-FreeBytes", "Step-Freed", "Remove-SupersededComponents"],
    ["DismAsksForRestart", "DismLog"],
    ["$Dism = $env:FAKE_DISM; $restart = $false", "Remove-SupersededComponents", "\"restart: $restart\""],
  );
  const run = (exit: number) => runRefreshFunctions(harness, { FAKE_DISM: dism, DISM_EXIT: String(exit) });

  const cleaned = run(0);
  assert.equal(cleaned.status, 0, cleaned.stderr);
  assert.equal(readFileSync(said, "utf8").trim(), "/English /Online /Cleanup-Image /StartComponentCleanup /ResetBase");
  assert.match(cleaned.stdout, /Component store: superseded components removed: -?[\d.]+ GB freed/);
  assert.match(cleaned.stdout, /restart: False/);

  const restartFirst = { "0x800F082F": -2146498513, "0x800F0806, pending operations": -2146498554, "3010, done with a restart to come": 3010 };
  for (const [code, exit] of Object.entries(restartFirst)) {
    const pending = run(exit);
    assert.equal(pending.status, 0, pending.stderr);
    assert.match(pending.stdout, /Component store: Windows asks for a restart first[\s\S]*restart: True/, `DISM's ${code}: the refresh restarts the box and runs again`);
  }

  const failed = run(5);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout + failed.stderr, /DISM could not remove superseded components \(exit 0x00000005\): Error: 0x800f081f The source files could not be found\. \S*dism\.log says more\./);

  const refresh = readFileSync(join(SETUP, "windows", "refresh.ps1"), "utf8");
  assert.match(refresh, /if \(-not \$restart\) \{ Remove-SupersededComponents \}\n\s+if \(\$restart\) \{ Step 'a restart, then this again'; exit 3010 \}/, "only once nothing else waits for a restart, and before the record");
});

test("refresh.ps1 removes Edge's installer copies and downloads, not Edge, and leaves them while an Edge installer still runs, but not for Edge's updater", async (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const root = tempDir("refresh-edge");
  const sleep = execFileSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).trim();
  const file = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x");
  };
  const runningAs = async (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(sleep, path);
    const running = spawn(path, ["60"], { stdio: "ignore" });
    t.after(() => running.kill());
    await new Promise((started) => running.once("spawn", started));
    return async () => {
      running.kill();
      await new Promise((ended) => running.once("exit", ended));
    };
  };
  const leftovers = [join(root, "Edge", "Temp", "source1124", "setup.exe"), join(root, "EdgeUpdate", "Download", "{56EB18F8}", "update.exe")];
  const edge = join(root, "Edge", "Application", "158.0.4370.61", "msedge.exe");
  const harness = REFRESH_FUNCTIONS_HARNESS(
    ["Step", "Get-FreeBytes", "Step-Freed", "Get-EdgeInstallers", "Remove-EdgeInstallerLeftovers"],
    ["EdgeInstallerLeftovers", "EdgeInstallerNames"],
    ["$EdgeRoot = $env:FAKE_EDGE_ROOT; $EdgeUpdateWaitSeconds = 0", "Remove-EdgeInstallerLeftovers"],
  );
  const run = () => runRefreshFunctions(harness, { FAKE_EDGE_ROOT: root });

  for (const path of [...leftovers, edge]) file(path);
  const installers = [join(root, "Edge", "Application", "158.0.4370.61", "Installer", "setup"), join(root, "EdgeUpdate", "Install", "{8F2B}", "MicrosoftEdge_X64_158.0.4370.61")];
  for (const installer of installers) {
    const stop = await runningAs(installer);
    const whileInstalling = run();
    await stop();
    assert.equal(whileInstalling.status, 0, whileInstalling.stderr);
    assert.match(whileInstalling.stdout, /Edge: still updating itself after 0 s, so its installer files stay/, `while ${installer} runs`);
    for (const path of leftovers) assert.ok(existsSync(path), `${path} stays while ${installer} runs`);
  }

  await runningAs(join(root, "EdgeUpdate", "MicrosoftEdgeUpdate"));
  const after = run();
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /Edge: its installers' copies and downloads removed: -?[\d.]+ GB freed/, "Edge's updater, which keeps running, does not hold them");
  for (const path of leftovers) assert.equal(existsSync(path), false, `${path} is removed`);
  for (const folder of ["Edge/Temp", "EdgeUpdate/Download"]) assert.ok(existsSync(join(root, folder)), `${folder} itself stays`);
  assert.ok(existsSync(edge), "Edge itself stays");

  const refresh = readFileSync(join(SETUP, "windows", "refresh.ps1"), "utf8");
  assert.match(refresh, /Remove-Item "\$env:TEMP\\\*", "\$env:SystemRoot\\Temp\\\*" [^\n]*\n\s+Remove-EdgeInstallerLeftovers\n\s+Step 'Done'/, "as the refresh cleans up, last");
});

test("home-tools.ps1 gives npm a cache of its own for Pi and removes it after, as Linux and macOS do", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const root = tempDir("home-tools-npm");
  const appData = join(root, "roaming");
  const said = join(root, "npm-args");
  const npm = join(root, "npm");
  mkdirSync(join(root, "tmp"));
  writeFileSync(
    npm,
    `#!/bin/sh\n[ "$1" = install ] || exit 0\nprintf '%s\\n' "$@" >'${said}'\nwhile [ $# -gt 0 ]; do [ "$1" != --cache ] || { mkdir -p "$2/_cacache" && : >"$2/_cacache/index"; }; shift; done\nmkdir -p '${join(appData, "npm")}' && : >'${join(appData, "npm", "pi.cmd")}'\n`,
    { mode: 0o755 },
  );
  const harness = [
    "$ErrorActionPreference = 'Stop'",
    "$tokens = $null; $errors = $null",
    "$ast = [Management.Automation.Language.Parser]::ParseFile($env:HOME_TOOLS, [ref]$tokens, [ref]$errors)",
    "if ($errors.Count) { throw ($errors -join '; ') }",
    "foreach ($name in 'Get-ProgramsIn', 'Stop-ProgramsIn', 'Install-NpmGlobal') { . ([scriptblock]::Create($ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true).Extent.Text)) }",
    "$UserBinOf = @{ 'pi' = Join-Path $env:APPDATA 'npm' }",
    "$Npm = $env:FAKE_NPM; $File = 'pi-coding-agent-0.87.1.tgz'; $Version = '0.87.1'",
    "Install-NpmGlobal | Out-Null",
  ].join("\n");
  execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", harness], {
    env: { ...process.env, APPDATA: appData, TMPDIR: join(root, "tmp"), HOME_TOOLS: join(SETUP, "windows", "home-tools.ps1"), FAKE_NPM: npm },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const args = readFileSync(said, "utf8").split("\n");
  const cache = args[args.indexOf("--cache") + 1]!;
  assert.ok(cache.startsWith(join(root, "tmp")), `npm's cache, ${cache}, is a temporary folder`);
  assert.equal(existsSync(cache), false, "and is removed after");
});

test("home-tools.ps1 stops only the running claude.exe in the box user's .local\\bin before it replaces it, not the other programs there", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const root = tempDir("home-tools-claude");
  const bin = join(root, "profile", ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const sleeper = execFileSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).trim();
  for (const program of ["claude.exe", "uv.exe"]) copyFileSync(sleeper, join(bin, program));
  const download = join(root, "claude-download");
  writeFileSync(download, "the new claude\n", { mode: 0o755 });
  const harness = [
    "$ErrorActionPreference = 'Stop'",
    "$tokens = $null; $errors = $null",
    "$ast = [Management.Automation.Language.Parser]::ParseFile($env:HOME_TOOLS, [ref]$tokens, [ref]$errors)",
    "if ($errors.Count) { throw ($errors -join '; ') }",
    "foreach ($node in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $true)) { . ([scriptblock]::Create($node.Extent.Text)) }",
    "$UserBinOf = @{ 'claude-code' = Join-Path $env:USERPROFILE '.local/bin' }",
    "$File = $env:DOWNLOAD; $Version = '2.1.283'",
    "$claude = Start-Process -FilePath (Join-Path $UserBinOf['claude-code'] 'claude.exe') -ArgumentList 300 -PassThru",
    "$uv = Start-Process -FilePath (Join-Path $UserBinOf['claude-code'] 'uv.exe') -ArgumentList 300 -PassThru",
    "Start-Sleep -Milliseconds 300",
    "Install-ClaudeNative | Out-Null",
    "$claude.WaitForExit(5000) | Out-Null",
    "@{ claude = $claude.HasExited; uv = $uv.HasExited } | ConvertTo-Json -Compress",
    "Stop-Process -Id $uv.Id -Force",
  ].join("\n");
  const ran = JSON.parse(
    execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", harness], {
      env: { ...process.env, USERPROFILE: join(root, "profile"), DOWNLOAD: download, HOME_TOOLS: join(SETUP, "windows", "home-tools.ps1") },
      encoding: "utf8",
    }).trim(),
  ) as { claude: boolean; uv: boolean };
  assert.deepEqual(ran, { claude: true, uv: false }, "claude.exe is stopped, and uv, which also lives there, keeps running");
  assert.equal(readFileSync(join(bin, "claude.exe"), "utf8"), "the new claude\n");
  assert.equal(readFileSync(join(root, "profile", ".local", "share", "claude", "versions", "2.1.283"), "utf8"), "the new claude\n");
});

test("home-tools.ps1 stops only Pi's own running programs before npm replaces Pi, not the other global packages' programs", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const root = tempDir("home-tools-pi");
  const prefix = join(root, "roaming", "npm");
  const sleeper = execFileSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).trim();
  const programs = { pi: join(prefix, "node_modules", "@earendil-works", "pi-coding-agent", "bin", "helper.exe"), other: join(prefix, "node_modules", "@openai", "codex", "bin", "codex.exe") };
  for (const program of Object.values(programs)) {
    mkdirSync(dirname(program), { recursive: true });
    copyFileSync(sleeper, program);
  }
  const npm = join(root, "npm");
  writeFileSync(npm, `#!/bin/sh\n[ "$1" = install ] || exit 0\n: >'${join(prefix, "pi.cmd")}'\n`, { mode: 0o755 });
  mkdirSync(join(root, "tmp"));
  const harness = [
    "$ErrorActionPreference = 'Stop'",
    "$tokens = $null; $errors = $null",
    "$ast = [Management.Automation.Language.Parser]::ParseFile($env:HOME_TOOLS, [ref]$tokens, [ref]$errors)",
    "if ($errors.Count) { throw ($errors -join '; ') }",
    "foreach ($node in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $true)) { . ([scriptblock]::Create($node.Extent.Text)) }",
    "$UserBinOf = @{ 'pi' = Join-Path $env:APPDATA 'npm' }",
    "$Npm = $env:FAKE_NPM; $File = 'pi-coding-agent-0.87.1.tgz'; $Version = '0.87.1'",
    "$pi = Start-Process -FilePath $env:PI_PROGRAM -ArgumentList 300 -PassThru",
    "$other = Start-Process -FilePath $env:OTHER_PROGRAM -ArgumentList 300 -PassThru",
    "Start-Sleep -Milliseconds 300",
    "Install-NpmGlobal | Out-Null",
    "$pi.WaitForExit(5000) | Out-Null",
    "@{ pi = $pi.HasExited; other = $other.HasExited } | ConvertTo-Json -Compress",
    "Stop-Process -Id $other.Id -Force",
  ].join("\n");
  const ran = JSON.parse(
    execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", harness], {
      env: { ...process.env, APPDATA: join(root, "roaming"), TMPDIR: join(root, "tmp"), FAKE_NPM: npm, PI_PROGRAM: programs.pi, OTHER_PROGRAM: programs.other, HOME_TOOLS: join(SETUP, "windows", "home-tools.ps1") },
      encoding: "utf8",
    }).trim(),
  ) as { pi: boolean; other: boolean };
  assert.deepEqual(ran, { pi: true, other: false }, "Pi's program is stopped, and another global package's keeps running");
});

test("GitHub's node tests run the Windows scripts under the PowerShell that Windows images pin, with its telemetry off", () => {
  const pins = JSON.parse(readFileSync(join(SETUP, "windows", "pins.json"), "utf8")) as { tools: { name: string; arch: string; version: string }[] };
  const pinned = pins.tools.find((tool) => tool.name === "pwsh" && tool.arch === "x86_64")?.version;
  const workflow = readFileSync(fileURLToPath(new URL("../.github/workflows/test.yml", import.meta.url)), "utf8");
  const used = [...workflow.matchAll(/PowerShell\/releases\/download\/v([^/]+)\/powershell-([^-]+)-linux-x64\.tar\.gz/g)].map((match) => [match[1], match[2]]);
  assert.deepEqual(used, [[pinned, pinned]]);
  assert.match(workflow, /^ {6}POWERSHELL_TELEMETRY_OPTOUT: "1"$/m);
});

const CODEX_RELEASE = "0.157.1-x86_64-pc-windows-msvc";

function windowsCodexLayout(prefix: string) {
  const root = tempDir(prefix);
  const env = { USERPROFILE: join(root, "profile"), LOCALAPPDATA: join(root, "local"), APPDATA: join(root, "roaming"), SystemRoot: join(root, "windows") };
  const releases = join(env.USERPROFILE, ".codex", "packages", "standalone", "releases");
  const visible = join(env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin");
  mkdirSync(join(env.SystemRoot, "System32"), { recursive: true });
  execFileSync("ln", ["-s", execFileSync("sh", ["-c", "command -v tar"], { encoding: "utf8" }).trim(), join(env.SystemRoot, "System32", "tar.exe")]);
  const unpacked = join(root, "package");
  mkdirSync(join(unpacked, "bin"), { recursive: true });
  writeFileSync(join(unpacked, "codex-package.json"), JSON.stringify({ version: "0.157.1", target: "x86_64-pc-windows-msvc" }));
  writeFileSync(join(unpacked, "bin", "codex.exe"), `#!/bin/sh\nprintf 'arg:%s|' "$@"\nprintf 'stdin:'\ncat\nexit 7\n`, { mode: 0o755 });
  writeFileSync(join(unpacked, "bin", "codex-code-mode-host.exe"), "the new host\n");
  const pkg = join(root, "codex-package.tar.gz");
  execFileSync("tar", ["-czf", pkg, "-C", unpacked, "."]);
  return { env, releases, release: join(releases, CODEX_RELEASE), visible, pkg };
}

function runCodexInstall(layout: ReturnType<typeof windowsCodexLayout>, body: string[]) {
  const harness = [
    "$ErrorActionPreference = 'Stop'",
    "$tokens = $null; $errors = $null",
    "$ast = [Management.Automation.Language.Parser]::ParseFile($env:HOME_TOOLS, [ref]$tokens, [ref]$errors)",
    "if ($errors.Count) { throw ($errors -join '; ') }",
    "foreach ($node in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $true)) { . ([scriptblock]::Create($node.Extent.Text)) }",
    "foreach ($node in $ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.AssignmentStatementAst] -and $_.Left.Extent.Text -in '$UserBinOf', '$CodexElevatedBin', '$CodexThroughCurrent', '$CodexCmdThroughPs1' }) { . ([scriptblock]::Create($node.Extent.Text)) }",
    "function New-Item { param($ItemType, [Parameter(Position = 0)] $Path, $Target, [switch] $Force) Microsoft.PowerShell.Management\\New-Item -ItemType ($ItemType -replace '^Junction$', 'SymbolicLink') -Path $Path -Target $Target -Force:$Force }",
    "$File = $env:PACKAGE; $Version = '0.157.1'",
    ...body,
  ].join("\n");
  return spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", harness], {
    env: { ...process.env, ...layout.env, HOME_TOOLS: join(SETUP, "windows", "home-tools.ps1"), PACKAGE: layout.pkg },
    encoding: "utf8",
  });
}

function oldCodexRelease(layout: ReturnType<typeof windowsCodexLayout>) {
  const sleeper = execFileSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).trim();
  mkdirSync(join(layout.release, "bin"), { recursive: true });
  writeFileSync(join(layout.release, "codex-package.json"), "the old package\n");
  copyFileSync(sleeper, join(layout.release, "bin", "codex.exe"));
  writeFileSync(join(layout.release, "bin", "codex-code-mode-host.exe"), "the old host\n");
  mkdirSync(layout.visible, { recursive: true });
  copyFileSync(sleeper, join(layout.visible, "codex.exe"));
}

test("home-tools.ps1 stops a Codex started through Codex's own bin, as well as one started from its release, before it replaces that release (113)", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const layout = windowsCodexLayout("home-tools-codex-stop");
  oldCodexRelease(layout);
  const ran = runCodexInstall(layout, [
    "$throughBin = Start-Process -FilePath (Join-Path $UserBinOf['codex'] 'codex.exe') -ArgumentList 300 -PassThru",
    "$fromRelease = Start-Process -FilePath (Join-Path $env:USERPROFILE '.codex/packages/standalone/releases/0.157.1-x86_64-pc-windows-msvc/bin/codex.exe') -ArgumentList 300 -PassThru",
    "Start-Sleep -Milliseconds 300",
    "try { Install-CodexStandalone | Out-Null } finally {",
    "  $throughBin.WaitForExit(5000) | Out-Null; $fromRelease.WaitForExit(5000) | Out-Null",
    "  @{ throughBin = $throughBin.HasExited; fromRelease = $fromRelease.HasExited } | ConvertTo-Json -Compress",
    "  foreach ($p in $throughBin, $fromRelease) { if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force } }",
    "}",
  ]);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout.trim()), { throughBin: true, fromRelease: true }, "both are stopped");
  assert.deepEqual(readdirSync(layout.releases), [CODEX_RELEASE]);
  assert.deepEqual(readdirSync(layout.release).sort(), ["bin", "codex-package.json"]);
  assert.equal(readFileSync(join(layout.release, "bin", "codex-code-mode-host.exe"), "utf8"), "the new host\n");
});

test("home-tools.ps1 fails, and never leaves the new Codex inside the old, when it cannot remove the release it replaces (113)", { skip: process.getuid?.() === 0 ? "root can remove what the test protects" : false }, (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const layout = windowsCodexLayout("home-tools-codex-held");
  oldCodexRelease(layout);
  const held = join(layout.release, "bin");
  execFileSync("chmod", ["555", held]);
  try {
    const ran = runCodexInstall(layout, ["Install-CodexStandalone"]);
    assert.notEqual(ran.status, 0, "it fails");
    assert.match(ran.stderr, /could not remove the old release/);
    assert.doesNotMatch(ran.stdout, /installed/);
    assert.deepEqual(readdirSync(layout.release).sort(), ["bin", "codex-package.json"], "the release holds the new package and nothing more");
    assert.equal(readFileSync(join(layout.release, "bin", "codex-code-mode-host.exe"), "utf8"), "the new host\n");
    assert.deepEqual(readdirSync(layout.releases).filter((name) => name.includes(".staging.")), [], "no staging folder is left");
  } finally {
    for (const name of readdirSync(layout.releases)) execFileSync("chmod", ["-R", "u+w", join(layout.releases, name)]);
  }
});

test("Codex's script for elevated sessions runs the release current names, with its arguments, piped input and exit code (113)", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const layout = windowsCodexLayout("home-tools-codex-elevated");
  const installed = runCodexInstall(layout, ["Install-CodexStandalone | Out-Null"]);
  assert.equal(installed.status, 0, installed.stderr);
  const script = join(layout.env.LOCALAPPDATA, "bb-box", "codex-elevated", "codex.ps1");
  assert.match(readFileSync(join(layout.env.LOCALAPPDATA, "bb-box", "codex-elevated", "codex.cmd"), "utf8"), /pwsh\.exe" [^\n]*-File "%~dp0codex\.ps1" %\*/);
  const ran = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "'piped in' | & $env:CODEX_SCRIPT exec 'two words'; exit $LASTEXITCODE"], {
    env: { ...process.env, ...layout.env, CODEX_SCRIPT: script },
    encoding: "utf8",
  });
  assert.equal(ran.stdout, "arg:exec|arg:two words|stdin:piped in\n", ran.stderr);
  assert.equal(ran.status, 7);
});

test("windows-arm64-desktop refresh does not stage Proxmox boot.ps1", async () => {
  const armCurrent = { ...WINDOWS, kind: "windows-arm64-desktop" };
  const armWritten = new Map<string, Uint8Array>();
  const armCommand: CommandTransport = {
    probe: async () => true,
    run: async (script) => {
      if (script.includes("Start-Detached")) {
        return { exitCode: 0, stdout: "pid=4321 start=133000000000000000\n", stderr: "", timedOut: false, truncated: false, durationMs: 1 };
      }
      if (script.includes("@alive")) {
        return { exitCode: 0, stdout: "@alive=False\n@status=0\n@size=0\n@log\n\n", stderr: "", timedOut: false, truncated: false, durationMs: 1 };
      }
      return { exitCode: 0, stdout: "boot 1\n", stderr: "", timedOut: false, truncated: false, durationMs: 1 };
    },
    stream: async () => ({ exitCode: 0, timedOut: false }),
    writeFile: async (path, bytes) => {
      armWritten.set(path, bytes);
    },
    readFile: async () => new Uint8Array(),
  };
  const armImages: BackendImages = {
    windows: true,
    list: async () => ({ builds: [armCurrent], boxes: [] }),
    box: async () => ({ ref: "7100", bootMs: 5_000, steps: [], command: armCommand }),
    capture: async () => ({ ...armCurrent, ref: "7100", current: false }),
    replace: async (build) => ({ ...build, ref: armCurrent.ref, current: true }),
    remove: async () => undefined,
  };
  await refreshImage({
    images: armImages,
    current: armCurrent,
    setup: SETUP,
    bbUrl: "https://bb.example.com",
    bbApp: APP,
    signal: AbortSignal.timeout(60_000),
    restart: { timeoutMs: 1_000, pollMs: 0, steadyMs: 0 },
  });

  assert.equal(armWritten.has("C:\\bb-box\\build\\boot.ps1"), false);
});

test("Tart's prepare-windows-image.sh strips Proxmox SMBIOS address steps from firstlogon.ps1 and replaces the address check in check.ps1", () => {
  const tartScriptPath = join(SETUP, "tart", "prepare-windows-image.sh");
  const tartScript = readFileSync(tartScriptPath, "utf8");
  const startMarker = "# The first logon without the SMBIOS address";
  const endMarker = "\njson() {";
  const startIndex = tartScript.indexOf(startMarker);
  const endIndex = tartScript.indexOf(endMarker, startIndex);
  assert.ok(startIndex >= 0 && endIndex > startIndex, "prepare-windows-image.sh contains the Windows script strip block");

  const root = tempDir("tart-windows-strip");
  const answerDir = join(root, "answer");
  const workDir = join(root, "work");
  mkdirSync(join(answerDir, "bb-box"), { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const stripSnippet = [
    "set -euo pipefail",
    'die() { echo "$*" >&2; exit 1; }',
    tartScript.slice(startIndex, endIndex),
  ].join("\n");

  execFileSync("bash", ["-c", stripSnippet], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      here: join(SETUP, "tart"),
      template: join(SETUP, "proxmox-qemu"),
      a: answerDir,
      w: workDir,
    },
    encoding: "utf8",
  });

  const strippedFirstLogon = readFileSync(join(answerDir, "bb-box", "firstlogon.ps1"), "utf8");
  assert.doesNotMatch(strippedFirstLogon, /boot\.ps1|bb-box address|dns\.txt|\$build\.(address|gateway|dns)|Win64/);
  assert.match(strippedFirstLogon, /OpenSSH-ARM64-/);

  const strippedCheck = readFileSync(join(workDir, "check.ps1"), "utf8");
  const checkClock = readFileSync(join(SETUP, "tart", "windows", "check-clock.ps1"), "utf8").trim();
  assert.ok(strippedCheck.includes(checkClock));
  assert.doesNotMatch(strippedCheck, /address from the SMBIOS serial|boot\.log|dns\.txt|Get-NetIPInterface/);
});

test("boot.ps1 Get-SmbiosSerial parses SMBIOS tables under pwsh", (t) => {
  const probe = spawnSync("pwsh", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    t.skip("pwsh is not installed");
    return;
  }

  const smbiosHeader = [0, 3, 0, 0, 0, 0, 0, 0];
  const ascii = (value: string) => [...Buffer.from(value, "ascii")];
  const type0NoStrings = [0, 4, 0, 0, 0, 0];
  const type1 = (serialIndex: number, strings: string[]) => [
    1,
    8,
    1,
    0,
    1,
    0,
    0,
    serialIndex,
    ...(strings.length ? [...strings.flatMap((entry) => [...ascii(entry), 0]), 0] : [0, 0]),
  ];

  const cases = {
    type1First: [...smbiosHeader, ...type1(2, ["QEMU", "192.0.2.150/24 192.0.2.1"])],
    afterEmptyStructure: [...smbiosHeader, ...type0NoStrings, ...type1(1, ["192.0.2.151/24 192.0.2.1"])],
    serialIndexZero: [...smbiosHeader, ...type1(0, ["QEMU"])],
    truncatedStrings: [...smbiosHeader, 1, 8, 1, 0, 1, 0, 0, 1, ...ascii("192.0.2.152/24")],
    truncatedHeader: [...smbiosHeader, 1, 20, 1, 0],
  };

  const bootScriptPath = join(SETUP, "proxmox-qemu", "answer", "bb-box", "boot.ps1");
  const harness = [
    "$ErrorActionPreference = 'Stop'",
    "$tokens = $null; $errors = $null",
    "$ast = [Management.Automation.Language.Parser]::ParseFile($env:BOOT_SCRIPT_PATH, [ref]$tokens, [ref]$errors)",
    "if ($errors.Count) { throw ($errors -join '; ') }",
    "$fn = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-SmbiosSerial' }, $true)",
    "if (-not $fn) { throw 'Get-SmbiosSerial not found' }",
    ". ([scriptblock]::Create($fn.Extent.Text))",
    "$inputCases = $env:SMBIOS_CASES | ConvertFrom-Json",
    "$out = [ordered]@{}",
    "foreach ($prop in $inputCases.PSObject.Properties) {",
    "  $bytes = [byte[]]@($prop.Value | ForEach-Object { [byte]$_ })",
    "  $out[$prop.Name] = Get-SmbiosSerial $bytes",
    "}",
    "$out | ConvertTo-Json -Compress",
  ].join("\n");

  const output = execFileSync("pwsh", ["-NoProfile", "-Command", harness], {
    env: { ...process.env, BOOT_SCRIPT_PATH: bootScriptPath, SMBIOS_CASES: JSON.stringify(cases) },
    encoding: "utf8",
  });
  const parsed = JSON.parse(output.trim()) as Record<string, string | null>;

  assert.deepEqual(parsed, {
    type1First: "192.0.2.150/24 192.0.2.1",
    afterEmptyStructure: "192.0.2.151/24 192.0.2.1",
    serialIndexZero: null,
    truncatedStrings: null,
    truncatedHeader: null,
  });
});

test("refresh ignores indented continuation lines containing FAIL when counting failed trial checks", async () => {
  const indentedFailOnPass = fake({
    check: "iPhone 18 Pro boots ok   booted in 8.0 s\n  note: previous FAIL cleared\n",
  });
  const passed = await refresh(indentedFailOnPass);
  assert.equal(passed.ok, true, passed.reason ?? "");

  const indentedFailOnFailure = fake({
    check: [
      "iPhone 18 Pro xcuitest launch FAIL   the UI test showed no launch and automation session",
      "  2026-12-13 04:57:20 BBProbeUITests-Runner FAIL in helper",
      "  ** TEST EXECUTE FAILED **",
      "",
    ].join("\n"),
  });
  const failed = await refresh(indentedFailOnFailure);
  assert.equal(failed.ok, false);
  assert.match(failed.reason ?? "", /iPhone 18 Pro xcuitest launch FAIL   the UI test showed no launch and automation session/);
  assert.doesNotMatch(failed.reason ?? "", /BBProbeUITests-Runner FAIL in helper/);
});
