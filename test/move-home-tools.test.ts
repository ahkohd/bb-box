import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { userInfo } from "node:os";
import { scopedStorage } from "../src/backends/index.ts";
import type { Backend } from "../src/backends/types.ts";
import { BY_COMMAND } from "../src/core/box-log.ts";
import { Boxes, OPERATOR, type BoxRecord } from "../src/core/boxes.ts";
import type { GeneralConfig } from "../src/core/config.ts";
import { OLD_TOOLS_READS_AT_ONCE, OLD_TOOLS_UNREAD_WAIT_MS, moveWords, parseMove } from "../src/core/home-tools.ts";
import type { BbBox } from "../src/plugin/setup.ts";
import { oldToolsChecks, toolsCommands } from "../src/plugin/tools-cli.ts";
import { FAKE_KINDS, FakeBackend } from "./fake-backend.ts";
import { MemoryStorage, tempDir } from "./helpers.ts";
import { COMMAND, THREAD as SNAPSHOT_THREAD, readyBox, standing, world as snapshotWorld, type World } from "./snapshot-world.ts";

const GUEST = fileURLToPath(new URL("../setup/proxmox-lxc/template/guest/", import.meta.url));
const SCRIPT = join(GUEST, "move-home-tools.sh");
const TOOL_ARCH = process.arch === "arm64" ? "arm64" : "x86_64";
const CODEX_TARGET = TOOL_ARCH === "arm64" ? "aarch64-unknown-linux-musl" : "x86_64-unknown-linux-musl";
const TEST_RUNS_AS_ROOT = userInfo().uid === 0;
const USER = TEST_RUNS_AS_ROOT ? "nobody" : userInfo().username;
const BOX_USER_UID = TEST_RUNS_AS_ROOT ? 65534 : userInfo().uid;
const THREAD = "thr_tools";
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const SETTINGS = [".claude/settings.json", ".claude.json", ".codex/config.toml", ".codex/auth.json", ".pi/agent/auth.json"];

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

const FAKE_CURL = `#!/bin/bash
out='' url=''
while [ $# -gt 0 ]; do
  case $1 in -o) out=$2; shift ;; --*-time | --connect-timeout | --speed-limit | --retry) shift ;; -*) ;; *) url=$1 ;; esac
  shift
done
echo "$url" >>"$FAKE_DOWNLOADED"
cp "$FAKE_DOWNLOADS/\${url##*/}" "$out"
[ -z "\${FAKE_CURL_HANGS:-}" ] || { : >"$FAKE_CURL_HANGS"; exec sleep 60; }
`;

