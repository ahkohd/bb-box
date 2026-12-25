import "./check-test-machine.mjs";
// The SSH host pool's Mac helper and setup (047), run on Linux against a fake
// Mac: stub macOS tools that keep its state in files (test/fake-macos.ts).

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT, fields, parseStatus } from "../src/backends/ssh-pool/protocol.ts";
import { parseSnapshotReport } from "../src/backends/ssh-pool/snapshot-report.ts";
import { leftoverWords } from "../src/backends/ssh-pool/backend.ts";
import { CUA_SHA256, CUA_VERSION } from "../src/backends/tart/backend.ts";
import { fakeDeviceHost, inHelper } from "./fake-device-host.ts";
import { fakeMacos, type FakeMacos } from "./fake-macos.ts";
import { tempDir } from "./helpers.ts";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBoxKeyForTests box";
const SETUP_MAC = readFileSync(fileURLToPath(new URL("../setup/ssh-pool/setup-mac.sh", import.meta.url)), "utf8");
const pinnedOnMacs = (prefix: string) => new RegExp(`^${prefix}_VERSION=(\\S+)$`, "m").exec(SETUP_MAC)![1]!;
const [CLAUDE, CODEX, PI] = [pinnedOnMacs("CLAUDE"), pinnedOnMacs("CODEX"), pinnedOnMacs("PI")];
const CLAIM = (box = "box_a", install = "inst_a") =>
  `install=${install}\nbox=${box}\nthread=thr_a\nname=mac-box\nkind=macos-desktop\ncreated=1790000000000\nkey=${KEY}\n`;
const RELEASE = (box = "box_a", install = "inst_a") => `install=${install}\nbox=${box}\n`;
const NOT_READY = "Box user bbx-0 is not ready. Reset the Mac: sudo /usr/local/libexec/bb-box/machine reset\n";
/** The privacy database: the helper has Full Disk Access when it can read it. */
const TCC = "Library/Application Support/com.apple.TCC/TCC.db";

/** A fake Mac set up with its first box user, bbx-0, signed in. */
function readyMac(): FakeMacos {
  const mac = fakeMacos();
  const init = mac.helper(["init"]);
  assert.equal(init.status, 0, init.stderr);
  return mac;
}

/** A fake Mac lent to box_a, at generation 0. */
function lentMac(): FakeMacos {
  const mac = readyMac();
  const claim = mac.helper(["claim", "0"], CLAIM());
  assert.equal(claim.status, 0, claim.stderr);
  return mac;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function count(mac: FakeMacos, call: string): number {
  return mac.calls().filter((line) => line.startsWith(call)).length;
}

/** Waits for a call the helper makes 2 seconds after it answers, as when it restarts userspace or the Mac. */
async function waitForCall(mac: FakeMacos, call: string): Promise<void> {
  for (let i = 0; i < 50 && count(mac, call) === 0; i++) await pause(100);
  assert.equal(count(mac, call), 1, `${call} ran once`);
}

test("init makes the first box user, hidden and in _developer, from the home template, and loginwindow signs it in", () => {
  const mac = readyMac();
  assert.deepEqual(mac.users(), ["bbx-0", "person"]);
  const user = mac.user("bbx-0")!;
  assert.deepEqual([user.UniqueID, user.RealName, user.IsHidden, user.NFSHomeDirectory], ["70000", "bb-box bbx-0", "1", "/Users/bbx-0"]);
  assert.deepEqual(mac.members("_developer"), ["bbx-0"]);
  assert.match(mac.file("/Users/bbx-0/.zshenv")!, /path_helper/);
  const zshenv = mac.file("/Users/bbx-0/.zshenv")!;
  assert.ok(zshenv.indexOf('PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"') > zshenv.lastIndexOf("/opt/homebrew"), "the box user's own CLIs first, then npm's, prepended after Homebrew's and Node's");
  assert.match(zshenv, /^export NPM_CONFIG_PREFIX="\$HOME\/\.npm-global"$/m, "npm installs and updates globals in a folder of their own, apart from Claude Code's command (125)");
  assert.match(mac.file("/Users/bbx-0/Library/LaunchAgents/com.trycua.cua-driver.plist")!, /<string>serve<\/string>/);
  assert.match(
    mac.file("/Users/bbx-0/Library/Preferences/ByHost/com.apple.screensaver.0A1B2C3D-0000-4000-8000-000000000001.plist")!,
    /<key>idleTime<\/key><integer>0<\/integer>/,
  );
  assert.ok(mac.lines("owners").some((line) => line === `70000 ${mac.data}/Users/bbx-0/.zshenv`), "the home is the user's");
  // Screen capture approved for the user, so macOS 27 does not ask a box nobody answers (047): asked now, again in years.
  // Cua's, by bundle ID; box_run's, charged to sshd-keygen-wrapper, by path; and a Tart desktop command's launcher, by URL.
  const approvals = "/Users/bbx-0/Library/Group Containers/group.com.apple.replayd/ScreenCaptureApprovals.plist";
  const approval = mac.file(approvals)!;
  const year = new Date().getUTCFullYear();
  for (const client of ["com.trycua.driver", "/usr/libexec/sshd-keygen-wrapper", "file:///usr/local/libexec/bb-box/Launcher.app/"]) {
    assert.ok(approval.includes(`<key>${client}</key><dict>`), client);
  }
  assert.equal(approval.match(/<key>kScreenCapturePrivacyHintDate<\/key>/g)?.length, 3);
  assert.match(approval, /<key>kScreenCaptureApprovalLastAlerted<\/key><date>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z<\/date>/);
  assert.match(approval, new RegExp(`<key>kScreenCapturePrivacyHintDate</key><date>${year + 5}-01-01T00:00:00Z</date>`));
  assert.equal(statSync(join(mac.root, approvals)).mode & 0o777, 0o600);
  assert.equal(statSync(join(mac.root, "/Users/bbx-0/Library/Group Containers/group.com.apple.replayd")).mode & 0o777, 0o700);

  const password = mac.file("/var/db/bb-box/passwords/bbx-0")!;
  assert.match(password, /^[A-Za-z0-9]{24}\n$/);
  assert.equal(password, readFileSync(join(mac.state, "secrets", "bbx-0"), "utf8"), "the password the user was made with");
  assert.equal(statSync(join(mac.root, "var/db/bb-box/passwords/bbx-0")).mode & 0o777, 0o600);
  assert.equal(statSync(join(mac.root, "var/db/bb-box/passwords")).mode & 0o777, 0o700);
  assert.ok(!mac.calls().some((line) => line.includes(password.trim())), "the password is in no command's arguments");
  assert.equal(readFileSync(join(mac.state, "defaults", "_Library_Preferences_com.apple.loginwindow", "autoLoginUser"), "utf8"), "bbx-0\n");
  assert.equal(statSync(join(mac.root, "etc/kcpassword")).mode & 0o777, 0o600);
  assert.equal(mac.console(), "bbx-0", "loginwindow read the password in /etc/kcpassword");
  assert.equal(count(mac, "launchctl disable gui/70000/com.apple.backgroundtaskmanagement.agent"), 1);

  const again = mac.helper(["init"]);
  assert.deepEqual([again.status, again.stdout], [0, "generation=0\n"]);
  assert.equal(count(mac, "sysadminctl -addUser"), 1, "a ready user is kept");
  assert.equal(count(mac, "launchctl kickstart"), 1, "loginwindow starts again only with nobody at the console");

  const personal = fakeMacos();
  personal.setConsole("person");
  assert.equal(personal.helper(["init"]).status, 0);
  assert.equal(personal.console(), "person", "a person signed in stays signed in");
  assert.equal(count(personal, "launchctl kickstart"), 0);
});

test("init gives a free Mac's waiting box user the home template's agent CLIs again, replacing theirs, so a spare made before setup-mac.sh gets the new ones (113)", () => {
  const mac = readyMac();
  const template = join(mac.root, "usr/local/share/bb-box/home");
  const pi = ".npm-global/lib/node_modules/@earendil-works/pi-coding-agent";
  const sharedPi = ".local/lib/node_modules/@earendil-works/pi-coding-agent";
  for (const dir of [".local/share/claude/versions", ".local/bin", pi, ".codex/packages/standalone/releases/0.157.1-aarch64-apple-darwin"]) mkdirSync(join(template, dir), { recursive: true });
  writeFileSync(join(template, ".local/share/claude/versions/2.1.283"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync("../share/claude/versions/2.1.283", join(template, ".local/bin/claude"));
  writeFileSync(join(template, pi, "new.js"), "");
  writeFileSync(join(template, "from-setup"), "new\n");
  const waiting = join(mac.root, "Users/bbx-0");
  for (const superseded of [
    ".local/share/claude/versions/2.1.200",
    ".codex/packages/standalone/releases/0.150.0-aarch64-apple-darwin/bin/codex",
    ".codex/packages/standalone/releases/.staging.4242/bin/codex",
    `${pi}/old.js`,
    `${sharedPi}/dist/cli.js`,
    "Library/Containers/com.apple.Notes/Data/notes",
  ]) {
    mkdirSync(dirname(join(waiting, superseded)), { recursive: true });
    writeFileSync(join(waiting, superseded), "#!/bin/sh\n");
  }
  mkdirSync(join(waiting, ".local/bin"), { recursive: true });
  symlinkSync("../lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js", join(waiting, ".local/bin/pi"));
  writeFileSync(join(waiting, ".zshenv"), "old\n");
  mac.flag("library-refuses-chown");
  const owned = mac.lines("owners").length;

  const again = mac.helper(["init"]);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readlinkSync(join(waiting, ".local/bin/claude")), "../share/claude/versions/2.1.283");
  assert.deepEqual(readdirSync(join(waiting, ".local/share/claude/versions")), ["2.1.283"], "the versions the template no longer has are gone");
  assert.deepEqual(readdirSync(join(waiting, ".codex/packages/standalone/releases")), ["0.157.1-aarch64-apple-darwin"], "and Codex's older releases and a staging folder a failed install left");
  assert.deepEqual(readdirSync(join(waiting, pi)), ["new.js"], "Pi's package is replaced, not merged, so a new pin's files do not mix with the old");
  assert.deepEqual([existsSync(join(waiting, sharedPi)), existsSync(join(waiting, ".local/bin/pi"))], [false, false], "and Pi from before 125, beside Claude Code's command, goes");
  assert.equal(mac.file("/Users/bbx-0/.zshenv"), mac.file("/usr/local/share/bb-box/home/.zshenv"), "the new PATH");
  assert.equal(existsSync(join(waiting, "from-setup")), false, "only the agent CLIs and .zshenv come again");
  const newOwners = mac.lines("owners").slice(owned);
  assert.ok(newOwners.includes(`70000 ${mac.data}/Users/bbx-0/.local/share/claude/versions/2.1.283`), "the user owns its copy");
  assert.ok(!newOwners.some((line) => line.includes("/Library/")), "no change of owner in ~/Library, which macOS may refuse root");
  assert.equal(count(mac, "sysadminctl -addUser"), 1, "the user is kept");

  const lent = lentMac();
  const lentTemplate = join(lent.root, "usr/local/share/bb-box/home");
  mkdirSync(join(lentTemplate, ".local/bin"), { recursive: true });
  writeFileSync(join(lentTemplate, ".local/bin/from-setup"), "new\n");
  assert.equal(lent.helper(["init"]).status, 0);
  assert.equal(existsSync(join(lent.root, "Users/bbx-0/.local/bin/from-setup")), false, "a lent box's home is left as its thread has it");
});

test("status gives the pool the Linux helper's keys, and the Mac's user, console and automatic login, with Cua's grants only when asked", () => {
  const mac = readyMac();
  mac.flag("screensharing");
  writeFileSync(join(mac.root, "usr/local/bin/cua-driver"), `#!/bin/sh\necho '{"accessibility": true, "screen_recording": false}'\n`, { mode: 0o755 });
  const cua = "launchctl asuser 70000 /usr/bin/sudo -n -H -u bbx-0 -- /usr/local/bin/cua-driver permissions status --json";
  const result = mac.helper(["status"]);
  assert.equal(result.status, 0, result.stderr);
  const status = parseStatus(result.stdout);
  assert.deepEqual(
    { ...status, diskGiB: null },
    {
      helper: 2, arch: "arm64", boot: "6F0E2A1C-0000-4000-8000-000000000001", generation: 0, marker: "none", owner: null, hook: false,
      docker: false, systemd: false, cores: 8, memoryMiB: 16384, diskGiB: null, virt: "none", missing: [], enrolment: { node: "24.9.0", lacks: [] }, dirty: null,
      mac: { version: "26.0", user: "bbx-0", console: "bbx-0", autologin: "bbx-0", fileVault: false, screenSharing: true, fullDisk: true, grants: null, requiredGrants: { state: "unknown", reason: "unreadable" }, xcode: { version: null, runtimes: [] }, leftovers: null, openHomes: null, sip: true, stream: false, restart: { can: true, boxes: 0 } },
      slots: null,
    },
  );
  const values = fields(result.stdout);
  assert.deepEqual(
    ["os", "macos", "user", "console", "autologin", "filevault", "screensharing", "fulldisk"].map((key) => values.get(key)),
    ["macos", "26.0", "bbx-0", "bbx-0", "bbx-0", "0", "1", "1"],
  );
  assert.equal(values.has("accessibility"), false, "the pool reads every Mac's status twice for each box it lends, so it does not wait for Cua");
  assert.equal(count(mac, cua), 0);
  const granted = mac.helper(["status", "grants"]);
  assert.equal(granted.status, 0, granted.stderr);
  assert.deepEqual(["accessibility", "screenrecording", "input"].map((key) => fields(granted.stdout).get(key)), ["1", "0", "1"]);
  assert.deepEqual(parseStatus(granted.stdout).mac?.grants, { accessibility: true, screenRecording: false, input: true });
  assert.equal(count(mac, "launchctl asuser 70000 /usr/bin/sudo -n -H -u bbx-0 -- /usr/bin/osascript -l JavaScript -e"), 1, "the input probe runs in the box user's session");
  assert.equal(count(mac, cua), 1);
  mac.flag("no-input");
  assert.equal(fields(mac.helper(["status", "grants"]).stdout).get("input"), "0", "macOS dropped the probe's pointer move");
  for (const args of [["bogus"], ["grants", "xcode"]]) {
    assert.deepEqual(mac.helper(["status", ...args]), { status: 2, stdout: "", stderr: "usage: machine status [grants | xcode]\n" });
  }

  const xcodeOf = (args: readonly string[]) => parseStatus(mac.helper(["status", ...args]).stdout).mac?.xcode;
  assert.deepEqual(xcodeOf(["xcode"]), { version: null, runtimes: [] });
  assert.equal(count(mac, "xcrun"), 0, "with only the Command Line Tools, xcrun is not run, as it may offer to install them");
  assert.equal(mac.file("/var/db/bb-box/xcode"), "xcode=\nruntimes=\n");
  mkdirSync(join(mac.root, "Applications/Xcode.app"), { recursive: true });
  mkdirSync(join(mac.state, "defaults/_Applications_Xcode.app_Contents_Info"));
  const version = join(mac.state, "defaults/_Applications_Xcode.app_Contents_Info/CFBundleShortVersionString");
  writeFileSync(version, "26.0\n");
  assert.deepEqual(xcodeOf([]), { version: "26.0", runtimes: [] }, "plain status reads Xcode's version, and the runtimes only from what `status xcode` found");
  const xcode = mac.helper(["status", "xcode"]);
  assert.deepEqual(["xcode", "runtimes", "accessibility"].map((key) => fields(xcode.stdout).get(key)), ["26.0", "iOS 26.0,watchOS 26.0", undefined]);
  assert.deepEqual(parseStatus(xcode.stdout).mac?.xcode, { version: "26.0", runtimes: ["iOS 26.0", "watchOS 26.0"] });
  assert.equal(mac.file("/var/db/bb-box/xcode"), "xcode=26.0\nruntimes=iOS 26.0,watchOS 26.0\n");
  for (const args of [[], ["grants"]]) assert.deepEqual(xcodeOf(args), { version: "26.0", runtimes: ["iOS 26.0", "watchOS 26.0"] });
  assert.equal(count(mac, "xcrun simctl list runtimes available"), 1, "plain status stays fast, as the pool reads it twice for each box it lends");
  mac.flag("simctl-fails");
  const failed = mac.helper(["status", "xcode"]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^xcrun simctl did not list the Simulator's runtimes within 10 seconds\./);
  assert.deepEqual(xcodeOf([]), { version: "26.0", runtimes: ["iOS 26.0", "watchOS 26.0"] }, "a failure keeps what it found before");
  mac.flag("simctl-fails", false);
  mac.flag("no-ios-runtime");
  assert.deepEqual(xcodeOf(["xcode"]), { version: "26.0", runtimes: ["watchOS 26.0"] });
  writeFileSync(version, "26.1\n");
  assert.deepEqual(xcodeOf([]), { version: "26.1", runtimes: [] }, "what it found for another Xcode does not count");

  mac.setConsole("root");
  mac.flag("filevault-on");
  rmSync(join(mac.root, TCC));
  const away = fields(mac.helper(["status", "grants"]).stdout);
  assert.deepEqual(
    ["console", "filevault", "fulldisk", "accessibility", "screenrecording"].map((key) => away.get(key)),
    ["root", "1", "0", "", ""],
    "Cua's grants come only from a box user's session",
  );

  mac.add("ipc", "m 65536 79999");
  assert.equal(parseStatus(mac.helper(["status"]).stdout).dirty, "a System V IPC object of removed UID 79999");
});

test("a claim lends the ready user with the box's key and 030's desktop sudo rule, and says why it cannot", () => {
  const mac = lentMac();
  assert.equal(
    mac.file("/var/db/bb-box/owner"),
    "install=inst_a\nbox=box_a\nthread=thr_a\nname=mac-box\nkind=macos-desktop\ncreated=1790000000000\ngeneration=0\nuser=bbx-0\nuid=70000\n",
  );
  assert.equal(mac.file("/Users/bbx-0/.ssh/authorized_keys"), `${KEY}\n`);
  assert.equal(statSync(join(mac.root, "Users/bbx-0/.ssh")).mode & 0o777, 0o700);
  assert.equal(statSync(join(mac.root, "Users/bbx-0/.ssh/authorized_keys")).mode & 0o777, 0o600);
  assert.ok(mac.lines("owners").includes(`70000 ${mac.data}/Users/bbx-0/.ssh/authorized_keys`));
  assert.equal(mac.file("/etc/sudoers.d/bbx-0"), "bbx-0 ALL=(root) NOPASSWD: /bin/launchctl asuser 70000 /usr/bin/sudo -n -u bbx-0 -- *\n");
  assert.equal(statSync(join(mac.root, "etc/sudoers.d/bbx-0")).mode & 0o777, 0o440);
  assert.equal(parseStatus(mac.helper(["status"]).stdout).owner?.user, "bbx-0");

  const held = mac.helper(["claim", "0"], CLAIM("box_b"));
  assert.deepEqual([held.status, held.stderr], [EXIT.held, "Another box holds the Mac.\n"]);

  const free = readyMac();
  assert.deepEqual(free.helper(["claim", "3"], CLAIM()), { status: EXIT.moved, stdout: "", stderr: "The Mac is at reset generation 0, not 3.\n" });
  assert.deepEqual(free.helper(["claim", "0", "docker"], CLAIM()), { status: 2, stdout: "", stderr: "Boxes on a Mac have no Docker.\n" });
  assert.equal(free.helper(["claim", "0"], "install=inst_a\nbox=box_a\n").status, 2, "no key");
  assert.equal(free.file("/var/db/bb-box/owner"), null);

  const unmade = fakeMacos();
  mkdirSync(join(unmade.root, "var/db/bb-box"), { recursive: true });
  writeFileSync(join(unmade.root, "var/db/bb-box/generation"), "0\n");
  assert.deepEqual(unmade.helper(["claim", "0"], CLAIM()), { status: EXIT.dirty, stdout: "", stderr: NOT_READY });

  const left = readyMac();
  mkdirSync(join(left.state, "users", "bbx-7"));
  writeFileSync(join(left.state, "users", "bbx-7", "UniqueID"), "70007\n");
  assert.deepEqual(left.helper(["claim", "0"], CLAIM()), { status: EXIT.dirty, stdout: "", stderr: "An earlier box left user bbx-7.\n" });

  const refused = readyMac();
  refused.flag("visudo-refuses");
  assert.deepEqual([refused.helper(["claim", "0"], CLAIM()).status, refused.file("/var/db/bb-box/owner")], [1, null]);
  assert.equal(refused.file("/Users/bbx-0/.ssh/authorized_keys"), null, "a claim that fails takes the key away");
});

test("a claim does not wait for the Mac's lock", async () => {
  const mac = readyMac();
  const lock = join(mac.root, "var/db/bb-box/lock");
  // Linux's flock locks as perl's flock does on a Mac.
  const holder = spawn("flock", [lock, "sleep", "30"], { stdio: "ignore", detached: true });
  try {
    for (let i = 0; i < 50 && spawnSync("flock", ["-n", lock, "true"]).status === 0; i++) await pause(50);
    assert.deepEqual(mac.helper(["claim", "0"], CLAIM()), { status: EXIT.held, stdout: "", stderr: "Another bb-box command holds the Mac's lock.\n" });
  } finally {
    process.kill(-holder.pid!);
  }
});

test("display gives the box's user and password, only to the box that holds the Mac", () => {
  const mac = lentMac();
  const password = readFileSync(join(mac.state, "secrets", "bbx-0"), "utf8").trim();
  assert.deepEqual(mac.helper(["display", "0"], RELEASE()), { status: 0, stdout: `user=bbx-0\npassword=${password}\n`, stderr: "" });

  for (const [args, input] of [
    [["display", "0"], RELEASE("box_b")],
    [["display", "0"], RELEASE("box_a", "inst_b")],
    [["display", "1"], RELEASE()],
  ] as const) {
    const refused = mac.helper(args, input);
    assert.deepEqual([refused.status, refused.stdout], [EXIT.notOurs, ""], `${args.join(" ")} ${input}`);
    assert.ok(!refused.stderr.includes(password));
  }
  assert.equal(mac.helper(["display", "0"], "install=inst_a\n").status, 2);
  assert.deepEqual(readyMac().helper(["display", "0"], RELEASE()), { status: EXIT.notOurs, stdout: "", stderr: "No box holds the Mac.\n" });
});

test("a release removes the box's user with everything it left, and signs in the next box's user, made ahead", () => {
  const mac = fakeMacos();
  mkdirSync(join(mac.state, "groups", "com.apple.access_ssh"));
  assert.equal(mac.helper(["init"]).status, 0);
  assert.deepEqual(mac.members("com.apple.access_ssh"), ["bbx-0"], "where Remote Login allows only some users");
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  // Screen Sharing allowed to all users since bbx-0 joined its group.
  mkdirSync(join(mac.state, "groups", "com.apple.access_screensharing-disabled"));
  writeFileSync(join(mac.state, "groups", "com.apple.access_screensharing-disabled", "GroupMembership"), "bbx-0\nperson\n");

  // What the box leaves.
  for (const [path, owner] of [
    ["/private/tmp/box-file", 70000],
    ["/Users/Shared/box-folder/inside", 70000],
    ["/private/var/folders/zz/box", 70000],
    ["/private/var/at/jobs/a0000501c77838", 70000],
    ["/private/var/at/jobs/a0000601c77839", 501],
    ["/Users/bbx-0/Library/LaunchAgents/box.plist", 70000],
    ["/Library/Managed Preferences/bbx-0/complete.plist", 0],
    ["/private/tmp/root-file", 0],
  ] as const) {
    mkdirSync(join(mac.root, path, ".."), { recursive: true });
    writeFileSync(join(mac.root, path), "left\n");
    if (owner) mac.own(path, owner);
  }
  mac.own("/Users/Shared/box-folder", 70000);
  writeFileSync(join(mac.root, "private/var/at/tabs/bbx-0"), "* * * * * true\n");
  mac.add("ipc", "m 65536 bbx-0");
  mac.add("ipc", "s 131072 70003");
  mac.add("ipc", "q 1 person");
  mac.add("processes", "401 70000 Finder 1");
  mac.add("processes", "402 70000 ignores-sigterm 3");
  mac.add("processes", "403 501 Terminal 1");

  const release = mac.helper(["release", "0"], RELEASE());
  assert.deepEqual(release, { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });

  assert.deepEqual(mac.users(), ["bbx-1", "person"]);
  assert.equal(mac.user("bbx-1")?.UniqueID, "70001");
  for (const path of ["/Users/bbx-0", "/private/tmp/box-file", "/Users/Shared/box-folder", "/private/var/folders/zz/box", "/private/var/at/jobs/a0000501c77838", "/Library/Managed Preferences/bbx-0", "/private/var/at/tabs/bbx-0", "/etc/sudoers.d/bbx-0", "/var/db/bb-box/passwords/bbx-0"]) {
    assert.equal(existsSync(join(mac.root, path)), false, path);
  }
  assert.equal(mac.file("/private/tmp/root-file"), "left\n");
  assert.match(mac.file("/var/db/bb-box/passwords/bbx-1")!, /^[A-Za-z0-9]{24}\n$/);
  assert.equal(mac.file("/private/var/at/jobs/a0000601c77839"), "left\n");
  assert.deepEqual(mac.lines("ipc"), ["q 1 person"]);
  assert.deepEqual(mac.lines("processes"), ["403 501 Terminal 1"]);
  assert.deepEqual(mac.lines("again"), [], "the old user is no longer the automatic login when it is logged out");
  assert.ok(count(mac, "pkill -KILL -u 70000") >= 2, "a process that outlives a kill is killed again");
  assert.deepEqual([mac.members("_developer"), mac.members("com.apple.access_ssh")], [["bbx-1"], ["bbx-1"]]);
  assert.deepEqual(mac.members("com.apple.access_screensharing-disabled"), ["person"]);
  assert.ok(count(mac, "dsmemberutil flushcache") >= 1, "the new user meets no cached membership of an earlier one");
  assert.equal(
    mac.file("/Users/bbx-1/Library/Preferences/loginwindow.plist"),
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
      '<plist version="1.0"><dict><key>SystemVersionStampAsString</key><string>26.0</string><key>BuildVersionStampAsString</key><string>25A354</string></dict></plist>\n',
    "a home stamped with the macOS it was made on, so its first sign-in skips Setup Assistant",
  );
  assert.equal(readFileSync(join(mac.state, "defaults", "_Library_Preferences_com.apple.loginwindow", "autoLoginUser"), "utf8"), "bbx-1\n");
  assert.equal(mac.console(), "bbx-1");
  assert.deepEqual([mac.file("/var/db/bb-box/generation"), mac.file("/var/db/bb-box/resetting"), mac.file("/var/db/bb-box/owner")], ["1\n", null, null]);
  assert.equal(mac.file("/var/db/bb-box/signs-in-by"), "loginwindow\n");
  const status = fields(mac.helper(["status"]).stdout);
  assert.deepEqual([status.get("dirty"), status.get("user"), status.get("console")], ["", "bbx-1", "bbx-1"]);

  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: 0, stdout: "generation=1\nreleased=already\n", stderr: "" });
  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0, "the next box takes the next user");
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, EXIT.notOurs);
});

