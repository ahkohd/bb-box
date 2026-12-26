import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scopedStorage } from "../src/backends/index.ts";
import type { BoxKind } from "../src/backends/types.ts";
import { Boxes, OPERATOR, SPARES, type BoxRecord } from "../src/core/boxes.ts";
import type { GeneralConfig } from "../src/core/config.ts";
import { ACCESS_CHECK_EXITS } from "../src/core/in-box.ts";
import { parseImageSpareBackoff } from "../src/core/spare-backoff.ts";
import {
  JOIN_WAITS_MS,
  StatusRequestTimeoutError,
  backendVerdict,
  errorCauseChain,
  failedBeforeTries,
  gaveUpWords,
  joinChecks,
  joinProblem,
  nextTry,
  reachesBb,
  serverRequestCause,
  serverRequestSentence,
} from "../src/core/join-tries.ts";
import { Enrolment, type HostApi, type HostState, type JoinAlarm } from "../src/plugin/enrol.ts";
import { boxDetail } from "../src/plugin/views.ts";
import { FAKE_WINDOWS_KIND, FakeBackend } from "./fake-backend.ts";
import { MemoryStorage, tempDir } from "./helpers.ts";

const THREAD = "thr_join_server";

function resetRstLikeBbSdk(): TypeError {
  const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", errno: -104, syscall: "read" });
  return new TypeError("fetch failed", { cause });
}

function resetFinLikeBbSdk(): TypeError {
  const cause = Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" });
  return new TypeError("fetch failed", { cause });
}

function refusedLikeBbSdk(): Error {
  const leaf = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:39200"), { code: "ECONNREFUSED", errno: -111, syscall: "connect", address: "127.0.0.1", port: 39200 });
  const inner = new TypeError("fetch failed", { cause: leaf });
  return new Error("Cannot connect to BB server. Ensure it is running and BB_SERVER_URL is correct.", { cause: inner });
}

function bbRequestTimeout(): Error {
  const error = new Error("BB request timed out after 75 seconds.");
  error.name = "BbRequestTimeoutError";
  return error;
}

function aggregateAutoSelectTimeoutLikeNode(): TypeError {
  const ipv4 = Object.assign(new Error("connect ETIMEDOUT 192.0.2.10:443"), { code: "ETIMEDOUT" });
  const ipv6 = Object.assign(new Error("connect ENETUNREACH 2001:db8::10:443 - Local (:::0)"), { code: "ENETUNREACH" });
  const aggregate = Object.assign(new AggregateError([ipv4, ipv6], ""), { code: "ETIMEDOUT" });
  return new TypeError("fetch failed", { cause: aggregate });
}

function bbHttpError(status: number, code: string, message: string, cause?: unknown): Error {
  const error = new Error(message, cause !== undefined ? { cause } : undefined);
  error.name = "BbHttpError";
  return Object.assign(error, { status, code });
}

class FakeAlarm implements JoinAlarm {
  readonly scheduled: { readonly at: number; readonly ring: () => void }[] = [];

  set(at: number, ring: () => void): () => void {
    const entry = { at, ring };
    this.scheduled.push(entry);
    return () => {
      const idx = this.scheduled.indexOf(entry);
      if (idx >= 0) this.scheduled.splice(idx, 1);
    };
  }
}

function makeHarness(options: {
  readonly hosts: HostApi;
  readonly getResource?: (hostId: string) => Promise<unknown>;
  readonly bootstrap?: (request: { key: string; signal: AbortSignal }) => Promise<{ hostId: string }>;
  readonly spareThread?: (spare: BoxRecord) => Promise<string | null>;
  readonly retrySleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly variablesWaitMs?: number;
  readonly providerRetryMs?: number;
  readonly statusTimeoutMs?: number;
  readonly removalReadMs?: number;
  readonly windows?: boolean;
  readonly projectImageSpare?: boolean;
}) {
  const kv = new MemoryStorage();
  const root = tempDir("join-server");
  const windowsShell = options.windows
    ? (() => {
        const path = join(root, "pwsh");
        writeFileSync(path, `#!/bin/sh\ncase "$2" in *Schedule.Service*) exit 0 ;; *"]::Daemon("*) exit ${ACCESS_CHECK_EXITS.noDaemon} ;; esac\nexit 1\n`);
        chmodSync(path, 0o755);
        return path;
      })()
    : undefined;
  const windowsKind: BoxKind = { ...FAKE_WINDOWS_KIND, capabilities: { ...FAKE_WINDOWS_KIND.capabilities, enrol: true } };
  const backend = new FakeBackend({
    root,
    storage: scopedStorage(kv, "backend/fake/"),
    ...(options.windows ? { kinds: [windowsKind], shell: windowsShell } : {}),
  });
  if (options.projectImageSpare) Object.defineProperty(backend, "images", { value: { startsFrom: true, spares: true } });
  const logs: string[] = [];
  const errors: { readonly operation: string; readonly error: unknown }[] = [];
  const alarms = new FakeAlarm();
  const general: GeneralConfig = { defaultKind: "linux", perThreadLimit: null, enrol: true, sizes: {}, spares: {} };
  const image = { kinds: ["linux"], script: "true\n", projects: ["prj"] };
  const backends = {
    get: (id: string) => (id === backend.id ? backend : null),
    active: () => [backend],
    kinds: () => backend.kinds().map((kind) => ({ kind, backend })),
  };
  let enrolment!: Enrolment;
  const boxes = new Boxes({
    kv,
    backends,
    general: async () => general,
    notify: () => {},
    thread: async () => ({ state: "live" as const, said: "live" }),
    ...(options.spareThread ? { spareThread: options.spareThread } : {}),
    ...(options.projectImageSpare
      ? {
          image: (projectId, kind, name) => ((name ?? (projectId === "prj" ? "rust" : null)) === "rust" && kind === "linux" ? { name: "rust", image } : null),
          baked: async (name, _backend, kind) => (name === "rust" && kind === "linux" ? { ref: "rust-1", build: "build.rust-1" } : null),
          imageSpares: async () => [{ name: "rust", backend: backend.id, kind: "linux", ref: "rust-1" }],
        }
      : {}),
    enrol: (box) => enrolment.enrol(box),
    unenrol: (box) => enrolment.unenrol(box),
    tryingToJoin: (boxId) => enrolment.isTrying(boxId),
    logError: (operation, error) => errors.push({ operation, error }),
    log: (message) => logs.push(message),
    ...(options.now ? { now: options.now } : {}),
  });
  enrolment = new Enrolment({
    boxes,
    kv,
    hosts: () => options.hosts,
    ...(options.getResource ? { getResource: options.getResource } : {}),
    ...(options.retrySleep ? { retrySleep: options.retrySleep } : {}),
    bootstrap: options.bootstrap ?? (async ({ key }) => ({ hostId: `host-${key}` })),
    logError: (operation, error) => errors.push({ operation, error }),
    log: (message) => logs.push(message),
    timeoutMs: options.timeoutMs ?? 5 * 60_000,
    pollMs: options.pollMs ?? 5,
    fastPollMs: 5,
    variablesWaitMs: options.variablesWaitMs ?? 100,
    providerRetryMs: options.providerRetryMs ?? 1,
    manualRemoveMs: 50,
    statusTimeoutMs: options.statusTimeoutMs ?? 30_000,
    removalReadMs: options.removalReadMs ?? 50,
    joinAlarm: alarms,
    ...(options.now ? { now: options.now } : {}),
  });
  return { boxes, enrolment, backend, kv, logs, errors, alarms };
}

