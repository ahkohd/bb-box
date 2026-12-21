import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { macCuaScript, macDesktopScript } from "../src/backends/mac-guest.ts";
import { PLUGIN_GONE_REASON, PluginBackend, UNRECORDED_GRACE_MS } from "../src/backends/plugin/backend.ts";
import { parsePluginPart, type PluginConfig } from "../src/backends/plugin/config.ts";
import { PLUGIN_RPC_METHODS, PluginContractError, parseDescribe, parseDoctor, parseMachine } from "../src/backends/plugin/contract.ts";
import { pluginDriver } from "../src/backends/plugin/index.ts";
import { BackendError, type AcquireHooks, type BoxIdentity, type Guest, type ReleaseHooks } from "../src/backends/types.ts";
import { Boxes } from "../src/core/boxes.ts";
import { Backends } from "../src/backends/index.ts";
import { emptyDocument } from "../src/core/document.ts";
import { FAKE_HOST_KEY, FAKE_JUMP_HOST_KEY, FakePluginProvider, fakeCertLine } from "./fake-plugin-provider.ts";
import { FAKE_MAC_HELPER, FAKE_SSH_BINARY, MemoryStorage, disposedOnceTheFileEnds, fakeSsh, testContext } from "./helpers.ts";

const disposed = disposedOnceTheFileEnds();

function box(id: string, kind = "linux", size = { cores: 2, memoryMiB: 4096, diskGiB: null as number | null }): BoxIdentity {
  return { boxId: id, threadId: "thr_1", name: `box-${id}`, kind, createdAt: Date.parse("2030-01-01T00:00:00Z"), size: { ...size, gpu: "none" } };
}

function acquireHooks() {
  const claims: Guest[] = [];
  const steps: string[] = [];
  const waits: (string | null)[] = [];
  const hooks: AcquireHooks = {
    claim: async (guest) => void claims.push(guest),
    starting: async () => {},
    timing: (step) => void steps.push(step),
    waiting: async (words) => void waits.push(words),
  };
  return { claims, steps, waits, hooks };
}

function releaseHooks(): ReleaseHooks {
  return { resetting: async () => {}, timing: () => {} };
}

function setup(options: {
  config?: Partial<PluginConfig>;
  provider?: FakePluginProvider;
  now?: () => number;
  pollIntervalMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  desktopScript?: string;
  cuaScript?: string;
} = {}) {
  const ssh = fakeSsh();
  const provider = options.provider ?? new FakePluginProvider({ ...(options.now ? { now: options.now } : {}) });
  const storage = new MemoryStorage();
  const context = testContext(storage, "inst1", { id: "plugin" });
  const config: PluginConfig = { pluginId: provider.pluginId, waitLimitSeconds: 600, ...options.config };
  const backend = disposed(
    new PluginBackend(config, context, {
      rpc: provider.rpc,
      sshBinary: FAKE_SSH_BINARY,
      macHelper: FAKE_MAC_HELPER,
      ...(options.now ? { now: options.now } : {}),
      sleep: options.sleep ?? (async () => {}),
      pollIntervalMs: options.pollIntervalMs ?? 1_000,
      readyTimeoutMs: 20_000,
      desktopScript: options.desktopScript ?? "cat >/dev/null",
      cuaScript: options.cuaScript ?? ":",
    }),
  );
  return { ssh, provider, storage, context, backend };
}

test("parsePluginPart validates plugin-id and wait-limit-seconds and allows several backends", () => {
  assert.equal(pluginDriver.several?.({}), null);
  const ok = parsePluginPart({ id: "plugin", fields: { "plugin-id": "farm-provider" }, hosts: [] });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.config.pluginId, "farm-provider");
    assert.equal(ok.config.waitLimitSeconds, 600);
  }
  const missing = parsePluginPart({ id: "plugin", fields: {}, hosts: [] });
  assert.equal(missing.ok, false);
  const selfRef = parsePluginPart({ id: "plugin", fields: { "plugin-id": "bb-box" }, hosts: [] });
  assert.equal(selfRef.ok, false);
  const badWait = parsePluginPart({ id: "plugin", fields: { "plugin-id": "farm", "wait-limit-seconds": 0 }, hosts: [] });
  assert.equal(badWait.ok, false);
});

