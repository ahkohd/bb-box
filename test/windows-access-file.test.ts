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

test("Start-Detached omits Windows access variables from its temporary XML file and reloads them in memory in the child", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const root = tempDir("win-detached-access");
  const temp = join(root, "tmp");
  const localAppData = join(root, "localappdata");
  const configDir = join(root, ".config", "bb-box");
  mkdirSync(temp, { recursive: true });
  mkdirSync(localAppData, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const envPath = join(configDir, "env.ps1");
  const access = { names: ["BB_REVIEW_SAMPLE", "GH_TOKEN"], parent: "host-daemon/dist/daemon-bundle" };
  const envContent = envScript("windows", { BB_BOX_ID: "bx_1" }, access, { BB_THREAD_ID: "thr_1" });
  writeFileSync(envPath, envContent);

  const captureSleepPath = join(root, "captured-sleep.txt");
  const captureReadPath = join(root, "captured-read.txt");
  const childOutPath = join(root, "child-out.txt");
  const stubReader = `public static class ${READER_TYPE} {
  public static string[] Read(string parent, string[] names) {
    return new string[] { "BB_REVIEW_SAMPLE", "demo", "GH_TOKEN", "secret-token-value" };
  }
}`;
  const innerScript = `
Set-StrictMode -Version Latest
Add-Type -TypeDefinition @'
${stubReader}
'@
$script:calls = 0
function Invoke-CimMethod {
  param($ClassName, $MethodName, $Arguments)
  $script:calls++
  if ($script:calls -eq 1) { [IO.File]::WriteAllText('${captureSleepPath}', $Arguments.CommandLine) }
  else { [IO.File]::WriteAllText('${captureReadPath}', $Arguments.CommandLine) }
  return [pscustomobject]@{ ReturnValue = 0; ProcessId = 4242 }
}
function New-CimInstance {
  param($ClassName, [switch]$ClientOnly, $Property)
  return $Property
}
function Get-CimInstance {
  param($ClassName, $Filter)
  return [pscustomobject]@{ ProcessId = 4243 }
}
$env:MY_PLAIN_VAR = 'keep-me'
. '${envPath}'
if ($env:BB_REVIEW_SAMPLE -ne 'demo') { throw 'sample missing' }
if ($env:GH_TOKEN -ne 'secret-token-value') { throw 'token missing' }
Start-Detached { Start-Sleep -Seconds 10 } job.log | Out-Null
Start-Detached { [IO.File]::WriteAllText('${childOutPath}', "$($env:MY_PLAIN_VAR)|$($env:BB_REVIEW_SAMPLE)|$($env:GH_TOKEN)|$($env:BB_THREAD_ID)") } job.log | Out-Null
`;
  const parent = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", powershellCommand(innerScript)], {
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
  assert.equal(parent.status, 0, `parent failed: ${parent.stderr}\n${parent.stdout}`);

  const xmlFiles = readdirSync(temp).filter((name) => /^bb-box-.*\.xml$/.test(name));
  assert.equal(xmlFiles.length, 2, `expected two detached xml files, got: ${xmlFiles.join(", ")}`);
  const sleepXml = xmlFiles.map((name) => join(temp, name)).find((file) => readFileSync(file, "utf8").includes("Start-Sleep -Seconds 10"));
  const readXml = xmlFiles.map((name) => join(temp, name)).find((file) => file !== sleepXml);
  assert.ok(sleepXml && readXml, "both detached XML files exist");

  const sleepXmlContent = readFileSync(sleepXml, "utf8");
  assert.equal(sleepXmlContent.includes("MY_PLAIN_VAR"), true, "non-access variables are preserved");
  assert.equal(sleepXmlContent.includes("keep-me"), true);
  assert.equal(sleepXmlContent.includes("BB_REVIEW_SAMPLE"), false, "access variable name must not be written to XML");
  assert.equal(sleepXmlContent.includes("demo"), false, "access variable value must not be written to XML");
  assert.equal(sleepXmlContent.includes("GH_TOKEN"), false, "GH_TOKEN name must not be written to XML");
  assert.equal(sleepXmlContent.includes("secret-token-value"), false, "GH_TOKEN value must not be written to XML");

  const readXmlContent = readFileSync(readXml, "utf8");
  assert.equal(readXmlContent.includes("demo"), false, "access variable value must not be written to XML");
  assert.equal(readXmlContent.includes("secret-token-value"), false, "GH_TOKEN value must not be written to XML");

  const capturedLine = readFileSync(captureReadPath, "utf8");
  const encodedMatch = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(capturedLine);
  assert.ok(encodedMatch, `expected -EncodedCommand in: ${capturedLine}`);
  const childPayload = Buffer.from(encodedMatch[1]!, "base64").toString("utf16le");
  assert.equal(childPayload.includes("demo"), false, "access variable value must not appear on command line");
  assert.equal(childPayload.includes("secret-token-value"), false, "token must not appear on command line");

  const childWrapper = `Add-Type -TypeDefinition @'\n${stubReader}\n'@\n${childPayload}`;
  const child = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", childWrapper], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      TMPDIR: temp,
      LOCALAPPDATA: localAppData,
    },
  });
  assert.equal(child.status, 0, `child failed: ${child.stderr}\n${child.stdout}`);
  assert.equal(existsSync(readXml), false, "child deletes the XML file after import");
  assert.equal(readFileSync(childOutPath, "utf8"), "keep-me|demo|secret-token-value|thr_1");
});

test("Start-Detached still works under strict mode when no Windows access env file was sourced", (t) => {
  if (spawnSync("pwsh", ["--version"]).status !== 0) return t.skip("pwsh is not installed");
  const root = tempDir("win-detached-no-env");
  const temp = join(root, "tmp");
  mkdirSync(temp, { recursive: true });
  const innerScript = `
Set-StrictMode -Version Latest
function Invoke-CimMethod {
  param($ClassName, $MethodName, $Arguments)
  return [pscustomobject]@{ ReturnValue = 0; ProcessId = 4242 }
}
function New-CimInstance {
  param($ClassName, [switch]$ClientOnly, $Property)
  return $Property
}
function Get-CimInstance {
  param($ClassName, $Filter)
  return [pscustomobject]@{ ProcessId = 4243 }
}
$env:PLAIN_ONLY = 'ok'
Start-Detached { Write-Output $env:PLAIN_ONLY } job.log | Out-Null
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
      ComSpec: "cmd.exe",
    },
  });
  assert.equal(run.status, 0, `strict mode without env.ps1 failed: ${run.stderr}\n${run.stdout}`);
  const xmlFiles = readdirSync(temp).filter((name) => /^bb-box-.*\.xml$/.test(name));
  assert.equal(xmlFiles.length, 1);
  assert.equal(readFileSync(join(temp, xmlFiles[0]!), "utf8").includes("PLAIN_ONLY"), true);
});