function program(path: string, says: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\necho '${says}'\n`, { mode: 0o755 });
}

function sha(file: string): string {
  return execFileSync("sha256sum", [file], { encoding: "utf8" }).split(/\s+/)[0]!;
}

interface OldBox {
  readonly root: string;
  readonly home: string;
  readonly prefix: string;
  readonly bindir: string;
  readonly pins: string;
  readonly downloaded: string;
  readonly tmp: string;
  readonly env: NodeJS.ProcessEnv;
  run(mode: "check" | "move", env?: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string };
  settings(): Record<string, string>;
  tree(): string[];
  downloads(): string[];
  leftovers(): string[];
}

function oldBox(options: { readonly claudeSha?: string } = {}): OldBox {
  const root = tempDir("move-home-tools");
  const home = join(root, "home", "box");
  const prefix = join(root, "opt", "bb-box-tools");
  const bindir = join(root, "usr", "local", "bin");
  const stubs = join(root, "stubs");
  const downloads = join(root, "downloads");
  const downloaded = join(root, "downloaded");
  const tmp = join(root, "tmp");
  for (const dir of [home, prefix, bindir, stubs, downloads, tmp]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(stubs, "runuser"), '#!/bin/sh\n[ "$1" != -u ] || shift 2\n[ "$1" != -- ] || shift\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(join(stubs, "getent"), `#!/bin/sh\necho "$2:x:1000:1000::${home}:/bin/bash"\n`, { mode: 0o755 });
  writeFileSync(join(stubs, "curl"), FAKE_CURL, { mode: 0o755 });
  writeFileSync(join(stubs, "id"), `#!/bin/sh\ncase "$1" in -un) echo ${USER} ;; -u) echo ${BOX_USER_UID} ;; *) exec /usr/bin/id "$@" ;; esac\n`, { mode: 0o755 });
  writeFileSync(downloaded, "");
  program(join(home, ".local", "bin", "npm"), "");
  writeFileSync(join(home, ".local", "bin", "npm"), FAKE_NPM, { mode: 0o755 });

  program(join(prefix, "claude-code-2.1.0", "claude"), "2.1.0 (Claude Code)");
  program(join(prefix, "codex-0.166.0", "bin", "codex"), "codex-cli 0.166.0");
  program(join(prefix, "pi-1.3.0", "pi"), "1.3.0");
  program(join(prefix, "gh-2.0.0", "bin", "gh"), "gh 2.0.0");
  symlinkSync(join(prefix, "claude-code-2.1.0", "claude"), join(bindir, "claude"));
  symlinkSync(join(prefix, "codex-0.166.0", "bin", "codex"), join(bindir, "codex"));
  symlinkSync(join(prefix, "pi-1.3.0", "pi"), join(bindir, "pi"));
  symlinkSync(join(prefix, "gh-2.0.0", "bin", "gh"), join(bindir, "gh"));
  for (const file of SETTINGS) {
    mkdirSync(dirname(join(home, file)), { recursive: true });
    writeFileSync(join(home, file), `the person's own ${file}\n`, { mode: 0o600 });
  }

  program(join(downloads, "claude"), "2.1.341 (Claude Code)");
  const codex = join(root, "codex-src");
  program(join(codex, "bin", "codex"), "codex-cli 0.175.0");
  program(join(codex, "bin", "codex-code-mode-host"), "");
  writeFileSync(join(codex, "codex-package.json"), JSON.stringify({ version: "0.175.0", target: CODEX_TARGET }));
  execFileSync("tar", ["-czf", join(downloads, `codex-package-${CODEX_TARGET}.tar.gz`), "-C", codex, "bin", "codex-package.json"]);
  const pi = join(root, "pi-src", "package");
  program(join(pi, "dist", "cli.js"), "1.9.0");
  writeFileSync(join(pi, "package.json"), JSON.stringify({ name: PI_PACKAGE, version: "1.9.0", bin: { pi: "dist/cli.js" } }));
  execFileSync("tar", ["-czf", join(downloads, "pi-coding-agent-1.9.0.tgz"), "-C", join(root, "pi-src"), "package"]);

  const pin = (name: string, version: string, url: string, layout: string) => ({ name, version, arch: TOOL_ARCH, url, sha256: sha(join(downloads, url.split("/").at(-1)!)), home: layout });
  const pins = join(root, "pins.json");
  writeFileSync(
    pins,
    JSON.stringify({
      tools: [
        { name: "gh", version: "2.0.0", arch: TOOL_ARCH, url: "https://example.com/gh.tar.gz", sha256: "0".repeat(64), strip: 1, links: { gh: "bin/gh" } },
        { ...pin("claude-code", "2.1.341", "https://example.com/2.1.341/claude", "claude-native"), ...(options.claudeSha ? { sha256: options.claudeSha } : {}) },
        pin("codex", "0.175.0", `https://example.com/codex-package-${CODEX_TARGET}.tar.gz`, "codex-standalone"),
        pin("pi", "1.9.0", `https://registry.npmjs.org/${PI_PACKAGE}/-/pi-coding-agent-1.9.0.tgz`, "npm-global"),
      ],
    }),
  );
  const env = { ...process.env, PATH: `${stubs}:${process.env.PATH}`, BB_BOX_ROOT: root, TMPDIR: tmp, FAKE_DOWNLOADS: downloads, FAKE_DOWNLOADED: downloaded };
  const stage = join(root, "var", "cache", "bb-box", "move-tools");
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() && !entry.isSymbolicLink() ? [`${relative(root, path)}/`, ...walk(path)] : [`${relative(root, path)}${entry.isSymbolicLink() ? ` -> ${readlinkSync(path)}` : ""}`];
    });
  return {
    root,
    home,
    prefix,
    bindir,
    pins,
    downloaded,
    tmp,
    env,
    run: (mode, more = {}) => spawnSync("bash", [SCRIPT, mode, pins, USER], { env: { ...env, ...more }, encoding: "utf8" }),
    settings: () => Object.fromEntries(SETTINGS.map((file) => [file, `${readFileSync(join(home, file), "utf8")} ${lstatSync(join(home, file)).mtimeMs}`])),
    tree: () => walk(root).filter((path) => !path.startsWith("downloaded")),
    downloads: () => readFileSync(downloaded, "utf8").split("\n").filter(Boolean),
    leftovers: () => [...readdirSync(tmp).map((name) => join(tmp, name)), ...(existsSync(stage) ? [stage] : [])],
  };
}

function lines(stdout: string, type: string): string[] {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith(`${type}\t`))
    .map((line) => line.split("\t").slice(1).join(" "));
}

const run = (box: OldBox, command: string) => execFileSync(join(box.home, ".local", "bin", command), ["--version"], { encoding: "utf8" }).trim();

test("move-home-tools.sh installs Claude Code, Codex and Pi in the box user's home from the pins, removes the links and old copies, and keeps their settings (#1583)", () => {
  const box = oldBox();
  const settings = box.settings();
  const moved = box.run("move");
  assert.equal(moved.status, 0, moved.stderr);
  assert.deepEqual(lines(moved.stdout, "tool"), [
    `claude-code installed 2.1.341 ${box.home}/.local/share/claude/versions/2.1.341`,
    `codex installed 0.175.0 ${box.home}/.codex/packages/standalone/releases/0.175.0-${CODEX_TARGET}/bin/codex`,
    `pi installed 1.9.0 ${box.home}/.local/lib/node_modules/${PI_PACKAGE}/dist/cli.js`,
  ]);
  assert.deepEqual([run(box, "claude"), run(box, "codex"), run(box, "pi")], ["2.1.341 (Claude Code)", "codex-cli 0.175.0", "1.9.0"]);
  assert.deepEqual(lines(moved.stdout, "shadow"), ["claude-code", "codex", "pi"].map((name) => `${name} removed ${box.bindir}/${name === "claude-code" ? "claude" : name}`));
  assert.deepEqual(lines(moved.stdout, "old"), [`claude-code removed ${box.prefix}/claude-code-2.1.0`, `codex removed ${box.prefix}/codex-0.166.0`, `pi removed ${box.prefix}/pi-1.3.0`]);
  assert.deepEqual(readdirSync(box.bindir), ["gh"], "the other root-owned tools stay");
  assert.deepEqual(readdirSync(box.prefix), ["gh-2.0.0"]);
  assert.deepEqual(box.settings(), settings, "each tool's settings and sign-ins are untouched");
  assert.equal(box.downloads().length, 3);

  const before = box.tree();
  const again = box.run("move");
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(lines(again.stdout, "tool"), [
    `claude-code kept 2.1.341 ${box.home}/.local/share/claude/versions/2.1.341`,
    `codex kept 0.175.0 ${box.home}/.codex/packages/standalone/releases/0.175.0-${CODEX_TARGET}/bin/codex`,
    `pi kept 1.9.0 ${box.home}/.local/lib/node_modules/${PI_PACKAGE}/dist/cli.js`,
  ]);
  assert.deepEqual([...lines(again.stdout, "shadow"), ...lines(again.stdout, "old")], []);
  assert.deepEqual(box.tree(), before, "a second run changes nothing");
  assert.equal(box.downloads().length, 3, "and downloads nothing");
  assert.deepEqual(parseMove(again.stdout)?.map((move) => move.home), ["kept", "kept", "kept"]);
});