test("queued tickets poll with ahead and note until ready and send an ed25519 public key without comment", async () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, waitPolls: 2, waitNote: "warming pool" });
  const { backend } = setup({ provider, now: () => now });
  const recorded = acquireHooks();

  const guest = await backend.acquire(box("b1"), null, recorded.hooks, new AbortController().signal);
  assert.equal(guest.ref, "vm-1");
  assert.ok(recorded.claims.length >= 2);
  assert.equal(typeof recorded.claims[0]!.data?.requestId, "string");
  assert.deepEqual(recorded.waits, [
    "Waiting in Fake farm's queue (2 ahead): warming pool",
    "Waiting in Fake farm's queue (1 ahead): warming pool",
    null,
  ]);
  const acquireCall = provider.calls.find((call) => call.method === PLUGIN_RPC_METHODS.acquire)!;
  const input = acquireCall.input as { publicKey: string; requestId: string; kind: string; size: string };
  assert.match(input.publicKey, /^ssh-ed25519 [A-Za-z0-9+/=]+$/);
  assert.equal(input.publicKey.split(" ").length, 2);
  assert.equal(input.requestId, recorded.claims[0]!.data?.requestId);
  assert.equal(input.kind, "linux");
  assert.equal(input.size, "small");
});

test("acquire cancels the ticket and refuses with queue facts when the wait limit passes", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, waitPolls: 100, waitNote: "fleet busy" });
  const { backend } = setup({
    provider,
    config: { waitLimitSeconds: 10 },
    now: () => now,
    pollIntervalMs: 4_000,
    sleep: async (ms) => {
      now += ms;
    },
  });

  const error = await backend.acquire(box("b1"), null, acquireHooks().hooks, new AbortController().signal).catch((thrown: unknown) => thrown);
  assert.ok(error instanceof BackendError && error.code === "no_capacity");
  assert.match(error.message, /10 s/);
  assert.match(error.message, /ahead/);
  assert.match(error.message, /fleet busy/);
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.cancel).length, 1);
  assert.equal(provider.tickets.size, 0);
});

test("acquire and poll refusals fail immediately without retrying", async () => {
  const { provider, backend } = setup();
  provider.nextAcquireRefusal = "quota exceeded for this team";
  const acquireError = await backend.acquire(box("b1"), null, acquireHooks().hooks, new AbortController().signal).catch((thrown: unknown) => thrown);
  assert.ok(acquireError instanceof BackendError && acquireError.code === "no_capacity");
  assert.match(acquireError.message, /quota exceeded for this team/);
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.acquire).length, 1);

  provider.nextPollRefusal = "region unavailable";
  const pollError = await backend.acquire(box("b2"), null, acquireHooks().hooks, new AbortController().signal).catch((thrown: unknown) => thrown);
  assert.ok(pollError instanceof BackendError && pollError.code === "no_capacity");
  assert.match(pollError.message, /region unavailable/);
});

test("a provider restart turns a pending ticket into unknown, re-acquires with the same requestId, and keeps listed machines", async () => {
  const provider = new FakePluginProvider({ waitPolls: 1 });
  const { backend } = setup({ provider });
  const existing = await backend.acquire(box("b0"), null, acquireHooks().hooks, new AbortController().signal);

  provider.waitPolls = 2;
  let restarted = false;
  const { backend: freshBackend } = setup({
    provider,
    sleep: async () => {
      if (!restarted) {
        restarted = true;
        provider.restart();
        provider.waitPolls = 0;
      }
    },
  });

  const second = await freshBackend.acquire(box("b1"), null, acquireHooks().hooks, new AbortController().signal);
  assert.ok(second.ref);
  const acquireCalls = provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.acquire);
  const secondAcquires = acquireCalls.slice(1);
  assert.equal(secondAcquires.length, 2);
  assert.equal((secondAcquires[0]!.input as { requestId: string }).requestId, (secondAcquires[1]!.input as { requestId: string }).requestId);
  assert.equal(await backend.power(existing), "running");
});

test("release is safe to repeat and handles unknown refs cleanly", async () => {
  const { provider, backend } = setup();
  const guest = await backend.acquire(box("b1"), null, acquireHooks().hooks, new AbortController().signal);
  await backend.release(guest, releaseHooks());
  await backend.release(guest, releaseHooks());
  assert.equal(provider.machines.size, 0);
  assert.equal(await backend.power(guest), null);
});

