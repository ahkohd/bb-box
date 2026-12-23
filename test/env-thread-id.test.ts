import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Boxes, OPERATOR, SPARES, type BoxRecord } from "../src/core/boxes.ts";
import type { GeneralConfig } from "../src/core/config.ts";
import { accessFileRewrite, accessSetup, command, envScript } from "../src/core/in-box.ts";
import { READER_TYPE } from "../src/core/windows-access.ts";
import { FAKE_WINDOWS_KIND, FakeBackend } from "./fake-backend.ts";
import { MemoryStorage, fakeDaemon, tempDir } from "./helpers.ts";

const THREAD = "thr_holder";
const CALLER = "thr_caller";
const GENERAL: GeneralConfig = { perThreadLimit: null, enrol: true, defaultKind: "linux", sizes: {}, spares: {} };

function installedShells(): string[] {
  return ["sh", "bash", "zsh"].filter((shell) => spawnSync(shell, ["-c", ":"]).status === 0);
}

function sourceEnv(shell: string, dir: string, env: Record<string, string | undefined>): string {
  const cleanEnv: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) cleanEnv[key] = value;
  }
  const run = spawnSync(
    shell,
    ["-c", 'set -eu; . ./env; printf "%s|%s" "${BB_BOX_ID-unset}" "$(sh -c \'printf %s "${BB_THREAD_ID-unset}"\')"'],
    { cwd: dir, encoding: "utf8", env: cleanEnv },
  );
  assert.equal(run.status, 0, `${shell} failed: ${run.stderr}`);
  return run.stdout;
}

function setupWorld(
  access?: (box: BoxRecord) => Promise<{ names: readonly string[]; parent: string } | null>,
  options: { readonly windows?: boolean } = {},
) {
  const root = tempDir("world");
  const kv = new MemoryStorage();
  const windowsKind = { ...FAKE_WINDOWS_KIND, capabilities: { ...FAKE_WINDOWS_KIND.capabilities, enrol: true } };
  const backend = new FakeBackend({ root, storage: new MemoryStorage(), ...(options.windows ? { kinds: [windowsKind] } : {}) });
  const errors: string[] = [];
  const createBoxes = () =>
    new Boxes({
      kv,
      backends: {
        get: (id) => (id === backend.id ? backend : null),
        active: () => [backend],
        kinds: () => backend.kinds().map((kind) => ({ backend, kind })),
      },
      general: async () => GENERAL,
      notify: () => {},
      thread: async () => ({ state: "live", said: "live" }),
      enrol: async (box) => {
        await world.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
      },
      access,
      logError: (operation, error) => errors.push(`${operation}: ${error instanceof Error ? error.message : String(error)}`),
    });
  const world = { root, kv, backend, errors, boxes: createBoxes(), restart: () => createBoxes() };
  return world;
}

async function settled(boxes: Boxes, box: BoxRecord): Promise<BoxRecord> {
  const ready = await boxes.settled(box);
  assert.ok(ready);
  return ready;
}

test("an inherited BB_THREAD_ID survives sourcing the env file on Linux and macOS, while an unset shell gets the holder thread", () => {
  const shells = installedShells();
  assert.ok(shells.includes("sh"), "sh must be installed");
  for (const os of ["linux", "macos"] as const) {
    const dir = tempDir(`env-${os}`);
    const script = envScript(os, { BB_BOX_ID: "bx_1", BB_BOX_NAME: "calm-otter", BB_BOX_KIND: os }, undefined, {
      BB_THREAD_ID: THREAD,
    });
    writeFileSync(join(dir, "env"), script);
    for (const shell of shells) {
      assert.equal(sourceEnv(shell, dir, { BB_THREAD_ID: CALLER }), `bx_1|${CALLER}`, `${os} ${shell} keeps inherited BB_THREAD_ID`);
      assert.equal(sourceEnv(shell, dir, {}), `bx_1|${THREAD}`, `${os} ${shell} sets fallback BB_THREAD_ID when unset`);
      assert.equal(sourceEnv(shell, dir, { BB_THREAD_ID: "" }), `bx_1|${THREAD}`, `${os} ${shell} sets fallback BB_THREAD_ID when empty`);
    }
  }
});