async function waitFor<T>(fn: () => Promise<T | null | false>, label: string): Promise<T> {
  for (let i = 0; i < 2000; i++) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("all six BB server error shapes are recognised as server, while BbHttpError, caller TimeoutError, stopping aborts and box errors are not", () => {
  const resetRst = resetRstLikeBbSdk();
  const resetFin = resetFinLikeBbSdk();
  const refused = refusedLikeBbSdk();
  const stalled = bbRequestTimeout();
  const ownStatusTimeout = new StatusRequestTimeoutError("Status request to BB's server timed out after 30 s");
  const callerTimeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const aggregateTimeout = aggregateAutoSelectTimeoutLikeNode();

  assert.equal(serverRequestSentence(resetRst), "BB Box's own request to BB's server failed (ECONNRESET: read ECONNRESET).");
  assert.equal(serverRequestSentence(resetFin), "BB Box's own request to BB's server failed (UND_ERR_SOCKET: other side closed).");
  assert.equal(
    serverRequestSentence(refused),
    "BB Box's own request to BB's server failed (ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:39200).",
  );
  assert.equal(serverRequestSentence(stalled), "BB Box's own request to BB's server failed (BB request timed out after 75 seconds).");
  assert.equal(serverRequestSentence(ownStatusTimeout), "BB Box's own request to BB's server failed (Status request to BB's server timed out after 30 s).");
  assert.equal(
    serverRequestSentence(aggregateTimeout),
    "BB Box's own request to BB's server failed (ETIMEDOUT [ETIMEDOUT: connect ETIMEDOUT 192.0.2.10:443; ENETUNREACH: connect ENETUNREACH 2001:db8::10:443 - Local (:::0)]).",
  );

  assert.equal(joinProblem(serverRequestSentence(refused)!)?.problem, "server");
  assert.equal(joinProblem(serverRequestSentence(resetRst)!)?.problem, "server");
  assert.equal(joinProblem(serverRequestSentence(resetFin)!)?.problem, "server");
  assert.equal(joinProblem(serverRequestSentence(stalled)!)?.problem, "server");
  assert.equal(joinProblem(serverRequestSentence(ownStatusTimeout)!)?.problem, "server");
  assert.equal(joinProblem(serverRequestSentence(aggregateTimeout)!)?.problem, "server");

  const gaveUpRefused = gaveUpWords({
    sentence: serverRequestSentence(refused)!,
    failed: 5,
    verdict: "others joined",
    backendLabel: "Docker on host",
    setup: false,
    stopped: false,
    problem: "server",
  });
  assert.deepEqual(joinProblem(gaveUpRefused), {
    problem: "server",
    sentence: serverRequestSentence(refused)!,
  });
  const embeddedAggregate = `Spare calm-oak started, then did not join BB: ${serverRequestSentence(aggregateTimeout)!} BB Box waits until later.`;
  assert.deepEqual(joinProblem(embeddedAggregate), {
    problem: "server",
    sentence: serverRequestSentence(aggregateTimeout)!,
  });

  const http409 = bbHttpError(409, "machine_provider_rejected", "HTTP 409: Machine creation was cancelled");
  const http500WithCause = bbHttpError(500, "internal_error", "HTTP 500: Internal error", resetRst);
  const stoppingAbort = new DOMException("The operation was aborted.", "AbortError");
  const stoppingError = new Error("BB Box stopped, as for a reload");
  assert.equal(serverRequestCause(http409), null);
  assert.equal(serverRequestCause(http500WithCause), null);
  assert.equal(serverRequestCause(callerTimeout), null);
  assert.equal(serverRequestCause(stoppingAbort), null);
  assert.equal(serverRequestCause(stoppingError), null);

  const boxCommandRefused = new Error("Machine bootstrap command failed:\n\ncurl: (7) Failed to connect: Connection refused (ECONNREFUSED)");
  assert.equal(serverRequestCause(boxCommandRefused), null);
  assert.equal(joinProblem(boxCommandRefused.message)?.problem, "refused");

  assert.match(errorCauseChain(refused), /Cannot connect to BB server.*-> fetch failed -> ECONNREFUSED: connect ECONNREFUSED 127\.0\.0\.1:39200/);
  assert.equal(
    errorCauseChain(aggregateTimeout),
    "fetch failed -> ETIMEDOUT [ETIMEDOUT: connect ETIMEDOUT 192.0.2.10:443; ENETUNREACH: connect ENETUNREACH 2001:db8::10:443 - Local (:::0)]",
  );
  const aggregateWithoutOuterCode = new TypeError("fetch failed", {
    cause: new AggregateError([Object.assign(new Error("connect ETIMEDOUT 192.0.2.10:443"), { code: "ETIMEDOUT" })], ""),
  });
  assert.equal(
    serverRequestSentence(aggregateWithoutOuterCode),
    "BB Box's own request to BB's server failed (AggregateError [ETIMEDOUT: connect ETIMEDOUT 192.0.2.10:443]).",
  );
  assert.equal(serverRequestCause(new AggregateError([http409], "")), null);
});

test("0.5.2 fetch failed records match as server problem with an anchored pattern that ignores box output", () => {
  assert.deepEqual(joinProblem("Enrolling the box failed: fetch failed"), {
    problem: "server",
    sentence: "BB Box's own request to BB's server failed (fetch failed).",
  });
  assert.deepEqual(joinProblem("Enrolling box quiet-oak failed: fetch failed"), {
    problem: "server",
    sentence: "BB Box's own request to BB's server failed (fetch failed).",
  });
  assert.equal(joinProblem("Enrolling box quiet-oak failed: Machine bootstrap command failed:\n\nfetch failed"), null);
  assert.equal(joinProblem("Enrolling box quiet-oak failed: something else: fetch failed"), null);
  assert.notEqual(joinProblem("curl: (56) fetch failed")?.problem, "server");

  const legacyBox = {
    state: "ready",
    role: "box",
    capabilities: { enrol: true },
    enrol: { state: "failed", hostId: null, error: "Enrolling box quiet-oak failed: fetch failed" },
    joinTries: null,
  } as unknown as BoxRecord;
  assert.equal(failedBeforeTries(legacyBox), true);
});

test("server problem never blames the box, DNS or backend in verdicts, give-up words, doctor or UI", () => {
  assert.equal(reachesBb("server"), false);
  const sentence = serverRequestSentence(refusedLikeBbSdk())!;
  const planned = nextTry({ failed: 1, problem: "server", verdict: "none can reach", now: 1_000, since: 1_000 });
  assert.deepEqual(planned, { gaveUp: false, next: 1_000 + JOIN_WAITS_MS[0]!, setup: false });

  const gaveUpPlan = nextTry({ failed: 5, problem: "server", verdict: "none can reach", now: 10_000, since: 1_000 });
  assert.equal(gaveUpPlan.gaveUp, true);
  assert.equal(gaveUpPlan.setup, false);

  for (const verdict of ["others joined", "none can reach", "unknown"] as const) {
    const words = gaveUpWords({ sentence, failed: 5, verdict, backendLabel: "Docker on host", setup: false, stopped: false, problem: "server" });
    assert.doesNotMatch(words, /box's network|DNS|tailnet|backend|not reachable/i, `verdict=${verdict}: ${words}`);
    assert.match(words, /BB Box's own request to BB's server failed/);
  }

  const fakeBox = {
    id: "bx1",
    name: "calm-oak",
    threadId: THREAD,
    projectId: null,
    kind: "linux",
    kindLabel: "Linux",
    requires: [],
    capabilities: { os: "linux", arch: "x86_64", gpu: false, features: [], command: { transport: "ssh", shell: "sh", admin: true, inDesktopSession: false, streaming: true }, displays: [], computerUse: null, enrol: true, device: null },
    backend: "fake",
    backendLabel: "Fake host",
    nature: "virtual",
    role: "box",
    guest: { ref: "g1", host: "h1", address: "192.0.2.10", size: { cores: 2, memoryMiB: 4096, diskGiB: null } },
    state: "ready",
    error: null,
    createdAt: 1_000,
    readyAt: 2_000,
    releaseRequestedAt: null,
    resetAt: null,
    timings: {},
    enrol: { state: "failed", hostId: null, error: gaveUpWords({ sentence, failed: 5, verdict: "others joined", backendLabel: "Fake host", setup: false, stopped: false, problem: "server" }) },
    joinTries: { failed: 5, next: 20_000, words: sentence, problem: "server", setup: false, machine: null, since: 1_000 },
  } as BoxRecord;

  const peer = { ...fakeBox, id: "bx2", name: "bright-elm" };
  assert.equal(backendVerdict(peer, [peer, fakeBox]), "unknown");

  const legacyServerPeer = {
    ...fakeBox,
    id: "bx3",
    name: "still-pine",
    enrol: { state: "failed" as const, hostId: null, error: "Enrolling box still-pine failed: fetch failed" },
    joinTries: null,
  };
  assert.equal(backendVerdict(peer, [peer, legacyServerPeer]), "unknown");

  const serverPeerNoTries = {
    ...fakeBox,
    id: "bx4",
    name: "quiet-ash",
    enrol: { state: "failed" as const, hostId: null, error: sentence },
    joinTries: null,
  };
  assert.equal(backendVerdict(peer, [peer, serverPeerNoTries]), "unknown");

  const [check] = joinChecks([fakeBox], 5_000);
  assert.equal(check?.status, "warn");
  assert.doesNotMatch(check!.detail, /box's network|DNS|tailnet|backend/i);
  assert.doesNotMatch(check!.fix ?? "", /box's network|DNS|tailnet|backend|release it/i);
});

test("#create retries failed server requests with the same key for both bb-box and manual providers, then uses the join retry ladder", async (t) => {
  for (const windows of [false, true]) {
    let createCalls = 0;
    const keys: string[] = [];
    const hosts: HostApi = {
      async experimental_create({ key }) {
        createCalls++;
        keys.push(key);
        if (createCalls === 1) throw resetRstLikeBbSdk();
        if (createCalls === 2) throw resetFinLikeBbSdk();
        if (createCalls === 3) throw aggregateAutoSelectTimeoutLikeNode();
        return { id: `host-${key}`, status: "connected", lifecycle: { phase: "active", message: null } };
      },
      async get({ hostId }) {
        return { id: hostId, status: "connected", lifecycle: { phase: "active", message: null } };
      },
      async update() {},
      async delete() {},
      async experimental_getEnrollmentCommand() {
        return { command: "true", windowsCommand: "& enrol ok", expiresAt: Date.now() + 60_000 };
      },
      async experimental_reconnect({ hostId }) {
        return { command: "true", windowsCommand: "& start ok", hostId, expiresAt: Date.now() + 60_000 };
      },
    };
    const { boxes, enrolment, logs } = makeHarness({ hosts, windows, providerRetryMs: 1 });
    t.after(() => {
      enrolment.dispose();
      boxes.dispose();
    });

    const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: windows ? "windows" : "linux" });
    await boxes.idle();
    const enrolled = await waitFor(async () => {
      const current = await boxes.find(box.id);
      return current?.enrol.state === "enrolled" ? current : null;
    }, `enrolled (windows=${windows})`);
    assert.equal(createCalls, 4);
    assert.deepEqual(keys, [box.id, box.id, box.id, box.id]);
    assert.equal(enrolled.joinTries, null);
    assert.ok(logs.some((line) => line.includes("ECONNRESET: read ECONNRESET")), logs.join("\n"));
    assert.ok(
      logs.some((line) => line.includes("ETIMEDOUT: connect ETIMEDOUT 192.0.2.10:443") && line.includes("ENETUNREACH: connect ENETUNREACH 2001:db8::10:443 - Local (:::0)")),
      logs.join("\n"),
    );
  }

  let failCalls = 0;
  let now = 10_000;
  const alwaysFailHosts: HostApi = {
    async experimental_create() {
      failCalls++;
      throw refusedLikeBbSdk();
    },
    async get({ hostId }) {
      return { id: hostId, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async update() {},
    async delete() {},
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: now + 60_000 };
    },
  };
  const { boxes, enrolment, logs } = makeHarness({ hosts: alwaysFailHosts, now: () => now, providerRetryMs: 1 });
  t.after(() => {
    enrolment.dispose();
    boxes.dispose();
  });
  const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
  await boxes.idle();
  const planned = await waitFor(async () => {
    const current = await boxes.find(box.id);
    return current?.joinTries?.failed === 1 ? current : null;
  }, "first try planned");
  assert.equal(failCalls, 6);
  assert.equal(planned.joinTries?.problem, "server");
  assert.equal(planned.joinTries?.setup, false);
  assert.equal(planned.joinTries?.next, now + JOIN_WAITS_MS[0]!);
  assert.match(planned.joinTries?.words ?? "", /BB Box's own request to BB's server failed \(ECONNREFUSED: connect ECONNREFUSED 127\.0\.0\.1:39200\)\./);
  const causeLogs = logs.filter((line) => line.includes("Cause:") && line.includes("ECONNREFUSED"));
  assert.equal(causeLogs.length, 6, "logs the cause of each failed create once, including the last");
});

test("#follow keeps hostId through failed status polls, logs once per failure run, and joins once BB answers", async (t) => {
  let getCalls = 0;
  const hosts: HostApi = {
    async experimental_create({ key }) {
      return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async get({ hostId }) {
      getCalls++;
      if (getCalls <= 3) throw resetRstLikeBbSdk();
      if (getCalls === 4) return { id: hostId, status: "disconnected", lifecycle: { phase: "creating", message: null } };
      if (getCalls <= 6) throw resetFinLikeBbSdk();
      return { id: hostId, status: "connected", lifecycle: { phase: "active", message: null } };
    },
    async update() {},
    async delete() {},
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: Date.now() + 60_000 };
    },
  };
  const { boxes, enrolment, logs } = makeHarness({ hosts, pollMs: 2 });
  t.after(() => {
    enrolment.dispose();
    boxes.dispose();
  });

  const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
  await boxes.idle();
  const enrolled = await waitFor(async () => {
    const current = await boxes.find(box.id);
    return current?.enrol.state === "enrolled" ? current : null;
  }, "enrolled after transient status failures");
  assert.equal(enrolled.enrol.hostId, `host-${box.id}`);
  assert.equal(getCalls >= 7, true);
  const resetLogs = logs.filter((line) => line.includes("ECONNRESET: read ECONNRESET") && line.includes("polling on"));
  const socketLogs = logs.filter((line) => line.includes("UND_ERR_SOCKET: other side closed") && line.includes("polling on"));
  assert.equal(resetLogs.length, 1);
  assert.equal(socketLogs.length, 1);
});

test("#follow times out stalled status requests, polls past the deadline, and joins when the first answer after deadline is not yet connected", async (t) => {
  let now = 100_000;
  let getCalls = 0;
  let stage: "stall" | "creating" | "connected" = "stall";
  const hosts: HostApi = {
    async experimental_create({ key }) {
      return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    get({ hostId }) {
      getCalls++;
      if (stage === "stall") {
        if (getCalls >= 2) now += 6 * 60_000;
        return new Promise<HostState>(() => {});
      }
      if (stage === "creating") {
        stage = "connected";
        return Promise.resolve({ id: hostId, status: "disconnected", lifecycle: { phase: "creating", message: null } });
      }
      return Promise.resolve({ id: hostId, status: "connected", lifecycle: { phase: "active", message: null } });
    },
    async update() {},
    async delete() {},
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: now + 60_000 };
    },
  };
  const { boxes, enrolment, logs } = makeHarness({ hosts, now: () => now, timeoutMs: 5 * 60_000, variablesWaitMs: 30_000, statusTimeoutMs: 15, pollMs: 2 });
  t.after(() => {
    enrolment.dispose();
    boxes.dispose();
  });

  const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
  await boxes.idle();
  await waitFor(async () => (getCalls >= 3 ? true : null), "polls continued past deadline");
  const duringSilence = await boxes.find(box.id);
  assert.equal(duringSilence?.enrol.state, "enrolling");
  assert.equal(duringSilence?.enrol.hostId, `host-${box.id}`);
  assert.equal(typeof duringSilence?.enrol.bbSilentSince, "number");
  const statusDuringSilence = boxDetail(duringSilence!);
  assert.match(statusDuringSilence, /BB machine: BB Box has had no answer from BB since .* UTC and asks on\./);
  assert.doesNotMatch(statusDuringSilence, /being added, which takes a few seconds/);
  assert.match(statusDuringSilence, /Until it joins, box_run waits up to 20 s for it before each command/);
  const [silentDoctorCheck] = joinChecks([duringSilence!], now);
  assert.equal(silentDoctorCheck?.status, "warn");
  assert.match(silentDoctorCheck?.detail ?? "", /BB Box has had no answer from BB since .* UTC and asks on\./);
  assert.equal(logs.filter((line) => line.includes("polling on")).length, 1);
  const pastDeadlineLogs = logs.filter((line) => line.includes("BB still does not answer"));
  assert.equal(pastDeadlineLogs.length, 1);
  assert.doesNotMatch(pastDeadlineLogs[0]!, /\)\.\)\./, "no doubled punctuation in past-deadline log");

  stage = "creating";
  const enrolled = await waitFor(async () => {
    const current = await boxes.find(box.id);
    return current?.enrol.state === "enrolled" ? current : null;
  }, "enrolled after first non-connected post-silence answer");
  assert.equal(enrolled.enrol.hostId, `host-${box.id}`);
  assert.equal(enrolled.enrol.bbSilentSince ?? null, null);
  assert.deepEqual(joinChecks([enrolled], now), []);
});

