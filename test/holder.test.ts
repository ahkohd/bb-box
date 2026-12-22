import "./check-test-machine.mjs";
// How BB Box's server calls its host entry to hold the thread's access on a
// box (src/plugin/holder.ts), and the host entry itself (src/host/access.ts).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { spawn } from "node:child_process";
import { HOLDER_MARK, HOLDER_MARK_VALUE } from "../src/core/holder-mark.ts";
import { HOLDER_RENEW_AFTER_MS, HOLDER_TTL_SECONDS, holderCommand } from "../src/host/access.ts";
import { hostEntry } from "../src/host/entry.ts";
import { Holders, RETIRED_TITLE, type AccessAnswer, type FreshHolderTarget, type HolderTarget, type RetiredTerminals } from "../src/plugin/holder.ts";

function world() {
  let clock = 1_000_000;
  const calls: { hostId: string; names: readonly string[]; allOf?: readonly (readonly string[])[] }[] = [];
  const errors: string[] = [];
  const sessions = new Map<string, { id: string; hostId: string; title: string; status: string }>([
    ["term_old", { id: "term_old", hostId: "host_a", title: RETIRED_TITLE, status: "running" }],
    ["term_mine", { id: "term_mine", hostId: "host_a", title: "a person's shell", status: "running" }],
  ]);
  let failing: string | null = null;
  let answer: AccessAnswer | void = undefined;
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
    access: async (hostId, target) => {
      calls.push({ hostId, names: target.names, ...(target.allOf ? { allOf: target.allOf } : {}) });
      await gate;
      if (failing) throw new Error(failing);
      return answer;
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
  return {
    holders,
    calls,
    errors,
    logs,
    sessions,
    slow,
    advance: (ms: number) => (clock += ms),
    fail: (message: string | null) => (failing = message),
    respond: (next: AccessAnswer | void) => (answer = next),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Whether `ensure` let its command go on before the call it made was answered. */
const wentOn = (ensure: Promise<unknown>) => Promise.race([ensure.then(() => true), settle().then(() => false)]);

test("a machine's access is held with one call, called again after 30 s or for other names, and the old terminal is closed", async () => {
  const w = world();
  await Promise.all([w.holders.ensure("host_a", { names: ["GH_TOKEN"] }), w.holders.ensure("host_a", { names: ["GH_TOKEN"] })]);
  assert.equal(w.calls.length, 1, "two commands at once make one call");
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
  assert.equal(w.calls.length, 1);
  w.advance(30_000);
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
  await w.holders.ensure("host_a", { names: ["GH_TOKEN", "MACHINE_VAR"] });
  assert.deepEqual(w.calls.map((call) => call.names), [["GH_TOKEN"], ["GH_TOKEN"], ["GH_TOKEN", "MACHINE_VAR"]]);
  w.holders.forget("host_a");
  await w.holders.ensure("host_a", { names: ["GH_TOKEN", "MACHINE_VAR"] });
  assert.equal(w.calls.length, 4, "a machine whose worker ended is called at once");

  await settle();
  assert.equal(w.sessions.get("term_old")?.status, "exited");
  assert.equal(w.sessions.get("term_mine")?.status, "running", "only BB Box's own terminal is closed");
  assert.deepEqual(w.errors, []);
});

test("after 30 s a command goes on while BB Box calls again, but waits for a call for other names or after the worker ended", async () => {
  const w = world();
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
  w.advance(30_000);
  let open = w.slow();
  assert.equal(await wentOn(w.holders.ensure("host_a", { names: ["GH_TOKEN"] })), true, "the process holds the values meanwhile");
  assert.equal(await wentOn(w.holders.ensure("host_a", { names: ["GH_TOKEN"] })), true);
  assert.equal(w.calls.length, 2, "one call in the background");
  const other = w.holders.ensure("host_a", { names: ["GH_TOKEN", "MACHINE_VAR"] });
  assert.equal(await wentOn(other), false, "nothing holds MACHINE_VAR yet");
  open();
  await other;
  assert.deepEqual(w.calls.map((call) => call.names), [["GH_TOKEN"], ["GH_TOKEN"], ["GH_TOKEN", "MACHINE_VAR"]], "made once the call before it was answered");

  w.advance(30_000);
  w.fail("the worker did not answer");
  await w.holders.ensure("host_a", { names: ["GH_TOKEN", "MACHINE_VAR"] });
  await settle();
  w.advance(2_000);
  open = w.slow();
  assert.equal(await wentOn(w.holders.ensure("host_a", { names: ["GH_TOKEN", "MACHINE_VAR"] })), true, "a call that failed leaves the process as it was");
  assert.equal(w.calls.length, 5);
  open();
  await settle();
  w.fail(null);

  w.holders.forget("host_a");
  open = w.slow();
  const after = w.holders.ensure("host_a", { names: ["GH_TOKEN", "MACHINE_VAR"] });
  assert.equal(await wentOn(after), false, "the process went with the worker");
  open();
  await after;
  assert.equal(w.calls.length, 6);
  assert.deepEqual(w.errors, ["access holder", "access holder"]);
});

test("a call that fails is logged, commands go on, BB Box calls again after 2 s, and the old terminal stays until a call works", async () => {
  const w = world();
  w.fail("the worker did not answer");
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
  assert.deepEqual(w.errors, ["access holder"], "not before every command");
  await settle();
  assert.equal(w.sessions.get("term_old")?.status, "running", "the box keeps its last source");
  w.fail(null);
  w.advance(2_000);
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
  await settle();
  assert.equal(w.calls.length, 2);
  assert.equal(w.sessions.get("term_old")?.status, "exited");
});

test("a machine BB does not show connected yet, as a new box's is for its first commands, is no error and is said once", async () => {
  const w = world();
  w.fail("Host is not connected");
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
  w.advance(2_000);
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
  assert.equal(w.calls.length, 2, "called again 2 s later");
  assert.deepEqual(w.errors, []);
  assert.equal(w.logs.length, 1);
  assert.match(w.logs[0]!, /^BB's machine host_a was not connected yet/);
  w.fail(null);
  w.advance(2_000);
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
  w.advance(2_000);
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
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

test("on Windows, which has no sleep, the held process is Node waiting for HOLDER_TTL_SECONDS (#560)", async (t) => {
  assert.deepEqual(holderCommand("linux"), ["sleep", String(HOLDER_TTL_SECONDS)]);
  assert.equal(HOLDER_TTL_SECONDS, 1_800);
  const [program, ...args] = holderCommand("win32");
  assert.equal(program, process.execPath);
  const child = spawn(program!, args, { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(child.exitCode, null, "it is still running");

  const [shortProgram, ...shortArgs] = holderCommand("win32", 1);
  const expiring = spawn(shortProgram!, shortArgs, { stdio: "ignore" });
  t.after(() => expiring.kill("SIGKILL"));
  const exited = await new Promise<number | null>((resolve) => expiring.once("exit", (code) => resolve(code)));
  assert.equal(exited, 0, "a Windows holder ends by itself when its TTL elapses");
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
  await holders.ensure("host_a", { names: ["GH_TOKEN", "GIT_AUTHOR_NAME"] });
  clock += 2_000;
  await holders.ensure("host_a", { names: ["GH_TOKEN", "GIT_AUTHOR_NAME"] });
  assert.equal(calls.length, 2, "asked again 2 s later");
  missing = [];
  clock += 2_000;
  await holders.ensure("host_a", { names: ["GH_TOKEN", "GIT_AUTHOR_NAME"] });
  clock += 2_000;
  await holders.ensure("host_a", { names: ["GH_TOKEN", "GIT_AUTHOR_NAME"] });
  assert.equal(calls.length, 3, "with it, 30 s again");
  // A name the machine never has does not make it ask every 2 s.
  missing = ["LINEAR_API_TOKEN"];
  clock += 30_000;
  await holders.ensure("host_a", { names: ["GH_TOKEN", "LINEAR_API_TOKEN"] });
  clock += 2_000;
  await holders.ensure("host_a", { names: ["GH_TOKEN", "LINEAR_API_TOKEN"] });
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
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
  assert.equal(w.calls.length, 1);

  await w.holders.refresh("host_a", { names: [] });
  assert.equal(w.calls.length, 2, "clears an existing non-empty holder once when names become empty");
  assert.deepEqual(w.calls[1]!.names, []);

  await w.holders.refresh("host_a", { names: [] });
  assert.equal(w.calls.length, 2, "skips empty refresh once holder is already empty");

  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] });
  assert.equal(w.calls.length, 3);

  const release = w.slow();
  const refreshing = w.holders.refresh("host_a", { names: ["GH_TOKEN"] });
  assert.equal(await wentOn(refreshing), false);
  assert.equal(w.calls.length, 4);
  release();
  await refreshing;
});

test("the host entry starts the holder with only runtime vars, listed names, allOf groups when complete, and the holder mark", { skip: process.platform !== "linux" && "reads /proc" }, async (t) => {
  const harness = experimental_createHostEntryHarness(hostEntry({ access: { command: ["sleep", "300"] } }));
  t.after(() => harness.experimental_dispose());
  const keys = [
    "BBBOX_TEST_KEEP",
    "BBBOX_TEST_REMOVED",
    "BBBOX_TEST_G1",
    "BBBOX_TEST_G2",
    "BBBOX_TEST_G3",
    "BBBOX_TEST_G4",
  ] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  process.env.BBBOX_TEST_KEEP = "kept-value";
  process.env.BBBOX_TEST_REMOVED = "stale-startup-value";
  process.env.BBBOX_TEST_G1 = "only-one-present";
  delete process.env.BBBOX_TEST_G2;
  delete process.env.BBBOX_TEST_G3;
  delete process.env.BBBOX_TEST_G4;

  const group = ["BBBOX_TEST_G1", "BBBOX_TEST_G2", "BBBOX_TEST_G3", "BBBOX_TEST_G4"];
  const partial = await harness.experimental_call("access", { names: ["BBBOX_TEST_KEEP"], allOf: [group] });
  assert.equal(partial.started, true);
  const partialEnv = environ(partial.pid!);
  assert.equal(partialEnv.get(HOLDER_MARK), HOLDER_MARK_VALUE);
  assert.equal(partialEnv.get("BBBOX_TEST_KEEP"), "kept-value");
  assert.equal(partialEnv.has("BBBOX_TEST_REMOVED"), false);
  assert.equal(partialEnv.has("BBBOX_TEST_G1"), false);
  assert.equal(partialEnv.has("HOME"), false);

  process.env.BBBOX_TEST_G2 = "two";
  process.env.BBBOX_TEST_G3 = "three";
  process.env.BBBOX_TEST_G4 = "four";
  const complete = await harness.experimental_call("access", { names: ["BBBOX_TEST_KEEP"], allOf: [group] });
  assert.equal(complete.started, true);
  const completeEnv = environ(complete.pid!);
  assert.equal(completeEnv.get(HOLDER_MARK), HOLDER_MARK_VALUE);
  assert.equal(completeEnv.get("BBBOX_TEST_G1"), "only-one-present");
  assert.equal(completeEnv.get("BBBOX_TEST_G4"), "four");
  assert.equal(completeEnv.has("BBBOX_TEST_REMOVED"), false);

  const empty = await harness.experimental_call("access", { names: [] });
  assert.equal(empty.started, true);
  const emptyEnv = environ(empty.pid!);
  assert.equal(emptyEnv.get(HOLDER_MARK), HOLDER_MARK_VALUE);
  assert.equal(emptyEnv.has("BBBOX_TEST_KEEP"), false);
  assert.equal(emptyEnv.has("BBBOX_TEST_G1"), false);
});

test("ensure reads names afresh inside background refresh, leaves an existing holder alone on read failure, and falls back only with no holder yet", async () => {
  const w = world();
  let fresh: FreshHolderTarget = { names: ["GH_TOKEN"], known: true };
  let readGate: Promise<void> | null = null;
  let reads = 0;
  const readFresh = async () => {
    reads++;
    await readGate;
    return fresh;
  };

  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] }, readFresh);
  assert.equal(w.calls.length, 1);
  assert.deepEqual(w.calls[0]!.names, ["GH_TOKEN"]);

  w.advance(30_000);
  fresh = { names: [], known: true };
  let openRead!: () => void;
  readGate = new Promise<void>((resolve) => {
    openRead = resolve;
  });
  const bg = w.holders.ensure("host_a", { names: ["GH_TOKEN"] }, readFresh);
  assert.equal(await wentOn(bg), true, "command does not wait for fresh read when holder already exists");
  openRead();
  readGate = null;
  await settle();
  assert.equal(w.calls.length, 2);
  assert.deepEqual(w.calls[1]!.names, [], "background refresh drops removed name instead of calling holder with stale list");

  w.advance(30_000);
  fresh = { names: ["GH_TOKEN"], known: true };
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] }, readFresh);
  assert.equal(w.calls.length, 3);

  w.advance(30_000);
  fresh = { names: ["GH_TOKEN"], known: false };
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] }, readFresh);
  await settle();
  assert.equal(w.calls.length, 3, "failed fresh read leaves existing holder alone");

  w.advance(1_999);
  const readsBeforeRetry = reads;
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] }, readFresh);
  await settle();
  assert.equal(reads, readsBeforeRetry, "failed fresh read waits RETRY_MS before trying again");

  w.advance(1);
  fresh = { names: ["GH_TOKEN"], known: true };
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] }, readFresh);
  await settle();
  assert.equal(w.calls.length, 4, "retries after RETRY_MS and refreshes once BB answers");

  w.holders.forget("host_a");
  fresh = { names: ["GH_TOKEN"], known: false };
  await w.holders.ensure("host_a", { names: ["GH_TOKEN"] }, readFresh);
  assert.equal(w.calls.length, 5, "with no holder yet, failed fresh read falls back to last known list");
  assert.deepEqual(w.calls[4]!.names, ["GH_TOKEN"]);
});