test("a release stops the old user gently: its devices shut down and every process but containermanagerd ended before its launchd domain goes, as the iOS host's helper does (064)", () => {
  const mac = lentMac();
  mac.add("processes", "501 70000 launchd_sim 1");
  mac.add("processes", "502 70000 idb_companion 1");
  mac.add("processes", "503 70000 containermanagerd 1");
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  const calls = mac.calls();
  const at = (call: string) => calls.findIndex((line) => line.startsWith(call));
  const shutdown = at("sudo -n -H -u bbx-0 -- xcrun simctl shutdown all");
  const term = at("pkill -TERM -u 70000 -x idb_companion");
  const bootout = at("launchctl bootout user/70000");
  const kill = at("pkill -KILL -u 70000");
  assert.ok(shutdown >= 0 && term > shutdown && bootout > term && kill > bootout, `in order: ${[shutdown, term, bootout, kill].join(", ")}`);
  assert.equal(at("pkill -TERM -u 70000 -x containermanagerd"), -1, "containermanagerd outlives its clients");
  assert.deepEqual(mac.lines("processes"), []);
});

test("a release that cannot remove a file the old user owned fails, naming Full Disk Access when the helper lacks it, and the next reset finishes", { skip: process.getuid?.() === 0 && "root removes any file" }, () => {
  const mac = lentMac();
  mkdirSync(join(mac.root, "private/var/locked"));
  writeFileSync(join(mac.root, "private/var/locked/file"), "left\n");
  mac.own("/private/var/locked/file", 70000);
  chmodSync(join(mac.root, "private/var/locked"), 0o555);
  try {
    const failed = mac.helper(["release", "0"], RELEASE());
    assert.deepEqual([failed.status, failed.stderr], [1, "Could not remove /private/var/locked/file, which bbx-0 owned.\n"]);
    assert.equal(mac.file("/var/db/bb-box/resetting")?.includes("generation=0"), true);
    assert.equal(mac.user("bbx-0")?.UniqueID, "70000", "the user stays until its files are gone");

    rmSync(join(mac.root, TCC));
    assert.deepEqual(mac.helper(["reset"], "install=inst_a\n"), {
      status: 1,
      stdout: "",
      stderr:
        "Could not remove /private/var/locked/file, which bbx-0 owned. The helper has no Full Disk Access: on the Mac, in System Settings, General, Sharing, select the (i) beside Remote Login, and turn on Allow full disk access for remote users.\n",
    });
  } finally {
    chmodSync(join(mac.root, "private/var/locked"), 0o755);
  }
  assert.deepEqual(mac.helper(["reset"], "install=inst_a\n"), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.deepEqual(mac.users(), ["bbx-1", "person"]);
});

test("a release leaves what macOS 27 keeps of the old user's /private/var/folders folder, only folders of its own, and fails on a file, or on anything of another user", { skip: process.getuid?.() === 0 && "root removes any file" }, () => {
  // As on macOS 27: 0, C, T and X are sunlnk, which not even root can remove, and C holds a daemon's folder root cannot enter.
  const top = (mac: FakeMacos) => join(mac.data, "private/var/folders/sf/user70000");
  const folder = (mac: FakeMacos, extra: (dir: string) => void = () => {}) => {
    const dir = top(mac);
    for (const name of ["0", "C", "T", "X", "C/vault"]) mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, "T", "left"), "box\n");
    writeFileSync(join(dir, "C/vault", "kept"), "macOS's\n");
    extra(dir);
    for (const name of ["", "0", "C", "T", "X", "C/vault"]) mac.own(join("/private/var/folders/sf/user70000", name), 70000);
    for (const name of ["0", "C", "T", "X"]) mac.add("sunlnk", join(dir, name));
    chmodSync(join(dir, "C/vault"), 0o000);
    chmodSync(dir, 0o555);
  };
  const open = (mac: FakeMacos) => {
    for (const path of [top(mac), join(top(mac), "C/vault"), join(top(mac), "X")]) if (existsSync(path)) chmodSync(path, 0o755);
  };

  const mac = lentMac();
  folder(mac);
  try {
    assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
    assert.deepEqual(readdirSync(top(mac)).sort(), ["0", "C", "T", "X"], "the sunlnk folders stay");
    assert.deepEqual(readdirSync(join(top(mac), "T")), [], "emptied");
    assert.deepEqual(mac.users(), ["bbx-1", "person"]);
    // The doctor's status counts the old users' folders left there, and what root can see in them.
    const status = fields(mac.helper(["status", "xcode"]).stdout);
    assert.equal(status.get("leftovers"), "1");
    assert.match(status.get("leftovers_kib") ?? "", /^\d+$/);
    assert.equal(fields(mac.helper(["status"]).stdout).get("leftovers"), undefined, "not in an ordinary status");
    // BB Box reads them, and the doctor's state check says so.
    const parsed = parseStatus(mac.helper(["status", "xcode"]).stdout).mac?.leftovers;
    assert.equal(parsed?.count, 1);
    assert.equal(parseStatus(mac.helper(["status"]).stdout).mac?.leftovers, null);
    assert.equal(leftoverWords({ count: 3, kib: 2560 }), " Old box users left 3 folders in /private/var/folders, which macOS keeps, with 3 MiB that root can see.");
    assert.equal(leftoverWords({ count: 0, kib: 0 }), "");
  } finally {
    open(mac);
  }

  // A file root can see but not remove is not macOS's to keep.
  const file = lentMac();
  folder(file, (dir) => {
    writeFileSync(join(dir, "X", "stuck"), "box\n");
    chmodSync(join(dir, "X"), 0o555);
  });
  try {
    const failed = file.helper(["release", "0"], RELEASE());
    assert.deepEqual([failed.status, failed.stderr], [1, "Could not remove /private/var/folders/sf/user70000, which bbx-0 owned.\n"]);
  } finally {
    open(file);
  }

  // Nor is a folder of another user there, such as the next box's.
  const next = lentMac();
  folder(next, (dir) => {
    mkdirSync(join(dir, "X", "next"));
    chmodSync(join(dir, "X"), 0o555);
  });
  next.own("/private/var/folders/sf/user70000/X/next", 70001);
  try {
    const failed = next.helper(["release", "0"], RELEASE());
    assert.deepEqual([failed.status, failed.stderr], [1, "Could not remove /private/var/folders/sf/user70000, which bbx-0 owned.\n"]);
  } finally {
    open(next);
  }
});

test("an empty folder the old user left outside /private/var/folders, in /Users/Shared, still fails the reset: macOS keeps folders only there", { skip: process.getuid?.() === 0 && "root removes any file" }, () => {
  const mac = lentMac();
  const shared = join(mac.data, "Users/Shared");
  mkdirSync(join(shared, "box-empty"), { recursive: true });
  mac.own("/Users/Shared/box-empty", 70000);
  chmodSync(shared, 0o555);
  try {
    const failed = mac.helper(["release", "0"], RELEASE());
    assert.deepEqual([failed.status, failed.stderr], [1, "Could not remove /Users/Shared/box-empty, which bbx-0 owned.\n"]);
  } finally {
    chmodSync(shared, 0o755);
  }
});

function makeAgainAfterRemoval(mac: FakeMacos, path: string, commands: string): void {
  const rm = join(mac.state, "../bin/rm");
  writeFileSync(
    rm,
    `#!/bin/sh
path='${join(mac.data, path)}'
owns() { echo "$1 $2" >>'${join(mac.state, "owners")}'; }
/bin/rm "$@"
status=$?
for argument; do
  [ "$argument" = "$path" ] || continue
  ${commands}
done
exit "$status"
`,
    { mode: 0o755 },
  );
}

const MADE_AGAIN = "/private/tmp/shared-name";

for (const { name, path = MADE_AGAIN, commands, passes } of [
  { name: "passes when another user makes a removed path again, and leaves it alone", commands: 'mkdir "$path"; echo theirs >"$path/file"; owns 501 "$path"; owns 501 "$path/file"', passes: true },
  { name: "fails when the old user makes a removed path again", commands: 'mkdir "$path"; owns 70000 "$path"', passes: false },
  { name: "fails when another user's folder at a removed path holds a file of the old user", commands: 'mkdir "$path"; echo left >"$path/file"; owns 501 "$path"; owns 70000 "$path/file"', passes: false },
  { name: "fails when what is in another user's folder at a removed path cannot be read", commands: 'mkdir -m 000 "$path"; owns 501 "$path"', passes: false },
  { name: "fails when another user makes a removed path again in /private/var/folders", path: "/private/var/folders/zz/shared-name", commands: 'mkdir -p "$path"; owns 501 "$path"', passes: false },
]) {
  test(`a release ${name}`, { skip: process.getuid?.() === 0 && "root reads any folder" }, () => {
    const mac = lentMac();
    mkdirSync(join(mac.data, path), { recursive: true });
    mac.own(path, 70000);
    makeAgainAfterRemoval(mac, path, commands);
    const expected = passes
      ? { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" }
      : { status: 1, stdout: "", stderr: `Could not remove ${path}, which bbx-0 owned.\n` };
    const release = mac.helper(["release", "0"], RELEASE());
    chmodSync(join(mac.data, path), 0o755);
    assert.deepEqual(release, expected);
    if (passes) assert.equal(mac.file(`${path}/file`), "theirs\n");
  });
}

test("a release does not follow another user's link at a removed path", () => {
  const mac = lentMac();
  const target = join(mac.root, "outside-the-data-volume");
  mkdirSync(target);
  writeFileSync(join(target, "file"), "left\n");
  mkdirSync(join(mac.data, MADE_AGAIN));
  mac.own(MADE_AGAIN, 70000);
  makeAgainAfterRemoval(mac, MADE_AGAIN, `ln -s '${target}' "$path"; owns 501 "$path"; owns 70000 "$path/file"`);
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(readlinkSync(join(mac.data, MADE_AGAIN)), target);
  assert.equal(mac.file("/outside-the-data-volume/file"), "left\n");
});

test("a process Spotlight starts as the old user during the sweep is ended, and the temporary folders it makes are swept", () => {
  const mac = lentMac();
  mac.flag("mds");
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(existsSync(join(mac.data, "private/var/folders/zz/user70000")), false);
  assert.ok(!mac.lines("processes").some((line) => line.split(" ")[1] === "70000"), "no process of the old user runs");
});

test("a reset removes what earlier box users left only in a group or in managed preferences", () => {
  const mac = lentMac();
  for (const [group, members] of [
    ["com.apple.access_ssh", "bbx-7\nperson\n"],
    ["com.apple.access_screensharing-disabled", "bbx-6\nperson\n"],
  ]) {
    mkdirSync(join(mac.state, "groups", group));
    writeFileSync(join(mac.state, "groups", group, "GroupMembership"), members);
  }
  mkdirSync(join(mac.root, "Library/Managed Preferences/bbx-5"), { recursive: true });
  mkdirSync(join(mac.root, "Library/Managed Preferences/person"));
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.deepEqual(mac.members("com.apple.access_ssh"), ["person", "bbx-1"]);
  assert.deepEqual(mac.members("com.apple.access_screensharing-disabled"), ["person"]);
  assert.deepEqual(readdirSync(join(mac.root, "Library/Managed Preferences")), ["person"]);
});

test("while the next user is not signed in, the reset is still running; it restarts userspace, then the Mac, then gives up", async () => {
  const mac = lentMac();
  mac.flag("loginwindow-waits");
  mac.clock(1000);
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: EXIT.restoring, stdout: "signin=loginwindow\n", stderr: "" });
  assert.deepEqual(mac.users(), ["bbx-1", "person"], "the old user is gone while the next signs in");
  assert.equal(mac.file("/var/db/bb-box/generation"), "0\n");
  const sweeps = count(mac, "find ");

  mac.clock(1059);
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: EXIT.restoring, stdout: "signin=loginwindow\n", stderr: "" });
  assert.equal(count(mac, "launchctl kickstart"), 2, "init's, and the reset's");
  assert.equal(count(mac, "find "), sweeps, "nothing is left to sweep");

  mac.clock(1060);
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: EXIT.restoring, stdout: "signin=userspace\n", stderr: "" });
  await waitForCall(mac, "launchctl reboot userspace");
  // While userspace restarts, the directory does not answer, and the next user seems half made: it is left alone.
  mac.flag("directory-down");
  mac.clock(1062);
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: EXIT.restoring, stdout: "signin=userspace\n", stderr: "" });
  assert.match(mac.file("/var/db/bb-box/passwords/bbx-1")!, /^[A-Za-z0-9]{24}\n$/);
  assert.match(mac.file("/Users/bbx-1/.zshenv")!, /path_helper/);
  mac.flag("directory-down", false);
  mac.clock(1240);
  assert.deepEqual(mac.helper(["reset"], "install=inst_a\n"), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  await waitForCall(mac, "shutdown -r now");
  mac.clock(1720);
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), {
    status: 1,
    stdout: "",
    stderr: "The Mac did not sign bbx-1 in, even when it restarted. Check that FileVault is off and that the automatic login is bbx-1.\n",
  });

  mac.setConsole("bbx-1");
  assert.deepEqual(mac.helper(["reset"], "install=inst_a\n"), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
});

test("the reset remembers the way that signed the user in, and starts with it", async () => {
  const mac = lentMac();
  mac.flag("loginwindow-waits");
  mac.clock(1000);
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, EXIT.restoring);
  mac.clock(1060);
  assert.equal(mac.helper(["release", "0"], RELEASE()).stdout, "signin=userspace\n");
  await waitForCall(mac, "launchctl reboot userspace");
  mac.setConsole("bbx-1");
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(mac.file("/var/db/bb-box/signs-in-by"), "userspace\n");

  assert.equal(mac.helper(["claim", "1"], CLAIM()).status, 0);
  const kicks = count(mac, "launchctl kickstart");
  assert.deepEqual(mac.helper(["release", "1"], RELEASE()), { status: EXIT.restoring, stdout: "signin=userspace\n", stderr: "" });
  assert.equal(count(mac, "launchctl kickstart"), kicks, "no time spent on loginwindow alone");
  for (let i = 0; i < 50 && count(mac, "launchctl reboot userspace") < 2; i++) await pause(100);
  assert.equal(count(mac, "launchctl reboot userspace"), 2);
  mac.setConsole("bbx-2");
  assert.deepEqual(mac.helper(["release", "1"], RELEASE()), { status: 0, stdout: "generation=2\nreleased=yes\n", stderr: "" });
});

test("on macOS 27 and later, the first reset restarts userspace, as restarting loginwindow alone does not sign the user in", async () => {
  const mac = lentMac();
  mac.flag("macos", true, "27.0\n");
  mac.flag("loginwindow-waits");
  const kicks = count(mac, "launchctl kickstart");
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: EXIT.restoring, stdout: "signin=userspace\n", stderr: "" });
  assert.equal(count(mac, "launchctl kickstart"), kicks, "no minute spent on loginwindow alone");
  await waitForCall(mac, "launchctl reboot userspace");
  mac.setConsole("bbx-1");
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(mac.file("/var/db/bb-box/signs-in-by"), "userspace\n");

  // A Mac updated to macOS 27 starts with the way it remembers.
  const updated = lentMac();
  writeFileSync(join(updated.root, "var/db/bb-box/signs-in-by"), "loginwindow\n");
  updated.flag("macos", true, "27.0\n");
  updated.flag("loginwindow-waits");
  assert.equal(updated.helper(["release", "0"], RELEASE()).stdout, "signin=loginwindow\n");
});