test("long BB silence past the deadline keeps a spare alive across five upkeeps until BB answers and upkeep adopts it as the user's machine", async (t) => {
  let now = Date.UTC(2026, 11, 26, 12, 0, 0);
  let silent = true;
  let pollCount = 0;
  let spareHostId = "";
  const hosts: HostApi = {
    async experimental_create({ key }) {
      spareHostId = `host-${key}`;
      return { id: spareHostId, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async get({ hostId }) {
      pollCount++;
      if (silent) {
        now += 15 * 60_000;
        throw resetRstLikeBbSdk();
      }
      return { id: hostId, status: "connected", lifecycle: { phase: "active", message: null } };
    },
    async update() {},
    async delete() {},
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: now + 60_000 };
    },
  };
  const { boxes, enrolment, kv, logs } = makeHarness({
    hosts,
    now: () => now,
    timeoutMs: 5 * 60_000,
    variablesWaitMs: 30_000,
    pollMs: 2,
    projectImageSpare: true,
    spareThread: async (spare) => (spare.enrol.hostId === spareHostId ? "thr_picker_thread" : null),
  });
  t.after(() => {
    enrolment.dispose();
    boxes.dispose();
  });

  await boxes.keepSpares();
  await boxes.idle();
  const [spare] = await boxes.list(SPARES);
  assert.ok(spare);

  await waitFor(async () => (now - Date.UTC(2026, 11, 26, 12, 0, 0) > 60 * 60_000 && pollCount >= 5 ? true : null), "over an hour of silence");
  for (let i = 0; i < 5; i++) {
    await boxes.keepSpares();
  }
  const stillSpare = await boxes.find(spare.id);
  assert.equal(stillSpare?.threadId, SPARES);
  assert.equal(stillSpare?.state, "ready");
  assert.equal(stillSpare?.enrol.state, "enrolling");
  assert.equal(stillSpare?.enrol.hostId, spareHostId);
  assert.equal(parseImageSpareBackoff(await kv.get<unknown>("spares/image-failed/rust/fake/linux")), null);
  assert.equal(logs.filter((line) => line.includes("BB still does not answer")).length, 1);

  silent = false;
  const enrolled = await waitFor(async () => {
    const current = await boxes.find(spare.id);
    return current?.enrol.state === "enrolled" ? current : null;
  }, "spare joins once BB answers");
  assert.equal(enrolled.enrol.hostId, spareHostId);

  await boxes.keepSpares();
  const adopted = await boxes.find(spare.id);
  assert.equal(adopted?.threadId, OPERATOR, "next upkeep adopts the spare as the user's machine");
});