test("when a removal races between the fresh read and a holder swap, the post-check replaces the holder immediately", async () => {
  const w = world();
  let state: FreshHolderTarget = { names: ["GH_TOKEN"], known: true };
  let callIndex = 0;
  w.respond({ started: true });
  const holders = new Holders({
    access: async (hostId, target: HolderTarget) => {
      callIndex++;
      w.calls.push({ hostId, names: target.names });
      if (callIndex === 2) {
        state = { names: [], known: true };
      }
      return { started: true };
    },
    terminals: () => ({ list: async () => ({ sessions: [] }), close: async () => ({}) }),
    logError: () => {},
    now: () => clock,
  });
  let clock = 1_000_000;
  await holders.ensure("host_a", { names: ["GH_TOKEN"] }, async () => state);
  assert.deepEqual(w.calls.map((c) => c.names), [["GH_TOKEN"]]);

  clock += 30_000;
  await holders.ensure("host_a", { names: ["GH_TOKEN"] }, async () => state);
  await settle();
  assert.deepEqual(w.calls.map((c) => c.names), [["GH_TOKEN"], ["GH_TOKEN"], []]);
});

test("the host entry renews a holder before expiry starting the new one before ending the old one, and replaces a dead holder", { skip: process.platform !== "linux" && "reads /proc" }, async (t) => {
  let clock = 1_000_000;
  let holdEmpty = false;
  const harness = experimental_createHostEntryHarness(
    hostEntry({
      access: {
        command: ["sleep", "300"],
        now: () => clock,
        readProc: async (path) => (holdEmpty ? Buffer.alloc(0) : readFile(path)),
      },
    }),
  );
  t.after(() => harness.experimental_dispose());
  const saved = process.env.BBBOX_TEST_TOKEN;
  t.after(() => (saved === undefined ? delete process.env.BBBOX_TEST_TOKEN : (process.env.BBBOX_TEST_TOKEN = saved)));
  process.env.BBBOX_TEST_TOKEN = "stable-value";

  const first = await harness.experimental_call("access", { names: ["BBBOX_TEST_TOKEN"] });
  assert.equal(first.started, true);
  assert.ok(first.pid && alive(first.pid));

  clock += HOLDER_RENEW_AFTER_MS - 1;
  const kept = await harness.experimental_call("access", { names: ["BBBOX_TEST_TOKEN"] });
  assert.equal(kept.started, false);
  assert.equal(kept.pid, first.pid, "holder is reused while younger than HOLDER_RENEW_AFTER_MS");

  clock += 1;
  holdEmpty = true;
  const renewing = harness.experimental_call("access", { names: ["BBBOX_TEST_TOKEN"] });
  assert.equal(await wentOn(renewing), false, "renewal waits until the replacement populates /proc");
  assert.equal(alive(first.pid), true, "the old holder stays alive while the replacement starts");
  holdEmpty = false;
  const renewed = await renewing;
  assert.equal(renewed.started, true);
  assert.ok(renewed.pid && renewed.pid !== first.pid);
  assert.equal(environ(renewed.pid).get("BBBOX_TEST_TOKEN"), "stable-value");
  assert.ok(await gone(first.pid), "the old holder ends only after the replacement is ready");

  process.kill(renewed.pid, "SIGKILL");
  assert.ok(await gone(renewed.pid));
  const replaced = await harness.experimental_call("access", { names: ["BBBOX_TEST_TOKEN"] });
  assert.equal(replaced.started, true);
  assert.ok(replaced.pid && replaced.pid !== renewed.pid && alive(replaced.pid));
});

