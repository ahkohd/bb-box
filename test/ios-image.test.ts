import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeShasum } from "./fake-mac.ts";
import { judgeImage, parseImageRecord, pinsDigest } from "../src/backends/images.ts";
import { HELD_PORTS } from "../src/backends/tart/device-host.ts";
import { DEVICE_MODELS } from "../src/core/device-models.ts";
import { parseOfferedDevices } from "../src/core/device-parse.ts";
import { IOS_COMPANION_PAIRINGS, IOS_CONTENT_SIZES } from "../src/core/device.ts";
import { PASTEBOARD_SERVER, PASTEBOARD_SERVER_LABEL, PASTEBOARD_SERVICES, SESSION_JOB_LABEL, sessionJobPlist } from "../src/device/user-session.ts";

const SETUP = join(import.meta.dirname, "..", "setup");
const IOS = join(SETUP, "tart", "ios");
const read = (name: string) => readFileSync(join(IOS, name), "utf8");
const devices = read("devices.tsv")
  .trim()
  .split("\n")
  .map((line) => line.split("\t"));
const slimList = read("slim/ios-27.0-24A434.txt").trim().split("\n");
const pins = Object.fromEntries(
  read("pins")
    .trim()
    .split("\n")
    .map((line) => line.split("=", 2) as [string, string]),
);

test("the image's devices are the model table's iOS models, with its screens' pixels, which the image's check compares", () => {
  const ios = DEVICE_MODELS.filter((model) => model.platform === "ios");
  assert.deepEqual(
    devices.map(([model]) => model),
    ios.map((model) => model.name),
  );
  for (const model of ios) {
    const [, native, width, height] = devices.find(([name]) => name === model.name)!;
    assert.match(native!, /^com\.apple\.CoreSimulator\.SimDeviceType\.[A-Za-z0-9-]+$/, model.name);
    assert.deepEqual([Number(width), Number(height)], [model.screen.pixels.width, model.screen.pixels.height], model.name);
  }
});

test("idb_companion is Meta's release, pinned by URL and SHA-256, at a version an image check passed with Xcode, with its MIT notice", () => {
  assert.deepEqual(Object.keys(pins), ["IDB_VERSION", "IDB_URL", "IDB_SHA256"]);
  assert.equal(pins.IDB_URL, `https://github.com/facebook/idb/releases/download/v${pins.IDB_VERSION}/idb-companion.macos-arm64.tar.gz`);
  assert.match(pins.IDB_SHA256!, /^[0-9a-f]{64}$/);
  assert.ok(IOS_COMPANION_PAIRINGS.some((pairing) => pairing.companion === pins.IDB_VERSION));
  const notice = read("idb-companion-LICENSE");
  assert.match(notice, /^MIT License\n\nCopyright \(c\) Meta Platforms, Inc\. and affiliates\./);
  assert.equal(createHash("sha256").update(notice).digest("hex"), "da6d3703ed11cbe42bd212c725957c98da23cbff1998c05fa4b3d976d1a58e93", "facebook/idb's LICENSE at the pinned tag");
});

test("the slimming list is the research's full list: 112 labels, sorted, none of them launchd's one-shot labels or a service kept for a stated reason", () => {
  assert.equal(slimList.length, 112);
  assert.deepEqual(slimList, [...new Set(slimList)].sort());
  for (const label of slimList) assert.match(label, /^com\.apple\.[A-Za-z0-9._-]+$/);
  assert.ok(!slimList.some((label) => label.includes(".oneshot.")));
  for (const kept of ["com.apple.nanoregistryd", "com.apple.sleepd", "com.apple.gamed", "com.apple.SpringBoard", "com.apple.backboardd", "com.apple.CoreSimulator.bridge", "com.apple.pasteboard.pasted"]) {
    assert.ok(!slimList.includes(kept), `${kept} is kept`);
  }
  for (const gone of ["com.apple.apsd", "com.apple.PosterBoard", "com.apple.chronod", "com.apple.assistantd", "com.apple.healthd"]) assert.ok(slimList.includes(gone), gone);
});

test("the image's pins digest is the build's: pins, then devices.tsv, as prepare-ios-image.sh hashes them", async () => {
  const expected = createHash("sha256").update(read("pins")).update(read("devices.tsv")).digest("hex");
  assert.equal(await pinsDigest(SETUP, "ios"), expected);
  assert.match(readFileSync(join(SETUP, "tart", "prepare-ios-image.sh"), "utf8"), /cat "\$here\/ios\/pins" "\$here\/ios\/devices\.tsv" \| shasum -a 256/);
});