test("Windows env.ps1 sets BB_THREAD_ID only when unset and omits it when no fallback is given", () => {
  const withFallback = envScript("windows", { BB_BOX_ID: "bx_1", BB_BOX_NAME: "amber-fox", BB_BOX_KIND: "windows-desktop" }, undefined, {
    BB_THREAD_ID: THREAD,
  });
  assert.ok(withFallback.includes("$env:BB_BOX_ID = 'bx_1'\r\n"));
  assert.ok(withFallback.includes(`if (-not $env:BB_THREAD_ID) { $env:BB_THREAD_ID = '${THREAD}' }\r\n`));
  assert.doesNotMatch(withFallback, /^\$env:BB_THREAD_ID\s*=/m);

  const withoutFallback = envScript("windows", { BB_BOX_ID: "bx_1", BB_BOX_NAME: "amber-fox", BB_BOX_KIND: "windows-desktop" });
  assert.doesNotMatch(withoutFallback, /BB_THREAD_ID/);
});

test("a macOS access-file rewrite checks the written file with shasum", () => {
  const env = envScript("macos", { BB_BOX_ID: "bx_1" }, undefined, { BB_THREAD_ID: THREAD });
  const script = accessFileRewrite("macos", env);
  assert.match(script, /shasum -a 256 < "\$HOME\/\.config\/bb-box\/env"/);
  assert.doesNotMatch(script, /sha256sum/);
});

test("thread boxes fall back to their holder thread while a user machine and a spare export no BB_THREAD_ID", async () => {
  const world = setupWorld();
  const threadBox = await settled(world.boxes, await world.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" }));
  const userMachine = await settled(world.boxes, await world.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "work-1" }));
  const spare = await settled(world.boxes, await world.boxes.acquire({ threadId: SPARES, projectId: null, kind: "linux" }));

  const threadRun = await world.boxes.run(THREAD, threadBox.name, 'printf "%s" "${BB_THREAD_ID-unset}"');
  assert.equal(threadRun.result.stdout, THREAD);
  const threadEnv = Buffer.from((await world.boxes.readFile(THREAD, threadBox.name, ".config/bb-box/env", { maxBytes: 100_000 })).data).toString("utf8");
  const threadDir = tempDir("thread-env");
  writeFileSync(join(threadDir, "env"), threadEnv);
  assert.equal(sourceEnv("sh", threadDir, { BB_THREAD_ID: CALLER }), `${threadBox.id}|${CALLER}`);

  const machineRun = await world.boxes.run(OPERATOR, userMachine.name, 'printf "%s" "${BB_THREAD_ID-unset}"');
  assert.equal(machineRun.result.stdout, "unset");
  const machineEnv = Buffer.from((await world.boxes.readFile(OPERATOR, userMachine.name, ".config/bb-box/env", { maxBytes: 100_000 })).data).toString("utf8");
  assert.doesNotMatch(machineEnv, /BB_THREAD_ID/);

  const spareRun = await world.boxes.run(SPARES, spare.name, 'printf "%s" "${BB_THREAD_ID-unset}"');
  assert.equal(spareRun.result.stdout, "unset");
  const spareEnv = Buffer.from((await world.boxes.readFile(SPARES, spare.name, ".config/bb-box/env", { maxBytes: 100_000 })).data).toString("utf8");
  assert.doesNotMatch(spareEnv, /BB_THREAD_ID/);
});

