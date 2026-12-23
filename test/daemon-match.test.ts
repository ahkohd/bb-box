import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { ACCESS_CHECK_EXITS, accessCheck, accessSetup, envScript } from "../src/core/in-box.ts";
import { ACCESS_LOADED_VAR, HOLDER_MARK, HOLDER_MARK_VALUE } from "../src/core/holder-mark.ts";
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

  const collectScript = join(dir, "collect.ps1");
  writeFileSync(
    collectScript,
    `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath $args[0])
$partial = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
$partial['GH_TOKEN'] = 'tok'
$partial['GIT_AUTHOR_NAME'] = 'stale'
$gotPartial = [${READER_TYPE}]::Collect($partial, [string[]]@('GH_TOKEN'), [string[]]@('GIT_AUTHOR_EMAIL,GIT_AUTHOR_NAME,GIT_COMMITTER_EMAIL,GIT_COMMITTER_NAME'))
$full = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
$full['GH_TOKEN'] = 'tok'
$full['GIT_AUTHOR_NAME'] = 'author'
$full['GIT_AUTHOR_EMAIL'] = 'a@example.com'
$full['GIT_COMMITTER_NAME'] = 'committer'
$full['GIT_COMMITTER_EMAIL'] = 'c@example.com'
$gotFull = [${READER_TYPE}]::Collect($full, [string[]]@('GH_TOKEN'), [string[]]@('GIT_AUTHOR_EMAIL,GIT_AUTHOR_NAME,GIT_COMMITTER_EMAIL,GIT_COMMITTER_NAME'))
[pscustomobject]@{ partial = @($gotPartial); full = @($gotFull) } | ConvertTo-Json -Compress
`,
  );
  const collectOut = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", collectScript, csPath], { encoding: "utf8" });
  const collected = JSON.parse(collectOut) as { partial: string[]; full: string[] };
  assert.deepEqual(collected.partial, ["GH_TOKEN", "tok"]);
  assert.deepEqual(collected.full, [
    "GH_TOKEN",
    "tok",
    "GIT_AUTHOR_EMAIL",
    "a@example.com",
    "GIT_AUTHOR_NAME",
    "author",
    "GIT_COMMITTER_EMAIL",
    "c@example.com",
    "GIT_COMMITTER_NAME",
    "committer",
  ]);
});