test("the record the build writes takes the build VM's bbApp digest, not the macOS base's, with kind ios, idb_companion, and each device with its runtime and slimming list", (t) => {
  const python = spawnSync("python3", ["--version"]);
  if (python.status !== 0) return t.skip("no python3");
  const dir = mkdtempSync(join(tmpdir(), "ios-record-"));
  const base = { contract: 1, image: "standard", kind: "macos", arch: "arm64", build: "build.20261022-033224-9658", built: "2026-10-22T03:32:24Z", base: null, os: "macOS 27.0", aptSnapshot: null, pins: "p", bbApp: "old-app", tools: { xcode: "27.0", node: "24.21.0" }, nvidia: null, layer: null, sizeGiB: null };
  writeFileSync(join(dir, "macos.json"), JSON.stringify(base));
  const sha = "b".repeat(64);
  writeFileSync(
    join(dir, "build.txt"),
    [
      ...devices.map(([model, native]) => `device=${model}\t${native}\tUDID\t27.6\t89.5\t112`),
      "runtime=27.0\t24A434\t27.0\t1.7.7\tcom.apple.CoreSimulator.SimRuntime.iOS-27-0",
      `slim=ios-27.0-24A434\t112\t${sha}`,
      "encoders=no\topenh264 2.6.0",
      "",
    ].join("\n"),
  );
  const made = spawnSync("python3", ["-I", join(IOS, "record-ios.py"), join(dir, "macos.json"), join(dir, "build.txt"), "build.20261026-071000-abcd", "2026-10-26T07:10:00Z", "pins", "--bb-app", "new-app"], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const record = parseImageRecord(JSON.parse(made.stdout));
  assert.ok(record);
  assert.deepEqual([record.kind, record.base, record.build, record.pins, record.bbApp, record.tools.idb_companion, record.tools.xcode], ["ios", base.build, "build.20261026-071000-abcd", "pins", "new-app", "1.7.7", "27.0"]);
  assert.deepEqual(
    record.devices?.map((device) => [device.model, device.runtime.platform === "ios" && device.runtime.companion, "slim" in device && device.slim]),
    devices.map(([model]) => [model, "1.7.7", { list: "ios-27.0-24A434", labels: 112, sha256: sha }]),
  );
  assert.equal(judgeImage(record, { os: "ios", pins: "pins", bbApp: "new-app", macosBuild: base.build, now: Date.parse("2026-10-27T00:00:00Z") }, "rebuild").status, "ok");
  assert.deepEqual(record.encoders, { hardware: false, software: "openh264 2.6.0" }, "the build's VM measured its encoders (065)");
  assert.equal(record.tools["bb-box-h264"], "openh264 2.6.0");

  const withoutApp = spawnSync("python3", ["-I", join(IOS, "record-ios.py"), join(dir, "macos.json"), join(dir, "build.txt"), "build.20261026-071000-abcd", "2026-10-26T07:10:00Z", "pins"], { encoding: "utf8" });
  assert.equal(withoutApp.status, 0, withoutApp.stderr);
  assert.equal(parseImageRecord(JSON.parse(withoutApp.stdout))?.bbApp, null);
});

test("an iOS device's slimming list is read where records are read, and refused on Android devices or when malformed", () => {
  const runtime = { platform: "ios", os: "27.0", build: "24A434", xcode: "27.0", companion: "1.7.7" };
  const slim = { list: "ios-27.0-24A434", labels: 112, sha256: "c".repeat(64) };
  const parsed = parseOfferedDevices([{ model: "iPhone 17", native: "x", runtime, slim }]);
  assert.ok(parsed.ok && "slim" in parsed.value[0] && parsed.value[0].slim?.labels === 112);
  const stock = parseOfferedDevices([{ model: "iPhone 17", native: "x", runtime }]);
  assert.ok(stock.ok && !("slim" in stock.value[0]), "a device built without slimming");
  const android = { platform: "android", api: 35, image: "google_apis", revision: 9, abi: "x86_64", emulator: "37.2.12.0", snapshot: null };
  const refused = parseOfferedDevices([{ model: "Pixel 8", native: "pixel_8", runtime: android, slim }]);
  assert.ok(!refused.ok && /\[0\]\.slim is only for iOS devices/.test(refused.words));
  const badSha = parseOfferedDevices([{ model: "iPhone 17", native: "x", runtime, slim: { ...slim, sha256: "nope" } }]);
  assert.ok(!badSha.ok && /slim\.sha256 must be a SHA-256 in hex/.test(badSha.words));
});

test("an iOS image with no devices fails the doctor, and one with a stock device warns", () => {
  const record = parseImageRecord({ contract: 1, image: "standard", kind: "ios", arch: "arm64", build: "b", built: new Date().toISOString(), base: "m", os: "macOS 27.0", pins: "p", tools: {} })!;
  const none = judgeImage(record, { os: "ios", pins: null, bbApp: null, macosBuild: "m" }, "rebuild");
  assert.equal(none.status, "fail");
  assert.match(none.detail, /It offers no iOS devices in its record/);
  const runtime = { platform: "ios", os: "27.0", build: "24A434", xcode: "27.0", companion: "1.7.7" };
  const stock = parseImageRecord({ ...record, devices: [{ model: "iPhone 17", native: "x", runtime }] })!;
  const judged = judgeImage(stock, { os: "ios", pins: null, bbApp: null, macosBuild: "m" }, "rebuild");
  assert.equal(judged.status, "warn");
  assert.match(judged.detail, /iPhone 17 is not slimmed, so it takes about 1 GiB more memory/);
});

test("the build and the check are POSIX sh that parses, and the check runs the three checks the slimming note asks for", () => {
  for (const script of ["build-ios.sh", "check-ios.sh", "host-ios.sh", "device-host.sh"]) {
    const parsed = spawnSync("sh", ["-n", join(IOS, script)], { encoding: "utf8" });
    assert.equal(parsed.status, 0, `${script}: ${parsed.stderr}`);
  }
  assert.equal(spawnSync("sh", ["-n", join(SETUP, "tart", "prepare-ios-image.sh")]).status, 0);
  const check = read("check-ios.sh");
  assert.match(check, /boot_limit_s=\$\{BOOT_LIMIT_S:-60\}/, "nanoregistryd: bootstatus within 60 s");
  assert.match(check, /idle_cores_most=\$\{IDLE_CORES_MOST:-0\.1\}/, "sleepd: idle CPU at most 0.1 of a core");
  assert.match(check, /launch_limit_s=\$\{LAUNCH_LIMIT_S:-3\}/, "gamed: an XCUITest launch within 3 s");
  const build = read("build-ios.sh");
  assert.match(build, /apply_slimming "\$udid" "\$list"\n  restart_device "\$udid"\n  apply_slimming "\$udid" "\$list"/, "apply, reboot, apply again");
  assert.match(build, /\[ "\$count" -eq "\$labels" \] \|\| die/, "then the count is checked");
});

test("the check sets and reads back each control box_device reads back, on each model: appearance, every text size, the status bar, and reads the lock state (063)", () => {
  const check = read("check-ios.sh");
  const sizes = /^content_sizes="([^"]+)"$/m.exec(check)?.[1]?.split(" ");
  assert.deepEqual(sizes, [...IOS_CONTENT_SIZES], "the text sizes are box_device's");
  for (const line of [
    'check "$model appearance" ui_sets_and_reads_back "$udid" appearance "dark light"',
    'check "$model text size" ui_sets_and_reads_back "$udid" content_size "$content_sizes"',
    'check "$model status bar" status_bar_reads_back "$udid"',
    'check "$model lock state" lock_state_reads "$udid"',
  ]) {
    assert.ok(check.includes(line), line);
  }
  assert.match(check, /notifyutil -g com\.apple\.springboard\.lockstate/, "the lock state the driver reads");
});

