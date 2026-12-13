import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT as MACHINE_EXIT, parseStatus } from "../src/backends/ssh-pool/protocol.ts";
import { DEVICE_HOST_EXITS as EXIT } from "../src/backends/tart/device-host.ts";
import { fakeDeviceHost, inHelper, LIST, RUNTIME, type FakeDeviceHost } from "./fake-device-host.ts";
import { tempDir } from "./helpers.ts";

const IOS = fileURLToPath(new URL("../setup/tart/ios/", import.meta.url));
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBoxKeyForTests box";
const SLOT_CLAIM = (box = "box_a") => `install=inst_a\nbox=${box}\nthread=thr_a\nname=ios-box\nkind=ios\ncreated=1790000000000\nkey=${KEY}\n`;
const WHOLE_CLAIM = (box = "box_w") => `install=inst_a\nbox=${box}\nthread=thr_w\nname=mac-box\nkind=macos-desktop\ncreated=1790000000000\nkey=${KEY}\n`;
const BOX = (box = "box_a") => `install=inst_a\nbox=${box}\n`;
const OPEN = (ahead = 0, most = 12) => `install=inst_a\nmost=${most}\nahead=${ahead}\nresetting-most=4\ndisk-reserve-gib=40\n`;
const HOST = "/var/db/bb-box/host";
const HELPER_DAEMON = "app.bb-box.device-host";
const PORTS_DAEMON = "app.bb-box.device-host.ports";
const SHMEM_DAEMON = "app.bb-box.device-host.sim-shmem";

function lines(stdout: string): Map<string, string> {
  return new Map(stdout.trim().split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}

function kept(): FakeDeviceHost {
  const host = fakeDeviceHost();
  const init = host.run(["init"], "kept=yes\nahead=0\n");
  assert.equal(init.status, 0, init.stderr);
  return host;
}

function opened(ahead = 0): FakeDeviceHost {
  const host = kept();
  const open = host.run(["open"], OPEN(ahead));
  assert.equal(open.status, 0, open.stderr);
  return host;
}

function poolMac(): FakeDeviceHost {
  const host = opened();
  const init = host.machine(["init"]);
  assert.equal(init.status, 0, init.stderr);
  return host;
}

function made(host: FakeDeviceHost, through: "device-host" | "machine" = "device-host"): string {
  const result = through === "machine" ? host.machine(["slot", "make"], "install=inst_a\n") : host.run(["make"], "install=inst_a\n");
  assert.equal(result.status, 0, result.stderr);
  return lines(result.stdout).get("slot")!;
}

async function swept(host: FakeDeviceHost): Promise<void> {
  await host.until("the sweep queue emptied", () => host.status().values.get("sweeping") === "0");
}

test("machine slot keep-app copies BB's app from the home of the user who runs it through sudo, whatever from= it is given (F-8)", () => {
  const host = poolMac();
  const digest = "c".repeat(64);
  const npm = join(host.root, "Users/bbbox-admin/.bb-machines/bb.example.com/npm");
  mkdirSync(join(npm, "lib/node_modules/bb-app"), { recursive: true, mode: 0o755 });
  writeFileSync(join(npm, "lib/node_modules/bb-app/package.json"), '{"name":"bb-app"}\n', { mode: 0o644 });
  writeFileSync(join(npm, "../host-artifact.sha256"), `${digest}\n`, { mode: 0o600 });
  host.own("/Users/bbbox-admin", 502);
  host.own("/Users/bbbox-admin/.bb-machines/bb.example.com/npm", 502);
  mkdirSync(join(host.state, "users/bbbox-admin"), { recursive: true });
  writeFileSync(join(host.state, "users/bbbox-admin/NFSHomeDirectory"), "/Users/bbbox-admin\n");
  const keep = (sudoUser: string | null) =>
    spawnSync("/bin/sh", [host.machineHelper, "slot", "keep-app"], { input: `server=bb.example.com\ndigest=${digest}\nfrom=/Users/person\n`, encoding: "utf8", env: { ...host.env, ...(sudoUser ? { SUDO_USER: sudoUser } : {}) } });
  const unknown = keep(null);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /copies BB's app from the home of the user who runs it through sudo/);
  const kept = keep("bbbox-admin");
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /^kept=yes\n$/);
  assert.equal(host.file("/usr/local/share/bb-box/slot-home/.bb-machines/bb.example.com/host-artifact.sha256"), `${digest}\n`);
});