test("move-home-tools.sh keeps a tool its updater already installed, at its own version, and never downloads the pin over it (#1583)", () => {
  const box = oldBox();
  program(join(box.home, ".local", "share", "claude", "versions", "2.1.999"), "2.1.999 (Claude Code)");
  symlinkSync("../share/claude/versions/2.1.999", join(box.home, ".local", "bin", "claude"));
  const moved = box.run("move");
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(lines(moved.stdout, "tool")[0], `claude-code kept 2.1.999 ${box.home}/.local/share/claude/versions/2.1.999`);
  assert.equal(run(box, "claude"), "2.1.999 (Claude Code)", "never downgraded to the pin");
  assert.deepEqual(readdirSync(join(box.home, ".local", "share", "claude", "versions")), ["2.1.999"]);
  assert.ok(!box.downloads().some((url) => url.endsWith("/claude")), "its pin is not downloaded");
  assert.ok(lines(moved.stdout, "shadow").includes(`claude-code removed ${box.bindir}/claude`), "the root-owned link no longer shadows it");
});

test("move-home-tools.sh leaves an old copy a process runs from, and that process keeps running; a later run removes it once it has ended (#1583)", async () => {
  const box = oldBox();
  const old = join(box.prefix, "codex-0.166.0", "bin", "codex");
  copyFileSync("/bin/sleep", old);
  const running = spawn(old, ["300"], { stdio: "ignore" });
  const ended = new Promise((resolve) => running.once("exit", resolve));
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const moved = box.run("move");
    assert.equal(moved.status, 0, moved.stderr);
    assert.ok(lines(moved.stdout, "old").includes(`codex in-use ${box.prefix}/codex-0.166.0 ${running.pid} codex`), moved.stdout);
    assert.ok(existsSync(old), "the old copy stays");
    assert.doesNotThrow(() => process.kill(running.pid!, 0), "the process it runs keeps running");
    assert.equal(existsSync(join(box.bindir, "codex")), false, "its link goes, so nothing shadows the box user's copy");
    assert.equal(run(box, "codex"), "codex-cli 0.175.0");
    assert.equal(parseMove(moved.stdout)?.find((move) => move.tool === "codex")?.old[0]?.by?.pid, running.pid);
  } finally {
    running.kill();
    await ended;
  }
  const again = box.run("move");
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(lines(again.stdout, "old"), [`codex removed ${box.prefix}/codex-0.166.0`]);
  assert.deepEqual(readdirSync(box.prefix), ["gh-2.0.0"]);
});

test("move-home-tools.sh counts an old copy in use when a process maps a file from it, and leaves a tool whose updater's folder is in use (#1583)", () => {
  const box = oldBox();
  const proc = join(box.root, "proc");
  mkdirSync(join(proc, "4242"), { recursive: true });
  writeFileSync(join(proc, "4242", "maps"), `7f00-7f10 r-xp 00000000 08:01 12 ${box.prefix}/pi-1.3.0/lib/native.so\n`);
  writeFileSync(join(proc, "4242", "comm"), "pi\n");
  mkdirSync(join(proc, "4343"));
  mkdirSync(join(box.home, ".codex", "packages", "standalone", "releases", "0.180.0"), { recursive: true });
  symlinkSync(join(box.home, ".codex", "packages", "standalone", "releases", "0.180.0", "codex"), join(proc, "4343", "exe"));
  writeFileSync(join(proc, "4343", "comm"), "codex\n");
  const moved = box.run("move", { BB_BOX_PROC: proc });
  assert.equal(moved.status, 0, moved.stderr);
  assert.ok(lines(moved.stdout, "old").includes(`pi in-use ${box.prefix}/pi-1.3.0 4242 pi`), moved.stdout);
  assert.ok(existsSync(join(box.prefix, "pi-1.3.0")));
  assert.equal(lines(moved.stdout, "tool")[1], `codex busy  ${box.home}/.codex/packages/standalone 4343 codex`);
  assert.equal(readlinkSync(join(box.bindir, "codex")), join(box.prefix, "codex-0.166.0", "bin", "codex"), "a tool left as it is keeps its link and old copy");
  assert.ok(existsSync(join(box.home, ".codex", "packages", "standalone", "releases", "0.180.0")), "and its updater's folder is not replaced");
  assert.ok(!box.downloads().some((url) => url.includes("codex")));
});

test("move-home-tools.sh check says what it would do and changes nothing (#1583)", () => {
  const box = oldBox();
  const before = box.tree();
  const checked = box.run("check");
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(
    lines(checked.stdout, "tool").map((line) => line.split(" ").slice(0, 3).join(" ")),
    ["claude-code would-install 2.1.341", "codex would-install 0.175.0", "pi would-install 1.9.0"],
  );
  assert.equal(lines(checked.stdout, "shadow").length, 3);
  assert.deepEqual(lines(checked.stdout, "old"), [`claude-code would-remove ${box.prefix}/claude-code-2.1.0`, `codex would-remove ${box.prefix}/codex-0.166.0`, `pi would-remove ${box.prefix}/pi-1.3.0`]);
  assert.deepEqual(box.tree(), before);
  assert.deepEqual(box.downloads(), []);
});

