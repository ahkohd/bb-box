import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { hostEntry } from "../src/host/entry.ts";
import { endProcessTree, type DialStdio, type RelayOptions } from "../src/host/relay.ts";
import { RelayHub } from "../src/relay/hub.ts";
import { joined, tempDir } from "./helpers.ts";

type OnStdinEnd = "answer-and-exit" | "answer-and-stay" | "fail" | "flood-then-exit" | "silent";

const FLOOD_BYTES = 8 * 1024 * 1024;
const FLOOD_PART_BYTES = 64 * 1024;

class FakeDial extends EventEmitter implements DialStdio {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number | undefined = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kills: (NodeJS.Signals | undefined)[] = [];
  stdinEnded = false;

  constructor(onStdinEnd: OnStdinEnd) {
    super();
    if (onStdinEnd === "flood-then-exit") {
      let flooded = false;
      let written = 0;
      const writeNext = () => {
        if (written >= FLOOD_BYTES) {
          flooded = true;
          if (this.stdinEnded) this.exit(0);
          return;
        }
        written += FLOOD_PART_BYTES;
        this.stdout.write(Buffer.alloc(FLOOD_PART_BYTES), writeNext);
      };
      writeNext();
      this.stdin.resume();
      this.stdin.on("end", () => {
        this.stdinEnded = true;
        if (flooded) this.exit(0);
      });
      return;
    }
    this.stdin.resume();
    this.stdin.on("end", () => {
      this.stdinEnded = true;
      if (onStdinEnd === "silent") return;
      if (onStdinEnd === "fail") {
        this.stderr.end("no such distro");
        this.exit(1);
        return;
      }
      this.stdout.write("HTTP/1.1 200 OK\r\n\r\nOK");
      if (onStdinEnd === "answer-and-exit") this.exit(0);
    });
  }

  exit(code: number): void {
    this.exitCode = code;
    this.emit("exit", code);
    this.stdout.once("end", () => this.emit("close", code));
    this.stdout.end();
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal);
    return true;
  }
}

function dialing(onStdinEnd: OnStdinEnd) {
  const children: FakeDial[] = [];
  const ended: DialStdio[] = [];
  const stdinEndedAtTreeEnd: boolean[] = [];
  let endedOne: () => void = () => {};
  const treeEnded = new Promise<void>((resolve) => (endedOne = resolve));
  let dialedOne: (child: FakeDial) => void = () => {};
  const dialed = new Promise<FakeDial>((resolve) => (dialedOne = resolve));
  return {
    children,
    ended,
    stdinEndedAtTreeEnd,
    treeEnded,
    dialed,
    dial: () => {
      const child = new FakeDial(onStdinEnd);
      children.push(child);
      dialedOne(child);
      return child;
    },
    endTree: (child: DialStdio) => {
      ended.push(child);
      stdinEndedAtTreeEnd.push((child as FakeDial).stdinEnded || (child as FakeDial).stdin.writableEnded);
      endedOne();
    },
  };
}

function worker(relay: RelayOptions) {
  return experimental_createHostEntryHarness(hostEntry({ relay: { endpoint: async () => ({ wsl: { distro: "archlinux", user: null } }), ...relay } }));
}

test("the docker check lets a dial-stdio that answered end on its own, and never kills it", async (t) => {
  const fake = dialing("answer-and-exit");
  const harness = worker({ dial: fake.dial, endTree: fake.endTree, dialGraceMs: 60_000 });
  t.after(() => harness.experimental_dispose());
  const answer = await harness.experimental_call("docker", {});
  assert.equal(answer.found, true);
  const [child] = fake.children;
  if (child!.exitCode === null) await once(child!, "exit");
  assert.equal(child!.stdinEnded, true);
  assert.deepEqual(child!.kills, []);
  assert.deepEqual(fake.ended, []);
});

test("the docker check ends the whole tree of a dial-stdio that answered but did not exit within the grace, once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = dialing("answer-and-stay");
  const harness = worker({ dial: fake.dial, endTree: fake.endTree });
  const answer = await harness.experimental_call("docker", {});
  assert.equal(answer.found, true);
  const [child] = fake.children;
  t.mock.timers.tick(2_999);
  assert.deepEqual(fake.ended, [], "not before the grace");
  t.mock.timers.tick(1);
  assert.deepEqual(fake.ended, [child]);
  await harness.experimental_dispose();
  assert.deepEqual(fake.ended, [child], "stopping the worker does not end the same tree again");
  assert.deepEqual(child!.kills, []);
});

