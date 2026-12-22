import "./check-test-machine.mjs";
// How BB Box's server calls its host entry to hold the thread's access on a
// box (src/plugin/holder.ts), and the host entry itself (src/host/access.ts).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { spawn } from "node:child_process";
import { holderCommand } from "../src/host/access.ts";
import { hostEntry } from "../src/host/entry.ts";
import { Holders, RETIRED_TITLE, type RetiredTerminals } from "../src/plugin/holder.ts";

function world() {
  let clock = 1_000_000;
  const calls: { hostId: string; names: readonly string[] }[] = [];
  const errors: string[] = [];
  const sessions = new Map<string, { id: string; hostId: string; title: string; status: string }>([
    ["term_old", { id: "term_old", hostId: "host_a", title: RETIRED_TITLE, status: "running" }],
    ["term_mine", { id: "term_mine", hostId: "host_a", title: "a person's shell", status: "running" }],
  ]);
  let failing: string | null = null;
  /** While set, calls wait for it, as a call to a busy machine does. */
  let gate: Promise<void> | null = null;
  const logs: string[] = [];
  const terminals: RetiredTerminals = {
    list: async ({ scope }) => ({ sessions: [...sessions.values()].filter((session) => session.hostId === scope.hostId) }),
    close: async ({ terminalId }) => {
      sessions.get(terminalId)!.status = "exited";
      return {};
    },
  };
  const holders = new Holders({
    access: async (hostId, names) => {
      calls.push({ hostId, names });
      await gate;
      if (failing) throw new Error(failing);
    },
    terminals: () => terminals,
    logError: (operation) => errors.push(operation),
    log: (message) => logs.push(message),
    now: () => clock,
  });
  /** Makes calls wait until the function returned is called. */
  const slow = () => {
    let open!: () => void;
    gate = new Promise<void>((resolve) => (open = resolve));
    return () => {
      gate = null;
      open();
    };
  };
  return { holders, calls, errors, logs, sessions, slow, advance: (ms: number) => (clock += ms), fail: (message: string | null) => (failing = message) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Whether `ensure` let its command go on before the call it made was answered. */
const wentOn = (ensure: Promise<void>) => Promise.race([ensure.then(() => true), settle().then(() => false)]);

test("a machine's access is held with one call, called again after 30 s or for other names, and the old terminal is closed", async () => {
  const w = world();
  await Promise.all([w.holders.ensure("host_a", ["GH_TOKEN"]), w.holders.ensure("host_a", ["GH_TOKEN"])]);
  assert.equal(w.calls.length, 1, "two commands at once make one call");
  await w.holders.ensure("host_a", ["GH_TOKEN"]);
  assert.equal(w.calls.length, 1);
  w.advance(30_000);
  await w.holders.ensure("host_a", ["GH_TOKEN"]);
  await w.holders.ensure("host_a", ["GH_TOKEN", "MACHINE_VAR"]);
  assert.deepEqual(w.calls.map((call) => call.names), [["GH_TOKEN"], ["GH_TOKEN"], ["GH_TOKEN", "MACHINE_VAR"]]);
  w.holders.forget("host_a");
  await w.holders.ensure("host_a", ["GH_TOKEN", "MACHINE_VAR"]);
  assert.equal(w.calls.length, 4, "a machine whose worker ended is called at once");

  await settle();
  assert.equal(w.sessions.get("term_old")?.status, "exited");
  assert.equal(w.sessions.get("term_mine")?.status, "running", "only BB Box's own terminal is closed");
  assert.deepEqual(w.errors, []);
});

test("after 30 s a command goes on while BB Box calls again, but waits for a call for other names or after the worker ended", async () => {
  const w = world();
  await w.holders.ensure("host_a", ["GH_TOKEN"]);
  w.advance(30_000);
  let open = w.slow();
  assert.equal(await wentOn(w.holders.ensure("host_a", ["GH_TOKEN"])), true, "the process holds the values meanwhile");
  assert.equal(await wentOn(w.holders.ensure("host_a", ["GH_TOKEN"])), true);
  assert.equal(w.calls.length, 2, "one call in the background");
  const other = w.holders.ensure("host_a", ["GH_TOKEN", "MACHINE_VAR"]);
  assert.equal(await wentOn(other), false, "nothing holds MACHINE_VAR yet");
  open();
  await other;
  assert.deepEqual(w.calls.map((call) => call.names), [["GH_TOKEN"], ["GH_TOKEN"], ["GH_TOKEN", "MACHINE_VAR"]], "made once the call before it was answered");

  w.advance(30_000);
  w.fail("the worker did not answer");
  await w.holders.ensure("host_a", ["GH_TOKEN", "MACHINE_VAR"]);
  await settle();
  w.advance(2_000);
  open = w.slow();
  assert.equal(await wentOn(w.holders.ensure("host_a", ["GH_TOKEN", "MACHINE_VAR"])), true, "a call that failed leaves the process as it was");
  assert.equal(w.calls.length, 5);
  open();
  await settle();
  w.fail(null);

  w.holders.forget("host_a");
  open = w.slow();
  const after = w.holders.ensure("host_a", ["GH_TOKEN", "MACHINE_VAR"]);
  assert.equal(await wentOn(after), false, "the process went with the worker");
  open();
  await after;
  assert.equal(w.calls.length, 6);
  assert.deepEqual(w.errors, ["access holder", "access holder"]);
});

test("a call that fails is logged, commands go on, BB Box calls again after 2 s, and the old terminal stays until a call works", async () => {
  const w = world();
  w.fail("the worker did not answer");
  await w.holders.ensure("host_a", ["GH_TOKEN"]);
  await w.holders.ensure("host_a", ["GH_TOKEN"]);
  assert.deepEqual(w.errors, ["access holder"], "not before every command");
  await settle();
  assert.equal(w.sessions.get("term_old")?.status, "running", "the box keeps its last source");
  w.fail(null);
  w.advance(2_000);
  await w.holders.ensure("host_a", ["GH_TOKEN"]);
  await settle();
  assert.equal(w.calls.length, 2);
  assert.equal(w.sessions.get("term_old")?.status, "exited");
});

test("a machine BB does not show connected yet, as a new box's is for its first commands, is no error and is said once", async () => {
  const w = world();
  w.fail("Host is not connected");
  await w.holders.ensure("host_a", ["GH_TOKEN"]);
  w.advance(2_000);
  await w.holders.ensure("host_a", ["GH_TOKEN"]);
  assert.equal(w.calls.length, 2, "called again 2 s later");
  assert.deepEqual(w.errors, []);
  assert.equal(w.logs.length, 1);
  assert.match(w.logs[0]!, /^BB's machine host_a was not connected yet/);
  w.fail(null);
  w.advance(2_000);
  await w.holders.ensure("host_a", ["GH_TOKEN"]);
  w.advance(2_000);
  await w.holders.ensure("host_a", ["GH_TOKEN"]);
  assert.equal(w.calls.length, 3, "once it works, 30 s again");
});

/** The variables process `pid` started with, by name. */
function environ(pid: number): Map<string, string> {
  return new Map(
    readFileSync(`/proc/${pid}/environ`, "utf8")
      .split("\0")
      .filter(Boolean)
      .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)] as const),
  );
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  return !alive(pid);
}