test("a user's machine removed by a person after a long BB silence is still released", async (t) => {
  let now = Date.UTC(2026, 11, 26, 12, 0, 0);
  let phase: "silent" | "removed" = "silent";
  let releaseCalled = false;
  const hosts: HostApi = {
    async experimental_create({ key }) {
      return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async get({ hostId }) {
      if (phase === "silent") {
        now += 15 * 60_000;
        throw resetRstLikeBbSdk();
      }
      return { id: hostId, status: "disconnected", lifecycle: { phase: "removing", message: null, teardown: { attempt: 1 } } };
    },
    async update() {},
    async delete() {},
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: now + 60_000 };
    },
  };
  const { boxes, enrolment, backend } = makeHarness({ hosts, now: () => now, timeoutMs: 5 * 60_000, pollMs: 2 });
  const origRelease = backend.release.bind(backend);
  backend.release = async (guest, hooks) => {
    releaseCalled = true;
    return origRelease(guest, hooks);
  };
  t.after(() => {
    enrolment.dispose();
    boxes.dispose();
  });

  const box = await boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "my-machine" });
  await boxes.idle();
  await waitFor(async () => (now - Date.UTC(2026, 11, 26, 12, 0, 0) > 60 * 60_000 ? true : null), "over an hour of silence on user machine");

  const duringSilence = await boxes.find(box.id);
  assert.equal(duringSilence?.enrol.state, "enrolling");
  assert.equal(duringSilence?.enrol.hostId, `host-${box.id}`);
  assert.equal(typeof duringSilence?.enrol.bbSilentSince, "number");

  phase = "removed";
  await enrolment.provider().remove!({ hostId: `host-${box.id}`, resource: { boxId: box.id } } as never);
  assert.equal(await boxes.find(box.id), null);
  assert.equal(releaseCalled, true);
});