test("Linux loader prefers the newest marked holder over newer workers, respects an empty marked holder, and enforces allOf groups", async (t) => {
  const GIT_GROUP = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
  const daemon = await fakeDaemon([
    { GH_TOKEN: "holder-old", [HOLDER_MARK]: HOLDER_MARK_VALUE },
    { GH_TOKEN: "worker-newer", GIT_AUTHOR_NAME: "stale-author" },
  ]);
  t.after(daemon.stop);

  const envDir = tempDir("linux-holder-pref");
  writeFileSync(
    join(envDir, "env"),
    envScript("linux", {}, { names: ["GH_TOKEN"], allOf: [GIT_GROUP], parent: daemon.parent }),
  );
  const runLoader = (shell: string) => {
    const out = spawnSync(
      shell,
      ["-c", '. ./env && printf "%s|%s|%s" "${GH_TOKEN:-unset}" "${GIT_AUTHOR_NAME:-unset}" "${GIT_COMMITTER_EMAIL:-unset}"'],
      { cwd: envDir, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
    );
    assert.equal(out.status, 0, `${shell}: ${out.stderr}`);
    return out.stdout;
  };

  const shells = ["sh", "bash", "zsh"].filter((shell) => spawnSync(shell, ["-c", ":"]).status === 0);
  for (const shell of shells) {
    assert.equal(runLoader(shell), "holder-old|unset|unset", `${shell}: marked holder beats newer worker`);
  }

  const newerHolderStarted = daemon.start({ GH_TOKEN: "holder-new", [HOLDER_MARK]: HOLDER_MARK_VALUE });
  for (let i = 0; i < 100 && !newerHolderStarted(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const findHolderPid = (token: string) =>
    Number(
      execFileSync(
        "sh",
        [
          "-c",
          `for p in /proc/[0-9]*/environ; do grep -qz '^${HOLDER_MARK}=${HOLDER_MARK_VALUE}$' "$p" 2>/dev/null && grep -qz '^GH_TOKEN=${token}$' "$p" 2>/dev/null && { echo "$p"; break; }; done`,
        ],
        { encoding: "utf8" },
      )
        .trim()
        .split("/")[2],
    );
  const oldHolderPid = findHolderPid("holder-old");
  const newHolderPid = findHolderPid("holder-new");
  const agedPsDir = tempDir("linux-aged-holders");
  writeFileSync(
    join(agedPsDir, "plain"),
    `    1     0      5000 /sbin/init\n  500     1       200 node ${DAEMON_PATH}\n${String(oldHolderPid).padStart(5)}   500       100 sleep 1800\n${String(newHolderPid).padStart(5)}   500         5 sleep 1800\n`,
  );
  writeFileSync(join(agedPsDir, "ps"), `#!/bin/sh\ncat '${agedPsDir}/plain'\n`, { mode: 0o755 });
  const agedEnvDir = tempDir("linux-aged-env");
  writeFileSync(join(agedEnvDir, "env"), envScript("linux", {}, { names: ["GH_TOKEN"], allOf: [GIT_GROUP], parent: PARENT }));
  const agedRun = spawnSync(
    "sh",
    ["-c", '. ./env && printf "%s|%s|%s" "${GH_TOKEN:-unset}" "${GIT_AUTHOR_NAME:-unset}" "${GIT_COMMITTER_EMAIL:-unset}"'],
    { cwd: agedEnvDir, encoding: "utf8", env: { PATH: `${agedPsDir}:${process.env.PATH ?? "/usr/bin:/bin"}` } },
  );
  assert.equal(agedRun.status, 0, agedRun.stderr);
  assert.equal(agedRun.stdout, "holder-new|unset|unset", "newest marked holder beats older marked holder");

  const emptyHolderDaemon = await fakeDaemon([
    { GH_TOKEN: "worker-newer", GIT_AUTHOR_NAME: "stale-author" },
    { [HOLDER_MARK]: HOLDER_MARK_VALUE },
  ]);
  t.after(emptyHolderDaemon.stop);
  const emptyHolderDir = tempDir("linux-empty-holder");
  writeFileSync(
    join(emptyHolderDir, "env"),
    envScript("linux", {}, { names: ["GH_TOKEN"], allOf: [GIT_GROUP], parent: emptyHolderDaemon.parent }),
  );
  const emptyHolderRun = spawnSync(
    "sh",
    ["-c", '. ./env && printf "%s|%s|%s" "${GH_TOKEN:-unset}" "${GIT_AUTHOR_NAME:-unset}" "${GIT_COMMITTER_EMAIL:-unset}"'],
    { cwd: emptyHolderDir, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  assert.equal(emptyHolderRun.status, 0, emptyHolderRun.stderr);
  assert.equal(emptyHolderRun.stdout, "unset|unset|unset", "empty marked holder overrides worker rather than falling back");

  const noHolderDaemon = await fakeDaemon([
    { GH_TOKEN: "worker-only", GIT_AUTHOR_NAME: "stale-single-git" },
  ]);
  t.after(noHolderDaemon.stop);
  const fallbackDir = tempDir("linux-fallback");
  writeFileSync(
    join(fallbackDir, "env"),
    envScript("linux", {}, { names: ["GH_TOKEN"], allOf: [GIT_GROUP], parent: noHolderDaemon.parent }),
  );
  const partialFallback = spawnSync(
    "sh",
    ["-c", '. ./env && printf "%s|%s" "${GH_TOKEN:-unset}" "${GIT_AUTHOR_NAME:-unset}"'],
    { cwd: fallbackDir, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  assert.equal(partialFallback.status, 0, partialFallback.stderr);
  assert.equal(partialFallback.stdout, "worker-only|unset", "worker fallback drops incomplete allOf group");

  const fullGroupStarted = noHolderDaemon.start({
    GH_TOKEN: "worker-full",
    GIT_AUTHOR_NAME: "author",
    GIT_AUTHOR_EMAIL: "author@example.com",
    GIT_COMMITTER_NAME: "committer",
    GIT_COMMITTER_EMAIL: "committer@example.com",
  });
  for (let i = 0; i < 100 && !fullGroupStarted(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const fullFallback = spawnSync(
    "sh",
    ["-c", '. ./env && printf "%s|%s|%s" "${GH_TOKEN:-unset}" "${GIT_AUTHOR_NAME:-unset}" "${GIT_COMMITTER_EMAIL:-unset}"'],
    { cwd: fallbackDir, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  assert.equal(fullFallback.status, 0, fullFallback.stderr);
  assert.equal(fullFallback.stdout, "worker-full|author|committer@example.com", "worker fallback exports complete allOf group");
});

test("macOS loader prefers the newest marked holder, respects an empty marked holder, and enforces allOf under bash, zsh, and one-true-awk", () => {
  const GIT_GROUP = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
  const envDir = tempDir("macos-holder-pref");
  writeFileSync(
    join(envDir, "env"),
    envScript("macos", {}, { names: ["GH_TOKEN"], allOf: [GIT_GROUP], parent: PARENT }),
  );

  const runScenario = (plain: string, envOut: string, awkBin?: string) => {
    const binDir = tempDir("macos-fake-bin");
    writeFileSync(join(binDir, "plain"), plain);
    writeFileSync(join(binDir, "env"), envOut);
    writeFileSync(
      join(binDir, "ps"),
      `#!/bin/sh
case " $* " in
  *" -E "*) cat '${binDir}/env' ;;
  *) cat '${binDir}/plain' ;;
esac
`,
      { mode: 0o755 },
    );
    if (awkBin) {
      writeFileSync(join(binDir, "awk"), `#!/bin/sh\nexec '${awkBin}' "$@"\n`, { mode: 0o755 });
    }
    const shells = ["sh", "bash", "zsh"].filter((shell) => spawnSync(shell, ["-c", ":"]).status === 0);
    const outputs: string[] = [];
    for (const shell of shells) {
      const run = spawnSync(
        shell,
        ["-c", '. ./env && printf "%s|%s|%s" "${GH_TOKEN:-unset}" "${GIT_AUTHOR_NAME:-unset}" "${GIT_COMMITTER_EMAIL:-unset}"'],
        { cwd: envDir, encoding: "utf8", env: { PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}` } },
      );
      assert.equal(run.status, 0, `${shell} (${awkBin ?? "default awk"}): ${run.stderr}`);
      outputs.push(run.stdout);
    }
    for (const value of outputs) assert.equal(value, outputs[0]);
    return outputs[0]!;
  };

  const awks: (string | undefined)[] = [undefined];
  const oneTrueAwk = spawnSync("sh", ["-c", "command -v original-awk"], { encoding: "utf8" }).stdout.trim();
  if (oneTrueAwk) awks.push(oneTrueAwk);

  for (const awkBin of awks) {
    assert.equal(
      runScenario(
        `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:05:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      01:00 sleep 2147483647\n  502   500      00:05 ${WORKER_COMMAND}\n`,
        `  501 sleep 2147483647 ${HOLDER_MARK}=${HOLDER_MARK_VALUE} GH_TOKEN=holder-old\n  502 ${WORKER_COMMAND} GH_TOKEN=worker-new GIT_AUTHOR_NAME=stale\n`,
        awkBin,
      ),
      "holder-old|unset|unset",
      `marked holder beats newer worker (${awkBin ?? "default"})`,
    );

    assert.equal(
      runScenario(
        `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:05:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      01:00 sleep 2147483647\n  502   500      00:02 sleep 2147483647\n  503   500      00:01 ${WORKER_COMMAND}\n`,
        `  501 sleep 2147483647 ${HOLDER_MARK}=${HOLDER_MARK_VALUE} GH_TOKEN=holder-old\n  502 sleep 2147483647 ${HOLDER_MARK}=${HOLDER_MARK_VALUE} GH_TOKEN=holder-new\n  503 ${WORKER_COMMAND} GH_TOKEN=worker-new\n`,
        awkBin,
      ),
      "holder-new|unset|unset",
      `newest marked holder wins (${awkBin ?? "default"})`,
    );

    assert.equal(
      runScenario(
        `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:05:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      00:10 sleep 2147483647\n  502   500      00:05 ${WORKER_COMMAND}\n`,
        `  501 sleep 2147483647 ${HOLDER_MARK}=${HOLDER_MARK_VALUE} PATH=/usr/bin\n  502 ${WORKER_COMMAND} GH_TOKEN=worker-stale\n`,
        awkBin,
      ),
      "unset|unset|unset",
      `empty marked holder suppresses worker fallback (${awkBin ?? "default"})`,
    );

    assert.equal(
      runScenario(
        `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:05:00 node --use-system-ca ${DAEMON_PATH}\n  502   500      00:05 ${WORKER_COMMAND}\n`,
        `  502 ${WORKER_COMMAND} GH_TOKEN=worker-only GIT_AUTHOR_NAME=stale-author\n`,
        awkBin,
      ),
      "worker-only|unset|unset",
      `worker fallback omits incomplete allOf group (${awkBin ?? "default"})`,
    );

    assert.equal(
      runScenario(
        `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:05:00 node --use-system-ca ${DAEMON_PATH}\n  502   500      00:05 ${WORKER_COMMAND}\n`,
        `  502 ${WORKER_COMMAND} GH_TOKEN=worker-full GIT_AUTHOR_NAME=author GIT_AUTHOR_EMAIL=a@example.com GIT_COMMITTER_NAME=committer GIT_COMMITTER_EMAIL=c@example.com\n`,
        awkBin,
      ),
      "worker-full|author|c@example.com",
      `worker fallback exports complete allOf group (${awkBin ?? "default"})`,
    );

    assert.equal(
      runScenario(
        `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:05:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      00:02 (sleep)\n  502   500      01:00 ${WORKER_COMMAND}\n`,
        `  501 (sleep)\n  502 ${WORKER_COMMAND} GH_TOKEN=from-worker\n`,
        awkBin,
      ),
      "from-worker|unset|unset",
      `zombie holder falls back to worker (${awkBin ?? "default"})`,
    );

    assert.equal(
      runScenario(
        `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:05:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      00:02 sleep 1800\n  502   500      01:00 ${WORKER_COMMAND}\n`,
        `  501 sleep 1800\n  502 ${WORKER_COMMAND} GH_TOKEN=from-worker\n`,
        awkBin,
      ),
      "from-worker|unset|unset",
      `unreadable holder environment falls back to worker (${awkBin ?? "default"})`,
    );

    assert.equal(
      runScenario(
        `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:05:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      00:02 sleep 1800\n  502   500      01:00 ${WORKER_COMMAND}\n`,
        `  502 ${WORKER_COMMAND} GH_TOKEN=from-worker\n`,
        awkBin,
      ),
      "from-worker|unset|unset",
      `holder that ended before ps -E falls back to worker (${awkBin ?? "default"})`,
    );
  }
});

test("Linux loader falls back to BB workers when a holder is killed, becomes a zombie, has an unreadable environment, or expires on its own", async (t) => {
  const daemon = await fakeDaemon([{ GH_TOKEN: "from-worker" }]);
  t.after(daemon.stop);
  const envDir = tempDir("linux-dead-holder");
  writeFileSync(join(envDir, "env"), envScript("linux", {}, { names: ["GH_TOKEN"], parent: daemon.parent }));
  const load = (extraPath?: string) => {
    const out = spawnSync("sh", ["-c", '. ./env && printf %s "${GH_TOKEN:-unset}"'], {
      cwd: envDir,
      encoding: "utf8",
      env: { PATH: extraPath ? `${extraPath}:${process.env.PATH ?? "/usr/bin:/bin"}` : (process.env.PATH ?? "/usr/bin:/bin") },
    });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout;
  };

  const holderStarted = daemon.start({ GH_TOKEN: "from-holder", [HOLDER_MARK]: HOLDER_MARK_VALUE });
  for (let i = 0; i < 100 && !holderStarted(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(load(), "from-holder");

  const holderPid = Number(
    execFileSync(
      "sh",
      [
        "-c",
        `for p in /proc/[0-9]*/environ; do grep -qz '^${HOLDER_MARK}=${HOLDER_MARK_VALUE}$' "$p" 2>/dev/null && grep -qz '^GH_TOKEN=from-holder$' "$p" 2>/dev/null && { echo "$p"; break; }; done`,
      ],
      { encoding: "utf8" },
    )
      .trim()
      .split("/")[2],
  );
  assert.ok(Number.isInteger(holderPid) && holderPid > 1);
  process.kill(holderPid, "SIGKILL");
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(holderPid, 0);
    } catch {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(load(), "from-worker", "killed holder falls back to worker");

  const workerPid = daemon.workers()[0]!;
  const psDir = tempDir("linux-unreadable-ps");
  const unreadablePlain = `    1     0      5000 /sbin/init\n  500     1       100 node ${DAEMON_PATH}\n999999   500         1 sleep 1800\n${String(workerPid).padStart(5)}   500       100 ${WORKER_COMMAND}\n`;
  writeFileSync(join(psDir, "plain"), unreadablePlain);
  writeFileSync(join(psDir, "ps"), `#!/bin/sh\ncat '${psDir}/plain'\n`, { mode: 0o755 });
  const unreadableEnvDir = tempDir("linux-unreadable-env");
  writeFileSync(join(unreadableEnvDir, "env"), envScript("linux", {}, { names: ["GH_TOKEN"], parent: PARENT }));
  const unreadableRun = spawnSync("sh", ["-c", '. ./env && printf %s "${GH_TOKEN:-unset}"'], {
    cwd: unreadableEnvDir,
    encoding: "utf8",
    env: { PATH: `${psDir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
  });
  assert.equal(unreadableRun.status, 0, unreadableRun.stderr);
  assert.equal(unreadableRun.stdout, "from-worker", "unreadable holder environ falls back to worker");

  const zombieDaemonScript = join(tempDir("zombie-daemon"), "daemon-bundle.mjs");
  writeFileSync(
    zombieDaemonScript,
    `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
spawn("perl", ["-e", 'if (fork() == 0) { exec("env", "${HOLDER_MARK}=${HOLDER_MARK_VALUE}", "GH_TOKEN=from-zombie", "true") } sleep 60'], {
  env: { PATH: process.env.PATH, GH_TOKEN: "from-worker-with-zombie" },
  stdio: "ignore",
});
writeFileSync(${JSON.stringify(`${zombieDaemonScript}.ready`)}, "");
setInterval(() => {}, 60000);
`,
  );
  const zombieDaemon = spawn(process.execPath, [zombieDaemonScript], { detached: true, stdio: "ignore", env: { PATH: process.env.PATH } });
  t.after(() => {
    try {
      process.kill(-zombieDaemon.pid!, "SIGKILL");
    } catch {}
  });
  let sawZombie = false;
  for (let i = 0; i < 120 && !sawZombie; i++) {
    const rows = execFileSync("ps", ["-eo", "pid=,ppid=,stat="], { encoding: "utf8" })
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length >= 3);
    const workers = new Set(rows.filter(([, ppid]) => Number(ppid) === zombieDaemon.pid).map(([pid]) => Number(pid)));
    sawZombie = rows.some(([, ppid, stat]) => workers.has(Number(ppid)) && stat!.startsWith("Z"));
    if (!sawZombie) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(sawZombie, true, "zombie child exists below daemon");
  const zombieEnvDir = tempDir("zombie-env");
  writeFileSync(join(zombieEnvDir, "env"), envScript("linux", {}, { names: ["GH_TOKEN"], parent: zombieDaemonScript }));
  const zombieRun = spawnSync("sh", ["-c", '. ./env && printf %s "${GH_TOKEN:-unset}"'], {
    cwd: zombieEnvDir,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  assert.equal(zombieRun.status, 0, zombieRun.stderr);
  assert.equal(zombieRun.stdout, "from-worker-with-zombie", "zombie holder falls back to worker");

  const expiringDaemonScript = join(tempDir("expiring-daemon"), "daemon-bundle.mjs");
  writeFileSync(
    expiringDaemonScript,
    `import { spawn } from "node:child_process";
spawn("sleep", ["300"], { env: { PATH: process.env.PATH, GH_TOKEN: "from-worker-after-expiry" }, stdio: "ignore" });
spawn("sleep", ["1"], { env: { PATH: process.env.PATH, ${HOLDER_MARK}: ${JSON.stringify(HOLDER_MARK_VALUE)}, GH_TOKEN: "from-expiring-holder" }, stdio: "ignore" });
setInterval(() => {}, 60000);
`,
  );
  const expiringDaemon = spawn(process.execPath, [expiringDaemonScript], { detached: true, stdio: "ignore", env: { PATH: process.env.PATH } });
  t.after(() => {
    try {
      process.kill(-expiringDaemon.pid!, "SIGKILL");
    } catch {}
  });
  const expiringEnvDir = tempDir("expiring-env");
  writeFileSync(join(expiringEnvDir, "env"), envScript("linux", {}, { names: ["GH_TOKEN"], parent: expiringDaemonScript }));
  const readExpiring = () => {
    const run = spawnSync("sh", ["-c", '. ./env && printf %s "${GH_TOKEN:-unset}"'], {
      cwd: expiringEnvDir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  let sawExpiring = false;
  for (let i = 0; i < 40 && !sawExpiring; i++) {
    if (readExpiring() === "from-expiring-holder") sawExpiring = true;
    else await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(sawExpiring, true, "short-lived holder wins while alive");
  let fellBack = false;
  for (let i = 0; i < 80 && !fellBack; i++) {
    if (readExpiring() === "from-worker-after-expiry") fellBack = true;
    else await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fellBack, true, "unrenewed holder exits on its own and loader falls back to worker");
});

test("Linux loader rescans during an overlapping 15-minute holder renewal and never restores the worker startup value", async (t) => {
  const workDir = tempDir("linux-renewal-race");
  const daemonScript = join(workDir, "daemon-bundle.mjs");
  const accessModule = resolve("src/host/access.ts");
  const statusFile = join(workDir, "status.txt");
  const cmdFile = join(workDir, "cmd.txt");
  writeFileSync(
    daemonScript,
    `import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { accessHandlers } from ${JSON.stringify(accessModule)};

const worker = spawn("sleep", ["300"], {
  env: { PATH: process.env.PATH, DEMO_VAR: "initial" },
  stdio: "ignore",
});
let fakeNow = 1_000_000;
const renewAfterMs = 15 * 60_000;
const { handlers, dispose } = accessHandlers({ renewAfterMs, now: () => fakeNow });
const controller = new AbortController();
const ctx = {
  lifecycle: { signal: controller.signal },
  experimental_retainWorker: () => ({ dispose: async () => {} }),
};

const waitDead = async (pid) => {
  for (let i = 0; i < 200; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise((r) => setTimeout(r, 10));
  }
};

process.env.DEMO_VAR = "changed";
let current = await handlers.access({ names: ["DEMO_VAR"] }, ctx);
writeFileSync(${JSON.stringify(statusFile)}, "ready:" + current.pid);

const interval = setInterval(async () => {
  if (!existsSync(${JSON.stringify(cmdFile)})) return;
  const cmd = readFileSync(${JSON.stringify(cmdFile)}, "utf8").trim();
  rmSync(${JSON.stringify(cmdFile)}, { force: true });
  if (cmd === "stop") {
    clearInterval(interval);
    controller.abort();
    await dispose();
    try { worker.kill("SIGKILL"); } catch {}
    process.exit(0);
  }
  if (cmd.startsWith("renew:")) {
    const seq = cmd.slice(6);
    const oldPid = current.pid;
    fakeNow += renewAfterMs;
    current = await handlers.access({ names: ["DEMO_VAR"] }, ctx);
    if (oldPid) await waitDead(oldPid);
    writeFileSync(${JSON.stringify(statusFile)}, "renewed:" + seq + ":" + current.pid);
  }
}, 10);
`,
  );

  const daemon = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: "ignore",
    env: { PATH: process.env.PATH, DEMO_VAR: "initial" },
  });
  t.after(() => {
    try {
      process.kill(-daemon.pid!, "SIGKILL");
    } catch {}
  });

  const waitStatus = async (prefix: string) => {
    for (let i = 0; i < 200; i++) {
      if (existsSync(statusFile)) {
        const text = readFileSync(statusFile, "utf8").trim();
        if (text.startsWith(prefix)) return text;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for ${prefix}`);
  };

  await waitStatus("ready:");
  const envDir = join(workDir, "envdir");
  mkdirSync(envDir, { recursive: true });
  writeFileSync(join(envDir, "env"), envScript("linux", {}, { names: ["DEMO_VAR"], parent: daemonScript }));

  const clean = spawnSync("sh", ["-c", '. ./env && printf %s "${DEMO_VAR:-unset}"'], {
    cwd: envDir,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.stdout, "changed");

  const realPs = execFileSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).trim();
  for (let round = 1; round <= 3; round++) {
    const gateDir = tempDir(`linux-renewal-gate-${round}`);
    const countFile = join(gateDir, "count");
    const pausedFile = join(gateDir, "paused");
    const resumeFile = join(gateDir, "resume");
    const snapFile = join(gateDir, "snap");
    writeFileSync(
      join(gateDir, "ps"),
      `#!/bin/sh
if [ ! -f '${countFile}' ]; then
  : > '${countFile}'
  '${realPs}' "$@" > '${snapFile}'
  : > '${pausedFile}'
  while [ ! -f '${resumeFile}' ]; do sleep 0.01; done
  cat '${snapFile}'
  exit 0
fi
exec '${realPs}' "$@"
`,
      { mode: 0o755 },
    );

    const reader = spawn("sh", ["-c", '. ./env && printf %s "${DEMO_VAR:-unset}"'], {
      cwd: envDir,
      env: { PATH: `${gateDir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    reader.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    reader.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    for (let i = 0; i < 200 && !existsSync(pausedFile); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(existsSync(pausedFile), true, `round ${round}: ps captured first snapshot`);

    writeFileSync(cmdFile, `renew:${round}`);
    await waitStatus(`renewed:${round}:`);
    writeFileSync(resumeFile, "");

    const code = await new Promise<number | null>((resolveCode) => reader.on("close", resolveCode));
    assert.equal(code, 0, stderr);
    assert.equal(stdout, "changed", `round ${round}: overlapping renewal keeps changed value instead of worker startup value`);
  }
  writeFileSync(cmdFile, "stop");
});

test("macOS loader rescans when a holder renews between the two ps passes", () => {
  const envDir = tempDir("macos-renewal-race");
  writeFileSync(join(envDir, "env"), envScript("macos", {}, { names: ["DEMO_VAR"], parent: PARENT }));

  const awks: (string | undefined)[] = [undefined];
  const oneTrueAwk = spawnSync("sh", ["-c", "command -v original-awk"], { encoding: "utf8" }).stdout.trim();
  if (oneTrueAwk) awks.push(oneTrueAwk);
  const shells = ["sh", "bash", "zsh"].filter((shell) => spawnSync(shell, ["-c", ":"]).status === 0);

  for (const awkBin of awks) {
    for (const shell of shells) {
      const binDir = tempDir("macos-renewal-bin");
      const countFile = join(binDir, "scan-count");
      writeFileSync(
        join(binDir, "plain1"),
        `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:20:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      15:00 sleep 1800\n  502   500      20:00 ${WORKER_COMMAND}\n`,
      );
      writeFileSync(join(binDir, "env1"), `  502 ${WORKER_COMMAND} DEMO_VAR=initial\n`);
      writeFileSync(
        join(binDir, "plain2"),
        `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:20:00 node --use-system-ca ${DAEMON_PATH}\n  503   500      00:01 sleep 1800\n  502   500      20:00 ${WORKER_COMMAND}\n`,
      );
      writeFileSync(
        join(binDir, "env2"),
        `  503 sleep 1800 ${HOLDER_MARK}=${HOLDER_MARK_VALUE} DEMO_VAR=changed\n  502 ${WORKER_COMMAND} DEMO_VAR=initial\n`,
      );
      writeFileSync(
        join(binDir, "ps"),
        `#!/bin/sh
case " $* " in
  *" -E "*)
    if [ "$(cat '${countFile}' 2>/dev/null || echo 0)" = "1" ]; then
      cat '${binDir}/env1'
    else
      cat '${binDir}/env2'
    fi
    ;;
  *)
    n=$(cat '${countFile}' 2>/dev/null || echo 0)
    n=$((n + 1))
    printf '%s' "$n" > '${countFile}'
    if [ "$n" = "1" ]; then
      cat '${binDir}/plain1'
    else
      cat '${binDir}/plain2'
    fi
    ;;
esac
`,
        { mode: 0o755 },
      );
      if (awkBin) {
        writeFileSync(join(binDir, "awk"), `#!/bin/sh\nexec '${awkBin}' "$@"\n`, { mode: 0o755 });
      }
      const run = spawnSync(shell, ["-c", '. ./env && printf %s "${DEMO_VAR:-unset}"'], {
        cwd: envDir,
        encoding: "utf8",
        env: { PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
      });
      assert.equal(run.status, 0, `${shell} (${awkBin ?? "default"}): ${run.stderr}`);
      assert.equal(run.stdout, "changed", `${shell} (${awkBin ?? "default"}): rescan finds replacement holder`);
    }
  }
});

test("Linux child shells clear removed BB Box variables without wiping unrelated inherited variables", async (t) => {
  const daemon = await fakeDaemon([{ DEMO_A: "worker-stale", DEMO_B: "worker-stale" }]);
  t.after(daemon.stop);

  const fakeHome = tempDir("linux-child-home");
  const cfgDir = join(fakeHome, ".config", "bb-box");
  mkdirSync(cfgDir, { recursive: true });
  const envPath = join(cfgDir, "env");
  const setupRun = spawnSync("sh", ["-c", accessSetup("linux")], {
    encoding: "utf8",
    env: { HOME: fakeHome, PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  assert.equal(setupRun.status, 0, setupRun.stderr);

  const multiline = "it's\ntwo lines";
  const stopHolder1 = daemon.start({
    [HOLDER_MARK]: HOLDER_MARK_VALUE,
    DEMO_A: "first",
    DEMO_B: "keep",
    MULTI: multiline,
  });
  for (let i = 0; i < 100 && !stopHolder1(); i++) await new Promise((r) => setTimeout(r, 10));
  writeFileSync(envPath, envScript("linux", {}, { names: ["DEMO_A", "DEMO_B", "MULTI"], parent: daemon.parent }));

  const baseEnv = { HOME: fakeHome, PATH: process.env.PATH ?? "/usr/bin:/bin", UNRELATED: "keep-me" };
  const initialDump = spawnSync(
    "bash",
    ["-i", "-c", `printf '%s\\0%s\\0%s\\0%s\\0%s' "\${DEMO_A-unset}" "\${DEMO_B-unset}" "\${MULTI-unset}" "\${UNRELATED-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
    { encoding: "utf8", env: baseEnv },
  );
  assert.equal(initialDump.status, 0, initialDump.stderr);
  const [a1, b1, m1, u1, loaded1] = initialDump.stdout.split("\0");
  assert.equal(a1, "first");
  assert.equal(b1, "keep");
  assert.equal(m1, multiline);
  assert.equal(u1, "keep-me");
  assert.deepEqual(loaded1!.split(" ").sort(), ["DEMO_A", "DEMO_B", "MULTI"]);

  const holder1Pid = Number(
    execFileSync(
      "sh",
      [
        "-c",
        `for p in /proc/[0-9]*/environ; do grep -qz '^${HOLDER_MARK}=${HOLDER_MARK_VALUE}$' "$p" 2>/dev/null && grep -qz '^DEMO_A=first$' "$p" 2>/dev/null && { echo "$p"; break; }; done`,
      ],
      { encoding: "utf8" },
    )
      .trim()
      .split("/")[2],
  );
  const stopHolder2 = daemon.start({
    [HOLDER_MARK]: HOLDER_MARK_VALUE,
    DEMO_B: "keep",
    MULTI: multiline,
  });
  for (let i = 0; i < 100 && !stopHolder2(); i++) await new Promise((r) => setTimeout(r, 10));
  process.kill(holder1Pid, "SIGKILL");
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(holder1Pid, 0);
    } catch {
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  writeFileSync(envPath, envScript("linux", {}, { names: ["DEMO_B", "MULTI"], parent: daemon.parent }));

  const inheritedFromTerminal = {
    ...baseEnv,
    DEMO_A: a1!,
    DEMO_B: b1!,
    MULTI: m1!,
    [ACCESS_LOADED_VAR]: loaded1!,
  };
  const childInteractive = spawnSync(
    "bash",
    ["-i", "-c", `test -z "\${DEMO_A+x}" && printf '%s\\0%s\\0%s\\0%s' "\${DEMO_B-unset}" "\${MULTI-unset}" "\${UNRELATED-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
    { encoding: "utf8", env: inheritedFromTerminal },
  );
  assert.equal(childInteractive.status, 0, `interactive child bash must unset removed DEMO_A: ${childInteractive.stderr}`);
  const [b2, m2, u2, loaded2] = childInteractive.stdout.split("\0");
  assert.equal(b2, "keep");
  assert.equal(m2, multiline);
  assert.equal(u2, "keep-me");
  assert.deepEqual(loaded2!.split(" ").sort(), ["DEMO_B", "MULTI"]);

  for (const shell of ["sh", "bash", "zsh"].filter((s) => spawnSync(s, ["-c", ":"]).status === 0)) {
    const childShell = spawnSync(
      shell,
      ["-c", `. "$HOME/.config/bb-box/env" && test -z "\${DEMO_A+x}" && printf '%s|%s' "\${DEMO_B-unset}" "\${UNRELATED-unset}"`],
      { encoding: "utf8", env: inheritedFromTerminal },
    );
    assert.equal(childShell.status, 0, `${shell}: ${childShell.stderr}`);
    assert.equal(childShell.stdout, "keep|keep-me");
  }

  writeFileSync(envPath, envScript("linux", {}, { names: [], parent: daemon.parent }));
  const inheritedAfterSecond = {
    ...baseEnv,
    DEMO_B: b2!,
    MULTI: m2!,
    [ACCESS_LOADED_VAR]: loaded2!,
  };
  const childEmpty = spawnSync(
    "bash",
    ["-i", "-c", `test -z "\${DEMO_A+x}" && test -z "\${DEMO_B+x}" && test -z "\${MULTI+x}" && test -z "\${${ACCESS_LOADED_VAR}+x}" && printf %s "$UNRELATED"`],
    { encoding: "utf8", env: inheritedAfterSecond },
  );
  assert.equal(childEmpty.status, 0, `empty access env file must clear all prior exports: ${childEmpty.stderr}`);
  assert.equal(childEmpty.stdout, "keep-me");
});

test("macOS and Windows child shells clear removed BB Box variables without wiping unrelated inherited variables", () => {
  const envDir = tempDir("macos-child-clear");
  const binDir = tempDir("macos-child-bin");
  writeFileSync(
    join(binDir, "plain"),
    `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:05:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      00:10 sleep 1800\n`,
  );
  writeFileSync(join(binDir, "env"), `  501 sleep 1800 ${HOLDER_MARK}=${HOLDER_MARK_VALUE} DEMO_B=keep\n`);
  writeFileSync(
    join(binDir, "ps"),
    `#!/bin/sh
case " $* " in
  *" -E "*) cat '${binDir}/env' ;;
  *) cat '${binDir}/plain' ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(join(envDir, "env"), envScript("macos", {}, { names: ["DEMO_B"], parent: PARENT }));
  writeFileSync(join(envDir, "env-empty"), envScript("macos", {}, { names: [], parent: PARENT }));

  const shells = ["sh", "bash", "zsh"].filter((s) => spawnSync(s, ["-c", ":"]).status === 0);
  for (const shell of shells) {
    const inherited = {
      PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      DEMO_A: "first",
      DEMO_B: "old",
      UNRELATED: "keep-me",
      [ACCESS_LOADED_VAR]: "DEMO_A DEMO_B",
    };
    const afterPartial = spawnSync(
      shell,
      ["-c", `. ./env && test -z "\${DEMO_A+x}" && printf '%s|%s|%s' "\${DEMO_B-unset}" "\${UNRELATED-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
      { cwd: envDir, encoding: "utf8", env: inherited },
    );
    assert.equal(afterPartial.status, 0, `${shell} partial: ${afterPartial.stderr}`);
    assert.equal(afterPartial.stdout, "keep|keep-me|DEMO_B");

    const afterEmpty = spawnSync(
      shell,
      ["-c", `. ./env-empty && test -z "\${DEMO_A+x}" && test -z "\${DEMO_B+x}" && test -z "\${${ACCESS_LOADED_VAR}+x}" && printf %s "$UNRELATED"`],
      { cwd: envDir, encoding: "utf8", env: inherited },
    );
    assert.equal(afterEmpty.status, 0, `${shell} empty: ${afterEmpty.stderr}`);
    assert.equal(afterEmpty.stdout, "keep-me");
  }

  const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8" });
  if (pwsh.status === 0) {
    const winDir = tempDir("win-child-clear");
    const winPartial = join(winDir, "env-partial.ps1");
    writeFileSync(winPartial, envScript("windows", {}, { names: ["DEMO_B"], parent: PARENT }));
    const partialRun = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -TypeDefinition 'public static class ${READER_TYPE} { public static string[] Read(string p, string[] n) { return new[] { "DEMO_B", "keep" }; } }'; . '${winPartial}'; $a = if (Test-Path env:DEMO_A) { 'set' } else { 'unset' }; Write-Output "$a|$env:DEMO_B|$env:UNRELATED|$env:${ACCESS_LOADED_VAR}"`,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          DEMO_A: "first",
          DEMO_B: "old",
          UNRELATED: "keep-me",
          [ACCESS_LOADED_VAR]: "DEMO_A DEMO_B",
        },
      },
    );
    assert.equal(partialRun.status, 0, partialRun.stderr);
    assert.equal(partialRun.stdout.trim(), "unset|keep|keep-me|DEMO_B");

    const winEmpty = join(winDir, "env-empty.ps1");
    writeFileSync(winEmpty, envScript("windows", {}, { names: [], parent: PARENT }));
    const emptyRun = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `. '${winEmpty}'; $a = if (Test-Path env:DEMO_A) { 'set' } else { 'unset' }; $l = if (Test-Path env:${ACCESS_LOADED_VAR}) { 'set' } else { 'unset' }; Write-Output "$a|$l|$env:UNRELATED"`,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          DEMO_A: "first",
          UNRELATED: "keep-me",
          [ACCESS_LOADED_VAR]: "DEMO_A",
        },
      },
    );
    assert.equal(emptyRun.status, 0, emptyRun.stderr);
    assert.equal(emptyRun.stdout.trim(), "unset|unset|keep-me");
  }
});

test("Linux, macOS, and Windows loaders overlay project-own variables from a matching BB_PROJECT_ID agent over the holder and preserve an agent shell's BB variables", async (t) => {
  const PROJ = "prj_alpha";
  const OTHER_PROJ = "prj_other";

  const daemon = await fakeDaemon([
    { MACH_A: "worker-old-mach", SHARED_VAR: "worker-old-shared", PROJ_A: "worker-stale-proj" },
  ]);
  t.after(daemon.stop);
  const holderReady = daemon.start({
    [HOLDER_MARK]: HOLDER_MARK_VALUE,
    MACH_A: "holder-mach",
    SHARED_VAR: "holder-shared",
  });
  for (let i = 0; i < 100 && !holderReady(); i++) await new Promise((r) => setTimeout(r, 10));

  const envDir = tempDir("linux-project-overlay");
  writeFileSync(
    join(envDir, "env"),
    envScript(
      "linux",
      {},
      { names: ["MACH_A", "SHARED_VAR"], project: { id: PROJ, names: ["PROJ_A", "SHARED_VAR"] }, parent: daemon.parent },
    ),
  );
  const readLinux = (extraEnv: Record<string, string> = {}) => {
    const run = spawnSync(
      "sh",
      ["-c", `. ./env && printf "%s|%s|%s|%s" "\${MACH_A-unset}" "\${SHARED_VAR-unset}" "\${PROJ_A-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
      { cwd: envDir, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...extraEnv } },
    );
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };

  assert.equal(readLinux(), "holder-mach|holder-shared|unset|MACH_A SHARED_VAR", "without a project thread, PROJ_A is unset and never comes from worker startup");

  const otherReady = daemon.start({
    BB_PROJECT_ID: OTHER_PROJ,
    MACH_A: "other-mach",
    SHARED_VAR: "other-shared",
    PROJ_A: "other-proj",
  });
  for (let i = 0; i < 100 && !otherReady(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(readLinux(), "holder-mach|holder-shared|unset|MACH_A SHARED_VAR", "other project thread is ignored");

  const agentReady = daemon.start({
    BB_PROJECT_ID: PROJ,
    MACH_A: "agent-old-mach",
    SHARED_VAR: "project-shared",
    PROJ_A: "project-only",
  });
  for (let i = 0; i < 100 && !agentReady(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    readLinux(),
    "holder-mach|project-shared|project-only|MACH_A SHARED_VAR PROJ_A",
    "matching project agent supplies PROJ_A and overrides SHARED_VAR while holder supplies MACH_A",
  );

  const agentPid = Number(
    execFileSync(
      "sh",
      [
        "-c",
        `for p in /proc/[0-9]*/environ; do grep -qz '^BB_PROJECT_ID=${PROJ}$' "$p" 2>/dev/null && grep -qz '^PROJ_A=project-only$' "$p" 2>/dev/null && { echo "$p"; break; }; done`,
      ],
      { encoding: "utf8" },
    )
      .trim()
      .split("/")[2],
  );
  assert.ok(Number.isInteger(agentPid) && agentPid > 1);

  const agentShellInside = readLinux({
    BB_PROJECT_ID: PROJ,
    PROJ_A: "from-bb-agent",
    SHARED_VAR: "from-bb-agent-shared",
    EXTRA_PROJ: "from-bb-extra",
  });
  assert.equal(
    agentShellInside,
    "holder-mach|from-bb-agent-shared|from-bb-agent|MACH_A",
    "shell inside agent keeps its BB-provided variables and only records newly introduced MACH_A in BB_BOX_ACCESS_LOADED",
  );

  const agentShellGrandchild = readLinux({
    BB_PROJECT_ID: PROJ,
    PROJ_A: "from-bb-agent",
    SHARED_VAR: "from-bb-agent-shared",
    MACH_A: "holder-mach",
    [ACCESS_LOADED_VAR]: "MACH_A",
  });
  assert.equal(
    agentShellGrandchild,
    "holder-mach|from-bb-agent-shared|from-bb-agent|MACH_A",
    "grandchild shell inside agent does not unset BB-provided project variables",
  );

  process.kill(agentPid, "SIGKILL");
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(agentPid, 0);
    } catch {
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(
    readLinux(),
    "holder-mach|holder-shared|unset|MACH_A SHARED_VAR",
    "once the project agent ends, SHARED_VAR reverts to holder and PROJ_A is unset",
  );

  const macDir = tempDir("macos-project-overlay");
  writeFileSync(
    join(macDir, "env"),
    envScript(
      "macos",
      {},
      { names: ["MACH_A", "SHARED_VAR"], project: { id: PROJ, names: ["PROJ_A", "SHARED_VAR"] }, parent: PARENT },
    ),
  );
  const macAwks: (string | undefined)[] = [undefined];
  const oneTrueAwk = spawnSync("sh", ["-c", "command -v original-awk"], { encoding: "utf8" }).stdout.trim();
  if (oneTrueAwk) macAwks.push(oneTrueAwk);
  const shells = ["sh", "bash", "zsh"].filter((s) => spawnSync(s, ["-c", ":"]).status === 0);

  for (const awkBin of macAwks) {
    const macBin = tempDir("macos-project-bin");
    writeFileSync(
      join(macBin, "plain"),
      `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:10:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      05:00 sleep 1800\n  502   500      01:00 ${WORKER_COMMAND}\n  503   500      00:20 /usr/local/bin/claude\n  504   500      00:05 /usr/local/bin/claude\n`,
    );
    writeFileSync(
      join(macBin, "env"),
      [
        `  501 sleep 1800 ${HOLDER_MARK}=${HOLDER_MARK_VALUE} MACH_A=holder-mach SHARED_VAR=holder-shared`,
        `  502 ${WORKER_COMMAND} MACH_A=worker-old SHARED_VAR=worker-old PROJ_A=worker-stale`,
        `  503 /usr/local/bin/claude BB_PROJECT_ID=${PROJ} MACH_A=agent-old SHARED_VAR=project-shared PROJ_A=project-only`,
        `  504 /usr/local/bin/claude BB_PROJECT_ID=${OTHER_PROJ} SHARED_VAR=other-shared PROJ_A=other-proj`,
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(macBin, "ps"),
      `#!/bin/sh\ncase " $* " in\n  *" -E "*) cat '${macBin}/env' ;;\n  *) cat '${macBin}/plain' ;;\nesac\n`,
      { mode: 0o755 },
    );
    if (awkBin) writeFileSync(join(macBin, "awk"), `#!/bin/sh\nexec '${awkBin}' "$@"\n`, { mode: 0o755 });
    for (const shell of shells) {
      const normal = spawnSync(
        shell,
        ["-c", `. ./env && printf "%s|%s|%s" "\${MACH_A-unset}" "\${SHARED_VAR-unset}" "\${PROJ_A-unset}"`],
        { cwd: macDir, encoding: "utf8", env: { PATH: `${macBin}:${process.env.PATH ?? "/usr/bin:/bin"}` } },
      );
      assert.equal(normal.status, 0, `${shell} (${awkBin ?? "default"}): ${normal.stderr}`);
      assert.equal(normal.stdout, "holder-mach|project-shared|project-only");

      const inAgent = spawnSync(
        shell,
        ["-c", `. ./env && printf "%s|%s|%s|%s" "\${MACH_A-unset}" "\${SHARED_VAR-unset}" "\${PROJ_A-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
        {
          cwd: macDir,
          encoding: "utf8",
          env: {
            PATH: `${macBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            BB_PROJECT_ID: PROJ,
            SHARED_VAR: "from-bb-agent-shared",
            PROJ_A: "from-bb-agent",
          },
        },
      );
      assert.equal(inAgent.status, 0, `${shell} in-agent (${awkBin ?? "default"}): ${inAgent.stderr}`);
      assert.equal(inAgent.stdout, "holder-mach|from-bb-agent-shared|from-bb-agent|MACH_A");
    }
  }

  const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8" });
  if (pwsh.status === 0) {
    const winDir = tempDir("win-project-overlay");
    const winEnv = join(winDir, "env.ps1");
    writeFileSync(
      winEnv,
      envScript(
        "windows",
        {},
        { names: ["MACH_A", "SHARED_VAR"], project: { id: PROJ, names: ["PROJ_A", "SHARED_VAR"] }, parent: PARENT },
      ),
    );
    const mergeCheck = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -TypeDefinition @'\n${READER_SOURCE}\n'@; $b = [System.Collections.Generic.List[string]]@('MACH_A','holder-mach','SHARED_VAR','holder-shared'); $p = [System.Collections.Generic.List[string]]@('PROJ_A','project-only','SHARED_VAR','project-shared'); ([${READER_TYPE}]::Merge($b, $p)) -join '|'`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(mergeCheck.status, 0, mergeCheck.stderr);
    assert.equal(mergeCheck.stdout.trim(), "MACH_A|holder-mach|SHARED_VAR|project-shared|PROJ_A|project-only");

    const inAgentWin = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -TypeDefinition 'public static class ${READER_TYPE} { public static string[] Read(string p, string[] n, string[] g, string pid, string[] pn) { return new[] { "MACH_A", "holder-mach", "SHARED_VAR", "holder-shared", "PROJ_A", "older-proj" }; } }'; . '${winEnv}'; Write-Output "$env:MACH_A|$env:SHARED_VAR|$env:PROJ_A|$env:${ACCESS_LOADED_VAR}"`,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          BB_PROJECT_ID: PROJ,
          SHARED_VAR: "from-bb-agent-shared",
          PROJ_A: "from-bb-agent",
        },
      },
    );
    assert.equal(inAgentWin.status, 0, inAgentWin.stderr);
    assert.equal(inAgentWin.stdout.trim(), "holder-mach|from-bb-agent-shared|from-bb-agent|MACH_A");
  }
});

test("a new shell under an existing agent refreshes machine-only variables while preserving project overrides on Linux, macOS, and Windows", async (t) => {
  const PROJ = "prj_refresh";
  const OTHER_PROJ = "prj_other";
  const daemon = await fakeDaemon([{ DEMO_MACH: "old", SHARED_VAR: "machine-old" }]);
  t.after(daemon.stop);
  const holderReady = daemon.start({
    [HOLDER_MARK]: HOLDER_MARK_VALUE,
    DEMO_MACH: "new",
    SHARED_VAR: "machine-new",
  });
  for (let i = 0; i < 100 && !holderReady(); i++) await new Promise((r) => setTimeout(r, 10));

  const fakeHome = tempDir("linux-agent-refresh-home");
  const cfgDir = join(fakeHome, ".config", "bb-box");
  mkdirSync(cfgDir, { recursive: true });
  const envPath = join(cfgDir, "env");
  assert.equal(
    spawnSync("sh", ["-c", accessSetup("linux")], {
      encoding: "utf8",
      env: { HOME: fakeHome, PATH: process.env.PATH ?? "/usr/bin:/bin" },
    }).status,
    0,
  );

  writeFileSync(envPath, envScript("linux", {}, { names: ["DEMO_MACH"], project: { id: PROJ, names: [] }, parent: daemon.parent }));
  const noOverrideAgentShell = spawnSync(
    "bash",
    ["-i", "-c", `printf "%s|%s" "\${DEMO_MACH-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
    {
      encoding: "utf8",
      env: {
        HOME: fakeHome,
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        BB_PROJECT_ID: PROJ,
        DEMO_MACH: "old",
      },
    },
  );
  assert.equal(noOverrideAgentShell.status, 0, noOverrideAgentShell.stderr);
  assert.equal(noOverrideAgentShell.stdout, "new|DEMO_MACH");

  const otherProjectShell = spawnSync(
    "bash",
    ["-i", "-c", `printf "%s|%s" "\${DEMO_MACH-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
    {
      encoding: "utf8",
      env: {
        HOME: fakeHome,
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        BB_PROJECT_ID: OTHER_PROJ,
        DEMO_MACH: "other-project-override",
      },
    },
  );
  assert.equal(otherProjectShell.status, 0, otherProjectShell.stderr);
  assert.equal(otherProjectShell.stdout, "other-project-override|unset");

  writeFileSync(
    envPath,
    envScript(
      "linux",
      {},
      { names: ["DEMO_MACH", "SHARED_VAR"], project: { id: PROJ, names: ["PROJ_A", "SHARED_VAR"] }, parent: daemon.parent },
    ),
  );
  const withOverrideAgentShell = spawnSync(
    "bash",
    ["-i", "-c", `printf "%s|%s|%s|%s" "\${DEMO_MACH-unset}" "\${SHARED_VAR-unset}" "\${PROJ_A-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
    {
      encoding: "utf8",
      env: {
        HOME: fakeHome,
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        BB_PROJECT_ID: PROJ,
        DEMO_MACH: "old",
        SHARED_VAR: "agent-proj-shared",
        PROJ_A: "agent-proj-only",
      },
    },
  );
  assert.equal(withOverrideAgentShell.status, 0, withOverrideAgentShell.stderr);
  assert.equal(withOverrideAgentShell.stdout, "new|agent-proj-shared|agent-proj-only|DEMO_MACH");

  const macDir = tempDir("macos-agent-refresh");
  writeFileSync(
    join(macDir, "env"),
    envScript(
      "macos",
      {},
      { names: ["DEMO_MACH", "SHARED_VAR"], project: { id: PROJ, names: ["PROJ_A", "SHARED_VAR"] }, parent: PARENT },
    ),
  );
  writeFileSync(
    join(macDir, "env-no-proj-vars"),
    envScript("macos", {}, { names: ["DEMO_MACH"], project: { id: PROJ, names: [] }, parent: PARENT }),
  );
  const macBin = tempDir("macos-agent-refresh-bin");
  writeFileSync(
    join(macBin, "plain"),
    `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:10:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      00:10 sleep 1800\n`,
  );
  writeFileSync(
    join(macBin, "env"),
    `  501 sleep 1800 ${HOLDER_MARK}=${HOLDER_MARK_VALUE} DEMO_MACH=new SHARED_VAR=machine-new\n`,
  );
  writeFileSync(
    join(macBin, "ps"),
    `#!/bin/sh\ncase " $* " in\n  *" -E "*) cat '${macBin}/env' ;;\n  *) cat '${macBin}/plain' ;;\nesac\n`,
    { mode: 0o755 },
  );
  for (const shell of ["sh", "bash", "zsh"].filter((s) => spawnSync(s, ["-c", ":"]).status === 0)) {
    const macNoOwn = spawnSync(
      shell,
      ["-c", `. ./env-no-proj-vars && printf "%s|%s" "\${DEMO_MACH-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
      {
        cwd: macDir,
        encoding: "utf8",
        env: { PATH: `${macBin}:${process.env.PATH ?? "/usr/bin:/bin"}`, BB_PROJECT_ID: PROJ, DEMO_MACH: "old" },
      },
    );
    assert.equal(macNoOwn.status, 0, `${shell}: ${macNoOwn.stderr}`);
    assert.equal(macNoOwn.stdout, "new|DEMO_MACH");

    const macWithOwn = spawnSync(
      shell,
      ["-c", `. ./env && printf "%s|%s|%s|%s" "\${DEMO_MACH-unset}" "\${SHARED_VAR-unset}" "\${PROJ_A-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
      {
        cwd: macDir,
        encoding: "utf8",
        env: {
          PATH: `${macBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          BB_PROJECT_ID: PROJ,
          DEMO_MACH: "old",
          SHARED_VAR: "agent-proj-shared",
          PROJ_A: "agent-proj-only",
        },
      },
    );
    assert.equal(macWithOwn.status, 0, `${shell}: ${macWithOwn.stderr}`);
    assert.equal(macWithOwn.stdout, "new|agent-proj-shared|agent-proj-only|DEMO_MACH");
  }

  const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8" });
  if (pwsh.status === 0) {
    const winDir = tempDir("win-agent-refresh");
    const winNoOwn = join(winDir, "env-no-own.ps1");
    writeFileSync(winNoOwn, envScript("windows", {}, { names: ["DEMO_MACH"], project: { id: PROJ, names: [] }, parent: PARENT }));
    const runNoOwn = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -TypeDefinition 'public static class ${READER_TYPE} { public static string[] Read(string p, string[] n) { return new[] { "DEMO_MACH", "new" }; } }'; . '${winNoOwn}'; Write-Output "$env:DEMO_MACH|$env:${ACCESS_LOADED_VAR}"`,
      ],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", BB_PROJECT_ID: PROJ, DEMO_MACH: "old" },
      },
    );
    assert.equal(runNoOwn.status, 0, runNoOwn.stderr);
    assert.equal(runNoOwn.stdout.trim(), "new|DEMO_MACH");

    const winWithOwn = join(winDir, "env-with-own.ps1");
    writeFileSync(
      winWithOwn,
      envScript(
        "windows",
        {},
        { names: ["DEMO_MACH", "SHARED_VAR"], project: { id: PROJ, names: ["PROJ_A", "SHARED_VAR"] }, parent: PARENT },
      ),
    );
    const runWithOwn = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -TypeDefinition 'public static class ${READER_TYPE} { public static string[] Read(string p, string[] n, string[] g, string pid, string[] pn) { return new[] { "DEMO_MACH", "new", "SHARED_VAR", "machine-new" }; } }'; . '${winWithOwn}'; Write-Output "$env:DEMO_MACH|$env:SHARED_VAR|$env:PROJ_A|$env:${ACCESS_LOADED_VAR}"`,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          BB_PROJECT_ID: PROJ,
          DEMO_MACH: "old",
          SHARED_VAR: "agent-proj-shared",
          PROJ_A: "agent-proj-only",
        },
      },
    );
    assert.equal(runWithOwn.status, 0, runWithOwn.stderr);
    assert.equal(runWithOwn.stdout.trim(), "new|agent-proj-shared|agent-proj-only|DEMO_MACH");
  }
});

test("a child process of an older agent does not roll back project variables on Linux, macOS, and Windows", async (t) => {
  const PROJ = "prj_roots";
  const dir = tempDir("linux-agent-roots");
  const fakeDaemonScript = join(dir, "host-daemon", "dist", "daemon-bundle.mjs");
  mkdirSync(join(dir, "host-daemon", "dist"), { recursive: true });
  const triggerFile = join(dir, "spawn-child");
  const childReadyFile = join(dir, "child-ready");
  const agentAScript = join(dir, "agent-a.mjs");
  writeFileSync(
    agentAScript,
    `import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const keep = setInterval(() => {}, 60000);
let child;
const poll = setInterval(() => {
  if (!existsSync(${JSON.stringify(triggerFile)})) return;
  clearInterval(poll);
  child = spawn("sleep", ["60"], { stdio: "ignore" });
  writeFileSync(${JSON.stringify(childReadyFile)}, String(child.pid));
}, 20);
process.on("SIGTERM", () => { clearInterval(keep); clearInterval(poll); child?.kill("SIGKILL"); process.exit(0); });
`,
  );
  const readyFile = join(dir, "daemon-ready");
  const agentBTrigger = join(dir, "spawn-b");
  const agentBReady = join(dir, "b-ready");
  writeFileSync(
    fakeDaemonScript,
    `import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const children = [];
const holder = spawn("sleep", ["60"], { env: { PATH: process.env.PATH ?? "", ${JSON.stringify(HOLDER_MARK)}: ${JSON.stringify(HOLDER_MARK_VALUE)}, MACH_A: "from-holder" }, stdio: "ignore" });
const agentA = spawn(process.execPath, [${JSON.stringify(agentAScript)}], { env: { PATH: process.env.PATH ?? "", BB_PROJECT_ID: ${JSON.stringify(PROJ)}, DEMO_OWN: "old" }, stdio: "ignore" });
children.push(holder, agentA);
writeFileSync(${JSON.stringify(readyFile)}, String(agentA.pid));
const pollB = setInterval(() => {
  if (!existsSync(${JSON.stringify(agentBTrigger)})) return;
  clearInterval(pollB);
  const agentB = spawn("sleep", ["60"], { env: { PATH: process.env.PATH ?? "", BB_PROJECT_ID: ${JSON.stringify(PROJ)}, DEMO_OWN: "new" }, stdio: "ignore" });
  children.push(agentB);
  writeFileSync(${JSON.stringify(agentBReady)}, String(agentB.pid));
}, 20);
const keep = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(keep); clearInterval(pollB); for (const c of children) try { c.kill("SIGTERM"); } catch {} process.exit(0); });
`,
  );
  const daemonProc = spawn(process.execPath, [fakeDaemonScript], { stdio: "ignore" });
  t.after(() => {
    try {
      daemonProc.kill("SIGTERM");
    } catch {}
  });
  for (let i = 0; i < 150 && !existsSync(readyFile); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(existsSync(readyFile), "agent A started");
  await new Promise((r) => setTimeout(r, 1_100));
  writeFileSync(agentBTrigger, "1");
  for (let i = 0; i < 150 && !existsSync(agentBReady); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(existsSync(agentBReady), "agent B started");

  const envPath = join(dir, "env");
  writeFileSync(
    envPath,
    envScript("linux", {}, { names: ["MACH_A"], project: { id: PROJ, names: ["DEMO_OWN"] }, parent: fakeDaemonScript }),
  );
  const readLinux = () => {
    const run = spawnSync("sh", ["-c", `. '${envPath}' && printf "%s|%s" "\${MACH_A-unset}" "\${DEMO_OWN-unset}"`], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  assert.equal(readLinux(), "from-holder|new", "agent B supplies new before agent A spawns sleep");

  await new Promise((r) => setTimeout(r, 1_100));
  writeFileSync(triggerFile, "1");
  for (let i = 0; i < 150 && !existsSync(childReadyFile); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(existsSync(childReadyFile), "agent A spawned sleep child");
  assert.equal(readLinux(), "from-holder|new", "sleep child of older agent A must not roll back DEMO_OWN to old");

  const macDir = tempDir("macos-agent-roots");
  writeFileSync(
    join(macDir, "env"),
    envScript("macos", {}, { names: ["MACH_A"], project: { id: PROJ, names: ["DEMO_OWN"] }, parent: PARENT }),
  );
  const macAwks: (string | undefined)[] = [undefined];
  const oneTrueAwk = spawnSync("sh", ["-c", "command -v original-awk"], { encoding: "utf8" }).stdout.trim();
  if (oneTrueAwk) macAwks.push(oneTrueAwk);
  for (const awkBin of macAwks) {
    const macBin = tempDir("macos-agent-roots-bin");
    writeFileSync(
      join(macBin, "plain"),
      [
        `    1     0 1-00:00:00 /sbin/launchd`,
        `  500     1   00:10:00 node --use-system-ca ${DAEMON_PATH}`,
        `  501   500      05:00 sleep 1800`,
        `  502   500      03:00 /usr/local/bin/claude`,
        `  503   500      01:00 /usr/local/bin/claude`,
        `  504   502      00:05 sleep 60`,
        `  505   504      00:01 sleep 60`,
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(macBin, "env"),
      [
        `  501 sleep 1800 ${HOLDER_MARK}=${HOLDER_MARK_VALUE} MACH_A=from-holder`,
        `  502 /usr/local/bin/claude BB_PROJECT_ID=${PROJ} DEMO_OWN=old`,
        `  503 /usr/local/bin/claude BB_PROJECT_ID=${PROJ} DEMO_OWN=new`,
        `  504 sleep 60 BB_PROJECT_ID=${PROJ} DEMO_OWN=old`,
        `  505 sleep 60 BB_PROJECT_ID=${PROJ} DEMO_OWN=old`,
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(macBin, "ps"),
      `#!/bin/sh\ncase " $* " in\n  *" -E "*) cat '${macBin}/env' ;;\n  *) cat '${macBin}/plain' ;;\nesac\n`,
      { mode: 0o755 },
    );
    if (awkBin) writeFileSync(join(macBin, "awk"), `#!/bin/sh\nexec '${awkBin}' "$@"\n`, { mode: 0o755 });
    for (const shell of ["sh", "bash", "zsh"].filter((s) => spawnSync(s, ["-c", ":"]).status === 0)) {
      const run = spawnSync(
        shell,
        ["-c", `. ./env && printf "%s|%s" "\${MACH_A-unset}" "\${DEMO_OWN-unset}"`],
        { cwd: macDir, encoding: "utf8", env: { PATH: `${macBin}:${process.env.PATH ?? "/usr/bin:/bin"}` } },
      );
      assert.equal(run.status, 0, `${shell} (${awkBin ?? "default"}): ${run.stderr}`);
      assert.equal(run.stdout, "from-holder|new", `${shell} (${awkBin ?? "default"}): newest agent root B wins over A's children`);
    }
  }

  const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8" });
  if (pwsh.status === 0) {
    const winRootCheck = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -TypeDefinition @'\n${READER_SOURCE}\n'@;
$pids = [int[]]@(500, 502, 503, 504, 505)
$parents = [int[]]@(1, 500, 500, 502, 504)
$created = [long[]]@(10, 100, 200, 300, 400)
$isProj = [bool[]]@($false, $true, $true, $true, $true)
$hasVal = [bool[]]@($false, $true, $true, $true, $true)
$pickedWithB = [${READER_TYPE}]::SelectNewestRoot($pids, $parents, $created, $isProj, $hasVal)
$pidsNoB = [int[]]@(500, 502, 504)
$parentsNoB = [int[]]@(1, 500, 502)
$createdNoB = [long[]]@(10, 100, 300)
$isProjNoB = [bool[]]@($false, $true, $true)
$hasValNoB = [bool[]]@($false, $true, $true)
$pickedNoB = [${READER_TYPE}]::SelectNewestRoot($pidsNoB, $parentsNoB, $createdNoB, $isProjNoB, $hasValNoB)
Write-Output "$($pids[$pickedWithB])|$($pidsNoB[$pickedNoB])"`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(winRootCheck.status, 0, winRootCheck.stderr);
    assert.equal(winRootCheck.stdout.trim(), "503|502");
  }
});

test("child shells clear removed BB values that previously overwrote a local export on Linux, macOS, and Windows", async (t) => {
  const daemon = await fakeDaemon([{ EDITOR: "worker-stale" }]);
  t.after(daemon.stop);
  const holderReady = daemon.start({ [HOLDER_MARK]: HOLDER_MARK_VALUE, EDITOR: "bb-editor" });
  for (let i = 0; i < 100 && !holderReady(); i++) await new Promise((r) => setTimeout(r, 10));

  const fakeHome = tempDir("linux-overwrite-clear");
  const cfgDir = join(fakeHome, ".config", "bb-box");
  mkdirSync(cfgDir, { recursive: true });
  const envPath = join(cfgDir, "env");
  assert.equal(
    spawnSync("sh", ["-c", accessSetup("linux")], {
      encoding: "utf8",
      env: { HOME: fakeHome, PATH: process.env.PATH ?? "/usr/bin:/bin" },
    }).status,
    0,
  );
  writeFileSync(envPath, envScript("linux", {}, { names: ["EDITOR"], parent: daemon.parent }));

  const firstShell = spawnSync(
    "bash",
    ["-i", "-c", `printf "%s|%s|%s" "\${EDITOR-unset}" "\${UNRELATED-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
    {
      encoding: "utf8",
      env: {
        HOME: fakeHome,
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        EDITOR: "local-editor",
        UNRELATED: "keep-me",
      },
    },
  );
  assert.equal(firstShell.status, 0, firstShell.stderr);
  assert.equal(firstShell.stdout, "bb-editor|keep-me|EDITOR");

  writeFileSync(envPath, envScript("linux", {}, { names: [], parent: daemon.parent }));
  const childShell = spawnSync(
    "bash",
    ["-i", "-c", `test -z "\${EDITOR+x}" && printf "%s|%s" "\${UNRELATED-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
    {
      encoding: "utf8",
      env: {
        HOME: fakeHome,
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        EDITOR: "bb-editor",
        UNRELATED: "keep-me",
        [ACCESS_LOADED_VAR]: "EDITOR",
      },
    },
  );
  assert.equal(childShell.status, 0, `child shell must clear overwritten EDITOR: ${childShell.stderr}`);
  assert.equal(childShell.stdout, "keep-me|unset");

  const macDir = tempDir("macos-overwrite-clear");
  const macBin = tempDir("macos-overwrite-clear-bin");
  writeFileSync(
    join(macBin, "plain"),
    `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:10:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      00:10 sleep 1800\n`,
  );
  writeFileSync(join(macBin, "env"), `  501 sleep 1800 ${HOLDER_MARK}=${HOLDER_MARK_VALUE} EDITOR=bb-editor\n`);
  writeFileSync(
    join(macBin, "ps"),
    `#!/bin/sh\ncase " $* " in\n  *" -E "*) cat '${macBin}/env' ;;\n  *) cat '${macBin}/plain' ;;\nesac\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(macDir, "env"), envScript("macos", {}, { names: ["EDITOR"], parent: PARENT }));
  writeFileSync(join(macDir, "env-empty"), envScript("macos", {}, { names: [], parent: PARENT }));
  for (const shell of ["sh", "bash", "zsh"].filter((s) => spawnSync(s, ["-c", ":"]).status === 0)) {
    const first = spawnSync(
      shell,
      ["-c", `. ./env && printf "%s|%s|%s" "\${EDITOR-unset}" "\${UNRELATED-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
      {
        cwd: macDir,
        encoding: "utf8",
        env: { PATH: `${macBin}:${process.env.PATH ?? "/usr/bin:/bin"}`, EDITOR: "local-editor", UNRELATED: "keep-me" },
      },
    );
    assert.equal(first.status, 0, `${shell} first: ${first.stderr}`);
    assert.equal(first.stdout, "bb-editor|keep-me|EDITOR");

    const child = spawnSync(
      shell,
      ["-c", `. ./env-empty && test -z "\${EDITOR+x}" && printf "%s|%s" "\${UNRELATED-unset}" "\${${ACCESS_LOADED_VAR}-unset}"`],
      {
        cwd: macDir,
        encoding: "utf8",
        env: {
          PATH: `${macBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          EDITOR: "bb-editor",
          UNRELATED: "keep-me",
          [ACCESS_LOADED_VAR]: "EDITOR",
        },
      },
    );
    assert.equal(child.status, 0, `${shell} child: ${child.stderr}`);
    assert.equal(child.stdout, "keep-me|unset");
  }

  const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8" });
  if (pwsh.status === 0) {
    const winDir = tempDir("win-overwrite-clear");
    const winEnv = join(winDir, "env.ps1");
    const winEmpty = join(winDir, "env-empty.ps1");
    writeFileSync(winEnv, envScript("windows", {}, { names: ["EDITOR"], parent: PARENT }));
    writeFileSync(winEmpty, envScript("windows", {}, { names: [], parent: PARENT }));
    const winFirst = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -TypeDefinition 'public static class ${READER_TYPE} { public static string[] Read(string p, string[] n) { return new[] { "EDITOR", "bb-editor" }; } }'; . '${winEnv}'; Write-Output "$env:EDITOR|$env:UNRELATED|$env:${ACCESS_LOADED_VAR}"`,
      ],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", EDITOR: "local-editor", UNRELATED: "keep-me" },
      },
    );
    assert.equal(winFirst.status, 0, winFirst.stderr);
    assert.equal(winFirst.stdout.trim(), "bb-editor|keep-me|EDITOR");

    const winChild = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `. '${winEmpty}'; $ed = if (Test-Path env:EDITOR) { 'set' } else { 'unset' }; $ld = if (Test-Path env:${ACCESS_LOADED_VAR}) { 'set' } else { 'unset' }; Write-Output "$ed|$env:UNRELATED|$ld"`,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          EDITOR: "bb-editor",
          UNRELATED: "keep-me",
          [ACCESS_LOADED_VAR]: "EDITOR",
        },
      },
    );
    assert.equal(winChild.status, 0, winChild.stderr);
    assert.equal(winChild.stdout.trim(), "unset|keep-me|unset");
  }
});

test("shell-essential variables are never recorded in BB_BOX_ACCESS_LOADED or unset on removal on Linux, macOS, and Windows", async (t) => {
  const daemon = await fakeDaemon([{ DEMO_A: "stale" }]);
  t.after(daemon.stop);
  const customPath = `/custom/bin:${process.env.PATH ?? "/usr/bin:/bin"}`;
  const holderReady = daemon.start({
    [HOLDER_MARK]: HOLDER_MARK_VALUE,
    PATH: customPath,
    HOME: "/custom/home",
    LANG: "C",
    DEMO_A: "from-bb",
  });
  for (let i = 0; i < 100 && !holderReady(); i++) await new Promise((r) => setTimeout(r, 10));

  const dir = tempDir("linux-keep-essential");
  writeFileSync(join(dir, "env"), envScript("linux", {}, { names: ["PATH", "HOME", "LANG", "DEMO_A"], parent: daemon.parent }));
  writeFileSync(join(dir, "env-empty"), envScript("linux", {}, { names: [], parent: daemon.parent }));

  const shells = ["sh", "bash", "zsh"].filter((s) => spawnSync(s, ["-c", ":"]).status === 0);
  for (const shell of shells) {
    const first = spawnSync(
      shell,
      ["-c", `. ./env && printf "%s|%s|%s|%s" "$PATH" "$HOME" "$DEMO_A" "\${${ACCESS_LOADED_VAR}-unset}"`],
      { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/orig/home" } },
    );
    assert.equal(first.status, 0, `${shell} first: ${first.stderr}`);
    assert.equal(first.stdout, `${customPath}|/custom/home|from-bb|DEMO_A`);

    const child = spawnSync(
      shell,
      [
        "-c",
        `. ./env-empty && test -z "\${DEMO_A+x}" && printf "%s|%s|%s|%s|%s|%s|%s|%s|%s" "$PATH" "$HOME" "$USER" "$LOGNAME" "$SHELL" "$PWD" "$TERM" "$TMPDIR" "$LANG"`,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: customPath,
          HOME: "/custom/home",
          USER: "tester",
          LOGNAME: "tester",
          SHELL: "/bin/bash",
          TERM: "xterm",
          TMPDIR: "/tmp",
          LANG: "C",
          DEMO_A: "from-bb",
          [ACCESS_LOADED_VAR]: "PATH HOME USER LOGNAME SHELL PWD TERM TMPDIR LANG DEMO_A",
        },
      },
    );
    assert.equal(child.status, 0, `${shell} child: ${child.stderr}`);
    assert.equal(child.stdout, `${customPath}|/custom/home|tester|tester|/bin/bash|${dir}|xterm|/tmp|C`);
  }

  const macDir = tempDir("macos-keep-essential");
  const macBin = tempDir("macos-keep-essential-bin");
  writeFileSync(
    join(macBin, "plain"),
    `    1     0 1-00:00:00 /sbin/launchd\n  500     1   00:10:00 node --use-system-ca ${DAEMON_PATH}\n  501   500      00:10 sleep 1800\n`,
  );
  writeFileSync(
    join(macBin, "env"),
    `  501 sleep 1800 ${HOLDER_MARK}=${HOLDER_MARK_VALUE} PATH=${customPath} HOME=/custom/home DEMO_A=from-bb\n`,
  );
  writeFileSync(
    join(macBin, "ps"),
    `#!/bin/sh\ncase " $* " in\n  *" -E "*) cat '${macBin}/env' ;;\n  *) cat '${macBin}/plain' ;;\nesac\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(macDir, "env"), envScript("macos", {}, { names: ["PATH", "HOME", "DEMO_A"], parent: PARENT }));
  writeFileSync(join(macDir, "env-empty"), envScript("macos", {}, { names: [], parent: PARENT }));
  for (const shell of shells) {
    const first = spawnSync(
      shell,
      ["-c", `. ./env && printf "%s|%s|%s" "$PATH" "$DEMO_A" "\${${ACCESS_LOADED_VAR}-unset}"`],
      { cwd: macDir, encoding: "utf8", env: { PATH: `${macBin}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: "/orig/home" } },
    );
    assert.equal(first.status, 0, `${shell} mac first: ${first.stderr}`);
    assert.equal(first.stdout, `${customPath}|from-bb|DEMO_A`);

    const child = spawnSync(
      shell,
      ["-c", `. ./env-empty && test -z "\${DEMO_A+x}" && printf "%s|%s" "$PATH" "$HOME"`],
      {
        cwd: macDir,
        encoding: "utf8",
        env: {
          PATH: `${macBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          HOME: "/custom/home",
          DEMO_A: "from-bb",
          [ACCESS_LOADED_VAR]: "PATH HOME DEMO_A",
        },
      },
    );
    assert.equal(child.status, 0, `${shell} mac child: ${child.stderr}`);
    assert.equal(child.stdout, `${macBin}:${process.env.PATH ?? "/usr/bin:/bin"}|/custom/home`);
  }

  const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8" });
  if (pwsh.status === 0) {
    const winDir = tempDir("win-keep-essential");
    const winEnv = join(winDir, "env.ps1");
    const winEmpty = join(winDir, "env-empty.ps1");
    writeFileSync(
      winEnv,
      envScript(
        "windows",
        {},
        {
          names: ["PATH", "PATHEXT", "SystemRoot", "windir", "ComSpec", "TEMP", "TMP", "USERPROFILE", "PSModulePath", "DEMO_A"],
          parent: PARENT,
        },
      ),
    );
    writeFileSync(winEmpty, envScript("windows", {}, { names: [], parent: PARENT }));
    const winFirst = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -TypeDefinition 'public static class ${READER_TYPE} { public static string[] Read(string p, string[] n) { return new[] { "PATH", "/custom/bin", "comspec", "cmd.exe", "Temp", "/tmp/w", "DEMO_A", "from-bb" }; } }'; . '${winEnv}'; Write-Output "$env:DEMO_A|$env:${ACCESS_LOADED_VAR}"`,
      ],
      { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
    );
    assert.equal(winFirst.status, 0, winFirst.stderr);
    assert.equal(winFirst.stdout.trim(), "from-bb|DEMO_A");

    const winChild = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `$beforePath = [Environment]::GetEnvironmentVariable('PATH'); . '${winEmpty}'; $a = if (Test-Path env:DEMO_A) { 'set' } else { 'unset' }; $samePath = ([Environment]::GetEnvironmentVariable('PATH') -eq $beforePath); $kept = @('pathext','SYSTEMROOT','WINDIR','comspec','temp','TMP','userprofile','psmodulepath') | ForEach-Object { [Environment]::GetEnvironmentVariable($_) }; Write-Output ($a + '|' + $samePath + '|' + ($kept -join ','))`,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          pathext: ".EXE",
          SYSTEMROOT: "C:\\Windows",
          WINDIR: "C:\\Windows",
          comspec: "cmd.exe",
          temp: "/tmp/t",
          TMP: "/tmp/t2",
          userprofile: "/home/u",
          psmodulepath: "/mod",
          DEMO_A: "from-bb",
          [ACCESS_LOADED_VAR]: "PATH pathext SYSTEMROOT WINDIR comspec temp TMP userprofile psmodulepath DEMO_A",
        },
      },
    );
    assert.equal(winChild.status, 0, winChild.stderr);
    assert.equal(
      winChild.stdout.trim(),
      "unset|True|.EXE,C:\\Windows,C:\\Windows,cmd.exe,/tmp/t,/tmp/t2,/home/u,/mod",
    );
  }
});

test("sourcing the Linux and macOS env files under set -e does not abort when ps or awk fails", () => {
  const dir = tempDir("set-e-fail");
  const binDir = tempDir("set-e-fail-bin");
  writeFileSync(join(binDir, "awk"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(binDir, "sort"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(dir, "linux.env"), envScript("linux", {}, { names: ["DEMO_A"], parent: PARENT }));
  writeFileSync(join(dir, "macos.env"), envScript("macos", {}, { names: ["DEMO_A"], parent: PARENT }));

  const shells = ["sh", "bash", "zsh"].filter((s) => spawnSync(s, ["-c", ":"]).status === 0);
  for (const shell of shells) {
    for (const file of ["linux.env", "macos.env"]) {
      const run = spawnSync(shell, ["-e", "-c", `. './${file}' && printf ok`], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
      });
      assert.equal(run.status, 0, `${shell} -e ${file}: ${run.stderr}`);
      assert.equal(run.stdout, "ok", `${shell} -e ${file} survived failing awk/sort`);
    }
  }
});
