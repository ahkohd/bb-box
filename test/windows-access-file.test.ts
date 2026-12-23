import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { accessFileRewrite, envScript } from "../src/core/in-box.ts";
import { READER_TYPE } from "../src/core/windows-access.ts";
import { powershellCommand } from "../src/transports/powershell.ts";
import { tempDir } from "./helpers.ts";

test("a Windows access-file rewrite is PowerShell that checks the written SHA-256", () => {
  const env = envScript(
    "windows",
    {
      BB_BOX_ID: "bx_1",
      BB_BOX_NAME: "amber-fox",
      BB_BOX_KIND: "windows-desktop",
    },
    undefined,
    { BB_THREAD_ID: "thr_1" },
  );
  const digest = createHash("sha256").update(env).digest("hex");

  const script = accessFileRewrite("windows", env);

  const check = `if ((Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $HOME '.config/bb-box/env.ps1')).Hash.ToLowerInvariant() -ne '${digest}') { exit 1 }`;
  assert.equal(script.slice(-check.length), check);
  assert.equal(script.includes("$env:BB_BOX_ID = ''bx_1''"), true);
  assert.equal(script.includes("if (-not $env:BB_THREAD_ID) { $env:BB_THREAD_ID = ''thr_1'' }"), true);
});

test("a Linux access-file rewrite still checks the file with sha256sum", () => {
  const env = envScript("linux", { BB_BOX_ID: "bx_1" });
  const digest = createHash("sha256").update(env).digest("hex");

  const script = accessFileRewrite("linux", env);

  assert.equal(script.endsWith(`[ "$(sha256sum < "$HOME/.config/bb-box/env" | cut -d' ' -f1)" = ${digest} ]`), true);
});

test("Start-Detached hands the caller's environment in memory over a named pipe, preserving overrides, removals, and remapped secrets with no temp XML", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const root = tempDir("win-detached-pipe");
  const temp = join(root, "tmp");
  const localAppData = join(root, "localappdata");
  const configDir = join(root, ".config", "bb-box");
  mkdirSync(temp, { recursive: true });
  mkdirSync(localAppData, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const envPath = join(configDir, "env.ps1");
  const access = { names: ["APP_MODE", "BB_REVIEW_SAMPLE", "GH_TOKEN", "REMOVE_ME"], parent: "host-daemon/dist/daemon-bundle" };
  writeFileSync(envPath, envScript("windows", { BB_BOX_ID: "bx_1" }, access, { BB_THREAD_ID: "thr_1" }));

  const captureLinePath = join(root, "captured-cmdline.txt");
  const childOutPath = join(root, "child-out.txt");
  const childDonePath = join(root, "child-done.txt");
  const stubReader = `public static class ${READER_TYPE} {
  public static string[] Read(string parent, string[] names) {
    return new string[] {
      "APP_MODE", "normal",
      "BB_REVIEW_SAMPLE", "unique-marker-123",
      "GH_TOKEN", "secret-token-value",
      "REMOVE_ME", "initial-value"
    };
  }
}`;
  const innerScript = `
Set-StrictMode -Version Latest
Add-Type -TypeDefinition @'
${stubReader}
'@
$script:spawnedChild = $null
function Invoke-CimMethod {
  param($ClassName, $MethodName, $Arguments)
  [IO.File]::WriteAllText('${captureLinePath}', $Arguments.CommandLine)
  if ($Arguments.CommandLine -notmatch '-EncodedCommand ([A-Za-z0-9+/=]+)') { throw 'missing EncodedCommand' }
  $encoded = $Matches[1]
  $psi = [Diagnostics.ProcessStartInfo]::new([Environment]::ProcessPath)
  $psi.UseShellExecute = $false
  $psi.ArgumentList.Add('-NoProfile')
  $psi.ArgumentList.Add('-NonInteractive')
  $psi.ArgumentList.Add('-EncodedCommand')
  $psi.ArgumentList.Add($encoded)
  $psi.Environment['APP_MODE'] = 'normal'
  $psi.Environment['REMOVE_ME'] = 'inherited-from-os'
  $psi.Environment['OS_ONLY_REMOVED'] = 'should-be-cleared'
  $script:spawnedChild = [Diagnostics.Process]::Start($psi)
  return [pscustomobject]@{ ReturnValue = 0; ProcessId = $script:spawnedChild.Id }
}
function New-CimInstance {
  param($ClassName, [switch]$ClientOnly, $Property)
  return $Property
}
function Get-CimInstance {
  param($ClassName, $Filter)
  return [pscustomobject]@{ ProcessId = $script:spawnedChild.Id }
}
. '${envPath}'
if ($env:APP_MODE -ne 'normal') { throw 'missing APP_MODE' }
if ($env:BB_REVIEW_SAMPLE -ne 'unique-marker-123') { throw 'missing BB_REVIEW_SAMPLE' }
$env:APP_MODE = 'test'
$env:APP_SETTING = $env:BB_REVIEW_SAMPLE
$env:MULTILINE_VAR = "line1\`nline'2"
Remove-Item Env:REMOVE_ME
$pidReturned = Start-Detached {
  $removedPresent = Test-Path Env:REMOVE_ME
  $osOnlyPresent = Test-Path Env:OS_ONLY_REMOVED
  $summary = "$($env:APP_MODE)|$($env:APP_SETTING)|$($env:BB_REVIEW_SAMPLE)|$($env:GH_TOKEN)|$($env:BB_THREAD_ID)|$removedPresent|$osOnlyPresent|$($env:MULTILINE_VAR)"
  [IO.File]::WriteAllText('${childOutPath}', $summary)
  [IO.File]::WriteAllText('${childDonePath}', 'ok')
} job.log
if (-not $script:spawnedChild.WaitForExit(15000)) { throw 'child timed out' }
if ($script:spawnedChild.ExitCode -ne 0) { throw "child exited $($script:spawnedChild.ExitCode)" }
`;
  const run = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", powershellCommand(innerScript)], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      TMPDIR: temp,
      TEMP: temp,
      TMP: temp,
      LOCALAPPDATA: localAppData,
      ComSpec: "cmd.exe",
    },
  });
  assert.equal(run.status, 0, `parent failed: ${run.stderr}\n${run.stdout}`);
  assert.equal(existsSync(childDonePath), true, "detached child finished");

  const tempEntries = readdirSync(temp);
  assert.equal(
    tempEntries.some((name) => name.endsWith(".xml")),
    false,
    `Start-Detached must not write temporary XML files, found: ${tempEntries.join(", ")}`,
  );

  const capturedLine = readFileSync(captureLinePath, "utf8");
  const encodedMatch = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(capturedLine);
  assert.ok(encodedMatch, `expected -EncodedCommand in: ${capturedLine}`);
  const childPayload = Buffer.from(encodedMatch[1]!, "base64").toString("utf16le");
  assert.equal(capturedLine.includes("60000"), false);
  assert.equal(childPayload.includes("$c.Connect(60000)"), true, "detached child uses 60 s connect timeout");
  assert.equal(childPayload.includes("$c.Connect(15000)"), false);
  for (const secret of ["unique-marker-123", "secret-token-value", "APP_SETTING", "BB_REVIEW_SAMPLE", "GH_TOKEN"]) {
    assert.equal(capturedLine.includes(secret), false, `command line must not contain ${secret}`);
    assert.equal(childPayload.includes(secret), false, `encoded child bootstrap must not contain ${secret}`);
  }

  assert.equal(
    readFileSync(childOutPath, "utf8"),
    "test|unique-marker-123|unique-marker-123|secret-token-value|thr_1|False|False|line1\nline'2",
  );
});