test("upkeep extends leases before until, logs extend refusal, and renews expiring certificates", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, useCertificates: true, certLifeMs: 30 * 60_000 });
  const { ssh, backend, context } = setup({ provider, now: () => now });

  const guest = await backend.acquire(box("b1"), null, acquireHooks().hooks, new AbortController().signal);
  const transports = await backend.transports(guest, "linux");
  const firstCertPath = transports.access?.ssh?.certificatePath;
  assert.ok(firstCertPath);
  const firstCertText = readFileSync(firstCertPath, "utf8").trim();

  now += 21 * 60_000;
  const runResult = await transports.command!.run("echo ok");
  assert.equal(runResult.stdout, "ok\n");
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.renew).length, 1);

  const sshLogs = ssh.log();
  const lastLog = sshLogs.at(-1)!;
  const certArg = lastLog.args.find((arg) => arg.startsWith("CertificateFile="))!;
  assert.ok(certArg);
  const renewedCertPath = certArg.slice("CertificateFile=".length);
  assert.notEqual(renewedCertPath, firstCertPath);
  assert.notEqual(readFileSync(renewedCertPath, "utf8").trim(), firstCertText);

  now += 28 * 60_000;
  const beforeUntil = provider.machines.get(guest.ref)!.untilMs;
  await backend.maintain(undefined, new Set([guest.ref]));
  const afterUntil = provider.machines.get(guest.ref)!.untilMs;
  assert.ok(afterUntil > beforeUntil);

  provider.nextExtendRefusal = "lease cap reached";
  now = afterUntil - 5 * 60_000;
  await backend.maintain(undefined, new Set([guest.ref]));
  assert.ok(context.logs.some((line) => line.includes("lease cap reached")));

  provider.nextRenewRefusal = "certificate authority offline";
  now += 40 * 60_000;
  await assert.rejects(transports.command!.run("echo late"), /certificate authority offline/);
});

test("schema validation refuses malformed provider answers including host key newlines and quotes in user", () => {
  const validMachine = {
    ref: "vm-1",
    name: "box-1",
    until: "2030-01-01T02:00:00Z",
    ssh: { host: "192.0.2.10", port: 22, user: "box", hostKeys: [FAKE_HOST_KEY] },
  };
  assert.equal(parseMachine(validMachine).ref, "vm-1");

  assert.throws(
    () =>
      parseMachine({
        ...validMachine,
        ssh: { ...validMachine.ssh, hostKeys: [`${FAKE_HOST_KEY}\n* ssh-ed25519 AAAA`] },
      }),
    PluginContractError,
  );
  assert.throws(
    () =>
      parseMachine({
        ...validMachine,
        ssh: { ...validMachine.ssh, user: 'box"evil' },
      }),
    PluginContractError,
  );
  assert.throws(
    () =>
      parseMachine({
        ...validMachine,
        ssh: { ...validMachine.ssh, host: "-oProxyCommand=id" },
      }),
    PluginContractError,
  );
  assert.throws(
    () =>
      parseMachine({
        ...validMachine,
        ssh: { ...validMachine.ssh, hostKeys: [] },
      }),
    PluginContractError,
  );
  assert.throws(
    () =>
      parseMachine({
        ...validMachine,
        ssh: { ...validMachine.ssh, certificate: { text: fakeCertLine(1), until: "2030-01-01T03:00:00Z" } },
      }),
    PluginContractError,
  );
  assert.throws(() => parseDescribe({ contract: 2, label: "Future", kinds: [], grants: "none" }), PluginContractError);
  assert.throws(() => parseDoctor({ checks: [{ id: "BAD ID!", name: "Bad", status: "ok", detail: "" }] }), PluginContractError);
});

test("unrecorded machines are swept only after the 10-minute grace", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now });
  const { backend } = setup({ provider, now: () => now });
  provider.injectMachine({ ref: "orphan-1", requestId: "req-orphan" });

  assert.deepEqual(await backend.held(), []);
  await backend.maintain(undefined, new Set());
  assert.ok(provider.machines.has("orphan-1"));

  now += UNRECORDED_GRACE_MS - 1_000;
  assert.deepEqual(await backend.held(), []);
  await backend.maintain(undefined, new Set());
  assert.ok(provider.machines.has("orphan-1"));

  now += 1_000;
  const held = await backend.held();
  assert.equal(held.length, 1);
  assert.equal(held[0]!.ref, "orphan-1");
  assert.equal(held[0]!.owner, null);

  await backend.maintain(undefined, new Set());
  assert.equal(provider.machines.has("orphan-1"), false);
});