test("an operator's reset moves a free Mac on to the next user, and leaves alone a Mac a box holds", () => {
  const mac = readyMac();
  assert.deepEqual(mac.helper(["reset"]), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.deepEqual([mac.users(), mac.console()], [["bbx-1", "person"], "bbx-1"]);

  assert.equal(mac.helper(["claim", "1"], CLAIM()).status, 0);
  assert.deepEqual(mac.helper(["reset"]), {
    status: EXIT.notOurs,
    stdout: "",
    stderr: "Box mac-box of bb-box install inst_a holds the Mac. Release the box first.\n",
  });
  assert.equal(mac.helper(["reset"], "install=inst_b\n").status, EXIT.notOurs);
  assert.deepEqual(mac.helper(["reset", "machine"]), { status: 2, stdout: "", stderr: "A Mac has no whole-machine reset. usage: machine reset\n" });
  assert.equal(mac.helper(["release", "1", "machine"], RELEASE()).status, 2);
  assert.equal(mac.user("bbx-1")?.UniqueID, "70001");
});

test("a person signed in at the console stops the reset, which leaves their session alone", () => {
  const mac = lentMac();
  mac.setConsole("person");
  const kicks = count(mac, "launchctl kickstart");
  const failed = mac.helper(["release", "0"], RELEASE());
  assert.deepEqual([failed.status, failed.stderr], [
    1,
    "person is signed in at the Mac's console, so the Mac cannot sign the next box's user in. Sign person out, then reset the Mac: sudo /usr/local/libexec/bb-box/machine reset\n",
  ]);
  assert.equal(mac.console(), "person");
  assert.equal(count(mac, "launchctl kickstart"), kicks);
  assert.match(mac.file("/var/db/bb-box/resetting")!, /^install=inst_a\n/);

  mac.setConsole("root");
  assert.deepEqual(mac.helper(["reset"]), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
});

test("a user sysadminctl did not make, a directory that does not answer, a UID another user has, or FileVault on stops the Mac with the reason", () => {
  const silent = fakeMacos();
  silent.flag("sysadminctl-fails");
  assert.deepEqual(silent.helper(["init"]), { status: 1, stdout: "", stderr: "sysadminctl did not make bbx-0.\nCould not make box user bbx-0.\n" });
  assert.deepEqual([silent.file("/Users/bbx-0/.zshenv"), silent.file("/var/db/bb-box/passwords/bbx-0")], [null, null]);
  silent.flag("sysadminctl-fails", false);
  assert.equal(silent.helper(["init"]).status, 0);
  assert.equal(silent.user("bbx-0")?.UniqueID, "70000");

  const down = fakeMacos();
  down.flag("directory-down");
  assert.equal(down.helper(["init"]).stderr, "The Mac's directory service did not answer.\nCould not make box user bbx-0.\n");

  const named = fakeMacos();
  writeFileSync(join(named.state, "users", "person", "RealName"), "bb-box bbx-0\n");
  assert.equal(
    named.helper(["init"]).stderr,
    "sysadminctl did not make bbx-0: User with full name 'bb-box bbx-0' already exists.\nCould not make box user bbx-0.\n",
  );

  const taken = fakeMacos();
  mkdirSync(join(taken.state, "users", "someone"));
  writeFileSync(join(taken.state, "users", "someone", "UniqueID"), "70000\n");
  assert.equal(taken.helper(["init"]).stderr, "UID 70000 belongs to someone. bb-box's box users take UIDs 70000 to 79999.\nCould not make box user bbx-0.\n");

  const locked = fakeMacos();
  locked.flag("filevault-on");
  assert.deepEqual(locked.helper(["init"]), {
    status: 1,
    stdout: "",
    stderr: "FileVault is on, so the Mac cannot sign box users in by itself. Turn FileVault off.\n",
  });
});

/** A fake Mac's tools ready for setup-mac.sh: Cua Driver's archive, Homebrew's installer and a host key. */
function setupMac<Mac extends FakeMacos = FakeMacos>(mac: Mac = fakeMacos({ template: false }) as Mac): Mac {
  const work = tempDir("cua");
  const app = join(work, "cua-driver-rs-0.30.4-darwin-arm64", "CuaDriver.app", "Contents", "MacOS");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "cua-driver"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(spawnSync("tar", ["-czf", join(work, "cua.tgz"), "-C", work, "cua-driver-rs-0.30.4-darwin-arm64"]).status, 0);
  writeFileSync(join(mac.state, "flags", "cua.tgz"), readFileSync(join(work, "cua.tgz")));
  writeFileSync(join(mac.state, "flags", "claude"), "#!/bin/sh\necho claude\n");
  const codexPkg = join(work, "codex-pkg");
  mkdirSync(join(codexPkg, "bin"), { recursive: true });
  writeFileSync(join(codexPkg, "bin", "codex"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(codexPkg, "bin", "codex-code-mode-host"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(codexPkg, "codex-package.json"), '{"layoutVersion":1}\n');
  assert.equal(spawnSync("tar", ["-czf", join(mac.state, "flags", "codex-package-aarch64-apple-darwin.tar.gz"), "-C", codexPkg, "bin", "codex-package.json"]).status, 0);
  mkdirSync(join(work, "pi", "package", "dist"), { recursive: true });
  writeFileSync(join(work, "pi", "package", "package.json"), `{\n  "name": "@earendil-works/pi-coding-agent",\n  "version": "${PI}",\n  "bin": { "pi": "dist/cli.js" }\n}\n`);
  writeFileSync(join(work, "pi", "package", "dist", "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
  assert.equal(spawnSync("tar", ["-czf", join(mac.state, "flags", `pi-coding-agent-${PI}.tgz`), "-C", join(work, "pi"), "package"]).status, 0);
  // Chrome's disk image, as a tar of what it holds: the app, signed by Google's team, with its version.
  const chrome = join(work, "chrome");
  mkdirSync(join(chrome, "Google Chrome.app", "Contents"), { recursive: true });
  writeFileSync(join(chrome, "Google Chrome.app", "Contents", "Info.plist"), "<plist><dict><key>CFBundleShortVersionString</key><string>155.0.8059.85</string></dict></plist>\n");
  writeFileSync(join(chrome, "Google Chrome.app.sig"), "identifier=com.google.Chrome\nteam=EQHXZ8M8AV\n");
  assert.equal(spawnSync("tar", ["-cf", join(mac.state, "flags", "googlechrome.dmg"), "-C", chrome, "Google Chrome.app", "Google Chrome.app.sig"]).status, 0);
  mac.flag("install.sh", true, 'mkdir -p "$FAKE_MAC_ROOT/opt/homebrew/bin" && ln -s "$FAKE_MAC_BIN/brew" "$FAKE_MAC_ROOT/opt/homebrew/bin/brew"\n');
  mac.flag("owner", true, "person\n");
  writeFileSync(join(mac.root, "etc/ssh/ssh_host_ed25519_key.pub"), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMacHostKeyForTests root@mac\n");
  return mac;
}

test("setup-mac.sh makes the admin user, installs the helper, template, Homebrew and Cua Driver, and signs in the first box user", () => {
  const mac = setupMac();
  const oldTemplate = join(mac.root, "usr/local/share/bb-box/home/.local");
  mkdirSync(join(oldTemplate, "lib/node_modules/@earendil-works/pi-coding-agent/dist"), { recursive: true });
  writeFileSync(join(oldTemplate, "lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(join(oldTemplate, "bin"), { recursive: true });
  symlinkSync("../lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js", join(oldTemplate, "bin/pi"));
  const result = mac.setup(["--key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPoolKeyForTests bb-box"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual([existsSync(join(oldTemplate, "bin/pi")), existsSync(join(oldTemplate, "lib/node_modules"))], [false, false], "an older template's Pi, beside Claude Code's command, goes (125)");
  assert.match(result.stdout, /^Installing Homebrew as person\.\nThis Mac is ready for bb-box's SSH host pool, at reset generation 0, once a person has done the steps below\.\n/);
  assert.ok(result.stdout.includes("\n  mac-mini bbbox-admin@192.0.2.30 macos,macos-desktop\n"), result.stdout);
  assert.ok(result.stdout.includes("\n  192.0.2.30 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMacHostKeyForTests\n"));
  assert.ok(result.stdout.includes("\n1. Turn on Screen Sharing in System Settings, General, Sharing, if it is off."));
  assert.ok(result.stdout.includes("\n2. In System Settings, General, Sharing, select the (i) beside Remote Login, and turn on Allow full disk access for remote users."));
  assert.ok(result.stdout.includes("\n3. Turn on CuaDriver under Accessibility (Device Control and Data Access on macOS 27) and under Screen Recording, in System Settings, Privacy and Security."));
  assert.ok(result.stdout.includes("\n4. Under Accessibility (Device Control and Data Access on macOS 27), also add and turn on /usr/bin/osascript and /usr/libexec/sshd-keygen-wrapper: select +, press Command-Shift-G and enter each path."));
  assert.ok(result.stdout.includes("\n5. If boxes need Xcode or the iOS Simulator, install Xcode in /Applications, then run setup-mac.sh again.\n"));
  assert.ok(!result.stdout.includes("Restart the Mac"), "nobody was at the console, so the first box user is signed in");
  assert.ok(!result.stdout.includes("Check these"), result.stdout);

  const admin = mac.user("bbbox-admin")!;
  assert.deepEqual([admin.RealName, admin.IsHidden, admin.NFSHomeDirectory], ["bb-box admin", "1", "/private/var/bbbox-admin"]);
  assert.ok(mac.members("_developer").includes("bbbox-admin"));
  assert.equal(statSync(join(mac.root, "private/var/bbbox-admin")).mode & 0o777, 0o700, "closed to box users, in staff (047)");
  // bb-box-own, which runs a granted program as its own responsible process (058).
  assert.ok(statSync(join(mac.root, "usr/local/bin/bb-box-own")).mode & 0o111, "bb-box-own is built");
  assert.ok(statSync(join(mac.root, "usr/local/bin/bb-box-stream")).mode & 0o111, "bb-box-stream is built (060)");
  // bb-box-display, which gives each box user's desktop the 2x mode of its size.
  assert.ok(statSync(join(mac.root, "usr/local/bin/bb-box-display")).mode & 0o111, "bb-box-display is built");
  const home = "usr/local/share/bb-box/home";
  for (const [command, link, target] of [
    ["claude", `../share/claude/versions/${CLAUDE}`, `.local/share/claude/versions/${CLAUDE}`],
    ["codex", "../../.codex/packages/standalone/current/bin/codex", `.codex/packages/standalone/releases/${CODEX}-aarch64-apple-darwin/bin/codex`],
    ["codex-code-mode-host", "../../.codex/packages/standalone/current/bin/codex-code-mode-host", `.codex/packages/standalone/releases/${CODEX}-aarch64-apple-darwin/bin/codex-code-mode-host`],
    ["pi", "../lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js", ".npm-global/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"],
  ]) {
    const bin = command === "pi" ? ".npm-global/bin" : ".local/bin";
    assert.equal(readlinkSync(join(mac.root, home, bin, command)), link, command);
    assert.equal(realpathSync(join(mac.root, home, bin, command)), realpathSync(join(mac.root, home, target)), command);
    assert.ok(statSync(join(mac.root, home, target)).mode & 0o111, `${command} is executable`);
    assert.ok(!readdirSync(join(mac.root, "usr/local/bin")).includes(command), `no ${command} in /usr/local/bin to shadow the box user's own`);
  }
  assert.equal(readlinkSync(join(mac.root, home, ".codex/packages/standalone/current")), `releases/${CODEX}-aarch64-apple-darwin`);
  assert.equal(readlinkSync(join(mac.root, home, `.codex/packages/standalone/releases/${CODEX}-aarch64-apple-darwin/codex`)), "bin/codex");
  assert.equal(mac.file("/private/var/bbbox-admin/.ssh/authorized_keys"), "restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPoolKeyForTests bb-box\n");
  assert.equal(mac.file("/etc/sudoers.d/bb-box"), "Defaults:bbbox-admin !requiretty\nbbbox-admin ALL=(root) NOPASSWD: /usr/local/libexec/bb-box/machine\n");
  assert.equal(statSync(join(mac.root, "usr/local/libexec/bb-box/machine")).mode & 0o777, 0o755);
  assert.match(mac.file("/usr/local/share/bb-box/home/.zshenv")!, /path_helper/);
  assert.equal(mac.file("/usr/local/share/bb-box/cua-driver"), "0.30.4\n");
  // BlackHole 2ch, the box's audio input, pinned as Tart's image pins it (#631).
  assert.equal(mac.file("/usr/local/share/bb-box/blackhole"), "0.7.1\n");
  assert.equal(count(mac, "installer -pkg "), 1);
  assert.equal(count(mac, "killall coreaudiod"), 1);
  assert.equal(mac.file("/Applications/CuaDriver.app/Contents/MacOS/cua-driver"), "#!/bin/sh\n");
  assert.equal(readlinkSync(join(mac.root, "usr/local/bin/cua-driver")), "/Applications/CuaDriver.app/Contents/MacOS/cua-driver");
  assert.match(mac.file("/Library/LaunchDaemons/dev.bb-box.clear-bb-state.plist")!, /rm -rf \/Users\/bbx-\*\/\.bb-machines\/\*\/daemon\.lock\.lock /);
  assert.equal(count(mac, "sudo -u person -H env NONINTERACTIVE=1 /bin/bash -c mkdir"), 1, "Homebrew's installer, as the person who ran sudo");
  assert.equal(count(mac, "brew install git gh node ffmpeg"), 1);
  assert.equal(count(mac, "pmset -a sleep 0 displaysleep 0 disksleep 0 autorestart 1"), 1);
  for (const call of [
    "defaults write /Library/Preferences/com.apple.SoftwareUpdate AutomaticallyInstallMacOSUpdates -bool false",
    "defaults write /Library/Preferences/com.apple.SoftwareUpdate AutomaticallyInstallAppUpdates -bool false",
    "defaults write /Library/Preferences/com.apple.commerce AutoUpdate -bool false",
  ]) {
    assert.equal(count(mac, call), 1, call);
  }
  assert.deepEqual([mac.console(), mac.user("bbx-0")?.UniqueID], ["bbx-0", "70000"]);
  assert.equal(mac.file("/var/db/bb-box/xcode"), "xcode=\nruntimes=\n");

  // Again, with Xcode, another install's key, and a person at the console.
  mkdirSync(join(mac.root, "Applications/Xcode.app"));
  mkdirSync(join(mac.state, "defaults/_Applications_Xcode.app_Contents_Info"), { recursive: true });
  writeFileSync(join(mac.state, "defaults/_Applications_Xcode.app_Contents_Info/CFBundleShortVersionString"), "26.0\n");
  mac.setConsole("person");
  // With SIP off, sshd-keygen-wrapper gets Screen Recording, by path with its requirement (058).
  mac.flag("sip-off");
  const tcc = join(mac.root, TCC);
  rmSync(tcc, { force: true });
  assert.equal(spawnSync("sqlite3", [tcc, TCC_SCHEMA]).status, 0);
  mkdirSync(join(mac.root, "usr/libexec"), { recursive: true });
  writeFileSync(join(mac.root, "usr/libexec/sshd-keygen-wrapper.sig"), 'identifier=com.apple.sshd-keygen-wrapper\nrequirement=identifier "com.apple.sshd-keygen-wrapper" and anchor apple\n');
  // An approval placed in the template by hand before the helper wrote one per user (047): setup removes it.
  const placed = join(mac.root, "usr/local/share/bb-box/home/Library/Group Containers/group.com.apple.replayd");
  mkdirSync(placed, { recursive: true });
  writeFileSync(join(placed, "ScreenCaptureApprovals.plist"), "<plist/>\n");
  const again = mac.setup(["--key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPoolKeyForTests bb-box", "--key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherInstall bb-box", "--name", "studio"]);
  assert.equal(again.status, 0, again.stderr);
  assert.ok(again.stdout.includes("\n  studio bbbox-admin@192.0.2.30 macos,macos-desktop\n"));
  assert.match(again.stdout, /- iOS slots are not set up, as setup\/tart\/ios is not beside setup\/ssh-pool\. To lend ios boxes from this Mac, copy the whole setup folder/);

  assert.ok(again.stdout.includes("\n5. Restart the Mac, so that it signs in the first box user, bbx-0.\n"), again.stdout);
  assert.equal(mac.file("/private/var/bbbox-admin/.ssh/authorized_keys")!.split("\n").length, 3);
  assert.equal(count(mac, "sysadminctl -addUser bbbox-admin"), 1);
  assert.equal(count(mac, "sudo -u person -H env NONINTERACTIVE=1"), 1, "Homebrew is installed once");
  assert.equal(mac.calls().filter((line) => line.startsWith("curl -fsSL --retry 3 -o") && line.includes("cua-driver-rs")).length, 1, "Cua Driver is downloaded once");
  assert.equal(count(mac, "installer -pkg "), 1, "BlackHole is installed once");
  assert.equal(mac.calls().filter((line) => line.startsWith("curl -fsSL --retry 3 -o") && line.endsWith("/googlechrome.dmg")).length, 2, "Chrome is downloaded each time, and kept when as new");
  assert.equal(count(mac, "ditto "), 1, "and copied in once");
  assert.ok(existsSync(join(mac.root, "Applications/Google Chrome.app/Contents/Info.plist")));
  // Its policies where macOS keeps them without device management, and box users' profiles past its first run.
  assert.ok(mac.calls().some((line) => /^defaults write \S*\/Library\/Preferences\/com\.google\.Chrome DefaultBrowserSettingEnabled -bool false$/.test(line)), "the default-browser prompt off");
  assert.equal(existsSync(join(mac.root, "Library/Managed Preferences/com.google.Chrome.plist")), false, "nothing where macOS empties it at boot");
  assert.equal(mac.file("/usr/local/share/bb-box/home/Library/Application Support/Google/Chrome/First Run"), "");
  assert.equal(mac.file("/usr/local/share/bb-box/home/Library/Application Support/Google/Chrome/Local State"), '{"browser":{"last_whats_new_version":9999}}\n');
  assert.match(mac.file("/usr/local/libexec/bb-box/chrome-policies.mjs")!, /chrome:\/\/policy/, "the reader the image's check runs");
  for (const file of ["/claude", "codex-package-aarch64-apple-darwin.tar.gz", `pi-coding-agent-${PI}.tgz`]) {
    assert.equal(mac.calls().filter((line) => line.startsWith("curl -fsSL --retry 3 -o") && line.endsWith(file)).length, 1, `${file} is downloaded once`);
  }
  for (const call of ["xcodebuild -license accept", "xcodebuild -runFirstLaunch", "DevToolsSecurity -enable"]) assert.equal(count(mac, call), 1, call);
  assert.equal(count(mac, "xcodebuild -downloadPlatform iOS"), 0, "the iOS runtime is there");
  assert.equal(mac.file("/var/db/bb-box/xcode"), "xcode=26.0\nruntimes=iOS 26.0,watchOS 26.0\n", "what the pool's offers follow");
  assert.equal(count(mac, "sudo -u person open x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"), 1);
  assert.equal(mac.file("/var/db/bb-box/generation"), "0\n");
  assert.equal(existsSync(join(mac.root, "usr/local/share/bb-box/home/Library/Group Containers")), false, "the hand-placed approval is gone");
  assert.equal(
    spawnSync("sqlite3", [tcc, "select client_type || '|' || auth_value || '|' || cast(csreq as text) from access where service = 'kTCCServiceScreenCapture' and client = '/usr/libexec/sshd-keygen-wrapper';"], { encoding: "utf8" }).stdout.trim(),
    '1|2|identifier "com.apple.sshd-keygen-wrapper" and anchor apple',
  );
  // With the whole setup folder, but no slimming list for this Mac's iOS runtime.
  const ios = join(mac.root, "..", "tart", "ios");
  mkdirSync(join(ios, "slim"), { recursive: true });
  for (const file of ["device-host.sh", "device-host-ports.pl", "slot-clipboard.sh", "devices.tsv", "pins", "idb-companion-LICENSE"]) writeFileSync(join(ios, file), readFileSync(fileURLToPath(new URL(`../setup/tart/ios/${file}`, import.meta.url))));
  const idb = tempDir("idb");
  writeFileSync(join(idb, "idb_companion"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(spawnSync("tar", ["-czf", join(mac.state, "flags", "idb-companion.macos-arm64.tar.gz"), "-C", idb, "idb_companion"]).status, 0);
  const unlisted = mac.setup(["--key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPoolKeyForTests bb-box", "--name", "studio"]);
  assert.equal(unlisted.status, 0, unlisted.stderr);
  assert.match(unlisted.stderr, /mac-ios\.sh: bb-box has no slimming list for iOS 26\.0 \(23A343\), so it lends no iOS slot on this Mac/);
  assert.match(unlisted.stdout, /- iOS slots are not set up, so the Mac lends no ios box: mac-ios\.sh says why above\./);
  assert.ok(unlisted.stdout.includes("\n  studio bbbox-admin@192.0.2.30 macos,macos-desktop\n"), "no ios on its line");
});

test("setup-mac.sh refuses a Mac with FileVault on or Remote Login off, no key, someone else's admin user, or a Cua Driver that is not the pinned one", () => {
  const key = ["--key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPoolKeyForTests bb-box"];
  const failed = (mac: FakeMacos, args: readonly string[] = key) => {
    const result = mac.setup(args);
    assert.equal(result.status, 1, result.stdout);
    return result.stderr;
  };

  const encrypted = setupMac();
  encrypted.flag("filevault-on");
  assert.match(failed(encrypted), /^setup-mac\.sh: FileVault is on, or fdesetup could not say\. A Mac signs box users in by itself only with FileVault off\./);
  const closed = setupMac();
  closed.flag("no-remote-login");
  assert.equal(failed(closed), "setup-mac.sh: Remote Login is off. Turn it on in System Settings, General, Sharing, then run setup-mac.sh again.\n");
  assert.equal(failed(setupMac(), []), "setup-mac.sh: Give --key the public key bb-box's doctor shows, starting ssh-ed25519.\n");
  const taken = setupMac();
  mkdirSync(join(taken.state, "users", "bbbox-admin"));
  writeFileSync(join(taken.state, "users", "bbbox-admin", "RealName"), "Someone\n");
  assert.equal(failed(taken), "setup-mac.sh: User bbbox-admin exists and setup-mac.sh did not make it. Choose a new name for bb-box's admin user with --admin.\n");
  const tampered = setupMac();
  tampered.flag("bad-sha");
  assert.equal(failed(tampered), "setup-mac.sh: Cua Driver's archive does not match its pin.\n");
  assert.equal(tampered.file("/Applications/CuaDriver.app/Contents/MacOS/cua-driver"), null);
  for (const mac of [encrypted, closed, taken]) assert.deepEqual(mac.users(), mac === taken ? ["bbbox-admin", "person"] : ["person"]);
});

test("setup-mac.sh refuses a Chrome that Gatekeeper does not accept, or that Google's team did not sign", () => {
  for (const [flag, said] of [["gatekeeper-refuses", "Gatekeeper does not accept Chrome's app as notarised"], ["", "Chrome's app is not signed by Google's team, EQHXZ8M8AV"]] as const) {
    const mac = setupMac();
    if (flag) mac.flag(flag, true);
    else {
      // The same image, signed by another team.
      const work = tempDir("chrome-other");
      mkdirSync(join(work, "Google Chrome.app", "Contents"), { recursive: true });
      writeFileSync(join(work, "Google Chrome.app", "Contents", "Info.plist"), "<plist><dict><key>CFBundleShortVersionString</key><string>155.0.8059.85</string></dict></plist>\n");
      writeFileSync(join(work, "Google Chrome.app.sig"), "identifier=com.google.Chrome\nteam=SOMEONEELS\n");
      assert.equal(spawnSync("tar", ["-cf", join(mac.state, "flags", "googlechrome.dmg"), "-C", work, "Google Chrome.app", "Google Chrome.app.sig"]).status, 0);
    }
    const result = mac.setup(["--key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPoolKeyForTests bb-box"]);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`mac-chrome.sh: ${said}`), result.stderr);
    assert.ok(result.stderr.includes("Could not install Google Chrome."), result.stderr);
    assert.equal(existsSync(join(mac.root, "Applications/Google Chrome.app")), false);
  }
});

test("setup-mac.sh pins the Cua Driver that Tart's image pins", () => {
  const pins = (path: string) => {
    const text = readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
    return [/^CUA_VERSION=(.+)$/m.exec(text)?.[1], /^CUA_SHA256=(.+)$/m.exec(text)?.[1]];
  };
  assert.deepEqual(pins("../setup/ssh-pool/setup-mac.sh"), pins("../setup/tart/prepare-image.sh"));
  assert.deepEqual(pins("../setup/ssh-pool/setup-mac.sh"), [CUA_VERSION, CUA_SHA256], "and the Namespace Macs install, as src/backends/tart/backend.ts pins it");
  assert.match(pins("../setup/ssh-pool/setup-mac.sh")[1]!, /^[0-9a-f]{64}$/);
});

test("setup-mac.sh pins the agent CLIs at the versions the Linux images pin (#561)", () => {
  const script = readFileSync(fileURLToPath(new URL("../setup/ssh-pool/setup-mac.sh", import.meta.url)), "utf8");
  const pins = JSON.parse(readFileSync(fileURLToPath(new URL("../setup/proxmox-lxc/template/pins.json", import.meta.url)), "utf8")) as { tools: { name: string; arch: string; version: string }[] };
  for (const [variable, name] of [["CLAUDE", "claude-code"], ["CODEX", "codex"], ["PI", "pi"]] as const) {
    const pinned = pins.tools.find((tool) => tool.name === name && tool.arch === "arm64")?.version;
    assert.ok(pinned, name);
    assert.equal(new RegExp(`^${variable}_VERSION=(\\S+)$`, "m").exec(script)?.[1], pinned, name);
    assert.match(script, new RegExp(`^${variable}_SHA256=[0-9a-f]{64}$`, "m"), `${name} has a SHA-256`);
  }
});

test("the doctor's status names the people whose homes box users can enter, as macOS makes a home readable to staff", () => {
  const mac = readyMac();
  writeFileSync(join(mac.state, "users", "person", "UserShell"), "/bin/zsh\n");
  const home = join(mac.data, "Users", "person");
  mkdirSync(home, { recursive: true });
  chmodSync(home, 0o750);
  assert.equal(fields(mac.helper(["status", "xcode"]).stdout).get("openhomes"), "person");
  assert.equal(fields(mac.helper(["status"]).stdout).get("openhomes"), undefined, "not in an ordinary status");
  chmodSync(home, 0o700);
  assert.equal(fields(mac.helper(["status", "xcode"]).stdout).get("openhomes"), "", "closed to others");
  // A hidden user, as BB Box's admin, is not a person's, though macOS names the flag dsAttrTypeNative:IsHidden.
  for (const [name, value] of Object.entries({ UniqueID: "502", UserShell: "/bin/zsh", IsHidden: "1", NFSHomeDirectory: "/private/var/hidden" })) {
    mkdirSync(join(mac.state, "users", "hidden"), { recursive: true });
    writeFileSync(join(mac.state, "users", "hidden", name), `${value}\n`);
  }
  mkdirSync(join(mac.data, "private/var/hidden"), { recursive: true });
  chmodSync(join(mac.data, "private/var/hidden"), 0o755);
  assert.equal(fields(mac.helper(["status", "xcode"]).stdout).get("openhomes"), "");
  // A user with no login shell, as macOS's service accounts, is not a person's.
  chmodSync(home, 0o755);
  writeFileSync(join(mac.state, "users", "person", "UserShell"), "/usr/bin/false\n");
  assert.equal(fields(mac.helper(["status", "xcode"]).stdout).get("openhomes"), "");
});

/** macOS 27's TCC access table, as a Mac with SIP off showed it (058). */
const TCC_SCHEMA = `CREATE TABLE access (service TEXT NOT NULL, client TEXT NOT NULL, client_type INTEGER NOT NULL, auth_value INTEGER NOT NULL, auth_reason INTEGER NOT NULL, auth_version INTEGER NOT NULL, csreq BLOB, policy_id INTEGER, indirect_object_identifier_type INTEGER, indirect_object_identifier TEXT NOT NULL DEFAULT 'UNUSED', indirect_object_code_identity BLOB, flags INTEGER, last_modified INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)), pid INTEGER, pid_version INTEGER, boot_uuid TEXT NOT NULL DEFAULT 'UNUSED', last_reminded INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)), one_time_reprompt_eligible INTEGER, reminder_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (service, client, client_type, indirect_object_identifier));`;
const MACOS_26_TCC_SCHEMA = `CREATE TABLE access (service TEXT NOT NULL, client TEXT NOT NULL, client_type INTEGER NOT NULL, auth_value INTEGER NOT NULL, auth_reason INTEGER NOT NULL, auth_version INTEGER NOT NULL, csreq BLOB, policy_id INTEGER, indirect_object_identifier_type INTEGER, indirect_object_identifier TEXT NOT NULL DEFAULT 'UNUSED', indirect_object_code_identity BLOB, flags INTEGER, last_modified INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)), pid INTEGER, pid_version INTEGER, boot_uuid TEXT NOT NULL DEFAULT 'UNUSED', last_reminded INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)), PRIMARY KEY (service, client, client_type, indirect_object_identifier));`;
const NEWER_TCC_SCHEMA = TCC_SCHEMA.replace("reminder_count INTEGER NOT NULL DEFAULT 0,", "reminder_count INTEGER NOT NULL DEFAULT 0, granted_by TEXT,");
const sqlite = (db: string, sql: string) => {
  const run = spawnSync("sqlite3", [db, sql], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
};

test("with SIP off, the helper grants the box user's programs their permissions, by bundle ID or path with their requirement, and the reset removes every row added since the claim (058)", { skip: spawnSync("sqlite3", ["-version"]).status !== 0 && "needs sqlite3" }, () => {
  const mac = readyMac();
  mac.flag("sip-off");
  // The system database, with Cua's grant from before the box, and the box user's, which macOS 27 keeps outside the home.
  const system = join(mac.root, TCC);
  rmSync(system, { force: true });
  sqlite(system, `${TCC_SCHEMA} INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'com.trycua.driver', 0, 2, 4, 1);`);
  const container = join(mac.data, "private/var/containers/Data/ProtectedSystem/U1/Data/Library/Application Support/com.apple.TCC");
  mkdirSync(container, { recursive: true });
  const user = join(container, "TCC.db");
  sqlite(user, TCC_SCHEMA);
  mac.add("processes", "500 70000 tccd 1");
  mkdirSync(join(mac.state, "openfiles"), { recursive: true });
  writeFileSync(join(mac.state, "openfiles", "500"), `${user}\n`);
  assert.equal(fields(mac.helper(["status"]).stdout).get("sip"), "0", "status says SIP is off");
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);

  // An app the agent built, signed by the box's identity, and a program cargo built, signed only ad hoc.
  const home = join(mac.data, "Users/bbx-0");
  const app = join(home, "Applications/Probe.app");
  mkdirSync(join(app, "Contents"), { recursive: true });
  writeFileSync(join(app, "Contents/Info.plist"), "<plist><dict><key>CFBundleIdentifier</key><string>dev.example.probe</string></dict></plist>\n");
  writeFileSync(`${app}.sig`, 'identifier=dev.example.probe\nrequirement=identifier "dev.example.probe" and certificate leaf = H"ab"\n');
  const tool = join(home, "project/target/release/tool");
  mkdirSync(join(home, "project/target/release"), { recursive: true });
  writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(`${tool}.sig`, 'identifier=tool\nrequirement=cdhash H"12"\n');
  const grant = (program: string, permissions: string[], box = "box_a") =>
    mac.helper(["grant"], `install=inst_a\nbox=${box}\nprogram=${program}\n${permissions.map((permission) => `permission=${permission}\n`).join("")}`);

  const granted = grant("/Users/bbx-0/Applications/Probe.app", ["accessibility", "screen-recording", "microphone", "system-audio", "telepathy"]);
  assert.equal(granted.status, 0, granted.stderr);
  assert.deepEqual(granted.stdout.split("\n").filter(Boolean), [
    "granted=accessibility",
    "granted=screen-recording",
    "granted=microphone",
    "granted=system-audio",
    "refused=telepathy bb-box grants accessibility, screen-recording, input-monitoring, microphone, camera, system-audio and automation.",
    "client=dev.example.probe",
  ]);
  assert.equal(
    sqlite(system, "select service || '|' || client_type || '|' || auth_value || '|' || cast(csreq as text) from access where client = 'dev.example.probe' order by service;"),
    'kTCCServiceAccessibility|0|2|identifier "dev.example.probe" and certificate leaf = H"ab"\nkTCCServiceScreenCapture|0|2|identifier "dev.example.probe" and certificate leaf = H"ab"',
    "an app by bundle ID, with its requirement",
  );
  assert.equal(
    sqlite(user, "select service || '|' || auth_value from access where client = 'dev.example.probe' order by service;"),
    "kTCCServiceAudioCapture|2\nkTCCServiceMicrophone|2",
    "the microphone and the system's audio in the box user's database",
  );
  // A program signed only ad hoc, by its path alone, which a rebuild keeps.
  assert.equal(grant("/Users/bbx-0/project/target/release/tool", ["accessibility"]).stdout.split("\n")[0], "granted=accessibility");
  assert.equal(sqlite(system, "select client_type || '|' || ifnull(csreq, 'none') from access where client = '/Users/bbx-0/project/target/release/tool';"), "1|none");
  // What box_status lists, only to the box that holds the Mac.
  assert.deepEqual(mac.helper(["granted", "0"], RELEASE()).stdout.split("\n").filter(Boolean), [
    "sip=0",
    "tcc=1",
    "macos=26.0",
    "signing=1",
    "grant=accessibility\tdev.example.probe\tUNUSED",
    "grant=screen-recording\tdev.example.probe\tUNUSED",
    "grant=microphone\tdev.example.probe\tUNUSED",
    "grant=system-audio\tdev.example.probe\tUNUSED",
    "grant=accessibility\t/Users/bbx-0/project/target/release/tool\tUNUSED",
  ]);
  assert.equal(mac.helper(["granted", "0"], RELEASE("box_b")).status, EXIT.notOurs);
  // A denied row macOS wrote while the box had the Mac.
  sqlite(system, "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.asked', 0, 0, 4, 1);");

  // Refusals: Apple's, a shell, outside the box user's folders, another box, and SIP on.
  writeFileSync(`${tool}.sig`, 'identifier=com.apple.tool\nrequirement=identifier "com.apple.tool"\n');
  assert.match(grant("/Users/bbx-0/project/target/release/tool", ["accessibility"]).stderr, /is Apple's\. bb-box grants nothing to Apple's programs\./);
  writeFileSync(join(home, "zsh"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(home, "zsh.sig"), 'identifier=zsh\nrequirement=cdhash H"34"\n');
  assert.match(grant("/Users/bbx-0/zsh", ["accessibility"]).stderr, /runs any script/);
  assert.equal(grant("/usr/local/bin/cua-driver", ["accessibility"]).status, 8);
  assert.equal(grant("/Users/bbx-0/Applications/Probe.app", ["accessibility"], "box_b").status, EXIT.notOurs);
  mac.flag("sip-off", false);
  const protectedMac = grant("/Users/bbx-0/Applications/Probe.app", ["accessibility"]);
  assert.equal(protectedMac.status, 7);
  assert.match(protectedMac.stderr, /^System Integrity Protection is on/);
  mac.flag("sip-off");

  // What a user reset while SIP was on left: its container and its temporary folder, and a person's, which stays.
  const protectedSystem = join(mac.data, "private/var/containers/Data/ProtectedSystem");
  for (const [dir, uid] of [["U5", 70005], ["U501", 501]] as const) {
    mkdirSync(join(protectedSystem, dir, "Data"), { recursive: true });
    mac.own(`/private/var/containers/Data/ProtectedSystem/${dir}`, uid);
  }
  mkdirSync(join(mac.data, "private/var/folders/zz/old70005/T"), { recursive: true });
  mac.own("/private/var/folders/zz/old70005", 70005);

  // The reset removes every row added since the claim, the helper's and macOS's, and leaves Cua's.
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  assert.equal(sqlite(system, "select client from access order by client;"), "com.trycua.driver");
  assert.deepEqual([existsSync(join(protectedSystem, "U5")), existsSync(join(protectedSystem, "U501"))], [false, true], "an old box user's container goes, a person's stays");
  assert.equal(existsSync(join(mac.data, "private/var/folders/zz/old70005")), false);
});

test("with SIP off, each box user's commands get the microphone and the camera in its own TCC database, which the reset keeps (058)", { skip: spawnSync("sqlite3", ["-version"]).status !== 0 && "needs sqlite3" }, () => {
  const mac = readyMac();
  const container = join(mac.data, "private/var/containers/Data/ProtectedSystem/U1/Data/Library/Application Support/com.apple.TCC");
  mkdirSync(container, { recursive: true });
  const user = join(container, "TCC.db");
  sqlite(user, TCC_SCHEMA);
  mac.add("processes", "500 70000 tccd 1");
  mkdirSync(join(mac.state, "openfiles"), { recursive: true });
  writeFileSync(join(mac.state, "openfiles", "500"), `${user}\n`);
  mkdirSync(join(mac.root, "usr/libexec"), { recursive: true });
  writeFileSync(join(mac.root, "usr/libexec/sshd-keygen-wrapper.sig"), 'identifier=com.apple.sshd-keygen-wrapper\nrequirement=identifier "com.apple.sshd-keygen-wrapper" and anchor apple\n');
  const rows = "select service || '|' || client || '|' || client_type || '|' || auth_value || '|' || cast(csreq as text) from access order by service;";

  mac.flag("sip-off");
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  const granted = [
    'kTCCServiceCamera|/usr/libexec/sshd-keygen-wrapper|1|2|identifier "com.apple.sshd-keygen-wrapper" and anchor apple',
    'kTCCServiceMicrophone|/usr/libexec/sshd-keygen-wrapper|1|2|identifier "com.apple.sshd-keygen-wrapper" and anchor apple',
  ].join("\n");
  assert.equal(sqlite(user, rows), granted);
  // They are the box user's from before the claim, so the reset keeps them.
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  assert.equal(sqlite(user, rows), granted);
});

test("in a Mac VM that is itself the box, as Tart's are, the helper makes the user's identity and default grants at the start, and grants with no owner marker (058)", { skip: spawnSync("sqlite3", ["-version"]).status !== 0 && "needs sqlite3" }, () => {
  // A VM's user, here bbx-0 as init makes it; no box claims the Mac.
  const mac = readyMac();
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  rmSync(system, { force: true });
  sqlite(system, TCC_SCHEMA);
  const container = join(mac.data, "private/var/containers/Data/ProtectedSystem/U1/Data/Library/Application Support/com.apple.TCC");
  mkdirSync(container, { recursive: true });
  const user = join(container, "TCC.db");
  sqlite(user, TCC_SCHEMA);
  mac.add("processes", "500 70000 tccd 1");
  mkdirSync(join(mac.state, "openfiles"), { recursive: true });
  writeFileSync(join(mac.state, "openfiles", "500"), `${user}\n`);
  mkdirSync(join(mac.root, "usr/libexec"), { recursive: true });
  writeFileSync(join(mac.root, "usr/libexec/sshd-keygen-wrapper.sig"), 'identifier=com.apple.sshd-keygen-wrapper\nrequirement=identifier "com.apple.sshd-keygen-wrapper" and anchor apple\n');

  const ready = mac.helper(["vm-ready", "bbx-0"]);
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(ready.stdout, "sip=0\ntcc=1\nmacos=26.0\nsigning=1\n");
  assert.ok(existsSync(join(mac.root, "/Users/bbx-0/Library/Keychains/bb-box-signing.keychain-db")));
  assert.equal(sqlite(user, "select service from access where client = '/usr/libexec/sshd-keygen-wrapper' order by service;"), "kTCCServiceCamera\nkTCCServiceMicrophone");
  // A desktop command's screencapture raises no notice: the approvals cover SSH and Tart's launcher too.
  const approvals = mac.file("/Users/bbx-0/Library/Group Containers/group.com.apple.replayd/ScreenCaptureApprovals.plist")!;
  assert.ok(approvals.includes("<key>/usr/libexec/sshd-keygen-wrapper</key>") && approvals.includes("<key>file:///usr/local/libexec/bb-box/Launcher.app/</key>"), approvals);

  const tool = join(mac.data, "Users/bbx-0/bin/tool");
  mkdirSync(dirname(tool), { recursive: true });
  writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(`${tool}.sig`, 'identifier=tool\nrequirement=identifier "tool" and certificate leaf = H"ab"\n');
  const granted = mac.helper(["vm-grant", "bbx-0"], "program=/Users/bbx-0/bin/tool\npermission=accessibility\n");
  assert.equal(granted.status, 0, granted.stderr);
  assert.equal(granted.stdout, "granted=accessibility\nclient=/Users/bbx-0/bin/tool\n");
  assert.equal(sqlite(system, "select client from access where service = 'kTCCServiceAccessibility';"), "/Users/bbx-0/bin/tool");
  assert.deepEqual(mac.helper(["vm-granted", "bbx-0"]).stdout.split("\n").filter(Boolean), ["sip=0", "tcc=1", "macos=26.0", "signing=1", "grant=accessibility\t/Users/bbx-0/bin/tool\tUNUSED"]);
  // Refusals as on a pool Mac: outside the user's folders, or SIP on.
  assert.equal(mac.helper(["vm-grant", "bbx-0"], "program=/usr/local/bin/tool\npermission=accessibility\n").status, 8);
  mac.flag("sip-off", false);
  const on = mac.helper(["vm-grant", "bbx-0"], "program=/Users/bbx-0/bin/tool\npermission=accessibility\n");
  assert.equal(on.status, 7);
  assert.match(on.stderr, /^System Integrity Protection is on/);
  assert.equal(mac.helper(["vm-grant"]).status, 2);
});

test("each box user's desktop gets the 2x mode of its size for its session, after its sign-in and at a claim, where setup-mac.sh built bb-box-display", () => {
  const mac = readyMac();
  const display = "launchctl asuser 70000 /usr/bin/sudo -n -H -u bbx-0 -- /usr/local/bin/bb-box-display hidpi";
  // Without the tool, as before setup-mac.sh builds it, nothing runs.
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  assert.equal(count(mac, display), 0);
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  mkdirSync(join(mac.root, "usr/local/bin"), { recursive: true });
  writeFileSync(join(mac.root, "usr/local/bin/bb-box-display"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  assert.equal(count(mac, display.replaceAll("70000", "70001").replace("bbx-0", "bbx-1")), 1, "at the claim");
  assert.equal(mac.helper(["release", "1"], RELEASE("box_b")).status, 0);
  assert.equal(count(mac, display.replaceAll("70000", "70002").replace("bbx-0", "bbx-2")), 1, "after the next user's sign-in");
});

test("each box user gets a code-signing identity of its own in a keychain codesign uses with no prompt, made at the reset and unlocked at each claim (058)", () => {
  const mac = lentMac();
  const keychain = "/Users/bbx-0/Library/Keychains/bb-box-signing.keychain-db";
  assert.ok(existsSync(join(mac.root, keychain)), "made at the claim, as the first user had none");
  const calls = mac.calls().filter((line) => line.startsWith("security "));
  for (const call of [
    `security create-keychain -p  ${keychain}`,
    `security import`,
    `security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k  ${keychain}`,
    `security unlock-keychain -p  ${keychain}`,
  ]) {
    assert.ok(calls.some((line) => line.startsWith(call)), call);
  }
  assert.ok(readFileSync(join(mac.state, "keychains", "0"), "utf8").split("\n").includes(keychain), "on the user's search list");
  assert.ok(mac.calls().some((line) => /^security import \S+\/id\.p12 -k \S+ -P \S+ -A$/.test(line)), "imported for all apps");

  // The next user's is made at the reset, once it is signed in, so its claim only unlocks it.
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  assert.ok(existsSync(join(mac.root, "/Users/bbx-1/Library/Keychains/bb-box-signing.keychain-db")));
  const before = mac.calls().length;
  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  const claim = mac.calls().slice(before).filter((line) => line.startsWith("security "));
  assert.ok(claim.some((line) => line.startsWith("security unlock-keychain")) && !claim.some((line) => line.startsWith("security create-keychain")), claim.join("; "));
  const signing = (generation: string, box: string) => fields(mac.helper(["granted", generation], RELEASE(box)).stdout).get("signing");
  assert.equal(signing("1", "box_b"), "1", "box_status can say the box has its identity");
  // The work folder is in /tmp, which the box user can enter, not in root's own temporary folder.
  assert.ok(mac.calls().some((line) => /^security import \/tmp\/bb-box-signing\.\w+\/id\.p12 /.test(line)), "imported from /tmp");

  // A failed attempt is reported, and leaves no keychain.
  mac.flag("no-import");
  assert.equal(mac.helper(["release", "1"], RELEASE("box_b")).status, 0);
  const next = join(mac.root, "/Users/bbx-2/Library/Keychains/bb-box-signing.keychain-db");
  assert.equal(existsSync(next), false);
  // A keychain without the identity, as an earlier attempt could leave, is made again at the claim.
  writeFileSync(next, "");
  mac.flag("no-import", false);
  assert.equal(mac.helper(["claim", "2"], CLAIM("box_c")).status, 0);
  assert.equal(readFileSync(next, "utf8"), "identity\n");
  assert.equal(signing("2", "box_c"), "1");
  mac.flag("no-import");
  assert.equal(mac.helper(["release", "2"], RELEASE("box_c")).status, 0);
  assert.equal(mac.helper(["claim", "3"], CLAIM("box_d")).status, 0);
  assert.equal(signing("3", "box_d"), "0", "box_status can say the box has no identity");
});

function probedSnapshots(mac: FakeMacos) {
  const probe = mac.helper(["snapshot", "probe"]);
  assert.equal(probe.status, 0, probe.stderr);
  const report = parseSnapshotReport(probe.stdout, "mac-1");
  assert.ok(report, probe.stdout);
  return report;
}

test("snapshot probe finds APFS clones under /Users, keeps its report for status, and says why not where it cannot clone", () => {
  const mac = readyMac();

  const apfs = probedSnapshots(mac);

  assert.deepEqual([apfs.homes, apfs.filesystem, apfs.home, apfs.hook], ["/Users", "apfs", { is: "yes", what: { way: "apfs", dataset: null } }, { is: "no", why: "no snapshot hook is installed" }]);
  assert.match(mac.helper(["status"]).stdout, /^snapshot\.home=yes$/m);
  assert.deepEqual(readdirSync(join(mac.root, "var/db/bb-box/snapshot-trials")), []);

  mac.flag("no-clonefile");
  assert.match(JSON.stringify(probedSnapshots(mac).home), /^\{"is":"no","why":"box homes are on APFS under \/Users, but a trial clone failed: cp: .*clonefile failed: Operation not supported"\}$/);
  assert.deepEqual(readdirSync(join(mac.root, "var/db/bb-box/snapshot-trials")), []);
  mac.flag("no-clonefile", false);

  rmSync(join(mac.root, TCC));
  assert.deepEqual(probedSnapshots(mac).home, { is: "no", why: "box homes are on APFS under /Users, but the helper lacks Full Disk Access, which it needs to clone the folders macOS protects in a home" });
  writeFileSync(join(mac.root, TCC), "SQLite format 3\0");

  mac.flag("homes-fs", true, "hfs");
  assert.deepEqual([probedSnapshots(mac).filesystem, probedSnapshots(mac).home], ["hfs", { is: "no", why: "" }]);
});

test("snapshot probe runs an operator's hook's describe, and says when it fails", () => {
  const mac = readyMac();
  const hook = join(mac.root, "usr/local/libexec/bb-box/snapshot-machine");
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\n[ "$1" = describe ] && printf '{"contract":1,"scope":"machine",\\n"storage":{"name":"vg0/thin","type":"lvmthin","percentFull":12}}\\n'\n`, { mode: 0o755 });

  const found = probedSnapshots(mac);

  assert.deepEqual(found.hook, { is: "yes", what: { whileRunning: null, restarts: null, storage: { name: "vg0/thin", type: "lvmthin", percentFull: 12 } } });

  writeFileSync(hook, "#!/bin/sh\necho 'lvs: volume group vg0 not found' >&2\nexit 3\n", { mode: 0o755 });
  assert.deepEqual(probedSnapshots(mac).hook, { is: "no", why: "its snapshot hook's describe failed: it exited with 3: lvs: volume group vg0 not found" });
});

test("on a Mac VM with macOS 26's TCC schema, as Namespace's Macs have, the helper grants, and on a schema it does not know it refuses with the reason (058)", { skip: spawnSync("sqlite3", ["-version"]).status !== 0 && "needs sqlite3" }, () => {
  const mac = readyMac();
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  rmSync(system, { force: true });
  sqlite(system, MACOS_26_TCC_SCHEMA);
  const user = join(mac.data, "Users/bbx-0/Library/Application Support/com.apple.TCC/TCC.db");
  mkdirSync(dirname(user), { recursive: true });
  sqlite(user, MACOS_26_TCC_SCHEMA);
  mac.add("processes", "500 70000 tccd 1");
  mkdirSync(join(mac.state, "openfiles"), { recursive: true });
  writeFileSync(join(mac.state, "openfiles", "500"), `${user}\n`);
  const app = join(mac.data, "Users/bbx-0/Applications/Probe.app");
  mkdirSync(join(app, "Contents"), { recursive: true });
  writeFileSync(join(app, "Contents/Info.plist"), "<plist><dict><key>CFBundleIdentifier</key><string>dev.example.probe</string></dict></plist>\n");
  writeFileSync(`${app}.sig`, 'identifier=dev.example.probe\nrequirement=identifier "dev.example.probe" and certificate leaf = H"ab"\n');
  const tool = join(mac.data, "Users/bbx-0/bin/micprobe");
  mkdirSync(dirname(tool), { recursive: true });
  writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(`${tool}.sig`, 'identifier=dev.example.micprobe\nrequirement=identifier "dev.example.micprobe" and certificate leaf = H"ab"\n');
  mac.flag("macos", true, "26.3.1");

  assert.deepEqual(mac.helper(["vm-ready", "bbx-0"]).stdout.split("\n").filter(Boolean).slice(0, 3), ["sip=0", "tcc=1", "macos=26.3.1"]);
  const appGrant = mac.helper(["vm-grant", "bbx-0"], "program=/Users/bbx-0/Applications/Probe.app\npermission=accessibility\npermission=screen-recording\n");
  const cliGrant = mac.helper(["vm-grant", "bbx-0"], "program=/Users/bbx-0/bin/micprobe\npermission=microphone\n");

  assert.equal(appGrant.stdout, "granted=accessibility\ngranted=screen-recording\nclient=dev.example.probe\n", appGrant.stderr);
  assert.equal(cliGrant.stdout, "granted=microphone\nclient=/Users/bbx-0/bin/micprobe\n", cliGrant.stderr);
  assert.equal(sqlite(system, "select service || '|' || client || '|' || client_type || '|' || auth_value from access order by service;"), "kTCCServiceAccessibility|dev.example.probe|0|2\nkTCCServiceScreenCapture|dev.example.probe|0|2");
  assert.equal(sqlite(user, "select service || '|' || client || '|' || client_type || '|' || auth_value from access where client = '/Users/bbx-0/bin/micprobe';"), "kTCCServiceMicrophone|/Users/bbx-0/bin/micprobe|1|2");

  rmSync(system);
  sqlite(system, NEWER_TCC_SCHEMA);
  const newer = mac.helper(["vm-grant", "bbx-0"], "program=/Users/bbx-0/Applications/Probe.app\npermission=accessibility\n");

  assert.equal(newer.status, EXIT.protected);
  assert.equal(newer.stderr, "TCC's database on this Mac has columns bb-box does not know, as a newer macOS may have, so it writes nothing there. A person grants permissions in System Settings, or a newer bb-box may know them.\n");
  assert.equal(sqlite(system, "select count(*) from access;"), "0");
  assert.deepEqual(mac.helper(["vm-granted", "bbx-0"]).stdout.split("\n").filter(Boolean).slice(0, 2), ["sip=0", "tcc=0"]);
});

test("setup-mac.sh fails if the Codex package lacks codex-code-mode-host, and removes the root-owned copies an older setup made", () => {
  const key = ["--key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPoolKeyForTests bb-box"];

  const broken = setupMac();
  const badWork = tempDir("codex-no-host");
  mkdirSync(join(badWork, "bin"), { recursive: true });
  writeFileSync(join(badWork, "bin", "codex"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(spawnSync("tar", ["-czf", join(broken.state, "flags", "codex-package-aarch64-apple-darwin.tar.gz"), "-C", badWork, "bin"]).status, 0);

  const failed = broken.setup(key);
  assert.equal(failed.status, 1);
  assert.ok(failed.stderr.includes(`codex ${CODEX} has no executable bin/codex-code-mode-host.`), failed.stderr);

  const upgraded = setupMac();
  const lib = plantRootOwnedAgentClis(upgraded);
  const releases = join(upgraded.root, "usr/local/share/bb-box/home/.codex/packages/standalone/releases");
  mkdirSync(join(releases, ".staging.4242/bin"), { recursive: true });
  mkdirSync(join(lib, "kept"));
  symlinkSync("/opt/homebrew/bin/gh", join(upgraded.root, "usr/local/bin/gh"));
  rmSync(join(upgraded.root, "usr/local/bin/pi"));
  symlinkSync("/opt/homebrew/bin/pi", join(upgraded.root, "usr/local/bin/pi"));

  const ok = upgraded.setup(key);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(readdirSync(lib), ["kept"], "only what bb-box's own agent CLIs left is removed");
  assert.deepEqual(readdirSync(releases), [`${CODEX}-aarch64-apple-darwin`], "no staging a failed setup left, to be copied into every box user's home");
  const links = readdirSync(join(upgraded.root, "usr/local/bin"));
  for (const command of ["claude", "codex"]) assert.ok(!links.includes(command), `no ${command} link left in /usr/local/bin`);
  assert.equal(readlinkSync(join(upgraded.root, "usr/local/bin/gh")), "/opt/homebrew/bin/gh");
  assert.equal(readlinkSync(join(upgraded.root, "usr/local/bin/pi")), "/opt/homebrew/bin/pi", "a pi that is not bb-box's own stays");
});

const ROOT_OWNED_AGENT_CLIS = [
  ["claude", "claude-code-2.1.283", "claude"],
  ["codex", "codex-0.157.1", "bin/codex"],
  ["pi", "pi-0.87.1", "pi"],
] as const;

function plantRootOwnedAgentClis(mac: FakeMacos): string {
  const lib = join(mac.root, "usr/local/lib/bb-box");
  mkdirSync(join(mac.root, "usr/local/bin"), { recursive: true });
  for (const [command, dir, target] of ROOT_OWNED_AGENT_CLIS) {
    mkdirSync(dirname(join(lib, dir, target)), { recursive: true });
    writeFileSync(join(lib, dir, target), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync(`/usr/local/lib/bb-box/${dir}/${target}`, join(mac.root, "usr/local/bin", command));
  }
  return lib;
}

function assertRootOwnedAgentClisKept(mac: FakeMacos, why: string): void {
  for (const [command, dir, target] of ROOT_OWNED_AGENT_CLIS) {
    assert.equal(readlinkSync(join(mac.root, "usr/local/bin", command)), `/usr/local/lib/bb-box/${dir}/${target}`, `${command}'s link stays ${why}`);
    assert.ok(existsSync(join(mac.root, "usr/local/lib/bb-box", dir, target)), `${command}'s copy stays ${why}`);
  }
}

const SETUP_KEY = ["--key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPoolKeyForTests bb-box"];
const RUN_AGAIN = "Run setup-mac.sh again once no box holds the Mac or one of its iOS slots, to remove them.";
const SPARES_NOT_READY = "the slots' helper could not give each spare slot the new copies, as it says above. Run setup-mac.sh again once its spare slots are ready, to remove them.";
const KEPT = "- The old copies of Claude Code, Codex and Pi in /usr/local/lib/bb-box stay, as";

interface SlotsAnswer {
  readonly held?: number | string;
  readonly ready?: number;
  readonly making?: number;
  readonly releasing?: number;
  readonly waiting?: number;
  readonly summaryExit?: number;
  readonly silent?: boolean;
  readonly refreshExit?: number;
}

function withSlots(mac: FakeMacos, answer: SlotsAnswer): string {
  const { held = 0, ready = 0, making = 0, releasing = 0, waiting = 0, summaryExit = 0, silent = false, refreshExit = 0 } = answer;
  const said = join(mac.state, "device-host-calls");
  const counts = silent ? "" : `printf 'helper=8\\nkept=1\\nheld=${held}\\nready=${ready}\\nmaking=${making}\\nreleasing=${releasing}\\nresetting=0\\nwaiting=${waiting}\\n'`;
  mkdirSync(join(mac.root, "usr/local/libexec/bb-box"), { recursive: true });
  writeFileSync(
    join(mac.root, "usr/local/libexec/bb-box/device-host"),
    `echo "$1" >>'${said}'\ncase $1 in\n  summary) ${counts || ":"}; exit ${summaryExit} ;;\n  refresh-homes) exit ${refreshExit} ;;\nesac\n`,
  );
  mkdirSync(join(mac.root, "var/db/bb-box/host"), { recursive: true });
  writeFileSync(join(mac.root, "var/db/bb-box/host/kept"), "");
  mkdirSync(join(mac.root, "usr/local/share/bb-box/slot-home"), { recursive: true });
  return said;
}

function assertRootOwnedAgentClisRemoved(mac: FakeMacos, why: string): void {
  assert.deepEqual(readdirSync(join(mac.root, "usr/local/lib/bb-box")), [], `the old copies go ${why}`);
  const links = readdirSync(join(mac.root, "usr/local/bin"));
  for (const command of ["claude", "codex", "pi"]) assert.ok(!links.includes(command), `no ${command} link left ${why}`);
}

test("setup-mac.sh removes the root-owned agent CLIs once its spare iOS slots have the new ones, and keeps them while a box holds or waits for the Mac or a slot, saying which", () => {
  const spares = setupMac();
  const calls = withSlots(spares, { ready: 1, making: 1 });
  plantRootOwnedAgentClis(spares);
  const removed = spares.setup(SETUP_KEY);
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(readFileSync(calls, "utf8").split("\n").filter(Boolean), ["refresh-homes", "summary"], "the spares get the new copies before the slots are counted");
  assertRootOwnedAgentClisRemoved(spares, "with only spare slots, ready or being made, which refresh-homes gave the new ones");
  assert.ok(!removed.stdout.includes("/usr/local/lib/bb-box"), removed.stdout);

  const lent = setupMac();
  assert.equal(lent.setup(SETUP_KEY).status, 0);
  assert.equal(lent.helper(["claim", "0"], CLAIM()).status, 0);
  plantRootOwnedAgentClis(lent);
  const whileLent = lent.setup(SETUP_KEY);
  assert.equal(whileLent.status, 0, whileLent.stderr);
  assertRootOwnedAgentClisKept(lent, "while the box's user, made before this setup, runs it");
  assert.ok(whileLent.stdout.includes(`${KEPT} a box holds this Mac, and its user may run them. ${RUN_AGAIN}`), whileLent.stdout);

  for (const [answer, why] of [
    [{ held: 1, ready: 1 }, `a box holds one of the Mac's iOS slots, and its user may run them. ${RUN_AGAIN}`],
    [{ releasing: 1 }, `a box holds one of the Mac's iOS slots, and its user may run them. ${RUN_AGAIN}`],
    [{ waiting: 1, making: 1 }, `a box waits for one of the Mac's iOS slots. ${RUN_AGAIN}`],
    [{ summaryExit: 1, silent: true }, `the slots' helper could not say whether a box holds one of the Mac's iOS slots. ${RUN_AGAIN}`],
    [{ summaryExit: 1 }, `the slots' helper could not say whether a box holds one of the Mac's iOS slots. ${RUN_AGAIN}`],
    [{ held: "x" }, `the slots' helper could not say whether a box holds one of the Mac's iOS slots. ${RUN_AGAIN}`],
    [{ ready: 1, refreshExit: 1 }, SPARES_NOT_READY],
    [
      { ready: 1, refreshExit: 2 },
      "the slots' helper is older than this setup and cannot give its spare slots the new copies. Copy the whole setup folder to the Mac, check that Xcode is in /Applications, then run setup-mac.sh again to update the helper and remove them.",
    ],
  ] as const) {
    const mac = setupMac();
    withSlots(mac, answer);
    plantRootOwnedAgentClis(mac);
    const result = mac.setup(SETUP_KEY);
    assert.equal(result.status, 0, result.stderr);
    assertRootOwnedAgentClisKept(mac, JSON.stringify(answer));
    assert.ok(result.stdout.includes(`${KEPT} ${why}`), `${JSON.stringify(answer)}: ${result.stdout}`);
  }

  const resetting = setupMac();
  assert.equal(resetting.setup(SETUP_KEY).status, 0);
  writeFileSync(join(resetting.root, "var/db/bb-box/resetting"), "generation=0\n");
  plantRootOwnedAgentClis(resetting);
  const whileResetting = resetting.setup(SETUP_KEY);
  assert.equal(whileResetting.status, 0, whileResetting.stderr);
  assertRootOwnedAgentClisKept(resetting, "while the Mac resets");
  assert.ok(whileResetting.stdout.includes(`${KEPT} the Mac is still resetting after the box it was lent to. ${RUN_AGAIN}`), whileResetting.stdout);

  const userNotMade = setupMac();
  assert.equal(userNotMade.setup(SETUP_KEY).status, 0);
  rmSync(join(userNotMade.root, "var/db/bb-box/passwords/bbx-0"));
  userNotMade.flag("sysadminctl-fails");
  plantRootOwnedAgentClis(userNotMade);
  const failed = userNotMade.setup(SETUP_KEY);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /The helper could not make the first box user\./);
  assertRootOwnedAgentClisKept(userNotMade, "for the box user the next setup makes");
});

test("setup-mac.sh gives the iOS slots' home the template's agent CLIs and .zshenv whenever it has one, even on a run that does not set up iOS slots (113)", () => {
  const mac = setupMac();
  withSlots(mac, {});
  const slotHome = join(mac.root, "usr/local/share/bb-box/slot-home");
  mkdirSync(join(slotHome, ".local/share/claude/versions"), { recursive: true });
  writeFileSync(join(slotHome, ".local/share/claude/versions/2.1.200"), "");
  writeFileSync(join(slotHome, ".zshenv"), 'PATH="/usr/local/bin:$PATH"\n');
  const result = mac.setup(SETUP_KEY);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(join(mac.root, "Applications/Xcode.app")), "no Xcode, so mac-ios.sh does not run");
  assert.equal(readlinkSync(join(slotHome, ".local/bin/claude")), `../share/claude/versions/${CLAUDE}`, "a slot's user has the box users' own Claude Code, as /usr/local/bin has none");
  assert.deepEqual(readdirSync(join(slotHome, ".local/share/claude/versions")), [`${CLAUDE}`], "and only the template's versions");
  assert.equal(readlinkSync(join(slotHome, ".codex/packages/standalone/current")), `releases/${CODEX}-aarch64-apple-darwin`, "and its Codex");
  assert.ok(existsSync(join(slotHome, ".npm-global/bin/pi")), "and its Pi, in npm's own folder (125)");
  assert.equal(mac.file("/usr/local/share/bb-box/slot-home/.zshenv"), readFileSync(fileURLToPath(new URL("../setup/ssh-pool/mac-home/.zshenv", import.meta.url)), "utf8"), "and the PATH that finds them");
});

test("setup-mac.sh removes a pinned download's folder when the download fails, does not match its pin, or npm cannot install it", () => {
  for (const [flag, content, file, said] of [
    ["curl-fails-for", "claude", "claude", `Could not download claude-code ${CLAUDE}.`],
    ["bad-sha-of", "claude\n", "claude", "claude-code's download does not match its pin."],
    ["npm-fails", "", `pi-coding-agent-${PI}.tgz`, `npm could not install pi ${PI} in the box users' home template.`],
  ] as const) {
    const mac = setupMac();
    mac.flag(flag, true, content);
    const result = mac.setup(SETUP_KEY);
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.endsWith(`setup-mac.sh: ${said}\n`), result.stderr);
    const temp = join(mac.root, "../tmp");
    assert.deepEqual(readdirSync(temp, { recursive: true }).filter((path) => String(path).endsWith(file)), [], `${flag}: no download left behind`);
  }
});

test("setup-mac.sh keeps the root-owned agent CLIs while the real slots' helper is still making a spare's user, and removes them once that spare is ready (113)", () => {
  const host = setupMac(fakeDeviceHost());
  assert.equal(host.run(["init"], "kept=yes\nahead=0\n").status, 0);
  assert.equal(host.run(["open"], "install=inst_a\nmost=12\nahead=0\nresetting-most=4\ndisk-reserve-gib=40\n").status, 0);
  inHelper(host, 'lock_host 60; echo 7 | put "$HOST/generation"; new_slot 7 0 "" host ""');
  mkdirSync(join(host.root, "Users/bbd-7"));
  plantRootOwnedAgentClis(host);

  const whileMaking = host.setup(SETUP_KEY);
  assert.equal(whileMaking.status, 0, whileMaking.stderr);
  assert.ok(whileMaking.stderr.includes("Slot 7's user is still being made, so its home may have the old agent CLIs.\n"), whileMaking.stderr);
  assertRootOwnedAgentClisKept(host, "while a spare's user, which may have copied the old slots' home, is being made");
  assert.ok(whileMaking.stdout.includes(`${KEPT} ${SPARES_NOT_READY}`), whileMaking.stdout);

  const continued = host.run(["continue", "7"]);
  assert.equal(continued.status, 0, continued.stderr);
  assert.equal(host.slot("7")?.is, "ready");
  const ready = host.setup(SETUP_KEY);
  assert.equal(ready.status, 0, ready.stderr);
  assertRootOwnedAgentClisRemoved(host, "once the spare is ready with the new copies");
  assert.equal(readlinkSync(join(host.root, "Users/bbd-7/.local/bin/claude")), `../share/claude/versions/${CLAUDE}`);
});

test("setup-mac.sh keeps the iOS slots' home whole while it copies the new agent CLIs, so a slot made meanwhile copies a whole set (113)", async () => {
  const mac = setupMac();
  withSlots(mac, {});
  const slotHome = join(mac.root, "usr/local/share/bb-box/slot-home");
  mkdirSync(join(slotHome, ".local/share/claude/versions"), { recursive: true });
  writeFileSync(join(slotHome, ".local/share/claude/versions/2.1.200"), "");
  writeFileSync(join(slotHome, ".zshenv"), "old\n");
  mac.flag("clone-waits-for", true, "/usr/local/share/bb-box/home/.local");

  const setup = mac.startSetup(SETUP_KEY);
  let said = "";
  setup.stdout!.on("data", (chunk) => (said += chunk));
  setup.stderr!.on("data", (chunk) => (said += chunk));
  const exited = new Promise<number | null>((resolve) => setup.once("exit", resolve));
  let done = false;
  void exited.then(() => (done = true));
  for (let i = 0; i < 600 && !done && !existsSync(join(mac.state, "cloning")); i++) await pause(100);
  assert.ok(existsSync(join(mac.state, "cloning")), said);
  assert.deepEqual(readdirSync(join(slotHome, ".local/share/claude/versions")), ["2.1.200"], "the old set stays whole while the new one is copied");
  assert.equal(readFileSync(join(slotHome, ".zshenv"), "utf8"), "old\n");
  writeFileSync(join(mac.state, "clone-go"), "");

  assert.equal(await exited, 0, said);
  assert.deepEqual(readdirSync(join(slotHome, ".local/share/claude/versions")), [`${CLAUDE}`]);
  assert.equal(readlinkSync(join(slotHome, ".local/bin/claude")), `../share/claude/versions/${CLAUDE}`);
  assert.ok(!readdirSync(join(mac.root, "usr/local/share/bb-box")).some((name) => name.startsWith(".slot-home")), "nothing staged is left");
});

function templateWithClaude(mac: FakeMacos): void {
  const template = join(mac.root, "usr/local/share/bb-box/home");
  mkdirSync(join(template, ".local/share/claude/versions"), { recursive: true });
  writeFileSync(join(template, ".local/share/claude/versions/2.1.283"), "#!/bin/sh\n", { mode: 0o755 });
}

test("init refuses to give the waiting box user the template's agent CLIs through a home, .zshenv or folder on the way that is a link, so setup-mac.sh keeps the old copies (113)", () => {
  const plant = {
    home: (waiting: string, outside: string) => {
      renameSync(waiting, outside);
      symlinkSync(outside, waiting);
    },
    ".zshenv": (waiting: string, outside: string) => {
      writeFileSync(outside, "theirs\n");
      rmSync(join(waiting, ".zshenv"), { force: true });
      symlinkSync(outside, join(waiting, ".zshenv"));
    },
    ".local/share": (waiting: string, outside: string) => {
      mkdirSync(outside);
      mkdirSync(join(waiting, ".local"), { recursive: true });
      rmSync(join(waiting, ".local/share"), { recursive: true, force: true });
      symlinkSync(outside, join(waiting, ".local/share"));
    },
  };
  for (const [what, link] of Object.entries(plant)) {
    const mac = readyMac();
    templateWithClaude(mac);
    const outside = join(mac.root, "../outside");
    link(join(mac.root, "Users/bbx-0"), outside);
    const seen = () => (statSync(outside).isDirectory() ? readdirSync(outside, { recursive: true }).map(String).sort() : readFileSync(outside, "utf8"));
    const before = seen();
    const init = mac.helper(["init"]);
    assert.equal(init.status, 1, `${what}: ${init.stdout}`);
    assert.match(init.stderr, /Could not give box user bbx-0 the agent CLIs in the home template\./, what);
    assert.deepEqual(seen(), before, `${what}: nothing is written through the link`);
  }
});

test("a new box user's home is cloned from the template where APFS can, and copied where it cannot (113)", () => {
  const cloned = fakeMacos();
  assert.equal(cloned.helper(["init"]).status, 0);
  const template = `${cloned.root}/usr/local/share/bb-box/home/.`;
  assert.equal(count(cloned, `cp -Rc ${template} ${cloned.root}/Users/bbx-0/`), 1, "about 700 MB of agent CLIs per user, cloned");

  const copied = fakeMacos();
  copied.flag("no-clonefile");
  const init = copied.helper(["init"]);
  assert.equal(init.status, 0, init.stderr);
  assert.equal(copied.file("/Users/bbx-0/.zshenv"), copied.file("/usr/local/share/bb-box/home/.zshenv"), "a plain copy where APFS cannot clone");
});

test("the Mac helper and the slots' helper replace the agent CLIs in a home with the same code (113)", () => {
  const shared = (script: string) => {
    const text = readFileSync(fileURLToPath(new URL(script, import.meta.url)), "utf8");
    return [/^AGENT_CLI_PARTS=.*$/m, /^linked_within\(\) \{\n[\s\S]*?\n\}$/m, /^replace_agent_clis\(\) \{\n[\s\S]*?\n\}$/m].map((pattern) => {
      const found = pattern.exec(text)?.[0];
      assert.ok(found, `${script} has ${pattern.source}`);
      return found;
    });
  };
  assert.deepEqual(shared("../setup/ssh-pool/machine-mac.sh"), shared("../setup/tart/ios/device-host.sh"));
});

const NEEDS_SQLITE = spawnSync("sqlite3", ["-version"]).status !== 0 && "needs sqlite3";
const hexOf = (text: string) => Buffer.from(text, "utf8").toString("hex").toUpperCase();
const CUA_REQ_TEXT = 'identifier "com.trycua.driver" and anchor apple generic and certificate leaf[subject.OU] = CUA1234567';
const OSASCRIPT_REQ_TEXT = 'identifier "com.apple.osascript" and anchor apple';
const SSHD_REQ_TEXT = 'identifier "com.apple.sshd-keygen-wrapper" and anchor apple';
const FOREIGN_REQ_TEXT = 'identifier "com.trycua.driver" and certificate leaf = H"deadbeef"';
const LOOSE_CUA_REQ_TEXT = 'identifier "com.trycua.driver"';
const CUA_CSREQ_HEX = hexOf(CUA_REQ_TEXT);
const ALT_CUA_CSREQ_HEX = hexOf(`ALT:${CUA_REQ_TEXT}`);
const OSASCRIPT_CSREQ_HEX = hexOf(OSASCRIPT_REQ_TEXT);
const SSHD_CSREQ_HEX = hexOf(SSHD_REQ_TEXT);
const FOREIGN_CSREQ_HEX = hexOf(FOREIGN_REQ_TEXT);
const LOOSE_CUA_CSREQ_HEX = hexOf(LOOSE_CUA_REQ_TEXT);
const INDIRECT_BLOB_HEX = "00010203000405";

function installRequiredSigs(mac: FakeMacos): void {
  mkdirSync(join(mac.root, "Applications"), { recursive: true });
  mkdirSync(join(mac.root, "usr/bin"), { recursive: true });
  mkdirSync(join(mac.root, "usr/libexec"), { recursive: true });
  writeFileSync(join(mac.root, "Applications/CuaDriver.app.sig"), `identifier=com.trycua.driver\nrequirement=${CUA_REQ_TEXT}\n`);
  writeFileSync(join(mac.root, "usr/bin/osascript.sig"), `identifier=com.apple.osascript\nrequirement=${OSASCRIPT_REQ_TEXT}\n`);
  writeFileSync(join(mac.root, "usr/libexec/sshd-keygen-wrapper.sig"), `identifier=com.apple.sshd-keygen-wrapper\nrequirement=${SSHD_REQ_TEXT}\n`);
}

function seedRequiredGrants(mac: FakeMacos, db: string, schema: string, options: { readonly includeSshRecording?: boolean; readonly extraSql?: string } = {}): void {
  installRequiredSigs(mac);
  rmSync(db, { force: true });
  const rows = [
    `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, policy_id, indirect_object_identifier_type, indirect_object_identifier, indirect_object_code_identity, flags, last_modified, pid, pid_version, boot_uuid, last_reminded) VALUES ('kTCCServiceAccessibility', 'com.trycua.driver', 0, 2, 4, 1, X'${CUA_CSREQ_HEX}', NULL, 0, 'UNUSED', X'${INDIRECT_BLOB_HEX}', 0, 1700000001, 42, 7, 'BOOT-1', 1700000002);`,
    `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, policy_id, indirect_object_identifier_type, indirect_object_identifier, indirect_object_code_identity, flags, last_modified, pid, pid_version, boot_uuid, last_reminded) VALUES ('kTCCServiceAccessibility', '/usr/bin/osascript', 1, 2, 4, 1, X'${OSASCRIPT_CSREQ_HEX}', 9, 0, 'UNUSED', NULL, 1, 1700000003, NULL, NULL, 'UNUSED', 1700000004);`,
    `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, policy_id, indirect_object_identifier_type, indirect_object_identifier, indirect_object_code_identity, flags, last_modified, pid, pid_version, boot_uuid, last_reminded) VALUES ('kTCCServiceAccessibility', '/usr/libexec/sshd-keygen-wrapper', 1, 2, 4, 1, X'${SSHD_CSREQ_HEX}', NULL, 0, 'UNUSED', NULL, 0, 1700000005, NULL, NULL, 'UNUSED', 1700000006);`,
    `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, policy_id, indirect_object_identifier_type, indirect_object_identifier, indirect_object_code_identity, flags, last_modified, pid, pid_version, boot_uuid, last_reminded) VALUES ('kTCCServiceScreenCapture', 'com.trycua.driver', 0, 2, 4, 1, X'${CUA_CSREQ_HEX}', NULL, 0, 'UNUSED', NULL, 0, 1700000007, NULL, NULL, 'UNUSED', 1700000008);`,
    ...(options.includeSshRecording === false
      ? []
      : [`INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, policy_id, indirect_object_identifier_type, indirect_object_identifier, indirect_object_code_identity, flags, last_modified, pid, pid_version, boot_uuid, last_reminded) VALUES ('kTCCServiceScreenCapture', '/usr/libexec/sshd-keygen-wrapper', 1, 2, 4, 1, X'${SSHD_CSREQ_HEX}', NULL, 0, 'UNUSED', NULL, 0, 1700000009, NULL, NULL, 'UNUSED', 1700000010);`]),
  ];
  sqlite(db, `${schema} ${rows.join(" ")} ${options.extraSql ?? ""}`);
}

function dumpAccessRows(db: string, is27: boolean): string {
  const extra = is27 ? " || '|' || typeof(one_time_reprompt_eligible) || ':' || ifnull(one_time_reprompt_eligible, '') || '|' || typeof(reminder_count) || ':' || reminder_count" : "";
  return sqlite(
    db,
    `SELECT service || '|' || client || '|' || client_type || '|' || typeof(auth_value) || ':' || auth_value || '|' || typeof(auth_reason) || ':' || auth_reason || '|' || typeof(auth_version) || ':' || auth_version || '|' || typeof(csreq) || ':' || ifnull(hex(csreq), '') || '|' || typeof(policy_id) || ':' || ifnull(policy_id, '') || '|' || typeof(indirect_object_identifier_type) || ':' || ifnull(indirect_object_identifier_type, '') || '|' || indirect_object_identifier || '|' || typeof(indirect_object_code_identity) || ':' || ifnull(hex(indirect_object_code_identity), '') || '|' || typeof(flags) || ':' || ifnull(flags, '') || '|' || last_modified || '|' || ifnull(pid, '') || '|' || ifnull(pid_version, '') || '|' || boot_uuid || '|' || last_reminded${extra} FROM access ORDER BY service, client, client_type, indirect_object_identifier;`,
  );
}

test("reset restores deleted and changed system TCC rows byte for byte, removes added rows, and leaves bookkeeping-only edits alone on macOS 26 and 27 schemas (141)", { skip: NEEDS_SQLITE }, () => {
  for (const [label, schema, is27] of [["macOS 26", MACOS_26_TCC_SCHEMA, false], ["macOS 27", TCC_SCHEMA, true]] as const) {
    const mac = readyMac();
    mac.flag("sip-off");
    const system = join(mac.root, TCC);
    seedRequiredGrants(mac, system, schema);
    if (is27) {
      sqlite(system, "UPDATE access SET one_time_reprompt_eligible = 1, reminder_count = 3 WHERE client = 'com.trycua.driver' AND service = 'kTCCServiceAccessibility';");
    }
    const baseline = dumpAccessRows(system, is27);
    assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, { state: "ok" }, label);
    assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0, label);
    assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), true, label);

    sqlite(
      system,
      [
        "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
        "UPDATE access SET auth_value = 0, csreq = X'DEADBEEF' WHERE service = 'kTCCServiceAccessibility' AND client = '/usr/bin/osascript';",
        "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.added', 0, 2, 4, 1);",
        `UPDATE access SET last_modified = 1999999999, last_reminded = 1999999998, pid = 888, pid_version = 99, boot_uuid = 'BOOT-NEW'${is27 ? ", reminder_count = 12, one_time_reprompt_eligible = 0" : ""} WHERE service = 'kTCCServiceScreenCapture' AND client = 'com.trycua.driver';`,
      ].join(" "),
    );
    assert.deepEqual(
      parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants,
      { state: "missing", missing: ["accessibility:com.trycua.driver", "accessibility:/usr/bin/osascript"] },
      label,
    );

    const rel = mac.helper(["release", "0"], RELEASE());
    assert.equal(rel.status, 0, `${label}: ${rel.stderr}`);
    assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false, label);
    assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, { state: "ok" }, label);

    const restoredCua = sqlite(
      system,
      "SELECT typeof(csreq) || ':' || hex(csreq) || '|' || typeof(indirect_object_code_identity) || ':' || hex(indirect_object_code_identity) || '|' || typeof(policy_id) || '|' || last_modified || '|' || pid || '|' || pid_version || '|' || boot_uuid || '|' || last_reminded FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
    );
    assert.equal(restoredCua, `blob:${CUA_CSREQ_HEX}|blob:${INDIRECT_BLOB_HEX}|null|1700000001|42|7|BOOT-1|1700000002`, label);
    if (is27) {
      assert.equal(
        sqlite(system, "SELECT one_time_reprompt_eligible || '|' || reminder_count FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"),
        "1|3",
        label,
      );
    }
    assert.equal(
      sqlite(system, "SELECT auth_value || '|' || hex(csreq) || '|' || policy_id FROM access WHERE service = 'kTCCServiceAccessibility' AND client = '/usr/bin/osascript';"),
      `2|${OSASCRIPT_CSREQ_HEX}|9`,
      label,
    );
    assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.added';"), "0", label);
    const bookkeepingRow = sqlite(
      system,
      `SELECT last_modified || '|' || last_reminded || '|' || pid || '|' || pid_version || '|' || boot_uuid${is27 ? " || '|' || reminder_count || '|' || one_time_reprompt_eligible" : ""} FROM access WHERE service = 'kTCCServiceScreenCapture' AND client = 'com.trycua.driver';`,
    );
    assert.equal(bookkeepingRow, `1999999999|1999999998|888|99|BOOT-NEW${is27 ? "|12|0" : ""}`, label);
    assert.equal(count(mac, "launchctl kickstart -k gui/70001/com.trycua.cua-driver"), 1, label);

    sqlite(
      system,
      `UPDATE access SET last_modified = 1700000007, last_reminded = 1700000008, pid = NULL, pid_version = NULL, boot_uuid = 'UNUSED'${is27 ? ", reminder_count = 0, one_time_reprompt_eligible = NULL" : ""} WHERE service = 'kTCCServiceScreenCapture' AND client = 'com.trycua.driver';`,
    );
    assert.equal(dumpAccessRows(system, is27), baseline, label);
  }
});

test("Cua Driver is restarted only when rows were put back, survives an interrupted sign-in, and a failed kick does not fail the reset (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = readyMac();
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);

  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  sqlite(
    system,
    "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.added', 0, 2, 4, 1); UPDATE access SET last_modified = 1888888888, reminder_count = 5 WHERE client = 'com.trycua.driver' AND service = 'kTCCServiceAccessibility';",
  );
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  assert.equal(count(mac, "launchctl kickstart -k gui/70001/com.trycua.cua-driver"), 0);

  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';");
  mac.flag("loginwindow-waits");
  const waiting = mac.helper(["release", "1"], RELEASE("box_b"));
  assert.equal(waiting.status, EXIT.restoring, waiting.stderr);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/cua-restart")), true);
  assert.equal(count(mac, "launchctl kickstart -k gui/70002/com.trycua.cua-driver"), 0);

  mac.setConsole("bbx-2");
  mac.flag("loginwindow-waits", false);
  const finished = mac.helper(["release", "1"], RELEASE("box_b"));
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(count(mac, "launchctl kickstart -k gui/70002/com.trycua.cua-driver"), 1);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/cua-restart")), false);

  assert.equal(mac.helper(["claim", "2"], CLAIM("box_c")).status, 0);
  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';");
  mac.flag("cua-kick-fails");
  const failedKick = mac.helper(["release", "2"], RELEASE("box_c"));
  assert.equal(failedKick.status, 0, failedKick.stderr);
  assert.equal(count(mac, "launchctl kickstart -k gui/70003/com.trycua.cua-driver"), 1);
});

test("a write that fails part way rolls back the TCC transaction, keeps the snapshot, and succeeds when retried (141)", { skip: NEEDS_SQLITE }, async () => {
  const mac = fakeMacos({ settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(mac.helper(["init"]).status, 0);
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);

  sqlite(
    system,
    [
      "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.added', 0, 2, 4, 1);",
      "CREATE TRIGGER fail_restore BEFORE INSERT ON access BEGIN SELECT RAISE(ABORT, 'simulated disk error'); END;",
    ].join(" "),
  );
  const failed = mac.helper(["release", "0"], RELEASE());
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not restore TCC's system database after 2 tries:.*simulated disk error/);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), true);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.added';"), "1");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");

  sqlite(system, "DROP TRIGGER fail_restore;");
  const retried = mac.helper(["release", "0"], RELEASE());
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.added';"), "0");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(count(mac, "launchctl kickstart -k gui/70001/com.trycua.cua-driver"), 1);

  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';");
  const locker = spawn("sqlite3", [system], { stdio: ["pipe", "pipe", "pipe"] });
  locker.stdin!.write("BEGIN EXCLUSIVE;\nSELECT 'locked';\n");
  await new Promise<void>((resolve, reject) => {
    let out = "";
    locker.stdout!.on("data", (chunk) => {
      out += String(chunk);
      if (out.includes("locked")) resolve();
    });
    locker.once("error", reject);
  });
  try {
    const locked = mac.helper(["release", "1"], RELEASE("box_b"));
    assert.equal(locked.status, 1);
    assert.match(locked.stderr, /Could not restore TCC's system database after 2 tries:.*database is locked/);
    assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), true);
  } finally {
    locker.stdin!.end("ROLLBACK;\n.quit\n");
    await new Promise((resolve) => locker.once("exit", resolve));
  }
  const unlocked = mac.helper(["release", "1"], RELEASE("box_b"));
  assert.equal(unlocked.status, 0, unlocked.stderr);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
});

test("a damaged baseline is flagged and not written from nothing, and a person's repair during a box is kept (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = readyMac();
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);
  sqlite(
    system,
    "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver'; UPDATE access SET auth_value = 0 WHERE service = 'kTCCServiceAccessibility' AND client = '/usr/bin/osascript';",
  );
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "missing",
    missing: ["accessibility:com.trycua.driver", "accessibility:/usr/bin/osascript"],
  });

  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "missing",
    missing: ["accessibility:com.trycua.driver", "accessibility:/usr/bin/osascript"],
  });

  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  sqlite(
    system,
    [
      `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceAccessibility', 'com.trycua.driver', 0, 2, 4, 1, X'${CUA_CSREQ_HEX}');`,
      `UPDATE access SET auth_value = 2, csreq = X'${OSASCRIPT_CSREQ_HEX}' WHERE service = 'kTCCServiceAccessibility' AND client = '/usr/bin/osascript';`,
      `UPDATE access SET csreq = X'DEADBEEF' WHERE service = 'kTCCServiceScreenCapture' AND client = 'com.trycua.driver';`,
    ].join(" "),
  );
  assert.equal(mac.helper(["release", "1"], RELEASE("box_b")).status, 0);
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, { state: "ok" });
  assert.equal(
    sqlite(system, "SELECT auth_value || '|' || hex(csreq) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"),
    `2|${CUA_CSREQ_HEX}`,
  );
  assert.equal(
    sqlite(system, "SELECT auth_value || '|' || hex(csreq) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = '/usr/bin/osascript';"),
    `2|${OSASCRIPT_CSREQ_HEX}`,
  );
  assert.equal(
    sqlite(system, "SELECT auth_value || '|' || hex(csreq) FROM access WHERE service = 'kTCCServiceScreenCapture' AND client = 'com.trycua.driver';"),
    `2|${CUA_CSREQ_HEX}`,
  );
});

