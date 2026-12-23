import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { MAC_TAILSCALE, MAC_ZSHENV_MARKER, linuxTailscaleScript, macCuaScript, macDesktopScript, macZshenvScript } from "../src/backends/mac-guest.ts";
import {
  PLUGIN_GONE_REASON,
  PLUGIN_SSH_CONNECT_TIMEOUT_SECONDS,
  PluginBackend,
  UNRECORDED_GRACE_MS,
  formatAcquireReason,
  pickPluginSize,
} from "../src/backends/plugin/backend.ts";
import { parsePluginPart, type PluginConfig } from "../src/backends/plugin/config.ts";
import {
  PLUGIN_RPC_METHODS,
  PluginContractError,
  parseCancel,
  parseDescribe,
  parseDoctor,
  parseMachine,
  parseRelease,
} from "../src/backends/plugin/contract.ts";
import { pluginDriver } from "../src/backends/plugin/index.ts";
import { BackendError, type AcquireHooks, type BackendStorage, type BoxIdentity, type Guest, type ReleaseHooks } from "../src/backends/types.ts";
import { BoxError, Boxes, SPARES, describeErrorForAgent, endingWords } from "../src/core/boxes.ts";
import type { BoxEvent, BoxLog } from "../src/core/box-log.ts";
import { Backends } from "../src/backends/index.ts";
import { checkDocument, emptyDocument, generalConfig } from "../src/core/document.ts";
import { kindSizes } from "../src/core/sizes.ts";
import { Tailnet, isInstallDevice } from "../src/core/tailnet.ts";
import { grantsText, seenByAgent } from "../src/plugin/tools.ts";
import { boxDetail, boxLine, eventForAgent, eventLine, kindViews, startingWords } from "../src/plugin/views.ts";
import { Ssh } from "../src/transports/ssh.ts";
import { FAKE_HOST_KEY, FAKE_JUMP_HOST_KEY, FakePluginProvider, fakeCertLine } from "./fake-plugin-provider.ts";
import { FAKE_MAC_HELPER, FAKE_SSH_BINARY, MemoryStorage, fakeSsh, tempDir, testContext } from "./helpers.ts";

const createdBackends: { dispose(): Promise<void> }[] = [];
const disposed = <T extends { dispose(): Promise<void> }>(thing: T): T => (createdBackends.push(thing), thing);
after(async () => {
  await Promise.all(createdBackends.map((thing) => thing.dispose()));
});

function box(id: string, kind = "linux", size = { cores: 2, memoryMiB: 4096, diskGiB: null as number | null }): BoxIdentity {
  return { boxId: id, threadId: "thr_1", name: `box-${id}`, kind, createdAt: Date.parse("2030-01-01T00:00:00Z"), size: { ...size, gpu: "none" } };
}

function acquireHooks() {
  const claims: Guest[] = [];
  const steps: string[] = [];
  const waits: (string | null)[] = [];
  const agentWaits: (string | null | undefined)[] = [];
  const hooks: AcquireHooks = {
    claim: async (guest) => void claims.push(guest),
    starting: async () => {},
    timing: (step) => void steps.push(step),
    waiting: async (words, agentWords) => {
      waits.push(words);
      agentWaits.push(agentWords);
    },
  };
  return { claims, steps, waits, agentWaits, hooks };
}

function releaseHooks(): ReleaseHooks {
  return { resetting: async () => {}, timing: () => {} };
}

function setup(options: {
  config?: Partial<PluginConfig>;
  provider?: FakePluginProvider;
  storage?: BackendStorage;
  now?: () => number;
  pollIntervalMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  desktopScript?: string;
  cuaScript?: string;
  sshBinary?: string;
  tailnet?: Tailnet | null;
  linuxTailscaleScript?: string;
  macTailscaleScript?: string;
  scheduleUpkeep?: boolean;
  minUpkeepDelayMs?: number;
  schedule?: (fn: () => void, ms: number) => { clear(): void };
  guestEnding?: (boxId: string, threadId: string, endsAt: number, why?: "limit" | "refused") => void;
} = {}) {
  const ssh = fakeSsh();
  const provider = options.provider ?? new FakePluginProvider({ ...(options.now ? { now: options.now } : {}) });
  const storage = options.storage ?? new MemoryStorage();
  const context = {
    ...testContext(storage, "inst1", { id: "plugin" }),
    ...(options.tailnet !== undefined ? { tailnet: () => options.tailnet! } : {}),
    ...(options.guestEnding ? { guestEnding: options.guestEnding } : {}),
  };
  const config: PluginConfig = { pluginId: provider.pluginId, waitLimitSeconds: 600, ...options.config };
  const backend = disposed(
    new PluginBackend(config, context, {
      rpc: provider.rpc,
      sshBinary: options.sshBinary ?? FAKE_SSH_BINARY,
      macHelper: FAKE_MAC_HELPER,
      ...(options.now ? { now: options.now } : {}),
      sleep: options.sleep ?? (async () => {}),
      pollIntervalMs: options.pollIntervalMs ?? 1_000,
      readyTimeoutMs: 20_000,
      desktopScript: options.desktopScript ?? "cat >/dev/null",
      cuaScript: options.cuaScript ?? ":",
      ...(options.linuxTailscaleScript !== undefined ? { linuxTailscaleScript: options.linuxTailscaleScript } : {}),
      ...(options.macTailscaleScript !== undefined ? { macTailscaleScript: options.macTailscaleScript } : {}),
      ...(options.scheduleUpkeep !== undefined ? { scheduleUpkeep: options.scheduleUpkeep } : {}),
      ...(options.minUpkeepDelayMs !== undefined ? { minUpkeepDelayMs: options.minUpkeepDelayMs } : {}),
      ...(options.schedule ? { schedule: options.schedule } : {}),
    }),
  );
  return { ssh, provider, storage, context, backend };
}