test("#follow does not record bbSilentSince before 60 s of silence, records it past 60 s, and clears it on the next answer", async (t) => {
  let now = Date.UTC(2026, 11, 26, 12, 0, 0);
  let poll = 0;
  let mode: "short-fail" | "long-fail" | "creating" | "connected" = "short-fail";
  const hosts: HostApi = {
    async experimental_create({ key }) {
      return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async get({ hostId }) {
      poll++;
      if (mode === "short-fail") {
        now += 15_000;
        throw resetRstLikeBbSdk();
      }
      if (mode === "long-fail") {
        now += 70_000;
        throw resetRstLikeBbSdk();
      }
      if (mode === "creating") {
        return { id: hostId, status: "disconnected", lifecycle: { phase: "creating", message: null } };
      }
      return { id: hostId, status: "connected", lifecycle: { phase: "active", message: null } };
    },
    async update() {},
    async delete() {},
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: now + 60_000 };
    },
  };
  const { boxes, enrolment } = makeHarness({ hosts, now: () => now, timeoutMs: 5 * 60_000, pollMs: 2 });
  t.after(() => {
    enrolment.dispose();
    boxes.dispose();
  });

  const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
  await boxes.idle();
  await waitFor(async () => (poll >= 2 ? true : null), "short silence polls");
  const underMinute = await boxes.find(box.id);
  assert.equal(underMinute?.enrol.bbSilentSince ?? null, null, "not recorded before 60 s of silence");

  mode = "long-fail";
  const overMinute = await waitFor(async () => {
    const current = await boxes.find(box.id);
    return current?.enrol.bbSilentSince ? current : null;
  }, "bbSilentSince recorded past 60 s");
  assert.equal(overMinute.enrol.bbSilentSince, Date.UTC(2026, 11, 26, 12, 0, 0));

  mode = "creating";
  const cleared = await waitFor(async () => {
    const current = await boxes.find(box.id);
    return current && !current.enrol.bbSilentSince ? current : null;
  }, "bbSilentSince cleared at next answer while still creating");
  assert.equal(cleared.enrol.state, "enrolling");
  assert.equal(cleared.enrol.bbSilentSince, null);

  mode = "connected";
  await waitFor(async () => ((await boxes.find(box.id))?.enrol.state === "enrolled" ? true : null), "enrolled after silence cleared");
});

test("#follow preserves the not-found path instead of treating 404 as a server problem", async (t) => {
  let getCalls = 0;
  const hosts: HostApi = {
    async experimental_create({ key }) {
      return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async get() {
      getCalls++;
      throw Object.assign(new Error("Host not found"), { status: 404, code: "not_found" });
    },
    async update() {},
    async delete() {},
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: Date.now() + 60_000 };
    },
  };
  const { boxes, enrolment } = makeHarness({ hosts, pollMs: 2 });
  t.after(() => {
    enrolment.dispose();
    boxes.dispose();
  });

  const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
  await boxes.idle();
  const failed = await waitFor(async () => {
    const current = await boxes.find(box.id);
    return current?.enrol.state === "failed" ? current : null;
  }, "not found failure");
  assert.equal(getCalls, 1);
  assert.equal(failed.joinTries ?? null, null);
  assert.match(failed.enrol.error ?? "", /Host not found/);
});

test("decision 153 holds after a failed status poll: person removal releases, BB removal keeps, unreadable record keeps", async (t) => {
  for (const mode of ["person", "bb", "unreadable"] as const) {
    let phase: "fail-status" | "remove" = "fail-status";
    let statusFailures = 0;
    let releaseCalled = false;
    const hosts: HostApi = {
      async experimental_create({ key }) {
        return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "creating", message: null } };
      },
      async get({ hostId }) {
        if (phase === "fail-status") {
          statusFailures++;
          throw resetRstLikeBbSdk();
        }
        if (mode === "unreadable") throw refusedLikeBbSdk();
        if (mode === "person") {
          return { id: hostId, status: "disconnected", lifecycle: { phase: "removing", message: null, teardown: { attempt: 1 } } };
        }
        return { id: hostId, status: "disconnected", lifecycle: { phase: "removing", message: "installer failed", teardown: { attempt: 1 } } };
      },
      async update() {},
      async delete() {},
      async experimental_getEnrollmentCommand() {
        return null;
      },
      async experimental_reconnect({ hostId }) {
        return { command: "true", hostId, expiresAt: Date.now() + 60_000 };
      },
    };
    const { boxes, enrolment, backend } = makeHarness({ hosts, pollMs: 5 });
    const origRelease = backend.release.bind(backend);
    backend.release = async (guest, hooks) => {
      releaseCalled = true;
      return origRelease(guest, hooks);
    };
    t.after(() => {
      enrolment.dispose();
      boxes.dispose();
    });

    const box = await boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: `box-${mode}` });
    await boxes.idle();
    await waitFor(async () => (statusFailures >= 1 ? true : null), `failed status poll (${mode})`);
    const duringPoll = await boxes.find(box.id);
    assert.equal(duringPoll?.enrol.hostId, `host-${box.id}`);

    phase = "remove";
    const provider = enrolment.provider();
    await provider.remove!({ hostId: `host-${box.id}`, resource: { boxId: box.id } } as never);

    if (mode === "person") {
      assert.equal(await boxes.find(box.id), null, "person removal after failed status poll releases the machine");
      assert.equal(releaseCalled, true);
    } else if (mode === "bb") {
      const kept = await boxes.find(box.id);
      assert.ok(kept, "BB's own removal keeps the box");
      assert.equal(kept.state, "ready");
      assert.equal(releaseCalled, false);
    } else {
      const kept = await boxes.find(box.id);
      assert.ok(kept, "unreadable record during removal keeps the box");
      assert.equal(kept.enrol.state, "failed");
      assert.match(kept.enrol.error ?? "", /could not tell whether a person asked/);
      assert.equal(releaseCalled, false);
    }
  }
});

test("#create stops asking again once #timeoutMs has passed when every create stalls for 75 s", async (t) => {
  let now = 1_000_000;
  const startedAt: number[] = [];
  const hosts: HostApi = {
    async experimental_create() {
      startedAt.push(now - 1_000_000);
      now += 75_000;
      throw bbRequestTimeout();
    },
    async get({ hostId }) {
      return { id: hostId, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async update() {},
    async delete() {},
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: now + 60_000 };
    },
  };
  const { boxes, enrolment } = makeHarness({
    hosts,
    now: () => {
      return now;
    },
    timeoutMs: 300_000,
    providerRetryMs: 6_000,
  });
  const realSetTimeout = globalThis.setTimeout;
  const origSetTimeout = globalThis.setTimeout;
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    enrolment.dispose();
    boxes.dispose();
  });
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    if (ms === 6_000) {
      now += 6_000;
      return realSetTimeout(fn, 0, ...rest);
    }
    return realSetTimeout(fn, ms, ...rest);
  }) as typeof setTimeout;

  const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
  await boxes.idle();
  const planned = await waitFor(async () => {
    const current = await boxes.find(box.id);
    return current?.joinTries?.failed === 1 ? current : null;
  }, "stalled create to stop at timeoutMs");
  assert.deepEqual(startedAt, [0, 81_000, 162_000, 243_000]);
  assert.equal(now - 1_000_000, 318_000);
  assert.equal(planned.joinTries?.problem, "server");
  assert.match(planned.joinTries?.words ?? "", /BB request timed out after 75 seconds/);
});

test("bootstrap errors are never classified as server even when they carry fetch failed or TimeoutError", async (t) => {
  for (const bootError of [
    new Error("fetch failed"),
    resetRstLikeBbSdk(),
    new DOMException("The operation was aborted due to timeout", "TimeoutError"),
  ]) {
    const hosts: HostApi = {
      async experimental_create({ key }) {
        return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "active", message: null } };
      },
      async get({ hostId }) {
        return { id: hostId, status: "disconnected", lifecycle: { phase: "active", message: null } };
      },
      async update() {},
      async delete() {},
      async experimental_getEnrollmentCommand() {
        return null;
      },
      async experimental_reconnect({ hostId }) {
        return { command: "true", hostId, expiresAt: Date.now() + 60_000 };
      },
    };
    const { boxes, enrolment } = makeHarness({
      hosts,
      bootstrap: async () => {
        throw bootError;
      },
    });
    t.after(() => {
      enrolment.dispose();
      boxes.dispose();
    });

    const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
    await boxes.idle();
    const failed = await waitFor(async () => {
      const current = await boxes.find(box.id);
      return current?.enrol.state === "failed" ? current : null;
    }, `bootstrap error ${bootError.message}`);
    assert.notEqual(failed.joinTries?.problem, "server");
    assert.notEqual(joinProblem(failed.enrol.error ?? "")?.problem, "server");
    assert.doesNotMatch(failed.enrol.error ?? "", /BB Box's own request to BB's server failed/);

    const providerResult = await enrolment.provider().create({
      inputs: { boxId: box.id },
      key: box.id,
      checkpoint: async () => {},
      report: { step: () => {}, log: () => {} },
      signal: AbortSignal.timeout(5_000),
    } as never);
    assert.equal(providerResult.status, "failed");
    assert.notEqual(joinProblem(providerResult.message ?? "")?.problem, "server");
    assert.doesNotMatch(providerResult.message ?? "", /BB Box's own request to BB's server failed/);
  }
});

