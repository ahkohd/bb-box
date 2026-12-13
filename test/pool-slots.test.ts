import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { placementOf, placementWords } from "../src/core/device-host.ts";
import { poolSlotOf, sweepWords } from "../src/backends/ssh-pool/slots.ts";
import { offerChecks } from "../src/backends/index.ts";
import { identity, recordingHooks, releaseHooks, sizeOf } from "./conformance/suite.ts";
import { fakePoolMac } from "./fake-pool-mac.ts";

const wait = () => AbortSignal.timeout(60_000);

describe("the SSH host pool's Mac lends iOS slots (064 unit 5)", { timeout: 300_000 }, () => {
  const pool = fakePoolMac();
  const backend = pool.backend();

  it("offers ios only for slots, from what the Mac's slots are made with, once a survey has read them", async () => {
    assert.ok(backend.slots?.lends("ios"));
    assert.equal(backend.kinds().some((kind) => kind.id === "ios"), false, "before a survey");
    await backend.members(wait());
    const ios = backend.kinds().find((kind) => kind.id === "ios");
    assert.ok(ios);
    assert.equal(ios.slotsOnly, true);
    assert.deepEqual(ios.capabilities.displays.map((display) => display.id), ["device"]);
    assert.equal(ios.capabilities.command?.admin, false);
    assert.deepEqual(ios.capabilities.device?.devices.map((device) => [device.model, "os" in device.runtime ? device.runtime.os : null]), [["iPhone 18 Pro", "27.0"]]);
    assert.deepEqual(backend.context.logs, []);
    const capacity = await backend.capacity("ios", sizeOf("ios"), [], wait());
    assert.equal(capacity.ok, false);
    assert.match(capacity.message!, /lends ios boxes only as slots on its Macs/);
    assert.equal(capacity.agentMessage, "The SSH host pool lends ios boxes only as slots on its Macs, each a macOS user with its own device. An ios box with shared: true takes one.");
    assert.match(backend.offerNote("ios")!, /^iOS slots on 1 physical Mac \(8 cores, 16 GiB\), up to 12 on each, only with shared: true/);
    assert.equal(backend.free("ios"), null);
  });

  it("opens the closed Mac at the first take, makes and lends a slot, and refuses the Mac whole while it is held", async () => {
    const box = identity("ios");
    const offer = await backend.slots!.offer("ios", null, wait());
    assert.equal(offer.tier, "make", JSON.stringify(offer));
    const taken = await backend.slots!.take(offer, box, wait());
    assert.ok(!("lost" in taken), JSON.stringify(taken));
    assert.deepEqual(poolSlotOf(taken), { mac: "mac-1", slot: null, box: box.boxId });
    const { hooks } = recordingHooks();
    const guest = await backend.acquire(box, taken, hooks, wait());
    const placement = placementOf({ guest });
    assert.equal(placement.on, "slot");
    assert.match(placementWords(placement), /^On a shared iOS host \(the pool's Mac\), slot 1 of 5\. Ports 20000 to 20099/);
    assert.equal(await backend.power(guest, wait()), "running");
    assert.equal(pool.mac.status().slots.find((slot) => slot.box === box.boxId)?.is, "held");
    const transports = await backend.transports(guest, "ios");
    assert.equal(transports.access?.ssh?.user, "bbd-1");
    assert.equal(transports.displays.length, 0);
    assert.deepEqual(transports.daemonKeptByHost?.installerEnvironment, { BB_INSTALL_SKIP_SERVICE: "1" });
    assert.equal(transports.daemonKeptByHost?.daemonPort, 38900, "each slot's BB daemon has its own port, from its place on the Mac");

    const whole = await backend.capacity("macos-desktop", sizeOf("macos-desktop"), [], wait());
    assert.equal(whole.ok, false);
    assert.match(whole.message!, /The pool's Mac mac-1 is lending iOS slots \(1 held\)\. It is lent whole again when they are released\./);
    assert.equal(backend.free("macos-desktop"), 0);
    await assert.rejects(backend.grant(guest, { program: "/bin/sh", permissions: ["accessibility"] }, wait()), /no console session/);
    assert.equal(await backend.grants(guest, wait()), null);

    const held = await backend.held(wait());
    assert.deepEqual(held.filter((each) => each.owner).map((each) => [each.ref, each.owner?.boxId]), [[guest.ref, box.boxId]]);

    const doctor = await backend.doctor(wait());
    const slots = doctor.checks.find((check) => check.id === "machine.mac-1.slots");
    assert.equal(slots?.status, "ok");
    assert.match(slots!.detail, /^Lends iOS slots, 1 held, 0 ready, 0 making, \d+ sweeping, of 5: iOS 27\.0 \(24A434\), the iPhone 18 Pro/);
    assert.match(slots!.detail, / It lends 5 slots \(estimated: \d+ for \d+ cores at 1\.3 a busy device, 5 for \d+ GiB at 1\.5 GiB a device after 8 GiB for the Mac, \d+ for the video encoder \(.*\); the fewest\)\./);
    assert.match(slots!.detail, new RegExp(`Slot 1 \\(box ${box.boxId}\\): \\d+\\.\\d\\d cores, \\d+\\.\\d GiB`));

    await backend.release(guest, releaseHooks().hooks, wait());
    assert.equal(await backend.power(guest, wait()), null);
    await pool.mac.until("the released slot swept", () => pool.mac.status().values.get("sweeping") === "0");
    const swept = (await backend.doctor(wait())).checks.find((check) => check.id === "machine.mac-1.slots");
    assert.match(swept!.detail, /Its last sweeps: of UID 80001, \d+ paths? found and 0 left, in \d+ s\./);
    const free = await backend.capacity("macos-desktop", sizeOf("macos-desktop"), [], wait());
    assert.equal(free.ok, true, free.message ?? "");
  });

  it("a whole box closes the Mac's slots, and while it holds the Mac an ios box waits with words; once it is released the upkeep opens the Mac again", async () => {
    const box = identity("macos");
    const { hooks } = recordingHooks();
    const guest = await backend.acquire(box, null, hooks, wait());
    assert.equal(guest.ref, "mac-1");
    assert.match(pool.mac.file("/var/db/bb-box/host/closed") ?? "", /^since=/);
    const offer = await backend.slots!.offer("ios", null, wait());
    assert.deepEqual(offer, { tier: "wait", words: "The pool's Mac mac-1 is lent whole to a box, so it lends no iOS slot until that box is released." });
    await backend.maintain(wait());
    assert.match(pool.mac.file("/var/db/bb-box/host/closed") ?? "", /^since=/, "the upkeep leaves a Mac lent whole closed");
    await backend.release(guest, releaseHooks().hooks, wait());
    await backend.maintain(wait());
    assert.equal(pool.mac.file("/var/db/bb-box/host/closed"), null);
    assert.ok(backend.context.logs.some((line) => /The pool's Mac mac-1 lends iOS slots again/.test(line)), backend.context.logs.join("\n"));
  });

  it("a box that asks for another model than the slots' is refused with words naming dedicated", async () => {
    const offer = await backend.slots!.offer("ios", "iPhone 17", wait());
    assert.equal(offer.tier, "wait");
    assert.match((offer as { words: string }).words, /the iPhone 18 Pro, the model every slot is made with\. Leave device out for it, or ask for dedicated: true for the iPhone 17\./);
  });

  it("the doctor's check that offers agree does not count the slot offer's missing desktop", () => {
    const ios = backend.kinds().find((kind) => kind.id === "ios")!;
    const vm = { ...ios, slotsOnly: undefined, capabilities: { ...ios.capabilities, displays: [{ id: "desktop", protocol: "rfb" as const, resizable: false }, ...ios.capabilities.displays] } };
    const checks = offerChecks([{ kind: vm, backend: { ...backend, label: "Tart" } as never }, { kind: ios, backend }]);
    assert.deepEqual(checks.map((check) => check.status), ["ok"]);
  });
});

describe("the doctor's words for the slots' sweeps", () => {
  it("give each pass once, with the UIDs it swept", () => {
    const sweep = (uid: number, inPass: number, found: number, left: number, seconds: number) => ({ uid, uidsInPass: inPass, found, left, seconds, at: 1 });
    const status = { sweeps: [sweep(80001, 1, 8, 0, 46), sweep(80002, 3, 38, 0, 36), sweep(80003, 3, 38, 0, 36), sweep(80004, 3, 38, 0, 36), sweep(80005, 1, 9, 1, 50)] } as unknown as Parameters<typeof sweepWords>[0];
    assert.equal(sweepWords(status), " Its last sweeps: of UID 80001, 8 paths found and 0 left, in 46 s; of UIDs 80002, 80003 and 80004, 38 paths found and 0 left, in 36 s; of UID 80005, 9 paths found and 1 left, in 50 s. A sweep that leaves a path needs the helper's Full Disk Access.");
  });
});

describe("a slot acquire that fails", { timeout: 120_000 }, () => {
  it("gives back the promise it was placed with, as the registry expects of a backend", async () => {
    const pool = fakePoolMac();
    const backend = pool.backend();
    await backend.members(wait());
    const box = identity("ios");
    const offer = await backend.slots.offer("ios", null, wait());
    const taken = await backend.slots.take(offer, box, wait());
    assert.ok(!("lost" in taken));
    assert.equal(pool.mac.status().lines.filter((line) => line.startsWith(`promise=${box.boxId}`)).length, 1);
    pool.mac.flag("simctl-create-fails");
    await assert.rejects(backend.acquire(box, taken, recordingHooks().hooks, wait()), /could not make an iOS slot/);
    assert.equal(pool.mac.status().lines.filter((line) => line.startsWith(`promise=${box.boxId}`)).length, 0, "the promise is given back");
  });
});

describe("a pool Mac whose line does not list ios", { timeout: 120_000 }, () => {
  it("lends no slot, and the upkeep closes slots left open with nothing held", async () => {
    const pool = fakePoolMac({ kinds: "macos,macos-desktop" });
    assert.equal(pool.mac.run(["open"], "install=test\nmost=12\nahead=0\nresetting-most=4\ndisk-reserve-gib=40\n").status, 0);
    const backend = pool.backend();
    assert.equal(backend.slots.lends("ios"), false);
    await backend.maintain(wait());
    assert.match(pool.mac.file("/var/db/bb-box/host/closed") ?? "", /^since=/);
  });
});

describe("the SSH host pool's Mac lends iOS slots only where it can stream a device (065)", { timeout: 120_000 }, () => {
  it("measures the Mac before it lends, says what it offers, and lends nothing where it has no encoder", async () => {
    const streams = fakePoolMac();
    const lending = streams.backend();
    await lending.members(wait());
    const offer = await lending.slots!.offer("ios", null, wait());
    assert.equal(offer.tier, "make", JSON.stringify(offer));
    const [measured] = lending.macCapabilities();
    assert.equal(measured?.mac, "mac-1");
    assert.equal(measured?.capabilities.hardwareEncoder.is, "yes");
    const doctor = await lending.doctor(wait());
    const check = doctor.checks.find((each) => each.id === "devices.mac-1");
    assert.equal(check?.status, "ok", JSON.stringify(check));
    assert.match(check!.detail, /^The iOS Simulator \(Xcode 27\.0, iOS 27\.0\); video by its hardware H\.264 encoder\. Measured on the Mac/);
    assert.equal(lending.encoderOf({ ref: "x", host: null, address: null, size: null, data: { box: "b", slotMac: "mac-1" } })?.hardware, true);

    const silent = fakePoolMac({ probe: { hardware: "no" } });
    const refusing = silent.backend();
    await refusing.members(wait());
    const refused = await refusing.slots!.offer("ios", null, wait());
    assert.equal(refused.tier, "wait");
    assert.match(
      "words" in refused ? refused.words : "",
      /The pool's Mac mac-1 lends no iOS slot: It cannot stream a device's screen: VideoToolbox could not make a hardware session \(-12903\), and bb-box-h264 is not installed\./,
    );
    const warned = (await refusing.doctor(wait())).checks.find((each) => each.id === "devices.mac-1");
    assert.equal(warned?.status, "warn");
    assert.match(warned!.detail, /It lends no ios slot\.$/);
  });
});

describe("a pool Mac running the previous iOS slots helper version (133)", { timeout: 120_000 }, () => {
  it("refuses to offer new ios and shared macos slots with facts only and warns in doctor with the full procedure while keeping held boxes recoverable and releasable", async () => {
    const pool = fakePoolMac();
    const backend = pool.backend();
    await backend.members(wait());
    const box = identity("ios");
    const offer = await backend.slots!.offer("ios", null, wait());
    assert.equal(offer.tier, "make");
    const taken = await backend.slots!.take(offer, box, wait());
    assert.ok(!("lost" in taken));
    const guest = await backend.acquire(box, taken, recordingHooks().hooks, wait());

    for (const helperPath of [join(pool.mac.root, "../host/device-host"), join(pool.mac.data, "usr/local/libexec/bb-box/device-host")]) {
      writeFileSync(helperPath, readFileSync(helperPath, "utf8").replace(/^VERSION=8$/m, "VERSION=7"), { mode: 0o755 });
    }

    for (const kind of ["ios", "macos"] as const) {
      const refused = await backend.slots!.offer(kind, null, wait());
      assert.equal(refused.tier, "wait");
      const words = "words" in refused ? refused.words : "";
      assert.match(words, /runs iOS slots helper version 7; this BB Box needs version 8, so it lends no new ios or shared macos slot\./);
      assert.doesNotMatch(words, /Copy the whole setup folder|setup-mac\.sh/);
    }

    const check = (await backend.doctor(wait())).checks.find((each) => each.id === "machine.mac-1.slots");
    assert.equal(check?.status, "warn");
    assert.match(check?.detail ?? "", /Its iOS slots helper is version 7; this BB Box needs version 8, so the Mac lends no new ios or shared macos slot\./);
    assert.match(check?.fix ?? "", /setup\/ssh-pool\/setup-mac\.sh with sudo and its original arguments, including every BB Box install's public key/);
    assert.match(check?.fix ?? "", /setup\/ssh-pool\/mac-ios\.sh, which touches no key/);
    assert.match(check?.fix ?? "", /restart mac-1 and run the script again/);

    const held = await backend.held(wait());
    assert.deepEqual(held.filter((each) => each.owner).map((each) => [each.ref, each.owner?.boxId]), [[guest.ref, box.boxId]]);
    assert.equal(await backend.power(guest, wait()), "running");
    await backend.release(guest, releaseHooks().hooks, wait());
    assert.equal(await backend.power(guest, wait()), null);

    await backend.slots!.maintain([], wait());
    assert.equal(pool.mac.run(["close"], "install=test\n").status, 0);
    await backend.maintain(wait());
    assert.match(pool.mac.file("/var/db/bb-box/host/closed") ?? "", /^since=/);
  });
});

describe("a pool Mac whose simulator preferences shared memory is not ready for this boot (133)", { timeout: 120_000 }, () => {
  it("refuses new ios and shared macos slots during the interval between a failed update install and restart, warns in doctor, and keeps held boxes working", async () => {
    const shmName = `bbps-${process.pid % 100000}-1`;
    const runPy = (code: string) => {
      const res = spawnSync("python3", ["-I", "-c", code, shmName], { encoding: "utf8" });
      assert.equal(res.status, 0, res.stderr);
    };
    const createShm = (mode: number) =>
      runPy(
        `import _posixshmem, os, sys\ntry:\n _posixshmem.shm_unlink(sys.argv[1])\nexcept FileNotFoundError:\n pass\nu = os.umask(0)\ntry:\n fd = _posixshmem.shm_open(sys.argv[1], os.O_RDWR | os.O_CREAT | os.O_EXCL, ${mode})\nfinally:\n os.umask(u)\ntry:\n os.ftruncate(fd, 16384)\nfinally:\n os.close(fd)\n`,
      );
    const unlinkShm = () =>
      spawnSync("python3", ["-I", "-c", "import _posixshmem, sys\ntry:\n _posixshmem.shm_unlink(sys.argv[1])\nexcept FileNotFoundError:\n pass\n", shmName]);

    const pool = fakePoolMac();
    const runHost = (args: readonly string[], input = "") =>
      spawnSync("/bin/sh", [join(pool.mac.root, "../host/device-host"), ...args], {
        input,
        encoding: "utf8",
        env: { ...pool.mac.env, SIM_CFPREFS_SHMEM_NAME: shmName },
        timeout: 60_000,
      });
    try {
      assert.equal(runHost(["sim-shmem"]).status, 0);
      const backend = pool.backend({}, undefined, { helperCommand: pool.helperCommand.replace(/^env /, `env SIM_CFPREFS_SHMEM_NAME=${shmName} `) });
      await backend.members(wait());
      const box = identity("ios");
      const offer = await backend.slots!.offer("ios", null, wait());
      assert.equal(offer.tier, "make");
      const taken = await backend.slots!.take(offer, box, wait());
      assert.ok(!("lost" in taken));
      const guest = await backend.acquire(box, taken, recordingHooks().hooks, wait());

      createShm(0o644);
      writeFileSync(join(pool.mac.state, "processes"), "29999 80001 launchd_sim 1\n");
      rmSync(join(pool.mac.root, "var/run/bb-box-sim-shmem.ready"), { force: true });

      for (const kind of ["ios", "macos"] as const) {
        const refused = await backend.slots!.offer(kind, null, wait());
        assert.equal(refused.tier, "wait");
        const words = "words" in refused ? refused.words : "";
        assert.match(words, /The simulator preferences shared memory on the pool's Mac mac-1 is not ready for this boot, so it lends no new ios or shared macos slot\./);
        assert.doesNotMatch(words, /restart|setup-mac\.sh/i);
      }

      const check = (await backend.doctor(wait())).checks.find((each) => each.id === "machine.mac-1.slots");
      assert.equal(check?.status, "warn");
      assert.match(check?.detail ?? "", /Its simulator preferences shared memory is not ready for this boot, so the Mac lends no new ios or shared macos slot\./);
      assert.match(check?.fix ?? "", /restart mac-1/);
      assert.match(check?.fix ?? "", /device-host sim-shmem/);

      const held = await backend.held(wait());
      assert.deepEqual(held.filter((each) => each.owner).map((each) => [each.ref, each.owner?.boxId]), [[guest.ref, box.boxId]]);
      assert.equal(await backend.power(guest, wait()), "running");
      await backend.release(guest, releaseHooks().hooks, wait());
      assert.equal(await backend.power(guest, wait()), null);

      writeFileSync(join(pool.mac.state, "processes"), "29999 80001 launchd_sim 1\n");
      assert.equal(runHost(["close"], "install=test\n").status, 0);
      await backend.maintain(wait());
      assert.match(pool.mac.file("/var/db/bb-box/host/closed") ?? "", /^since=/);

      writeFileSync(join(pool.mac.state, "processes"), "");
      assert.equal(runHost(["sim-shmem"]).status, 0);
      const recovered = await backend.slots!.offer("ios", null, wait());
      assert.equal(recovered.tier, "make");
    } finally {
      unlinkShm();
    }
  });

  it("calls open on a closed, not-ready Mac so open repairs shmem when no simulator runs, while keeping open not-ready Macs skipped", async () => {
    const pool = fakePoolMac();
    const backend = pool.backend();
    await backend.members(wait());

    writeFileSync(join(pool.mac.state, "boot"), "BOOT-AFTER-OPEN\n");
    const openCallsBefore = pool.mac.calls().filter((line) => line.includes("device-host") && line.includes("open")).length;
    await backend.maintain(wait());
    const openCallsAfterOpenSkip = pool.mac.calls().filter((line) => line.includes("device-host") && line.includes("open")).length;
    assert.equal(openCallsAfterOpenSkip, openCallsBefore, "an open, not-ready Mac is skipped");

    assert.equal(pool.mac.run(["sim-shmem"]).status, 0);
    assert.equal(pool.mac.run(["close"], "install=test\n").status, 0);
    assert.ok(pool.mac.file("/var/db/bb-box/host/closed"));

    writeFileSync(join(pool.mac.state, "boot"), "BOOT-WHILE-CLOSED\n");
    const refused = await backend.slots!.offer("ios", null, wait());
    assert.equal(refused.tier, "wait");

    await backend.maintain(wait());
    assert.equal(pool.mac.file("/var/db/bb-box/host/closed"), null, "maintain opens a closed, not-ready Mac");
    assert.equal(pool.mac.file("/var/run/bb-box-sim-shmem.ready"), "BOOT-WHILE-CLOSED\n");
    const reopened = await backend.slots!.offer("ios", null, wait());
    assert.equal(reopened.tier, "make");
  });
});