test("with SIP on, nothing is written, missing grants are reported, and sshd-keygen-wrapper Screen Recording is not required (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = readyMac();
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA, { includeSshRecording: false });
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, { state: "ok" });

  mac.flag("sip-off");
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "missing",
    missing: ["screen-recording:/usr/libexec/sshd-keygen-wrapper"],
  });
  mac.flag("sip-off", false);

  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';");
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "missing",
    missing: ["accessibility:com.trycua.driver"],
  });
  assert.equal(count(mac, "launchctl kickstart -k gui/70001/com.trycua.cua-driver"), 0);
});

test("unreadable TCC database, unknown schema, and missing sqlite3 report unknown and write nothing (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = readyMac();
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  rmSync(system, { force: true });
  sqlite(system, NEWER_TCC_SCHEMA);
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, { state: "unknown", reason: "unknown-schema" });
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);

  seedRequiredGrants(mac, system, TCC_SCHEMA);
  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  rmSync(system, { force: true });
  sqlite(system, NEWER_TCC_SCHEMA);
  const bytesBefore = readFileSync(system);
  assert.equal(mac.helper(["release", "1"], RELEASE("box_b")).status, 0);
  assert.deepEqual(readFileSync(system), bytesBefore);

  rmSync(system, { force: true });
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, { state: "unknown", reason: "unreadable" });

  const noSqlite = fakeMacos({ withoutTools: ["sqlite3"] });
  assert.equal(noSqlite.helper(["init"]).status, 0);
  assert.deepEqual(parseStatus(noSqlite.helper(["status"]).stdout).mac?.requiredGrants, { state: "unknown", reason: "no-sqlite3" });
});

