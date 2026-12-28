import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, utimesSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ENV_FILE_UNWRITTEN, ENV_NOT_LOADED, accessFileRemoval, accessFileRewrite, command, envScript } from "../src/core/in-box.ts";
import { carryingScript, powershellCommand } from "../src/transports/powershell.ts";
import { tempDir } from "./helpers.ts";

const OLD = "export BBX_VALUE=old\n";
const NEW = "export BBX_VALUE=new\n";
const PRINT = 'printf %s "${BBX_VALUE:-none}"';
const UNPARSABLE = "export BBX_VALUE='SECRET-LOOKING\n";
const JOB = { id: "0123456789ab", forget: [], prune: false };

const shells = ["sh", "bash", "zsh"].filter((shell) => spawnSync(shell, ["-c", "exit 0"]).status === 0);

function homeWithEnvFile(name: string, stored?: string) {
  const home = tempDir(name);
  const folder = join(home, ".config", "bb-box");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "env");
  if (stored !== undefined) writeFileSync(file, stored);
  return { home, folder, file, powershellFile: join(folder, "env.ps1") };
}

const UNREADABLE_EVEN_AS_ROOT = "/proc/self/mem";

function standUnreadable(file: string): void {
  rmSync(file, { force: true });
  symlinkSync(UNREADABLE_EVEN_AS_ROOT, file);
}

const stands = (file: string) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;