test("transport ECONNREFUSED/ETIMEDOUT to the box and Windows installer TimeoutError are never classified as server", async (t) => {
  for (const transportErr of [
    Object.assign(new Error("connect ECONNREFUSED 192.0.2.5:22"), { code: "ECONNREFUSED" }),
    Object.assign(new Error("connect ETIMEDOUT 192.0.2.5:22"), { code: "ETIMEDOUT" }),
  ]) {
    const hosts: HostApi = {
      async experimental_create({ key }) {
        return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "active", message: null } };
      },
      async get({ hostId }) {
        return { id: hostId, status: "disconnected", lifecycle: { phase: "active", message: null } };
      },
      async update() {},
      async delete() {},
      async experimental_getEnrollmentCommand() {
        return null;
      },
      async experimental_reconnect({ hostId }) {
        return { command: "true", hostId, expiresAt: Date.now() + 60_000 };
      },
    };
    const { boxes, enrolment, backend } = makeHarness({ hosts });
    backend.transports = async () => {
      throw transportErr;
    };
    t.after(() => {
      enrolment.dispose();
      boxes.dispose();
    });

    const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
    await boxes.idle();
    const failed = await waitFor(async () => {
      const current = await boxes.find(box.id);
      return current?.enrol.state === "failed" || current?.joinTries ? current : null;
    }, `transport error ${transportErr.code}`);
    assert.notEqual(failed.joinTries?.problem, "server");
    assert.doesNotMatch(failed.enrol.error ?? "", /BB Box's own request to BB's server failed/);
  }

  let winDeleted = false;
  const winHosts: HostApi = {
    async experimental_create({ key }) {
      return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async get({ hostId }) {
      if (winDeleted) throw Object.assign(new Error("Host not found"), { status: 404, code: "not_found" });
      return { id: hostId, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async update() {},
    async delete() {
      winDeleted = true;
    },
    async experimental_getEnrollmentCommand() {
      return { command: "true", windowsCommand: "& enrol ok", expiresAt: Date.now() + 60_000 };
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", windowsCommand: "& start ok", hostId, expiresAt: Date.now() + 60_000 };
    },
  };
  const { boxes: winBoxes, enrolment: winEnrolment, backend: winBackend } = makeHarness({ hosts: winHosts, windows: true });
  const origTransports = winBackend.transports.bind(winBackend);
  winBackend.transports = async (guest, kind) => {
    const tports = await origTransports(guest, kind);
    return {
      ...tports,
      command: tports.command
        ? {
            ...tports.command,
            run: async () => {
              throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
            },
          }
        : null,
    };
  };
  t.after(() => {
    winEnrolment.dispose();
    winBoxes.dispose();
  });

  const winBox = await winBoxes.acquire({ threadId: THREAD, projectId: null, kind: "windows" });
  await winBoxes.idle();
  const winFailed = await waitFor(async () => {
    const current = await winBoxes.find(winBox.id);
    return current?.enrol.state === "failed" ? current : null;
  }, "windows installer TimeoutError");
  assert.notEqual(winFailed.joinTries?.problem, "server");
  assert.doesNotMatch(winFailed.enrol.error ?? "", /BB Box's own request to BB's server failed/);
});

test("#follow counts the 30 s post-bootstrap and post-waitsEnded wait from the end of BB silence, while keeping the overall deadline", async (t) => {
  for (const mode of ["bootstrapped", "waitsEnded"] as const) {
    let now = 1_000_000;
    let poll = 0;
    const hosts: HostApi = {
      async experimental_create({ key }) {
        return {
          id: `host-${key}`,
          status: "disconnected",
          lifecycle: { phase: mode === "bootstrapped" ? "active" : "creating", message: null },
        };
      },
      async get({ hostId }) {
        poll++;
        if (mode === "waitsEnded") {
          if (poll === 1) return { id: hostId, status: "connected", lifecycle: { phase: "active", message: null } };
          if (poll === 2) {
            now += 60_000;
            throw resetRstLikeBbSdk();
          }
          if (poll === 3) return { id: hostId, status: "disconnected", lifecycle: { phase: "active", message: null } };
          now += 10_000;
          return { id: hostId, status: "connected", lifecycle: { phase: "active", message: null } };
        }
        if (poll === 1) {
          now += 60_000;
          throw resetRstLikeBbSdk();
        }
        if (poll === 2) return { id: hostId, status: "disconnected", lifecycle: { phase: "active", message: null } };
        now += 10_000;
        return { id: hostId, status: "connected", lifecycle: { phase: "active", message: null } };
      },
      async update() {},
      async delete() {},
      async experimental_getEnrollmentCommand() {
        return null;
      },
      async experimental_reconnect({ hostId }) {
        return { command: "true", hostId, expiresAt: now + 60_000 };
      },
    };
    const { boxes, enrolment } = makeHarness({ hosts, now: () => now, timeoutMs: 5 * 60_000, variablesWaitMs: 30_000, pollMs: 2 });
    t.after(() => {
      enrolment.dispose();
      boxes.dispose();
    });

    const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
    await boxes.idle();
    const enrolled = await waitFor(async () => {
      const current = await boxes.find(box.id);
      return current?.enrol.state === "enrolled" ? current : null;
    }, `enrolled after 1 min silence (${mode})`);
    assert.equal(enrolled.enrol.hostId, `host-${box.id}`);
  }
});

test("releasing a box between retries deletes its BB machine without treating its disappearance as a person's removal", async (t) => {
  let now = 1_000_000;
  let phase: "creating" | "active" = "creating";
  const deleted: string[] = [];
  const hosts: HostApi = {
    async experimental_create({ key }) {
      return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async get({ hostId }) {
      if (phase === "creating") {
        now += 100_000;
        return { id: hostId, status: "disconnected", lifecycle: { phase: "creating", message: null } };
      }
      return { id: hostId, status: "connected", lifecycle: { phase: "active", message: null } };
    },
    async update() {},
    async delete({ hostId }) {
      deleted.push(hostId);
    },
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: now + 60_000 };
    },
  };
  const { boxes, enrolment, alarms } = makeHarness({ hosts, now: () => now, timeoutMs: 5 * 60_000, pollMs: 2 });
  t.after(() => {
    enrolment.dispose();
    boxes.dispose();
  });

  const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
  await boxes.idle();
  const waiting = await waitFor(async () => {
    const current = await boxes.find(box.id);
    return current?.joinTries?.failed === 1 && current.enrol.state === "enrolling" && !enrolment.isTrying(box.id) ? current : null;
  }, "first slow retry scheduled");
  assert.equal(waiting.enrol.hostId, null);
  assert.equal(waiting.joinTries?.machine, `host-${box.id}`);
  assert.equal(alarms.scheduled.length, 1);

  phase = "active";
  await boxes.release(THREAD, box.id, "thread archived");
  assert.deepEqual(deleted, [`host-${box.id}`]);
  assert.equal(alarms.scheduled.length, 0);

  phase = "creating";
  const personal = await boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux" });
  await boxes.idle();
  const waitingPersonal = await waitFor(async () => {
    const current = await boxes.find(personal.id);
    return current?.joinTries?.failed === 1 && current.enrol.state === "enrolling" && !enrolment.isTrying(personal.id) ? current : null;
  }, "personal box first slow retry scheduled");
  assert.equal(waitingPersonal.enrol.hostId, null);
  assert.equal(waitingPersonal.joinTries?.machine, `host-${personal.id}`);

  phase = "active";
  await enrolment.provider().remove({ resource: { boxId: personal.id }, hostId: `host-${personal.id}` } as never);
  await enrolment.machineDeleted(`host-${personal.id}`);
  const stillKept = await boxes.find(personal.id);
  assert.equal(stillKept?.state, "ready", "machine disappearance while waiting between retries is not treated as a person's removal");
  assert.equal(stillKept?.joinTries?.machine, `host-${personal.id}`);
});