test("a box its provider no longer lists is marked gone with the contract reason", async () => {
  const provider = new FakePluginProvider();
  fakeSsh();
  const storage = new MemoryStorage();
  const pluginBackend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(storage, "inst1", { id: "plugin" }), {
      rpc: provider.rpc,
      sshBinary: FAKE_SSH_BINARY,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
    }),
  );
  await pluginBackend.doctor();
  const backends = new Backends({
    storage: new MemoryStorage(),
    installId: "inst1",
    logError: () => {},
    drivers: [
      {
        ...pluginDriver,
        create: () => pluginBackend,
      },
    ],
  });
  await backends.configure(
    {
      ...emptyDocument(),
      backends: [{ id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": provider.pluginId } }],
    },
    {},
  );
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    notify: () => {},
    thread: async () => ({ state: "live", said: "live" }),
    logError: () => {},
    general: async () => ({ perThreadLimit: null, enrol: false, defaultKind: "linux", sizes: {}, spares: {} }),
  });

  const acquired = await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux" });
  const ready = await boxes.settled(acquired);
  assert.ok(ready);
  assert.equal(ready.state, "ready");

  provider.machines.delete(ready.guest!.ref);
  await boxes.sweep();

  const after = await boxes.get("thr_1", ready.id);
  assert.equal(after.state, "gone");
  assert.equal(after.error, PLUGIN_GONE_REASON);
  assert.equal(after.error, "Its provider no longer lists this machine.");
});

test("macOS desktop with grants none skips TCC writes, keeps desktop working, and refuses box_grant with a factual reason", async () => {
  const provider = new FakePluginProvider({ describe: { grants: "none" } });
  const desktopNone = macDesktopScript({ writeTcc: false });
  const cuaNone = macCuaScript({ writeTcc: false });
  assert.doesNotMatch(desktopNone, /TCC\.db/);
  assert.doesNotMatch(cuaNone, /TCC\.db/);
  assert.doesNotMatch(cuaNone, /permissions status/);

  const seenScripts: string[] = [];
  const { ssh, backend } = setup({
    provider,
    desktopScript: "cat >/dev/null; echo desktop-ok",
    cuaScript: "echo cua-ok",
  });

  const guest = await backend.acquire(box("m1", "macos-desktop", { cores: 4, memoryMiB: 8192, diskGiB: null }), null, acquireHooks().hooks, new AbortController().signal);
  for (const entry of ssh.log()) seenScripts.push(entry.command);
  assert.ok(seenScripts.some((command) => command.includes("desktop-ok")));
  assert.ok(seenScripts.some((command) => command.includes("cua-ok")));
  assert.equal(seenScripts.some((command) => command.includes("vm-ready")), false);

  const transports = await backend.transports(guest, "macos-desktop");
  assert.equal(transports.displays.length, 1);
  assert.equal(transports.displays[0]!.protocol, "selkies");

  const grantErr = await backend.grant(guest, { program: "/Applications/Test.app", permissions: ["accessibility"] }).catch((thrown: unknown) => thrown);
  assert.ok(grantErr instanceof BackendError && grantErr.code === "unsupported");
  assert.match(grantErr.message, /grants is "none"/);

  const grants = await backend.grants(guest);
  assert.equal(grants?.blockedBy, "provider-disabled");
});

test("macOS desktop with grants tcc runs Mac helper ready and allows grants", async () => {
  const provider = new FakePluginProvider({ describe: { grants: "tcc" } });
  const { ssh, backend } = setup({ provider });
  const guest = await backend.acquire(box("m2", "macos-desktop", { cores: 4, memoryMiB: 8192, diskGiB: null }), null, acquireHooks().hooks, new AbortController().signal);
  assert.ok(ssh.log().some((entry) => entry.command.includes("vm-ready")));
  const flagsDir = join(ssh.home(guest.address!), ".bb-box-state", "flags");
  mkdirSync(flagsDir, { recursive: true });
  writeFileSync(join(flagsDir, "sip-off"), "");
  const answer = await backend.grant(guest, { program: "/Applications/Test.app", permissions: ["accessibility"] });
  assert.deepEqual(answer.granted, ["accessibility"]);
});