test("an initial call that brings none of the asked names retries after 2 s even without GH_TOKEN, and goes back to 30 s once any name arrives", async () => {
  let clock = 1_000_000;
  let missing: string[] = ["DEMO_A", "DEMO_B"];
  const calls: number[] = [];
  const holders = new Holders({
    access: async () => (calls.push(clock), { missing }),
    terminals: () => ({ list: async () => ({ sessions: [] }), close: async () => ({}) }),
    logError: () => {},
    now: () => clock,
  });
  await holders.ensure("host_a", { names: ["DEMO_A", "DEMO_B"] });
  assert.equal(calls.length, 1);

  clock += 1_999;
  await holders.ensure("host_a", { names: ["DEMO_A", "DEMO_B"] });
  assert.equal(calls.length, 1);

  clock += 1;
  missing = ["DEMO_B"];
  await holders.ensure("host_a", { names: ["DEMO_A", "DEMO_B"] });
  await settle();
  assert.equal(calls.length, 2, "retried after 2 s when the first call brought none of the asked names");

  clock += 2_000;
  await holders.ensure("host_a", { names: ["DEMO_A", "DEMO_B"] });
  await settle();
  assert.equal(calls.length, 2, "waits 30 s once at least one non-GH_TOKEN variable arrived");

  clock += 28_000;
  await holders.ensure("host_a", { names: ["DEMO_A", "DEMO_B"] });
  await settle();
  assert.equal(calls.length, 3);
});