test("move-home-tools.sh leaves a tool whose download does not match its pin as it was, link and old copy too (#1583)", () => {
  const box = oldBox({ claudeSha: "0".repeat(64) });
  const moved = box.run("move");
  assert.equal(moved.status, 0, moved.stderr);
  assert.match(lines(moved.stdout, "tool")[0]!, /^claude-code failed 2\.1\.341 claude-code artifact does not match its pinned SHA-256$/);
  assert.equal(readlinkSync(join(box.bindir, "claude")), join(box.prefix, "claude-code-2.1.0", "claude"));
  assert.ok(existsSync(join(box.prefix, "claude-code-2.1.0")));
  assert.equal(existsSync(join(box.home, ".local", "bin", "claude")), false);
  const words = moveWords("build-1", "linux", { machine: true }, false, parseMove(moved.stdout)!);
  assert.match(words, /Claude Code: not installed 2\.1\.341: claude-code artifact does not match its pinned SHA-256\. Its old copy stays\./);
  assert.match(words, /Next: fix what stopped it, then run bb box tools move build-1 --machine again\.$/);
  assert.deepEqual(box.leftovers(), [], "a failed run leaves none of its download in the box");
});

test("move-home-tools.sh leaves no download behind when a run is killed part way, as the next run clears it first (#1583)", async () => {
  const box = oldBox();
  const hangs = join(box.root, "curl-hangs");
  const killed = spawn("bash", [SCRIPT, "move", box.pins, USER], { env: { ...box.env, FAKE_CURL_HANGS: hangs }, stdio: "ignore", detached: true });
  const ended = new Promise((resolve) => killed.once("exit", resolve));
  for (let wait = 0; !existsSync(hangs) && wait < 200; wait++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(existsSync(hangs), "the first download started");
  process.kill(-killed.pid!, "SIGKILL");
  await ended;
  assert.notDeepEqual(box.leftovers(), [], "the killed run left its download");

  const again = box.run("move");
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(lines(again.stdout, "tool").map((line) => line.split(" ").slice(0, 2).join(" ")), ["claude-code installed", "codex installed", "pi installed"]);
  assert.deepEqual(box.leftovers(), [], "the next run removes what the killed one left");
});

function world(old: OldBox) {
  const root = tempDir("tools-world");
  const setup = join(root, "setup");
  mkdirSync(join(setup, "proxmox-lxc", "template", "guest"), { recursive: true });
  copyFileSync(old.pins, join(setup, "proxmox-lxc", "template", "pins.json"));
  for (const script of ["move-home-tools.sh", "install-home-tools.sh"]) copyFileSync(join(GUEST, script), join(setup, "proxmox-lxc", "template", "guest", script));
  const kv = new MemoryStorage();
  const backend = new FakeBackend({ root, storage: scopedStorage(kv, "backend/fake/"), kinds: [FAKE_KINDS[0]!] });
  const backends = {
    get: (id: string): Backend | null => (id === backend.id ? backend : null),
    active: (): Backend[] => [backend],
    on: (): Backend[] => [backend],
    kinds: () => backend.kinds().map((kind) => ({ kind, backend: backend as Backend })),
  };
  const boxes = new Boxes({
    kv,
    backends,
    general: async () => ({ perThreadLimit: null, enrol: false, sizes: {}, spares: {} }) as unknown as GeneralConfig,
    notify: () => {},
    thread: async () => ({ state: "live", said: "live" }),
    logError: () => {},
    setup,
  });
  return { boxes };
}

async function boxIn(state: ReturnType<typeof world>, threadId: string, old: OldBox): Promise<BoxRecord> {
  const acquired = await state.boxes.acquire({ threadId, projectId: null, kind: "linux", who: BY_COMMAND });
  const box = (await state.boxes.settled(acquired))!;
  assert.equal(box.state, "ready", box.error ?? "");
  const env = `export BB_BOX_ROOT=${old.root} FAKE_DOWNLOADS=${old.env.FAKE_DOWNLOADS} FAKE_DOWNLOADED=${old.downloaded} PATH=${old.env.PATH}\n`;
  await state.boxes.writeFile(threadId, box.id, ".config/bb-box/env", new TextEncoder().encode(env));
  return box;
}

test("bb box doctor names the boxes whose tools are still root owned, your machines first, with the command that moves them, and stops naming a box once they are moved (#1583)", async () => {
  const old = oldBox();
  const state = world(old);
  const threadBox = await boxIn(state, THREAD, old);
  const machine = await boxIn(state, OPERATOR, old);

  const found = await state.boxes.boxesWithOldTools();
  const checks = oldToolsChecks(found, Date.now());
  assert.deepEqual(
    checks.map((check) => [check.id, check.status]),
    [
      [`agent-tools.${machine.name}`, "warn"],
      [`agent-tools.${threadBox.name}`, "warn"],
    ],
  );
  assert.equal(checks[0]!.detail, `${machine.name}, one of your machines, has root-owned copies of Claude Code, Codex and Pi, as BB Box read it just now, so BB's updates of them fail there.`);
  assert.equal(checks[0]!.fix, `Run bb box tools move ${machine.name} --machine. It keeps their settings and sign-ins, and stops nothing.`);
  assert.equal(checks[1]!.fix, `Run bb box tools move ${threadBox.name} --thread ${THREAD}. It keeps their settings and sign-ins, and stops nothing.`);

  const app = { boxes: state.boxes } as unknown as BbBox;
  type CliRun = (input: { positionals: object; options: Record<string, unknown> }, ctx: object) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
  const move = (toolsCommands(app)["tools move"] as unknown as { run: CliRun }).run;
  const checked = await move({ positionals: {}, options: { all: true, check: true } }, {});
  assert.equal(checked.exitCode, 0, checked.stderr);
  assert.match(checked.stdout!, new RegExp(`^${machine.name}: changes nothing \\(--check\\)\\.\\n  Claude Code: would install 2\\.1\\.341 in the box user's home`));
  assert.match(checked.stdout!, /Next: run bb box tools move \S+ --machine to do it\.\n$/);
  assert.ok(existsSync(join(old.bindir, "codex")), "--check changes nothing");

  const moved = await move({ positionals: {}, options: { all: true } }, {});
  assert.equal(moved.exitCode, 0, moved.stderr);
  assert.match(moved.stdout!, /Codex: installed 0\.175\.0 in the box user's home, in its updater's layout at .*\. Removed the link .*\/usr\/local\/bin\/codex\. Removed the old copy .*\/opt\/bb-box-tools\/codex-0\.166\.0\./);
  assert.match(moved.stdout!, /Next: BB's Update all, or each tool's own updater run as the box user \(claude update, codex update, pi update --self\), now updates them\.\n$/);
  assert.deepEqual(
    (await state.boxes.boxesWithOldTools()).map((entry) => entry.box.name),
    [],
    "the thread's box shared the machine's fake root, so it reads as moved too once read again",
  );
  const json = await move({ positionals: { box: [machine.name] }, options: { machine: true, json: true } }, {});
  const [result] = JSON.parse(json.stdout!) as { box: string; ok: boolean; moves: { home: string }[] }[];
  assert.deepEqual([result!.box, result!.ok, result!.moves.map((one) => one.home)], [machine.name, true, ["kept", "kept", "kept"]]);
});

const WINDOWS = fileURLToPath(new URL("../setup/windows/", import.meta.url));
const WINDOWS_HARNESS = [
  "$ErrorActionPreference = 'Stop'",
  ". $env:MOVE_TOOLS",
  "$MachineCopies = $env:MACHINE_COPIES",
  "function Get-ScopedPath($scope) { (Get-Content -Raw -LiteralPath $env:FAKE_PATHS | ConvertFrom-Json).$scope }",
  "function Set-ScopedPath($scope, $value) { $paths = Get-Content -Raw -LiteralPath $env:FAKE_PATHS | ConvertFrom-Json; $paths.$scope = $value; $paths | ConvertTo-Json | Set-Content -LiteralPath $env:FAKE_PATHS }",
  "function Invoke-WebRequest($Uri, $OutFile, [switch] $UseBasicParsing) { Add-Content -LiteralPath $env:FAKE_DOWNLOADED $Uri; Copy-Item -LiteralPath (Join-Path $env:FAKE_DOWNLOADS ([IO.Path]::GetFileName(([Uri] $Uri).AbsolutePath))) $OutFile; if ($env:FAKE_DOWNLOAD_HANGS) { Set-Content -LiteralPath $env:FAKE_DOWNLOAD_HANGS ''; Start-Sleep 60 } }",
  "if ($env:FAKE_REMOVE_BREAKS) { function Remove-Item { [CmdletBinding()] param([Parameter(ValueFromPipelineByPropertyName)] [Alias('PSPath')] [string] $LiteralPath, [switch] $Recurse, [switch] $Force) process { if ($LiteralPath.StartsWith($MachineCopies) -and (Test-Path -LiteralPath $LiteralPath -PathType Container)) { $first = Get-ChildItem -LiteralPath $LiteralPath -File -Recurse | Select-Object -First 1; if ($first) { [IO.File]::Delete($first.FullName) }; throw \"a file in $LiteralPath is in use\" }; Microsoft.PowerShell.Management\\Remove-Item @PSBoundParameters } } }",
  "Move-HomeTools $env:MODE $env:PINS",
].join("\n");

function oldWindowsBox(options: { readonly claudeSha?: string } = {}) {
  const root = tempDir("move-windows-tools");
  const env = { USERPROFILE: join(root, "profile"), LOCALAPPDATA: join(root, "local"), APPDATA: join(root, "roaming"), USERNAME: "box", TMPDIR: join(root, "tmp") };
  mkdirSync(env.TMPDIR, { recursive: true });
  const machine = join(root, "bb-box-tools");
  const downloads = join(root, "downloads");
  const downloaded = join(root, "downloaded");
  const paths = join(root, "paths.json");
  writeFileSync(downloaded, "");
  for (const folder of ["claude", "codex", "pi"]) program(join(machine, folder, `${folder}.exe`), `${folder} 0.1.0`);
  const release = join(env.USERPROFILE, ".codex", "packages", "standalone", "releases", "0.180.0-x86_64-pc-windows-msvc");
  program(join(release, "bin", "codex.exe"), "codex-cli 0.180.0");
  symlinkSync(release, join(env.USERPROFILE, ".codex", "packages", "standalone", "current"));
  program(join(env.APPDATA, "npm", "pi.cmd"), "1.9.1");
  for (const file of [".claude/settings.json", ".claude.json", ".codex/config.toml", ".codex/auth.json", ".pi/agent/auth.json"]) {
    mkdirSync(dirname(join(env.USERPROFILE, file)), { recursive: true });
    writeFileSync(join(env.USERPROFILE, file), `the person's own ${file}\n`);
  }
  program(join(downloads, "claude.exe"), "2.1.341 (Claude Code)");
  const pins = join(root, "pins.json");
  writeFileSync(
    pins,
    JSON.stringify({
      tools: [
        { name: "claude-code", arch: "x86_64", version: "2.1.341", url: "https://example.com/2.1.341/win32-x64/claude.exe", sha256: options.claudeSha ?? sha(join(downloads, "claude.exe")).toUpperCase() },
        { name: "codex", arch: "x86_64", version: "0.175.0", url: "https://example.com/codex-package.tar.gz", sha256: "0".repeat(64) },
        { name: "pi", arch: "x86_64", version: "1.9.0", url: "https://example.com/pi-coding-agent-1.9.0.tgz", sha256: "0".repeat(64) },
      ],
    }),
  );
  const machinePath = ["C:\\Windows\\system32", ...["claude", "codex", "pi"].map((folder) => join(machine, folder))].join(";");
  writeFileSync(paths, JSON.stringify({ Machine: machinePath, User: "C:\\Users\\box\\bin" }));
  const harnessEnv = (mode: "check" | "move", more: NodeJS.ProcessEnv) => ({ ...process.env, ...env, MOVE_TOOLS: join(WINDOWS, "move-home-tools.ps1"), MACHINE_COPIES: machine, FAKE_PATHS: paths, FAKE_DOWNLOADS: downloads, FAKE_DOWNLOADED: downloaded, MODE: mode, PINS: pins, ...more });
  const run = (mode: "check" | "move", more: NodeJS.ProcessEnv = {}) => spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_HARNESS], { env: harnessEnv(mode, more), encoding: "utf8" });
  const start = (mode: "check" | "move", more: NodeJS.ProcessEnv = {}) => spawn("pwsh", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_HARNESS], { env: harnessEnv(mode, more), stdio: "ignore" });
  return {
    root,
    env,
    machine,
    release,
    run,
    start,
    staged: () => readdirSync(env.TMPDIR).filter((name) => name.startsWith("bb-box-") && !name.endsWith(".lock")),
    paths: () => JSON.parse(readFileSync(paths, "utf8")) as { Machine: string; User: string },
    downloads: () => readFileSync(downloaded, "utf8").split("\n").filter(Boolean),
    settings: () => [".claude/settings.json", ".claude.json", ".codex/config.toml", ".codex/auth.json", ".pi/agent/auth.json"].map((file) => readFileSync(join(env.USERPROFILE, file), "utf8")),
  };
}