test("a docker check that gets no answer fails after 3 s, closes the dial's stdin, and ends its tree after the grace", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = dialing("silent");
  const harness = worker({ dial: fake.dial, endTree: fake.endTree });
  const asked = harness.experimental_call("docker", {});
  const child = await fake.dialed;
  t.mock.timers.tick(3_000);
  const answer = await asked;
  assert.equal(answer.found, false);
  assert.match(answer.reason ?? "", /did not answer within 3 s/);
  assert.equal(child.stdin.writableEnded, true);
  assert.deepEqual(fake.ended, []);
  t.mock.timers.tick(3_000);
  assert.deepEqual(fake.ended, [child]);
  await harness.experimental_dispose();
  assert.deepEqual(fake.ended, [child]);
});

test("concurrent docker checks of one wsl host share a dial, a found Docker is reused for 30 s, and a failure is not", async (t) => {
  let clock = 1_000_000;
  const found = dialing("answer-and-exit");
  const harness = worker({ dial: found.dial, endTree: found.endTree, now: () => clock });
  t.after(() => harness.experimental_dispose());
  const both = await Promise.all([harness.experimental_call("docker", {}), harness.experimental_call("docker", {})]);
  assert.deepEqual(both.map((answer) => answer.found), [true, true]);
  assert.equal(found.children.length, 1);
  clock += 29_999;
  assert.equal((await harness.experimental_call("docker", {})).found, true);
  assert.equal(found.children.length, 1);
  clock += 1;
  assert.equal((await harness.experimental_call("docker", {})).found, true);
  assert.equal(found.children.length, 2);

  const failing = dialing("fail");
  const broken = worker({ dial: failing.dial, endTree: failing.endTree, now: () => clock });
  t.after(() => broken.experimental_dispose());
  assert.equal((await broken.experimental_call("docker", {})).found, false);
  assert.equal((await broken.experimental_call("docker", {})).found, false);
  assert.equal(failing.children.length, 2);
});

async function relayThrough(relay: RelayOptions, t: { after(fn: () => unknown): void }): Promise<string> {
  process.env.BB_SERVER_URL ??= "https://bb.example.com";
  let hub!: RelayHub;
  const { connectTo } = joined(() => hub);
  const harness = worker({ connect: connectTo, ...relay });
  t.after(() => harness.experimental_dispose());
  hub = new RelayHub({ dir: tempDir("relay-hub"), open: (_hostId, secret) => harness.experimental_call("relay", { secret, path: "/api/v1/plugins/bb-box/http/docker-relay" }), keep: async () => false, logError: () => {} });
  t.after(() => hub.dispose());
  const socketPath = (await hub.endpoint("host_wsl_end")).slice("unix://".length);
  return new Promise<string>((resolve, reject) => {
    const socket = connect({ path: socketPath, allowHalfOpen: true });
    let text = "";
    socket.on("data", (part) => (text += part));
    socket.on("end", () => {
      socket.destroy();
      resolve(text);
    });
    socket.on("error", reject);
    socket.end("GET /_ping HTTP/1.1\r\n\r\n");
  });
}

test("a relay channel's dial-stdio ends on its own when the client is done, and is never killed", async (t) => {
  const fake = dialing("answer-and-exit");
  const reply = await relayThrough({ dial: fake.dial, endTree: fake.endTree, dialGraceMs: 60_000 }, t);
  assert.match(reply, /OK$/);
  const [child] = fake.children;
  assert.equal(child!.exitCode, 0);
  assert.deepEqual(child!.kills, []);
  assert.deepEqual(fake.ended, []);
});

