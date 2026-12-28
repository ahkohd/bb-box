import "./check-test-machine.mjs";
// The helper that starts BB Box's short-lived child processes in place of BB's server (forker.ts).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startChild, stopForker, type ChildLike } from "../src/transports/forker.ts";
import { CommandLine } from "../src/transports/process.ts";
import { isSignallablePid, timedSpawn } from "../src/transports/spawns.ts";
import { stopBuildScript } from "../src/backends/tart/host.ts";
import { tempDir } from "./helpers.ts";

/** Everything a child said, and how it ended. */
function collect(child: ChildLike): Promise<{ out: string; err: string; code: number | null; signal: string | null; exitCode: number | null }> {
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
  return new Promise((resolve) => child.on("close", (code: number | null, signal: string | null) => resolve({ out, err, code, signal, exitCode: child.exitCode })));
}

test("a child started from the helper gets its stdin, and gives back its output, errors and exit code, in order", async () => {
  const child = startChild("sh", ["-c", "cat; echo to-err >&2; exit 3"], { site: "test" });
  const done = collect(child);
  child.stdin.write("hello ");
  child.stdin.end("world\n");
  const result = await done;
  assert.deepEqual(result, { out: "hello world\n", err: "to-err\n", code: 3, signal: null, exitCode: 3 });
  assert.ok(typeof child.pid === "number" && child.pid > 0);
});

test("a child from the helper is killed, gives its environment and folder, and a missing program is an error", async () => {
  const sleeper = startChild("sleep", ["30"], { site: "test" });
  const ended = collect(sleeper);
  await new Promise((resolve) => sleeper.once("spawn", resolve));
  assert.equal(sleeper.kill("SIGKILL"), true);
  assert.deepEqual([(await ended).signal, sleeper.signalCode], ["SIGKILL", "SIGKILL"]);

  const env = startChild("sh", ["-c", 'printf "%s %s" "$BB_FORKER_TEST" "$(pwd)"'], { env: { ...process.env, BB_FORKER_TEST: "yes" }, cwd: "/tmp", site: "test" });
  env.stdin.end();
  assert.equal((await collect(env)).out, "yes /tmp");

  const missing = startChild("bb-box-no-such-program", [], { site: "test" });
  const error = new Promise<Error>((resolve) => missing.once("error", resolve));
  missing.stdin.end();
  assert.match((await error).message, /ENOENT/);
});

test("a large output comes back whole, and in order, through the helper", async () => {
  const child = startChild("sh", ["-c", "head -c 8000000 /dev/zero | tr '\\0' 'x'"], { site: "test" });
  child.stdin.end();
  const result = await collect(child);
  assert.equal(result.out.length, 8_000_000);
  assert.equal(result.code, 0);
});

test("a child whose streams are ignored ends at once, though what it left in the background runs on, as ssh's master does", async () => {
  const child = startChild("sh", ["-c", "sleep 3 & echo $! > /dev/null; exit 0"], { stdio: "ignore", site: "test" });
  const began = Date.now();
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(code, 0);
  assert.ok(Date.now() - began < 2_000, "it waited for the background process");
});

function neverSignalled(child: ReturnType<typeof spawn>): () => boolean {
  const handle = (child as unknown as { _handle: { kill(signal: number): number } | null })._handle;
  assert.ok(handle, "Node keeps the handle of a child that could not start until the turn that tells its error");
  let signalled = false;
  handle.kill = () => ((signalled = true), 0);
  return () => signalled;
}

test("a child started here whose program could not start is never signalled, as Node would signal a process ID that is not its own, its group's when that reads 0 (#1004)", async () => {
  const missing = timedSpawn(() => spawn("bb-box-no-such-program", [], { stdio: "ignore" }), "test");
  const failed = new Promise((resolve) => missing.once("error", resolve));
  const signalled = neverSignalled(missing);
  assert.equal(missing.kill("SIGKILL"), false);
  assert.equal(signalled(), false);
  await failed;

  const controller = new AbortController();
  const aborted = timedSpawn(() => spawn("bb-box-no-such-program", [], { stdio: "ignore", signal: controller.signal }), "test");
  const abortFailed = new Promise((resolve) => aborted.once("error", resolve));
  const abortSignalled = neverSignalled(aborted);
  controller.abort();
  assert.equal(abortSignalled(), false, "nor when its abort signal fires");
  await abortFailed;
});

const NEVER_STARTS = `const cp = require("node:child_process");
const spawn = cp.ChildProcess.prototype.spawn;
cp.ChildProcess.prototype.spawn = function (options) {
  const result = spawn.call(this, options);
  if (this.pid === undefined && this._handle && options.file === "bb-box-never-starts") {
    this._handle.onexit = () => {};
    this._handle.kill = (signal) => (process.kill(0, signal), 0);
  }
  return result;
};
`;