test("sweep rewrites the old env file on existing enrolled boxes once without a box_run, and updates it after a transfer", async () => {
  const accessCalls: string[] = [];
  const world = setupWorld(async (box) => {
    accessCalls.push(box.id);
    return null;
  });
  const threadBox = await settled(world.boxes, await world.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" }));
  const userMachine = await settled(world.boxes, await world.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "work-1" }));

  const writeOldEnv = (box: BoxRecord, value: string) => {
    const file = join(world.root, "fake", box.guest!.ref, ".config", "bb-box", "env");
    execFileSync("mkdir", ["-p", join(world.root, "fake", box.guest!.ref, ".config", "bb-box")]);
    writeFileSync(file, `export BB_BOX_ID='${box.id}'\nexport BB_THREAD_ID='${value}'\n`, { mode: 0o600 });
    return file;
  };
  const threadEnvPath = writeOldEnv(threadBox, THREAD);
  const machineEnvPath = writeOldEnv(userMachine, OPERATOR);

  assert.deepEqual(accessCalls, []);
  await world.boxes.sweep();
  assert.deepEqual(world.errors, []);
  assert.deepEqual([...accessCalls].sort(), [threadBox.id, userMachine.id].sort());

  const updatedMachineEnv = readFileSync(machineEnvPath, "utf8");
  assert.doesNotMatch(updatedMachineEnv, /BB_THREAD_ID/);
  const machineDir = tempDir("migrated-machine");
  writeFileSync(join(machineDir, "env"), updatedMachineEnv);
  assert.equal(sourceEnv("sh", machineDir, { BB_THREAD_ID: CALLER }), `${userMachine.id}|${CALLER}`);
  assert.equal(sourceEnv("sh", machineDir, {}), `${userMachine.id}|unset`);

  const updatedThreadEnv = readFileSync(threadEnvPath, "utf8");
  const threadDir = tempDir("migrated-thread");
  writeFileSync(join(threadDir, "env"), updatedThreadEnv);
  assert.equal(sourceEnv("sh", threadDir, { BB_THREAD_ID: CALLER }), `${threadBox.id}|${CALLER}`);
  assert.equal(sourceEnv("sh", threadDir, {}), `${threadBox.id}|${THREAD}`);

  accessCalls.length = 0;
  await world.boxes.sweep();
  assert.deepEqual(accessCalls, [], "steady-state sweep does not rewrite up-to-date env files");

  const restarted = world.restart();
  await restarted.sweep();
  assert.deepEqual(accessCalls, [], "restarted plugin keeps the recorded stamp and does not rewrite again");

  await restarted.transfer(THREAD, threadBox.name, OPERATOR);
  await restarted.sweep();
  assert.deepEqual(accessCalls, [threadBox.id], "transferring a box to the user's machines refreshes its env file once");
  assert.doesNotMatch(readFileSync(threadEnvPath, "utf8"), /BB_THREAD_ID/);

  accessCalls.length = 0;
  await restarted.sweep();
  assert.deepEqual(accessCalls, []);
});

test("command drops an inherited BB_THREAD_ID before sourcing the env file, including after a slot-user .zshenv hook loads an old holder", () => {
  const home = tempDir("slot-user-home");
  const configDir = join(home, ".config", "bb-box");
  mkdirSync(configDir, { recursive: true });
  const envPath = join(configDir, "env");
  const cleanEnv = { HOME: home, ZDOTDIR: home, PATH: process.env.PATH ?? "/usr/bin:/bin" };

  const setupRun = spawnSync("sh", ["-c", accessSetup("macos")], { cwd: home, encoding: "utf8", env: cleanEnv });
  assert.equal(setupRun.status, 0, setupRun.stderr);

  const threadAEnv = envScript("macos", { BB_BOX_ID: "bx_1" }, undefined, { BB_THREAD_ID: "thr_a" });
  const threadBEnv = envScript("macos", { BB_BOX_ID: "bx_1" }, undefined, { BB_THREAD_ID: "thr_b" });
  const operatorEnv = envScript("macos", { BB_BOX_ID: "bx_1" });

  const runSlot = (shell: string, nextEnv: string): string => {
    writeFileSync(envPath, threadAEnv, { mode: 0o600 });
    const wrapped = `cd ~ 2>/dev/null || exit 1\n${command("macos", 'printf "%s" "${BB_THREAD_ID-unset}"', { env: nextEnv })}`;
    const script = shell === "zsh" ? wrapped : `. "$HOME/.zshenv"\n${wrapped}`;
    const run = spawnSync(shell, ["-c", script], { cwd: home, encoding: "utf8", env: cleanEnv });
    assert.equal(run.status, 0, `${shell} failed: ${run.stderr}`);
    return run.stdout;
  };

  for (const shell of installedShells()) {
    assert.equal(runSlot(shell, threadBEnv), "thr_b", `${shell} drops thread A's ID and prints thread B on the first command`);
    assert.equal(runSlot(shell, operatorEnv), "unset", `${shell} drops thread A's ID after transfer to operator`);
  }

  for (const session of ["default", "desktop"] as const) {
    const linuxHome = tempDir(`linux-cmd-${session}`);
    const linuxThreadB = envScript("linux", { BB_BOX_ID: "bx_1" }, undefined, { BB_THREAD_ID: "thr_b" });
    const linuxOperator = envScript("linux", { BB_BOX_ID: "bx_1" });
    const runLinux = (nextEnv: string) =>
      spawnSync("sh", ["-c", command("linux", 'printf "%s" "${BB_THREAD_ID-unset}"', { env: nextEnv, session })], {
        cwd: linuxHome,
        encoding: "utf8",
        env: { HOME: linuxHome, PATH: process.env.PATH ?? "/usr/bin:/bin", BB_THREAD_ID: "thr_a" },
      });
    const toB = runLinux(linuxThreadB);
    assert.equal(toB.status, 0, toB.stderr);
    assert.equal(toB.stdout, "thr_b", `linux ${session} drops inherited BB_THREAD_ID`);
    const toOp = runLinux(linuxOperator);
    assert.equal(toOp.status, 0, toOp.stderr);
    assert.equal(toOp.stdout, "unset", `linux ${session} clears BB_THREAD_ID for operator`);
  }

  const macDesktop = command("macos", 'printf "%s" "${BB_THREAD_ID-unset}"', { session: "desktop" });
  assert.match(macDesktop, /unset BB_THREAD_ID; if \[ -r "\$HOME\/\.config\/bb-box\/env" \]; then \. "\$HOME\/\.config\/bb-box\/env"; fi;/);

  const winClear = "[Environment]::SetEnvironmentVariable('BB_THREAD_ID', $null); if (Test-Path -LiteralPath $bbBoxEnv) { . $bbBoxEnv }; ";
  assert.ok(command("windows", "Get-Process").includes(winClear));
  const winDesktop = command("windows", "Get-Process", { session: "desktop" });
  const desktopInner = Buffer.from(/FromBase64String\(''([A-Za-z0-9+/=]+)''\)/.exec(winDesktop)![1]!, "base64").toString("utf8");
  assert.ok(desktopInner.includes(winClear));
  const winJob = command("windows", "Get-Process", { job: { id: "0123456789ab", forget: [], prune: false } });
  const jobFile = Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)\);/.exec(winJob)![1]!, "base64").toString("utf8");
  const jobInner = Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(jobFile)![1]!, "base64").toString("utf8");
  assert.ok(jobInner.includes(winClear));
});

