import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ACCESS_CHECK_EXITS, accessCheck, envScript } from "../src/core/in-box.ts";
import { READER_SOURCE, READER_TYPE } from "../src/core/windows-access.ts";
import { fakeDaemon, tempDir } from "./helpers.ts";

const PARENT = "host-daemon/dist/daemon-bundle";
const DAEMON_PATH = "/home/box/.bb-machines/bb.example.com/npm/lib/node_modules/bb-app/host-daemon/dist/daemon-bundle.mjs";
const WORKER_COMMAND = "/opt/bb-box-tools/node-24.21.0/bin/node --use-system-ca --use-env-proxy /app/bb-provider-bridge-worker.mjs";

interface MatchCase {
  readonly label: string;
  readonly command: string;
  readonly matches: boolean;
}

const UNIX_CASES: readonly MatchCase[] = [
  { label: "direct daemon path", command: DAEMON_PATH, matches: true },
  { label: "direct daemon path with options", command: `${DAEMON_PATH} --port 38888`, matches: true },
  { label: "node without options", command: `node ${DAEMON_PATH}`, matches: true },
  { label: "full path node without options", command: `/usr/local/bin/node ${DAEMON_PATH}`, matches: true },
  { label: "node with BB 0.52 network options", command: `node --use-system-ca --use-env-proxy ${DAEMON_PATH}`, matches: true },
  { label: "full path node with BB 0.52 network options", command: `/opt/bb-box-tools/node-24.21.0/bin/node --use-system-ca --use-env-proxy ${DAEMON_PATH}`, matches: true },
  { label: "node with --require separate value", command: `node --require /x/hook.js ${DAEMON_PATH}`, matches: true },
  { label: "node with -r, --import, --loader, -C, --conditions, --env-file", command: `node -r /x/a.js --import /x/b.mjs --loader /x/c.mjs -C development --conditions production --env-file /x/.env --env-file-if-exists /x/.env.local ${DAEMON_PATH}`, matches: true },
  { label: "node with equals option", command: `node --max-old-space-size=4096 ${DAEMON_PATH}`, matches: true },
  { label: "node with options before and after daemon path", command: `node --use-system-ca ${DAEMON_PATH} --some-daemon-option value`, matches: true },
  { label: "node with end-of-options separator", command: `node --use-system-ca -- ${DAEMON_PATH}`, matches: true },
  { label: "node with underscore option alias", command: `node --use_system_ca --use_env_proxy ${DAEMON_PATH}`, matches: true },
  { label: "node with unknown boolean option", command: `node --future-flag ${DAEMON_PATH}`, matches: true },
  { label: "node with unknown value option", command: `node --future-opt /x/val ${DAEMON_PATH}`, matches: true },
  { label: "node with unknown value option and known flag", command: `node --future-opt /x/val --use-system-ca ${DAEMON_PATH}`, matches: true },
  { label: "node with unknown equals option", command: `node --future-opt=val ${DAEMON_PATH}`, matches: true },
  { label: "unknown boolean option followed by other script and daemon path trades for no missed daemon", command: `node --future-flag other.js ${DAEMON_PATH}`, matches: true },
  { label: "grep mentioning daemon path", command: `grep ${DAEMON_PATH}`, matches: false },
  { label: "tail -f mentioning daemon path", command: `tail -f ${DAEMON_PATH}`, matches: false },
  { label: "vim mentioning daemon path", command: `vim ${DAEMON_PATH}`, matches: false },
  { label: "cat mentioning daemon path", command: `cat ${DAEMON_PATH}`, matches: false },
  { label: "sh -c running node with daemon path", command: `sh -c "node ${DAEMON_PATH}"`, matches: false },
  { label: "bash -c mentioning daemon path", command: `bash -c 'echo ${DAEMON_PATH}'`, matches: false },
  { label: "awk carrying parent argument", command: `awk -v parent=${PARENT} '{ print $0 }'`, matches: false },
  { label: "node running other script with daemon path arg", command: `node other.js ${DAEMON_PATH}`, matches: false },
  { label: "node with known flag and other script with daemon path arg", command: `node --use-system-ca other.js ${DAEMON_PATH}`, matches: false },
  { label: "node with --require taking daemon path and running other script", command: `node --require ${DAEMON_PATH} other.js`, matches: false },
  { label: "node with --require= taking daemon path and running other script", command: `node --require=${DAEMON_PATH} other.js`, matches: false },
  { label: "node -e with daemon path arg", command: `node -e "console.log(1)" ${DAEMON_PATH}`, matches: false },
  { label: "node --eval= with daemon path arg", command: `node --eval=1 ${DAEMON_PATH}`, matches: false },
  { label: "node -p with daemon path arg", command: `node -p "1+1" ${DAEMON_PATH}`, matches: false },
  { label: "node -pe with daemon path arg", command: `node -pe "1+1" ${DAEMON_PATH}`, matches: false },
  { label: "node --print with daemon path arg", command: `node --print "1+1" ${DAEMON_PATH}`, matches: false },
  { label: "node -c checking daemon path", command: `node -c ${DAEMON_PATH}`, matches: false },
  { label: "node --check checking daemon path", command: `node --check ${DAEMON_PATH}`, matches: false },
  { label: "node --use-system-ca --check checking daemon path", command: `node --use-system-ca --check ${DAEMON_PATH}`, matches: false },
  { label: "node reading stdin with daemon path arg", command: `node - ${DAEMON_PATH}`, matches: false },
  { label: "node with unknown value option then other script", command: `node --future-opt /x/val other.js ${DAEMON_PATH}`, matches: false },
  { label: "node with unknown equals option then other script", command: `node --future-opt=val other.js ${DAEMON_PATH}`, matches: false },
];