test("forget during a pending call prevents a late answer or failure from restoring #held or #called", async () => {
  const clock = 1_000_000;
  let calls = 0;
  const gates: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const holders = new Holders({
    access: async () => {
      calls++;
      await new Promise<void>((resolve, reject) => {
        gates.push({ resolve, reject });
      });
      return { started: true, missing: [] };
    },
    terminals: () => ({ list: async () => ({ sessions: [] }), close: async () => ({}) }),
    logError: () => {},
    now: () => clock,
  });

  const first = holders.ensure("host_a", { names: ["GH_TOKEN"] });
  assert.equal(calls, 1);
  holders.forget("host_a");
  gates[0]!.resolve();
  await first;
  assert.equal(holders.hasNonEmpty("host_a"), false, "late success after forget must not restore #held");

  const afterSuccess = holders.ensure("host_a", { names: ["GH_TOKEN"] });
  assert.equal(calls, 2, "next command calls the replacement worker immediately instead of trusting late #called");
  assert.equal(await wentOn(afterSuccess), false, "next command waits because #held was not restored");
  gates[1]!.resolve();
  await afterSuccess;
  assert.equal(holders.hasNonEmpty("host_a"), true);

  const failedFirst = holders.ensure("host_b", { names: ["GH_TOKEN"] });
  assert.equal(calls, 3);
  holders.forget("host_b");
  gates[2]!.reject(new Error("worker exited"));
  await failedFirst;

  const afterFailure = holders.ensure("host_b", { names: ["GH_TOKEN"] });
  assert.equal(calls, 4, "late failure after forget must not block the replacement worker for RETRY_MS");
  gates[3]!.resolve();
  await afterFailure;

  const overlapOld = holders.ensure("host_c", { names: ["GH_TOKEN"] });
  assert.equal(calls, 5);
  holders.forget("host_c");
  const overlapNew = holders.ensure("host_c", { names: ["GH_TOKEN"] });
  assert.equal(calls, 6, "forget lets a new worker call start without waiting for the forgotten pending call");
  gates[5]!.resolve();
  await overlapNew;
  gates[4]!.resolve();
  await overlapOld;
  assert.equal(holders.hasNonEmpty("host_c"), true);
});