test("a box_run whose env file write fails while the command exits 0 does not record the stamp, so the next sweep still rewrites the file", async () => {
  const accessCalls: string[] = [];
  const world = setupWorld(async (box) => {
    accessCalls.push(box.id);
    return null;
  });
  const userMachine = await settled(world.boxes, await world.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "work-1" }));
  const dotConfig = join(world.root, "fake", userMachine.guest!.ref, ".config");
  const configDir = join(dotConfig, "bb-box");
  const envPath = join(configDir, "env");
  mkdirSync(dotConfig, { recursive: true });
  writeFileSync(configDir, "blocks mkdir -p even as root");

  const { result } = await world.boxes.run(OPERATOR, userMachine.name, "true");
  assert.equal(result.exitCode, 0);
  assert.equal(readFileSync(configDir, "utf8"), "blocks mkdir -p even as root");

  rmSync(configDir);
  mkdirSync(configDir, { recursive: true });
  writeFileSync(envPath, `export BB_BOX_ID='${userMachine.id}'\nexport BB_THREAD_ID='${OPERATOR}'\n`, { mode: 0o600 });

  accessCalls.length = 0;
  await world.boxes.sweep();
  assert.deepEqual(world.errors, []);
  assert.deepEqual(accessCalls, [userMachine.id]);
  assert.doesNotMatch(readFileSync(envPath, "utf8"), /BB_THREAD_ID/);

  accessCalls.length = 0;
  await world.boxes.sweep();
  assert.deepEqual(accessCalls, []);
});