test("move-home-tools.ps1 installs only what is not in its updater's layout, keeps the rest at its own version, drops the machine PATH's entries, and stops nothing (#1583)", async (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const box = oldWindowsBox();
  const settings = box.settings();
  const oldCodex = join(box.machine, "codex", "codex.exe");
  copyFileSync("/bin/sleep", oldCodex);
  const running = spawn(oldCodex, ["300"], { stdio: "ignore" });
  const ended = new Promise((resolve) => running.once("exit", resolve));
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const before = box.paths();
    const checked = box.run("check");
    assert.equal(checked.status, 0, checked.stderr);
    assert.deepEqual(lines(checked.stdout, "tool").map((line) => line.split(" ").slice(0, 3).join(" ")), ["claude-code would-install 2.1.341", "codex kept 0.180.0", "pi kept 1.9.1"]);
    assert.deepEqual(box.paths(), before, "--check changes no PATH");
    assert.deepEqual(box.downloads(), []);

    const moved = box.run("move");
    assert.equal(moved.status, 0, moved.stderr);
    const claude = join(box.env.USERPROFILE, ".local", "bin", "claude.exe");
    assert.deepEqual(lines(moved.stdout, "tool"), [
      `claude-code installed 2.1.341 ${claude}`,
      `codex kept 0.180.0 ${join(box.release, "bin", "codex.exe")}`,
      `pi kept 1.9.1 ${join(box.env.APPDATA, "npm", "pi.cmd")}`,
    ]);
    assert.deepEqual(box.downloads(), ["https://example.com/2.1.341/win32-x64/claude.exe"], "never the pins of tools their updaters installed, so never a downgrade");
    assert.equal(box.paths().Machine, "C:\\Windows\\system32", "the machine PATH's bb-box-tools entries go");
    assert.deepEqual(lines(moved.stdout, "shadow"), ["claude", "codex", "pi"].map((folder, index) => `${["claude-code", "codex", "pi"][index]} removed ${join(box.machine, folder)}`));
    const user = box.paths().User.split(";");
    for (const dir of [join(box.env.USERPROFILE, ".local", "bin"), join(box.env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin"), join(box.env.LOCALAPPDATA, "bb-box", "codex-elevated"), join(box.env.APPDATA, "npm")]) {
      assert.ok(user.includes(dir), `${dir} is on the user PATH`);
    }
    assert.ok(existsSync(join(box.env.LOCALAPPDATA, "bb-box", "codex-elevated", "codex.ps1")), "the elevated fallback for a Codex it kept");
    assert.deepEqual(lines(moved.stdout, "old"), [`claude-code removed ${join(box.machine, "claude")}`, `codex in-use ${join(box.machine, "codex")} ${running.pid} codex.exe`, `pi removed ${join(box.machine, "pi")}`]);
    assert.doesNotThrow(() => process.kill(running.pid!, 0), "the Codex running from the old copy keeps running");
    assert.ok(existsSync(oldCodex));
    assert.deepEqual(box.settings(), settings, "each tool's settings and sign-ins are untouched");

    const elevatedWritten = lstatSync(join(box.env.LOCALAPPDATA, "bb-box", "codex-elevated", "codex.ps1")).mtimeMs;
    const again = box.run("move");
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(lines(again.stdout, "tool").map((line) => line.split(" ").slice(0, 2).join(" ")), ["claude-code kept", "codex kept", "pi kept"]);
    assert.deepEqual(lines(again.stdout, "old"), [`codex in-use ${join(box.machine, "codex")} ${running.pid} codex.exe`]);
    assert.equal(box.downloads().length, 1, "a second run downloads nothing");
    assert.ok(lstatSync(join(box.env.LOCALAPPDATA, "bb-box", "codex-elevated", "codex.ps1")).mtimeMs === elevatedWritten, "nor writes the elevated fallback again");
  } finally {
    running.kill();
    await ended;
  }
  const last = box.run("move");
  assert.equal(last.status, 0, last.stderr);
  assert.deepEqual(lines(last.stdout, "old"), [`codex removed ${join(box.machine, "codex")}`]);
  assert.deepEqual(readdirSync(box.machine), []);
});

function boxFile(state: World, box: BoxRecord, file: string, text: string): void {
  const path = join(state.root, "fake", box.guest!.ref, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

test("bb box doctor reads a box again after a snapshot restore, which can bring its old copies back (#1583)", async () => {
  const state = snapshotWorld();
  const box = await readyBox(state);
  const oldCopy = join(state.root, "fake", box.guest!.ref, "fsroot", "opt", "bb-box-tools", "codex-0.166.0");
  boxFile(state, box, ".config/bb-box/env", 'export BB_BOX_ROOT="$HOME/fsroot"\n');
  mkdirSync(oldCopy, { recursive: true });
  await state.snapshots.take(COMMAND, box, standing(box), { name: "old layout" });
  rmSync(oldCopy, { recursive: true });
  assert.deepEqual(await state.boxes.boxesWithOldTools(), [], "read once without old copies");

  const answer = await state.snapshots.restore(COMMAND, box, standing(box), "old layout");
  assert.equal(answer.operation.state, "done");
  assert.ok(existsSync(oldCopy), "the restore brought the old copy back");
  boxFile(state, box, ".config/bb-box/env", 'export BB_BOX_ROOT="$HOME/fsroot"\n');
  assert.deepEqual(
    (await state.boxes.boxesWithOldTools()).map((found) => [found.box.name, found.tools]),
    [[box.name, ["codex"]]],
  );
});

test("bb box doctor waits before it reads again a box that did not answer, so one silent box does not slow each check (#1583)", async () => {
  const state = snapshotWorld();
  const box = await readyBox(state);
  const reads = join(state.root, "reads");
  boxFile(state, box, ".config/bb-box/env", `echo read >>${reads}; exit 7\n`);
  const readCount = () => (existsSync(reads) ? readFileSync(reads, "utf8").split("\n").filter(Boolean).length : 0);

  assert.deepEqual(await state.boxes.boxesWithOldTools(), []);
  assert.equal(readCount(), 1);
  state.tick(OLD_TOOLS_UNREAD_WAIT_MS - 60_000);
  assert.deepEqual(await state.boxes.boxesWithOldTools(), []);
  assert.equal(readCount(), 1, "not read again within the wait");

  boxFile(state, box, ".config/bb-box/env", `echo read >>${reads}; export BB_BOX_ROOT="$HOME/fsroot"\n`);
  mkdirSync(join(state.root, "fake", box.guest!.ref, "fsroot", "opt", "bb-box-tools", "pi-1.3.0"), { recursive: true });
  state.tick(60_000);
  assert.deepEqual((await state.boxes.boxesWithOldTools()).map((found) => found.tools), [["pi"]], "read again once the wait is over");
  assert.equal(readCount(), 2);
});

test("bb box doctor reads at most a few boxes at once (#1583)", async () => {
  const state = snapshotWorld();
  const started = join(state.root, "started");
  const release = join(state.root, "release");
  mkdirSync(started);
  const boxes = [await readyBox(state)];
  while (boxes.length < OLD_TOOLS_READS_AT_ONCE + 2) {
    const acquired = await state.boxes.acquire({ threadId: SNAPSHOT_THREAD, projectId: null, kind: "linux", who: BY_COMMAND });
    boxes.push((await state.boxes.settled(acquired))!);
  }
  for (const box of boxes) boxFile(state, box, ".config/bb-box/env", `touch ${started}/${box.name}; while [ ! -e ${release} ]; do sleep 0.05; done\n`);

  const reading = state.boxes.boxesWithOldTools();
  for (let wait = 0; readdirSync(started).length < OLD_TOOLS_READS_AT_ONCE && wait < 200; wait++) await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(readdirSync(started).length, OLD_TOOLS_READS_AT_ONCE);
  writeFileSync(release, "");
  await reading;
  assert.equal(readdirSync(started).length, boxes.length, "every box is read in the end");
});

test("bb box tools move says what --check would leave, and gives a thread's box its --thread in the next step (#1583)", () => {
  const output = ["tool\tcodex\tkept\t0.175.0\t/home/box/.local/bin/codex", "old\tcodex\tin-use\t/opt/bb-box-tools/codex-0.166.0\t4242\tcodex", "moved tools read"].join("\n");
  const checked = moveWords("build-1", "linux", { thread: "thr_other" }, true, parseMove(output)!);
  assert.match(checked, /Would leave the old copy \/opt\/bb-box-tools\/codex-0\.166\.0, as codex \(4242\) runs from it\./);
  assert.doesNotMatch(checked, /Left the old copy/);
  assert.match(checked, /Next: run bb box tools move build-1 --thread thr_other to do it\./);
  const moved = moveWords("build-1", "linux", { thread: "thr_other" }, false, parseMove(output)!);
  assert.match(moved, /Left the old copy \/opt\/bb-box-tools\/codex-0\.166\.0, as codex \(4242\) runs from it\./);
  assert.match(moved, /Next: run bb box tools move build-1 --thread thr_other again once those programs have ended/);
});

const hasPwsh = () => spawnSync("pwsh", ["--version"]).status === 0;

async function until(found: () => boolean): Promise<void> {
  for (let wait = 0; !found() && wait < 400; wait++) await new Promise((resolve) => setTimeout(resolve, 50));
}

test("move-home-tools.ps1 downloads a file whose SHA-256 does not match its pin once, not again and again (#1583)", (t) => {
  if (!hasPwsh()) return t.skip("pwsh is not installed");
  const box = oldWindowsBox({ claudeSha: "0".repeat(64) });
  const moved = box.run("move");
  assert.equal(moved.status, 0, moved.stderr);
  assert.match(lines(moved.stdout, "tool")[0]!, /^claude-code failed 2\.1\.341 https:\/\/example\.com\/2\.1\.341\/win32-x64\/claude\.exe does not match its pinned SHA-256$/);
  assert.deepEqual(box.downloads(), ["https://example.com/2.1.341/win32-x64/claude.exe"]);
  assert.ok(existsSync(join(box.machine, "claude", "claude.exe")), "its old copy stays");
});

test("move-home-tools.ps1 leaves no download behind when a run is killed part way, as the next run clears it first (#1583)", async (t) => {
  if (!hasPwsh()) return t.skip("pwsh is not installed");
  const box = oldWindowsBox();
  const hangs = join(box.root, "download-hangs");
  const killed = box.start("move", { FAKE_DOWNLOAD_HANGS: hangs });
  const ended = new Promise((resolve) => killed.once("exit", resolve));
  await until(() => existsSync(hangs));
  assert.ok(existsSync(hangs), "the download started");
  killed.kill("SIGKILL");
  await ended;
  assert.notDeepEqual(box.staged(), [], "the killed run left its download");

  const again = box.run("move");
  assert.equal(again.status, 0, again.stderr);
  assert.equal(lines(again.stdout, "tool")[0]!.split(" ").slice(0, 2).join(" "), "claude-code installed");
  assert.deepEqual(box.staged(), [], "the next run removes what the killed one left");
});

test("move-home-tools.ps1 removes an old copy whole or leaves it whole, and a later run removes what was set aside (#1583)", (t) => {
  if (!hasPwsh()) return t.skip("pwsh is not installed");
  const box = oldWindowsBox();
  const parts = (folder: string) => (existsSync(join(box.machine, folder)) ? readdirSync(join(box.machine, folder)).sort() : null);
  program(join(box.machine, "claude", "claude-helper.dll"), "");
  const whole = { claude: parts("claude"), codex: parts("codex"), pi: parts("pi") };
  const moved = box.run("move", { FAKE_REMOVE_BREAKS: "1" });
  assert.equal(moved.status, 0, moved.stderr);
  for (const folder of ["claude", "codex", "pi"] as const) {
    const now = parts(folder);
    assert.ok(now === null || JSON.stringify(now) === JSON.stringify(whole[folder]), `${folder} is gone or whole, not ${JSON.stringify(now)}`);
  }
  assert.deepEqual(lines(moved.stdout, "old"), ["claude", "codex", "pi"].map((folder, index) => `${["claude-code", "codex", "pi"][index]} removed ${join(box.machine, folder)}`));

  const again = box.run("move");
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(readdirSync(box.machine), [], "what was set aside goes at the next run");
});

test("move-home-tools.ps1 leaves a tool whose updater's folder a program runs from, with its old copy and machine PATH entry (#1583)", async (t) => {
  if (!hasPwsh()) return t.skip("pwsh is not installed");
  const box = oldWindowsBox();
  const versions = join(box.env.USERPROFILE, ".local", "share", "claude", "versions");
  mkdirSync(versions, { recursive: true });
  const ownClaude = join(versions, "2.1.300");
  copyFileSync("/bin/sleep", ownClaude);
  const running = spawn(ownClaude, ["300"], { stdio: "ignore" });
  const ended = new Promise((resolve) => running.once("exit", resolve));
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const moved = box.run("move");
    assert.equal(moved.status, 0, moved.stderr);
    assert.equal(lines(moved.stdout, "tool")[0], `claude-code busy  ${versions} ${join(box.env.USERPROFILE, ".local", "bin", "claude.exe")} ${running.pid} 2.1.300`);
    assert.deepEqual(box.downloads(), [], "nothing is installed over it");
    assert.ok(existsSync(join(box.machine, "claude", "claude.exe")), "its old copy stays");
    assert.ok(box.paths().Machine.split(";").includes(join(box.machine, "claude")), "and its machine PATH entry");
    assert.doesNotThrow(() => process.kill(running.pid!, 0), "the program keeps running");
  } finally {
    running.kill();
    await ended;
  }
});

test("home-tools.ps1 -LeaveRunning refuses to replace a program that runs, and leaves it running (#1583)", async (t) => {
  if (!hasPwsh()) return t.skip("pwsh is not installed");
  const box = oldWindowsBox();
  const claude = join(box.env.USERPROFILE, ".local", "bin", "claude.exe");
  mkdirSync(dirname(claude), { recursive: true });
  copyFileSync("/bin/sleep", claude);
  const before = sha(claude);
  const running = spawn(claude, ["300"], { stdio: "ignore" });
  const ended = new Promise((resolve) => running.once("exit", resolve));
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const file = join(box.root, "downloads", "claude.exe");
    const install = "$ErrorActionPreference = 'Stop'; . $env:HOME_TOOLS; try { Install-HomeTool -Name claude-code -File $env:FILE -Version 2.1.341 -LeaveRunning } catch { \"refused: $_\" }";
    const ran = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", install], { env: { ...process.env, ...box.env, HOME_TOOLS: join(WINDOWS, "home-tools.ps1"), FILE: file }, encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout.trim(), `refused: claude.exe (${running.pid}) runs from ${claude}, so it is left as it was`);
    assert.doesNotThrow(() => process.kill(running.pid!, 0), "the program keeps running");
    assert.equal(sha(claude), before, "and its file is not replaced");
  } finally {
    running.kill();
    await ended;
  }
});