test("silence in #tryAgain when looking up a known machine moves next on without raising failed or giving up", async (t) => {
  let now = Date.UTC(2026, 11, 26, 12, 0, 0);
  let mode: "creating" | "silent" | "active" = "creating";
  const hosts: HostApi = {
    async experimental_create({ key }) {
      return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async get({ hostId }) {
      if (mode === "creating") {
        now += 100_000;
        return { id: hostId, status: "disconnected", lifecycle: { phase: "creating", message: null } };
      }
      if (mode === "silent") throw resetRstLikeBbSdk();
      return { id: hostId, status: "connected", lifecycle: { phase: "active", message: null } };
    },
    async update() {},
    async delete() {},
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: now + 60_000 };
    },
  };
  const { boxes, enrolment, alarms, logs } = makeHarness({ hosts, now: () => now, timeoutMs: 5 * 60_000, pollMs: 2, projectImageSpare: true });
  t.after(() => {
    enrolment.dispose();
    boxes.dispose();
  });

  await boxes.keepSpares();
  await boxes.idle();
  const [spare] = await boxes.list(SPARES);
  assert.ok(spare);

  const afterFirst = await waitFor(async () => {
    const current = await boxes.find(spare.id);
    return current?.joinTries?.failed === 1 && !enrolment.isTrying(spare.id) ? current : null;
  }, "first slow try recorded");
  assert.equal(afterFirst.joinTries?.machine, `host-${spare.id}`);

  mode = "silent";
  for (let i = 0; i < 6; i++) {
    const next = alarms.scheduled.shift();
    assert.ok(next, `alarm scheduled before silent lookup ${i + 1}`);
    const previousNext = next.at;
    now = next.at;
    next.ring();
    const afterSilent = await waitFor(async () => {
      const current = await boxes.find(spare.id);
      return current?.joinTries?.next && current.joinTries.next > previousNext && !enrolment.isTrying(spare.id) ? current : null;
    }, `silent lookup ${i + 1} rescheduled`);
    assert.equal(afterSilent.joinTries?.failed, 1, "silence in #tryAgain never raises failed");
    assert.equal(afterSilent.enrol.state, "enrolling");
    assert.equal(afterSilent.joinTries?.machine, `host-${spare.id}`);
    assert.equal(afterSilent.joinTries?.next, now + 60_000);
  }
  assert.ok(logs.some((line) => line.includes("ECONNRESET: read ECONNRESET")));

  mode = "active";
  const finalAlarm = alarms.scheduled.shift();
  assert.ok(finalAlarm);
  now = finalAlarm.at;
  finalAlarm.ring();
  const enrolled = await waitFor(async () => {
    const current = await boxes.find(spare.id);
    return current?.enrol.state === "enrolled" ? current : null;
  }, "enrolled once BB answers in #tryAgain");
  assert.equal(enrolled.enrol.hostId, `host-${spare.id}`);
});

test("Windows #sweepManual keeps a live manual machine saved in joinTries.machine past ten minutes so the overdue retry adopts it", async (t) => {
  let now = Date.UTC(2026, 11, 26, 12, 0, 0);
  let phase: "creating" | "active" = "creating";
  const deleted: string[] = [];
  const hosts: HostApi = {
    async experimental_create({ key }) {
      return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async get({ hostId }) {
      if (phase === "creating") {
        now += 100_000;
        return { id: hostId, status: "disconnected", lifecycle: { phase: "creating", message: null } };
      }
      return { id: hostId, status: "connected", lifecycle: { phase: "active", message: null } };
    },
    async update() {},
    async delete({ hostId }) {
      deleted.push(hostId);
    },
    async experimental_getEnrollmentCommand() {
      return { command: "true", windowsCommand: "& enrol ok", expiresAt: now + 60_000 };
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", windowsCommand: "& start ok", hostId, expiresAt: now + 60_000 };
    },
  };
  const { boxes, enrolment, kv } = makeHarness({ hosts, now: () => now, timeoutMs: 5 * 60_000, variablesWaitMs: 6 * 60_000, pollMs: 2, windows: true });

  const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "windows" });
  await boxes.idle();
  const waiting = await waitFor(async () => {
    const current = await boxes.find(box.id);
    return current?.joinTries?.failed === 1 && current.enrol.state === "enrolling" && !enrolment.isTrying(box.id) ? current : null;
  }, "Windows slow deadline saved to joinTries.machine");
  assert.equal(waiting.enrol.hostId, null);
  assert.equal(waiting.joinTries?.machine, `host-${box.id}`);

  enrolment.dispose();
  phase = "active";
  now += 11 * 60_000;

  const restarted = new Enrolment({
    boxes,
    kv,
    hosts: () => hosts,
    bootstrap: async ({ key }) => ({ hostId: `host-${key}` }),
    logError: () => {},
    timeoutMs: 5 * 60_000,
    pollMs: 2,
    fastPollMs: 2,
    variablesWaitMs: 100,
    providerRetryMs: 1,
    manualRemoveMs: 50,
    statusTimeoutMs: 30_000,
    now: () => now,
  });
  t.after(() => {
    restarted.dispose();
    boxes.dispose();
  });

  await restarted.resume();
  await restarted.sweep();
  const adopted = await waitFor(async () => {
    const current = await boxes.find(box.id);
    return current?.enrol.state === "enrolled" ? current : null;
  }, "Windows machine adopted after restart");
  assert.deepEqual(deleted, []);
  assert.equal(adopted.enrol.hostId, `host-${box.id}`);
  assert.equal(adopted.joinTries, null);
});