test("a relay that closes while its dial-stdio stays ends that dial's tree after the grace", async (t) => {
  const fake = dialing("answer-and-stay");
  process.env.BB_SERVER_URL ??= "https://bb.example.com";
  let hub!: RelayHub;
  const { connectTo } = joined(() => hub);
  const harness = worker({ connect: connectTo, dial: fake.dial, endTree: fake.endTree, dialGraceMs: 20 });
  t.after(() => harness.experimental_dispose());
  hub = new RelayHub({ dir: tempDir("relay-hub"), open: (_hostId, secret) => harness.experimental_call("relay", { secret, path: "/api/v1/plugins/bb-box/http/docker-relay" }), keep: async () => false, logError: () => {} });
  const socketPath = (await hub.endpoint("host_wsl_stay")).slice("unix://".length);
  await new Promise<void>((resolve, reject) => {
    const socket = connect({ path: socketPath, allowHalfOpen: true });
    socket.on("data", (part) => {
      if (String(part).endsWith("OK")) resolve();
    });
    socket.on("error", () => {});
    socket.once("error", reject);
    socket.end("GET /_ping HTTP/1.1\r\n\r\n");
  });
  await hub.dispose();
  await fake.treeEnded;
  const [child] = fake.children;
  assert.equal(child!.stdinEnded, true);
  assert.deepEqual(fake.ended, [child]);
  assert.deepEqual(child!.kills, []);
});

test("a relay that closes mid-request closes its dial-stdio's stdin, and a dial that then exits is never killed", async (t) => {
  const fake = dialing("answer-and-exit");
  process.env.BB_SERVER_URL ??= "https://bb.example.com";
  let hub!: RelayHub;
  const { connectTo } = joined(() => hub);
  const harness = worker({ connect: connectTo, dial: fake.dial, endTree: fake.endTree, dialGraceMs: 2_000 });
  t.after(() => harness.experimental_dispose());
  hub = new RelayHub({ dir: tempDir("relay-hub"), open: (_hostId, secret) => harness.experimental_call("relay", { secret, path: "/api/v1/plugins/bb-box/http/docker-relay" }), keep: async () => false, logError: () => {} });
  const socketPath = (await hub.endpoint("host_wsl_mid")).slice("unix://".length);
  const socket = connect({ path: socketPath, allowHalfOpen: true });
  socket.on("error", () => {});
  socket.write("GET /_ping HTTP/1.1\r\n");
  const child = await fake.dialed;
  await hub.dispose();
  if (child.exitCode === null) await Promise.race([once(child, "exit"), fake.treeEnded]);
  socket.destroy();
  assert.equal(child.stdinEnded, true);
  assert.deepEqual(child.kills, []);
  assert.deepEqual(fake.ended, []);
});

test("a relay that closes while its dial-stdio still has output drains it, so the dial exits on its own and is never killed", async (t) => {
  const fake = dialing("flood-then-exit");
  process.env.BB_SERVER_URL ??= "https://bb.example.com";
  let hub!: RelayHub;
  const { connectTo } = joined(() => hub);
  const harness = worker({ connect: connectTo, dial: fake.dial, endTree: fake.endTree, dialGraceMs: 2_000 });
  t.after(() => harness.experimental_dispose());
  hub = new RelayHub({ dir: tempDir("relay-hub"), open: (_hostId, secret) => harness.experimental_call("relay", { secret, path: "/api/v1/plugins/bb-box/http/docker-relay" }), keep: async () => false, logError: () => {} });
  const socketPath = (await hub.endpoint("host_wsl_flood")).slice("unix://".length);
  const socket = connect({ path: socketPath, allowHalfOpen: true });
  socket.on("error", () => {});
  socket.pause();
  socket.write("GET /containers/x/logs?follow=1 HTTP/1.1\r\n");
  const child = await fake.dialed;
  await hub.dispose();
  if (child.exitCode === null) await Promise.race([once(child, "exit"), fake.treeEnded]);
  socket.destroy();
  assert.equal(child.exitCode, 0);
  assert.deepEqual(child.kills, []);
  assert.deepEqual(fake.ended, []);
});