test("old tcc-before format removes added rows and reports missing ones, and stale snapshots from other claims are ignored and cleared (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = readyMac();
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);

  rmSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db"), { force: true });
  const keys = sqlite(system, "SELECT service || char(9) || client || char(9) || client_type || char(9) || indirect_object_identifier FROM access ORDER BY 1;");
  writeFileSync(join(mac.root, "var/db/bb-box/tcc-before"), `${keys}\n`);
  sqlite(
    system,
    "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver'; INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.oldfmt', 0, 2, 4, 1);",
  );
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.oldfmt';"), "0");
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "missing",
    missing: ["accessibility:com.trycua.driver"],
  });

  seedRequiredGrants(mac, system, TCC_SCHEMA);
  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  const snapPath = join(mac.root, "var/db/bb-box/tcc-snapshot.db");
  sqlite(snapPath, "UPDATE meta SET value = '99' WHERE key = 'generation';");
  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';");
  assert.equal(mac.helper(["release", "1"], RELEASE("box_b")).status, 0);
  assert.equal(existsSync(snapPath), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");

  seedRequiredGrants(mac, system, TCC_SCHEMA);
  writeFileSync(snapPath, "stale");
  writeFileSync(join(mac.root, "var/db/bb-box/tcc-before"), "stale\n");
  mac.flag("sip-off", false);
  assert.equal(mac.helper(["claim", "2"], CLAIM("box_c")).status, 0);
  assert.equal(existsSync(snapPath), false);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-before")), false);
});