test("the image's additions install device-host and its carried slots, and leave the host's settings to the host's backend", () => {
  const host = read("host-ios.sh");
  assert.match(host, /"\$helper" install/);
  assert.match(host, /"\$helper" carry/);
  assert.doesNotMatch(host, /bb-machines|bb-app/, "the image keeps no BB app for the slots, as it is stale after BB's next update; BB Box keeps the server's on each host (F-8)");
  assert.doesNotMatch(host, /"\$helper" init/, "settings are a snapshot taken when a host is made, so the image writes none");
  assert.match(read("build-ios.sh"), /sudo -n \/bin\/sh "\$here\/host-ios\.sh" "\$here" "\$\(id -un\)"/);
  assert.match(readFileSync(join(SETUP, "tart", "prepare-ios-image.sh"), "utf8"), /-C "\$here\/\.\.\/ssh-pool" mac-home\/\.zshenv/, "the slots' home is the pool's");
});

test("the image's check finds the held ports free and their daemon written but not loaded, as a dedicated box needs them (064 F-6)", () => {
  const check = read("check-ios.sh");
  assert.match(check, new RegExp(`^held_ports="${HELD_PORTS.join(" ")}"$`, "m"));
  assert.ok(check.includes('check "device-host daemons" daemons_written_not_loaded\ncheck "held ports free" held_ports_free\n'));
  assert.doesNotMatch(check, /421/, "nothing answers the held ports in the image");
});