test("on Windows, which has no sleep, the held process is Node waiting for ever (#560)", async (t) => {
  assert.deepEqual(holderCommand("linux"), ["sleep", "2147483647"]);
  const [program, ...args] = holderCommand("win32");
  assert.equal(program, process.execPath);
  const child = spawn(program!, args, { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(child.exitCode, null, "it is still running");
});

test("the host entry holds a process with the call's variables, kept until they change, with a lease on its worker", { skip: process.platform !== "linux" && "reads /proc" }, async (t) => {
  const harness = experimental_createHostEntryHarness(hostEntry({ access: { command: ["sleep", "300"] } }));
  t.after(() => harness.experimental_dispose());
  const saved = process.env.BBBOX_TEST_TOKEN;
  t.after(() => (saved === undefined ? delete process.env.BBBOX_TEST_TOKEN : (process.env.BBBOX_TEST_TOKEN = saved)));

  // BB's worker puts the daemon's current variables in process.env for each call.
  process.env.BBBOX_TEST_TOKEN = "value-one";
  const first = await harness.experimental_call("access", { names: ["BBBOX_TEST_TOKEN"] });
  assert.equal(first.started, true);
  assert.equal(environ(first.pid!).get("BBBOX_TEST_TOKEN"), "value-one");
  assert.equal(harness.experimental_getRetainedWorkerLeaseCount(), 1);

  const again = await harness.experimental_call("access", { names: ["BBBOX_TEST_TOKEN"] });
  assert.deepEqual(again, { started: false, pid: first.pid, missing: [] }, "the same values keep the same process");

  process.env.BBBOX_TEST_TOKEN = "value-two";
  const changed = await harness.experimental_call("access", { names: ["BBBOX_TEST_TOKEN"] });
  assert.equal(changed.started, true);
  assert.equal(environ(changed.pid!).get("BBBOX_TEST_TOKEN"), "value-two");
  assert.ok(await gone(first.pid!), "the old process ends once the new one runs");
  assert.equal(harness.experimental_getRetainedWorkerLeaseCount(), 1, "one lease, however many calls");

  await harness.experimental_dispose();
  assert.ok(await gone(changed.pid!), "the process ends with the worker");
  assert.equal(harness.experimental_getRetainedWorkerLeaseCount(), 0);
});

test("the host entry waits until /proc/<pid>/environ is populated before swapping holders, and ends the pending process on dispose", { skip: process.platform !== "linux" && "reads /proc" }, async (t) => {
  let holdEmpty = false;
  let emptyReads = 0;
  const harness = experimental_createHostEntryHarness(hostEntry({
    access: {
      command: ["sleep", "300"],
      readProc: async (path) => {
        if (holdEmpty) {
          emptyReads++;
          return Buffer.alloc(0);
        }
        return readFile(path);
      },
    },
  }));
  t.after(() => harness.experimental_dispose());
  const saved = process.env.BBBOX_TEST_TOKEN;
  t.after(() => (saved === undefined ? delete process.env.BBBOX_TEST_TOKEN : (process.env.BBBOX_TEST_TOKEN = saved)));

  process.env.BBBOX_TEST_TOKEN = "value-one";
  const first = await harness.experimental_call("access", { names: ["BBBOX_TEST_TOKEN"] });
  assert.equal(first.started, true);
  assert.ok(first.pid && alive(first.pid));

  holdEmpty = true;
  process.env.BBBOX_TEST_TOKEN = "value-two";
  const swapping = harness.experimental_call("access", { names: ["BBBOX_TEST_TOKEN"] });
  assert.equal(await wentOn(swapping.then(() => undefined)), false, "access waits while /proc/<pid>/environ is still empty");
  assert.ok(emptyReads > 0, "reader was polled while empty");
  assert.equal(alive(first.pid), true, "the old holder stays alive while the new one finishes exec");

  holdEmpty = false;
  const changed = await swapping;
  assert.equal(changed.started, true);
  assert.equal(environ(changed.pid!).get("BBBOX_TEST_TOKEN"), "value-two");
  assert.ok(await gone(first.pid), "the old holder ends after the new one is visible");

  let spawnedPid: number | null = null;
  let notifySawRead!: () => void;
  const sawRead = new Promise<void>((resolve) => {
    notifySawRead = resolve;
  });
  const disposingHarness = experimental_createHostEntryHarness(hostEntry({
    access: {
      command: ["sleep", "300"],
      readProc: async (path) => {
        const match = /^\/proc\/(\d+)\//.exec(path);
        if (match) spawnedPid = Number(match[1]);
        notifySawRead();
        return Buffer.alloc(0);
      },
    },
  }));
  t.after(() => disposingHarness.experimental_dispose());
  const pending = disposingHarness.experimental_call("access", { names: ["BBBOX_TEST_TOKEN"] });
  await sawRead;
  assert.ok(spawnedPid && alive(spawnedPid));
  await disposingHarness.experimental_dispose();
  assert.deepEqual(await pending, { started: false, pid: null, missing: [] });
  assert.ok(await gone(spawnedPid), "the pending process ends when the worker disposes during the wait");
  assert.equal(disposingHarness.experimental_getRetainedWorkerLeaseCount(), 0);
});

test("a call that brings no GH_TOKEN, as on a new machine BB has not given it yet, is made again after 2 s, then every 30 s once it does", async () => {
  let clock = 1_000_000;
  let missing: string[] = ["GH_TOKEN"];
  const calls: number[] = [];
  const holders = new Holders({
    access: async () => (calls.push(clock), { missing }),
    terminals: () => ({ list: async () => ({ sessions: [] }), close: async () => ({}) }),
    logError: () => {},
    now: () => clock,
  });
  await holders.ensure("host_a", ["GH_TOKEN", "GIT_AUTHOR_NAME"]);
  clock += 2_000;
  await holders.ensure("host_a", ["GH_TOKEN", "GIT_AUTHOR_NAME"]);
  assert.equal(calls.length, 2, "asked again 2 s later");
  missing = [];
  clock += 2_000;
  await holders.ensure("host_a", ["GH_TOKEN", "GIT_AUTHOR_NAME"]);
  clock += 2_000;
  await holders.ensure("host_a", ["GH_TOKEN", "GIT_AUTHOR_NAME"]);
  assert.equal(calls.length, 3, "with it, 30 s again");
  // A name the machine never has does not make it ask every 2 s.
  missing = ["LINEAR_API_TOKEN"];
  clock += 30_000;
  await holders.ensure("host_a", ["GH_TOKEN", "LINEAR_API_TOKEN"]);
  clock += 2_000;
  await holders.ensure("host_a", ["GH_TOKEN", "LINEAR_API_TOKEN"]);
  assert.equal(calls.length, 4);
});

test("the host entry's access says which of the names its call did not bring", async (t) => {
  const harness = experimental_createHostEntryHarness(hostEntry({ access: { command: ["sleep", "300"] } }));
  t.after(() => harness.experimental_dispose());
  const saved = process.env.BBBOX_TEST_TOKEN;
  delete process.env.BBBOX_TEST_TOKEN;
  t.after(() => (saved === undefined ? delete process.env.BBBOX_TEST_TOKEN : (process.env.BBBOX_TEST_TOKEN = saved)));
  assert.deepEqual((await harness.experimental_call("access", { names: ["PATH", "BBBOX_TEST_TOKEN"] })).missing, ["BBBOX_TEST_TOKEN"]);
  process.env.BBBOX_TEST_TOKEN = "value";
  assert.deepEqual((await harness.experimental_call("access", { names: ["PATH", "BBBOX_TEST_TOKEN"] })).missing, []);
});

test("refresh calls the host entry immediately and awaits completion even inside CHECK_MS, and skips empty names", async () => {
  const w = world();
  await w.holders.ensure("host_a", ["GH_TOKEN"]);
  assert.equal(w.calls.length, 1);

  await w.holders.refresh("host_a", []);
  assert.equal(w.calls.length, 1);

  const release = w.slow();
  const refreshing = w.holders.refresh("host_a", ["GH_TOKEN"]);
  assert.equal(await wentOn(refreshing), false);
  assert.equal(w.calls.length, 2);
  release();
  await refreshing;
});