test("required grants require a matching csreq: foreign, loose and null csreq are not healthy, planted rows are replaced or removed, and healthy repairs stay (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = readyMac();
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);

  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  sqlite(system, `UPDATE access SET auth_value = 2, csreq = X'${FOREIGN_CSREQ_HEX}' WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';`);
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "missing",
    missing: ["accessibility:com.trycua.driver"],
  });
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  assert.equal(
    sqlite(system, "SELECT auth_value || '|' || hex(csreq) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"),
    `2|${CUA_CSREQ_HEX}`,
  );
  assert.equal(count(mac, "launchctl kickstart -k gui/70001/com.trycua.cua-driver"), 1);

  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';");
  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  sqlite(
    system,
    `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceAccessibility', 'com.trycua.driver', 0, 2, 4, 1, X'${FOREIGN_CSREQ_HEX}');`,
  );
  assert.equal(mac.helper(["release", "1"], RELEASE("box_b")).status, 0);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "missing",
    missing: ["accessibility:com.trycua.driver"],
  });

  assert.equal(mac.helper(["claim", "2"], CLAIM("box_c")).status, 0);
  sqlite(
    system,
    `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceAccessibility', 'com.trycua.driver', 0, 2, 4, 1, X'${LOOSE_CUA_CSREQ_HEX}');`,
  );
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "missing",
    missing: ["accessibility:com.trycua.driver"],
  });
  assert.equal(mac.helper(["release", "2"], RELEASE("box_c")).status, 0);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");

  sqlite(
    system,
    "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceAccessibility', 'com.trycua.driver', 0, 2, 4, 1, NULL);",
  );
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "missing",
    missing: ["accessibility:com.trycua.driver"],
  });

  sqlite(
    system,
    [
      "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
      "UPDATE access SET auth_value = 0 WHERE service = 'kTCCServiceAccessibility' AND client = '/usr/bin/osascript';",
      `UPDATE access SET auth_value = 2, csreq = X'${FOREIGN_CSREQ_HEX}' WHERE service = 'kTCCServiceScreenCapture' AND client = 'com.trycua.driver';`,
    ].join(" "),
  );
  assert.equal(mac.helper(["claim", "3"], CLAIM("box_d")).status, 0);
  sqlite(
    system,
    [
      `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceAccessibility', 'com.trycua.driver', 0, 2, 4, 1, X'${ALT_CUA_CSREQ_HEX}');`,
      `UPDATE access SET auth_value = 2, csreq = X'${OSASCRIPT_CSREQ_HEX}' WHERE service = 'kTCCServiceAccessibility' AND client = '/usr/bin/osascript';`,
      `UPDATE access SET auth_value = 2, csreq = X'${CUA_CSREQ_HEX}' WHERE service = 'kTCCServiceScreenCapture' AND client = 'com.trycua.driver';`,
    ].join(" "),
  );
  assert.equal(mac.helper(["release", "3"], RELEASE("box_d")).status, 0);
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, { state: "ok" });
  assert.equal(
    sqlite(system, "SELECT auth_value || '|' || hex(csreq) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"),
    `2|${ALT_CUA_CSREQ_HEX}`,
  );
  assert.equal(
    sqlite(system, "SELECT auth_value || '|' || hex(csreq) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = '/usr/bin/osascript';"),
    `2|${OSASCRIPT_CSREQ_HEX}`,
  );
  assert.equal(
    sqlite(system, "SELECT auth_value || '|' || hex(csreq) FROM access WHERE service = 'kTCCServiceScreenCapture' AND client = 'com.trycua.driver';"),
    `2|${CUA_CSREQ_HEX}`,
  );
});

test("when an installed program's code requirement cannot be read, status reports unknown and reset still removes added rows (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = readyMac();
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);
  rmSync(join(mac.root, "Applications/CuaDriver.app.sig"));

  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "unknown",
    reason: "unreadable-requirement",
  });

  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';");
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  sqlite(
    system,
    `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceAccessibility', 'com.trycua.driver', 0, 2, 4, 1, X'${CUA_CSREQ_HEX}');`,
  );
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");
});

test("Cua Driver restart marker is persisted before COMMIT, survives a stop before snapshot removal, is cleared on failed commit, and is never written when nothing is restored (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = fakeMacos({ settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(mac.helper(["init"]).status, 0);
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);

  const realSqlite = spawnSync("which", ["sqlite3"], { encoding: "utf8" }).stdout.trim();
  const modeFile = join(mac.state, "sqlite-mode");
  const sawFile = join(mac.state, "saw-marker");
  const probeScript = join(mac.state, "probe-marker.sh");
  writeFileSync(probeScript, `if [ -f "$TCC_MARKER_FILE" ]; then echo yes > "${sawFile}"; else echo no > "${sawFile}"; fi\n`, { mode: 0o755 });
  const wrapper = join(mac.root, "../bin/sqlite3");
  writeFileSync(
    wrapper,
    `#!/bin/sh
mode=$(cat "${modeFile}" 2>/dev/null || true)
if [ -z "$mode" ] || [ -z "$TCC_MARKER_FILE" ]; then
  exec "${realSqlite}" "$@"
fi
sql_in=$(cat)
probe=".shell /bin/sh ${probeScript}"
if [ "$mode" = fail-commit ]; then
  modified=$(printf '%s\\n' "$sql_in" | awk -v p="$probe" '/^\\.read / { print p; print "ROLLBACK;"; next } { print }')
  printf '%s\\n' "$modified" | "${realSqlite}" "$@" >/dev/null
  echo "simulated commit failure" >&2
  exit 1
fi
modified=$(printf '%s\\n' "$sql_in" | awk -v p="$probe" '/^\\.read / { print p; print; next } { print }')
printf '%s\\n' "$modified" | "${realSqlite}" "$@"
rc=$?
if [ "$mode" = crash-after-commit ] && [ "$rc" -eq 0 ]; then
  rm -f "${modeFile}"
  kill -KILL "$PPID"
  exit 137
fi
exit "$rc"
`,
    { mode: 0o755 },
  );

  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  sqlite(system, "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.onlyadded', 0, 2, 4, 1);");
  writeFileSync(modeFile, "observe");
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  assert.equal(readFileSync(sawFile, "utf8").trim(), "no");
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/cua-restart")), false);
  assert.equal(count(mac, "launchctl kickstart -k gui/70001/com.trycua.cua-driver"), 0);

  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';");
  writeFileSync(modeFile, "fail-commit");
  const failed = mac.helper(["release", "1"], RELEASE("box_b"));
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not restore TCC's system database after 2 tries:.*simulated commit failure/);
  assert.equal(readFileSync(sawFile, "utf8").trim(), "yes");
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/cua-restart")), false);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), true);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");

  writeFileSync(modeFile, "crash-after-commit");
  const crashed = mac.helper(["release", "1"], RELEASE("box_b"));
  assert.notEqual(crashed.status, 0);
  assert.equal(readFileSync(sawFile, "utf8").trim(), "yes");
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), true);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/cua-restart")), true);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(count(mac, "launchctl kickstart -k gui/70002/com.trycua.cua-driver"), 0);

  const recovered = mac.helper(["release", "1"], RELEASE("box_b"));
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/cua-restart")), false);
  assert.equal(count(mac, "launchctl kickstart -k gui/70002/com.trycua.cua-driver"), 1);
});

test("a failed TCC snapshot retries, fails the claim with a clear message, and undoes the claim (141)", { skip: NEEDS_SQLITE }, async () => {
  const mac = fakeMacos({ settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(mac.helper(["init"]).status, 0);
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);

  const locker = spawn("sqlite3", [system], { stdio: ["pipe", "pipe", "pipe"] });
  locker.stdin!.write("BEGIN EXCLUSIVE;\nSELECT 'locked';\n");
  await new Promise<void>((resolve, reject) => {
    let out = "";
    locker.stdout!.on("data", (chunk) => {
      out += String(chunk);
      if (out.includes("locked")) resolve();
    });
    locker.once("error", reject);
  });
  try {
    const locked = mac.helper(["claim", "0"], CLAIM());
    assert.equal(locked.status, 1);
    assert.match(locked.stderr, /Could not snapshot TCC's system database after 2 tries:.*database is locked/);
    assert.equal(existsSync(join(mac.root, "var/db/bb-box/owner")), false);
    assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
    assert.equal(existsSync(join(mac.root, "Users/bbx-0/.ssh/authorized_keys")), false);
    assert.equal(existsSync(join(mac.root, "etc/sudoers.d/bbx-0")), false);
  } finally {
    locker.stdin!.end("ROLLBACK;\n.quit\n");
    await new Promise((resolve) => locker.once("exit", resolve));
  }

  const snapPath = join(mac.root, "var/db/bb-box/tcc-snapshot.db");
  mkdirSync(snapPath);
  const blocked = mac.helper(["claim", "0"], CLAIM());
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /Could not snapshot TCC's system database after 2 tries:/);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/owner")), false);
  rmSync(snapPath, { recursive: true, force: true });

  const ok = mac.helper(["claim", "0"], CLAIM());
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(existsSync(snapPath), true);
});

test("old-format tcc-before restore retries on sqlite3 failure, fails the reset, and keeps tcc-before (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = fakeMacos({ settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(mac.helper(["init"]).status, 0);
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);

  rmSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db"), { force: true });
  const keys = sqlite(system, "SELECT service || char(9) || client || char(9) || client_type || char(9) || indirect_object_identifier FROM access ORDER BY 1;");
  const oldBefore = join(mac.root, "var/db/bb-box/tcc-before");
  writeFileSync(oldBefore, `${keys}\n`);
  sqlite(
    system,
    [
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.oldfail', 0, 2, 4, 1);",
      "CREATE TRIGGER fail_old_delete BEFORE DELETE ON access BEGIN SELECT RAISE(ABORT, 'simulated old-format delete error'); END;",
    ].join(" "),
  );

  const failed = mac.helper(["release", "0"], RELEASE());
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not restore TCC's system database after 2 tries:.*simulated old-format delete error/);
  assert.equal(existsSync(oldBefore), true);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.oldfail';"), "1");

  sqlite(system, "DROP TRIGGER fail_old_delete;");
  const retried = mac.helper(["release", "0"], RELEASE());
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(existsSync(oldBefore), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.oldfail';"), "0");
});

test("transient TCC schema read failures are retried at claim and reset, persistent non-lock read failures write nothing, and an unknown schema is not retried (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = fakeMacos({ settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(mac.helper(["init"]).status, 0);
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);

  const realSqlite = spawnSync("which", ["sqlite3"], { encoding: "utf8" }).stdout.trim();
  const failCountFile = join(mac.state, "probe-fail-remaining");
  const probeCallsFile = join(mac.state, "probe-calls");
  const wrapper = join(mac.root, "../bin/sqlite3");
  writeFileSync(
    wrapper,
    `#!/bin/sh
case "$*" in
  *"TCC.db"*"pragma_table_info('access')"*)
    n=$(cat "${probeCallsFile}" 2>/dev/null || echo 0)
    echo $((n + 1)) > "${probeCallsFile}"
    rem=$(cat "${failCountFile}" 2>/dev/null || echo 0)
    if [ "$rem" -gt 0 ]; then
      echo $((rem - 1)) > "${failCountFile}"
      echo "Error: disk I/O error" >&2
      exit 1
    fi
    ;;
esac
exec "${realSqlite}" "$@"
`,
    { mode: 0o755 },
  );

  writeFileSync(probeCallsFile, "0");
  writeFileSync(failCountFile, "1");
  const claimed = mac.helper(["claim", "0"], CLAIM());
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.equal(readFileSync(probeCallsFile, "utf8").trim(), "2");
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), true);

  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';");
  writeFileSync(probeCallsFile, "0");
  writeFileSync(failCountFile, "1");
  const released = mac.helper(["release", "0"], RELEASE());
  assert.equal(released.status, 0, released.stderr);
  assert.equal(readFileSync(probeCallsFile, "utf8").trim(), "2");
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");

  writeFileSync(probeCallsFile, "0");
  writeFileSync(failCountFile, "5");
  const unreadableClaim = mac.helper(["claim", "1"], CLAIM("box_b"));
  assert.equal(unreadableClaim.status, 0, unreadableClaim.stderr);
  assert.equal(readFileSync(probeCallsFile, "utf8").trim(), "2");
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
  writeFileSync(failCountFile, "0");
  assert.equal(mac.helper(["release", "1"], RELEASE("box_b")).status, 0);

  rmSync(system, { force: true });
  sqlite(system, NEWER_TCC_SCHEMA);
  writeFileSync(probeCallsFile, "0");
  writeFileSync(failCountFile, "0");
  assert.equal(mac.helper(["claim", "2"], CLAIM("box_c")).status, 0);
  assert.equal(readFileSync(probeCallsFile, "utf8").trim(), "1");
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
  assert.equal(mac.helper(["release", "2"], RELEASE("box_c")).status, 0);

  seedRequiredGrants(mac, system, TCC_SCHEMA);
  assert.equal(mac.helper(["claim", "3"], CLAIM("box_d")).status, 0);
  rmSync(system, { force: true });
  sqlite(system, NEWER_TCC_SCHEMA);
  writeFileSync(probeCallsFile, "0");
  assert.equal(mac.helper(["release", "3"], RELEASE("box_d")).status, 0);
  assert.equal(readFileSync(probeCallsFile, "utf8").trim(), "1");
});

test("a locked or unreadable tcc-snapshot.db fails reset and keeps the snapshot for retry (141)", { skip: NEEDS_SQLITE }, async () => {
  const mac = fakeMacos({ settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(mac.helper(["init"]).status, 0);
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  sqlite(
    system,
    [
      "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.snaplock', 0, 2, 4, 1);",
    ].join(" "),
  );

  const snapPath = join(mac.root, "var/db/bb-box/tcc-snapshot.db");
  const locker = spawn("sqlite3", [snapPath], { stdio: ["pipe", "pipe", "pipe"] });
  locker.stdin!.write("BEGIN EXCLUSIVE;\nSELECT 'locked';\n");
  await new Promise<void>((resolve, reject) => {
    let out = "";
    locker.stdout!.on("data", (chunk) => {
      out += String(chunk);
      if (out.includes("locked")) resolve();
    });
    locker.once("error", reject);
  });
  try {
    const failed = mac.helper(["release", "0"], RELEASE());
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /Could not read TCC's snapshot after 2 tries:.*database is locked/);
    assert.equal(existsSync(snapPath), true);
    assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");
    assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.snaplock';"), "1");
  } finally {
    locker.stdin!.end("ROLLBACK;\n.quit\n");
    await new Promise((resolve) => locker.once("exit", resolve));
  }

  const retried = mac.helper(["release", "0"], RELEASE());
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(existsSync(snapPath), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.snaplock';"), "0");
});

test("a failed commit-script write or empty commit file rolls back, fails reset, and keeps the snapshot (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = fakeMacos({ settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(mac.helper(["init"]).status, 0);
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);

  const realSqlite = spawnSync("which", ["sqlite3"], { encoding: "utf8" }).stdout.trim();
  const modeFile = join(mac.state, "commit-fail-mode");
  const zeroFsizeScript = join(mac.state, "run-zero-fsize.sh");
  writeFileSync(zeroFsizeScript, 'trap "" XFSZ\nulimit -f 0\n/bin/sh "$1"\n', { mode: 0o755 });
  const emptyCommitScript = join(mac.state, "write-empty-commit.sh");
  writeFileSync(emptyCommitScript, ': > "$TCC_COMMIT_SQL"\n', { mode: 0o755 });
  const wrapper = join(mac.root, "../bin/sqlite3");
  writeFileSync(
    wrapper,
    `#!/bin/sh
mode=$(cat "${modeFile}" 2>/dev/null || true)
if [ -z "$mode" ] || [ -z "$TCC_MARKER_FILE" ]; then
  exec "${realSqlite}" "$@"
fi
sql_in=$(cat)
if [ "$mode" = zero-fsize ]; then
  modified=$(printf '%s\\n' "$sql_in" | sed "s|^\\.shell /bin/sh |.shell /bin/sh ${zeroFsizeScript} |")
  printf '%s\\n' "$modified" | "${realSqlite}" "$@"
  exit $?
fi
if [ "$mode" = empty-commit ]; then
  modified=$(printf '%s\\n' "$sql_in" | sed "s|^\\.shell /bin/sh .*|.shell /bin/sh ${emptyCommitScript}|")
  printf '%s\\n' "$modified" | "${realSqlite}" "$@"
  exit $?
fi
printf '%s\\n' "$sql_in" | "${realSqlite}" "$@"
exit $?
`,
    { mode: 0o755 },
  );

  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  sqlite(
    system,
    [
      "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.rollback', 0, 2, 4, 1);",
    ].join(" "),
  );

  const snapPath = join(mac.root, "var/db/bb-box/tcc-snapshot.db");
  writeFileSync(modeFile, "zero-fsize");
  const failedZero = mac.helper(["release", "0"], RELEASE());
  assert.equal(failedZero.status, 1);
  assert.equal(existsSync(snapPath), true);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/cua-restart")), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.rollback';"), "1");

  writeFileSync(modeFile, "empty-commit");
  const failedEmpty = mac.helper(["release", "0"], RELEASE());
  assert.equal(failedEmpty.status, 1);
  assert.match(failedEmpty.stderr, /TCC restore did not commit/);
  assert.equal(existsSync(snapPath), true);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/cua-restart")), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.rollback';"), "1");

  rmSync(modeFile, { force: true });
  const recovered = mac.helper(["release", "0"], RELEASE());
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(existsSync(snapPath), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.rollback';"), "0");
});

test("a transient Full Disk Access head failure is retried at claim and reset instead of skipping snapshot or restore (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = fakeMacos({ settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(mac.helper(["init"]).status, 0);
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);

  const realHead = spawnSync("which", ["head"], { encoding: "utf8" }).stdout.trim();
  const headFailFile = join(mac.state, "head-fail-remaining");
  const headCallsFile = join(mac.state, "head-tcc-calls");
  const headWrapper = join(mac.root, "../bin/head");
  writeFileSync(
    headWrapper,
    `#!/bin/sh
case "$*" in
  *"-c 1"*"TCC.db"*)
    n=$(cat "${headCallsFile}" 2>/dev/null || echo 0)
    echo $((n + 1)) > "${headCallsFile}"
    rem=$(cat "${headFailFile}" 2>/dev/null || echo 0)
    if [ "$rem" -gt 0 ]; then
      echo $((rem - 1)) > "${headFailFile}"
      exit 1
    fi
    ;;
esac
exec "${realHead}" "$@"
`,
    { mode: 0o755 },
  );

  writeFileSync(headCallsFile, "0");
  writeFileSync(headFailFile, "1");
  const claimed = mac.helper(["claim", "0"], CLAIM());
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.equal(readFileSync(headCallsFile, "utf8").trim(), "2");
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), true);

  sqlite(
    system,
    [
      "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.fda', 0, 2, 4, 1);",
    ].join(" "),
  );
  writeFileSync(headCallsFile, "0");
  writeFileSync(headFailFile, "1");
  const released = mac.helper(["release", "0"], RELEASE());
  assert.equal(released.status, 0, released.stderr);
  assert.equal(readFileSync(headCallsFile, "utf8").trim(), "2");
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.fda';"), "0");

  writeFileSync(headCallsFile, "0");
  writeFileSync(headFailFile, "0");
  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  const nextSnap = join(mac.root, "var/db/bb-box/tcc-snapshot.db");
  assert.equal(sqlite(nextSnap, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(sqlite(nextSnap, "SELECT count(*) FROM access WHERE client = 'dev.example.fda';"), "0");
});