const SIGNALS_UNSTARTED = (forker: string, spawns: string) => `import { spawn } from "node:child_process";
import { startChild, stopForker } from ${JSON.stringify(forker)};
import { timedSpawn } from ${JSON.stringify(spawns)};
const direct = timedSpawn(() => spawn("bb-box-never-starts", [], { stdio: "ignore" }), "test");
direct.kill("SIGKILL");
const helped = startChild("bb-box-never-starts", [], { site: "test" });
const sleeper = startChild("sleep", ["30"], { site: "test" });
await new Promise((resolve) => sleeper.once("spawn", resolve));
helped.kill("SIGKILL");
await new Promise((resolve) => setTimeout(resolve, 300));
stopForker();
await new Promise((resolve) => setTimeout(resolve, 300));
console.log("survived");
`;

test("neither a child started here nor one from the helper is signalled before it starts: a process group of its own, as Node's kill would signal it then, survives (#1004)", async () => {
  const dir = tempDir("forker-group");
  const preload = join(dir, "never-starts.cjs");
  const script = join(dir, "signals-unstarted.mts");
  writeFileSync(preload, NEVER_STARTS);
  writeFileSync(script, SIGNALS_UNSTARTED(new URL("../src/transports/forker.ts", import.meta.url).pathname, new URL("../src/transports/spawns.ts", import.meta.url).pathname));
  const group = spawn(process.execPath, [script], { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_OPTIONS: `--require ${preload}` } });
  let out = "";
  let err = "";
  group.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  group.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
  const [code, signal] = await new Promise<[number | null, string | null]>((resolve) => group.once("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal])));
  assert.deepEqual({ code, signal, out }, { code: 0, signal: null, out: "survived\n" }, err);
});

test("only a positive whole process ID is ever signalled: never 0, which is the caller's own group, a negative, which is a group, NaN or none (#1004)", () => {
  for (const pid of [0, -0, -1, -4242, Number.NaN, 1.5, Number.POSITIVE_INFINITY, undefined, null, "4242"]) assert.equal(isSignallablePid(pid), false, String(pid));
  assert.equal(isSignallablePid(4242), true);
  assert.doesNotMatch(stopBuildScript(0), /kill/);
  assert.match(stopBuildScript(4242), /kill -TERM 4242/);
});

test("keepStdinOpen holds stdin open until exit and closes it on timeout or abort in both forker and direct spawn", async () => {
  const previous = process.env.BB_BOX_DIRECT_SPAWN;
  try {
    for (const direct of ["0", "1"]) {
      process.env.BB_BOX_DIRECT_SPAWN = direct;
      if (direct === "1") stopForker();
      const line = new CommandLine({ argv: (script) => ["sh", "-c", script], posix: false });
      const readExact = "n=$(dd bs=1 count=5 2>/dev/null); printf '%s' \"$n\"";
      const ok = await line.run(readExact, { stdin: Buffer.from("hello"), keepStdinOpen: true, timeoutMs: 3_000 });
      assert.equal(ok.exitCode, 0);
      assert.equal(ok.stdout, "hello");

      const dir = tempDir(`keepopen-tmo-${direct}`);
      const pidFile = join(dir, "pid");
      const timed = await line.run(`echo $$ > '${pidFile}'; exec cat`, { stdin: Buffer.from("hold"), keepStdinOpen: true, timeoutMs: 250 });
      assert.equal(timed.timedOut, true);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.throws(() => process.kill(pid, 0));

      const abortDir = tempDir(`keepopen-abort-${direct}`);
      const abortPidFile = join(abortDir, "pid");
      const controller = new AbortController();
      const pending = line.run(`echo $$ > '${abortPidFile}'; exec cat`, { stdin: Buffer.from("hold"), keepStdinOpen: true, signal: controller.signal });
      for (let i = 0; i < 40; i++) {
        try {
          if (readFileSync(abortPidFile, "utf8").trim()) break;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      controller.abort(new Error("cancelled"));
      await assert.rejects(pending, /cancelled/);
      const abortPid = Number(readFileSync(abortPidFile, "utf8").trim());
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.throws(() => process.kill(abortPid, 0));
    }
  } finally {
    if (previous === undefined) delete process.env.BB_BOX_DIRECT_SPAWN;
    else process.env.BB_BOX_DIRECT_SPAWN = previous;
  }
});

test("a helper child that exited before closing still settles with its own exit status when the helper stops", async () => {
  const child = startChild("sh", ["-c", "(sleep 1) & exit 7"], { site: "test" });
  child.stdin.end();
  const exited = await new Promise<[number | null, string | null]>((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
  assert.deepEqual(exited, [7, null]);
  let closed: [number | null, string | null] | null = null;
  const settling = new Promise<[number | null, string | null]>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("close never fired")), 1_500);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      closed = [code, signal];
      resolve(closed);
    });
  });
  stopForker();
  assert.deepEqual(await settling, [7, null]);
  assert.equal(child.exitCode, 7);
  assert.equal(child.signalCode, null);
});