test("refresh-homes gives the spare slots' users the slots' home agent CLIs and .zshenv, replacing what they had, and leaves the slots boxes hold or wait for as they are (113)", () => {
  const host = opened();
  const [ready, making, held, releasing] = [made(host), made(host), made(host), made(host)];
  assert.equal(host.run(["claim", held], SLOT_CLAIM()).status, 0);
  inHelper(host, `set_state ${making} is=making step=device`);
  inHelper(host, `set_state ${releasing} is=releasing box=box_r`);

  const slotHome = join(host.root, "usr/local/share/bb-box/slot-home");
  const pi = ".npm-global/lib/node_modules/@earendil-works/pi-coding-agent";
  const sharedPi = ".local/lib/node_modules/@earendil-works/pi-coding-agent";
  mkdirSync(join(slotHome, ".local/share/claude/versions"), { recursive: true });
  mkdirSync(join(slotHome, ".local/bin"), { recursive: true });
  mkdirSync(join(slotHome, pi), { recursive: true });
  mkdirSync(join(slotHome, ".codex/packages/standalone/releases/0.157.1-aarch64-apple-darwin"), { recursive: true });
  writeFileSync(join(slotHome, ".zshenv"), "new zshenv\n");
  writeFileSync(join(slotHome, ".local/share/claude/versions/2.1.283"), "");
  symlinkSync("../share/claude/versions/2.1.283", join(slotHome, ".local/bin/claude"));
  writeFileSync(join(slotHome, pi, "new.js"), "");
  symlinkSync("releases/0.157.1-aarch64-apple-darwin", join(slotHome, ".codex/packages/standalone/current"));
  const home = (id: string) => join(host.root, "Users", `bbd-${id}`);
  for (const id of [ready, making, held, releasing]) {
    for (const old of [".local/share/claude/versions/2.1.200", `${pi}/old.js`, `${sharedPi}/old.js`, ".local/state/kept"]) {
      mkdirSync(dirname(join(home(id), old)), { recursive: true });
      writeFileSync(join(home(id), old), "");
    }
  }
  const zshenvBefore = host.file(`/Users/bbd-${held}/.zshenv`);

  const refresh = host.run(["refresh-homes"]);
  assert.deepEqual(refresh, { status: 0, stdout: `refreshed=${ready}\nrefreshed=${making}\n`, stderr: "" });
  for (const id of [ready, making]) {
    assert.deepEqual(readdirSync(join(home(id), ".local/share/claude/versions")), ["2.1.283"], `slot ${id}'s older Claude Code goes`);
    assert.equal(readlinkSync(join(home(id), ".local/bin/claude")), "../share/claude/versions/2.1.283");
    assert.deepEqual(readdirSync(join(home(id), pi)), ["new.js"], `slot ${id}'s Pi is replaced, not merged`);
    assert.equal(existsSync(join(home(id), sharedPi)), false, `slot ${id}'s Pi from before 125, beside Claude Code's command, goes`);
    assert.equal(readlinkSync(join(home(id), ".codex/packages/standalone/current")), "releases/0.157.1-aarch64-apple-darwin");
    assert.ok(existsSync(join(home(id), ".local/state/kept")), "what is not an agent CLI stays");
    assert.equal(host.file(`/Users/bbd-${id}/.zshenv`), `new zshenv\nexport BB_PORT_BASE=${host.slot(id)!.ports} BB_PORT_COUNT=100\n`, "the new PATH, with the slot's own ports");
    const uid = host.slot(id)!.uid;
    assert.ok(host.lines("owners").includes(`${uid} ${host.data}/Users/bbd-${id}/.local/share/claude/versions/2.1.283`), `slot ${id}'s user owns its copies`);
  }
  for (const id of [held, releasing]) {
    assert.deepEqual(readdirSync(join(home(id), ".local/share/claude/versions")), ["2.1.200"], `slot ${id}, which a box has, is left as it is`);
    assert.ok(existsSync(join(home(id), pi, "old.js")));
  }
  assert.equal(host.file(`/Users/bbd-${held}/.zshenv`), zshenvBefore);
});

const SLOT_HOME = "usr/local/share/bb-box/slot-home";

function slotHomeWithClaude(host: FakeDeviceHost): void {
  const slotHome = join(host.root, SLOT_HOME);
  mkdirSync(join(slotHome, ".local/share/claude/versions"), { recursive: true });
  mkdirSync(join(slotHome, ".local/bin"), { recursive: true });
  writeFileSync(join(slotHome, ".local/share/claude/versions/2.1.283"), "new claude\n");
  symlinkSync("../share/claude/versions/2.1.283", join(slotHome, ".local/bin/claude"));
}

const slotHomeOf = (host: FakeDeviceHost, id: string) => join(host.root, "Users", `bbd-${id}`);
const COULD_NOT_REFRESH = (host: FakeDeviceHost, id: string) => `Could not give slot ${id}'s user the agent CLIs in ${host.root}/${SLOT_HOME}.`;