test("returning a borrowed machine between sweeps clears the stamp so the next sweep drops the borrower's BB_THREAD_ID", async () => {
  const accessCalls: string[] = [];
  const world = setupWorld(async (box) => {
    accessCalls.push(box.id);
    return null;
  });
  const userMachine = await settled(world.boxes, await world.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "work-1" }));
  const home = join(world.root, "fake", userMachine.guest!.ref);
  const envPath = join(home, ".config", "bb-box", "env");
  const cleanEnv = { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" };

  const hook = spawnSync("sh", ["-c", accessSetup("linux")], { cwd: home, encoding: "utf8", env: cleanEnv });
  assert.equal(hook.status, 0, hook.stderr);

  await world.boxes.sweep();
  assert.deepEqual(world.errors, []);
  assert.deepEqual(accessCalls, [userMachine.id]);

  await world.boxes.transfer(OPERATOR, userMachine.name, CALLER);
  const { result } = await world.boxes.run(CALLER, userMachine.name, "true");
  assert.equal(result.exitCode, 0);
  assert.match(readFileSync(envPath, "utf8"), new RegExp(`BB_THREAD_ID='${CALLER}'`));

  const returned = await world.boxes.transfer(CALLER, userMachine.name, OPERATOR);
  assert.equal(returned.box.name, "work-1");

  const interactivePrintenv = () => {
    const run = spawnSync("bash", ["-i", "-c", 'if out=$(printenv BB_THREAD_ID); then printf "SET:%s\\n" "$out"; else printf "UNSET\\n"; fi'], {
      cwd: home,
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim().split("\n").at(-1);
  };

  assert.equal(interactivePrintenv(), `SET:${CALLER}`);

  accessCalls.length = 0;
  await world.boxes.sweep();
  assert.deepEqual(world.errors, []);
  assert.deepEqual(accessCalls, [userMachine.id]);
  assert.doesNotMatch(readFileSync(envPath, "utf8"), /BB_THREAD_ID/);
  assert.equal(interactivePrintenv(), "UNSET");

  accessCalls.length = 0;
  await world.boxes.sweep();
  assert.deepEqual(accessCalls, []);
});

function formatTwoStamp(box: Pick<BoxRecord, "capabilities" | "id" | "name" | "kind" | "threadId" | "enrol">): string {
  const holder = box.threadId !== SPARES && box.threadId !== OPERATOR ? box.threadId : null;
  return createHash("sha256")
    .update(JSON.stringify([2, box.capabilities.os, box.id, box.name, box.kind, holder, box.enrol.hostId]))
    .digest("hex")
    .slice(0, 16);
}

function formatThreeStamp(
  box: Pick<BoxRecord, "capabilities" | "id" | "name" | "kind" | "threadId" | "enrol">,
  names: readonly string[],
): string {
  const holder = box.threadId !== SPARES && box.threadId !== OPERATOR ? box.threadId : null;
  return createHash("sha256")
    .update(JSON.stringify([3, box.capabilities.os, box.id, box.name, box.kind, holder, box.enrol.hostId, names]))
    .digest("hex")
    .slice(0, 16);
}

test("sweep rewrites boxes stamped with the old env-file format without a box_run, including borrowed boxes and retries after a failed write", async (t) => {
  const daemon = await fakeDaemon([{ FOO: "value-from-new-loader" }]);
  t.after(daemon.stop);
  const accessCalls: string[] = [];
  const world = setupWorld(async (box) => {
    accessCalls.push(box.id);
    return { names: ["FOO"], parent: daemon.parent };
  });

  const threadBox = await settled(world.boxes, await world.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" }));
  const borrowedBox = await settled(world.boxes, await world.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "work-2" }));
  await world.boxes.transfer(OPERATOR, borrowedBox.name, CALLER);
  const borrowed = (await world.boxes.find(borrowedBox.id))!;

  const writeStaleEnv = async (box: BoxRecord) => {
    const dir = join(world.root, "fake", box.guest!.ref, ".config", "bb-box");
    const file = join(dir, "env");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, `export BB_BOX_ID='${box.id}'\n`, { mode: 0o600 });
    await world.kv.set(`env-file/${box.id}`, formatTwoStamp(box));
    return file;
  };
  const threadEnvPath = await writeStaleEnv(threadBox);
  const borrowedEnvPath = await writeStaleEnv(borrowed);

  const blockedDir = join(world.root, "fake", threadBox.guest!.ref, ".config", "bb-box");
  rmSync(blockedDir, { recursive: true, force: true });
  writeFileSync(blockedDir, "blocks rewrite");

  await world.boxes.sweep();
  assert.equal(world.errors.length, 1, "failed rewrite is logged");
  assert.equal(await world.kv.get<string>(`env-file/${threadBox.id}`), formatTwoStamp(threadBox), "failed rewrite keeps old stamp");
  assert.notEqual(await world.kv.get<string>(`env-file/${borrowed.id}`), formatTwoStamp(borrowed), "borrowed box with old stamp is upgraded");
  const borrowedRun = spawnSync("sh", ["-c", `. '${borrowedEnvPath}' && printf %s "$FOO"`], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(borrowedRun.status, 0, borrowedRun.stderr);
  assert.equal(borrowedRun.stdout, "value-from-new-loader");

  rmSync(blockedDir);
  mkdirSync(blockedDir, { recursive: true });
  writeFileSync(threadEnvPath, `export BB_BOX_ID='${threadBox.id}'\n`, { mode: 0o600 });
  accessCalls.length = 0;
  world.errors.length = 0;

  await world.boxes.sweep();
  assert.deepEqual(world.errors, []);
  assert.deepEqual(accessCalls, [threadBox.id], "failed write is tried again on next sweep");
  const threadRun = spawnSync("sh", ["-c", `. '${threadEnvPath}' && printf %s "$FOO"`], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(threadRun.status, 0, threadRun.stderr);
  assert.equal(threadRun.stdout, "value-from-new-loader");

  accessCalls.length = 0;
  await world.boxes.sweep();
  assert.deepEqual(accessCalls, [], "steady-state sweep skips upgraded boxes");
});

test("sweep rewrites a Windows box stamped with the old env-file format and retries when the write fails", async () => {
  const recordedScripts: string[] = [];
  let failWrite = true;
  const world = setupWorld(async () => ({ names: ["GH_TOKEN"], parent: "host-daemon/dist/daemon-bundle" }), { windows: true });
  const windowsBox = await settled(world.boxes, await world.boxes.acquire({ threadId: THREAD, projectId: null, kind: "windows" }));
  await world.kv.set(`env-file/${windowsBox.id}`, formatTwoStamp(windowsBox));

  const originalTransports = world.backend.transports.bind(world.backend);
  world.backend.transports = async (guest, kind) => {
    const transports = await originalTransports(guest, kind);
    return {
      ...transports,
      command: {
        ...transports.command!,
        run: async (script) => {
          recordedScripts.push(script);
          if (failWrite) return { exitCode: 1, stdout: "", stderr: "disk busy", timedOut: false, truncated: false, durationMs: 0 };
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 0 };
        },
      },
    };
  };

  await world.boxes.sweep();
  assert.equal(recordedScripts.length, 1);
  assert.equal(recordedScripts[0]!.includes(READER_TYPE), true);
  assert.equal(await world.kv.get<string>(`env-file/${windowsBox.id}`), formatTwoStamp(windowsBox), "failed Windows write keeps old stamp");

  failWrite = false;
  world.errors.length = 0;
  await world.boxes.sweep();
  assert.deepEqual(world.errors, []);
  assert.equal(recordedScripts.length, 2, "Windows write is retried on next sweep");
  assert.notEqual(await world.kv.get<string>(`env-file/${windowsBox.id}`), formatTwoStamp(windowsBox));

  await world.boxes.sweep();
  assert.equal(recordedScripts.length, 2, "upgraded Windows box is not rewritten again");
});

