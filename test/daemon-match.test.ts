import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ACCESS_CHECK_EXITS, accessCheck, envScript } from "../src/core/in-box.ts";
import { HOLDER_MARK, HOLDER_MARK_VALUE } from "../src/core/holder-mark.ts";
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
  assert.equal(runLoader("sh"), "holder-new|unset|unset", "newest marked holder beats older marked holder");

  const emptyHolderStarted = daemon.start({ [HOLDER_MARK]: HOLDER_MARK_VALUE });
  for (let i = 0; i < 100 && !emptyHolderStarted(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(runLoader("sh"), "unset|unset|unset", "empty marked holder overrides worker rather than falling back");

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