test("refresh-homes reports a spare whose user is still being made, and refuses a home, .zshenv or folder on the way that is a link, so setup-mac.sh keeps the old copies (113)", () => {
  const host = opened();
  const [fine, linkedHome, linkedZshenv, linkedShare] = [made(host), made(host), made(host), made(host)];
  inHelper(host, 'lock_host 60; echo 21 | put "$HOST/generation"; new_slot 20 8 "" host ""; new_slot 21 9 "" host ""');
  mkdirSync(slotHomeOf(host, "20"));
  slotHomeWithClaude(host);

  const outside = join(host.root, "../outside");
  mkdirSync(join(outside, "share"), { recursive: true });
  renameSync(slotHomeOf(host, linkedHome), join(outside, "home"));
  symlinkSync(join(outside, "home"), slotHomeOf(host, linkedHome));
  writeFileSync(join(outside, "zshenv"), "theirs\n");
  rmSync(join(slotHomeOf(host, linkedZshenv), ".zshenv"));
  symlinkSync(join(outside, "zshenv"), join(slotHomeOf(host, linkedZshenv), ".zshenv"));
  mkdirSync(join(slotHomeOf(host, linkedShare), ".local"), { recursive: true });
  symlinkSync(join(outside, "share"), join(slotHomeOf(host, linkedShare), ".local/share"));

  const refresh = host.run(["refresh-homes"]);
  assert.equal(refresh.status, 1, refresh.stderr);
  assert.equal(refresh.stdout, `refreshed=${fine}\n`);
  assert.deepEqual(refresh.stderr.split("\n").filter(Boolean).sort(), [
    ...[linkedHome, linkedZshenv, linkedShare].map((id) => COULD_NOT_REFRESH(host, id)),
    "Slot 20's user is still being made, so its home may have the old agent CLIs.",
  ].sort(), "slot 21, whose home is not made yet, copies the new slots' home when it is");
  assert.equal(existsSync(join(outside, "home/.local/share/claude")), false, "nothing is copied through a linked home");
  assert.equal(readFileSync(join(outside, "zshenv"), "utf8"), "theirs\n", "or a linked .zshenv");
  assert.deepEqual(readdirSync(join(outside, "share")), [], "or a linked folder on the way");
  assert.equal(readlinkSync(join(slotHomeOf(host, fine), ".local/bin/claude")), "../share/claude/versions/2.1.283");
});

test("refresh-homes exits 1, naming the slot, when it cannot copy the agent CLIs into a spare's home (113)", () => {
  const host = opened();
  const ready = made(host);
  slotHomeWithClaude(host);
  host.flag("cp-fails-for", true, `/${SLOT_HOME}/.local/share/claude`);
  const refresh = host.run(["refresh-homes"]);
  assert.deepEqual([refresh.status, refresh.stdout], [1, ""]);
  assert.ok(refresh.stderr.endsWith(`\n${COULD_NOT_REFRESH(host, ready)}\n`), refresh.stderr);
});

function lockWaiter(pid: number): boolean {
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const parent = /^PPid:\s+(\d+)$/m.exec(readFileSync(`/proc/${entry}/status`, "utf8"))?.[1];
      if (Number(parent) === pid && readFileSync(`/proc/${entry}/cmdline`, "utf8").includes("flock")) return true;
    } catch {
      continue;
    }
  }
  return false;
}