function toolsThatCannotChangeTheEnvFile(): string {
  const bin = tempDir("failing-tools");
  for (const tool of ["mv", "rm"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\nfor argument; do case "$argument" in */.config/bb-box/env*) exit 1 ;; esac; done\nexec /bin/${tool} "$@"\n`, { mode: 0o755 });
  }
  return bin;
}

function runShell(shell: string, home: string, script: string, prelude = "", tools?: string) {
  const path = process.env.PATH ?? "/usr/bin:/bin";
  return spawnSync(shell, ["-c", `${prelude}${script}`], { cwd: home, encoding: "utf8", env: { PATH: tools ? `${tools}:${path}` : path, HOME: home } });
}

const MOVE_FAILS = "mv() { return 1; }; ";

test("a command whose env file cannot be written has the variables it was given, not the old file's", () => {
  const { home, file } = homeWithEnvFile("load-unchangeable", OLD);
  const tools = toolsThatCannotChangeTheEnvFile();
  for (const os of ["linux", "macos"] as const) {
    for (const job of [undefined, JOB]) {
      for (const timeoutMs of [undefined, 30_000]) {
        const run = runShell("sh", home, command(os, PRINT, { env: NEW, ...(job ? { job } : {}), ...(timeoutMs ? { timeoutMs } : {}) }), "", tools);
        assert.equal(run.stdout, "new", `${os} ${run.stderr}`);
        assert.equal(readFileSync(file, "utf8"), OLD, "the old file could be neither replaced nor removed");
      }
    }
  }
});

test("a command loads the text it was given, not the file another command has written since", () => {
  const { home } = homeWithEnvFile("load-another", OLD);
  const another = `mv() { command mv "$@"; printf 'export BBX_VALUE=other\\n' > "$HOME/.config/bb-box/env"; }; `;
  assert.equal(runShell("sh", home, command("linux", PRINT, { env: NEW }), another).stdout, "new");
});

test("a failed write says one line and removes the file that is not right", () => {
  for (const shell of shells) {
    const { home, file } = homeWithEnvFile(`load-unwritten-${shell}`, OLD);
    const run = runShell(shell, home, command("linux", PRINT, { env: NEW }), MOVE_FAILS);
    assert.equal(run.stdout, "new", run.stderr);
    assert.equal(run.stderr, `${ENV_FILE_UNWRITTEN}\n`, shell);
    assert.equal(existsSync(file), false, shell);
  }
});

test("a failed write of a file that is already right keeps it and says nothing", () => {
  const { home, file } = homeWithEnvFile("load-right", NEW);
  const run = runShell("sh", home, command("linux", PRINT, { env: NEW }), MOVE_FAILS);
  assert.equal(run.stdout, "new");
  assert.equal(run.stderr, "");
  assert.equal(readFileSync(file, "utf8"), NEW);
});

test("text a shell cannot parse gives one line that does not quote it, and the command runs on", () => {
  for (const shell of shells) {
    const carried = homeWithEnvFile(`load-unparsable-${shell}`);
    const fromFile = homeWithEnvFile(`load-unparsable-file-${shell}`, UNPARSABLE);
    for (const [home, script] of [
      [carried.home, command("linux", "echo ran", { env: UNPARSABLE })],
      [fromFile.home, command("linux", "echo ran")],
    ] as const) {
      const run = runShell(shell, home, script);
      assert.equal(run.stdout, "ran\n", `${shell} ${run.stderr}`);
      assert.equal(run.stderr, `${ENV_NOT_LOADED}\n`, shell);
    }
  }
});

test("a command leaves none of its own shell names behind", () => {
  const { home } = homeWithEnvFile("load-names");
  assert.equal(runShell("sh", home, command("linux", 'printf %s "${bb_box_env-unset}"', { env: NEW })).stdout, "unset");
});

test("a removal that cannot read the file takes it as not right", (t) => {
  if (!existsSync(UNREADABLE_EVEN_AS_ROOT)) return t.skip("there is no /proc");
  const { home, file } = homeWithEnvFile("load-unreadable");
  standUnreadable(file);
  runShell("sh", home, accessFileRemoval("linux", NEW));
  assert.equal(stands(file), false);
});

const hasPwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;

function windowsEnv(value: string): string {
  return envScript("windows", { BBX_VALUE: value });
}

const PRINT_WINDOWS = '[Console]::Out.Write("$env:BBX_VALUE")';

function pwshRun(home: string, script: string, prelude = "") {
  return spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `${prelude}${powershellCommand(script)}`], {
    cwd: home,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
  });
}

const BLOCK_OWN_FILE = "$null = New-Item -ItemType Directory -Force -Path (Join-Path $HOME ('.config/bb-box/env.ps1.' + $PID + '.new')); ";

test("a Windows command replaces the env file in one step and leaves no file of its own", (t) => {
  if (!hasPwsh) return t.skip("pwsh is not installed");
  const { home, folder, powershellFile } = homeWithEnvFile("win-replace");
  writeFileSync(powershellFile, windowsEnv("old"));
  const before = statSync(powershellFile).ino;
  const run = pwshRun(home, command("windows", PRINT_WINDOWS, { env: windowsEnv("new") }));
  assert.equal(run.stdout, "new", run.stderr);
  assert.equal(run.stderr, "");
  assert.notEqual(statSync(powershellFile).ino, before, "a new file took the old one's place");
  assert.equal(readFileSync(powershellFile, "utf8"), windowsEnv("new"));
  assert.deepEqual(readdirSync(folder), ["env.ps1"]);
});

test("a Windows command leaves a file that is already right", (t) => {
  if (!hasPwsh) return t.skip("pwsh is not installed");
  const { home, powershellFile } = homeWithEnvFile("win-right");
  writeFileSync(powershellFile, windowsEnv("new"));
  const past = new Date("2020-01-01T00:00:00Z");
  utimesSync(powershellFile, past, past);
  assert.equal(pwshRun(home, command("windows", PRINT_WINDOWS, { env: windowsEnv("new") })).stdout, "new");
  assert.equal(statSync(powershellFile).mtimeMs, past.getTime());
});

test("a Windows command whose write fails has its variables, removes the old file and says one line", (t) => {
  if (!hasPwsh) return t.skip("pwsh is not installed");
  const { home, powershellFile } = homeWithEnvFile("win-unwritten");
  writeFileSync(powershellFile, windowsEnv("old"));
  const run = pwshRun(home, command("windows", PRINT_WINDOWS, { env: windowsEnv("new") }), BLOCK_OWN_FILE);
  assert.equal(run.stdout, "new", run.stderr);
  assert.equal(run.stderr.trim(), ENV_FILE_UNWRITTEN);
  assert.equal(existsSync(powershellFile), false);
});

test("a Windows command that can neither write nor remove the file still has its variables", (t) => {
  if (!hasPwsh) return t.skip("pwsh is not installed");
  const { home, folder, powershellFile } = homeWithEnvFile("win-unchangeable");
  mkdirSync(powershellFile);
  const run = pwshRun(home, command("windows", PRINT_WINDOWS, { env: windowsEnv("new") }));
  assert.equal(run.stdout, "new", run.stderr);
  assert.equal(run.stderr.trim(), ENV_FILE_UNWRITTEN);
  assert.deepEqual(readdirSync(folder), ["env.ps1"], "its own file is gone");
});

test("a Windows command tries again while the file cannot be replaced", async (t) => {
  if (!hasPwsh) return t.skip("pwsh is not installed");
  const { home, folder, powershellFile } = homeWithEnvFile("win-retry");
  mkdirSync(powershellFile);
  const IN_USE_MS = 300;
  const watcher = watch(folder, (_event, name) => {
    if (!name?.endsWith(".new")) return;
    watcher.close();
    setTimeout(() => rmdirSync(powershellFile), IN_USE_MS);
  });
  t.after(() => watcher.close());
  const child = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-Command", powershellCommand(command("windows", PRINT_WINDOWS, { env: windowsEnv("new") }))], {
    cwd: home,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  await new Promise((resolve) => child.on("close", resolve));
  assert.equal(stderr, "");
  assert.equal(readFileSync(powershellFile, "utf8"), windowsEnv("new"));
});

test("a Windows command with no text tries again while the file cannot be read", async (t) => {
  if (!hasPwsh || !existsSync(UNREADABLE_EVEN_AS_ROOT)) return t.skip("pwsh or /proc is missing");
  const { home, powershellFile } = homeWithEnvFile("win-read-retry");
  standUnreadable(powershellFile);
  const readable = join(home, "readable.ps1");
  writeFileSync(readable, windowsEnv("kept"));
  const IN_USE_MS = 400;
  const started = join(home, "started");
  const watcher = watch(home, (_event, name) => {
    if (name !== "started") return;
    watcher.close();
    setTimeout(() => renameSync(readable, powershellFile), IN_USE_MS);
  });
  t.after(() => watcher.close());
  const script = `$null = New-Item -ItemType File -Path '${started}'; ${powershellCommand(command("windows", PRINT_WINDOWS))}`;
  const child = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { cwd: home, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } });
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  await new Promise((resolve) => child.on("close", resolve));
  assert.equal(stdout, "kept");
});

test("text PowerShell cannot parse gives one line that does not quote it, and the command runs on", (t) => {
  if (!hasPwsh) return t.skip("pwsh is not installed");
  const broken = "$env:BBX_VALUE = 'SECRET-LOOKING\r\n";
  const carried = homeWithEnvFile("win-unparsable");
  const fromFile = homeWithEnvFile("win-unparsable-file");
  writeFileSync(fromFile.powershellFile, broken);
  for (const [home, script] of [
    [carried.home, command("windows", "[Console]::Out.Write('ran')", { env: broken })],
    [fromFile.home, command("windows", "[Console]::Out.Write('ran')")],
  ] as const) {
    const run = pwshRun(home, script);
    assert.equal(run.stdout, "ran", run.stderr);
    assert.equal(run.stderr.trim(), ENV_NOT_LOADED);
  }
});

test("a Windows rewrite or removal that cannot read the file takes it as not right", (t) => {
  if (!hasPwsh || !existsSync(UNREADABLE_EVEN_AS_ROOT)) return t.skip("pwsh or /proc is missing");
  const { home, powershellFile } = homeWithEnvFile("win-unreadable");
  const env = windowsEnv("new");
  standUnreadable(powershellFile);
  const blocked = pwshRun(home, accessFileRewrite("windows", env), BLOCK_OWN_FILE);
  assert.equal(blocked.status, 1, blocked.stderr);
  standUnreadable(powershellFile);
  pwshRun(home, accessFileRemoval("windows", env));
  assert.equal(stands(powershellFile), false);
});

const decoded = (text: string, pattern: RegExp) => Buffer.from(pattern.exec(text)![1]!, "base64").toString("utf8");
const JOB_FILE = /FromBase64String\('([A-Za-z0-9+/=]+)'\)\)\)\);/;
const ENCODED_SCRIPT = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/;
const DESKTOP_SCRIPT = /FromBase64String\(''([A-Za-z0-9+/=]+)''\)/;
const CARRIED = "BBX_CARRIED_ONCE";

test("a Windows job and desktop command carry the text into their script file, once, and load no env file", () => {
  const env = windowsEnv(CARRIED);
  const job = command("windows", "x", { env, job: JOB });
  const desktop = command("windows", "x", { env, session: "desktop" });
  assert.match(job, /\[IO\.File\]::WriteAllText\(\(Join-Path \$bbJob 'script\.ps1'\),\('\$bbBoxText=/);
  assert.match(desktop, /Set-Content -LiteralPath "\$bbDir\\run\.ps1" -Value \('\$bbBoxText=/);
  for (const [outer, inner] of [
    [job, decoded(decoded(job, JOB_FILE), ENCODED_SCRIPT)],
    [desktop, decoded(desktop, DESKTOP_SCRIPT)],
  ] as const) {
    assert.match(inner, /\. \(\[scriptblock\]::Create\(\$bbBoxText\)\)/);
    assert.doesNotMatch(inner, /\$bbBoxEnv/);
    assert.equal(outer.split(CARRIED).length - 1, 1);
    assert.equal(inner.split(CARRIED).length - 1, 0);
  }
});

test("the script file a Windows job or desktop command writes has the text for the script it runs", (t) => {
  if (!hasPwsh) return t.skip("pwsh is not installed");
  const home = tempDir("win-carrying");
  const file = join(home, "carried.ps1");
  const text = "it's \u2018quoted\u2019\r\n$notExpanded";
  const write = `$bbBoxText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text).toString("base64")}')); [IO.File]::WriteAllText('${file}', ${carryingScript("$bbBoxText", "'& { [Console]::Out.Write($bbBoxText) }'")})`;
  assert.equal(spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", write], { encoding: "utf8" }).status, 0);
  assert.equal(spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", file], { encoding: "utf8" }).stdout, text);
});