test("failed csrutil probes are retried at claim and reset, preserve tcc-snapshot.db when SIP state stays unknown, and never retry confirmed SIP on (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = fakeMacos({ settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(mac.helper(["init"]).status, 0);
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);

  const failFile = join(mac.state, "csrutil-fail-remaining");
  const callsFile = join(mac.state, "csrutil-calls");
  const csrWrapper = join(mac.root, "../bin/csrutil");
  const sipFlag = join(mac.state, "flags/sip-off");
  rmSync(csrWrapper, { force: true });
  writeFileSync(
    csrWrapper,
    `#!/bin/sh
n=$(cat "${callsFile}" 2>/dev/null || echo 0)
echo $((n + 1)) > "${callsFile}"
rem=$(cat "${failFile}" 2>/dev/null || echo 0)
if [ "$rem" -gt 0 ]; then
  echo $((rem - 1)) > "${failFile}"
  exit 1
fi
if [ -e "${sipFlag}" ]; then
  echo "System Integrity Protection status: disabled."
else
  echo "System Integrity Protection status: enabled."
fi
`,
    { mode: 0o755 },
  );
  const snapPath = join(mac.root, "var/db/bb-box/tcc-snapshot.db");

  writeFileSync(callsFile, "0");
  writeFileSync(failFile, "0");
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  sqlite(
    system,
    [
      "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.sipfail', 0, 2, 4, 1);",
    ].join(" "),
  );

  writeFileSync(callsFile, "0");
  writeFileSync(failFile, "1");
  const transientRelease = mac.helper(["release", "0"], RELEASE());
  assert.equal(transientRelease.status, 0, transientRelease.stderr);
  assert.equal(existsSync(snapPath), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.sipfail';"), "0");

  writeFileSync(failFile, "0");
  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  assert.equal(sqlite(snapPath, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(sqlite(snapPath, "SELECT count(*) FROM access WHERE client = 'dev.example.sipfail';"), "0");

  sqlite(
    system,
    [
      "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.sippersist', 0, 2, 4, 1);",
    ].join(" "),
  );
  writeFileSync(failFile, "10");
  const persistentRelease = mac.helper(["release", "1"], RELEASE("box_b"));
  assert.equal(persistentRelease.status, 1);
  assert.match(persistentRelease.stderr, /Could not read System Integrity Protection status after 2 tries/);
  assert.equal(existsSync(snapPath), true);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.sippersist';"), "1");

  writeFileSync(failFile, "0");
  const recoveredRelease = mac.helper(["release", "1"], RELEASE("box_b"));
  assert.equal(recoveredRelease.status, 0, recoveredRelease.stderr);
  assert.equal(existsSync(snapPath), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.sippersist';"), "0");

  writeFileSync(failFile, "1");
  const transientClaim = mac.helper(["claim", "2"], CLAIM("box_c"));
  assert.equal(transientClaim.status, 0, transientClaim.stderr);
  assert.equal(existsSync(snapPath), true);
  writeFileSync(failFile, "0");
  assert.equal(mac.helper(["release", "2"], RELEASE("box_c")).status, 0);

  writeFileSync(failFile, "10");
  const persistentClaim = mac.helper(["claim", "3"], CLAIM("box_d"));
  assert.equal(persistentClaim.status, 1);
  assert.match(persistentClaim.stderr, /Could not read System Integrity Protection status after 2 tries/);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/owner")), false);
  assert.equal(existsSync(snapPath), false);

  mac.flag("sip-off", false);
  writeFileSync(callsFile, "0");
  writeFileSync(failFile, "0");
  const sipOnClaim = mac.helper(["claim", "3"], CLAIM("box_d"));
  assert.equal(sipOnClaim.status, 0, sipOnClaim.stderr);
  assert.equal(readFileSync(callsFile, "utf8").trim(), "2");
  assert.equal(existsSync(snapPath), false);
});

test("a persistent live read failure, lost Full Disk Access, or missing sqlite3 at reset fails the reset and keeps the snapshot or tcc-before (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = fakeMacos({ settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(mac.helper(["init"]).status, 0);
  mac.flag("sip-off");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA);

  const realSqlite = spawnSync("which", ["sqlite3"], { encoding: "utf8" }).stdout.trim();
  const realHead = spawnSync("which", ["head"], { encoding: "utf8" }).stdout.trim();
  const sqlFailFlag = join(mac.state, "fail-live-pragma");
  const headFailFlag = join(mac.state, "fail-head-tcc");
  const sqlWrapper = join(mac.root, "../bin/sqlite3");
  const headWrapper = join(mac.root, "../bin/head");
  writeFileSync(
    sqlWrapper,
    `#!/bin/sh
if [ -e "${sqlFailFlag}" ]; then
  case "$*" in
    *"TCC.db"*"pragma_table_info('access')"*)
      echo "Error: disk I/O error" >&2
      exit 1
      ;;
  esac
fi
exec "${realSqlite}" "$@"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    headWrapper,
    `#!/bin/sh
if [ -e "${headFailFlag}" ]; then
  case "$*" in
    *"-c 1"*"TCC.db"*) exit 1 ;;
  esac
fi
exec "${realHead}" "$@"
`,
    { mode: 0o755 },
  );

  const snapPath = join(mac.root, "var/db/bb-box/tcc-snapshot.db");
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  sqlite(
    system,
    [
      "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.test', 0, 2, 4, 1);",
    ].join(" "),
  );

  writeFileSync(sqlFailFlag, "");
  const failedIo = mac.helper(["release", "0"], RELEASE());
  assert.equal(failedIo.status, 1);
  assert.match(failedIo.stderr, /disk I\/O error/);
  assert.match(failedIo.stderr, /Allow full disk access for remote users/);
  assert.match(failedIo.stderr, /sudo \/usr\/local\/libexec\/bb-box\/machine reset/);
  assert.equal(mac.file("/var/db/bb-box/generation"), "0\n");
  assert.equal(existsSync(snapPath), true);

  rmSync(sqlFailFlag, { force: true });
  rmSync(sqlWrapper, { force: true });
  const resetAfterIo = mac.helper(["reset"]);
  assert.equal(resetAfterIo.status, 0, resetAfterIo.stderr);
  assert.equal(mac.file("/var/db/bb-box/generation"), "1\n");
  assert.equal(existsSync(snapPath), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.test';"), "0");
  assert.equal(count(mac, "launchctl kickstart -k gui/70001/com.trycua.cua-driver"), 1);

  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  assert.equal(sqlite(snapPath, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(sqlite(snapPath, "SELECT count(*) FROM access WHERE client = 'dev.example.test';"), "0");

  sqlite(
    system,
    [
      "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.nofda', 0, 2, 4, 1);",
    ].join(" "),
  );
  writeFileSync(headFailFlag, "");
  const failedFda = mac.helper(["release", "1"], RELEASE("box_b"));
  assert.equal(failedFda.status, 1);
  assert.match(failedFda.stderr, /Full Disk Access/);
  assert.match(failedFda.stderr, /sudo \/usr\/local\/libexec\/bb-box\/machine reset/);
  assert.equal(mac.file("/var/db/bb-box/generation"), "1\n");
  assert.equal(existsSync(snapPath), true);

  rmSync(headFailFlag, { force: true });
  const resetAfterFda = mac.helper(["reset"], "install=inst_a\n");
  assert.equal(resetAfterFda.status, 0, resetAfterFda.stderr);
  assert.equal(existsSync(snapPath), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver' AND auth_value = 2;"), "1");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.nofda';"), "0");

  assert.equal(mac.helper(["claim", "2"], CLAIM("box_c")).status, 0);
  rmSync(snapPath, { force: true });
  const oldBefore = join(mac.root, "var/db/bb-box/tcc-before");
  const keys = sqlite(system, "SELECT service || char(9) || client || char(9) || client_type || char(9) || indirect_object_identifier FROM access ORDER BY 1;");
  writeFileSync(oldBefore, `${keys}\n`);
  sqlite(system, "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.oldfda', 0, 2, 4, 1);");
  writeFileSync(headFailFlag, "");
  const failedOldFda = mac.helper(["release", "2"], RELEASE("box_c"));
  assert.equal(failedOldFda.status, 1);
  assert.match(failedOldFda.stderr, /Full Disk Access/);
  assert.match(failedOldFda.stderr, /sudo \/usr\/local\/libexec\/bb-box\/machine reset/);
  assert.equal(existsSync(oldBefore), true);
  rmSync(headFailFlag, { force: true });
  const resetOldFda = mac.helper(["reset"], "install=inst_a\n");
  assert.equal(resetOldFda.status, 0, resetOldFda.stderr);
  assert.equal(existsSync(oldBefore), false);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.oldfda';"), "0");

  const noSqlite = fakeMacos({ withoutTools: ["sqlite3"], settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(noSqlite.helper(["init"]).status, 0);
  noSqlite.flag("sip-off");
  const noSqlSystem = join(noSqlite.root, TCC);
  seedRequiredGrants(noSqlite, noSqlSystem, TCC_SCHEMA);
  assert.equal(noSqlite.helper(["claim", "0"], CLAIM()).status, 0);
  const noSqlSnap = join(noSqlite.root, "var/db/bb-box/tcc-snapshot.db");
  sqlite(noSqlSnap, `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('generation', '0'); ${TCC_SCHEMA}`);
  const failedNoSqlSnap = noSqlite.helper(["release", "0"], RELEASE());
  assert.equal(failedNoSqlSnap.status, 1);
  assert.match(failedNoSqlSnap.stderr, /sqlite3 is missing/);
  assert.match(failedNoSqlSnap.stderr, /sudo \/usr\/local\/libexec\/bb-box\/machine reset/);
  assert.equal(existsSync(noSqlSnap), true);

  rmSync(noSqlSnap, { force: true });
  const noSqlOldBefore = join(noSqlite.root, "var/db/bb-box/tcc-before");
  writeFileSync(noSqlOldBefore, `${keys}\n`);
  const failedNoSqlOld = noSqlite.helper(["release", "0"], RELEASE());
  assert.equal(failedNoSqlOld.status, 1);
  assert.match(failedNoSqlOld.stderr, /sqlite3 is missing/);
  assert.match(failedNoSqlOld.stderr, /sudo \/usr\/local\/libexec\/bb-box\/machine reset/);
  assert.equal(existsSync(noSqlOldBefore), true);
});

test("a custom SIP configuration reports sip=1, requires only four grants, and lets claim and reset pass without writing TCC.db (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = readyMac();
  mac.flag("sip-custom");
  const system = join(mac.root, TCC);
  seedRequiredGrants(mac, system, TCC_SCHEMA, { includeSshRecording: false });

  const statusOut = mac.helper(["status"]).stdout;
  assert.equal(fields(statusOut).get("sip"), "1");
  assert.deepEqual(parseStatus(statusOut).mac?.requiredGrants, { state: "ok" });

  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  assert.equal(existsSync(join(mac.root, "var/db/bb-box/tcc-snapshot.db")), false);
  sqlite(
    system,
    [
      "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.customsip', 0, 2, 4, 1);",
    ].join(" "),
  );
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, 0);
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';"), "0");
  assert.equal(sqlite(system, "SELECT count(*) FROM access WHERE client = 'dev.example.customsip';"), "1");
  assert.equal(count(mac, "launchctl kickstart -k gui/70001/com.trycua.cua-driver"), 0);
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "missing",
    missing: ["accessibility:com.trycua.driver"],
  });

  const noStatusLine = join(mac.root, "../bin/csrutil");
  rmSync(noStatusLine, { force: true });
  writeFileSync(noStatusLine, '#!/bin/sh\necho "unexpected output"\n', { mode: 0o755 });
  assert.equal(fields(mac.helper(["status"]).stdout).get("sip"), "");
  const badClaim = mac.helper(["claim", "1"], CLAIM("box_b"));
  assert.equal(badClaim.status, 1);
  assert.match(badClaim.stderr, /Could not read System Integrity Protection status/);
});

test("when SIP turns on or the schema changes after claim, reset checks leftovers read-only without modifying TCC.db and fails while allowing box grants remain (141)", { skip: NEEDS_SQLITE }, () => {
  const mac = fakeMacos({ settings: { TCC_BUSY_TIMEOUT_MS: "100", TCC_RESTORE_TRIES: "2", TCC_RETRY_SLEEP: "0" } });
  assert.equal(mac.helper(["init"]).status, 0);
  const system = join(mac.root, TCC);
  const snapPath = join(mac.root, "var/db/bb-box/tcc-snapshot.db");
  const extraRow = `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceAccessibility', 'dev.example.baseline', 0, 2, 4, 1, X'${OSASCRIPT_CSREQ_HEX}');`;

  mac.flag("sip-off");
  seedRequiredGrants(mac, system, TCC_SCHEMA, { extraSql: extraRow });
  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  mac.flag("sip-off", false);
  const bytesSipClean = readFileSync(system);
  const sipClean = mac.helper(["release", "0"], RELEASE());
  assert.equal(sipClean.status, 0, sipClean.stderr);
  assert.equal(existsSync(snapPath), false);
  assert.deepEqual(readFileSync(system), bytesSipClean);

  mac.flag("sip-off");
  assert.equal(mac.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  sqlite(
    system,
    [
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('kTCCServiceAccessibility', 'dev.example.denied', 0, 0, 4, 1);",
      `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceAccessibility', 'dev.example.' || char(10) || char(27) || 'one_' || printf('%070d', 1), 0, 2, 4, 1, X'${FOREIGN_CSREQ_HEX}');`,
      `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceScreenCapture', 'dev.example.two', 0, 2, 4, 1, X'${FOREIGN_CSREQ_HEX}');`,
      `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceListenEvent', 'dev.example.three', 0, 2, 4, 1, X'${FOREIGN_CSREQ_HEX}');`,
      `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceSystemPolicyAllFiles', 'dev.example.four', 0, 2, 4, 1, X'${FOREIGN_CSREQ_HEX}');`,
    ].join(" "),
  );
  mac.flag("sip-off", false);
  const bytesSipAdded = readFileSync(system);
  const sipAdded = mac.helper(["release", "1"], RELEASE("box_b"));
  assert.equal(sipAdded.status, 1);
  assert.match(sipAdded.stderr, /Could not remove 4 privacy grants the box left because System Integrity Protection is on:/);
  assert.match(sipAdded.stderr, /Accessibility for dev\.example\.one_0+\.\.\./);
  assert.match(sipAdded.stderr, /Input Monitoring for dev\.example\.three/);
  assert.match(sipAdded.stderr, /Screen Recording for dev\.example\.two/);
  assert.match(sipAdded.stderr, /\(1 more\)/);
  assert.doesNotMatch(sipAdded.stderr, /[\x00-\x08\x0b-\x1f\x7f]/);
  assert.doesNotMatch(sipAdded.stderr, /dev\.example\.denied/);
  assert.match(sipAdded.stderr, /Turn System Integrity Protection off in recovery, then reset the Mac, which removes them and puts the Mac's own grants back: sudo \/usr\/local\/libexec\/bb-box\/machine reset/);
  assert.equal(existsSync(snapPath), true);
  assert.deepEqual(readFileSync(system), bytesSipAdded);

  sqlite(system, "DELETE FROM access WHERE client LIKE 'dev.example.%' AND client != 'dev.example.baseline' AND auth_value != 0;");
  const bytesSipAfterRemove = readFileSync(system);
  const sipAfterRemove = mac.helper(["reset"], "install=inst_a\n");
  assert.equal(sipAfterRemove.status, 0, sipAfterRemove.stderr);
  assert.equal(existsSync(snapPath), false);
  assert.deepEqual(readFileSync(system), bytesSipAfterRemove);

  mac.flag("sip-off");
  assert.equal(mac.helper(["claim", "2"], CLAIM("box_c")).status, 0);
  sqlite(system, `UPDATE access SET csreq = X'${FOREIGN_CSREQ_HEX}' WHERE service = 'kTCCServiceAccessibility' AND client = 'dev.example.baseline';`);
  mac.flag("sip-off", false);
  const bytesSipCsreq = readFileSync(system);
  const sipCsreq = mac.helper(["release", "2"], RELEASE("box_c"));
  assert.equal(sipCsreq.status, 1);
  assert.match(sipCsreq.stderr, /Could not remove 1 privacy grant the box left because System Integrity Protection is on: Accessibility for dev\.example\.baseline\. Turn System Integrity Protection off in recovery, then reset the Mac, which removes it and puts the Mac's own grants back: sudo \/usr\/local\/libexec\/bb-box\/machine reset/);
  assert.equal(existsSync(snapPath), true);
  assert.deepEqual(readFileSync(system), bytesSipCsreq);
  sqlite(system, `UPDATE access SET csreq = X'${OSASCRIPT_CSREQ_HEX}' WHERE service = 'kTCCServiceAccessibility' AND client = 'dev.example.baseline';`);
  assert.equal(mac.helper(["reset"], "install=inst_a\n").status, 0);

  mac.flag("sip-off");
  assert.equal(mac.helper(["claim", "3"], CLAIM("box_d")).status, 0);
  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';");
  mac.flag("sip-off", false);
  const bytesSipDeleted = readFileSync(system);
  const sipDeleted = mac.helper(["release", "3"], RELEASE("box_d"));
  assert.equal(sipDeleted.status, 0, sipDeleted.stderr);
  assert.equal(existsSync(snapPath), false);
  assert.deepEqual(readFileSync(system), bytesSipDeleted);
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, {
    state: "missing",
    missing: ["accessibility:com.trycua.driver"],
  });

  mac.flag("sip-off");
  seedRequiredGrants(mac, system, TCC_SCHEMA, { extraSql: extraRow });
  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client = 'com.trycua.driver';");
  assert.equal(mac.helper(["claim", "4"], CLAIM("box_e")).status, 0);
  sqlite(
    system,
    `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceAccessibility', 'com.trycua.driver', 0, 2, 4, 1, X'${CUA_CSREQ_HEX}');`,
  );
  mac.flag("sip-off", false);
  const bytesSipHealthyRepair = readFileSync(system);
  assert.equal(mac.helper(["release", "4"], RELEASE("box_e")).status, 0);
  assert.deepEqual(readFileSync(system), bytesSipHealthyRepair);

  mac.flag("sip-off");
  seedRequiredGrants(mac, system, TCC_SCHEMA, { extraSql: extraRow });
  assert.equal(mac.helper(["claim", "5"], CLAIM("box_f")).status, 0);
  rmSync(system, { force: true });
  seedRequiredGrants(mac, system, NEWER_TCC_SCHEMA, { extraSql: extraRow });
  const bytesSchemaClean = readFileSync(system);
  assert.equal(mac.helper(["release", "5"], RELEASE("box_f")).status, 0);
  assert.equal(existsSync(snapPath), false);
  assert.deepEqual(readFileSync(system), bytesSchemaClean);
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.requiredGrants, { state: "unknown", reason: "unknown-schema" });

  seedRequiredGrants(mac, system, TCC_SCHEMA, { extraSql: extraRow });
  assert.equal(mac.helper(["claim", "6"], CLAIM("box_g")).status, 0);
  rmSync(system, { force: true });
  seedRequiredGrants(mac, system, NEWER_TCC_SCHEMA, {
    extraSql: `${extraRow} INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, granted_by) VALUES ('kTCCServiceAccessibility', 'dev.example.neweradd', 0, 2, 4, 1, 'system'); INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, granted_by) VALUES ('kTCCServiceAccessibility', 'dev.example.newerdenied', 0, 0, 4, 1, 'system');`,
  });
  const bytesSchemaAdded = readFileSync(system);
  const schemaAdded = mac.helper(["release", "6"], RELEASE("box_g"));
  assert.equal(schemaAdded.status, 1);
  assert.match(schemaAdded.stderr, /Could not remove 1 privacy grant the box left because TCC's database columns are not known: Accessibility for dev\.example\.neweradd\. Run tccutil reset Accessibility, which clears the Mac's own grants of that kind too\. Turn those on again in System Settings before the reset, as setup\/ssh-pool\/README\.md lists them, because the helper cannot check them here\. Reset the Mac last: sudo \/usr\/local\/libexec\/bb-box\/machine reset/);
  assert.doesNotMatch(schemaAdded.stderr, /dev\.example\.newerdenied/);
  assert.equal(existsSync(snapPath), true);
  assert.deepEqual(readFileSync(system), bytesSchemaAdded);
  sqlite(
    system,
    [
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, granted_by) VALUES ('kTCCServiceAccessibility', 'dev.example.neweradd2', 0, 2, 4, 1, 'system');",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, granted_by) VALUES ('kTCCServiceListenEvent', 'dev.example.newerlisten', 0, 2, 4, 1, 'system');",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, granted_by) VALUES ('kTCCServiceScreenCapture', 'dev.example.newercap', 0, 2, 4, 1, 'system');",
      "INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, granted_by) VALUES ('kTCCServiceSystemPolicyAllFiles', 'dev.example.newerfda', 0, 2, 4, 1, 'system');",
    ].join(" "),
  );
  const bytesSchemaMulti = readFileSync(system);
  const schemaMulti = mac.helper(["reset"], "install=inst_a\n");
  assert.equal(schemaMulti.status, 1);
  assert.match(schemaMulti.stderr, /Could not remove 5 privacy grants the box left because TCC's database columns are not known:/);
  assert.match(schemaMulti.stderr, /\(2 more\)/);
  assert.match(schemaMulti.stderr, /Run tccutil reset Accessibility, tccutil reset ListenEvent, tccutil reset ScreenCapture and tccutil reset SystemPolicyAllFiles, which clear the Mac's own grants of those kinds too\. Turn those on again in System Settings before the reset, as setup\/ssh-pool\/README\.md lists them, because the helper cannot check them here\. Reset the Mac last: sudo \/usr\/local\/libexec\/bb-box\/machine reset/);
  assert.deepEqual(readFileSync(system), bytesSchemaMulti);
  sqlite(system, "DELETE FROM access WHERE client LIKE 'dev.example.newer%'; INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, granted_by) VALUES ('custom-service_1', 'dev.example.newerbadsvc', 0, 2, 4, 1, 'system');");
  const bytesSchemaBadSvc = readFileSync(system);
  const schemaBadSvc = mac.helper(["reset"], "install=inst_a\n");
  assert.equal(schemaBadSvc.status, 1);
  assert.match(schemaBadSvc.stderr, /Update bb-box and its helper on this Mac, then reset it: sudo \/usr\/local\/libexec\/bb-box\/machine reset/);
  assert.doesNotMatch(schemaBadSvc.stderr, /tccutil/);
  assert.deepEqual(readFileSync(system), bytesSchemaBadSvc);
  sqlite(system, "DELETE FROM access WHERE client LIKE 'dev.example.newer%';");
  const bytesSchemaCleared = readFileSync(system);
  assert.equal(mac.helper(["reset"], "install=inst_a\n").status, 0);
  assert.deepEqual(readFileSync(system), bytesSchemaCleared);

  seedRequiredGrants(mac, system, TCC_SCHEMA, { extraSql: extraRow });
  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility' AND client IN ('com.trycua.driver', '/usr/bin/osascript', '/usr/libexec/sshd-keygen-wrapper');");
  assert.equal(mac.helper(["claim", "7"], CLAIM("box_h")).status, 0);
  rmSync(system, { force: true });
  seedRequiredGrants(mac, system, NEWER_TCC_SCHEMA, {
    extraSql: `${extraRow} INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, granted_by) VALUES ('kTCCServiceAccessibility', 'dev.example.preclear', 0, 2, 4, 1, 'system');`,
  });
  const schemaPreClear = mac.helper(["release", "7"], RELEASE("box_h"));
  assert.equal(schemaPreClear.status, 1);
  assert.match(schemaPreClear.stderr, /Could not remove 1 privacy grant the box left because TCC's database columns are not known: Accessibility for dev\.example\.preclear\./);
  sqlite(system, "DELETE FROM access WHERE service = 'kTCCServiceAccessibility';");
  sqlite(
    system,
    [
      `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, granted_by) VALUES ('kTCCServiceAccessibility', 'com.trycua.driver', 0, 2, 4, 1, X'${CUA_CSREQ_HEX}', 'user');`,
      `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, granted_by) VALUES ('kTCCServiceAccessibility', '/usr/bin/osascript', 1, 2, 4, 1, X'${OSASCRIPT_CSREQ_HEX}', 'user');`,
      `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, granted_by) VALUES ('kTCCServiceAccessibility', '/usr/libexec/sshd-keygen-wrapper', 1, 2, 4, 1, X'${SSHD_CSREQ_HEX}', 'user');`,
    ].join(" "),
  );
  const bytesSchemaRegranted = readFileSync(system);
  const schemaRegranted = mac.helper(["reset"], "install=inst_a\n");
  assert.equal(schemaRegranted.status, 0, schemaRegranted.stderr);
  assert.equal(existsSync(snapPath), false);
  assert.deepEqual(readFileSync(system), bytesSchemaRegranted);

  seedRequiredGrants(mac, system, TCC_SCHEMA, { extraSql: extraRow });
  assert.equal(mac.helper(["claim", "8"], CLAIM("box_i")).status, 0);
  rmSync(system, { force: true });
  seedRequiredGrants(mac, system, NEWER_TCC_SCHEMA, {
    extraSql: `INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq) VALUES ('kTCCServiceAccessibility', 'dev.example.baseline', 0, 2, 4, 1, X'${FOREIGN_CSREQ_HEX}');`,
  });
  const bytesSchemaCsreq = readFileSync(system);
  const schemaCsreq = mac.helper(["release", "8"], RELEASE("box_i"));
  assert.equal(schemaCsreq.status, 1);
  assert.match(schemaCsreq.stderr, /Could not remove 1 privacy grant the box left because TCC's database columns are not known: Accessibility for dev\.example\.baseline\./);
  assert.equal(existsSync(snapPath), true);
  assert.deepEqual(readFileSync(system), bytesSchemaCsreq);
  sqlite(system, `UPDATE access SET csreq = X'${OSASCRIPT_CSREQ_HEX}' WHERE service = 'kTCCServiceAccessibility' AND client = 'dev.example.baseline';`);
  assert.equal(mac.helper(["reset"], "install=inst_a\n").status, 0);

  seedRequiredGrants(mac, system, TCC_SCHEMA, { extraSql: extraRow });
  assert.equal(mac.helper(["claim", "9"], CLAIM("box_j")).status, 0);
  rmSync(system, { force: true });
  sqlite(system, "CREATE TABLE access (service TEXT NOT NULL, client TEXT NOT NULL, client_type INTEGER NOT NULL, auth_value INTEGER NOT NULL, indirect_object_identifier TEXT NOT NULL DEFAULT 'UNUSED'); INSERT INTO access VALUES ('kTCCServiceAccessibility', 'dev.example.missingcol', 0, 2, 'UNUSED');");
  const bytesMissingCol = readFileSync(system);
  const missingCol = mac.helper(["release", "9"], RELEASE("box_j"));
  assert.equal(missingCol.status, 0, missingCol.stderr);
  assert.equal(existsSync(snapPath), false);
  assert.deepEqual(readFileSync(system), bytesMissingCol);

  seedRequiredGrants(mac, system, TCC_SCHEMA, { extraSql: extraRow });
  assert.equal(mac.helper(["claim", "10"], CLAIM("box_k")).status, 0);
  mac.flag("sip-off", false);
  rmSync(system, { force: true });
  const sipUnreadable = mac.helper(["release", "10"], RELEASE("box_k"));
  assert.equal(sipUnreadable.status, 1);
  assert.match(sipUnreadable.stderr, /Full Disk Access/);
  assert.equal(existsSync(snapPath), true);
});

test("planned restarts count resets by boot ID from 0 on a new Mac, restart on the Nth reset, and reset count afterwards (144)", async () => {
  const mac = readyMac();
  assert.equal(mac.file("/var/db/bb-box/last-restart"), "boot=6F0E2A1C-0000-4000-8000-000000000001\ngeneration=0\n");
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 0 });

  assert.equal(mac.helper(["claim", "0"], CLAIM("box_0")).status, 0);
  const first = mac.helper(["release", "0"], `${RELEASE("box_0")}restart-after=3\n`);
  assert.deepEqual(first, { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(count(mac, "shutdown -r now"), 0);
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 1 });

  assert.equal(mac.helper(["claim", "1"], CLAIM("box_1")).status, 0);
  const second = mac.helper(["release", "1"], `${RELEASE("box_1")}restart-after=3\n`);
  assert.deepEqual(second, { status: 0, stdout: "generation=2\nreleased=yes\n", stderr: "" });
  assert.equal(count(mac, "shutdown -r now"), 0);
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 2 });

  mac.clock(1000);
  assert.equal(mac.helper(["claim", "2"], CLAIM("box_2")).status, 0);
  const third = mac.helper(["release", "2"], `${RELEASE("box_2")}restart-after=3\n`);
  assert.deepEqual(third, { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  await waitForCall(mac, "shutdown -r now");
  assert.match(mac.file("/var/db/bb-box/signin") ?? "", /^planned=1$/m);

  mac.clock(1020);
  assert.deepEqual(mac.helper(["release", "2"], RELEASE("box_2")), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  assert.deepEqual(mac.helper(["release", "2"], `${RELEASE("box_2")}restart-after=1\n`), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  await pause(2200);
  assert.equal(count(mac, "shutdown -r now"), 1);

  writeFileSync(join(mac.state, "boot"), "BOOT-AFTER-PLANNED-1\n");
  mac.setConsole("bbx-3");
  const done = mac.helper(["release", "2"], `${RELEASE("box_2")}restart-after=3\n`);
  assert.deepEqual(done, { status: 0, stdout: "generation=3\nreleased=yes\n", stderr: "" });
  assert.equal(mac.file("/var/db/bb-box/signs-in-by"), "loginwindow\n");
  assert.equal(mac.file("/var/db/bb-box/last-restart"), "boot=BOOT-AFTER-PLANNED-1\ngeneration=3\n");
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 0 });

  assert.equal(mac.helper(["claim", "3"], CLAIM("box_3")).status, 0);
  assert.deepEqual(mac.helper(["release", "3"], `${RELEASE("box_3")}restart-after=3\n`), { status: 0, stdout: "generation=4\nreleased=yes\n", stderr: "" });
  assert.equal(count(mac, "shutdown -r now"), 1);
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 1 });
});