test("Start-Detached uses a 60 s pipe connect timeout at both ends", () => {
  const script = powershellCommand("true");
  assert.equal(script.includes("$sw.ElapsedMilliseconds -lt 60000"), true);
  assert.equal(script.includes("$c.Connect(60000)"), true);
  assert.equal(script.includes("15000"), false);
});

test("Start-Detached fails promptly and names the log path as a fact when the detached process exits before connecting", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const root = tempDir("win-detached-fail");
  const temp = join(root, "tmp");
  mkdirSync(temp, { recursive: true });
  const logPath = join(root, "missing", "job.log");
  const innerScript = `
Set-StrictMode -Version Latest
function Invoke-CimMethod {
  param($ClassName, $MethodName, $Arguments)
  $psi = [Diagnostics.ProcessStartInfo]::new([Environment]::ProcessPath)
  $psi.UseShellExecute = $false
  $psi.ArgumentList.Add('-NoProfile')
  $psi.ArgumentList.Add('-Command')
  $psi.ArgumentList.Add('exit 1')
  $proc = [Diagnostics.Process]::Start($psi)
  $proc.WaitForExit()
  return [pscustomobject]@{ ReturnValue = 0; ProcessId = $proc.Id }
}
function New-CimInstance {
  param($ClassName, [switch]$ClientOnly, $Property)
  return $Property
}
Start-Detached { Start-Sleep 1 } '${logPath}' | Out-Null
`;
  const started = Date.now();
  const run = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", powershellCommand(innerScript)], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      TMPDIR: temp,
      TEMP: temp,
      TMP: temp,
      ComSpec: "cmd.exe",
    },
  });
  assert.notEqual(run.status, 0, "must fail when child exits before connecting");
  assert.equal(
    run.stderr.includes(`Cannot start the command: its process ended before it connected. Its log is ${logPath}.`),
    true,
    `expected factual log-path error, got: ${run.stderr}`,
  );
  assert.ok(Date.now() - started < 10_000, `failed promptly in ${Date.now() - started} ms`);
});