function makeFakePs(mode: "linux" | "macos", commandLine: string, workerPid = process.pid) {
  const dir = tempDir(`fake-ps-${mode}`);
  const plain =
    mode === "linux"
      ? `    1     0      5000 /sbin/init\n  500     1       100 ${commandLine}\n${String(workerPid).padStart(5)}   500        10 ${WORKER_COMMAND}\n`
      : `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:01:40 ${commandLine}\n  501   500      00:10 ${WORKER_COMMAND}\n`;
  const checkOnly = `${commandLine}\n`;
  const envOut = `  501 ${WORKER_COMMAND} FOO=value-from-worker\n`;
  writeFileSync(join(dir, "plain"), plain);
  writeFileSync(join(dir, "check"), checkOnly);
  writeFileSync(join(dir, "env"), envOut);
  writeFileSync(
    join(dir, "ps"),
    `#!/bin/sh
case " $* " in
  *" -E "*) cat '${dir}/env' ;;
  *" -o pid= "*) cat '${dir}/plain' ;;
  *" -o command= "*) cat '${dir}/check' ;;
  *) cat '${dir}/plain' ;;
esac
`,
    { mode: 0o755 },
  );
  return dir;
}

test("Linux accessLoader and accessCheck match real Node daemons with options, without options, and with --require", async (t) => {
  const hook = join(tempDir("hook"), "hook.cjs");
  writeFileSync(hook, "");
  const cases: readonly { readonly label: string; readonly nodeArgs?: readonly string[] }[] = [
    { label: "BB 0.52 default options" },
    { label: "BB 0.45 without options", nodeArgs: [] },
    { label: "separate value option --require", nodeArgs: ["--require", hook] },
  ];
  for (const item of cases) {
    const daemon = await fakeDaemon([{ FOO: "value-one" }], { nodeArgs: item.nodeArgs });
    t.after(daemon.stop);
    const dir = tempDir("live-env");
    writeFileSync(join(dir, "env"), envScript("linux", {}, { names: ["FOO"], parent: daemon.parent }));
    const loaded = spawnSync("sh", ["-c", '. ./env && printf %s "${FOO-unset}"'], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
    assert.equal(loaded.status, 0, `${item.label}: ${loaded.stderr}`);
    assert.equal(loaded.stdout, "value-one", item.label);
    const checked = spawnSync("sh", ["-c", accessCheck("linux", { names: ["FOO"], parent: daemon.parent })!], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
    assert.equal(checked.status, ACCESS_CHECK_EXITS.waiting, `${item.label}: accessCheck sees daemon`);
  }
});

test("Linux accessLoader and accessCheck follow the daemon matching rule across positive and negative ps lines", async (t) => {
  const worker = await fakeDaemon([{ FOO: "value-from-worker" }], { nodeArgs: [] });
  t.after(worker.stop);
  const workerPid = worker.workers()[0]!;
  const envDir = tempDir("linux-match-env");
  writeFileSync(join(envDir, "env"), envScript("linux", {}, { names: ["FOO"], parent: PARENT }));
  const checkScript = accessCheck("linux", { names: ["FOO"], parent: PARENT })!;

  for (const item of UNIX_CASES) {
    const psDir = makeFakePs("linux", item.command, workerPid);
    const env = { PATH: `${psDir}:${process.env.PATH ?? "/usr/bin:/bin"}` };
    const loaded = spawnSync("sh", ["-c", '. ./env && printf %s "${FOO-unset}"'], { cwd: envDir, encoding: "utf8", env });
    assert.equal(loaded.status, 0, `${item.label}: ${loaded.stderr}`);
    assert.equal(loaded.stdout, item.matches ? "value-from-worker" : "unset", `linux accessLoader: ${item.label}`);

    const check = spawnSync("sh", ["-c", checkScript], { encoding: "utf8", env });
    assert.equal(
      check.status,
      item.matches ? ACCESS_CHECK_EXITS.waiting : ACCESS_CHECK_EXITS.noDaemon,
      `linux accessCheck: ${item.label}`,
    );
  }
});

test("macOS macAccessLoader and accessCheck follow the daemon matching rule on recorded macOS ps output", () => {
  const envDir = tempDir("macos-match-env");
  writeFileSync(join(envDir, "env"), envScript("macos", {}, { names: ["FOO"], parent: PARENT }));
  const checkScript = accessCheck("macos", { names: ["FOO"], parent: PARENT })!;

  for (const item of UNIX_CASES) {
    const psDir = makeFakePs("macos", item.command);
    const env = { PATH: `${psDir}:${process.env.PATH ?? "/usr/bin:/bin"}` };
    const loaded = spawnSync("sh", ["-c", '. ./env && printf %s "${FOO-unset}"'], { cwd: envDir, encoding: "utf8", env });
    assert.equal(loaded.status, 0, `macOS loader ${item.label}: ${loaded.stderr}`);
    assert.equal(loaded.stdout, item.matches ? "value-from-worker" : "unset", `macOS loader: ${item.label}`);

    const checked = spawnSync("sh", ["-c", checkScript], { encoding: "utf8", env });
    assert.equal(
      checked.status,
      item.matches ? ACCESS_CHECK_EXITS.waiting : ACCESS_CHECK_EXITS.noDaemon,
      `macOS accessCheck: ${item.label}`,
    );
  }
});

test("Windows C# IsDaemonArgs compiles and follows the same rule with backslashes, spaces, and case-insensitive paths", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const winDaemon = "C:\\Users\\My User\\.bb-machines\\bb.example.com\\npm\\node_modules\\bb-app\\host-daemon\\dist\\daemon-bundle.mjs";
  const cases: readonly { readonly label: string; readonly args: readonly string[]; readonly matches: boolean }[] = [
    { label: "direct exe path with spaces", args: ["C:\\Program Files\\BB\\host-daemon\\dist\\daemon-bundle.exe"], matches: true },
    { label: "node.exe without options", args: ["node.exe", winDaemon], matches: true },
    { label: "full path node.exe with spaces and BB 0.52 options", args: ["C:\\Program Files\\nodejs\\NODE.EXE", "--use-system-ca", "--use-env-proxy", winDaemon], matches: true },
    { label: "node.exe with --require path containing spaces", args: ["C:\\Program Files\\nodejs\\node.exe", "--require", "C:\\My Hooks\\hook.js", winDaemon], matches: true },
    { label: "node.exe with value options", args: ["node.exe", "-r", "a.js", "--import", "b.mjs", "--loader", "c.mjs", "-C", "dev", "--conditions", "prod", "--env-file", ".env", winDaemon], matches: true },
    { label: "node.exe with equals option", args: ["node.exe", "--max-old-space-size=4096", winDaemon], matches: true },
    { label: "node.exe with daemon options after script", args: ["node.exe", "--use-system-ca", winDaemon, "--some-daemon-option", "value"], matches: true },
    { label: "node.exe with -- separator", args: ["node.exe", "--use-system-ca", "--", winDaemon], matches: true },
    { label: "node.exe with unknown boolean option", args: ["node.exe", "--future-flag", winDaemon], matches: true },
    { label: "node.exe with unknown value option", args: ["node.exe", "--future-opt", "C:\\some\\val", winDaemon], matches: true },
    { label: "node.exe with unknown equals option", args: ["node.exe", "--future-opt=val", winDaemon], matches: true },
    { label: "unknown boolean option followed by other script and daemon path", args: ["node.exe", "--future-flag", "other.js", winDaemon], matches: true },
    { label: "findstr mentioning daemon path", args: ["findstr.exe", winDaemon], matches: false },
    { label: "cmd.exe running node with daemon path", args: ["cmd.exe", "/c", `node "${winDaemon}"`], matches: false },
    { label: "powershell.exe carrying daemon path", args: ["powershell.exe", "-Command", `echo '${winDaemon}'`], matches: false },
    { label: "node.exe running other script with daemon path arg", args: ["node.exe", "other.js", winDaemon], matches: false },
    { label: "node.exe with known flag and other script", args: ["node.exe", "--use-system-ca", "other.js", winDaemon], matches: false },
    { label: "node.exe --require taking daemon path and running other script", args: ["node.exe", "--require", winDaemon, "other.js"], matches: false },
    { label: "node.exe -e with daemon path", args: ["node.exe", "-e", "console.log(1)", winDaemon], matches: false },
    { label: "node.exe -p with daemon path", args: ["node.exe", "-p", "1+1", winDaemon], matches: false },
    { label: "node.exe --check with daemon path", args: ["node.exe", "--check", winDaemon], matches: false },
    { label: "node.exe with unknown value option then other script", args: ["node.exe", "--future-opt", "val", "other.js", winDaemon], matches: false },
  ];

  const dir = tempDir("win-cs");
  const csPath = join(dir, "reader.cs");
  const casesPath = join(dir, "cases.json");
  const scriptPath = join(dir, "check.ps1");
  writeFileSync(csPath, READER_SOURCE);
  writeFileSync(casesPath, JSON.stringify(cases));
  writeFileSync(
    scriptPath,
    `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath $args[0])
$cases = Get-Content -Raw -LiteralPath $args[1] | ConvertFrom-Json
$results = @()
foreach ($c in $cases) {
  $got = [${READER_TYPE}]::IsDaemonArgs([string[]]$c.args, '${PARENT}')
  $results += [pscustomobject]@{ label = $c.label; expected = [bool]$c.matches; got = [bool]$got }
}
$results | ConvertTo-Json -Compress
`,
  );
  const out = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", scriptPath, csPath, casesPath], { encoding: "utf8" });
  const results = JSON.parse(out) as { label: string; expected: boolean; got: boolean }[];
  assert.equal(results.length, cases.length);
  for (const row of results) {
    assert.equal(row.got, row.expected, `Windows IsDaemonArgs: ${row.label}`);
  }
});