test("a slot's clipboard: the image's check and the pool's setup run one script that sets and reads a device's clipboard as the device server does, in the user's own launchd session with its own pasteboard server (F-17)", () => {
  const script = read("slot-clipboard.sh");
  assert.equal(spawnSync("sh", ["-n", join(IOS, "slot-clipboard.sh")]).status, 0);
  for (const name of [PASTEBOARD_SERVER_LABEL, SESSION_JOB_LABEL, PASTEBOARD_SERVER, ...PASTEBOARD_SERVICES]) assert.ok(script.includes(name), name);
  assert.match(script, /domain=gui\/\$uid session=Aqua own_server=no/, "a user with a desktop session uses macOS's own pasteboard server");
  assert.match(script, /domain=user\/\$uid session=Background own_server=yes/);
  const wrapper = /<string>("\$0"[^<]*)<\/string>/.exec(sessionJobPlist({ label: "x", dir: "/d", session: "Background", program: "/p", args: [], env: {} }))![1]!;
  assert.ok(script.includes(wrapper), "the job keeps its exit code as the device server's does");
  assert.match(script, /as_user launchctl bootstrap "\$domain"/, "loaded as the user, as the device server does, not as root");
  assert.match(script, /printf '' \| session_job pbcopy/, "the device's clipboard is left empty");
  assert.match(script, /^SET_TRIES=12$/m, "a just-booted device's pasteboard answers some seconds later");
  assert.doesNotMatch(script.replace(/echo \$\? &gt;exit\.new/, ""), /echo "[^"]*"; (return|exit) 1/, "a failure's words go to standard error, as its callers keep it");

  const check = read("check-ios.sh");
  assert.ok(check.includes('check "slot uids" slot_uids_only_carried\ncheck "slot clipboard" carried_slot_clipboard_works\ncheck "slot keyboard" carried_slot_keyboard_holds\n'));
  assert.match(check, /said=\$\(keyboard_defaults_hold "\$udid" as_slot\)/, "a carried slot's device is read as its own user, with the image devices' check (F-23)");
  assert.match(check, /sudo -n "\$slot_clipboard" "\$user" "\$udid"/);
  assert.match(check, /as_slot shutdown "\$udid"/, "the carried slot's device is shut down again, as the image keeps it");
  assert.match(read("build-ios.sh"), /sudo install -m 0755 "\$here\/slot-clipboard\.sh" \/usr\/local\/libexec\/bb-box\/slot-clipboard/);

  const pool = readFileSync(join(SETUP, "ssh-pool", "mac-ios.sh"), "utf8");
  assert.match(pool, /for file in [^;]*slot-clipboard\.sh/);
  assert.match(pool, /said=\$\(\/bin\/sh "\$ios\/slot-clipboard\.sh" "\$admin" "\$udid" 2>&1\)/);
  assert.match(pool, /if \[ -z "\$\{HOST_SETTINGS:-\}" \]; then\n  step "checking that a slot's user/, "on the pool's kept Mac only, so a Namespace host starts no slower");
  assert.match(pool, /echo "warning=A slot cannot set or read its device's clipboard/);
});

test("check-ios scopes failure tails to XCUITest, caps them at 20 lines, and verifies the simulator preferences shmem", () => {
  const probe = spawnSync("python3", ["-I", "-c", "import _posixshmem"], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  const groupName = spawnSync("id", ["-gn"], { encoding: "utf8" }).stdout.trim();
  assert.ok(groupName.length > 0);
  const dir = mkdtempSync(join(tmpdir(), "check-ios-uitest-"));
  const share = join(dir, "share");
  const bin = join(dir, "bin");
  mkdirSync(join(share, "ios", "probe"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(share, "ios", "probe", "placeholder"), "probe\n");
  const plist = join(dir, "app.bb-box.device-host.sim-shmem.plist");
  writeFileSync(plist, "<plist/>\n");

  const fullCheck = read("check-ios.sh");
  const runnerStart = fullCheck.indexOf('\ncheck "device-host"');
  assert.ok(runnerStart > 0);
  const library = fullCheck.slice(0, runnerStart).replace(/^ROOT=$/m, `ROOT='${dir}'`).replace(/^share=.*$/m, `share='${share}'`);
  const libPath = join(dir, "check-lib.sh");
  writeFileSync(libPath, `${library}\n`);

  const fakeXcodebuild = join(bin, "xcodebuild");
  writeFileSync(
    fakeXcodebuild,
    [
      "#!/bin/sh",
      'case "$*" in',
      '  *build-for-testing*)',
      '    if [ "${FAKE_BUILD_FAIL:-0}" = 1 ]; then',
      '      echo "error: signing failed for BBProbeUITests"',
      "      exit 65",
      "    fi",
      "    exit 0",
      "    ;;",
      "  *test-without-building*)",
      '    cat "$FAKE_XCODEBUILD_LOG"',
      '    exit "${FAKE_TEST_EXIT:-0}"',
      "    ;;",
      "esac",
    ].join("\n") + "\n",
  );
  chmodSync(fakeXcodebuild, 0o755);

  const runCheck = (body: string, extraEnv: Record<string, string> = {}) =>
    spawnSync("/bin/sh", ["-c", `. '${libPath}'\nprobe_work=$(mktemp -d)\n${body}\nexit "$failed"`], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:/usr/bin:/bin`,
        SIM_CFPREFS_SHMEM_PLIST: plist,
        SIM_CFPREFS_SHMEM_GROUP: groupName,
        ...extraEnv,
      },
    });

  const shmName = `bbchk-${process.pid % 100000}-${Date.now() % 100000}`;
  assert.ok(shmName.length < 30);
  const setShm = (mode: number, size = 16384) => {
    const out = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        "import _posixshmem, os, sys\ntry:\n _posixshmem.shm_unlink(sys.argv[1])\nexcept FileNotFoundError:\n pass\nold = os.umask(0)\ntry:\n fd = _posixshmem.shm_open(sys.argv[1], os.O_RDWR | os.O_CREAT | os.O_EXCL, int(sys.argv[2], 8))\nfinally:\n os.umask(old)\nos.ftruncate(fd, int(sys.argv[3]))\nos.close(fd)\n",
        shmName,
        mode.toString(8),
        String(size),
      ],
      { encoding: "utf8" },
    );
    assert.equal(out.status, 0, out.stderr);
  };
  const unlinkShm = () => {
    spawnSync("python3", ["-I", "-c", "import _posixshmem, sys\ntry:\n _posixshmem.shm_unlink(sys.argv[1])\nexcept FileNotFoundError:\n pass\n", shmName]);
  };

  try {
    const plainMultiLine = runCheck('noisy() { printf "first verdict\\nuser=alice thread=thr_secret\\n"; return 1; }\ncheck "carried slots" noisy');
    assert.equal(plainMultiLine.status, 1);
    assert.equal(plainMultiLine.stdout, "carried slots FAIL   first verdict\n");

    const cappedTail = runCheck('verbose() { echo "top verdict"; i=1; while [ "$i" -le 30 ]; do echo "line-$i"; i=$((i + 1)); done; return 1; }\ncheck_with_tail "iPhone 18 Pro xcuitest launch" verbose');
    assert.equal(cappedTail.status, 1);
    const cappedLines = cappedTail.stdout.trimEnd().split("\n");
    assert.equal(cappedLines.length, 21);
    assert.equal(cappedLines[0], "iPhone 18 Pro xcuitest launch FAIL   top verdict");
    assert.equal(cappedLines[1], "  line-1");
    assert.equal(cappedLines[20], "  line-20");

    const failLog = join(dir, "fail.log");
    writeFileSync(
      failLog,
      [
        "Command line invocation:",
        "    /Applications/Xcode_27.app/Contents/Developer/usr/bin/xcodebuild test-without-building",
        "",
        "2026-12-13 04:56:15.427752+0000 BBProbeUITests-Runner[4673:19952] [Default] Running tests...",
        '2026-12-13 04:57:20.709950+0000 BBProbeUITests-Runner[4673:19952] [Default] Failed to initialize for UI testing: Error Domain=XCTDaemonErrorDomain Code=18 "Timed out waiting for AX loaded notification"',
        "",
        "Testing failed:",
        "\tBBProbeUITests-Runner (4673) encountered an error (The test runner failed to initialize for UI testing. (Underlying Error: Timed out waiting for AX loaded notification))",
        "",
        "** TEST EXECUTE FAILED **",
      ].join("\n") + "\n",
    );
    const failedRun = runCheck('check_with_tail "iPhone 18 Pro xcuitest launch" uitest_launch_within 81811189', {
      FAKE_XCODEBUILD_LOG: failLog,
      FAKE_TEST_EXIT: "65",
    });
    assert.equal(failedRun.status, 1);
    const failLines = failedRun.stdout.trimEnd().split("\n");
    assert.equal(failLines[0], "iPhone 18 Pro xcuitest launch FAIL   the UI test showed no launch and automation session");
    assert.ok(failLines.length > 1);
    assert.ok(failLines.slice(1).every((line) => line.startsWith("  ")));
    assert.ok(failLines.some((line) => line.includes("Timed out waiting for AX loaded notification")));
    assert.ok(failLines.some((line) => line.includes("** TEST EXECUTE FAILED **")));
    assert.equal(failLines.filter((line) => !/^\s/.test(line) && /\bFAIL\b/.test(line)).length, 1);

    const buildFail = runCheck('check_with_tail "iPhone 18 Pro xcuitest launch" uitest_launch_within 81811189', {
      FAKE_BUILD_FAIL: "1",
      FAKE_XCODEBUILD_LOG: failLog,
    });
    assert.equal(buildFail.status, 1);
    const buildLines = buildFail.stdout.trimEnd().split("\n");
    assert.equal(buildLines[0], "iPhone 18 Pro xcuitest launch FAIL   the probe app did not build");
    assert.ok(buildLines.some((line) => line.includes("error: signing failed for BBProbeUITests")));

    const passLog = join(dir, "pass.log");
    writeFileSync(
      passLog,
      [
        "Test Case '-[BBProbeUITests.BBProbeUITests testLaunchAndTap]' started.",
        "    t =     0.18s     Launch dev.bb-box.probe",
        "    t =     1.28s         Setting up automation session",
        "Test Case '-[BBProbeUITests.BBProbeUITests testLaunchAndTap]' passed (5.823 seconds).",
      ].join("\n") + "\n",
    );
    const passedRun = runCheck('check_with_tail "iPhone 18 Pro xcuitest launch" uitest_launch_within 81811189', {
      FAKE_XCODEBUILD_LOG: passLog,
      FAKE_TEST_EXIT: "0",
    });
    assert.equal(passedRun.status, 0, passedRun.stderr);
    assert.equal(passedRun.stdout, "iPhone 18 Pro xcuitest launch ok   an XCUITest launch reached its automation session in 1.1 s, within 3 s\n");

    const slowLog = join(dir, "slow.log");
    writeFileSync(
      slowLog,
      [
        "Test Case '-[BBProbeUITests.BBProbeUITests testLaunchAndTap]' started.",
        "    t =     0.10s     Launch dev.bb-box.probe",
        "    t =     4.60s         Setting up automation session",
        "Test Case '-[BBProbeUITests.BBProbeUITests testLaunchAndTap]' passed (8.100 seconds).",
      ].join("\n") + "\n",
    );
    const slowRun = runCheck('check_with_tail "iPhone 18 Pro xcuitest launch" uitest_launch_within 81811189', {
      FAKE_XCODEBUILD_LOG: slowLog,
      FAKE_TEST_EXIT: "0",
    });
    assert.equal(slowRun.status, 1);
    const slowLines = slowRun.stdout.trimEnd().split("\n");
    assert.equal(slowLines[0], "iPhone 18 Pro xcuitest launch FAIL   an XCUITest launch took 4.5 s to reach its automation session, over 3 s");
    assert.ok(slowLines.some((line) => line.includes("Setting up automation session")));

    setShm(0o660, 16384);
    const shmOk = runCheck('check "simulator preferences shmem" sim_cfprefs_shmem_shared', { SIM_CFPREFS_SHMEM_NAME: shmName });
    assert.equal(shmOk.status, 0, shmOk.stdout + shmOk.stderr);
    assert.match(shmOk.stdout, new RegExp(`^simulator preferences shmem ok   ${shmName} is uid \\d+, group ${groupName}, mode 0660, 16384 bytes, writable by ${groupName}\\n$`));

    setShm(0o644, 16384);
    const shmPrivate = runCheck('check "simulator preferences shmem" sim_cfprefs_shmem_shared', { SIM_CFPREFS_SHMEM_NAME: shmName });
    assert.equal(shmPrivate.status, 1);
    assert.match(shmPrivate.stdout, /^simulator preferences shmem FAIL   .*mode 0644/);

    setShm(0o666, 16384);
    const shmWorld = runCheck('check "simulator preferences shmem" sim_cfprefs_shmem_shared', { SIM_CFPREFS_SHMEM_NAME: shmName });
    assert.equal(shmWorld.status, 1);
    assert.match(shmWorld.stdout, /^simulator preferences shmem FAIL   .*mode 0666/);

    setShm(0o660, 4096);
    const shmSmall = runCheck('check "simulator preferences shmem" sim_cfprefs_shmem_shared', { SIM_CFPREFS_SHMEM_NAME: shmName });
    assert.equal(shmSmall.status, 1);
    assert.match(shmSmall.stdout, /^simulator preferences shmem FAIL   .*4096 bytes/);

    setShm(0o660, 16384);
    const shmMissingPlist = runCheck('check "simulator preferences shmem" sim_cfprefs_shmem_shared', {
      SIM_CFPREFS_SHMEM_NAME: shmName,
      SIM_CFPREFS_SHMEM_PLIST: join(dir, "missing.plist"),
    });
    assert.equal(shmMissingPlist.status, 1);
    assert.match(shmMissingPlist.stdout, /^simulator preferences shmem FAIL   .*missing\.plist is missing/);

    const shmBadGroup = runCheck('check "simulator preferences shmem" sim_cfprefs_shmem_shared', {
      SIM_CFPREFS_SHMEM_NAME: shmName,
      SIM_CFPREFS_SHMEM_GROUP: "no_such_group_bbbox",
    });
    assert.equal(shmBadGroup.status, 1);
    assert.match(shmBadGroup.stdout, /^simulator preferences shmem FAIL   group no_such_group_bbbox does not exist/);

    const prodDir = join(dir, "prod");
    const prodBin = join(prodDir, "bin");
    mkdirSync(prodBin, { recursive: true });
    const prodPlist = join(prodDir, "sim-shmem.plist");
    writeFileSync(prodPlist, "<plist/>\n");
    const stubPython = join(prodBin, "python3");
    writeFileSync(stubPython, '#!/bin/sh\nprintf "%s\\n" "$4|$5|$6"\n', { mode: 0o755 });
    const prodLib = join(prodDir, "check-prod-lib.sh");
    writeFileSync(
      prodLib,
      fullCheck
        .slice(0, runnerStart)
        .replace(/^sim_cfprefs_shmem_plist=.*$/m, `sim_cfprefs_shmem_plist='${prodPlist}'`),
    );
    const prodCheck = spawnSync("/bin/sh", ["-c", `. '${prodLib}'\nsim_cfprefs_shmem_shared`], {
      encoding: "utf8",
      env: {
        PATH: `${prodBin}:/usr/bin:/bin`,
        SIM_CFPREFS_SHMEM_PLIST: join(prodDir, "attacker.plist"),
        SIM_CFPREFS_SHMEM_NAME: "attacker-shm",
        SIM_CFPREFS_SHMEM_GROUP: "attacker-group",
      },
    });
    assert.equal(prodCheck.status, 0, prodCheck.stdout + prodCheck.stderr);
    assert.equal(prodCheck.stdout, "apple.sim.cfprefs.user.daemonv|_developer|1\n");
  } finally {
    unlinkShm();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install-bb-app.sh swaps BB's app for the server's build, removes other host folders after the swap, and keeps the old install when verification or npm fails", async (t) => {
  const tartSetup = join(SETUP, "tart");
  const installScript = join(tartSetup, "guest", "install-bb-app.sh");

  for (const script of [installScript, join(tartSetup, "guest", "customize.sh"), join(tartSetup, "prepare-image.sh"), join(tartSetup, "prepare-ios-image.sh")]) {
    const parsed = spawnSync("sh", ["-n", script], { encoding: "utf8" });
    assert.equal(parsed.status, 0, `${script}: ${parsed.stderr}`);
  }

  const root = mkdtempSync(join(tmpdir(), "bb-app-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, join(bin, "node"));
  writeFileSync(
    join(bin, "npm"),
    [
      "#!/bin/sh",
      "set -eu",
      '[ "${FAIL_NPM:-0}" = 0 ] || { echo "npm failed" >&2; exit 1; }',
      'prefix=""',
      'while [ $# -gt 0 ]; do case $1 in --prefix) prefix=$2; shift 2 ;; *) tgz=$1; shift ;; esac; done',
      'mkdir -p "$prefix/lib/node_modules/bb-app"',
      'cat "$tgz" > "$prefix/lib/node_modules/bb-app/installed.txt"',
    ].join("\n"),
    { mode: 0o755 },
  );
  fakeShasum(bin);

  let body = Buffer.from("old-archive");
  let headerDigest = createHash("sha256").update(body).digest("hex");
  const server = createServer((req, res) => {
    assert.equal(req.url, "/install/bb-app.tgz");
    res.writeHead(200, { "X-BB-Artifact-Sha256": headerDigest });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const bbUrl = `http://127.0.0.1:${port}`;
  const hostDirName = `127.0.0.1-${port}`;
  const dataDir = join(home, ".bb-machines", hostDirName);
  const baseEnv = { HOME: home, PATH: `${bin}:/usr/bin:/bin` };

  const runInstall = (extraEnv: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn("/bin/sh", [installScript, bbUrl], { env: { ...baseEnv, ...extraEnv } });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("close", (status) => resolve({ status, stderr }));
    });

  const first = await runInstall();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(join(dataDir, "host-artifact.sha256"), "utf8"), `${headerDigest}\n`);
  assert.equal(readFileSync(join(dataDir, "npm", "lib", "node_modules", "bb-app", "installed.txt"), "utf8"), "old-archive");
  writeFileSync(join(dataDir, "npm", "stale-from-base"), "stale");
  const staleOtherHost = join(home, ".bb-machines", "0.example.com");
  mkdirSync(join(staleOtherHost, "npm"), { recursive: true });
  writeFileSync(join(staleOtherHost, "host-artifact.sha256"), "stale-other-digest\n");

  const secondBody = Buffer.from("new-archive");
  const newDigest = createHash("sha256").update(secondBody).digest("hex");
  body = secondBody;
  headerDigest = newDigest;
  const second = await runInstall();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(existsSync(join(dataDir, "npm", "stale-from-base")), false);
  assert.deepEqual(readdirSync(join(home, ".bb-machines")), [hostDirName]);
  assert.equal(readFileSync(join(dataDir, "host-artifact.sha256"), "utf8"), `${newDigest}\n`);
  assert.equal(lstatSync(join(dataDir, "host-artifact.sha256")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(dataDir, "npm", "lib", "node_modules", "bb-app", "installed.txt"), "utf8"), "new-archive");

  headerDigest = "0".repeat(64);
  const badSha = await runInstall();
  assert.notEqual(badSha.status, 0);
  assert.equal(readFileSync(join(dataDir, "host-artifact.sha256"), "utf8"), `${newDigest}\n`);
  assert.equal(readFileSync(join(dataDir, "npm", "lib", "node_modules", "bb-app", "installed.txt"), "utf8"), "new-archive");

  const thirdBody = Buffer.from("broken-npm-archive");
  body = thirdBody;
  headerDigest = createHash("sha256").update(thirdBody).digest("hex");
  mkdirSync(staleOtherHost, { recursive: true });
  writeFileSync(join(staleOtherHost, "host-artifact.sha256"), "stale-other-digest\n");
  const failedNpm = await runInstall({ FAIL_NPM: "1" });
  assert.notEqual(failedNpm.status, 0);
  assert.equal(readFileSync(join(dataDir, "host-artifact.sha256"), "utf8"), `${newDigest}\n`);
  assert.equal(readFileSync(join(dataDir, "npm", "lib", "node_modules", "bb-app", "installed.txt"), "utf8"), "new-archive");
  assert.equal(existsSync(join(staleOtherHost, "host-artifact.sha256")), true);
});

test("prepare-image.sh packs customize.sh and install-bb-app.sh into the VM and runs customize.sh with BB_URL, which installs BB's app", async (t) => {
  const tartSetup = join(SETUP, "tart");
  const root = mkdtempSync(join(tmpdir(), "bb-mac-prepare-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mac = join(root, "mac");
  const bin = join(root, "bin");
  const guestRoot = join(root, "guest-root");
  const guestHome = join(root, "guest-home");
  mkdirSync(mac, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(guestRoot, { recursive: true });
  mkdirSync(guestHome, { recursive: true });

  const body = Buffer.from("mac-base-bb-app");
  const expectedDigest = createHash("sha256").update(body).digest("hex");
  const server = createServer((req, res) => {
    assert.equal(req.url, "/install/bb-app.tgz");
    res.writeHead(200, { "X-BB-Artifact-Sha256": expectedDigest });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const bbUrl = `http://127.0.0.1:${port}`;

  symlinkSync(process.execPath, join(bin, "node"));
  fakeShasum(bin);
  writeFileSync(join(bin, "uname"), "#!/bin/sh\necho arm64\n", { mode: 0o755 });
  writeFileSync(
    join(bin, "curl"),
    [
      "#!/bin/sh",
      "set -eu",
      'for arg in "$@"; do case "$arg" in http://127.0.0.1:*) exec /usr/bin/curl "$@" ;; esac; done',
      'echo "offline test" >&2',
      "exit 22",
    ].join("\n"),
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "npm"),
    [
      "#!/bin/sh",
      "set -eu",
      'prefix=""',
      'while [ $# -gt 0 ]; do case $1 in --prefix) prefix=$2; shift 2 ;; *) tgz=$1; shift ;; esac; done',
      'mkdir -p "$prefix/lib/node_modules/bb-app"',
      'cat "$tgz" > "$prefix/lib/node_modules/bb-app/installed.txt"',
    ].join("\n"),
    { mode: 0o755 },
  );

  const eventsLog = join(root, "events.log");
  writeFileSync(
    join(bin, "tart"),
    [
      "#!/usr/bin/env node",
      "const { spawnSync } = require('node:child_process');",
      "const { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      "const args = process.argv.slice(2);",
      "const cmd = args[0];",
      `const vms = ${JSON.stringify(join(mac, ".tart", "vms"))};`,
      `const guestRoot = ${JSON.stringify(guestRoot)};`,
      `const guestHome = ${JSON.stringify(guestHome)};`,
      `const eventsLog = ${JSON.stringify(eventsLog)};`,
      `const binDir = ${JSON.stringify(bin)};`,
      "if (cmd === 'clone') { mkdirSync(join(vms, args[2]), { recursive: true }); writeFileSync(join(vms, args[2], 'config.json'), '{}'); process.exit(0); }",
      "if (cmd === 'delete') { rmSync(join(vms, args[1]), { recursive: true, force: true }); process.exit(0); }",
      "if (cmd === 'run') { const vm = args[args.length - 1]; writeFileSync(join(vms, vm, 'fake-run.pid'), String(process.pid)); process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000); }",
      "if (cmd === 'stop') { const p = join(vms, args[1], 'fake-run.pid'); if (existsSync(p)) { try { process.kill(Number(readFileSync(p, 'utf8')), 'SIGTERM'); } catch {} rmSync(p, { force: true }); } process.exit(0); }",
      "if (cmd === 'exec') {",
      "  const rest = args.slice(1).filter((a) => a !== '-i');",
      "  const cmdArgs = rest.slice(1);",
      "  const mapPath = (p) => p.startsWith('/tmp/bb-box-macos-setup') || p.startsWith('/usr/local/') ? join(guestRoot, p.slice(1)) : p;",
      "  if (cmdArgs[0] === 'true' || cmdArgs[0] === 'sync' || cmdArgs[0] === 'rm') process.exit(0);",
      "  if (cmdArgs[0] === '/bin/sh' && cmdArgs[1] === '-c' && cmdArgs[2].includes('tar -xzf')) {",
      "    const target = mapPath('/tmp/bb-box-macos-setup');",
      "    rmSync(target, { recursive: true, force: true });",
      "    mkdirSync(target, { recursive: true });",
      "    const r = spawnSync('tar', ['-xzf', '-', '-C', target], { input: readFileSync(0), stdio: ['pipe', 'inherit', 'inherit'] });",
      "    appendFileSync(eventsLog, 'tar-unpacked\\n');",
      "    process.exit(r.status || 0);",
      "  }",
      "  if (cmdArgs[0] === 'env' && cmdArgs.some((a) => a.endsWith('/guest/customize.sh'))) {",
      "    const scriptIdx = cmdArgs.findIndex((a) => a.endsWith('/guest/customize.sh'));",
      "    const bbUrlArg = cmdArgs.find((a) => a.startsWith('BB_URL=')) || 'BB_URL=';",
      "    const bbUrlVal = bbUrlArg.slice('BB_URL='.length);",
      "    appendFileSync(eventsLog, `customize:${bbUrlVal}\\n`);",
      "    const customizePath = mapPath(cmdArgs[scriptIdx]);",
      "    const customizeSrc = readFileSync(customizePath, 'utf8');",
      "    const start = customizeSrc.indexOf('if [ -n \"${BB_URL:-}\" ]; then');",
      "    const end = customizeSrc.indexOf('\\nfi', start) + 3;",
      "    const block = customizeSrc.slice(start, end);",
      "    const r = spawnSync('/bin/sh', ['-c', `set -eu\\n${block}`, customizePath], { env: { ...process.env, HOME: guestHome, PATH: `${binDir}:/usr/bin:/bin`, BB_URL: bbUrlVal }, stdio: 'inherit' });",
      "    process.exit(r.status || 0);",
      "  }",
      "  if (cmdArgs[0] === '/bin/sh' && cmdArgs[1] === '-s') { process.stdout.write('xcode=27.0\\nios-simulator=27.0\\nmetal=32023.598\\n'); process.exit(0); }",
      "  if (cmdArgs[0] === 'sudo' && cmdArgs.includes('/bin/sh')) { process.stdout.write('chrome=140.0.0.0\\n'); process.exit(0); }",
      "  if (cmdArgs[0] === 'sw_vers') { process.stdout.write('27.0\\n'); process.exit(0); }",
      "  if (cmdArgs[0] === '/bin/zsh') { process.stdout.write('v24.21.0\\n'); process.exit(0); }",
      "  if (cmdArgs[0] === '/bin/sh' && cmdArgs[1] === '-c' && cmdArgs[2].includes('host-artifact.sha256')) {",
      "    const r = spawnSync('/bin/sh', ['-c', cmdArgs[2]], { env: { ...process.env, HOME: guestHome }, stdio: ['ignore', 'pipe', 'pipe'] });",
      "    process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status || 0);",
      "  }",
      "  if (cmdArgs[0] === 'sudo' && cmdArgs.some((a) => a.includes('/usr/local/share/bb-box/image.json'))) {",
      "    const out = mapPath('/usr/local/share/bb-box/image.json');",
      "    mkdirSync(require('node:path').dirname(out), { recursive: true });",
      "    writeFileSync(out, readFileSync(0));",
      "    process.exit(0);",
      "  }",
      "  process.exit(0);",
      "}",
    ].join("\n"),
    { mode: 0o755 },
  );

  const env = { HOME: mac, PATH: `${bin}:/usr/bin:/bin` };
  const runPrepare = (args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn("/bin/sh", [join(tartSetup, "prepare-image.sh"), ...args], { env });
      let [stdout, stderr] = ["", ""];
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });

  const withUrl = await runPrepare(["--from", "base", "--name", "bb-box-macos", "--key", "ssh-ed25519 AAAA", "--bb-url", bbUrl]);
  assert.notEqual(withUrl.status, 0);
  const events = readFileSync(eventsLog, "utf8").trim().split("\n");
  assert.deepEqual(events, ["tar-unpacked", `customize:${bbUrl}`]);
  const dataDir = join(guestHome, ".bb-machines", `127.0.0.1-${port}`);
  assert.equal(readFileSync(join(dataDir, "host-artifact.sha256"), "utf8"), `${expectedDigest}\n`);
  const withUrlRecord = JSON.parse(readFileSync(join(guestRoot, "usr", "local", "share", "bb-box", "image.json"), "utf8"));
  assert.equal(withUrlRecord.bbApp, expectedDigest);

  rmSync(guestHome, { recursive: true, force: true });
  mkdirSync(guestHome, { recursive: true });
  writeFileSync(eventsLog, "");
  const withoutUrl = await runPrepare(["--from", "base", "--name", "bb-box-macos-no-url", "--key", "ssh-ed25519 AAAA"]);
  assert.notEqual(withoutUrl.status, 0);
  assert.deepEqual(readFileSync(eventsLog, "utf8").trim().split("\n"), ["tar-unpacked", "customize:"]);
  assert.equal(existsSync(join(guestHome, ".bb-machines")), false);
  const withoutUrlRecord = JSON.parse(readFileSync(join(guestRoot, "usr", "local", "share", "bb-box", "image.json"), "utf8"));
  assert.equal(withoutUrlRecord.bbApp, null);
});

test("build-ios writes DidShowContinuousPathIntroduction to both domains and check-ios accepts it in either", () => {
  const build = read("build-ios.sh");
  assert.match(build, /spawn "\$udid" defaults write com\.apple\.Preferences DidShowContinuousPathIntroduction -bool YES/);
  assert.match(build, /spawn "\$udid" defaults write com\.apple\.keyboard\.preferences DidShowContinuousPathIntroduction -bool YES/);

  const fullCheck = read("check-ios.sh");
  const runnerStart = fullCheck.indexOf('\ncheck "device-host"');
  assert.ok(runnerStart > 0);
  const dir = mkdtempSync(join(tmpdir(), "check-ios-kbd-"));
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const libPath = join(dir, "check-lib.sh");
  writeFileSync(libPath, `${fullCheck.slice(0, runnerStart)}\n`);
  writeFileSync(
    join(bin, "xcrun"),
    [
      "#!/bin/sh",
      'if [ "$1" = simctl ] && [ "$2" = spawn ] && [ "$4" = defaults ] && [ "$5" = read ]; then',
      '  domain=$6; key=$7',
      '  case $key in',
      '    KeyboardAutocorrection | SmartTyping | KeyboardPeriodShortcut | KeyboardPrediction | KeyboardContinuousPathEnabled) echo 0; exit 0 ;;',
      '    DidShowContinuousPathIntroduction)',
      '      [ "${FAKE_SLIDE_DOMAIN:-}" = "$domain" ] || [ "${FAKE_SLIDE_DOMAIN:-}" = both ] && { echo 1; exit 0; }',
      '      exit 1 ;;',
      '  esac',
      'fi',
      'exit 1',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  const runKbd = (slideDomain: string) =>
    spawnSync("/bin/sh", ["-c", `. '${libPath}' && keyboard_defaults_hold FAKE-UDID`], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, FAKE_SLIDE_DOMAIN: slideDomain },
    });

  const onlyMigrated = runKbd("com.apple.keyboard.preferences");
  assert.equal(onlyMigrated.status, 0, onlyMigrated.stderr || onlyMigrated.stdout);

  const onlyPrefs = runKbd("com.apple.Preferences");
  assert.equal(onlyPrefs.status, 0, onlyPrefs.stderr || onlyPrefs.stdout);

  const missing = runKbd("none");
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /the keyboard's slide to type sheet is not answered/);
});