test("restarting the plugin backend on its storage recovers held boxes and releases them", async () => {
  const provider = new FakePluginProvider();
  const { storage, backend } = setup({ provider });
  const guest = await backend.acquire(box("r1"), null, acquireHooks().hooks, new AbortController().signal);
  const restarted = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(storage, "inst1", { id: "plugin" }), {
      rpc: provider.rpc,
      sshBinary: FAKE_SSH_BINARY,
      macHelper: FAKE_MAC_HELPER,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
    }),
  );
  const held = await restarted.held();
  assert.equal(held.length, 1);
  assert.equal(held[0]!.ref, guest.ref);
  assert.equal(held[0]!.owner?.boxId, "r1");
  assert.equal(held[0]!.owner?.threadId, "thr_1");
  await restarted.release(guest, releaseHooks());
  assert.equal(provider.machines.size, 0);
});

test("doctor checks report installed state, contract version, and provider checks beneath", async () => {
  const provider = new FakePluginProvider({
    doctorChecks: [
      { id: "queue", name: "Queue", status: "ok", detail: "Queue has 0 waiting." },
      { id: "ca-cert", name: "Signing CA", status: "warn", detail: "CA expires in 14 days." },
    ],
  });
  const { backend } = setup({ provider });
  const report = await backend.doctor();
  assert.equal(report.ok, true);
  assert.deepEqual(
    report.checks.map((check) => [check.id, check.status]),
    [
      ["plugin.installed", "ok"],
      ["plugin.contract", "ok"],
      ["plugin.check.queue", "ok"],
      ["plugin.check.ca-cert", "warn"],
    ],
  );

  provider.describePayload = { ...(provider.describePayload as object), contract: 2 };
  const wrongVersion = await backend.doctor();
  assert.equal(wrongVersion.ok, false);
  assert.equal(wrongVersion.checks.find((check) => check.id === "plugin.contract")?.status, "fail");

  provider.installed = { id: provider.pluginId, name: "Fake provider", enabled: false, status: "disabled", statusDetail: null };
  const disabled = await backend.doctor();
  assert.equal(disabled.ok, false);
  assert.equal(disabled.checks.find((check) => check.id === "plugin.installed")?.status, "fail");
  assert.equal(disabled.checks.find((check) => check.id === "plugin.contract")?.status, "skipped");
});

test("jump host with known keys shares a known_hosts file across both hops, and jump host without keys uses accept-new", async () => {
  const withKeys = new FakePluginProvider({
    useCertificates: true,
    jump: { host: "bastion.example.com", port: 2222, user: "jump", hostKeys: [FAKE_JUMP_HOST_KEY] },
  });
  const s1 = setup({ provider: withKeys });
  const g1 = await s1.backend.acquire(box("j1"), null, acquireHooks().hooks, new AbortController().signal);
  const t1 = await s1.backend.transports(g1, "linux");
  assert.equal(t1.access?.ssh?.knownHostsPath, t1.access?.ssh?.jump?.knownHostsPath);
  const content = readFileSync(t1.access!.ssh!.knownHostsPath!, "utf8");
  assert.ok(content.includes(FAKE_HOST_KEY));
  assert.ok(content.includes(`[bastion.example.com]:2222 ${FAKE_JUMP_HOST_KEY}`));
  assert.equal(t1.access?.ssh?.jump?.hostKeyChecking, "yes");

  const tofuJump = new FakePluginProvider({
    useHostAuthority: true,
    jump: { host: "bastion.example.com", port: 22, user: "jump", hostKeys: [] },
  });
  const s2 = setup({ provider: tofuJump });
  const g2 = await s2.backend.acquire(box("j2"), null, acquireHooks().hooks, new AbortController().signal);
  const t2 = await s2.backend.transports(g2, "linux");
  assert.equal(t2.access?.ssh?.jump?.hostKeyChecking, "accept-new");
  assert.notEqual(t2.access?.ssh?.knownHostsPath, t2.access?.ssh?.jump?.knownHostsPath);
  assert.match(readFileSync(t2.access!.ssh!.knownHostsPath!, "utf8"), /^@cert-authority /);
});