test("sweep upgrades boxes stamped with env-file format 3 to format 4 without a box_run", async (t) => {
  const daemon = await fakeDaemon([{ FOO: "from-worker" }]);
  t.after(daemon.stop);
  const accessCalls: string[] = [];
  const world = setupWorld(async (box) => {
    accessCalls.push(box.id);
    return { names: ["FOO"], parent: daemon.parent };
  });

  const box = await settled(world.boxes, await world.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" }));
  const dir = join(world.root, "fake", box.guest!.ref, ".config", "bb-box");
  const file = join(dir, "env");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `export BB_BOX_ID='${box.id}'\n`, { mode: 0o600 });
  const v3Stamp = formatThreeStamp(box, []);
  await world.kv.set(`env-file/${box.id}`, v3Stamp);

  await world.boxes.sweep();
  assert.deepEqual(world.errors, []);
  assert.deepEqual(accessCalls, [box.id]);
  assert.notEqual(await world.kv.get<string>(`env-file/${box.id}`), v3Stamp);
  const upgraded = spawnSync("sh", ["-c", `. '${file}' && printf %s "$FOO"`], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assert.equal(upgraded.stdout, "from-worker");

  accessCalls.length = 0;
  await world.boxes.sweep();
  assert.deepEqual(accessCalls, []);
});