test("refresh-homes waits for the host's lock, so a spare a claim takes meanwhile is left as its box has it (113)", async () => {
  const host = opened();
  const ready = made(host);
  slotHomeWithClaude(host);
  const holder = spawn("perl", ["-e", 'use Fcntl ":flock"; $| = 1; open(my $f, ">>", $ARGV[0]) or die; flock($f, LOCK_EX) or die; print "held\n"; <STDIN>;', join(host.root, HOST, "lock")], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  const refresh = spawn("/bin/sh", [join(host.root, "../host/device-host"), "refresh-homes"], { env: { ...host.env } });
  let out = "";
  refresh.stdout.on("data", (chunk) => (out += chunk));
  refresh.stderr.on("data", (chunk) => (out += chunk));
  const exited = new Promise<number | null>((resolve) => refresh.once("exit", resolve));
  let done = false;
  void exited.then(() => (done = true));
  await host.until("refresh-homes waits for the lock or ends", () => done || lockWaiter(refresh.pid!));
  inHelper(host, `set_state ${ready} is=held box=box_a`);
  holder.stdin.end();
  assert.equal(await exited, 0, out);
  assert.equal(out, "", "the held slot is not refreshed");
  assert.equal(existsSync(join(slotHomeOf(host, ready), ".local/bin/claude")), false, "its box's home is left as it is");
});

test("a kept host, as the pool's Mac is, starts closed with no carried slots, holds no ports until BB Box opens it, and opens with the settings BB Box gives", () => {
  const host = kept();
  assert.equal(host.file(`${HOST}/kept`), "");
  assert.match(host.file(`${HOST}/closed`)!, /^since=\d+\n$/);
  assert.deepEqual(host.daemons(), [HELPER_DAEMON, SHMEM_DAEMON], "its own daemon, for resume and the sweeps, its simulator shmem daemon, and no held ports while closed");
  assert.deepEqual(host.run(["carry"]), { status: 2, stdout: "", stderr: "A kept host, such as the pool's Mac, has no carried slots.\n" });
  for (const [args, input] of [[["make"], ""], [["promise"], BOX()], [["claim", "1"], SLOT_CLAIM()]] as const) {
    const refused = host.run(args, input);
    assert.equal(refused.status, EXIT.deleting, args.join(" "));
    assert.match(refused.stderr, /^This host is closed, as the pool's Mac is while it is lent whole, so it lends no slot now; ask again\.\n$/);
  }
  assert.equal(host.run(["claim", "i1"], SLOT_CLAIM()).status, 2, "a kept host has no carried slot to claim");

  const open = host.run(["open"], OPEN(0, 6));
  assert.deepEqual(open, { status: 0, stdout: "open=yes\nmost=6\nahead=0\nresetting-most=4\ndisk-reserve-gib=40\n", stderr: "" });
  assert.equal(host.file(`${HOST}/closed`), null);
  assert.deepEqual(host.daemons(), [HELPER_DAEMON, PORTS_DAEMON, SHMEM_DAEMON]);
  assert.equal(lines(host.run(["open"], OPEN(1, 12)).stdout).get("most"), "12", "the pool's Mac takes BB Box's settings at each open, as it is never made again");

  const summary = host.run(["summary"]);
  assert.equal(summary.status, 0, summary.stderr);
  const values = lines(summary.stdout);
  assert.deepEqual(
    ["helper", "sim_shmem_ready", "kept", "closed", "deleting", "most", "ahead", "held", "ready", "waiting", "sweeping", "runtime", "model", "labels"].map((key) => values.get(key)),
    ["8", "1", "1", "", "", "12", "1", "0", values.get("ready"), "0", "0", `${RUNTIME}\t27.0\t24A434\t${LIST}`, "iPhone 18 Pro\tcom.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro", undefined],
  );
  assert.equal(host.status().values.get("kept"), "1");

  const tart = fakeDeviceHost();
  assert.equal(tart.run(["init"], "ahead=0\n").status, 0);
  assert.deepEqual(tart.run(["init"], "kept=yes\n"), { status: 2, stdout: "", stderr: "This host was set up to be deleted with its last box, so it cannot be kept.\n" });
  for (const verb of ["open", "close"]) assert.match(tart.run([verb], "install=inst_a\n").stderr, new RegExp(`^${verb} is only for a kept host`));
  assert.equal(tart.status().values.get("kept"), "0");
  assert.equal(host.run(["init"], "kept=maybe\n").status, 2);
});

test("on a kept host the last release and a vacate write no deleting: the host keeps lending, and tops up its spares", async () => {
  const host = opened();
  const slot = made(host);
  assert.equal(host.run(["claim", slot], SLOT_CLAIM()).status, 0);
  assert.deepEqual(host.run(["release", slot], BOX()), { status: 0, stdout: "released=yes\nlast=yes\n", stderr: "" });
  assert.equal(host.file(`${HOST}/deleting`), null);
  assert.deepEqual(host.run(["vacate"], "install=inst_a\n"), { status: 0, stdout: "last=yes\n", stderr: "" });
  assert.equal(host.file(`${HOST}/deleting`), null);
  assert.equal(host.run(["promise"], BOX("box_b")).status, 0, "it still lends");
  assert.deepEqual(host.run(["unpromise"], BOX("box_b")).stdout, "unpromised=box_b\nlast=yes\n");
  assert.equal(host.file(`${HOST}/deleting`), null);
  assert.equal(host.run(["open"], OPEN(1)).status, 0);
  await host.until("a spare made ahead after open", () => host.status().slots.some((each) => each.is === "ready"));
  await swept(host);
});

test("close refuses while a slot is held or a box waits, and otherwise removes the spares, lets the ports go and refuses every claim until the host opens", async () => {
  const host = opened();
  const first = made(host);
  assert.equal(host.run(["claim", first], SLOT_CLAIM()).status, 0);
  assert.deepEqual(host.run(["close"], "install=inst_a\n"), { status: EXIT.lending, stdout: "held=1\nwaiting=0\n", stderr: "This host is lending slots: 1 held, and 0 promised or being made for a box.\n" });
  assert.equal(host.run(["release", first], BOX()).status, 0);
  assert.equal(host.run(["promise"], BOX("box_p")).status, 0);
  assert.equal(host.run(["close"], "install=inst_a\n").stdout, "held=0\nwaiting=1\n");
  assert.equal(host.run(["unpromise"], BOX("box_p")).status, 0);

  const spare = made(host);
  const user = `bbd-${spare}`;
  assert.ok(host.user(user));
  const close = host.run(["close"], "install=inst_a\n");
  assert.deepEqual(close, { status: 0, stdout: `closed=yes\nremoved=${spare}\n`, stderr: "" });
  assert.equal(host.user(user), null, "the spare's user is removed before the Mac is lent whole");
  assert.deepEqual(host.daemons(), [HELPER_DAEMON, SHMEM_DAEMON]);
  for (const [args, input] of [[["claim", spare], SLOT_CLAIM("box_b")], [["promise"], BOX("box_c")], [["make"], "install=inst_a\n"]] as const) {
    assert.equal(host.run(args, input).status, EXIT.deleting, args.join(" "));
  }
  assert.equal(host.run(["close"], "install=inst_a\n").status, 0, "run again, it is closed still");
  assert.equal(host.run(["open"], OPEN()).status, 0);
  assert.deepEqual(host.daemons(), [HELPER_DAEMON, PORTS_DAEMON, SHMEM_DAEMON]);
  await swept(host);
});

test("a spare being made when the host closes is removed once its step ends", async () => {
  const host = opened();
  inHelper(host, 'lock_host 60; echo 7 | put "$HOST/generation"; new_slot 7 0 "" host ""');
  assert.equal(host.slot("7")?.is, "making");
  assert.equal(host.run(["close"], "install=inst_a\n").status, 0, "a spare being made keeps no box");
  const carried = host.run(["continue", "7"]);
  assert.equal(carried.status, 0, carried.stderr);
  assert.equal(host.user("bbd-7"), null);
  assert.match(host.file(`${HOST}/slots/7/state`) ?? "is=gone\n", /^is=(resetting|gone)/);
  await swept(host);
});

test("the Mac's helper lends slots only while it is not lent whole, and a whole claim needs every slot released", async () => {
  const host = poolMac();
  const slot = made(host, "machine");
  const claim = host.machine(["slot", "claim", slot], SLOT_CLAIM());
  assert.equal(claim.status, 0, claim.stderr);
  const status = parseStatus(host.machine(["status"]).stdout);
  assert.equal(status.helper, 2);
  assert.deepEqual([status.slots?.kept, status.slots?.held, status.slots?.closedSince, status.slots?.model?.name], [true, 1, null, "iPhone 18 Pro"]);

  const refused = host.machine(["claim", "0"], WHOLE_CLAIM());
  assert.deepEqual(refused, { status: MACHINE_EXIT.held, stdout: "", stderr: "The pool's Mac is lending iOS slots (1 held). It is lent whole again when they are released.\n" });
  assert.equal(host.file("/var/db/bb-box/owner"), null);
  assert.equal(host.machine(["reset"]).status, MACHINE_EXIT.notOurs, "an operator's reset leaves the slots alone too");

  const released = host.machine(["slot", "release", slot], BOX());
  assert.deepEqual(released, { status: 0, stdout: "released=yes\nlast=yes\n", stderr: "" });
  const whole = host.machine(["claim", "0"], WHOLE_CLAIM());
  assert.equal(whole.status, 0, whole.stderr);
  assert.match(host.file(`${HOST}/closed`)!, /^since=\d+\n$/);
  assert.ok(!host.daemons().includes(PORTS_DAEMON), "the whole box gets the common dev ports");
  for (const [args, input] of [[["slot", "make"], "install=inst_a\n"], [["slot", "promise"], BOX("box_b")], [["slot", "claim", "1"], SLOT_CLAIM("box_b")], [["slot", "open"], OPEN()]] as const) {
    const lent = host.machine(args, input);
    assert.deepEqual([lent.status, lent.stderr], [EXIT.deleting, "The pool's Mac is lent whole to a box, so it lends no iOS slot until that box is released.\n"], args.join(" "));
  }
  assert.equal(parseStatus(host.machine(["status"]).stdout).slots?.closedSince !== null, true);
  await swept(host);
});

test("a whole claim removes the Mac's ready spare first, and the slot commands need the slots set up and a slot's number", async () => {
  const host = poolMac();
  const spare = made(host, "machine");
  assert.ok(host.user(`bbd-${spare}`));
  const whole = host.machine(["claim", "0"], WHOLE_CLAIM());
  assert.equal(whole.status, 0, whole.stderr);
  assert.equal(host.user(`bbd-${spare}`), null);
  for (const args of [["slot", "claim"], ["slot", "release", "a"], ["slot", "daemon", "1", "2"], ["slot", "bogus"], ["slot", "status", "x"]]) {
    assert.equal(host.machine(args, "").status, 2, args.join(" "));
  }
  await swept(host);

  const bare = fakeDeviceHost();
  assert.equal(bare.machine(["init"]).status, 0);
  const none = bare.machine(["slot", "status"]);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /^This Mac has no iOS slots set up\./);
  assert.equal(parseStatus(bare.machine(["status"]).stdout).slots, null);
  assert.equal(bare.machine(["claim", "0"], WHOLE_CLAIM()).status, 0, "a Mac with no slots set up is lent whole as before");
});

function iosSetup(host: FakeDeviceHost, options: { list?: boolean } = {}): string {
  const dir = join(host.root, "..");
  const ios = join(dir, "tart", "ios");
  mkdirSync(join(ios, "slim"), { recursive: true });
  copyFileSync(join(dir, "host", "device-host"), join(ios, "device-host.sh"));
  for (const file of ["device-host-ports.pl", "devices.tsv", "pins", "idb-companion-LICENSE"]) copyFileSync(join(IOS, file), join(ios, file));
  writeFileSync(join(ios, "slot-clipboard.sh"), readFileSync(join(IOS, "slot-clipboard.sh"), "utf8").replace(/^PATH=.*$/m, `PATH=${host.env.FAKE_MAC_BIN}:/usr/bin:/bin`), { mode: 0o755 });
  if (options.list !== false) cpSync(join(IOS, "slim"), join(ios, "slim"), { recursive: true });
  const work = tempDir("idb");
  writeFileSync(join(work, "idb_companion"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(spawnSync("tar", ["-czf", join(host.state, "flags", "idb-companion.macos-arm64.tar.gz"), "-C", work, "idb_companion"]).status, 0);
  mkdirSync(join(host.state, "users", "bbbox-admin"), { recursive: true });
  writeFileSync(join(host.state, "users", "bbbox-admin", "UniqueID"), "499\n");
  return join(dir, "pool");
}

test("mac-ios.sh installs idb_companion from its pin, the slots' helper and home, and a seed it makes by slimming a device as BB Box's admin user", () => {
  const host = fakeDeviceHost({ slim: false, template: false });
  const pool = iosSetup(host);
  const run = () => spawnSync("/bin/sh", [join(pool, "mac-ios.sh"), pool, "bbbox-admin"], { encoding: "utf8", env: { ...host.env } });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `ios=27.0 24A434 ${LIST} companion=1.7.7\n`);
  assert.equal(host.file("/usr/local/share/bb-box/ios/companion"), "1.7.7\n");
  assert.ok(existsSync(join(host.root, "usr/local/lib/idb_companion-1.7.7/idb_companion")));
  assert.equal(host.file("/usr/local/share/bb-box/ios/runtimes.tsv"), `${RUNTIME}\t27.0\t24A434\t${LIST}\n`);
  const list = readFileSync(join(IOS, "slim", `${LIST}.txt`), "utf8").split("\n").filter(Boolean);
  const seed = host.file(`/usr/local/share/bb-box/ios/${LIST}.disabled.plist`)!;
  assert.equal((seed.match(/<true\/>/g) ?? []).length, list.length, "every label of the list off");
  assert.ok(existsSync(join(host.root, "usr/local/share/bb-box/slot-home")), "the slots' home, which setup-mac.sh fills");
  assert.deepEqual(host.devices("bbbox-admin"), {}, "the admin user's devices are deleted once the seed is kept");
  assert.equal(host.file(`${HOST}/kept`), "", "set up as a kept host");
  assert.match(host.file(`${HOST}/closed`)!, /^since=/, "closed until BB Box opens it");
  assert.match(host.file(`${HOST}/settings`)!, /^most=12\nahead=1\nresetting-most=4\ndisk-reserve-gib=40\n/);
  assert.deepEqual(host.daemons(), [HELPER_DAEMON, SHMEM_DAEMON]);
  assert.match(host.file(`/Library/LaunchDaemons/${SHMEM_DAEMON}.plist`)!, /<string>sim-shmem<\/string>/);

  assert.ok(!result.stdout.includes("warning="), "no sshd on the fake Mac, so nothing to warn of");
  assert.match(result.stderr, /mac-ios\.sh: bbbox-admin set and read its device's clipboard, UTF-8 intact, in its own session, user\/499, with macOS's pasteboard server loaded there, in [\d.]+ s\n/);
  assert.deepEqual(readdirSync(join(host.state, "agents", "user-499")), [], "the pasteboard server and every job booted out after");

  const sshd = join(host.root, "../bin/sshd");
  writeFileSync(sshd, "#!/bin/sh\nprintf 'port 22\\nallowusers operator@192.0.2.9\\nallowusers bbbox-admin\\nallowusers bbx-*\\n'\n", { mode: 0o755 });
  const again = run();
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /\nwarning=sshd lets only some users log in, with AllowUsers or AllowGroups, and no slot user, bbd-\*, so no ios box can reach its slot\. Add bbd-\* beside bbx-\* to AllowUsers/);
  writeFileSync(sshd, "#!/bin/sh\nprintf 'allowusers bbbox-admin\\nallowusers bbx-*\\nallowusers bbd-*\\n'\n", { mode: 0o755 });
  assert.ok(!run().stdout.includes("warning="), "bbd-* allowed");
  writeFileSync(sshd, "#!/bin/sh\nprintf 'allowgroups com.apple.access_ssh\\n'\n", { mode: 0o755 });
  assert.ok(!run().stdout.includes("warning="), "slot users join com.apple.access_ssh");
  assert.match(again.stderr, /kept ios-27\.0-24A434's seed, which has every label off/);
  assert.equal(host.calls().filter((line) => line.startsWith("curl")).length, 1, "idb_companion at its pin is kept");

  const short = fakeDeviceHost({ slim: false, template: false });
  const shortPool = iosSetup(short);
  short.flag("spawn-skips");
  const failed = spawnSync("/bin/sh", [join(shortPool, "mac-ios.sh"), shortPool, "bbbox-admin"], { encoding: "utf8", env: { ...short.env } });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /the seed for ios-27\.0-24A434 did not get all of its 112 labels off/);

  const unlisted = fakeDeviceHost({ slim: false, template: false });
  const unlistedPool = iosSetup(unlisted, { list: false });
  const missing = spawnSync("/bin/sh", [join(unlistedPool, "mac-ios.sh"), unlistedPool, "bbbox-admin"], { encoding: "utf8", env: { ...unlisted.env } });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /bb-box has no slimming list for iOS 27\.0 \(24A434\), so it lends no iOS slot on this Mac/);
});