test("parsePluginPart validates plugin-id and wait-limit-seconds and refuses duplicate plugin-id backends", () => {
  assert.equal(pluginDriver.several?.({}), null);
  assert.equal(pluginDriver.several?.({ "plugin-id": " farm-a " }), "farm-a");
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

  const duplicateDoc = {
    ...emptyDocument(),
    backends: [
      { id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": "shared-provider" } },
      { id: "plugin:second", type: "plugin", enabled: true, fields: { "plugin-id": "shared-provider" } },
    ],
  };
  const dupProblems = checkDocument(duplicateDoc, {}, [pluginDriver]);
  assert.ok(dupProblems.some((problem) => problem.path === "backends.plugin:second" && /both Provider plugin on shared-provider/.test(problem.message)));

  const distinctDoc = {
    ...emptyDocument(),
    backends: [
      { id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": "provider-a" } },
      { id: "plugin:second", type: "plugin", enabled: true, fields: { "plugin-id": "provider-b" } },
    ],
  };
  assert.deepEqual(checkDocument(distinctDoc, {}, [pluginDriver]), []);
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
    "Waiting in Fake farm's queue (2 ahead, waited 0 s): warming pool.",
    "Waiting in Fake farm's queue (1 ahead, waited 0 s): warming pool.",
    null,
  ]);
  assert.deepEqual(recorded.agentWaits, [
    "Waiting in Fake farm's queue (2 ahead, waited 0 s).",
    "Waiting in Fake farm's queue (1 ahead, waited 0 s).",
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
  const provider = new FakePluginProvider({ now: () => now, waitPolls: 100, waitNote: "every machine busy" });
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
  assert.match(error.message, /every machine busy/);
  assert.ok(error.agentMessage);
  assert.match(error.agentMessage, /10 s/);
  assert.match(error.agentMessage, /ahead/);
  assert.doesNotMatch(error.agentMessage, /every machine busy/);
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

  provider.nextRenewRefusal = "certificate authority offline";
  now += 31 * 60_000;
  await assert.rejects(transports.command!.run("echo late"), /certificate authority offline/);

  provider.nextRenewRefusal = null;
  const beforeUntil = provider.machines.get(guest.ref)!.untilMs;
  await backend.maintain(undefined, new Set([guest.ref]));
  const afterUntil = provider.machines.get(guest.ref)!.untilMs;
  assert.ok(afterUntil > beforeUntil);

  provider.nextExtendRefusal = "lease cap reached";
  now = afterUntil - 5 * 60_000;
  await backend.maintain(undefined, new Set([guest.ref]));
  assert.ok(context.logs.some((line) => line.includes("lease cap reached")));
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

test("plugin macOS desktop installs login-PATH .zshenv lines idempotently and preserves existing hooks", async () => {
  const provider = new FakePluginProvider({ describe: { grants: "none" } });
  const { ssh, backend } = setup({
    provider,
    desktopScript: "cat >/dev/null; echo desktop-ok",
    cuaScript: "echo cua-ok",
  });
  const guest = await backend.acquire(box("mz1", "macos-desktop", { cores: 4, memoryMiB: 8192, diskGiB: null }), null, acquireHooks().hooks, new AbortController().signal);
  const home = ssh.home(guest.address!);
  const zshenvPath = join(home, ".zshenv");
  assert.ok(existsSync(zshenvPath));
  const content = readFileSync(zshenvPath, "utf8");
  assert.ok(content.includes(MAC_ZSHENV_MARKER));
  assert.ok(content.includes("/opt/homebrew/bin"));
  assert.ok(content.includes("/usr/local/bin"));
  assert.ok(content.includes("path_helper"));

  const preExisting = '[ ! -f "$HOME/.config/bb-box/env" ] || . "$HOME/.config/bb-box/env"\n';
  writeFileSync(zshenvPath, preExisting);
  const transports = await backend.transports(guest, "macos-desktop");
  assert.equal((await transports.command!.run(macZshenvScript())).exitCode, 0);
  assert.equal((await transports.command!.run(macZshenvScript())).exitCode, 0);
  const updated = readFileSync(zshenvPath, "utf8");
  assert.ok(updated.startsWith(preExisting));
  assert.equal(updated.split(MAC_ZSHENV_MARKER).length - 1, 1);
});

test("plugin macOS grants with missing signing identity is reported by box_status", async () => {
  const provider = new FakePluginProvider({ describe: { grants: "tcc" } });
  const { ssh, backend } = setup({ provider });
  const guest = await backend.acquire(box("ms1", "macos-desktop", { cores: 4, memoryMiB: 8192, diskGiB: null }), null, acquireHooks().hooks, new AbortController().signal);
  const flagsDir = join(ssh.home(guest.address!), ".bb-box-state", "flags");
  mkdirSync(flagsDir, { recursive: true });
  writeFileSync(join(flagsDir, "no-signing"), "");
  const read = await backend.grants(guest);
  assert.equal(read?.signingIdentity, false);
  assert.match(grantsText(read!), /Signing identity: missing, so codesign -s "bb-box local code signing" fails in this box/);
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
  const sshOptions = new Ssh({ keyPath: "/k", binary: "ssh" }).options(t1.access!.ssh!);
  assert.ok(sshOptions.includes("IdentityAgent=none"));
  assert.ok(sshOptions.includes("PreferredAuthentications=publickey"));
  assert.ok(sshOptions.includes(`ConnectTimeout=${PLUGIN_SSH_CONNECT_TIMEOUT_SECONDS}`));
  assert.equal(sshOptions.some((arg) => arg.startsWith("KexAlgorithms=")), false);
  const proxy = sshOptions.find((arg) => arg.startsWith("ProxyCommand="))!;
  assert.ok(proxy.includes("IdentityAgent=none"));
  assert.ok(proxy.includes("PreferredAuthentications=publickey"));
  assert.ok(proxy.includes(`ConnectTimeout=${PLUGIN_SSH_CONNECT_TIMEOUT_SECONDS}`));
  assert.equal(proxy.includes("KexAlgorithms="), false);
});

test("describe keyTypes selects the first supported key type (including RSA 3072) and refuses unsupported lists", async () => {
  assert.throws(() => parseDescribe({ contract: 1, label: "No keys", kinds: [], grants: "none" }), PluginContractError);
  assert.throws(() => parseDescribe({ contract: 1, label: "Empty keys", kinds: [], keyTypes: [], grants: "none" }), PluginContractError);
  assert.throws(
    () => parseDescribe({ contract: 1, label: "Only ecdsa", kinds: [], keyTypes: ["ecdsa-sha2-nistp256"], grants: "none" }),
    PluginContractError,
  );
  const parsed = parseDescribe({ contract: 1, label: "Skip unknown", kinds: [], keyTypes: ["ecdsa-sha2-nistp256", "ssh-rsa"], grants: "none" });
  assert.deepEqual(parsed.keyTypes, ["ecdsa-sha2-nistp256", "ssh-rsa"]);

  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({
    now: () => now,
    useCertificates: true,
    certLifeMs: 30 * 60_000,
    describe: { keyTypes: ["ssh-rsa", "ssh-ed25519"] },
  });
  const { backend } = setup({ provider, now: () => now });
  const guest = await backend.acquire(box("rsa1"), null, acquireHooks().hooks, new AbortController().signal);
  const acquireInput = provider.calls.find((call) => call.method === PLUGIN_RPC_METHODS.acquire)!.input as { publicKey: string };
  assert.match(acquireInput.publicKey, /^ssh-rsa [A-Za-z0-9+/=]+$/);

  const dir = tempDir("plugin-rsa-check");
  const pubPath = join(dir, "id.pub");
  writeFileSync(pubPath, `${acquireInput.publicKey}\n`);
  const fingerprint = execFileSync("ssh-keygen", ["-lf", pubPath], { encoding: "utf8" });
  assert.match(fingerprint, /^3072 .*\(RSA\)/);

  const transports = await backend.transports(guest, "linux");
  assert.match(transports.access?.ssh?.certificate?.text ?? "", /^ssh-rsa-cert-v01@openssh\.com /);

  now += 21 * 60_000;
  await backend.maintain(new AbortController().signal, new Set([guest.ref]));
  const renewInput = provider.calls.find((call) => call.method === PLUGIN_RPC_METHODS.renew)!.input as { publicKey: string };
  assert.equal(renewInput.publicKey, acquireInput.publicKey);
});

test("extend keeps renewing a certificate by certificate.until and renewal resets login back-off", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({
    now: () => now,
    useCertificates: true,
    certLifeMs: 30 * 60_000,
  });

  const dir = tempDir("plugin-backoff-renew");
  const modePath = join(dir, "mode");
  const dialsPath = join(dir, "dials");
  writeFileSync(modePath, "allow");
  writeFileSync(dialsPath, "");
  const sshBinary = join(dir, "ssh");
  writeFileSync(
    sshBinary,
    `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
if (process.argv.includes("ControlMaster=yes")) process.exit(1);
fs.appendFileSync(${JSON.stringify(dialsPath)}, "dial\\n");
const mode = fs.readFileSync(${JSON.stringify(modePath)}, "utf8").trim();
if (mode === "refuse") {
  process.stderr.write("box@192.0.2.11: Permission denied (publickey).\\n");
  process.exit(255);
}
const script = process.argv.at(-1);
const run = spawnSync("/bin/sh", ["-c", script], { stdio: "inherit" });
process.exit(run.status ?? 0);
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');

  const { backend } = setup({ provider, now: () => now, sshBinary });
  const guest = await backend.acquire(box("r1"), null, acquireHooks().hooks, new AbortController().signal);
  const transports = await backend.transports(guest, "linux");

  writeFileSync(modePath, "refuse");
  const dialsBefore = readFileSync(dialsPath, "utf8").split("\n").filter(Boolean).length;
  await assert.rejects(transports.command!.run("echo one"));
  const dialsAfterRefusal = readFileSync(dialsPath, "utf8").split("\n").filter(Boolean).length;
  assert.equal(dialsAfterRefusal, dialsBefore + 1);

  now += 30_000;
  await assert.rejects(transports.command!.run("echo two"), /was refused at .* UTC\. BB Box makes no login to it before .* UTC\./);
  assert.equal(readFileSync(dialsPath, "utf8").split("\n").filter(Boolean).length, dialsAfterRefusal);

  provider.machines.get(guest.ref)!.untilMs = now + 10 * 60_000;
  await backend.maintain(new AbortController().signal, new Set([guest.ref]));
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.extend).length, 1);

  writeFileSync(modePath, "allow");
  now += 20 * 60_000;
  const afterRenew = await transports.command!.run("echo ok");
  assert.equal(afterRenew.exitCode, 0);
  assert.equal(afterRenew.stdout, "ok\n");
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.renew).length, 1);
});

test("with a tailnet, Linux and macOS plugin boxes install Tailscale if missing, join with ephemeral keys, leave at release and sweep stale devices", async () => {
  const ssh = fakeSsh();
  const log = join(ssh.dir, "tailscale.log");
  writeFileSync(log, "");
  const binDir = join(ssh.dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const tool = (name: string, body: string) => writeFileSync(join(binDir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  tool("tailscale", `printf '%s\\n' "tailscale $*" >> ${log}\ncase "$1" in up) f=$(printf '%s' "$2" | sed 's/^--auth-key=file://'); printf 'key %s\\n' "$(cat "$f")" >> ${log};; ip) echo 100.64.0.10;; esac`);
  tool("sudo", `[ "$1" = -n ] && shift\nexec "$@"`);

  const minted: string[] = [];
  const removed: string[] = [];
  const devices = [
    { nodeId: "stale-plg", hostname: "bb-box-plg-inst1-old-box", tags: ["tag:bb-box"], lastSeen: "2020-01-01T00:00:00Z" },
    { nodeId: "other-inst", hostname: "bb-box-plg-inst2-old-box", tags: ["tag:bb-box"], lastSeen: "2020-01-01T00:00:00Z" },
    { nodeId: "ns-box", hostname: "bb-box-ns-inst1-ns-box", tags: ["tag:bb-box"], lastSeen: "2020-01-01T00:00:00Z" },
  ];
  const tailnet = new Tailnet({
    credentials: { clientId: "id", clientSecret: "secret" },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const reply = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
      if (path === "/api/v2/oauth/token") return reply({ access_token: "tok", expires_in: 3600 });
      if (path === "/api/v2/tailnet/-/keys") {
        minted.push(JSON.parse(init.body!).description);
        return reply({ id: `k${minted.length}`, key: `tskey-auth-one-off-${minted.length}`, expires: "2030-01-01T00:10:00Z" });
      }
      if (path === "/api/v2/tailnet/-/devices") return reply({ devices });
      if (path.startsWith("/api/v2/device/")) {
        removed.push(path.split("/").at(-1)!);
        return reply({});
      }
      return { ok: false, status: 404, text: async () => "{}" };
    },
  });

  const provider = new FakePluginProvider();
  const storage = new MemoryStorage();
  const context = { ...testContext(storage, "inst1", { id: "plugin" }), tailnet: () => tailnet };
  const backend = disposed(
    new PluginBackend(
      { pluginId: provider.pluginId, waitLimitSeconds: 600 },
      context,
      {
        rpc: provider.rpc,
        sshBinary: FAKE_SSH_BINARY,
        macHelper: FAKE_MAC_HELPER,
        sleep: async () => {},
        readyTimeoutMs: 20_000,
        linuxTailscaleScript: `printf '%s\\n' "prepare-linux" >> ${log}`,
        macTailscaleScript: `printf '%s\\n' "prepare-macos" >> ${log}`,
      },
    ),
  );

  const linuxGuest = await backend.acquire(box("tl1", "linux"), null, acquireHooks().hooks, new AbortController().signal);
  const macGuest = await backend.acquire(box("tm1", "macos"), null, acquireHooks().hooks, new AbortController().signal);
  assert.equal(minted.length, 2);

  const calls = readFileSync(log, "utf8").trim().split("\n");
  assert.ok(calls.includes("prepare-linux"));
  assert.ok(calls.includes("prepare-macos"));
  assert.ok(calls.includes("key tskey-auth-one-off-1"));
  assert.ok(calls.includes("key tskey-auth-one-off-2"));
  const upLines = calls.filter((line) => line.startsWith("tailscale up "));
  assert.equal(upLines.length, 2);
  for (const line of upLines) {
    const match = /--hostname=([^\s]+)/.exec(line);
    assert.ok(match, line);
    assert.equal(isInstallDevice(match[1]!, "inst1"), true);
  }

  await backend.maintain(new AbortController().signal, new Set([linuxGuest.ref, macGuest.ref]));
  assert.deepEqual(removed, ["stale-plg"]);

  await backend.release(linuxGuest, releaseHooks(), new AbortController().signal);
  await backend.release(macGuest, releaseHooks(), new AbortController().signal);
  const afterRelease = readFileSync(log, "utf8").trim().split("\n");
  assert.equal(afterRelease.filter((line) => line === "tailscale logout").length, 2);
});

test("default Linux and macOS tailnet prepare scripts install Tailscale when missing", () => {
  const amd64 = linuxTailscaleScript("amd64");
  assert.match(amd64, /command -v tailscale/);
  assert.match(amd64, /pkgs\.tailscale\.com\/stable/);
  assert.match(amd64, /amd64/);
  const arm64 = linuxTailscaleScript("arm64");
  assert.match(arm64, /arm64/);
  assert.match(MAC_TAILSCALE, /command -v tailscale/);
  assert.match(MAC_TAILSCALE, /brew install --quiet tailscale/);
  assert.match(MAC_TAILSCALE, /tailscaled/);
});

test("describe refuses sizes missing memoryGiB or cpus, maps presets by memory then cpus, and displays provider size name and specs", async () => {
  assert.throws(
    () =>
      parseDescribe({
        contract: 1,
        label: "Missing mem",
        kinds: [{ kind: "macos", sizes: [{ name: "large", cpus: 8 }] }],
        keyTypes: ["ssh-ed25519"],
        grants: "none",
      }),
    PluginContractError,
  );
  assert.throws(
    () =>
      parseDescribe({
        contract: 1,
        label: "Missing cpus",
        kinds: [{ kind: "macos", sizes: [{ name: "standard", memoryGiB: 12 }] }],
        keyTypes: ["ssh-ed25519"],
        grants: "none",
      }),
    PluginContractError,
  );

  const badProvider = new FakePluginProvider();
  badProvider.describePayload = {
    contract: 1,
    label: "Bad sizes",
    kinds: [{ kind: "macos", sizes: [{ name: "standard", cpus: 4 }] }],
    keyTypes: ["ssh-ed25519"],
    grants: "none",
  };
  const badDoctor = await setup({ provider: badProvider }).backend.doctor();
  assert.equal(badDoctor.ok, false);
  const contractCheck = badDoctor.checks.find((check) => check.id === "plugin.contract");
  assert.equal(contractCheck?.status, "fail");
  assert.match(contractCheck?.detail ?? "", /memoryGiB/);

  const macOffer = {
    kind: "macos" as const,
    sizes: [
      { name: "standard", cpus: 4, memoryGiB: 12 },
      { name: "compute", cpus: 8, memoryGiB: 16 },
      { name: "mem-plus", cpus: 6, memoryGiB: 24 },
      { name: "xl", cpus: 12, memoryGiB: 36 },
    ],
  };
  const macPresets = kindSizes("macos");
  assert.equal(pickPluginSize(macOffer, macPresets.presets.small)?.name, "standard");
  assert.equal(pickPluginSize(macOffer, macPresets.presets.medium)?.name, "compute");
  assert.equal(pickPluginSize(macOffer, macPresets.presets.large)?.name, "xl");
  assert.equal(pickPluginSize(macOffer, macPresets.largest, { largest: true })?.name, "xl");
  assert.equal(pickPluginSize(macOffer, { cores: 64, memoryMiB: 128 * 1024, diskGiB: null })?.name, "xl");

  const provider = new FakePluginProvider({
    describe: {
      kinds: [
        {
          kind: "macos",
          sizes: [
            { name: "standard", cpus: 4, memoryGiB: 12 },
            { name: "large", cpus: 8, memoryGiB: 32 },
          ],
        },
      ],
    },
  });
  const { backend } = setup({ provider });
  await backend.doctor();
  const views = kindViews(
    backend.kinds().map((kind) => ({ kind, backend })),
    {},
  );
  const macView = views.find((view) => view.id === "macos")!;
  assert.deepEqual(macView.offers[0]!.presetSizes, [
    { preset: "small", name: "standard", words: "4 cores, 12 GiB memory" },
    { preset: "medium", name: "large", words: "8 cores, 32 GiB memory" },
    { preset: "large", name: "large", words: "8 cores, 32 GiB memory" },
    { preset: "largest", name: "large", words: "8 cores, 32 GiB memory" },
  ]);

  const guest = await backend.acquire(box("sz1", "macos", macPresets.presets.small), null, acquireHooks().hooks, new AbortController().signal);
  assert.equal(guest.sizeName, "standard");
  assert.deepEqual(guest.size, { cores: 4, memoryMiB: 12 * 1024, diskGiB: null });
  const fakeBox = {
    id: "bx1",
    threadId: "thr_1",
    projectId: null,
    name: "mac-one",
    kind: "macos",
    kindLabel: "macOS",
    backend: "plugin",
    backendLabel: backend.label,
    nature: "virtual" as const,
    role: "box" as const,
    state: "ready" as const,
    createdAt: 1,
    readyAt: 2,
    stoppedAt: null,
    releaseRequestedAt: null,
    resetAt: null,
    error: null,
    capabilities: backend.kinds()[0]!.capabilities,
    requires: [],
    size: macPresets.presets.small,
    guest,
    enrol: { state: "off" as const, hostId: null, error: null },
    timings: {},
    image: null,
    fork: null,
    resize: null,
  };
  assert.match(boxDetail(fakeBox), /Size: standard \(4 cores, 12 GiB memory\)/);
  assert.match(boxLine(fakeBox), /standard \(4 cores, 12 GiB memory\)/);
});

test("acquire formats reason within 200 characters, shortening long project names and falling back to project ID", async () => {
  const short = formatAcquireReason({
    kind: "linux",
    name: "brave-oak",
    threadId: "thr_123",
    projectId: "proj_1",
    projectName: "Payments",
  });
  assert.equal(short, "BB Box linux box brave-oak, thread thr_123, project Payments");

  const noName = formatAcquireReason({
    kind: "macos",
    name: "calm-pine",
    threadId: "thr_456",
    projectId: "proj_fallback",
    projectName: null,
  });
  assert.equal(noName, "BB Box macos box calm-pine, thread thr_456, project proj_fallback");

  const longName = "VeryLongProjectName".repeat(20);
  const shortened = formatAcquireReason({
    kind: "macos-desktop",
    name: "swift-cedar",
    threadId: "thr_789",
    projectId: "proj_long",
    projectName: longName,
  });
  assert.ok(shortened.length <= 200, `length was ${shortened.length}`);
  assert.match(shortened, /^BB Box macos-desktop box swift-cedar, thread thr_789, project VeryLongProjectName.+\.\.\.$/);

  const provider = new FakePluginProvider();
  const { backend } = setup({ provider });
  await backend.acquire(
    { ...box("rsn1"), projectId: "proj_xyz", projectName: "Core Platform" },
    null,
    acquireHooks().hooks,
    new AbortController().signal,
  );
  const req = provider.calls.find((call) => call.method === PLUGIN_RPC_METHODS.acquire)!.input as { reason: string };
  assert.equal(req.reason, "BB Box linux box box-rsn1, thread thr_1, project Core Platform");
});

test("concurrent acquires do not overwrite each other in backend storage", async () => {
  const map = new Map<string, unknown>();
  const slowStorage: BackendStorage = {
    get: async <T>(key: string) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return structuredClone(map.get(key)) as T | undefined;
    },
    set: async (key: string, value: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      map.set(key, structuredClone(value));
    },
    delete: async (key: string) => {
      map.delete(key);
    },
    list: async (prefix?: string) => [...map.keys()].filter((key) => !prefix || key.startsWith(prefix)),
  };
  const provider = new FakePluginProvider();
  const { backend } = setup({ provider, storage: slowStorage });
  const [g1, g2] = await Promise.all([
    backend.acquire(box("c1"), null, acquireHooks().hooks, new AbortController().signal),
    backend.acquire(box("c2"), null, acquireHooks().hooks, new AbortController().signal),
  ]);
  const [t1, t2] = await Promise.all([backend.transports(g1, "linux"), backend.transports(g2, "linux")]);
  assert.equal((await t1.command!.run("echo one")).stdout, "one\n");
  assert.equal((await t2.command!.run("echo two")).stdout, "two\n");
});

test("releasing an expired box does not delete a later occupant that reused its ref", async () => {
  const provider = new FakePluginProvider();
  const { backend } = setup({ provider });
  const guestA = await backend.acquire(box("reuse-a"), null, acquireHooks().hooks, new AbortController().signal);
  provider.machines.delete(guestA.ref);
  assert.equal(await backend.power(guestA), null);

  const reusedRef = guestA.ref;
  const origAcquire = provider.rpc.call;
  provider.overrides.set(PLUGIN_RPC_METHODS.poll, (input) => {
    const ticket = (input as { ticket: string }).ticket;
    const state = provider.tickets.get(ticket)!;
    const machine = {
      ref: reusedRef,
      requestId: state.requestId,
      kind: state.kind,
      size: state.size,
      name: "reused-vm",
      host: "192.0.2.88",
      port: 22,
      user: "box",
      publicKey: state.publicKey,
      untilMs: Date.now() + 60 * 60_000,
      certUntilMs: null,
      certText: null,
      state: "ready" as const,
    };
    provider.machines.set(reusedRef, machine);
    state.ref = reusedRef;
    return {
      state: "ready",
      machine: {
        ref: machine.ref,
        name: machine.name,
        until: new Date(machine.untilMs).toISOString(),
        ssh: { host: machine.host, port: machine.port, user: machine.user, hostKeys: [FAKE_HOST_KEY] },
      },
    };
  });
  void origAcquire;
  const guestB = await backend.acquire(box("reuse-b"), null, acquireHooks().hooks, new AbortController().signal);
  provider.overrides.delete(PLUGIN_RPC_METHODS.poll);
  assert.equal(guestB.ref, reusedRef);
  assert.notEqual(guestA.data?.requestId, guestB.data?.requestId);

  const releasesBefore = provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.release).length;
  await backend.release(guestA, releaseHooks());
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.release).length, releasesBefore);
  assert.ok(provider.machines.has(reusedRef));
  assert.equal(await backend.power(guestB), "running");
  const tB = await backend.transports(guestB, "linux");
  assert.equal((await tB.command!.run("echo alive")).stdout, "alive\n");
});

test("jump host TOFU key persists across backend restart and rebuild", async () => {
  const storage = new MemoryStorage();
  const provider = new FakePluginProvider({
    useHostAuthority: true,
    jump: { host: "bastion.example.com", port: 22, user: "jump", hostKeys: [] },
  });
  const s1 = setup({ provider, storage });
  const guest = await s1.backend.acquire(box("tofu1"), null, acquireHooks().hooks, new AbortController().signal);
  const t1 = await s1.backend.transports(guest, "linux");
  const tofuPath1 = t1.access!.ssh!.jump!.knownHostsPath!;
  const learnedLine = "bastion.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILearnedJumpKey0000000000000000000000000";
  writeFileSync(tofuPath1, `${learnedLine}\n`);
  await s1.backend.dispose();

  const s2 = setup({ provider, storage });
  const t2 = await s2.backend.transports(guest, "linux");
  const tofuPath2 = t2.access!.ssh!.jump!.knownHostsPath!;
  assert.notEqual(tofuPath2, tofuPath1);
  assert.ok(readFileSync(tofuPath2, "utf8").includes(learnedLine));
});

test("renewable 60-minute lease sends no cannot-extend notice and refreshes Lease ends after extend", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now });
  fakeSsh();
  const backendStorage = new MemoryStorage();
  const pluginBackend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(backendStorage, "inst1", { id: "plugin" }), {
      rpc: provider.rpc,
      sshBinary: FAKE_SSH_BINARY,
      now: () => now,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
      scheduleUpkeep: false,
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
  const notices: string[] = [];
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    general: async () => generalConfig(emptyDocument()),
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    tell: async (_threadId, text) => void notices.push(text),
    now: () => now,
    logError: () => {},
  });

  const acquired = await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux", on: "plugin" });
  const ready = (await boxes.settled(acquired))!;
  assert.equal(ready.state, "ready");
  assert.equal(ready.guest?.endsAt, undefined);

  await boxes.sweep();
  assert.deepEqual(notices, []);

  const beforeLeaseFact = ready.guest?.facts?.find((fact) => fact.label === "Lease ends")?.value;
  now += 50 * 60_000;
  await boxes.sweep();
  const refreshed = await boxes.refresh("thr_1", ready.id);
  const afterLeaseFact = refreshed.guest?.facts?.find((fact) => fact.label === "Lease ends")?.value;
  assert.notEqual(afterLeaseFact, beforeLeaseFact);
  assert.deepEqual(notices, []);
});

test("30-minute minimum lease triggers per-box scheduled upkeep extend before expiry", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const scheduled: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const provider = new FakePluginProvider({
    now: () => now,
    describe: { maxMinutes: 30 },
  });
  const { backend } = setup({
    provider,
    now: () => now,
    scheduleUpkeep: true,
    schedule: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      scheduled.push(entry);
      return { clear: () => void (entry.cleared = true) };
    },
  });
  const guest = await backend.acquire(box("short1"), null, acquireHooks().hooks, new AbortController().signal);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const initialUntil = provider.machines.get(guest.ref)!.untilMs;
  const pending = scheduled.filter((entry) => !entry.cleared).at(-1);
  assert.ok(pending, "scheduled upkeep timer was created");
  assert.equal(pending.ms, 15 * 60_000);

  now += pending.ms;
  pending.fn();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.extend).length, 1);
  assert.ok(provider.machines.get(guest.ref)!.untilMs > initialUntil);
});

test("contract enforces empty cancel and release, maxMinutes >= 30, and refuses % in hosts on both hops", () => {
  assert.deepEqual(parseCancel({}), {});
  assert.throws(() => parseCancel({ ok: true }), PluginContractError);
  assert.deepEqual(parseRelease({}), {});
  assert.throws(() => parseRelease({ ref: "vm-1" }), PluginContractError);

  const validDescribe = {
    contract: 1,
    label: "Test",
    kinds: [{ kind: "linux", sizes: [{ name: "small", cpus: 2, memoryGiB: 4 }] }],
    keyTypes: ["ssh-ed25519"],
    grants: "none",
    maxMinutes: 29,
  };
  assert.throws(() => parseDescribe(validDescribe), /from 30 to/);
  assert.equal(parseDescribe({ ...validDescribe, maxMinutes: 30 }).maxMinutes, 30);

  const baseMachine = {
    ref: "vm-z",
    name: "zone",
    until: "2030-01-01T01:00:00Z",
    ssh: { host: "fe80::1%eth0", port: 22, user: "box", hostKeys: [FAKE_HOST_KEY] },
  };
  assert.throws(() => parseMachine(baseMachine), PluginContractError);
  assert.throws(
    () =>
      parseMachine({
        ...baseMachine,
        ssh: {
          host: "192.0.2.5",
          port: 22,
          user: "box",
          hostKeys: [FAKE_HOST_KEY],
          jump: { host: "fe80::2%en0", port: 22, user: "jump", hostKeys: [FAKE_JUMP_HOST_KEY] },
        },
      }),
    PluginContractError,
  );
});

test("certificates expiring within 10 minutes are refused on ready and renew", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, useCertificates: true, certLifeMs: 8 * 60_000 });
  const { backend } = setup({ provider, now: () => now, scheduleUpkeep: false });
  await assert.rejects(
    backend.acquire(box("shortcert"), null, acquireHooks().hooks, new AbortController().signal),
    /at least 10 minutes/,
  );
  assert.equal(provider.machines.size, 0);

  provider.certLifeMs = 30 * 60_000;
  const guest = await backend.acquire(box("goodcert"), null, acquireHooks().hooks, new AbortController().signal);
  const transports = await backend.transports(guest, "linux");
  const originalCertPath = transports.access!.ssh!.certificatePath;
  provider.certLifeMs = 5 * 60_000;
  now += 22 * 60_000;
  await backend.maintain();
  assert.equal((await backend.transports(guest, "linux")).access!.ssh!.certificatePath, originalCertPath);
  now += 9 * 60_000;
  await assert.rejects(transports.command!.run("echo hi"), /at least 10 minutes/);
});

test("waiting note is shown to people only while agents see ahead and waited time", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, waitPolls: 1, waitNote: "maintenance window" });
  const { backend } = setup({
    provider,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  const hooks = acquireHooks();
  await backend.acquire(box("note1"), null, hooks.hooks, new AbortController().signal);
  assert.match(hooks.waits[0]!, /1 ahead/);
  assert.match(hooks.waits[0]!, /waited 0 s/);
  assert.match(hooks.waits[0]!, /maintenance window/);
  assert.match(hooks.agentWaits[0]!, /1 ahead/);
  assert.match(hooks.agentWaits[0]!, /waited 0 s/);
  assert.doesNotMatch(hooks.agentWaits[0]!, /maintenance window/);
});

test("extend refusal and reaching maxMinutes notify guestEnding immediately", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const endings: { boxId: string; threadId: string; endsAt: number }[] = [];
  const provider = new FakePluginProvider({ now: () => now, describe: { maxMinutes: 60 } });
  const { backend } = setup({
    provider,
    now: () => now,
    scheduleUpkeep: false,
    guestEnding: (boxId, threadId, endsAt) => void endings.push({ boxId, threadId, endsAt }),
  });
  const guest = await backend.acquire(box("cap1"), null, acquireHooks().hooks, new AbortController().signal);
  const initialUntil = provider.machines.get(guest.ref)!.untilMs;
  provider.overrides.set(PLUGIN_RPC_METHODS.extend, () => ({ until: new Date(initialUntil).toISOString() }));
  now += 50 * 60_000;
  await backend.maintain();
  assert.equal(endings.length, 1);
  assert.equal(endings[0]!.boxId, "cap1");
  assert.equal(endings[0]!.threadId, "thr_1");
  assert.equal(endings[0]!.endsAt, initialUntil);
  assert.equal((await backend.guestDetails(guest))?.endsAt, initialUntil);
});

test("renewal removes replaced certificate files and switches live transports when keyType changes", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, useCertificates: true, certLifeMs: 30 * 60_000 });
  const { backend } = setup({ provider, now: () => now, scheduleUpkeep: false });
  const guest = await backend.acquire(box("rot1"), null, acquireHooks().hooks, new AbortController().signal);
  const t = await backend.transports(guest, "linux");
  const firstCertPath = t.access!.ssh!.certificatePath!;
  assert.ok(existsSync(firstCertPath));

  provider.describePayload = { ...(provider.describePayload as Record<string, unknown>), keyTypes: ["ssh-rsa"] };
  now += 22 * 60_000;
  await backend.maintain();
  assert.equal(existsSync(firstCertPath), true);
  const renewCall = provider.calls.find((call) => call.method === PLUGIN_RPC_METHODS.renew);
  assert.ok(renewCall && (renewCall.input as { publicKey: string }).publicKey.startsWith("ssh-rsa "));
  assert.equal((await t.command!.run("echo ok")).stdout, "ok\n");
  now += 10 * 60_000;
  await backend.maintain();
  assert.equal(existsSync(firstCertPath), false);
});

test("late acquire ticket past wait-limit-seconds is cancelled", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now });
  const { backend } = setup({ provider, config: { waitLimitSeconds: 1 }, now: () => now });
  provider.overrides.set(PLUGIN_RPC_METHODS.acquire, () => {
    now += 2_000;
    return { ticket: "tkt-late" };
  });
  const error = await backend.acquire(box("lateacq"), null, acquireHooks().hooks, new AbortController().signal).catch((thrown: unknown) => thrown);
  assert.ok(error instanceof BackendError && error.code === "no_capacity");
  const cancels = provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.cancel);
  assert.equal(cancels.length, 1);
  assert.equal((cancels[0]!.input as { ticket: string }).ticket, "tkt-late");
});

test("jump host TOFU is strict after restart and scoped per host and port", async () => {
  const storage = new MemoryStorage();
  const provider = new FakePluginProvider({
    useHostAuthority: true,
    jump: { host: "bastion-a.example.com", port: 2222, user: "jump", hostKeys: [] },
  });
  const s1 = setup({ provider, storage });
  const guest = await s1.backend.acquire(box("tofu-scope-1"), null, acquireHooks().hooks, new AbortController().signal);
  const t1 = await s1.backend.transports(guest, "linux");
  assert.equal(t1.access!.ssh!.jump!.hostKeyChecking, "accept-new");
  const learnedLine = "[bastion-a.example.com]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILearnedJumpKeyScope000000000000000000000";
  writeFileSync(t1.access!.ssh!.jump!.knownHostsPath!, `${learnedLine}\n`);
  await s1.backend.dispose();

  const s2 = setup({ provider, storage });
  const t2 = await s2.backend.transports(guest, "linux");
  assert.equal(t2.access!.ssh!.jump!.hostKeyChecking, "yes");
  assert.ok(readFileSync(t2.access!.ssh!.jump!.knownHostsPath!, "utf8").includes(learnedLine));

  provider.jump = { host: "bastion-b.example.com", port: 22, user: "jump", hostKeys: [] };
  const guestB = await s2.backend.acquire(box("tofu-scope-2"), null, acquireHooks().hooks, new AbortController().signal);
  const tB = await s2.backend.transports(guestB, "linux");
  assert.equal(tB.access!.ssh!.jump!.hostKeyChecking, "accept-new");
});

test("a late ready response arriving past wait-limit-seconds is cancelled, released and refused", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now });
  const { backend } = setup({
    provider,
    config: { waitLimitSeconds: 1 },
    now: () => now,
  });
  provider.overrides.set(PLUGIN_RPC_METHODS.poll, (input) => {
    const ticket = (input as { ticket: string }).ticket;
    const state = provider.tickets.get(ticket)!;
    now += 2_000;
    const machine = {
      ref: "vm-late",
      requestId: state.requestId,
      kind: state.kind,
      size: state.size,
      name: "late-vm",
      host: "192.0.2.77",
      port: 22,
      user: "box",
      publicKey: state.publicKey,
      untilMs: now + 60 * 60_000,
      certUntilMs: null,
      certText: null,
      state: "ready" as const,
    };
    provider.machines.set("vm-late", machine);
    state.ref = "vm-late";
    return {
      state: "ready",
      machine: {
        ref: machine.ref,
        name: machine.name,
        until: new Date(machine.untilMs).toISOString(),
        ssh: { host: machine.host, port: machine.port, user: machine.user, hostKeys: [FAKE_HOST_KEY] },
      },
    };
  });

  const error = await backend.acquire(box("late1"), null, acquireHooks().hooks, new AbortController().signal).catch((thrown: unknown) => thrown);
  assert.ok(error instanceof BackendError && error.code === "no_capacity");
  assert.match(error.message, /wait limit 1 s/);
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.cancel).length, 1);
  assert.equal(provider.machines.has("vm-late"), false);
});

test("seenByAgent strips provider advice from waitingOn in both box_status and startingWords while keeping raw note for people", () => {
  const rawBox = {
    id: "bx_q1",
    threadId: "thr_1",
    projectId: null,
    name: "quiet-ash",
    kind: "linux",
    kindLabel: "Linux",
    backend: "plugin",
    backendLabel: "Fake farm",
    nature: "virtual" as const,
    role: "box" as const,
    state: "acquiring" as const,
    createdAt: 1,
    readyAt: null,
    stoppedAt: null,
    releaseRequestedAt: null,
    resetAt: null,
    error: null,
    waitingOn: "Waiting in Fake farm's queue (2 ahead): Pool full. Try again later.",
    capabilities: { os: "linux" as const, arch: "x86_64" as const, gpu: false, features: [], command: null, displays: [], computerUse: null, enrol: true, device: null },
    requires: [],
    size: { cores: 2, memoryMiB: 4096, diskGiB: null },
    guest: null,
    enrol: { state: "off" as const, hostId: null, error: null },
    timings: {},
    image: null,
    fork: null,
    resize: null,
  };
  assert.match(boxDetail(rawBox), /Now: Waiting in Fake farm's queue \(2 ahead\): Pool full\. Try again later\./);
  const forAgent = seenByAgent(rawBox);
  assert.doesNotMatch(boxDetail(forAgent), /Try again/i);
  assert.match(boxDetail(forAgent), /Now: Waiting in Fake farm's queue \(2 ahead\): Pool full\./);
  assert.doesNotMatch(startingWords(forAgent, false), /Try again/i);
  assert.match(startingWords(forAgent, false), /Waiting in Fake farm's queue \(2 ahead\): Pool full\./);

  const withAgentWaiting = {
    ...rawBox,
    waitingOn: "Waiting in Fake farm's queue (2 ahead, waited 45 s): maintenance until 18:00.",
    agentWaitingOn: "Waiting in Fake farm's queue (2 ahead, waited 45 s).",
  };
  assert.match(boxDetail(withAgentWaiting), /maintenance until 18:00/);
  assert.doesNotMatch(boxDetail(seenByAgent(withAgentWaiting)), /maintenance until 18:00/);
  assert.match(boxDetail(seenByAgent(withAgentWaiting)), /2 ahead, waited 45 s/);
});

test("upkeep backs off at 30 s then 60 s on failure and stops for unlisted or ending machines and unrenewable short certs", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const scheduled: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const provider = new FakePluginProvider({ now: () => now, describe: { maxMinutes: 60 }, useCertificates: true, certLifeMs: 30 * 60_000 });
  const { backend } = setup({
    provider,
    now: () => now,
    scheduleUpkeep: true,
    schedule: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      scheduled.push(entry);
      return { clear: () => void (entry.cleared = true) };
    },
  });
  const guest = await backend.acquire(box("upk1"), null, acquireHooks().hooks, new AbortController().signal);
  const initialUntil = provider.machines.get(guest.ref)!.untilMs;
  const firstTimer = scheduled.at(-1)!;

  now += firstTimer.ms;
  provider.overrides.set(PLUGIN_RPC_METHODS.list, () => {
    throw new Error("temporary outage");
  });
  firstTimer.fn();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(scheduled.at(-1)!.ms, 30_000);

  const retry1 = scheduled.at(-1)!;
  retry1.fn();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(scheduled.at(-1)!.ms, 60_000);

  provider.overrides.delete(PLUGIN_RPC_METHODS.list);
  provider.machines.delete(guest.ref);
  const callsBeforeGone = provider.calls.length;
  const retry2 = scheduled.at(-1)!;
  const scheduledBeforeGone = scheduled.length;
  retry2.fn();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(scheduled.length, scheduledBeforeGone);
  assert.equal(provider.calls.length, callsBeforeGone + 1);

  provider.injectMachine({ ref: "vm-cap", requestId: "req-cap", untilMs: initialUntil });
  const guest2 = await backend.acquire(box("upk2"), null, acquireHooks().hooks, new AbortController().signal);
  const until2 = provider.machines.get(guest2.ref)!.untilMs;
  provider.overrides.set(PLUGIN_RPC_METHODS.extend, () => ({ until: new Date(until2).toISOString() }));
  provider.certLifeMs = 5 * 60_000;
  now = until2 - 8 * 60_000;
  const scheduledBeforeCap = scheduled.length;
  await backend.maintain();
  assert.equal(scheduled.length, scheduledBeforeCap);
  const renewCount = provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.renew).length;
  assert.equal(renewCount, 1);
});

test("checkDocument refuses changing plugin-id while a plugin backend owns boxes", () => {
  const before = {
    ...emptyDocument(),
    backends: [{ id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": "provider-a" } }],
  };
  const after = {
    ...emptyDocument(),
    backends: [{ id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": "provider-b" } }],
  };
  const blocked = checkDocument(after, {}, [pluginDriver], {
    backends: new Map([["plugin", 1]]),
    hosts: new Map(),
    previousBackends: before.backends,
  });
  assert.ok(blocked.some((problem) => problem.path === "backends.plugin" && /provider-a/.test(problem.message) && /provider-b/.test(problem.message)));

  const allowed = checkDocument(after, {}, [pluginDriver], {
    backends: new Map(),
    hosts: new Map(),
    previousBackends: before.backends,
  });
  assert.deepEqual(allowed, []);
});

test("real wait timer cancels a late acquire ticket from an RPC that ignores abort", async () => {
  const provider = new FakePluginProvider();
  const { backend } = setup({ provider, config: { waitLimitSeconds: 1 } });
  let releaseLate!: () => void;
  const lateGate = new Promise<void>((resolve) => void (releaseLate = resolve));
  provider.overrides.set(PLUGIN_RPC_METHODS.acquire, async () => {
    await lateGate;
    return { ticket: "tkt-ignored-abort" };
  });

  const started = Date.now();
  const error = await backend.acquire(box("realtimer1"), null, acquireHooks().hooks, new AbortController().signal).catch((thrown: unknown) => thrown);
  assert.ok(error instanceof BackendError && error.code === "no_capacity");
  assert.ok(Date.now() - started < 1_800);

  releaseLate();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const cancels = provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.cancel);
  assert.ok(cancels.some((call) => (call.input as { ticket: string }).ticket === "tkt-ignored-abort"));
});

test("a certificate valid for exactly 10 minutes when sent passes despite delivery delay", async () => {
  let now = Date.parse("2030-01-01T12:00:00.000Z");
  const provider = new FakePluginProvider({ now: () => now, useCertificates: true, certLifeMs: 10 * 60_000 });
  const { backend } = setup({ provider, now: () => now, scheduleUpkeep: false });
  const origCall = provider.rpc.call;
  const delayedRpc = {
    ...provider.rpc,
    call: async (pluginId: string, method: string, input: unknown, signal?: AbortSignal) => {
      const answer = await origCall(pluginId, method, input, signal);
      if (method === PLUGIN_RPC_METHODS.poll || method === PLUGIN_RPC_METHODS.renew) now += 100;
      return answer;
    },
  };
  const delayedBackend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin" }), {
      rpc: delayedRpc,
      sshBinary: FAKE_SSH_BINARY,
      now: () => now,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
      scheduleUpkeep: false,
    }),
  );
  const guest = await delayedBackend.acquire(box("boundary1"), null, acquireHooks().hooks, new AbortController().signal);
  assert.ok(guest.ref);
  const transports = await delayedBackend.transports(guest, "linux");
  now += 6 * 60_000;
  const ok = await transports.command!.run("echo boundary-ok");
  assert.equal(ok.stdout, "boundary-ok\n");
  assert.ok(provider.calls.some((call) => call.method === PLUGIN_RPC_METHODS.renew));
  void backend;
});

test("box_acquire with size largest selects an advertised provider size beyond the kind custom limit", async () => {
  const provider = new FakePluginProvider({
    describe: {
      kinds: [
        {
          kind: "linux",
          sizes: [
            { name: "standard", cpus: 16, memoryGiB: 32 },
            { name: "xl", cpus: 32, memoryGiB: 64 },
          ],
        },
      ],
    },
  });
  fakeSsh();
  const pluginBackend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin" }), {
      rpc: provider.rpc,
      sshBinary: FAKE_SSH_BINARY,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
      scheduleUpkeep: false,
    }),
  );
  await pluginBackend.doctor();
  const backends = new Backends({
    storage: new MemoryStorage(),
    installId: "inst1",
    logError: () => {},
    drivers: [{ ...pluginDriver, create: () => pluginBackend }],
  });
  await backends.configure(
    { ...emptyDocument(), backends: [{ id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": provider.pluginId } }] },
    {},
  );
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    general: async () => generalConfig(emptyDocument()),
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  const acquired = await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux", on: "plugin", size: { preset: "largest" } });
  const ready = (await boxes.settled(acquired))!;
  assert.equal(ready.state, "ready");
  assert.equal(ready.guest?.sizeName, "xl");
  assert.equal(ready.guest?.size?.cores, 32);
  assert.equal(ready.guest?.size?.memoryMiB, 64 * 1024);
});

test("provider acquire and poll refusals give agents factual wording without provider instructions", async () => {
  const { provider, backend } = setup();
  provider.nextAcquireRefusal = "Quota exhausted. Contact your administrator.";
  const acquireError = await backend.acquire(box("ref1"), null, acquireHooks().hooks, new AbortController().signal).catch((thrown: unknown) => thrown);
  assert.ok(acquireError instanceof BackendError && acquireError.code === "no_capacity");
  assert.match(acquireError.message, /Contact your administrator\./);
  assert.equal(acquireError.agentMessage, "Fake farm refused the request.");

  provider.nextPollRefusal = "No nodes available. Email support.";
  const pollError = await backend.acquire(box("ref2"), null, acquireHooks().hooks, new AbortController().signal).catch((thrown: unknown) => thrown);
  assert.ok(pollError instanceof BackendError && pollError.code === "no_capacity");
  assert.match(pollError.message, /Email support\./);
  assert.equal(pollError.agentMessage, "Fake farm refused the request.");
});

test("disabled provider plugin keeps held box readable, reports factual capacity refusal and withholds kinds", async () => {
  const provider = new FakePluginProvider();
  fakeSsh();
  const pluginBackend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin" }), {
      rpc: {
        ...provider.rpc,
        call: async (pluginId, method, input, signal) => {
          if (!provider.installed?.enabled) {
            throw Object.assign(new Error(`HTTP 503: plugin "${pluginId}" is not running (status: disabled)`), { code: "plugin_not_running" });
          }
          return provider.rpc.call(pluginId, method, input, signal);
        },
      },
      sshBinary: FAKE_SSH_BINARY,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
      scheduleUpkeep: false,
    }),
  );
  await pluginBackend.doctor();
  const backends = new Backends({
    storage: new MemoryStorage(),
    installId: "inst1",
    logError: () => {},
    drivers: [{ ...pluginDriver, create: () => pluginBackend }],
  });
  await backends.configure(
    { ...emptyDocument(), backends: [{ id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": provider.pluginId } }] },
    {},
  );
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    general: async () => generalConfig(emptyDocument()),
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  const acquired = await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux", on: "plugin" });
  const ready = (await boxes.settled(acquired))!;
  assert.equal(ready.state, "ready");

  provider.installed = { ...provider.installed!, enabled: false, status: "disabled" };
  const cap = await pluginBackend.capacity("linux", { cores: 2, memoryMiB: 4096, diskGiB: null }, []);
  assert.equal(cap.ok, false);
  assert.equal(cap.message, `Provider plugin ${provider.pluginId} is disabled.`);
  assert.equal(cap.agentMessage, `Provider plugin ${provider.pluginId} is disabled.`);
  assert.equal(pluginBackend.kinds().length, 0);
  assert.deepEqual(await pluginBackend.withheldKinds("linux"), [
    { kind: "linux", why: `${provider.pluginId} is disabled.`, passing: true },
  ]);
  assert.equal(pluginBackend.unavailableReason(), `Provider plugin ${provider.pluginId} is disabled.`);

  const refreshed = await boxes.refresh("thr_1", ready.id);
  assert.equal(refreshed.state, "ready");
  assert.equal(refreshed.id, ready.id);

  provider.installed = { ...provider.installed!, enabled: true, status: "running" };
  assert.ok((await pluginBackend.capacity("linux", { cores: 2, memoryMiB: 4096, diskGiB: null }, [])).ok);
  assert.ok(pluginBackend.kinds().length > 0);
});

test("reserved backend without presetSizes falls back to shared plugin offering largest", async () => {
  const provider = new FakePluginProvider({
    describe: {
      kinds: [
        {
          kind: "linux",
          sizes: [
            { name: "standard", cpus: 16, memoryGiB: 32 },
            { name: "xl", cpus: 32, memoryGiB: 64 },
          ],
        },
      ],
    },
  });
  fakeSsh();
  const pluginBackend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin" }), {
      rpc: provider.rpc,
      sshBinary: FAKE_SSH_BINARY,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
      scheduleUpkeep: false,
    }),
  );
  await pluginBackend.doctor();
  const reservedBackend = {
    id: "reserved",
    label: "Reserved Docker",
    nature: "local" as const,
    kinds: () => pluginBackend.kinds().map((kind) => ({ ...kind, label: "Linux" })),
    capacity: async () => ({ ok: true, message: null, warm: null, hosts: [] }),
    acquire: async () => {
      throw new Error("should not acquire on reserved backend without largest");
    },
    release: async () => {},
    power: async () => "running" as const,
    transports: async () => ({ command: null, access: null }),
    list: async () => [],
    held: async () => [],
    doctor: async () => [],
    dispose: async () => {},
  };
  const backends = new Backends({
    storage: new MemoryStorage(),
    installId: "inst1",
    logError: () => {},
    drivers: [
      { ...pluginDriver, create: () => pluginBackend },
      {
        ...pluginDriver,
        type: "reserved",
        label: "Reserved",
        parse: () => ({ ok: true as const, config: {} }),
        several: undefined,
        keepsIdentityWhileInUse: undefined,
        create: () => reservedBackend as unknown as PluginBackend,
      },
    ],
  });
  await backends.configure(
    {
      ...emptyDocument(),
      backends: [
        { id: "reserved", type: "reserved", enabled: true, projects: ["proj_1"], fields: {} },
        { id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": provider.pluginId } },
      ],
    },
    {},
  );
  assert.ok(backends.get("reserved"), "reserved backend must be active");
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    general: async () => generalConfig(emptyDocument()),
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  const acquired = await boxes.acquire({ threadId: "thr_1", projectId: "proj_1", kind: "linux", size: { preset: "largest" } });
  const ready = (await boxes.settled(acquired))!;
  assert.equal(ready.state, "ready");
  assert.equal(ready.backend, "plugin");
  assert.equal(ready.guest?.sizeName, "xl");
  assert.equal(ready.guest?.size?.cores, 32);
  assert.equal(ready.guest?.size?.memoryMiB, 64 * 1024);
});

test("a lost extend response reconciles listed until without polling every second", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const scheduled: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const provider = new FakePluginProvider({ now: () => now, describe: { maxMinutes: 180 }, useCertificates: false });
  const { backend } = setup({
    provider,
    now: () => now,
    scheduleUpkeep: true,
    schedule: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      scheduled.push(entry);
      return { clear: () => void (entry.cleared = true) };
    },
  });
  const guest = await backend.acquire(box("lostext1"), null, acquireHooks().hooks, new AbortController().signal);
  const initialUntil = provider.machines.get(guest.ref)!.untilMs;
  const extendedUntil = Date.parse("2030-01-01T01:45:00Z");
  assert.equal(initialUntil, Date.parse("2030-01-01T01:00:00Z"));

  const firstTimer = scheduled.at(-1)!;
  assert.equal(firstTimer.ms, 45 * 60_000);
  now = Date.parse("2030-01-01T00:45:00Z");
  provider.overrides.set(PLUGIN_RPC_METHODS.extend, () => {
    provider.machines.get(guest.ref)!.untilMs = extendedUntil;
    throw new Error("extend reply lost");
  });
  firstTimer.fn();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(scheduled.at(-1)!.ms, 30_000);

  now += 30_000;
  provider.overrides.delete(PLUGIN_RPC_METHODS.extend);
  const retry = scheduled.at(-1)!;
  retry.fn();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(scheduled.at(-1)!.ms, 44 * 60_000 + 30_000);
  const details = await backend.guestDetails(guest);
  assert.ok(details?.facts?.some((fact) => fact.label === "Lease ends" && fact.value === "01:45 UTC"));
});

test("certificate running to until is accepted under 10 minutes and skips renewal until extend moves until", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, describe: { maxMinutes: 180 }, useCertificates: true, certLifeMs: 8 * 60_000 });
  const { backend } = setup({ provider, now: () => now, scheduleUpkeep: false });

  provider.overrides.set(PLUGIN_RPC_METHODS.poll, (input) => {
    const ticket = (input as { ticket: string }).ticket;
    const ref = `vm-short-${ticket}`;
    const untilIso = new Date(now + 8 * 60_000).toISOString();
    const certIso = new Date(now + 5 * 60_000).toISOString();
    return {
      state: "ready",
      machine: {
        ref,
        name: "short-vm",
        until: untilIso,
        ssh: {
          host: "192.0.2.50",
          port: 22,
          user: "box",
          hostKeys: [FAKE_HOST_KEY],
          certificate: { text: fakeCertLine(1), until: certIso },
        },
      },
    };
  });
  await assert.rejects(
    backend.acquire(box("shortnoend"), null, acquireHooks().hooks, new AbortController().signal),
    /at least 10 minutes \(9 minutes on arrival\) or until machine\.until/,
  );

  provider.overrides.set(PLUGIN_RPC_METHODS.poll, () => {
    const ref = "vm-to-until";
    const untilMs = now + 8 * 60_000;
    const untilIso = new Date(untilMs).toISOString();
    const reqId = (provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.acquire).at(-1)!.input as { requestId: string }).requestId;
    const injected = provider.injectMachine({ ref, requestId: reqId, untilMs });
    return {
      state: "ready",
      machine: {
        ref,
        name: injected.name,
        until: untilIso,
        ssh: {
          host: injected.host,
          port: injected.port,
          user: injected.user,
          hostKeys: [FAKE_HOST_KEY],
          certificate: { text: fakeCertLine(2), until: untilIso },
        },
      },
    };
  });
  const guest = await backend.acquire(box("tountil1"), null, acquireHooks().hooks, new AbortController().signal);
  const record = provider.machines.get(guest.ref)!;
  provider.overrides.delete(PLUGIN_RPC_METHODS.poll);
  provider.certLifeMs = 30 * 60_000;

  const transports = await backend.transports(guest, "linux");
  now += 4 * 60_000;
  for (let i = 0; i < 4; i++) {
    await transports.command!.run("echo ok");
  }
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.renew).length, 0);

  const extendedMs = now + 60 * 60_000;
  provider.overrides.set(PLUGIN_RPC_METHODS.extend, () => {
    record.untilMs = extendedMs;
    return { until: new Date(extendedMs).toISOString() };
  });
  await backend.maintain();
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.renew).length, 1);
});

test("commands do not retry renew on a certificate upkeep marked unrenewable", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, describe: { maxMinutes: 60 }, useCertificates: true, certLifeMs: 59 * 60_000 });
  const { backend } = setup({ provider, now: () => now, scheduleUpkeep: false });
  const guest = await backend.acquire(box("unren1"), null, acquireHooks().hooks, new AbortController().signal);
  const machine = provider.machines.get(guest.ref)!;
  const hardEnd = machine.untilMs;
  provider.overrides.set(PLUGIN_RPC_METHODS.extend, () => ({ until: new Date(hardEnd).toISOString() }));
  provider.overrides.set(PLUGIN_RPC_METHODS.renew, () => {
    const shortIso = new Date(hardEnd - 60_000).toISOString();
    return {
      machine: {
        ref: guest.ref,
        name: machine.name,
        until: new Date(hardEnd).toISOString(),
        ssh: {
          host: machine.host,
          port: machine.port,
          user: machine.user,
          hostKeys: [FAKE_HOST_KEY],
          certificate: { text: fakeCertLine(99), until: shortIso },
        },
      },
    };
  });
  const transports = await backend.transports(guest, "linux");
  now = hardEnd - 5 * 60_000;
  await backend.maintain();
  const renewsAfterMaintain = provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.renew).length;
  assert.equal(renewsAfterMaintain, 1);
  for (let i = 0; i < 4; i++) {
    const result = await transports.command!.run("echo ok");
    assert.equal(result.stdout, "ok\n");
  }
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.renew).length, renewsAfterMaintain);
});

test("renew refuses a machine answer whose ref does not match", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, useCertificates: true, certLifeMs: 30 * 60_000 });
  const { backend } = setup({ provider, now: () => now, scheduleUpkeep: false });
  const guest = await backend.acquire(box("badref1"), null, acquireHooks().hooks, new AbortController().signal);
  const machine = provider.machines.get(guest.ref)!;
  const certIso = new Date(now + 45 * 60_000).toISOString();
  provider.overrides.set(PLUGIN_RPC_METHODS.renew, () => ({
    machine: {
      ref: "vm-somebody-else",
      name: "other-vm",
      until: new Date(machine.untilMs).toISOString(),
      ssh: {
        host: machine.host,
        port: machine.port,
        user: machine.user,
        hostKeys: [FAKE_HOST_KEY],
        certificate: { text: fakeCertLine(99), until: certIso },
      },
    },
  }));
  const transports = await backend.transports(guest, "linux");
  now += 31 * 60_000;
  await assert.rejects(transports.command!.run("echo hi"), /renew\.machine\.ref/);
});

test("failed capacity list check gives agents factual wording without provider instructions", async () => {
  const provider = new FakePluginProvider();
  fakeSsh();
  const pluginBackend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin" }), {
      rpc: provider.rpc,
      sshBinary: FAKE_SSH_BINARY,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
      scheduleUpkeep: false,
    }),
  );
  await pluginBackend.doctor();
  provider.overrides.set(PLUGIN_RPC_METHODS.list, () => {
    throw new Error("Quota exhausted. Contact your administrator.");
  });
  const cap = await pluginBackend.capacity("linux", { cores: 2, memoryMiB: 4096, diskGiB: null }, []);
  assert.equal(cap.ok, false);
  assert.match(cap.message ?? "", /Contact your administrator\./);
  assert.equal(cap.agentMessage, "Fake farm did not answer list.");

  const backends = new Backends({
    storage: new MemoryStorage(),
    installId: "inst1",
    logError: () => {},
    drivers: [{ ...pluginDriver, create: () => pluginBackend }],
  });
  await backends.configure(
    { ...emptyDocument(), backends: [{ id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": provider.pluginId } }] },
    {},
  );
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    general: async () => generalConfig(emptyDocument()),
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  const error = await boxes
    .acquire({ threadId: "thr_1", projectId: null, kind: "linux", on: "plugin", who: { is: "agent", threadId: "thr_1" } })
    .catch((thrown: unknown) => thrown);
  assert.ok(error instanceof Error);
  assert.match(error.message, /Fake farm did not answer list\./);
  assert.doesNotMatch(error.message, /Contact your administrator\./);
});

test("macCuaScript boots out a loaded LaunchAgent and removes stale socket before replacing CuaDriver.app", () => {
  for (const writeTcc of [true, false]) {
    const script = macCuaScript({ writeTcc });
    const printAt = script.indexOf('launchctl print "gui/$uid/com.trycua.cua-driver"');
    const bootoutAt = script.indexOf('launchctl bootout "gui/$uid/com.trycua.cua-driver"');
    const rmSocketAt = script.indexOf('rm -f "$HOME/Library/Caches/cua-driver/cua-driver.sock"');
    const rmAppAt = script.indexOf("rm -rf /Applications/CuaDriver.app");
    const bootstrapAt = script.indexOf('launchctl bootstrap "gui/$uid" "$agent"');
    assert.ok(printAt >= 0 && bootoutAt > printAt && rmSocketAt > bootoutAt && rmAppAt > rmSocketAt && bootstrapAt > rmAppAt);
  }
});

test("waitForSsh names refused jump host, keeps 60 s back-off without extra dials, and has no double full stop", async () => {
  let now = Date.parse("2030-01-01T12:00:00Z");
  const dir = tempDir("ssh-wait-refusal");
  const logFile = join(dir, "calls.log");
  const binary = join(dir, "ssh");
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(logFile)}, "dial\\n");
process.exit(255);
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  const provider = new FakePluginProvider({
    now: () => now,
    jump: { host: "jump.example.com", port: 22, user: "jump", hostKeys: [FAKE_JUMP_HOST_KEY] },
  });
  const backend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin" }), {
      rpc: provider.rpc,
      sshBinary: binary,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      readyTimeoutMs: 5_000,
      scheduleUpkeep: false,
    }),
  );
  const error = await backend.acquire(box("waitref1"), null, acquireHooks().hooks, new AbortController().signal).catch((thrown: unknown) => thrown);
  assert.ok(error instanceof Error);
  assert.match(
    error.message,
    /did not answer SSH in time: Login to jump\.example\.com was refused at 2030-01-01 12:00:00 UTC\. BB Box makes no login to it before 2030-01-01 12:01:00 UTC\.$/,
  );
  assert.doesNotMatch(error.message, /\.\./);
  assert.doesNotMatch(error.message, /did not answer on SSH/);
  assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 1);
});

test("noKindsWords shows disabled provider plugin fact instead of kinds-off advice", async () => {
  const provider = new FakePluginProvider();
  const pluginBackend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin" }), {
      rpc: {
        ...provider.rpc,
        call: async (pluginId, method, input, signal) => {
          if (!provider.installed?.enabled) {
            throw Object.assign(new Error(`HTTP 503: plugin "${pluginId}" is not running (status: disabled)`), { code: "plugin_not_running" });
          }
          return provider.rpc.call(pluginId, method, input, signal);
        },
      },
      sshBinary: FAKE_SSH_BINARY,
      sleep: async () => {},
      scheduleUpkeep: false,
    }),
  );
  await pluginBackend.doctor();
  const backends = new Backends({
    storage: new MemoryStorage(),
    installId: "inst1",
    logError: () => {},
    drivers: [{ ...pluginDriver, create: () => pluginBackend }],
  });
  await backends.configure(
    { ...emptyDocument(), backends: [{ id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": provider.pluginId } }] },
    {},
  );
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    general: async () => generalConfig(emptyDocument()),
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  provider.installed = { ...provider.installed!, enabled: false, status: "disabled" };
  await pluginBackend.capacity("linux", { cores: 2, memoryMiB: 4096, diskGiB: null }, []);
  const words = boxes.noKindsWords(await boxes.audienceNow("thr_1", null), "kinds");
  assert.equal(words, `Provider plugin ${provider.pluginId} is disabled.`);
});

test("refused extend tells the thread the provider refused to extend it without maxMinutes wording or provider reason", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const ending: { boxId: string; threadId: string; endsAt: number; why?: "limit" | "refused" }[] = [];
  const provider = new FakePluginProvider({ now: () => now, describe: { maxMinutes: 180 }, useCertificates: false });
  const { backend } = setup({
    provider,
    now: () => now,
    scheduleUpkeep: false,
    guestEnding: (boxId, threadId, endsAt, why) => ending.push({ boxId, threadId, endsAt, ...(why ? { why } : {}) }),
  });
  const guest = await backend.acquire(box("refext1"), null, acquireHooks().hooks, new AbortController().signal);
  provider.nextExtendRefusal = "Quota cap hit. Contact billing.";
  now += 50 * 60_000;
  await backend.maintain();
  assert.equal(ending.length, 1);
  assert.equal(ending[0]!.why, "refused");
  const words = endingWords({ name: "box-refext1", kindLabel: "Linux", backendLabel: "Fake farm" }, ending[0]!.endsAt, now, ending[0]!.why);
  assert.match(words, /Fake farm refused to extend it\./);
  assert.doesNotMatch(words, /does not let a machine live longer/);
  assert.doesNotMatch(words, /Contact billing/);
});

test("box past unextendable end shows Lease ended and refuses commands without logging in", async () => {
  let now = Date.parse("2030-01-01T18:13:00Z");
  const provider = new FakePluginProvider({ now: () => now, describe: { maxMinutes: 60 }, useCertificates: false });
  const { backend, ssh } = setup({ provider, now: () => now, scheduleUpkeep: false });
  const guest = await backend.acquire(box("ended1"), null, acquireHooks().hooks, new AbortController().signal);
  const endsAt = provider.machines.get(guest.ref)!.untilMs;
  provider.nextExtendRefusal = "no more extensions";
  now = endsAt - 10 * 60_000;
  await backend.maintain();

  now = endsAt + 2 * 60_000;
  const details = await backend.guestDetails(guest);
  assert.ok(details?.facts?.some((fact) => fact.label === "Lease ended" && fact.value === "19:13 UTC"));

  const callsBefore = ssh.log().length;
  const transports = await backend.transports(guest, "linux");
  await assert.rejects(transports.command!.run("echo hi"), /The lease for box-ended1 ended at 19:13 UTC\./);
  assert.equal(ssh.log().length, callsBefore);
});

test("certificate valid for 10 minutes with 60-second skew allowance passes on arrival and 8 minutes fails", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, useCertificates: true, certLifeMs: 9 * 60_000 + 30_000 });
  const { backend } = setup({ provider, now: () => now, scheduleUpkeep: false });
  const guest = await backend.acquire(box("skewok1"), null, acquireHooks().hooks, new AbortController().signal);
  assert.ok(guest.ref);

  provider.certLifeMs = 8 * 60_000 + 50_000;
  await assert.rejects(
    backend.acquire(box("skewfail1"), null, acquireHooks().hooks, new AbortController().signal),
    /9 minutes on arrival/,
  );
});

test("box past unextendable lease refreshes to gone with ended lease reason and does not flip back on sweep", async () => {
  let now = Date.parse("2030-01-01T18:13:00Z");
  const provider = new FakePluginProvider({ now: () => now, describe: { maxMinutes: 60 }, useCertificates: false });
  fakeSsh();
  const pluginBackend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin" }), {
      rpc: provider.rpc,
      sshBinary: FAKE_SSH_BINARY,
      now: () => now,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
      scheduleUpkeep: false,
    }),
  );
  await pluginBackend.doctor();
  const backends = new Backends({
    storage: new MemoryStorage(),
    installId: "inst1",
    logError: () => {},
    drivers: [{ ...pluginDriver, create: () => pluginBackend }],
  });
  await backends.configure(
    { ...emptyDocument(), backends: [{ id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": provider.pluginId } }] },
    {},
  );
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    general: async () => generalConfig(emptyDocument()),
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
    now: () => now,
  });
  const acquired = await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux", on: "plugin" });
  const ready = (await boxes.settled(acquired))!;
  assert.equal(ready.state, "ready");
  const endsAt = provider.machines.get(ready.guest!.ref)!.untilMs;
  provider.nextExtendRefusal = "no more extensions";
  now = endsAt - 10 * 60_000;
  await pluginBackend.maintain();

  now = endsAt + 2 * 60_000;
  assert.equal(await pluginBackend.power(ready.guest!), null);
  const refreshed = await boxes.refresh("thr_1", ready.id);
  assert.equal(refreshed.state, "gone");
  assert.match(refreshed.error ?? "", new RegExp(`The lease for ${ready.name} ended at 19:13 UTC\\.`));
  assert.ok(refreshed.guest?.facts?.some((fact) => fact.label === "Lease ended" && fact.value === "19:13 UTC"));
  const detail = boxDetail(seenByAgent(refreshed));
  assert.match(detail, /^State: gone\. The lease for /m);
  assert.match(detail, /^Lease ended: 19:13 UTC$/m);

  await boxes.sweep();
  const afterSweep = (await boxes.find(ready.id))!;
  assert.equal(afterSweep.state, "gone");
});

test("disabling provider plugin updates withheldKinds immediately without doubled wording", async () => {
  const provider = new FakePluginProvider();
  const pluginBackend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin" }), {
      rpc: provider.rpc,
      sshBinary: FAKE_SSH_BINARY,
      sleep: async () => {},
      scheduleUpkeep: false,
    }),
  );
  await pluginBackend.doctor();
  const backends = new Backends({
    storage: new MemoryStorage(),
    installId: "inst1",
    logError: () => {},
    drivers: [{ ...pluginDriver, create: () => pluginBackend }],
  });
  await backends.configure(
    { ...emptyDocument(), backends: [{ id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": provider.pluginId } }] },
    {},
  );
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    general: async () => generalConfig(emptyDocument()),
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  assert.ok(boxes.kinds().some((kind) => kind.id === "linux"));

  provider.installed = { ...provider.installed!, enabled: false, status: "disabled" };
  const withheld = await boxes.withheldKinds();
  assert.equal(boxes.kinds().length, 0);
  const linux = withheld.find((entry) => entry.kind === "linux");
  assert.ok(linux);
  assert.equal(linux.words, `Provider plugin offers them, but not now: ${provider.pluginId} is disabled.`);
  assert.doesNotMatch(linux.words, /^Not now:/);

  provider.installed = { ...provider.installed!, enabled: true, status: "running" };
  assert.deepEqual(await boxes.withheldKinds(), []);
  assert.ok(boxes.kinds().some((kind) => kind.id === "linux"));
});

test("cold start with empty cache triggers background describe and populates kinds", async () => {
  const provider = new FakePluginProvider();
  const storage = new MemoryStorage();
  let kindsChanged = 0;
  const backend = disposed(
    new PluginBackend(
      { pluginId: provider.pluginId, waitLimitSeconds: 60 },
      { ...testContext(storage, "inst1", { id: "plugin" }), kindsChanged: () => void kindsChanged++ },
      { rpc: provider.rpc, sshBinary: FAKE_SSH_BINARY, sleep: async () => {}, scheduleUpkeep: false },
    ),
  );
  for (let i = 0; i < 50 && backend.kinds().length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(backend.kinds().some((kind) => kind.id === "linux"));
  assert.ok(kindsChanged >= 1);
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.describe).length, 1);

  const callsBeforeWarm = provider.calls.length;
  const warm = disposed(
    new PluginBackend(
      { pluginId: provider.pluginId, waitLimitSeconds: 60 },
      testContext(storage, "inst1", { id: "plugin" }),
      { rpc: provider.rpc, sshBinary: FAKE_SSH_BINARY, sleep: async () => {}, scheduleUpkeep: false },
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(warm.kinds().some((kind) => kind.id === "linux"));
  assert.equal(provider.calls.length, callsBeforeWarm);
});

test("placement carries largest preset to fallback backend and resolves its own larger size", async () => {
  const providerA = new FakePluginProvider({
    pluginId: "provider-a",
    describe: {
      label: "Farm A",
      kinds: [{ kind: "linux", sizes: [{ name: "small-max", cpus: 4, memoryGiB: 8 }] }],
    },
  });
  const providerB = new FakePluginProvider({
    pluginId: "provider-b",
    describe: {
      label: "Farm B",
      kinds: [
        {
          kind: "linux",
          sizes: [
            { name: "small", cpus: 4, memoryGiB: 8 },
            { name: "xl", cpus: 16, memoryGiB: 32 },
          ],
        },
      ],
    },
  });
  fakeSsh();
  const backendA = disposed(
    new PluginBackend({ pluginId: providerA.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin:a" }), {
      rpc: providerA.rpc,
      sshBinary: FAKE_SSH_BINARY,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
      scheduleUpkeep: false,
    }),
  );
  const backendB = disposed(
    new PluginBackend({ pluginId: providerB.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin:b" }), {
      rpc: providerB.rpc,
      sshBinary: FAKE_SSH_BINARY,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
      scheduleUpkeep: false,
    }),
  );
  await backendA.doctor();
  await backendB.doctor();
  providerA.overrides.set(PLUGIN_RPC_METHODS.list, () => {
    throw new Error("temporary outage");
  });

  const backends = new Backends({
    storage: new MemoryStorage(),
    installId: "inst1",
    logError: () => {},
    drivers: [
      {
        ...pluginDriver,
        create: (config) => (config.pluginId === "provider-a" ? backendA : backendB),
      },
    ],
  });
  await backends.configure(
    {
      ...emptyDocument(),
      backends: [
        { id: "plugin:a", type: "plugin", enabled: true, fields: { "plugin-id": "provider-a" } },
        { id: "plugin:b", type: "plugin", enabled: true, fields: { "plugin-id": "provider-b" } },
      ],
    },
    {},
  );
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    general: async () => generalConfig(emptyDocument()),
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });

  const acquired = await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux", size: { preset: "largest" } });
  const ready = (await boxes.settled(acquired))!;
  assert.equal(ready.state, "ready");
  assert.equal(ready.backend, "plugin:b");
  assert.equal(ready.guest?.sizeName, "xl");
  assert.equal(ready.guest?.size?.cores, 16);
  assert.equal(ready.guest?.size?.memoryMiB, 32 * 1024);
});

test("on-demand key rotation selects the rotated SSH identity for the triggering command and desktop open", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, useCertificates: true, certLifeMs: 30 * 60_000 });
  const { backend, ssh } = setup({ provider, now: () => now, scheduleUpkeep: false });
  const guest = await backend.acquire(box("ondemand1", "macos-desktop"), null, acquireHooks().hooks, new AbortController().signal);
  const transports = await backend.transports(guest, "macos-desktop");

  provider.describePayload = { ...(provider.describePayload as Record<string, unknown>), keyTypes: ["ssh-rsa"] };
  await backend.doctor();
  now += 22 * 60_000;
  const before = ssh.log().length;
  const runResult = await transports.command!.run("echo rotated");
  assert.equal(runResult.stdout, "rotated\n");
  const used = ssh.log().slice(before);
  assert.ok(used.length >= 1);
  assert.ok(used.every((entry) => entry.args.some((arg) => arg.includes("id-ssh-rsa"))));
  assert.equal(used.some((entry) => entry.args.some((arg) => arg.includes("id-ssh-ed25519"))), false);

  provider.describePayload = { ...(provider.describePayload as Record<string, unknown>), keyTypes: ["ssh-ed25519"] };
  await backend.doctor();
  now += 22 * 60_000;
  const opened = await transports.displays[0]!.open();
  assert.equal(opened.route.type, "command");
  assert.ok(opened.route.argv.some((arg) => arg.includes("id-ssh-ed25519")));
  assert.equal(opened.route.argv.some((arg) => arg.includes("id-ssh-rsa")), false);
});

test("provider label and machine name advice is stripped for agents while preserved for people", async () => {
  const provider = new FakePluginProvider({
    describe: { label: "Cloud farm. Try again later." },
  });
  const { backend } = setup({ provider, scheduleUpkeep: false });
  await backend.doctor();
  const kind = backend.kinds().find((entry) => entry.id === "linux")!;
  assert.doesNotMatch(kind.description, /Try again/i);
  assert.match(kind.description, /Cloud farm/);

  const guest = await backend.acquire(box("adv1"), null, acquireHooks().hooks, new AbortController().signal);
  const rawBox = {
    id: "bx_adv1",
    threadId: "thr_1",
    projectId: null,
    name: "adv1",
    kind: "linux",
    kindLabel: "Linux",
    requires: [],
    capabilities: kind.capabilities,
    backend: "plugin",
    backendLabel: backend.label,
    nature: "virtual" as const,
    role: "box" as const,
    guest: {
      ...guest,
      facts: [{ label: "Provider machine", value: "vm-1. Ask the user for help." }],
    },
    state: "ready" as const,
    error: null,
    createdAt: Date.now(),
    readyAt: Date.now(),
    releaseRequestedAt: null,
    resetAt: null,
    timings: {},
    enrol: { state: "off" as const, hostId: null, error: null },
  };
  const agentView = boxDetail(seenByAgent(rawBox));
  assert.doesNotMatch(agentView, /Try again/i);
  assert.doesNotMatch(agentView, /Ask the user/i);
  assert.match(agentView, /Cloud farm/);
  assert.match(agentView, /Provider machine: vm-1\./);
  assert.match(boxDetail(rawBox), /Try again later/);
  assert.match(boxDetail(rawBox), /Ask the user/);

  const ending = endingWords(rawBox, Date.now() + 20 * 60_000, Date.now(), "refused");
  assert.doesNotMatch(ending, /Try again/i);
});

test("noteGuestEnding notifies the current holder immediately after a transfer", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, describe: { maxMinutes: 60 }, useCertificates: false });
  fakeSsh();
  let onEnding: ((boxId: string, threadId: string, endsAt: number, why?: "limit" | "refused") => void) | undefined;
  const pluginBackend = disposed(
    new PluginBackend(
      { pluginId: provider.pluginId, waitLimitSeconds: 60 },
      {
        ...testContext(new MemoryStorage(), "inst1", { id: "plugin" }),
        guestEnding: (boxId, threadId, endsAt, why) => onEnding?.(boxId, threadId, endsAt, why),
      },
      { rpc: provider.rpc, sshBinary: FAKE_SSH_BINARY, now: () => now, sleep: async () => {}, readyTimeoutMs: 20_000, scheduleUpkeep: false },
    ),
  );
  await pluginBackend.doctor();
  const backends = new Backends({
    storage: new MemoryStorage(),
    installId: "inst1",
    logError: () => {},
    drivers: [{ ...pluginDriver, create: () => pluginBackend }],
  });
  await backends.configure(
    { ...emptyDocument(), backends: [{ id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": provider.pluginId } }] },
    {},
  );
  const told: { threadId: string; text: string }[] = [];
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    general: async () => generalConfig(emptyDocument()),
    thread: async () => ({ state: "live", said: "live" }),
    tell: async (threadId, text) => void told.push({ threadId, text }),
    notify: () => {},
    logError: () => {},
    now: () => now,
  });
  onEnding = (boxId, threadId, endsAt, why) => {
    void boxes.noteGuestEnding(threadId, boxId, endsAt, why);
  };

  const acquired = await boxes.acquire({ threadId: "thr_old", projectId: null, kind: "linux", on: "plugin" });
  const ready = (await boxes.settled(acquired))!;
  await boxes.transfer("thr_old", ready.id, "thr_new");
  told.length = 0;

  provider.nextExtendRefusal = "limit reached";
  now += 50 * 60_000;
  await pluginBackend.maintain();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(told.length, 1);
  assert.equal(told[0]!.threadId, "thr_new");
  assert.match(told[0]!.text, /refused to extend it/);
});

test("projectName lookup runs only for backends that need it and not for non-plugin backends", async () => {
  const provider = new FakePluginProvider();
  fakeSsh();
  const pluginBackend = disposed(
    new PluginBackend({ pluginId: provider.pluginId, waitLimitSeconds: 60 }, testContext(new MemoryStorage(), "inst1", { id: "plugin" }), {
      rpc: provider.rpc,
      sshBinary: FAKE_SSH_BINARY,
      sleep: async () => {},
      readyTimeoutMs: 20_000,
      scheduleUpkeep: false,
    }),
  );
  await pluginBackend.doctor();
  const plainBackend = {
    id: "plain",
    label: "Plain backend",
    nature: "virtual" as const,
    kinds: () => pluginBackend.kinds(),
    capacity: async () => ({ ok: true, message: null, warm: null, hosts: [] }),
    acquire: async (identity: BoxIdentity, _prev: Guest | null, hooks: AcquireHooks): Promise<Guest> => {
      const guest: Guest = { ref: `plain-${identity.boxId}`, host: null, address: "192.0.2.99", size: identity.size };
      await hooks.claim(guest);
      await hooks.starting();
      return guest;
    },
    release: async () => {},
    power: async () => "running" as const,
    transports: async () => ({ command: null, displays: [], access: null }),
    held: async () => [],
    doctor: async () => ({ ok: true, summary: "ok", checks: [], notes: [] }),
    dispose: async () => {},
  };
  const backends = new Backends({
    storage: new MemoryStorage(),
    installId: "inst1",
    logError: () => {},
    drivers: [
      { ...pluginDriver, create: () => pluginBackend },
      { ...pluginDriver, type: "plain", label: "Plain", parse: () => ({ ok: true as const, config: {} }), several: undefined, keepsIdentityWhileInUse: undefined, create: () => plainBackend as unknown as PluginBackend },
    ],
  });
  await backends.configure(
    {
      ...emptyDocument(),
      backends: [
        { id: "plain", type: "plain", enabled: true, fields: {} },
        { id: "plugin", type: "plugin", enabled: true, fields: { "plugin-id": provider.pluginId } },
      ],
    },
    {},
  );
  const lookedUp: string[] = [];
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends,
    general: async () => generalConfig(emptyDocument()),
    projectName: async (projectId) => {
      lookedUp.push(projectId);
      return "Demo project";
    },
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });

  const plainBox = await boxes.acquire({ threadId: "thr_1", projectId: "proj_1", kind: "linux", on: "plain" });
  await boxes.settled(plainBox);
  assert.deepEqual(lookedUp, []);

  const pluginBox = await boxes.acquire({ threadId: "thr_1", projectId: "proj_1", kind: "linux", on: "plugin" });
  await boxes.settled(pluginBox);
  assert.deepEqual(lookedUp, ["proj_1"]);
});

test("caller abort during in-flight acquire RPC cancels the late ticket", async () => {
  const provider = new FakePluginProvider();
  const { backend } = setup({ provider, config: { waitLimitSeconds: 60 } });
  let markStarted!: () => void;
  const acquireStarted = new Promise<void>((resolve) => void (markStarted = resolve));
  let releaseAcquire!: () => void;
  const gate = new Promise<void>((resolve) => void (releaseAcquire = resolve));
  let markCancelled!: () => void;
  const cancelled = new Promise<void>((resolve) => void (markCancelled = resolve));
  provider.overrides.set(PLUGIN_RPC_METHODS.acquire, async () => {
    markStarted();
    await gate;
    return { ticket: "tkt-aborted-late" };
  });
  provider.overrides.set(PLUGIN_RPC_METHODS.cancel, (input) => {
    if ((input as { ticket: string }).ticket === "tkt-aborted-late") markCancelled();
    return {};
  });

  const controller = new AbortController();
  const pending = backend.acquire(box("abort1"), null, acquireHooks().hooks, controller.signal);
  await acquireStarted;
  controller.abort(new Error("caller cancelled"));
  await assert.rejects(pending, /caller cancelled/);

  releaseAcquire();
  await Promise.race([
    cancelled,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late ticket was not cancelled")), 1_000)),
  ]);
  const cancels = provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.cancel);
  assert.ok(cancels.some((call) => (call.input as { ticket: string }).ticket === "tkt-aborted-late"));
});

test("provider error containing (status: 503) does not mark plugin unavailable or clear kinds", async () => {
  const provider = new FakePluginProvider();
  const { backend } = setup({ provider, scheduleUpkeep: false });
  await backend.doctor();
  assert.ok(backend.kinds().length > 0);

  provider.overrides.set(PLUGIN_RPC_METHODS.list, () => {
    throw new Error("upstream failed (status: 503)");
  });
  const cap = await backend.capacity("linux", { cores: 2, memoryMiB: 4096, diskGiB: null }, []);
  assert.equal(cap.ok, false);
  assert.equal(backend.unavailableReason(), null);
  assert.ok(backend.kinds().length > 0);
});

test("maintain re-reads record before saving after extend so concurrent certificate renewal is not overwritten", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, describe: { maxMinutes: 180 }, useCertificates: true, certLifeMs: 30 * 60_000 });
  const storage = new MemoryStorage();
  const { backend } = setup({ provider, storage, now: () => now, scheduleUpkeep: false });
  const guest = await backend.acquire(box("race1"), null, acquireHooks().hooks, new AbortController().signal);
  const transports = await backend.transports(guest, "linux");
  const firstCert = provider.machines.get(guest.ref)!.certText!;

  now += 50 * 60_000;
  let markExtendStarted!: () => void;
  const extendStarted = new Promise<void>((resolve) => void (markExtendStarted = resolve));
  let releaseExtend!: () => void;
  const extendGate = new Promise<void>((resolve) => void (releaseExtend = resolve));
  const newUntil = new Date(now + 60 * 60_000).toISOString();
  provider.overrides.set(PLUGIN_RPC_METHODS.extend, async () => {
    markExtendStarted();
    await extendGate;
    provider.machines.get(guest.ref)!.untilMs = Date.parse(newUntil);
    return { until: newUntil };
  });

  const maintaining = backend.maintain();
  await extendStarted;
  await transports.command!.run("echo renew-during-extend");
  const renewedCert = provider.machines.get(guest.ref)!.certText!;
  assert.notEqual(renewedCert, firstCert);

  releaseExtend();
  await maintaining;

  const saved = await storage.get<{ machine: { until: string; ssh: { certificate?: { text: string } } } }>(`record:${guest.data!.requestId}`);
  assert.equal(saved?.machine.ssh.certificate?.text, renewedCert);
  assert.equal(saved?.machine.until, newUntil);
});

test("slow cancel does not keep expired queue wait open or inflate reported wait time", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, waitPolls: 100 });
  const { backend } = setup({
    provider,
    config: { waitLimitSeconds: 1 },
    now: () => now,
    pollIntervalMs: 300,
    sleep: async (ms) => {
      now += ms;
    },
  });
  let releaseCancel!: () => void;
  const cancelGate = new Promise<void>((resolve) => void (releaseCancel = resolve));
  let cancelFinished = false;
  provider.overrides.set(PLUGIN_RPC_METHODS.cancel, async () => {
    await cancelGate;
    now += 2_000;
    cancelFinished = true;
    return {};
  });

  const error = await backend.acquire(box("slowcancel1"), null, acquireHooks().hooks, new AbortController().signal).catch((thrown: unknown) => thrown);
  assert.ok(error instanceof BackendError && error.code === "no_capacity");
  assert.equal(cancelFinished, false);
  assert.match(error.message, /within 1 s \(wait limit 1 s\)/);

  releaseCancel();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(cancelFinished, true);
});

test("macOS .zshenv deduplicates repeated PATH entries while preserving precedence", () => {
  const dir = tempDir("mac-zshenv-dedupe");
  const fakeHome = join(dir, "home");
  mkdirSync(fakeHome, { recursive: true });
  const script = macZshenvScript();
  execFileSync("/bin/sh", ["-c", script], { env: { ...process.env, HOME: fakeHome } });
  const out = execFileSync("/bin/sh", ["-c", '. "$HOME/.zshenv"; printf "%s" "$PATH"'], {
    env: {
      HOME: fakeHome,
      PATH: "/usr/local/bin:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin",
    },
    encoding: "utf8",
  });
  const entries = out.split(":").filter(Boolean);
  assert.equal(entries.length, new Set(entries).size);
  assert.equal(entries[0], `${fakeHome}/.local/bin`);
  assert.equal(entries[1], `${fakeHome}/.npm-global/bin`);
  assert.equal(entries[2], "/usr/local/bin");
});

test("sweep keeps a machine acquired while maintain waits for describe despite a stale empty list", async (t) => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, waitPolls: 0 });
  const storage = new MemoryStorage();
  const { backend } = setup({ provider, storage, now: () => now, scheduleUpkeep: false });
  await backend.doctor();

  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends: {
      kinds: () => backend.kinds().map((kind) => ({ backend, kind })),
      get: (id) => (id === backend.id ? backend : null),
      active: () => [backend],
      chosenKinds: (id) => (id === backend.id ? backend.kinds().map((kind) => kind.id) : []),
    },
    general: async () => generalConfig(emptyDocument()),
    now: () => now,
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  t.after(() => boxes.dispose());

  let markDescribeReached!: () => void;
  const describeReached = new Promise<void>((resolve) => void (markDescribeReached = resolve));
  let releaseDescribe!: () => void;
  const describeGate = new Promise<void>((resolve) => void (releaseDescribe = resolve));
  provider.overrides.set(PLUGIN_RPC_METHODS.describe, async () => {
    markDescribeReached();
    await describeGate;
    provider.overrides.delete(PLUGIN_RPC_METHODS.describe);
    return provider.describePayload;
  });

  const sweeping = boxes.sweep();
  await describeReached;

  const acquired = await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux" });
  const ready = await boxes.settled(acquired);
  assert.equal(ready?.state, "ready");
  assert.ok(ready?.guest?.ref);
  const requestId = String(ready!.guest!.data!.requestId);
  assert.ok(await storage.get(`record:${requestId}`));
  assert.equal(provider.machines.size, 1);

  provider.overrides.set(PLUGIN_RPC_METHODS.list, () => {
    provider.overrides.delete(PLUGIN_RPC_METHODS.list);
    return { machines: [] };
  });

  releaseDescribe();
  await sweeping;

  provider.overrides.delete(PLUGIN_RPC_METHODS.list);
  await boxes.sweep();
  now += UNRECORDED_GRACE_MS + 60_000;
  await boxes.sweep();

  assert.ok(await storage.get(`record:${requestId}`));
  assert.equal(provider.machines.size, 1);
  assert.equal((await boxes.find(ready!.id))?.state, "ready");
});

test("releasing an acquiring plugin box while acquire RPC is in flight still cancels the late ticket", async (t) => {
  const provider = new FakePluginProvider();
  const { backend } = setup({ provider, config: { waitLimitSeconds: 60 }, scheduleUpkeep: false });
  await backend.doctor();

  let markAcquireStarted!: () => void;
  const acquireStarted = new Promise<void>((resolve) => void (markAcquireStarted = resolve));
  let releaseAcquire!: () => void;
  const acquireGate = new Promise<void>((resolve) => void (releaseAcquire = resolve));
  let markCancelled!: () => void;
  const cancelled = new Promise<void>((resolve) => void (markCancelled = resolve));

  provider.overrides.set(PLUGIN_RPC_METHODS.acquire, async () => {
    markAcquireStarted();
    await acquireGate;
    return { ticket: "tkt-release-late" };
  });
  provider.overrides.set(PLUGIN_RPC_METHODS.cancel, (input) => {
    if ((input as { ticket: string }).ticket === "tkt-release-late") markCancelled();
    return {};
  });

  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends: {
      kinds: () => backend.kinds().map((kind) => ({ backend, kind })),
      get: (id) => (id === backend.id ? backend : null),
      active: () => [backend],
      chosenKinds: (id) => (id === backend.id ? backend.kinds().map((kind) => kind.id) : []),
    },
    general: async () => generalConfig(emptyDocument()),
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  t.after(() => boxes.dispose());

  const acquiring = await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux" });
  await acquireStarted;
  await boxes.release("thr_1", acquiring.id, "released before acquire answered");

  releaseAcquire();
  await Promise.race([
    cancelled,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late ticket was not cancelled")), 1_000)),
  ]);
  const cancels = provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.cancel);
  assert.ok(cancels.some((call) => (call.input as { ticket: string }).ticket === "tkt-release-late"));
});

test("mapped plugin spares are kept across upkeep and claimed by default acquire", async (t) => {
  const provider = new FakePluginProvider({
    describe: {
      kinds: [
        {
          kind: "linux",
          sizes: [{ name: "only", cpus: 4, memoryGiB: 8, diskGiB: 30 }],
        },
      ],
    },
  });
  const { backend } = setup({ provider, scheduleUpkeep: false });
  await backend.doctor();

  const general = { ...generalConfig(emptyDocument()), spares: { linux: 1 } };
  let hostSeq = 0;
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends: {
      kinds: () => backend.kinds().map((kind) => ({ backend, kind })),
      get: (id) => (id === backend.id ? backend : null),
      active: () => [backend],
      chosenKinds: (id) => (id === backend.id ? backend.kinds().map((kind) => kind.id) : []),
    },
    general: async () => general,
    enrol: async (record) => {
      await boxes.update(record, () => ({ enrol: { state: "enrolled", hostId: `host_${++hostSeq}`, error: null } }));
    },
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  t.after(() => boxes.dispose());

  await boxes.keepSpares();
  const initialSpares = await boxes.list(SPARES);
  assert.equal(initialSpares.length, 1);
  const settledSpare = await boxes.settled(initialSpares[0]!);
  assert.equal(settledSpare?.state, "ready");
  assert.deepEqual(settledSpare?.size, { cores: 4, memoryMiB: 8192, diskGiB: 30, gpu: "none" });
  const acquiresAfterSpare = provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.acquire).length;
  assert.equal(acquiresAfterSpare, 1);

  await boxes.keepSpares();
  const sparesAfterUpkeep = await boxes.list(SPARES);
  assert.equal(sparesAfterUpkeep.length, 1);
  assert.equal(sparesAfterUpkeep[0]!.id, settledSpare!.id);
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.acquire).length, 1);

  const claimed = await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux" });
  assert.equal(claimed.id, settledSpare!.id);
  assert.equal(claimed.guest?.ref, settledSpare!.guest?.ref);
  assert.notEqual(claimed.timings.spare, undefined);
});

test("expired mapped plugin spare is not claimed after its lease ends before the next sweep", async (t) => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({
    now: () => now,
    describe: {
      kinds: [
        {
          kind: "linux",
          sizes: [{ name: "only", cpus: 4, memoryGiB: 8, diskGiB: 30 }],
        },
      ],
    },
  });
  const { backend } = setup({ provider, now: () => now, scheduleUpkeep: false });
  await backend.doctor();

  const general = { ...generalConfig(emptyDocument()), spares: { linux: 1 } };
  let hostSeq = 0;
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends: {
      kinds: () => backend.kinds().map((kind) => ({ backend, kind })),
      get: (id) => (id === backend.id ? backend : null),
      active: () => [backend],
      chosenKinds: (id) => (id === backend.id ? backend.kinds().map((kind) => kind.id) : []),
    },
    general: async () => general,
    now: () => now,
    enrol: async (record) => {
      await boxes.update(record, () => ({ enrol: { state: "enrolled", hostId: `host_${++hostSeq}`, error: null } }));
    },
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  t.after(() => boxes.dispose());

  await boxes.keepSpares();
  const initialSpare = (await boxes.list(SPARES))[0]!;
  const settledSpare = await boxes.settled(initialSpare);
  assert.equal(settledSpare?.state, "ready");
  assert.ok(settledSpare?.guest?.ref);

  provider.nextExtendRefusal = "lease cap reached";
  const initialUntil = provider.machines.get(settledSpare!.guest!.ref)!.untilMs;
  now = initialUntil - 5 * 60_000;
  await boxes.sweep();
  now = initialUntil - 4 * 60_000;
  await boxes.sweep();
  const endingSpare = await boxes.find(settledSpare!.id);
  assert.equal(endingSpare?.state, "ready");
  assert.equal(endingSpare?.guest?.endsAt, initialUntil);
  assert.equal(endingSpare?.guest?.endsWhy, "refused");

  now = initialUntil + 60_000;
  assert.ok(provider.machines.has(settledSpare!.guest!.ref));
  assert.deepEqual(await boxes.spareReadyByBackend(), {});

  const acquired = await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux" });
  const settled = await boxes.settled(acquired);
  assert.equal(settled?.state, "ready");
  assert.notEqual(settled?.id, settledSpare!.id);
  assert.notEqual(settled?.guest?.ref, settledSpare!.guest?.ref);
  const ran = await boxes.run("thr_1", settled!.id, "true", { waitForEnrolment: false });
  assert.equal(ran.result.exitCode, 0);
});

test("expired spare whose stored BoxRecord lacks endsAt is still excluded via backend guestDetails", async (t) => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({
    now: () => now,
    describe: {
      kinds: [
        {
          kind: "linux",
          sizes: [{ name: "only", cpus: 4, memoryGiB: 8, diskGiB: 30 }],
        },
      ],
    },
  });
  const { backend } = setup({ provider, now: () => now, scheduleUpkeep: false });
  await backend.doctor();

  const general = { ...generalConfig(emptyDocument()), spares: { linux: 1 } };
  let hostSeq = 0;
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    backends: {
      kinds: () => backend.kinds().map((kind) => ({ backend, kind })),
      get: (id) => (id === backend.id ? backend : null),
      active: () => [backend],
      chosenKinds: (id) => (id === backend.id ? backend.kinds().map((kind) => kind.id) : []),
    },
    general: async () => general,
    now: () => now,
    enrol: async (record) => {
      await boxes.update(record, () => ({ enrol: { state: "enrolled", hostId: `host_${++hostSeq}`, error: null } }));
    },
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  t.after(() => boxes.dispose());

  await boxes.keepSpares();
  const settledSpare = await boxes.settled((await boxes.list(SPARES))[0]!);
  assert.equal(settledSpare?.state, "ready");
  const initialUntil = provider.machines.get(settledSpare!.guest!.ref)!.untilMs;

  provider.nextExtendRefusal = "lease cap reached";
  now = initialUntil - 5 * 60_000;
  await backend.maintain(undefined, new Set([settledSpare!.guest!.ref]));
  assert.equal((await boxes.find(settledSpare!.id))?.guest?.endsAt, undefined);

  now = initialUntil + 60_000;
  assert.deepEqual(await boxes.spareReadyByBackend(), {});
  const acquired = await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux" });
  const settled = await boxes.settled(acquired);
  assert.equal(settled?.state, "ready");
  assert.notEqual(settled?.id, settledSpare!.id);
  const ran = await boxes.run("thr_1", settled!.id, "true", { waitForEnrolment: false });
  assert.equal(ran.result.exitCode, 0);
});

test("dispose during in-flight acquire RPC ends acquire at once, deletes record and cancels late ticket once", async () => {
  const provider = new FakePluginProvider();
  const storage = new MemoryStorage();
  const backend = disposed(
    new PluginBackend(
      { pluginId: provider.pluginId, waitLimitSeconds: 90 },
      testContext(storage, "inst1", { id: "plugin" }),
      { rpc: provider.rpc, sshBinary: FAKE_SSH_BINARY, macHelper: FAKE_MAC_HELPER, pollIntervalMs: 5_000, scheduleUpkeep: false },
    ),
  );
  await backend.doctor();

  let markAcquireStarted!: () => void;
  const acquireStarted = new Promise<void>((resolve) => void (markAcquireStarted = resolve));
  let releaseAcquire!: () => void;
  const acquireGate = new Promise<void>((resolve) => void (releaseAcquire = resolve));
  let markCancelled!: () => void;
  const cancelled = new Promise<void>((resolve) => void (markCancelled = resolve));
  let requestId = "";

  provider.overrides.set(PLUGIN_RPC_METHODS.acquire, async (input) => {
    requestId = (input as { requestId: string }).requestId;
    markAcquireStarted();
    await acquireGate;
    return { ticket: "tkt-dispose-acquire" };
  });
  provider.overrides.set(PLUGIN_RPC_METHODS.cancel, (input) => {
    if ((input as { ticket: string }).ticket === "tkt-dispose-acquire") markCancelled();
    return {};
  });

  const outcome = backend.acquire(box("disp-acq"), null, acquireHooks().hooks, new AbortController().signal).then(
    () => new Error("acquire unexpectedly succeeded"),
    (error: unknown) => error,
  );
  await acquireStarted;
  await backend.dispose();

  const thrown = await Promise.race([
    outcome,
    new Promise<Error>((resolve) => setTimeout(() => resolve(new Error("acquire hung after dispose")), 2_000)),
  ]);
  assert.ok(thrown instanceof Error);
  assert.match(thrown.message, /reloaded or stopped while acquiring/);
  assert.doesNotMatch(thrown.message, /queue|wait limit/i);
  assert.equal(await storage.get(`record:${requestId}`), undefined);

  releaseAcquire();
  await Promise.race([
    cancelled,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late ticket was not cancelled after dispose")), 1_000)),
  ]);
  const cancels = provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.cancel && (call.input as { ticket: string }).ticket === "tkt-dispose-acquire");
  assert.equal(cancels.length, 1);
});

test("dispose during in-flight poll RPC ends acquire at once, cancels ticket once and releases late ready machine", async () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const provider = new FakePluginProvider({ now: () => now, waitPolls: 0 });
  const storage = new MemoryStorage();
  const backend = disposed(
    new PluginBackend(
      { pluginId: provider.pluginId, waitLimitSeconds: 90 },
      testContext(storage, "inst1", { id: "plugin" }),
      { rpc: provider.rpc, sshBinary: FAKE_SSH_BINARY, macHelper: FAKE_MAC_HELPER, now: () => now, pollIntervalMs: 5_000, scheduleUpkeep: false },
    ),
  );
  await backend.doctor();

  let markPollStarted!: () => void;
  const pollStarted = new Promise<void>((resolve) => void (markPollStarted = resolve));
  let releasePoll!: () => void;
  const pollGate = new Promise<void>((resolve) => void (releasePoll = resolve));
  let markReleased!: () => void;
  const released = new Promise<void>((resolve) => void (markReleased = resolve));
  let capturedTicket = "";
  let capturedRequestId = "";

  const defaultCall = provider.rpc.call;
  provider.overrides.set(PLUGIN_RPC_METHODS.acquire, async (input) => {
    capturedRequestId = (input as { requestId: string }).requestId;
    provider.overrides.delete(PLUGIN_RPC_METHODS.acquire);
    const out = (await defaultCall(provider.pluginId, PLUGIN_RPC_METHODS.acquire, input)) as { ticket: string };
    capturedTicket = out.ticket;
    return out;
  });
  provider.overrides.set(PLUGIN_RPC_METHODS.poll, async () => {
    markPollStarted();
    await pollGate;
    return {
      state: "ready",
      machine: {
        ref: "late-ready-vm",
        name: "late-ready-vm",
        until: new Date(now + 60 * 60_000).toISOString(),
        ssh: { host: "192.0.2.99", port: 22, user: "box", hostKeys: [FAKE_HOST_KEY] },
      },
    };
  });
  provider.overrides.set(PLUGIN_RPC_METHODS.release, (input) => {
    if ((input as { ref: string }).ref === "late-ready-vm") markReleased();
    return {};
  });

  const outcome = backend.acquire(box("disp-poll"), null, acquireHooks().hooks, new AbortController().signal).then(
    () => new Error("acquire unexpectedly succeeded"),
    (error: unknown) => error,
  );
  await pollStarted;
  await backend.dispose();

  const thrown = await Promise.race([
    outcome,
    new Promise<Error>((resolve) => setTimeout(() => resolve(new Error("acquire hung after dispose")), 2_000)),
  ]);
  assert.ok(thrown instanceof Error);
  assert.match(thrown.message, /reloaded or stopped while acquiring/);
  assert.doesNotMatch(thrown.message, /queue|wait limit/i);
  assert.equal(await storage.get(`record:${capturedRequestId}`), undefined);
  const cancels = provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.cancel && (call.input as { ticket: string }).ticket === capturedTicket);
  assert.equal(cancels.length, 1);

  releasePoll();
  await Promise.race([
    released,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late ready machine was not released after dispose")), 1_000)),
  ]);
  assert.equal(
    provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.release && (call.input as { ref: string }).ref === "late-ready-vm").length,
    1,
  );
});

test("dispose during sleep between polls ends acquire at once, cancels ticket once and leaves no record", async () => {
  const provider = new FakePluginProvider({ waitPolls: 20 });
  const storage = new MemoryStorage();
  const backend = disposed(
    new PluginBackend(
      { pluginId: provider.pluginId, waitLimitSeconds: 90 },
      testContext(storage, "inst1", { id: "plugin" }),
      { rpc: provider.rpc, sshBinary: FAKE_SSH_BINARY, macHelper: FAKE_MAC_HELPER, pollIntervalMs: 30_000, scheduleUpkeep: false },
    ),
  );
  await backend.doctor();

  let markWaiting!: () => void;
  const waitingReached = new Promise<void>((resolve) => void (markWaiting = resolve));
  const hooks = acquireHooks();
  const baseWaiting = hooks.hooks.waiting!;
  hooks.hooks.waiting = async (words, agentWords) => {
    await baseWaiting(words, agentWords);
    if (words) markWaiting();
  };

  const outcome = backend.acquire(box("disp-sleep"), null, hooks.hooks, new AbortController().signal).then(
    () => new Error("acquire unexpectedly succeeded"),
    (error: unknown) => error,
  );
  await waitingReached;
  const acquireCall = provider.calls.find((call) => call.method === PLUGIN_RPC_METHODS.acquire)!;
  const requestId = (acquireCall.input as { requestId: string }).requestId;
  await backend.dispose();

  const thrown = await Promise.race([
    outcome,
    new Promise<Error>((resolve) => setTimeout(() => resolve(new Error("acquire hung during poll sleep after dispose")), 2_000)),
  ]);
  assert.ok(thrown instanceof Error);
  assert.match(thrown.message, /reloaded or stopped while acquiring/);
  assert.doesNotMatch(thrown.message, /queue|wait limit/i);
  assert.equal(await storage.get(`record:${requestId}`), undefined);
  assert.equal(provider.calls.filter((call) => call.method === PLUGIN_RPC_METHODS.cancel).length, 1);
});

test("gone box whose lease ended reports the lease reason in box_run and box events while a vanished box keeps deleted-outside wording", async (t) => {
  let now = Date.parse("2030-01-01T00:54:00Z");
  const provider = new FakePluginProvider({ now: () => now });
  const storage = new MemoryStorage();
  const { backend } = setup({ provider, storage, now: () => now, scheduleUpkeep: false });
  await backend.doctor();

  const recorded: BoxEvent[] = [];
  const events: BoxLog = {
    record: (event) => void recorded.push(event),
    latest: (boxId, kinds) => [...recorded].reverse().find((event) => event.box === boxId && kinds.includes(event.kind)) ?? null,
  };
  const boxes = new Boxes({
    kv: new MemoryStorage(),
    events,
    backends: {
      kinds: () => backend.kinds().map((kind) => ({ backend, kind })),
      get: (id) => (id === backend.id ? backend : null),
      active: () => [backend],
      chosenKinds: (id) => (id === backend.id ? backend.kinds().map((kind) => kind.id) : []),
    },
    general: async () => generalConfig(emptyDocument()),
    now: () => now,
    thread: async () => ({ state: "live", said: "live" }),
    notify: () => {},
    logError: () => {},
  });
  t.after(() => boxes.dispose());

  const leased = await boxes.settled(await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux" }));
  assert.equal(leased?.state, "ready");
  const initialUntil = provider.machines.get(leased!.guest!.ref)!.untilMs;
  provider.nextExtendRefusal = "lease cap reached";
  now = initialUntil - 5 * 60_000;
  await backend.maintain(undefined, new Set([leased!.guest!.ref]));
  now = initialUntil + 60_000;
  const endedBox = await boxes.refresh("thr_1", leased!.id);
  assert.equal(endedBox.state, "gone");

  const runError = await boxes.run("thr_1", leased!.id, "true", { waitForEnrolment: false }).catch((error: unknown) => error);
  assert.ok(runError instanceof BoxError && runError.code === "not_ready");
  assert.match(runError.message, new RegExp(`The lease for ${leased!.name} ended at 01:54 UTC\\.`));
  assert.doesNotMatch(runError.message, /no longer exists at its provider/);
  const agentRunError = describeErrorForAgent(runError, "Running a command");
  assert.match(agentRunError, new RegExp(`The lease for ${leased!.name} ended at 01:54 UTC\\. box_release removes it\\.`));
  assert.doesNotMatch(agentRunError, /no longer exists at its provider/);

  const endedEvent = recorded.find((event) => event.box === leased!.id && event.kind === "gone");
  assert.ok(endedEvent);
  assert.match(eventLine(endedEvent), new RegExp(`The lease for ${leased!.name} ended at 01:54 UTC\\.$`));
  assert.doesNotMatch(eventLine(endedEvent), /Deleted outside BB Box/);
  assert.match(eventLine(eventForAgent(endedEvent)), new RegExp(`The lease for ${leased!.name} ended at 01:54 UTC\\.$`));

  const vanished = await boxes.settled(await boxes.acquire({ threadId: "thr_1", projectId: null, kind: "linux" }));
  assert.equal(vanished?.state, "ready");
  provider.machines.delete(vanished!.guest!.ref);
  const vanishedBox = await boxes.refresh("thr_1", vanished!.id);
  assert.equal(vanishedBox.state, "gone");

  const vanishedRunError = await boxes.run("thr_1", vanished!.id, "true", { waitForEnrolment: false }).catch((error: unknown) => error);
  assert.ok(vanishedRunError instanceof BoxError && vanishedRunError.code === "not_ready");
  assert.match(vanishedRunError.message, new RegExp(`Box ${vanished!.name} no longer exists at its provider\\.`));

  const vanishedEvent = recorded.find((event) => event.box === vanished!.id && event.kind === "gone");
  assert.ok(vanishedEvent);
  assert.match(eventLine(vanishedEvent), /UTC: Deleted outside BB Box\.$/);
});