async function stopMidRequest(fake: ReturnType<typeof dialing>, stopGraceMs: number, hostId: string): Promise<FakeDial> {
  process.env.BB_SERVER_URL ??= "https://bb.example.com";
  let hub!: RelayHub;
  const { connectTo } = joined(() => hub);
  const harness = worker({ connect: connectTo, dial: fake.dial, endTree: fake.endTree, dialGraceMs: 60_000, stopGraceMs });
  hub = new RelayHub({ dir: tempDir("relay-hub"), open: (_hostId, secret) => harness.experimental_call("relay", { secret, path: "/api/v1/plugins/bb-box/http/docker-relay" }), keep: async () => false, logError: () => {} });
  const socketPath = (await hub.endpoint(hostId)).slice("unix://".length);
  const socket = connect({ path: socketPath, allowHalfOpen: true });
  socket.on("error", () => {});
  socket.write("GET /_ping HTTP/1.1\r\n");
  const child = await fake.dialed;
  await harness.experimental_dispose();
  socket.destroy();
  await hub.dispose();
  return child;
}

test("stopping the worker mid-request closes each dial-stdio's stdin, and a dial that then exits is never killed", async () => {
  const fake = dialing("answer-and-exit");
  const child = await stopMidRequest(fake, 60_000, "host_wsl_stop_clean");
  assert.equal(child.exitCode, 0);
  assert.deepEqual(fake.ended, []);
  assert.deepEqual(child.kills, []);
});

test("stopping the worker mid-request ends the tree of a dial-stdio still running after the stop's grace, with its stdin closed first", async () => {
  const fake = dialing("answer-and-stay");
  const child = await stopMidRequest(fake, 20, "host_wsl_stop_stuck");
  assert.deepEqual(fake.ended, [child]);
  assert.deepEqual(fake.stdinEndedAtTreeEnd, [true]);
  assert.deepEqual(child.kills, []);
});

test("a worker stop waits 1 s for a dial-stdio to exit after its stdin closes before it ends the dial's tree", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = dialing("answer-and-stay");
  const harness = worker({ dial: fake.dial, endTree: fake.endTree, dialGraceMs: 60_000 });
  const answer = await harness.experimental_call("docker", {});
  assert.equal(answer.found, true);
  const child = await fake.dialed;
  let stopped = false;
  const stopping = harness.experimental_dispose().then(() => (stopped = true));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  for (let turn = 0; turn < 5; turn++) await settle();
  t.mock.timers.tick(999);
  for (let turn = 0; turn < 5; turn++) await settle();
  assert.deepEqual(fake.ended, [], "not before 1 s");
  assert.equal(stopped, false);
  t.mock.timers.tick(1);
  await stopping;
  assert.deepEqual(fake.ended, [child]);
});

test("a Docker check still finding its endpoint when the worker stops starts no wsl.exe", async () => {
  const fake = dialing("answer-and-exit");
  let found!: () => void;
  const gate = new Promise<void>((resolve) => (found = resolve));
  const harness = worker({ dial: fake.dial, endTree: fake.endTree, endpoint: async () => {
      await gate;
      return { wsl: { distro: "archlinux", user: null } };
    },
  });
  const asked = harness.experimental_call("docker", {}).catch((error: Error) => ({ found: false, reason: error.message }));
  await new Promise((resolve) => setImmediate(resolve));
  await harness.experimental_dispose();
  found();
  const answer = await asked;
  assert.equal(answer.found, false);
  assert.deepEqual(fake.children, []);
});

test("on Windows a dial's tree ends with taskkill of its pid and every process under it, and a failed taskkill falls back to kill", () => {
  const runs: { file: string; args: readonly string[] }[] = [];
  const child = new FakeDial("answer-and-stay");
  endProcessTree(child, "win32", (file, args, _options, done) => {
    runs.push({ file, args });
    done(new Error("taskkill failed"));
  });
  assert.deepEqual(runs, [{ file: "taskkill.exe", args: ["/PID", "4242", "/T", "/F"] }]);
  assert.deepEqual(child.kills, [undefined]);
  const unknown = new FakeDial("answer-and-stay");
  unknown.pid = undefined;
  endProcessTree(unknown, "win32", () => assert.fail("taskkill needs a pid"));
  assert.deepEqual(unknown.kills, [undefined]);
  const elsewhere = new FakeDial("answer-and-stay");
  endProcessTree(elsewhere, "linux", () => assert.fail("taskkill runs only on Windows"));
  assert.deepEqual(elsewhere.kills, [undefined]);
});