test("planned restart leaves signs-in-by untouched on macOS 27 and when unset, and restart-after=1 restarts every reset (144)", async () => {
  const mac27 = lentMac();
  mac27.flag("macos", true, "27.0\n");
  writeFileSync(join(mac27.root, "var/db/bb-box/signs-in-by"), "userspace\n");
  mac27.clock(2000);
  assert.deepEqual(mac27.helper(["release", "0"], `${RELEASE()}restart-after=1\n`), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  await waitForCall(mac27, "shutdown -r now");
  writeFileSync(join(mac27.state, "boot"), "BOOT-27-2\n");
  mac27.setConsole("bbx-1");
  assert.deepEqual(mac27.helper(["release", "0"], `${RELEASE()}restart-after=1\n`), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(mac27.file("/var/db/bb-box/signs-in-by"), "userspace\n");

  mac27.flag("loginwindow-waits");
  assert.equal(mac27.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  mac27.clock(2100);
  assert.deepEqual(mac27.helper(["release", "1"], RELEASE("box_b")), { status: EXIT.restoring, stdout: "signin=userspace\n", stderr: "" });
  await waitForCall(mac27, "launchctl reboot userspace");

  const unset = lentMac();
  unset.flag("macos", true, "27.0\n");
  unset.clock(3000);
  assert.deepEqual(unset.helper(["release", "0"], `${RELEASE()}restart-after=1\n`), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  await waitForCall(unset, "shutdown -r now");
  writeFileSync(join(unset.state, "boot"), "BOOT-UNSET-2\n");
  unset.setConsole("bbx-1");
  assert.deepEqual(unset.helper(["release", "0"], `${RELEASE()}restart-after=1\n`), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(unset.file("/var/db/bb-box/signs-in-by"), null);

  unset.flag("loginwindow-waits");
  assert.equal(unset.helper(["claim", "1"], CLAIM("box_b")).status, 0);
  unset.clock(3100);
  assert.deepEqual(unset.helper(["release", "1"], RELEASE("box_b")), { status: EXIT.restoring, stdout: "signin=userspace\n", stderr: "" });
  await waitForCall(unset, "launchctl reboot userspace");
});

test("restart.can reports FileVault, automatic sign-in, kcpassword, and boot ID problems, and falls back when boot ID is unreadable (144)", () => {
  const mac = readyMac();
  mac.flag("filevault-on");
  const fv = parseStatus(mac.helper(["status"]).stdout).mac?.restart;
  assert.equal(fv?.can, false);
  assert.match(fv && !fv.can ? fv.why : "", /FileVault is on/);
  mac.flag("filevault-on", false);

  writeFileSync(join(mac.state, "defaults/_Library_Preferences_com.apple.loginwindow/autoLoginUser"), "person\n");
  const person = parseStatus(mac.helper(["status"]).stdout).mac?.restart;
  assert.equal(person?.can, false);
  assert.match(person && !person.can ? person.why : "", /Automatic sign-in is not set to a box user/);

  writeFileSync(join(mac.state, "defaults/_Library_Preferences_com.apple.loginwindow/autoLoginUser"), "bbx-0\n");
  writeFileSync(join(mac.root, "etc/kcpassword"), "wrong-bytes");
  const badPw = parseStatus(mac.helper(["status"]).stdout).mac?.restart;
  assert.equal(badPw?.can, false);
  assert.match(badPw && !badPw.can ? badPw.why : "", /password file does not match bbx-0/);

  writeFileSync(join(mac.state, "boot"), "\n");
  const noBoot = parseStatus(mac.helper(["status"]).stdout).mac?.restart;
  assert.equal(noBoot?.can, false);
  assert.equal(noBoot?.boxes, null);
  assert.match(noBoot && !noBoot.can ? noBoot.why : "", /cannot read the Mac's boot ID/);

  assert.equal(mac.helper(["claim", "0"], CLAIM()).status, 0);
  const fallback = mac.helper(["release", "0"], `${RELEASE()}restart-after=1\n`);
  assert.deepEqual(fallback, { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(count(mac, "shutdown -r now"), 0);
});

test("unplanned restart writes signs-in-by, crash mid-reset counts from marker+1, and operator restart while held counts from current generation (144)", async () => {
  const mac = lentMac();
  mac.flag("loginwindow-waits");
  mac.clock(1000);
  assert.equal(mac.helper(["release", "0"], RELEASE()).status, EXIT.restoring);
  mac.clock(1060);
  assert.equal(mac.helper(["release", "0"], RELEASE()).stdout, "signin=userspace\n");
  mac.clock(1240);
  assert.equal(mac.helper(["release", "0"], RELEASE()).stdout, "signin=restart\n");
  await waitForCall(mac, "shutdown -r now");
  writeFileSync(join(mac.state, "boot"), "BOOT-UNPLANNED\n");
  mac.setConsole("bbx-1");
  assert.deepEqual(mac.helper(["release", "0"], RELEASE()), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(mac.file("/var/db/bb-box/signs-in-by"), "restart\n");
  assert.equal(mac.file("/var/db/bb-box/last-restart"), "boot=BOOT-UNPLANNED\ngeneration=1\n");
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 0 });

  mac.flag("loginwindow-waits", false);
  const crash = readyMac();
  assert.equal(crash.helper(["claim", "0"], CLAIM("box_0")).status, 0);
  assert.equal(crash.helper(["release", "0"], RELEASE("box_0")).status, 0);
  assert.equal(crash.helper(["claim", "1"], CLAIM("box_1")).status, 0);
  crash.flag("loginwindow-waits");
  crash.clock(2000);
  assert.equal(crash.helper(["release", "1"], RELEASE("box_1")).status, EXIT.restoring);
  assert.equal(crash.file("/var/db/bb-box/resetting") !== null, true);
  writeFileSync(join(crash.state, "boot"), "BOOT-CRASH\n");
  crash.setConsole("bbx-2");
  assert.deepEqual(crash.helper(["release", "1"], RELEASE("box_1")), { status: 0, stdout: "generation=2\nreleased=yes\n", stderr: "" });
  assert.equal(crash.file("/var/db/bb-box/last-restart"), "boot=BOOT-CRASH\ngeneration=2\n");
  assert.deepEqual(parseStatus(crash.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 0 });

  const op = readyMac();
  assert.equal(op.helper(["claim", "0"], CLAIM("box_0")).status, 0);
  assert.equal(op.helper(["release", "0"], RELEASE("box_0")).status, 0);
  assert.equal(op.helper(["claim", "1"], CLAIM("box_1")).status, 0);
  writeFileSync(join(op.state, "boot"), "BOOT-HELD-OP\n");
  assert.equal(op.helper(["release", "1"], `${RELEASE("box_1")}restart-after=2\n`).status, 0);
  assert.equal(count(op, "shutdown -r now"), 0);
  assert.equal(op.file("/var/db/bb-box/last-restart"), "boot=BOOT-HELD-OP\ngeneration=1\n");
  assert.deepEqual(parseStatus(op.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 1 });
});

test("first run after helper upgrade has unknown count, restarts once, status writes nothing, operator reset counts, bad number exits 2, and timeout fails (144)", async () => {
  const mac = readyMac();
  rmSync(join(mac.root, "var/db/bb-box/last-restart"));
  const before = parseStatus(mac.helper(["status"]).stdout).mac?.restart;
  assert.deepEqual(before, { can: true, boxes: null });
  assert.equal(mac.file("/var/db/bb-box/last-restart"), null);

  assert.equal(mac.helper(["claim", "0"], CLAIM("box_0")).status, 0);
  mac.clock(4000);
  assert.deepEqual(mac.helper(["release", "0"], `${RELEASE("box_0")}restart-after=30\n`), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  await waitForCall(mac, "shutdown -r now");
  writeFileSync(join(mac.state, "boot"), "BOOT-KNOWN\n");
  mac.setConsole("bbx-1");
  assert.deepEqual(mac.helper(["release", "0"], `${RELEASE("box_0")}restart-after=30\n`), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 0 });

  assert.equal(mac.helper(["reset"]).status, 0);
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 1 });

  writeFileSync(join(mac.state, "boot"), "BOOT-STATUS-READONLY\n");
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 0 });
  assert.equal(mac.file("/var/db/bb-box/last-restart"), "boot=BOOT-KNOWN\ngeneration=1\n");

  for (const bad of ["abc", "-1", "1.5", "", "1001"]) {
    assert.equal(mac.helper(["release", "2"], `${RELEASE("box_x")}restart-after=${bad}\n`).status, EXIT.usage, `release bad=${bad}`);
    assert.equal(mac.helper(["reset"], `restart-after=${bad}\n`).status, EXIT.usage, `reset bad=${bad}`);
  }
  assert.equal(mac.helper(["claim", "2"], `${CLAIM("box_x")}restart-after=5\n`).status, EXIT.usage);

  const stuck = lentMac();
  stuck.clock(5000);
  assert.deepEqual(stuck.helper(["release", "0"], `${RELEASE()}restart-after=1\n`), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  await waitForCall(stuck, "shutdown -r now");
  writeFileSync(join(stuck.state, "boot"), "BOOT-STUCK-NEW\n");
  stuck.clock(5480);
  assert.deepEqual(stuck.helper(["release", "0"], `${RELEASE()}restart-after=1\n`), {
    status: 1,
    stdout: "",
    stderr: "The Mac did not sign bbx-1 in, even when it restarted. Check that FileVault is off and that the automatic login is bbx-1.\n",
  });
});

test("planned restart requires a new boot ID even if the next user is already at the console, and reports when the Mac did not restart (144)", async () => {
  const preSigned = lentMac();
  preSigned.clock(6000);
  preSigned.setConsole("bbx-1");
  assert.deepEqual(preSigned.helper(["release", "0"], `${RELEASE()}restart-after=1\n`), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  assert.match(preSigned.file("/var/db/bb-box/signin") ?? "", /^boot=6F0E2A1C-0000-4000-8000-000000000001$/m);
  await waitForCall(preSigned, "shutdown -r now");
  assert.equal(preSigned.file("/var/db/bb-box/generation"), "0\n");

  preSigned.clock(6020);
  assert.deepEqual(preSigned.helper(["release", "0"], RELEASE()), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  assert.equal(preSigned.file("/var/db/bb-box/generation"), "0\n");
  await pause(2200);
  assert.equal(count(preSigned, "shutdown -r now"), 1);

  writeFileSync(join(preSigned.state, "boot"), "\n");
  preSigned.clock(6030);
  assert.deepEqual(preSigned.helper(["release", "0"], RELEASE()), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  assert.equal(preSigned.file("/var/db/bb-box/generation"), "0\n");

  writeFileSync(join(preSigned.state, "boot"), "BOOT-AFTER-PRESIGNED\n");
  assert.deepEqual(preSigned.helper(["release", "0"], RELEASE()), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(preSigned.file("/var/db/bb-box/signs-in-by"), null);

  const neverBooted = lentMac();
  neverBooted.clock(7000);
  assert.deepEqual(neverBooted.helper(["release", "0"], `${RELEASE()}restart-after=1\n`), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  await waitForCall(neverBooted, "shutdown -r now");
  neverBooted.setConsole("bbx-1");
  neverBooted.clock(7020);
  assert.deepEqual(neverBooted.helper(["release", "0"], RELEASE()), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  assert.equal(neverBooted.file("/var/db/bb-box/generation"), "0\n");
  neverBooted.clock(7480);
  assert.deepEqual(neverBooted.helper(["release", "0"], RELEASE()), {
    status: 1,
    stdout: "",
    stderr: "The Mac did not restart within 480 seconds.\n",
  });
  assert.equal(neverBooted.file("/var/db/bb-box/signin"), null);
});

test("setup-mac.sh notes the unknown-count restart only when restart.can is yes (144)", () => {
  const unknownCan = setupMac();
  mkdirSync(join(unknownCan.root, "var/db/bb-box"), { recursive: true });
  writeFileSync(join(unknownCan.root, "var/db/bb-box/generation"), "5\n");
  const canResult = unknownCan.setup(["--key", KEY, "--name", "m1", "--address", "192.0.2.30"]);
  assert.equal(canResult.status, 0, canResult.stderr);
  assert.match(canResult.stdout, /The next reset restarts the whole Mac once/);

  const unknownCannot = setupMac();
  mkdirSync(join(unknownCannot.root, "var/db/bb-box"), { recursive: true });
  writeFileSync(join(unknownCannot.root, "var/db/bb-box/generation"), "5\n");
  writeFileSync(join(unknownCannot.state, "boot"), "\n");
  const cannotResult = unknownCannot.setup(["--key", KEY, "--name", "m1", "--address", "192.0.2.30"]);
  assert.equal(cannotResult.status, 0, cannotResult.stderr);
  assert.doesNotMatch(cannotResult.stdout, /The next reset restarts the whole Mac once/);

  const fresh = setupMac();
  const freshResult = fresh.setup(["--key", KEY, "--name", "m1", "--address", "192.0.2.30"]);
  assert.equal(freshResult.status, 0, freshResult.stderr);
  assert.doesNotMatch(freshResult.stdout, /The next reset restarts the whole Mac once/);
});

test("first operator reset after an idle reboot counts toward restart-after (144)", async () => {
  const mac = readyMac();
  writeFileSync(join(mac.state, "boot"), "BOOT-IDLE-REBOOT\n");
  assert.deepEqual(mac.helper(["reset"]), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(mac.file("/var/db/bb-box/generation"), "1\n");
  assert.deepEqual(parseStatus(mac.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 1 });

  assert.equal(mac.helper(["claim", "1"], CLAIM("box_1")).status, 0);
  const second = mac.helper(["release", "1"], `${RELEASE("box_1")}restart-after=2\n`);
  assert.deepEqual(second, { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  await waitForCall(mac, "shutdown -r now");
});

test("an interrupted reset after a completed planned restart does not restart the Mac a second time (144)", async () => {
  const mac = lentMac();
  mac.clock(8000);
  assert.deepEqual(mac.helper(["release", "0"], `${RELEASE()}restart-after=1\n`), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  await waitForCall(mac, "shutdown -r now");

  writeFileSync(join(mac.state, "boot"), "BOOT-AFTER-INTERRUPTED\n");
  mac.setConsole("bbx-1");
  const pauseFile = join(mac.state, "hidpi-started");
  const pauseFlag = join(mac.state, "flags", "hidpi-pause");
  writeFileSync(pauseFlag, "");
  writeFileSync(
    join(mac.root, "usr/local/bin/bb-box-display"),
    `#!/bin/sh\nif [ -e "${pauseFlag}" ]; then\n  : >"${pauseFile}"\n  sleep 30\nfi\n`,
    { mode: 0o755 },
  );

  const resumed = mac.start(["reset"]);
  const startedWait = Date.now() + 10_000;
  while (!existsSync(pauseFile) && Date.now() < startedWait) await pause(25);
  assert.equal(existsSync(pauseFile), true);
  assert.equal(mac.file("/var/db/bb-box/generation"), "0\n");
  assert.equal(mac.file("/var/db/bb-box/resetting") !== null, true);
  process.kill(-resumed.pid!, "SIGKILL");
  await new Promise((resolve) => resumed.once("exit", resolve));

  rmSync(pauseFlag, { force: true });
  const retried = mac.helper(["release", "0"], `${RELEASE()}restart-after=1\n`);
  assert.deepEqual(retried, { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(mac.file("/var/db/bb-box/signin"), null);
  assert.equal(mac.file("/var/db/bb-box/resetting"), null);
  assert.equal(mac.file("/var/db/bb-box/signs-in-by"), null);
  await pause(2200);
  assert.equal(count(mac, "shutdown -r now"), 1);
});

test("a planned restart is not saved before cleanup finishes, so a retry decides afresh and a reboot during cleanup starts the count again (144)", { skip: process.getuid?.() === 0 && "root removes any file" }, async () => {
  const lockedReset = (options: { gen?: number; dropLastRestart?: boolean; restartAfter?: number } = {}) => {
    const mac = readyMac();
    const gen = options.gen ?? 0;
    for (let i = 0; i < gen; i++) {
      assert.equal(mac.helper(["claim", String(i)], CLAIM(`box_${i}`)).status, 0);
      assert.equal(mac.helper(["release", String(i)], RELEASE(`box_${i}`)).status, 0);
    }
    assert.equal(mac.helper(["claim", String(gen)], CLAIM(`box_${gen}`)).status, 0);
    if (options.dropLastRestart) rmSync(join(mac.root, "var/db/bb-box/last-restart"));
    const locked = join(mac.root, "private/var/locked-cleanup");
    mkdirSync(locked);
    writeFileSync(join(locked, "file"), "left\n");
    mac.own("/private/var/locked-cleanup/file", 70000 + gen);
    chmodSync(locked, 0o555);
    try {
      const failed = mac.helper(["release", String(gen)], `${RELEASE(`box_${gen}`)}restart-after=${options.restartAfter ?? 30}\n`);
      assert.equal(failed.status, 1);
      assert.equal(mac.file("/var/db/bb-box/signin"), null);
    } finally {
      chmodSync(locked, 0o755);
    }
    return mac;
  };

  const op = lockedReset({ dropLastRestart: true });
  assert.deepEqual(op.helper(["reset"]), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  await pause(2200);
  assert.equal(count(op, "shutdown -r now"), 0);

  const fv = lockedReset({ dropLastRestart: true });
  fv.flag("filevault-on");
  assert.deepEqual(fv.helper(["reset"], "install=inst_a\nrestart-after=30\n"), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  await pause(2200);
  assert.equal(count(fv, "shutdown -r now"), 0);

  const noBoot = lockedReset({ dropLastRestart: true });
  writeFileSync(join(noBoot.state, "boot"), "\n");
  assert.deepEqual(noBoot.helper(["reset"], "install=inst_a\nrestart-after=30\n"), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  await pause(2200);
  assert.equal(count(noBoot, "shutdown -r now"), 0);

  const same = lockedReset({ dropLastRestart: true });
  same.clock(9000);
  assert.deepEqual(same.helper(["reset"], "install=inst_a\nrestart-after=30\n"), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  assert.match(same.file("/var/db/bb-box/signin") ?? "", /^since=9000$/m);
  assert.match(same.file("/var/db/bb-box/signin") ?? "", /^planned=1$/m);
  await waitForCall(same, "shutdown -r now");
  writeFileSync(join(same.state, "boot"), "BOOT-AFTER-RETRY\n");
  same.setConsole("bbx-1");
  assert.deepEqual(same.helper(["reset"], "install=inst_a\nrestart-after=30\n"), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  await pause(2200);
  assert.equal(count(same, "shutdown -r now"), 1);

  const rebooted = lockedReset({ gen: 2, restartAfter: 3 });
  writeFileSync(join(rebooted.state, "boot"), "BOOT-CLEANUP-REBOOT\n");
  rebooted.setConsole("root");
  assert.deepEqual(rebooted.helper(["reset"], "install=inst_a\nrestart-after=3\n"), { status: 0, stdout: "generation=3\nreleased=yes\n", stderr: "" });
  assert.deepEqual(parseStatus(rebooted.helper(["status"]).stdout).mac?.restart, { can: true, boxes: 0 });
  await pause(2200);
  assert.equal(count(rebooted, "shutdown -r now"), 0);
});

test("done=1 counts only while the next user is at the console, and otherwise signs them in by first_way (144)", async () => {
  const mac = lentMac();
  mac.clock(10000);
  assert.deepEqual(mac.helper(["release", "0"], `${RELEASE()}restart-after=1\n`), { status: EXIT.restoring, stdout: "signin=restart\n", stderr: "" });
  await waitForCall(mac, "shutdown -r now");

  writeFileSync(join(mac.state, "boot"), "BOOT-DONE-SIGNED-OUT\n");
  mac.setConsole("bbx-1");
  const pauseFile = join(mac.state, "hidpi-started");
  const pauseFlag = join(mac.state, "flags", "hidpi-pause");
  writeFileSync(pauseFlag, "");
  writeFileSync(
    join(mac.root, "usr/local/bin/bb-box-display"),
    `#!/bin/sh\nif [ -e "${pauseFlag}" ]; then\n  : >"${pauseFile}"\n  sleep 30\nfi\n`,
    { mode: 0o755 },
  );
  const resumed = mac.start(["reset"]);
  const startedWait = Date.now() + 10_000;
  while (!existsSync(pauseFile) && Date.now() < startedWait) await pause(25);
  assert.equal(existsSync(pauseFile), true);
  process.kill(-resumed.pid!, "SIGKILL");
  await new Promise((resolve) => resumed.once("exit", resolve));
  rmSync(pauseFlag, { force: true });
  assert.match(mac.file("/var/db/bb-box/signin") ?? "", /^done=1$/m);

  mac.setConsole("root");
  mac.flag("loginwindow-waits");
  const kicks = count(mac, "launchctl kickstart");
  const retried = mac.helper(["release", "0"], `${RELEASE()}restart-after=1\n`);
  assert.deepEqual(retried, { status: EXIT.restoring, stdout: "signin=loginwindow\n", stderr: "" });
  assert.equal(count(mac, "launchctl kickstart"), kicks + 1);
  assert.match(mac.file("/var/db/bb-box/signin") ?? "", /^method=loginwindow$/m);
  assert.doesNotMatch(mac.file("/var/db/bb-box/signin") ?? "", /^planned=1$/m);
  await pause(2200);
  assert.equal(count(mac, "shutdown -r now"), 1);

  mac.setConsole("bbx-1");
  assert.deepEqual(mac.helper(["release", "0"], `${RELEASE()}restart-after=1\n`), { status: 0, stdout: "generation=1\nreleased=yes\n", stderr: "" });
  assert.equal(mac.file("/var/db/bb-box/signs-in-by"), "loginwindow\n");
});