test("releasing a box during a lost create response deletes the machine BB created without creating a fresh one, and a new create clears stale remembered host IDs", async (t) => {
  let createCalls = 0;
  let retryEntered!: () => void;
  const enteredRetryWait = new Promise<void>((resolve) => {
    retryEntered = resolve;
  });
  let finishRetryWait!: () => void;
  const retryWaitDone = new Promise<void>((resolve) => {
    finishRetryWait = resolve;
  });
  const liveHosts = new Map<string, { id: string; machineProviderId: string; status: "connected" | "disconnected"; lifecycle: { phase: string; message: string | null }; boxId: string }>();
  const deleted: string[] = [];
  const hosts: HostApi = {
    async experimental_create({ key }) {
      createCalls++;
      liveHosts.set(`host-${key}`, {
        id: `host-${key}`,
        machineProviderId: "bb-box",
        status: "connected",
        lifecycle: { phase: "active", message: null },
        boxId: key,
      });
      throw bbRequestTimeout();
    },
    async get({ hostId }) {
      const host = liveHosts.get(hostId);
      if (!host) throw Object.assign(new Error("Host not found"), { status: 404, code: "not_found" });
      return host;
    },
    async list() {
      return [...liveHosts.values()];
    },
    async update() {},
    async delete({ hostId }) {
      deleted.push(hostId);
      liveHosts.delete(hostId);
    },
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: Date.now() + 60_000 };
    },
  };
  const { boxes, enrolment } = makeHarness({
    hosts,
    getResource: async (hostId) => {
      const host = liveHosts.get(hostId);
      return host ? { boxId: host.boxId } : null;
    },
    retrySleep: async () => {
      retryEntered();
      await retryWaitDone;
    },
    providerRetryMs: 6_000,
  });
  t.after(() => {
    finishRetryWait();
    enrolment.dispose();
    boxes.dispose();
  });

  const box = await boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
  await boxes.idle();
  await enteredRetryWait;

  await boxes.release(THREAD, box.id, "released during create retry wait");
  finishRetryWait();
  await waitFor(async () => (!enrolment.isTrying(box.id) ? true : null), "create loop finished after release");

  assert.equal(createCalls, 1, "does not create a fresh machine for a released box");
  assert.deepEqual(deleted, [`host-${box.id}`], "reconciles and deletes the orphaned machine by provider resource");
  assert.equal(liveHosts.size, 0);

  let refusedCreateCalls = 0;
  let refusedEntered!: () => void;
  const refusedWaitEntered = new Promise<void>((resolve) => {
    refusedEntered = resolve;
  });
  let finishRefusedWait!: () => void;
  const refusedWaitDone = new Promise<void>((resolve) => {
    finishRefusedWait = resolve;
  });
  const refusedDeleted: string[] = [];
  const refusedHosts: HostApi = {
    async experimental_create() {
      refusedCreateCalls++;
      throw refusedLikeBbSdk();
    },
    async get() {
      throw Object.assign(new Error("Host not found"), { status: 404, code: "not_found" });
    },
    async list() {
      return [];
    },
    async update() {},
    async delete({ hostId }) {
      refusedDeleted.push(hostId);
    },
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: Date.now() + 60_000 };
    },
  };
  const { boxes: refusedBoxes, enrolment: refusedEnrolment } = makeHarness({
    hosts: refusedHosts,
    getResource: async () => null,
    retrySleep: async () => {
      refusedEntered();
      await refusedWaitDone;
    },
    providerRetryMs: 6_000,
  });
  t.after(() => {
    finishRefusedWait();
    refusedEnrolment.dispose();
    refusedBoxes.dispose();
  });

  const refusedBox = await refusedBoxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
  await refusedBoxes.idle();
  await refusedWaitEntered;
  await refusedBoxes.release(THREAD, refusedBox.id, "released after refused create");
  finishRefusedWait();
  await waitFor(async () => (!refusedEnrolment.isTrying(refusedBox.id) ? true : null), "refused create loop finished");

  assert.equal(refusedCreateCalls, 1);
  assert.deepEqual(refusedDeleted, []);

  let staleMode: "bootstrap-old" | "refuse-new" = "bootstrap-old";
  const staleDeleted: string[] = [];
  let staleRetryEntered!: () => void;
  const staleWaitEntered = new Promise<void>((resolve) => {
    staleRetryEntered = resolve;
  });
  let finishStaleWait!: () => void;
  const staleWaitDone = new Promise<void>((resolve) => {
    finishStaleWait = resolve;
  });
  const staleHosts: HostApi = {
    async experimental_create({ key }) {
      if (staleMode === "bootstrap-old") return { id: `host-old-${key}`, status: "connected", lifecycle: { phase: "active", message: null } };
      throw refusedLikeBbSdk();
    },
    async get({ hostId }) {
      if (staleMode === "bootstrap-old") return { id: hostId, status: "connected", lifecycle: { phase: "active", message: null } };
      throw Object.assign(new Error("Host not found"), { status: 404, code: "not_found" });
    },
    async list() {
      return [];
    },
    async update() {},
    async delete({ hostId }) {
      staleDeleted.push(hostId);
    },
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: Date.now() + 60_000 };
    },
  };
  const { boxes: staleBoxes, enrolment: staleEnrolment } = makeHarness({
    hosts: staleHosts,
    getResource: async () => null,
    bootstrap: async ({ key }) => ({ hostId: `host-stale-${key}` }),
    retrySleep: async () => {
      staleRetryEntered();
      await staleWaitDone;
    },
    providerRetryMs: 6_000,
  });
  t.after(() => {
    finishStaleWait();
    staleEnrolment.dispose();
    staleBoxes.dispose();
  });

  const staleBox = await staleBoxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
  await staleBoxes.idle();
  await waitFor(async () => ((await staleBoxes.find(staleBox.id))?.enrol.state === "enrolled" ? true : null), "initial enrol");
  await staleEnrolment.provider().create({
    inputs: { boxId: staleBox.id },
    key: staleBox.id,
    checkpoint: async () => {},
    report: { step: () => {}, log: () => {} },
    signal: AbortSignal.timeout(5_000),
  } as never);
  staleMode = "refuse-new";
  await staleBoxes.update(staleBox, () => ({ enrol: { state: "off", hostId: null, error: null }, joinTries: null }));
  void staleEnrolment.enrol((await staleBoxes.find(staleBox.id))!);
  await staleWaitEntered;
  await staleBoxes.release(THREAD, staleBox.id, "released during new create");
  finishStaleWait();
  await waitFor(async () => (!staleEnrolment.isTrying(staleBox.id) ? true : null), "new create ended");
  assert.deepEqual(staleDeleted, [], "starting a new create clears stale remembered #createdHosts entry");
});

test("a person's removal of a machine whose install ended after BB answered releases the box without asking BB to delete that machine", async (t) => {
  let phase: "creating" | "removing" = "creating";
  const deleted: string[] = [];
  const hosts: HostApi = {
    async experimental_create({ key }) {
      return { id: `host-${key}`, status: "disconnected", lifecycle: { phase: "creating", message: null } };
    },
    async get({ hostId }) {
      return { id: hostId, status: "disconnected", lifecycle: phase === "creating" ? { phase, message: null } : { phase, message: null, teardown: { attempt: 1 } } };
    },
    async list() {
      return [];
    },
    async update() {},
    async delete({ hostId }) {
      deleted.push(hostId);
    },
    async experimental_getEnrollmentCommand() {
      return null;
    },
    async experimental_reconnect({ hostId }) {
      return { command: "true", hostId, expiresAt: Date.now() + 60_000 };
    },
  };
  const { boxes, enrolment } = makeHarness({ hosts, getResource: async () => null });
  t.after(() => {
    enrolment.dispose();
    boxes.dispose();
  });

  const box = await boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "my-machine" });
  await boxes.idle();
  const machine = `host-${box.id}`;
  await waitFor(async () => (await boxes.find(box.id))?.enrol.hostId === machine, "the machine recorded");
  const installed = await enrolment.provider().create({
    inputs: { boxId: box.id },
    key: box.id,
    checkpoint: async () => {},
    report: { step: () => {}, log: () => {} },
    signal: AbortSignal.timeout(5_000),
  } as never);
  assert.equal(installed.status, "created");
  assert.equal(enrolment.isTrying(box.id), true);

  phase = "removing";
  await enrolment.provider().remove!({ hostId: machine, resource: { boxId: box.id } } as never);
  assert.equal(await boxes.find(box.id), null);
  assert.deepEqual(deleted, []);
});