test("mac-ios.sh lends only the models the Mac's Xcode can make, and sets up a host bb-box deletes after its last box when given its settings (065, unit 7)", () => {
  const host = fakeDeviceHost({ slim: false, template: false });
  const pool = iosSetup(host);
  host.flag("no-iphone-18-pro");
  const result = spawnSync("/bin/sh", [join(pool, "mac-ios.sh"), pool, "bbbox-admin"], { encoding: "utf8", env: { ...host.env, HOST_SETTINGS: "most=4\nahead=1\nresetting-most=2\ndisk-reserve-gib=20" } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(host.file("/usr/local/share/bb-box/ios/devices.tsv")!.split("\n").filter(Boolean).map((line) => line.split("\t")[0]), ["iPhone 17", "iPad Pro 13-inch (M5)"]);
  assert.match(result.stderr, /setting it up as a host bb-box deletes after its last box/);
  assert.equal(host.file(`${HOST}/kept`), null, "not kept");
  assert.match(host.file(`${HOST}/settings`)!, /^most=4\nahead=1\nresetting-most=2\ndisk-reserve-gib=20\n/);
  assert.deepEqual(host.daemons(), [HELPER_DAEMON, PORTS_DAEMON, SHMEM_DAEMON]);
  assert.match(result.stderr, /found no setup\/android beside setup\/ssh-pool, so no bb-box-h264/);
});

test("mac-ios.sh warns when a user with no desktop session cannot set and read a device's clipboard, and slot-clipboard.sh uses a desktop session's own pasteboard server where there is one (F-17)", () => {
  const host = fakeDeviceHost({ slim: false, template: false });
  const pool = iosSetup(host);
  host.flag("session-bootstrap-fails");
  const result = spawnSync("/bin/sh", [join(pool, "mac-ios.sh"), pool, "bbbox-admin"], { encoding: "utf8", env: { ...host.env } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^warning=A slot cannot set or read its device's clipboard, so pasting into an ios box and copying from it fail: launchd did not load macOS's pasteboard server in user\/499: Bootstrap failed: 5: Input\/output error$/m);
  assert.deepEqual(host.devices("bbbox-admin"), {}, "the device made for the check is deleted");

  const desktop = fakeDeviceHost({ slim: false, template: false });
  const script = join(iosSetup(desktop), "..", "tart", "ios", "slot-clipboard.sh");
  const as = (args: readonly string[], input = "") => spawnSync(join(desktop.env.FAKE_MAC_BIN, "sudo"), ["-n", "-u", "bbbox-admin", "--", ...args], { input, encoding: "utf8", env: { ...desktop.env } });
  const udid = as(["xcrun", "simctl", "create", "check", "com.apple.CoreSimulator.SimDeviceType.iPhone-17", RUNTIME]).stdout.trim();
  assert.equal(as(["xcrun", "simctl", "boot", udid]).status, 0);
  assert.equal(as(["xcrun", "simctl", "pbcopy", udid], "x").status, 139, "outside a session with a pasteboard server, simctl crashes, as on a Mac");
  desktop.flag("gui-499");
  const run = spawnSync("/bin/sh", [script, "bbbox-admin", udid], { encoding: "utf8", env: { ...desktop.env } });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^bbbox-admin set and read its device's clipboard, UTF-8 intact, in its desktop session, gui\/499, in [\d.]+ s\n$/);
  assert.ok(!existsSync(join(desktop.state, "agents", "gui-499", "app.bb-box.pboard")), "no pasteboard server of its own beside macOS's");
  assert.equal(readFileSync(join(desktop.state, "sims", "bbbox-admin", `${udid}.pasteboard`), "utf8"), "", "the device's clipboard is left empty");

  desktop.flag("pasteboard-times-out", true, "2\n");
  const late = spawnSync("/bin/sh", [script, "bbbox-admin", udid], { encoding: "utf8", env: { ...desktop.env, SLOT_CLIPBOARD_GAP_S: "0" } });
  assert.equal(late.status, 0, late.stdout + late.stderr);
  assert.match(late.stdout, /in its desktop session, gui\/499, once the device's pasteboard answered, at try 3 of 12, in [\d.]+ s\n$/, "a device's pasteboard answers some seconds after it boots");
  desktop.flag("pasteboard-times-out", true, "12\n");
  const never = spawnSync("/bin/sh", [script, "bbbox-admin", udid], { encoding: "utf8", env: { ...desktop.env, SLOT_CLIPBOARD_GAP_S: "0" } });
  assert.equal(never.status, 1);
  assert.deepEqual([never.stdout, never.stderr], ["", "simctl pbcopy exited with 60 in gui/499: The operation couldn't be completed. Operation timed out \n"], "its words on standard error, which its callers keep");
});

test("mac-ios.sh adds the admin account to _developer, verifies read-write open of shmem, and guides restart when a running simulator holds a broken object (133)", () => {
  const host = fakeDeviceHost({ slim: true, template: false });
  const pool = iosSetup(host);
  const shmName = `bbmi-${process.pid % 100000}-1`;
  const runPy = (code: string, ...args: string[]) => {
    const out = spawnSync("python3", ["-I", "-c", code, ...args], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
  };
  const setShm = (mode: number) =>
    runPy(
      "import _posixshmem, os, sys\ntry:\n _posixshmem.shm_unlink(sys.argv[1])\nexcept FileNotFoundError:\n pass\nold = os.umask(0)\ntry:\n fd = _posixshmem.shm_open(sys.argv[1], os.O_RDWR | os.O_CREAT | os.O_EXCL, int(sys.argv[2], 8))\nfinally:\n os.umask(old)\nos.ftruncate(fd, 16384)\nos.close(fd)\n",
      shmName,
      mode.toString(8),
    );
  const unlinkShm = () =>
    spawnSync("python3", ["-I", "-c", "import _posixshmem, sys\ntry:\n _posixshmem.shm_unlink(sys.argv[1])\nexcept FileNotFoundError:\n pass\n", shmName]);

  try {
    unlinkShm();
    const ok = spawnSync("/bin/sh", [join(pool, "mac-ios.sh"), pool, "bbbox-admin"], {
      encoding: "utf8",
      env: { ...host.env, SIM_CFPREFS_SHMEM_NAME: shmName },
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(host.members("_developer").includes("bbbox-admin"));
    assert.ok(host.calls().some((line) => line.startsWith("sudo -n -H -u bbbox-admin -- python3 ")));

    setShm(0o644);
    writeFileSync(join(host.state, "processes"), "29999 80001 launchd_sim 1\n");
    const blocked = spawnSync("/bin/sh", [join(pool, "mac-ios.sh"), pool, "bbbox-admin"], {
      encoding: "utf8",
      env: { ...host.env, SIM_CFPREFS_SHMEM_NAME: shmName },
    });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /Restart this Mac so the boot daemon prepares it before any simulator starts, then run setup-mac\.sh \(or mac-ios\.sh\) again\./);
    assert.ok(host.daemons().includes(SHMEM_DAEMON));

    writeFileSync(join(host.state, "processes"), "");
    const missingGroup = spawnSync("/bin/sh", [join(pool, "mac-ios.sh"), pool, "bbbox-admin"], {
      encoding: "utf8",
      env: { ...host.env, SIM_CFPREFS_SHMEM_NAME: shmName, SIM_CFPREFS_SHMEM_GROUP: "no_such_group_bbbox" },
    });
    assert.equal(missingGroup.status, 1);
    assert.match(missingGroup.stderr, /Group no_such_group_bbbox does not exist\./);
    assert.match(missingGroup.stderr, /mac-ios\.sh: device-host install failed\./);
    assert.doesNotMatch(missingGroup.stderr, /Restart this Mac/);
    const stubPython = join(host.env.FAKE_MAC_BIN!, "python3");
    writeFileSync(
      stubPython,
      '#!/bin/sh\nif [ "${FAKE_AS:-root}" = bbbox-admin ]; then echo "shm_open EACCES" >&2; exit 1; fi\nexec /usr/bin/python3 "$@"\n',
      { mode: 0o755 },
    );
    try {
      const denied = spawnSync("/bin/sh", [join(pool, "mac-ios.sh"), pool, "bbbox-admin"], {
        encoding: "utf8",
        env: { ...host.env, SIM_CFPREFS_SHMEM_NAME: shmName },
      });
      assert.equal(denied.status, 1);
      assert.match(denied.stderr, /bbbox-admin could not open apple\.sim\.cfprefs\.user\.daemonv read-write; add bbbox-admin to _developer/);
    } finally {
      rmSync(stubPython, { force: true });
    }
  } finally {
    unlinkShm();
  }
});

test("mac-ios.sh stops before the shm check and tells the operator to run setup again when a slot is still being made (133)", async () => {
  const host = fakeDeviceHost({ slim: true, template: false });
  assert.equal(host.run(["init"], "kept=yes\nahead=0\n").status, 0);
  rmSync(join(host.root, "var/run/bb-box-sim-shmem.ready"), { force: true });
  const helper = join(host.root, "../host/device-host");
  writeFileSync(helper, readFileSync(helper, "utf8").replace(/^INSTALL_MAKE_WAIT_S=.*$/m, "INSTALL_MAKE_WAIT_S=1"), { mode: 0o755 });
  const pool = iosSetup(host);
  inHelper(host, 'lock_host 60; echo 1 | put "$HOST/generation"; new_slot 1 0 "" host ""');
  const lockPath = join(host.root, HOST, "slots/1/lock");
  const holder = spawn(
    "perl",
    ["-e", 'use Fcntl ":flock"; $| = 1; open(my $f, ">>", $ARGV[0]) or die; flock($f, LOCK_EX) or die; print "locked\\n"; <STDIN>;', lockPath],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout!.on("data", (chunk) => {
        if (String(chunk).includes("locked")) resolve();
      });
      holder.on("exit", (code) => reject(new Error(`holder exited early: ${code}`)));
    });
    const result = spawnSync("/bin/sh", [join(pool, "mac-ios.sh"), pool, "bbbox-admin"], {
      encoding: "utf8",
      env: { ...host.env },
      timeout: 60_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Slot 1 is still being made/);
    assert.match(result.stderr, /a slot is still being made, so setup stopped before checking apple\.sim\.cfprefs\.user\.daemonv\. Run setup-mac\.sh \(or mac-ios\.sh\) again once it is done, before restarting this Mac\./);
    assert.equal(host.file("/var/run/bb-box-sim-shmem.ready"), null);
  } finally {
    holder.stdin?.end();
    if (holder.exitCode === null) holder.kill();
  }
});
