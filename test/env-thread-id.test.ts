import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Boxes, OPERATOR, SPARES, type BoxRecord } from "../src/core/boxes.ts";
import type { GeneralConfig } from "../src/core/config.ts";
import { accessFileRewrite, envScript } from "../src/core/in-box.ts";
import { FakeBackend } from "./fake-backend.ts";
import { MemoryStorage, tempDir } from "./helpers.ts";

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

function setupWorld(access?: (box: BoxRecord) => Promise<{ names: readonly string[]; parent: string } | null>) {
  const root = tempDir("world");
  const kv = new MemoryStorage();
  const backend = new FakeBackend({ root, storage: new MemoryStorage() });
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
