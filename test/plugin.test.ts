import "./check-test-machine.mjs";
// The plugin in SDK's fake plugin host, with the fake backend: the agent
// tools, enrolment as a BB machine, thread events, the panel's RPC, the CLI
// and settings.

import assert from "node:assert/strict";
import type { Backend, BackendContext, BackendImages, Capacity, ImageBuild } from "../src/backends/types.ts";
import { manifestSkills } from "../src/plugin/tool-selection.ts";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { Duplex } from "node:stream";
import { dirname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { test, type TestContext } from "node:test";
import type { PluginAgentToolResult, PluginSettingValue } from "@get-bb/plugin-sdk";
import type { BoxPageState } from "../src/plugin/contract.ts";
import type { BoxEvent } from "../src/core/box-log.ts";
import { createFakePluginHost, makeHostResponse, makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { DRIVERS } from "../src/backends/index.ts";
import { AudienceError, BackendError, DEVICE_DISPLAY, type BackendDriver, type BoxKind } from "../src/backends/types.ts";
import { DEVICE_SERVER_VERSION, PERSON_HAS_CONTROL_WORDS, stillsRequestText, testDeviceOffer, type OfferedDevices } from "../src/core/device.ts";
import { DeviceLink } from "../src/core/device-link.ts";
import { inSlot } from "../src/core/device-host.ts";
import { devicePaths } from "../src/device/paths.ts";
import { DeviceServer } from "../src/device/server.ts";
import { TestDriver } from "../src/device/test-driver.ts";
import { LEFT_TO_STREAM_SERVER, TransportError, type BoxPointer } from "../src/transports/types.ts";
import { BoxError, COLLECT_AFTER_MS, OPERATOR, SPARES, type BoxRecord } from "../src/core/boxes.ts";
import { recordSeen } from "../src/core/box-stats.ts";
import { ACCESS_CHECK_EXITS } from "../src/core/in-box.ts";
import { IDENTITY_STATE } from "../src/core/identity.ts";
import { quote } from "../src/transports/process.ts";
import { STAGE_TIMEOUT_MS, SshTransport } from "../src/transports/ssh.ts";
import { INSTALL_ID_KEY, newInstallId } from "../src/core/install.ts";
import { setDesktopSize } from "../src/core/rfb.ts";
import { Phases, removeStaleApp, setAsideOtherMachines, type JoinAlarm } from "../src/plugin/enrol.ts";
import { joinProblem, nextTry, plainJoinFailure } from "../src/core/join-tries.ts";
import { RETIRED_TITLE } from "../src/plugin/holder.ts";
import { FOLLOW_FRAME_MS, POINTER_NONE, sharpOffered } from "../src/plugin/desktop.ts";
import { FILES_FROM_PANEL } from "../src/plugin/box-fs.ts";
import { setup, type SetupOptions } from "../src/plugin/setup.ts";
import { heldWords } from "../src/plugin/turn-hold.ts";
import { BOX_FILE_SUM_TIMEOUT_MS } from "../src/core/copy.ts";
import { boxPath, COPY_SMALL_SUM_TIMEOUT_MS, DETACHED_JOB_CHECK_MS, ownProcessHint, RUN_WAIT_MS, workspacePath } from "../src/plugin/tools.ts";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { hostEntry } from "../src/host/entry.ts";
import { PAUSED, RETURNED } from "../src/core/computer.ts";
import { waylandPointerScript } from "../src/backends/wayvnc.ts";
import { FAKE_KINDS, FAKE_PWSH, FAKE_SELKIES_KIND, FAKE_WAYLAND_KIND, FAKE_WINDOWS_KIND, FakeBackend, fakeDriver, loseLastByteOfCopies, type FakeBackendOptions } from "./fake-backend.ts";
import { FakeSnapshots } from "./fake-snapshots.ts";
import { openSignIn, readDesktopFile, tasksDesktop, writeDesktopFile, type FakeDesktop } from "./fake-cua.ts";
import { FakeSelkies } from "./fake-selkies.ts";
import { at, fakeDaemon, fakeFfmpeg, fakeSsh, joined, tempDir, testContext } from "./helpers.ts";
import { dockerConfig, fakeDockerHost } from "./fake-docker.ts";
import { dockerDriver } from "../src/backends/docker/index.ts";
import { DockerBackend } from "../src/backends/docker/backend.ts";
import { DOCKER_KEYS } from "../src/backends/docker/config.ts";
import { stoppedTwiceWords } from "../src/device/ios-driver.ts";
import { wholeCardsOffForFork } from "../src/core/gpu.ts";

const THREAD = "thr_one";
const PROJECT = "prj_one";

type Host = ReturnType<typeof makeHostResponse>;
type Thread = ReturnType<typeof makeThreadResponse>;

/** BB's file API refuses a relative path. */
function absolute(path: string): string {
  if (!isAbsolute(path)) throw Object.assign(new Error("HTTP 400: Path must be absolute"), { status: 400 });
  return path;
}

/** As BB's file API reads: a path outside the root it is given is refused (#482). */
function withinRoot(path: string, rootPath: string | undefined): void {
  if (rootPath && relative(rootPath, path).startsWith("..")) throw Object.assign(new Error(`HTTP 400: Path "${path}" escapes read root`), { status: 400 });
}

function notFound(what: string): Error {
  return Object.assign(new Error(`${what} not found`), { status: 404, code: "not_found" });
}

/** What BB's SDK throws for a thread that does not exist or was deleted. */
function threadNotFound(): Error {
  return Object.assign(new Error("HTTP 404: Thread not found"), { status: 404, code: "thread_not_found" });
}

function variables(names: readonly string[]) {
  return names.map((name) => ({ name, note: null, secret: true as const, value: null }));
}

/**
 * `daemonParent` stands in for BB's daemon in the boxes. The fake boxes run
 * on this machine as its user, so it must never match BB's real daemon here.
 */
async function start(
  settings: Record<string, PluginSettingValue> = { "fake-enabled": true },
  options: { daemonParent?: string; computer?: SetupOptions["computer"]; drivers?: readonly BackendDriver<any>[]; variablesWaitMs?: number; logonWaitMs?: number; providerRetryMs?: number; manualRemoveMs?: number; removalReadMs?: number; joinWaitsMs?: readonly number[]; joinAlarm?: JoinAlarm; now?: () => number; appUrl?: string; keepsSession?: (kind: string) => boolean; controlReconnectMs?: number; controlStaleMs?: number; drainMs?: number; runWaitMs?: number; liveChecks?: boolean } & Pick<FakeBackendOptions, "resize" | "minSize" | "kinds" | "shell" | "pointer" | "daemonKeptByHost" | "slots"> = {},
) {
  const root = tempDir("plugin");
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  // The thread's storage folder, $BB_THREAD_STORAGE (#482).
  const storage = join(root, "thread-storage", THREAD);
  mkdirSync(storage, { recursive: true });
  const threads = new Map<string, Thread>([[THREAD, makeThreadResponse({ id: THREAD, projectId: PROJECT, environmentId: "env_one", providerId: "claude-code" })]]);
  const hosts = new Map<string, Host>();
  const madeHosts = new Set<string>();
  const machineOfKey = new Map<string, string>();
  const nextMachineId = (key: string) => {
    let id = `host-${key}`;
    for (let made = 2; madeHosts.has(id) && !hosts.has(id); made++) id = `host-${key}-${made}`;
    return id;
  };
  const machineMade = (key: string, id: string) => {
    madeHosts.add(id);
    machineOfKey.set(key, id);
  };
  const world = {
    root,
    workspace,
    storage,
    /** Other threads' storage folders, by thread ID; a thread not here has `storage`. */
    storages: new Map<string, string>(),
    threads,
    hosts,
    backend: null as FakeBackend | null,
    /** The context BB Box gave each fake backend it made. */
    contexts: [] as BackendContext[],
    /** Keys BB's bootstrap ran with, in order. */
    bootstraps: [] as string[],
    /** The script BB's installer runs in the box. */
    installer: "echo installed > bb-installed",
    /** False: BB gives no Windows enrolment command (#539). */
    windowsEnrolment: true,
    /** A Windows machine connects once its enrolment command is asked for, as its installer would make it (#539). */
    windowsConnects: false,
    /** BB's machine calls never answer, as for a plugin that is stopping. */
    silent: false,
    /** How many more machine creates BB refuses, not knowing BB Box's provider, as while the plugin restarts. */
    unknownProvider: 0,
    stillRemoving: 0,
    /** BB's built-in Git: "logged in" when it gives machines GH_TOKEN. */
    git: "logged in" as "logged in" | "not logged in" | "disabled" | "overridden",
    /** The machine variables a user set in BB's settings. */
    machineVariables: ["MACHINE_VAR"],
    /** The variables a user set for the thread's project. */
    projectVariables: ["PROJECT_VAR"],
    /** Host calls, in order, to check a machine is removed before its box. */
    events: [] as string[],
    /** Makes threads.get fail with this error, such as a network error. */
    threadsError: null as Error | null,
    namesError: null as Error | null,
    /** Makes threads.get fail for one thread. */
    threadErrors: new Map<string, Error>(),
    /** The agent CLIs BB finds on every machine, by provider; null: BB cannot say (#561). */
    agentClis: {
      "claude-code": { displayName: "Claude Code", executableName: "claude", installed: true },
      codex: { displayName: "Codex", executableName: "codex", installed: true },
      "acp-cursor": { displayName: "Cursor", executableName: "cursor-agent", installed: false },
    } as Record<string, { displayName: string; executableName: string; installed: boolean }> | null,
    /** The model of the calling thread's latest turn. */
    parentModel: "claude-opus-5-5" as string | null,
    /** The models each provider's CLI lists on a machine. */
    models: { "claude-code": ["claude-opus-5-5", "claude-sonnet-5-5"], codex: ["gpt-5.5"] } as Record<string, string[]>,
    /** Calls for the names of BB's machine variables: "system", or the project's ID. */
    names: [] as string[],
    /** Threads BB Box asked BB to start. */
    spawned: [] as unknown[],
    /** The machine the thread's workspace is on. */
    workspaceHost: "host-workspace",
    /**
     * Machines BB owns, as for "New box": deleting one runs BB's removal, which
     * calls the provider's remove and waits for it, with no time limit.
     */
    bbRemovals: new Map<string, () => Promise<unknown>>(),
    creations: new Map<string, { controller: AbortController; done: Promise<void> }>(),
    removesFailedJoinsAfterMs: null as number | null,
    answersAboutMachines: null as { asked: number; released: Promise<void> } | null,
    /** The resource BB keeps for each machine a provider made, by host ID. */
    resources: new Map<string, { boxId: string }>(),
    /** Changes BB Box made to threads. */
    updated: [] as unknown[],
    /** Threads that run on each BB machine, by host ID. */
    onHost: new Map<string, { id: string; title: string | null; status: string; hasPendingInteraction: boolean; archivedAt: number | null; deletedAt: number | null }[]>(),
    /** The project's sources, by machine, as BB keeps them. */
    sources: [] as { hostId: string; type: string }[],
    /** The thread's project's kind: BB's personal project has no repository. */
    projectKind: "standard" as "standard" | "personal",
    /** How long after bootstrap returns BB shows a machine it has connected again, or null for never, nor a new one. */
    connectAfterMs: 0 as number | null,
    current: null as { inspection: { registrations: { machineProviders: Map<string, { remove(removal: never): Promise<unknown> }> } } } | null,
    /** What BB's bootstrap throws before it runs anything, as for bb connect without a sign-in, or null. */
    bootstrapError: null as string | null,
    /** How many threads run on each machine, by host ID. */
    hostThreads: new Map<string, number>(),
    /** BB's terminal sessions, by ID. */
    terminals: new Map<string, { id: string; hostId: string; title: string; command: string; status: "starting" | "running" | "exited"; createdAt: number; threadId?: string; environmentId?: string }>(),
    /** Calls of BB Box's host entry, by method, with the machine and input. */
    hostCalls: [] as { method: string; hostId: string; input: unknown }[],
    /** Answers a call of BB Box's host entry, as its worker on the machine would. */
    hostEntry: null as ((method: string, hostId: string, input: unknown) => unknown) | null,
    systemConfig: null as unknown,
  };
  const removeAsBb = async (hostId: string, attempt: number) => {
    const host = hosts.get(hostId);
    if (host?.lifecycle.phase !== "removing") return;
    hosts.set(hostId, { ...host, lifecycle: { ...host.lifecycle, teardown: { status: "running", attempt } } });
    const boxId = [...machineOfKey].find(([, machine]) => machine === hostId)![0];
    await (world.current ?? harness).inspection.registrations.machineProviders.get("bb-box")!.remove({ hostId, resource: { boxId } } as never);
    hosts.delete(hostId);
  };
  const removeAsAPerson = async (hostId: string, { bbTakesMs = 0 } = {}) => {
    const host = hosts.get(hostId)!;
    hosts.set(hostId, { ...host, lifecycle: { ...host.lifecycle, phase: "removing", message: null } });
    const creation = world.creations.get(hostId);
    creation?.controller.abort();
    await creation?.done;
    await new Promise((resolve) => setTimeout(resolve, bbTakesMs));
    await removeAsBb(hostId, 1);
  };
  const terminalStarted = new Map<string, () => boolean>();
  const terminal = (id: string) => {
    const session = world.terminals.get(id);
    if (!session) throw notFound("Terminal");
    if (session.status === "starting" && (terminalStarted.get(id)?.() ?? true)) session.status = "running";
    return { ...session };
  };
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: ({ method, hostId, input }) => {
      world.hostCalls.push({ method, hostId, input });
      return world.hostEntry ? world.hostEntry(method, hostId, input) : { started: false, pid: null };
    },
    pluginId: "bb-box",
    agentSkillIds: ["bb-box", "bb-box-setup"],
    appUrl: options.appUrl ?? null,
    settings,
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const error = world.threadsError ?? world.threadErrors.get(threadId);
          if (error) throw error;
          const thread = threads.get(threadId);
          if (!thread) throw threadNotFound();
          return thread;
        },
        count: async ({ hostId }: { hostId: string }) => ({ total: world.hostThreads.get(hostId) ?? 0 }),
        update: async (args: unknown) => {
          world.updated.push(args);
          return makeThreadResponse({ id: (args as { threadId: string }).threadId, projectId: PROJECT });
        },
        list: async ({ hostId }: { hostId?: string }) => (hostId ? (world.onHost.get(hostId) ?? []) : []) as never,
        storageLocation: async ({ threadId }: { threadId: string }) => ({ hostId: world.workspaceHost, storageRootPath: world.storages.get(threadId) ?? storage }),
        defaultExecutionOptions: async () =>
          world.parentModel ? { model: world.parentModel, permissionMode: "auto", reasoningLevel: "high", serviceTier: "default", source: "client/turn/requested" } : null,
        spawn: async (args: unknown) => {
          world.spawned.push(args);
          return makeThreadResponse({ id: `thr_child${world.spawned.length}`, projectId: PROJECT });
        },
      },
      environments: {
        get: async () => ({ id: "env_one", hostId: world.workspaceHost, path: workspace }) as never,
      },
      terminals: {
        // As BB's: each scope lists only its own sessions, a machine's those of no thread or environment.
        list: async ({ scope }: { scope: { kind: string; hostId?: string; threadId?: string; environmentId?: string } }) => ({
          sessions: [...world.terminals.values()]
            .filter((session) =>
              scope.kind === "thread"
                ? session.threadId === scope.threadId
                : scope.kind === "environment"
                  ? session.environmentId === scope.environmentId
                  : session.hostId === scope.hostId && !session.threadId && !session.environmentId,
            )
            .map((session) => terminal(session.id)),
        }),
        create: async ({ scope, start, title }: { scope: { hostId: string }; start: { command: string }; title: string }) => {
          const id = `term_${world.terminals.size + 1}`;
          world.terminals.set(id, { id, hostId: scope.hostId, title, command: start.command, status: "starting", createdAt: Date.now() });
          return terminal(id);
        },
        get: async ({ terminalId }: { terminalId: string }) => terminal(terminalId),
        close: async ({ terminalId }: { terminalId: string }) => {
          const session = terminal(terminalId);
          world.terminals.get(terminalId)!.status = "exited";
          return session;
        },
      },
      system: {
        config: async () =>
          (world.systemConfig ?? {
            generalSettings: {},
            serverAccess: { defaultProviderId: "bb-connect", providers: [] },
          }) as never,
        machineEnvironment: async () => {
          world.names.push("system");
          if (world.namesError) throw world.namesError;
          return { builtInGit: { status: world.git, statusMessage: "" }, variables: variables(world.machineVariables) };
        },
      },
      projects: {
        list: async () => [{ id: PROJECT, name: "Project one", kind: world.projectKind, sources: world.projectKind === "personal" ? [] : world.sources }] as never,
        sources: {
          add: async ({ hostId, type }: { hostId: string; type: string }) => {
            world.sources.push({ hostId, type });
            return { id: `src_${world.sources.length}`, hostId, type: "local_path" } as never;
          },
        },
        machineEnvironment: async ({ projectId }: { projectId: string }) => {
          world.names.push(projectId);
          return {
            builtInGit: { status: world.git, statusMessage: "" },
            inheritedVariables: variables(world.machineVariables),
            variables: variables(projectId === PROJECT ? world.projectVariables : []),
          };
        },
      },
      providers: {
        models: async ({ providerId }: { providerId: string }) => ({ models: (world.models[providerId] ?? []).map((model) => ({ id: model, model })) }),
      },
      hosts: {
        providerCliStatus: async () => {
          if (!world.agentClis) throw new Error("Not found");
          return world.agentClis;
        },
        // A machine's enrolment and reconnect commands, with their Windows forms (#539).
        experimental_getEnrollmentCommand: async ({ hostId }: { hostId: string }) => {
          world.events.push(`enrolment command ${hostId}`);
          // As BB's installer would once it runs: the machine connects a moment later, named after the computer.
          const host = hosts.get(hostId);
          if (host && world.windowsConnects) setTimeout(() => hosts.set(hostId, { ...hosts.get(hostId)!, name: "bb-box-win", status: "connected", lifecycle: { ...host.lifecycle, phase: "active" } }), 50);
          return world.windowsEnrolment ? { command: `sh enrol ${hostId}`, windowsCommand: `& enrol ${hostId}`, expiresAt: Date.now() + 60_000 } : null;
        },
        experimental_reconnect: async ({ hostId }: { hostId: string }) => {
          const host = hosts.get(hostId);
          if (host?.status === "connected") throw Object.assign(new Error("HTTP 409: Machine is connected and doesn't need reconnecting"), { status: 409 });
          world.events.push(`reconnect command ${hostId}`);
          if (host) setTimeout(() => hosts.set(hostId, { ...hosts.get(hostId)!, status: "connected" }), 50);
          return { command: `sh start ${hostId}`, windowsCommand: `& start ${hostId}`, hostId, expiresAt: Date.now() + 60_000 };
        },
        // Like BB: records the machine, then calls the provider's create in
        // the background. A key whose machine BB still has gets it back.
        experimental_create: async ({ key, inputs, machineProviderId }: { key: string; inputs: { boxId: string }; machineProviderId: string }) => {
          const id = nextMachineId(key);
          world.events.push(machineProviderId === "manual" ? `create manual ${id}` : `create ${id}`);
          // BB's manual provider: the machine waits for its enrolment command to run (#539).
          if (machineProviderId === "manual") {
            const host = makeHostResponse({ id, status: "disconnected", machineProviderId: "manual" });
            hosts.set(id, { ...host, lifecycle: { ...host.lifecycle, phase: "creating" } });
            machineMade(key, id);
            return hosts.get(id)!;
          }
          if (world.unknownProvider > 0) {
            world.unknownProvider--;
            throw Object.assign(new Error('HTTP 400: Unknown machine provider "bb-box"'), { status: 400 });
          }
          if (world.stillRemoving > 0) {
            world.stillRemoving--;
            throw Object.assign(new Error("HTTP 409: Machine creation was cancelled"), { status: 409, code: "machine_provider_rejected" });
          }
          const existing = hosts.get(id);
          if (existing?.lifecycle.phase === "removing") throw Object.assign(new Error(`HTTP 409: ${existing.lifecycle.message}`), { status: 409, code: "machine_provider_rejected" });
          if (existing && existing.lifecycle.phase !== "destroyed") return existing;
          const host = makeHostResponse({ id, status: "disconnected", machineProviderId: "bb-box" });
          hosts.set(id, { ...host, lifecycle: { ...host.lifecycle, phase: "creating" } });
          machineMade(key, id);
          const controller = new AbortController();
          const createMachine = async () => {
            const provider = ((world.current ?? harness) as typeof harness).inspection.registrations.machineProviders.get("bb-box")!;
            const result = await provider.create({
              inputs,
              key,
              attempt: 1,
              checkpoint: async () => {},
              report: { step: () => {}, log: () => {} },
              signal: controller.signal,
            } as never);
            const current = hosts.get(id);
            if (!current) return;
            if (result.status !== "created" && world.removesFailedJoinsAfterMs !== null) {
              hosts.set(id, { ...current, lifecycle: { ...current.lifecycle, phase: "removing", message: result.message } });
              setTimeout(() => void removeAsBb(id, 1).catch(() => {}), world.removesFailedJoinsAfterMs).unref();
              return;
            }
            hosts.set(
              id,
              result.status === "created"
                ? { ...current, name: result.name, status: world.connectAfterMs === null ? "disconnected" : "connected", lifecycle: { ...current.lifecycle, phase: "active" } }
                : { ...current, lifecycle: { ...current.lifecycle, phase: "destroyed", message: result.message } },
            );
          };
          world.creations.set(id, { controller, done: createMachine().catch(() => {}) });
          return hosts.get(id)!;
        },
        list: async () => [...hosts.values()],
        get: async ({ hostId }: { hostId: string }) => {
          // As BB may be for a plugin that is stopping: no answer at all.
          if (world.silent) await new Promise(() => {});
          if (world.answersAboutMachines) {
            world.answersAboutMachines.asked++;
            await world.answersAboutMachines.released;
          }
          const host = hosts.get(hostId);
          if (!host) throw notFound("Host");
          return host;
        },
        update: async ({ hostId, name }: { hostId: string; name: string }) => {
          const host = hosts.get(hostId);
          if (!host) throw notFound("Host");
          hosts.set(hostId, { ...host, name });
          return hosts.get(hostId)!;
        },
        delete: async ({ hostId }: { hostId: string }) => {
          world.events.push(`delete ${hostId}`);
          const removal = world.bbRemovals.get(hostId);
          if (removal) {
            await removal();
            return {} as never;
          }
          if (!hosts.delete(hostId)) throw notFound("Host");
          return {} as never;
        },
      },
      files: {
        read: async ({ path, rootPath }: { path: string; rootPath?: string }) => {
          withinRoot(path, rootPath);
          // As BB's file API: a file over 25 MB is refused whole (#485).
          const size = statSync(absolute(path)).size;
          if (size > 25 * 1000 * 1000) throw Object.assign(new Error(`HTTP 413: File size ${size} bytes exceeds the 25 MB limit`), { status: 413 });
          const data = readFileSync(absolute(path));
          return { path, content: data.toString("base64"), contentEncoding: "base64", sha256: "", sizeBytes: data.byteLength } as never;
        },
        write: async ({ path, content }: { path: string; content: string }) => {
          const target = absolute(path);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, Buffer.from(content, "base64"));
          return { path } as never;
        },
      },
    } as never,
    machineResource: async (hostId) => world.resources.get(hostId) ?? null,
    // BB's installer, in brief: it runs a command in the box through the
    // executor, and a machine BB already has connects again.
    machineBootstrap: {
      async bootstrap({ key, executor, signal }) {
        world.bootstraps.push(key);
        if (world.bootstrapError) throw new Error(world.bootstrapError);
        let output = "";
        const { exitCode } = await executor.exec({ command: ["sh", "-c", world.installer], timeoutMs: 10_000, signal, stdin: "", onOutput: (text) => (output += text) });
        // As BB reports it, with the installer's output.
        if (exitCode !== 0) throw new Error(`Machine bootstrap command failed:\n\n${output}The installer exited with ${exitCode}.`);
        const machine = machineOfKey.get(key) ?? `host-${key}`;
        const connect = () => {
          const host = hosts.get(machine);
          if (host?.lifecycle.phase === "active") hosts.set(host.id, { ...host, status: "connected" });
        };
        if (world.connectAfterMs === 0) connect();
        else if (world.connectAfterMs !== null) setTimeout(connect, world.connectAfterMs);
        return { hostId: machine };
      },
    },
  });
  const setupOptions: SetupOptions = {
    drivers: [fakeDriver(root, world, { resize: options.resize, minSize: options.minSize, kinds: options.kinds, shell: options.shell, keepsSession: options.keepsSession, pointer: options.pointer, daemonKeptByHost: options.daemonKeptByHost, slots: options.slots }), ...(options.drivers ?? [])],
    daemonParent: options.daemonParent ?? join(root, "no-daemon"),
    computer: options.computer,
    variablesWaitMs: options.variablesWaitMs,
    logonWaitMs: options.logonWaitMs,
    providerRetryMs: options.providerRetryMs,
    manualRemoveMs: options.manualRemoveMs,
    removalReadMs: options.removalReadMs,
    joinWaitsMs: options.joinWaitsMs,
    ...(options.joinAlarm ? { joinAlarm: options.joinAlarm } : {}),
    ...(options.now ? { now: options.now } : {}),
    controlReconnectMs: options.controlReconnectMs,
    controlStaleMs: options.controlStaleMs,
    drainMs: options.drainMs,
    runWaitMs: options.runWaitMs,
    ...(options.liveChecks !== undefined ? { liveChecks: options.liveChecks } : {}),
  };
  await bb.storage.kv.set(INSTALL_ID_KEY, newInstallId());
  const app = await setup(bb, setupOptions);
  const tool = (name: string, input: unknown, threadId = THREAD) => harness.behavior.callAgentTool(name, input, { threadId, projectId: PROJECT });
  return { bb, harness, app, world, tool, setupOptions, removeAsAPerson };
}

function text(result: PluginAgentToolResult): string {
  return typeof result === "string" ? result : result.content.map((part) => ("text" in part ? part.text : "")).join("");
}

test("box_image_set and bb box image set, list, show and remove keep a project's image in the configuration (049)", async (t) => {
  const { app, harness, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  const set = await tool("box_image_set", { name: "rust-tools", kinds: ["linux"], script: "#!/bin/bash\necho rust\n", check: "cargo --version\n", script_path: ".bb/box-setup.sh", check_path: ".bb/box-check.sh" });
  assert.match(text(set), /^Set image rust-tools for linux boxes in this thread's project\./);
  const image = app.configuration.exported().images?.["rust-tools"];
  assert.deepEqual([image?.projects, image?.kinds, image?.check, image?.source], [[PROJECT], ["linux"], "cargo --version\n", { script: ".bb/box-setup.sh", check: ".bb/box-check.sh" }]);
  assert.match((await harness.behavior.runCli(["image", "list"])).stdout ?? "", /^rust-tools: linux boxes in prj_one; baked auto; script \.bb\/box-setup\.sh, check \.bb\/box-check\.sh; set \d{4}-\d{2}-\d{2}\.\n$/);
  assert.equal((await harness.behavior.runCli(["image", "show", "rust-tools"])).stdout, "#!/bin/bash\necho rust\n\n# The check, run as the box user:\ncargo --version\n");

  // box_list names a kind's images, and box_acquire chooses one or refuses one there is not.
  assert.match(text(await tool("box_list", {})), /- linux: [^\n]* Images: rust-tools \(this project's, the default\); standard\./);
  const missing = await tool("box_acquire", { kind: "linux", image: "nope" });
  assert.ok(isError(missing));
  assert.match(text(missing), /There is no image nope for linux boxes/);

  // A draft from the project's files.
  const draft = text(await tool("box_image_draft", { files: [{ path: ".nvmrc", text: "20\n" }, { path: "Dockerfile", text: "FROM ubuntu:24.04\nCOPY . /app\n" }] }));
  assert.match(draft, /^Drafted from Dockerfile, \.nvmrc\.\n\nLeft to you, also commented at the top of the script:\n- Dockerfile: COPY \. \/app is commented out/);
  assert.match(draft, /`\.bb\/box-setup\.sh`:\n```bash\n#!\/bin\/bash\n[\s\S]*'node@20'  # \.nvmrc\n[\s\S]*```\n\n`\.bb\/box-check\.sh`:\n```bash\n[\s\S]*node --version\n```/);

  // A try needs a backend that builds images, which the fake host is not; the CLI tries an image already set, on a kind it covers.
  const tried = await tool("box_image_try", { kind: "linux", script: "#!/bin/bash\necho rust\n" });
  assert.ok(isError(tried));
  assert.match(text(tried), /No backend that is on builds linux images\. Proxmox LXC, Docker and Tart do; elsewhere boxes run the script as they start\./);
  const otherKind = await harness.behavior.runCli(["image", "try", "rust-tools", "--kind", "linux-desktop-cpu"]);
  assert.deepEqual([otherKind.exitCode, /Image rust-tools covers linux, and not the kind given\. The value is not shown, as it may be a secret\./.test(otherKind.stderr ?? "")], [1, true], otherKind.stderr);
  assert.match((await harness.behavior.runCli(["image", "try", "rust-tools"])).stderr ?? "", /No backend that is on builds linux images/);

  // From files, by the CLI: another image for the project's linux boxes is refused, and "standard" is no name.
  const file = join(world.root, "setup.sh");
  writeFileSync(file, "#!/bin/bash\necho other\n");
  const twin = await harness.behavior.runCli(["image", "set", "other", "--kinds", "linux", "--script-file", file, "--project", PROJECT]);
  assert.equal(twin.exitCode, 1);
  assert.match(twin.stderr ?? "", /Project prj_one's linux boxes would get both rust-tools and other/);
  assert.equal((await harness.behavior.runCli(["image", "set", "standard", "--kinds", "linux", "--script-file", file, "--project", "prj_two"])).exitCode, 1);
  const other = await harness.behavior.runCli(["image", "set", "other", "--kinds", "linux", "--script-file", file, "--project", "prj_two", "--bake", "never"]);
  assert.match(other.stdout ?? "", /^Saved image other for linux boxes in project prj_two, at revision \d+\.\n$/, other.stderr);
  assert.deepEqual(app.configuration.exported().images?.other?.source, { script: file });

  // Another project's image is not this thread's to change.
  assert.match(text(await tool("box_image_set", { name: "other", kinds: ["linux"], script: "echo" })), /Image other belongs to prj_two, not this thread's project\.$/);

  assert.match((await harness.behavior.runCli(["image", "remove", "rust-tools"])).stdout ?? "", /^Removed image rust-tools, at revision \d+\.\n$/);
  assert.equal(app.configuration.exported().images?.["rust-tools"], undefined);
  assert.equal((await harness.behavior.runCli(["image", "remove", "rust-tools"])).exitCode, 1);
});

async function fakeHostBuildingImagesOnlyOffering(kinds: readonly string[]) {
  const started = await start({ "fake-enabled": true });
  const before = started.app.configuration.exported();
  const applied = await started.app.configuration.apply({ ...before, backends: before.backends.map((backend) => ({ ...backend, kinds: [...kinds] })) }, before.revision);
  assert.ok(applied.ok, JSON.stringify(applied));
  const unrecorded: ImageBuild = { ref: "9100", image: "standard", kind: "linux", build: null, record: null, current: true };
  const imageBoxesMade: string[] = [];
  const images: BackendImages = {
    startsFrom: true,
    list: async () => ({ builds: [unrecorded], boxes: [] }),
    box: async (from) => {
      imageBoxesMade.push(from.kind);
      throw new Error("the fake host makes no image boxes");
    },
    capture: async () => assert.fail("nothing is captured"),
    replace: async () => assert.fail("nothing is replaced"),
    remove: async () => {},
  };
  Object.assign(started.world.backend!, { images });
  return { ...started, imageBoxesMade };
}

test("the plugin tries no image of a kind on a backend whose kinds field leaves the kind out (#1587)", async (t) => {
  const { app, harness, imageBoxesMade } = await fakeHostBuildingImagesOnlyOffering(["linux-desktop"]);
  t.after(() => harness.lifecycle.dispose());

  await assert.rejects(app.imageBakes.try({ name: "try", kind: "linux", script: "true\n" }), /No backend that is on builds linux images/);
  assert.deepEqual(imageBoxesMade, []);
});

test("the plugin's nightly rebuild leaves a standard image of a kind its backend's kinds field leaves out (#1587)", async (t) => {
  const { app, harness, imageBoxesMade } = await fakeHostBuildingImagesOnlyOffering(["linux-desktop"]);
  t.after(() => harness.lifecycle.dispose());

  const run = await app.imageJobs.refreshAll({ pinned: true });

  assert.deepEqual(run.lines.find((line) => line.name === "fake/9100"), { name: "fake/9100", outcome: "skipped", detail: "fake does not offer linux boxes" });
  assert.deepEqual(imageBoxesMade, []);
});

test("a project's image removed by config.apply, as the settings page removes it, loses its builds, and its failed build leaves the page's Status (049, 067)", async (t) => {
  const { bb, app, harness, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  const file = join(world.root, "setup.sh");
  writeFileSync(file, "#!/bin/bash\necho rust\n");
  assert.equal((await harness.behavior.runCli(["image", "set", "rust-tools", "--kinds", "linux", "--script-file", file, "--project", PROJECT])).exitCode, 0);
  await bb.storage.kv.set("images/bake/rust-tools/fake/linux/failed", { at: 1, reason: "It exited with 100.", output: [], script: "x", base: null });
  const failures = async () => ((await harness.behavior.callRpc("images.progress", null)) as { failures: unknown[] }).failures;
  assert.deepEqual(await failures(), [{ of: "project", name: "rust-tools", kind: "linux", backend: "fake", at: 1, reason: "It exited with 100." }]);
  const { kinds: _kinds, images: _images, ...rest } = app.configuration.exported();
  const applied = (await harness.behavior.callRpc("config.apply", { draft: rest, revision: rest.revision })) as { ok: boolean };
  assert.ok(applied.ok, JSON.stringify(applied));
  await until("its failed build to go", async () => (await bb.storage.kv.list("images/bake/")).length === 0);
  assert.deepEqual(await failures(), []);
});

function isError(result: PluginAgentToolResult): boolean {
  return typeof result !== "string" && result.isError === true;
}

async function until<T>(what: string, check: () => Promise<T | null | undefined | false>): Promise<T> {
  const deadline = performance.now() + 30_000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function only(app: Awaited<ReturnType<typeof start>>["app"]): Promise<BoxRecord> {
  const [box, ...rest] = await app.boxes.list(THREAD);
  assert.ok(box && !rest.length, "the thread has one box");
  return box;
}

test("box_grant grants a program in a Mac's box its permissions, says how to run it, and box_status lists the grants (058)", async (t) => {
  const { harness, app, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  assert.ok(!isError(await tool("box_acquire", {})));
  const box = await only(app);
  const refused = await tool("box_grant", { box: box.name, program: "/home/box/tool", permissions: ["accessibility"] });
  assert.ok(isError(refused));
  assert.match(text(refused), /cannot grant macOS permissions: only macOS boxes on Tart and Namespace, and Macs of the SSH host pool with SIP off, can\./);
  assert.doesNotMatch(text(await tool("box_status", { box: box.name })), /macOS permissions/);
  // A backend's refusal names the box, not its guest.
  Object.assign(app.backends.get(box.backend)!, {
    grant: async (guest: { ref: string }) => {
      throw new BackendError("unsupported", `Only a macOS box has macOS permissions to grant: ${guest.ref} runs Linux.`);
    },
  });
  const named = await tool("box_grant", { box: box.name, program: "/home/box/tool", permissions: ["accessibility"] });
  assert.equal(text(named).split("\n")[0], `Only a macOS box has macOS permissions to grant: ${box.name} runs Linux.`);

  // A backend that grants, as the SSH host pool does for a Mac.
  const grants: { permission: string; client: string; target: string | null }[] = [];
  let signingIdentity = true;
  Object.assign(app.backends.get(box.backend)!, {
    grant: async (_guest: unknown, request: { program: string; permissions: string[] }) => {
      const client = request.program.endsWith(".app") ? "dev.example.probe" : request.program;
      for (const permission of request.permissions) grants.push({ permission, client, target: null });
      return { client, granted: request.permissions, refused: [] };
    },
    grants: async () => ({ blockedBy: null, signingIdentity, grants }),
  });
  assert.match(text(await tool("box_status", { box: box.name })), /\nmacOS permissions granted with box_grant: none\./);
  const granted = await tool("box_grant", { box: box.name, program: "/Users/bbx-0/Applications/Probe.app", permissions: ["accessibility", "screen-recording"] });
  assert.ok(!isError(granted), text(granted));
  assert.match(text(granted), new RegExp(`^Granted accessibility, screen-recording to dev\\.example\\.probe in box ${box.name}\\.`));
  assert.match(text(granted), /An app opened with open is its own responsible process/);
  const cli = await tool("box_grant", { box: box.name, program: "/Users/bbx-0/bin/tool", permissions: ["microphone"] });
  assert.match(text(cli), /Start it through launchd from a box_run command with desktop true, as launchctl submit -l <label> -o <log> -- \/Users\/bbx-0\/bin\/tool <arguments>/);
  assert.match(ownProcessHint("ssh-pool:macs", "/Users/bbx-0/bin/tool"), /^Run it through bb-box-own, as bb-box-own \/Users\/bbx-0\/bin\/tool <arguments>/, "the SSH host pool's Macs have bb-box-own");
  for (const backend of ["namespace", "namespace:team-b", "plugin", "plugin:farm"]) {
    const hint = ownProcessHint(backend, "/Users/runner/bin/tool");
    assert.match(hint, /box_run runs outside the box user's launchd session/);
    assert.match(hint, /sudo launchctl asuser "\$\(id -u\)" sudo -u "\$\(id -un\)" launchctl submit -l <label> -o <log> -- \/Users\/runner\/bin\/tool <arguments>/);
    assert.doesNotMatch(hint, /Start it through launchd|remove it the same way/);
  }
  assert.match(text(await tool("box_status", { box: box.name })), /\nmacOS permissions granted with box_grant: accessibility to dev\.example\.probe, screen-recording to dev\.example\.probe, microphone to \/Users\/bbx-0\/bin\/tool\./);
  await assert.rejects(tool("box_grant", { box: box.name, program: "/Users/bbx-0/bin/tool", permissions: ["telepathy"] }), /expected one of "accessibility"/);
  assert.doesNotMatch(text(await tool("box_status", { box: box.name })), /Signing identity/);
  signingIdentity = false;
  assert.match(text(await tool("box_status", { box: box.name })), /\nSigning identity: missing, so codesign -s "bb-box local code signing" fails in this box\. Its helper could not make it on this Mac\.\n/);

  let blockedBy: string | null = "sip-on";
  Object.assign(app.backends.get(box.backend)!, { grants: async () => ({ blockedBy, signingIdentity: true, grants: [] }) });
  assert.match(text(await tool("box_status", { box: box.name })), /\nmacOS permissions: box_grant cannot grant them on this Mac, as System Integrity Protection is on\.\n/);
  blockedBy = "unknown-database";
  assert.match(text(await tool("box_status", { box: box.name })), /\nmacOS permissions: box_grant cannot grant them on this Mac, as its TCC database has columns BB Box does not know, as a newer macOS may have\.\n/);
});

test("an agent acquires a box, runs commands, copies files both ways and releases it", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());

  const acquired = await tool("box_acquire", {});
  assert.ok(!isError(acquired), text(acquired));
  const box = await only(app);
  assert.equal(box.state, "ready");
  assert.equal(box.kind, "linux");
  assert.equal(box.projectId, PROJECT);
  assert.match(text(acquired), new RegExp(`Box ${box.name} \\(${box.id}\\)`));
  assert.match(text(acquired), /Next: box_run runs commands in box/);

  const ran = await tool("box_run", { box: box.name, command: "echo out; echo err >&2; exit 3" });
  assert.match(text(ran), /Exit code 3/);
  assert.match(text(ran), /stdout:\nout/);
  assert.match(text(ran), /stderr:\nerr/);
  assert.equal(isError(ran), false, "a command that fails is not a tool error");

  // A server started as the hints say, by a shell that waits for it with the
  // session's output open, as bash does for `cd web && nohup server >log 2>&1 &`:
  // box_run returns at once, and the server keeps running.
  const started = Date.now();
  const server = await tool("box_run", {
    box: box.name,
    command: "mkdir -p web && cd web && { nohup sh -c 'echo $$ > server.pid; exec sleep 30' >server.log 2>&1; echo stopped >>server.log; } & echo started",
  });
  assert.match(text(server), /Exit code 0/);
  assert.match(text(server), /stdout:\nstarted/);
  assert.ok(Date.now() - started < 3_000, "box_run returned at once");
  const pid = 'kill -0 "$(cat web/server.pid)" && echo running';
  await until("the server to run after box_run returned", async () => /stdout:\nrunning/.test(text(await tool("box_run", { box: box.name, command: pid }))));
  const stopped = await tool("box_run", { box: box.name, command: 'kill "$(cat web/server.pid)" && echo stopped' });
  assert.match(text(stopped), /stdout:\nstopped/);

  writeFileSync(join(world.workspace, "input.txt"), "from the workspace\n");
  const copiedIn = await tool("box_copy", { box: box.name, direction: "to_box", from: "input.txt" });
  assert.ok(!isError(copiedIn), text(copiedIn));
  assert.match(text(copiedIn), new RegExp(`Copied ${join(world.workspace, "input.txt")} \\(19 bytes, SHA-256 ${createHash("sha256").update("from the workspace\n").digest("hex")}\\) to input.txt in box`));
  const cat = await tool("box_run", { box: box.name, command: "tr a-z A-Z < input.txt > output.txt && cat output.txt" });
  assert.match(text(cat), /FROM THE WORKSPACE/);
  assert.match(text(await tool("box_copy", { box: box.id, direction: "from_box", from: "output.txt", to: "out/result.txt" })), /to .*\/workspace\/out\/result.txt in the workspace/);
  assert.equal(readFileSync(join(world.workspace, "out/result.txt"), "utf8"), "FROM THE WORKSPACE\n");

  const listed = await tool("box_list", {});
  assert.match(text(listed), new RegExp(`- ${box.name}: Linux \\(linux, 2 cores, 4 GiB memory\\), ready`));
  assert.match(text(listed), /Kinds:\n- linux/);
  assert.match(text(listed), /- linux: .* Root: no, the box user cannot use sudo\. Docker: no\./);
  assert.match(text(await tool("box_status", { box: box.name })), /\nRoot: no, the box user cannot use sudo\. box_list shows the kinds that give root\nDocker: no\. box_list says which kinds have it\n/);

  const released = await tool("box_release", { box: box.name });
  assert.match(text(released), new RegExp(`Released box ${box.name}`));
  assert.deepEqual(await app.boxes.list(THREAD), []);
  assert.match(text(await tool("box_list", {})), /This thread has no boxes/);
});

test("box_run on a box being released says so, and points at box_status, not box_start (#1607)", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  assert.ok(!isError(await tool("box_acquire", {})));
  const box = await only(app);
  world.backend!.faults.release = new Error("the host is busy");
  await tool("box_release", { box: box.name });
  assert.equal((await app.boxes.find(box.id))?.state, "releasing");
  const refused = await tool("box_run", { box: box.name, command: "true" });
  assert.ok(isError(refused));
  assert.equal(text(refused), `Box ${box.name} is being released. box_status gives its state.`);
});

test("an agent holding one of the user's machines is told only the user releases it, and box_release refuses it", async (t) => {
  const { harness, app, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  assert.ok(!isError(await tool("box_acquire", {})));
  const held = await only(app);
  await app.boxes.update(held, () => ({ usersMachine: true }));
  const warning = /It is one of the user's machines\. Releasing it deletes it and its disk, and box_release refuses it: only the user releases it\./;

  const configuration = JSON.stringify(await harness.behavior.resolveAgentConfiguration({ threadId: THREAD, projectId: PROJECT } as never));
  assert.match(configuration, /one of the user's machines transferred to the thread, which only the user releases/);
  assert.match(configuration, /Refused for one of the user's machines transferred to this thread, which only the user releases\./);
  assert.doesNotMatch(configuration, /transfer it back|goes back with box_transfer|back with box_transfer/);

  const status = text(await tool("box_status", { box: held.name }));
  assert.match(status, warning);
  assert.doesNotMatch(status, /box_transfer|transfer it back/);
  assert.doesNotMatch(status, /Call box_release/);

  const refused = await tool("box_release", { box: held.name });
  assert.ok(isError(refused), text(refused));
  assert.match(text(refused), new RegExp(`Box ${held.name} is one of the user's machines, transferred to this thread\\. Releasing it deletes it and its disk, so box_release does not release it: only the user releases it, from the Boxes page\\.`));
  assert.doesNotMatch(text(refused), /its owner releases or stops it|bb box release|box_transfer|transfer it back/);
  assert.equal((await app.boxes.find(held.id))?.state, "ready", "the box is not released");

  const stopped = text(await tool("box_stop", { box: held.name }));
  assert.match(stopped, warning);
  assert.doesNotMatch(stopped, /box_release if you do not|box_transfer|transfer it back/);
  const stoppedStatus = text(await tool("box_status", { box: held.name }));
  assert.match(stoppedStatus, warning);
  assert.doesNotMatch(stoppedStatus, /box_transfer|transfer it back/);

  await app.boxes.update(held, () => ({ state: "failed", error: "It broke." }));
  const failedStatus = text(await tool("box_status", { box: held.name }));
  assert.match(failedStatus, /It is one of the user's machines: only the user releases it\./);
  assert.doesNotMatch(failedStatus, /box_release/);

  for (const state of ["failed", "gone"] as const) {
    await app.boxes.update(held, () => ({ state }));
    for (const [name, input] of [
      ["box_run", { box: held.name, command: "true" }],
      ["box_start", { box: held.name }],
      ["box_transfer", { box: held.name, to: "machines" }],
      ["box_release", { box: held.name }],
    ] as const) {
      const said = await tool(name, input);
      assert.ok(isError(said), `${state} ${name}: ${text(said)}`);
      assert.match(text(said), /only the user releases it/, `${state} ${name}: ${text(said)}`);
      assert.doesNotMatch(text(said), /Next:/, `${state} ${name}: ${text(said)}`);
      assert.doesNotMatch(text(said), /Release it|transfer it back|its owner releases/, `${state} ${name}: ${text(said)}`);
    }
  }
});

test("a run that times out says how to start a long job in the box's own shell", async (t) => {
  for (const [kind, options, background] of [
    ["linux", {}, "nohup <cmd> >job.log 2>&1 &"],
    ["windows", { kinds: [FAKE_WINDOWS_KIND], shell: FAKE_PWSH }, "Start-Detached { <cmd> } job.log"],
  ] as const) {
    const { harness, tool } = await start({ "fake-enabled": true }, options);
    t.after(() => harness.lifecycle.dispose());
    const name = /Box (\S+) \(/.exec(text(await tool("box_acquire", { kind })))![1]!;
    const ran = await tool("box_run", { box: name, command: "sleep 5", timeout_seconds: 1 });
    assert.equal(isError(ran), true);
    assert.ok(text(ran).endsWith(`Next: timeout_seconds takes up to 3600 s. A job started in the background with ${background} keeps running.`), text(ran));
  }
});

test("a deploy lets box_run's commands finish and takes no new ones, and a command still running goes on as a job (#405)", async (t) => {
  const { harness, app, tool } = await start({ "fake-enabled": true, "enrol-boxes": false }, { drainMs: 1_500 });
  let disposing: Promise<void> | null = null;
  t.after(() => disposing ?? harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  const home = /stdout:\n(.*)\n/.exec(text(await tool("box_run", { box: box.name, command: "pwd" })))![1]!;

  // As BB updates a plugin: it aborts the tool calls, then runs the dispose hooks.
  const deploy = new AbortController();
  const call = (command: string) => harness.behavior.callAgentTool("box_run", { box: box.name, command }, { threadId: THREAD, projectId: PROJECT, signal: deploy.signal });
  const short = call("sleep 0.5; echo short");
  const long = call("echo long; sleep 3; exit 4");
  await new Promise((resolve) => setTimeout(resolve, 200));
  deploy.abort("plugin-disposed");
  disposing = harness.lifecycle.dispose();

  const refused = await tool("box_run", { box: box.name, command: "echo new" });
  assert.equal(isError(refused), true);
  assert.equal(text(refused), "BB Box is restarting, as for an update, and takes no new commands until it is back, usually within seconds.\n\nNext: box_run takes new commands once BB Box is back.");
  const finished = await short;
  assert.equal(isError(finished), false, text(finished));
  assert.match(text(finished), /^Exit code 0 in box .*\n\nstdout:\nshort\n/);

  const stopped = await long;
  assert.equal(isError(stopped), true);
  const job = /It goes on there as job ([0-9a-f]{12})\./.exec(text(stopped))?.[1];
  assert.ok(job, text(stopped));
  assert.ok(text(stopped).endsWith(`Next: box_job with box "${box.name}" and job "${job}" gives its exit code and output once it ends. BB Box is usually back within seconds, and until then the box may not answer.`), text(stopped));
  await disposing;
  assert.equal(readFileSync(join(home, ".local/state/bb-box/jobs", job, "out"), "utf8"), "long\n", "the command's output is in the box");
});

test("box_run returns before BB ends a tool call: a Linux command goes on as a job with its output so far, and a Windows one as a job too (#486, #414)", async (t) => {
  const linux = await start({ "fake-enabled": true, "enrol-boxes": false }, { runWaitMs: 1_000 });
  t.after(() => linux.harness.lifecycle.dispose());
  await linux.tool("box_acquire", {});
  const box = await only(linux.app);
  const long = await linux.tool("box_run", { box: box.name, command: "echo started; sleep 2; echo finished", timeout_seconds: 600 });
  assert.equal(isError(long), false, text(long));
  const job = /as job ([0-9a-f]{12})/.exec(text(long))?.[1];
  assert.ok(job, text(long));
  assert.match(text(long), /^The command still runs in box \S+ after 1 s, and goes on there as job [0-9a-f]{12}: BB ends a tool call at about five minutes, so box_run returns before then\. The end of its output so far:\n\nstdout:\nstarted\n/);
  await until("the job to end", async () => /ended with exit code 0/.test(text(await linux.tool("box_job", { box: box.name, job: job! }))));
  // A short command is answered as before.
  assert.match(text(await linux.tool("box_run", { box: box.name, command: "echo quick" })), /^Exit code 0/);

  const windows = await start({ "fake-enabled": true, "enrol-boxes": false }, { kinds: [FAKE_WINDOWS_KIND], shell: FAKE_PWSH, runWaitMs: 1_000 });
  t.after(() => windows.harness.lifecycle.dispose());
  const name = /Box (\S+) \(/.exec(text(await windows.tool("box_acquire", { kind: "windows" })))![1]!;
  // The fake's PowerShell cannot run a job, but its runner's command waits as a Windows box's does.
  const detached = await windows.tool("box_run", { box: name, command: "Start-Sleep 5", timeout_seconds: 600 });
  assert.equal(isError(detached), false, text(detached));
  assert.match(text(detached), /^The command still runs in box \S+ after 1 s, and goes on there as job [0-9a-f]{12}: BB ends a tool call at about five minutes/);

  const missingShell = join(tempDir("missing-job-shell"), "pwsh");
  const startedMarker = join(tempDir("missing-job-marker"), "started");
  writeFileSync(
    missingShell,
    `#!/bin/sh
case "$2" in
  *"exit 4"*) exit 3 ;;
  *) sleep 2; echo late > '${startedMarker}'; exit 0 ;;
esac
`,
    { mode: 0o755 },
  );
  const missing = await start({ "fake-enabled": true, "enrol-boxes": false }, { kinds: [FAKE_WINDOWS_KIND], shell: missingShell, runWaitMs: 300 });
  t.after(() => missing.harness.lifecycle.dispose());
  const missingName = /Box (\S+) \(/.exec(text(await missing.tool("box_acquire", { kind: "windows" })))![1]!;
  const noJob = await missing.tool("box_run", { box: missingName, command: "Write-Output hi", timeout_seconds: 600 });
  assert.equal(isError(noJob), true, text(noJob));
  assert.match(text(noJob), /^The command did not finish within 0 s, and box \S+ has no job [0-9a-f]{12}\./);
  assert.doesNotMatch(text(noJob), /still runs|goes on there as job/);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(existsSync(startedMarker), false);

  const silentShell = join(tempDir("silent-job-shell"), "pwsh");
  writeFileSync(
    silentShell,
    `#!/bin/sh
case "$2" in
  *"exit 4"*) exit 1 ;;
  *) sleep 5; exit 0 ;;
esac
`,
    { mode: 0o755 },
  );
  const silent = await start({ "fake-enabled": true, "enrol-boxes": false }, { kinds: [FAKE_WINDOWS_KIND], shell: silentShell, runWaitMs: 300 });
  t.after(() => silent.harness.lifecycle.dispose());
  const silentName = /Box (\S+) \(/.exec(text(await silent.tool("box_acquire", { kind: "windows" })))![1]!;
  const unknown = await silent.tool("box_run", { box: silentName, command: "Write-Output hi", timeout_seconds: 600 });
  assert.equal(isError(unknown), true, text(unknown));
  assert.match(text(unknown), /^Box \S+ did not answer after 0 s, so BB Box does not know whether the command still runs there as job [0-9a-f]{12}\./);
  assert.doesNotMatch(text(unknown), /^The command still runs/);
});

test("box_run surfaces a failed Windows staging SshError as what it is for both an in-box stall and the 60 s client limit without marking the box unreachable or claiming a job goes on", async (t) => {
  assert.equal(STAGE_TIMEOUT_MS, 60_000);
  const longCommand = `Write-Output '${"x".repeat(30_000)}'`;

  const host = "192.0.2.88";
  const stallCase = fakeSsh({ share: true });
  t.after(() => stallCase.ssh.dispose());
  stallCase.windows(host);
  stallCase.powershell(host, "#!/bin/sh\necho ok\n");
  mkdirSync(join(stallCase.dir, "stage-override"), { recursive: true });
  const stallOverride = join(stallCase.dir, "stage-override", host);
  writeFileSync(stallOverride, "#!/bin/sh\necho 'bb-box: the command did not run: no input arrived within 30 s.' >&2\nexit 1\n", { mode: 0o755 });

  const stallPlugin = await start({ "fake-enabled": true, "enrol-boxes": false }, { kinds: [FAKE_WINDOWS_KIND], shell: FAKE_PWSH });
  t.after(() => stallPlugin.harness.lifecycle.dispose());
  const stallTransport = new SshTransport(stallCase.ssh, at(host), "windows");
  const stallOrig = stallPlugin.world.backend!.transports.bind(stallPlugin.world.backend!);
  stallPlugin.world.backend!.transports = async (guest, kind) => ({ ...(await stallOrig(guest, kind)), command: stallTransport });
  const stallBox = /Box (\S+) \(/.exec(text(await stallPlugin.tool("box_acquire", { kind: "windows" })))![1]!;

  const stalled = await stallPlugin.tool("box_run", { box: stallBox, command: longCommand });
  assert.equal(isError(stalled), true, text(stalled));
  assert.equal(
    text(stalled),
    "Running the command failed: The command did not run: no input arrived within 30 s.\n\nNext: box_status gives the box's state.",
  );
  assert.doesNotMatch(text(stalled), /unreachable|does not answer|still runs|goes on/i);
  const stallStatus = text(await stallPlugin.tool("box_status", { box: stallBox }));
  assert.match(stallStatus, /State: ready/);
  assert.doesNotMatch(stallStatus, /does not answer|unreachable/i);

  const timeoutCase = fakeSsh({ share: true, stageTimeoutMs: 400 });
  t.after(() => timeoutCase.ssh.dispose());
  timeoutCase.windows(host);
  timeoutCase.powershell(host, "#!/bin/sh\necho ok\n");
  mkdirSync(join(timeoutCase.dir, "stage-override"), { recursive: true });
  const timeoutOverride = join(timeoutCase.dir, "stage-override", host);
  writeFileSync(timeoutOverride, "#!/bin/sh\nsleep 5\n", { mode: 0o755 });

  const timeoutPlugin = await start({ "fake-enabled": true, "enrol-boxes": false }, { kinds: [FAKE_WINDOWS_KIND], shell: FAKE_PWSH });
  t.after(() => timeoutPlugin.harness.lifecycle.dispose());
  const timeoutTransport = new SshTransport(timeoutCase.ssh, at(host), "windows");
  const timeoutOrig = timeoutPlugin.world.backend!.transports.bind(timeoutPlugin.world.backend!);
  timeoutPlugin.world.backend!.transports = async (guest, kind) => ({ ...(await timeoutOrig(guest, kind)), command: timeoutTransport });
  const timeoutBox = /Box (\S+) \(/.exec(text(await timeoutPlugin.tool("box_acquire", { kind: "windows" })))![1]!;

  const timedOut = await timeoutPlugin.tool("box_run", { box: timeoutBox, command: longCommand });
  assert.equal(isError(timedOut), true, text(timedOut));
  assert.equal(
    text(timedOut),
    "Running the command failed: The command did not run: sending its text to the box timed out after 1 s.\n\nNext: box_status gives the box's state.",
  );
  assert.doesNotMatch(text(timedOut), /unreachable|does not answer|still runs|goes on/i);
  const timeoutStatus = text(await timeoutPlugin.tool("box_status", { box: timeoutBox }));
  assert.match(timeoutStatus, /State: ready/);
  assert.doesNotMatch(timeoutStatus, /does not answer|unreachable/i);

  rmSync(timeoutOverride);
  const recovered = await timeoutPlugin.tool("box_run", { box: timeoutBox, command: "Write-Output ok" });
  assert.equal(isError(recovered), false, text(recovered));
  assert.match(text(recovered), /^Exit code 0/);

  writeFileSync(timeoutOverride, "#!/bin/sh\necho 'Connection reset by peer' >&2\nexit 255\n", { mode: 0o755 });
  const beforeResetLog = timeoutCase.log().filter((entry) => !entry.control).length;
  const reset = await timeoutPlugin.tool("box_run", { box: timeoutBox, command: longCommand });
  assert.equal(isError(reset), true, text(reset));
  assert.equal(
    text(reset),
    "Running the command failed: The command did not run: Connection reset by peer\n\nNext: box_status gives the box's state.",
  );
  assert.doesNotMatch(text(reset), /Exit code 255|unreachable|does not answer|still runs|goes on/i);
  const resetLog = timeoutCase.log().filter((entry) => !entry.control).slice(beforeResetLog);
  assert.equal(resetLog.length, 3, "one failed staging call, one staged removal and one probe, with no staged execution");
  assert.equal(resetLog.filter((entry) => entry.command.includes("foreach($n in @(")).length, 1);
  assert.ok(resetLog.every((entry) => !entry.command.includes("ReadAllText")));
  const resetStatus = text(await timeoutPlugin.tool("box_status", { box: timeoutBox }));
  assert.match(resetStatus, /State: ready/);
  assert.doesNotMatch(resetStatus, /does not answer|unreachable/i);
});

test("box_run on a silent link bounds the post-270 s job check well before BB's 300 s limit, also when the link drops just before 270 s", async (t) => {
  const silentPlugin = await start({ "fake-enabled": true, "enrol-boxes": false }, { kinds: [FAKE_WINDOWS_KIND], shell: FAKE_PWSH });
  t.after(async () => {
    t.mock.timers.reset();
    await silentPlugin.harness.lifecycle.dispose();
  });
  const boxName = /Box (\S+) \(/.exec(text(await silentPlugin.tool("box_acquire", { kind: "windows" })))![1]!;
  const silentOrig = silentPlugin.world.backend!.transports.bind(silentPlugin.world.backend!);
  const calls: Array<{ timeoutMs: number | undefined; aborted: boolean }> = [];
  let mode: "silent" | "cut-before-270" = "silent";
  let powerCalls = 0;
  let onCall: (() => void) | null = null;
  let onPower: (() => void) | null = null;
  const nextCall = () => new Promise<void>((resolve) => {
    onCall = resolve;
  });
  const nextPower = () => new Promise<void>((resolve) => {
    onPower = resolve;
  });
  const backend: Backend = silentPlugin.world.backend!;
  const origPower = backend.power.bind(backend);
  backend.power = async (guest, signal) => {
    powerCalls += 1;
    onPower?.();
    onPower = null;
    if (mode !== "cut-before-270") return origPower(guest, signal);
    return new Promise((_resolve, reject) => {
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  silentPlugin.world.backend!.transports = async (guest, kind) => {
    const base = await silentOrig(guest, kind);
    return {
      ...base,
      command: {
        ...base.command!,
        run: async (_script, options = {}) => {
          const entry = { timeoutMs: options.timeoutMs, aborted: false };
          calls.push(entry);
          const callIndex = calls.length;
          onCall?.();
          onCall = null;
          return new Promise((resolve, reject) => {
            const onAbort = () => {
              entry.aborted = true;
              reject(options.signal!.reason);
            };
            if (options.signal?.aborted) {
              onAbort();
              return;
            }
            options.signal?.addEventListener("abort", onAbort, { once: true });
            if (mode === "cut-before-270" && callIndex === 1) {
              setTimeout(() => {
                options.signal?.removeEventListener("abort", onAbort);
                reject(new TransportError("unreachable", "The box did not answer on SSH."));
              }, RUN_WAIT_MS - 2_000);
              return;
            }
            if (options.timeoutMs !== undefined) {
              setTimeout(() => {
                options.signal?.removeEventListener("abort", onAbort);
                resolve({ exitCode: null, stdout: "", stderr: "", timedOut: true, durationMs: options.timeoutMs!, truncated: false });
              }, options.timeoutMs);
            }
          });
        },
      },
    };
  };

  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  assert.equal(DETACHED_JOB_CHECK_MS, 15_000);

  let settledAt: number | null = null;
  let answer: PluginAgentToolResult | null = null;
  const startedFirst = nextCall();
  const firstRun = silentPlugin.tool("box_run", { box: boxName, command: "Start-Sleep 600", timeout_seconds: 600 }).then((result) => {
    settledAt = Date.now() - 1_000_000;
    answer = result;
    return result;
  });
  await startedFirst;
  const startedJobCheck = nextCall();
  t.mock.timers.tick(RUN_WAIT_MS);
  await startedJobCheck;
  assert.equal(settledAt, null);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.timeoutMs, DETACHED_JOB_CHECK_MS);
  t.mock.timers.tick(DETACHED_JOB_CHECK_MS - 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settledAt, null);
  t.mock.timers.tick(1);
  await firstRun;
  assert.equal(settledAt, 285_000);
  assert.equal(settledAt, RUN_WAIT_MS + DETACHED_JOB_CHECK_MS);
  assert.ok(settledAt! < 290_000, `settled at ${settledAt} ms`);
  assert.equal(calls[1]!.aborted, true);
  assert.equal(isError(answer!), true, text(answer!));
  assert.match(text(answer!), /^Box \S+ did not answer after 270 s, so BB Box does not know whether the command still runs there as job [0-9a-f]{12}\./);

  calls.length = 0;
  powerCalls = 0;
  mode = "cut-before-270";
  const secondStart = Date.now();
  settledAt = null;
  answer = null;
  const startedSecond = nextCall();
  const secondRun = silentPlugin.tool("box_run", { box: boxName, command: "Start-Sleep 600", timeout_seconds: 600 }).then((result) => {
    settledAt = Date.now() - secondStart;
    answer = result;
    return result;
  });
  await startedSecond;
  const startedPower = nextPower();
  t.mock.timers.tick(RUN_WAIT_MS - 2_000);
  await startedPower;
  assert.equal(powerCalls, 1);
  assert.equal(settledAt, null);
  const startedSecondJobCheck = nextCall();
  t.mock.timers.tick(2_000);
  await startedSecondJobCheck;
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.timeoutMs, DETACHED_JOB_CHECK_MS);
  t.mock.timers.tick(DETACHED_JOB_CHECK_MS);
  await secondRun;
  assert.equal(settledAt, 285_000);
  assert.equal(settledAt, RUN_WAIT_MS + DETACHED_JOB_CHECK_MS);
  assert.ok(settledAt! < 290_000, `settled at ${settledAt} ms`);
  assert.equal(isError(answer!), true, text(answer!));
  assert.match(text(answer!), /^Box \S+ did not answer after 270 s, so BB Box does not know whether the command still runs there as job [0-9a-f]{12}\./);
  t.mock.timers.reset();
});

test("a command whose box stops answering as BB Box stops for a deploy, as a Docker box on a BB machine does when BB stops the relay first, names its job (#415)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true, "enrol-boxes": false }, { drainMs: 1_500 });
  let disposing: Promise<void> | null = null;
  t.after(() => disposing ?? harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  const deploy = new AbortController();
  const long = harness.behavior.callAgentTool("box_run", { box: box.name, command: "echo long; sleep 5" }, { threadId: THREAD, projectId: PROJECT, signal: deploy.signal });
  await new Promise((resolve) => setTimeout(resolve, 300));
  // BB stops BB Box's worker on the machine, and the relay with it, then aborts the calls and runs the dispose hooks.
  world.backend!.loseCommands(box.guest!.ref);
  await new Promise((resolve) => setTimeout(resolve, 500));
  deploy.abort("plugin-disposed");
  disposing = harness.lifecycle.dispose();
  const answer = await long;
  assert.equal(isError(answer), true);
  const job = /It may go on there as job ([0-9a-f]{12})\./.exec(text(answer))?.[1];
  assert.ok(job, text(answer));
  assert.ok(text(answer).endsWith(`Next: box_job with box "${box.name}" and job "${job}" gives its exit code and output once it ends. BB Box is usually back within seconds, and until then the box may not answer.`), text(answer));
});

test("box_job gives a job's output while it runs and its exit code once it ends, and the box's next command removes it (#405)", async (t) => {
  const { harness, app, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  const home = /stdout:\n(.*)\n/.exec(text(await tool("box_run", { box: box.name, command: "pwd" })))![1]!;
  const job = "0123456789ab";
  const dir = join(home, ".local/state/bb-box/jobs", job);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "out"), "building\n");
  writeFileSync(join(dir, "err"), "");

  const running = await tool("box_job", { box: box.name, job });
  assert.equal(isError(running), false, text(running));
  assert.equal(text(running), `Job ${job} is still running in box ${box.name}. The end of its output so far:\n\nstdout:\nbuilding\n\n\nNext: box_job gives its exit code and output once it ends.`);

  writeFileSync(join(dir, "out"), "building\nbuilt\n");
  writeFileSync(join(dir, "err"), "a warning\n");
  writeFileSync(join(dir, "status"), "0\n");
  const ended = await tool("box_job", { box: box.name, job });
  assert.equal(text(ended), `Job ${job} ended with exit code 0 in box ${box.name}.\n\nstdout:\nbuilding\nbuilt\n\n\nstderr:\na warning\n\n\nNext: box_run runs more commands in it.`);
  assert.ok(existsSync(dir), "kept until BB Box's next command");
  assert.match(text(await tool("box_run", { box: box.name, command: "true" })), /Exit code 0/);
  assert.equal(existsSync(dir), false);

  const gone = await tool("box_job", { box: box.name, job });
  assert.equal(isError(gone), true);
  assert.match(text(gone), new RegExp(`^Box ${box.name} has no job ${job}: its result was read already, or it ended more than 7 days ago\\.`));
  await assert.rejects(tool("box_job", { box: box.name, job: "../../x" }));
});

test("box_run says truncated output keeps the first and last 16 KiB of each stream", async (t) => {
  const { harness, app, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  const answer = text(await tool("box_run", { box: box.name, command: "yes a | head -c 40000" }));
  assert.match(answer, /Output was cut to the first and last 16 KiB of each stream\./);
});

test("boxes.run passes maxOutputBytes to the job script and uses the default when omitted", async (t) => {
  const { harness, app, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  const larger = await app.boxes.run(box.threadId, box.id, "yes b | head -c 150000", { maxOutputBytes: 256 * 1024, job: "0123456789ab", waitForEnrolment: false });
  assert.equal(larger.result.truncated, false);
  assert.equal(larger.result.stdout.length, 150_000);
  const defaultUnder = await app.boxes.run(box.threadId, box.id, "yes c | head -c 100000", { job: "0123456789ac", waitForEnrolment: false });
  assert.equal(defaultUnder.result.truncated, false);
  assert.equal(defaultUnder.result.stdout.length, 100_000);
  const defaultOver = await app.boxes.run(box.threadId, box.id, "yes d | head -c 140000", { job: "0123456789ad", waitForEnrolment: false });
  assert.equal(defaultOver.result.truncated, true);
  assert.equal(defaultOver.result.stdout.length, 128 * 1024 + "\n[... output truncated ...]\n".length);
});

test("files for every box go into a Linux box's home as it joins BB, mode 600, into running boxes when they change, and into a stopped one as it starts, never into a log (#455)", async (t) => {
  const { harness, app, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const SECRET = '{"providers":{"example":{"apiKey":"sk-secret-value"}}}';
  const before = app.configuration.exported();
  const set = await app.configuration.apply({ ...before, general: { ...before.general, files: [{ path: ".pi/agent/models.json", content: SECRET }] } }, before.revision);
  assert.ok(set.ok, JSON.stringify(set.ok ? null : set));
  assert.ok(!JSON.stringify(set).includes("sk-secret-value"), "the answer to the write says only that it is set");

  await tool("box_acquire", {});
  const box = await only(app);
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  const home = /stdout:\n(.*)\n/.exec(text(await tool("box_run", { box: box.name, command: "pwd" })))![1]!;
  const file = join(home, ".pi", "agent", "models.json");
  await until("the file in the box", async () => existsSync(file) && readFileSync(file, "utf8") === SECRET);
  assert.equal(statSync(file).mode & 0o777, 0o600, "the box user's alone");

  // A change of the content reaches the running box.
  const now = app.configuration.exported();
  await app.configuration.apply({ ...now, general: { ...now.general, files: [{ path: ".pi/agent/models.json", content: "{}" }] } }, now.revision);
  await until("the new content", async () => readFileSync(file, "utf8") === "{}");

  // A box stopped through a change gets it as it starts again.
  await tool("box_stop", { box: box.name });
  const then = app.configuration.exported();
  await app.configuration.apply({ ...then, general: { ...then.general, files: [{ path: ".pi/agent/models.json", content: "[]" }] } }, then.revision);
  assert.equal(readFileSync(file, "utf8"), "{}", "nothing goes into a stopped box");
  const started = await tool("box_start", { box: box.name });
  assert.ok(!isError(started), text(started));
  await until("the content as it starts", async () => readFileSync(file, "utf8") === "[]");

  const doctor = await app.doctor();
  const section = doctor.sections.find((candidate) => candidate.title === "Files for every box");
  assert.match(section?.report.checks[0]?.detail ?? "", new RegExp(`^1 file set; the last write, into box ${box.name} at .+ UTC, worked\\.$`));
  const logs = harness.inspection.logEntries.map((entry) => entry.message).join("\n");
  assert.ok(!logs.includes("sk-secret-value") && !JSON.stringify(doctor).includes("sk-secret-value"), "no log or doctor line holds the content");
});

test("box_copy takes relative paths under the workspace and the box user's home, and names files after their source", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);

  mkdirSync(join(world.workspace, "src"));
  writeFileSync(join(world.workspace, "src", "notes.txt"), "notes\n");
  assert.match(text(await tool("box_copy", { box: box.name, direction: "to_box", from: "src/notes.txt" })), /to notes.txt in box/);
  assert.match(text(await tool("box_copy", { box: box.name, direction: "to_box", from: join(world.workspace, "src/notes.txt"), to: "~/deep/copy.txt" })), /to deep\/copy.txt in box/);
  assert.match(text(await tool("box_run", { box: box.name, command: "cat notes.txt deep/copy.txt > both.txt" })), /Exit code 0/);

  const out = await tool("box_copy", { box: box.name, direction: "from_box", from: "~/both.txt" });
  assert.ok(!isError(out), text(out));
  assert.equal(readFileSync(join(world.workspace, "both.txt"), "utf8"), "notes\nnotes\n");
  await tool("box_copy", { box: box.name, direction: "from_box", from: "both.txt", to: join(world.root, "outside.txt") });
  assert.equal(readFileSync(join(world.root, "outside.txt"), "utf8"), "notes\nnotes\n");
});

test("box_record records a Linux desktop, and stop puts the clip and a page that plays it beside it in the thread's storage, with the line to show it (059)", { skip: process.platform !== "linux" && "needs GNU stat" }, async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  const saved = process.env.PATH;
  process.env.PATH = `${fakeFfmpeg()}:${saved}`;
  t.after(() => (process.env.PATH = saved));

  await tool("box_acquire", { kind: "linux" });
  const server = await only(app);
  const refused = await tool("box_record", { box: server.name, action: "start" });
  assert.ok(isError(refused));
  assert.match(text(refused), /has no desktop to record\./);
  await tool("box_release", { box: server.name });

  await tool("box_acquire", { kind: "linux-desktop" });
  const desktop = (await app.boxes.list(THREAD)).find((box) => box.kind === "linux-desktop")!;
  // The fake's desktop has no display.env, so it is not running.
  assert.match(text(await tool("box_record", { box: desktop.name, action: "start" })), /desktop is not running/);
  const none = await tool("box_record", { box: desktop.name, action: "stop" });
  assert.ok(isError(none));
  assert.match(text(none), /has no recording\./);

  // A recording that ended at its limit, as the box leaves it.
  await tool("box_run", { box: desktop.name, command: "mkdir -p .local/state/bb-box/recording && echo capture > .local/state/bb-box/recording/capture.mkv" });
  const stopped = await tool("box_record", { box: desktop.name, action: "stop", speed: 2 });
  assert.ok(!isError(stopped), text(stopped));
  const said = text(stopped);
  const name = /\$BB_THREAD_STORAGE\/(recordings\/[^ ]+)\.mp4/.exec(said)?.[1];
  assert.ok(name, said);
  assert.match(said, /^Recorded box \S+: a 4\.2 s clip of 10\.0 s recorded, 6\.0 s of idle stretches cut, played 2x, 1280x720, 1 KB, framed\. It reached the 5-minute limit/);
  assert.match(said, /Making it took \d+\.\d s: \d+\.\d s to stop and find the idle stretches, \d+\.\d s to plan, \d+\.\d s to draw the pills, \d+\.\d s to draw the rest and encode, and \d+\.\d s to copy it here\./, "what each part of the stop cost");
  assert.ok(said.includes(`::inline-vis{source="thread-storage" file="${name}.html" height="368"}`), said);
  assert.equal(readFileSync(join(world.storage, `${name}.mp4`), "utf8"), "mp4data");
  assert.ok(readFileSync(join(world.storage, `${name}.html`), "utf8").includes(`<video id="clip" src="${name.split("/").pop()}.mp4"`));
  assert.match(said, /, shows the clip in this thread only:/);

  // A child thread's recording: its parent, and the parent's parent, get a copy, as a parent passes on its child's
  // report with the line, which shows a file of the storage folder of the thread it is in.
  const parents = [join(world.root, "thread-storage", "thr_parent"), join(world.root, "thread-storage", "thr_grand")];
  world.storages.set("thr_parent", parents[0]!);
  world.storages.set("thr_grand", parents[1]!);
  world.threads.set(THREAD, { ...world.threads.get(THREAD)!, parentThreadId: "thr_parent" });
  world.threads.set("thr_parent", makeThreadResponse({ id: "thr_parent", projectId: PROJECT, parentThreadId: "thr_grand" }));
  world.threads.set("thr_grand", makeThreadResponse({ id: "thr_grand", projectId: PROJECT }));
  await tool("box_run", { box: desktop.name, command: "mkdir -p .local/state/bb-box/recording && echo capture > .local/state/bb-box/recording/capture.mkv" });
  const child = text(await tool("box_record", { box: desktop.name, action: "stop" }));
  const clip = /\$BB_THREAD_STORAGE\/(recordings\/[^ ,]+)\.mp4/.exec(child)?.[1];
  assert.ok(clip, child);
  assert.match(child, /and in the storage folder of its parent threads, 2 of them\./);
  assert.match(child, /, shows the clip in this thread and in its parent threads, which have a copy, so a parent can pass the line on:/);
  for (const folder of [world.storage, ...parents]) {
    assert.equal(readFileSync(join(folder, `${clip}.mp4`), "utf8"), "mp4data", folder);
    assert.ok(readFileSync(join(folder, `${clip}.html`), "utf8").includes(`<video id="clip" src="${clip!.split("/").pop()}.mp4"`), folder);
  }

  assert.match(text(await tool("box_record", { box: desktop.name, action: "step", text: "Too early" })), /is not recording\./);
  assert.match(text(await tool("box_record", { box: desktop.name, action: "step" })), /Give text with step/);
  assert.match(text(await tool("box_record", { box: desktop.name, action: "result", text: "Saw it" })), /Give passed with result/);
  await tool("box_run", { box: desktop.name, command: "d=.local/state/bb-box/recording; mkdir -p $d && echo capture > $d/capture.mkv && date +%s.000 > $d/start && { setsid sleep 30 >/dev/null 2>&1 & echo $! > $d/pid; }" });
  assert.match(text(await tool("box_record", { box: desktop.name, action: "step", text: "It keeps the draft when saving fails" })), /^Captioned the next step: ▶ It keeps the draft when saving fails/);
  assert.match(text(await tool("box_record", { box: desktop.name, action: "result", passed: false, text: "The editor closed and lost it" })), /^Captioned the result: ✗ The editor closed and lost it/);
  const captioned = text(await tool("box_record", { box: desktop.name, action: "stop" }));
  assert.match(captioned, /, 1 step captioned, 1 failed\./, captioned);
  const page = /\$BB_THREAD_STORAGE\/(recordings\/[^ ,]+)\.mp4/.exec(captioned)?.[1];
  const html = readFileSync(join(world.storage, `${page}.html`), "utf8");
  assert.match(html, /▶<\/span> It keeps the draft when saving fails<br><span style="color:#ff453a">✗<\/span> The editor closed and lost it/);
  assert.ok(captioned.includes(`file="${page}.html" height="430"`), captioned);
});

test("box_record on an ios box records its device, not the host's desktop: framed, turned and captioned, with no viewer open (063, 7.4)", { skip: (spawnSync("ffmpeg", ["-version"]).status !== 0 || process.platform !== "linux") && "needs ffmpeg with drawtext" }, async (t) => {
  const offer = testDeviceOffer("ios");
  const kind: BoxKind = { ...FAKE_KINDS[0]!, id: "ios", label: "iOS Simulator", capabilities: { ...FAKE_KINDS[0]!.capabilities, displays: [DEVICE_DISPLAY], device: { ...offer, devices: offer.devices.map((device) => ({ ...device, native: "phone" })) } as never } };
  const { harness, app, world, tool } = await start(undefined, { kinds: [kind] });
  t.after(() => harness.lifecycle.dispose());
  assert.ok(!isError(await tool("box_acquire", { kind: "ios" })));
  const phone = await only(app);
  const home = /stdout:\n(\S+)/.exec(text(await tool("box_run", { box: phone.name, command: "pwd" })))![1]!;
  const paths = devicePaths(home);
  const server = new DeviceServer({ paths, platform: "ios", devices: offer.devices as OfferedDevices, driver: new TestDriver("ios"), version: DEVICE_SERVER_VERSION });
  await server.start();
  t.after(() => server.stop());
  for (let tries = 0; server.state.power.is !== "booted" && tries < 200; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
  const socket = connect(paths.socket);
  await new Promise((resolve) => socket.once("connect", resolve));
  const web = Duplex.toWeb(socket);
  const control = await DeviceLink.open({ readable: web.readable as ReadableStream<Uint8Array>, writable: web.writable as WritableStream<Uint8Array>, close: async () => void socket.destroy() }, { role: "control", started: 1, instance: "test" });
  t.after(() => control.close());
  Object.assign(app.devices, { recorded: () => undefined, record: (_box: unknown, request: never) => control.request(request) });

  assert.match(text(await tool("box_record", { box: phone.name, action: "stop" })), /has no recording\./);
  const started = text(await tool("box_record", { box: phone.name, action: "start" }));
  assert.match(started, /^Recording box \S+'s device, the iPhone 18 Pro, for at most 5 minutes\. Only the device's own screen is recorded/);
  assert.ok(isError(await tool("box_record", { box: phone.name, action: "start" })));
  assert.match(text(await tool("box_record", { box: phone.name, action: "step", text: "It turns right" })), /^Captioned the next step: ▶ It turns right/);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal((await control.request({ type: "control", control: { action: "rotate", turn: "right" } })).ok, true);
  assert.match(text(await tool("box_record", { box: phone.name, action: "result", passed: true, text: "Turned right" })), /^Captioned the result: ✓ Turned right/);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const stopped = text(await tool("box_record", { box: phone.name, action: "stop" }));
  assert.match(stopped, /^Recorded box \S+'s device: a \d+\.\d s clip of \d+\.\d s recorded, .*1280x\d+, \d+ KB, 1 step captioned\./, stopped);
  const clip = /\$BB_THREAD_STORAGE\/(recordings\/[^ ,]+)\.mp4/.exec(stopped)?.[1];
  assert.ok(clip, stopped);
  assert.equal(readFileSync(join(world.storage, `${clip}.mp4`)).subarray(4, 8).toString("latin1"), "ftyp");
  assert.match(text(await tool("box_record", { box: phone.name, action: "step", text: "Late" })), /is not recording\./);
});

function hostWithoutFitFfmpeg(): string {
  const bin = tempDir("no-fit-ffmpeg");
  writeFileSync(join(bin, "ffmpeg"), "#!/bin/sh\ncase \"$*\" in *-filters*) printf ' TS overlay V->V\\n TS geq V->V\\n .. freezedetect V->V\\n .. tpad V->V\\n' ;; *-encoders*) printf ' V....D libx264 H.264\\n' ;; esac\n");
  writeFileSync(join(bin, "ffprobe"), "#!/bin/sh\n");
  writeFileSync(join(bin, "curl"), "#!/bin/sh\necho 'curl: (6) Could not resolve host: github.com' >&2\nexit 6\n");
  for (const tool of ["ffmpeg", "ffprobe", "curl"]) chmodSync(join(bin, tool), 0o755);
  return bin;
}

test("box_record on a device box whose host cannot get an ffmpeg fit for a clip says so at the start, with the reason, before it records, and the doctor says it for the kind (063)", { skip: process.platform !== "linux" && "needs a Linux host to stand in for an Android one" }, async (t) => {
  const offer = testDeviceOffer("android");
  const kind: BoxKind = { ...FAKE_KINDS[0]!, id: "android", label: "Android emulator", capabilities: { ...FAKE_KINDS[0]!.capabilities, os: "linux", arch: "x86_64", displays: [DEVICE_DISPLAY], device: offer as never } };
  const { harness, app, tool } = await start(undefined, { kinds: [kind] });
  t.after(() => harness.lifecycle.dispose());
  const path = process.env.PATH;
  process.env.PATH = `${hostWithoutFitFfmpeg()}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  assert.ok(!isError(await tool("box_acquire", { kind: "android", device: "Pixel 8" })));
  const phone = await only(app);
  let recordings = 0;
  Object.assign(app.devices, { recorded: () => undefined, record: async () => ({ ok: true, state: null, id: String(++recordings) }) });

  const started = await tool("box_record", { box: phone.name, action: "start" });

  assert.ok(isError(started));
  assert.match(text(started), new RegExp(`^Box ${phone.name} cannot make a recording's clip yet: BB Box could not fetch https://github\\.com/BtbN/FFmpeg-Builds/\\S+linux64-gpl-9\\.0\\.tar\\.xz: curl: \\(6\\) Could not resolve host: github\\.com\\. Check that the box can reach the internet, then start again\\.`), text(started));
  assert.equal(recordings, 0, "the device was not asked to record");

  const doctor = (await harness.behavior.callRpc("doctor", null)) as { sections: { title: string; report: { checks: { id: string; status: string; detail: string }[] } }[] };
  const check = doctor.sections.find((section) => section.title === "Recordings")?.report.checks.find((each) => each.id === "recording.android");
  assert.equal(check?.status, "warn");
  assert.match(check?.detail ?? "", /records the device's own screen, in its frame, with captioned steps and a step list\. It needs ffmpeg and ffprobe with libx264 and the overlay, geq, freezedetect, tpad, drawtext filters\. When the box has none fit, BB Box fetches ffmpeg 9\.0\.2 into the box user's home at its first recording, about 151 MB, and checks its SHA-256\./);
  assert.match(check?.detail ?? "", new RegExp(`In box ${phone.name}, at \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC: Box ${phone.name} cannot make a recording's clip yet`));
});

test("box_copy takes files in the thread's storage folder both ways, by its variable or its path (#482)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const { name } = await only(app);
  mkdirSync(join(world.storage, "prof"));
  writeFileSync(join(world.storage, "prof", "check.mjs"), "stored\n");

  const byPath = await tool("box_copy", { box: name, direction: "to_box", from: join(world.storage, "prof", "check.mjs") });
  assert.ok(!isError(byPath), text(byPath));
  assert.match(text(byPath), /\(7 bytes, SHA-256 [0-9a-f]{64}\) to check\.mjs in box/);
  assert.ok(!isError(await tool("box_copy", { box: name, direction: "to_box", from: "$BB_THREAD_STORAGE/prof/check.mjs", to: "again.mjs" })));
  assert.match(text(await tool("box_run", { box: name, command: "cat check.mjs again.mjs > both.txt" })), /Exit code 0/);

  const back = await tool("box_copy", { box: name, direction: "from_box", from: "both.txt", to: "${BB_THREAD_STORAGE}/out/both.txt" });
  assert.ok(!isError(back), text(back));
  assert.match(text(back), /in this thread's storage folder\./);
  assert.equal(readFileSync(join(world.storage, "out", "both.txt"), "utf8"), "stored\nstored\n");
  // A path in neither folder is still the workspace's, and BB refuses to read one outside it.
  writeFileSync(join(world.root, "other.txt"), "x");
  const outside = await tool("box_copy", { box: name, direction: "to_box", from: join(world.root, "other.txt") });
  assert.ok(isError(outside));
  assert.match(text(outside), /escapes read root/);
});

test("box_copy streams a file too large for BB's file API through the thread's machine, both ways, and checks its SHA-256 (#492)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  const saved = process.env.BB_SERVER_URL;
  process.env.BB_SERVER_URL = "https://bb.example.com";
  t.after(() => (saved === undefined ? delete process.env.BB_SERVER_URL : (process.env.BB_SERVER_URL = saved)));
  // BB Box's worker on the thread's machine, its WebSocket joined to BB Box's route in memory.
  const { urls, connectTo } = joined(() => app.files);
  const worker = experimental_createHostEntryHarness(hostEntry({ files: { connect: connectTo } }));
  t.after(() => worker.experimental_dispose());
  world.hostEntry = (method, _hostId, input) => (method === "file" ? worker.experimental_call("file", input as never) : { started: false, pid: null });
  await tool("box_acquire", {});
  const { name } = await only(app);
  const big = join(world.workspace, "setup.bin");
  const content = randomBytes(26 * 1024 * 1024);
  writeFileSync(big, content);
  const sha = createHash("sha256").update(content).digest("hex");

  const sent = await tool("box_copy", { box: name, direction: "to_box", from: big });
  assert.ok(!isError(sent), text(sent));
  assert.match(text(sent), new RegExp(`^Copied ${big} \\(${content.length} bytes, SHA-256 ${sha}\\) to setup\\.bin in box ${name}, streamed through the thread's machine\\.`));
  assert.match(urls[0]!, /^wss:\/\/bb\.example\.com\/api\/v1\/plugins\/bb-box\/http\/file-relay\?s=[0-9a-f]{32}$/);
  const inBox = text(await tool("box_run", { box: name, command: "sha256sum setup.bin; ls" }));
  assert.ok(inBox.includes(`${sha}  setup.bin\n`), inBox);
  assert.doesNotMatch(inBox, /bb-box-part/, "the part file took the file's place");

  const back = await tool("box_copy", { box: name, direction: "from_box", from: "setup.bin", to: "back.bin" });
  assert.ok(!isError(back), text(back));
  assert.match(text(back), new RegExp(`^Copied setup\\.bin \\(${content.length} bytes, SHA-256 ${sha}\\) from box ${name} to ${join(world.workspace, "back.bin")} in the workspace, streamed through the thread's machine\\.`));
  assert.equal(createHash("sha256").update(readFileSync(join(world.workspace, "back.bin"))).digest("hex"), sha);
  assert.ok(!existsSync(join(world.workspace, "back.bin.bb-box-part")));
  // The worker's lease goes once BB Box closes the link.
  await until("the lease to go", async () => worker.experimental_getRetainedWorkerLeaseCount() === 0);
});

test("a kind a backend changes by itself, as when a Mac reports Windows video ready after a restart, reaches the boxes made before (#916)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", { kind: "linux" });
  const box = await only(app);
  const kind = world.backend!.kinds().find((candidate) => candidate.id === box.kind)!;
  // The backend adds a display to the kind, as the Tart backend adds video once a Mac is ready, and says so.
  const video = { id: "video", protocol: "selkies", resizable: true } as const;
  world.backend!.offer(world.backend!.kinds().map((each) => (each.id === kind.id ? { ...each, capabilities: { ...each.capabilities, displays: [...each.capabilities.displays, video] } } : each)));
  world.contexts.at(-1)!.kindsChanged!();
  await until("the box to take the kind's displays", async () => (await app.boxes.find(box.id))?.capabilities.displays.some((display) => display.id === "video") ?? false);
});

test("after a Windows box enrols, and after it reconnects, BB Box hides the windows of BB's daemon's consoles, which BB starts in front (bb-requests 27)", async (t) => {
  const kind: BoxKind = { ...FAKE_WINDOWS_KIND, capabilities: { ...FAKE_WINDOWS_KIND.capabilities, enrol: true } };
  const shell = join(tempDir("windows-shell"), "pwsh");
  // Each run in the desktop session, BB's installer and the hide alike, says it found and hid one console window.
  writeFileSync(shell, `#!/bin/sh\ncase "$2" in *Schedule.Service*) echo "consoles=1 hidden=1"; exit 0 ;; *"]::Daemon("*) exit ${ACCESS_CHECK_EXITS.noDaemon} ;; esac\nexit 1\n`);
  chmodSync(shell, 0o755);
  const { harness, app, world, tool } = await start({ "fake-enabled": true }, { kinds: [kind], shell, logonWaitMs: 100 });
  t.after(() => harness.lifecycle.dispose());
  world.windowsConnects = true;
  const hid = (name: string) => harness.inspection.logEntries.filter((entry) => entry.message === `Hid 1 of BB's 1 console window on box ${name}'s desktop (bb-requests 27).`).length;
  await tool("box_acquire", { kind: "windows" });
  const box = await only(app);
  await until("the hide after the enrolment", async () => hid(box.name) === 1);
  const hostId = `host-${box.id}`;
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  await tool("box_stop", { box: box.name });
  assert.ok(!isError(await tool("box_start", { box: box.name })));
  await until("the hide after the reconnect", async () => hid(box.name) === 2);
});

test("a Windows box on trial enrols as a machine of BB's manual provider, which BB Box owns: release, a failure and the sweep remove it, and a start reconnects only a disconnected one (#539)", async (t) => {
  const kind: BoxKind = { ...FAKE_WINDOWS_KIND, capabilities: { ...FAKE_WINDOWS_KIND.capabilities, enrol: true } };
  // A box's PowerShell that runs the desktop session's command as BB's installer would, and exits 0.
  // Its access check finds no BB daemon (#560); anything else fails.
  const dir = tempDir("windows-shell");
  const shell = join(dir, "pwsh");
  // The look for BB's daemon on its way says what the file daemon says (#917): none to begin with.
  const daemon = join(dir, "daemon");
  writeFileSync(daemon, "none\n");
  writeFileSync(shell, `#!/bin/sh\ncase "$2" in *Schedule.Service*) exit 0 ;; *"]::Daemon("*) exit ${ACCESS_CHECK_EXITS.noDaemon} ;; *install-machine-windows*) cat '${daemon}'; exit 0 ;; esac\nexit 1\n`);
  chmodSync(shell, 0o755);
  const { bb, harness, app, world, tool } = await start({ "fake-enabled": true }, { kinds: [kind], shell, logonWaitMs: 400 });
  t.after(() => harness.lifecycle.dispose());
  world.windowsConnects = true;
  await tool("box_acquire", { kind: "windows" });
  const box = await only(app);
  await until("the enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  const hostId = `host-${box.id}`;
  assert.ok(world.events.includes(`create manual ${hostId}`), world.events.join("\n"));
  assert.ok(world.events.includes(`enrolment command ${hostId}`));
  assert.deepEqual(world.bootstraps, [], "BB's POSIX bootstrap is not run");
  assert.equal(world.hosts.get(hostId)?.name, box.name, "the machine is named after the box once it connects");
  assert.deepEqual(await bb.storage.kv.list("manual-machine/"), [`manual-machine/${hostId}`]);
  // A start runs BB's reconnect command only when BB shows the machine disconnected.
  await tool("box_stop", { box: box.name });
  assert.ok(!isError(await tool("box_start", { box: box.name })));
  assert.ok(!world.events.includes(`reconnect command ${hostId}`), world.events.join("\n"));
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  await tool("box_stop", { box: box.name });
  assert.ok(!isError(await tool("box_start", { box: box.name })));
  assert.ok(world.events.includes(`reconnect command ${hostId}`), world.events.join("\n"));
  assert.equal((await app.boxes.find(box.id))?.enrol.error, null);
  // After a boot, BB's logon entry starts the daemon: BB Box waits for it to connect, and starts no second supervisor (#917).
  const reconnects = () => world.events.filter((event) => event === `reconnect command ${hostId}`).length;
  const before = reconnects();
  writeFileSync(daemon, "logon\n");
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  await tool("box_stop", { box: box.name });
  setTimeout(() => world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "connected" }), 150);
  assert.ok(!isError(await tool("box_start", { box: box.name })));
  await until("the daemon to connect", async () => world.hosts.get(hostId)?.status === "connected");
  assert.equal(reconnects(), before, "no reconnect while the logon starts the daemon");
  // A daemon on its way that never connects gets BB's reconnect once the wait is over.
  writeFileSync(daemon, "running\n");
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  await tool("box_stop", { box: box.name });
  assert.ok(!isError(await tool("box_start", { box: box.name })));
  await until("the reconnect after the wait", async () => reconnects() === before + 1);
  // Releasing the box removes its machine, and BB Box's record of it.
  assert.ok(!isError(await tool("box_release", { box: box.name })));
  assert.equal(world.hosts.has(hostId), false);
  assert.deepEqual(await bb.storage.kv.list("manual-machine/"), []);

  // A failed enrolment removes its machine.
  world.windowsConnects = false;
  world.windowsEnrolment = false;
  await tool("box_acquire", { kind: "windows" });
  const failed = await only(app);
  await until("the enrolment to fail", async () => (await app.boxes.find(failed.id))?.enrol.state === "failed");
  assert.match((await app.boxes.find(failed.id))!.enrol.error!, /BB gave no Windows enrolment command/);
  assert.equal(world.hosts.has(`host-${failed.id}`), false);
  assert.deepEqual(await bb.storage.kv.list("manual-machine/"), []);

  // The sweep removes a manual machine whose box is gone.
  const leftover = makeHostResponse({ id: "host-left", status: "connected", machineProviderId: "manual" });
  world.hosts.set("host-left", leftover);
  await bb.storage.kv.set("manual-machine/host-left", { boxId: "bxgone", at: 0 });
  await app.enrolment.sweep();
  assert.equal(world.hosts.has("host-left"), false);
  assert.deepEqual(await bb.storage.kv.list("manual-machine/"), []);
});

test("a Windows box sets up the thread's access while BB's installer runs, not after it, as that takes most of a minute (#916)", async (t) => {
  const kind: BoxKind = { ...FAKE_WINDOWS_KIND, capabilities: { ...FAKE_WINDOWS_KIND.capabilities, enrol: true } };
  const dir = tempDir("windows-shell");
  const shell = join(dir, "pwsh");
  const order = join(dir, "order");
  // BB's installer, in the desktop session, takes a second; the access setup notes when it ran.
  writeFileSync(
    shell,
    `#!/bin/sh\ncase "$2" in *Schedule.Service*) sleep 1; echo installed >> '${order}'; exit 0 ;; *"]::Daemon("*) exit ${ACCESS_CHECK_EXITS.noDaemon} ;; *"gh auth setup-git"*) echo access >> '${order}'; echo 5; exit 0 ;; esac\nexit 1\n`,
  );
  chmodSync(shell, 0o755);
  const { harness, app, world, tool } = await start({ "fake-enabled": true }, { kinds: [kind], shell });
  t.after(() => harness.lifecycle.dispose());
  world.windowsConnects = true;
  await tool("box_acquire", { kind: "windows" });
  const box = await only(app);
  await until("the enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  assert.deepEqual(readFileSync(order, "utf8").trim().split("\n"), ["access", "installed"]);
});

test("a Windows box's release ends its threads' processes, waits for BB to finish removing its manual machine, and keeps its record of one BB is slow to remove (#539)", async (t) => {
  const kind: BoxKind = { ...FAKE_WINDOWS_KIND, capabilities: { ...FAKE_WINDOWS_KIND.capabilities, enrol: true } };
  const dir = tempDir("windows-shell");
  const shell = join(dir, "pwsh");
  // The script that ends the threads' processes leaves a mark, and says it ended 2.
  const ended = join(dir, "ended");
  writeFileSync(
    shell,
    `#!/bin/sh\ncase "$2" in *Schedule.Service*) exit 0 ;; *"]::Daemon("*) exit ${ACCESS_CHECK_EXITS.noDaemon} ;; *BbProcessDirectory*) : > '${ended}'; echo ended=2; exit 0 ;; esac\nexit 1\n`,
  );
  chmodSync(shell, 0o755);
  const { bb, harness, app, world, tool } = await start({ "fake-enabled": true }, { kinds: [kind], shell, manualRemoveMs: 300 });
  t.after(() => harness.lifecycle.dispose());
  world.windowsConnects = true;
  const acquire = async () => {
    await tool("box_acquire", { kind: "windows" });
    const box = await only(app);
    await until("the enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
    return { box, hostId: `host-${box.id}` };
  };
  // As BB: the delete returns at once, and BB removes the machine once it has torn down the environments on it.
  const removing = (hostId: string, message: string | null) => {
    const host = world.hosts.get(hostId)!;
    world.hosts.set(hostId, { ...host, lifecycle: { ...host.lifecycle, phase: "removing", message } });
  };

  const first = await acquire();
  let releasedFirst: boolean | null = null;
  let endedFirst: boolean | null = null;
  world.bbRemovals.set(first.hostId, async () => {
    endedFirst = existsSync(ended);
    removing(first.hostId, null);
    setTimeout(() => {
      releasedFirst = world.backend!.calls.some((call) => call.startsWith("release "));
      world.hosts.delete(first.hostId);
    }, 100);
  });
  assert.ok(!isError(await tool("box_release", { box: first.box.name })));
  assert.equal(releasedFirst, false, "the box goes once BB has removed its machine");
  assert.equal(endedFirst, true, "the threads' processes ended before BB was asked to remove the machine");
  assert.ok(harness.inspection.logEntries.some((entry) => entry.message === `Ended 2 processes of threads in box ${first.box.name} before its BB machine's removal, so that BB can remove their worktrees.`));
  assert.deepEqual(await bb.storage.kv.list("manual-machine/"), []);

  // BB is still removing it when the wait ends, as when the box went first: the box goes, and BB Box keeps its record and logs it once.
  const second = await acquire();
  world.bbRemovals.set(second.hostId, async () => removing(second.hostId, "Host is not connected"));
  assert.ok(!isError(await tool("box_release", { box: second.box.name })));
  assert.deepEqual(await app.boxes.list(THREAD), []);
  assert.deepEqual(await bb.storage.kv.list("manual-machine/"), [`manual-machine/${second.hostId}`]);
  const stuck = () => harness.inspection.logEntries.map((entry) => entry.message).filter((line) => line.startsWith(`BB has not finished removing machine ${second.hostId}`));
  assert.equal(stuck().length, 1);
  // With the machine's name, which is its box's.
  assert.match(stuck()[0]!, new RegExp(`s after bb-box asked: "${second.box.name}" is removing, Host is not connected\\. bb-box keeps its record, and its sweep looks again\\.$`));
  // The sweep looks again without logging it again, and forgets it once BB no longer has it.
  await app.enrolment.sweep();
  assert.equal(stuck().length, 1);
  assert.equal(world.hosts.has(second.hostId), true);
  world.hosts.delete(second.hostId);
  await app.enrolment.sweep();
  assert.deepEqual(await bb.storage.kv.list("manual-machine/"), []);
});

test("a box_copy under 16 MiB checks the size and SHA-256 at both ends, both ways, and a short copy fails, leaving nothing written here", async (t) => {
  const { harness, world, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  t.after(() => loseLastByteOfCopies(null));
  const name = /Box (\S+) \(/.exec(text(await tool("box_acquire", {})))![1]!;
  const content = "a file that must arrive whole\n";
  const sum = `${content.length} bytes, SHA-256 ${createHash("sha256").update(content).digest("hex")}`;
  const short = `${content.length - 1} bytes, SHA-256 ${createHash("sha256").update(content.slice(0, -1)).digest("hex")}`;
  writeFileSync(join(world.workspace, "whole.txt"), content);

  loseLastByteOfCopies("write");
  const sentShort = await tool("box_copy", { box: name, direction: "to_box", from: "whole.txt" });
  assert.ok(isError(sentShort));
  assert.match(text(sentShort), new RegExp(`The copy of ${join(world.workspace, "whole.txt")} did not arrive whole: ${sum} went, and whole\\.txt in the box has ${short}\\.`));

  loseLastByteOfCopies(null);
  const sent = await tool("box_copy", { box: name, direction: "to_box", from: "whole.txt" });
  assert.match(text(sent), new RegExp(`^Copied ${join(world.workspace, "whole.txt")} \\(${sum}\\) to whole\\.txt in box ${name}\\.`));

  loseLastByteOfCopies("read");
  const backShort = await tool("box_copy", { box: name, direction: "from_box", from: "whole.txt", to: "back.txt" });
  assert.ok(isError(backShort));
  assert.match(text(backShort), new RegExp(`The copy of whole\\.txt did not arrive whole: the box has ${sum}, and ${short} came\\. Nothing was written\\.`));
  assert.ok(!existsSync(join(world.workspace, "back.txt")));

  loseLastByteOfCopies(null);
  const back = await tool("box_copy", { box: name, direction: "from_box", from: "whole.txt", to: "back.txt" });
  assert.match(text(back), new RegExp(`^Copied whole\\.txt \\(${sum}\\) from box ${name} to ${join(world.workspace, "back.txt")} in the workspace\\.`));
  assert.equal(readFileSync(join(world.workspace, "back.txt"), "utf8"), content);
});

test("box_copy passes its 45 s small-file sum limit while streamed sums keep 10 min", async (t) => {
  const { harness, world, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  const name = /Box (\S+) \(/.exec(text(await tool("box_acquire", {})))![1]!;
  const content = "timed copy bytes\n";
  writeFileSync(join(world.workspace, "in.txt"), content);
  assert.ok(!isError(await tool("box_copy", { box: name, direction: "to_box", from: "in.txt", to: "small.txt" })));

  const backend = world.backend!;
  const originalTransports = backend.transports.bind(backend);
  const sumTimeouts: (number | undefined)[] = [];
  let forceStreamed = false;
  backend.transports = async (guest, kind) => {
    const found = await originalTransports(guest, kind);
    if (!found.command) return found;
    const inner = found.command;
    const wrapped = new Proxy(inner, {
      get(target, property, receiver) {
        if (property === "readFile") {
          return (path: string, options: { maxBytes: number; signal?: AbortSignal }) => {
            if (forceStreamed) return Promise.reject(new Error(`${path} is larger than ${options.maxBytes} bytes.`));
            return target.readFile(path, options);
          };
        }
        if (property === "run") {
          return (script: string, options?: { timeoutMs?: number; signal?: AbortSignal }) => {
            if (script.includes("sha256sum")) sumTimeouts.push(options?.timeoutMs);
            return target.run(script, options);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return { ...found, command: wrapped };
  };

  assert.equal(COPY_SMALL_SUM_TIMEOUT_MS, 45_000);
  assert.ok(!isError(await tool("box_copy", { box: name, direction: "from_box", from: "small.txt", to: "out.txt" })));
  assert.deepEqual(sumTimeouts, [COPY_SMALL_SUM_TIMEOUT_MS]);

  forceStreamed = true;
  await tool("box_copy", { box: name, direction: "from_box", from: "small.txt", to: "out-stream.txt" });
  forceStreamed = false;
  assert.deepEqual(sumTimeouts, [COPY_SMALL_SUM_TIMEOUT_MS, BOX_FILE_SUM_TIMEOUT_MS]);
});

test("box_copy names a file from a Windows box after its source", async (t) => {
  // Without FAKE_PWSH, the fake box copies files with sh, as it does for Linux.
  const { harness, world, tool } = await start({ "fake-enabled": true }, { kinds: [FAKE_WINDOWS_KIND] });
  t.after(() => harness.lifecycle.dispose());
  const name = /Box (\S+) \(/.exec(text(await tool("box_acquire", { kind: "windows" })))![1]!;
  writeFileSync(join(world.workspace, "in.txt"), "from Windows\n");
  const into = await tool("box_copy", { box: name, direction: "to_box", from: "in.txt", to: "C:\\Users\\box\\out.txt" });
  assert.ok(!isError(into), text(into));
  const out = await tool("box_copy", { box: name, direction: "from_box", from: "C:\\Users\\box\\out.txt" });
  assert.ok(!isError(out), text(out));
  assert.equal(readFileSync(join(world.workspace, "out.txt"), "utf8"), "from Windows\n");
});

test("workspace and box paths", () => {
  assert.equal(workspacePath("/work/thread", "a/../b.txt"), "/work/thread/b.txt");
  assert.equal(workspacePath("/work/thread", "/etc/hosts"), "/etc/hosts");
  assert.equal(workspacePath("C:\\work", "a\\b.txt"), "C:\\work\\a\\b.txt");
  assert.throws(() => workspacePath(null, "b.txt"), /b.txt is a relative path, and this thread's workspace has no directory/);
  assert.equal(boxPath("~/x/y"), "x/y");
  assert.equal(boxPath("x/y"), "x/y");
  assert.equal(boxPath("/tmp/y"), "/tmp/y");
});

test("a ready box becomes a BB machine, and its machine goes before the box", async (t) => {
  const daemon = await fakeDaemon([{ BB_PROJECT_ID: PROJECT, GH_TOKEN: "value-token", MACHINE_VAR: "value-machine", PROJECT_VAR: "value-project", UNLISTED: "value-unlisted" }]);
  t.after(daemon.stop);
  const { harness, app, world, tool } = await start(undefined, { daemonParent: daemon.parent });
  t.after(() => harness.lifecycle.dispose());
  world.names.length = 0;
  // The thread's access is set up while BB's installer runs: it sees ~/.bashrc change.
  world.installer =
    'for i in $(seq 50); do grep -qs "Added by bb-box" .bashrc && break; sleep 0.1; done; grep -c "Added by bb-box" .bashrc > access-during-install; echo installed > bb-installed';
  // A box has gh, which the access setup makes git's helper: here a stand-in whose setup-git fails, as when gh is not
  // logged in, so the setup adds the helper itself, whether or not this machine has gh.
  const bin = tempDir("fake-gh");
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ""}`;
  t.after(() => {
    process.env.PATH = path;
  });

  // box_acquire waits for enrolment, as box_run would, and says how long it took.
  const acquired = text(await tool("box_acquire", { kind: "linux" }));
  assert.match(acquired, /BB machine: enrolled/);
  assert.match(acquired, /Timings: .*total \d+(?: ms|\.\d s), BB enrolment \d+(?: ms|\.\d s)/);
  const box = await only(app);
  const enrolled = await until("enrolment", async () => {
    const current = await app.boxes.find(box.id);
    return current?.enrol.state === "enrolled" ? current : null;
  });
  assert.equal(enrolled.enrol.hostId, `host-${box.id}`);
  assert.equal(enrolled.timings.enrol, Object.values(enrolled.timings).at(-1), "enrolment is timed after the start-up steps");
  assert.ok(enrolled.timings.enrol! >= 0);
  assert.deepEqual(world.bootstraps, [box.id], "BB's bootstrap runs once, keyed by the box ID");
  assert.equal(world.hosts.get(`host-${box.id}`)?.name, box.name);
  assert.equal(text(await tool("box_run", { box: box.name, command: "cat access-during-install" })).match(/stdout:\n(\d)/)?.[1], "1");

  // The log says how long each step took, counted from when the box was ready.
  const logged = harness.inspection.logEntries.map((entry) => entry.message).find((line) => line.startsWith(`Enrolled box ${box.name} `));
  assert.ok(logged, "the enrolment is logged");
  const s = String.raw`\d+\.\d\d s`;
  for (const step of ["BB calling BB Box's create", "reaching the box", "BB preparing the enrolment", "BB's installer in the box", "BB waiting for the daemon"]) {
    assert.match(logged, new RegExp(`, ${step} ${s},`), step);
  }
  assert.match(logged, new RegExp(`^Enrolled box ${box.name} ${s} after it was ready: asking BB ${s} alongside, BB calling BB Box's create ${s}, .*, finishing ${s}\\.$`));
  const parts = ["fetching the variable names", "reaching the box and back", "running the script"].map((part) => `${part} ${s}`);
  assert.match(logged, new RegExp(`, setting up the thread's access ${s} alongside \\(${parts.join(", ")}\\), `));
  // Once bootstrap returns, BB Box notices the machine connected at once rather than at its next 500 ms poll.
  assert.match(logged, /, BB showing the machine connected 0\.[0-2]\d s,/);

  // BB's installer ran in the box, and commands see the box's identity.
  const installed = await tool("box_run", { box: box.name, command: 'cat bb-installed; echo "$BB_BOX_NAME $BB_THREAD_ID $BB_HOST_ID"' });
  assert.match(text(installed), new RegExp(`installed\n${box.name} ${THREAD} host-${box.id}`));
  assert.match(text(await tool("box_status", { box: box.name })), /BB machine: enrolled\n.*BB enrolment \d+(?: ms|\.\d s)/);
  assert.match(text(await tool("box_list", {})), /enrolled as a BB machine in \d+(?: ms|\.\d s)/);

  // Commands take the listed variables from BB's daemon, and nothing else.
  const access = await tool("box_run", { box: box.name, command: 'printf "%s|" "${GH_TOKEN:+token}" "$MACHINE_VAR" "$PROJECT_VAR" "${UNLISTED-unset}"' });
  assert.match(text(access), /stdout:\ntoken\|value-machine\|value-project\|unset\|/);
  // So do SSH commands, through ~/.bashrc. git asks gh for GitHub credentials, and fetches GitHub's SSH URLs over HTTPS.
  const shells = await tool("box_run", {
    box: box.name,
    command:
      'head -n 1 .bashrc; bash -c \'unset MACHINE_VAR; . ~/.bashrc; printf "%s\\n" "$MACHINE_VAR"\'; git config --global --get-all credential.https://github.com.helper; ' +
      "git ls-remote --get-url git@github.com:o/r.git",
  });
  assert.match(text(shells), /stdout:\n# Added by bb-box: .*\nvalue-machine\n(.*\n)*.*gh auth git-credential\nhttps:\/\/github\.com\/o\/r\.git\n/);
  // BB was asked for the names as the box started and afresh before the initial holder call, and not again for each command.
  assert.deepEqual(world.names.sort(), [PROJECT, PROJECT, "system", "system"]);

  await tool("box_release", { box: box.name });
  assert.deepEqual(world.events, [`create host-${box.id}`, `delete host-${box.id}`]);
  assert.equal(world.hosts.size, 0);
  assert.deepEqual(world.backend!.calls.filter((call) => call.startsWith("release")).length, 1);
});

test("the enrolment waits for BB's daemon to start a worker with the thread's variables, so the first command has them", async (t) => {
  const connected = join(tempDir("connected"), "connected");
  const daemon = await fakeDaemon([{ GH_TOKEN: "value-token", MACHINE_VAR: "value-machine" }], { startOn: { file: connected, seconds: 1 } });
  t.after(daemon.stop);
  const { harness, app, world, tool } = await start(undefined, { daemonParent: daemon.parent });
  t.after(() => harness.lifecycle.dispose());
  // BB shows the machine connected as its installer returns, and its daemon starts the workers a second later.
  world.installer = `: > '${connected}'`;

  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  const box = await only(app);
  const run = await tool("box_run", { box: box.name, command: 'printf "%s|%s\\n" "${GH_TOKEN:+token}" "$MACHINE_VAR"' });
  assert.match(text(run), /stdout:\ntoken\|value-machine\n/);
  const logged = harness.inspection.logEntries.map((entry) => entry.message).find((line) => line.startsWith(`Enrolled box ${box.name} `));
  assert.match(logged ?? "", /, waiting for a worker with the thread's variables (0\.[5-9]|[1-4]\.\d)\d s, finishing /);
});

test("the enrolment waits for GH_TOKEN, which BB can give a new machine after its other variables, so the first command has it and the git identity", async (t) => {
  const connected = join(tempDir("connected"), "connected");
  const identity = { GIT_AUTHOR_NAME: "A Person", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "A Person", GIT_COMMITTER_EMAIL: "a@example.com" };
  // A worker with the git identity a second after the machine connects; GH_TOKEN a second or so later.
  const daemon = await fakeDaemon([identity], { startOn: { file: connected, seconds: 1 } });
  t.after(daemon.stop);
  const { harness, app, world, tool } = await start(undefined, { daemonParent: daemon.parent });
  t.after(() => harness.lifecycle.dispose());
  world.installer = `: > '${connected}'; (sleep 2; : > '${connected}.token') >/dev/null 2>&1 &`;
  void (async () => {
    for (let i = 0; i < 200 && !existsSync(`${connected}.token`); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    daemon.start({ ...identity, GH_TOKEN: "value-token" });
  })();

  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  const box = await only(app);
  const logged = harness.inspection.logEntries.map((entry) => entry.message).find((line) => line.startsWith(`Enrolled box ${box.name} `));
  assert.match(logged ?? "", /, waiting for a worker with the thread's variables [1-9]\.\d+ s, finishing /, "past the identity, until GH_TOKEN");
  const run = await tool("box_run", { box: box.name, command: 'printf "%s\\n" "${GH_TOKEN:+token}"; git var GIT_AUTHOR_IDENT; git var GIT_COMMITTER_IDENT' });
  assert.match(text(run), /stdout:\ntoken\nA Person <a@example\.com> \d+ [+-]\d{4}\nA Person <a@example\.com> \d+ [+-]\d{4}\n/);
});

test("box_start waits for the box's BB daemon to start again with a worker with the thread's variables", async (t) => {
  const parent = join(tempDir("daemon"), "daemon-bundle");
  const { harness, app, world, tool } = await start(undefined, { daemonParent: parent });
  t.after(() => harness.lifecycle.dispose());
  // Nothing runs the daemon's program yet, so the enrolment does not wait.
  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  const box = await only(app);
  await tool("box_stop", { box: box.name });

  // Bootstrap starts the daemon again, and it starts the workers a second later.
  const restarted = join(tempDir("restarted"), "restarted");
  const daemon = await fakeDaemon([{ GH_TOKEN: "value-token", MACHINE_VAR: "value-machine" }], { parent, startOn: { file: restarted, seconds: 1 } });
  t.after(daemon.stop);
  world.installer = `: > '${restarted}'`;
  const started = await tool("box_start", { box: box.name });
  assert.ok(!isError(started), text(started));
  assert.equal(daemon.workers().length, 1, "box_start returned once the worker started");
  const run = await tool("box_run", { box: box.name, command: 'printf "%s|%s\\n" "${GH_TOKEN:+token}" "$MACHINE_VAR"' });
  assert.match(text(run), /stdout:\ntoken\|value-machine\n/);
});

test("commands in an enrolled box keep the thread's access when BB's workers that had it are gone, from BB Box's host entry, and its old terminal is closed", async (t) => {
  // No worker has the variables, as after a plugin reload stopped BB's plugin workers in the box.
  const daemon = await fakeDaemon([{ UNLISTED: "value-unlisted" }]);
  t.after(daemon.stop);
  const { harness, app, world, tool } = await start(undefined, { daemonParent: daemon.parent, variablesWaitMs: 300 });
  t.after(() => harness.lifecycle.dispose());
  // BB's worker for BB Box's host entry starts a process with the daemon's variables, below the daemon.
  let started: (() => boolean) | null = null;
  world.hostEntry = (_method, hostId) => {
    if (!started) {
      // The terminal BB Box kept for this before (#217), there before the first call.
      world.terminals.set("term_old", { id: "term_old", hostId, title: RETIRED_TITLE, command: "sleep 2147483647", status: "running", createdAt: 1 });
      started = daemon.start({ GH_TOKEN: "value-token", MACHINE_VAR: "value-machine" });
    }
    return { started: true, pid: 1 };
  };

  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  const box = await only(app);
  const hostId = `host-${box.id}`;
  await until("the host entry's process", async () => started?.() ?? false);
  const show = { box: box.name, command: 'printf "%s|%s\\n" "${GH_TOKEN:+token}" "$MACHINE_VAR"' };
  assert.match(text(await tool("box_run", show)), /stdout:\ntoken\|value-machine\n/);
  assert.match(text(await tool("box_run", show)), /stdout:\ntoken\|value-machine\n/);

  const calls = world.hostCalls.filter((call) => call.method === "access");
  assert.ok(calls.length >= 1 && calls.every((call) => call.hostId === hostId), JSON.stringify(calls));
  assert.ok(calls.length <= 2, "within 30 s, commands do not call again");
  const names = (calls[0]!.input as { names: string[] }).names;
  assert.ok(names.includes("GH_TOKEN") && names.includes("MACHINE_VAR"), names.join(" "));
  await until("the old terminal to close", async () => world.terminals.get("term_old")?.status === "exited");
});

test("the sweeper stops at once when the plugin stops, mid-reconnect or with BB not answering, though a backend's call would wait", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  const box = await only(app);
  const hostId = `host-${box.id}`;

  // BB shows the machine disconnected, so the sweep starts its daemon again, and BB's installer takes minutes.
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  world.installer = "sleep 300";
  const before = world.bootstraps.length;
  const first = harness.behavior.runService("sweeper");
  await until("the reconnect to start", async () => world.bootstraps.length > before);
  let stopped = Date.now();
  first.controller.abort(new Error("the plugin is stopping"));
  await first.done;
  assert.ok(Date.now() - stopped < 1_000, `the sweeper stopped in ${Date.now() - stopped} ms, not when the installer ends`);

  // BB no longer answers the plugin's calls about machines, as for a plugin that is stopping.
  world.silent = true;
  const second = harness.behavior.runService("sweeper");
  await new Promise((resolve) => setTimeout(resolve, 100));
  stopped = Date.now();
  second.controller.abort(new Error("the plugin is stopping"));
  await second.done;
  assert.ok(Date.now() - stopped < 1_000, `the sweeper stopped in ${Date.now() - stopped} ms`);
  world.silent = false;
});

test("the images-after-a-BB-update service ends within a second when the plugin stops during its look at the images (#852)", async (t) => {
  // BB's server takes the look's question about its app and never answers, as one that is going away.
  const asked: ServerResponse[] = [];
  const server = createServer((_request, response) => void asked.push(response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { harness, app } = await start(undefined, { appUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  // The plugin first, as it can ask again until it stops; then every connection, as the server answers none, and the server.
  t.after(async () => {
    await harness.lifecycle.dispose();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { kinds: _, ...rest } = app.configuration.exported();
  const applied = (await harness.behavior.callRpc("config.apply", { draft: { ...rest, general: { ...rest.general, nightlyImages: true } }, revision: rest.revision })) as { ok: boolean };
  assert.ok(applied.ok, JSON.stringify(applied));

  const service = harness.behavior.runService("bb-update-images");
  await until("the look to ask BB's server", async () => asked.length > 0);
  const stopped = Date.now();
  service.controller.abort(new Error("the plugin is stopping"));
  // Before #852 it ended only when its wait for the next look ran out, about 5 minutes later.
  const ended = await Promise.race([service.done.then(() => true), new Promise<boolean>((resolve) => setTimeout(resolve, 1_000, false).unref())]);
  assert.ok(ended, "the service did not end within a second of the plugin stopping");
  assert.ok(Date.now() - stopped < 1_000, `the service ended in ${Date.now() - stopped} ms`);
});

test("box_start waits for BB to show the box's machine connected again, but only so long", async (t) => {
  const { harness, app, world, tool } = await start(undefined, { variablesWaitMs: 300 });
  t.after(() => harness.lifecycle.dispose());
  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  const box = await only(app);
  const hostId = `host-${box.id}`;
  const stop = async () => {
    await tool("box_stop", { box: box.name });
    world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  };

  await stop();
  world.connectAfterMs = 200;
  assert.ok(!isError(await tool("box_start", { box: box.name })));
  assert.equal(world.hosts.get(hostId)?.status, "connected", "box_start returned once BB showed the machine connected");

  await stop();
  world.connectAfterMs = null;
  assert.ok(!isError(await tool("box_start", { box: box.name })));
  const messages = harness.inspection.logEntries.map((entry) => entry.message);
  assert.ok(messages.includes(`BB did not show box ${box.name}'s machine connected 0.3 s after its daemon started again.`), messages.join("\n"));
});

test("a box whose machine BB removes while BB Box waits for the variables is not enrolled", async (t) => {
  const daemon = await fakeDaemon([{ UNLISTED: "value-unlisted" }]);
  t.after(daemon.stop);
  const { harness, app, world, tool } = await start(undefined, { daemonParent: daemon.parent, variablesWaitMs: 1_500 });
  t.after(() => harness.lifecycle.dispose());

  const acquired = tool("box_acquire", { kind: "linux" });
  const box = await until("BB to show the machine connected", async () => {
    const [current] = await app.boxes.list(THREAD);
    return current && world.hosts.get(`host-${current.id}`)?.status === "connected" ? current : null;
  });
  // The enrolment notices within 100 ms, then waits for a worker that never starts.
  await new Promise((resolve) => setTimeout(resolve, 500));
  world.hosts.delete(`host-${box.id}`);
  await app.enrolment.forgetHost(`host-${box.id}`);
  assert.ok(!isError(await acquired));
  // The wait ends at its next look, well before its 1.5 s are up.
  await new Promise((resolve) => setTimeout(resolve, 1_400));
  const messages = harness.inspection.logEntries.map((entry) => entry.message);
  assert.deepEqual((await app.boxes.find(box.id))?.enrol, { state: "off", hostId: null, error: null });
  assert.ok(!messages.some((line) => line.startsWith(`Enrolled box ${box.name} `) || line.startsWith(`BB's daemon in box ${box.name} had no worker`)), messages.join("\n"));
});

test("a box whose machine BB removes while its daemon starts again is not enrolled", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  const box = await only(app);
  await tool("box_stop", { box: box.name });

  const go = join(tempDir("go"), "go");
  world.installer = `while [ ! -e '${go}' ]; do sleep 0.05; done`;
  const started = tool("box_start", { box: box.name });
  await until("bootstrap", async () => world.bootstraps.length === 2);
  world.hosts.delete(`host-${box.id}`);
  await app.enrolment.forgetHost(`host-${box.id}`);
  writeFileSync(go, "");
  assert.ok(!isError(await started));
  assert.deepEqual((await app.boxes.find(box.id))?.enrol, { state: "off", hostId: null, error: null });
});

test("without GitHub in BB, a new box waits only for the machine variables a user set, not for GH_TOKEN", async (t) => {
  const connected = join(tempDir("connected"), "connected");
  const daemon = await fakeDaemon([{ MACHINE_VAR: "value-machine" }], { startOn: { file: connected, seconds: 0.5 } });
  t.after(daemon.stop);
  const { harness, app, world, tool } = await start(undefined, { daemonParent: daemon.parent });
  t.after(() => harness.lifecycle.dispose());
  world.git = "not logged in";
  world.installer = `: > '${connected}'`;
  const started = Date.now();
  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  assert.ok(Date.now() - started < 10_000, `no wait for a token BB does not give: ${Date.now() - started} ms`);
  const box = await only(app);
  const messages = harness.inspection.logEntries.map((entry) => entry.message);
  assert.ok(!messages.some((line) => line.includes("had no process with the thread's GH_TOKEN")), messages.join("\n"));
  const run = await tool("box_run", { box: box.name, command: 'printf "%s|%s" "${GH_TOKEN:-none}" "$MACHINE_VAR"' });
  assert.match(text(run), /stdout:\nnone\|value-machine/);
});

test("without GitHub or machine variables in BB, a new box does not wait at all, as BB gives git's identity only with its GitHub login", async (t) => {
  const connected = join(tempDir("connected"), "connected");
  const daemon = await fakeDaemon([{ UNLISTED: "value-unlisted" }], { startOn: { file: connected, seconds: 0.5 } });
  t.after(daemon.stop);
  const { harness, world, tool } = await start(undefined, { daemonParent: daemon.parent });
  t.after(() => harness.lifecycle.dispose());
  world.git = "not logged in";
  world.machineVariables = [];
  world.projectVariables = [];
  world.installer = `: > '${connected}'`;
  const started = Date.now();
  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  assert.ok(Date.now() - started < 10_000, `no wait for variables BB does not give: ${Date.now() - started} ms`);
  const messages = harness.inspection.logEntries.map((entry) => entry.message);
  assert.ok(!messages.some((line) => line.includes("had no process with the thread's")), messages.join("\n"));
  assert.ok(!messages.some((line) => line.includes("found no BB daemon")), messages.join("\n"));
});

test("enrolment logs when BB Box finds no BB daemon in a connected box, without variable values, and stays quiet when there are no names or no enrolment", async (t) => {
  const missingParent = join(tempDir("missing-daemon"), "daemon-bundle.mjs");
  const { harness, app, tool } = await start(undefined, { daemonParent: missingParent });
  t.after(() => harness.lifecycle.dispose());

  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  const box = await only(app);
  const messages = harness.inspection.logEntries.map((entry) => entry.message);
  assert.ok(
    messages.includes(`BB Box found no BB daemon in box ${box.name} after the machine connected, so its commands do not have the thread's variables.`),
    messages.join("\n"),
  );
  assert.ok(!messages.some((line) => line.includes("value-")), messages.join("\n"));

  const quiet = await start({ "fake-enabled": true, "enrol-boxes": false }, { daemonParent: missingParent });
  t.after(() => quiet.harness.lifecycle.dispose());
  assert.match(text(await quiet.tool("box_acquire", { kind: "linux" })), /BB machine: not enrolled/);
  const quietMessages = quiet.harness.inspection.logEntries.map((entry) => entry.message);
  assert.ok(!quietMessages.some((line) => line.includes("found no BB daemon")), quietMessages.join("\n"));

  const noNames = await start(undefined, { daemonParent: missingParent });
  t.after(() => noNames.harness.lifecycle.dispose());
  noNames.world.git = "not logged in";
  noNames.world.machineVariables = [];
  noNames.world.projectVariables = [];
  assert.match(text(await noNames.tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  const noNamesMessages = noNames.harness.inspection.logEntries.map((entry) => entry.message);
  assert.ok(!noNamesMessages.some((line) => line.includes("found no BB daemon")), noNamesMessages.join("\n"));
});

test("the enrolment waits only so long for a worker with the thread's variables", async (t) => {
  const daemon = await fakeDaemon([{ UNLISTED: "value-unlisted" }]);
  t.after(daemon.stop);
  const { harness, app, tool } = await start(undefined, { daemonParent: daemon.parent, variablesWaitMs: 300 });
  t.after(() => harness.lifecycle.dispose());

  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  const box = await only(app);
  const messages = harness.inspection.logEntries.map((entry) => entry.message);
  assert.ok(
    messages.includes(`BB's daemon in box ${box.name} had no process with the thread's GH_TOKEN 0.3 s after the machine connected. Its commands take it once one has.`),
    messages.join("\n"),
  );
  // The wait counts from when the machine connected, so any wait for the access setup is part of it.
  const line = messages.find((entry) => entry.startsWith(`Enrolled box ${box.name} `)) ?? "";
  const step = (label: string) => Number(new RegExp(`, ${label} (\\d+\\.\\d+) s,`).exec(line)?.[1] ?? 0);
  assert.match(line, /, waiting for a worker with the thread's variables 0\.\d+ s, finishing /);
  assert.ok(step("waiting for the access setup") + step("waiting for a worker with the thread's variables") >= 0.29, line);
});

test("an enrolment fails, and says why, when BB's daemon stops soon after the machine connects, as in a box out of memory (#286)", async (t) => {
  // A worker without the thread's variables keeps the enrolment waiting while the daemon stops.
  const daemon = await fakeDaemon([{ UNLISTED: "value-unlisted" }]);
  t.after(daemon.stop);
  const { harness, app, world, tool } = await start(undefined, { daemonParent: daemon.parent, variablesWaitMs: 1_500 });
  t.after(() => harness.lifecycle.dispose());
  const { kinds: _, ...rest } = app.configuration.exported();
  const applied = (await harness.behavior.callRpc("config.apply", { draft: { ...rest, kinds: { linux: { presets: { small: { memoryMiB: 1024 } } } } }, revision: rest.revision })) as { ok: boolean };
  assert.ok(applied.ok, JSON.stringify(applied));

  const acquired = tool("box_acquire", { kind: "linux", size: "small" });
  const box = await until("BB to show the machine connected", async () => {
    const [current] = await app.boxes.list(THREAD);
    return current && world.hosts.get(`host-${current.id}`)?.status === "connected" ? current : null;
  });
  // The enrolment notices within 100 ms, then waits for a worker with the thread's variables.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const hostId = `host-${box.id}`;
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });

  const reason =
    `BB's daemon in box ${box.name} stopped soon after it connected, and BB did not show the machine connected again within 1.5 s. ` +
    "The box has 1 GiB memory: with less than 2 GiB it can run out of memory as it becomes a BB machine.";
  const result = text(await acquired);
  assert.ok(result.includes(`BB machine: enrolment failed: ${reason}\n`), result);
  assert.deepEqual((await app.boxes.find(box.id))?.enrol, { state: "failed", hostId, error: reason });
  const messages = harness.inspection.logEntries.map((entry) => entry.message);
  assert.ok(messages.includes(reason), messages.join("\n"));
  assert.ok(!messages.some((line) => line.startsWith(`Enrolled box ${box.name} `)), messages.join("\n"));

  // Its machine goes with it.
  await tool("box_release", { box: box.name });
  assert.deepEqual(world.events, [`create ${hostId}`, `delete ${hostId}`]);
});

test("an enrolment that finds the machine disconnected as its waits end gives BB a while to show it connected again (#286)", async (t) => {
  const daemon = await fakeDaemon([{ UNLISTED: "value-unlisted" }]);
  t.after(daemon.stop);
  const { harness, app, world, tool } = await start(undefined, { daemonParent: daemon.parent, variablesWaitMs: 1_000 });
  t.after(() => harness.lifecycle.dispose());

  const acquired = tool("box_acquire", { kind: "linux" });
  const box = await until("BB to show the machine connected", async () => {
    const [current] = await app.boxes.list(THREAD);
    return current && world.hosts.get(`host-${current.id}`)?.status === "connected" ? current : null;
  });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const hostId = `host-${box.id}`;
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  await until("the wait for the variables to end", async () =>
    harness.inspection.logEntries.some((entry) => entry.message.startsWith(`BB's daemon in box ${box.name} had no process`)),
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "connected" });

  assert.match(text(await acquired), /BB machine: enrolled\n/);
  assert.deepEqual((await app.boxes.find(box.id))?.enrol, { state: "enrolled", hostId, error: null });
});

test("a reload during an enrolment stops the replaced instance's enrolment at once: it logs no error and leaves the box enrolling, and the next run carries on (#1032)", async (t) => {
  const { harness, app, world, setupOptions } = await start(undefined, { variablesWaitMs: 30_000 });
  let host = harness;
  let sweeper: ReturnType<typeof harness.behavior.runService> | null = null;
  t.after(async () => {
    if (sweeper) {
      sweeper.controller.abort(new Error("the test ends"));
      await sweeper.done;
    }
    await host.lifecycle.dispose();
  });
  world.connectAfterMs = null;
  await host.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux" });
  const box = await until("the enrolment to wait for BB to show the machine connected, its installer done", async () => {
    const [current] = await app.boxes.list(THREAD);
    const machine = current?.enrol.hostId ? world.hosts.get(current.enrol.hostId) : undefined;
    return current?.enrol.state === "enrolling" && machine?.lifecycle.phase === "active" ? current : null;
  });
  const old = harness;
  let restarted: Awaited<ReturnType<typeof setup>> | null = null;
  const next = await host.lifecycle.reload(async (bb) => {
    restarted = await setup(bb, setupOptions);
  });
  host = next.harness;
  world.current = next.harness as never;
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const oldErrors = old.inspection.logEntries.filter((entry) => /enrol/i.test(entry.message) && /stale|reloaded|error|failed/i.test(entry.message));
  assert.deepEqual(oldErrors.map((entry) => entry.message), [], "the replaced instance logs nothing about the enrolment it stopped");
  const hostId = `host-${box.id}`;
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "connected" });
  sweeper = next.harness.behavior.runService("sweeper");
  await until("the next run to enrol the box", async () => (await restarted!.boxes.find(box.id))?.enrol.state === "enrolled");
});

test("a reload while BB's installer runs in a box ends the installer, and the next run adds the box again and enrols it, rather than leave it failed (#1032)", async (t) => {
  const { harness, app, world, setupOptions } = await start();
  let host = harness;
  let sweeper: ReturnType<typeof harness.behavior.runService> | null = null;
  t.after(async () => {
    if (sweeper) {
      sweeper.controller.abort(new Error("the test ends"));
      await sweeper.done;
    }
    await host.lifecycle.dispose();
  });
  const installer = world.installer;
  world.installer = "sleep 30";
  await host.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux" });
  const box = await until("BB's installer to run in the box", async () => {
    const [current] = await app.boxes.list(THREAD);
    return current?.enrol.state === "enrolling" && world.bootstraps.length ? current : null;
  });
  const old = harness;
  let restarted: Awaited<ReturnType<typeof setup>> | null = null;
  const next = await host.lifecycle.reload(async (bb) => {
    restarted = await setup(bb, setupOptions);
  });
  host = next.harness;
  world.current = next.harness as never;
  world.installer = installer;
  sweeper = next.harness.behavior.runService("sweeper");
  await until("the next run to enrol the box", async () => (await restarted!.boxes.find(box.id))?.enrol.state === "enrolled");
  assert.ok(world.bootstraps.length >= 2, "BB's installer ran again");
  assert.deepEqual(old.inspection.logEntries.filter((entry) => /enrol/i.test(entry.message) && /fail|error|stale/i.test(entry.message)).map((entry) => entry.message), []);
  assert.ok(next.harness.inspection.logEntries.some((entry) => entry.message === `BB removed box ${box.name}'s machine while bb-box restarted, as when a restart ended BB's installer in it; bb-box adds the box again.`));
});

test("an enrolment fails, and says why, when BB does not show the machine connected soon after its daemon started (#286)", async (t) => {
  const { harness, app, world, tool } = await start(undefined, { variablesWaitMs: 300 });
  t.after(() => harness.lifecycle.dispose());
  world.connectAfterMs = null;

  // box_acquire waits for the enrolment for 20 s at most, well short of its 5 minutes.
  const result = text(await tool("box_acquire", { kind: "linux" }));
  const box = await only(app);
  const reason = `BB's daemon in box ${box.name} started, but BB did not show the machine connected within 0.3 s.`;
  assert.ok(result.includes(`BB machine: enrolment failed: ${reason}\n`), result);
  assert.deepEqual((await app.boxes.find(box.id))?.enrol, { state: "failed", hostId: `host-${box.id}`, error: reason });
});

type Started = Awaited<ReturnType<typeof start>>;

async function machineBeingInstalled({ harness, app, world }: Started, name: string) {
  world.installer = "sleep 30";
  const added = (await harness.behavior.callRpc("machines.add", { kind: "linux", name })) as { box: { id: string } };
  return until("BB's installer to run in the machine", async () => {
    const box = await app.boxes.find(added.box.id);
    return box?.enrol.state === "enrolling" && box.enrol.hostId && world.bootstraps.includes(box.id) ? box : null;
  });
}

async function machineJoiningAgain(started: Started, name: string) {
  const { harness, app, world } = started;
  world.bootstrapError = "The installer has no room";
  const added = (await harness.behavior.callRpc("machines.add", { kind: "linux", name })) as { box: { id: string } };
  const failed = await until("the first join to fail", async () => {
    const box = await app.boxes.find(added.box.id);
    return box?.enrol.state === "failed" && !app.enrolment.isTrying(box.id) ? box : null;
  });
  world.hosts.delete(`host-${failed.id}`);
  world.bootstrapError = null;
  world.installer = "sleep 30";
  world.bootstraps.length = 0;
  assert.equal((await app.enrolment.joinAgain(failed)).is, "trying");
  return until("BB's installer to run in the machine again", async () => {
    const box = await app.boxes.find(failed.id);
    return box?.enrol.state === "enrolling" && box.enrol.hostId && world.bootstraps.includes(box.id) ? box : null;
  });
}

async function reloaded({ harness, world, setupOptions }: Started) {
  let app: Awaited<ReturnType<typeof setup>> | null = null;
  const next = await harness.lifecycle.reload(async (bb) => {
    app = await setup(bb, setupOptions);
  });
  world.current = next.harness as never;
  world.installer = "echo installed > bb-installed";
  const sweeper = next.harness.behavior.runService("sweeper");
  const stop = async () => {
    sweeper.controller.abort(new Error("the test ends"));
    await sweeper.done;
    await next.harness.lifecycle.dispose();
  };
  return { harness: next.harness, app: app! as Awaited<ReturnType<typeof setup>>, stop };
}

const releasesOf = (app: Started["app"], boxId: string) => app.boxLog.events(boxId).filter((event) => event.kind === "released" || event.kind === "release-asked");

for (const [join, joining] of [
  ["first join", machineBeingInstalled],
  ["later join", machineJoiningAgain],
] as const) {
  test(`a reload during the ${join} of one of your machines keeps it when BB removes the half-made machine, and the next run adds it to BB (#1763)`, async (t) => {
    const started = await start({ "fake-enabled": true }, { providerRetryMs: 20 });
    started.world.removesFailedJoinsAfterMs = 400;
    const box = await joining(started, "build-1");
    const next = await reloaded(started);
    t.after(next.stop);
    const joined = await until("the machine to join BB", async () => {
      const current = await next.app.boxes.find(box.id);
      assert.ok(current && current.state === "ready", "the machine is kept");
      return current.enrol.state === "enrolled" ? current : null;
    });
    assert.notEqual(joined.enrol.hostId, box.enrol.hostId, "as a new BB machine");
    assert.deepEqual(releasesOf(next.app, box.id), []);
    assert.ok(next.harness.inspection.logEntries.some((entry) => entry.message.includes(`BB removed machine ${box.enrol.hostId} of box build-1 by itself, as the box's join was cut short (BB Box stopped while it installed BB in box build-1`)));
  });
}

test("a run that is stopping does not record a join as failed when BB answers that it removes the machine (#1763)", async (t) => {
  const started = await start({ "fake-enabled": true }, { providerRetryMs: 20 });
  const { world } = started;
  world.removesFailedJoinsAfterMs = 400;
  const box = await machineBeingInstalled(started, "build-1");
  let answer!: () => void;
  const answers = { asked: 0, released: new Promise<void>((resolve) => (answer = resolve)) };
  world.answersAboutMachines = answers;
  await until("the run to ask BB about the machine", async () => answers.asked > 0);
  void world.creations.get(box.enrol.hostId!)!.done.then(() => {
    assert.equal(world.hosts.get(box.enrol.hostId!)!.lifecycle.phase, "removing");
    world.answersAboutMachines = null;
    answer();
  });
  const next = await reloaded(started);
  t.after(next.stop);
  await until("the machine to join BB", async () => (await next.app.boxes.find(box.id))?.enrol.state === "enrolled");
});

test("a machine whose BB machine was not recorded before a reload joins BB once BB has removed what the reload left (#1763)", async (t) => {
  const started = await start({ "fake-enabled": true }, { providerRetryMs: 100 });
  started.world.removesFailedJoinsAfterMs = 250;
  const box = await machineBeingInstalled(started, "build-1");
  await started.app.boxes.update(box, () => ({ enrol: { state: "enrolling", hostId: null, error: null } }));
  const next = await reloaded(started);
  t.after(next.stop);
  await until("the machine to join BB", async () => (await next.app.boxes.find(box.id))?.enrol.state === "enrolled");
});

test("BB Box asks for longer while BB still removes what a reload left than while BB does not know its provider, and gives up in the end (#1763)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true }, { providerRetryMs: 2 });
  t.after(() => harness.lifecycle.dispose());
  world.stillRemoving = 20;
  assert.equal((await addMachine(harness, app, { kind: "linux", name: "build-1" })).enrol.state, "enrolled");
  world.stillRemoving = 1_000;
  assert.equal((await addMachine(harness, app, { kind: "linux", name: "build-2" })).enrol.state, "failed");
  assert.equal(world.stillRemoving, 950);
});

for (const [when, joinOnceStarted] of [
  ["the next sweep", (app: Started["app"]) => app.enrolment.sweep()],
  ["Join BB again", async (app: Started["app"], boxId: string) => assert.equal((await app.enrolment.joinAgain((await app.boxes.find(boxId))!)).is, "joining")],
] as const) {
  test(`a machine stopped while BB removes what a reload left joins BB after its start, at ${when} (#1763)`, async (t) => {
    const started = await start({ "fake-enabled": true }, { providerRetryMs: 20 });
    started.world.removesFailedJoinsAfterMs = 1_000;
    const box = await machineBeingInstalled(started, "build-1");
    const next = await reloaded(started);
    t.after(next.stop);
    await next.app.boxes.stop(OPERATOR, box.id);
    await until("BB to have removed the machine", async () => !started.world.hosts.has(box.enrol.hostId!));
    await until("the first join to end", async () => !next.app.enrolment.isTrying(box.id));
    await next.app.boxes.start(OPERATOR, box.id);
    assert.equal((await next.app.boxes.find(box.id))?.enrol.state, "enrolling");
    await joinOnceStarted(next.app, box.id);
    await until("the machine to join BB", async () => (await next.app.boxes.find(box.id))?.enrol.state === "enrolled");
  });
}

test("removing one of your machines in BB while it joins BB releases its box, before and after a reload (#1763, 036)", async (t) => {
  const started = await start({ "fake-enabled": true }, { providerRetryMs: 20 });
  started.world.removesFailedJoinsAfterMs = 60_000;
  const first = await machineBeingInstalled(started, "build-1");
  const longerThanBetweenLooksAtBb = 700;
  await within(started.removeAsAPerson(first.enrol.hostId!, { bbTakesMs: longerThanBetweenLooksAtBb }), "BB's removal");
  assert.equal(await started.app.boxes.find(first.id), null);

  started.world.bootstraps.length = 0;
  const second = await machineBeingInstalled(started, "build-2");
  const next = await reloaded(started);
  t.after(next.stop);
  await until("BB to take the join as failed", async () => started.world.hosts.get(second.enrol.hostId!)?.lifecycle.phase === "removing");
  await within(started.removeAsAPerson(second.enrol.hostId!), "BB's removal after the reload");
  assert.equal(await next.app.boxes.find(second.id), null);
});

test("a machine whose join a reload cut short before BB kept anything of it is kept, to be added to BB again (#1763)", async (t) => {
  const started = await start({ "fake-enabled": true });
  const { harness, app, world } = started;
  t.after(() => harness.lifecycle.dispose());
  const box = await machineBeingInstalled(started, "build-1");
  const machine = box.enrol.hostId!;
  app.enrolment.dispose();
  const host = world.hosts.get(machine)!;
  world.hosts.set(machine, { ...host, lifecycle: { ...host.lifecycle, phase: "removing", message: "The plugin was reloaded" } });
  await harness.inspection.registrations.machineProviders.get("bb-box")!.reconcileCleanup({ key: box.id } as never);
  await app.enrolment.machineDeleted(machine);
  assert.deepEqual((await app.boxes.find(box.id))?.enrol, { state: "enrolling", hostId: null, error: null });
});

const DOUBTS: readonly { readonly name: string; readonly lifecycle?: Record<string, unknown>; readonly answers?: "not found" | "nothing" }[] = [
  { name: "BB has no record of the machine", answers: "not found" },
  { name: "BB does not answer", answers: "nothing" },
  { name: "BB says it is not removing the machine", lifecycle: { phase: "creating", message: null, teardown: null } },
  { name: "BB leaves the reason out", lifecycle: { message: undefined } },
  { name: "BB gives the reason in another form", lifecycle: { message: { code: "failed" } } },
  { name: "BB gives an empty reason", lifecycle: { message: "" } },
  { name: "BB is not at its first try, when it no longer gives its own reason", lifecycle: { message: null, teardown: { attempt: 2 } } },
  { name: "BB does not say which try it is at", lifecycle: { message: null, teardown: undefined } },
];

for (const doubt of DOUBTS) {
  test(`a machine whose BB machine is removed while it joins is kept, and says why, when ${doubt.name} (#1763)`, async (t) => {
    const started = await start({ "fake-enabled": true }, { removalReadMs: 100 });
    const { harness, app, world } = started;
    t.after(() => harness.lifecycle.dispose());
    const box = await machineBeingInstalled(started, "build-1");
    const machine = box.enrol.hostId!;
    app.enrolment.dispose();
    const removing = { ...world.hosts.get(machine)!, lifecycle: { ...world.hosts.get(machine)!.lifecycle, phase: "removing", message: null, teardown: { status: "running", attempt: 1 } } };
    world.hosts.set(machine, { ...removing, lifecycle: { ...removing.lifecycle, ...doubt.lifecycle } } as never);
    if (doubt.answers === "not found") world.hosts.delete(machine);
    world.silent = doubt.answers === "nothing";
    const provider = harness.inspection.registrations.machineProviders.get("bb-box")!;
    assert.deepEqual(await within(provider.remove({ hostId: machine, resource: { boxId: box.id } } as never), "BB's removal"), { status: "removed" });
    const kept = await app.boxes.find(box.id);
    assert.deepEqual([kept?.state, kept?.enrol.state, kept?.enrol.hostId], ["ready", "failed", null]);
    assert.match(kept!.enrol.error!, /could not tell whether a person asked for that, so it kept the box\. Join BB again adds it to BB, and Remove in BB Box deletes it\.$/);
    assert.ok(harness.inspection.logEntries.some((entry) => entry.message.includes(kept!.enrol.error!)), "the log says so too");
    assert.deepEqual(releasesOf(app, box.id), []);
  });
}

test("one of your machines BB no longer has, with no removal BB told BB Box of, is kept and says why, though it does not answer at the time (#1763)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const answers = await addMachine(harness, app, { kind: "linux", name: "build-1" });
  const quiet = await armed(app, await addMachine(harness, app, { kind: "linux", name: "build-2" }));
  const fake = app.backends.get(quiet.backend) as FakeBackend;
  fake.faults.silent = quiet.guest!.ref;
  world.hosts.delete(answers.enrol.hostId!);
  world.hosts.delete(quiet.enrol.hostId!);
  await app.enrolment.sweep();
  assert.equal((await app.boxes.find(quiet.id))?.removedMachineToCheck?.machine, quiet.enrol.hostId);
  fake.faults.silent = undefined;
  await app.enrolment.sweep();
  await until("the machine that answers again to be decided", async () => {
    const current = await app.boxes.find(quiet.id);
    assert.ok(current, "kept");
    return !current.removedMachineToCheck;
  });
  for (const box of [answers, quiet]) {
    const kept = await app.boxes.find(box.id);
    assert.deepEqual([kept?.state, kept?.enrol.state], ["ready", "failed"]);
    assert.match(kept!.enrol.error!, /^BB no longer has this box's machine, and BB Box has no sign that a person removed it, so it kept the box\. /);
    assert.deepEqual(releasesOf(app, box.id), []);
  }
});

test("a removal an earlier version left to check, which does not say who asked, keeps the machine (#1763)", async (t) => {
  const { harness, app } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const box = await addMachine(harness, app, { kind: "linux", name: "build-1" });
  await app.boxes.update(box, () => ({ enrol: { state: "off", hostId: null, error: null }, removedMachineToCheck: { machine: box.enrol.hostId!, at: 1, why: "it did not answer" } }));
  await app.enrolment.sweep();
  await until("the removal to be decided", async () => {
    const current = await app.boxes.find(box.id);
    assert.ok(current, "kept");
    return !current.removedMachineToCheck;
  });
  assert.match((await app.boxes.find(box.id))?.enrol.error ?? "", /has no sign that a person removed it, so it kept the box\./);
});

test("a removal of a machine that a box no longer had, while the box does not answer, keeps the box (#1763)", async (t) => {
  const { harness, app } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const box = await armed(app, await addMachine(harness, app, { kind: "linux", name: "build-1" }));
  const machine = box.enrol.hostId!;
  await app.boxes.update(box, () => ({ enrol: { state: "off", hostId: null, error: null } }));
  const fake = app.backends.get(box.backend) as FakeBackend;
  fake.faults.silent = box.guest!.ref;
  await harness.inspection.registrations.machineProviders.get("bb-box")!.remove({ hostId: machine, resource: { boxId: box.id } } as never);
  fake.faults.silent = undefined;
  await app.enrolment.sweep();
  await until("the removal to be decided", async () => {
    const current = await app.boxes.find(box.id);
    assert.ok(current, "kept");
    return !current.removedMachineToCheck;
  });
});

test("a machine between two tries to join is kept when BB removes the machine of the last try while the box does not answer (#1763)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true }, { joinWaitsMs: [60_000] });
  t.after(() => harness.lifecycle.dispose());
  const box = await armed(app, await addMachine(harness, app, { kind: "linux", name: "build-1" }));
  const machine = box.enrol.hostId!;
  const tries = { failed: 2, next: Date.now() + 120_000, words: "The lookup timed out", problem: "dns-timeout", setup: false, machine, since: Date.now() } as const;
  await app.boxes.update(box, () => ({ enrol: { state: "enrolling", hostId: null, error: null }, joinTries: tries }));
  const host = world.hosts.get(machine)!;
  world.hosts.set(machine, { ...host, lifecycle: { ...host.lifecycle, phase: "removing", message: "The lookup timed out", teardown: { status: "running", attempt: 1 } } } as never);
  const fake = app.backends.get(box.backend) as FakeBackend;
  fake.faults.silent = box.guest!.ref;
  await harness.inspection.registrations.machineProviders.get("bb-box")!.remove({ hostId: machine, resource: { boxId: box.id } } as never);
  world.hosts.delete(machine);
  fake.faults.silent = undefined;
  assert.equal((await app.boxes.find(box.id))?.removedMachineToCheck?.machine, machine);
  await app.enrolment.sweep();
  await until("the removal to be decided", async () => {
    const current = await app.boxes.find(box.id);
    assert.ok(current, "kept");
    return !current.removedMachineToCheck;
  });
  assert.deepEqual((await app.boxes.find(box.id))?.joinTries, tries, "and tries again as planned");
});

test("the nightly rebuilds run on BB Box's own schedule at 03:00 while General's switch is on, and not while it is off", async (t) => {
  const { harness, app } = await start();
  t.after(() => harness.lifecycle.dispose());
  assert.deepEqual(
    harness.inspection.registrations.schedules.filter((schedule) => schedule.name === "nightly-images").map((schedule) => schedule.cron),
    ["0 3 * * *"],
  );
  const started = () => harness.inspection.logEntries.filter((entry) => entry.message.startsWith("Rebuilding the standard images that are due")).length;
  await harness.runSchedule("nightly-images");
  assert.equal(started(), 0, "off unless set");
  const { kinds: _, ...rest } = app.configuration.exported();
  const applied = (await harness.behavior.callRpc("config.apply", { draft: { ...rest, general: { ...rest.general, nightlyImages: true } }, revision: rest.revision })) as { ok: boolean };
  assert.ok(applied.ok, JSON.stringify(applied));
  await harness.runSchedule("nightly-images");
  assert.equal(started(), 1);
});

test("a box BB could not add as a machine says why, after BB removes the machine (the newcomer check: bb connect without a sign-in)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.bootstrapError = "Sign in to your bb account to use bb connect";

  const acquired = tool("box_acquire", { kind: "linux" });
  const box = await until("BB to give up on the machine", async () => {
    const [current] = await app.boxes.list(THREAD);
    return current && world.hosts.get(`host-${current.id}`)?.lifecycle.phase === "destroyed" ? current : null;
  });
  // As BB does then: it removes the machine through BB Box's provider, and says it is deleted.
  const hostId = `host-${box.id}`;
  const host = world.hosts.get(hostId)!;
  await harness.inspection.registrations.machineProviders.get("bb-box")!.remove({ hostId, resource: { boxId: box.id } } as never);
  world.hosts.delete(hostId);
  await app.enrolment.forgetHost(host.id);

  const reason = `Enrolling box ${box.name} failed: Sign in to your bb account to use bb connect. A box can enrol through a bb account, a machine access URL, or BB Box's tailnet.`;
  const agentReason = "This BB has no bb account, no machine access URL and no BB Box tailnet.";
  assert.match(text(await acquired), new RegExp(`BB machine: enrolment failed: ${agentReason.replace(".", "\\.")}`));
  assert.doesNotMatch(text(await acquired), /Sign in to your bb account/);
  assert.deepEqual((await app.boxes.find(box.id))?.enrol, { state: "failed", hostId: null, error: reason, agentError: agentReason });
});

test("enrolment failure names all three routes for people and only the routes this BB has for agents", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.bootstrapError = "Sign in to your bb account to use bb connect";
  world.systemConfig = {
    generalSettings: { machineServerUrl: "http://192.0.2.10:3000" },
    serverAccess: {
      effectiveUrl: "http://192.0.2.10:3000",
      urlSource: "setting",
      localNetwork: { bindHost: "127.0.0.1", addresses: [], listenerError: null },
      providers: [
        {
          id: "connect",
          displayName: "bb connect",
          description: "Use a private getbb.app address.",
          pluginId: "connect",
          routeKind: "relay",
          availability: { status: "setup-required", message: "Sign in to your bb account to use bb connect" },
          urls: [],
        },
        {
          id: "direct",
          displayName: "Manual",
          description: "Use your own domain or network address.",
          pluginId: null,
          routeKind: "custom",
          availability: { status: "available", serverUrl: "http://192.0.2.10:3000" },
          urls: ["http://192.0.2.10:3000"],
        },
      ],
    },
  };

  const acquired = await tool("box_acquire", { kind: "linux" });
  const box = (await app.boxes.list(THREAD))[0]!;
  assert.match(box.enrol.error ?? "", /bb account/);
  assert.match(box.enrol.error ?? "", /machine access URL/);
  assert.match(box.enrol.error ?? "", /BB Box's tailnet/);
  assert.match(text(acquired), /BB machine: enrolment failed: This BB has a machine access URL, and no bb account or BB Box tailnet\./);
  const status = await tool("box_status", { box: box.name });
  assert.match(text(status), /BB machine: enrolment failed: This BB has a machine access URL, and no bb account or BB Box tailnet\./);
  const threadRefusal = await tool("box_thread", { box: box.name, prompt: "say hi" });
  assert.equal(isError(threadRefusal), true);
  assert.match(text(threadRefusal), /its enrolment as a BB machine failed: This BB has a machine access URL, and no bb account or BB Box tailnet\./);
  assert.doesNotMatch(text(threadRefusal), /Sign in to your bb account/);
  assert.doesNotMatch(text(threadRefusal), /A box can enrol through/);

  world.systemConfig = {
    generalSettings: { machineServerUrl: null },
    serverAccess: {
      effectiveUrl: null,
      urlSource: null,
      localNetwork: { bindHost: "127.0.0.1", addresses: [], listenerError: null },
      providers: [
        {
          id: "connect",
          displayName: "bb connect",
          description: "Use a private getbb.app address.",
          pluginId: "connect",
          routeKind: "relay",
          availability: { status: "available", serverUrl: "https://example.getbb.app" },
          urls: ["https://example.getbb.app"],
        },
      ],
    },
  };
  const connectAcquired = await tool("box_acquire", { kind: "linux" });
  assert.match(text(connectAcquired), /BB machine: enrolment failed: This BB has a bb account, and no machine access URL or BB Box tailnet\./);

  world.systemConfig = {
    generalSettings: { machineServerUrl: null },
    serverAccess: {
      effectiveUrl: "https://bb.example.com",
      urlSource: "BB_EXTERNAL_URL",
      localNetwork: { bindHost: "127.0.0.1", addresses: [], listenerError: null },
      providers: [
        {
          id: "connect",
          displayName: "bb connect",
          description: "Use a private getbb.app address.",
          pluginId: "connect",
          routeKind: "relay",
          availability: { status: "setup-required", message: "Sign in to your bb account to use bb connect" },
          urls: [],
        },
      ],
    },
  };
  const envUrlAcquired = await tool("box_acquire", { kind: "linux" });
  assert.match(text(envUrlAcquired), /BB machine: enrolment failed: This BB has a machine access URL, and no bb account or BB Box tailnet\./);
});

test("enrolment failure reads BB 0.45 to 0.50 system.config shapes", async (t) => {
  const { harness, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.bootstrapError = "Sign in to your bb account to use bb connect";

  world.systemConfig = {
    generalSettings: { defaultMachineAccess: "direct", machineServerUrl: "http://192.0.2.10:3000" },
    serverAccess: {
      defaultProviderId: "connect",
      effectiveUrl: "http://192.0.2.10:3000",
      urlSource: "setting",
      providers: [
        {
          id: "connect",
          displayName: "bb connect",
          description: "Use a private getbb.app address.",
          pluginId: "connect",
          availability: { status: "setup-required", message: "Sign in to your bb account to use bb connect" },
        },
        {
          id: "direct",
          displayName: "Manual",
          description: "Use your own domain or network address.",
          pluginId: null,
          availability: null,
        },
      ],
    },
  };
  const directAcquired = await tool("box_acquire", { kind: "linux" });
  assert.match(text(directAcquired), /BB machine: enrolment failed: This BB has a machine access URL, and no bb account or BB Box tailnet\./);

  world.systemConfig = {
    generalSettings: { defaultMachineAccess: null, machineServerUrl: null },
    serverAccess: {
      defaultProviderId: "connect",
      effectiveUrl: null,
      urlSource: null,
      providers: [
        {
          id: "connect",
          displayName: "bb connect",
          description: "Use a private getbb.app address.",
          pluginId: "connect",
          availability: { status: "available", serverUrl: "https://example.getbb.app" },
        },
        {
          id: "direct",
          displayName: "Manual",
          description: "Use your own domain or network address.",
          pluginId: null,
          availability: null,
        },
      ],
    },
  };
  const connectAcquired = await tool("box_acquire", { kind: "linux" });
  assert.match(text(connectAcquired), /BB machine: enrolment failed: This BB has a bb account, and no machine access URL or BB Box tailnet\./);

  world.systemConfig = {
    generalSettings: { defaultMachineAccess: "direct", machineServerUrl: null },
    serverAccess: {
      defaultProviderId: "direct",
      effectiveUrl: null,
      urlSource: null,
      providers: [
        {
          id: "connect",
          displayName: "bb connect",
          description: "Use a private getbb.app address.",
          pluginId: "connect",
          availability: { status: "setup-required", message: "Sign in to your bb account to use bb connect" },
        },
        {
          id: "direct",
          displayName: "Manual",
          description: "Use your own domain or network address.",
          pluginId: null,
          availability: null,
        },
      ],
    },
  };
  const unsetDirectAcquired = await tool("box_acquire", { kind: "linux" });
  assert.match(text(unsetDirectAcquired), /BB machine: enrolment failed: This BB has no bb account, no machine access URL and no BB Box tailnet\./);
});

const DNS_TIMEOUT = "curl: (28) Resolving timed out after 10001 milliseconds";
const REFUSED = "curl: (7) Failed to connect to bb.example.com port 443 after 3 ms: Connection refused";

function failingInstaller(broken: string, words: string): string {
  return `if [ -e '${broken}' ]; then echo '${words}'; exit 1; fi`;
}

async function joinChecksOf(harness: Awaited<ReturnType<typeof start>>["harness"]) {
  const doctor = JSON.parse((await harness.behavior.runCli(["doctor", "--json"])).stdout ?? "{}") as DoctorJson;
  return doctor.sections.find((each) => each.title === "Joining BB")?.report.checks ?? [];
}

async function failedTries(app: Awaited<ReturnType<typeof start>>["app"], boxId: string, count: number): Promise<BoxRecord> {
  return until(`try ${count} to fail`, async () => {
    const box = await app.boxes.find(boxId);
    return box?.joinTries?.failed === count && box.joinTries.next !== null ? box : null;
  });
}

async function dueNow(app: Awaited<ReturnType<typeof start>>["app"], box: BoxRecord): Promise<void> {
  await app.boxes.update(box, (current) => (current.joinTries ? { joinTries: { ...current.joinTries, next: Date.now() - 1 } } : {}));
}

test("a join that failed for something that can pass, as a DNS lookup that timed out, says so plainly, is tried again at the sweep and joins", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const broken = join(tempDir("dns"), "broken");
  writeFileSync(broken, "");
  world.installer = failingInstaller(broken, DNS_TIMEOUT);

  const acquired = text(await tool("box_acquire", { kind: "linux" }));
  assert.match(acquired, /\nBB machine: joining BB: try 2 of 5 starts in (2\d|30) s\. Try 1 failed: This box could not look up BB's address in time/, "the acquire waits for the next try to be planned, so it never says the enrolment failed");
  const box = await failedTries(app, (await only(app)).id, 1);
  assert.deepEqual([box.enrol.state, box.enrol.hostId, box.joinTries?.problem, box.joinTries?.setup], ["enrolling", null, "dns-timeout", false]);
  assert.equal(box.joinTries?.words, `This box could not look up BB's address in time (${DNS_TIMEOUT}).`);
  assert.ok(box.joinTries!.next! - Date.now() > 20_000 && box.joinTries!.next! - Date.now() <= 30_000, "the second try is 30 s after the first");
  const status = text(await tool("box_status", { box: box.name }));
  assert.match(status, /BB machine: joining BB: try 2 of 5 starts in (2\d|30) s\. Try 1 failed: This box could not look up BB's address in time \(curl: \(28\) Resolving timed out after 10001 milliseconds\)\./);
  assert.doesNotMatch(status, /tailnet/);
  assert.equal((await joinChecksOf(harness))[0]?.status, "warn");

  await app.enrolment.sweep();
  assert.equal((await app.boxes.find(box.id))?.joinTries?.failed, 1, "the sweep waits until the next try is due");
  await dueNow(app, box);
  await app.enrolment.sweep();
  const second = await failedTries(app, box.id, 2);
  assert.ok(second.joinTries!.next! - Date.now() > 100_000, "the third try is 2 minutes after the second");
  assert.ok(world.events.includes(`delete host-${box.id}`), "the failed try's machine is removed before the next");

  rmSync(broken);
  await dueNow(app, second);
  await app.enrolment.sweep();
  const joined = await until("the box to join", async () => {
    const current = await app.boxes.find(box.id);
    return current?.enrol.state === "enrolled" ? current : null;
  });
  assert.equal(joined.joinTries, null);
  assert.ok(harness.inspection.logEntries.some((entry) => entry.message === `Box ${box.name} joined BB at its try 3 of 5.`));
  assert.deepEqual(await joinChecksOf(harness), []);
});

class SetAlarms implements JoinAlarm {
  readonly pending: { readonly at: number; readonly ring: () => void }[] = [];

  set(at: number, ring: () => void): () => void {
    const alarm = { at, ring };
    this.pending.push(alarm);
    return () => {
      const index = this.pending.indexOf(alarm);
      if (index >= 0) this.pending.splice(index, 1);
    };
  }

  ringAt(time: number): void {
    for (const alarm of this.pending.filter((each) => each.at <= time)) {
      this.pending.splice(this.pending.indexOf(alarm), 1);
      alarm.ring();
    }
  }
}

test("a try to join BB starts by itself once it is due, without waiting for the next sweep (a set clock)", async (t) => {
  const alarms = new SetAlarms();
  let now = Date.now() + 3_600_000;
  const { harness, app, world, tool } = await start(undefined, { joinAlarm: alarms, now: () => now });
  t.after(() => harness.lifecycle.dispose());
  const broken = join(tempDir("dns"), "broken");
  writeFileSync(broken, "");
  world.installer = failingInstaller(broken, DNS_TIMEOUT);
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const box = await failedTries(app, (await only(app)).id, 1);
  const due = box.joinTries!.next!;
  assert.deepEqual(alarms.pending.map((alarm) => alarm.at), [due], "one alarm, set for the next try");
  rmSync(broken);
  const bootstraps = world.bootstraps.length;

  now = due - 1;
  alarms.ringAt(due - 1);
  assert.equal(world.bootstraps.length, bootstraps, "nothing rings before the try is due");
  now = due;
  alarms.ringAt(due);
  await until("the retry to leave its wait", async () => {
    const current = await app.boxes.find(box.id);
    return current?.joinTries?.next === null ? current : null;
  });
  await until("the box to join with no sweep", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  assert.equal(world.bootstraps.length, bootstraps + 1);
  assert.deepEqual(alarms.pending, [], "a joined box has no try planned");
});

test("a box that cannot reach BB while other boxes on its backend joined says what failed, and gives no setup advice", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const broken = join(tempDir("dns"), "broken");
  world.installer = failingInstaller(broken, DNS_TIMEOUT);
  assert.match(text(await tool("box_acquire", { kind: "linux" })), /BB machine: enrolled/);
  writeFileSync(broken, "");
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const [, second] = await app.boxes.list(THREAD);
  let box = await failedTries(app, second!.id, 1);
  for (let failed = 2; failed <= 5; failed++) {
    await dueNow(app, box);
    await app.enrolment.sweep();
    box = await failedTries(app, box.id, failed);
  }
  assert.equal(box.enrol.state, "failed");
  assert.equal(box.joinTries?.setup, false);
  assert.equal(
    box.enrol.error,
    `This box could not look up BB's address in time (${DNS_TIMEOUT}). It failed 5 tries. Other boxes on ${box.backendLabel} joined BB, so BB's setup is fine: the fault is in this box's network. BB Box tries again every 30 minutes for up to 24 hours; Join BB again tries at once.`,
  );
  assert.ok(box.joinTries!.next! - Date.now() > 25 * 60_000, "it keeps trying every 30 minutes");
  assert.doesNotMatch(text(await tool("box_status", { box: box.name })), /tailnet|not reachable from/);
  const [check] = await joinChecksOf(harness);
  assert.deepEqual([check?.status, check?.detail], ["warn", box.enrol.error]);
});

test("a box whose connection to BB is refused while no box on its backend reaches BB gives the setup advice at once, as does each other box there", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const broken = join(tempDir("refused"), "broken");
  writeFileSync(broken, "");
  world.installer = failingInstaller(broken, REFUSED);
  for (let made = 0; made < 2; made++) assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const boxes = await Promise.all((await app.boxes.list(THREAD)).map((box) => failedTries(app, box.id, 1)));
  for (const box of boxes) {
    assert.equal(box.enrol.state, "failed", "refused from every box of its backend: a setup problem, not tried 5 times first");
    assert.equal(box.joinTries?.setup, true);
    assert.equal(
      box.enrol.error,
      `This box found BB's address, but nothing there accepted the connection: it was refused (${REFUSED}). It failed 1 try. No box on ${box.backendLabel} can reach BB, so BB's address is likely one its boxes cannot reach: turn the tailnet on in BB Box's settings, or give BB a URL its boxes can reach (docs/guide/tailnet.md). BB Box tries again every 30 minutes for up to 24 hours; Join BB again tries at once.`,
    );
  }
  assert.deepEqual((await joinChecksOf(harness)).map((check) => check.status), ["fail", "fail"]);
});

test("Check now tries again at once to add a box waiting for its next try, and a box that gave up starts its tries again", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const broken = join(tempDir("dns"), "broken");
  writeFileSync(broken, "");
  world.installer = failingInstaller(broken, DNS_TIMEOUT);
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const waiting = await failedTries(app, (await only(app)).id, 1);
  assert.ok(waiting.joinTries!.next! > Date.now() + 20_000);

  rmSync(broken);
  const checked = await app.checkNow(THREAD, waiting.name);
  assert.deepEqual([checked.enrol.state, checked.joinTries?.failed], ["enrolling", 1]);
  await until("the box to join", async () => (await app.boxes.find(waiting.id))?.enrol.state === "enrolled");

  writeFileSync(broken, "");
  world.installer = failingInstaller(broken, REFUSED);
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const [, second] = await app.boxes.list(THREAD);
  const refusedOnce = await failedTries(app, second!.id, 1);
  assert.deepEqual([refusedOnce.enrol.state, refusedOnce.joinTries?.setup], ["enrolling", false], "another box on its backend joined, so a refused connection is this box's, and is tried again");
  const gaveUp = (await app.boxes.update(refusedOnce, (current) => ({ enrol: { state: "failed", hostId: null, error: "It failed 5 tries." }, joinTries: { ...current.joinTries!, failed: 5 } })))!;
  rmSync(broken);
  const again = await app.checkNow(THREAD, gaveUp.name);
  assert.deepEqual([again.enrol.state, again.joinTries?.failed], ["enrolling", 0], "a person's Check now starts the tries again");
  await until("the box to join", async () => (await app.boxes.find(gaveUp.id))?.enrol.state === "enrolled");
});

test("after 24 hours of failed tries BB Box gives up: the box says so, the sweep tries no more, and Join BB again starts a new round (clock set ahead)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const broken = join(tempDir("dns"), "broken");
  writeFileSync(broken, "");
  world.installer = failingInstaller(broken, DNS_TIMEOUT);
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  let box = await failedTries(app, (await only(app)).id, 1);
  const since = box.joinTries!.since!;
  for (let failed = 2; failed <= 5; failed++) {
    await dueNow(app, box);
    await app.enrolment.sweep();
    box = await failedTries(app, box.id, failed);
  }
  assert.match(box.enrol.error ?? "", /BB Box tries again every 30 minutes for up to 24 hours; Join BB again tries at once\.$/);

  t.mock.timers.enable({ apis: ["Date"], now: since + 24 * 3_600_000 });
  await dueNow(app, box);
  await app.enrolment.sweep();
  const gaveUp = await until("BB Box to give up", async () => {
    const current = await app.boxes.find(box.id);
    return current?.joinTries?.failed === 6 ? current : null;
  });
  assert.deepEqual([gaveUp.enrol.state, gaveUp.joinTries?.next], ["failed", null]);
  assert.match(gaveUp.enrol.error ?? "", /It failed 6 tries\. .* BB Box gave up after 24 hours of tries; Join BB again starts a new round\.$/);
  assert.match(text(await tool("box_status", { box: box.name })), /BB machine: enrolment failed: .*BB Box gave up after 24 hours of tries/);
  const bootstraps = world.bootstraps.length;
  t.mock.timers.setTime(since + 48 * 3_600_000);
  await app.enrolment.sweep();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(world.bootstraps.length, bootstraps, "no try after BB Box gave up");

  rmSync(broken);
  const again = await app.checkNow(THREAD, box.name);
  assert.deepEqual([again.enrol.state, again.joinTries?.failed, again.joinTries?.since], ["enrolling", 0, since + 48 * 3_600_000]);
  await until("the box to join", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
});

const BEFORE_TRIES = (box: string, backend: string) =>
  `BB's server is not reachable from ${backend}: turn the tailnet on in BB Box's settings, or give BB a URL its boxes can reach (docs/guide/tailnet.md). Enrolling box ${box} failed: Machine bootstrap command failed:\n\n${DNS_TIMEOUT}\nThe installer exited with 28.`;

async function failedBeforeTheTries(app: Awaited<ReturnType<typeof start>>["app"], world: Awaited<ReturnType<typeof start>>["world"], box: BoxRecord): Promise<BoxRecord> {
  world.hosts.delete(box.enrol.hostId!);
  return (await app.boxes.update(box, (current) => ({ enrol: { state: "failed", hostId: null, error: BEFORE_TRIES(current.name, current.backendLabel) }, joinTries: null })))!;
}

function powerEvents(app: Awaited<ReturnType<typeof start>>["app"], boxId: string): string[] {
  return app.boxLog
    .events(boxId)
    .map((event) => event.kind)
    .filter((kind) => /start|stop|resize|restart/.test(kind));
}

function untouched(app: Awaited<ReturnType<typeof start>>["app"], before: BoxRecord, powered: readonly string[], after: BoxRecord): void {
  assert.equal(after.state, "ready");
  assert.equal(after.readyAt, before.readyAt, "the box was not restarted");
  assert.deepEqual(powerEvents(app, after.id), powered, "the box was not started, stopped, restarted or resized");
}

test("a box whose join failed on a DNS timeout before BB Box tried such failures again is picked up by the sweep, says what failed without setup advice, and joins", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const enrolled = await until("the box to join", async () => {
    const current = await app.boxes.find((await only(app)).id);
    return current?.enrol.state === "enrolled" ? current : null;
  });
  const before = await failedBeforeTheTries(app, world, enrolled);
  const powered = powerEvents(app, before.id);
  const broken = join(tempDir("dns"), "broken");
  writeFileSync(broken, "");
  world.installer = failingInstaller(broken, DNS_TIMEOUT);
  const bootstraps = world.bootstraps.length;

  await app.enrolment.sweep();
  const planned = await failedTries(app, before.id, 1);
  assert.deepEqual([planned.enrol.state, planned.joinTries?.problem, planned.joinTries?.setup], ["enrolling", "dns-timeout", false]);
  assert.equal(planned.joinTries?.words, `This box could not look up BB's address in time (${DNS_TIMEOUT}).`);
  assert.equal(world.bootstraps.length, bootstraps, "the sweep plans the tries, starting 30 s later, as after any first failure");
  assert.ok(harness.inspection.logEntries.some((entry) => entry.message.startsWith(`Box ${before.name} could not join BB and had no tries planned`)));
  const status = text(await tool("box_status", { box: before.name }));
  assert.doesNotMatch(status, /tailnet|not reachable from/);
  await app.enrolment.sweep();
  assert.equal((await app.boxes.find(before.id))?.joinTries?.failed, 1, "a second sweep plans nothing more");

  await dueNow(app, planned);
  await app.enrolment.sweep();
  const second = await failedTries(app, before.id, 2);
  assert.ok(second.joinTries!.next! - Date.now() > 100_000, "the next try backs off to 2 minutes");
  rmSync(broken);
  await dueNow(app, second);
  await app.enrolment.sweep();
  const joined = await until("the box to join by itself", async () => {
    const current = await app.boxes.find(before.id);
    return current?.enrol.state === "enrolled" ? current : null;
  });
  assert.equal(joined.joinTries, null);
  untouched(app, before, powered, joined);
});

const SLOW = "BB did not finish adding the box as a machine within 5 minutes.";

async function joinedBox(app: Awaited<ReturnType<typeof start>>["app"], tool: Awaited<ReturnType<typeof start>>["tool"]): Promise<BoxRecord> {
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  return until("the box to join", async () => {
    const current = await app.boxes.find((await only(app)).id);
    return current?.enrol.state === "enrolled" ? current : null;
  });
}

function machineLeftAlone(world: Awaited<ReturnType<typeof start>>["world"], hostId: string, events: number, bootstraps: number): void {
  assert.deepEqual(world.events.slice(events).filter((event) => event.includes(hostId) || event.startsWith("create")), [], "BB's machine was neither removed nor made again");
  assert.equal(world.bootstraps.length, bootstraps, "BB's installer did not run, so BB's daemon in the box was not stopped");
  assert.equal(world.hosts.get(hostId)?.status, "connected");
}

test("an old slow failure whose machine BB has connected is recorded as a BB machine by the sweep: the machine is not removed and the box is not added again (review 1336)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const joined = await joinedBox(app, tool);
  const hostId = joined.enrol.hostId!;
  await app.boxes.update(joined, () => ({ enrol: { state: "failed", hostId, error: SLOW }, joinTries: null }));
  const events = world.events.length;
  const bootstraps = world.bootstraps.length;

  await app.enrolment.sweep();
  const kept = await until("the box to be recorded as a BB machine", async () => {
    const current = await app.boxes.find(joined.id);
    return current?.enrol.state === "enrolled" ? current : null;
  });
  assert.deepEqual([kept.enrol.hostId, kept.joinTries], [hostId, null]);
  await app.enrolment.sweep();
  await new Promise((resolve) => setTimeout(resolve, 200));
  machineLeftAlone(world, hostId, events, bootstraps);
});

test("a try that is due, Join BB again, bb box enrol and box_enrol leave a machine BB still has alone, and record the box as a BB machine (review 1336)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const joined = await joinedBox(app, tool);
  const hostId = joined.enrol.hostId!;
  const slowRecord = { enrol: { state: "failed" as const, hostId, error: SLOW }, joinTries: null };
  const events = world.events.length;
  const bootstraps = world.bootstraps.length;

  await app.boxes.update(joined, () => ({ enrol: { state: "enrolling", hostId: null, error: null }, joinTries: { failed: 1, next: Date.now() - 1, words: SLOW, problem: "slow", setup: false, machine: hostId, since: Date.now() } }));
  await app.enrolment.sweep();
  await until("the due try to find the machine", async () => (await app.boxes.find(joined.id))?.enrol.state === "enrolled");

  await app.boxes.update(joined, () => slowRecord);
  const cli = await harness.behavior.runCli(["enrol", joined.name, "--thread", THREAD]);
  assert.equal(cli.stdout, `Box ${joined.name} is a BB machine already, as machine ${hostId}. Nothing changed.\n`);

  await app.boxes.update(joined, () => slowRecord);
  assert.match(text(await tool("box_enrol", { box: joined.name })), new RegExp(`is a BB machine already, as machine ${hostId}\\. Nothing changed\\.$`));

  await app.boxes.update(joined, () => slowRecord);
  const page = (await harness.behavior.callRpc("enrol", { threadId: THREAD, box: joined.id })) as { box: { enrol: { state: string; hostId: string | null } } | null; error: string | null };
  assert.deepEqual([page.error, page.box?.enrol.state, page.box?.enrol.hostId], [null, "enrolled", hostId]);
  machineLeftAlone(world, hostId, events, bootstraps);
});

test("a machine BB is still adding is not removed: Join BB again says the box is joining, and changes nothing (review 1336)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const joined = await joinedBox(app, tool);
  const hostId = joined.enrol.hostId!;
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, lifecycle: { ...world.hosts.get(hostId)!.lifecycle, phase: "creating" } });
  await app.boxes.update(joined, () => ({ enrol: { state: "failed", hostId, error: SLOW }, joinTries: null }));
  const events = world.events.length;
  const bootstraps = world.bootstraps.length;
  const cli = await harness.behavior.runCli(["enrol", joined.name, "--thread", THREAD]);
  assert.match(cli.stdout ?? "", new RegExp(`^Box ${joined.name} is joining BB now, so nothing else was started\\.`));
  await app.enrolment.sweep();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(world.events.slice(events).filter((event) => event.includes(hostId)), []);
  assert.equal(world.bootstraps.length, bootstraps);
  assert.deepEqual((await app.boxes.find(joined.id))?.enrol, { state: "failed", hostId, error: SLOW });
});

test("with enrolment off, the sweep plans no tries for a thread's box that failed before the retries (review 1336)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const off = await only(app);
  const failed = (await app.boxes.update(off, (current) => ({ enrol: { state: "failed", hostId: null, error: BEFORE_TRIES(current.name, current.backendLabel) }, joinTries: null })))!;
  const bootstraps = world.bootstraps.length;
  await app.enrolment.sweep();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const after = (await app.boxes.find(failed.id))!;
  assert.deepEqual([after.enrol, after.joinTries], [failed.enrol, null]);
  assert.equal(world.bootstraps.length, bootstraps);
});

test("a failure that cannot pass, as bb connect without a sign-in, is not picked up by the sweep", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const enrolled = await until("the box to join", async () => {
    const current = await app.boxes.find((await only(app)).id);
    return current?.enrol.state === "enrolled" ? current : null;
  });
  world.hosts.delete(enrolled.enrol.hostId!);
  const failed = (await app.boxes.update(enrolled, () => ({ enrol: { state: "failed", hostId: null, error: "Enrolling box x failed: Sign in to your bb account to use bb connect" }, joinTries: null })))!;
  await app.enrolment.sweep();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual((await app.boxes.find(failed.id))?.enrol, failed.enrol);
  assert.equal((await app.boxes.find(failed.id))?.joinTries, null);
});

test("bb box enrol adds a ready box that is not a BB machine without restarting it, and leaves one that is as it is", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const off = await only(app);
  assert.equal(off.enrol.state, "off");
  const bootstraps = world.bootstraps.length;
  const powered = powerEvents(app, off.id);

  const added = await harness.behavior.runCli(["enrol", off.name, "--thread", THREAD]);
  assert.equal(added.exitCode, 0, added.stderr);
  const joined = (await app.boxes.find(off.id))!;
  assert.equal(joined.enrol.state, "enrolled");
  assert.equal(added.stdout, `Box ${off.name} joined BB as machine ${joined.enrol.hostId}. BB Box ran BB's installer in it as its user, and did not restart, stop or resize it.\n`);
  assert.equal(world.bootstraps.length, bootstraps + 1);
  untouched(app, off, powered, joined);

  const events = world.events.length;
  const again = await harness.behavior.runCli(["enrol", off.name, "--thread", THREAD]);
  assert.equal(again.exitCode, 0);
  assert.equal(again.stdout, `Box ${off.name} is a BB machine already, as machine ${joined.enrol.hostId}. Nothing changed.\n`);
  assert.equal(world.bootstraps.length, bootstraps + 1, "no installer ran");
  assert.deepEqual(world.events.slice(events), [], "BB was asked for nothing");
  assert.deepEqual((await app.boxes.find(off.id))?.enrol, joined.enrol);

  const json = JSON.parse((await harness.behavior.runCli(["enrol", off.name, "--thread", THREAD, "--json"])).stdout ?? "{}") as { is: string };
  assert.equal(json.is, "joined");
});

test("bb box enrol tries at once on a box that could not join, says why when it fails, and refuses a box that is not ready without starting it", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const broken = join(tempDir("dns"), "broken");
  writeFileSync(broken, "");
  world.installer = failingInstaller(broken, DNS_TIMEOUT);
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const waiting = await failedTries(app, (await only(app)).id, 1);
  const powered = powerEvents(app, waiting.id);

  const failedAgain = await harness.behavior.runCli(["enrol", waiting.name, "--thread", THREAD]);
  assert.equal(failedAgain.exitCode, 1);
  assert.match(failedAgain.stderr ?? "", new RegExp(`^Box ${waiting.name} did not join BB at this try\\. It is joining BB: try 3 of 5 starts in \\d+ min\\. Try 2 failed: This box could not look up BB's address in time \\(curl: \\(28\\) Resolving timed out after 10001 milliseconds\\)\\.\\n$`));

  rmSync(broken);
  const answer = text(await tool("box_enrol", { box: waiting.name }));
  const joined = (await app.boxes.find(waiting.id))!;
  assert.equal(joined.enrol.state, "enrolled");
  assert.equal(answer, `Box ${waiting.name} joined BB as machine ${joined.enrol.hostId}. BB Box ran BB's installer in it as its user, and did not restart, stop or resize it.`);
  untouched(app, waiting, powered, joined);
  assert.match(text(await tool("box_enrol", { box: waiting.name })), /is a BB machine already, as machine .*\. Nothing changed\.$/);

  assert.match(text(await tool("box_stop", { box: waiting.name })), /is stopped/);
  const refused = await harness.behavior.runCli(["enrol", waiting.name, "--thread", THREAD]);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr ?? "", /is stopped, and only a ready box can join BB\. BB Box does not start a box to add it to BB: start it first\./);
  assert.equal((await app.boxes.find(waiting.id))?.state, "stopped");
});

test("bb box enrol --machine adds one of your machines that could not join, and the box page's Join BB again does the same over RPC", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true, "boxes-per-thread": 1 });
  t.after(() => harness.lifecycle.dispose());
  const mine = await addMachine(harness, app, { kind: "linux", name: "build-1" });
  const before = await failedBeforeTheTries(app, world, mine);
  const powered = powerEvents(app, before.id);
  const added = await harness.behavior.runCli(["enrol", "build-1", "--machine"]);
  assert.equal(added.exitCode, 0, added.stderr);
  const joined = (await app.boxes.find(before.id))!;
  assert.equal(joined.enrol.state, "enrolled");
  assert.equal(joined.threadId, OPERATOR, "it stays one of your machines");
  untouched(app, before, powered, joined);

  const again = await failedBeforeTheTries(app, world, joined);
  const answer = (await harness.behavior.callRpc("enrol", { threadId: OPERATOR, box: again.id })) as { box: { enrol: { state: string } } | null; error: string | null };
  assert.equal(answer.error, null);
  assert.equal(answer.box?.enrol.state, "enrolling", "the page's action answers at once, and the page shows the try");
  await until("the machine to join", async () => (await app.boxes.find(again.id))?.enrol.state === "enrolled");
});

test("the schedule of tries ends 24 hours after a round's first failure", () => {
  const since = 1_000_000;
  const plan = (now: number) => nextTry({ failed: 7, problem: "dns-timeout", verdict: "others joined", now, since });
  assert.deepEqual(plan(since + 23 * 3_600_000), { gaveUp: true, next: since + 23.5 * 3_600_000, setup: false });
  assert.deepEqual(plan(since + 23.5 * 3_600_000), { gaveUp: true, next: since + 24 * 3_600_000, setup: false });
  assert.equal(plan(since + 23.6 * 3_600_000).next, null);
  assert.equal(nextTry({ failed: 2, problem: "dns-timeout", verdict: "unknown", now: since, since }).next, since + 2 * 60_000);
});

test("a join's failure says what failed in plain words first, and only a failure to reach BB is tried again", () => {
  const production = `Enrolling box quiet-oak failed: Machine bootstrap command failed:\n\n${DNS_TIMEOUT}\nThe installer exited with 28.`;
  assert.equal(plainJoinFailure(production), `This box could not look up BB's address in time (${DNS_TIMEOUT}).`);
  assert.equal(joinProblem(production)?.problem, "dns-timeout");
  assert.equal(joinProblem("curl: (6) Could not resolve host: bb.example.com")?.problem, "dns");
  assert.equal(joinProblem("curl: (7) Failed to connect to bb.example.com port 443 after 2 ms: No route to host")?.problem, "unroutable");
  assert.equal(joinProblem("curl: (28) Failed to connect to bb.example.com port 443 after 10002 ms: Timeout was reached")?.problem, "timeout");
  assert.equal(joinProblem("curl: (56) Recv failure: Connection reset by peer")?.problem, "reset");
  assert.deepEqual(joinProblem(plainJoinFailure(production)), joinProblem(production), "the plain words keep curl's, so they are read the same again");
  assert.equal(joinProblem("Enrolling box quiet-oak failed: Sign in to your bb account to use bb connect"), null);
  assert.equal(plainJoinFailure("Enrolling box quiet-oak failed: exit 1"), "Enrolling box quiet-oak failed: exit 1");
});

test("the enrolment's log lists its steps in the order they started, with the access setup's parts", () => {
  const timeline = (marks: Record<string, number>) => {
    const phases = new Phases(1_000);
    for (const [step, at] of Object.entries(marks)) phases.mark(step, 1_000 + at);
    return phases.line("b");
  };
  // BB answers the request after it calls create; the access setup runs alongside the installer.
  const marks = { called: 20, prepared: 20, install: 40, requested: 100, access: 110, names: 500, env: 800, accessed: 3_730, installed: 5_020, bootstrapped: 5_050, connected: 5_150 };
  assert.equal(
    timeline({ ...marks, enrolled: 5_150 }),
    "Enrolled box b 5.15 s after it was ready: asking BB 0.10 s alongside, BB calling BB Box's create 0.02 s, reaching the box 0.00 s, " +
      "BB preparing the enrolment 0.02 s, BB's installer in the box 4.98 s, setting up the thread's access 3.62 s alongside " +
      "(fetching the variable names 0.39 s, reaching the box and back 0.30 s, running the script 2.93 s), " +
      "BB waiting for the daemon 0.03 s, BB showing the machine connected 0.10 s, finishing 0.00 s.",
  );
  // An access setup that ends after the machine connects is waited for; without the script's own time, its parts are left out.
  const { env: _, ...untimed } = marks;
  assert.match(
    timeline({ ...untimed, accessed: 5_650, enrolled: 5_660 }),
    /^Enrolled box b 5\.66 s after .*, setting up the thread's access 5\.54 s alongside, BB waiting .*, BB showing the machine connected 0\.10 s, waiting for the access setup 0\.50 s, finishing 0\.01 s\.$/,
  );
});

test("an enrolment followed again after a restart is timed from then, not from when the box was ready", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  // As if BB Box restarted while BB installed its daemon, an hour after the box was ready.
  const hostId = `host-${box.id}`;
  const host = makeHostResponse({ id: hostId, status: "connected", machineProviderId: "bb-box" });
  world.hosts.set(hostId, { ...host, lifecycle: { ...host.lifecycle, phase: "active" } });
  await app.boxes.update(box, () => ({ readyAt: box.readyAt! - 3_600_000, enrol: { state: "enrolling", hostId, error: null } }));
  await app.enrolment.resume();
  const enrolled = await until("enrolment", async () => {
    const current = await app.boxes.find(box.id);
    return current?.enrol.state === "enrolled" ? current : null;
  });
  assert.equal(enrolled.timings.enrol, undefined, "the box shows no enrolment time");
  const logged = harness.inspection.logEntries.map((entry) => entry.message).find((line) => line.startsWith(`Enrolled box ${box.name} `));
  assert.match(logged ?? "", new RegExp(`^Enrolled box ${box.name} [0-4]\\.\\d\\d s after BB Box resumed following it: `));
});

test("a stopped box starts again and BB's daemon is started with the same key", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());

  await tool("box_acquire", {});
  const box = await only(app);
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  assert.match(text(await tool("box_stop", { box: box.name })), /is stopped/);
  const refused = await tool("box_run", { box: box.name, command: "true" });
  assert.ok(isError(refused));
  assert.match(text(refused), /Next: box_status gives the box's state, and box_start starts a stopped box\./);
  assert.match(text(await tool("box_start", { box: box.name })), /State: ready/);
  await until("reconnect", async () => world.bootstraps.length === 2);
  assert.deepEqual(world.bootstraps, [box.id, box.id]);
});

test("on a Mac that booted, BB's daemon loaded at login is unloaded and the bootstrap runs again, so the reconnect works (#416)", async (t) => {
  // A launchctl that keeps whether the job is loaded in a file in the box's home.
  const bin = tempDir("launchctl");
  writeFileSync(join(bin, "launchctl"), `#!/bin/sh\necho "$*" >> "$HOME/launchctl.log"\ncase "$1" in print) [ -f "$HOME/loaded" ] ;; bootout) rm -f "$HOME/loaded" ;; esac\n`);
  chmodSync(join(bin, "launchctl"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const macos: BoxKind = { ...FAKE_KINDS[0]!, id: "macos", label: "macOS", capabilities: { ...FAKE_KINDS[0]!.capabilities, os: "macos", features: [] } };
  const { harness, app, world, tool } = await start({ "fake-enabled": true }, { kinds: [macos] });
  t.after(() => harness.lifecycle.dispose());

  await tool("box_acquire", { kind: "macos" });
  const box = await only(app);
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  // BB's installer, as on a Mac: launchctl bootstrap fails while the job is loaded.
  world.installer = `mkdir -p Library/LaunchAgents && : > Library/LaunchAgents/app.getbb.host-daemon.srv-host-${box.id}.plist && : > Library/LaunchAgents/app.getbb.host-daemon.srv-host-other.plist; if [ -f loaded ]; then echo 'Bootstrap failed: 5: Input/output error'; exit 1; fi; : > loaded`;
  // launchd loads it at login after the boot.
  await tool("box_run", { box: box.name, command: ": > loaded" });
  assert.match(text(await tool("box_stop", { box: box.name })), /is stopped/);
  assert.match(text(await tool("box_start", { box: box.name })), /State: ready/);
  await until("the bootstrap again", async () => world.bootstraps.length === 3);
  const log = text(await tool("box_run", { box: box.name, command: "cat launchctl.log" }));
  assert.match(log, new RegExp(`print gui/\\d+/app\\.getbb\\.host-daemon\\.srv-host-${box.id}\\nbootout gui/\\d+/app\\.getbb\\.host-daemon\\.srv-host-${box.id}\\nprint`));
  assert.doesNotMatch(log, /host-other/, "another machine's daemon is left alone");
  const after = (await app.boxes.find(box.id))!;
  assert.equal(after.enrol.state, "enrolled");
  assert.equal(after.enrol.error, null);
  assert.deepEqual(world.bootstraps, [box.id, box.id, box.id]);
});

test("a box whose host keeps BB's daemon, as a slot on a shared iOS host, runs BB's installer with BB_INSTALL_SKIP_SERVICE=1 and then hands the daemon to its host, at every bootstrap (064)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true }, { daemonKeptByHost: true, appUrl: "https://bb.example.test" });
  t.after(() => harness.lifecycle.dispose());
  world.installer = `printf 'skip-service=%s port=%s\\n' "\${BB_INSTALL_SKIP_SERVICE:-unset}" "$(cat "$HOME/.bb-machines/bb.example.test/host-daemon-port")" >> installer.log`;

  await tool("box_acquire", {});
  const box = await only(app);
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  const takeOvers = () => world.backend!.calls.filter((call) => call.startsWith("take over "));
  assert.deepEqual(takeOvers(), [`take over ${box.guest!.ref}`]);
  assert.match(text(await tool("box_run", { box: box.name, command: "cat installer.log" })), /^skip-service=1 port=38900$/m, "BB's installer finds the slot's own daemon port, so slots enrolling at once never race for one");

  const hostId = `host-${box.id}`;
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  await app.enrolment.sweep();
  assert.deepEqual(world.bootstraps, [box.id, box.id]);
  assert.equal(takeOvers().length, 2, "the host takes BB's daemon over again after a reconnect");
  assert.doesNotMatch(text(await tool("box_run", { box: box.name, command: "cat installer.log" })), /skip-service=unset/);
});

test("a box whose backend keeps no daemon runs BB's installer as it always has", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.installer = `printf 'skip-service=%s\\n' "\${BB_INSTALL_SKIP_SERVICE:-unset}" >> installer.log`;
  await tool("box_acquire", {});
  const box = await only(app);
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  assert.match(text(await tool("box_run", { box: box.name, command: "cat installer.log" })), /^skip-service=unset$/m);
  assert.deepEqual(world.backend!.calls.filter((call) => call.startsWith("take over ")), []);
});

test("the sweep starts BB's daemon again in a ready box that BB shows disconnected", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());

  await tool("box_acquire", {});
  const box = await only(app);
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  await app.enrolment.sweep();
  assert.deepEqual(world.bootstraps, [box.id], "a connected machine is left alone");

  // The box rebooted without bb-box: BB's daemon is not running.
  const hostId = `host-${box.id}`;
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  await app.enrolment.sweep();
  assert.deepEqual(world.bootstraps, [box.id, box.id], "bootstrapped again with the box ID");

  // BB no longer has the machine: the box is no longer enrolled.
  world.hosts.delete(hostId);
  await app.enrolment.sweep();
  assert.equal((await app.boxes.find(box.id))?.enrol.state, "off");
  assert.equal(world.bootstraps.length, 2);
});

test("a kind keeps a spare box as a BB machine, which box_acquire claims, renames and reconnects, and another takes its place (032)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());

  const { kinds: _, ...rest } = app.configuration.exported();
  const applied = (await harness.behavior.callRpc("config.apply", { draft: { ...rest, kinds: { linux: { spares: 1 } } }, revision: rest.revision })) as { ok: boolean };
  assert.ok(applied.ok, JSON.stringify(applied));
  const spare = await until("a spare", async () => (await app.boxes.list(SPARES)).find((box) => box.enrol.state === "enrolled"));
  const hostId = `host-${spare.id}`;
  await until("its machine", async () => world.hosts.get(hostId)?.lifecycle.phase === "active");
  assert.equal(world.hosts.get(hostId)?.name, `${spare.name} (spare)`);
  assert.doesNotMatch(text(await tool("box_list", {})), new RegExp(spare.name));

  // The panel and the settings page show it as ready (#121).
  const state = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { kinds: { id: string; spares: unknown }[] };
  assert.deepEqual(state.kinds.find((kind) => kind.id === "linux")!.spares, { target: 1, ready: 1, making: 0 });
  const config = (await harness.behavior.callRpc("config.get", null)) as { kinds: { id: string; spares: unknown }[] };
  assert.deepEqual(config.kinds.find((kind) => kind.id === "linux")!.spares, { ready: 1, making: 0 });

  // A thread runs on the spare's machine, so an acquire leaves it.
  world.onHost.set(hostId, [{ id: "thr_picker", title: null, status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  const other = text(await tool("box_acquire", { kind: "linux" }));
  assert.doesNotMatch(other, new RegExp(spare.name));
  await tool("box_release", { box: (await only(app)).name });
  // An archived thread does not hold it (036).
  world.onHost.set(hostId, [{ id: "thr_picker", title: null, status: "idle", hasPendingInteraction: false, archivedAt: 1, deletedAt: null }]);

  // BB shows the spare's machine disconnected, as after the box rebooted.
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  const bootstraps = world.bootstraps.length;
  const acquired = text(await tool("box_acquire", { kind: "linux" }));
  assert.match(acquired, new RegExp(`\\b${spare.name}\\b`));
  assert.match(acquired, /BB machine: enrolled/);
  assert.match(acquired, /Timings: claiming a spare \d+(?: ms|\.\d s), total \d+(?: ms|\.\d s)/);
  const box = await only(app);
  assert.equal(box.id, spare.id);
  assert.equal(world.hosts.get(hostId)?.name, box.name);
  assert.equal(text(await tool("box_run", { box: box.name, command: "echo claimed" })).match(/stdout:\n(\w+)/)?.[1], "claimed");
  assert.deepEqual(world.bootstraps.slice(bootstraps).filter((key) => key === box.id), [box.id], "the claim started BB's daemon again, with the box ID");
  assert.equal(world.hosts.get(hostId)?.status, "connected");

  const next = await until("another spare", async () => (await app.boxes.list(SPARES)).find((spare) => spare.enrol.state === "enrolled"));
  assert.notEqual(next.id, box.id);
  await until("its machine", async () => world.hosts.get(`host-${next.id}`)?.name === `${next.name} (spare)`);
});

test("where a stop keeps a box's session, a spare waits stopped as a BB machine, which a claim starts and then renames, and another takes its place (#539)", async (t) => {
  const { harness, app, world, tool } = await start(undefined, { keepsSession: (kind) => kind === "linux" });
  t.after(() => harness.lifecycle.dispose());
  const { kinds: _, ...rest } = app.configuration.exported();
  const applied = (await harness.behavior.callRpc("config.apply", { draft: { ...rest, kinds: { linux: { spares: 1 } } }, revision: rest.revision })) as { ok: boolean };
  assert.ok(applied.ok, JSON.stringify(applied));
  const waiting = async (not?: string) => (await app.boxes.list(SPARES)).find((box) => box.id !== not && box.state === "stopped" && box.enrol.state === "enrolled");
  const spare = await until("a spare waiting stopped", () => waiting());
  const hostId = `host-${spare.id}`;
  // Its machine's name says it waits stopped, as BB shows the machine offline meanwhile.
  await until("its machine named as a stopped spare", async () => world.hosts.get(hostId)?.name === `${spare.name} (spare, stopped)`);
  const state = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { kinds: { id: string; spares: unknown; offers: { ready: number; spareStarts?: boolean }[] }[] };
  const linux = state.kinds.find((kind) => kind.id === "linux")!;
  assert.deepEqual(linux.spares, { target: 1, ready: 1, making: 0 }, "it counts as ready");
  // The form says the spare is ready in seconds rather than now, as a claim resumes it first.
  assert.deepEqual(linux.offers.map((offer) => [offer.ready, offer.spareStarts]), [[1, true]]);

  // BB shows its machine disconnected while it waits, and the upkeep keeps it.
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  await app.boxes.keepSpares();
  assert.equal((await app.boxes.list(SPARES)).find((box) => box.id === spare.id)?.state, "stopped");

  const relabels = world.backend!.relabels.length;
  // Its resume takes a moment, which the claim's time counts.
  world.backend!.powerGate = new Promise((resolve) => setTimeout(resolve, 300));
  const acquired = text(await tool("box_acquire", { kind: "linux" }));
  world.backend!.powerGate = null;
  assert.match(acquired, new RegExp(`\\b${spare.name}\\b`));
  assert.match(acquired, /State: ready/);
  assert.match(acquired, /BB machine: enrolled/);
  assert.match(acquired, /\nTimings: claiming a spare \d+ ms, resuming it [\d.]+ (ms|s), total [\d.]+ (ms|s)/);
  const box = await only(app);
  assert.equal(box.id, spare.id);
  const { spare: claim = 0, spareResume = 0, total = 0, spareReconnect = 0 } = box.timings;
  assert.ok(spareResume >= 250, `the resume, ${spareResume} ms`);
  assert.equal(total, claim + spareResume, "the claim's total counts the resume");
  // Until BB shows its machine connected with the thread's access, from the claim, as a step of its own after the total.
  assert.match(acquired, /, total [\d.]+ (ms|s)(, naming it for its owner [\d.]+ (ms|s))?, BB machine reconnecting [\d.]+ (ms|s)/);
  assert.ok(spareReconnect >= spareResume, `the reconnect, ${spareReconnect} ms, from the claim`);
  await until("the rename", async () => world.hosts.get(hostId)?.name === box.name);
  await until("the start to reconnect its machine", async () => world.hosts.get(hostId)?.status === "connected");
  assert.deepEqual(world.backend!.relabelPowers.slice(relabels), ["running"], "relabelled once it had started");
  assert.equal(text(await tool("box_run", { box: box.name, command: "echo claimed" })).match(/stdout:\n(\w+)/)?.[1], "claimed");

  await until("another spare waiting stopped", () => waiting(box.id));
});

test("a Windows kind keeps its spare as a manual machine enrolled ahead, which a claim renames and a release removes, and New box refuses Windows by name (#539)", async (t) => {
  const kind: BoxKind = { ...FAKE_WINDOWS_KIND, capabilities: { ...FAKE_WINDOWS_KIND.capabilities, enrol: true } };
  const shell = join(tempDir("windows-shell"), "pwsh");
  writeFileSync(shell, `#!/bin/sh\ncase "$2" in *Schedule.Service*|*bbBoxHolds*) exit 0 ;; *"]::Daemon("*) exit ${ACCESS_CHECK_EXITS.noDaemon} ;; esac\nexit 1\n`);
  chmodSync(shell, 0o755);
  const { bb, harness, app, world, tool } = await start({ "fake-enabled": true }, { kinds: [kind], shell });
  t.after(() => harness.lifecycle.dispose());
  world.windowsConnects = true;

  const provider = harness.inspection.registrations.machineProviders.get("bb-box-new")!;
  const refused = (await provider.validate!({ inputs: { kind: "windows" } } as never)) as { action: string; message: string };
  assert.equal(refused.action, "refuse");
  assert.match(refused.message, /^A thread cannot start on a new Windows box: BB adds a new box's machine with its installer for Linux and macOS only\./);

  const { kinds: _, ...rest } = app.configuration.exported();
  const applied = (await harness.behavior.callRpc("config.apply", { draft: { ...rest, kinds: { windows: { spares: 1 } } }, revision: rest.revision })) as { ok: boolean };
  assert.ok(applied.ok, JSON.stringify(applied));
  const spare = await until("a spare", async () => (await app.boxes.list(SPARES)).find((box) => box.enrol.state === "enrolled"));
  const hostId = `host-${spare.id}`;
  assert.ok(world.events.includes(`create manual ${hostId}`), world.events.join("\n"));
  assert.equal(world.hosts.get(hostId)?.name, `${spare.name} (spare)`, "named as a spare once it connects");
  assert.deepEqual(await bb.storage.kv.list("manual-machine/"), [`manual-machine/${hostId}`]);

  const acquired = text(await tool("box_acquire", { kind: "windows" }));
  assert.match(acquired, new RegExp(`\\b${spare.name}\\b`));
  assert.match(acquired, /BB machine: enrolled/);
  assert.match(acquired, /Timings: claiming a spare/);
  const box = await only(app);
  assert.equal(box.id, spare.id);
  await until("the rename", async () => world.hosts.get(hostId)?.name === box.name);
  assert.equal(world.hosts.get(hostId)?.status, "connected");

  assert.ok(!isError(await tool("box_release", { box: box.name })));
  assert.equal(world.hosts.has(hostId), false);
  assert.ok(!(await bb.storage.kv.list("manual-machine/")).includes(`manual-machine/${hostId}`));
});

test("an enrolment BB refuses for not knowing bb-box's machine provider, as while the plugin restarts, asks again and enrols (#285)", async (t) => {
  const { harness, app, world, tool } = await start(undefined, { providerRetryMs: 20 });
  t.after(() => harness.lifecycle.dispose());
  world.unknownProvider = 2;

  assert.match(text(await tool("box_acquire", {})), /BB machine: enrolled/);
  const box = await only(app);
  assert.equal(world.events.filter((event) => event === `create host-${box.id}`).length, 3);
  const messages = harness.inspection.logEntries.map((entry) => entry.message);
  assert.ok(messages.includes(`Enrolling box ${box.name}: BB does not know BB Box's machine provider yet, as while the plugin restarts. Asking again in 0.02 s, 5 more times at most.`), messages.join("\n"));

  // BB that never knows it: six tries, then the box says why it is not a BB machine.
  world.unknownProvider = 100;
  await tool("box_acquire", {}, "thr_two");
  const [other] = await app.boxes.list("thr_two");
  await until("the enrolment to give up", async () => (await app.boxes.find(other!.id))?.enrol.state === "failed");
  assert.match((await app.boxes.find(other!.id))?.enrol.error ?? "", /Unknown machine provider "bb-box"/);
  assert.equal(world.events.filter((event) => event === `create host-${other!.id}`).length, 6);
});

test("when BB removes a box's machine, the box is no longer enrolled", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());

  await tool("box_acquire", {});
  const box = await only(app);
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  const host = world.hosts.get(`host-${box.id}`)!;
  world.hosts.delete(host.id);
  await harness.behavior.emitThreadEvent("experimental_host.deleted", { host });
  await until("the host to be forgotten", async () => (await app.boxes.find(box.id))?.enrol.state === "off");
  assert.equal((await only(app)).state, "ready", "the box stays");
});

test("box_thread starts a child thread on a box's BB machine, with the thread's project (#55)", async (t) => {
  const { harness, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { boxes: { name: string; enrol: { hostId: string } }[] };
  const name = box.boxes[0]!.name;

  const started = text(await tool("box_thread", { box: name, prompt: "Run uname -a" }));
  assert.match(started, new RegExp(`^Started thread thr_child1 on box ${name}\\.`));
  const [args] = world.spawned as Record<string, unknown>[];
  assert.deepEqual(args, {
    projectId: PROJECT,
    lifecycleOwnerThreadId: THREAD,
    environment: { type: "host", hostId: box.boxes[0]!.enrol.hostId, workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } },
    prompt: "Run uname -a",
    title: `On box ${name}`,
    providerId: "claude-code",
    model: "claude-opus-5-5",
    origin: "plugin",
    originPluginId: "bb-box",
  });

  assert.deepEqual(world.sources, [{ hostId: box.boxes[0]!.enrol.hostId, type: "clone" }], "the first thread clones the project onto the box");

  const panel = (await harness.behavior.callRpc("thread", { threadId: THREAD, box: name, prompt: "Again" })) as { threadId: string; error: null };
  assert.deepEqual(panel, { threadId: "thr_child2", error: null });
  const cli = await harness.behavior.runCli(["thread", name, "--prompt", "Once more", "--thread", THREAD]);
  assert.equal(cli.stdout, `Started thread thr_child3 on box ${name}.\n`);
  assert.equal(world.sources.length, 1, "later threads use the same clone");
});

test("box_thread, the panel and bb box thread start no child on a box whose backend is no longer kept for the thread's project now, after the thread moved or the reservation changed, or when BB cannot say the project (#1458)", async (t) => {
  const { app, harness, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  const keepFor = async (projects: readonly string[]) => {
    const document = app.configuration.exported();
    const result = await app.configuration.apply({ ...document, backends: document.backends.map((backend) => ({ ...backend, projects })) }, document.revision);
    assert.ok(result.ok, JSON.stringify(result));
  };
  const inProject = (projectId: string) => world.threads.set(THREAD, makeThreadResponse({ id: THREAD, projectId, environmentId: "env_one", providerId: "claude-code" }));
  await keepFor([PROJECT]);
  await tool("box_acquire", {});
  const [box] = await app.boxes.list(THREAD);
  await app.boxes.settled(box!);
  const name = box!.name;
  const everyWay = async () => [
    text(await tool("box_thread", { box: name, prompt: "Run uname -a" })),
    ((await harness.behavior.callRpc("thread", { threadId: THREAD, box: name, prompt: "Again" })) as { error: string | null }).error ?? "",
    (await harness.behavior.runCli(["thread", name, "--prompt", "Once more", "--thread", THREAD])).stderr ?? "",
  ];
  const kept = /is kept for certain projects, and this thread's project is not one of them, so a new thread cannot start on box \S+\. The box itself keeps working\./;

  inProject("prj_two");
  for (const said of await everyWay()) assert.match(said, kept, said);

  inProject(PROJECT);
  await keepFor(["prj_other"]);
  for (const said of await everyWay()) assert.match(said, kept, said);

  await keepFor([PROJECT]);
  world.threadErrors.set(THREAD, new Error("thread not readable"));
  for (const said of await everyWay()) assert.match(said, /BB could not say which project this thread is in just now\. \S.* is kept for certain projects, so a new thread cannot start on box \S+\. The box itself keeps working\./, said);
  world.threadErrors.delete(THREAD);
  assert.deepEqual(world.spawned, [], "no child was started");
  assert.deepEqual(world.sources, [], "nothing was cloned");

  assert.match(text(await tool("box_thread", { box: name, prompt: "Run uname -a" })), /^Started thread thr_child1 on box /);
  await app.boxes.idle();
});

test("box_thread on a backend kept for no project starts the child in the box's own project, as before, when BB cannot read the thread or it moved (#1458)", async (t) => {
  const { app, tool, harness, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const [box] = await app.boxes.list(THREAD);
  await app.boxes.settled(box!);

  world.threadErrors.set(THREAD, new Error("thread not readable"));
  const unreadable = text(await tool("box_thread", { box: box!.name, prompt: "Run uname -a" }));
  world.threadErrors.delete(THREAD);
  world.threads.set(THREAD, makeThreadResponse({ id: THREAD, projectId: "prj_two", environmentId: "env_one", providerId: "claude-code" }));
  const moved = text(await tool("box_thread", { box: box!.name, prompt: "Again" }));

  assert.match(unreadable, /^Started thread thr_child1 on box /);
  assert.match(moved, /^Started thread thr_child2 on box /);
  assert.deepEqual(
    (world.spawned as { projectId: string }[]).map((spawned) => spawned.projectId),
    [PROJECT, PROJECT],
  );
  await app.boxes.idle();
});

test("bb box doctor in a thread says whether a kept backend serves the thread's project, without naming its projects; in the person's own terminal it names them (#1458)", async (t) => {
  const { app, harness } = await start();
  t.after(() => harness.lifecycle.dispose());
  const document = app.configuration.exported();
  assert.ok((await app.configuration.apply({ ...document, backends: document.backends.map((backend) => ({ ...backend, projects: [PROJECT] })) }, document.revision)).ok);

  const outside = (await harness.behavior.runCli(["doctor"], { threadId: "thr_two", projectId: "prj_two" } as never)).stdout ?? "";
  const inside = (await harness.behavior.runCli(["doctor"], { threadId: THREAD, projectId: PROJECT } as never)).stdout ?? "";
  const person = (await harness.behavior.runCli(["doctor"])).stdout ?? "";

  assert.match(outside, /Projects of [^:\n]+: Kept for certain projects, not this thread's: only their threads see it\./);
  assert.match(inside, /Projects of [^:\n]+: Kept for certain projects, this thread's among them: only their threads see it\./);
  for (const said of [outside, inside]) assert.doesNotMatch(said, /Project one|prj_one/);
  assert.match(person, /Projects of [^:\n]+: Kept for Project one: only their threads see it\./);
});

test("box_thread starts the child on its parent's provider and model when the box has them, a CLI the box has otherwise, and refuses a box with no agent CLI (#561)", async (t) => {
  const { harness, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const { boxes } = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { boxes: { name: string }[] };
  const name = boxes[0]!.name;
  const agent = async () => {
    const started = await tool("box_thread", { box: name, prompt: "Run uname -a" });
    assert.ok(!isError(started), text(started));
    const { providerId, model } = world.spawned.at(-1) as { providerId?: string; model?: string };
    return { providerId, model };
  };

  // The box's CLI does not list the parent's model: that CLI's default.
  world.parentModel = "claude-opus-4-1";
  assert.deepEqual(await agent(), { providerId: "claude-code", model: undefined });
  // The box lacks the parent's CLI: the first it has, in BB's order, with its default model, not BB's default, which the box may lack too (#47).
  world.agentClis!["claude-code"] = { ...world.agentClis!["claude-code"]!, installed: false };
  assert.deepEqual(await agent(), { providerId: "codex", model: undefined });
  // The parent's provider unknown, as BB cannot read the thread: the first CLI the box has, though the parent's is there too.
  const listed = world.agentClis!;
  world.agentClis = { codex: listed.codex!, "claude-code": { ...listed["claude-code"]!, installed: true } };
  world.threadErrors.set(THREAD, new Error("thread not readable"));
  assert.deepEqual(await agent(), { providerId: "codex", model: undefined });
  world.threadErrors.delete(THREAD);
  world.agentClis = listed;
  // BB cannot say which CLIs the box has: BB's default.
  const clis = world.agentClis;
  world.agentClis = null;
  assert.deepEqual(await agent(), { providerId: undefined, model: undefined });

  // None of BB's CLIs: refused before anything is started.
  world.agentClis = Object.fromEntries(Object.entries(clis!).map(([id, cli]) => [id, { ...cli, installed: false }]));
  const spawned = world.spawned.length;
  const refused = await tool("box_thread", { box: name, prompt: "Run uname -a" });
  assert.ok(isError(refused));
  assert.match(
    text(refused),
    new RegExp(`^A thread cannot run on box ${name}: it has none of the agent CLIs BB runs threads with: Claude Code \\(claude\\), Codex \\(codex\\), Cursor \\(cursor-agent\\)\\.\n\nNext: box_status says what the box can do\\.$`),
  );
  const cli = await harness.behavior.runCli(["thread", name, "--prompt", "Run uname -a", "--thread", THREAD]);
  assert.match(cli.stderr ?? "", /none of the agent CLIs BB runs threads with: .+\. Install one there, then start the thread again\./, "a person reads the next step");
  assert.equal(world.spawned.length, spawned);
});

test("in BB's personal project, a thread on a box takes a personal workspace there, with no clone (#55)", async (t) => {
  const { harness, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.projectKind = "personal";
  await tool("box_acquire", {});
  const { boxes } = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { boxes: { name: string; enrol: { hostId: string } }[] };
  const started = text(await tool("box_thread", { box: boxes[0]!.name, prompt: "Run uname -a" }));
  assert.match(started, /^Started thread thr_child1 on box /);
  const [args] = world.spawned as { environment: { hostId: string }; parentThreadId?: string }[];
  assert.equal(args!.environment.hostId, boxes[0]!.enrol.hostId, "the child's machine is the box's");
  assert.deepEqual(args!.environment, { type: "host", hostId: boxes[0]!.enrol.hostId, workspace: { type: "personal" } });
  // Spawned with a parent, BB would give it the parent's environment; it is linked afterwards.
  assert.equal(args!.parentThreadId, undefined);
  assert.deepEqual(world.updated, [{ threadId: "thr_child1", parentThreadId: THREAD }]);
  assert.deepEqual(world.sources, [], "nothing is cloned");
});

test("a box a thread is working on is not released or stopped unless forced, and an idle thread does not stop it", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await app.boxes.enrolled(await only(app));
  const thread = (id: string, title: string, status: string, others: { archivedAt?: number; hasPendingInteraction?: boolean } = {}) => ({
    id,
    title,
    status,
    hasPendingInteraction: false,
    archivedAt: null,
    deletedAt: null,
    ...others,
  });
  world.onHost.set(box.enrol.hostId!, [thread("thr_worker", "Build the app", "active"), thread("thr_done", "Tests", "idle"), thread("thr_old", "Old", "idle", { archivedAt: 1 })]);

  for (const [name, action] of [["box_release", "Releasing"], ["box_stop", "Stopping"]] as const) {
    const refused = await tool(name, { box: box.name });
    assert.ok(isError(refused), name);
    assert.match(text(refused), new RegExp(`^${action} box ${box.name} would end the work of thread "Build the app" \\(thr_worker\\), which is working on it\\.`));
  }
  const panel = (await harness.behavior.callRpc("release", { threadId: THREAD, box: box.name })) as { box: { state: string }; threads: unknown[] };
  assert.equal(panel.box.state, "ready", "the panel's release leaves it for the user to confirm");
  assert.deepEqual(panel.threads, [{ id: "thr_worker", title: "Build the app", running: true }]);
  const cli = await harness.behavior.runCli(["release", box.name, "--thread", THREAD]);
  assert.equal(cli.exitCode, 1);

  // A thread waiting on a question to the user is working too.
  world.onHost.set(box.enrol.hostId!, [thread("thr_asking", "Asks", "idle", { hasPendingInteraction: true }), thread("thr_done", "Tests", "idle")]);
  assert.ok(isError(await tool("box_stop", { box: box.name })));

  // Once it has finished, the box goes, and the answer says which threads lost their machine.
  world.onHost.set(box.enrol.hostId!, [thread("thr_done", "Tests", "idle")]);
  const released = text(await tool("box_release", { box: box.name }));
  assert.match(released, new RegExp(`^Released box ${box.name}\\. Thread "Tests" \\(thr_done\\), idle on it, lost its machine\\. Archive it if it is done\\.`));
  assert.deepEqual(await app.boxes.list(THREAD), []);
});

test("the panel and the CLI release a box with only idle threads at once, and force a working one", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  await tool("box_acquire", {});
  const [first, second] = await Promise.all((await app.boxes.list(THREAD)).map((box) => app.boxes.enrolled(box)));
  const idle = { id: "thr_done", title: "Tests", status: "idle", hasPendingInteraction: false, archivedAt: null, deletedAt: null };
  world.onHost.set(first!.enrol.hostId!, [idle]);
  world.onHost.set(second!.enrol.hostId!, [{ ...idle, id: "thr_worker", status: "active" }]);

  assert.deepEqual(await harness.behavior.callRpc("release", { threadId: THREAD, box: first!.name }), { box: null, error: null });
  const cli = await harness.behavior.runCli(["release", second!.name, "--thread", THREAD, "--force"]);
  assert.equal(cli.exitCode, 0, cli.stderr);
  assert.deepEqual(await app.boxes.list(THREAD), []);
});
test("bb box machines --help names its add, resize and remove commands, not the list alone", async (t) => {
  const { harness } = await start();
  t.after(() => harness.lifecycle.dispose());
  const help = await harness.behavior.runCli(["machines", "--help"]);
  const words = `${help.stdout ?? ""}${help.stderr ?? ""}`;
  for (const command of ["bb box machines add <kind>", "bb box machines resize <machine>", "bb box machines remove <machine>"]) assert.ok(words.includes(command), words);
});

test("a box made before its kind's boxes joined BB stays a box only, and box_status and box_thread say so (#539)", async (t) => {
  // A Windows kind whose boxes do not join BB, then do, as when the switch comes on.
  const { harness, app, tool, world } = await start({ "fake-enabled": true }, { kinds: [FAKE_WINDOWS_KIND] });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", { kind: "windows" });
  const box = await only(app);
  assert.equal(box.enrol.state, "off");
  await app.boxes.update(box, (current) => ({ capabilities: { ...current.capabilities, enrol: true } }));

  assert.match(
    text(await tool("box_status", { box: box.name })),
    /BB machine: not enrolled: it was made while boxes of its kind did not join BB, and stays so until it is released\. A new one joins BB when BB Box enrols boxes/,
  );
  const refused = await tool("box_thread", { box: box.name, prompt: "Run Get-Date" });
  assert.ok(isError(refused));
  assert.match(text(refused), new RegExp(`^A thread cannot run on box ${box.name}: it was made before Windows boxes joined BB, and stays a box only until it is released\\.\n\nNext: box_status says what the box can do\\.$`));
  assert.deepEqual(world.spawned, []);
});

test("a box that is not a BB machine cannot run a thread, and says why (#55)", async (t) => {
  const { harness, tool, world } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const { boxes } = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { boxes: { name: string }[] };
  const refused = await tool("box_thread", { box: boxes[0]!.name, prompt: "Run uname -a" });
  assert.ok(isError(refused));
  assert.match(text(refused), /A thread cannot run on box \S+: it is not a BB machine\. Its kind does not enrol, or enrolment is off in BB Box's settings\./);
  assert.deepEqual(world.spawned, []);
});

/** BB's call of a machine provider's create: the key, inputs and steps it reports. */
function createContext(key: string, inputs: unknown) {
  const steps: string[] = [];
  const checkpoints: unknown[] = [];
  return {
    steps,
    checkpoints,
    context: {
      inputs,
      key,
      attempt: 1,
      checkpoint: async (resource: unknown) => void checkpoints.push(resource),
      report: { step: (step: string) => void steps.push(step), log: () => {} },
      signal: new AbortController().signal,
    } as never,
  };
}

test("New box: BB's new-thread screen makes a box that is the thread's own machine, and removes it with the thread (033)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true, "boxes-per-thread": 1 });
  t.after(() => harness.lifecycle.dispose());
  const provider = harness.inspection.registrations.machineProviders.get("bb-box-new")!;
  assert.ok(provider, "the provider is registered");
  assert.equal(provider.ephemeral, true);

  assert.deepEqual(await provider.validate!({ inputs: { kind: "linux" } } as never), { action: "accept" });
  assert.equal((await provider.validate!({ inputs: { kind: "macos" } } as never)).action, "refuse");

  const { context, steps, checkpoints } = createContext(THREAD, { kind: "linux", size: "medium" });
  const created = (await provider.create(context)) as { status: string; name: string; resource: { boxId: string } };
  assert.equal(created.status, "created", JSON.stringify(created));
  const [box] = await app.boxes.list(THREAD);
  assert.equal(box!.role, "machine");
  assert.deepEqual(box!.size, { cores: 4, memoryMiB: 8192, diskGiB: null, gpu: "none" });
  assert.deepEqual(created.resource, { boxId: box!.id });
  assert.deepEqual(checkpoints, [{ boxId: box!.id }]);
  assert.deepEqual(world.bootstraps, [THREAD], "BB's daemon joins under the thread's key, once");
  assert.deepEqual(box!.enrol, { state: "enrolled", hostId: `host-${THREAD}`, error: null });
  assert.deepEqual(steps, ["Making a box", `Installing BB in box ${box!.name}`]);
  assert.match(text(await tool("box_list", {})), /this thread's machine/);
  // It does not count against the per-thread limit of 1.
  assert.ok(!isError(await tool("box_acquire", {})));

  assert.deepEqual(await provider.remove({ resource: created.resource, hostId: `host-${THREAD}` } as never), { status: "removed" });
  assert.deepEqual((await app.boxes.list(THREAD)).map((each) => each.role), ["box"], "the thread's machine went");
});

/** Fails rather than hangs when `promise` does not settle in time. */
function within<T>(promise: Promise<T>, what: string, ms = 3_000): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} did not finish in ${ms} ms`)), ms))]);
}

/** A "New box" box made for the thread as BB would, with BB owning its machine. */
async function newBox(harness: Awaited<ReturnType<typeof start>>["harness"], world: Awaited<ReturnType<typeof start>>["world"]) {
  const provider = harness.inspection.registrations.machineProviders.get("bb-box-new")!;
  const created = (await provider.create(createContext(THREAD, { kind: "linux" }).context)) as unknown as { resource: { boxId: string } };
  const hostId = `host-${THREAD}`;
  world.hosts.set(hostId, makeHostResponse({ id: hostId, status: "connected", machineProviderId: "bb-box-new" }));
  world.resources.set(hostId, created.resource);
  // BB's removal of the machine, started once, as BB's removeMachine does.
  let removing: Promise<unknown> | null = null;
  const removal = () => (removing ??= provider.remove({ resource: created.resource, hostId } as never));
  world.bbRemovals.set(hostId, removal);
  return { removal, hostId, boxId: created.resource.boxId };
}

test("New box: archiving the thread removes its box without waiting on itself (033)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const { removal, hostId } = await newBox(harness, world);
  assert.deepEqual(await within(removal(), "BB's removal"), { status: "removed" });
  assert.deepEqual(await app.boxes.list(THREAD), []);
  assert.ok(!world.events.includes(`delete ${hostId}`), "BB Box leaves BB's machine to BB");
});

test("New box: the sweep releases the box of a thread that ended, and BB's removal after it finds nothing left (033)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const { removal, hostId } = await newBox(harness, world);
  world.threads.delete(THREAD);
  await within(app.boxes.sweep(), "the sweep");
  assert.equal((await app.boxes.list(THREAD)).length, 1, "BB has said so at one sweep");
  await within(app.boxes.sweep(), "the next sweep");
  assert.deepEqual(await app.boxes.list(THREAD), []);
  assert.ok(!world.events.includes(`delete ${hostId}`), "BB Box leaves BB's machine to BB");
  assert.deepEqual(await within(removal(), "BB's removal"), { status: "removed" });
});

test("New box: after BB Box loses its storage, the sweep restores the thread's box as BB's machine for the thread, which does not enrol again (#127)", async (t) => {
  const { harness, bb, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  // Another thread's New box machine, which BB lists first, is not this box's.
  world.hosts.set("host-thr_other", makeHostResponse({ id: "host-thr_other", status: "connected", machineProviderId: "bb-box-new" }));
  world.resources.set("host-thr_other", { boxId: "bxother" });
  const { hostId, boxId } = await newBox(harness, world);
  for (const key of [...(await bb.storage.kv.list("box/")), ...(await bb.storage.kv.list("index/"))]) await bb.storage.kv.delete(key);

  assert.match((await harness.behavior.runCli(["sweep"])).stdout ?? "", /Boxes restored from their guests: 1/);
  const restored = await app.boxes.settled({ threadId: THREAD, id: boxId });
  assert.equal(restored?.role, "machine");
  assert.equal(restored?.projectId, PROJECT);
  assert.deepEqual(restored?.enrol, { state: "enrolled", hostId, error: null });
  assert.equal(restored?.restoredAt, null, "it is not waiting to enrol");
  assert.deepEqual(world.events, [], "BB Box makes no other machine for the box");
});

test("New box: a retry makes a new box rather than reuse one that failed (033)", async (t) => {
  const { harness, app } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const provider = harness.inspection.registrations.machineProviders.get("bb-box-new")!;
  const failed = await app.boxes.acquire({ threadId: THREAD, projectId: PROJECT, kind: "linux", role: "machine" });
  await app.boxes.settled(failed);
  await app.boxes.update((await app.boxes.find(failed.id))!, () => ({ state: "failed", error: "it did not start" }));
  const created = (await provider.create(createContext(THREAD, { kind: "linux" }).context)) as unknown as { status: string; resource: { boxId: string } };
  assert.equal(created.status, "created");
  assert.notEqual(created.resource.boxId, failed.id);
  assert.deepEqual((await app.boxes.list(THREAD)).map((box) => box.id), [created.resource.boxId], "the failed box was released");
});

test("New box: a create cut short is cleaned up, and a key that is no thread fails with a message (033)", async (t) => {
  const { harness, app } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const provider = harness.inspection.registrations.machineProviders.get("bb-box-new")!;

  const none = (await provider.create(createContext("thr_nope", { kind: "linux" }).context)) as { status: string; message: string };
  assert.equal(none.status, "failed");
  assert.match(none.message, /BB named none \(key thr_nope\)/);

  await app.boxes.acquire({ threadId: THREAD, projectId: PROJECT, kind: "linux", role: "machine" });
  assert.deepEqual(await provider.reconcileCleanup({ key: THREAD, report: { step: () => {}, log: () => {} }, signal: new AbortController().signal } as never), { status: "removed" });
  assert.deepEqual(await app.boxes.list(THREAD), []);
});

async function newBoxWorld() {
  const started = await start({ "fake-enabled": true });
  const { app, harness } = started;
  const provider = harness.inspection.registrations.machineProviders.get("bb-box-new")!;
  const keepFor = async (projects: readonly string[]) => {
    const document = app.configuration.exported();
    const result = await app.configuration.apply({ ...document, backends: document.backends.map((backend) => ({ ...backend, projects })) }, document.revision);
    assert.ok(result.ok, JSON.stringify(result));
  };
  const create = async () => (await provider.create(createContext(THREAD, { kind: "linux" }).context)) as { status: string; message?: string };
  return { ...started, keepFor, create };
}

test("New box: a create that resumes a half-made box whose backend is now kept for other projects installs nothing on it and releases it (#1458)", async (t) => {
  const { harness, app, world, keepFor, create } = await newBoxWorld();
  t.after(() => harness.lifecycle.dispose());
  const halfMade = await app.boxes.acquire({ threadId: THREAD, projectId: PROJECT, kind: "linux", role: "machine" });
  await app.boxes.settled(halfMade);
  await keepFor(["prj_other"]);

  const resumed = await create();

  assert.equal(resumed.status, "failed");
  assert.match(resumed.message ?? "", /Every backend here is kept for certain projects, and none for this thread's/);
  assert.deepEqual(world.bootstraps, [], "nothing was installed on the half-made box");
  assert.deepEqual((await app.boxes.list(THREAD)).filter((box) => box.state !== "gone").map((box) => box.id), [], "the half-made box was released");
  await app.boxes.idle();
});

test("New box: a create again for the thread's machine, once its backend is kept for other projects, installs nothing, and the machine keeps working (#1458)", async (t) => {
  const { harness, app, world, keepFor, create } = await newBoxWorld();
  t.after(() => harness.lifecycle.dispose());
  assert.equal((await create()).status, "created");
  const [machine] = await app.boxes.list(THREAD);
  await keepFor(["prj_other"]);

  const again = await create();

  assert.equal(again.status, "failed");
  assert.match(again.message ?? "", /is kept for certain projects, and this thread's project is not one of them, so this thread cannot start on box \S+\. Start it on a new box\./);
  assert.equal(world.bootstraps.length, 1, "BB's installer ran only for the box made while the backend served the thread");
  const after = await app.boxes.find(machine!.id);
  assert.equal(after?.state, "ready", "the thread's machine keeps working");
  assert.equal(after?.enrol.state, "enrolled");
  await app.boxes.idle();
});

test("New box: with no backend kept for a project, a create resumes the box it made before, as it always has (#1458)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const provider = harness.inspection.registrations.machineProviders.get("bb-box-new")!;
  const halfMade = await app.boxes.acquire({ threadId: THREAD, projectId: PROJECT, kind: "linux", role: "machine" });
  await app.boxes.settled(halfMade);

  const resumed = (await provider.create(createContext(THREAD, { kind: "linux" }).context)) as { status: string; resource?: { boxId: string } };

  assert.equal(resumed.status, "created", JSON.stringify(resumed));
  assert.deepEqual(resumed.resource, { boxId: halfMade.id });
  assert.deepEqual(world.bootstraps, [THREAD]);
  await app.boxes.idle();
});

/** One of your machines added over RPC, waited for until it is a BB machine. */
async function addMachine(harness: Awaited<ReturnType<typeof start>>["harness"], app: Awaited<ReturnType<typeof start>>["app"], input: Record<string, unknown>) {
  const added = (await harness.behavior.callRpc("machines.add", input)) as { box: { id: string; name: string } | null; error: string | null };
  assert.equal(added.error, null);
  const box = (await app.boxes.find(added.box!.id))!;
  return app.boxes.enrolled((await app.boxes.settled(box)) ?? box);
}

test("your machines: added in settings under a name, BB machines whatever the enrolment setting, and kept by the sweep (036)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true, "enrol-boxes": false, "boxes-per-thread": 1 });
  t.after(() => harness.lifecycle.dispose());
  const box = await addMachine(harness, app, { kind: "linux", name: "build-1" });
  assert.equal(box.threadId, OPERATOR);
  assert.equal(box.projectId, null);
  assert.equal(box.enrol.state, "enrolled", "it enrols although enrolment is off");
  assert.equal(world.hosts.get(box.enrol.hostId!)?.name, "build-1");

  const taken = (await harness.behavior.callRpc("machines.add", { kind: "linux", name: "build-1" })) as { error: string };
  assert.equal(taken.error, "There is a machine called build-1 already.", "the words the settings form shows under the field");
  const bad = (await harness.behavior.callRpc("machines.add", { kind: "linux", name: "Build_1" })) as { error: string };
  assert.match(bad.error, /"Build_1" is not one\./);
  const named = await addMachine(harness, app, { kind: "linux" });
  assert.match(named.name, /^[a-z]+-[a-z]+$/, "BB Box picks a name");

  // No thread exists, and BB says so: the sweep keeps them all.
  world.threads.clear();
  await app.boxes.sweep();
  const listed = (await harness.behavior.callRpc("machines.list", null)) as { machines: { box: { name: string }; threads: unknown[] }[]; kinds: { id: string }[] };
  assert.deepEqual(listed.machines.map((entry) => [entry.box.name, entry.threads.length]), [["build-1", 0], [named.name, 0]]);
  assert.ok(listed.kinds.some((kind) => kind.id === "linux"));
});

test("your machines: removed in settings or in BB, without either waiting on the other (036)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const provider = harness.inspection.registrations.machineProviders.get("bb-box")!;
  const bbOwned = (box: { id: string; enrol: { hostId: string | null } }) => {
    let removing: Promise<unknown> | null = null;
    const removal = () => (removing ??= provider.remove({ resource: { boxId: box.id }, hostId: box.enrol.hostId } as never));
    world.bbRemovals.set(box.enrol.hostId!, removal);
    return removal;
  };

  // Removed in settings: the release deletes its BB machine, and BB's removal calls back.
  const first = await addMachine(harness, app, { kind: "linux", name: "first" });
  bbOwned(first);
  assert.deepEqual(await within(harness.behavior.callRpc("machines.remove", { box: first.id }), "removing in settings"), { box: null, error: null });
  assert.equal(await app.boxes.find(first.id), null);

  // Removed in BB: the box goes too.
  const second = await addMachine(harness, app, { kind: "linux", name: "second" });
  const removal = bbOwned(second);
  assert.deepEqual(await within(removal(), "BB's removal"), { status: "removed" });
  assert.equal(await app.boxes.find(second.id), null);

  const unjoined = await addMachine(harness, app, { kind: "linux", name: "unjoined" });
  await app.boxes.update(unjoined, (current) => ({ enrol: { state: "failed", hostId: current.enrol.hostId, error: "BB at http://127.0.0.1:38886 is not reachable from the box." } }));
  assert.deepEqual(await within(bbOwned(unjoined)(), "BB's removal of a machine that never joined"), { status: "removed" });
  const kept = await app.boxes.find(unjoined.id);
  assert.equal(kept?.state, "ready");
  assert.deepEqual(kept?.enrol, { state: "failed", hostId: null, error: "BB at http://127.0.0.1:38886 is not reachable from the box." });
});

test("your machines: removing or stopping one a thread is working on asks first (036)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const box = await addMachine(harness, app, { kind: "linux", name: "busy" });
  world.onHost.set(box.enrol.hostId!, [{ id: "thr_worker", title: "Build", status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  const listed = (await harness.behavior.callRpc("machines.list", null)) as { machines: { threads: unknown[] }[] };
  assert.deepEqual(listed.machines[0]!.threads, [{ id: "thr_worker", title: "Build", running: true }]);
  // A thread with no title yet goes by BB's fallback, the start of its prompt.
  world.onHost.set(box.enrol.hostId!, [
    { id: "thr_worker", title: "Build", status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null },
    { id: "thr_new", title: null, titleFallback: "Run the tests", status: "idle", hasPendingInteraction: false, archivedAt: null, deletedAt: null } as never,
  ]);
  const fallback = (await harness.behavior.callRpc("machines.list", null)) as { machines: { threads: { title: string }[] }[] };
  assert.deepEqual(fallback.machines[0]!.threads.map((thread) => thread.title), ["Build", "Run the tests"]);
  world.onHost.set(box.enrol.hostId!, [
    { id: "thr_worker", title: "Build", status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null },
    { id: "thr_id", title: "thr_id", titleFallback: "Say hello", status: "idle", hasPendingInteraction: false, archivedAt: null, deletedAt: null } as never,
    { id: "thr_blank", title: "", titleFallback: "First prompt", status: "idle", hasPendingInteraction: false, archivedAt: null, deletedAt: null } as never,
  ]);
  const named = (await harness.behavior.callRpc("machines.list", null)) as { machines: { threads: { title: string | null }[] }[] };
  assert.deepEqual(named.machines[0]!.threads.map((thread) => thread.title), ["Build", "Say hello", "First prompt"]);
  for (const [method, ref] of [["machines.remove", box.id], ["machines.stop", "busy"]] as const) {
    const asked = (await harness.behavior.callRpc(method, { box: ref })) as { box: { state: string }; threads: unknown[] };
    assert.equal(asked.box.state, "ready", method);
    assert.deepEqual(asked.threads, [{ id: "thr_worker", title: "Build", running: true }]);
  }
  const cli = await harness.behavior.runCli(["machines", "remove", "busy"]);
  assert.equal(cli.exitCode, 1);
  assert.deepEqual(await harness.behavior.callRpc("machines.remove", { box: box.id, force: true }), { box: null, error: null });
});

test("a spare a thread started on through BB's picker becomes yours, not another thread's, and a new spare is made (036)", async (t) => {
  const { harness, app, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  const { kinds: _, ...rest } = app.configuration.exported();
  assert.ok(((await harness.behavior.callRpc("config.apply", { draft: { ...rest, kinds: { linux: { spares: 1 } } }, revision: rest.revision })) as { ok: boolean }).ok);
  const spare = await until("a spare", async () => (await app.boxes.list(SPARES)).find((box) => box.enrol.state === "enrolled"));
  world.onHost.set(spare.enrol.hostId!, [{ id: "thr_picker", title: null, status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);

  await app.boxes.keepSpares();
  const [yours] = await app.boxes.list(OPERATOR);
  assert.equal(yours?.id, spare.id);
  assert.equal(yours?.name, spare.name);
  await until("its machine renamed", async () => world.hosts.get(spare.enrol.hostId!)?.name === spare.name);
  assert.ok(harness.inspection.logEntries.some((entry) => entry.message === `Spare box ${spare.name} is now yours: thread thr_picker started on it from BB's picker.`));
  await until("a new spare", async () => (await app.boxes.list(SPARES)).some((box) => box.id !== spare.id));
});

test("a thread that runs on one of your machines sees it in box_list, uses it with the box tools, and cannot release or stop it (036)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const machine = await addMachine(harness, app, { kind: "linux", name: "build-1" });
  world.workspaceHost = machine.enrol.hostId!;

  const listed = text(await tool("box_list", {}));
  assert.match(listed, /^The machine this thread runs on:\n- build-1: Linux .*; yours\n\nThis thread has no boxes\./);
  assert.match(text(await tool("box_run", { box: "build-1", command: "echo on it" })), /stdout:\non it/);
  assert.match(text(await tool("box_status", { box: "build-1" })), /^Box build-1 /);
  const state = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { runsOn: { box: { name: string }; owner: string } };
  assert.deepEqual([state.runsOn.box.name, state.runsOn.owner], ["build-1", "yours"]);

  for (const name of ["box_release", "box_stop"]) {
    const refused = await tool(name, { box: "build-1" });
    assert.ok(isError(refused), name);
    assert.match(text(refused), /^Box build-1 is your machine, which this thread runs on\. Only the user removes or stops it, on the Boxes page, under Machines\.\n\nNext: box_run, box_copy and the other box tools work on it\. Its owner releases or stops it\.$/);
  }
  assert.equal((await app.boxes.find(machine.id))?.state, "ready");
});

/** A cgroup for box commands, as a container's shows its memory (061): `usedMiB` in use, `cacheMiB` of it file cache it can drop. */
function fakeCgroup(t: { after(fn: () => void): void }, usedMiB: number, cacheMiB = 0): void {
  const dir = tempDir("cgroup");
  writeFileSync(join(dir, "memory.current"), `${(usedMiB + cacheMiB) * 1048576}\n`);
  writeFileSync(join(dir, "memory.stat"), `anon ${usedMiB * 1048576}\ninactive_file ${cacheMiB * 1048576}\n`);
  const before = process.env.BBBOX_CGROUP;
  process.env.BBBOX_CGROUP = dir;
  t.after(() => {
    if (before === undefined) delete process.env.BBBOX_CGROUP;
    else process.env.BBBOX_CGROUP = before;
  });
}

test("box_resize resizes a box live where its backend can, says first what it would do with check, and records the resize (061)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const backend = world.backend!;
  assert.doesNotMatch(text(await tool("box_list", {})), /Resize:/, "a kind no offer resizes says nothing of it");
  backend.resizeWays = { cores: "live", memory: "live", disk: "live", shrinks: true };
  assert.match(text(await tool("box_list", {})), /- linux: Linux\. .* Resize: cores, memory and disk live, the disk only growing\. On: /);
  await tool("box_acquire", { kind: "linux", disk_gib: 20 });
  const box = await only(app);
  fakeCgroup(t, 1200, 2000);

  const checked = text(await tool("box_resize", { box: box.name, cores: 4, memory_gib: 8, disk_gib: 30, check: true }));
  assert.equal(
    checked,
    `Resizing box ${box.name} from 2 cores, 4 GiB memory, 20 GiB disk to 4 cores, 8 GiB memory, 30 GiB disk would change:\n` +
      "- live, while everything in it runs on: cores 2 to 4; memory 4 GiB to 8 GiB; disk 20 GiB to 30 GiB\n" +
      `Its host has room for it.\n\nNext: box_resize without check makes the change.`,
  );
  assert.equal(backend.resized.length, 0, "a check changes nothing");

  const grown = text(await tool("box_resize", { box: box.name, cores: 4, memory_gib: 8, disk_gib: 30 }));
  assert.match(grown, new RegExp(`^Resized box ${box.name} from 2 cores, 4 GiB memory, 20 GiB disk to 4 cores, 8 GiB memory, 30 GiB disk in \\d+ ms\\.\\nLive, with everything in it still running: cores 2 to 4; memory 4 GiB to 8 GiB; disk 20 GiB to 30 GiB\\.\\nNew cores can take up to 15 s to show in the box\\.`));
  assert.deepEqual(backend.resized.map((resize) => [resize.to, resize.restart]), [[{ cores: 4, memoryMiB: 8192, diskGiB: 30 }, false]]);
  const status = text(await tool("box_status", { box: box.name }));
  assert.match(status, /\nSize: 4 cores, 8 GiB memory, 30 GiB disk\n/);
  assert.match(status, /\nLast resize: to 4 cores, 8 GiB memory, 30 GiB disk, at \d{4}-\d\d-\d\d \d\d:\d\d UTC, done in /);
  const record = (await app.boxes.find(box.id))!;
  assert.deepEqual(record.size, { cores: 4, memoryMiB: 8192, diskGiB: 30, gpu: "none" });
  assert.equal(record.resize?.state, "done");

  // A preset gives its cores and memory and leaves the disk; 1.2 GiB in use leaves room in 4 GiB.
  assert.match(text(await tool("box_resize", { box: box.name, size: "small" })), /^Resized box .* to 2 cores, 4 GiB memory, 30 GiB disk in /);
  assert.match(text(await tool("box_resize", { box: box.name, size: "small" })), /^Box .* is 2 cores, 4 GiB memory, 30 GiB disk already, so nothing changed\./);
  const smaller = await tool("box_resize", { box: box.name, disk_gib: 25 });
  assert.ok(isError(smaller));
  assert.match(text(smaller), /^A box's disk only grows, and this box's is 30 GiB, more than the 25 GiB asked for\./);
  assert.match(text(await tool("box_resize", { box: box.name, memory_gib: 1 })), /needs at least 2 GiB memory/);
  const tooLarge = text(await tool("box_resize", { box: box.name, cores: 64 }));
  assert.match(tooLarge, /can be at most 16 cores, 32 GiB memory, 256 GiB disk/);
  assert.doesNotMatch(tooLarge, /To allow more|settings|bb box kind set/);
});

test("box_resize refuses a live shrink of memory below what the box uses, with a margin, and changes nothing (061)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.backend!.resizeWays = { cores: "live", memory: "live", disk: "live", shrinks: true };
  await tool("box_acquire", { kind: "linux", memory_gib: 8 });
  const box = await only(app);
  // 3.6 GiB in use, besides cache it can drop: 4 GiB leaves too little, and 5 GiB enough.
  fakeCgroup(t, 3700, 4000);
  // A check refuses it up front, as the panel's dialog asks one before Resize is pressed.
  const checked = await tool("box_resize", { box: box.name, memory_gib: 4, check: true });
  assert.ok(isError(checked));
  assert.match(text(checked), new RegExp(`^Box ${box.name} uses 3\\.6 GiB of memory now, so 4 GiB would leave less than 512 MiB free`));
  assert.match(text(await tool("box_resize", { box: box.name, memory_gib: 5, check: true })), /would change:\n- live, while everything in it runs on: memory 8 GiB to 5 GiB\n/);
  const refused = await tool("box_resize", { box: box.name, memory_gib: 4 });
  assert.ok(isError(refused));
  assert.match(
    text(refused),
    new RegExp(`^Box ${box.name} uses 3\\.6 GiB of memory now, so 4 GiB would leave less than 512 MiB free, and the kernel could end its processes\\. It fits in at least 5 GiB with the memory it uses now\\. BB Box changed nothing\\.\\n\\nNext: A size with at least the memory this names fits\\.`),
  );
  assert.equal(world.backend!.resized.length, 0);
  assert.equal((await app.boxes.find(box.id))?.resize ?? null, null, "nothing was recorded");
  assert.match(text(await tool("box_resize", { box: box.name, memory_gib: 5 })), /^Resized box .* to 2 cores, 5 GiB memory in /);
});

test("box_resize makes a change that needs a restart only when asked, and never of the box the thread runs on, or while a person or a thread works on it (061)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const backend = world.backend!;
  backend.resizeWays = { cores: "restart", memory: "restart", disk: "live", shrinks: true };
  await tool("box_acquire", { kind: "linux" });
  const box = await only(app);

  const asked = await tool("box_resize", { box: box.name, cores: 4 });
  assert.ok(isError(asked));
  assert.match(
    text(asked),
    new RegExp(`^Resizing box ${box.name} to 4 cores, 4 GiB memory needs a restart for its cores: the box shuts down and starts again, for about 8 s, which ends everything running in it\\. BB Box changed nothing\\.\\n\\nNext: box_resize with restart true makes the change`),
  );
  // The disk alone is live.
  assert.match(text(await tool("box_resize", { box: box.name, disk_gib: 40 })), /^Resized box .* to 2 cores, 4 GiB memory, 40 GiB disk in /);

  // A thread works on the box's machine.
  const thread = { id: "thr_worker", title: "Build the app", status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null };
  world.onHost.set(box.enrol.hostId!, [thread]);
  const working = await tool("box_resize", { box: box.name, cores: 4, restart: true });
  assert.ok(isError(working));
  assert.match(text(working), /^Restarting box .* would end the work of thread "Build the app" \(thr_worker\), which is working on it\./);
  world.onHost.set(box.enrol.hostId!, [{ ...thread, status: "idle" }]);

  assert.match(text(await tool("box_resize", { box: box.name, disk_gib: 50 })), /^Resized box /);

  const restarted = text(await tool("box_resize", { box: box.name, cores: 4, restart: true }));
  assert.match(restarted, /^Resized box .* to 4 cores, 4 GiB memory, 50 GiB disk in .*\nWith a restart, which ended what was running in it: cores 2 to 4\./);
  assert.deepEqual(backend.resized.at(-1), { ref: box.guest!.ref, to: { cores: 4, memoryMiB: 4096, diskGiB: 50 }, restart: true });
  assert.match(text(await tool("box_status", { box: box.name })), /\nLast resize: to 4 cores, 4 GiB memory, 50 GiB disk, with a restart, at /);
});

test("an agent resizes the machine its thread runs on live, but not with a restart, which would end its own session (061)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  world.backend!.resizeWays = { cores: "live", memory: "restart", disk: "live", shrinks: true };
  const machine = await addMachine(harness, app, { kind: "linux", name: "build-1" });
  world.workspaceHost = machine.enrol.hostId!;
  assert.match(text(await tool("box_resize", { box: "build-1", cores: 4 })), /^Resized box build-1 from 2 cores, 4 GiB memory to 4 cores, 4 GiB memory in /);
  const own = await tool("box_resize", { box: "build-1", memory_gib: 8, restart: true });
  assert.ok(isError(own));
  assert.match(
    text(own),
    /^Resizing box build-1 needs a restart, which would end this thread's session on it\. bb box machines resize build-1 --restart with the size resizes it from a terminal elsewhere, and restarts it; the thread's session comes back once it is up\.$/,
  );
  assert.equal((await app.boxes.find(machine.id))?.size?.memoryMiB, 4096);
});

test("box_resize does not restart a desktop box while a person holds its control, but resizes it live (061)", async (t) => {
  const { harness, world, box, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  world.backend!.resizeWays = { cores: "live", memory: "restart", disk: "live", shrinks: true };
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  const took = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: string | null };
  assert.equal(took.error, null);
  const refused = await tool("box_resize", { box: box.name, memory_gib: 12, restart: true });
  assert.ok(isError(refused));
  assert.match(text(refused), new RegExp(`^A person holds control of box ${box.name}'s desktop, and a restart would end what they are doing\\.$`));
  assert.match(text(await tool("box_resize", { box: box.name, cores: 6 })), /^Resized box .* to 6 cores, /);
});

test("bb box machines resize resizes one of your machines, checks first with --check, and restarts it only with --restart, and not while a thread works on it unless --force (061)", async (t) => {
  const { harness, app, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.backend!.resizeWays = { cores: "live", memory: "restart", disk: "live", shrinks: true };
  const machine = await addMachine(harness, app, { kind: "linux", name: "build-1" });
  const checked = await harness.behavior.runCli(["machines", "resize", "build-1", "--cores", "4", "--memory-gib", "8", "--check"]);
  assert.equal(checked.exitCode ?? 0, 0);
  assert.match(String(checked.stdout), /would change:\n- live, while everything in it runs on: cores 2 to 4\n- with a restart of about 8 s, which ends everything running in it: memory 4 GiB to 8 GiB\n/);
  const asked = await harness.behavior.runCli(["machines", "resize", "build-1", "--cores", "4", "--memory-gib", "8"]);
  assert.equal(asked.exitCode, 1);
  assert.match(String(asked.stderr), /needs a restart for its memory/);
  world.onHost.set(machine.enrol.hostId!, [{ id: "thr_worker", title: "Build", status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  const busy = await harness.behavior.runCli(["machines", "resize", "build-1", "--memory-gib", "8", "--restart"]);
  assert.equal(busy.exitCode, 1);
  assert.match(String(busy.stderr), /Restarting box build-1 would end the work of thread "Build"/);
  const forced = await harness.behavior.runCli(["machines", "resize", "build-1", "--memory-gib", "8", "--restart", "--force"]);
  assert.equal(forced.exitCode ?? 0, 0, String(forced.stderr));
  assert.match(String(forced.stdout), /^Resized box build-1 from 2 cores, 4 GiB memory to 2 cores, 8 GiB memory in /);
  const thread = await harness.behavior.runCli(["resize", "nope", "--cores", "2"]);
  assert.equal(thread.exitCode, 1);
});

test("the panel's resize plans first, asks before a restart, names the threads working on the box until forced, and logs it as the panel's (061)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const backend = world.backend!;
  backend.resizeWays = { cores: "live", memory: "restart", disk: "live", shrinks: true };
  await tool("box_acquire", { kind: "linux", disk_gib: 20 });
  const box = await only(app);
  type Result = { box: { sizeNow: unknown; resizing: unknown; lastResize: { state: string; restart: boolean } | null } | null; plan: { parts: unknown[]; room: { ok: boolean }; downSeconds: number | null } | null; changed: boolean; needsRestart: boolean; threads?: { id: string }[]; presets: { name: string }[]; largest: { cores: number } | null; error: string | null };
  const resize = async (input: Record<string, unknown>) => (await harness.behavior.callRpc("resize", { threadId: THREAD, box: box.name, ...input })) as Result;

  // The box's view says what it has and what its backend changes, for the dialog.
  const opened = await resize({ check: true });
  assert.deepEqual(opened.box?.sizeNow, { cores: 2, memoryGiB: 4, diskGiB: 20, words: "2 cores, 4 GiB memory, 20 GiB disk" });
  assert.deepEqual(opened.box?.resizing, { cores: "live", memory: "restart", disk: "live", shrinks: true });
  assert.equal(opened.plan, null, "the size it has changes nothing");
  assert.deepEqual(opened.presets.map((preset) => preset.name), ["small", "medium", "large"]);
  assert.equal(opened.largest?.cores, 16);

  const planned = await resize({ size: { cores: 4, memoryGiB: 8, diskGiB: 30 }, check: true });
  assert.deepEqual(planned.plan?.parts, [
    { part: "cores", from: 2, to: 4, way: "live" },
    { part: "memory", from: 4, to: 8, way: "restart" },
    { part: "disk", from: 20, to: 30, way: "live" },
  ]);
  assert.equal(planned.plan?.room.ok, true);
  assert.equal(planned.plan?.downSeconds, 8);
  assert.equal(backend.resized.length, 0, "a check changes nothing");

  // Without the person's yes to a restart, nothing changes, and the answer says why.
  const asked = await resize({ size: { cores: 4, memoryGiB: 8 } });
  assert.equal(asked.needsRestart, true);
  assert.match(asked.error ?? "", /needs a restart for its memory/);
  assert.equal(backend.resized.length, 0);

  // A thread works on the box: the panel names it and asks again, then forces.
  world.onHost.set(box.enrol.hostId!, [{ id: "thr_worker", title: "Build", status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  const working = await resize({ size: { cores: 4, memoryGiB: 8 }, restart: true });
  assert.deepEqual(working.threads?.map((thread) => thread.id), ["thr_worker"]);
  assert.equal(working.error, null);
  assert.equal(backend.resized.length, 0);
  const forced = await resize({ size: { cores: 4, memoryGiB: 8 }, restart: true, force: true });
  assert.equal(forced.error, null);
  assert.equal(forced.changed, true);
  assert.deepEqual(forced.box?.lastResize && { state: forced.box.lastResize.state, restart: forced.box.lastResize.restart }, { state: "done", restart: true });
  assert.ok(harness.inspection.logEntries.some((entry) => new RegExp(`^Resized box ${box.name} .* to 4 cores, 8 GiB memory, 20 GiB disk, with a restart, as the panel asked, in \\d+ ms\\.$`).test(entry.message)));

  // Refusals come back in words, logged as the panel's.
  const smaller = await resize({ size: { diskGiB: 10 } });
  assert.match(smaller.error ?? "", /^A box's disk only grows/);
  assert.equal(smaller.needsRestart, false);
  assert.ok(harness.inspection.logEntries.some((entry) => entry.message.startsWith(`Refused to resize box ${box.name}`) && entry.message.includes("as the panel asked")));
  const missing = await resize({ box: "nope", check: true });
  assert.match(missing.error ?? "", /nope/);
});

test("the panel restarts a desktop box for a resize though a person holds its control: they are the one asking (061)", async (t) => {
  const { harness, world, box } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  world.backend!.resizeWays = { cores: "live", memory: "restart", disk: "live", shrinks: true };
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  assert.equal(((await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: string | null }).error, null);
  const done = (await harness.behavior.callRpc("resize", { threadId: THREAD, box: box.id, size: { memoryGiB: 12 }, restart: true })) as { changed: boolean; error: string | null };
  assert.deepEqual(done, { ...done, changed: true, error: null });
});

test("settings' Machines resizes one of your machines through machines.resize (061)", async (t) => {
  const { harness, app, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.backend!.resizeWays = { cores: "live", memory: "live", disk: "live", shrinks: true };
  const machine = await addMachine(harness, app, { kind: "linux", name: "build-1" });
  const done = (await harness.behavior.callRpc("machines.resize", { box: "build-1", size: { cores: 4 } })) as { changed: boolean; to: { cores: number }; error: string | null; box: { id: string } };
  assert.equal(done.error, null);
  assert.equal(done.changed, true);
  assert.equal(done.to.cores, 4);
  assert.equal(done.box.id, machine.id);
  assert.ok(harness.inspection.logEntries.some((entry) => entry.message.startsWith("Resized box build-1 ") && entry.message.includes("live, as the panel asked")));
});

test("after a live change of a BB machine's cores, box_resize says BB keeps the old count and how to set the thread limit, where it cannot restart BB's daemon there (061, BB request 28)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.backend!.resizeWays = { cores: "live", memory: "live", disk: "live", shrinks: true };
  await tool("box_acquire", { kind: "linux" });
  const box = await only(app);
  assert.equal(box.enrol.state, "enrolled");
  world.onHost.set(box.enrol.hostId!, [{ id: "thr_worker", title: "Build", status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  const busy = text(await tool("box_resize", { box: box.name, cores: 4 }));
  assert.match(
    busy,
    new RegExp(
      `\\nBB still counts 2 processors on machine ${box.name}, and its automatic thread limit stays at 2, until BB's daemon there restarts, as it does when the box next starts\\. ` +
        `BB Box does not restart it while thread "Build" \\(thr_worker\\) works on the machine, as that would end its turn\\. ` +
        `To raise the limit now: bb concurrency-limit host ${box.name} 4, and then bb concurrency-limit host ${box.name} auto once BB counts the new cores\\.\\n\\nNext:`,
    ),
  );
  // An idle thread there, with a terminal of its own open, and then one of the machine's.
  world.onHost.set(box.enrol.hostId!, [{ id: "thr_worker", title: "Build", status: "idle", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  const session = { hostId: box.enrol.hostId!, command: "sh", status: "running" as const, createdAt: 1 };
  world.terminals.set("term_thread", { ...session, id: "term_thread", title: "Shell", threadId: "thr_worker" });
  world.terminals.set("term_machine", { ...session, id: "term_machine", title: "Shell" });
  assert.match(text(await tool("box_resize", { box: box.name, cores: 6 })), /\nBB still counts 4 processors .*\. BB Box does not restart it while 2 BB terminals are open on the machine, as that would end them\. To raise the limit now: bb concurrency-limit host .* 6,/);
  world.terminals.get("term_thread")!.status = "exited";
  assert.match(text(await tool("box_resize", { box: box.name, cores: 7 })), /BB Box does not restart it while a BB terminal is open on the machine, as that would end it\./);
  // No thread works there and no terminal is open, so BB Box tries the restart: a test's fake box has no daemon of BB's to restart.
  world.terminals.get("term_machine")!.status = "exited";
  const idle = text(await tool("box_resize", { box: box.name, cores: 8 }));
  assert.match(idle, /\nBB still counts 7 processors on machine .*, as it does when the box next starts\. To raise the limit now: bb concurrency-limit host .* 8,/);
  assert.doesNotMatch(idle, /does not restart it while/);
  assert.doesNotMatch(text(await tool("box_resize", { box: box.name, memory_gib: 6 })), /BB still counts/, "memory alone leaves the count alone");
});

test("box_resize refuses a size with no room, and a failed resize is recorded, with the box's size unchanged (061)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const backend = world.backend!;
  backend.resizeWays = { cores: "live", memory: "live", disk: "no", shrinks: true };
  await tool("box_acquire", { kind: "linux" });
  const box = await only(app);
  const disk = await tool("box_resize", { box: box.name, disk_gib: 40 });
  assert.match(text(disk), /^Fake host cannot change the disk of its linux boxes\. Resize: cores and memory live\./);

  backend.resizeRoom = { ok: false, message: "The host has 1 GiB of memory free, less than the 4 GiB more the box needs.", warm: null, hosts: [] };
  const full = await tool("box_resize", { box: box.name, memory_gib: 8 });
  assert.match(text(full), /^The host has 1 GiB of memory free, less than the 4 GiB more the box needs\.$/);
  backend.resizeRoom = { ok: false, message: "A host holds boxes of at most 8 cores and 13 GiB memory.", warm: null, hosts: [], largestItHolds: { cores: 8, memoryMiB: 13 * 1024, diskGiB: null } };
  const never = await tool("box_resize", { box: box.name, memory_gib: 16 });
  assert.equal(text(never), "A host holds boxes of at most 8 cores and 13 GiB memory.\n\nNext: A box fits within the largest size this names. box_list gives each kind's presets and largest custom size, and a provider can hold less than a preset.");
  backend.resizeRoom = { ok: true, message: null, warm: null, hosts: [] };

  backend.resizeFault = new Error("The provider said no.");
  const failed = await tool("box_resize", { box: box.name, memory_gib: 8 });
  assert.ok(isError(failed));
  assert.match(text(failed), /^Resizing the box failed: The provider said no\./);
  const record = (await app.boxes.find(box.id))!;
  assert.deepEqual([record.resize?.state, record.resize?.error, record.size?.memoryMiB], ["failed", "The provider said no.", 4096]);
  assert.match(text(await tool("box_status", { box: box.name })), /\nSize: 2 cores, 4 GiB memory\n[\s\S]*\nLast resize: to 2 cores, 8 GiB memory, at .* UTC, failed: The provider said no\./);
});

test("box_status reads an agent the facts of a failed resize, and the box keeps the words people read (126)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.backend!.resizeWays = { cores: "live", memory: "live", disk: "no", shrinks: true };
  await tool("box_acquire", { kind: "linux" });
  const box = await only(app);
  const said = "Not resized: the host is busy. Try again later, or release a box.";
  world.backend!.resizeFault = new Error(said);
  assert.ok(isError(await tool("box_resize", { box: box.name, memory_gib: 8 })));
  assert.equal((await app.boxes.find(box.id))?.resize?.error, said);
  assert.match(text(await tool("box_status", { box: box.name })), /\nLast resize: to 2 cores, 8 GiB memory, at [^\n]* UTC, failed: Not resized: the host is busy\.\n/);
  world.backend!.resizeFault = new Error("Try again later, or release a box.");
  assert.ok(isError(await tool("box_resize", { box: box.name, memory_gib: 8 })));
  assert.match(text(await tool("box_status", { box: box.name })), /\nLast resize: to 2 cores, 8 GiB memory, at [^\n]* UTC, failed: no reason given\n/);
});

test("an agent refused room for memory reads how much the box or resize asks for and the most that fits now, in GiB (126)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const backend = world.backend!;
  backend.resizeWays = { cores: "live", memory: "live", disk: "no", shrinks: true };
  await tool("box_acquire", { kind: "linux" });
  const box = await only(app);
  const host = "build-1";
  backend.resizeRoom = { ok: false, message: "build-1 has 1 GiB of memory free, less than the 4 GiB more the box needs. Release a box or ask for less memory.", warm: null, hosts: [{ host, ok: false, limits: [{ resource: "memory", used: 15 * 1024, total: 16 * 1024, reserve: 0, unit: "MiB", oneBoxFitsMiB: 5 * 1024 }] }] };
  assert.equal(text(await tool("box_resize", { box: box.name, memory_gib: 8 })), "build-1 has 1 GiB of memory free, less than the 4 GiB more the box needs. The resize asks for 8 GiB memory, and at most 5 GiB fits on build-1 now.");
  const full = { ok: false, message: "build-1 has 3 GiB of memory free and keeps 1 GiB free, so a box with 8 GiB does not fit. Ask for less memory, release a box, or lower the memory kept free in BB Box's settings.", warm: null, hosts: [{ host, ok: false, limits: [{ resource: "memory" as const, used: 13 * 1024, total: 16 * 1024, reserve: 1024, unit: "MiB" as const, oneBoxFitsMiB: 2 * 1024 }] }] };
  (backend as unknown as { capacity: Backend["capacity"] }).capacity = async () => full;
  const refused = text(await tool("box_acquire", { kind: "linux", memory_gib: 8 }));
  assert.match(refused, /^build-1 has 3 GiB of memory free and keeps 1 GiB free, so a box with 8 GiB does not fit\. The box asks for 8 GiB memory, and at most 2 GiB fits on build-1 now\./);
  assert.doesNotMatch(refused, /[Aa]sk for less memory/);
});

test("an agent's memory fact is the backend's smallest fit on a host, then the largest across hosts, and none where no backend gives one (128)", async (t) => {
  const { harness, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const backend = world.backend!;
  let room: Capacity = { ok: false, message: "build-1 has no room for a box with 12 GiB.", warm: null, hosts: [] };
  (backend as unknown as { capacity: Backend["capacity"] }).capacity = async () => room;
  const guests = { resource: "guests" as const, used: 10, total: 10, reserve: 0, unit: "count" as const };
  const memory = (id: string, fitsGiB?: number) => ({ resource: "memory" as const, id, used: 0, total: 64 * 1024, reserve: 0, unit: "MiB" as const, ...(fitsGiB === undefined ? {} : { oneBoxFitsMiB: fitsGiB * 1024 }) });
  room = { ...room, hosts: [{ host: "build-1", ok: false, limits: [memory("committed", 4), memory("in use", 8)] }] };
  assert.match(text(await tool("box_acquire", { kind: "linux", memory_gib: 12 })), /The box asks for 12 GiB memory, and at most 4 GiB fits on build-1 now\./);
  room = { ...room, hosts: [{ host: "build-1", ok: false, limits: [memory("committed", 2)] }, { host: "build-2", ok: false, limits: [guests, memory("committed")] }, { host: "build-3", ok: false, limits: [memory("committed", 1)] }] };
  assert.match(text(await tool("box_acquire", { kind: "linux", memory_gib: 12 })), /The box asks for 12 GiB memory, and at most 2 GiB fits on build-1 now\./);
  room = { ...room, hosts: [{ host: "build-2", ok: false, limits: [guests, memory("committed")] }] };
  assert.doesNotMatch(text(await tool("box_acquire", { kind: "linux", memory_gib: 12 })), /asks for 12 GiB memory/);
});

test("box_acquire, box_status, box_start and box_fork read an agent a guest's facts without the next steps people read (126)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const fact = { label: "Root file system", value: "Not grown over its disk: growpart failed with exit code 2. It grows with growpart and resize2fs in the box. Resize its disk again." };
  const facts = /\nRoot file system: Not grown over its disk: growpart failed with exit code 2\. It grows with growpart and resize2fs in the box\.\n/;
  world.backend!.guestFacts = [fact];
  const acquired = text(await tool("box_acquire", { kind: "linux" }));
  const box = await only(app);
  assert.deepEqual((await app.boxes.find(box.id))?.guest?.facts, [fact]);
  assert.ok(!isError(await tool("box_stop", { box: box.name })));
  world.backend!.startFacts = [fact];
  const started = text(await tool("box_start", { box: box.name }));
  const status = text(await tool("box_status", { box: box.name }));
  new FakeSnapshots().attach(world.backend!, Date.now);
  const snapshots = app.snapshots as unknown as Record<string, unknown>;
  snapshots.checkForkOfBox = async () => {};
  snapshots.fork = async () => ({ box: await app.boxes.find(box.id) });
  const forked = text(await tool("box_fork", { box: box.name, snapshot: "one" }));
  for (const [tool, said] of Object.entries({ acquired, started, status, forked })) {
    assert.match(said, facts, tool);
    assert.doesNotMatch(said, /Resize its disk again/, tool);
  }
});

test("a resize BB Box restarted in the middle of ends at the next sweep with the size the guest says (061)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const backend = world.backend!;
  backend.resizeWays = { cores: "live", memory: "live", disk: "live", shrinks: true };
  await tool("box_acquire", { kind: "linux" });
  const box = await only(app);
  await tool("box_resize", { box: box.name, memory_gib: 6 });
  // As if BB Box stopped after recording a resize to 8 GiB: the guest still has 6 GiB.
  await app.boxes.update(box, (current) => ({ resize: { ...current.resize!, to: { cores: 2, memoryMiB: 8192, diskGiB: null }, state: "resizing", ms: null } }));
  await app.boxes.sweep();
  const record = (await app.boxes.find(box.id))!;
  assert.equal(record.resize?.state, "failed");
  assert.match(record.resize?.error ?? "", /^BB Box restarted before the resize finished/);
  assert.equal(record.guest?.size?.memoryMiB, 6144);
  assert.equal(record.size?.memoryMiB, 6144);
});

test("a thread found on a spare makes it yours at once, not at the next sweep (036)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const { kinds: _, ...rest } = app.configuration.exported();
  assert.ok(((await harness.behavior.callRpc("config.apply", { draft: { ...rest, kinds: { linux: { spares: 1 } } }, revision: rest.revision })) as { ok: boolean }).ok);
  const spare = await until("a spare", async () => (await app.boxes.list(SPARES)).find((box) => box.enrol.state === "enrolled"));
  world.workspaceHost = spare.enrol.hostId!;
  world.onHost.set(spare.enrol.hostId!, [{ id: THREAD, title: null, status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  await tool("box_list", {});
  await until("yours", async () => (await app.boxes.find(spare.id))?.threadId === OPERATOR);
});

test("a spare is yours as soon as BB says a thread on its machine is working, not at the next upkeep (036, #155)", async (t) => {
  const { harness, app, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  const { kinds: _, ...rest } = app.configuration.exported();
  assert.ok(((await harness.behavior.callRpc("config.apply", { draft: { ...rest, kinds: { linux: { spares: 1 } } }, revision: rest.revision })) as { ok: boolean }).ok);
  const spare = await until("a spare", async () => (await app.boxes.list(SPARES)).find((box) => box.enrol.state === "enrolled"));
  await app.boxes.idle();
  world.workspaceHost = spare.enrol.hostId!;
  world.onHost.set(spare.enrol.hostId!, [{ id: "thr_picker", title: null, status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  // BB creates the thread before its environment, so its machine is not known yet.
  const created = makeThreadResponse({ id: "thr_picker", projectId: PROJECT, environmentId: null });
  world.threads.set("thr_picker", created);
  await harness.behavior.emitThreadEvent("thread.created", { thread: created });
  const working = makeThreadResponse({ id: "thr_picker", projectId: PROJECT, environmentId: "env_picker", status: "active" });
  world.threads.set("thr_picker", working);
  await harness.behavior.emitThreadEvent("thread.active", { thread: working });
  await until("yours", async () => (await app.boxes.find(spare.id))?.threadId === OPERATOR);
  await until("a new spare", async () => (await app.boxes.list(SPARES)).some((box) => box.id !== spare.id));
});

test("a spare a thread started on reads as becoming yours until it is, and is not released from the thread (036)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const { kinds: _, ...rest } = app.configuration.exported();
  assert.ok(((await harness.behavior.callRpc("config.apply", { draft: { ...rest, kinds: { linux: { spares: 1 } } }, revision: rest.revision })) as { ok: boolean }).ok);
  const spare = await until("a spare", async () => (await app.boxes.list(SPARES)).find((box) => box.enrol.state === "enrolled"));
  world.workspaceHost = spare.enrol.hostId!;
  assert.match(text(await tool("box_list", {})), new RegExp(`^The machine this thread runs on:\\n- ${spare.name}: .*; a spare, which becomes your machine`));
  const refused = await tool("box_release", { box: spare.name });
  assert.ok(isError(refused));
  assert.match(text(refused), new RegExp(`^Box ${spare.name} is a spare, which becomes your machine, and this thread runs on it\\. Once it is, only the user removes or stops it, on the Boxes page, under Machines\\.`));
  const state = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { runsOn: { owner: string } };
  assert.equal(state.runsOn.owner, "yours");
});

test("a box this thread runs on that belongs to another thread is named with that thread, and only that thread releases it (036)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  world.threads.set("thr_two", makeThreadResponse({ id: "thr_two", projectId: PROJECT, environmentId: "env_two" }));
  const theirs = await app.boxes.enrolled((await app.boxes.settled(await app.boxes.acquire({ threadId: "thr_two", projectId: PROJECT, kind: "linux" }))) ?? (null as never));
  world.workspaceHost = theirs.enrol.hostId!;
  assert.match(text(await tool("box_list", {})), new RegExp(`^The machine this thread runs on:\\n- ${theirs.name}: .*; thread thr_two's`));
  const refused = await tool("box_release", { box: theirs.name });
  assert.match(text(refused), new RegExp(`Box ${theirs.name} is thread thr_two's, and this thread runs on it\\.\n\nNext: box_run, box_copy and the other box tools work on it\\. Its owner releases or stops it\\.$`));
  // A box of its own still comes first in its lookups.
  assert.match(text(await tool("box_status", { box: "nope" })), /There is no box "nope"|not found|no box/i);
});

test("enrolment can be switched off", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());

  await tool("box_acquire", {});
  assert.equal((await only(app)).enrol.state, "off");
  assert.equal(world.hosts.size, 0);
});

test("archiving or deleting a thread releases its boxes, once BB says so when asked, and the log has BB's answer", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.threads.set("thr_two", makeThreadResponse({ id: "thr_two", projectId: PROJECT }));

  await tool("box_acquire", {});
  await tool("box_acquire", {}, "thr_two");
  const archivedAt = Date.now();
  const archived = makeThreadResponse({ id: THREAD, projectId: PROJECT, archivedAt });
  const logs = () => harness.inspection.logEntries.map((entry) => entry.message);
  await harness.behavior.emitThreadEvent("thread.archived", { thread: archived });
  await until("the check with BB", async () => logs().includes(`Kept the boxes of thread ${THREAD}: BB said it was archived, but says now that it is live. BB's answer: archivedAt null, deletedAt null.`));
  assert.equal((await app.boxes.list(THREAD)).length, 1);
  world.threads.set(THREAD, archived);
  await harness.behavior.emitThreadEvent("thread.archived", { thread: archived });
  await until("the archived thread's box to go", async () => (await app.boxes.list(THREAD)).length === 0);
  const answer = `BB's answer: archivedAt ${new Date(archivedAt).toISOString()}, deletedAt null.`;
  assert.ok(logs().some((line) => line.startsWith("Releasing box ") && line.endsWith(` of thread ${THREAD}: its thread was archived. ${answer}`)));
  // BB finds no such thread: the box goes at the next sweep if BB still finds none.
  world.threads.delete("thr_two");
  await harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: "thr_two" }) });
  const missing = `BB's answer: status 404, code thread_not_found, message "HTTP 404: Thread not found".`;
  await until("the check with BB", async () => logs().includes(`Kept the boxes of thread thr_two: BB said it was deleted, but finds no such thread now, and the next sweep releases them if BB still finds none. ${missing}`));
  assert.equal((await app.boxes.list("thr_two")).length, 1);
  await within(app.boxes.sweep(), "the sweep");
  assert.deepEqual(await app.boxes.list("thr_two"), []);
  await app.boxes.idle();
  assert.equal(world.hosts.size, 0, "their machines went too");
});

test("the sweep releases boxes of threads that are gone, but not when BB does not answer", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());

  await tool("box_acquire", {});
  world.threads.delete(THREAD);
  const answers: [string, Error][] = [
    ["a network error", new Error("connect ECONNREFUSED 127.0.0.1:3000")],
    ["a 404 from a route BB does not have yet", Object.assign(new Error("HTTP 404: Not Found"), { status: 404 })],
    ["another resource's not-found", Object.assign(new Error("HTTP 404: Plugin not found"), { status: 404, code: "plugin_not_found" })],
    ["a not-found that mentions the thread", Object.assign(new Error("HTTP 404: Not found: project of thread"), { status: 404, code: "not_found" })],
  ];
  for (const [what, error] of answers) {
    world.threadsError = error;
    assert.match((await harness.behavior.runCli(["sweep"])).stdout ?? "", /Boxes of ended threads released: 0/);
    assert.equal((await app.boxes.list(THREAD)).length, 1, `${what} does not end a thread`);
  }

  world.threadsError = null;
  const first = (await harness.behavior.runCli(["sweep"])).stdout ?? "";
  assert.match(first, /Boxes of ended threads released: 0/);
  assert.match(first, /Boxes and guests kept until the next sweep, as BB says their thread ended only now: 1/);
  assert.match((await harness.behavior.runCli(["sweep"])).stdout ?? "", /Boxes of ended threads released: 1/);
  assert.deepEqual(await app.boxes.list(THREAD), []);
});

test("after BB Box loses its storage, the sweep restores a live thread's box from its guest and leaves it running", async (t) => {
  const { harness, bb, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.threads.set("thr_two", makeThreadResponse({ id: "thr_two", projectId: PROJECT }));
  world.threads.set("thr_three", makeThreadResponse({ id: "thr_three", projectId: PROJECT }));

  await tool("box_acquire", {});
  await tool("box_acquire", {}, "thr_two");
  await tool("box_acquire", {}, "thr_three");
  const [live] = await app.boxes.list(THREAD);
  const [ended] = await app.boxes.list("thr_two");
  const [unsure] = await app.boxes.list("thr_three");
  await tool("box_run", { box: live!.name, command: "echo kept > work.txt" });
  // The plugin's storage loses every box record; the guests keep running.
  for (const key of await bb.storage.kv.list("box/")) await bb.storage.kv.delete(key);
  for (const key of await bb.storage.kv.list("index/")) await bb.storage.kv.delete(key);
  const archivedAt = Date.now();
  world.threads.set("thr_two", makeThreadResponse({ id: "thr_two", projectId: PROJECT, archivedAt }));
  world.threads.set("thr_three", { ...makeThreadResponse({ id: "thr_three", projectId: PROJECT }), deletedAt: undefined } as unknown as Thread);
  world.threadErrors.set("thr_three", Object.assign(new Error("HTTP 404: Not Found"), { status: 404 }));

  const swept = (await harness.behavior.runCli(["sweep"])).stdout ?? "";
  assert.match(swept, /Boxes restored from their guests: 1/);
  assert.match(swept, /Leftover guests removed: 0/);
  assert.match(swept, /Guests kept until BB says whether their thread ended: 1/);
  assert.match(swept, /Boxes and guests kept until the next sweep, as BB says their thread ended only now: 1/);
  assert.match((await harness.behavior.runCli(["sweep"])).stdout ?? "", /Leftover guests removed: 1/);

  const restored = (await app.boxes.list(THREAD))[0]!;
  assert.equal(restored.id, live!.id);
  assert.equal(restored.name, live!.name);
  assert.equal(restored.kind, live!.kind);
  assert.equal(restored.projectId, PROJECT);
  assert.equal(restored.state, "ready");
  assert.equal(restored.error, null);
  assert.deepEqual(restored.guest, live!.guest);
  // It is a BB machine again, keyed by its box ID: BB gives back the machine it still has.
  const enrolled = await until("enrolment", async () => {
    const current = await app.boxes.find(live!.id);
    return current?.enrol.state === "enrolled" ? current : null;
  });
  assert.equal(enrolled.enrol.hostId, `host-${live!.id}`);
  assert.equal(world.bootstraps.filter((key) => key === live!.id).length, 1, "its daemon was still connected");
  const result = await tool("box_run", { box: live!.name, command: "cat work.txt" });
  assert.match(text(result), /kept/);
  assert.deepEqual(await app.boxes.list("thr_two"), [], "the archived thread's guest went");
  assert.deepEqual(await app.boxes.list("thr_three"), [], "no record until BB answers");
  const held = (await world.backend!.held()).map((guest) => guest.owner?.boxId).sort();
  assert.deepEqual(held, [live!.id, unsure!.id].sort());
  assert.ok(!held.includes(ended!.id));
  const logs = harness.inspection.logEntries.map((entry) => entry.message);
  assert.ok(logs.some((line) => line.startsWith(`Restored box ${live!.name} of thread ${THREAD}`)), "the restore is logged");
  assert.ok(logs.some((line) => line.includes(`${ended!.id}, which no box records: its box's thread thr_two ended, as BB says at this sweep and the last. BB's answer: archivedAt ${new Date(archivedAt).toISOString()}, deletedAt null.`)));
  assert.ok(logs.some((line) => line.endsWith(`BB did not say whether thread thr_three still exists. BB's answer: status 404, code none, message "HTTP 404: Not Found".`)));
  assert.ok(logs.some((line) => line.startsWith(`Kept guest`) && line.includes(unsure!.id)));

  world.threadErrors.clear();
  assert.match((await harness.behavior.runCli(["sweep"])).stdout ?? "", /Boxes restored from their guests: 1/);
  assert.equal((await app.boxes.list("thr_three"))[0]?.id, unsure!.id, "restored once BB answers");
});

test("a box the sweep restores enrols again with its box ID once it answers, timed from then", async (t) => {
  const { harness, bb, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  const hostId = `host-${box.id}`;
  // The guest says the box was made an hour ago.
  const label = `backend/fake/guest/${box.guest!.ref}`;
  const guest = (await bb.storage.kv.get(label)) as { owner: { createdAt: number } };
  await bb.storage.kv.set(label, { ...guest, owner: { ...guest.owner, createdAt: guest.owner.createdAt - 3_600_000 } });
  const restore = async () => {
    for (const key of [...(await bb.storage.kv.list("box/")), ...(await bb.storage.kv.list("index/"))]) await bb.storage.kv.delete(key);
    assert.match((await harness.behavior.runCli(["sweep"])).stdout ?? "", /Boxes restored from their guests: 1/);
  };
  const enrolled = () =>
    until("enrolment", async () => {
      const current = await app.boxes.find(box.id);
      return current?.enrol.state === "enrolled" ? current : null;
    });
  const logged = () => harness.inspection.logEntries.map((entry) => entry.message).filter((line) => line.startsWith(`Enrolled box ${box.name} `));

  // The box rebooted, so BB still has its machine but its daemon is not running: bootstrap starts it again.
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  await restore();
  const again = await enrolled();
  assert.equal(again.enrol.hostId, hostId);
  assert.deepEqual(world.bootstraps, [box.id, box.id]);
  assert.ok(again.timings.enrol! < 60_000, "timed from the restore, not from when the box was made");
  assert.match(logged().at(-1) ?? "", /^Enrolled box \S+ \d+\.\d\d s after BB Box found the restored box answering: .*BB waiting for the daemon /);
  assert.deepEqual(world.events, [`create ${hostId}`, `create ${hostId}`], "the same key, and BB's machine is kept");
  assert.equal(world.hosts.get(hostId)?.status, "connected");

  // BB no longer has the machine: it is made again with the same key, and BB gives it a new ID.
  world.hosts.delete(hostId);
  const madeAgain = `${hostId}-2`;
  await restore();
  assert.equal((await enrolled()).enrol.hostId, madeAgain);
  assert.deepEqual(world.bootstraps, [box.id, box.id, box.id]);
  assert.equal(world.events.length, 3);

  // A stopped box is restored stopped, and enrols when it starts.
  await tool("box_stop", { box: box.name });
  await restore();
  const stopped = await app.boxes.find(box.id);
  assert.equal(stopped?.state, "stopped");
  assert.equal(stopped?.enrol.state, "off");
  assert.ok(stopped?.restoredAt, "marked to enrol later");
  assert.equal(world.events.length, 3);
  assert.match(text(await tool("box_status", { box: box.name })), /BB machine: not enrolled since BB Box restored its lost record/);
  assert.ok(!isError(await tool("box_start", { box: box.name })));
  const started = await enrolled();
  assert.equal(started.enrol.hostId, madeAgain, "BB gives back the machine it still has");
  assert.equal(started.restoredAt, null);
  assert.deepEqual(world.events, [`create ${hostId}`, `create ${hostId}`, `create ${madeAgain}`, `create ${madeAgain}`]);
  assert.match(logged().at(-1) ?? "", /^Enrolled box \S+ \d+\.\d\d s after BB Box found the restored box answering: /);

  // Once enrolled, it reconnects when it starts again rather than enrolling.
  const bootstraps = world.bootstraps.length;
  await tool("box_stop", { box: box.name });
  await tool("box_start", { box: box.name });
  await until("reconnect", async () => world.bootstraps.length === bootstraps + 1);
  assert.equal(world.events.length, 4);
});

test("box_acquire takes a kind's ID from before 027, and the tools show the current one", async (t) => {
  const { harness, tool } = await start();
  t.after(() => harness.lifecycle.dispose());

  assert.match(text(await tool("box_acquire", { kind: "linux-headless", wait: false })), /^Acquiring box \S+ \(linux, 2 cores, 4 GiB memory\)\./);
  const listed = text(await tool("box_list", {}));
  assert.match(listed, /\(linux, /);
  assert.doesNotMatch(listed, /headless/);
});

test("refusals say what to do next", async (t) => {
  const { harness, tool } = await start();
  t.after(() => harness.lifecycle.dispose());

  const missing = await tool("box_run", { box: "nope", command: "true" });
  assert.ok(isError(missing));
  assert.match(text(missing), /This thread has no box "nope". It has no boxes.\n\nNext: box_list lists this thread's boxes\./);
  const kind = await tool("box_acquire", { kind: "linux-mainframe" });
  assert.ok(isError(kind));
  assert.match(text(kind), /There is no "linux-mainframe" kind. The kinds are: linux, linux-desktop.\n\nNext: box_list /);
  const desktop = await tool("box_acquire", { kind: "linux" });
  const name = /Box (\S+) \(/.exec(text(desktop))![1]!;
  const noDesktop = await tool("box_run", { box: name, command: "true", desktop: true });
  assert.match(text(noDesktop), /has no desktop/);
});

test("box_acquire takes the provider in the words box_list gives after On:, and a wrong name is refused with them (044)", async (t) => {
  const { harness, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const listed = text(await tool("box_list", {}));
  assert.match(listed, /- linux: .* On: Fake host\./);
  const refused = text(await tool("box_acquire", { kind: "linux", on: "elsewhere" }));
  assert.match(refused, /No provider is called "elsewhere"\. linux comes from: Fake host\.\n/);
  assert.match(refused, /box_list ends each kind's line with its providers/);
  const acquired = text(await tool("box_acquire", { kind: "linux", on: "fake host", wait: false }));
  assert.match(acquired, /^Acquiring box \S+ \(linux/);
  // A provider copied with what box_list says of its boxes, in brackets, names it too.
  const copied = text(await tool("box_acquire", { kind: "linux", on: "Fake host (physical machines, each lent whole)", wait: false }));
  assert.match(copied, /^Acquiring box \S+ \(linux/);
});

test("with no backend on, the plugin asks for its settings, and a saved configuration takes effect at once", async (t) => {
  const { harness, app, tool } = await start({});
  t.after(() => harness.lifecycle.dispose());

  assert.deepEqual(harness.inspection.needsConfigurationMessages, ["Set a backend up in BB Box's settings and turn it on."]);
  assert.match(text(await tool("box_list", {})), /No backend is set up/);
  const refused = await tool("box_acquire", {});
  assert.match(text(refused), /No backend is set up, so there are no boxes to acquire/);

  const off = await harness.behavior.callRpc("config.apply", { draft: { backends: [{ id: "fake", type: "fake", enabled: false }] }, revision: app.configuration.document.revision });
  assert.equal((off as { ok: boolean }).ok, true);
  const refusedOff = await tool("box_acquire", {});
  assert.ok(isError(refusedOff));
  assert.equal(text(refusedOff), "Every backend this thread can use is off, so there are no boxes to acquire: Fake host (fake). With the user's go-ahead, bb box backend set <id> --on turns one on; or the user turns one on in BB Box's settings.");
  assert.match(text(await tool("box_list", {})), /\n\nEvery backend this thread can use is off, so there are no kinds: Fake host \(fake\)\. With the user's go-ahead, bb box backend set <id> --on turns one on; or the user turns one on in BB Box's settings\.\n\nNext:/);

  const elsewhere = await harness.behavior.callRpc("config.apply", { draft: { backends: [{ id: "fake", type: "fake", enabled: false, projects: ["prj_other"] }] }, revision: app.configuration.document.revision });
  assert.equal((elsewhere as { ok: boolean }).ok, true);
  for (const said of [text(await tool("box_acquire", {})), text(await tool("box_list", {}))]) {
    assert.match(said, /Every backend here is kept for certain projects, and none for this thread's, so it has no kinds to acquire\./);
    assert.doesNotMatch(said, /Fake host|\(fake\)|is off/, "another project's backend is not named");
  }

  const kindsOff = await harness.behavior.callRpc("config.apply", { draft: { kinds: { "linux-desktop": { enabled: false } }, backends: [{ id: "fake", type: "fake", enabled: true, kinds: ["linux-desktop"] }] }, revision: app.configuration.document.revision });
  assert.equal((kindsOff as { ok: boolean }).ok, true, JSON.stringify(kindsOff));
  assert.equal(text(await tool("box_acquire", { kind: "linux" })), "Every kind that Fake host (fake) offers is off, so there are no boxes to acquire. With the user's go-ahead, bb box kind set <kind> --on turns a kind on; or the user turns one on in BB Box's settings.");
  assert.match(text(await tool("box_list", {})), /\n\nEvery kind that Fake host \(fake\) offers is off, so there are no kinds\. /);

  const { revision } = app.configuration.document;
  const applied = await harness.behavior.callRpc("config.apply", { draft: { backends: [{ id: "fake", type: "fake", enabled: true }] }, revision });
  assert.equal((applied as { ok: boolean }).ok, true);
  await until("the backend", async () => (await app.kinds()).length > 0);
  assert.ok(harness.inspection.realtimeSignals.some((signal) => signal.channel === "changed"));
  assert.ok(!isError(await tool("box_acquire", {})));
});
test("box_acquire takes a preset or a custom size, and box_list shows each kind's sizes (028)", async (t) => {
  const { harness, app, tool } = await start();
  t.after(() => harness.lifecycle.dispose());

  assert.match(
    text(await tool("box_list", {})),
    /- linux: .* Sizes: small \(2 cores, 4 GiB memory, the default\), medium \(4 cores, 8 GiB memory\), large \(8 cores, 16 GiB memory\); custom up to 16 cores, 32 GiB memory, 256 GiB disk\./,
  );
  assert.match(text(await tool("box_acquire", { size: "medium" })), /4 cores, 8 GiB memory/);
  const custom = text(await tool("box_acquire", { size: "large", memory_gib: 12, disk_gib: 40, wait: false }));
  assert.match(custom, /^Acquiring box \S+ \(linux, 8 cores, 12 GiB memory, 40 GiB disk\)\./);
  const sizes = (await app.boxes.list(THREAD)).map((box) => box.size);
  assert.deepEqual(
    sizes.sort((a, b) => a!.cores - b!.cores),
    [
      { cores: 4, memoryMiB: 8192, diskGiB: null, gpu: "none" },
      { cores: 8, memoryMiB: 12288, diskGiB: 40, gpu: "none" },
    ],
  );
  assert.match(text(await tool("box_list", {})), /4 cores, 8 GiB memory/);

  const refused = await tool("box_acquire", { cores: 64 });
  assert.ok(isError(refused));
  assert.match(text(refused), /^A linux box can be at most 16 cores, 32 GiB memory, 256 GiB disk, not 64 cores, 4 GiB memory\./);
  assert.doesNotMatch(text(refused), /To allow more|settings|bb box kind set/);
  assert.match(text(refused), /Next: A box fits within the largest size this names\. box_list gives each kind's presets and largest custom size/);
  assert.equal((await app.boxes.list(THREAD)).length, 2, "a refused size makes no box");
});

test("sizes saved in the Proxmox LXC settings before 028 become the kinds' default sizes, once (028)", async (t) => {
  const { harness, app, tool, setupOptions } = await start(
    { "fake-enabled": true, "proxmox-lxc-linux-cores": 6, "proxmox-lxc-linux-memory-mib": 6144 },
    { drivers: DRIVERS },
  );
  t.after(() => harness.lifecycle.dispose());

  const linux = (await app.kinds()).find((kind) => kind.id === "linux")!;
  assert.equal(linux.defaultPreset, "small");
  assert.deepEqual(linux.presets.map((preset) => preset.words), ["6 cores, 6 GiB memory", "6 cores, 8 GiB memory", "8 cores, 16 GiB memory"]);
  assert.match(text(await tool("box_acquire", {})), /6 cores, 6 GiB memory/);
  assert.deepEqual((await only(app)).size, { cores: 6, memoryMiB: 6144, diskGiB: null, gpu: "none" });
  const desktop = (await app.kinds()).find((kind) => kind.id === "linux-desktop")!;
  assert.equal(desktop.presets[0]!.words, "4 cores, 8 GiB memory", "a kind with nothing saved keeps the shipped sizes");

  // The operator takes the entry out. A restart does not put it back.
  // Proxmox LXC moved in on, as it was, with problems: a write that keeps it on is refused, so it goes off.
  const { kinds: _, ...rest } = app.configuration.exported();
  const draft = { ...rest, backends: rest.backends.map((backend) => (backend.type === "proxmox-lxc" ? { ...backend, enabled: false } : backend)) };
  const applied = (await harness.behavior.callRpc("config.apply", { draft, revision: rest.revision })) as { ok: boolean };
  assert.ok(applied.ok, JSON.stringify(applied));
  let restarted: Awaited<ReturnType<typeof setup>> | null = null;
  const next = await harness.lifecycle.reload(async (bb) => {
    restarted = await setup(bb, setupOptions);
  });
  t.after(() => next.harness.lifecycle.dispose());
  const again = (await restarted!.kinds()).find((kind) => kind.id === "linux")!;
  assert.equal(again.presets[0]!.words, "2 cores, 4 GiB memory");
});
test("a box-sizes entry with a mistake is left out of the configuration, and the copy says so (028, 029)", async (t) => {
  const { harness, app } = await start({ "fake-enabled": true, "box-sizes": '{"linux":{"default":"huge"},"linux-desktop":{"default":"large"}}' });
  t.after(() => harness.lifecycle.dispose());

  const kinds = await app.kinds();
  assert.equal(kinds.find((kind) => kind.id === "linux")!.defaultPreset, "small");
  assert.equal(kinds.find((kind) => kind.id === "linux-desktop")!.defaultPreset, "large", "a good entry still counts");
  const copy = await app.configuration.migrated();
  assert.deepEqual(copy!.notes, ["Box sizes: linux.default must be small, medium or large. BB Box ignored it, so it was left out."]);
  assert.equal(copy!.values["box-sizes"], '{"linux":{"default":"huge"},"linux-desktop":{"default":"large"}}', "the copy keeps the setting as it was");
});
test("wrong settings are named in the status and the doctor", async (t) => {
  const { harness } = await start({ "fake-enabled": true, "fake-broken": true });
  t.after(() => harness.lifecycle.dispose());

  assert.deepEqual(harness.inspection.needsConfigurationMessages, ["Fake host: Fill in the fake host's address."]);
  const doctor = await harness.behavior.runCli(["doctor"]);
  assert.equal(doctor.exitCode, 1);
  assert.match(doctor.stdout ?? "", /Fake host: Its settings need fixing.\n {2}\[fail\] Settings: Fill in the fake host's address./);
});

test("the doctor warns, and does not fail, when a Linux preset has less than 2 GiB memory", async (t) => {
  const { harness, app } = await start();
  t.after(() => harness.lifecycle.dispose());

  const { kinds: _, ...rest } = app.configuration.exported();
  const applied = (await harness.behavior.callRpc("config.apply", { draft: { ...rest, kinds: { linux: { presets: { small: { memoryMiB: 1024 } } } } }, revision: rest.revision })) as { ok: boolean };
  assert.ok(applied.ok, JSON.stringify(applied));
  const doctor = await harness.behavior.runCli(["doctor"]);
  assert.equal(doctor.exitCode, 0);
  assert.match(
    doctor.stdout ?? "",
    /Sizes: Some presets of Linux kinds have less than 2 GiB memory.\n {2}\[warn\] Box sizes: The small linux preset, 2 cores, 1 GiB memory, has less than 2 GiB memory, so its boxes can run out of memory as they become BB machines.\n {8}Fix: Give it at least 2 GiB memory in BB Box's settings, under Kinds./,
  );
});

test("the panel lists, acquires, stops, starts and releases boxes over RPC", async (t) => {
  const { harness, app } = await start();
  t.after(() => harness.lifecycle.dispose());

  const empty = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { boxes: unknown[]; kinds: { id: string }[]; backends: { type: string; state: string; setup: { guide: string } }[] };
  assert.deepEqual(empty.boxes, []);
  assert.deepEqual(empty.kinds.map((kind) => kind.id), ["linux", "linux-desktop"]);
  assert.deepEqual(empty.backends.map((backend) => [backend.type, backend.state, backend.setup.guide]), [["fake", "active", "setup/fake/README.md"]]);

  const acquired = (await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux-desktop" })) as { box: { id: string; desktop: boolean }; error: null };
  assert.equal(acquired.error, null);
  assert.equal(acquired.box.desktop, true);
  await app.boxes.idle();
  const box = await only(app);
  assert.equal(box.projectId, PROJECT);

  const stopped = (await harness.behavior.callRpc("stop", { threadId: THREAD, box: box.name })) as { box: { state: string } };
  assert.equal(stopped.box.state, "stopped");
  const started = (await harness.behavior.callRpc("start", { threadId: THREAD, box: box.id })) as { box: { state: string; canStopStart: boolean } };
  assert.deepEqual([started.box.state, started.box.canStopStart], ["ready", true]);
  const missing = (await harness.behavior.callRpc("release", { threadId: THREAD, box: "nope" })) as { box: null; error: string };
  assert.match(missing.error, /no box "nope"/);
  assert.deepEqual(await harness.behavior.callRpc("release", { threadId: THREAD, box: box.name }), { box: null, error: null });

  const backends = (await harness.behavior.callRpc("backends")) as { type: string; state: string }[];
  assert.deepEqual(backends.map((backend) => [backend.type, backend.state]), [["fake", "active"]]);
  const doctor = (await harness.behavior.callRpc("doctor")) as { ok: boolean; sections: { title: string }[] };
  assert.deepEqual([doctor.ok, doctor.sections.map((section) => section.title)], [true, ["Fake host", "Recordings", "Monitor", "Snapshots", "Box log"]]);
});

/** Everything the plugin sent a desktop viewer, joined. */
function sentTo(session: { sent: readonly (string | Uint8Array)[] }): Buffer {
  return Buffer.concat(session.sent.map((part) => (typeof part === "string" ? Buffer.from(part) : part)));
}

test("the desktop route relays a box's desktop, and only the viewer with control reaches it", async (t) => {
  const { harness, app, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  const acquired = (await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux-desktop" })) as { box: { id: string } };
  await app.boxes.idle();
  const box = await only(app);
  assert.equal(box.id, acquired.box.id);

  const state = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { desktopPath: string };
  assert.equal(state.desktopPath, "/api/v1/plugins/bb-box/http/desktop");
  assert.deepEqual(
    ((await harness.behavior.callRpc("allBoxes", null)) as { threadId: string; box: { id: string } }[]).map((entry) => [entry.threadId, entry.box.id]),
    [[THREAD, box.id]],
  );

  const viewer = "viewer-one-0001";
  const refused = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: string };
  assert.match(refused.error, /This viewer is not connected to the box's desktop/);

  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  const init = sentTo(session);
  assert.equal(init.subarray(0, 12).toString(), "RFB 003.008\n");
  assert.deepEqual([...init.subarray(12, 18)], [1, 1, 0, 0, 0, 0], "the relay offers None, and answered the box's password itself");
  assert.deepEqual([init.readUInt16BE(18), init.readUInt16BE(20)], [1280, 800]);
  const [rfb] = world.backend!.rfb.connections;
  assert.equal(rfb!.shared, 1);

  const key = (down: number) => Uint8Array.of(4, down, 0, 0, 0, 0, 0, 0x61);
  await session.receive(key(1));
  assert.equal(rfb!.received.byteLength, 0, "a viewer without control sends no input");

  const took = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { box: { control: unknown }; error: null };
  assert.equal(took.error, null);
  assert.deepEqual(took.box.control, { owner: "human", holder: viewer });
  await session.receive(key(1));
  await until("the key to reach the box", async () => rfb!.received.byteLength === 8);

  const back = (await harness.behavior.callRpc("handBack", { threadId: THREAD, box: box.name })) as { box: { control: unknown } };
  assert.deepEqual(back.box.control, { owner: "agent", holder: null });
  await until("the key to be let go", async () => rfb!.received.byteLength === 16);
  assert.deepEqual([...rfb!.received.subarray(8)], [...key(0)]);

  await session.close();
  const noId = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=short`);
  await noId.receive(new TextEncoder().encode("RFB 003.008\n"));
  await noId.receive(Uint8Array.of(1));
  assert.match(sentTo(noId).subarray(12).toString(), /The viewer gave no viewer ID/);

  assert.deepEqual(await harness.behavior.callRpc("release", { threadId: THREAD, box: box.name }), { box: null, error: null });
  assert.deepEqual(await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id }), { box: null, desktopPath: state.desktopPath, terminalPath: "/api/v1/plugins/bb-box/http/terminal", video: false, videoByDefault: false, sharp: null, switching: false });
});

test("a box whose video is shown only by choice, as a Tart Mac's, offers video but opens VNC first; others open video", async (t) => {
  const state = async (kind: BoxKind) => {
    const { harness, box } = await desktopBox({ kind });
    t.after(() => harness.lifecycle.dispose());
    return (await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { video: boolean; videoByDefault: boolean };
  };
  const byChoice: BoxKind = {
    ...FAKE_SELKIES_KIND,
    capabilities: { ...FAKE_SELKIES_KIND.capabilities, displays: FAKE_SELKIES_KIND.capabilities.displays.map((display) => (display.protocol === "selkies" && display.shows !== "device" ? { ...display, byChoice: true } : display)) },
  };
  const chosen = await state(byChoice);
  assert.deepEqual([chosen.video, chosen.videoByDefault], [true, false]);
  const usual = await state(FAKE_SELKIES_KIND);
  assert.deepEqual([usual.video, usual.videoByDefault], [true, true]);

  const selkiesOnly: BoxKind = {
    ...FAKE_SELKIES_KIND,
    capabilities: { ...FAKE_SELKIES_KIND.capabilities, displays: FAKE_SELKIES_KIND.capabilities.displays.filter((display) => display.protocol === "selkies" && display.shows !== "device") },
  };
  const { harness, app, box } = await desktopBox({ kind: selkiesOnly });
  t.after(() => harness.lifecycle.dispose());
  const exported = app.configuration.exported();
  const applied = (await harness.behavior.callRpc("config.apply", { draft: { ...exported, general: { ...exported.general, video: false } }, revision: exported.revision })) as { ok: boolean };
  assert.equal(applied.ok, true);
  const onlyVideo = (await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { video: boolean; videoByDefault: boolean };
  assert.deepEqual([onlyVideo.video, onlyVideo.videoByDefault], [true, true]);
});

test("a box whose video comes from elsewhere, as a Windows VM's on a Mac, gets a viewer's keys on its own server, which gives the viewer with control its clipboard, and is told no size, while the pointer goes to the video's source (#865)", async (t) => {
  const { harness, box, world } = await desktopBox({ kind: FAKE_SELKIES_KIND });
  t.after(() => harness.lifecycle.dispose());
  const own = new FakeSelkies();
  world.backend!.apartInput = own;
  const video = world.backend!.selkies;
  const rfb = world.backend!.rfb;
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}&stream=selkies`);
  await until("the viewer's page, on the video's source", async () => video.pages[0]);
  const took = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: null };
  assert.equal(took.error, null);
  const input = await until("the input connection, on the box's own server", async () => own.pages[0]);
  assert.equal(video.pages.length, 1, "no input connection on the video's source");
  await session.receive("kd,97");
  await until("the key", async () => input.received.includes("kd,97"));
  assert.ok(!video.pages[0]!.received.includes("kd,97"));
  // The pointer goes to the video's source, which gives it to QEMU's tablet, and again after a key, the same.
  await session.receive("m,40,50,0,0,3");
  await until("the pointer on the video's source", async () => video.pages[0]!.received.includes("m,40,50,0,0"));
  await session.receive("kd,98");
  await until("the pointer again after a key", async () => video.pages[0]!.received.filter((message) => message === "m,40,50,0,0").length === 2);
  assert.ok(!input.received.some((message) => typeof message === "string" && message.startsWith("m,")), "no pointer to the box's own server");
  // The clipboard comes by the box's own server only, to the viewer with control.
  await own.clipboard("copied");
  await until("the clipboard", async () => session.sent.includes(`clipboard,${Buffer.from("copied").toString("base64")}`));
  // The video's source follows the desktop itself: the box's server is told no size.
  await session.receive("r,1024x768");
  await until("the resize", async () => rfb.width === 1024 && rfb.height === 768);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(!input.received.some((message) => typeof message === "string" && message.includes("manual_resolution")), JSON.stringify(input.received));
  await session.close();
});

test("the desktop route carries a box's Selkies stream message by message, and only the viewer with control reaches the box, sizes it and gets its clipboard (056)", async (t) => {
  const { harness, app, box, world } = await desktopBox({ kind: FAKE_SELKIES_KIND });
  t.after(() => harness.lifecycle.dispose());
  // Video is on by default (056): an install with no value set, as one upgrading, gets it; one that sets it off keeps it off.
  const video = async () => ((await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { video: boolean }).video;
  assert.equal(app.configuration.exported().general.video, undefined, "no value set");
  assert.equal(await video(), true);
  const set = async (value: boolean) => {
    const exported = app.configuration.exported();
    const applied = (await harness.behavior.callRpc("config.apply", { draft: { ...exported, general: { ...exported.general, video: value } }, revision: exported.revision })) as { ok: boolean };
    assert.ok(applied.ok, JSON.stringify(applied));
  };
  await set(false);
  assert.equal(await video(), false, "set off, it stays off");
  await set(true);
  assert.equal(await video(), true);
  const refused = (await harness.behavior.callRpc("config.check", { draft: { ...app.configuration.exported(), general: { video: "yes" } } })) as { problems: { path: string; message: string }[] };
  assert.deepEqual(refused.problems.find((problem) => problem.path === "general.video")?.message, "video is true or false.");
  const selkies = world.backend!.selkies;
  const rfb = world.backend!.rfb;
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}&stream=selkies`);
  const page = await until("the viewer's page", async () => selkies.pages[0]);
  assert.equal(page.role, "viewer");
  await until("Selkies' first message", async () => session.sent.includes("MODE websockets"));
  await session.receive("SETTINGS,{}");
  await session.receive("kd,97");
  await session.receive("r,1024x768");
  await until("the settings", async () => page.received.includes("SETTINGS,{}"));
  await selkies.frame(1, true, 1280, 800);
  await until("the frame", async () => session.sent.some((message) => typeof message !== "string"));
  assert.equal(selkies.pages.length, 1, "no input connection, and no input, without control");
  assert.deepEqual([rfb.width, rfb.height], [1280, 800], "no resize without control");
  await selkies.clipboard("copied");
  await selkies.clipboardImage("image/png", Uint8Array.of(1, 2, 3, 4, 5), 2);
  await session.receive("cb,image/png,AQID");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(!session.sent.some((message) => typeof message === "string" && message.startsWith("clipboard")), "no clipboard, text or image, without control");
  assert.ok(!page.received.some((message) => typeof message === "string" && message.startsWith("cb,")), "no paste without control");

  const took = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: null };
  assert.equal(took.error, null);
  // The input connection opens as control is taken, before any key.
  const input = await until("the input connection", async () => selkies.pages[1]);
  assert.equal(input.role, "controller");
  await until("its STOP_VIDEO", async () => input.received[1] === "STOP_VIDEO");
  await session.receive("kd,97");
  await until("the key", async () => input.received.includes("kd,97"));
  await session.receive("r,1024x768");
  await until("the resize", async () => rfb.width === 1024 && rfb.height === 768);
  // Selkies captures a desktop that grew at its old size, so the input connection tells it the size the desktop took.
  const follow = (width: number, height: number) =>
    `SETTINGS,${JSON.stringify({ displayId: "primary", manual_resolution: true, manual_width: width, manual_height: height, force_aligned_resolution: false })}`;
  await until("the video following the size", async () => input.received.includes(follow(1024, 768)));
  // Asking for video and stopping it first, so Selkies moves its capture to the size rather than stopping it, even after the
  // pages' video stopped and started again, as for a restart or a hidden tab.
  const told = input.received.indexOf(follow(1024, 768));
  assert.deepEqual(input.received.slice(told - 2, told), ["START_VIDEO", "STOP_VIDEO"]);
  // Selkies shows the size it was told, here at once, as it does with no person in control.
  await selkies.frame(2, true, 1024, 768);
  // A width of a multiple of 8 and an even height, which Selkies keeps as they are.
  await session.receive("r,1101x701");
  await until("such a size", async () => rfb.width === 1096 && rfb.height === 700);
  await until("the video following it", async () => input.received.includes(follow(1096, 700)));
  await selkies.frame(3, true, 1096, 700);
  // Once a frame of the size comes, the video is not paused: a pause while Selkies moves its capture leaves its own monitor at the
  // old size (the owner's note of 18 October 2026).
  const restarts = () => page.received.filter((message) => message === "STOP_VIDEO").length;
  await new Promise((resolve) => setTimeout(resolve, FOLLOW_FRAME_MS + 200));
  assert.equal(restarts(), 0, "no restart while the video showed each size it was told");
  // The viewer has shown them, as a page says: the relay holds back frames from a viewer that has not.
  await session.receive("CLIENT_FRAME_ACK 3 0");
  // Frames of another size than the desktop's, as from a capture that missed a resize, have the video follow the desktop. With no
  // frame of its size in time, as when Selkies stopped its capture for a person in control, the capture restarts, and again when a
  // restart brings none, until one does.
  await selkies.frame(4, true, 800, 600);
  await until("the video following the desktop", async () => input.received.filter((message) => message === follow(1096, 700)).length === 2);
  await until("the capture restarted", async () => page.received.join(" ").includes("STOP_VIDEO START_VIDEO REQUEST_KEYFRAME"));
  assert.equal(page.stopped, false, "the viewer's video runs again");
  await until("a second restart, as the first brought no frame of the size", async () => restarts() === 2);
  await session.receive("CLIENT_FRAME_ACK 4 0");
  await selkies.frame(5, true, 1096, 700);
  await new Promise((resolve) => setTimeout(resolve, FOLLOW_FRAME_MS + 200));
  assert.equal(restarts(), 2, "no restart once a frame of the size came");
  await selkies.clipboard("copied again");
  await until("the clipboard", async () => session.sent.includes(`clipboard,${Buffer.from("copied again").toString("base64")}`));
  // An image, both ways, in Selkies' parts and in order (#609).
  await selkies.clipboardImage("image/png", Uint8Array.of(1, 2, 3, 4, 5), 2);
  const image = ["clipboard_start,image/png,5", "clipboard_data,AQI=", "clipboard_data,AwQ=", "clipboard_data,BQ==", "clipboard_finish"];
  await until("the image", async () => session.sent.includes("clipboard_finish"));
  assert.deepEqual(session.sent.filter((message) => typeof message === "string" && message.startsWith("clipboard_")), image);
  const paste = ["cbs,bb1,image/png,5", "cbd,bb1,AQIDBA==", "cbd,bb1,BQ==", "cbe,bb1"];
  for (const message of paste) await session.receive(message);
  await until("the pasted image", async () => input.received.includes("cbe,bb1"));
  assert.deepEqual(input.received.filter((message) => typeof message === "string" && /^cb[sde],/.test(message)), paste);

  await harness.behavior.callRpc("handBack", { threadId: THREAD, box: box.name });
  await until("the key let go", async () => input.received.includes("ku,97"));
  await until("the size the agent had", async () => rfb.width === 1280 && rfb.height === 800);
  await until("the video following it back", async () => input.received.includes(follow(1280, 800)));
  await session.close();
  await until("the page closed", async () => page.closed);
});

test("a box with the test device shows its device by the display's ID beside its desktop: video, stills, input and the clipboard reach only the device, and a box without one says so (063)", async (t) => {
  const kind: BoxKind = { ...FAKE_SELKIES_KIND, id: "linux-desktop-cpu" };
  const { harness, app, world, tool } = await start(undefined, { kinds: [kind] });
  t.after(() => harness.lifecycle.dispose());
  const { kinds: _, ...rest } = app.configuration.exported();
  const applied = (await harness.behavior.callRpc("config.apply", { draft: { ...rest, general: { ...rest.general, testDevice: true } }, revision: rest.revision })) as { ok: boolean };
  assert.ok(applied.ok, JSON.stringify(applied));
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: kind.id });
  await app.boxes.idle();
  const box = await only(app);
  const shown = (await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { box: { desktop: boolean; device: { model: string | null } | null; display: { protocol: string } | null }; video: boolean };
  assert.equal(shown.box.desktop, true);
  assert.equal(shown.box.display?.protocol, "rfb");
  assert.deepEqual(shown.box.device, { platform: "android", model: "Pixel 8", simulatorHost: false });
  assert.equal(shown.video, true, "the desktop's own video, not the device's");
  const selkies = world.backend!.selkies;
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}&display=device`);
  await until("the device server's hello", async () => session.sent.some((message) => typeof message === "string" && message.startsWith("BB_DEVICE_HELLO ")));
  assert.ok(session.sent.includes("MODE websockets"));
  await session.receive("START_VIDEO");
  const frame = await until("a frame of the device", async () => session.sent.find((message): message is Uint8Array => typeof message !== "string"));
  assert.equal(frame[0], 4);
  assert.equal(frame[1]! & 15, 1, "the first frame is a key frame");
  assert.deepEqual([(frame[6]! << 8) | frame[7]!, (frame[8]! << 8) | frame[9]!], [360, 800]);
  const clipboard = `cw,${Buffer.from("Hello device").toString("base64")}`;
  await session.receive("kd,97");
  await session.receive(clipboard);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const log = async () => /stdout:\n([\s\S]*?)\n\n/.exec(text(await tool("box_run", { box: box.name, command: "cat ~/.bb-box/device/server.log" })))?.[1] ?? "";
  assert.doesNotMatch(await log(), /clipboard: the viewer's/, "nothing of a viewer without control reaches the device");
  const took = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: null };
  assert.equal(took.error, null);
  await session.receive(clipboard);
  await until("the clipboard refused on the device", async () => /clipboard: the viewer's clipboard was not put on the device; it goes only with a paste/.test(await log()));
  await session.receive("kd,97");
  await session.receive("ku,97");
  await session.receive("m,10,10,1,0");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(selkies.pages.length, 0, "the desktop's Selkies never hears of the device's viewer, its input or its clipboard");
  const stills = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-two-0002&display=device`);
  await until("the second viewer's hello", async () => stills.sent.some((message) => typeof message === "string" && message.startsWith("BB_DEVICE_HELLO ")));
  await stills.receive(stillsRequestText(true));
  await stills.receive("START_VIDEO");
  const still = await until("a still", async () => stills.sent.find((message): message is string => typeof message === "string" && message.startsWith("BB_DEVICE_STILL ")));
  const png = Buffer.from((JSON.parse(still.slice("BB_DEVICE_STILL ".length)) as { png: string }).png, "base64");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [360, 800]);
  assert.ok(!stills.sent.some((message) => typeof message !== "string"), "no video to a viewer that asked for stills");
  await stills.close();
  await session.receive("STOP_VIDEO");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const hidden = session.sent.length;
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(session.sent.filter((message) => typeof message !== "string").length, session.sent.slice(0, hidden).filter((message) => typeof message !== "string").length, "a hidden viewer gets no frames");
  await harness.behavior.callRpc("handBack", { threadId: THREAD, box: box.id });
  await session.close();
  assert.equal(selkies.pages.length, 0);

  const plain = await harness.behavior.experimental_openWebSocket(`/desktop?box=nope&viewer=${viewer}&display=device`);
  const refusal = await until("the refusal", async () => plain.closeCalls[0]);
  assert.match(refusal.reason ?? "", /no such box/);
});

test("a video display the backend resizes, as the GPU desktop with xrandr, takes a controller's size and has the video follow it with no RFB connection, which starved its capture (#916)", async (t) => {
  const { harness, app, world } = await start(undefined, { resize: "backend", kinds: [FAKE_SELKIES_KIND] });
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: FAKE_SELKIES_KIND.id });
  await app.boxes.idle();
  const box = await only(app);
  const backend = world.backend!;
  const selkies = backend.selkies;
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}&stream=selkies`);
  await until("Selkies' first message", async () => session.sent.includes("MODE websockets"));
  await selkies.frame(1, true, 1280, 800);
  await until("the frame", async () => session.sent.some((message) => typeof message !== "string"));
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  const input = await until("the input connection", async () => selkies.pages[1]);
  const follow = (width: number, height: number) =>
    `SETTINGS,${JSON.stringify({ displayId: "primary", manual_resolution: true, manual_width: width, manual_height: height, force_aligned_resolution: false })}`;
  const rfbBefore = backend.rfb.connections.length;
  await session.receive("r,1024x768");
  await until("the video following the size", async () => input.received.includes(follow(1024, 768)));
  assert.deepEqual(backend.resizes.at(-1), { width: 1024, height: 768 });
  assert.equal(backend.rfb.connections.length, rfbBefore, "no RFB connection to set the size or read it back");
  await session.close();
});

async function videoViewerResizes(t: TestContext, resizeInBox: NonNullable<FakeBackend["resizeInBox"]>): Promise<void> {
  const { harness, app, world } = await start(undefined, { resize: "backend", kinds: [FAKE_SELKIES_KIND] });
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: FAKE_SELKIES_KIND.id });
  await app.boxes.idle();
  const box = await only(app);
  const backend = world.backend!;
  backend.resizeInBox = resizeInBox;
  backend.rfb.acceptResize = true;
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}&stream=selkies`);
  await until("Selkies' first message", async () => session.sent.includes("MODE websockets"));
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  await session.receive("r,1024x768");
  await until("the backend's resize", async () => backend.resizes.some((size) => size.width === 1024 && size.height === 768));
  await until("the size on the VNC server", async () => backend.rfb.width === 1024 && backend.rfb.height === 768);
  await session.close();
}

test("a video viewer's resize of a desktop its backend leaves to the stream server, as a GPU desktop drawn by the CPU, reaches the VNC server as SetDesktopSize (072)", async (t) => {
  await videoViewerResizes(t, async () => LEFT_TO_STREAM_SERVER);
});

test("a video viewer's resize of a Docker GPU desktop that took the CPU, as when its GPU cannot be found, reaches Xtigervnc as SetDesktopSize: Docker's resize leaves the size to it (072)", async (t) => {
  const docker = fakeDockerHost({ gpus: ["nvidia.com/gpu=GPU-0b1c2d3e-0000-0000-0000-000000000001"] });
  const dockerBackend = new DockerBackend(dockerConfig({ "gpu-desktops": true }), testContext(), { binary: docker.binary, readyTimeoutMs: 2_000 });
  t.after(() => dockerBackend.dispose?.());
  const identity = { boxId: "bxdockercpu0001", threadId: THREAD, name: "calm-otter-cpu", kind: "linux-desktop", createdAt: 1_790_000_000_000, size: { cores: 4, memoryMiB: 8192, diskGiB: null, gpu: "shared" as const } };
  const desktop = await dockerBackend.acquire(identity, null, { claim: async () => undefined, starting: async () => undefined, timing: () => undefined }, AbortSignal.timeout(20_000));
  writeFileSync(join(docker.root, "containers", desktop.ref, "run", "bb-box", "display-mode"), "cpu\n");
  const [shown] = (await dockerBackend.transports(desktop, "linux-desktop")).displays;
  assert.equal(shown?.protocol, "rfb");
  await videoViewerResizes(t, (size) => shown!.resize!(size));
});

test("a video display told a size first, as Selkies on Sway, hears it before the backend resizes the desktop, and the size the desktop kept after a resize that fails (the owner's note of 18 October 2026)", async (t) => {
  const kind: BoxKind = {
    ...FAKE_SELKIES_KIND,
    capabilities: { ...FAKE_SELKIES_KIND.capabilities, displays: FAKE_SELKIES_KIND.capabilities.displays.map((display) => (display.protocol === "selkies" && display.shows !== "device" ? { ...display, tellSize: "first" as const } : display)) },
  };
  const { harness, app, world } = await start(undefined, { resize: "backend", kinds: [kind] });
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: kind.id });
  await app.boxes.idle();
  const box = await only(app);
  const backend = world.backend!;
  const selkies = backend.selkies;
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}&stream=selkies`);
  await until("Selkies' first message", async () => session.sent.includes("MODE websockets"));
  await selkies.frame(1, true, 1280, 800);
  await until("the frame", async () => session.sent.some((message) => typeof message !== "string"));
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  const input = await until("the input connection", async () => selkies.pages[1]);
  const follow = (width: number, height: number) =>
    `SETTINGS,${JSON.stringify({ displayId: "primary", manual_resolution: true, manual_width: width, manual_height: height, force_aligned_resolution: false })}`;
  // The backend's resize waits: Selkies hears the size before it ends, so it never captures Sway at a size it was not told.
  let open!: () => void;
  backend.resizeGate = new Promise<void>((resolve) => (open = resolve));
  await session.receive("r,1840x800");
  await until("the video told the size", async () => input.received.includes(follow(1840, 800)));
  assert.deepEqual(backend.resizes.at(-1), { width: 1840, height: 800 }, "the resize under way");
  assert.deepEqual([backend.rfb.width, backend.rfb.height], [1280, 800], "the desktop not resized yet");
  open();
  backend.resizeGate = null;
  await until("the resize", async () => backend.rfb.width === 1840);
  await selkies.frame(2, true, 1840, 800);
  await new Promise((resolve) => setTimeout(resolve, FOLLOW_FRAME_MS + 200));
  assert.ok(!selkies.pages[0]!.received.includes("STOP_VIDEO"), "no restart once a frame of the size came");
  // A size the desktop cannot take: the video follows the size it kept.
  await session.receive("r,40000x800");
  await until("the video told the size", async () => input.received.includes(follow(40000, 800)));
  await until("the video following the size the desktop kept", async () => input.received.filter((message) => message === follow(1840, 800)).length === 2);
  // A hand-back with the tab hidden returns once the desktop is restored: no frame of its size comes, and none is waited for.
  await session.receive("STOP_VIDEO");
  const told = input.received.length;
  const handing = Date.now();
  await harness.behavior.callRpc("handBack", { threadId: THREAD, box: box.name });
  assert.ok(Date.now() - handing < FOLLOW_FRAME_MS, `the hand-back took ${Date.now() - handing} ms`);
  await until("the video told the size restored", async () =>
    input.received.slice(told).some((message) => typeof message === "string" && message.startsWith("SETTINGS,") && message.includes('"manual_width":1280')),
  );
  await until("the size the agent had", async () => backend.rfb.width === 1280 && backend.rfb.height === 800);
  await session.close();
});

test("a box whose image has bb-box-cursor gives each video viewer its pointer's shape and where it is, and a later viewer the last of each; Selkies' own arrow goes no further (060)", async (t) => {
  // The helper as a test drives it: each run, the events it is given, until BB Box ends it.
  const runs: { emit: (event: BoxPointer) => void; ended: boolean }[] = [];
  const pointer = (onEvent: (event: BoxPointer) => void, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const run = { emit: onEvent, ended: false };
      runs.push(run);
      signal.addEventListener("abort", () => {
        run.ended = true;
        resolve();
      });
    });
  const { harness, app, world } = await start(undefined, { kinds: [FAKE_SELKIES_KIND], pointer });
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: FAKE_SELKIES_KIND.id });
  await app.boxes.idle();
  const box = await only(app);
  const selkies = world.backend!.selkies;
  const one = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-one-0001&stream=selkies`);
  await until("Selkies' first message", async () => one.sent.includes("MODE websockets"));
  await until("the helper running", async () => runs.length === 1);
  const said = (session: typeof one) => session.sent.filter((message): message is string => typeof message === "string");
  // Selkies on Sway sends one arrow, whatever the box's pointer looks like.
  await selkies.pages[0]!.send('cursor,{"curdata":"QVJST1c=","hotx":0,"hoty":0}');
  // A 2 by 1 image: an opaque red pixel, then a clear one, as the helper gives it.
  runs[0]!.emit({ type: "image", width: 2, height: 1, hotX: 1, hotY: 0, argb: Uint8Array.from([0, 0, 255, 255, 0, 0, 0, 0]) });
  runs[0]!.emit({ type: "position", x: 640, y: 360 });
  await until("the pointer", async () => said(one).includes("BB_POINTER,640,360"));
  const cursor = said(one).find((message) => message.startsWith("cursor,"))!;
  const { curdata, hotx, hoty } = JSON.parse(cursor.slice("cursor,".length)) as { curdata: string; hotx: number; hoty: number };
  const png = Buffer.from(curdata, "base64");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), hotx, hoty], [2, 1, 1, 0], "the image as a PNG, 2 by 1, with its hotspot");
  await selkies.frame(1, true);
  await until("a frame after the arrow", async () => one.sent.some((message) => typeof message !== "string"));
  assert.ok(!said(one).some((message) => message.includes("QVJST1c=")), "Selkies' arrow went no further");

  // A viewer that connects later has the pointer as it is, before its next change.
  const two = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-two-0002&stream=selkies`);
  await until("the second viewer's pointer", async () => said(two).includes("BB_POINTER,640,360"));
  assert.ok(said(two).includes(cursor));
  assert.equal(runs.length, 1, "one helper for the box, whatever its viewers");
  runs[0]!.emit({ type: "leave" });
  await until("the pointer gone, for both", async () => said(one).includes("BB_POINTER,") && said(two).includes("BB_POINTER,"));

  // With no viewer left, the helper ends.
  await one.close();
  await two.close();
  await until("the helper ended", async () => runs[0]!.ended);
});

test("a VNC viewer's pointer stream gets the box's pointer from the same helper as video viewers, and ends at once on a box without one (060)", async (t) => {
  const runs: { emit: (event: BoxPointer) => void; ended: boolean }[] = [];
  const pointer = (onEvent: (event: BoxPointer) => void, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const run = { emit: onEvent, ended: false };
      runs.push(run);
      signal.addEventListener("abort", () => {
        run.ended = true;
        resolve();
      });
    });
  const { harness, app } = await start(undefined, { kinds: [FAKE_SELKIES_KIND], pointer });
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: FAKE_SELKIES_KIND.id });
  await app.boxes.idle();
  const box = await only(app);
  const said = (session: { sent: readonly (string | Uint8Array)[] }) => session.sent.filter((message): message is string => typeof message === "string");
  // A VNC viewer's own stream of the pointer: it alone starts the helper.
  const vnc = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
  await until("the helper running", async () => runs.length === 1);
  runs[0]!.emit({ type: "image", width: 1, height: 1, hotX: 0, hotY: 0, argb: Uint8Array.from([0, 0, 255, 255]) });
  runs[0]!.emit({ type: "position", x: 10, y: 20 });
  await until("the pointer", async () => said(vnc).includes("BB_POINTER,10,20"));
  assert.ok(said(vnc).some((message) => message.startsWith("cursor,")), "its shape too");
  // A video viewer shares the run, and gets the pointer as it is.
  const video = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-video-0001&stream=selkies`);
  await until("the video viewer's pointer", async () => said(video).includes("BB_POINTER,10,20"));
  assert.equal(runs.length, 1, "one helper for the box");
  runs[0]!.emit({ type: "position", x: 11, y: 20 });
  await until("both told", async () => said(vnc).includes("BB_POINTER,11,20") && said(video).includes("BB_POINTER,11,20"));
  // Input on the pointer stream goes nowhere, and it is not a viewer of the desktop: it neither takes nor holds control.
  await vnc.receive("kd,97");
  assert.equal(vnc.closeCalls.length, 0);
  await video.close();
  assert.equal(runs[0]!.ended, false, "the VNC viewer still listens");
  await vnc.close();
  await until("the helper ended", async () => runs[0]!.ended);

  // A box whose image has no helper: the stream ends at once, saying why, and the VNC picture is as before.
  const withoutComputerUse: BoxKind = { ...FAKE_SELKIES_KIND, capabilities: { ...FAKE_SELKIES_KIND.capabilities, computerUse: null } };
  const plain = await start(undefined, { kinds: [withoutComputerUse] });
  t.after(() => plain.harness.lifecycle.dispose());
  await plain.harness.behavior.callRpc("acquire", { threadId: THREAD, kind: withoutComputerUse.id });
  await plain.app.boxes.idle();
  const older = await only(plain.app);
  const none = await plain.harness.behavior.experimental_openWebSocket(`/desktop?box=${older.id}&viewer=viewer-vnc-00002&stream=pointer`);
  await until("the stream ended", async () => none.closeCalls.length > 0);
  assert.deepEqual(none.closeCalls[0], { code: 1000, reason: POINTER_NONE });
});

test("a box whose image has no bb-box-cursor, as every Wayland box of a 24.04 image, keeps Selkies' own cursor messages and gets no pointer of BB Box's (#707, 060)", async (t) => {
  const { harness, app, world } = await start(undefined, { kinds: [FAKE_SELKIES_KIND] });
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: FAKE_SELKIES_KIND.id });
  await app.boxes.idle();
  const box = await only(app);
  const selkies = world.backend!.selkies;
  const one = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-one-0001&stream=selkies`);
  await until("Selkies' first message", async () => one.sent.includes("MODE websockets"));
  await selkies.pages[0]!.send('cursor,{"curdata":"QVJST1c=","hotx":0,"hoty":0}');
  await until("Selkies' cursor", async () => one.sent.includes('cursor,{"curdata":"QVJST1c=","hotx":0,"hoty":0}'));
  await selkies.frame(1, true);
  await until("a frame", async () => one.sent.some((message) => typeof message !== "string"));
  assert.ok(!one.sent.some((message) => typeof message === "string" && message.startsWith("BB_POINTER")), "no pointer of BB Box's");
  await one.close();
});

test("a joining Linux desktop viewer with no saved agent place is explicitly told to clear it on both streams (105)", async (t) => {
  const { harness, box } = await desktopBox({ kind: FAKE_SELKIES_KIND });
  t.after(() => harness.lifecycle.dispose());
  for (const stream of ["pointer", "selkies"]) {
    const viewer = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-joining-0001&stream=${stream}`);
    await until("the joining viewer told to clear", async () => agentSaid(viewer).length > 0);
    assert.deepEqual(agentSaid(viewer), ["BB_AGENT,clear"]);
    await viewer.close();
  }
});

test("on a Linux desktop, whose driver draws no agent cursor, each viewer is told where the agent clicks and scrolls, and a viewer that comes later where it last acted (073)", async (t) => {
  const { harness, box, tool } = await desktopBox({ kind: FAKE_SELKIES_KIND });
  t.after(() => harness.lifecycle.dispose());
  const said = (session: { sent: readonly (string | Uint8Array)[] }) => session.sent.filter((message): message is string => typeof message === "string");
  const agentSaid = (session: { sent: readonly (string | Uint8Array)[] }) => said(session).filter((message) => message.startsWith("BB_AGENT,"));
  const vnc = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
  const video = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-video-0001&stream=selkies`);
  await tool("computer_screenshot", { box: box.name });
  const clicked = text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 400, y: 300 }));
  const [, sx, sy] = /\((\d+), (\d+)\) on the screen/.exec(clicked)!;
  await until("both viewers told of the click", async () => agentSaid(vnc).includes(`BB_AGENT,click,${sx},${sy}`) && agentSaid(video).includes(`BB_AGENT,click,${sx},${sy}`));
  assert.equal(vnc.closeCalls.length, 0, "the pointer stream stays open for the agent's actions, though the image has no bb-box-cursor");
  await tool("computer_act", { box: box.name, action: "scroll", window: "desktop", x: 300, y: 200, direction: "down" });
  await until("the scroll", async () => agentSaid(vnc).some((message) => message.startsWith("BB_AGENT,scroll,")));
  const scrolled = agentSaid(vnc).find((message) => message.startsWith("BB_AGENT,scroll,"))!;
  const later = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00002&stream=pointer`);
  await until("the later viewer told where the agent is", async () => agentSaid(later).length > 0);
  assert.deepEqual(agentSaid(later), [scrolled.replace("BB_AGENT,scroll,", "BB_AGENT,at,"), `${scrolled.replace("BB_AGENT,scroll,", "BB_AGENT,shape,")},arrow`], "where, and its shape, with no ring for an action it did not see");
  await video.close();
  await vnc.close();
  await later.close();

  const kind: BoxKind = { ...FAKE_KINDS[1]!, id: "macos-desktop", label: "macOS desktop", capabilities: { ...FAKE_KINDS[1]!.capabilities, os: "macos" } };
  const mac = await desktopBox({ kind });
  t.after(() => mac.harness.lifecycle.dispose());
  const macViewer = await mac.harness.behavior.experimental_openWebSocket(`/desktop?box=${mac.box.id}&viewer=viewer-vnc-00003&stream=pointer`);
  await until("the stream ended, as Cua draws its own cursor there", async () => macViewer.closeCalls.length > 0);
  assert.deepEqual(macViewer.closeCalls[0], { code: 1000, reason: POINTER_NONE });
  await mac.tool("computer_screenshot", { box: mac.box.name });
  await mac.tool("computer_act", { box: mac.box.name, action: "click", window: "desktop", x: 400, y: 300 });
  assert.deepEqual(agentSaid(macViewer), []);
});

function withXfceScale(t: TestContext, scale: number, slowMs = 0): string {
  const bin = tempDir("xfconf");
  const asked = join(bin, "asked");
  writeFileSync(join(bin, "xfconf-query"), `#!/bin/sh\necho "$*" >> '${asked}'\nsleep ${slowMs / 1000}\ncase "$*" in *WindowScalingFactor*) echo ${scale} ;; *) exit 1 ;; esac\n`);
  chmodSync(join(bin, "xfconf-query"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  return asked;
}

function agentClicks(session: { sent: readonly (string | Uint8Array)[] }): string[] {
  return session.sent.filter((message): message is string => typeof message === "string" && message.startsWith("BB_AGENT,click,"));
}

for (const scale of [1, 2]) {
  test(`on a Linux desktop at scale ${scale}, a click by reference shows no pointer, as BB Box cannot know where it is, and a click by pixels shows one where Cua clicked (102)`, async (t) => {
    withXfceScale(t, scale);
    const { harness, box, file, tool } = await desktopBox();
    t.after(() => harness.lifecycle.dispose());
    editDesktop(file, (desktop) => {
      const tasks = desktop.windows[0]!;
      tasks.olderTasks = scale === 1;
      tasks.halfFrames = scale === 2;
    });
    const vnc = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
    const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
    const clicked = await tool("computer_act", { box: box.name, action: "click", ref: refOf(tree, scale === 1 ? '"Show older tasks"' : '"Delete Task 1"') });
    assert.equal(isError(clicked), false, text(clicked));
    await tool("computer_screenshot", { box: box.name });
    const byPixels = text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 400, y: 300 }));
    const [, sx, sy] = /\((\d+), (\d+)\) on the screen/.exec(byPixels)!;
    await until("the click by pixels told", async () => agentClicks(vnc).length > 0);
    assert.deepEqual(agentClicks(vnc), [`BB_AGENT,click,${sx},${sy}`]);
    await vnc.close();
  });
}

test("a click by reference on a Linux desktop waits for nothing in the box before the tool answers (102)", async (t) => {
  const asked = withXfceScale(t, 2, 5_000);
  const { harness, box, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const began = Date.now();
  const clicked = await tool("computer_act", { box: box.name, action: "click", ref: refOf(tree, '"Delete Task 1"') });
  assert.equal(isError(clicked), false, text(clicked));
  assert.ok(Date.now() - began < 3_000, `it took ${Date.now() - began} ms`);
  assert.equal(existsSync(asked), false, "no setting was read in the box");
});

type Viewer = { sent: readonly (string | Uint8Array)[] };

function agentSaid(session: Viewer): string[] {
  return session.sent.filter((message): message is string => typeof message === "string" && message.startsWith("BB_AGENT,"));
}

function shapesSaid(session: Viewer): string[] {
  return agentSaid(session).filter((message) => message.startsWith("BB_AGENT,shape,"));
}

function clicksSaid(session: Viewer): string[] {
  return agentSaid(session).filter((message) => message.startsWith("BB_AGENT,click,"));
}

const QUIET_MS = 400;

function quiet(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, QUIET_MS));
}

test("on a Linux desktop, the agent's pointer is a hand on a link or button it clicks by pixels, an I-beam on a text field, and the arrow elsewhere, each told by the plugin as it changes (105)", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  editDesktop(file, (desktop) => {
    desktop.windows[0]!.helpLink = true;
  });
  const vnc = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
  await tool("computer_screenshot", { box: box.name });
  const clickAt = async (x: number, y: number, screen: string) => {
    const clicked = text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x, y }));
    assert.match(clicked, new RegExp(`on the desktop, \\(${screen}\\) on the screen`));
  };
  await clickAt(139, 555, "170, 680");
  await until("the hand", async () => shapesSaid(vnc).includes("BB_AGENT,shape,170,680,hand"));
  await until("the arrow once the hand's 0.3 s are over", async () => shapesSaid(vnc).includes("BB_AGENT,shape,170,680,arrow"));
  await clickAt(408, 94, "500, 115");
  await until("the heading's click", async () => clicksSaid(vnc).length === 2);
  await quiet();
  assert.equal(shapesSaid(vnc).length, 2, "a heading gives no shape");
  await clickAt(327, 523, "400, 640");
  await until("the I-beam", async () => shapesSaid(vnc).includes("BB_AGENT,shape,400,640,ibeam"));
  assert.deepEqual(clicksSaid(vnc), ["BB_AGENT,click,170,680", "BB_AGENT,click,500,115", "BB_AGENT,click,400,640"], "a click's message carries no shape");
  assert.deepEqual(shapesSaid(vnc), ["BB_AGENT,shape,170,680,hand", "BB_AGENT,shape,170,680,arrow", "BB_AGENT,shape,400,640,ibeam"]);
  await vnc.close();
});

test("a click by a window's pixels takes its shape from the window's tree when the click itself read it (105)", async (t) => {
  const { harness, app, box, tool } = await desktopBox({ computer: { idleMs: 100 } });
  t.after(() => harness.lifecycle.dispose());
  const vnc = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
  await tool("computer_screenshot", { box: box.name, window: 100 });
  await until("the idle session to close", async () => !app.computer.connected(box.id));
  await tool("computer_act", { box: box.name, action: "click", window: 100, x: 750, y: 540 });
  await until("the hand", async () => shapesSaid(vnc).length > 0);
  assert.equal(shapesSaid(vnc)[0], "BB_AGENT,shape,850,640,hand");
  await vnc.close();
});

test("a click by a window's pixels takes no shape from a tree read before the action, which may be out of date (105)", async (t) => {
  const { harness, app, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  editDesktop(file, (desktop) => {
    desktop.windows[0]!.helpLink = true;
  });
  const vnc = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
  await tool("computer_screenshot", { box: box.name, window: 100 });
  editDesktop(file, (desktop) => {
    desktop.windows[0]!.helpLink = false;
  });
  app.recordings.begin(box.id, 0, "linux");
  await tool("computer_act", { box: box.name, action: "click", window: 100, x: 70, y: 580 });
  await until("the click told", async () => clicksSaid(vnc).length === 1);
  await quiet();
  assert.deepEqual(agentSaid(vnc), ["BB_AGENT,clear", "BB_AGENT,click,170,680"], "the link was in the tree read with the image, but has gone since");
  const clicks = app.recordings.end(box.id)!.filter((event) => event.type === "click");
  assert.deepEqual(
    clicks.map((event) => event.type === "click" && event.role),
    [null],
  );
  await vnc.close();
});

test("a viewer that connects is told where the agent is and the shape showing now, once, and the same as a viewer watching all along (105)", async (t) => {
  const { harness, app, box, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const running = (await only(app))!;
  const viewer = async (number: number) => {
    const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-0000${number}&stream=pointer`);
    await until(`viewer ${number} told`, async () => agentSaid(session).length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const told = agentSaid(session);
    await session.close();
    return told;
  };
  await tool("computer_screenshot", { box: box.name });
  await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 327, y: 523 });
  const watching = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00009&stream=pointer`);
  assert.deepEqual(await viewer(1), ["BB_AGENT,at,400,640", "BB_AGENT,shape,400,640,ibeam"], "the I-beam held after a click on a text field, until the pointer moves");

  await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 408, y: 94 });
  app.desktops.agentTyping(running, { characters: 8, secret: false, role: "text" }, Date.now());
  assert.deepEqual(await viewer(2), ["BB_AGENT,at,500,115", "BB_AGENT,shape,500,115,ibeam"], "the I-beam while the agent types");

  app.desktops.agentTyping(running, null, Date.now());
  await until("the arrow a second after the typing", async () => shapesSaid(watching).at(-1) === "BB_AGENT,shape,500,115,arrow");
  assert.deepEqual(await viewer(3), ["BB_AGENT,at,500,115", "BB_AGENT,shape,500,115,arrow"]);
  await watching.close();
});

function holdJoinLookups(app: { boxes: { find: (id: string) => Promise<unknown> } }) {
  const boxes = app.boxes;
  const find = boxes.find.bind(boxes);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  boxes.find = (id: string) => {
    if (!new Error().stack?.includes("listenAgent")) return find(id);
    held++;
    return gate.then(() => find(id));
  };
  return { held: () => held, release, restore: () => (boxes.find = find) };
}

for (const [what, second, place] of [
  ["leaves the shape as it was", { x: 10, y: 20, role: "text" }, "10,20"],
  ["changes the shape", { x: 30, y: 40, role: "heading" }, "30,40"],
] as const) {
  test(`a viewer whose first lookup is still running when the agent clicks, in a way that ${what}, ends with the place and the shape showing now (105)`, async (t) => {
    const { harness, app, box } = await desktopBox();
    t.after(() => harness.lifecycle.dispose());
    const running = (await only(app))!;
    const click = (at: { x: number; y: number; role: string }) =>
      app.desktops.agentActed(running, { type: "click", button: "left", count: 1, point: { x: at.x, y: at.y }, area: null, role: at.role, window: null }, Date.now());
    const watching = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
    click({ x: 10, y: 20, role: "text" });
    await until("the watching viewer told", async () => shapesSaid(watching).includes("BB_AGENT,shape,10,20,ibeam"));
    const lookups = holdJoinLookups(app as never);
    t.after(lookups.restore);
    const joining = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00002&stream=pointer`);
    await until("the joining viewer's lookup held", async () => lookups.held() > 0);
    click(second);
    await until("the click told to the joining viewer", async () => clicksSaid(joining).length === 1);
    lookups.release();
    const expected = second.role === "text" ? "ibeam" : "arrow";
    await until("the joining viewer told the shape now", async () => shapesSaid(joining).at(-1) === `BB_AGENT,shape,${place},${expected}`);
    assert.equal(agentSaid(joining).filter((message) => message.startsWith("BB_AGENT,at,")).at(-1), `BB_AGENT,at,${place}`);
    assert.equal(shapesSaid(watching).at(-1), shapesSaid(joining).at(-1), "the same as the viewer watching all along");
    await joining.close();
    await watching.close();
  });
}

test("a person who takes control ends the agent's shape: watching viewers clear the pointer, and a viewer after they hand back is told nothing from before (105)", async (t) => {
  const { harness, box, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  await tool("computer_screenshot", { box: box.name });
  await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 327, y: 523 });
  const watching = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
  await until("the watching viewer told", async () => agentSaid(watching).length >= 2);
  assert.deepEqual(agentSaid(watching), ["BB_AGENT,at,400,640", "BB_AGENT,shape,400,640,ibeam"]);
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  assert.equal(((await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: string | null }).error, null);
  await until("the pointer cleared", async () => agentSaid(watching).at(-1) === "BB_AGENT,clear");
  await harness.behavior.callRpc("handBack", { threadId: THREAD, box: box.id });
  const later = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00002&stream=pointer`);
  await quiet();
  assert.deepEqual(agentSaid(later), ["BB_AGENT,clear"], "the joining viewer explicitly clears any old place and shape");
  assert.equal(agentSaid(watching).length, 4, "nothing more after the take-over");
  await later.close();
  await watching.close();
  await session.close();
});

test("on a Linux desktop, the agent's pointer is an I-beam while it types into a known text field, at its last place, and nowhere when it has none (105)", async (t) => {
  const { harness, box, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const vnc = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
  const field = refOf(text(await tool("computer_observe", { box: box.name, window: 100 })), '"New task"');
  await tool("computer_type", { box: box.name, ref: field, text: "Buy milk" });
  await quiet();
  assert.deepEqual(agentSaid(vnc), ["BB_AGENT,clear"], "typing by reference with no place known shows no pointer");

  await tool("computer_screenshot", { box: box.name });
  await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 408, y: 94 });
  await until("the click told", async () => clicksSaid(vnc).length === 1);
  await tool("computer_type", { box: box.name, ref: field, text: " and eggs" });
  await until("the I-beam", async () => shapesSaid(vnc).length === 1);
  await until("the arrow after it", async () => shapesSaid(vnc).length === 2);
  await tool("computer_act", { box: box.name, action: "set_value", ref: field, value: "Buy bread" });
  await until("the I-beam and the arrow again", async () => shapesSaid(vnc).length === 4);
  assert.deepEqual(shapesSaid(vnc), ["BB_AGENT,shape,500,115,ibeam", "BB_AGENT,shape,500,115,arrow", "BB_AGENT,shape,500,115,ibeam", "BB_AGENT,shape,500,115,arrow"]);

  await tool("computer_type", { box: box.name, window: 100, text: "x" });
  await tool("computer_type", { box: box.name, ref: field, keys: "ctrl+a" });
  await quiet();
  assert.equal(shapesSaid(vnc).length, 4, "typing into a window's focused element, whose role is not known, or pressing keys, keeps the arrow");
  await vnc.close();
});

test("a click by pixels on a window too large to read quickly keeps the arrow, and reads nothing more for it (105)", async (t) => {
  const { harness, box, file, tool } = await desktopBox({ computer: { smallTree: 5 } });
  t.after(() => harness.lifecycle.dispose());
  const vnc = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
  await tool("computer_observe", { box: box.name, window: 100 });
  await tool("computer_screenshot", { box: box.name });
  const reads = () => readDesktop(file).calls.filter((call) => call.tool === "get_window_state").length;
  const before = reads();
  const clicked = text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 690, y: 131 }));
  assert.match(clicked, /^Clicked \(690, 131\) on the desktop, \(845, 160\) on the screen\./);
  assert.match(clicked, /too large to read quickly/);
  await until("the click told", async () => clicksSaid(vnc).length === 1);
  await quiet();
  assert.deepEqual(agentSaid(vnc), ["BB_AGENT,clear", "BB_AGENT,click,845,160"], "the Delete Task 1 button is under the point, but its tree was not read");
  const budgets = readDesktop(file).calls.filter((call) => call.tool === "get_window_state").slice(before).map((call) => call.args.max_elements);
  assert.ok(budgets.length && budgets.every((budget) => budget === 1), `reads: ${budgets.join()}`);
  await vnc.close();
});

test("an action that began before its box stopped shows no pointer once the box runs again (102)", async (t) => {
  const { harness, app, box } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const click = { type: "click", button: "left", count: 1, point: { x: 845, y: 160 }, area: null, role: null, window: null } as const;
  const began = Date.now();
  assert.equal(((await harness.behavior.callRpc("stop", { threadId: THREAD, box: box.name })) as { box: { state: string } }).box.state, "stopped");
  assert.equal(((await harness.behavior.callRpc("start", { threadId: THREAD, box: box.id })) as { box: { state: string } }).box.state, "ready");
  const running = (await only(app))!;
  const vnc = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
  app.desktops.agentActed(running, click, began);
  const later = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00002&stream=pointer`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual([...agentClicks(vnc), ...agentSaid(later)], ["BB_AGENT,clear"], "the old action is not shown, nor kept for a later viewer");
  app.desktops.agentActed(running, click, Date.now());
  await until("an action since the start shown", async () => agentClicks(vnc).length === 1);
  await vnc.close();
  await later.close();
});

test("where the agent last acted is forgotten as its box stops or is released, so no viewer is shown an old place (102)", async (t) => {
  const { harness, box, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const agentSaid = (session: { sent: readonly (string | Uint8Array)[] }) => session.sent.filter((message): message is string => typeof message === "string" && message.startsWith("BB_AGENT,"));
  await tool("computer_screenshot", { box: box.name });
  await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 400, y: 300 });
  const before = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00001&stream=pointer`);
  await until("the last place told", async () => agentSaid(before).length > 0);
  await before.close();

  assert.equal(((await harness.behavior.callRpc("stop", { threadId: THREAD, box: box.name })) as { box: { state: string } }).box.state, "stopped");
  assert.equal(((await harness.behavior.callRpc("start", { threadId: THREAD, box: box.id })) as { box: { state: string } }).box.state, "ready");
  const restarted = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00002&stream=pointer`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(agentSaid(restarted), ["BB_AGENT,clear"], "a desktop that started again has no place of the agent's yet");
  await restarted.close();

  await tool("computer_screenshot", { box: box.name });
  await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 400, y: 300 });
  assert.deepEqual(await harness.behavior.callRpc("release", { threadId: THREAD, box: box.name }), { box: null, error: null });
  const released = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-vnc-00003&stream=pointer`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(agentSaid(released), [], "a released box's last place is not replayed");
  await released.close();
});

test("the backend resizes a desktop whose stream server cannot, one resize at a time and the latest last, and not below the display's smallest size (021)", async (t) => {
  const { harness, app, world } = await start(undefined, { resize: "backend", minSize: { width: 800, height: 600 } });
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux-desktop" });
  await app.boxes.idle();
  const box = await only(app);
  const backend = world.backend!;
  const screen = { id: 7, flags: 0 };
  const update = Uint8Array.of(3, 1, 0, 0, 0, 0, 0, 1, 0, 1);

  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  const [rfb] = backend.rfb.connections;
  await session.receive(setDesktopSize(1600, 900, screen));
  await session.receive(update);
  await until("the update request to reach the box", async () => rfb!.received.byteLength === update.byteLength);
  assert.deepEqual(backend.resizes, [], "a viewer without control resizes nothing");

  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  let open!: () => void;
  backend.resizeGate = new Promise((resolve) => (open = resolve));
  for (const [width, height] of [
    [1400, 900],
    [1500, 900],
    [1600, 1000],
  ] as const) {
    await session.receive(setDesktopSize(width, height, screen));
  }
  await until("the resizes to reach the box", async () => rfb!.received.byteLength === update.byteLength + 3 * 24);
  assert.deepEqual(backend.resizes, [{ width: 1400, height: 900 }], "one resize runs; the rest wait");
  backend.resizeGate = null;
  open();
  await until("the latest resize", async () => backend.resizes.length === 2 && backend.displayResizing === 0);
  assert.deepEqual(backend.resizes.at(-1), { width: 1600, height: 1000 }, "the latest waiting request replaced the one before");
  assert.equal(backend.mostDisplayResizing, 1);
  assert.deepEqual([backend.rfb.width, backend.rfb.height], [1600, 1000]);

  await session.receive(setDesktopSize(518, 722, screen));
  await until("the smallest size", async () => backend.resizes.length === 3 && backend.displayResizing === 0);
  assert.deepEqual(backend.resizes.at(-1), { width: 800, height: 722 }, "a narrow pane gets the smallest width");
  assert.deepEqual([backend.rfb.width, backend.rfb.height], [800, 722]);

  await harness.behavior.callRpc("handBack", { threadId: THREAD, box: box.name });
  assert.deepEqual(backend.resizes.at(-1), { width: 1280, height: 800 }, "hand-back gives the agent its size back");
  assert.deepEqual([backend.rfb.width, backend.rfb.height], [1280, 800]);
  await session.close();
});

test("the box ending the connection of the viewer with control keeps control while the viewer connects again, and the log says why (020)", async (t) => {
  const { harness, app, world } = await start(undefined, { controlReconnectMs: 200 });
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux-desktop" });
  await app.boxes.idle();
  const box = await only(app);
  const open = async (viewer: string) => {
    const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
    await session.receive(new TextEncoder().encode("RFB 003.008\n"));
    await session.receive(Uint8Array.of(1));
    await session.receive(Uint8Array.of(1));
    return session;
  };
  const connections = world.backend!.rfb.connections;
  await open("viewer-one-0001");
  await until("the holder's connection to the box", async () => connections.length === 1);
  await open("viewer-two-0002");
  await until("the watcher's connection to the box", async () => connections.length === 2);
  const [holding, watching] = connections;
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer: "viewer-one-0001" });
  const warnings = () => harness.inspection.logEntries.filter((entry) => entry.level === "warn").map((entry) => entry.message);
  const owner = async () => ((await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { box: { control: { owner: string } } }).box.control.owner;
  await holding!.end();
  await until("the relay to see the end", async () => warnings().length === 1);
  await open("viewer-one-0001");
  await until("the viewer's new connection to the box", async () => connections.length === 3);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await owner(), "human", "the viewer connected again in time");

  await watching!.end();
  const ended = Date.now();
  await connections[2]!.end();
  await until("control to go back", async () => (await owner()) === "agent");
  assert.ok(Date.now() - ended < 3_000, "after the time the plugin was given, not the 5 s default");
  const line = `Box ${box.name}'s desktop ended the connection of the viewer with control. It closed the connection. Control goes back to the agent unless the viewer connects again within 0.2 s.`;
  await until("the log lines", async () => warnings().length === 2);
  assert.deepEqual(warnings(), [line, line], "a watching viewer's end says nothing");
});

test("a reload keeps a person's control and the desktop's size for their viewer, and gives both back if it does not connect again in time (045)", async (t) => {
  const { bb, harness, app, world, setupOptions } = await start(undefined, { controlStaleMs: 500, controlReconnectMs: 60_000 });
  let host = harness;
  let api = bb;
  const hosts = [host];
  t.after(() => host.lifecycle.dispose());
  await host.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux-desktop" });
  await app.boxes.idle();
  const box = await only(app);
  // Enrolment ends before the reload, which would stop it.
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  const viewer = "viewer-one-0001";
  const open = async () => {
    const session = await host.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
    await session.receive(new TextEncoder().encode("RFB 003.008\n"));
    await session.receive(Uint8Array.of(1));
    await session.receive(Uint8Array.of(1));
    return session;
  };
  const session = await open();
  await host.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  await session.receive(setDesktopSize(1600, 1000, { id: 7, flags: 0 }));
  const before = world.backend!.rfb;
  await until("the viewer's size", async () => before.width === 1600);
  const control = async () => ((await host.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { box: { control: unknown } }).box.control;
  // As BB does: the next instance starts, then the last one stops.
  const reload = async () => {
    const next = await host.lifecycle.reload(async (bb) => {
      await setup(bb, setupOptions);
    });
    host = next.harness;
    api = next.bb;
    hosts.push(host);
    // The new instance's fake desktop is the box's, as the person left it.
    Object.assign(world.backend!.rfb, { width: 1600, height: 1000 });
  };

  await reload();
  assert.deepEqual([before.width, before.height], [1600, 1000], "the desktop keeps the person's size through the restart");
  await until("the viewer's control to be back", async () => JSON.stringify(await control()) === JSON.stringify({ owner: "human", holder: viewer }));
  await open();
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.deepEqual(await control(), { owner: "human", holder: viewer }, "the viewer connected again in time");

  // Its tab closed while BB Box restarted.
  await reload();
  await until("control to go back", async () => ((await control()) as { owner: string }).owner === "agent");
  assert.deepEqual([world.backend!.rfb.width, world.backend!.rfb.height], [1280, 800], "the agent's size");
  const logged = (level: string) => hosts.flatMap((each) => each.inspection.logEntries.filter((entry) => entry.level === level).map((entry) => entry.message));
  assert.deepEqual(logged("error"), []);
  const stopping = `BB Box is stopping, as for an update or a reload. The viewer with control of box ${box.name}'s desktop keeps it if it connects again within 0.5 s.`;
  assert.deepEqual(logged("warn"), [stopping, stopping], "the log says why the viewer's connection dropped, and how long it has");
  const started = `The viewer with control of box ${box.name}'s desktop as BB Box restarted keeps it if it connects again within 0.5 s.`;
  assert.deepEqual(
    logged("info").filter((message) => message.includes("as BB Box restarted")),
    [started, started],
  );

  // What storage holds for a box that went, or that this version cannot read, gives nobody control.
  await api.storage.kv.set("desktop-control", [
    { boxId: "bx-gone", holder: viewer, size: null, resized: null },
    { boxId: box.id, holder: "x", size: null, resized: null },
    { boxId: box.id, holder: viewer, size: "big", resized: null },
  ]);
  await reload();
  await until("storage to be cleared", async () => (await api.storage.kv.get("desktop-control")) === undefined);
  assert.deepEqual(await control(), { owner: "agent", holder: null });
  assert.deepEqual(logged("error"), []);
  assert.equal(logged("info").filter((message) => message.includes("as BB Box restarted")).length, 2);

  // Nor for a box that stopped while BB Box was away.
  assert.match(text(await host.behavior.callAgentTool("box_stop", { box: box.name }, { threadId: THREAD, projectId: PROJECT })), /is stopped/);
  await api.storage.kv.set("desktop-control", [{ boxId: box.id, holder: viewer, size: null, resized: null }]);
  await reload();
  await until("storage to be cleared again", async () => (await api.storage.kv.get("desktop-control")) === undefined);
  assert.deepEqual(logged("error"), []);
  assert.equal(logged("info").filter((message) => message.includes("as BB Box restarted")).length, 2);
});

test("a take in the last instance after the next one started holds when the viewer connects to the next one (#318)", async (t) => {
  const { harness, app, setupOptions } = await start();
  let host = harness;
  t.after(() => host.lifecycle.dispose());
  await host.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux-desktop" });
  await app.boxes.idle();
  const box = await only(app);
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  const viewer = "viewer-one-0001";
  const open = async () => {
    const session = await host.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
    await session.receive(new TextEncoder().encode("RFB 003.008\n"));
    await session.receive(Uint8Array.of(1));
    await session.receive(Uint8Array.of(1));
    return session;
  };
  await open();
  const control = async () => ((await host.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { box: { control: unknown } }).box.control;

  // The next instance starts and finds nobody's control kept. Then the
  // person takes control in the last one, which then stops.
  const last = host;
  const next = await host.lifecycle.reload(async (bb) => {
    await setup(bb, setupOptions);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await last.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  });
  host = next.harness;
  assert.deepEqual(await control(), { owner: "agent", holder: null }, "until a viewer connects");
  await open();
  await until("the viewer's control", async () => JSON.stringify(await control()) === JSON.stringify({ owner: "human", holder: viewer }));
  assert.deepEqual(
    [last, host].flatMap((each) => each.inspection.logEntries.filter((entry) => entry.level === "error").map((entry) => entry.message)),
    [],
  );
});

test("a box without a desktop has no desktop to control", async (t) => {
  const { harness, app } = await start();
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux" });
  await app.boxes.idle();
  const box = await only(app);
  const result = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer: "viewer-one-0001" })) as { error: string };
  assert.equal(result.error, `Box ${box.name} has no desktop.`);
  assert.deepEqual(
    ((await harness.behavior.callRpc("allBoxes", null)) as { threadId: string; box: { id: string } }[]).map((entry) => [entry.threadId, entry.box.id]),
    [[THREAD, box.id]],
    "the Boxes page lists a server box too, not only desktops",
  );
});

test("box_list and bb box kinds show a backend's largest box where it is smaller than a kind's sizes, and say nothing where it holds them all (#1572)", async (t) => {
  const { harness, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.backend!.largestBoxSaid = { cores: 8, memoryMiB: 13 * 1024, diskGiB: null };
  assert.match(text(await tool("box_list", {})), /- linux: .* Sizes: small .*; custom up to 16 cores, 32 GiB memory, 256 GiB disk, and on Fake host up to 8 cores, 13 GiB memory\./);
  assert.match((await harness.behavior.runCli(["kinds"])).stdout ?? "", /\n {2}largest: 16 cores, 32 GiB memory, 256 GiB disk\n {2}largest on Fake host: 8 cores, 13 GiB memory\n/);
  world.backend!.largestBoxSaid = { cores: 64, memoryMiB: 256 * 1024, diskGiB: null };
  assert.doesNotMatch(text(await tool("box_list", {})), /and on Fake host up to/);
  assert.doesNotMatch((await harness.behavior.runCli(["kinds"])).stdout ?? "", /largest on Fake host/);
});

test("bb box list --all names each box's holder: a thread, your machines or spare (#1528)", async (t) => {
  const { harness, app } = await start();
  t.after(() => harness.lifecycle.dispose());
  for (const _ of [1, 2]) assert.equal((await harness.behavior.runCli(["acquire", "linux", "--thread", THREAD])).exitCode, 0);
  const [kept, mine] = await app.boxes.list(THREAD);
  await until("the box to join", async () => (await app.boxes.find(mine!.id))?.enrol.state === "enrolled");
  const moved = await harness.behavior.runCli(["transfer", mine!.name, "--thread", THREAD, "--to", "machines"]);
  assert.equal(moved.exitCode, 0, moved.stderr);
  const { kinds: _, ...rest } = app.configuration.exported();
  assert.ok(((await harness.behavior.callRpc("config.apply", { draft: { ...rest, kinds: { linux: { spares: 1 } } }, revision: rest.revision })) as { ok: boolean }).ok);
  const spare = await until("a spare", async () => (await app.boxes.list(SPARES)).find((box) => box.enrol.state === "enrolled"));

  const lines = ((await harness.behavior.runCli(["list", "--all"])).stdout ?? "").split("\n");
  const holderOf = (name: string) => lines.find((line) => line.startsWith(`- ${name}: `))?.match(/ \[([^\]]+)\]$/)?.[1];
  assert.deepEqual([holderOf(kept!.name), holderOf(mine!.name), holderOf(spare.name)], [`thread ${THREAD}`, "your machines", "spare"]);
  const allJson = JSON.parse((await harness.behavior.runCli(["list", "--all", "--json"])).stdout ?? "") as { name: string; thread: string }[];
  assert.deepEqual(
    new Map(allJson.map((view) => [view.name, view.thread])),
    new Map([
      [kept!.name, THREAD],
      [mine!.name, OPERATOR],
      [spare.name, SPARES],
    ]),
    "the JSON names each holder by its ID, as before",
  );
});

test("bb box lists kinds and boxes, and acquires and releases for the thread it runs in", async (t) => {
  const { harness, app } = await start();
  t.after(() => harness.lifecycle.dispose());

  const kinds = await harness.behavior.runCli(["kinds"]);
  assert.match(
    kinds.stdout ?? "",
    /^linux: Linux, on Fake host\. .* Root: no, the box user cannot use sudo\. Docker: no\.\n  small \(default\): 2 cores, 4 GiB memory\n  medium: 4 cores, 8 GiB memory\n  large: 8 cores, 16 GiB memory\n  largest: 16 cores, 32 GiB memory, 256 GiB disk\n/,
  );
  const acquired = await harness.behavior.runCli(["acquire", "linux", "--thread", THREAD, "--size", "medium", "--disk-gib", "20"]);
  assert.equal(acquired.exitCode, 0, acquired.stderr);
  const box = await only(app);
  assert.match(acquired.stdout ?? "", new RegExp(`Box ${box.name}`));
  assert.deepEqual(box.size, { cores: 4, memoryMiB: 8192, diskGiB: 20, gpu: "none" });
  const tooBig = await harness.behavior.runCli(["acquire", "linux", "--thread", THREAD, "--memory-gib", "64"]);
  assert.equal(tooBig.exitCode, 1);
  assert.match(tooBig.stderr ?? "", /at most 16 cores, 32 GiB memory, 256 GiB disk, not 2 cores, 64 GiB memory.*\(invalid_size\)/s);
  const all = await harness.behavior.runCli(["list", "--all"]);
  assert.match(all.stdout ?? "", new RegExp(`- ${box.name}: .*\\[thread ${THREAD}\\]`));
  const json = JSON.parse((await harness.behavior.runCli(["list", "--thread", THREAD, "--json"])).stdout ?? "") as { name: string }[];
  assert.deepEqual(json.map((view) => view.name), [box.name]);
  const allJson = JSON.parse((await harness.behavior.runCli(["list", "--all", "--json"])).stdout ?? "") as { name: string; thread: string }[];
  assert.deepEqual(
    allJson.map((view) => [view.name, view.thread]),
    [[box.name, THREAD]],
    "each box names its thread, as the text does",
  );
  const noThread = await harness.behavior.runCli(["list"]);
  assert.notEqual(noThread.exitCode, 0);
  const missing = await harness.behavior.runCli(["release", "nope", "--thread", THREAD]);
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr ?? "", /no box "nope".*\(not_found\)/);
  assert.match((await harness.behavior.runCli(["release", box.name, "--thread", THREAD])).stdout ?? "", /Released box/);
});

test("bb box snapshot take and box_snapshot hold the memory unasked where every snapshot holds it, as on a Tart macOS box, and refuse no memory there in words", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const provider = new FakeSnapshots();
  provider.beside = true;
  provider.memoryOnly = true;
  provider.keepWay = "as-is";
  provider.attach(world.backend!, Date.now);
  assert.equal((await harness.behavior.runCli(["acquire", "linux", "--thread", THREAD])).exitCode, 0);
  const box = await only(app);

  const taken = await harness.behavior.runCli(["snapshot", "take", box.name, "--thread", THREAD, "--name", "by command"]);
  assert.equal(taken.exitCode, 0, taken.stderr);
  assert.match(taken.stdout ?? "", /it holds its disk and memory\./);
  assert.match(text(await tool("box_snapshot", { box: box.name, name: "by agent" })), /^Took snapshot "by agent" .*it holds its disk and memory\./);
  assert.deepEqual(app.snapshotStore.records({ box: box.id }).map((record) => record.holds), ["disk-and-memory", "disk-and-memory"]);

  const refusal = /Every snapshot Fake host takes of a linux box holds its memory too, so a snapshot of box \S+ cannot leave it out\. Take it with its memory\./;
  const unwanted = await harness.behavior.runCli(["snapshot", "take", box.name, "--thread", THREAD, "--no-memory"]);
  assert.notEqual(unwanted.exitCode, 0);
  assert.match(unwanted.stderr ?? "", refusal);
  const both = await harness.behavior.runCli(["snapshot", "take", box.name, "--thread", THREAD, "--memory", "--no-memory"]);
  assert.notEqual(both.exitCode, 0);
  assert.match(both.stderr ?? "", /Give --memory or --no-memory, not both\./);
  const refusedTool = await tool("box_snapshot", { box: box.name, memory: false });
  assert.equal(typeof refusedTool === "string" ? false : refusedTool.isError, true);
  assert.match(text(refusedTool), refusal);
  assert.equal(app.snapshotStore.records({ box: box.id }).length, 2);
});

test("bb box snapshot take --check and box_snapshot with check say how long a take would pause the box, taking nothing; the take then says how long it paused it", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const provider = new FakeSnapshots();
  provider.pause = { pauses: true, aboutMs: 5_200, basis: { bytes: 1.1e9, of: "disk" } };
  provider.pausedMs = 4_100;
  provider.attach(world.backend!, Date.now);
  assert.equal((await harness.behavior.runCli(["acquire", "linux", "--thread", THREAD])).exitCode, 0);
  const box = await only(app);

  const checked = await harness.behavior.runCli(["snapshot", "take", box.name, "--thread", THREAD, "--check"]);
  const checkedByTool = text(await tool("box_snapshot", { box: box.name, check: true, memory: true }));
  const checkedJson = JSON.parse((await harness.behavior.runCli(["snapshot", "take", box.name, "--thread", THREAD, "--check", "--json"])).stdout ?? "{}") as { pause: unknown };

  assert.equal(checked.exitCode, 0, checked.stderr);
  assert.equal(
    checked.stdout,
    `A snapshot of box ${box.name} now would hold its disk, on fake's fast, and take about 1 s.\nPauses ${box.name} for about 5 s while it copies 1.1 GB.\nNothing was taken. Run it again without --check to take it.\n`,
  );
  assert.match(checkedByTool, new RegExp(`^A snapshot of box ${box.name} now would hold its disk and memory, on fake's fast, and take about 5 s\\.\\nPauses ${box.name} for about 4 s while it saves 4\\.3 GB of memory\\.\\nIt adds up to 9\\.1 GB\\.\\n\\nNext: Nothing was taken\\.`));
  assert.deepEqual(checkedJson.pause, provider.pause);
  assert.equal(app.snapshotStore.records({ box: box.id }).length, 0, "a check takes nothing");

  const taken = await harness.behavior.runCli(["snapshot", "take", box.name, "--thread", THREAD]);
  const takenByTool = text(await tool("box_snapshot", { box: box.name, name: "by agent" }));

  assert.match(taken.stdout ?? "", new RegExp(`\\nIt paused ${box.name} for 4\\.1 s\\.\\n`));
  assert.match(takenByTool, new RegExp(`\\nIt paused ${box.name} for 4\\.1 s\\.\\n`));
});

test("bb box snapshot takes, lists and deletes a thread's box's snapshots; box_status and box_list say what it holds and offers; the doctor checks snapshots.db (070)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const provider = new FakeSnapshots();
  provider.attach(world.backend!, Date.now);
  assert.equal((await harness.behavior.runCli(["acquire", "linux", "--thread", THREAD])).exitCode, 0);
  const box = await only(app);
  assert.match(text(await tool("box_list", {})), /- linux: .* Snapshots: its disk, or its disk and memory, while it runs\. On:/);
  assert.match(text(await tool("box_status", { box: box.name })), /\nSnapshots: none\. Fake host takes them of its disk, or its disk and memory, while it runs\.\n/);

  const taken = await harness.behavior.runCli(["snapshot", "take", box.name, "--thread", THREAD, "--name", "before the migration", "--note", "schema v41"]);
  assert.equal(taken.exitCode, 0, taken.stderr);
  const [record] = app.snapshotStore.records();
  assert.equal(
    taken.stdout,
    `Took snapshot "before the migration" (${record!.id}) of box ${box.name} in ${(record!.tookMs! / 1000).toFixed(1)} s: it holds its disk.\nSize: size unknown. Price: no charge.\nBox ${box.name} holds 1 of 5 snapshots.\n`,
  );
  assert.deepEqual(record!.by, { is: "command" });
  assert.match(text(await tool("box_status", { box: box.name })), new RegExp(`\\nSnapshots: 1 of 5: "before the migration" \\(${record!.id}, \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC, disk, ready\\)\\.\\n`));
  assert.match(text(await tool("box_status", { box: box.name }, "thr_stranger")), /no box/, "another thread sees nothing of it");
  assert.match((await harness.behavior.runCli(["status", box.name, "--thread", THREAD])).stdout ?? "", new RegExp(`\\nSnapshots: 1 of 5: "before the migration" \\(${record!.id}, `));

  const listed = await harness.behavior.runCli(["snapshot", "list", "--thread", THREAD]);
  assert.equal(listed.exitCode, 0, listed.stderr);
  assert.match(listed.stdout ?? "", new RegExp(`^${box.name} \\(${box.id}\\) · Fake host · thread ${THREAD}\\n  "before the migration" \\(${record!.id}\\) · ready · taken .* · by a bb box command · disk · size unknown · not fork-safe: ${box.name} had no working identity reset when it was taken · GPU: none; NVIDIA userspace: unknown\\n  1 of 5 for this box\\.\\n$`));
  const json = JSON.parse((await harness.behavior.runCli(["snapshot", "list", box.name, "--thread", THREAD, "--json"])).stdout ?? "[]") as { id: string; note: string }[];
  assert.deepEqual(json.map((each) => [each.id, each.note]), [[record!.id, "schema v41"]]);
  assert.equal((await harness.behavior.runCli(["snapshot", "list", "--all", "--kept"])).stdout, "There are no kept snapshots.\n");

  const missing = await harness.behavior.runCli(["snapshot", "delete", box.name, "nope", "--thread", THREAD]);
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr ?? "", /no snapshot "nope".*\(not_found\)/s);
  const deleted = await harness.behavior.runCli(["snapshot", "delete", box.name, "before the migration", "--thread", THREAD]);
  assert.equal(deleted.stdout, `Deleted snapshot "before the migration" (${record!.id}) of box ${box.name}: it freed what it no longer shared with its box.\n`);
  assert.equal(provider.held.size, 0);
  assert.deepEqual(
    app.boxLog.events(box.id).map((event) => event.kind).filter((kind) => kind.startsWith("snapshot")),
    ["snapshot-taken", "snapshot-deleted"],
  );

  const takeOnce = ["snapshot", "take", box.name, "--thread", THREAD, "--name", "once", "--request", "req-once"];
  assert.equal((await harness.behavior.runCli(takeOnce)).exitCode, 0);
  const once = app.snapshotStore.records().find((each) => each.name === "once")!;
  const deleteOnce = ["snapshot", "delete", box.name, once.id, "--thread", THREAD, "--request", "req-gone"];
  assert.equal((await harness.behavior.runCli(deleteOnce)).exitCode, 0);
  assert.equal((await harness.behavior.runCli(deleteOnce)).stdout, `Snapshot ${once.id} of box ${box.name} was deleted already, with that request.\n`);
  assert.equal((await harness.behavior.runCli(takeOnce)).stdout, `Snapshot ${once.id} of box ${box.name} was asked for with that request already, and is no longer in BB Box's records.\n`);

  const doctor = JSON.parse((await harness.behavior.runCli(["doctor", "--json"])).stdout ?? "{}") as { sections: { title: string; report: { checks: { id: string; status: string }[] } }[] };
  assert.deepEqual(doctor.sections.find((section) => section.title === "Snapshots")?.report.checks.map((check) => [check.id, check.status]), [["snapshots", "ok"]]);
  assert.equal((await harness.behavior.runCli(["snapshot", "forget", "fake"])).stdout, "BB Box records no snapshots on backend fake.\n");
  assert.equal((await harness.behavior.runCli(["snapshot", "hold-next"])).exitCode !== 0, true, "the live checks' hold is not there without BB_BOX_LIVE_CHECKS");
});

for (const via of ["bb box acquire", "box_acquire"] as const) {
  test(`${via} says when BB Box restarts before the box is ready, and the next BB Box goes on with it (#533)`, async (t) => {
    const { harness, app, world, tool } = await start();
    let disposing: Promise<void> | null = null;
    t.after(() => disposing ?? harness.lifecycle.dispose());
    let open!: () => void;
    world.backend!.gate = new Promise<void>((resolve) => (open = resolve));
    const acquiring = via === "box_acquire" ? tool("box_acquire", { kind: "linux" }).then(text) : harness.behavior.runCli(["acquire", "linux", "--thread", THREAD]).then((ran) => ran.stdout ?? "");
    const box = await until("the box's guest", async () => (await app.boxes.list(THREAD)).find((box) => box.guest));
    disposing = harness.lifecycle.dispose();
    await until("BB Box to stop", async () => app.boxes.stopping);
    open();
    const said = await acquiring;
    const restarted = `BB Box restarted, as for an update, before box ${box.name} was ready. It goes on starting once BB Box is back, usually within seconds.`;
    if (via === "box_acquire") assert.equal(said, `${restarted}\n\nNext: box_status with box "${box.name}" says when it is ready.`);
    else assert.ok(said.startsWith(`Box ${box.name} (`) && said.endsWith(`\n\n${restarted} Follow it with: bb box status ${box.name} --thread ${THREAD}\n`), said);
  });
}

test("bb box install-id shows the install's ID, and --set takes an old one back once no box holds a guest", async (t) => {
  const { bb, harness, app, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  const id = app.backends.installId;
  assert.match(id, /^[a-z0-9]{10}$/, "a new install makes a random ID");
  assert.equal(await bb.storage.kv.get("install-id"), id, "and keeps it");
  assert.equal((await harness.behavior.runCli(["install-id"])).stdout, `This install's ID is ${id}.\n`);

  const bad = await harness.behavior.runCli(["install-id", "--set", "Not_An_ID"]);
  assert.equal(bad.exitCode, 1);
  assert.match(bad.stderr ?? "", /"Not_An_ID" is not an install ID/);

  await harness.behavior.runCli(["acquire", "linux", "--thread", THREAD]);
  const box = await only(app);
  const refused = await harness.behavior.runCli(["install-id", "--set", "old-install"]);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr ?? "", new RegExp(`Release ${box.name} first\\. Its guest carries this install's ID ${id}`));
  assert.equal(app.backends.installId, id);

  const released = await harness.behavior.runCli(["release", box.name, "--thread", THREAD]);
  assert.equal(released.exitCode, 0, released.stderr);
  const before = world.backend;
  const set = await harness.behavior.runCli(["install-id", "--set", "old-install"]);
  assert.equal(set.exitCode, 0, set.stderr);
  assert.match(set.stdout ?? "", /^This install's ID is now old-install\. The next sweep restores the boxes of the guests that carry it/);
  assert.equal(await bb.storage.kv.get("install-id"), "old-install");
  assert.notEqual(world.backend, before, "the backend is made again with the ID");
  assert.deepEqual(JSON.parse((await harness.behavior.runCli(["install-id", "--json"])).stdout ?? ""), { installId: "old-install" });
});

/** The fake Cua Driver's desktop in a box. */
function desktopFile(world: { root: string; backend: FakeBackend | null }, box: BoxRecord): string {
  return join(world.root, world.backend!.id, box.guest!.ref, "cua-driver.json");
}

function readDesktop(file: string): FakeDesktop {
  return readDesktopFile(file);
}

function editDesktop(file: string, edit: (desktop: FakeDesktop) => void): void {
  const desktop = readDesktop(file);
  edit(desktop);
  writeDesktopFile(file, desktop);
}

function lastCall(file: string, tool: string): FakeDesktop["calls"][number] | undefined {
  return readDesktop(file)
    .calls.filter((call) => call.tool === tool)
    .at(-1);
}

/** The reference on the tree line that contains `line`. */
function refOf(tree: string, line: string): string {
  const found = tree.split("\n").find((candidate) => candidate.includes(line));
  const ref = found && /\[(e\d+)\]/.exec(found)?.[1];
  assert.ok(ref, `a reference for ${line} in:\n${tree}`);
  return ref;
}

function imageOf(result: PluginAgentToolResult): { data: string; mimeType: string } | undefined {
  if (typeof result === "string") return undefined;
  return result.content.find((part): part is { type: "image"; data: string; mimeType: string } => part.type === "image");
}

/** A desktop box whose desktop has one Tasks window, window 100. */
async function desktopBox(options: { computer?: SetupOptions["computer"]; kind?: BoxKind; shell?: string } = {}) {
  const started = await start(undefined, { computer: { pauseWaitMs: 300, desktopWaitMs: 300, ...options.computer }, kinds: options.kind && [options.kind], ...(options.shell ? { shell: options.shell } : {}) });
  await started.harness.behavior.callRpc("acquire", { threadId: THREAD, kind: options.kind?.id ?? "linux-desktop" });
  await started.app.boxes.idle();
  const box = await only(started.app);
  const file = desktopFile(started.world, box);
  writeDesktopFile(file, tasksDesktop());
  return { ...started, box, file };
}

test("High resolution doubles a Linux desktop's pixels with Xfce at 2x, keeps them through a resize in control, and goes back with Xfce's own theme", async (t) => {
  // Xfce's settings, as xfconf-query keeps them, in a file in the box's home; the panel's restarts counted.
  const bin = tempDir("xfce");
  const shims: Record<string, string> = {
    // Setting the scale takes a moment, as in a real box, so the desktop's state can be read mid-switch.
    "xfconf-query": `echo "$*" >> "$HOME/xfconf.log"; case "$*" in *"/general/theme") echo Arc ;; *"WindowScalingFactor -s 2") sleep 0.3 ;; esac`,
    "xfce4-panel": `echo "panel $*" >> "$HOME/panel.log"`,
  };
  for (const [name, script] of Object.entries(shims)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const { harness, box, world, tool } = await desktopBox({ kind: FAKE_SELKIES_KIND });
  t.after(() => harness.lifecycle.dispose());
  const home = /stdout:\n(.*)\n/.exec(text(await tool("box_run", { box: box.name, command: "pwd" })))![1]!;
  const rfb = world.backend!.rfb;
  const sharp = async () => ((await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { sharp: boolean | null }).sharp;
  const set = async (on: boolean) => (await harness.behavior.callRpc("desktop.sharp", { threadId: THREAD, box: box.id, on })) as { error: string | null };
  const switching = async () => ((await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { switching?: boolean }).switching;
  assert.equal(await sharp(), false);
  assert.equal(await switching(), false);
  assert.deepEqual([rfb.width, rfb.height], [1280, 800]);

  // While it switches, the desktop says so, for every viewer to hold its last picture; after, it does not.
  const on = set(true);
  await until("the desktop says it is switching", async () => (await switching()) === true);
  assert.deepEqual(await on, { error: null });
  assert.equal(await switching(), false);
  assert.deepEqual([rfb.width, rfb.height], [2560, 1600], "twice the pixels");
  assert.equal(await sharp(), true);
  const log = () => readFileSync(join(home, "xfconf.log"), "utf8").trim().split("\n");
  assert.deepEqual(log(), ["-c xfwm4 -p /general/theme", "-c xsettings -p /Gdk/WindowScalingFactor -s 2", "-c xfwm4 -p /general/theme -s Default-xhdpi"]);
  assert.deepEqual(await set(true), { error: null }, "on again changes nothing");
  assert.equal(log().length, 3);

  // A resize in control keeps the density: the viewer's CSS pixels, twice over.
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}&stream=selkies`);
  await until("Selkies' first message", async () => session.sent.includes("MODE websockets"));
  await world.backend!.selkies.frame(1, true, 2560, 1600);
  await until("the frame", async () => session.sent.some((message) => typeof message !== "string"));
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  assert.deepEqual([rfb.width, rfb.height], [2560, 1600], "taking control changes nothing");
  await session.receive("r,1000x700");
  await until("the resize at twice the size", async () => rfb.width === 2000 && rfb.height === 1400);
  // A wide tab: twice its size would pass what H.264 level 5.2 takes at 60 frames a second, past which Safari's decoder refuses the video, so the
  // desktop is as large as fits, in proportion (the owner's note of 19 October 2026).
  await session.receive("r,2600x1500");
  await until("the resize within level 5.2 at 60 frames a second", async () => rfb.width === 3904 && rfb.height === 2256);
  await harness.behavior.callRpc("handBack", { threadId: THREAD, box: box.id });
  await until("the size the agent had, at Sharp's density", async () => rfb.width === 2560 && rfb.height === 1600);
  await session.close();

  assert.deepEqual(await set(false), { error: null });
  assert.deepEqual([rfb.width, rfb.height], [1280, 800]);
  assert.equal(await sharp(), false);
  assert.deepEqual(log().slice(3), ["-c xsettings -p /Gdk/WindowScalingFactor -s 1", "-c xfwm4 -p /general/theme -s Arc"]);
  // No panel runs here, so none is asked to restart, which would show "Failed to restart the panel": one starts each time instead.
  const panel = () => (existsSync(join(home, "panel.log")) ? readFileSync(join(home, "panel.log"), "utf8").trim().split("\n").map((line) => line.trim()) : []);
  await until("a panel each time", async () => panel().length === 2);
  assert.deepEqual(panel(), ["panel", "panel"]);
});

test("High resolution on Windows: twice the pixels, then 200%, and 100% before the size goes back; a scale Windows refuses leaves it off at its size", async (t) => {
  // A Windows box's PowerShell that takes High resolution's scale scripts, noting each, and refuses the rest.
  const dir = tempDir("pwsh");
  const shell = join(dir, "pwsh");
  const scales = join(dir, "scale.log");
  // BB Box's scripts reach PowerShell in base64, a desktop command's within its own, so the shell reads through each.
  writeFileSync(
    shell,
    String.raw`#!/usr/bin/env node
let text = process.argv[3] ?? "";
for (let i = 0; i < 4; i++) text += [...text.matchAll(/FromBase64String\('{1,2}([A-Za-z0-9+\/=]+)'{1,2}\)/g)].map((m) => Buffer.from(m[1], "base64").toString("utf8")).join("\n");
const scale = /\$bbScale::Set\((\d+)\)/.exec(text);
if (scale) {
  require("node:fs").appendFileSync(process.env.BB_TEST_SCALES, scale[1] + "\n");
  process.exit(0);
}
process.exit(1);
`.replace("process.env.BB_TEST_SCALES", JSON.stringify(scales)),
  );
  chmodSync(shell, 0o755);
  const kind: BoxKind = { ...FAKE_WINDOWS_KIND, capabilities: { ...FAKE_WINDOWS_KIND.capabilities, displays: FAKE_SELKIES_KIND.capabilities.displays } };
  const { harness, box, world } = await desktopBox({ kind, shell });
  t.after(() => harness.lifecycle.dispose());
  const rfb = world.backend!.rfb;
  const sharp = async () => ((await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { sharp: boolean | null }).sharp;
  const set = async (on: boolean) => (await harness.behavior.callRpc("desktop.sharp", { threadId: THREAD, box: box.id, on })) as { error: string | null };
  assert.equal(await sharp(), false, "offered on a Windows desktop shown as video");

  assert.deepEqual(await set(true), { error: null });
  assert.deepEqual([rfb.width, rfb.height], [2560, 1600], "twice the pixels");
  assert.equal(await sharp(), true);
  // Windows that started again keeps its size but may be at 100%: a viewer's connection sets 200% again.
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-one-0001&stream=selkies`);
  await until("the scale set again", async () => existsSync(scales) && readFileSync(scales, "utf8").trim().split("\n").length === 2);
  await session.close();
  assert.deepEqual(await set(false), { error: null });
  assert.deepEqual([rfb.width, rfb.height], [1280, 800]);
  assert.equal(await sharp(), false);
  assert.deepEqual(readFileSync(scales, "utf8").trim().split("\n"), ["200", "200", "100"]);

  // A scale Windows refuses: off again, at the size it had.
  writeFileSync(shell, "#!/bin/sh\necho 'Windows is at 125%, not 200%' >&2\nexit 1\n");
  assert.match((await set(true)).error ?? "", /Windows in box \S+ did not change its scale/);
  assert.equal(await sharp(), false);
  assert.deepEqual([rfb.width, rfb.height], [1280, 800]);
});

test("High resolution is as large as every viewer's browser decodes: smaller while one that decodes only level 5.2 watches, larger again when it goes (#864)", async (t) => {
  const bin = tempDir("xfce");
  for (const [name, script] of Object.entries({ "xfconf-query": `case "$*" in *"/general/theme") echo Arc ;; esac`, "xfce4-panel": ":" })) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const { harness, box, world } = await desktopBox({ kind: FAKE_SELKIES_KIND });
  t.after(() => harness.lifecycle.dispose());
  const rfb = world.backend!.rfb;
  const selkies = world.backend!.selkies;
  assert.deepEqual(await harness.behavior.callRpc("desktop.sharp", { threadId: THREAD, box: box.id, on: true }), { error: null });
  // A viewer whose browser decodes level 6.1, as Chrome's does, takes control and widens its tab: the desktop is twice its size.
  const viewer = "viewer-one-0001";
  const one = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}&stream=selkies`);
  await until("Selkies' first message", async () => one.sent.includes("MODE websockets"));
  await one.receive("BB_DECODES,139264");
  await selkies.frame(1, true, 2560, 1600);
  await until("the frame", async () => one.sent.some((message) => typeof message !== "string"));
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  await one.receive("r,2600x1500");
  await until("twice the tab's size, past level 5.2", async () => rfb.width === 5200 && rfb.height === 3000);
  // A viewer whose browser decodes no more than level 5.2, as Safari's, watches: the desktop is as large as it decodes.
  const two = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-two-0002&stream=selkies`);
  await until("the second viewer", async () => two.sent.includes("MODE websockets"));
  await two.receive("BB_DECODES,34560");
  await until("within level 5.2", async () => rfb.width === 3904 && rfb.height === 2256);
  // It goes: twice the tab's size again.
  await two.close();
  await until("twice the tab's size again", async () => rfb.width === 5200 && rfb.height === 3000);
  assert.ok(!selkies.pages.some((page) => page.received.some((message) => typeof message === "string" && message.startsWith("BB_DECODES"))), "Selkies never sees BB Box's own message");
  // A viewer that does not say, as a page from before this, counts as one that decodes level 5.2.
  const three = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-three-0003&stream=selkies`);
  await until("the third viewer", async () => three.sent.includes("MODE websockets"));
  await one.receive("r,2600x1501");
  await until("within level 5.2 for a viewer that has not said", async () => rfb.width === 3904 && rfb.height === 2256);
  await three.close();
  await one.close();
});

test("a desktop that cannot be at high resolution says so, and refuses it", async (t) => {
  const { harness, box } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  assert.equal(((await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { sharp: boolean | null }).sharp, null);
  assert.match(((await harness.behavior.callRpc("desktop.sharp", { threadId: THREAD, box: box.id, on: true })) as { error: string }).error, /cannot be at high resolution: only Linux desktops drawn by the CPU and Windows desktops shown as video can/);
});

test("a box streams in 4:4:4 while every viewer's browser decodes it, and in 4:2:0 once one cannot", async (t) => {
  const { harness, box, world } = await desktopBox({ kind: FAKE_SELKIES_KIND });
  t.after(() => harness.lifecycle.dispose());
  const selkies = world.backend!.selkies;
  const colour = (on: boolean) => `SETTINGS,${JSON.stringify({ displayId: "primary", video_fullcolor: on })}`;
  const settings = () => selkies.pages.filter((page) => page.role === "controller").flatMap((page) => page.received.filter((message) => typeof message === "string" && message.includes("video_fullcolor")));
  const one = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-one-0001&stream=selkies`);
  await until("Selkies' first message", async () => one.sent.includes("MODE websockets"));
  await one.receive("BB_FULLCOLOR,1");
  await until("4:4:4", async () => settings().length === 1);
  assert.deepEqual(settings(), [colour(true)]);
  const two = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-two-0002&stream=selkies`);
  await until("the second viewer", async () => two.sent.includes("MODE websockets"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(settings(), [colour(true)], "nothing changes before the new viewer says");
  await two.receive("BB_FULLCOLOR,0");
  await until("4:2:0", async () => settings().length === 2);
  await two.close();
  await until("4:4:4 again, with that viewer gone", async () => settings().length === 3);
  assert.deepEqual(settings(), [colour(true), colour(false), colour(true)]);
  assert.ok(!selkies.pages.some((page) => page.received.some((message) => typeof message === "string" && message.startsWith("BB_FULLCOLOR"))), "Selkies never sees BB Box's own message");
  await one.close();
});

for (const [how, message] of [["stream", "BB_CURSOR"], ["selkies", "SET_NATIVE_CURSOR_RENDERING"]] as const) {
  test(`a video desktop (cursor ${how}) leaves the box's cursor out while a person holds control, and draws it while the agent has control`, async (t) => {
    const kind: BoxKind = {
      ...FAKE_SELKIES_KIND,
      capabilities: { ...FAKE_SELKIES_KIND.capabilities, displays: FAKE_SELKIES_KIND.capabilities.displays.map((display) => (display.protocol === "selkies" && display.shows !== "device" ? { ...display, cursor: how } : display)) },
    };
    const { harness, app, box, world } = await desktopBox({ kind });
    t.after(() => harness.lifecycle.dispose());
    const selkies = world.backend!.selkies;
    const cursors = () => selkies.pages.filter((page) => page.role === "controller").flatMap((page) => page.received.filter((sent) => typeof sent === "string" && sent.startsWith(message)));
    const viewer = "viewer-one-0001";
    const one = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}&stream=selkies`);
    await until("Selkies' first message", async () => one.sent.includes("MODE websockets"));
    await until("the cursor in the video, as the agent has control", async () => cursors().length === 1);
    app.desktops.agentActed(box, { type: "click", button: "left", count: 1, point: { x: 100, y: 100 }, area: null, role: null, window: null }, Date.now());
    await until("the cursor out for the agent pointer", async () => cursors().length === 2);
    if (how === "selkies") {
      const controller = selkies.pages.find((page) => page.role === "controller")!;
      const watching = selkies.pages.find((page) => page.role === "viewer")!;
      const starts = watching.received.filter((message) => message === "START_VIDEO").length;
      await controller.send('DISPLAY_CONFIG_UPDATE,{"displays":["primary"]}');
      await until("the watching stream restarted after the cursor switch", async () => watching.received.filter((message) => message === "START_VIDEO").length === starts + 1);
      await until("a full frame asked for through the controller", async () => controller.received.includes("REQUEST_KEYFRAME"));
    }
    app.desktops.forgetAgent(box.id);
    await until("the cursor returns after forgetting", async () => cursors().length === 3);
    assert.ok(one.sent.includes("BB_AGENT,clear"));
    app.desktops.agentActed(box, { type: "click", button: "left", count: 1, point: { x: 100, y: 100 }, area: null, role: null, window: null }, Date.now());
    await until("the cursor out again", async () => cursors().length === 4);
    await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
    await until("the cursor out, with a person in control", async () => cursors().length === 4);
    // A page from before the choice went, asking for the box's pointer: it goes nowhere, and changes nothing.
    await one.receive("BB_SHOWPOINTER,1");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(cursors().length, 4);
    await harness.behavior.callRpc("handBack", { threadId: THREAD, box: box.id });
    await until("the cursor in, as the agent has control again", async () => cursors().length === 5);
    assert.deepEqual(cursors(), [`${message},1`, `${message},0`, `${message},1`, `${message},0`, `${message},1`]);
    assert.ok(!selkies.pages.some((page) => page.received.some((sent) => typeof sent === "string" && sent.startsWith("BB_SHOWPOINTER"))), "the stream never sees the old page's message");
    await one.close();
  });
}

test("a Wayland desktop's pointer leaves the picture while a person holds control and comes back for the agent, as Sway paints it into each frame (#707)", async (t) => {
  const { harness, box, world } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const pointers: boolean[] = [];
  world.backend!.pointers = pointers;
  const viewer = "viewer-one-0001";
  const one = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await until("the pointer shown as a viewer connects, as the agent has control", async () => pointers.length === 1);
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  await until("the pointer out of the picture, with a person in control", async () => pointers.at(-1) === false);
  await harness.behavior.callRpc("handBack", { threadId: THREAD, box: box.id });
  await until("the pointer back, as the agent has control again", async () => pointers.at(-1) === true);
  assert.deepEqual([pointers[0], pointers.includes(false), pointers.at(-1)], [true, true, true]);
  await one.close();
});

test("a Windows desktop's pointer leaves the VNC picture only while the person in control watches it, not the video, and comes back as they leave it (the desktop sweep)", async (t) => {
  const { harness, box, world } = await desktopBox({ kind: FAKE_SELKIES_KIND });
  t.after(() => harness.lifecycle.dispose());
  const pointers: boolean[] = [];
  world.backend!.pointers = pointers;
  world.backend!.pointerWhileRfb = true;
  // A person takes control by video: the video leaves the pointer out itself, so it stays.
  const video = "viewer-video-0001";
  const watching = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${video}&stream=selkies`);
  await until("Selkies' first message", async () => watching.sent.includes("MODE websockets"));
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer: video });
  await until("asked, with the person by video", async () => pointers.length >= 2);
  assert.ok(!pointers.includes(false), "never out for a person watching by video");
  // Over VNC: out while they hold control there.
  const vnc = "viewer-vnc-0001";
  const one = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${vnc}`);
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer: vnc });
  await until("the pointer out, with the person watching over VNC", async () => pointers.at(-1) === false);
  // Their VNC viewer goes while they still hold control: back, for the video's sake.
  await one.close();
  await until("the pointer back as the VNC viewer goes", async () => pointers.at(-1) === true);
  await watching.close();
});

test("High resolution is offered for an X11 desktop with video, not a Wayland one, which has video too: the owner has it on hold (060)", () => {
  const box = (kind: string) =>
    ({ kind, capabilities: { os: "linux", gpu: false, displays: [{ id: "desktop", protocol: "rfb", resizable: true }, { id: "selkies", protocol: "selkies", resizable: true }] } }) as unknown as BoxRecord;
  assert.equal(sharpOffered(box("linux-desktop-cpu")), true);
  assert.equal(sharpOffered(box("linux-desktop-wayland-cpu")), false);
});

test("High resolution is offered for Windows with video on x86_64, not on arm64 on a Mac, where it has not been tried (060)", () => {
  const windows = (arch: string) =>
    ({ kind: arch === "arm64" ? "windows-arm64-desktop" : "windows-desktop", capabilities: { os: "windows", arch, gpu: false, displays: [{ id: "desktop", protocol: "rfb", resizable: true }, { id: "video", protocol: "selkies", resizable: true }] } }) as unknown as BoxRecord;
  assert.equal(sharpOffered(windows("x86_64")), true);
  assert.equal(sharpOffered(windows("arm64")), false);
});

test("a Wayland desktop's pointer script switches Sway's and GTK's cursor theme to the hidden one, or back, with the session bus whatever the caller's environment, and keeps wayvnc's input devices on the seat (#707)", () => {
  const hide = waylandPointerScript(false);
  // Without attach, the seat command detaches wayvnc's virtual pointer and keyboard: a person's clicks then go nowhere.
  assert.match(hide, /swaymsg -s "\$SWAYSOCK" 'seat seat0 attach "\*"; seat seat0 xcursor_theme bb-box-hidden' >\/dev\/null \|\| exit 1/);
  assert.match(hide, /gsettings set org\.gnome\.desktop\.interface cursor-theme bb-box-hidden/);
  assert.match(hide, /DBUS_SESSION_BUS_ADDRESS="\$\{DBUS_SESSION_BUS_ADDRESS:-unix:path=\$XDG_RUNTIME_DIR\/bus\}"/);
  const show = waylandPointerScript(true);
  assert.match(show, /seat seat0 attach "\*"; seat seat0 xcursor_theme default' >/);
  assert.match(show, /cursor-theme Adwaita$/);
});

test("a video desktop whose box's image cannot leave the cursor out is never told, whatever its kind says (060)", async (t) => {
  const kind: BoxKind = {
    ...FAKE_SELKIES_KIND,
    capabilities: { ...FAKE_SELKIES_KIND.capabilities, displays: FAKE_SELKIES_KIND.capabilities.displays.map((display) => (display.protocol === "selkies" && display.shows !== "device" ? { ...display, cursor: "stream" as const } : display)) },
  };
  const { harness, box, world } = await desktopBox({ kind });
  t.after(() => harness.lifecycle.dispose());
  world.backend!.cursorless = true;
  const selkies = world.backend!.selkies;
  const viewer = "viewer-one-0001";
  const one = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}&stream=selkies`);
  await until("Selkies' first message", async () => one.sent.includes("MODE websockets"));
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  await one.receive("BB_SHOWPOINTER,1");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(!selkies.pages.some((page) => page.received.some((message) => typeof message === "string" && message.startsWith("BB_"))));
  await one.close();
});

test("a video desktop that says nothing of its cursor is never told", async (t) => {
  const { harness, box, world } = await desktopBox({ kind: FAKE_SELKIES_KIND });
  t.after(() => harness.lifecycle.dispose());
  const selkies = world.backend!.selkies;
  const viewer = "viewer-one-0001";
  const one = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}&stream=selkies`);
  await until("Selkies' first message", async () => one.sent.includes("MODE websockets"));
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  await one.receive("BB_SHOWPOINTER,1");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(!selkies.pages.some((page) => page.received.some((message) => typeof message === "string" && message.startsWith("BB_"))));
  await one.close();
});

test("a macOS desktop whose server moves no clipboard has it through pbcopy and pbpaste in the box, as UTF-8, for the viewer with control only (#464)", async (t) => {
  // The pasteboard, as a Mac's pbcopy and pbpaste have it, kept in a file in the box's home.
  const bin = tempDir("pasteboard");
  const shims: Record<string, string> = {
    pbcopy: `printf %s "$LC_ALL" > "$HOME/pasteboard-locale"; cat > "$HOME/pasteboard"`,
    pbpaste: `cat "$HOME/pasteboard" 2>/dev/null`,
  };
  for (const [name, script] of Object.entries(shims)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const { displays, command } = FAKE_KINDS[1]!.capabilities;
  // A fake box has no launchctl asuser, so its commands count as in the desktop session already; in-box's wrapper is 030's.
  const capabilities = { ...FAKE_KINDS[1]!.capabilities, os: "macos" as const, command: { ...command!, inDesktopSession: true }, displays: [{ id: displays[0]!.id, protocol: "rfb" as const, resizable: false, clipboard: "commands" as const }] };
  const kind: BoxKind = { ...FAKE_KINDS[1]!, id: "macos-desktop", label: "macOS desktop", capabilities };
  const { harness, app, box, tool } = await desktopBox({ kind });
  t.after(() => harness.lifecycle.dispose());
  const home = /stdout:\n(.*)\n/.exec(text(await tool("box_run", { box: box.name, command: "pwd" })))![1]!;
  const viewer = "viewer-one-0001";
  const clipboard = (viewer?: string) => harness.behavior.callRpc("desktopClipboard", { threadId: THREAD, box: box.id, ...(viewer ? { viewer } : {}) }) as Promise<{ text: string; serial: number } | null>;

  // Before control, nothing is pasted, and nothing is read.
  await assert.rejects(harness.behavior.callRpc("desktopPaste", { threadId: THREAD, box: box.id, viewer, text: "early" }), /Only the tab with control of the desktop can paste into it/);
  assert.ok(!existsSync(join(home, "pasteboard")), "and pastes nothing");
  writeFileSync(join(home, "pasteboard"), "copied before");
  assert.equal(await clipboard(viewer), null);

  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  await until("the viewer to join", async () => app.desktops.control.connected(box.id, viewer));
  assert.equal(((await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: string | null }).error, null);

  const first = await clipboard(viewer);
  assert.equal(first?.text, "copied before");
  const pasted = "héllo, wörld ✓ 日本\nline two";
  assert.equal(await harness.behavior.callRpc("desktopPaste", { threadId: THREAD, box: box.id, viewer, text: pasted }), null);
  assert.equal(readFileSync(join(home, "pasteboard"), "utf8"), pasted, "byte for byte, as UTF-8");
  assert.equal(readFileSync(join(home, "pasteboard-locale"), "utf8"), "en_US.UTF-8");
  assert.equal((await clipboard(viewer))?.serial, first!.serial, "the viewer's own paste does not come back as a copy");

  writeFileSync(join(home, "pasteboard"), "copied in the box ✓");
  const copied = await clipboard(viewer);
  assert.deepEqual(copied, { text: "copied in the box ✓", serial: copied!.serial });
  assert.ok(copied!.serial > first!.serial);
  // An empty pasteboard, as when the box copies an image, leaves the last text; a caller without control reads nothing new.
  writeFileSync(join(home, "pasteboard"), "");
  assert.deepEqual(await clipboard(viewer), copied);
  writeFileSync(join(home, "pasteboard"), "not for others");
  assert.deepEqual(await clipboard("viewer-two-0002"), copied);
  assert.deepEqual(await clipboard(), copied);
  await assert.rejects(harness.behavior.callRpc("desktopPaste", { threadId: THREAD, box: box.id, viewer: "viewer-two-0002", text: "x" }), /Only the tab with control/);
  await session.close();
});

test("a desktop's clipboard is read once at a time, and a read that began before a paste does not bring the old text back (#461)", async (t) => {
  // A slow clipboard, as a Windows desktop's read takes seconds: it reads first, then waits, and counts its reads.
  const bin = tempDir("pasteboard-slow");
  const shims: Record<string, string> = {
    pbcopy: `cat > "$HOME/pasteboard"`,
    pbpaste: `echo read >> "$HOME/pasteboard-reads"; t=$(cat "$HOME/pasteboard" 2>/dev/null); sleep 0.6; printf %s "$t"`,
  };
  for (const [name, script] of Object.entries(shims)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const { displays, command } = FAKE_KINDS[1]!.capabilities;
  const capabilities = { ...FAKE_KINDS[1]!.capabilities, os: "macos" as const, command: { ...command!, inDesktopSession: true }, displays: [{ id: displays[0]!.id, protocol: "rfb" as const, resizable: false, clipboard: "commands" as const }] };
  const kind: BoxKind = { ...FAKE_KINDS[1]!, id: "macos-desktop", label: "macOS desktop", capabilities };
  const { harness, app, box, tool } = await desktopBox({ kind });
  t.after(() => harness.lifecycle.dispose());
  const home = /stdout:\n(.*)\n/.exec(text(await tool("box_run", { box: box.name, command: "pwd" })))![1]!;
  const viewer = "viewer-one-0001";
  const clipboard = () => harness.behavior.callRpc("desktopClipboard", { threadId: THREAD, box: box.id, viewer }) as Promise<{ text: string; serial: number } | null>;
  const reads = () => (existsSync(join(home, "pasteboard-reads")) ? readFileSync(join(home, "pasteboard-reads"), "utf8").split("\n").filter(Boolean).length : 0);
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  await until("the viewer to join", async () => app.desktops.control.connected(box.id, viewer));
  assert.equal(((await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: string | null }).error, null);

  // Three reads at once, as polls that overlap a slow read, run one command in the box and share its answer.
  writeFileSync(join(home, "pasteboard"), "first");
  const [a, b, c] = await Promise.all([clipboard(), clipboard(), clipboard()]);
  assert.equal(reads(), 1);
  assert.equal(a?.text, "first");
  assert.deepEqual([b, c], [a, a]);

  // A read that began before a paste found the old text: it is dropped, so the viewer's paste is not undone by a copy.
  writeFileSync(join(home, "pasteboard"), "old in the box");
  const reading = clipboard();
  await until("the second read to start", async () => reads() === 2);
  assert.equal(await harness.behavior.callRpc("desktopPaste", { threadId: THREAD, box: box.id, viewer, text: "pasted while reading" }), null);
  const after = await reading;
  assert.deepEqual(after, { text: "pasted while reading", serial: a!.serial });
  assert.equal(readFileSync(join(home, "pasteboard"), "utf8"), "pasted while reading");
  await session.close();
});

test("a macOS desktop's clipboard comes from a watcher in the box once it runs, with no pbpaste per poll: a copy of the same text counts, and the viewer's own paste does not come back", async (t) => {
  const bin = tempDir("pasteboard-watch");
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
  });
  const { displays, command } = FAKE_KINDS[1]!.capabilities;
  const capabilities = { ...FAKE_KINDS[1]!.capabilities, os: "macos" as const, command: { ...command!, inDesktopSession: true }, displays: [{ id: displays[0]!.id, protocol: "rfb" as const, resizable: false, clipboard: "commands" as const }] };
  const kind: BoxKind = { ...FAKE_KINDS[1]!, id: "macos-desktop", label: "macOS desktop", capabilities };
  const { harness, app, box, tool } = await desktopBox({ kind });
  let disposed = false;
  t.after(() => (disposed ? undefined : harness.lifecycle.dispose()));
  const home = /stdout:\n(.*)\n/.exec(text(await tool("box_run", { box: box.name, command: "pwd" })))![1]!;
  const board = join(home, "pasteboard");
  const count = join(home, "pasteboard-count");
  const shims: Record<string, string> = {
    pbcopy: `cat > ${board}; echo x >> ${count}`,
    pbpaste: `echo read >> ${home}/pasteboard-reads; cat ${board} 2>/dev/null`,
    osascript: `echo $$ > ${home}/watcher-pid; echo ready; last=$(cat ${count} 2>/dev/null); while :; do now=$(cat ${count} 2>/dev/null); if [ "$now" != "$last" ]; then last=$now; printf 'C %s\\n' "$(base64 < ${board} | tr -d '\\n')"; fi; sleep 0.05; done`,
  };
  for (const [name, script] of Object.entries(shims)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}:${path}`;
  const copy = (value: string) => {
    writeFileSync(board, value);
    writeFileSync(count, `${readFileSync(count, "utf8")}x\n`);
  };
  writeFileSync(board, "before");
  writeFileSync(count, "x\n");
  const reads = () => (existsSync(join(home, "pasteboard-reads")) ? readFileSync(join(home, "pasteboard-reads"), "utf8").split("\n").filter(Boolean).length : 0);
  const viewer = "viewer-one-0001";
  const clipboard = () => harness.behavior.callRpc("desktopClipboard", { threadId: THREAD, box: box.id, viewer }) as Promise<{ text: string; serial: number } | null>;
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  await until("the viewer to join", async () => app.desktops.control.connected(box.id, viewer));
  assert.equal(((await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: string | null }).error, null);

  const first = await clipboard();
  assert.equal(first?.text, "before", "the first poll reads the pasteboard, as the watcher starts");
  await until("the watcher to start", async () => existsSync(join(home, "watcher-pid")));
  copy("copied ✓");
  let latest: { text: string; serial: number } | null = first;
  await until("the copy", async () => (latest = await clipboard())?.text === "copied ✓");
  const settled = reads();
  for (let i = 0; i < 3; i++) await clipboard();
  assert.equal(reads(), settled, "polls while the watcher runs read nothing in the box");

  copy("copied ✓");
  await until("the same text copied again", async () => (await clipboard())!.serial > latest!.serial);
  latest = await clipboard();

  assert.equal(await harness.behavior.callRpc("desktopPaste", { threadId: THREAD, box: box.id, viewer, text: "pasted here" }), null);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(await clipboard(), { text: "pasted here", serial: latest!.serial }, "the viewer's own paste does not come back as a copy");
  copy("after the paste");
  await until("a copy after the paste", async () => (await clipboard())?.text === "after the paste");

  const pid = Number(readFileSync(join(home, "watcher-pid"), "utf8"));
  await session.close();
  disposed = true;
  await harness.lifecycle.dispose();
  await until("the watcher to stop", async () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
});

test("a click that opened another process's panel, which Cua on Windows calls a failed foreground check, is done, and names the panel (#484)", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const add = refOf(tree, '"Add"');
  editDesktop(file, (desktop) => {
    desktop.trayMenus = true;
  });
  const clicked = await tool("computer_act", { box: box.name, action: "click", ref: add });
  assert.equal(isError(clicked), false, text(clicked));
  assert.match(text(clicked), /^Clicked e\d+ \(push button 'Add'\)\.\n\nThe click landed, and window (\d+): explorer "Notification overflow", 200 by 120 came in front, such as a menu or panel of another app\. Observe it to act in it; clicking the same place again may close it\./);
  assert.match(text(clicked), /\n\nNext: computer_observe with window \d+ reads what came in front\./);
  const calls = readDesktop(file).calls.filter((call) => call.tool === "click");
  assert.equal(calls.length, 1, "no second click, by position, that would close the panel again");

  // A click by position on the desktop, as on the taskbar's hidden-icons arrow, the same.
  await tool("computer_screenshot", { box: box.name });
  const onDesktop = await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 1500, y: 870 });
  assert.equal(isError(onDesktop), false, text(onDesktop));
  assert.match(text(onDesktop), /\n\nThe click landed, and window \d+: explorer "Notification overflow", 200 by 120 came in front/);
});

const TEST_PASSWORD = "Kd8rTq2Lm5Xw";

async function signInBox(reads: NonNullable<FakeDesktop["passwordReads"]>, held: string, disabled = false) {
  const started = await desktopBox();
  let signIn = 0;
  editDesktop(started.file, (desktop) => {
    signIn = openSignIn(desktop).id;
    desktop.passwordReads = reads;
    desktop.passwordDisabled = disabled;
    desktop.passwords = { ...desktop.passwords, [signIn]: held };
  });
  const observe = async () => text(await started.tool("computer_observe", { box: started.box.name, window: signIn }));
  return { ...started, signIn, observe };
}

test("a Linux password field's value reads as (hidden) in every read, with no length, whether the app gives its dots as its name or its text as its value", async (t) => {
  const named = await signInBox("showing", TEST_PASSWORD);
  t.after(() => named.harness.lifecycle.dispose());
  const nameless = await signInBox("nameless", TEST_PASSWORD);
  t.after(() => nameless.harness.lifecycle.dispose());
  const disabled = await signInBox("nameless", TEST_PASSWORD, true);
  t.after(() => disabled.harness.lifecycle.dispose());

  const reads = [await named.observe(), await named.observe(), await nameless.observe(), await nameless.observe(), await disabled.observe()];

  for (const seen of reads) {
    assert.ok(!seen.includes(TEST_PASSWORD), seen);
    assert.ok(!seen.includes("\u2022"), seen);
  }
  assert.match(reads[0]!, /\[e\d+\] password text "Password" value="\(hidden\)"/);
  assert.match(reads[1]!, /\[e\d+\] password text "Password" value="\(hidden\)"/);
  assert.match(reads[2]!, /\[e\d+\] password text "\(hidden\)"/);
  assert.match(reads[3]!, /\[e\d+\] password text "\(hidden\)"/);
  assert.match(reads[4]!, /- password text = "\(hidden\)"/, "a disabled field, with no reference");
  assert.match(reads[0]!, /text "Email"/, "a plain field keeps its value");
});

test("typing into a Linux password field says what changed with its value as (hidden), and keeps its reference as its dots grow", async (t) => {
  for (const reads of ["showing", "nameless"] as const) {
    const { harness, box, tool, file, signIn, observe } = await signInBox(reads, "a");
    t.after(() => harness.lifecycle.dispose());
    const password = refOf(await observe(), "password text");

    const typed = text(await tool("computer_type", { box: box.name, ref: password, text: TEST_PASSWORD }));
    const later = await observe();

    assert.equal(readDesktop(file).passwords?.[signIn], `a${TEST_PASSWORD}`, `${reads}: the text went into the password field`);
    for (const seen of [typed, later]) {
      assert.ok(!seen.includes(TEST_PASSWORD), `${reads}: ${seen}`);
      assert.ok(!seen.includes("\u2022"), `${reads}: ${seen}`);
    }
    assert.match(typed, new RegExp(`^Typed ${TEST_PASSWORD.length} characters into ${password} `), `${reads}: ${typed}`);
    assert.match(typed, new RegExp(`${password} now reads: \\[${password}\\] password text "[^"]*"( value="\\(hidden\\)")?`), `${reads}: ${typed}`);
    assert.equal(refOf(later, "password text"), password, `${reads}: the field keeps its reference`);
  }
});

test("computer_type still reads the window when the call is cancelled after the text is in", async (t) => {
  const { harness, box, file } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const call = (name: string, input: unknown, signal?: AbortSignal) => harness.behavior.callAgentTool(name, input, { threadId: THREAD, projectId: PROJECT, ...(signal ? { signal } : {}) });
  editDesktop(file, (desktop) => {
    const window = { id: desktop.nextWindow++, pid: desktop.nextPid++, app: "editor", title: "Notes", x: 40, y: 40, width: 640, height: 480, onScreen: true };
    desktop.windows.push(window);
    desktop.fields[window.id] = "";
  });
  const editor = readDesktop(file).windows.find((window) => window.app === "editor")!;
  await call("computer_observe", { box: box.name, window: editor.id });
  editDesktop(file, (desktop) => {
    desktop.delays.afterRead = 5_000;
  });
  const callsBefore = readDesktop(file).calls.length;
  const controller = new AbortController();
  const pending = call("computer_type", { box: box.name, window: editor.id, text: "hi" }, controller.signal);
  const sawRead = (async () => {
    for (;;) {
      const calls = readDesktop(file).calls;
      const typedAt = calls.findIndex((entry, index) => index >= callsBefore && entry.tool === "type_text");
      if (typedAt >= 0 && calls.slice(typedAt + 1).some((entry) => entry.tool === "get_window_state")) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  await Promise.race([
    sawRead,
    pending.then(() => {
      throw new Error("the type finished before its after-read could be cancelled");
    }),
  ]);
  controller.abort("cancelled");
  const result = await pending;
  assert.equal(isError(result), false, text(result));
  assert.match(text(result), /^Typed 2 characters into window \d+\./);
  assert.doesNotMatch(text(result), /could not read what changed/);
  const readsAfterType = readDesktop(file).calls.filter((entry, index) => index >= callsBefore && entry.tool === "get_window_state");
  assert.ok(readsAfterType.length >= 2, "the cancelled read was asked again");
});

test("computer_act that opens a popup still returns the window and the popup when the call is cancelled during the after-read", async (t) => {
  const { harness, box, file } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const call = (name: string, input: unknown, signal?: AbortSignal) => harness.behavior.callAgentTool(name, input, { threadId: THREAD, projectId: PROJECT, ...(signal ? { signal } : {}) });
  const tree = text(await call("computer_observe", { box: box.name, window: 100 }));
  const task = refOf(tree, 'list item "Task 2"');
  editDesktop(file, (desktop) => {
    desktop.delays.afterRead = 5_000;
  });
  const callsBefore = readDesktop(file).calls.length;
  const controller = new AbortController();
  const pending = call("computer_act", { box: box.name, action: "right_click", ref: task }, controller.signal);
  const sawRead = (async () => {
    for (;;) {
      const calls = readDesktop(file).calls;
      const clickedAt = calls.findIndex((entry, index) => index >= callsBefore && entry.tool === "click");
      if (clickedAt >= 0 && calls.slice(clickedAt + 1).some((entry) => entry.tool === "get_window_state")) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  await Promise.race([
    sawRead,
    pending.then(() => {
      throw new Error("the click finished before its after-read could be cancelled");
    }),
  ]);
  controller.abort("cancelled");
  const result = await pending;
  assert.equal(isError(result), false, text(result));
  const said = text(result);
  assert.match(said, new RegExp(`^Right-clicked ${task} \\(list item 'Task 2'\\)\\.`));
  assert.match(said, /Opened a context menu on list item 'Task 2' \(window \d+\):\n- \[e\d+\] menu ""\n {2}- \[e\d+\] menu item "Rename"/);
  assert.match(said, /computer_observe with window 100/);
  assert.doesNotMatch(said, /could not read what changed|The call was cancelled/);
  const reads = readDesktop(file).calls.filter((entry, index) => index >= callsBefore && entry.tool === "get_window_state");
  assert.ok(reads.length >= 2, "the cancelled read was asked again");
  assert.ok(reads.some((entry) => entry.args.window_id !== 100), "the popup was read");
});

test("a desktop click cancelled during its after-read still returns the popup", async (t) => {
  const { harness, box, file } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const call = (name: string, input: unknown, signal?: AbortSignal) => harness.behavior.callAgentTool(name, input, { threadId: THREAD, projectId: PROJECT, ...(signal ? { signal } : {}) });
  await call("computer_screenshot", { box: box.name });
  editDesktop(file, (desktop) => {
    desktop.delays.afterRead = 5_000;
  });
  const callsBefore = readDesktop(file).calls.length;
  const controller = new AbortController();
  const pending = call("computer_act", { box: box.name, action: "right_click", window: "desktop", x: 327, y: 196 }, controller.signal);
  const sawRead = (async () => {
    for (;;) {
      const calls = readDesktop(file).calls;
      const clickedAt = calls.findIndex((entry, index) => index >= callsBefore && entry.tool === "click");
      if (clickedAt >= 0 && calls.slice(clickedAt + 1).some((entry) => entry.tool === "get_window_state")) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  await Promise.race([
    sawRead,
    pending.then(() => {
      throw new Error("the click finished before its after-read could be cancelled");
    }),
  ]);
  controller.abort("cancelled");
  const result = await pending;
  assert.equal(isError(result), false, text(result));
  const said = text(result);
  assert.match(said, /^Right-clicked \(327, 196\) on the desktop/);
  assert.match(said, /Opened a context menu on list item 'Task 3'/);
  assert.doesNotMatch(said, /could not read what changed|The call was cancelled/);
  const reads = readDesktop(file).calls.filter((entry, index) => index >= callsBefore && entry.tool === "get_window_state");
  assert.ok(reads.length >= 2, "the cancelled read was asked again");
});

test("a read of the fake desktop waits out a torn write of its file", async (t) => {
  const dir = tempDir("torn-desktop");
  const file = join(dir, "cua-driver.json");
  const script = join(dir, "finish.mjs");
  const desktop = tasksDesktop();
  writeFileSync(file, "{");
  writeFileSync(script, "import { writeFileSync } from 'node:fs';\nsetTimeout(() => writeFileSync(process.argv[2], process.argv[3]), 50);\n");
  const child = spawn(process.execPath, [script, file, JSON.stringify(desktop)], { stdio: "ignore" });
  t.after(() => child.kill());
  assert.equal(readDesktop(file).windows.length, desktop.windows.length);
});

test("a desktop click whose after-read and its retry both fail still reports the click", async (t) => {
  const { harness, box, file } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const call = (name: string, input: unknown, signal?: AbortSignal) => harness.behavior.callAgentTool(name, input, { threadId: THREAD, projectId: PROJECT, ...(signal ? { signal } : {}) });
  await call("computer_screenshot", { box: box.name });
  editDesktop(file, (desktop) => {
    desktop.delays.list_windows = 8_000;
  });
  const callsBefore = readDesktop(file).calls.length;
  const controller = new AbortController();
  const pending = call("computer_act", { box: box.name, action: "right_click", window: "desktop", x: 327, y: 196 }, controller.signal);
  const sawList = (async () => {
    for (;;) {
      const calls = readDesktop(file).calls;
      const clickedAt = calls.findIndex((entry, index) => index >= callsBefore && entry.tool === "click");
      if (clickedAt >= 0 && calls.slice(clickedAt + 1).some((entry) => entry.tool === "list_windows")) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  await Promise.race([
    sawList,
    pending.then(() => {
      throw new Error("the click finished before its after-read could be cancelled");
    }),
  ]);
  controller.abort("cancelled");
  const result = await pending;
  assert.equal(isError(result), false, text(result));
  const said = text(result);
  assert.match(said, /^Right-clicked \(327, 196\) on the desktop/);
  assert.match(said, /BB Box could not read what changed/);
  assert.match(said, /computer_screenshot with window "desktop"/);
});

test("on Sway, text an element refuses in the background is pasted with Cua's paste key, and the clipboard's text put back (#707)", async (t) => {
  // wtype's own keys lose characters in Chrome: BB Box puts the text on the clipboard, Cua presses the paste key.
  const bin = tempDir("sway");
  const shims: Record<string, string> = {
    "wl-paste": `case "$*" in *-l*) echo text/plain ;; *) printf 'old\nclip' ;; esac`,
    "wl-copy": `if [ "$1" = --clear ]; then echo cleared >> "$HOME/copies"; else cat >> "$HOME/copies"; echo >> "$HOME/copies"; fi`,
    swaymsg: `cat "$HOME/tree.json"`,
  };
  for (const [name, script] of Object.entries(shims)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const home = /stdout:\n(.*)\n/.exec(text(await tool("box_run", { box: box.name, command: "pwd" })))![1]!;
  const tree = (appId: string) => writeFileSync(join(home, "tree.json"), JSON.stringify({ id: 1, nodes: [{ id: 100, app_id: appId, nodes: [] }] }));
  tree("tasks");
  const field = refOf(text(await tool("computer_observe", { box: box.name, window: 100 })), '"New task"');
  const url = "en.wikipedia.org/wiki/Sway_(window_manager) :?&=#~ é";

  const typed = text(await tool("computer_type", { box: box.name, ref: field, text: url }));
  assert.match(typed, /^Typed 52 characters into e\d+ \(text 'New task'\), clicking it first, then pasting it with the real keyboard's Ctrl\+V, as typing on Wayland loses characters, the clipboard's text put back after/);
  const calls = readDesktop(file).calls;
  assert.deepEqual(calls.filter((call) => call.tool === "type_text").map((call) => call.args.delivery_mode), ["background"], "no keys typed");
  const paste = calls.filter((call) => call.tool === "press_key");
  assert.deepEqual(paste.map((call) => [call.args.key, call.args.modifiers, call.args.delivery_mode, call.args.window_id]), [["v", ["ctrl"], "foreground", 100]]);
  assert.equal(readFileSync(join(home, "copies"), "utf8"), `${url}\nold\nclip\n`, "the text, then the clipboard's own text again");

  tree("foot");
  const inTerminal = text(await tool("computer_type", { box: box.name, window: 100, text: "ls" }));
  assert.match(inTerminal, /pasting it with the real keyboard's Ctrl\+Shift\+V/);
  assert.deepEqual(readDesktop(file).calls.filter((call) => call.tool === "press_key").at(-1)!.args.modifiers, ["ctrl", "shift"]);
});

test("on Sway, text goes in with the image's US keyboard where it has one, and is pasted where the text has a character the layout lacks (#707)", async (t) => {
  // bb-box-type stands for /usr/local/libexec/bb-box/type: it records its text, and refuses é as the US layout lacks it.
  const bin = tempDir("sway-keyboard");
  const shims: Record<string, string> = {
    "bb-box-type": `text=$(cat; printf x); case "$text" in *é*) exit 3 ;; esac; printf %s "\${text%x}" >> "$HOME/typed"; echo >> "$HOME/typed"`,
    "wl-paste": `case "$*" in *-l*) echo text/plain ;; *) printf old ;; esac`,
    "wl-copy": `if [ "$1" = --clear ]; then echo cleared >> "$HOME/copies"; else cat >> "$HOME/copies"; echo >> "$HOME/copies"; fi`,
    swaymsg: `case "$*" in *get_tree*) cat "$HOME/tree.json" ;; *) echo "$*" >> "$HOME/swaymsg.log" ;; esac`,
  };
  for (const [name, script] of Object.entries(shims)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const home = /stdout:\n(.*)\n/.exec(text(await tool("box_run", { box: box.name, command: "pwd" })))![1]!;
  // Another window has Sway's focus, so the window is focused first.
  writeFileSync(join(home, "tree.json"), JSON.stringify({ id: 1, nodes: [{ id: 100, app_id: "tasks", nodes: [] }, { id: 7, focused: true, app_id: "foot", nodes: [] }] }));
  const field = refOf(text(await tool("computer_observe", { box: box.name, window: 100 })), '"New task"');
  const url = "en.wikipedia.org/wiki/Sway_(window_manager) :?&=#~";

  const typed = text(await tool("computer_type", { box: box.name, ref: field, text: url }));
  assert.match(typed, /^Typed 50 characters into e\d+ \(text 'New task'\), clicking it first, then with the real keyboard, in a US layout \(/);
  assert.equal(readFileSync(join(home, "typed"), "utf8"), `${url}\n`);
  assert.equal(readFileSync(join(home, "swaymsg.log"), "utf8"), "[con_id=100] focus\n");
  const calls = readDesktop(file).calls;
  assert.equal(calls.filter((call) => call.tool === "press_key").length, 0, "no paste key");
  assert.equal(existsSync(join(home, "copies")), false, "the clipboard is untouched");

  const accented = text(await tool("computer_type", { box: box.name, window: 100, text: "café" }));
  assert.match(accented, /pasting it with the real keyboard's Ctrl\+V/, "é is not on a US keyboard");
  assert.equal(readFileSync(join(home, "copies"), "utf8"), "café\nold\n");
});

test("an agent reads a desktop box's window, acts on references and is told what changed", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());

  const windows = text(await tool("computer_windows", { box: box.name }));
  assert.match(windows, /- window 100: tasks "Tasks", 800 by 600/);

  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  assert.match(tree, /^Window 100: tasks "Tasks", 800 by 600\. 11 elements, 12 lines\.\n/, "a whole tree is not called partial");
  assert.match(tree, /\n {2}- heading = "My tasks"\n/, "text that cannot be acted on has no reference");
  assert.doesNotMatch(tree, /actions=\[\]/);
  const deleteOne = refOf(tree, '"Delete Task 1"');
  const deleteThree = refOf(tree, '"Delete Task 3"');
  const field = refOf(tree, '"New task"');

  const clicked = await tool("computer_act", { box: box.name, action: "click", ref: deleteOne });
  assert.equal(isError(clicked), false, text(clicked));
  assert.match(text(clicked), new RegExp(`^Clicked ${deleteOne} \\(push button 'Delete Task 1'\\)\\.`));
  assert.match(text(clicked), /What changed in window 100 \(\+ appeared, - went, ~ changed\):\n- \[e\d+\] list item "Task 1"/);
  assert.match(text(clicked), new RegExp(`\\n- \\[${deleteOne}\\] push button "Delete Task 1"`));

  // Another element's reference outlives the change, and a gone one is refused.
  assert.match(text(await tool("computer_act", { box: box.name, action: "click", ref: `[${deleteThree}]` })), /Clicked .*'Delete Task 3'/);
  const gone = await tool("computer_act", { box: box.name, action: "click", ref: deleteThree });
  assert.equal(isError(gone), true);
  assert.equal(text(gone), `${deleteThree} (push button 'Delete Task 3') is no longer on screen.\n\nNext: computer_observe reads the window as it is now, with new references.`);

  const typed = text(await tool("computer_type", { box: box.name, ref: field, text: "Buy milk" }));
  // The field refuses background typing: it is clicked with the real pointer, then its window gets the real keyboard, never the element (#707).
  assert.match(typed, /^Typed 8 characters into e\d+ \(text 'New task'\), clicking it first, then with the real keyboard \(the desktop's focus may have moved\)\./);
  assert.match(typed, new RegExp(`${field} now reads: \\[${field}\\] text "New task" value="Buy milk"`));
  const typing = readDesktop(file).calls.filter((call) => call.tool === "type_text");
  assert.deepEqual(typing.map((call) => call.args.delivery_mode), ["background", "foreground"]);
  assert.equal(typing[1]!.args.element_token, undefined, "the real keyboard goes to the window, not to the element");
  const calls = readDesktop(file).calls.map((call) => call.tool);
  assert.ok(calls.lastIndexOf("click") > calls.indexOf("type_text") && calls.lastIndexOf("click") < calls.lastIndexOf("type_text"), "clicked between the two");

  const pressed = text(await tool("computer_type", { box: box.name, window: 100, keys: "Return" }));
  assert.match(pressed, /^Pressed Return in window 100\./);
  assert.match(pressed, /\+ \[e\d+\] list item "Buy milk"/);
  const press = lastCall(file, "press_key");
  assert.deepEqual([press?.args.key, press?.args.modifiers], ["Return", []]);

  // computer_act presses keys too, as agents look for it there.
  assert.match(text(await tool("computer_act", { box: box.name, action: "key", keys: "ctrl+a", window: 100 })), /^Pressed ctrl\+a in window 100\./);
  assert.deepEqual(lastCall(file, "press_key")?.args, { pid: 5000, window_id: 100, key: "a", modifiers: ["ctrl"], delivery_mode: "background" });
  // Some harnesses send a window ID as a string where "desktop" may go.
  assert.match(text(await tool("computer_act", { box: box.name, action: "key", keys: "ctrl+a", window: "100" })), /^Pressed ctrl\+a in window 100\./);
  assert.match(text(await tool("computer_type", { box: box.name, keys: "ctrl+a", window: "100" })), /^Pressed ctrl\+a in window 100\./);
  assert.match(text(await tool("computer_screenshot", { box: box.name, window: "100" })), /^window 100: tasks "Tasks"/);
  assert.match(text(await tool("computer_act", { box: box.name, action: "key", window: 100 })), /^key needs keys: a key or chord, such as Escape or ctrl\+a\./);

  const queried = text(await tool("computer_observe", { box: box.name, window: 100, query: "task 2" }));
  assert.match(queried, /2 lines match "task 2", shown with their ancestors\./);
  assert.match(queried, /- \[e\d+\] frame "Tasks"\n {2}- \[e\d+\] list "Tasks"\n {4}- \[e\d+\] list item "Task 2"\n {6}- \[e\d+\] push button "Delete Task 2"/);
  assert.doesNotMatch(queried, /Buy milk/);

  const limited = text(await tool("computer_observe", { box: box.name, window: 100, limit: 2 }));
  assert.match(limited, /Partial: showing 2 of 10 lines \(1 of 9 elements\); 8 lines cut\. Pass query to see only the lines you need, or a larger limit \(at most 2000\)\./);

  const unknown = await tool("computer_act", { box: box.name, action: "click", ref: "e999" });
  assert.match(text(unknown), /^BB Box has no reference e999 for box .*\n\nNext: computer_observe gives references\./);
  const noTarget = await tool("computer_act", { box: box.name, action: "click" });
  assert.match(text(noTarget), /^Give ref, or window with x and y\./);
  assert.match(text(await tool("computer_type", { box: box.name, window: 100, keys: "ctrl+" })), /"ctrl\+" is not a key chord/);
  const closed = await tool("computer_observe", { box: box.name, window: 7 });
  assert.match(text(closed), /has no window 7\.\n\nNext: computer_windows/);
});

test("a dialog is named with its window, and an action that closes a window says so", async (t) => {
  const { harness, box, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const opened = text(await tool("computer_act", { box: box.name, action: "click", ref: refOf(tree, '"Clear all"') }));
  assert.match(opened, /A modal dialog "Clear all tasks\?", window 101, is open over this window\./);
  assert.match(opened, /Next: .*Observe a dialog by its window ID to act in it\./);
  const dialog = text(await tool("computer_observe", { box: box.name, window: 101 }));
  assert.match(dialog, /^Window 101: tasks "Clear all tasks\?", 300 by 150\./);
  const cleared = text(await tool("computer_act", { box: box.name, action: "click", ref: refOf(dialog, '"Clear"') }));
  assert.match(cleared, /Window 101 closed\./);
  const after = text(await tool("computer_observe", { box: box.name, window: 100 }));
  assert.doesNotMatch(after, /list item/);
});

test("on Wayland, a window that closes and gives way to another of its app's says it closed, and names the other (#402)", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  editDesktop(file, (desktop) => {
    desktop.wayland = true;
  });
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  text(await tool("computer_act", { box: box.name, action: "click", ref: refOf(tree, '"Clear all"') }));
  const dialog = text(await tool("computer_observe", { box: box.name, window: 101 }));
  // Cua then reads window 101 as window 100, with no title or bounds of its own.
  const cleared = text(await tool("computer_act", { box: box.name, action: "click", ref: refOf(dialog, '"Clear"') }));
  assert.match(cleared, /\n\nWindow 101 closed\. Its app's window 100: tasks "Tasks", \d+ by \d+, is open\.\n\nNext: computer_observe with window 100 reads it\.$/);
  assert.doesNotMatch(cleared, /What changed in window 101/);
  const again = await tool("computer_observe", { box: box.name, window: 101 });
  assert.match(text(again), /has no window 101|Window 101 has closed/);
  const typed = await tool("computer_type", { box: box.name, window: 101, text: "x" });
  assert.ok(isError(typed));
});

test("on Windows, a chord with a modifier goes through the real keyboard at once, to its window brought to the front, as Cua's background chord reaches the app as the bare key; a plain key stays in the background", async (t) => {
  const desktopKind = FAKE_KINDS.find((kind) => kind.capabilities.displays.length)!;
  const windowsDesktop: BoxKind = { ...desktopKind, id: "windows-desktop", label: "Windows desktop", capabilities: { ...desktopKind.capabilities, os: "windows", enrol: false } };
  const { harness, box, tool, file } = await desktopBox({ kind: windowsDesktop });
  t.after(() => harness.lifecycle.dispose());
  await tool("computer_observe", { box: box.name, window: 100 });

  const presses = () => readDesktop(file).calls.filter((call) => call.tool === "press_key").map((call) => [call.args.key, call.args.delivery_mode]);
  assert.match(text(await tool("computer_type", { box: box.name, window: 100, keys: "ctrl+a" })), /^Pressed ctrl\+a in window 100, with the real keyboard, its window brought to the front\./);
  assert.match(text(await tool("computer_act", { box: box.name, action: "key", window: 100, keys: "shift+Left" })), /^Pressed shift\+Left in window 100, with the real keyboard/);
  assert.match(text(await tool("computer_type", { box: box.name, window: 100, keys: "Return" })), /^Pressed Return in window 100\./);
  assert.deepEqual(presses(), [["a", "foreground"], ["Left", "foreground"], ["Return", "background"]], "no background try for a chord");
  // Each chord's window came to the front first, and stays there, so what is typed next reaches it.
  assert.deepEqual(readDesktop(file).calls.filter((call) => call.tool === "bring_to_front").map((call) => call.args), [{ pid: 5000, window_id: 100 }, { pid: 5000, window_id: 100 }]);
});

test("on Windows, computer_windows and computer_launch give a window with no title one, so Cua lists and reads it, and say so (#365)", async (t) => {
  // The backend's namer, as the box's helper is: a moment later, it titles each window on screen that has none.
  let file = "";
  let asked = 0;
  let running = 0;
  let most = 0;
  const nameWindows = async () => {
    asked++;
    most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 150));
    running--;
    const named: { id: number; title: string }[] = [];
    editDesktop(file, (desktop) => {
      for (const window of desktop.windows) {
        if (window.title || window.menuOf !== undefined || !window.onScreen) continue;
        window.title = `${window.app} (untitled)`;
        named.push({ id: window.id, title: window.title });
      }
    });
    return named;
  };
  const desktopKind = FAKE_KINDS.find((kind) => kind.capabilities.displays.length)!;
  const windowsDesktop: BoxKind = { ...desktopKind, id: "windows-desktop", label: "Windows desktop", capabilities: { ...desktopKind.capabilities, os: "windows", enrol: false } };
  const started = await desktopBox({ kind: windowsDesktop, computer: { nameWindows, launchWaitMs: 2_000 } });
  const { harness, box, tool } = started;
  file = started.file;
  t.after(() => harness.lifecycle.dispose());
  let untitled = 0;
  editDesktop(file, (desktop) => {
    desktop.untitledUnlisted = true;
    untitled = desktop.nextWindow++;
    desktop.windows.push({ id: untitled, pid: desktop.nextPid++, app: "gpui-example", title: "", x: 50, y: 50, width: 640, height: 480, onScreen: true });
  });

  // computer_windows answers at once with Cua's list, and names in the background, one namer at a time.
  const first = await Promise.all([tool("computer_windows", { box: box.name }), tool("computer_windows", { box: box.name })]);
  for (const listed of first) assert.doesNotMatch(text(listed), new RegExp(`window ${untitled}|BB Box gave`));
  assert.equal(most, 1, "one namer at a time");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const listed = text(await tool("computer_windows", { box: box.name }));
  assert.match(listed, new RegExp(`\\n- window ${untitled}: gpui-example "gpui-example \\(untitled\\)", 640 by 480\\n`));
  assert.match(listed, new RegExp(`\\n\\nBB Box gave window ${untitled} the title "gpui-example \\(untitled\\)", as it had none, and Cua on Windows reaches only windows with a title\\.\\n\\nNext:`));
  assert.match(text(await tool("computer_observe", { box: box.name, window: untitled })), new RegExp(`^Window ${untitled}: gpui-example "gpui-example \\(untitled\\)"`));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.doesNotMatch(text(await tool("computer_windows", { box: box.name })), /BB Box gave/, "said once, and a title the window has is left alone");
  // Within 15 s, the namer runs again only when Cua's window list changed. Each check waits for the namer before to end.
  await new Promise((resolve) => setTimeout(resolve, 300));
  let calls = asked;
  await tool("computer_windows", { box: box.name });
  assert.equal(asked, calls, "the same windows: not again");
  await new Promise((resolve) => setTimeout(resolve, 300));
  editDesktop(file, (desktop) => {
    desktop.windows.push({ id: desktop.nextWindow++, pid: desktop.nextPid++, app: "notes", title: "Notes", x: 0, y: 0, width: 300, height: 200, onScreen: true });
  });
  calls = asked;
  await tool("computer_windows", { box: box.name });
  assert.equal(asked, calls + 1, "a window more: again");

  // An app whose window has no title, launched: Cua lists it once it has one.
  const launched = text(await tool("computer_launch", { box: box.name, app: "untitled" }));
  assert.match(launched, /^Opened untitled\. Its window:\n- window \d+: untitled "untitled \(untitled\)", 640 by 480\n\nBB Box gave window \d+ the title "untitled \(untitled\)", as it had none, and Cua on Windows reaches only windows with a title\./);
  const before = asked;
  await tool("computer_observe", { box: box.name, window: untitled });
  assert.equal(asked, before, "only computer_windows and computer_launch name windows");
});

test("a dialog that closes a moment after its button is clicked says it closed, not that nothing changed or that it could not be read", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  // As a GTK dialog, whose read just after the click finds it unchanged; then as on Windows, whose read of it fails.
  for (const unreadable of [false, true]) {
    editDesktop(file, (desktop) => {
      desktop.closesLate = true;
      desktop.closingUnreadable = unreadable;
    });
    const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
    text(await tool("computer_act", { box: box.name, action: "click", ref: refOf(tree, '"Clear all"') }));
    const dialog = text(await tool("computer_windows", { box: box.name })).match(/window (\d+): tasks "Clear all tasks\?"/)![1]!;
    const read = text(await tool("computer_observe", { box: box.name, window: Number(dialog) }));
    const cleared = text(await tool("computer_act", { box: box.name, action: "click", ref: refOf(read, '"Clear"') }));
    assert.match(cleared, new RegExp(`\\n\\nWindow ${dialog} closed\\. Its app's window 100: tasks "Tasks", \\d+ by \\d+, is open\\.\\n\\nNext: computer_observe with window 100 reads it\\.$`), cleared);
    assert.doesNotMatch(cleared, /Nothing changed|could not read/);
  }
  // An action that changes nothing, in a window that stays, still says so.
  const after = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const started = Date.now();
  const unchanged = text(await tool("computer_act", { box: box.name, action: "scroll", ref: refOf(after, '"Clear all"'), direction: "down" }));
  assert.match(unchanged, /Nothing changed in window 100's tree\./);
  assert.ok(Date.now() - started >= 250, "after a look at the windows 250 ms later");
});

test("pixels count only against the agent's latest image of the window or the desktop", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());

  const blind = await tool("computer_act", { box: box.name, action: "click", window: 100, x: 745, y: 140 });
  assert.equal(isError(blind), true);
  assert.match(text(blind), /^You have no current image of window 100, so BB Box cannot tell what x and y mean\.\n\nNext: computer_screenshot with window 100/);

  const shot = await tool("computer_screenshot", { box: box.name, window: 100 });
  assert.match(text(shot), /^window 100: tasks "Tasks", 800 by 600\. Image 800x600 of window 800x600, scale 1; x and y are image pixels\./);
  assert.equal(imageOf(shot)?.mimeType, "image/png");
  const outside = await tool("computer_act", { box: box.name, action: "click", window: 100, x: 800, y: 10 });
  assert.match(text(outside), /x and y must be inside the image of window 100: x from 0 to 799, y from 0 to 599\./);
  // Task 3's Delete button.
  const clicked = text(await tool("computer_act", { box: box.name, action: "click", window: 100, x: 745, y: 140 }));
  assert.match(clicked, /^Clicked \(745, 140\) in window 100\. Image 800x600 of window 800x600, scale 1; x and y are image pixels\./);
  assert.match(clicked, /- \[e\d+\] list item "Task 3"/);

  // The window grows: the next read finds the image no longer fits.
  editDesktop(file, (desktop) => {
    desktop.windows[0]!.width = 900;
  });
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  assert.match(tree, /Window 100 changed size, so your last image of it no longer applies\./);
  assert.match(text(await tool("computer_act", { box: box.name, action: "click", window: 100, x: 745, y: 100 })), /^You have no current image of window 100/);

  const desktop = await tool("computer_screenshot", { box: box.name });
  assert.match(text(desktop), /^The desktop\. Image 1568x882 of screen 1920x1080, scale 0\.817; x and y are image pixels\. Give window "desktop" with them\./);
  assert.match(
    text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 784, y: 441 })),
    /^Clicked \(784, 441\) on the desktop, \(960, 540\) on the screen\. Image 1568x882 of screen 1920x1080, scale 0\.817; x and y are image pixels\.\n\nNo window opened, closed or changed and nothing changed in the tree of window 100, which is under that point\./,
  );
  const click = lastCall(file, "click");
  assert.deepEqual(click?.args, { x: 784, y: 441, scope: "desktop", button: "left", count: 1, delivery_mode: "foreground" }, "Cua maps the desktop's pixels to the screen itself");
  assert.match(text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 784, y: 441 })), /^Clicked \(784, 441\) on the desktop, \(960, 540\) on the screen\./, "an image serves for more than one click");

  const launched = text(await tool("computer_launch", { box: box.name, app: "wide" }));
  const wide = Number(/window (\d+): wide/.exec(launched)?.[1]);
  const big = await tool("computer_screenshot", { box: box.name, window: wide });
  assert.match(text(big), /Image 1568x78 of window 4000x200, scale 0\.392; x and y are image pixels\./, "no image is longer than 1568 pixels");
  const observed = text(await tool("computer_observe", { box: box.name, window: wide, screenshot: true }));
  assert.match(observed, /\n\nImage 1568x78 of window 4000x200, scale 0\.392; x and y are image pixels\./);
});

test("a click on an element the desktop cannot click as an element goes to the element's centre (048)", async (t) => {
  const { harness, box, file, tool } = await desktopBox({ computer: { launchWaitMs: 2_000 } });
  t.after(() => harness.lifecycle.dispose());
  editDesktop(file, (desktop) => {
    desktop.wayland = true;
    desktop.windows[0]!.noActions = true;
  });
  /** The clicks and reads sent since call `from`. */
  const sent = (from: number) =>
    readDesktop(file)
      .calls.slice(from)
      .filter(({ tool }) => tool === "click" || tool === "get_window_state")
      .map(({ tool, args }) => (tool === "click" ? `click ${args.x === undefined ? "element" : `(${String(args.x)}, ${String(args.y)})`} ${String(args.delivery_mode)}` : `read${args.include_screenshot ? " with image" : ""}`));

  // With no image of the window in this session, BB Box reads it with one first.
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const deleteThree = refOf(tree, 'push button "Delete Task 3"');
  const deleteTwo = refOf(tree, 'push button "Delete Task 2"');
  let from = readDesktop(file).calls.length;
  const clicked = text(await tool("computer_act", { box: box.name, action: "click", ref: deleteThree }));
  assert.match(
    clicked,
    new RegExp(`^Clicked ${deleteThree} \\(push button 'Delete Task 3'\\) at its centre, with the real pointer \\(the desktop's focus may have moved\\)\\. The desktop could not click it as an element, so BB Box clicked where it is drawn\\.`),
  );
  assert.match(clicked, /- \[e\d+\] list item "Task 3"/);
  assert.deepEqual(readDesktop(file).tasks["100"], ["Task 1", "Task 2"]);
  // Its frame, (800, 225) on the screen and 90 by 30, is (745, 140) in the window at (100, 100).
  assert.deepEqual(sent(from).slice(0, 4), ["click element background", "read with image", "click (745, 140) background", "click (745, 140) foreground"]);

  // With an image of the window in this session, it clicks at once.
  await tool("computer_screenshot", { box: box.name, window: 100 });
  from = readDesktop(file).calls.length;
  assert.match(text(await tool("computer_act", { box: box.name, action: "double_click", ref: deleteTwo })), new RegExp(`^Double-clicked ${deleteTwo} \\(push button 'Delete Task 2'\\) at its centre,`));
  assert.deepEqual(sent(from).slice(0, 3), ["click element background", "click (745, 100) background", "click (745, 100) foreground"]);
  assert.deepEqual(lastCall(file, "click")?.args, { pid: 5000, window_id: 100, x: 745, y: 100, button: "left", count: 2, delivery_mode: "foreground" });

  // The pixels are those of Cua's image of the window, which is smaller than a wide window.
  const launched = text(await tool("computer_launch", { box: box.name, app: "wide" }));
  const wide = Number(/window (\d+): wide/.exec(launched)?.[1]);
  const whole = refOf(text(await tool("computer_observe", { box: box.name, window: wide })), 'frame "wide"');
  assert.match(text(await tool("computer_act", { box: box.name, action: "right_click", ref: whole })), new RegExp(`^Right-clicked ${whole} \\(frame 'wide'\\) at its centre,`));
  assert.deepEqual(lastCall(file, "click")?.args, { pid: 5001, window_id: wide, x: 784, y: 39, button: "right", count: 1, delivery_mode: "foreground" });
});

test("an element's frame in its window's own pixels, as a GTK 3 app on Wayland gives it, is put on the screen (048)", async (t) => {
  const { harness, box, file, tool } = await desktopBox({ computer: { launchWaitMs: 2_000 }, kind: FAKE_WAYLAND_KIND });
  t.after(() => harness.lifecycle.dispose());
  editDesktop(file, (desktop) => {
    desktop.wayland = true;
    desktop.windows[0]!.noActions = true;
    desktop.windows[0]!.ownFrames = true;
  });
  await tool("computer_screenshot", { box: box.name, window: 100 });
  const deleteThree = refOf(text(await tool("computer_observe", { box: box.name, window: 100 })), 'push button "Delete Task 3"');
  assert.match(text(await tool("computer_act", { box: box.name, action: "click", ref: deleteThree })), new RegExp(`^Clicked ${deleteThree} \\(push button 'Delete Task 3'\\) at its centre,`));
  // Its frame, (700, 125) and 90 by 30 in the window, is where it is drawn.
  assert.deepEqual(lastCall(file, "click")?.args, { pid: 5000, window_id: 100, x: 745, y: 140, button: "left", count: 1, delivery_mode: "foreground" });
  assert.deepEqual(readDesktop(file).tasks["100"], ["Task 1", "Task 2"]);
});

test("an element partly above its window on an X11 desktop keeps its frame on the screen (048)", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  editDesktop(file, (desktop) => {
    desktop.windows[0]!.olderTasks = true;
  });
  await tool("computer_screenshot", { box: box.name });
  // Its frame, (120, 90) and 200 by 40 on the screen, starts above the window
  // at (100, 100). Read as the window's own pixels, it would lie wholly inside
  // the window, over Task 2, at (300, 210) on the screen.
  const menu = text(await tool("computer_act", { box: box.name, action: "right_click", window: "desktop", x: 245, y: 172 }));
  assert.match(menu, /\n\nOpened a context menu on list item 'Task 2' \(window 101\):\n/);
});

test("computer_launch on Wayland gives the window the compositor lists, not an earlier entry Cua cannot act on (#737)", async (t) => {
  const { harness, box, file, tool } = await desktopBox({ computer: { launchWaitMs: 2_000 }, kind: FAKE_WAYLAND_KIND });
  t.after(() => harness.lifecycle.dispose());
  editDesktop(file, (desktop) => {
    desktop.wayland = true;
  });
  const launched = text(await tool("computer_launch", { box: box.name, app: "early" }));
  assert.match(launched, /^Opened early\. Its window:\n- window (\d+): early "Untitled 1 - Early \[early\]", 640 by 480\n\nNext: computer_observe with window \1/);
  assert.doesNotMatch(launched, /142278656/);
});

test("computer_launch asks again while Windows' shell cannot look an app's name up yet, as just after a box starts, and gives up after a while", async (t) => {
  const { harness, box, file, tool } = await desktopBox({ computer: { launchWaitMs: 500, lookupWaitMs: 5_000 } });
  t.after(() => harness.lifecycle.dispose());
  editDesktop(file, (desktop) => {
    desktop.lookupBusy = 2;
  });
  assert.match(text(await tool("computer_launch", { box: box.name, app: "tasks" })), /^Opened tasks\. Its window:\n- window 101: tasks "Tasks"/);
  // Busy for longer than the wait: Cua's answer, as before.
  editDesktop(file, (desktop) => {
    desktop.lookupBusy = 100;
  });
  const busy = await tool("computer_launch", { box: box.name, app: "tasks" });
  assert.equal(isError(busy), true);
  assert.match(text(busy), /temporarily unavailable: Windows did not respond to the shell:AppsFolder query within 4s/);
});

test("computer_launch opens apps and URLs and says which windows opened", async (t) => {
  const { harness, box, tool } = await desktopBox({ computer: { launchWaitMs: 500, pageWaitMs: 1_500 } });
  t.after(() => harness.lifecycle.dispose());
  assert.match(text(await tool("computer_launch", { box: box.name, app: "tasks" })), /^Opened tasks\. Its window:\n- window 101: tasks "Tasks", 800 by 600\n\nNext: computer_observe with window 101/);
  assert.match(text(await tool("computer_launch", { box: box.name, app: "mousepad" })), /^Opened mousepad\. Its window:\n- window 102: mousepad "mousepad", 640 by 480/);

  // A browser's window is untitled until its page loads.
  const page = text(await tool("computer_launch", { box: box.name, url: "https://example.com/" }));
  assert.match(page, /^Opened https:\/\/example\.com\/\. Its window:\n- window 103: browser "Welcome to example\.com - Browser", 1280 by 800\n\nNext: computer_observe with window 103/);
  // In a browser already open, the title is the URL until the page loads, as Chrome's is.
  const reused = text(await tool("computer_launch", { box: box.name, url: "https://example.org/" }));
  assert.match(reused, /^Opened https:\/\/example\.org\/ in a window that was already open:\n- window 103: browser "Welcome to example\.org - Browser", 1280 by 800\n\nNext/);
  const slow = text(await tool("computer_launch", { box: box.name, url: "https://example.net/slow" }));
  assert.match(slow, /^Opened https:\/\/example\.net\/slow in a window that was already open:\n- window 103: browser "example\.net\/slow - Browser", 1280 by 800\n\nThe page may still be loading, or it has no title of its own: its window's title is still "example\.net\/slow - Browser"\./);

  // Cua's advice names its own tools, which the agent does not have.
  const missing = await tool("computer_launch", { box: box.name, app: "missing" });
  assert.equal(isError(missing), true);
  assert.equal(
    text(missing),
    "BB Box could not open missing: 'missing' is not an executable on PATH and matches no installed .desktop application. Apps installed in the box: Browser, Editor, Tasks, Wide.\n\n" +
      "Next: Give app as one of these names, or the path of a program in the box.",
  );
  assert.match(text(await tool("computer_launch", { box: box.name })), /^Give app or url, not both and not neither\./);
  // The hint names the app's window on screen, not a helper's off screen (#219).
  const textedit = text(await tool("computer_launch", { box: box.name, app: "textedit" }));
  const own = /window (\d+): TextEdit "Untitled"/.exec(textedit)?.[1];
  assert.match(textedit, /window \d+: CursorUIViewService, 40 by 40, not on screen/);
  assert.match(textedit, new RegExp(`Next: computer_observe with window ${own} reads it\\.`));
});

test("computer_launch of a single-instance app already open, which opens no new window, brings the app's window to the front", async (t) => {
  const { harness, box, file, tool } = await desktopBox({ computer: { launchWaitMs: 2_000 } });
  t.after(() => harness.lifecycle.dispose());
  const opened = text(await tool("computer_launch", { box: box.name, app: "editor" }));
  const id = Number(/window (\d+): editor "Untitled 1 - Editor"/.exec(opened)?.[1]);
  const pid = readDesktop(file).windows.find((window) => window.id === id)!.pid;

  // Cua hands the launch to the editor over D-Bus, which shows a new document in its window.
  const again = await tool("computer_launch", { box: box.name, app: "Editor" });
  assert.equal(isError(again), false);
  assert.equal(
    text(again),
    `Editor was already open, and opening it again opened no new window. BB Box brought its window to the front:\n- window ${id}: editor "Untitled 2 - Editor", 640 by 480\n\n` +
      `Its title was "Untitled 1 - Editor" before, so it may show a new document.\n\nNext: computer_observe with window ${id} reads it.`,
  );
  assert.deepEqual(lastCall(file, "bring_to_front")?.args, { pid, window_id: id });
  assert.equal(readDesktop(file).windows.filter((window) => window.app === "editor").length, 1);
});

test("computer_launch on macOS opens Finder, which always runs, in a new window, apps outside the folders Cua looks in by their bundle IDs, and an app open already by bringing its window forward (#712)", async (t) => {
  const kind: BoxKind = { ...FAKE_KINDS[1]!, id: "macos-desktop", label: "macOS desktop", capabilities: { ...FAKE_KINDS[1]!.capabilities, os: "macos" } };
  const { harness, box, file, tool } = await desktopBox({ computer: { launchWaitMs: 5_000 }, kind });
  t.after(() => harness.lifecycle.dispose());
  editDesktop(file, (desktop) => {
    desktop.mac = true;
  });
  const launched = () => lastCall(file, "launch_app")?.args;

  // Finder opens a window only for a folder: a launch opens one at home, and not another process's window that came with it.
  const opened = text(await tool("computer_launch", { box: box.name, app: "Finder" }));
  const home = Number(/window (\d+)/.exec(opened)?.[1]);
  assert.match(opened, /^Opened Finder\. Its window:\n- window (\d+): Finder "box", 640 by 480\n\nNext: computer_observe with window \1 reads it\.$/);
  assert.deepEqual(launched(), { bundle_id: "com.apple.finder", urls: ["~"] });
  // Launched again, by path, it opens none, as its window shows home already: that window, brought forward, within 3 s, not 5.
  const finderBegan = Date.now();
  const finderAgain = text(await tool("computer_launch", { box: box.name, app: "/System/Library/CoreServices/Finder.app" }));
  assert.ok(Date.now() - finderBegan < 4_000);
  assert.equal(
    finderAgain,
    `/System/Library/CoreServices/Finder.app was already open, and opening it again opened no new window. BB Box brought its window to the front:\n- window ${home}: Finder "box", 640 by 480\n\nNext: computer_observe with window ${home} reads it.`,
  );
  assert.deepEqual(launched(), { bundle_id: "com.apple.finder", urls: ["~"] });
  assert.equal(lastCall(file, "bring_to_front")?.args.window_id, home);
  assert.equal(readDesktop(file).windows.filter((window) => window.app === "Finder").length, 1);
  // With its window gone to another folder, a launch opens a new one at home, which shows a little after the launch.
  editDesktop(file, (desktop) => {
    desktop.windows.find((window) => window.id === home)!.title = "Documents";
  });
  assert.match(text(await tool("computer_launch", { box: box.name, app: "Finder" })), /^Opened Finder\. Its window:\n- window \d+: Finder "box", 640 by 480\n/);

  // Cua finds no Archive Utility by name, in /System/Library/CoreServices; list_apps gives its bundle ID.
  assert.match(text(await tool("computer_launch", { box: box.name, app: "archive utility" })), /^Opened archive utility\. Its window:\n- window \d+: Archive Utility "Archive Utility"/);
  assert.deepEqual(launched(), { bundle_id: "com.apple.archiveutility" });
  // Cua takes no path on macOS: the bundle ID of the app at that path.
  const calculator = text(await tool("computer_launch", { box: box.name, app: "/System/Applications/Calculator.app/" }));
  const id = Number(/window (\d+): Calculator "Calculator"/.exec(calculator)?.[1]);
  assert.deepEqual(launched(), { bundle_id: "com.apple.calculator" });

  // Launched again, Calculator opens no window: its own, brought forward, without waiting for a new one.
  const began = Date.now();
  const again = text(await tool("computer_launch", { box: box.name, app: "calculator" }));
  assert.ok(Date.now() - began < 2_000);
  assert.equal(
    again,
    `calculator was already open, and opening it again opened no new window. BB Box brought its window to the front:\n- window ${id}: Calculator "Calculator", 640 by 480\n\nNext: computer_observe with window ${id} reads it.`,
  );
  assert.equal(lastCall(file, "bring_to_front")?.args.window_id, id);

  const missing = await tool("computer_launch", { box: box.name, app: "Nope" });
  assert.equal(isError(missing), true);
  assert.match(text(missing), /^BB Box could not open Nope: No installed macOS app found for name 'Nope'\. Apps installed in the box: Archive Utility, Calculator, Finder, TextEdit\./);
});

test("a web page's runs of text are one line each, and the limit counts every line shown", async (t) => {
  const { harness, box, tool } = await desktopBox({ computer: { launchWaitMs: 2_000 } });
  t.after(() => harness.lifecycle.dispose());
  const opened = text(await tool("computer_launch", { box: box.name, url: "https://example.com/" }));
  const id = Number(/window (\d+): browser/.exec(opened)?.[1]);

  const page = text(await tool("computer_observe", { box: box.name, window: id }));
  assert.match(page, new RegExp(`^Window ${id}: browser "Welcome to example\\.com - Browser", 1280 by 800\\. 65 elements, 128 lines\\.\n`));
  assert.match(page, /\n {4}- heading = "Welcome"\n {4}- static = "The quick brown fox jumps over the lazy dog\."\n {4}- \[e\d+\] link "Read more" \[actions=\[click\]\]\n {4}- static = "Hello world"\n {4}- \[e\d+\] link "" \[actions=\[click\]\]\n {4}- \[e\d+\] list "Results"\n/);
  assert.match(page, /- \[e\d+\] list item ""\n {8}- static = "Result 60"\n/);
  assert.doesNotMatch(page, /\uFFFC/, "names made only of object replacement characters are noise");
  assert.doesNotMatch(page, /Partial/);
  assert.match(page, /Next: .*This tree is large: pass query to see only the lines you need\./);

  const limited = text(await tool("computer_observe", { box: box.name, window: id, limit: 50 }));
  assert.match(limited, /Partial: showing 50 of 128 lines \(26 of 65 elements\); 78 lines cut\. Pass query to see only the lines you need, or a larger limit \(at most 2000\)\./);
  assert.equal(limited.split("\n\n")[1]!.split("\n").length, 50);
  assert.doesNotMatch(limited, /This tree is large/);

  const queried = text(await tool("computer_observe", { box: box.name, window: id, query: "result 7" }));
  assert.match(queried, /1 line matches "result 7", shown with their ancestors\./);
  assert.match(queried, /\n {6}- \[e\d+\] list item ""\n {8}- static = "Result 7"\n\nNext/);
});

test("a text area keeps its reference when typing into it renames its document", async (t) => {
  const { harness, box, file, tool } = await desktopBox({ computer: { launchWaitMs: 2_000 } });
  t.after(() => harness.lifecycle.dispose());
  const opened = text(await tool("computer_launch", { box: box.name, app: "editor" }));
  const id = Number(/window (\d+): editor "Untitled 1 - Editor"/.exec(opened)?.[1]);
  const tree = text(await tool("computer_observe", { box: box.name, window: id }));
  const area = refOf(tree, 'text "" value=""');

  const typed = text(await tool("computer_type", { box: box.name, ref: area, text: "Hello" }));
  assert.match(typed, new RegExp(`^Typed 5 characters into ${area} \\(text\\)\\.`));
  assert.match(typed, /The window's title is now "\*Untitled 1 - Editor"\./);
  assert.match(typed, new RegExp(`${area} now reads: \\[${area}\\] text "Hello" value="Hello"`));
  assert.equal(lastCall(file, "type_text")?.args.delivery_mode, "background");

  // The text area is named after its text, as Mousepad's is: the reference follows it through its own rename.
  const again = text(await tool("computer_type", { box: box.name, ref: area, text: " world" }));
  assert.match(again, new RegExp(`^Typed 6 characters into ${area} \\(text 'Hello'\\)\\.`));
  assert.match(again, new RegExp(`${area} now reads: \\[${area}\\] text "Hello world" value="Hello world"`));
  assert.match(text(await tool("computer_observe", { box: box.name, window: id })), new RegExp(`- \\[${area}\\] text "Hello world" value="Hello world"`));
  assert.deepEqual(readDesktop(file).fields[id], "Hello world");
});

test("on Linux, text typed after a key chord or a double-click in the window goes through the real keyboard, as Cua's background typing leaves a selection in place", async (t) => {
  const { harness, box, file, tool } = await desktopBox({ computer: { launchWaitMs: 2_000 } });
  t.after(() => harness.lifecycle.dispose());
  const opened = text(await tool("computer_launch", { box: box.name, app: "editor" }));
  const id = Number(/window (\d+): editor "Untitled 1 - Editor"/.exec(opened)?.[1]);
  const area = refOf(text(await tool("computer_observe", { box: box.name, window: id })), 'text "" value=""');
  const modes = () => readDesktop(file).calls.filter((call) => call.tool === "type_text").map((call) => call.args.delivery_mode);

  await tool("computer_type", { box: box.name, ref: area, text: "one" });
  await tool("computer_type", { box: box.name, window: id, keys: "ctrl+a" });
  assert.match(text(await tool("computer_type", { box: box.name, ref: area, text: "two" })), /^Typed 3 characters into .*, with the real keyboard/);
  await tool("computer_type", { box: box.name, window: id, text: "three" });
  await tool("computer_act", { box: box.name, action: "double_click", ref: area });
  await tool("computer_type", { box: box.name, window: id, text: "four" });
  // A click ends a selection.
  await tool("computer_act", { box: box.name, action: "double_click", ref: area });
  await tool("computer_act", { box: box.name, action: "click", ref: area });
  await tool("computer_type", { box: box.name, ref: area, text: "five" });
  assert.deepEqual(modes(), ["background", "foreground", "background", "foreground", "background"]);
});

test("an action on a reference is refused once when its element was renamed where the agent did not see it", async (t) => {
  const { harness, box, file, tool } = await desktopBox({ computer: { launchWaitMs: 2_000 } });
  t.after(() => harness.lifecycle.dispose());
  const opened = text(await tool("computer_launch", { box: box.name, app: "editor" }));
  const id = Number(/window (\d+): editor "Untitled 1 - Editor"/.exec(opened)?.[1]);
  const tree = text(await tool("computer_observe", { box: box.name, window: id }));
  const tab = refOf(tree, 'page tab "Untitled 1"');
  const area = refOf(tree, 'text "" value=""');

  // The document changes. An action's list of changes shows the new names, so the agent has seen them.
  editDesktop(file, (desktop) => {
    desktop.fields[id] = "Draft";
    desktop.windows.find((window) => window.id === id)!.title = "*Untitled 1 - Editor";
  });
  const clicked = text(await tool("computer_act", { box: box.name, action: "click", ref: tab }));
  assert.match(clicked, new RegExp(`^Clicked ${tab} \\(page tab 'Untitled 1'\\)\\.`));
  assert.match(clicked, new RegExp(`\\n~ \\[${area}\\] text "Draft" value="Draft"`));
  assert.match(text(await tool("computer_type", { box: box.name, ref: area, text: "!" })), new RegExp(`^Typed 1 character into ${area} \\(text 'Draft'\\)\\.`));

  // It changes again, and only an image shows it: the reads behind it carry the reference to the renamed element.
  editDesktop(file, (desktop) => {
    desktop.fields[id] = "Notes";
  });
  await tool("computer_screenshot", { box: box.name, window: id });
  const refused = await tool("computer_type", { box: box.name, ref: area, text: "?" });
  assert.equal(isError(refused), true);
  assert.equal(
    text(refused),
    `${area} is now text 'Notes', but BB Box last showed it as text 'Draft!', so nothing was done.\n\nNext: Act on ${area} again if it is the one you want; otherwise call computer_observe.`,
  );
  assert.equal(readDesktop(file).fields[id], "Notes");
  assert.match(text(await tool("computer_type", { box: box.name, ref: area, text: "?" })), new RegExp(`^Typed 1 character into ${area} \\(text 'Notes'\\)\\.`));
  assert.equal(readDesktop(file).fields[id], "Notes?");
});

test("a button in a list whose rows all changed does not keep the old row's reference", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  editDesktop(file, (desktop) => {
    desktop.windows[0]!.plainButtons = true;
  });
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const first = /list item "Task 1"\n\s+- \[(e\d+)\] push button "Delete"/.exec(tree)?.[1];
  assert.ok(first, tree);
  const field = refOf(tree, '"New task"');

  // Another folder, say: the list's rows change, and another action reads the window again.
  editDesktop(file, (desktop) => {
    desktop.tasks["100"] = ["Invoice 7", "Invoice 8", "Invoice 9"];
  });
  await tool("computer_type", { box: box.name, ref: field, text: "x" });
  const clicked = await tool("computer_act", { box: box.name, action: "click", ref: first });
  assert.equal(isError(clicked), true);
  assert.equal(text(clicked), `${first} (push button 'Delete') is no longer on screen.\n\nNext: computer_observe reads the window as it is now, with new references.`);
  assert.deepEqual(readDesktop(file).tasks["100"], ["Invoice 7", "Invoice 8", "Invoice 9"]);
});

test("an action on the desktop says which windows opened, closed or changed, or suggests a screenshot", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const shot = text(await tool("computer_screenshot", { box: box.name }));
  assert.match(shot, /^The desktop\. Image 1568x882 of screen 1920x1080, scale 0\.817;/);

  // The Clear all button of window 100, at (850, 640) on the screen.
  const opened = text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 694, y: 523 }));
  assert.match(opened, /^Clicked \(694, 523\) on the desktop, \(850, 640\) on the screen\. Image 1568x882 of screen 1920x1080, scale 0\.817; x and y are image pixels\./);
  assert.match(opened, /\n\nA modal dialog "Clear all tasks\?", window 101, is open over this window\./);
  assert.match(opened, /\n\nWindows that changed \(\+ opened, - closed, ~ changed\):\n\+ window 101: tasks "Clear all tasks\?", 300 by 150\n\nNext: /);
  assert.match(opened, /computer_observe with window 101 reads it\./);

  // The dialog's Cancel button.
  const closed = text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 302, y: 339 }));
  assert.match(closed, /Windows that changed \(\+ opened, - closed, ~ changed\):\n- window 101: tasks "Clear all tasks\?", 300 by 150/);

  // A context menu is missing from the window list, but not from the tree of the window it opened over.
  // Task 3, at (400, 240) on the screen.
  const menu = text(await tool("computer_act", { box: box.name, action: "right_click", window: "desktop", x: 327, y: 196 }));
  assert.match(menu, /\n\nOpened a context menu on list item 'Task 3' \(window 102\):\n- \[e\d+\] menu ""\n {2}- \[e\d+\] menu item "Rename"/);
  assert.match(menu, /Next: Act on its items by reference\. To close it, press Escape with computer_type and window 102\.$/);
  assert.doesNotMatch(menu, /Nothing changed|Windows that changed|No window opened/);
  assert.match(text(await tool("computer_observe", { box: box.name, window: 100 })), /\n\nThe context menu on list item 'Task 3', window 102, is open over this window\.\n\nNext/);

  // A menu never becomes the active window: its keys go to the desktop, where it has the focus.
  const escaped = text(await tool("computer_type", { box: box.name, window: 102, keys: "Escape" }));
  assert.equal(
    escaped,
    "Pressed Escape with the real keyboard, for the context menu on list item 'Task 3' (window 102).\n\n" +
      "Closed the context menu on list item 'Task 3' (window 102).\n\nNext: computer_observe with window 100 reads the window it was open over.",
  );
  assert.deepEqual(lastCall(file, "press_key")?.args, { scope: "desktop", key: "Escape", modifiers: [], delivery_mode: "foreground" });
  const gone = await tool("computer_type", { box: box.name, window: 102, keys: "Escape" });
  assert.equal(isError(gone), true);
  assert.match(text(gone), /^Box .* has no window 102\./);

  // By reference, after reads that made the window's earlier tokens stale.
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const byRef = text(await tool("computer_act", { box: box.name, action: "right_click", ref: refOf(tree, 'list item "Task 2"') }));
  assert.match(byRef, /\n\nOpened a context menu on list item 'Task 2' \(window 103\):\n- \[e\d+\] menu ""/);
  assert.doesNotMatch(byRef, /Nothing changed/);
  const desktopKey = text(await tool("computer_act", { box: box.name, action: "key", keys: "Escape", window: "desktop" }));
  assert.match(desktopKey, /^Pressed Escape with the real keyboard, into whatever has the focus\.\n\nClosed the context menu on list item 'Task 2' \(window 103\)\./);

  // A menu's items are references.
  const again = text(await tool("computer_act", { box: box.name, action: "right_click", window: "desktop", x: 327, y: 196 }));
  const rename = refOf(again, 'menu item "Rename"');
  const picked = text(await tool("computer_act", { box: box.name, action: "click", ref: rename }));
  assert.match(picked, new RegExp(`^Clicked ${rename} \\(menu item 'Rename'\\)\\.\\n\\nClosed the context menu on list item 'Task 3' \\(window 104\\)\\.`));

  // When the desktop gives another window's elements for a menu, BB Box says it cannot read the menu's.
  editDesktop(file, (desktop) => {
    desktop.misreadPopups = true;
  });
  const misread = text(await tool("computer_act", { box: box.name, action: "right_click", window: "desktop", x: 327, y: 196 }));
  assert.match(misread, /\n\nOpened a context menu on list item 'Task 3' \(window 105\), whose items BB Box cannot read\.\n\nNext: computer_screenshot with window "desktop" shows it, and computer_act clicks its items by pixels\.$/);
  const unread = await tool("computer_observe", { box: box.name, window: 105 });
  assert.equal(isError(unread), true);
  assert.match(text(unread), /^BB Box cannot read the items of the context menu on list item 'Task 3' \(window 105\): the desktop gives another window's instead\./);
  assert.match(text(await tool("computer_type", { box: box.name, window: 105, keys: "Escape" })), /\n\nClosed the context menu on list item 'Task 3' \(window 105\)\./);

  // When its items show in its window's tree instead, as a GTK app's do, BB Box says so, and they are references.
  editDesktop(file, (desktop) => {
    desktop.menusInWindow = true;
  });
  const inWindow = text(await tool("computer_act", { box: box.name, action: "right_click", window: "desktop", x: 327, y: 196 }));
  assert.match(inWindow, /\n\nOpened a context menu on list item 'Task 3' \(window 106\)\. Its items show in window 100's tree below\.\n\nWhat changed in window 100 \(\+ appeared, - went, ~ changed\):\n/);
  assert.match(inWindow, /Next: Act on its items by reference\. To close it, press Escape with computer_type and window 106\. /);
  const item = refOf(inWindow, 'menu item "Delete"');
  assert.match(text(await tool("computer_act", { box: box.name, action: "click", ref: item })), /\n\nClosed the context menu on list item 'Task 3' \(window 106\)\./);

  // Nothing is under (960, 540), and nothing changes.
  const nothing = text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 784, y: 441 }));
  assert.match(nothing, /\n\nNo window opened, closed or changed\. Anything else that changed shows only in pixels\.\n\nNext: computer_screenshot with window "desktop" shows the desktop now\.$/);
});

test("a closed popup is forgotten, so later actions on the desktop do not read its window", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  await tool("computer_screenshot", { box: box.name });
  // Task 3, at (400, 240) on the screen.
  assert.match(text(await tool("computer_act", { box: box.name, action: "right_click", window: "desktop", x: 327, y: 196 })), /Opened a context menu on list item 'Task 3' \(window 101\)/);
  // It closes where BB Box does not see it, as when a person clicks elsewhere.
  editDesktop(file, (desktop) => {
    desktop.windows = desktop.windows.filter((window) => window.menuOf === undefined);
  });
  // Nothing is under (1714, 980) on the screen.
  const away = { box: box.name, action: "click", window: "desktop", x: 1400, y: 800 };
  assert.match(text(await tool("computer_act", away)), /No window opened, closed or changed\./);
  const before = readDesktop(file).calls.length;
  assert.match(text(await tool("computer_act", away)), /No window opened, closed or changed\./);
  const reads = readDesktop(file).calls.slice(before).filter((call) => call.tool === "get_window_state");
  assert.deepEqual(reads, [], "window 100 holds no popup now");
});

test("Cua's cursor overlay on Windows is not listed, and an action on the desktop does not read it", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  // It covers the screen, above the desktop and below the apps' windows.
  editDesktop(file, (desktop) => {
    desktop.windows.unshift({ id: 1, pid: 4000, app: "cua-driver.exe", title: "Cua.AgentCursorOverlay.default", x: 0, y: 0, width: 1920, height: 1080, onScreen: true });
  });
  const windows = text(await tool("computer_windows", { box: box.name }));
  assert.match(windows, /- window 100: tasks "Tasks"/);
  assert.doesNotMatch(windows, /Cua|cua-driver|window 1:/);
  await tool("computer_screenshot", { box: box.name });
  const before = readDesktop(file).calls.length;
  // Only the overlay is under (1714, 980) on the screen.
  assert.match(text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 1400, y: 800 })), /No window opened, closed or changed\./);
  const reads = readDesktop(file).calls.slice(before).filter((call) => call.tool === "get_window_state");
  assert.deepEqual(reads, []);
  const observed = await tool("computer_observe", { box: box.name, window: 1 });
  assert.equal(isError(observed), true);
  assert.match(text(observed), /^Box .* has no window 1\./);
});

test("pixels of the desktop keep their meaning in a new session, and are refused when the screen changed size", async (t) => {
  const { harness, app, box, file, tool } = await desktopBox({ computer: { idleMs: 100 } });
  t.after(() => harness.lifecycle.dispose());
  assert.match(text(await tool("computer_screenshot", { box: box.name })), /^The desktop\. Image 1568x882 of screen 1920x1080, scale 0\.817;/);
  await until("the idle session to close", async () => !app.computer.connected(box.id));

  // A new session has no image of the desktop to map pixels by, so BB Box takes one first.
  // The Clear all button of window 100, at (850, 640) on the screen.
  const opened = text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 694, y: 523 }));
  assert.match(opened, /^Clicked \(694, 523\) on the desktop, \(850, 640\) on the screen\./);
  assert.match(opened, /A modal dialog "Clear all tasks\?", window 101, is open over this window\./);
  const desktop = readDesktop(file);
  assert.equal(desktop.sessions, 2);
  assert.equal(desktop.calls.filter((call) => call.tool === "get_desktop_state").length, 2);

  await until("the idle session to close", async () => !app.computer.connected(box.id));
  editDesktop(file, (changed) => {
    changed.screen = { width: 2560, height: 1440 };
  });
  const refused = await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 694, y: 523 });
  assert.equal(isError(refused), true);
  assert.equal(
    text(refused),
    'The screen changed size since your image of the desktop, so its pixels no longer match.\n\nNext: computer_screenshot with window "desktop" gives a new image of it.',
  );
  assert.equal(lastCall(file, "click")?.args.x, 694, "no second click");
  assert.equal(readDesktop(file).calls.filter((call) => call.tool === "click").length, 1);
  assert.match(text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 694, y: 523 })), /^You have no current image of the desktop/);
});

test("a click on the desktop reads only a small tree under the point, and says when it did not", async (t) => {
  const { harness, box, file, tool } = await desktopBox({ computer: { smallTree: 5 } });
  t.after(() => harness.lifecycle.dispose());
  await tool("computer_screenshot", { box: box.name });

  // The heading of window 100, at (500, 115) on the screen.
  const clicked = text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 408, y: 94 }));
  assert.match(
    clicked,
    /\n\nNo window opened, closed or changed\. BB Box did not read the tree of window 100, which is under that point, as it is too large to read quickly\.\n\nNext: computer_observe with window 100 shows what changed in it, and computer_screenshot with window "desktop" shows the desktop\.$/,
  );
  const reads = readDesktop(file).calls.filter((call) => call.tool === "get_window_state").map((call) => call.args.max_elements);
  assert.equal(reads[0], 5);
  assert.ok(reads.length > 1 && reads.slice(1).every((budget) => budget === 1), `reads: ${reads.join()}`);

  // Once known to be large, its tree is not read at all.
  const calls = readDesktop(file).calls.length;
  await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 408, y: 94 });
  const later = readDesktop(file).calls.slice(calls).filter((call) => call.tool === "get_window_state");
  assert.ok(later.length > 0 && later.every((call) => call.args.max_elements === 1));
});

test("a window a few pixels from another of its app's is moved apart, so that its own tree is read", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  // A second window of the Tasks app, 10 pixels from the first, as a browser places a new window.
  editDesktop(file, (desktop) => {
    const window = { id: desktop.nextWindow++, pid: 5000, app: "tasks", title: "Errands", x: 110, y: 110, width: 800, height: 600, onScreen: true };
    desktop.windows.push(window);
    desktop.tasks[window.id] = ["Post a letter"];
    desktop.fields[window.id] = "";
  });

  const first = text(await tool("computer_observe", { box: box.name, window: 100 }));
  assert.match(first, /list item "Task 1"/);
  assert.doesNotMatch(first, /moved/);

  const second = text(await tool("computer_observe", { box: box.name, window: 101 }));
  assert.match(second, /frame "Errands"/);
  assert.match(second, /list item "Post a letter"/);
  assert.doesNotMatch(second, /Task 1/);
  assert.match(
    second,
    /\n\nBB Box moved window 101 to \(140, 140\) on the screen: it lay within a few pixels of window 100, another window of its app, and the desktop gave that window's tree for both\.\n\nNext:/,
  );
  const moves = () => readDesktop(file).calls.filter((call) => call.tool === "set_window_frame");
  assert.deepEqual(
    moves().map((call) => call.args),
    [{ pid: 5000, window_id: 101, x: 140, y: 140, width: 800, height: 600 }],
  );

  // Its references act in it, and once apart, neither window moves again.
  const added = text(await tool("computer_type", { box: box.name, ref: refOf(second, '"New task"'), text: "Buy stamps" }));
  assert.match(added, /value="Buy stamps"/);
  assert.equal(readDesktop(file).fields[101], "Buy stamps");
  assert.equal(readDesktop(file).fields[100], "");
  await tool("computer_observe", { box: box.name, window: 100 });
  assert.equal(moves().length, 1);

  // A maximised window stays where it is, and the agent is told what to do.
  editDesktop(file, (desktop) => {
    const window = { id: desktop.nextWindow++, pid: 5000, app: "tasks", title: "Shopping", x: 100, y: 100, width: 800, height: 600, onScreen: true, maximised: true };
    desktop.windows.push(window);
    desktop.tasks[window.id] = ["Bread"];
    desktop.fields[window.id] = "";
  });
  const stuck = await tool("computer_observe", { box: box.name, window: 102 });
  assert.ok(isError(stuck));
  assert.equal(
    text(stuck),
    'BB Box cannot read window 102: the desktop gives the tree of window 100, "Tasks", which lies within a few pixels of it, and window 102 would not move, as when it is maximised.\n\nNext: computer_act un-maximises or closes one of the two windows, as a double click on its title bar does, and computer_observe then reads window 102. computer_screenshot with window 102 gives its pixels to act on.',
  );
});

test("while a person holds a desktop the computer tools wait, and afterwards the agent is told to observe", async (t) => {
  const { harness, app, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const add = refOf(tree, '"Add"');

  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  await until("the viewer to join", async () => app.desktops.control.connected(box.id, viewer));

  // A click that takes longer than taking control waits for.
  editDesktop(file, (desktop) => {
    desktop.delays.click = 2_000;
  });
  const slow = tool("computer_act", { box: box.name, action: "click", ref: add });
  await until("the click to reach the driver", async () => readDesktop(file).calls.some((call) => call.tool === "click"));
  const took = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: string | null };
  assert.equal(took.error, null);
  const interrupted = await slow;
  assert.equal(isError(interrupted), true);
  assert.match(text(interrupted), /^A person took control of the box's desktop while this ran, so BB Box closed its session with the driver\. BB Box cannot tell whether it was done\.\n\nNext: computer_take_control takes control back, for when they ask for the work to go on or the thread makes clear they have finished\. computer_observe then reads the window as it is\.$/);
  assert.equal(app.computer.connected(box.id), false);

  const paused = await tool("computer_windows", { box: box.name });
  assert.equal(isError(paused), true);
  assert.equal(text(paused), PAUSED);
  const calls = readDesktop(file).calls.length;

  await harness.behavior.callRpc("handBack", { threadId: THREAD, box: box.name });
  const back = text(await tool("computer_windows", { box: box.name }));
  assert.match(back, new RegExp(`^${RETURNED.replace(/[.;]/g, "\\$&")}\\n\\nWindows on box`));
  assert.equal(readDesktop(file).calls.length, calls + 1, "nothing reached the driver while the person held control");
  assert.doesNotMatch(text(await tool("computer_windows", { box: box.name })), /Control returned/, "the notice comes once");
  assert.match(text(await tool("computer_act", { box: box.name, action: "click", ref: add })), /^BB Box has no reference e\d+/, "references go when a person takes control");
  await session.close();
});

test("computer_take_control takes a desktop back from a person as a hand-back does, and the computer tools work again (038)", async (t) => {
  const { harness, app, world, box, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const already = await tool("computer_take_control", { box: box.name });
  assert.equal(isError(already), false);
  assert.equal(text(already), `You already have control of box ${box.name}'s desktop.`);
  await tool("computer_windows", { box: box.name });

  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  await until("the viewer to join", async () => app.desktops.control.connected(box.id, viewer));
  await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer });
  const rfb = world.backend!.rfb;
  const [relayed] = rfb.connections;
  await session.receive(setDesktopSize(1600, 1000, { id: 7, flags: 0 }));
  await session.receive(Uint8Array.of(4, 1, 0, 0, 0, 0, 0, 0x61));
  await until("the viewer's size and key", async () => rfb.width === 1600 && relayed!.received.at(-1) === 0x61);
  assert.equal(text(await tool("computer_windows", { box: box.name })), PAUSED);

  const took = await tool("computer_take_control", { box: box.name });
  assert.equal(isError(took), false);
  assert.equal(
    text(took),
    `You took control of box ${box.name}'s desktop back. Keys the person held down were let go, and the desktop has the size it had before they took control. It may have changed, and earlier references and images are gone.\n\nNext: computer_windows lists the windows open now, and computer_observe reads one with new references.`,
  );
  assert.deepEqual([rfb.width, rfb.height], [1280, 800], "the agent's size");
  assert.deepEqual([...relayed!.received.subarray(-8)], [4, 0, 0, 0, 0, 0, 0, 0x61], "the person's key is let go");
  const state = (await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { box: { control: unknown } };
  assert.deepEqual(state.box.control, { owner: "agent", holder: null, takenFrom: viewer });
  assert.match(text(await tool("computer_windows", { box: box.name })), /^Windows on box/, "the take's answer says the desktop may have changed, so no notice follows");

  // The person can take it straight back.
  const again = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { box: { control: unknown }; error: null };
  assert.equal(again.error, null);
  assert.deepEqual(again.box.control, { owner: "human", holder: viewer });
  await session.close();
});

test("a click on the desktop says it was done when a person takes control while BB Box looks for changes", async (t) => {
  const { harness, app, box, file, tool } = await desktopBox({ computer: { desktopWaitMs: 5_000 } });
  t.after(() => harness.lifecycle.dispose());
  await tool("computer_screenshot", { box: box.name });

  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  await until("the viewer to join", async () => app.desktops.control.connected(box.id, viewer));

  // Nothing is under (960, 540), and nothing changes, so BB Box keeps looking.
  const click = tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 784, y: 441 });
  await until("the click to reach the driver", async () => readDesktop(file).calls.some((call) => call.tool === "click"));
  const took = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: string | null };
  assert.equal(took.error, null);
  const clicked = await click;
  assert.equal(isError(clicked), false, text(clicked));
  assert.match(text(clicked), /^Clicked \(784, 441\) on the desktop, \(960, 540\) on the screen\. .*\n\nA person took control of the desktop before BB Box could read what changed\.\n\nNext: computer_take_control takes control back, for when they ask for the work to go on or the thread makes clear they have finished\. computer_observe then reads the window as it is\.$/);
  await session.close();
});

test("a session the driver ended by itself, keeping its connection, gives way to a new one, for reads and actions alike (#662)", async (t) => {
  const { harness, box, file, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  assert.match(text(await tool("computer_windows", { box: box.name })), /Tasks/);
  editDesktop(file, (desktop) => void (desktop.endedSession = desktop.sessions));
  assert.match(text(await tool("computer_windows", { box: box.name })), /Tasks/, "a read goes on in a new session");
  assert.equal(readDesktop(file).sessions, 2);
  await tool("computer_screenshot", { box: box.name, window: "desktop" });
  editDesktop(file, (desktop) => void (desktop.endedSession = desktop.sessions));
  // The action's first read finds the session ended, so the action itself goes to the new one.
  assert.match(text(await tool("computer_act", { box: box.name, action: "click", window: "desktop", x: 10, y: 10 })), /^Clicked \(10, 10\) on the desktop/);
  assert.equal(readDesktop(file).sessions, 3);
});

test("a computer-use session closes when idle, opens again when needed, and goes with its box", async (t) => {
  const { harness, app, box, file, tool } = await desktopBox({ computer: { idleMs: 100 } });
  t.after(() => harness.lifecycle.dispose());
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  assert.equal(app.computer.connected(box.id), true);
  await until("the idle session to close", async () => !app.computer.connected(box.id));
  // The driver's tokens died with the session, so the reference is read again first.
  assert.match(text(await tool("computer_act", { box: box.name, action: "click", ref: refOf(tree, '"Delete Task 2"') })), /Clicked .*'Delete Task 2'/);
  assert.equal(readDesktop(file).sessions, 2);

  await tool("box_release", { box: box.name });
  assert.equal(app.computer.connected(box.id), false);

  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux" });
  await app.boxes.idle();
  const headless = await only(app);
  const refused = await tool("computer_windows", { box: headless.name });
  assert.equal(isError(refused), true);
  assert.match(text(refused), /has no computer use: its kind, linux, has no desktop the computer tools can drive\./);
  const notTaken = await tool("computer_take_control", { box: headless.name });
  assert.equal(isError(notTaken), true);
  assert.equal(text(notTaken), text(refused));
});

test("a provider's profile for the form's (i): its technology, hosts, kinds, room, usual start and status, with one capacity call", async (t) => {
  const { harness, tool } = await start({ "fake-enabled": true, "enrol-boxes": false });
  t.after(() => harness.lifecycle.dispose());
  const state = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { kinds: { id: string; gpu: boolean; offers: { backend: string; name: string }[] }[] };
  const offer = state.kinds.find((kind) => kind.id === "linux")!.offers[0]!;
  const profile = (await harness.behavior.callRpc("provider", { backend: offer.backend })) as {
    backend: string;
    name: string;
    technology: string;
    nature: string;
    hosts: string[];
    hostOs: string | null;
    makes: { id: string; label: string; form: string | null; typicalReadyMs: number | null; ready: number }[];
    boxes: number;
    room: { ok: boolean; hosts: { host: string; ok: boolean }[] } | null;
    status: { state: string; problem: string | null; ok: boolean | null; summary: string | null; checkedAt: number | null };
  };
  assert.equal(profile.backend, offer.backend);
  assert.equal(profile.name, offer.name, "named as the row names it");
  assert.ok(profile.technology.length > 0, "the driver's description");
  assert.ok(["virtual", "real"].includes(profile.nature));
  assert.ok(profile.makes.some((kind) => kind.id === "linux"), "makes linux");
  // A GPU desktop is named as box_list names it, so two Linux desktops read apart.
  for (const kind of profile.makes) assert.equal(kind.label.endsWith(" (GPU)"), state.kinds.find((candidate) => candidate.id === kind.id)!.gpu, kind.id);
  assert.equal(profile.boxes, 0);
  assert.ok(profile.room && profile.room.ok, "room for one more, as the fake backend says");
  assert.equal(profile.status.state, "active");
  assert.equal(profile.status.problem, null);
  // A box on it counts; a name that is no provider is refused.
  await tool("box_acquire", {});
  const again = (await harness.behavior.callRpc("provider", { backend: offer.backend })) as { boxes: number };
  assert.equal(again.boxes, 1);
  await assert.rejects(harness.behavior.callRpc("provider", { backend: "elsewhere" }), /No provider has the ID elsewhere/);
});

test("before BB's installer, a box sets aside BB's data for a machine that is not its own, and stops that machine's daemon, as after a restore", () => {
  const root = tempDir("aside");
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  // systemctl records what it is asked, and uname says Linux.
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "$*" >> "$HOME/systemctl.log"\n`);
  writeFileSync(join(bin, "uname"), "#!/bin/sh\necho Linux\n");
  chmodSync(join(bin, "systemctl"), 0o755);
  chmodSync(join(bin, "uname"), 0o755);
  const data = (dir: string, host: string) => {
    mkdirSync(join(root, ".bb-machines", dir, "thread-storage"), { recursive: true });
    writeFileSync(join(root, ".bb-machines", dir, "host-id"), host);
    writeFileSync(join(root, ".bb-machines", dir, "thread-storage", "notes.txt"), "kept\n");
  };
  data("bb.example.com", "host_old");
  data("other.example.com", "host_mine");
  const units = join(root, ".config/systemd/user");
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, "bb-host-daemon-bb-example-com-host_old.service"), "[Service]\n");
  writeFileSync(join(units, "bb-host-daemon-other-example-com-host_mine.service"), "[Service]\n");
  const run = (keep: string | null) => execFileSync("/bin/sh", ["-c", setAsideOtherMachines(keep)], { encoding: "utf8", env: { HOME: root, PATH: `${bin}:/usr/bin:/bin` } });

  assert.equal(run("host_mine"), `${root}/.bb-machines/bb.example.com host_old\n`);
  assert.equal(readFileSync(join(root, ".bb-machines/.set-aside/bb.example.com-host_old/thread-storage/notes.txt"), "utf8"), "kept\n", "its threads' files are kept");
  assert.ok(!existsSync(join(root, ".bb-machines/bb.example.com")), "BB's installer finds no folder of another machine");
  assert.ok(existsSync(join(root, ".bb-machines/other.example.com/host-id")), "the box's own machine's data stays");
  assert.ok(!existsSync(join(units, "bb-host-daemon-bb-example-com-host_old.service")));
  assert.ok(existsSync(join(units, "bb-host-daemon-other-example-com-host_mine.service")));
  assert.match(readFileSync(join(root, "systemctl.log"), "utf8"), /^--user disable --now bb-host-daemon-bb-example-com-host_old\.service\n--user daemon-reload\n$/);
  // Again: nothing more to do.
  assert.equal(run("host_mine"), "");
  // With no machine known yet, any machine's data is another's.
  assert.equal(run(null), `${root}/.bb-machines/other.example.com host_mine\n`);
});

test("before BB's installer, a box stops the daemon of a machine that is not its own where no systemd runs it, and no other process (#1763)", { skip: !existsSync("/proc/self/cmdline") && "needs /proc" }, async (t) => {
  const root = tempDir("aside-daemon");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const machineWithProcess = (dir: string, commandLine: string) => {
    const folder = join(root, ".bb-machines", dir);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "host-id"), `host_${dir}`);
    const running = spawn("/bin/sh", ["-c", "while :; do sleep 0.1; done", commandLine], { stdio: "ignore" });
    writeFileSync(join(folder, "install-daemon.pid"), `${running.pid}\n`);
    t.after(() => running.kill("SIGKILL"));
    return running;
  };
  const daemon = machineWithProcess("old", join(root, ".bb-machines/old/npm/bin/bb-app"));
  const reusedItsId = machineWithProcess("older", "another program");
  const exited = new Promise((resolve) => daemon.once("exit", (_code, signal) => resolve(signal)));
  await promisify(execFile)("/bin/sh", ["-c", setAsideOtherMachines(null)], { env: { HOME: root, PATH: `${bin}:/usr/bin:/bin` } });
  assert.equal(await within(exited, "the old machine's daemon"), "SIGTERM");
  assert.deepEqual([reusedItsId.exitCode, reusedItsId.signalCode], [null, null]);
  assert.ok(existsSync(join(root, ".bb-machines/.set-aside/old-host_old")));
});

test("before BB's installer, a box on an overlay root drops a pre-installed BB app of another build than the server's, and keeps the server's (#701)", () => {
  const root = tempDir("stale");
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const server = "a".repeat(64);
  // stat says the root is an overlay, and curl gives the package's headers, as BB's server does.
  writeFileSync(join(bin, "stat"), `#!/bin/sh\necho "\${FAKE_FS:-overlayfs}"\n`);
  writeFileSync(join(bin, "curl"), `#!/bin/sh\nprintf 'HTTP/1.1 200 OK\\r\\nx-bb-artifact-sha256: ${server}\\r\\n\\r\\n'\n`);
  chmodSync(join(bin, "stat"), 0o755);
  chmodSync(join(bin, "curl"), 0o755);
  const app = (dir: string, digest: string) => {
    mkdirSync(join(root, ".bb-machines", dir, "npm/lib/node_modules/bb-app"), { recursive: true });
    writeFileSync(join(root, ".bb-machines", dir, "host-artifact.sha256"), `${digest}\n`);
  };
  const run = (fs?: string) => execFileSync("/bin/sh", ["-c", removeStaleApp("https://bb.example.com/")], { env: { HOME: root, PATH: `${bin}:/usr/bin:/bin`, ...(fs ? { FAKE_FS: fs } : {}) } });
  const has = (dir: string) => existsSync(join(root, ".bb-machines", dir, "npm/lib/node_modules/bb-app"));
  app("old", "b".repeat(64));
  app("current", server);
  run("ext2/ext3");
  assert.ok(has("old"), "a box whose root is not an overlay replaces its app in place, quickly");
  run();
  assert.deepEqual([has("old"), has("current")], [false, true]);
});

test("box_acquire and box_start answer once an ios box's device has booted or come back, with its Device lines (063, 4.2)", async (t) => {
  const runtime = { platform: "ios", os: "27.0", build: "24A434", xcode: "27.0", companion: "1.7.7" };
  const offer = { platform: "ios", devices: [{ model: "iPhone 18 Pro", native: "phone-18", runtime }, { model: "iPhone 17", native: "phone-17", runtime }] };
  const kind: BoxKind = { ...FAKE_KINDS[0]!, id: "ios", label: "iOS Simulator", capabilities: { ...FAKE_KINDS[0]!.capabilities, displays: [DEVICE_DISPLAY], device: offer as never } };
  const { harness, app, tool } = await start(undefined, { kinds: [kind] });
  t.after(() => harness.lifecycle.dispose());
  const state = {
    platform: "ios",
    model: "iPhone 17",
    power: { is: "booted", awake: true },
    geometry: { generation: 1, physical: "upright", content: "upright", video: { width: 1206, height: 2622 } },
    settings: { appearance: { known: false, why: "" }, textSize: { known: false, why: "" }, location: { set: null, at: null }, statusBar: { set: null, at: null } },
    at: 0,
  };
  Object.assign(app.devices, { recorded: () => undefined, view: () => ({ is: "connected", version: 5, protocol: 1, state }) });
  const acquired = text(await tool("box_acquire", { kind: "ios", device: "iPhone 17" }));
  assert.match(acquired, /\nDevice: iPhone 17, iOS 27\.0 \(24A434\), Xcode 27\.0, idb_companion 1\.7\.7\nDevice state: booted, upright, 1206x2622\n/);
  assert.match(acquired, /\nThe iPhone 17 booted \d+\.\d s after the box was ready\./);
  const box = await only(app);
  assert.ok(!isError(await tool("box_stop", { box: box.name })));
  const started = text(await tool("box_start", { box: box.name }));
  assert.match(started, /\nDevice: iPhone 17, iOS 27\.0 \(24A434\), Xcode 27\.0, idb_companion 1\.7\.7\nDevice state: booted, upright, 1206x2622\n/);
  assert.match(started, /\nThe iPhone 17 came back \d+\.\d s after the box was ready\./);
});

test("box_acquire of an android box says when its device's first boot in the box gave it its own Android ID, and not on a later boot (063, 5.1 and 6.2)", async (t) => {
  const runtime = { platform: "android", api: 35, image: "google_apis", revision: 9, abi: "x86_64", emulator: "37.2.12.0", snapshot: null };
  const offer = { platform: "android", devices: [{ model: "Pixel 8", native: "pixel_8", runtime }, { model: "Pixel Fold", native: "pixel_fold", runtime }] };
  const kind: BoxKind = { ...FAKE_KINDS[0]!, id: "android", label: "Android emulator", capabilities: { ...FAKE_KINDS[0]!.capabilities, displays: [DEVICE_DISPLAY], device: offer as never } };
  const { harness, app, tool } = await start(undefined, { kinds: [kind] });
  t.after(() => harness.lifecycle.dispose());
  const unknown = { known: false, why: "" };
  const state = (power: unknown) => ({
    platform: "android",
    form: "phone",
    model: "Pixel 8",
    power,
    geometry: { generation: 1, physical: "upright", content: "upright", video: { width: 1080, height: 2400 } },
    settings: { appearance: unknown, fontScale: unknown, location: unknown, battery: unknown, network: unknown, statusBar: { set: null, at: null } },
    at: 0,
  });
  let views: unknown[] = [
    { is: "connected", version: 15, protocol: 1, state: state({ is: "booting", since: 0 }), bootedHere: [] },
    { is: "connected", version: 15, protocol: 1, state: state({ is: "booted", awake: true }), bootedHere: [] },
  ];
  Object.assign(app.devices, { recorded: () => undefined, view: () => (views.length > 1 ? views.shift() : views[0]) });
  const first = text(await tool("box_acquire", { kind: "android" }));
  assert.match(first, /\nThe Pixel 8 booted \d+\.\d s after the box was ready, about 25 s of it giving the device its own Android ID, as each device's first boot in a box does\./);
  views = [{ is: "connected", version: 15, protocol: 1, state: state({ is: "booted", awake: true }), bootedHere: ["Pixel 8"] }];
  const again = text(await tool("box_acquire", { kind: "android" }));
  assert.match(again, /\nThe Pixel 8 booted \d+\.\d s after the box was ready\./);
});

test("box_device sends a control with its own parameters only, answers in words with the state after it, and passes refusals on with what to do (063, 6.3)", async (t) => {
  const runtime = { platform: "ios", os: "27.0", build: "24A434", xcode: "27.0", companion: "1.7.7" };
  const offer = { platform: "ios", devices: [{ model: "iPhone 18 Pro", native: "phone-18", runtime }, { model: "iPhone 17", native: "phone-17", runtime }] };
  const kind: BoxKind = { ...FAKE_KINDS[0]!, id: "ios", label: "iOS Simulator", capabilities: { ...FAKE_KINDS[0]!.capabilities, displays: [DEVICE_DISPLAY], device: offer as never } };
  const { harness, app, tool } = await start(undefined, { kinds: [kind, FAKE_KINDS[0]!] });
  t.after(() => harness.lifecycle.dispose());
  const state = {
    platform: "ios",
    model: "iPhone 18 Pro",
    power: { is: "booted", awake: true },
    geometry: { generation: 2, physical: "turned-left", content: "turned-left", video: { width: 2622, height: 1206 } },
    settings: { appearance: { known: true, value: "dark", at: 1, by: "bb-box" }, textSize: { known: true, value: "large", at: 1, by: "bb-box" }, location: { set: null, at: null }, statusBar: { set: null, at: 1 } },
    at: 0,
  };
  const sent: unknown[] = [];
  let answer: unknown = { id: "a", ok: true, ms: 312, state, result: { type: "done" } };
  Object.assign(app.devices, { recorded: () => undefined, view: () => ({ is: "connected", version: 7, protocol: 1, state }), control: async (_box: unknown, control: unknown) => (sent.push(control), answer) });
  assert.ok(!isError(await tool("box_acquire", { kind: "ios" })));
  const phone = (await app.boxes.list(THREAD)).find((box) => box.kind === "ios")!;
  const turned = await tool("box_device", { box: phone.name, action: "rotate", turn: "left" });
  assert.equal(text(turned), "Turned the iPhone 18 Pro left in 0.3 s. Now: booted, turned left, 2622x1206, dark, text size large.\n\nNext: box_status gives the device's details.");
  const live = text(await tool("box_device", { box: phone.name, action: "status_bar", to: "live" }));
  assert.match(live, /^Made the iPhone 18 Pro's status bar live in 0\.3 s\. The status bar is live again, so the battery shows the Mac's\. Now: /);
  assert.deepEqual(sent, [{ action: "rotate", turn: "left" }, { action: "status_bar", to: "live" }]);
  const back = await tool("box_device", { box: phone.name, action: "back" });
  assert.ok(isError(back));
  assert.match(text(back), /: iOS has no back button\. The iPhone 18 Pro's actions are: home, lock, wake, rotate, .*\n\nNext: box_device takes the actions it names\.$/);
  const extra = await tool("box_device", { box: phone.name, action: "appearance", to: "dark", latitude: 1 });
  assert.match(text(extra), /appearance does not take latitude\. appearance takes to: light or dark\./);
  assert.equal(sent.length, 2, "refusals of the parameters never reach the device");
  answer = { id: "b", ok: false, error: { code: "person-has-control", words: PERSON_HAS_CONTROL_WORDS }, state };
  const held = text(await tool("box_device", { box: phone.name, action: "home" }));
  assert.match(held, /A person has control of this box's device\. The iPhone 18 Pro is booted, turned left, [^\n]*\n\nNext: The person holds control until they hand it back\. computer_take_control takes control back, for when they ask for the work to go on or the thread makes clear they have finished\.$/);
  assert.doesNotMatch(held, /Wait for them/, "the device server's own words reach an agent as facts only");
  assert.ok(!isError(await tool("box_acquire", { kind: FAKE_KINDS[0]!.id })));
  const plain = (await app.boxes.list(THREAD)).find((box) => box.kind !== "ios")!;
  assert.match(text(await tool("box_device", { box: plain.name, action: "home" })), /has no device: box_device works on ios and android boxes\./);
});

test("an agent reads a device's failure as facts in box_acquire, box_status and box_device (126)", async (t) => {
  const runtime = { platform: "ios", os: "27.0", build: "24A434", xcode: "27.0", companion: "1.7.7" };
  const offer = { platform: "ios", devices: [{ model: "iPhone 17", native: "phone-17", runtime }] };
  const kind: BoxKind = { ...FAKE_KINDS[0]!, id: "ios", label: "iOS Simulator", capabilities: { ...FAKE_KINDS[0]!.capabilities, displays: [DEVICE_DISPLAY], device: offer as never } };
  const { harness, app, tool } = await start(undefined, { kinds: [kind] });
  t.after(() => harness.lifecycle.dispose());
  const facts = stoppedTwiceWords("iPhone 17", true);
  const words = `${facts} Release the box for a new one.`;
  const state = {
    platform: "ios",
    model: "iPhone 17",
    power: { is: "failed", error: { code: "boot-failed", words }, since: 0 },
    geometry: null,
    settings: { appearance: { known: false, why: "" }, textSize: { known: false, why: "" }, location: { set: null, at: null }, statusBar: { set: null, at: null } },
    at: 0,
  };
  Object.assign(app.devices, { recorded: () => undefined, view: () => ({ is: "connected", version: 5, protocol: 1, state }), control: async () => ({ id: "a", ok: false, error: { code: "not-booted", words: "The iPhone 17 has not booted." }, state }) });
  const stateWords = facts;
  const acquired = text(await tool("box_acquire", { kind: "ios" }));
  assert.ok(acquired.includes(`\nThe iPhone 17 did not boot: ${facts}`), acquired);
  assert.ok(acquired.includes(`\nDevice state: failed: ${stateWords}\n`), acquired);
  const box = await only(app);
  assert.ok(text(await tool("box_status", { box: box.name })).includes(`\nDevice state: failed: ${stateWords}\n`));
  const refused = text(await tool("box_device", { box: box.name, action: "home" }));
  assert.ok(refused.includes(`The iPhone 17 is failed: ${facts}\n`), refused);
  for (const said of [acquired, refused]) assert.doesNotMatch(said, /release the box/i);
});

test("box_status asks the device server to read the device's settings first, so a change made outside BB Box shows with no viewer watching (F-7)", async (t) => {
  const runtime = { platform: "android", api: 35, image: "google_apis", revision: 9, abi: "x86_64", emulator: "37.2.12.0", snapshot: null };
  const offer = { platform: "android", devices: [{ model: "Pixel 8", native: "pixel_8", runtime }] };
  const kind: BoxKind = { ...FAKE_KINDS[0]!, id: "android", label: "Android emulator", capabilities: { ...FAKE_KINDS[0]!.capabilities, displays: [DEVICE_DISPLAY], device: offer as never } };
  const { harness, app, tool } = await start(undefined, { kinds: [kind] });
  t.after(() => harness.lifecycle.dispose());
  const state = (network: unknown) => ({
    platform: "android",
    model: "Pixel 8",
    power: { is: "booted", awake: true },
    geometry: { generation: 1, physical: "upright", content: "upright", video: { width: 1080, height: 2400 } },
    settings: { appearance: { known: false, why: "" }, fontScale: { known: false, why: "" }, location: { known: false, why: "" }, battery: { known: false, why: "" }, network, statusBar: { set: null, at: null } },
    at: 0,
  });
  let view = { is: "connected", version: 24, protocol: 2, state: state({ known: true, value: "online", at: 1, by: "bb-box" }), bootedHere: [] };
  const asked: string[] = [];
  Object.assign(app.devices, {
    recorded: () => undefined,
    view: () => view,
    freshSettings: async (box: BoxRecord) => {
      asked.push(box.name);
      view = { ...view, state: state({ known: true, value: "offline", at: 2, by: "outside" }) };
    },
  });
  assert.ok(!isError(await tool("box_acquire", { kind: "android" })));
  const phone = (await app.boxes.list(THREAD)).find((box) => box.kind === "android")!;
  const status = text(await tool("box_status", { box: phone.name }));
  assert.deepEqual(asked, [phone.name]);
  assert.match(status, /network offline/);
});

test("box_device switch in a shared ios box is refused before it reaches the device, naming dedicated, as a slot has one model (F-7)", async (t) => {
  const runtime = { platform: "ios", os: "27.0", build: "24A434", xcode: "27.0", companion: "1.7.7" };
  const offer = { platform: "ios", devices: [{ model: "iPhone 18 Pro", native: "phone-18", runtime }, { model: "iPhone 17", native: "phone-17", runtime }] };
  const kind: BoxKind = { ...FAKE_KINDS[0]!, id: "ios", label: "iOS Simulator", capabilities: { ...FAKE_KINDS[0]!.capabilities, os: "macos", displays: [DEVICE_DISPLAY], device: offer as never } };
  const { harness, app, tool } = await start(undefined, { kinds: [kind], slots: { kinds: ["ios"], most: 8 } });
  t.after(() => harness.lifecycle.dispose());
  const sent: unknown[] = [];
  const state = {
    platform: "ios",
    model: "iPhone 18 Pro",
    power: { is: "booted", awake: true },
    geometry: { generation: 1, physical: "upright", content: "upright", video: { width: 1206, height: 2622 } },
    settings: { appearance: { known: true, value: "light", at: 1, by: "bb-box" }, textSize: { known: true, value: "large", at: 1, by: "bb-box" }, location: { set: null, at: null }, statusBar: { set: null, at: 1 } },
    at: 0,
  };
  Object.assign(app.devices, { recorded: () => undefined, view: () => ({ is: "connected", version: 7, protocol: 1, state }), control: async (_box: unknown, control: unknown) => (sent.push(control), { id: "a", ok: false, error: { code: "failed", words: "reached the device" }, state: null }) });
  assert.ok(!isError(await tool("box_acquire", { kind: "ios", shared: true })));
  const phone = (await app.boxes.list(THREAD)).find((box) => box.kind === "ios")!;
  assert.ok(inSlot(phone));
  const refused = await tool("box_device", { box: phone.name, action: "switch", device: "iPhone 17" });
  assert.ok(isError(refused));
  assert.equal(text(refused), `Box ${phone.name}: A shared ios box has only the iPhone 18 Pro, the model every slot is made with, so it cannot switch to the iPhone 17. An ios box with dedicated: true is a VM of its own, which switches between every model box_list gives, the iPhone 17 among them.`);
  assert.match(text(await tool("box_device", { box: phone.name, action: "switch", device: "Pixel 8" })), /is not an iOS device|has no Pixel 8/);
  assert.deepEqual(sent, [], "no switch reaches a slot's device");
});

test("an agent refused gpu none for a kind that always has a GPU reads the fact and no Next: line (128)", async (t) => {
  const linux: BoxKind = { ...FAKE_KINDS[0]!, gpuParts: ["shared"], capabilities: { ...FAKE_KINDS[0]!.capabilities, gpu: true } };
  const { harness, tool } = await start(undefined, { kinds: [linux] });
  t.after(() => harness.lifecycle.dispose());
  const refused = await tool("box_acquire", { kind: "linux", gpu: "none" });
  assert.ok(isError(refused));
  assert.match(text(refused), /Without gpu, a linux box gets the GPU its kind has when not asked for\. BB Box changed nothing\.$/);
});

test("box_record and box_run in a shared macos box read an agent which box has a desktop (128)", async (t) => {
  const kind: BoxKind = { ...FAKE_KINDS[0]!, id: "macos", label: "macOS", capabilities: { ...FAKE_KINDS[0]!.capabilities, os: "macos", displays: [] } };
  const { harness, app, tool } = await start(undefined, { kinds: [kind], slots: { kinds: ["macos"], most: 8 } });
  t.after(() => harness.lifecycle.dispose());
  assert.ok(!isError(await tool("box_acquire", { kind: "macos", shared: true })));
  const box = (await app.boxes.list(THREAD)).find((each) => each.kind === "macos")!;
  assert.ok(inSlot(box));
  const facts = `Box ${box.name} is a shared macos box, a macOS user on a shared iOS host with no console session: it has no desktop, so nothing it runs can open a window, take a screenshot or be driven by the computer tools. A macos-desktop box is a VM with a desktop.`;
  for (const refused of [await tool("box_record", { box: box.name, action: "start" }), await tool("box_run", { box: box.name, command: "true", desktop: true })]) {
    assert.ok(isError(refused));
    assert.ok(text(refused).startsWith(facts), text(refused));
  }
});

test("box_acquire and bb box acquire take a device, refuse it on other kinds, and refuse a device kind no backend offers (063)", async (t) => {
  const { harness, app, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const ios = await tool("box_acquire", { kind: "ios" });
  assert.ok(isError(ios));
  assert.match(text(ios), /^No backend offers ios boxes \(iOS Simulator\) now\. The kinds you can acquire are: linux, linux-desktop\.\n\nNext: box_list lists the kinds this thread can acquire\.$/);
  const linux = await tool("box_acquire", { kind: "linux", device: "iPhone 18 Pro" });
  assert.ok(isError(linux));
  assert.equal(text(linux), "A linux box has no device. device is only for ios and android boxes, such as iPhone 18 Pro or Pixel 8.\n\nNext: box_list lists the kinds this thread can acquire.");
  const wrong = await tool("box_acquire", { kind: "android", device: "iPhone 17" });
  assert.match(text(wrong), /The iPhone 17 is an iOS device, not an Android one\. The Android devices are: Pixel 8, Pixel Fold, Pixel Tablet\.\n\nNext: device takes one of the devices this names\. Without it, the box has the kind's first\.$/);
  const cli = await harness.behavior.runCli(["acquire", "linux", "--thread", THREAD, "--device", "Pixel 8"]);
  assert.equal(cli.exitCode, 1);
  assert.match(cli.stderr ?? "", /A linux box has no device\..*\(unsupported\)/s);
  const cliIos = await harness.behavior.runCli(["acquire", "ios", "--thread", THREAD, "--device", "iPhone 17"]);
  assert.equal(cliIos.exitCode, 1);
  assert.match(cliIos.stderr ?? "", /No backend offers ios boxes \(iOS Simulator\) now\..*\(unknown_kind\)/s);
  const asked: string[] = [];
  Object.assign(app.backends.active()[0]!, {
    withheldKinds: async (kind: string) => (asked.push(kind), kind === "ios" ? [{ kind: "ios", why: "the Mac did not answer.", passing: true }] : []),
  });
  const withheld = await tool("box_acquire", { kind: "ios" });
  assert.match(text(withheld), /^No ios box \(iOS Simulator\) can come now\. .+ offers them, but not now: the Mac did not answer\.$/);
  const cliWithheld = await harness.behavior.runCli(["acquire", "ios", "--thread", THREAD]);
  assert.match(cliWithheld.stderr ?? "", /No ios box \(iOS Simulator\) can come now\..*the Mac did not answer\..*\(no_capacity\)/s);
  assert.deepEqual(await app.boxes.list(THREAD), [], "nothing was acquired");
  const list = text(await tool("box_list", {}));
  assert.match(list, /\n\nKinds you cannot acquire now:\n- ios: iOS Simulator\. .+ offers them, but not now: the Mac did not answer\.\n\nNext:/, "box_list names a kind a backend withholds, with why");
  assert.doesNotMatch(list, /Not now: .+ offers them, but not now:/);
  Object.assign(app.backends.active()[0]!, { withheldKinds: async (kind: string) => (kind === "ios" ? [{ kind: "ios", why: "the Mac did not answer. Try again in a minute.", passing: true }] : []) });
  assert.match(text(await tool("box_list", {})), /offers them, but not now: the Mac did not answer\.\n\nNext:/, "an agent reads the backend's facts, not its next step (126)");
  assert.doesNotMatch(list, /\bandroid\b|Devices:/, "and no kind no backend offers");
  const offered = new Set(app.boxes.kinds().map((kind) => kind.id));
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })), "a box with no device is as before");
  assert.ok(asked.every((kind) => !offered.has(kind)), "a backend is asked only for a kind no backend offers");
  assert.deepEqual(asked.filter((kind) => kind === "ios"), ["ios", "ios", "ios"], "by acquire twice, then by box_list");
});

test("box_status reports an unavailable provider plugin from the box record and bb box kinds lists withheld kinds", async (t) => {
  const { harness, app, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const box = await only(app);
  const backend = app.backends.active()[0]!;
  Object.assign(backend, {
    unavailableReason: () => "Provider plugin example-provider is disabled.",
    power: async () => {
      throw new Error("HTTP 503: plugin \"example-provider\" is not running (status: disabled)");
    },
    withheldKinds: async (kind: string) => (kind === "ios" ? [{ kind: "ios", why: "Provider plugin example-provider is disabled.", passing: true }] : []),
  });
  const status = await tool("box_status", { box: box.name });
  assert.ok(!isError(status));
  assert.match(text(status), /Provider plugin example-provider is disabled\./);
  assert.doesNotMatch(text(status), /HTTP 503/);
  const kindsCli = await harness.behavior.runCli(["kinds"]);
  assert.equal(kindsCli.exitCode, 0);
  assert.match(kindsCli.stdout ?? "", /Kinds you cannot acquire now:\n- ios: iOS Simulator\..*Provider plugin example-provider is disabled\./);
});

test("the box log names who stopped and started a box from the panel, a tool and bb box, in box-log.db beside BB Box's database, and the view and the doctor say so (069)", async (t) => {
  const { app, bb, harness, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const folder = dirname(bb.storage.database().name);
  assert.ok(existsSync(join(folder, "box-log.db")) && existsSync(join(folder, "box-history.db")), "both files are made on start");
  assert.equal(app.boxLog.file.attached, true);
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const box = await app.boxes.enrolled(await only(app));
  const view = async () => ((await harness.behavior.callRpc("allBoxes", null)) as { box: { id: string; log: { lastStop: { by: unknown } | null; lastStart: { by: unknown; first: boolean } | null }; reach: { is: string } } }[]).find((entry) => entry.box.id === box.id)!.box;

  assert.equal(((await harness.behavior.callRpc("stop", { threadId: THREAD, box: box.name })) as { error: string | null }).error, null);
  assert.deepEqual((await view()).log.lastStop?.by, { is: "person" });
  assert.equal(((await harness.behavior.callRpc("start", { threadId: THREAD, box: box.name })) as { error: string | null }).error, null);
  assert.deepEqual((await view()).log.lastStart?.by, { is: "person" });
  assert.equal((await view()).log.lastStart?.first, false);

  assert.ok(!isError(await tool("box_stop", { box: box.name })));
  assert.deepEqual((await view()).log.lastStop?.by, { is: "agent", threadId: THREAD });
  assert.ok(!isError(await tool("box_start", { box: box.name })));
  assert.deepEqual((await view()).log.lastStart?.by, { is: "agent", threadId: THREAD });

  const stopped = await harness.behavior.runCli(["stop", box.name, "--thread", THREAD]);
  assert.equal(stopped.exitCode, 0, stopped.stderr);
  assert.match(stopped.stdout ?? "", new RegExp(`^Box ${box.name} is stopped\\.`));
  assert.deepEqual((await view()).log.lastStop?.by, { is: "command" });
  const started = await harness.behavior.runCli(["start", box.name, "--thread", THREAD, "--json"]);
  assert.equal(started.exitCode, 0, started.stderr);
  assert.deepEqual((JSON.parse(started.stdout ?? "{}") as { log: { lastStart: { by: unknown } } }).log.lastStart.by, { is: "command" });
  assert.equal((await view()).reach.is, "answers");

  const forget = await harness.behavior.runCli(["forget", box.name, "--thread", THREAD]);
  assert.equal(forget.exitCode, 1, "a box whose backend is in the settings is released, not forgotten");
  assert.match(forget.stderr ?? "", /release the box instead/);
  const doctor = (await harness.behavior.callRpc("doctor", null)) as { sections: { title: string; report: { checks: { id: string; status: string; detail: string }[] } }[] };
  const check = doctor.sections.find((section) => section.title === "Box log")?.report.checks[0];
  assert.equal(check?.status, "ok");
  assert.match(check?.detail ?? "", /box-log\.db, attached to BB Box's database: \d+ events/);
});

test("the reach check follows a box that stops answering with the Monitor off, and Check now checks it at once (069 G7)", async (t) => {
  const { app, harness, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  assert.equal((await harness.behavior.runCli(["option", "set", "monitor.enabled=false"])).exitCode, 0);
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const box = await app.boxes.enrolled(await only(app));
  world.backend!.faults.silent = box.guest!.ref;
  assert.ok(isError(await tool("box_run", { box: box.name, command: "true" })));
  const reach = app.reach.reach(box);
  assert.equal(reach.is, "not-answering");
  if (reach.is === "not-answering") assert.ok(reach.nextCheckAt! - reach.since === 60_000, "it checks again in a minute");
  assert.ok(harness.inspection.logEntries.some((entry) => entry.message.startsWith(`Reach check: box ${box.name} of thread ${THREAD}: it does not answer:`)));
  world.backend!.faults.silent = undefined;
  const checked = (await harness.behavior.callRpc("refresh", { threadId: THREAD, box: box.name })) as { box: { reach: { is: string } } };
  assert.equal(checked.box.reach.is, "answers", "Check now checks it at once");
});

test("the panel's Stop and Release ask first while the box's own thread is working, as while a thread works on its BB machine; an idle thread's box stops at once (069 G3)", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await app.boxes.enrolled(await only(app));
  const own = world.threads.get(THREAD)!;
  world.threads.set(THREAD, { ...own, title: "Fix the sign-in flow", status: "active" });
  for (const method of ["stop", "release"] as const) {
    const asked = (await harness.behavior.callRpc(method, { threadId: THREAD, box: box.name })) as { box: { state: string }; threads: unknown[] };
    assert.equal(asked.box.state, "ready", method);
    assert.deepEqual(asked.threads, [{ id: THREAD, title: "Fix the sign-in flow", running: true, ...(typeof own.updatedAt === "number" ? { activeAt: own.updatedAt } : {}) }], method);
  }
  world.onHost.set(box.enrol.hostId!, [{ id: "thr_worker", title: "Build the app", status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  const both = (await harness.behavior.callRpc("stop", { threadId: THREAD, box: box.name })) as { threads: { id: string }[] };
  assert.deepEqual(both.threads.map((thread) => thread.id), [THREAD, "thr_worker"], "its own thread first, then the threads on its BB machine");
  const forced = (await harness.behavior.callRpc("stop", { threadId: THREAD, box: box.name, force: true })) as { box: { state: string }; error: string | null };
  assert.equal(forced.error, null);
  assert.equal(forced.box.state, "stopped", "Stop it anyway stops it");
  await harness.behavior.callRpc("start", { threadId: THREAD, box: box.name });

  world.onHost.set(box.enrol.hostId!, []);
  world.threads.set(THREAD, { ...own, status: "idle" });
  const idle = (await harness.behavior.callRpc("stop", { threadId: THREAD, box: box.name })) as { box: { state: string }; threads?: unknown[] };
  assert.equal(idle.box.state, "stopped", "an idle thread's box stops at once");
  assert.equal(idle.threads, undefined);
});

test("boxPage finds a box by its ID alone, with its thread, the threads on its BB machine and the Monitor's machine; a released box for 24 hours; a box whose release did not finish stays listed (069)", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await app.boxes.enrolled(await only(app));
  world.onHost.set(box.enrol.hostId!, [{ id: "thr_worker", title: "Build the app", status: "idle", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  const page = (await harness.behavior.callRpc("boxPage", { box: box.id })) as { box: { id: string; name: string }; threadId: string; owner: string; thread: { id: string; running: boolean }; threads: { id: string }[]; monitor: { is: string; machineId: string | null; why: string | null }; ended: unknown };
  assert.equal(page.box.name, box.name);
  assert.equal(page.threadId, THREAD);
  assert.equal(page.owner, "thread");
  assert.equal(page.thread.id, THREAD);
  assert.equal(page.thread.running, false);
  assert.deepEqual(page.threads.map((thread) => thread.id), ["thr_worker"]);
  assert.ok(page.monitor.machineId !== null || page.monitor.why !== null, "the Monitor's machine, or why it cannot read it");
  if (page.monitor.is === "read") assert.ok(page.monitor.machineId);
  else assert.match(page.monitor.why ?? "", /its BB machine is not answering BB|not a BB machine/, "an enrolled box the Monitor cannot reach is not called no BB machine");
  assert.equal(page.ended, null);

  const nothing = (await harness.behavior.callRpc("boxPage", { box: "bxnosuchbox000" })) as { box: unknown; ended: unknown };
  assert.equal(nothing.box, null);
  assert.equal(nothing.ended, null);

  world.backend!.faults.release = new Error("Proxmox refused: the container is locked by a backup.");
  await harness.behavior.callRpc("release", { threadId: THREAD, box: box.id });
  const unfinished = (await harness.behavior.callRpc("boxPage", { box: box.id })) as { box: { state: string; log: { lastFailed: { operation: string } | null } } };
  assert.equal(unfinished.box.state, "releasing");
  assert.equal(unfinished.box.log.lastFailed?.operation, "release");
  const listed = (await harness.behavior.callRpc("allBoxes", null)) as { box: { id: string; state: string } }[];
  assert.deepEqual(listed.map((entry) => [entry.box.id, entry.box.state]), [[box.id, "releasing"]], "the list shows it with its failure, not hidden");

  delete world.backend!.faults.release;
  await harness.behavior.callRpc("release", { threadId: THREAD, box: box.id });
  const released = (await harness.behavior.callRpc("boxPage", { box: box.id })) as { box: unknown; ended: { name: string; how: string; by: unknown } };
  assert.equal(released.box, null);
  assert.equal(released.ended.name, box.name);
  assert.equal(released.ended.how, "released");
  assert.deepEqual(released.ended.by, { is: "person" });

  const machine = await addMachine(harness, app, { kind: "linux", name: "build-1" });
  const mine = (await harness.behavior.callRpc("boxPage", { box: machine.id })) as { owner: string; threadId: string; thread: unknown };
  assert.equal(mine.owner, "yours");
  assert.equal(mine.threadId, OPERATOR);
  assert.equal(mine.thread, null);
});

test("the guard asks when BB cannot say whether the box's own thread works, and goes on for a thread that no longer exists (069 G3, lead decision)", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await app.boxes.enrolled(await only(app));
  world.threads.set(THREAD, { ...world.threads.get(THREAD)!, status: "active" });
  world.threadErrors.set(THREAD, new Error("fetch failed: ECONNRESET"));
  for (const method of ["stop", "release"] as const) {
    const asked = (await harness.behavior.callRpc(method, { threadId: THREAD, box: box.name })) as { box: { state: string }; threads?: { id: string; unchecked?: boolean; running: boolean }[]; error: string | null };
    assert.equal(asked.box.state, "ready", `${method} leaves it for the person`);
    assert.deepEqual(asked.threads, [{ id: THREAD, title: null, running: false, unchecked: true }], method);
  }
  world.threadErrors.set(THREAD, Object.assign(new Error("HTTP 404: Thread not found"), { status: 404, code: "thread_not_found" }));
  const gone = (await harness.behavior.callRpc("stop", { threadId: THREAD, box: box.name })) as { box: { state: string }; threads?: unknown[] };
  assert.equal(gone.box.state, "stopped", "a thread BB no longer has does not hold the box");
  assert.equal(gone.threads, undefined);
});

test("a resize that restarts the box asks first while the box's own thread works, and goes on when forced (069, lead decision)", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.backend!.resizeWays = { cores: "restart", memory: "restart", disk: "live", shrinks: true };
  await tool("box_acquire", {});
  const box = await app.boxes.enrolled(await only(app));
  world.threads.set(THREAD, { ...world.threads.get(THREAD)!, title: "Fix the sign-in flow", status: "active" });
  const asked = (await harness.behavior.callRpc("resize", { threadId: THREAD, box: box.id, size: { cores: 4 }, restart: true })) as { changed: boolean; error: string | null; threads?: { id: string }[] };
  assert.equal(asked.changed, false);
  assert.deepEqual(asked.threads?.map((thread) => thread.id), [THREAD]);
  const forced = (await harness.behavior.callRpc("resize", { threadId: THREAD, box: box.id, size: { cores: 4 }, restart: true, force: true })) as { changed: boolean; error: string | null };
  assert.equal(forced.error, null);
  assert.equal(forced.changed, true);
});

test("a box that does not answer still stops through its backend, and is no longer marked so once it is seen stopped (069 G20, lead decision)", async (t) => {
  let clock = Date.UTC(2026, 9, 3, 12, 0, 0);
  const { harness, app, tool, world } = await start(undefined, { now: () => clock });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", { kind: "linux" });
  const box = await app.boxes.enrolled(await only(app));
  world.backend!.faults.silent = box.guest!.ref;
  assert.ok(isError(await tool("box_run", { box: box.name, command: "true" })));
  clock += 60_000;
  await app.reach.checkNow(box);
  const before = (await harness.behavior.callRpc("boxPage", { box: box.id })) as { box: { reach: { is: string } } };
  assert.equal(before.box.reach.is, "not-answering");
  const stopped = (await harness.behavior.callRpc("stop", { threadId: THREAD, box: box.name })) as { box: { state: string; reach: { is: string } }; error: string | null };
  assert.equal(stopped.error, null);
  assert.equal(stopped.box.state, "stopped");
  assert.equal(stopped.box.reach.is, "answers", "seen stopped: no longer marked as not answering");
  assert.equal(app.reach.reach(box).is, "answers");
});

test("a backend whose listing fails is said not to answer on its boxes until it lists again (069 G20, lead decision)", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await app.boxes.enrolled(await only(app));
  world.backend!.faults.held = new Error("connect ECONNREFUSED 192.0.2.10:8006");
  await app.boxes.sweep();
  const silent = (await harness.behavior.callRpc("boxPage", { box: box.id })) as { box: { reach: { is: string; error: string; since: number } } };
  assert.equal(silent.box.reach.is, "backend-silent");
  assert.match(silent.box.reach.error, /ECONNREFUSED/);
  delete world.backend!.faults.held;
  await app.boxes.sweep();
  const back = (await harness.behavior.callRpc("boxPage", { box: box.id })) as { box: { reach: { is: string } } };
  assert.equal(back.box.reach.is, "answers");
});

test("a start clears the last start's steps when it is asked, so a start under way shows only its own (069 section 7)", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await app.boxes.enrolled(await only(app));
  await harness.behavior.callRpc("stop", { threadId: THREAD, box: box.name });
  await harness.behavior.callRpc("start", { threadId: THREAD, box: box.name });
  const started = (await app.boxes.find(box.id))!;
  assert.ok(Object.keys(started.timings).some((step) => step.startsWith("start.")), "a finished start keeps its steps");
  await harness.behavior.callRpc("stop", { threadId: THREAD, box: box.name });
  const backend = world.backend!;
  const startGuest = backend.start!.bind(backend);
  let during: string[] | null = null;
  Object.assign(backend, {
    start: async (...args: Parameters<typeof startGuest>) => {
      during = Object.keys((await app.boxes.find(box.id))!.timings).filter((step) => step.startsWith("start."));
      return startGuest(...args);
    },
  });
  await harness.behavior.callRpc("start", { threadId: THREAD, box: box.name });
  assert.deepEqual(during, [], "no step of the last start while this one is under way");
  assert.ok(Object.keys((await app.boxes.find(box.id))!.timings).some((step) => step.startsWith("start.")), "and this start's own once it is done");
});

const RESET_WHY = "none of the marker's MAC addresses (bc:24:11:00:00:01) is on this box's interfaces (bc:24:11:00:00:02)";

async function armed(app: Awaited<ReturnType<typeof start>>["app"], box: BoxRecord): Promise<BoxRecord> {
  return (await app.boxes.update(box, () => ({ identityMarkedAt: Date.now() })))!;
}

async function identityResetIn(app: Awaited<ReturnType<typeof start>>["app"], box: BoxRecord, machines: string): Promise<void> {
  const { command } = await app.boxes.transports(box);
  const ran = await command!.run(`mkdir -p ${IDENTITY_STATE} && printf '%s\\n' ${quote(`2026-10-30T17:04:02Z ${RESET_WHY}; BB machines removed: ${machines}`)} >> ${IDENTITY_STATE}/identity-resets`);
  assert.equal(ran.exitCode, 0, ran.stderr);
}

async function enrolledAgain(app: Awaited<ReturnType<typeof start>>["app"], boxId: string): Promise<BoxRecord> {
  return until("the box enrolled again", async () => {
    const box = await app.boxes.find(boxId);
    return box?.identityReset?.enrolledAgainAt && box.enrol.state === "enrolled" ? box : null;
  });
}

type DoctorJson = { sections: { title: string; report: { ok: boolean; checks: { id: string; status: string; detail: string; fix: string | null }[] } }[] };

async function resetChecks(harness: Awaited<ReturnType<typeof start>>["harness"]) {
  const doctor = JSON.parse((await harness.behavior.runCli(["doctor", "--json"])).stdout ?? "{}") as DoctorJson;
  return doctor.sections.find((each) => each.title === "Identity resets")?.report.checks ?? [];
}

test("a box whose own identity reset took its BB machine is kept: the old machine removed first, then a new one made, logged in its box log, and named by the doctor (070)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await armed(app, await only(app));
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  const machine = `host-${box.id}`;
  await identityResetIn(app, box, machine);
  world.hosts.set(machine, { ...world.hosts.get(machine)!, status: "disconnected" });
  world.events.length = 0;
  await app.enrolment.sweep();
  const again = await enrolledAgain(app, box.id);
  const replacement = `host-${box.id}-2`;
  assert.equal(again.enrol.hostId, replacement, "a new machine, not the old one given back");
  assert.equal(again.state, "ready");
  assert.deepEqual(world.events.filter((event) => event.startsWith("delete ") || event.startsWith("create ")), [`delete ${machine}`, `create ${replacement}`]);
  assert.ok(!world.hosts.has(machine), "the old machine is gone, so its credentials no longer work");
  assert.deepEqual(world.bootstraps, [box.id, box.id], "BB's bootstrap of the new machine, never a reconnect of the old one");
  assert.deepEqual(
    { why: again.identityReset?.why, machine: again.identityReset?.machine, machineAgain: again.identityReset?.machineAgain, retired: again.identityReset?.retiredAt !== null },
    { why: RESET_WHY, machine, machineAgain: replacement, retired: true },
  );
  const events = app.boxLog.events(box.id).filter((event) => event.kind === "identity-reset" || event.kind === "enrolled-again");
  assert.deepEqual(events.map((event) => [event.kind, event.by.is]), [["identity-reset", "bb-box"], ["enrolled-again", "bb-box"]]);
  assert.match(events[0]!.words ?? "", new RegExp(`^Box ${box.name} reset its identity at 2026-10-30 17:04:02 UTC, as none of the marker's MAC addresses .*\\. BB's machine ${machine} went with it, so BB Box enrols the box again as a new BB machine, and keeps it\\.$`));
  assert.match(events[1]!.words ?? "", new RegExp(`^Box ${box.name} joined BB again as machine ${replacement}, in place of ${machine}, \\d+ s after BB Box found its identity reset\\.$`));
  const [check] = await resetChecks(harness);
  assert.deepEqual([check?.id, check?.status], [`identity-reset.${box.name}`, "warn"]);
  assert.match(check!.detail, new RegExp(`BB Box kept the box and enrolled it again, at .* UTC, as BB machine ${replacement}\\.$`));
  await app.enrolment.sweep();
  assert.deepEqual(world.bootstraps, [box.id, box.id], "once enrolled again, the old reset is not acted on again");
});

test("a removal of the old machine that fails keeps the box out of BB, never enrolling, until a later sweep removes it, then a new machine is made (070)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await armed(app, await only(app));
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  const machine = `host-${box.id}`;
  await identityResetIn(app, box, machine);
  world.hosts.set(machine, { ...world.hosts.get(machine)!, status: "disconnected" });
  let refusals = 2;
  world.bbRemovals.set(machine, async () => {
    if (refusals-- > 0) throw Object.assign(new Error("HTTP 503: BB is busy"), { status: 503 });
    world.hosts.delete(machine);
  });
  for (let sweep = 0; sweep < 2; sweep++) {
    await app.enrolment.sweep();
    const waiting = await until("the reset recorded", async () => {
      const current = await app.boxes.find(box.id);
      return current?.identityReset ? current : null;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const current = (await app.boxes.find(box.id))!;
    assert.deepEqual([current.enrol.state, current.enrol.hostId, current.identityReset?.retiredAt], ["off", null, null], `sweep ${sweep + 1}: not enrolling, and not given the old machine back`);
    assert.equal(waiting.state, "ready");
    const [check] = await resetChecks(harness);
    assert.equal(check?.status, "fail");
    assert.match(check!.detail, new RegExp(`BB has not yet confirmed the removal of machine ${machine}`));
  }
  await app.enrolment.sweep();
  const again = await enrolledAgain(app, box.id);
  assert.equal(again.enrol.hostId, `host-${box.id}-2`);
  assert.deepEqual(world.bootstraps, [box.id, box.id]);
});

test("a thread's own machine whose identity reset is never removed nor enrolled again: the box is kept, and the doctor fails it, naming the thread (070, 033)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const { hostId, boxId } = await newBox(harness, world);
  const box = await armed(app, (await app.boxes.find(boxId))!);
  assert.equal(box.role, "machine");
  await identityResetIn(app, box, hostId);
  world.hosts.set(hostId, { ...world.hosts.get(hostId)!, status: "disconnected" });
  world.events.length = 0;
  await app.enrolment.sweep();
  const kept = await until("the reset recorded", async () => {
    const current = await app.boxes.find(boxId);
    return current?.identityReset ? current : null;
  });
  await app.enrolment.sweep();
  assert.equal(kept.state, "ready");
  assert.equal((await app.boxes.find(boxId))?.role, "machine", "not released");
  assert.deepEqual(world.events.filter((event) => event.startsWith("delete ") || event.startsWith("create ")), [], "its machine is BB's to remove: removing it would release the box with the thread's worktree");
  assert.deepEqual(world.bootstraps.filter((key) => key === THREAD), [THREAD], "no bootstrap of the old machine either");
  const [check] = await resetChecks(harness);
  assert.equal(check?.status, "fail");
  assert.match(check!.detail, new RegExp(`It is the machine of thread ${THREAD}, and BB Box removes no thread's machine`));
  assert.match(check!.fix ?? "", new RegExp(`Copy what thread ${THREAD} needs from the box`));
});

test("one of your machines whose BB machine BB removes after its identity reset is kept and enrolled again, never released; one that does not answer then is kept, named by the doctor, and decided once it answers (070, 036)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const provider = harness.inspection.registrations.machineProviders.get("bb-box")!;
  const box = await armed(app, await addMachine(harness, app, { kind: "linux", name: "build-1" }));
  const machine = box.enrol.hostId!;
  await identityResetIn(app, box, machine);
  world.hosts.delete(machine);
  assert.deepEqual(await within(provider.remove({ resource: { boxId: box.id }, hostId: machine } as never), "BB's removal"), { status: "removed" });
  const kept = await enrolledAgain(app, box.id);
  assert.deepEqual([kept.threadId, kept.state, kept.name], [OPERATOR, "ready", "build-1"]);
  assert.notEqual(kept.enrol.hostId, machine);
  assert.deepEqual(app.boxLog.events(box.id).map((event) => event.kind).filter((kind) => kind === "released" || kind === "release-asked"), []);

  const quiet = await armed(app, await addMachine(harness, app, { kind: "linux", name: "build-2" }));
  const fake = app.backends.get(quiet.backend) as FakeBackend;
  fake.faults.silent = quiet.guest!.ref;
  world.hosts.delete(quiet.enrol.hostId!);
  assert.deepEqual(await within(provider.remove({ resource: { boxId: quiet.id }, hostId: quiet.enrol.hostId } as never), "BB's removal of a box that does not answer", 30_000), { status: "removed" });
  const waiting = await app.boxes.find(quiet.id);
  assert.equal(waiting?.state, "ready", "kept: BB Box could not read whether it reset");
  assert.deepEqual([waiting?.enrol.state, waiting?.removedMachineToCheck?.machine], ["off", quiet.enrol.hostId]);
  const [check] = (await resetChecks(harness)).filter((each) => each.id === "identity-reset.build-2");
  assert.equal(check?.status, "warn");
  assert.match(check!.detail, /BB Box could not read whether the box's identity reset/);
  fake.faults.silent = undefined;
  await app.enrolment.sweep();
  await until("one of your machines with no reset of its own released once it answers (036)", async () => (await app.boxes.find(quiet.id)) === null);
});

test("a reset record that names another BB machine, as in a box copied from another, or none, as in the source of a clone made outside bb-box, or one BB Box never armed, changes nothing (070)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await armed(app, await only(app));
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  const machine = `host-${box.id}`;
  await identityResetIn(app, box, "host_of_its_source");
  world.hosts.set(machine, { ...world.hosts.get(machine)!, status: "disconnected" });
  world.events.length = 0;
  await app.enrolment.sweep();
  assert.deepEqual(world.bootstraps, [box.id, box.id], "its own machine reconnected, as after any reboot");
  assert.ok(!world.events.includes(`delete ${machine}`), world.events.join("\n"));
  const after = await app.boxes.find(box.id);
  assert.equal(after?.identityReset ?? null, null);
  assert.equal(after?.enrol.hostId, machine);

  const provider = harness.inspection.registrations.machineProviders.get("bb-box")!;
  const unarmed = await addMachine(harness, app, { kind: "linux", name: "build-3" });
  await identityResetIn(app, unarmed, unarmed.enrol.hostId!);
  world.hosts.delete(unarmed.enrol.hostId!);
  assert.deepEqual(await within(provider.remove({ resource: { boxId: unarmed.id }, hostId: unarmed.enrol.hostId } as never), "BB's removal"), { status: "removed" });
  assert.equal(await app.boxes.find(unarmed.id), null, "a box BB Box never armed is removed with its machine, as before (036)");

  const mine = await armed(app, await addMachine(harness, app, { kind: "linux", name: "build-4" }));
  world.hosts.delete(mine.enrol.hostId!);
  assert.deepEqual(await within(provider.remove({ resource: { boxId: mine.id }, hostId: mine.enrol.hostId } as never), "BB's removal"), { status: "removed" });
  assert.equal(await app.boxes.find(mine.id), null, "with no record of a reset, removing one of your machines in BB still removes it (036)");
  assert.deepEqual(app.boxLog.events(box.id).filter((event) => event.kind === "identity-reset"), []);
});

test("a reset record BB Box cannot read is not taken for no reset: an unreadable record keeps the box (070)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const provider = harness.inspection.registrations.machineProviders.get("bb-box")!;
  const box = await armed(app, await addMachine(harness, app, { kind: "linux", name: "build-5" }));
  const { command } = await app.boxes.transports(box);
  assert.equal((await command!.run(`mkdir -p ${IDENTITY_STATE}/identity-resets`)).exitCode, 0, "a record that is not a readable file");
  world.hosts.delete(box.enrol.hostId!);
  assert.deepEqual(await within(provider.remove({ resource: { boxId: box.id }, hostId: box.enrol.hostId } as never), "BB's removal"), { status: "removed" });
  const kept = await app.boxes.find(box.id);
  assert.equal(kept?.state, "ready");
  assert.match(kept?.removedMachineToCheck?.why ?? "", /could not read \/var\/lib\/bb-box\/identity-resets/);
});

test("an enrolment again after an identity reset that fails is tried again at the next sweep, and the doctor fails until it works (070)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await armed(app, await only(app));
  await until("enrolment", async () => (await app.boxes.find(box.id))?.enrol.state === "enrolled");
  const machine = `host-${box.id}`;
  await identityResetIn(app, box, machine);
  world.hosts.set(machine, { ...world.hosts.get(machine)!, status: "disconnected" });
  world.bootstrapError = "BB's server did not answer";
  await app.enrolment.sweep();
  await until("the enrolment again failed", async () => {
    const current = await app.boxes.find(box.id);
    return current?.identityReset && current.enrol.state === "failed" ? current : null;
  });
  const [failed] = await resetChecks(harness);
  assert.equal(failed?.status, "fail");
  assert.match(failed!.detail, /BB Box kept the box; BB Box has not yet enrolled it again as a BB machine\. Its last try failed: .*BB's server did not answer/);
  world.bootstrapError = null;
  await app.enrolment.sweep();
  const again = await enrolledAgain(app, box.id);
  assert.equal(again.state, "ready");
  assert.equal((await resetChecks(harness))[0]?.status, "warn");
});

test("a stale read of no reset never releases a box whose reset another check recorded meanwhile; it is enrolled again instead (070, 036)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const provider = harness.inspection.registrations.machineProviders.get("bb-box")!;
  const box = await armed(app, await addMachine(harness, app, { kind: "linux", name: "build-6" }));
  const machine = box.enrol.hostId!;
  const backend = app.backends.get(box.backend)!;
  const transports = backend.transports.bind(backend);
  let letReadEnd: () => void = () => {};
  const readEnds = new Promise<void>((resolve) => (letReadEnd = resolve));
  let reads = 0;
  Object.assign(backend, {
    transports: async (...args: Parameters<typeof transports>) => {
      const real = await transports(...args);
      const command = real.command!;
      return {
        ...real,
        command: new Proxy(command, {
          get(target, property) {
            if (property === "run") {
              return async (script: string, options?: Parameters<typeof command.run>[1]) => {
                if (!script.includes(`${IDENTITY_STATE}/identity-resets`) || reads++ > 0) return target.run(script, options);
                await readEnds;
                return { exitCode: 0, stdout: "absent\n", stderr: "", timedOut: false, truncated: false, durationMs: 1 };
              };
            }
            const value = Reflect.get(target, property, target) as unknown;
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        }),
      };
    },
  });
  world.hosts.delete(machine);
  const removal = provider.remove({ resource: { boxId: box.id }, hostId: machine } as never);
  await until("the read under way", async () => reads > 0);
  await app.boxes.identityResetFound((await app.boxes.find(box.id))!, { at: Date.parse("2026-10-30T17:04:02Z"), why: RESET_WHY, machine });
  letReadEnd();
  assert.deepEqual(await within(removal, "BB's removal"), { status: "removed" });
  const kept = await app.boxes.find(box.id);
  assert.equal(kept?.state, "ready", "not released: its reset is recorded and its recovery pending");
  assert.equal(kept?.identityReset?.machine, machine);
  assert.deepEqual(app.boxLog.events(box.id).map((event) => event.kind).filter((kind) => kind === "release-asked" || kind === "released"), []);
  await app.enrolment.sweep();
  const again = await enrolledAgain(app, box.id);
  assert.notEqual(again.enrol.hostId, machine);
});

test("BB's removal of a machine after its box's reset returns at once, while BB still holds the machine removing, and the box is enrolled again once BB is done (070)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true }, { manualRemoveMs: 60_000 });
  t.after(() => harness.lifecycle.dispose());
  const provider = harness.inspection.registrations.machineProviders.get("bb-box")!;
  const box = await armed(app, await addMachine(harness, app, { kind: "linux", name: "build-7" }));
  const machine = box.enrol.hostId!;
  await identityResetIn(app, box, machine);
  world.hosts.set(machine, { ...world.hosts.get(machine)!, status: "disconnected", lifecycle: { ...world.hosts.get(machine)!.lifecycle, phase: "removing" } });
  world.bbRemovals.set(machine, async () => {});
  const started = Date.now();
  assert.deepEqual(await within(provider.remove({ resource: { boxId: box.id }, hostId: machine } as never), "BB's removal", 3_000), { status: "removed" });
  assert.ok(Date.now() - started < 3_000, "it does not wait for BB to finish the removal it is part of");
  assert.ok(world.hosts.has(machine), "BB still holds the machine, removing");
  const waiting = await app.boxes.find(box.id);
  assert.deepEqual([waiting?.identityReset?.machine, waiting?.identityReset?.retiredAt, waiting?.enrol.state], [machine, null, "off"]);
  world.hosts.delete(machine);
  const again = await enrolledAgain(app, box.id);
  assert.notEqual(again.enrol.hostId, machine);
});

const formsSeen = new WeakMap<object, Set<string>>();

async function untilForm(harness: Awaited<ReturnType<typeof start>>["harness"], count: number) {
  const seen = formsSeen.get(harness) ?? new Set<string>();
  formsSeen.set(harness, seen);
  const form = await until(`form ${count}`, async () => harness.inspection.pendingInteractions.find((each) => !seen.has(each.id)) ?? null);
  seen.add(form.id);
  return form;
}

test("while the provider's bill and its list of snapshots cannot be read, box_snapshots, bb box snapshot list and the Box panel say a billed snapshot's price is not known, never the price saved with it", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const provider = new FakeSnapshots();
  provider.attach(world.backend!, Date.now);
  provider.onProvider = { price: { amount: 0.056, currency: "USD", per: "day", known: true, included: 2 }, forkWhy: "a fork of one could act as its source" };
  provider.restoreWay = "new-guest";
  provider.bill = { currency: "USD", included: 2, used: 0, dailyEach: 0.056, refs: [] };
  provider.billed();
  await tool("box_acquire", {});
  const box = await only(app);
  const taken = await harness.behavior.runCli(["snapshot", "take", box.name, "--thread", THREAD, "--name", "then"]);
  assert.equal(taken.exitCode, 0, taken.stderr);
  assert.match((await harness.behavior.runCli(["snapshot", "list", "--thread", THREAD])).stdout ?? "", /\$0\.056 a day past the plan's 2/);
  provider.bill = new Error("boat did not answer");
  provider.listing = new Error("boat did not answer");
  await app.snapshots.sweep();
  const listed = text(await tool("box_snapshots", { box: box.name }));
  assert.match(listed, / · price unknown\b/);
  assert.doesNotMatch(listed, /\$0\.056/);
  const cli = (await harness.behavior.runCli(["snapshot", "list", "--thread", THREAD])).stdout ?? "";
  assert.match(cli, / · price unknown\b/);
  assert.doesNotMatch(cli, /\$0\.056/);
  const json = JSON.parse((await harness.behavior.runCli(["snapshot", "list", box.name, "--thread", THREAD, "--json"])).stdout ?? "[]") as { price: { known: boolean } | null }[];
  assert.deepEqual(json.map((record) => record.price?.known), [false]);
  const page = (await harness.behavior.callRpc("boxPage", { box: box.id })) as BoxPageState;
  assert.deepEqual(page.snapshots?.records.map((record) => record.price?.known), [false]);
});

const SAVED_PRICE = { amount: 0.056, currency: "USD", per: "day", known: true } as const;
const SAVED_FIGURES = /0\.056\b|\$1\.68\b/;
const BILLED_DAILY = 0.0448;

type Harness = Awaited<ReturnType<typeof start>>["harness"];
type App = Awaited<ReturnType<typeof start>>["app"];
type Tool = Awaited<ReturnType<typeof start>>["tool"];

async function cliSaid(harness: Harness, args: readonly string[]): Promise<string> {
  const ran = await harness.behavior.runCli(["snapshot", ...args]);
  return `${ran.stdout ?? ""}${ran.stderr ?? ""}`;
}

function jsonOrNull(said: string): unknown {
  try {
    return JSON.parse(said);
  } catch {
    return null;
  }
}

function priceOf(value: unknown): unknown {
  return (value as { price?: unknown } | null)?.price;
}

async function snapshotSurfaces(harness: Harness, app: App, tool: Tool, box: BoxRecord, name: string): Promise<Record<string, string>> {
  const at = ["--thread", THREAD];
  const tab = (await harness.behavior.callRpc("snapshots.tab", null)) as { groups: { rows: { name: string; price: unknown }[] }[]; line: { paid: string[] } };
  const page = (await harness.behavior.callRpc("boxPage", { box: box.id })) as BoxPageState;
  const settings = (await app.configuration.state()).backends.find((backend) => backend.id === "fake");
  const keepCheck = jsonOrNull(await cliSaid(harness, ["keep", box.name, name, ...at, "--days", "10", "--check", "--json"])) as { price: unknown; snapshot: unknown } | null;
  return {
    "tab row": JSON.stringify(tab.groups.flatMap((group) => group.rows).find((row) => row.name === name)?.price),
    "tab summary": tab.line.paid.join("; "),
    "panel card": JSON.stringify(page.snapshots?.records.find((record) => record.name === name)?.price),
    settings: JSON.stringify(settings?.snapshots ?? null),
    box_snapshots: text(await tool("box_snapshots", { box: box.name })),
    "snapshot list": await cliSaid(harness, ["list", ...at]),
    "snapshot list --json": JSON.stringify((JSON.parse(await cliSaid(harness, ["list", box.name, ...at, "--json"])) as { name: string }[]).find((record) => record.name === name)),
    "keep --check": await cliSaid(harness, ["keep", box.name, name, ...at, "--days", "10", "--check"]),
    "keep --check --json": JSON.stringify([priceOf(keepCheck), priceOf(keepCheck?.snapshot)]),
    "held words": app.snapshots.heldOn("fake")?.words ?? "",
    "held rate": JSON.stringify(app.snapshots.paidOn("fake").held),
  };
}

function shownNoSavedPrice(surfaces: Record<string, string>, when: string): void {
  for (const [surface, said] of Object.entries(surfaces)) assert.doesNotMatch(said, SAVED_FIGURES, `${when}: ${surface} shows the price saved with the snapshot`);
}

test("no surface shows the price saved with a billed snapshot: with a fresh bill at another price, an unread bill, a trial offer with no price, or a lost snapshot", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const provider = new FakeSnapshots();
  provider.attach(world.backend!, Date.now);
  const offered = { amount: BILLED_DAILY, currency: "USD" as const, per: "day" as const, known: true, included: 2 };
  provider.onProvider = { price: offered, forkSafeFrom: 7 };
  provider.restoreWay = "new-guest";
  provider.bill = { currency: "USD", included: 2, used: 0, dailyEach: BILLED_DAILY, refs: [] };
  provider.billed();
  await tool("box_acquire", {});
  const box = await only(app);
  const at = ["--thread", THREAD];
  const taken = JSON.parse(await cliSaid(harness, ["take", box.name, ...at, "--name", "then", "--json"])) as { snapshot: { id: string; price: unknown } };
  assert.deepEqual(taken.snapshot.price, offered, "take");
  const id = taken.snapshot.id;
  const saved = () => app.snapshotStore.updateRecord(id, { price: SAVED_PRICE, forkSafe: 7 });
  saved();

  const fresh = await snapshotSurfaces(harness, app, tool, box, "then");
  shownNoSavedPrice(fresh, "with a fresh bill");
  for (const surface of ["tab row", "panel card", "snapshot list --json"]) assert.match(fresh[surface]!, /"amount":0\.0448/, surface);
  for (const surface of ["box_snapshots", "snapshot list"]) assert.match(fresh[surface]!, /\$0\.0448 a day past the plan's 2/, surface);
  assert.equal(fresh["keep --check --json"], JSON.stringify([offered, offered]));
  assert.match(fresh["keep --check"]!, /at \$0\.0448 a day past the plan's 2/);
  assert.match(fresh["held words"]!, /\$0\.0448 a day past the plan's 2$/);
  const kept = JSON.parse(await cliSaid(harness, ["keep", box.name, "then", ...at, "--days", "10", "--json"])) as { snapshot: unknown; check: { price: unknown } };
  assert.deepEqual([priceOf(kept.snapshot), kept.check.price], [offered, offered], "keep --json");
  saved();
  assert.deepEqual(priceOf(JSON.parse(await cliSaid(harness, ["unkeep", box.name, "then", ...at, "--json"]))), offered, "unkeep --json");
  saved();
  const restored = await cliSaid(harness, ["restore", box.name, "then", ...at, "--replace", "--json"]);
  const answer = JSON.parse(restored) as { snapshot: unknown; undo: unknown };
  assert.deepEqual([priceOf(answer.snapshot), priceOf(answer.undo)], [offered, offered], `restore --json: ${restored}`);
  const restoredBox = (await app.boxes.find(box.id))!;
  saved();

  provider.bill = new Error("boat did not answer");
  await app.snapshots.sweep();
  const unread = await snapshotSurfaces(harness, app, tool, restoredBox, "then");
  shownNoSavedPrice(unread, "with the bill unread");
  assert.match(unread["snapshot list"]!, /"then".* · price unknown\b/);
  assert.match(unread["tab summary"]!, /held, at prices? BB Box does not know/);

  provider.onProvider = { price: null, forkSafeFrom: 7 };
  shownNoSavedPrice(await snapshotSurfaces(harness, app, tool, restoredBox, "then"), "with a trial offer that gives no price");
  provider.onProvider = { price: offered, forkSafeFrom: 7 };

  provider.bill = { currency: "USD", included: 2, used: 0, dailyEach: BILLED_DAILY, refs: [] };
  await app.snapshots.sweep();
  app.snapshotStore.updateRecord(id, { state: "lost", price: SAVED_PRICE });
  const lost = await snapshotSurfaces(harness, app, tool, restoredBox, "then");
  shownNoSavedPrice(lost, "lost");
  assert.match(lost["snapshot list"]!, /"then".* · price unknown\b/);
});

test("box_snapshot, box_snapshots and box_snapshot_delete: an agent takes, lists and deletes its own, its take past the limit replaces its oldest, and another thread can list, see, restore and delete none of them (070 unit 5, G12)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  new FakeSnapshots().attach(world.backend!, Date.now);
  await tool("box_acquire", {});
  const box = await only(app);
  const one = text(await tool("box_snapshot", { box: box.name, name: "one", note: "before the migration" }));
  assert.match(one, new RegExp(`^Took snapshot "one" \\(sn[a-z2-7]{12}\\) of box ${box.name} in [0-9.]+ s: it holds its disk\\.\\nSize: size unknown\\. Price: no charge\\.\\nBox ${box.name} holds 1 of 5 snapshots\\.\\n\\nNext: box_restore with box "${box.name}" and snapshot "one" restores it\\. box_snapshot_delete deletes it\\.$`));
  assert.equal((await harness.behavior.runCli(["option", "set", "general.snapshots.perBox=2"])).exitCode, 0);
  await tool("box_snapshot", { box: box.name, name: "two" });
  const three = text(await tool("box_snapshot", { box: box.name, name: "three" }));
  assert.match(three, /holds 2 of 2 snapshots\.\nThe box was at its limit of 2, so BB Box deleted the oldest snapshot an agent of this thread took and nobody kept: "one"\./);
  const listed = text(await tool("box_snapshots", {}));
  assert.match(listed, new RegExp(`^Box ${box.name} \\(${box.id}\\), [^:]+: snapshots of its disk, or its disk and memory, while it runs\\.\\n  "two" \\(sn`));
  assert.match(listed, /\n  2 of 2 for this box\.\n\nNext: /);
  const [two, threeRecord] = app.snapshotStore.records({ box: box.id }).sort((a, b) => a.takenAt - b.takenAt);
  const deleted = text(await tool("box_snapshot_delete", { box: box.name, snapshot: two!.id }));
  assert.match(deleted, new RegExp(`^Deleted snapshot "two" \\(${two!.id}\\) of box ${box.name}: .*\\nBox ${box.name} holds 1 of 2 snapshots\\.`));

  const OTHER = "thr_other";
  world.threads.set(OTHER, makeThreadResponse({ id: OTHER, projectId: PROJECT, environmentId: "env_two", providerId: "claude-code" }));
  for (const [name, input] of [
    ["box_snapshots", { box: box.name }],
    ["box_snapshot", { box: box.name }],
    ["box_snapshot_delete", { box: box.name, snapshot: threeRecord!.id }],
    ["box_restore", { box: box.name, snapshot: threeRecord!.id, replace: true }],
  ] as const) {
    const refused = await tool(name, input, OTHER);
    assert.equal(typeof refused === "string" ? false : refused.isError, true, name);
    assert.match(text(refused), /no box|No box|not found|has no box/i, name);
  }
  await tool("box_acquire", {}, OTHER);
  const theirs = (await app.boxes.list(OTHER))[0]!;
  assert.match(text(await tool("box_snapshots", { box: theirs.name }, OTHER)), /\n  No snapshots\./);
  for (const [name, input] of [
    ["box_snapshot_delete", { box: theirs.name, snapshot: threeRecord!.id }],
    ["box_restore", { box: theirs.name, snapshot: threeRecord!.id, replace: true }],
    ["box_snapshot_delete", { box: theirs.name, snapshot: "three" }],
  ] as const) {
    assert.match(text(await tool(name, input, OTHER)), new RegExp(`That box has no snapshot "${input.snapshot}"`), `${name} with a guessed ID or name`);
  }
  assert.ok(app.snapshotStore.record(threeRecord!.id), "nothing of the thread's was touched");
});

test("an agent refused a snapshot that is the person's reads that fact alone, with no Next: line pointing it at a person or at other tools (126)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  new FakeSnapshots().attach(world.backend!, Date.now);
  await tool("box_acquire", {});
  const box = await only(app);
  await tool("box_snapshot", { box: box.name, name: "one" });
  const [one] = app.snapshotStore.records({ box: box.id });
  app.snapshotStore.updateRecord(one!.id, { keptUntil: Date.now() + 86_400_000 });
  const refused = await tool("box_snapshot_delete", { box: box.name, snapshot: one!.id });
  assert.equal(isError(refused), true);
  assert.equal(text(refused), `"one" is kept, so it is the person's. That is the person's to do, not an agent's.`);
});

test("box_release of a box whose release is held says what holds it, without the next step people read, and with one full stop (126)", async (t) => {
  const { harness, app, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  const error = `Release did not finish: BB Box could not delete "one": it is in use. Release the box again. BB Box tries again in a few minutes.`;
  (app.boxes as unknown as { release: () => Promise<BoxRecord> }).release = async () => ({ ...box, state: "releasing", error });
  assert.equal(
    text(await tool("box_release", { box: box.name })),
    `Box ${box.name} is still being released: Release did not finish: BB Box could not delete "one": it is in use. BB Box tries again in a few minutes. BB Box keeps releasing it in the background.`,
  );
});

test("box_fork and bb box snapshot fork: with no snapshot named, box_fork checks the box before it takes one, so a box without a working identity reset leaves nothing behind; a refusal after its take deletes that snapshot and passes on the take's words; another thread finds no box (070 unit 7)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  new FakeSnapshots().attach(world.backend!, Date.now);
  await tool("box_acquire", {});
  const box = await only(app);
  const refused = await tool("box_fork", { box: box.name });
  assert.equal(typeof refused === "string" ? false : refused.isError, true);
  assert.match(text(refused), new RegExp(`^Box ${box.name} has no working identity reset now, so a copy of it would not give up its identity, and BB Box does not fork it\\.\\n\\nNext: box_status says what the box can do`));
  assert.deepEqual(app.snapshotStore.records({ box: box.id }), [], "it took nothing");
  assert.equal((await app.boxes.list(THREAD)).length, 1, "and made no box");
  await tool("box_snapshot", { box: box.name, name: "plain" });
  const command = await harness.behavior.runCli(["snapshot", "fork", box.name, "plain", "--thread", THREAD, "--check"]);
  assert.equal(command.exitCode, 1);
  assert.match(command.stderr ?? "", /had no working identity reset when "plain" was taken/);
  const snapshots = app.snapshots as unknown as Record<string, unknown>;
  snapshots.checkForkOfBox = async () => {};
  snapshots.fork = async () => {
    throw new BoxError("unsupported", "The Proxmox token lacks VM.Clone on /pool/bbbox.");
  };
  const after = text(await tool("box_fork", { box: box.name }));
  assert.match(after, /^The Proxmox token lacks VM\.Clone on \/pool\/bbbox\.\nTook snapshot "for a fork" \(sn[a-z2-7]{12}\) of box \S+ in [0-9.]+ s: it holds its disk\./);
  assert.match(after, /BB Box deleted the snapshot "for a fork" it took for this, as the fork was refused\./);
  assert.deepEqual(app.snapshotStore.records({ box: box.id }).map((record) => record.name), ["plain"], "the snapshot it took is gone");
  const OTHER = "thr_other";
  world.threads.set(OTHER, makeThreadResponse({ id: OTHER, projectId: PROJECT, environmentId: "env_two", providerId: "claude-code" }));
  assert.match(text(await tool("box_fork", { box: box.name, snapshot: "plain" }, OTHER)), /no box|No box|not found|has no box/i);
});

test("snapshot tools never add release or settings advice to fork and restore capacity refusals", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  new FakeSnapshots().attach(world.backend!, Date.now);
  await tool("box_acquire", {});
  const box = await only(app);
  app.snapshots.fork = async () => { throw new BoxError("unsupported", wholeCardsOffForFork().person, wholeCardsOffForFork().agent); };
  app.snapshots.restore = async () => { throw new BoxError("no_capacity", "Every VMID is in use, so BB Box has none for the copy a restore needs."); };
  for (const [name, input] of [["box_fork", { box: box.name, snapshot: "one", gpu: "shared" }], ["box_restore", { box: box.name, snapshot: "one", replace: true }]] as const) {
    const answer = text(await tool(name, input));
    assert.doesNotMatch(answer, /\n\nNext:/, answer);
    assert.doesNotMatch(answer, /[Rr]elease|settings|widen|raise/, answer);
  }
});

test("071 unit 8: box_acquire takes gpu whole and box_fork too; the provider's room hears the asking thread, and a refusal of a whole card reaches the agent in its own words", async (t) => {
  const linux: BoxKind = { ...FAKE_KINDS[0]!, gpuParts: ["none", "shared", "whole"] };
  const { harness, app, world, tool } = await start(undefined, { kinds: [linux, FAKE_KINDS[1]!] });
  t.after(() => harness.lifecycle.dispose());
  new FakeSnapshots().attach(world.backend!, Date.now);
  const off = text(await tool("box_acquire", { kind: "linux", gpu: "whole" }));
  assert.equal(off, "Not made: whole cards are off on this install. A box with gpu shared shares a card with other boxes. BB Box changed nothing.", "whole cards are off until the install turns them on");
  const before = app.configuration.exported();
  const turned = await app.configuration.apply({ ...before, general: { ...before.general, wholeCards: true } }, before.revision);
  assert.ok(turned.ok, JSON.stringify(turned.ok ? null : turned));
  const backend = world.backend! as unknown as { capacity: Backend["capacity"] };
  const capacity = backend.capacity.bind(backend);
  const asked: (string | undefined)[] = [];
  const words = "Not made: no card on the fake host is free for a whole card now: card 0 has lone-pine running. A box with gpu shared shares a card with other boxes. BB Box changed nothing.";
  backend.capacity = async (kind, size, pending, signal, asking) => {
    if (size.gpu !== "whole") return capacity(kind, size, pending, signal, asking);
    asked.push(asking?.threadId);
    return { ok: false, message: 'No card on the fake host is free for a whole card now: card 0 has lone-pine (in thread "Train") running. Release a box on one of the cards, ask for gpu shared, or ask for gpu none.', agentMessage: words, warm: null, hosts: [] };
  };
  assert.equal(text(await tool("box_acquire", { kind: "linux", gpu: "whole" })), words);
  assert.deepEqual(asked, [THREAD]);
  assert.equal((await app.boxes.list(THREAD)).length, 0, "a refused acquire makes no box");
  const forked: unknown[] = [];
  app.snapshots.fork = async (_caller, _box, _standing, _ref, input) => {
    forked.push(input?.gpu);
    throw new BoxError("no_capacity", "Not forked: no card on the fake host is free for a whole card now. A fork with gpu shared or none takes no whole card. BB Box copied nothing.");
  };
  (app.snapshots as unknown as Record<string, unknown>).checkForkOfBox = async () => {};
  const booted = await app.boxes.acquire({ threadId: THREAD, projectId: PROJECT, kind: "linux" });
  await app.boxes.settled(booted);
  const fork = text(await tool("box_fork", { box: booted.name, snapshot: "one", gpu: "whole" }));
  assert.deepEqual(forked, ["whole"]);
  assert.match(fork, /A fork with gpu shared or none takes no whole card\. BB Box copied nothing\./);
});

test("071 unit 10: box_resize gives an agent its own words when the check after an install failed, and no person's command", async (t) => {
  const { harness, app, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  const card = { card: "GPU-0", index: 0, model: "Fake RTX", memoryMiB: 24_576 };
  const gpu = { from: "none", to: "shared", way: "restart", card, fromCard: null, toCard: card, stopped: false, installs: "580.142", others: [], words: "GPU: none → shared, card 0 · Restart.", refusal: null } as const;
  const answer = {
    box,
    from: { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "none" },
    to: { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "shared" },
    plan: { parts: [], room: { ok: true, message: null, warm: null, hosts: [] }, downSeconds: 15, gpu },
    changed: true,
    installed: { driver: "580.142", from: "none", problem: "its desktop came up on the CPU" },
  } as const;
  (app.boxes as unknown as { resize: () => Promise<typeof answer> }).resize = async () => answer;
  const said = text(await tool("box_resize", { box: box.name, gpu: "shared", restart: true }));
  assert.match(said, /but its check after the restart failed: its desktop came up on the CPU\. No agent tool updates it again\./, said);
  assert.doesNotMatch(said, /bb box gpu update/, "an agent is not given the person's command");
});

test("071 unit 8, round 2: while whole cards are off, the schemas agents get for box_acquire and box_fork and the CLI's help offer no whole card, and once they are on they do, from the next session", async (t) => {
  const { harness, app } = await start();
  t.after(() => harness.lifecycle.dispose());
  const resolution = { threadId: THREAD, projectId: PROJECT };
  const gpuOf = async (name: string) => {
    const selected = (await harness.behavior.resolveAgentConfiguration(resolution as never)) as unknown as { tools: { name: string; inputSchema?: { properties?: Record<string, { enum?: string[]; description?: string }> } }[] };
    const tool = selected.tools.find((each) => each.name === name);
    assert.ok(tool, `${name} is selected`);
    return tool.inputSchema?.properties?.gpu;
  };
  const toolCount = ((await harness.behavior.resolveAgentConfiguration(resolution as never)) as unknown as { tools: unknown[] }).tools.length;
  assert.ok(toolCount > 20, `every tool is still selected: ${toolCount}`);
  assert.deepEqual((await gpuOf("box_acquire"))?.enum, ["none", "shared"]);
  assert.doesNotMatch((await gpuOf("box_acquire"))?.description ?? "", /whole/);
  assert.deepEqual((await gpuOf("box_fork"))?.enum, ["none", "shared"]);
  assert.deepEqual((await gpuOf("box_resize"))?.enum, ["none", "shared"]);
  assert.doesNotMatch((await gpuOf("box_resize"))?.description ?? "", /whole/);
  const help = async (words: readonly string[]) => (await harness.behavior.runCli([...words, "--help"])).stdout ?? "";
  assert.doesNotMatch((await help(["resize"])).split("\n").find((line) => /^\s+--gpu /.test(line)) ?? "", /whole/);
  assert.match((await help(["resize"])).split("\n").find((line) => /^\s+--gpu /.test(line)) ?? "", /The box's GPU: none, or shared, one card other boxes may share\./);
  assert.match(await help(["acquire"]), /--gpu <value> +The box's GPU: none, or shared, one card other boxes may share\./);
  assert.doesNotMatch(await help(["acquire"]), /whole/);
  assert.doesNotMatch((await help(["snapshot", "fork"])).split("\n").find((line) => /^\s+--gpu /.test(line)) ?? "", /whole/);
  const before = app.configuration.exported();
  const turned = await app.configuration.apply({ ...before, general: { ...before.general, wholeCards: true } }, before.revision);
  assert.ok(turned.ok, JSON.stringify(turned.ok ? null : turned));
  assert.deepEqual((await gpuOf("box_acquire"))?.enum, ["none", "shared", "whole"]);
  assert.match((await gpuOf("box_acquire"))?.description ?? "", /where its provider has whole cards on/);
  assert.deepEqual((await gpuOf("box_fork"))?.enum, ["none", "shared", "whole"]);
  assert.deepEqual((await gpuOf("box_resize"))?.enum, ["none", "shared", "whole"]);
  assert.match((await help(["resize"])).split("\n").find((line) => /^\s+--gpu /.test(line)) ?? "", /The box's GPU: none; shared, one card other boxes may share; or whole, a card to itself\./);
  assert.match(await help(["acquire"]), /--gpu <value> +The box's GPU: none; shared, one card other boxes may share; or whole, a card to itself\./);
  assert.match((await help(["snapshot", "fork"])).split("\n").find((line) => /^\s+--gpu /.test(line)) ?? "", /shared or whole/);
});

test("071 unit 8, round 2: BB Box reads its skills' names from its manifest, as the tool selection must list them", () => {
  assert.deepEqual(manifestSkills()?.sort(), ["bb-box", "bb-box-setup"]);
});

test("box_acquire, box_resize, box_start and box_snapshot keep a refusal's own words and never tell an agent to release a box or change a setting", async (t) => {
  const linux: BoxKind = { ...FAKE_KINDS[0]!, gpuParts: ["none", "shared"] };
  const { harness, app, world, tool } = await start(undefined, { kinds: [linux, FAKE_KINDS[1]!] });
  t.after(() => harness.lifecycle.dispose());
  new FakeSnapshots().attach(world.backend!, Date.now);
  const backend = world.backend!;
  const capacity = backend.capacity.bind(backend);
  const gpuRefusal = "Not made: no card on the fake host can take a shared GPU now. A box with gpu none has no GPU. BB Box changed nothing.";
  backend.capacity = async (kind, size, pending) => {
    if ((size as { gpu?: string }).gpu === "shared") {
      return { ok: false, message: "No card has room. Release a box on a card, or raise the boxes per card in BB Box's settings.", agentMessage: gpuRefusal, warm: null, hosts: [] };
    }
    return capacity(kind, size, pending);
  };
  const shared = text(await tool("box_acquire", { kind: "linux", gpu: "shared" }));
  assert.equal(shared, gpuRefusal);
  assert.equal((await app.boxes.list(THREAD)).length, 0, "a refused acquire makes no box");

  backend.capacity = async () => ({ ok: false, message: "The host has no room for another guest.", warm: null, hosts: [] });
  const full = text(await tool("box_acquire", { kind: "linux" }));
  assert.equal(full, "The host has no room for another guest.");
  assert.doesNotMatch(full, /[Rr]elease|settings|widen|raise|another kind/);

  backend.capacity = capacity;
  backend.offer([FAKE_KINDS[0]!, FAKE_KINDS[1]!]);
  const unsupported = text(await tool("box_acquire", { kind: "linux", gpu: "shared" }));
  assert.match(unsupported, /A box with gpu none has no GPU\. BB Box changed nothing\.$/);
  assert.doesNotMatch(unsupported, /\n\nNext:/);
  assert.doesNotMatch(unsupported, /[Rr]elease|settings|Call box_status/);

  backend.offer([linux, FAKE_KINDS[1]!]);
  assert.ok(!isError(await tool("box_acquire", { kind: "linux" })));
  const box = await only(app);
  backend.resizeWays = { cores: "live", memory: "live", disk: "live", shrinks: true };
  const resizeRefusal = "Not resized: no card is free for this box. The box keeps its shared GPU. BB Box changed nothing.";
  backend.resizeRoom = { ok: false, message: "No card is free. Release a desktop box, or raise the boxes per card.", agentMessage: resizeRefusal, warm: null, hosts: [] };
  const resized = text(await tool("box_resize", { box: box.name, memory_gib: 8 }));
  assert.equal(resized, resizeRefusal);
  backend.resizeRoom = { ok: false, message: "The host has 1 GiB of memory free, less than the 4 GiB more the box needs.", warm: null, hosts: [] };
  const grown = text(await tool("box_resize", { box: box.name, memory_gib: 8 }));
  assert.equal(grown, "The host has 1 GiB of memory free, less than the 4 GiB more the box needs.");
  assert.doesNotMatch(grown, /[Rr]elease|settings|widen|raise/);

  assert.ok(!isError(await tool("box_stop", { box: box.name })));
  backend.startFault = new AudienceError("Container 100 was not started: Release another desktop box, or raise the desktops per GPU.", "Container 100 was not started: box_start asks for its card again.");
  const started = text(await tool("box_start", { box: box.name }));
  assert.equal(started, "Starting the box failed: Container 100 was not started: box_start asks for its card again.");
  assert.doesNotMatch(started, /[Rr]elease|settings|raise|widen/);

  app.snapshots.take = async () => {
    throw new BoxError("limit_reached", "Box holds 5 snapshots, the most allowed.");
  };
  const capped = text(await tool("box_snapshot", { box: box.name }));
  assert.equal(capped, "Box holds 5 snapshots, the most allowed.\n\nNext: box_snapshot_delete deletes a snapshot this thread took.");
  assert.doesNotMatch(capped, /[Ss]ettings|[Rr]elease|raise|widen/);
  app.snapshots.take = async () => {
    throw new BoxError("no_capacity", "Not taken: the pool is full. BB Box changed nothing.");
  };
  const pooled = text(await tool("box_snapshot", { box: box.name }));
  assert.equal(pooled, "Not taken: the pool is full. BB Box changed nothing.");

  const acquire = backend.acquire.bind(backend);
  backend.acquire = async () => {
    throw new BackendError("no_capacity", "No card has room. Release a box on a card.", gpuRefusal);
  };
  const late = text(await tool("box_acquire", { kind: "linux" }));
  assert.match(late, new RegExp(`^Box \\S+ failed: ${gpuRefusal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
  assert.doesNotMatch(late, /\n\nNext:|Release a box|settings|another kind/);
  backend.acquire = acquire;
});

test("box_restore restores the agent's own box at once with an undo; with agents' restores off it asks for a yes through a form, and a cancel, a wrong answer and a changed plan restore nothing (070 unit 5, G11)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const provider = new FakeSnapshots();
  provider.attach(world.backend!, Date.now);
  await tool("box_acquire", {});
  const box = await app.boxes.enrolled(await only(app));
  await tool("box_snapshot", { box: box.name, name: "one" });
  assert.match(text(await tool("box_restore", { box: box.name, snapshot: "one", replace: false })), /BB Box changed nothing\.\n\nNext: box_restore with replace true replaces it\.$/);
  const direct = text(await tool("box_restore", { box: box.name, snapshot: "one", replace: true }));
  assert.match(direct, new RegExp(`^Restored box ${box.name} to "one" \\(sn`));
  assert.match(direct, /Its undo is "before the restore at \d\d:\d\d" \(sn[a-z2-7]{12}\): a restore to it undoes this\./);
  assert.equal(harness.inspection.pendingInteractions.length, 0, "no form for its own box");

  assert.equal((await harness.behavior.runCli(["option", "set", "general.snapshots.agentsRestore=false"])).exitCode, 0);
  provider.order.length = 0;
  const cancelled = tool("box_restore", { box: box.name, snapshot: "one", replace: true });
  const form = await untilForm(harness, 1);
  assert.equal(form.rendererId, "restore");
  assert.equal(form.title, `Restore ${box.name} to "one"?`);
  const payload = form.payload as { asks: string; losses: string[]; undo: { name: string }; runsOnIt: boolean; plan: string; changed: boolean };
  assert.equal(payload.asks, "settings");
  assert.deepEqual(payload.losses, []);
  assert.equal(payload.runsOnIt, false);
  assert.equal(payload.changed, false);
  harness.behavior.cancelInteraction(form.id);
  assert.match(text(await cancelled), new RegExp(`^BB Box did not restore box ${box.name}: the form was cancelled in the thread\\. Nothing changed\\.`));

  const wrong = tool("box_restore", { box: box.name, snapshot: "one", replace: true });
  const second = await untilForm(harness, 2);
  harness.behavior.submitInteraction(second.id, { restore: true, plan: "not this plan" });
  assert.match(text(await wrong), /the form's answer was not a yes to this restore\. Nothing changed\./);

  world.terminals.set("term_x", { id: "term_x", hostId: box.enrol.hostId!, title: "shell", command: "bash", status: "running", createdAt: Date.now() });
  assert.match(text(await tool("box_restore", { box: box.name, snapshot: "one", replace: true })), /would end what is on it now: a BB terminal is open on it\. BB Box changed nothing\.$/, "the form does not take an agent past a terminal");
  world.terminals.delete("term_x");
  const changing = tool("box_restore", { box: box.name, snapshot: "one", replace: true });
  const third = await untilForm(harness, 3);
  const thirdPayload = third.payload as { plan: string; losses: string[] };
  assert.equal((await harness.behavior.runCli(["snapshot", "take", box.name, "--thread", THREAD, "--name", "taken meanwhile"])).exitCode, 0);
  harness.behavior.submitInteraction(third.id, { restore: true, plan: thirdPayload.plan });
  const fourth = await untilForm(harness, 4);
  const fourthPayload = fourth.payload as { plan: string; losses: string[]; changed: boolean };
  assert.equal(fourthPayload.changed, true, "a snapshot taken meanwhile: it asks again");
  assert.notEqual(fourthPayload.plan, thirdPayload.plan);
  assert.ok(!provider.order.includes("power-off"), "nothing stopped while it asked");
  harness.behavior.submitInteraction(fourth.id, { restore: true, plan: fourthPayload.plan });
  const yes = text(await changing);
  assert.match(yes, /It was restored on a yes given in this thread\./);
  assert.ok(provider.order.includes("power-off"));
  const asked = app.boxLog.events(box.id).filter((event) => event.kind === "restore-asked").at(-1)!;
  assert.match(asked.words!, /; on a yes given in thread thr_one\.$|; on a yes given in ".*" \(thr_one\)\.$/);
});

test("a box threads run on: box_restore is refused until machine restores are on; then it asks through the form even with agents' restores on, holds every turn on the machine from the yes until the box is ready, and asks BB to send them after (070 unit 5, G17's hold)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true }, { liveChecks: true });
  t.after(() => harness.lifecycle.dispose());
  const provider = new FakeSnapshots();
  provider.attach(world.backend!, Date.now);
  const machine = await addMachine(harness, app, { kind: "linux", name: "dev-desk" });
  const hostId = machine.enrol.hostId!;
  world.workspaceHost = hostId;
  world.onHost.set(hostId, [{ id: THREAD, title: "Asks", status: "idle", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  assert.match(text(await tool("box_snapshot", { box: "dev-desk", name: "before the upgrade" })), /^Took snapshot "before the upgrade"/);
  assert.match((await harness.behavior.runCli(["snapshot", "machine-restores", "off"])).stdout ?? "", /^Restores of boxes threads run on are off, for live checks/);
  const off = text(await tool("box_restore", { box: "dev-desk", snapshot: "before the upgrade", replace: true }));
  assert.match(off, /BB Box does not restore such a box yet: that stays off until BB Box can hold every turn on it while it restores/);
  assert.equal(harness.inspection.pendingInteractions.length, 0);

  assert.match((await harness.behavior.runCli(["snapshot", "machine-restores", "on"])).stdout ?? "", /^Restores of boxes threads run on are on until BB Box restarts/);
  const noUndo = await harness.behavior.runCli(["snapshot", "restore", "dev-desk", "before the upgrade", "--machine", "--replace", "--no-undo", "--force"]);
  assert.match(noUndo.stderr ?? "", /always takes an undo before it restores a box threads run on/);
  const hook = harness.inspection.registrations.hooks["message.dispatch"]!;
  const onIt = makeMessageDispatchHookContext({ host: { id: hostId } });
  assert.deepEqual(await hook(onIt), { action: "proceed" });
  provider.order.length = 0;
  const restoring = tool("box_restore", { box: "dev-desk", snapshot: "before the upgrade", replace: true });
  const form = await untilForm(harness, 1);
  const payload = form.payload as { asks: string; losses: string[]; runsOnIt: boolean; plan: string };
  assert.equal(payload.asks, "machine");
  assert.equal(payload.runsOnIt, true);
  assert.deepEqual(payload.losses, ['"Asks" runs on it: its worktree, uncommitted files and session there go']);
  assert.deepEqual(await hook(onIt), { action: "proceed" }, "nothing is held before the yes");
  app.snapshotHolds!.arm("stopped", 300);
  const rechecks = harness.inspection.recheckCount;
  harness.behavior.submitInteraction(form.id, { restore: true, plan: payload.plan });
  await until("the restore's stop", async () => provider.order.includes("power-off"));
  const asked = Date.now();
  const held = await hook(onIt);
  assert.equal(held.action, "wait");
  const again = (held as { sendAt: number }).sendAt;
  assert.ok(again >= asked + 15_000 && again <= Date.now() + 15_000, "BB asks again within 15 s, whether or not a recheck reaches the row");
  assert.equal((held as { reason: string }).reason, "BB Box is restoring box dev-desk, the machine this thread runs on. This message waits until the box is ready again.");
  assert.ok(heldWords({ name: "x".repeat(200) }).length <= 200, "BB refuses a wait reason over 200 characters");
  assert.ok(heldWords({ name: "a".repeat(63) }).includes("a".repeat(63)));
  assert.deepEqual(await hook(makeMessageDispatchHookContext({ host: { id: "host_elsewhere" } })), { action: "proceed" }, "other machines' turns go on");
  const said = text(await restoring);
  assert.match(said, /^Restored box dev-desk to "before the upgrade"/);
  assert.match(said, /It was restored on a yes given in this thread\./);
  await until("the hold to end", async () => (await hook(onIt)).action === "proceed");
  assert.ok(harness.inspection.recheckCount > rechecks, "BB Box asked BB to send the held messages");
  const events = app.boxLog.events(machine.id).filter((event) => event.kind === "restore-asked" || event.kind === "restored");
  assert.equal(events.length, 2);
  for (const event of events) assert.match(event.words!, /on a yes given in/);
  assert.ok(app.snapshotStore.records({ box: machine.id }).some((record) => record.undoOf !== null), "an undo was taken");
});

test("bb box option sets each backend's ceiling on paid snapshots and the agents' two switches, and refuses a backend that is not there (070 unit 5)", async (t) => {
  const { harness, app } = await start();
  t.after(() => harness.lifecycle.dispose());
  const set = await harness.behavior.runCli(["option", "set", "general.snapshots.ceilings.fake=7.50", "general.snapshots.agentsRestore=false", "general.snapshots.agentsMemory=false"]);
  assert.equal(set.exitCode, 0, set.stderr);
  assert.deepEqual(app.configuration.exported().general.snapshots, { agentsRestore: false, agentsMemory: false, ceilings: { fake: 7.5 } });
  assert.match((await harness.behavior.runCli(["option", "get", "general.snapshots.ceilings.fake"])).stdout ?? "", /^general\.snapshots\.ceilings\.fake = 7\.5: The most a month/);
  assert.match((await harness.behavior.runCli(["option", "list"])).stdout ?? "", /\ngeneral\.snapshots\.ceilings\.fake = 7\.5: /);
  const cents = await harness.behavior.runCli(["option", "set", "general.snapshots.ceilings.fake=7.555"]);
  assert.notEqual(cents.exitCode, 0);
  assert.match(cents.stderr ?? "", /in whole cents, such as 5 or 7\.50/);
  const nowhere = await harness.behavior.runCli(["option", "set", "general.snapshots.ceilings.nowhere=3"]);
  assert.notEqual(nowhere.exitCode, 0);
  assert.match(nowhere.stderr ?? "", /There is no backend by the ID a ceiling on paid snapshots names\. That name is not shown/);
  assert.equal((await harness.behavior.runCli(["option", "unset", "general.snapshots.ceilings.fake", "general.snapshots.agentsRestore", "general.snapshots.agentsMemory"])).exitCode, 0);
  assert.equal(app.configuration.exported().general.snapshots, undefined);
});

test("when BB Box cannot tell where the thread runs, the snapshot tools count its own box as one it runs on, and show only what it took there (070 unit 5)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  new FakeSnapshots().attach(world.backend!, Date.now);
  await tool("box_acquire", {});
  const box = await app.boxes.enrolled(await only(app));
  assert.equal((await harness.behavior.runCli(["snapshot", "take", box.name, "--thread", THREAD, "--name", "the person's"])).exitCode, 0);
  assert.match(text(await tool("box_snapshots", { box: box.name })), /\n  "the person's" \(sn/);
  world.threadsError = new Error("BB is restarting");
  const listed = text(await tool("box_snapshots", { box: box.name }));
  assert.match(listed, /\n  No snapshots, and one you cannot see\./);
  assert.doesNotMatch(listed, /the person's/);
  assert.doesNotMatch(text(await tool("box_status", { box: box.name })), /the person's/);
});

test("allBoxes says each box's thread and whether it works, when it was last started and last active, and no busy flag without history (069 unit 4)", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const before = Date.now();
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux" });
  await app.boxes.idle();
  const box = await only(app);
  const [entry] = (await harness.behavior.callRpc("allBoxes", null)) as { box: { id: string }; thread: { id: string; running: boolean } | null; busy: unknown; startedAt: number; activeAt: number }[];
  assert.equal(entry!.box.id, box.id);
  assert.equal(entry!.thread?.id, THREAD);
  assert.equal(typeof entry!.thread?.running, "boolean");
  assert.equal(entry!.busy, null);
  assert.ok(entry!.startedAt >= before - 1000);
  assert.ok(entry!.activeAt >= entry!.startedAt);
  const page = (await harness.behavior.callRpc("boxPage", { box: box.id })) as { busy: unknown };
  assert.equal(page.busy, null);

  const machine = await addMachine(harness, app, { kind: "linux", name: "mine" });
  world.onHost.set(machine.enrol.hostId!, [{ id: "thr_worker", title: "Build", status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  const asked = Date.now();
  const mine = ((await harness.behavior.callRpc("allBoxes", null)) as { box: { id: string }; owner: string; activeAt: number; busy: unknown; threads: { id: string; running: boolean }[] }[]).find((each) => each.box.id === machine.id)!;
  assert.equal(mine.owner, "yours");
  assert.deepEqual(mine.threads.map((thread) => [thread.id, thread.running]), [["thr_worker", true]], "allBoxes gives a machine its threads, so the list needs no second answer for them");
  assert.ok(mine.activeAt >= asked, "a thread working on it now makes it active now");
  assert.equal(mine.busy, null);
  const listed = (await harness.behavior.callRpc("machines.list", null)) as { machines: Record<string, unknown>[] };
  assert.equal(listed.machines[0]!.busy, undefined, "machines.list no longer reads box history");
});

test("070 unit 8: bb box snapshot keep and unkeep, a release that copies what was kept first, and a released box's kept snapshot kept longer, checked for a fork and deleted without a thread", async (t) => {
  const { harness, app, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  const provider = new FakeSnapshots();
  provider.attach(world.backend!, Date.now);
  assert.equal((await harness.behavior.runCli(["acquire", "linux", "--thread", THREAD])).exitCode, 0);
  const box = await only(app);
  assert.equal((await harness.behavior.runCli(["snapshot", "take", box.name, "--thread", THREAD, "--name", "old image"])).exitCode, 0);
  const refused = await harness.behavior.runCli(["snapshot", "keep", box.name, "old image", "--thread", THREAD]);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr ?? "", /Taken before .*'s image had the identity reset: "old image" could not be forked after a release, so BB Box does not keep it\. Its identity reset was off when it was taken, as in a box from an image prepared before the reset was turned on: refresh the Linux image and make the box again\. \(unsupported\)/);
  const [record] = app.snapshotStore.records();
  app.snapshotStore.updateRecord(record!.id, { forkSafe: 7 });
  const check = await harness.behavior.runCli(["snapshot", "keep", box.name, "old image", "--thread", THREAD, "--days", "10", "--check"]);
  assert.equal(check.exitCode, 0, check.stderr);
  assert.match(check.stdout ?? "", /^Keeping "old image" \(sn\w+\) of box .* until \d{4}-\d{2}-\d{2} makes it yours: no agent can delete it, it outlives its box's release, and a fork of it after then is one of your machines\./);
  assert.match(check.stdout ?? "", /BB Box first copies this snapshot in full into a template that cannot start: .*\nNothing changed\.\n$/);
  assert.equal(app.snapshotStore.record(record!.id)?.keptUntil, null, "--check changes nothing");
  const kept = await harness.behavior.runCli(["snapshot", "keep", box.name, "old image", "--thread", THREAD, "--days", "10"]);
  assert.match(kept.stdout ?? "", /^Kept "old image" \(sn\w+\) of box .* until \d{4}-\d{2}-\d{2}\./);
  const unkept = await harness.behavior.runCli(["snapshot", "unkeep", box.name, "old image", "--thread", THREAD]);
  assert.match(unkept.stdout ?? "", /is no longer kept: it goes with its box again\.\n$/);
  await harness.behavior.runCli(["snapshot", "keep", box.name, "old image", "--thread", THREAD]);
  assert.match((await harness.behavior.runCli(["release", box.name, "--thread", THREAD])).stdout ?? "", /Released box/);
  assert.equal(app.snapshotStore.record(record!.id)?.guest, "held-copy");
  const longer = await harness.behavior.runCli(["snapshot", "keep", box.id, record!.id, "--days", "60"]);
  assert.equal(longer.exitCode, 0, longer.stderr);
  assert.match(longer.stdout ?? "", /Its box was released, so it lives on as a held copy, guest copy\d, a template that cannot start/);
  assert.match((await harness.behavior.runCli(["snapshot", "unkeep", box.id, record!.id])).stderr ?? "", /only its keep holds "old image"\. Delete it instead, or keep it longer\./);
  assert.match((await harness.behavior.runCli(["snapshot", "fork", box.id, record!.id, "--check"])).stdout ?? "", /^Forking "old image" \(sn\w+\) of box .*, its box was released \d{4}-\d{2}-\d{2}, taken .* would make one of your machines/);
  assert.match((await harness.behavior.runCli(["snapshot", "delete", box.id, record!.id])).stdout ?? "", /its held copy, guest copy\d, is deleted\./);
  assert.equal(app.snapshotStore.records().length, 0);
});

test("on a Linux desktop, a recording logs no place for actions by reference, as BB Box cannot know where they land, and keeps the typing as a count (102)", async (t) => {
  const { harness, app, box, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  app.recordings.begin(box.id, 0, "linux");
  await tool("computer_type", { box: box.name, ref: refOf(tree, '"New task"'), text: "Buy milk" });
  await tool("computer_act", { box: box.name, action: "click", ref: refOf(tree, '"Add"') });
  const events = app.recordings.end(box.id)!;
  assert.deepEqual(
    events.map((event) => (event.type === "typing" ? `typing ${event.characters} ${event.area ? "at a place" : "with no place"}` : event.type)),
    ["typing 8 with no place", "typing 0 with no place"],
  );
  assert.equal(events[0]!.type === "typing" && events[0]!.placeUnknown, true, "so the clip zooms only where the screen changed");
});

test("while a desktop box records, its computer use is logged for the clip: clicks where they land, chords, and typing as a count, never its text (073)", async (t) => {
  const kind: BoxKind = { ...FAKE_KINDS[1]!, id: "macos-desktop", label: "macOS desktop", capabilities: { ...FAKE_KINDS[1]!.capabilities, os: "macos" } };
  const { harness, app, box, tool, file } = await desktopBox({ kind });
  t.after(() => harness.lifecycle.dispose());
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const field = refOf(tree, '"New task"');
  const add = refOf(tree, '"Add"');
  await tool("computer_type", { box: box.name, ref: field, text: "before the recording" });
  assert.equal(app.recordings.end(box.id), null, "nothing is logged while no recording runs");
  app.recordings.begin(box.id, 0, "linux");
  await tool("computer_type", { box: box.name, ref: field, text: "Buy milk" });
  await tool("computer_type", { box: box.name, window: 100, keys: "ctrl+s" });
  await tool("computer_act", { box: box.name, action: "click", ref: add });
  const events = app.recordings.end(box.id)!;
  assert.deepEqual(
    events.map((event) => (event.type === "typing" ? `typing ${event.characters}` : event.type === "keys" ? `keys ${event.chord.modifiers.join("+")}+${event.chord.key}` : event.type)),
    ["typing 8", "typing 0", "keys ctrl+S", "click"],
  );
  const typed = events[0]!;
  assert.ok(typed.type === "typing" && typed.area && typed.area.width === 600 && !typed.secret, "the field's frame, for the zoom");
  const clicked = events.at(-1)!;
  assert.ok(clicked.type === "click" && clicked.button === "left" && clicked.count === 1 && clicked.area?.width === 80, "the button's frame");
  assert.ok(clicked.type === "click" && clicked.x === clicked.area!.x + 40 && clicked.y === clicked.area!.y + 20, "at its centre");
  const tasks = readDesktop(file).windows.find((window) => window.id === 100)!;
  assert.ok(clicked.type === "click" && typed.type === "typing", "a click and typing");
  assert.deepEqual([clicked.window, typed.window], [0, 1].map(() => ({ x: tasks.x, y: tasks.y, width: tasks.width, height: tasks.height })), "the window each was in, so the clip can tell what an action changed itself");
  assert.doesNotMatch(JSON.stringify(events), /milk/, "the text typed is not in the log");
});

test("typing whose field BB Box cannot tell, into a window's focused element or as a single key, is logged as secret, so the clip shows no pill and draws no zoom for it (073)", async (t) => {
  const { harness, app, box, tool } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const field = refOf(tree, '"New task"');
  app.recordings.begin(box.id, 0, "linux");
  await tool("computer_type", { box: box.name, ref: field, text: "Buy milk" });
  await tool("computer_type", { box: box.name, window: 100, text: "4711" });
  await tool("computer_type", { box: box.name, window: 100, keys: "5" });
  const events = app.recordings.end(box.id)!;
  assert.deepEqual(
    events.map((event) => (event.type === "typing" ? `typing ${event.characters}${event.secret ? " secret" : ""}` : event.type)),
    ["typing 8", "typing 0", "typing 4 secret", "typing 0 secret", "typing 1 secret"],
  );
});

test("a change of a desktop's control lets go of the keys a recording holds down, so a person's next key is not a shortcut (073)", async (t) => {
  const { harness, app, box } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  app.recordings.begin(box.id, 0, "linux");
  app.recordings.person(box.id, { type: "key", keysym: 0xffe3, down: true });
  const took = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: string | null };
  assert.equal(took.error, null);
  app.recordings.person(box.id, { type: "key", keysym: 0x61, down: true });
  assert.deepEqual(
    app.recordings.end(box.id)!.map((event) => event.type),
    ["typing"],
  );
});

test("a person's keys are read as the desktop's server names Command and Option, so on a Mac whose server takes Alt as Command, Option types and Command is a shortcut (073)", async (t) => {
  const base = FAKE_KINDS[1]!;
  const altCommand: BoxKind = {
    ...base,
    capabilities: { ...base.capabilities, displays: base.capabilities.displays.map((display) => (display.protocol === "rfb" ? { ...display, macKeys: "alt-command" as const } : display)) },
  };
  const { harness, app, box, world } = await desktopBox({ kind: altCommand });
  t.after(() => harness.lifecycle.dispose());
  const viewer = "viewer-one-0001";
  const session = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=${viewer}`);
  await session.receive(new TextEncoder().encode("RFB 003.008\n"));
  await session.receive(Uint8Array.of(1));
  await session.receive(Uint8Array.of(1));
  await until("the box's server", async () => world.backend!.rfb.connections.length === 1);
  const [rfb] = world.backend!.rfb.connections;
  const took = (await harness.behavior.callRpc("takeControl", { threadId: THREAD, box: box.id, viewer })) as { error: string | null };
  assert.equal(took.error, null);
  app.recordings.begin(box.id, 0, "macos");
  const key = (down: boolean, keysym: number) => Uint8Array.of(4, down ? 1 : 0, 0, 0, (keysym >>> 24) & 0xff, (keysym >>> 16) & 0xff, (keysym >>> 8) & 0xff, keysym & 0xff);
  const keys = [key(true, 0xffe7), key(true, 0x61), key(false, 0x61), key(false, 0xffe7), key(true, 0xffe9), key(true, 0x63)];
  for (const each of keys) await session.receive(each);
  await until("the keys to reach the box", async () => rfb!.received.byteLength === keys.length * 8);
  const events = app.recordings.end(box.id)!;
  assert.deepEqual(
    events.map((event) => (event.type === "keys" ? `${event.chord.modifiers.join("+")}+${event.chord.key}` : event.type)),
    ["typing", "super+C"],
  );
});

const TOOLS_TAKING_NO_SESSION = ["list_windows", "launch_app", "list_apps", "bring_to_front", "kill_app"];
const A_LONG_CAPTURE_MS = 60_000;

test("while a desktop records, BB Box hides the driver's own agent cursor in a session of its own, names that session on each call that takes one, and shows the cursor again at the stop, in the same session, so its refs stay good (073)", async (t) => {
  const { harness, app, box, tool, file } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const add = refOf(tree, '"Add"');
  const before = readDesktop(file).calls.length;
  assert.equal(await app.computer.hideAgentCursor(box, A_LONG_CAPTURE_MS), true);
  await tool("computer_act", { box: box.name, action: "click", ref: add });
  await tool("computer_windows", { box: box.name });
  const during = readDesktop(file);
  const session = during.calls.find((call) => call.tool === "start_session")?.args.session;
  assert.match(String(session), /^bb-box-[0-9a-f]{8}$/);
  assert.deepEqual(during.agentCursorShownBySession, { [String(session)]: false }, "its cursor hidden");
  const named = during.calls.slice(before).filter((call) => !["start_session", "set_agent_cursor_enabled"].includes(call.tool));
  assert.ok(named.some((call) => call.tool === "click"), "the click was done");
  for (const call of named) assert.equal(call.args.session, TOOLS_TAKING_NO_SESSION.includes(call.tool) ? undefined : session, `${call.tool} carries the session only where it takes one`);
  assert.equal(await app.computer.showAgentCursor(box), true);
  assert.deepEqual(readDesktop(file).agentCursorShownBySession, { [String(session)]: true }, "its cursor shows again at the stop");
  const after = readDesktop(file).calls.length;
  const clicked = await tool("computer_act", { box: box.name, action: "click", ref: add });
  assert.ok(!isError(clicked), `a ref read while it recorded still works: ${text(clicked)}`);
  assert.ok(readDesktop(file).calls.slice(after).every((call) => !TOOLS_TAKING_NO_SESSION.includes(call.tool) === (call.args.session === session)), "later calls stay in its session");
  assert.equal(await app.computer.showAgentCursor(box), false, "nothing hidden twice");
  assert.equal(await app.computer.hideAgentCursor(box, A_LONG_CAPTURE_MS), true);
  assert.deepEqual(readDesktop(file).agentCursorShownBySession, { [String(session)]: false }, "the next recording hides it in the same session");
});

test("a recording's hidden agent cursor is hidden again in a new session with the driver, and in its own session if the driver ended it; a driver with no sessions keeps its cursor (073)", async (t) => {
  const { harness, app, box, tool, file } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const tree = text(await tool("computer_observe", { box: box.name, window: 100 }));
  const add = refOf(tree, '"Add"');
  assert.equal(await app.computer.hideAgentCursor(box, A_LONG_CAPTURE_MS), true);
  const session = String(readDesktop(file).calls.find((call) => call.tool === "start_session")?.args.session);
  editDesktop(file, (desktop) => void (desktop.endedNamedSessions = [session]));
  const clicked = await tool("computer_act", { box: box.name, action: "click", ref: add });
  assert.ok(!isError(clicked), text(clicked));
  const calls = readDesktop(file).calls;
  assert.equal(calls.filter((call) => call.tool === "start_session").length, 2, "its session started again once the driver refused a call in it");
  assert.ok(calls.some((call) => call.tool === "click" && call.args.session === session), "and the click was done in it");
  editDesktop(file, (desktop) => void (desktop.endedSession = desktop.sessions));
  await tool("computer_observe", { box: box.name, window: 100 });
  assert.equal(readDesktop(file).calls.filter((call) => call.tool === "start_session").length, 3, "hidden again in the driver's new session");
  assert.equal(readDesktop(file).agentCursorShownBySession?.[session], false);
  assert.equal(await app.computer.showAgentCursor(box), true);

  editDesktop(file, (desktop) => void (desktop.sessionlessLikeCuaBefore030 = true));
  editDesktop(file, (desktop) => void (desktop.endedSession = desktop.sessions));
  await tool("computer_observe", { box: box.name, window: 100 });
  assert.equal(await app.computer.hideAgentCursor(box, A_LONG_CAPTURE_MS), false, "an older driver cannot hide it");
  const plain = readDesktop(file).calls.length;
  await tool("computer_act", { box: box.name, action: "click", ref: add });
  assert.ok(readDesktop(file).calls.slice(plain).every((call) => call.args.session === undefined));
  assert.equal(await app.computer.showAgentCursor(box), false, "so the clip keeps the driver's cursor");
});

test("a recording's hidden agent cursor comes back by itself as its capture ends at the limit, stays shown in a new session with the driver, and its stop still draws BB Box's pointer for that capture (073)", async (t) => {
  const { harness, app, box, tool, file } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  await tool("computer_observe", { box: box.name, window: 100 });
  assert.equal(await app.computer.hideAgentCursor(box, 150), true);
  const session = String(readDesktop(file).calls.find((call) => call.tool === "start_session")?.args.session);
  assert.equal(readDesktop(file).agentCursorShownBySession?.[session], false);
  await until("the cursor back as the capture ends", async () => readDesktop(file).agentCursorShownBySession?.[session] === true);
  const starts = () => readDesktop(file).calls.filter((call) => call.tool === "start_session").length;
  const before = starts();
  editDesktop(file, (desktop) => void (desktop.endedSession = desktop.sessions));
  await tool("computer_observe", { box: box.name, window: 100 });
  assert.equal(starts(), before + 1, "a new session with the driver");
  assert.equal(readDesktop(file).agentCursorShownBySession?.[session], true, "which leaves the cursor shown");
  assert.equal(await app.computer.showAgentCursor(box), true, "the capture had it hidden throughout, so its stop draws BB Box's pointer");
  assert.equal(await app.computer.showAgentCursor(box), false, "and only once");
});

test("where the driver's agent cursor came back during a capture, its stop keeps the driver's cursor in the clip (073)", async (t) => {
  const { harness, app, box, tool, file } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  await tool("computer_observe", { box: box.name, window: 100 });
  assert.equal(await app.computer.hideAgentCursor(box, A_LONG_CAPTURE_MS), true);
  editDesktop(file, (desktop) => {
    desktop.sessionlessLikeCuaBefore030 = true;
    desktop.endedSession = desktop.sessions;
  });
  await tool("computer_observe", { box: box.name, window: 100 });
  assert.equal(await app.computer.showAgentCursor(box), false);
});

test("showing the hidden agent cursor again waits for the driver to confirm it, tries again after a short wait, and once more as BB Box next connects to the driver (073)", async (t) => {
  const { harness, app, box, tool, file } = await desktopBox({ computer: { cursorRestoreRetryMs: [50, 100, 150] } });
  t.after(() => harness.lifecycle.dispose());
  await tool("computer_observe", { box: box.name, window: 100 });
  const shows = () => readDesktop(file).calls.filter((call) => call.tool === "set_agent_cursor_enabled" && call.args.enabled === true).length;
  assert.equal(await app.computer.hideAgentCursor(box, A_LONG_CAPTURE_MS), true);
  const session = String(readDesktop(file).calls.find((call) => call.tool === "start_session")?.args.session);
  editDesktop(file, (desktop) => void (desktop.cursorShowsRefused = 2));
  assert.equal(await app.computer.showAgentCursor(box), true, "the capture had it hidden throughout");
  assert.equal(readDesktop(file).agentCursorShownBySession?.[session], false, "the driver refused to show it");
  await until("the cursor shown on a later try", async () => readDesktop(file).agentCursorShownBySession?.[session] === true);
  assert.equal(shows(), 3);

  assert.equal(await app.computer.hideAgentCursor(box, A_LONG_CAPTURE_MS), true);
  editDesktop(file, (desktop) => void (desktop.cursorShowsRefused = 100));
  const before = shows();
  assert.equal(await app.computer.showAgentCursor(box), true);
  await until("every try refused", async () => shows() === before + 4);
  editDesktop(file, (desktop) => {
    desktop.cursorShowsRefused = 0;
    desktop.endedSession = desktop.sessions;
  });
  await tool("computer_observe", { box: box.name, window: 100 });
  assert.equal(readDesktop(file).agentCursorShownBySession?.[session], true, "shown as BB Box next connects");
});

test("files stay on the panel: an agent has no files tool, and another plugin cannot call the files RPC", async (t) => {
  const { harness } = await start();
  t.after(() => harness.lifecycle.dispose());
  const names = ["files.home", "files.list", "files.read", "files.readRange", "files.write", "files.create", "files.rename", "files.delete", "files.search", "files.names", "box_files"];
  for (const name of names) {
    await assert.rejects(() => harness.behavior.callAgentTool(name, { box: "box" }, { threadId: THREAD, projectId: PROJECT }), /no agent tool/);
  }
  const selected = (await harness.behavior.resolveAgentConfiguration({ threadId: THREAD, projectId: PROJECT } as never)) as { tools: { name: string }[] };
  assert.equal(selected.tools.some((each) => each.name.startsWith("files.") || each.name.includes("box_files")), false);
  const refused = await harness.behavior.callRpc("files.home", { box: "bx_missing" }, { experimental_caller: { kind: "plugin", pluginId: "other" } });
  assert.deepEqual(refused, { error: FILES_FROM_PANEL });
  const gone = await harness.behavior.callRpc("files.home", { box: "bx_missing" });
  assert.deepEqual(gone, { error: "That box is gone." });
});

test("a backend kept for other projects is not in box_list, box_acquire, bb box kinds or bb box acquire for this thread, naming it is refused, and the doctor warns when its projects are gone (#1458)", async (t) => {
  const { app, harness, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const keepFor = async (projects: readonly string[]) => {
    const document = app.configuration.exported();
    const result = await app.configuration.apply({ ...document, backends: document.backends.map((backend) => ({ ...backend, projects })) }, document.revision);
    assert.ok(result.ok, JSON.stringify(result));
  };

  await keepFor(["prj_other"]);
  const listed = text(await tool("box_list", {}));
  assert.doesNotMatch(listed, /- linux:/);
  assert.match(listed, /Every backend here is kept for certain projects, and none for this thread's, so it has no kinds to acquire\./);
  const acquired = await tool("box_acquire", { kind: "linux" });
  assert.ok(isError(acquired));
  assert.match(text(acquired), /Every backend here is kept for certain projects/);
  const named = await tool("box_acquire", { kind: "linux", on: "fake" });
  assert.ok(isError(named));
  assert.doesNotMatch(text(named), /prj_other/);
  assert.match((await harness.behavior.runCli(["kinds", "--thread", THREAD])).stdout ?? "", /^Every backend here is kept for certain projects/);
  assert.match((await harness.behavior.runCli(["kinds"])).stdout ?? "", /^linux: /m, "the person's own terminal lists every kind");
  const refused = await harness.behavior.runCli(["acquire", "linux", "--thread", THREAD]);
  assert.equal(refused.exitCode, 1);
  assert.equal((await app.boxes.list(THREAD)).length, 0);

  const doctor = await harness.behavior.runCli(["doctor"]);
  assert.match(doctor.stdout ?? "", /Projects of [^:\n]+: Kept for 1 project that is no longer in BB, so it serves no project and no thread can use it\./);

  await keepFor([PROJECT]);
  assert.match(text(await tool("box_list", {})), /- linux: /);
  const made = await tool("box_acquire", { kind: "linux", wait: false });
  assert.ok(!isError(made), text(made));
  assert.match((await harness.behavior.runCli(["doctor"])).stdout ?? "", /Projects of [^:\n]+: Kept for Project one: only their threads see it\./);
  await app.boxes.idle();
});

test("a Wayland picture hides its native pointer for an agent place and restores it when forgotten", async (t) => {
  const { harness, app, box, world } = await desktopBox();
  t.after(() => harness.lifecycle.dispose());
  const pointers: boolean[] = [];
  world.backend!.pointers = pointers;
  const one = await harness.behavior.experimental_openWebSocket(`/desktop?box=${box.id}&viewer=viewer-one-0001`);
  await until("the native pointer", async () => pointers.at(-1) === true);
  app.desktops.agentActed(box, { type: "scroll", point: { x: 100, y: 100 }, window: null }, Date.now());
  await until("the native pointer hidden", async () => pointers.at(-1) === false);
  app.desktops.forgetAgent(box.id);
  await until("the native pointer restored", async () => pointers.at(-1) === true);
  await one.close();
});

test("box_transfer transfers a box to another thread with its snapshots and running commands, after which only that thread finds it, and bb box transfer transfers it to your machines and back", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true }, { runWaitMs: 1_000 });
  t.after(() => harness.lifecycle.dispose());
  new FakeSnapshots().attach(world.backend!, Date.now);
  const RECEIVER = "thr_receiver";
  world.threads.set(RECEIVER, makeThreadResponse({ id: RECEIVER, title: "Carry on with QA", projectId: PROJECT, environmentId: "env_two", providerId: "claude-code" }));
  await tool("box_acquire", {});
  const box = await only(app);
  assert.match(text(await tool("box_snapshot", { box: box.name, name: "before" })), /^Took snapshot "before"/);
  const long = await tool("box_run", { box: box.name, command: "echo started; while [ ! -e go ]; do sleep 0.05; done; echo finished", timeout_seconds: 600 });
  const job = /as job ([0-9a-f]{12})/.exec(text(long))?.[1];
  assert.ok(job, text(long));

  await app.boxes.update(box, () => ({ state: "starting" }));
  const busy = await tool("box_transfer", { box: box.name, to: RECEIVER });
  assert.equal(text(busy), `Box ${box.name} is starting, so it stays with thread ${THREAD} for now. Commands running in the box do not stop a transfer.`);
  await app.boxes.update(box, () => ({ state: "ready" }));
  const transferred = await tool("box_transfer", { box: box.name, to: RECEIVER });
  assert.equal(isError(transferred), false, text(transferred));
  assert.match(text(transferred), new RegExp(`^Box ${box.name} is now held by thread ${RECEIVER}, from thread ${THREAD}\\. .*It is released when thread ${RECEIVER} is archived or deleted, not with thread ${THREAD}\\.$`));

  for (const [name, input] of [
    ["box_status", { box: box.name }],
    ["box_run", { box: box.name, command: "true" }],
    ["box_snapshots", { box: box.name }],
    ["box_transfer", { box: box.name, to: THREAD }],
  ] as const) {
    const refused = await tool(name, input);
    assert.equal(isError(refused), true, `${name} from the giver`);
  }
  assert.match(text(await tool("box_run", { box: box.name, command: "touch go" }, RECEIVER)), /^Exit code 0/);
  await until("the giver's job, read by the receiver", async () => /^Job [0-9a-f]{12} ended with exit code 0 in box \S+\.\n\nstdout:\nstarted\nfinished\n/.test(text(await tool("box_job", { box: box.name, job: job! }, RECEIVER))));
  const giversTab = (await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { box: unknown; transferredTo?: unknown };
  assert.deepEqual([giversTab.box, giversTab.transferredTo], [null, { name: box.name, holder: 'the thread "Carry on with QA"' }]);
  assert.deepEqual(await harness.behavior.callRpc("handBack", { threadId: THREAD, box: box.id }), { box: null, error: `Box ${box.name} was transferred to the thread "Carry on with QA", so this tab no longer shows it.` });
  assert.deepEqual(await harness.behavior.callRpc("desktop.sharp", { threadId: THREAD, box: box.id, on: true }), { error: `Box ${box.name} was transferred to the thread "Carry on with QA", so this tab no longer shows it.` });
  const transferredAway = `Box ${box.name} was transferred to thread ${RECEIVER}, so this thread no longer has it.`;
  assert.equal(text(await tool("box_stop", { box: box.name })), transferredAway, "no hint to list what the giver no longer has");
  assert.equal(text(await tool("box_snapshots", { box: box.name })), transferredAway);
  const nowhere = await tool("box_transfer", { box: box.name, to: "thr_nowhere" }, RECEIVER);
  assert.equal(text(nowhere), "BB has no thread thr_nowhere.");
  assert.match(text(await tool("box_snapshots", { box: box.name }, RECEIVER)), /\n  "before" \(sn/);
  assert.deepEqual(app.snapshotStore.records({ box: box.id }).map((record) => record.box.thread), [RECEIVER]);
  const event = app.boxLog.events(box.id).find((one) => one.kind === "transferred");
  assert.deepEqual([event?.thread, event?.by, event?.words], [THREAD, { is: "agent", threadId: THREAD }, `From thread ${THREAD} to thread ${RECEIVER}.`]);
  assert.match((await harness.behavior.runCli(["list", "--thread", RECEIVER])).stdout ?? "", new RegExp(box.name));
  assert.doesNotMatch((await harness.behavior.runCli(["list", "--thread", THREAD])).stdout ?? "", new RegExp(box.name));

  assert.equal((await harness.behavior.runCli(["option", "set", "general.boxesPerThread=1"])).exitCode, 0);
  await tool("box_acquire", {});
  const second = (await app.boxes.list(THREAD))[0]!;
  const full = await tool("box_transfer", { box: second.name, to: RECEIVER });
  assert.equal(isError(full), true);
  assert.equal(text(full), `Thread ${RECEIVER} already has 1 box, the most allowed: ${box.name}.`);
  assert.equal((await harness.behavior.runCli(["option", "set", "general.boxesPerThread=0"])).exitCode, 0);

  const toMachines = await harness.behavior.runCli(["transfer", box.name, "--thread", RECEIVER, "--to", "machines"]);
  assert.equal(toMachines.exitCode, 0, toMachines.stderr);
  assert.match(toMachines.stdout ?? "", new RegExp(`^Box ${box.name} is now held by your machines, from thread ${RECEIVER}\\..*No thread ending releases it now\\.`));
  assert.deepEqual((await app.boxes.list(OPERATOR)).map((one) => one.id), [box.id]);
  const toThread = await harness.behavior.runCli(["transfer", box.name, "--machine", "--to", RECEIVER]);
  assert.equal(toThread.exitCode, 0, toThread.stderr);
  assert.match(toThread.stdout ?? "", new RegExp(`It is released, disk and all, when thread ${RECEIVER} is archived or deleted, unless it is transferred back first: bb box transfer ${box.name} --thread ${RECEIVER} --to machines\n$`));
  assert.equal((await harness.behavior.runCli(["transfer", box.name, "--thread", RECEIVER, "--to", "machines"])).exitCode, 0);
  const back = await harness.behavior.runCli(["transfer", box.name, "--machine", "--to", THREAD, "--json"]);
  assert.equal(back.exitCode, 0, back.stderr);
  assert.equal((JSON.parse(back.stdout ?? "{}") as { from: string }).from, OPERATOR);
  assert.equal((await app.boxes.find(box.id))?.threadId, THREAD);
  const passedOn = await tool("box_transfer", { box: box.name, to: RECEIVER });
  assert.equal(text(passedOn), `Box ${box.name} is now held by thread ${RECEIVER}, from thread ${THREAD}. Its disk, processes and snapshots are as they were. It is one of the user's machines, and is released, disk and all, when thread ${RECEIVER} is archived or deleted, not with thread ${THREAD}.`);
  const toTheUsersMachines = await tool("box_transfer", { box: box.name, to: "machines" }, RECEIVER);
  assert.equal(isError(toTheUsersMachines), false, text(toTheUsersMachines));
  assert.equal(text(toTheUsersMachines), `Box ${box.name} is now held by the user's machines, from thread ${RECEIVER}. Its disk, processes and snapshots are as they were. No thread ending releases it now.`);
  const again = await harness.behavior.runCli(["transfer", box.name, "--machine", "--to", "machines"]);
  assert.equal(again.exitCode, 1);
  assert.equal(again.stderr, `Box ${box.name} is held by your machines already. (invalid_value)\n`);
});

test("what agents read about box_transfer says what it does and what it refuses, with no hint of how to use it", async (t) => {
  const { harness } = await start();
  t.after(() => harness.lifecycle.dispose());
  const selected = (await harness.behavior.resolveAgentConfiguration({ threadId: THREAD, projectId: PROJECT } as never)) as unknown as { tools: { name: string; description?: string }[] };
  const description = selected.tools.find((each) => each.name === "box_transfer")?.description ?? "";
  const help = await harness.behavior.runCli(["--help"]);
  const summary = `${help.stdout ?? ""}`.split("\n").find((line) => line.trim().startsWith("bb box transfer")) ?? "";
  const skill = readFileSync(join(import.meta.dirname, "..", "skills", "bb-box", "SKILL.md"), "utf8");
  const transferInSkill = skill.slice(skill.indexOf("`box_transfer` transfers"), skill.indexOf("A transfer is refused")).replace(/\s+/g, " ");
  for (const [where, words] of [["the description", description], ["the CLI help", summary], ["the skill", transferInSkill]] as const) {
    assert.match(words, /archived or deleted/, where);
    assert.doesNotMatch(words, /transferred back|transfer it back|[Aa]sk the user|when you are done/, where);
  }
});

test("bb box history lists a box's events newest first for its holder only, and box_status gives the most recent five", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  new FakeSnapshots().attach(world.backend!, Date.now);
  const RECEIVER = "thr_receiver";
  world.threads.set(RECEIVER, makeThreadResponse({ id: RECEIVER, projectId: PROJECT, environmentId: "env_two", providerId: "claude-code" }));
  await tool("box_acquire", {});
  const box = await only(app);
  for (const name of ["one", "two", "three", "four"]) assert.match(text(await tool("box_snapshot", { box: box.name, name })), /^Took snapshot/);
  assert.equal(isError(await tool("box_transfer", { box: box.name, to: RECEIVER })), false);
  const transferred = new RegExp(`^  \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC: Transferred by the agent in thread ${THREAD}\\. From thread ${THREAD} to thread ${RECEIVER}\\.$`);
  const total = app.boxLog.events(box.id).length;
  assert.ok(total > 5, `${total} events`);

  const history = await harness.behavior.runCli(["history", box.name, "--thread", RECEIVER]);
  assert.equal(history.exitCode, 0, history.stderr);
  const lines = (history.stdout ?? "").trimEnd().split("\n");
  assert.equal(lines[0], `Box ${box.name}'s events, newest first:`);
  assert.equal(lines.length, total + 1);
  assert.match(lines[1]!, transferred);
  assert.match(lines.at(-1)!, /UTC: Acquired by the agent in thread thr_one\.$/);
  assert.ok(lines.some((line) => /UTC: Snapshot taken by the agent in thread thr_one\. "four"/.test(line)), lines.join("\n"));
  const asJson = JSON.parse((await harness.behavior.runCli(["history", box.name, "--thread", RECEIVER, "--json"])).stdout ?? "{}") as { events: { kind: string }[] };
  assert.deepEqual([asJson.events.length, asJson.events[0]?.kind], [total, "transferred"]);
  const giver = await harness.behavior.runCli(["history", box.name, "--thread", THREAD]);
  assert.equal(giver.exitCode, 1);
  assert.equal(giver.stderr, `Box ${box.name} was transferred to thread ${RECEIVER}, so thread ${THREAD} no longer has it. To act on it, run the command again with --thread ${RECEIVER}. (not_found)\n`);

  const status = text(await tool("box_status", { box: box.name }, RECEIVER));
  const recent = status.split("\n");
  const from = recent.indexOf("Recent events, newest first:");
  assert.ok(from > 0, status);
  assert.match(recent[from + 1]!, transferred);
  assert.equal(recent.slice(from + 1).filter((line) => / UTC: /.test(line)).length, 5);
  assert.equal(recent[from + 6], `  ${total - 5} earlier events are in bb box history.`);
});

test("box_status gives an agent a transfer from your machines as from the user's machines, and bb box history keeps your machines", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  const RECEIVER = "thr_receiver";
  world.threads.set(RECEIVER, makeThreadResponse({ id: RECEIVER, projectId: PROJECT, environmentId: "env_two", providerId: "claude-code" }));
  await tool("box_acquire", {});
  const box = await only(app);
  assert.equal((await harness.behavior.runCli(["transfer", box.name, "--thread", THREAD, "--to", "machines"])).exitCode, 0);
  const named = (await app.boxes.find(box.id))!.name;
  assert.equal((await harness.behavior.runCli(["transfer", named, "--machine", "--to", RECEIVER])).exitCode, 0);

  const status = text(await tool("box_status", { box: named }, RECEIVER));
  assert.match(status, new RegExp(`UTC: Transferred by a bb box command\\. From the user's machines to thread ${RECEIVER}\\.\n`));
  assert.doesNotMatch(status, /your machines/);
  const history = await harness.behavior.runCli(["history", named, "--thread", RECEIVER]);
  assert.match(history.stdout ?? "", new RegExp(`UTC: Transferred by a bb box command\\. From your machines to thread ${RECEIVER}\\.\n`));
});

test("box_status shows a thread that runs on a box only the snapshot events of its own agent, judged by the event, even once the snapshot is deleted", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  new FakeSnapshots().attach(world.backend!, Date.now);
  world.threads.set("thr_two", makeThreadResponse({ id: "thr_two", projectId: PROJECT, environmentId: "env_two" }));
  const theirs = await app.boxes.enrolled((await app.boxes.settled(await app.boxes.acquire({ threadId: "thr_two", projectId: PROJECT, kind: "linux" }))) ?? (null as never));
  world.workspaceHost = theirs.enrol.hostId!;
  assert.match(text(await tool("box_snapshot", { box: theirs.name, name: "secret-plan" }, "thr_two")), /^Took snapshot "secret-plan"/);
  assert.match(text(await tool("box_snapshot_delete", { box: theirs.name, snapshot: "secret-plan" }, "thr_two")), /secret-plan/);
  assert.equal(app.snapshotStore.records({ box: theirs.id }).length, 0, "the snapshot's record is gone");
  assert.match(text(await tool("box_snapshot", { box: theirs.name, name: "mine" })), /^Took snapshot "mine"/);

  const status = text(await tool("box_status", { box: theirs.name }));
  assert.match(status, /Recent events, newest first:/);
  assert.doesNotMatch(status, /secret-plan/);
  assert.match(status, /UTC: Snapshot deleted by the agent in thread thr_two\.\n/);
  assert.match(status, /UTC: Snapshot taken by the agent in thread thr_one\. "mine"/);
  assert.match(text(await tool("box_status", { box: theirs.name }, "thr_two")), /UTC: Snapshot deleted by the agent in thread thr_two\. "secret-plan"/, "the holder sees every event's words");
});

test("box_status and bb box history say in words that an acquire failed, and that a box's guest was deleted outside BB Box", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  world.backend!.faults.acquire = { at: "started", error: new BackendError("no_capacity", "The host ran out of memory.") };
  await tool("box_acquire", {});
  const failed = await app.boxes.settled(await only(app));
  assert.equal(failed?.state, "failed");
  const acquireFailed = new RegExp(`UTC: Acquire failed by the agent in thread ${THREAD}\\. The host ran out of memory\\.\n`);
  assert.match(text(await tool("box_status", { box: failed!.name })), acquireFailed);
  assert.match((await harness.behavior.runCli(["history", failed!.name, "--thread", THREAD])).stdout ?? "", acquireFailed);
  await harness.behavior.callRpc("release", { threadId: THREAD, box: failed!.id });

  await tool("box_acquire", {});
  const box = (await app.boxes.settled(await only(app)))!;
  assert.equal(box.state, "ready");
  await world.backend!.release(box.guest!, { resetting: async () => {}, timing: () => {} });
  const status = text(await tool("box_status", { box: box.name }));
  assert.match(status, /UTC: Deleted outside BB Box\.\n/);
  assert.match((await harness.behavior.runCli(["history", box.name, "--thread", THREAD])).stdout ?? "", /UTC: Deleted outside BB Box\.\n/);
});

test("box_status gives an agent an event's facts without the next steps people read in bb box history (126)", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  world.backend!.faults.acquire = { at: "started", error: new BackendError("no_capacity", "The host ran out of memory. Release a box, or raise the most boxes in BB Box's settings.") };
  await tool("box_acquire", {});
  const failed = (await app.boxes.settled(await only(app)))!;
  assert.equal(failed.state, "failed");
  const status = text(await tool("box_status", { box: failed.name }));
  assert.match(status, new RegExp(`UTC: Acquire failed by the agent in thread ${THREAD}\\. The host ran out of memory\\.\n`));
  assert.doesNotMatch(status, /Release a box|raise the most boxes/);
  const history = (await harness.behavior.runCli(["history", failed.name, "--thread", THREAD])).stdout ?? "";
  assert.match(history, new RegExp(`UTC: Acquire failed by the agent in thread ${THREAD}\\. The host ran out of memory\\. Release a box, or raise the most boxes in BB Box's settings\\.\n`));
});

async function startWithDockerSandbox(t: TestContext, host: Record<string, unknown> = {}, identityReset = false) {
  const docker = fakeDockerHost({ apparmor: true, ...host });
  const policy = join(docker.root, "seccomp.json");
  writeFileSync(policy, JSON.stringify({ defaultAction: "SCMP_ACT_ERRNO", syscalls: [] }));
  const { harness, app, tool } = await start({ "fake-enabled": false }, {
    drivers: [{ ...dockerDriver, create: (config, context) => new DockerBackend(config, context, { binary: docker.binary, readyTimeoutMs: 2_000 }) }],
  });
  t.after(() => harness.lifecycle.dispose());
  const before = app.configuration.exported();
  const applied = await app.configuration.apply({
    ...before,
    ...(identityReset ? { general: { ...before.general, identityResetBackends: ["docker"] } } : {}),
    backends: [{
      id: "docker", type: "docker", enabled: true,
      fields: { privileged: false, "sandbox-apparmor-profile": "bbbox-test", "sandbox-seccomp-profile": policy },
    }],
  }, before.revision);
  assert.ok(applied.ok, JSON.stringify(applied));
  return { docker, harness, app, tool };
}

test("box_status keeps a failed Docker Bubblewrap acquire factual without changing human history", async (t) => {
  const { harness, app, tool } = await startWithDockerSandbox(t, { sandboxMissing: true });

  await tool("box_acquire", { kind: "linux", on: "docker" });
  const failed = await app.boxes.settled(await only(app));
  assert.equal(failed?.state, "failed");
  assert.match(failed.error ?? "", /Rebuild the box image or install its bubblewrap package/);
  const failure = app.boxLog.events(failed.id).find((event) => event.kind === "acquire-failed");
  assert.ok(failure);
  assert.match(failure?.agentWords ?? "", /Bubblewrap \(bwrap\) is missing/);
  const status = text(await tool("box_status", { box: failed.name }));
  const [, recent] = status.split("Recent events, newest first:\n");
  assert.ok(recent, status);
  assert.match(recent, /Acquire failed[^\n]*Bubblewrap \(bwrap\) is missing/);
  assert.doesNotMatch(recent, /Rebuild the box image|install its bubblewrap package|seccomp file where the Docker CLI runs/);
  const history = (await harness.behavior.runCli(["history", failed.name, "--thread", THREAD])).stdout ?? "";
  assert.match(history, /Acquire failed[^\n]*Bubblewrap \(bwrap\) is missing[^\n]*Rebuild the box image or install its bubblewrap package/);
  await app.boxes.update(failed, () => ({ error: null, agentError: null }));
  const withoutCurrentError = text(await tool("box_status", { box: failed.name }));
  assert.match(withoutCurrentError, /Acquire failed[^\n]*Bubblewrap \(bwrap\) is missing/);
  assert.doesNotMatch(withoutCurrentError, /Rebuild the box image|install its bubblewrap package/);
  await app.boxes.update(failed, () => ({ error: failed.error, agentError: failed.agentError }));
  app.boxLog.record({ ...failure, agentWords: undefined });
  const withLegacyEvent = text(await tool("box_status", { box: failed.name }));
  assert.equal((withLegacyEvent.match(/Acquire failed[^\n]*Bubblewrap \(bwrap\) is missing/g) ?? []).length, 2);
  assert.doesNotMatch(withLegacyEvent, /Rebuild the box image|install its bubblewrap package/);

  const longHumanError = `Acquiring the box failed: ${"detail ".repeat(170)}Rebuild the box image or install its bubblewrap package.`;
  const shortAgentError = "Acquiring the box failed: Bubblewrap (bwrap) is missing.";
  await app.boxes.update(failed, () => ({ error: longHumanError, agentError: { of: longHumanError, words: shortAgentError } }));
  app.boxLog.record({ ...failure, words: longHumanError, agentWords: undefined });
  const withTruncatedLegacyEvent = text(await tool("box_status", { box: failed.name }));
  assert.equal((withTruncatedLegacyEvent.match(/Acquire failed[^\n]*Bubblewrap \(bwrap\) is missing/g) ?? []).length, 3);
  assert.doesNotMatch(withTruncatedLegacyEvent, /detail detail detail/);
});

test("box_status keeps a failed Docker Bubblewrap start factual without changing human history", async (t) => {
  const { docker, harness, app, tool } = await startWithDockerSandbox(t);
  const acquired = await tool("box_acquire", { kind: "linux", on: "docker" });
  assert.equal(isError(acquired), false, text(acquired));
  const box = await only(app);
  const stopped = await tool("box_stop", { box: box.name });
  assert.equal(isError(stopped), false, text(stopped));
  docker.set({ sandboxMissing: true });

  const refused = await tool("box_start", { box: box.name });
  assert.ok(isError(refused));
  assert.match(text(refused), /Bubblewrap \(bwrap\) is missing/);
  assert.doesNotMatch(text(refused), /Rebuild the box image|install its bubblewrap package/);
  assert.equal((await only(app)).state, "stopped");
  const status = text(await tool("box_status", { box: box.name }));
  assert.match(status, /Start failed[^\n]*Bubblewrap \(bwrap\) is missing/);
  assert.doesNotMatch(status, /Rebuild the box image|install its bubblewrap package/);
  const history = (await harness.behavior.runCli(["history", box.name, "--thread", THREAD])).stdout ?? "";
  assert.match(history, /Start failed[^\n]*Bubblewrap \(bwrap\) is missing[^\n]*Rebuild the box image or install its bubblewrap package/);
});

test("a failed Docker Bubblewrap restore keeps repair advice only for people", async (t) => {
  const { docker, harness, app, tool } = await startWithDockerSandbox(t);
  const acquired = await tool("box_acquire", { kind: "linux", on: "docker" });
  assert.equal(isError(acquired), false, text(acquired));
  const box = await only(app);
  const taken = await tool("box_snapshot", { box: box.name, name: "saved" });
  assert.match(text(taken), /^Took snapshot "saved"/);
  docker.set({ sandboxMissing: true });

  const args = { box: box.name, snapshot: "saved", replace: true, request: "bubblewrap-restore" };
  const refused = await tool("box_restore", args);
  assert.ok(isError(refused), text(refused));
  const status = text(await tool("box_status", { box: box.name }));
  const repeated = text(await tool("box_restore", args));
  assert.equal((await only(app)).guest?.ref, box.guest?.ref);
  assert.equal((await only(app)).state, "stopped");
  assert.deepEqual(docker.containers(), [box.guest?.ref]);
  for (const shown of [text(refused), status, repeated]) {
    assert.match(shown, /Its new guest did not start: [^\n]*Bubblewrap \(bwrap\) is missing/);
    assert.doesNotMatch(shown, /Rebuild the box image|install its bubblewrap package/);
  }
  assert.match(status, /Restore failed[^\n]*BB Box deleted the new guest and kept the old one/);
  const history = (await harness.behavior.runCli(["history", box.name, "--thread", THREAD])).stdout ?? "";
  assert.match(history, /Restore failed[^\n]*Bubblewrap \(bwrap\) is missing[^\n]*Rebuild the box image or install its bubblewrap package/);
});

test("box_status keeps a failed Docker Bubblewrap fork factual on the source box", async (t) => {
  const { docker, harness, app, tool } = await startWithDockerSandbox(t, {}, true);
  docker.withIdentityReset("bbbox/linux:1");
  const acquired = await tool("box_acquire", { kind: "linux", on: "docker" });
  assert.equal(isError(acquired), false, text(acquired));
  const source = await only(app);
  assert.match(text(await tool("box_snapshot", { box: source.name, name: "saved" })), /^Took snapshot "saved"/);
  docker.set({ sandboxMissing: true });
  const reply = text(await tool("box_fork", { box: source.name, snapshot: "saved", name: "failed-fork" }));
  await app.boxes.idle();
  assert.match(reply, /Fork failed-fork failed: [^\n]*Bubblewrap \(bwrap\) is missing/);
  assert.deepEqual(docker.containers(), [source.guest?.ref]);
  const status = text(await tool("box_status", { box: source.name }));
  assert.match(status, /Fork failed[^\n]*Bubblewrap \(bwrap\) is missing/);
  assert.doesNotMatch(status, /Rebuild the box image|install its bubblewrap package/);
  const history = (await harness.behavior.runCli(["history", source.name, "--thread", THREAD])).stdout ?? "";
  assert.match(history, /Fork failed[^\n]*Bubblewrap \(bwrap\) is missing[^\n]*Rebuild the box image or install its bubblewrap package/);
});

test("box_image_try reports a failed build-box Bubblewrap check factually without blaming the script", async (t) => {
  const { harness, tool } = await startWithDockerSandbox(t, { sandboxMissing: true });
  const tried = await tool("box_image_try", { kind: "linux", on: "docker", script: "true\n" });
  assert.ok(isError(tried));
  const agentOut = text(tried);
  assert.match(agentOut, /^The try on docker \(linux\) did not finish, after \d+ s: Bubblewrap \(bwrap\) is missing\./);
  assert.doesNotMatch(agentOut, /The script failed|the script, in the build box: FAIL|Rebuild the box image|install its bubblewrap package|seccomp file where the Docker CLI runs/);

  const set = await tool("box_image_set", { name: "probe-try", kinds: ["linux"], script: "true\n" });
  assert.equal(isError(set), false, text(set));
  const cli = await harness.behavior.runCli(["image", "try", "probe-try", "--on", "docker"]);
  assert.equal(cli.exitCode, 1);
  assert.match(cli.stdout ?? "", /^The try on docker \(linux\) did not finish, after \d+ s: [^\n]*Bubblewrap \(bwrap\) is missing\. Rebuild the box image or install its bubblewrap package/);
  assert.doesNotMatch(cli.stdout ?? "", /The script failed|the script, in the build box: FAIL/);
});

test("box_acquire and box_status omit Docker's help footer when a seccomp file is missing", async (t) => {
  const { docker, app, tool } = await startWithDockerSandbox(t);
  rmSync(join(docker.root, "seccomp.json"));
  const acquired = await tool("box_acquire", { kind: "linux", on: "docker" });
  const failed = await app.boxes.settled(await only(app));
  assert.equal(failed?.state, "failed");
  const status = text(await tool("box_status", { box: failed.name }));
  for (const shown of [text(acquired), status]) {
    assert.match(shown, /opening seccomp profile/);
    assert.doesNotMatch(shown, /Run 'docker create --help'|--help/);
  }
});

test("box_acquire, box_status and box_image_try report a UTF-8 BOM seccomp file as a plain ASCII fact", async (t) => {
  const { docker, harness, app, tool } = await startWithDockerSandbox(t);
  const policyPath = join(docker.root, "seccomp.json");
  writeFileSync(policyPath, "\uFEFF" + JSON.stringify({ defaultAction: "SCMP_ACT_ERRNO", syscalls: [] }));

  const acquired = await tool("box_acquire", { kind: "linux", on: "docker" });
  const failed = await app.boxes.settled(await only(app));
  assert.equal(failed?.state, "failed");
  const status = text(await tool("box_status", { box: failed.name }));
  const tried = await tool("box_image_try", { kind: "linux", on: "docker", script: "true\n" });
  assert.ok(isError(tried));

  for (const shown of [text(acquired), status, text(tried)]) {
    assert.match(shown, /starts with a UTF-8 byte order mark \(BOM\), which Docker rejects\./);
    assert.match(shown, /^[\x20-\x7E\r\n\t]+$/);
    assert.doesNotMatch(shown, /compacting json|Unexpected token|invalid character|Save the seccomp/);
  }
  assert.doesNotMatch(text(tried), /The script failed|the script, in the build box: FAIL/);

  const history = (await harness.behavior.runCli(["history", failed.name, "--thread", THREAD])).stdout ?? "";
  assert.match(history, /starts with a UTF-8 byte order mark \(BOM\), which Docker rejects\. Save the seccomp JSON file as plain UTF-8 without a byte order mark\./);
});

test("a desktop tab says a box was transferred only to the thread that transferred it", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  world.threads.set("thr_stranger", makeThreadResponse({ id: "thr_stranger", title: "Run the checks", projectId: PROJECT, environmentId: "env_two" }));
  await tool("box_acquire", {});
  const box = await only(app);
  assert.equal(isError(await tool("box_transfer", { box: box.name, to: "thr_stranger" })), false);
  const giver = (await harness.behavior.callRpc("desktop", { threadId: THREAD, box: box.id })) as { transferredTo?: unknown };
  assert.deepEqual(giver.transferredTo, { name: box.name, holder: 'the thread "Run the checks"' });
  const stranger = (await harness.behavior.callRpc("desktop", { threadId: "thr_never", box: box.id })) as { box: unknown; transferredTo?: unknown };
  assert.deepEqual([stranger.box, stranger.transferredTo], [null, undefined]);
  const handBack = (await harness.behavior.callRpc("handBack", { threadId: "thr_never", box: box.id })) as { error: string };
  assert.doesNotMatch(handBack.error, /transferred to|thr_stranger|Run the checks/);
});

test("a box's page carries its log's newest 8 events and how many there are, and the rest when the panel asks", async (t) => {
  const { harness, app, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  await tool("box_stop", { box: box.name });
  for (let round = 0; round < 3; round++) {
    await tool("box_start", { box: box.name });
    await tool("box_stop", { box: box.name });
  }
  const all = app.boxLog.events(box.id);
  assert.ok(all.length > 8, `${all.length} events`);
  const page = (await harness.behavior.callRpc("boxPage", { box: box.id })) as BoxPageState;
  assert.deepEqual(
    page.events?.map((event) => [event.seq, event.kind, event.by.is]),
    all.slice(-8).map((event) => [event.seq, event.kind, event.by.is]),
  );
  assert.equal(page.eventsTotal, all.length);
  assert.equal(page.events?.at(-1)?.kind, "stopped");
  const earlier = (await harness.behavior.callRpc("boxEvents", { box: box.id })) as BoxEvent[];
  assert.deepEqual(earlier.map((event) => event.seq), all.map((event) => event.seq));
  assert.deepEqual(await harness.behavior.callRpc("boxEvents", { box: "bx_never" }), []);
});

function breakBoxLog(db: { prepare(sql: string): { all(): unknown[]; run(): unknown } }): void {
  const schema = (db.prepare("PRAGMA database_list").all() as { name: string }[]).some((one) => one.name === "boxlog") ? "boxlog" : "main";
  db.prepare(`ALTER TABLE ${schema}.box_events RENAME TO box_events_unreadable`).run();
}

test("box_status answers with no recent events when the box log cannot be read, the box page shows none, and bb box history says it cannot read the log", async (t) => {
  const { bb, harness, app, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  assert.match(text(await tool("box_status", { box: box.name })), /Recent events, newest first:/);
  breakBoxLog(bb.storage.database() as never);

  const status = await tool("box_status", { box: box.name });
  assert.equal(isError(status), false, text(status));
  assert.match(text(status), new RegExp(`^Box ${box.name} \\(`));
  assert.doesNotMatch(text(status), /Recent events/);
  const page = (await harness.behavior.callRpc("boxPage", { box: box.id })) as BoxPageState;
  assert.deepEqual([page.box?.id, page.events, page.eventsTotal], [box.id, [], 0]);
  const history = await harness.behavior.runCli(["history", box.name, "--thread", THREAD]);
  assert.equal(history.exitCode, 1);
  assert.equal(history.stderr, `BB Box could not read its box log, so it cannot list the events of box ${box.name}. bb box doctor says what is wrong with the log. (failed)\n`);
});

test("the panel's stop, start, release and resize of a box its thread transferred name the threads by title and say where to open it, with no command to run", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const RECEIVER = "thr_receiver";
  world.threads.set(THREAD, makeThreadResponse({ id: THREAD, title: "Build the release", projectId: PROJECT, environmentId: "env_one", providerId: "claude-code" }));
  world.threads.set(RECEIVER, makeThreadResponse({ id: RECEIVER, title: "Run the checks", projectId: PROJECT, environmentId: "env_two", providerId: "claude-code" }));
  await tool("box_acquire", {});
  const box = await only(app);
  assert.equal(isError(await tool("box_transfer", { box: box.name, to: RECEIVER })), false);
  const words = `Box ${box.name} was transferred to the thread "Run the checks", so the thread "Build the release" no longer has it. Open it from the Boxes page.`;
  for (const method of ["stop", "start", "release", "resize"] as const) {
    const answer = (await harness.behavior.callRpc(method, { threadId: THREAD, box: box.id, ...(method === "resize" ? { size: { cores: 2 } } : {}) })) as { error: string | null };
    assert.equal(answer.error, words, method);
  }
  const toMachines = await harness.behavior.runCli(["transfer", box.name, "--thread", RECEIVER, "--to", "machines"]);
  assert.equal(toMachines.exitCode, 0, toMachines.stderr);
  const machine = (await app.boxes.find(box.id))!;
  const renamed = machine.name === box.name ? "" : ` and renamed ${machine.name} there`;
  const stopped = (await harness.behavior.callRpc("stop", { threadId: RECEIVER, box: box.id })) as { error: string | null };
  assert.equal(stopped.error, `Box ${box.name} was transferred to your machines${renamed}, so the thread "Run the checks" no longer has it. Open it from the Boxes page, under Machines.`);
});

test("bb box snapshot delete, keep and fork of a box the thread transferred say who holds it now, as restore, take and list do", async (t) => {
  const { harness, app, world, tool } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  new FakeSnapshots().attach(world.backend!, Date.now);
  const RECEIVER = "thr_receiver";
  world.threads.set(RECEIVER, makeThreadResponse({ id: RECEIVER, projectId: PROJECT, environmentId: "env_two", providerId: "claude-code" }));
  await tool("box_acquire", {});
  const box = await only(app);
  assert.match(text(await tool("box_snapshot", { box: box.name, name: "a-snap" })), /^Took snapshot "a-snap"/);
  assert.equal(isError(await tool("box_transfer", { box: box.name, to: RECEIVER })), false);
  const words = `Box ${box.name} was transferred to thread ${RECEIVER}, so thread ${THREAD} no longer has it. To act on it, run the command again with --thread ${RECEIVER}. (not_found)\n`;
  for (const command of [
    ["snapshot", "delete", box.name, "a-snap", "--thread", THREAD],
    ["snapshot", "keep", box.name, "a-snap", "--thread", THREAD],
    ["snapshot", "fork", box.name, "a-snap", "--thread", THREAD],
    ["snapshot", "unkeep", box.name, "a-snap", "--thread", THREAD],
    ["snapshot", "restore", box.name, "a-snap", "--thread", THREAD],
    ["snapshot", "list", box.name, "--thread", THREAD],
  ]) {
    const refused = await harness.behavior.runCli(command);
    assert.deepEqual([refused.exitCode, refused.stderr], [1, words], command.join(" "));
  }
  assert.deepEqual(app.snapshotStore.records({ box: box.id }).map((record) => [record.name, record.keptUntil]), [["a-snap", null]]);
  const listed = await harness.behavior.runCli(["snapshot", "list", box.name, "--thread", RECEIVER]);
  assert.equal(listed.exitCode, 0, listed.stderr);
  assert.match(listed.stdout ?? "", /"a-snap"/);
});

test("bb box stats gives box stats as text and JSON, the panel's stats RPC gives the same JSON, and box history shows no event's facts (115)", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", {});
  const box = await only(app);
  assert.ok(app.boxLog.latest(box.id, ["made"])?.facts, "the made event keeps its facts for box stats");

  const history = JSON.parse((await harness.behavior.runCli(["history", box.name, "--thread", THREAD, "--json"])).stdout ?? "{}") as { events: Record<string, unknown>[] };
  assert.ok(history.events.length > 0);
  assert.ok(history.events.every((each) => !("facts" in each)), "bb box history --json shows no facts");
  const page = (await harness.behavior.callRpc("boxEvents", { box: box.id })) as Record<string, unknown>[];
  assert.ok(page.length > 0 && page.every((each) => !("facts" in each)), "the panel's events show no facts");

  const text = await harness.behavior.runCli(["stats"]);
  assert.equal(text.exitCode, 0, text.stderr);
  assert.match(text.stdout ?? "", /^Box stats from .+, by day\.\n\nThread boxes\nDay +Made/);
  assert.match(text.stdout ?? "", /\nAll time +1 +0 /);
  const asJson = JSON.parse((await harness.behavior.runCli(["stats", "--json", "--by", "month", "--group", "os"])).stdout ?? "{}") as { by: string; holders: { holder: string; allTime: { made: number }; periods: { groups: { key: string; label: string }[] }[] }[] };
  assert.equal(asJson.by, "month");
  assert.deepEqual(asJson.holders.map((each) => [each.holder, each.allTime.made]), [["threads", 1], ["machines", 0], ["spares", 0]]);
  assert.deepEqual(asJson.holders[0]!.periods.at(-1)!.groups.map((group) => [group.key, group.label]), [["linux", "Linux"]]);
  const viaRpc = await harness.behavior.callRpc("stats", { by: "month", group: "os" });
  assert.deepEqual(JSON.parse(JSON.stringify(viaRpc)).holders, asJson.holders);
  const refused = await harness.behavior.runCli(["stats", "--until", "10/12/2026"]);
  assert.notEqual(refused.exitCode, 0);
  const unknown = await harness.behavior.runCli(["stats", "--backend", "dokcer"]);
  assert.notEqual(unknown.exitCode, 0);
  assert.match(`${unknown.stdout}${unknown.stderr}`, /No backend called "dokcer" is known to box stats\. Give one of these: [^\n]*Fake/);
  world.threads.set(THREAD, { ...world.threads.get(THREAD)!, title: "Fix the build" });
  const byThread = await harness.behavior.runCli(["stats", "--by", "month", "--group", "thread"]);
  assert.equal(byThread.exitCode, 0, byThread.stderr);
  assert.match(byThread.stdout ?? "", /^ {2}Fix the build +1 /m);
});

test("box stats name a backend as its boxes do, not as settings name it, and the sweep gives a life with no backend the one its events name (#1571)", async (t) => {
  const { harness, app } = await start();
  let sweeper: ReturnType<typeof harness.behavior.runService> | null = null;
  t.after(async () => {
    if (sweeper) {
      sweeper.controller.abort(new Error("the test ends"));
      await sweeper.done;
    }
    await harness.lifecycle.dispose();
  });
  const before = app.configuration.exported();
  const renamed = await app.configuration.apply({ ...before, backends: before.backends.map((backend) => ({ ...backend, label: "Lab" })) }, before.revision);
  assert.ok(renamed.ok, JSON.stringify(renamed));
  assert.equal(app.backendViews().find((backend) => backend.id === "fake")?.label, "Lab", "settings name the backend Lab");
  const released: BoxEvent = { box: "bxold", thread: THREAD, name: "amber-fox", at: Date.now() - 60_000, kind: "released", by: { is: "command" }, power: "none", backend: "Fake host" };
  app.boxLog.record(released);
  assert.equal(app.boxLog.lives(0, Number.MAX_SAFE_INTEGER).lives.find((life) => life.box === "bxold")?.backend, null);
  sweeper = harness.behavior.runService("sweeper");
  await until("the sweep to give the life its backend", async () => app.boxLog.lives(0, Number.MAX_SAFE_INTEGER).lives.find((life) => life.box === "bxold")?.backend === "fake");
  const stats = JSON.parse((await harness.behavior.runCli(["stats", "--json", "--since", "all", "--by", "year", "--group", "backend"])).stdout ?? "{}") as { choices: { backends: { id: string; label: string }[] } };
  assert.deepEqual(stats.choices.backends, [{ id: "fake", label: "Fake host" }]);
});

test("the sweep gives a stored life with no OS the one OS its backend's driver makes, after the backfill has run (#1604)", async (t) => {
  const { harness, app } = await start();
  let sweeper: ReturnType<typeof harness.behavior.runService> | null = null;
  t.after(async () => {
    if (sweeper) {
      sweeper.controller.abort(new Error("the test ends"));
      await sweeper.done;
    }
    await harness.lifecycle.dispose();
  });
  app.boxLog.reconcile([], () => [], Date.now());
  assert.notEqual(app.boxLog.statsBackfilledAt(), null, "the backfill ran before this life was stored, as on a BB that upgrades");
  app.boxLog.record({ box: "bxold", thread: THREAD, name: "amber-fox", at: Date.now() - 60_000, kind: "released", by: { is: "command" }, power: "none", facts: { backend: "fake" } });
  const life = () => app.boxLog.lives(0, Number.MAX_SAFE_INTEGER).lives.find((each) => each.box === "bxold");
  assert.deepEqual([life()?.backend, life()?.os], ["fake", null]);
  sweeper = harness.behavior.runService("sweeper");
  await until("the sweep to give the life its OS", async () => life()?.os === "linux");
  assert.equal(life()?.kind, null, "the fake driver makes two kinds, so the kind stays unknown");
});

test("bb box stats count ios and android boxes as iOS and Android, including older boxes stored as macOS or Linux, and filter by --os ios and --os android", async (t) => {
  const iosOffer = testDeviceOffer("ios");
  const androidOffer = testDeviceOffer("android");
  const macosKind: BoxKind = { ...FAKE_KINDS[0]!, id: "macos", label: "macOS", capabilities: { ...FAKE_KINDS[0]!.capabilities, os: "macos" } };
  const iosKind: BoxKind = { ...FAKE_KINDS[0]!, id: "ios", label: "iOS Simulator", capabilities: { ...FAKE_KINDS[0]!.capabilities, os: "macos", displays: [DEVICE_DISPLAY], device: iosOffer as never } };
  const androidKind: BoxKind = { ...FAKE_KINDS[0]!, id: "android", label: "Android emulator", capabilities: { ...FAKE_KINDS[0]!.capabilities, os: "linux", displays: [DEVICE_DISPLAY], device: androidOffer as never } };
  const linuxDeviceKind: BoxKind = { ...FAKE_KINDS[1]!, id: "linux-desktop", label: "Linux desktop", capabilities: { ...FAKE_KINDS[1]!.capabilities, os: "linux", device: androidOffer as never } };
  const { harness, app, tool } = await start(undefined, { kinds: [FAKE_KINDS[0]!, linuxDeviceKind, macosKind, iosKind, androidKind] });
  t.after(() => harness.lifecycle.dispose());

  for (const kind of ["linux", "linux-desktop", "macos", "ios", "android"]) {
    const res = await tool("box_acquire", { kind });
    assert.ok(!isError(res), text(res));
  }
  const acquired = await app.boxes.list(THREAD);
  assert.equal(acquired.length, 5);

  const past = Date.now() - 120_000;
  app.boxLog.record({ box: "bxoldios", thread: THREAD, name: "old-ios", at: past, kind: "made", by: { is: "command" }, power: "running", facts: { backend: "fake", kind: "ios", os: "macos", thread: THREAD, project: PROJECT, from: "cold" } });
  app.boxLog.record({ box: "bxoldios", thread: THREAD, name: "old-ios", at: past + 60_000, kind: "released", by: { is: "command" }, power: "none" });
  app.boxLog.record({ box: "bxoldandroid", thread: THREAD, name: "old-android", at: past, kind: "made", by: { is: "command" }, power: "running", facts: { backend: "fake", kind: "android", os: "linux", thread: THREAD, project: PROJECT, from: "cold" } });
  app.boxLog.record({ box: "bxoldandroid", thread: THREAD, name: "old-android", at: past + 60_000, kind: "released", by: { is: "command" }, power: "none" });
  app.boxLog.record({ box: "bxoldmac", thread: THREAD, name: "old-mac", at: past, kind: "made", by: { is: "command" }, power: "running", facts: { backend: "fake", os: "macos", thread: THREAD, project: PROJECT, from: "cold" } });
  app.boxLog.record({ box: "bxoldmac", thread: THREAD, name: "old-mac", at: past + 60_000, kind: "released", by: { is: "command" }, power: "none" });

  const grouped = JSON.parse((await harness.behavior.runCli(["stats", "--json", "--by", "month", "--group", "os"])).stdout ?? "{}") as {
    choices: { systems: { id: string; label: string }[] };
    holders: { holder: string; groups: { key: string; label: string; totals: { made: number } }[] }[];
  };
  assert.deepEqual(grouped.choices.systems, [
    { id: "android", label: "Android" },
    { id: "ios", label: "iOS" },
    { id: "linux", label: "Linux" },
    { id: "macos", label: "macOS" },
  ]);
  const counts = Object.fromEntries(grouped.holders[0]!.groups.map((each) => [each.key, [each.label, each.totals.made]]));
  assert.deepEqual(counts, {
    android: ["Android", 2],
    ios: ["iOS", 2],
    linux: ["Linux", 2],
    macos: ["macOS", 2],
  });

  const textGrouped = (await harness.behavior.runCli(["stats", "--by", "month", "--group", "os"])).stdout ?? "";
  assert.match(textGrouped, /^ {2}iOS +[12] /m);
  assert.match(textGrouped, /^ {2}Android +[12] /m);

  const iosFiltered = JSON.parse((await harness.behavior.runCli(["stats", "--json", "--os", "ios"])).stdout ?? "{}") as {
    filters: { os: string };
    filterLabels: { os: string };
    holders: { totals: { made: number } }[];
  };
  assert.deepEqual([iosFiltered.filters.os, iosFiltered.filterLabels.os, iosFiltered.holders[0]!.totals.made], ["ios", "iOS", 2]);

  const androidFiltered = JSON.parse((await harness.behavior.runCli(["stats", "--json", "--os", "android"])).stdout ?? "{}") as {
    filters: { os: string };
    filterLabels: { os: string };
    holders: { totals: { made: number } }[];
  };
  assert.deepEqual([androidFiltered.filters.os, androidFiltered.filterLabels.os, androidFiltered.holders[0]!.totals.made], ["android", "Android", 2]);

  const macFiltered = JSON.parse((await harness.behavior.runCli(["stats", "--json", "--os", "macos"])).stdout ?? "{}") as { holders: { totals: { made: number } }[] };
  const linuxFiltered = JSON.parse((await harness.behavior.runCli(["stats", "--json", "--os", "linux"])).stdout ?? "{}") as { holders: { totals: { made: number } }[] };
  assert.equal(macFiltered.holders[0]!.totals.made, 2);
  assert.equal(linuxFiltered.holders[0]!.totals.made, 2);

  const oldLives = Object.fromEntries(app.boxLog.lives(0, Number.MAX_SAFE_INTEGER).lives.filter((each) => each.box === "bxoldios" || each.box === "bxoldandroid").map((each) => [each.box, each.os]));
  assert.deepEqual(oldLives, { bxoldios: "macos", bxoldandroid: "linux" });
});

test("box stats name a removed backend whose ID is its type by the name its boxes carried, not its driver's name, once no backend of its type is in settings, and one whose boxes carried no name by its driver's name (#1584)", async (t) => {
  const another = { ...fakeDriver(tempDir("another-fake"), { backend: null }), type: "another-fake", earlier: undefined };
  const { harness, app } = await start(undefined, { drivers: [another] });
  t.after(() => harness.lifecycle.dispose());
  const before = app.configuration.exported();
  const removed = await app.configuration.apply({ ...before, backends: [{ id: "another-fake", type: "another-fake", enabled: false, fields: { address: "broken" } }] }, before.revision);
  assert.ok(removed.ok, JSON.stringify(removed));
  assert.deepEqual(app.backendsAsBoxesNameThem().find((each) => each.id === "fake"), { id: "fake", label: "Fake host", state: "off", inSettings: false }, "the fake driver is listed with its own name, with no backend in settings");
  const facts = { backend: "fake", kind: "linux", os: "linux", thread: THREAD, project: null, from: "cold" } as const;
  app.boxLog.record({ box: "bxold", thread: THREAD, name: "amber-fox", at: Date.now() - 120_000, kind: "made", by: { is: "command" }, power: "running", backend: "Fake on build-9", facts });
  app.boxLog.record({ box: "bxold", thread: THREAD, name: "amber-fox", at: Date.now() - 60_000, kind: "released", by: { is: "command" }, power: "none", backend: "Fake on build-9" });
  app.boxLog.record({ box: "bxgone", thread: THREAD, name: "calm-otter", at: Date.now() - 120_000, kind: "made", by: { is: "command" }, power: "running", facts: { ...facts, backend: "fake:gone" } });
  app.boxLog.record({ box: "bxgone", thread: THREAD, name: "calm-otter", at: Date.now() - 60_000, kind: "released", by: { is: "command" }, power: "none" });
  const stats = JSON.parse((await harness.behavior.runCli(["stats", "--json", "--since", "all", "--by", "year", "--group", "backend"])).stdout ?? "{}") as { choices: { backends: { id: string; label: string }[] } };
  assert.deepEqual(stats.choices.backends, [
    { id: "fake:gone", label: "Fake host" },
    { id: "fake", label: "Fake on build-9" },
  ]);
});

test("the sweep leaves a life's backend unknown where a backend in settings that is not built could give the name its events carry (#1571)", async (t) => {
  const another = { ...fakeDriver(tempDir("another-fake"), { backend: null }), type: "another-fake", earlier: undefined };
  const { harness, app } = await start(undefined, { drivers: [another] });
  let sweeper: ReturnType<typeof harness.behavior.runService> | null = null;
  t.after(async () => {
    if (sweeper) {
      sweeper.controller.abort(new Error("the test ends"));
      await sweeper.done;
    }
    await harness.lifecycle.dispose();
  });
  const before = app.configuration.exported();
  const withBroken = await app.configuration.apply({ ...before, backends: [...before.backends, { id: "another-fake", type: "another-fake", enabled: false, fields: { address: "broken" } }] }, before.revision);
  assert.ok(withBroken.ok, JSON.stringify(withBroken));
  assert.deepEqual(
    app.backendViews().map((backend) => [backend.id, backend.state]),
    [
      ["fake", "active"],
      ["another-fake", "off"],
    ],
    "another-fake is in settings, not built, and its driver names its boxes Fake host too",
  );
  const released: BoxEvent = { box: "bxold", thread: THREAD, name: "amber-fox", at: Date.now() - 60_000, kind: "released", by: { is: "command" }, power: "none", backend: "Fake host" };
  app.boxLog.record(released);
  assert.equal(app.boxLog.statsBackfilledAt(), null, "no reconcile has run yet");
  sweeper = harness.behavior.runService("sweeper");
  await until("the sweep's first reconcile", async () => app.boxLog.statsBackfilledAt() !== null);
  assert.equal(app.boxLog.lives(0, Number.MAX_SAFE_INTEGER).lives.find((life) => life.box === "bxold")?.backend, null, "another-fake, not built, could carry the name Fake host too");
});

test("bb box sweep says how many failed and gone boxes it removed (#1530)", async (t) => {
  const { harness, app, world, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.backend!.faults.acquire = { at: "started", error: new BackendError("no_capacity", "The host ran out of memory.") };
  await tool("box_acquire", {});
  const failed = await app.boxes.settled(await only(app));
  assert.equal(failed?.state, "failed");
  app.boxLog.reconcile((await app.boxes.all()).map(recordSeen), () => [], Date.now());
  assert.match((await harness.behavior.runCli(["sweep"])).stdout ?? "", /\nFailed and gone boxes removed an hour after they ended: 0\n$/);
  await app.boxes.update(failed!, () => ({ diedAt: Date.now() - COLLECT_AFTER_MS }));
  assert.match((await harness.behavior.runCli(["sweep"])).stdout ?? "", /\nFailed and gone boxes removed an hour after they ended: 1\n$/);
  assert.equal(await app.boxes.find(failed!.id), null);
});

test("bb box doctor has a section naming a box whose Claude Code, Codex or Pi are still root owned, with the command that moves them (#1583)", async (t) => {
  const { harness, app, tool } = await start();
  t.after(() => harness.lifecycle.dispose());
  text(await tool("box_acquire", { kind: "linux" }));
  const box = await only(app);
  const root = tempDir("old-tools-root");
  mkdirSync(join(root, "opt", "bb-box-tools", "codex-0.166.0", "bin"), { recursive: true });
  mkdirSync(join(root, "usr", "local", "bin"), { recursive: true });
  symlinkSync(join(root, "opt", "bb-box-tools", "codex-0.166.0", "bin", "codex"), join(root, "usr", "local", "bin", "codex"));
  await app.boxes.writeFile(THREAD, box.id, ".config/bb-box/env", new TextEncoder().encode(`export BB_BOX_ROOT=${root}\n`));

  const doctor = JSON.parse((await harness.behavior.runCli(["doctor", "--json"])).stdout ?? "{}") as DoctorJson;
  const checks = doctor.sections.find((each) => each.title === "Coding agent tools")?.report.checks ?? [];
  assert.deepEqual(
    checks.map((check) => [check.id, check.status, check.fix]),
    [[`agent-tools.${box.name}`, "warn", `Run bb box tools move ${box.name} --thread ${THREAD}. It keeps their settings and sign-ins, and stops nothing.`]],
  );
  assert.match(checks[0]!.detail, /has root-owned copies of Codex, as BB Box read it just now, so BB's updates of it fail there\.$/);
});

async function startWithHomeVolume(t: TestContext, fields: Record<string, PluginSettingValue> = { "home-volume": true }) {
  const docker = fakeDockerHost();
  const { bb, harness, app, world, tool } = await start({ "fake-enabled": false }, {
    drivers: [{ ...dockerDriver, create: (config, context) => new DockerBackend(config, context, { binary: docker.binary, readyTimeoutMs: 2_000 }) }],
  });
  t.after(() => harness.lifecycle.dispose());
  const before = app.configuration.exported();
  const applied = await app.configuration.apply({ ...before, backends: [{ id: "docker", type: "docker", enabled: true, fields }] }, before.revision);
  assert.ok(applied.ok, JSON.stringify(applied));
  const added = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker", "--no-wait", "--on", "docker"]);
  assert.equal(added.exitCode, 0, added.stderr);
  const machine = (await app.boxes.list(OPERATOR)).find((box) => box.name === "worker")!;
  const ready = await app.boxes.settled(machine);
  assert.equal(ready?.state, "ready", ready?.error ?? "");
  return { bb, docker, harness, app, world, tool, machine: ready! };
}

const homeVolumesOf = (root: string) => Object.keys(JSON.parse(readFileSync(join(root, "volumes.json"), "utf8")) as Record<string, unknown>).filter((name) => name.endsWith("-home"));

test("bb box machines rebuild --json names the machine, the old and new image IDs and whether a home volume is mounted", async (t) => {
  const { docker, harness, machine } = await startWithHomeVolume(t);
  const before = docker.inspect(machine.guest!.ref).Image;
  writeFileSync(join(docker.root, "image-ids.json"), JSON.stringify({ "bbbox/linux:1": "sha256:rebuilt" }));
  const rebuilt = await harness.behavior.runCli(["machines", "rebuild", "worker", "--json"]);
  assert.equal(rebuilt.exitCode, 0, rebuilt.stderr);
  assert.deepEqual(JSON.parse(rebuilt.stdout ?? ""), { ok: true, box: { id: machine.id, name: "worker", state: "ready" }, image: { from: before, to: "sha256:rebuilt" }, home: true, started: false });
});

test("bb box machines rebuild exits 1 with a stable code for each refusal, as JSON or as text", async (t) => {
  const { docker, harness } = await startWithHomeVolume(t, {});
  const plain = await harness.behavior.runCli(["machines", "rebuild", "worker"]);
  assert.equal(plain.exitCode, 1);
  assert.match(plain.stderr ?? "", /\(home_in_container\)\n$/);
  const json = await harness.behavior.runCli(["machines", "rebuild", "worker", "--json"]);
  assert.equal(json.exitCode, 1);
  assert.equal(JSON.parse(json.stdout ?? "").code, "home_in_container");
  assert.equal(JSON.parse(json.stdout ?? "").ok, false);
  const unknown = await harness.behavior.runCli(["machines", "rebuild", "absent", "--json"]);
  assert.equal(unknown.exitCode, 1);
  assert.equal(JSON.parse(unknown.stdout ?? "").code, "not_found");
  assert.deepEqual(homeVolumesOf(docker.root), []);
});

test("bb box machines rebuild is refused with in_use while a thread works on the machine, and --force goes past that check", async (t) => {
  const { harness, app, world } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  const box = await addMachine(harness, app, { kind: "linux", name: "busy" });
  world.onHost.set(box.enrol.hostId!, [{ id: "thr_worker", title: "Build", status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  const refused = await harness.behavior.runCli(["machines", "rebuild", "busy", "--json"]);
  assert.equal(refused.exitCode, 1);
  assert.equal(JSON.parse(refused.stdout ?? "").code, "in_use");
  assert.match(JSON.parse(refused.stdout ?? "").error, /^Rebuilding box busy would end the work of thread "Build" \(thr_worker\)/);
  const text = await harness.behavior.runCli(["machines", "rebuild", "busy"]);
  assert.equal(text.exitCode, 1);
  assert.match(text.stderr ?? "", /\(in_use\)\n$/);
  const forced = await harness.behavior.runCli(["machines", "rebuild", "busy", "--force", "--json"]);
  assert.equal(JSON.parse(forced.stdout ?? "").code, "unsupported");
});

test("bb box machines remove keeps a machine's home volume unless --delete-home, and says which in JSON and text", async (t) => {
  const { docker, harness, app, machine } = await startWithHomeVolume(t);
  const firstVolume = `bbbox-${machine.id}-home`;
  const kept = await harness.behavior.runCli(["machines", "remove", "worker", "--json"]);
  assert.equal(kept.exitCode, 0, kept.stderr);
  assert.equal(JSON.parse(kept.stdout ?? "").home, "kept");
  assert.equal(homeVolumesOf(docker.root).length, 1);
  assert.deepEqual(await app.boxes.list(OPERATOR), []);

  const doctor = await harness.behavior.runCli(["doctor"]);
  assert.equal(doctor.exitCode, 0, doctor.stderr);
  assert.match(doctor.stdout ?? "", new RegExp(`\\[ok\\] Kept home volumes: .*${firstVolume}.*docker volume rm <name>`));

  const second = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker2", "--no-wait", "--on", "docker"]);
  assert.equal(second.exitCode, 0, second.stderr);
  const secondMachine = await app.boxes.settled((await app.boxes.list(OPERATOR))[0]!);
  const secondVolume = `bbbox-${secondMachine!.id}-home`;
  const keptText = await harness.behavior.runCli(["machines", "remove", "worker2"]);
  assert.equal(keptText.exitCode, 0, keptText.stderr);
  assert.equal(keptText.stdout, `Removed machine worker2. Its home volume ${secondVolume} was kept. Attach it later with bb box machines add <kind> --home ${secondMachine!.id}.\n`);

  const third = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker3", "--no-wait", "--on", "docker"]);
  assert.equal(third.exitCode, 0, third.stderr);
  const thirdMachine = await app.boxes.settled((await app.boxes.list(OPERATOR))[0]!);
  const thirdVolume = `bbbox-${thirdMachine!.id}-home`;
  const deleted = await harness.behavior.runCli(["machines", "remove", "worker3", "--delete-home", "--json"]);
  assert.equal(deleted.exitCode, 0, deleted.stderr);
  assert.deepEqual(JSON.parse(deleted.stdout ?? "").home, "deleted");
  assert.equal(homeVolumesOf(docker.root).length, 2, "only the first two machines' volumes are left");

  const fourth = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker4", "--no-wait", "--on", "docker"]);
  assert.equal(fourth.exitCode, 0, fourth.stderr);
  const fourthMachine = await app.boxes.settled((await app.boxes.list(OPERATOR))[0]!);
  const fourthVolume = `bbbox-${fourthMachine!.id}-home`;
  const deletedText = await harness.behavior.runCli(["machines", "remove", "worker4", "--delete-home"]);
  assert.equal(deletedText.exitCode, 0, deletedText.stderr);
  assert.equal(deletedText.stdout, `Removed machine worker4. Its home volume ${fourthVolume} was deleted.\n`);
  assert.ok(!homeVolumesOf(docker.root).includes(thirdVolume));
  assert.ok(!homeVolumesOf(docker.root).includes(fourthVolume));

  const refused = await harness.behavior.runCli(["machines", "remove", "absent", "--json"]);
  assert.equal(refused.exitCode, 1);
  assert.equal(JSON.parse(refused.stdout ?? "").code, "not_found");
});

test("bb box machines remove reports home none when a machine has no home volume, and does not report an unknown fact as none", async (t) => {
  const { docker, harness, app } = await startWithHomeVolume(t, {});
  const plainJson = await harness.behavior.runCli(["machines", "remove", "worker", "--json"]);
  assert.equal(plainJson.exitCode, 0, plainJson.stderr);
  assert.equal(JSON.parse(plainJson.stdout ?? "").home, "none");

  const second = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker2", "--no-wait", "--on", "docker"]);
  assert.equal(second.exitCode, 0, second.stderr);
  await app.boxes.settled((await app.boxes.list(OPERATOR))[0]!);
  const plainText = await harness.behavior.runCli(["machines", "remove", "worker2"]);
  assert.equal(plainText.exitCode, 0, plainText.stderr);
  assert.equal(plainText.stdout, "Removed machine worker2.\n");

  const third = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker3", "--no-wait", "--on", "docker"]);
  assert.equal(third.exitCode, 0, third.stderr);
  await app.boxes.settled((await app.boxes.list(OPERATOR))[0]!);
  const askedDeleteText = await harness.behavior.runCli(["machines", "remove", "worker3", "--delete-home"]);
  assert.equal(askedDeleteText.exitCode, 0, askedDeleteText.stderr);
  assert.equal(askedDeleteText.stdout, "Removed machine worker3. It had no home volume.\n");

  const fourth = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker4", "--no-wait", "--on", "docker"]);
  assert.equal(fourth.exitCode, 0, fourth.stderr);
  await app.boxes.settled((await app.boxes.list(OPERATOR))[0]!);
  const askedDeleteJson = await harness.behavior.runCli(["machines", "remove", "worker4", "--delete-home", "--json"]);
  assert.equal(askedDeleteJson.exitCode, 0, askedDeleteJson.stderr);
  assert.equal(JSON.parse(askedDeleteJson.stdout ?? "").home, "none");

  const fifth = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker5", "--no-wait", "--on", "docker"]);
  assert.equal(fifth.exitCode, 0, fifth.stderr);
  const unknownBox = await app.boxes.settled((await app.boxes.list(OPERATOR))[0]!);
  const dockerBackend = app.backends.get(unknownBox!.backend)!;
  const origHomeVolumeNow = dockerBackend.homeVolumeNow!.bind(dockerBackend);
  (dockerBackend as { homeVolumeNow: typeof dockerBackend.homeVolumeNow }).homeVolumeNow = async () => undefined;
  const unknownJson = await harness.behavior.runCli(["machines", "remove", "worker5", "--json"]);
  (dockerBackend as { homeVolumeNow: typeof dockerBackend.homeVolumeNow }).homeVolumeNow = origHomeVolumeNow;
  assert.equal(unknownJson.exitCode, 0, unknownJson.stderr);
  assert.equal(JSON.parse(unknownJson.stdout ?? "").home, "unknown");
});

test("bb box machines remove on a backend without home volumes answers home none", async (t) => {
  const { harness, app } = await start({ "fake-enabled": true });
  t.after(() => harness.lifecycle.dispose());
  await addMachine(harness, app, { kind: "linux", name: "plain" });
  const removed = await harness.behavior.runCli(["machines", "remove", "plain", "--delete-home", "--json"]);
  assert.equal(removed.exitCode, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout ?? "").home, "none");
});

test("machines.remove RPC forwards deleteHome to boxes.release, while release keeps a transferred machine's home volume", async (t) => {
  const { docker, harness, app, machine } = await startWithHomeVolume(t);
  const firstVolume = `bbbox-${machine.id}-home`;
  const removedKeep = (await harness.behavior.callRpc("machines.remove", { box: machine.id })) as { box: unknown; error: string | null };
  assert.deepEqual(removedKeep, { box: null, error: null });
  assert.ok(homeVolumesOf(docker.root).includes(firstVolume));

  const second = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker2", "--no-wait", "--on", "docker"]);
  assert.equal(second.exitCode, 0, second.stderr);
  const secondMachine = await app.boxes.settled((await app.boxes.list(OPERATOR))[0]!);
  const secondVolume = `bbbox-${secondMachine!.id}-home`;
  const removedDelete = (await harness.behavior.callRpc("machines.remove", { box: secondMachine!.id, deleteHome: true })) as { box: unknown; error: string | null };
  assert.deepEqual(removedDelete, { box: null, error: null });
  assert.ok(!homeVolumesOf(docker.root).includes(secondVolume));

  const third = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker3", "--no-wait", "--on", "docker"]);
  assert.equal(third.exitCode, 0, third.stderr);
  const thirdMachine = await app.boxes.enrolled((await app.boxes.settled((await app.boxes.list(OPERATOR))[0]!))!);
  const thirdVolume = `bbbox-${thirdMachine.id}-home`;
  const moved = await harness.behavior.runCli(["transfer", "worker3", "--machine", "--to", THREAD]);
  assert.equal(moved.exitCode, 0, moved.stderr);
  const released = (await harness.behavior.callRpc("release", { threadId: THREAD, box: thirdMachine.id, deleteHome: true } as never)) as { box: unknown; error: string | null };
  assert.deepEqual(released, { box: null, error: null });
  assert.ok(homeVolumesOf(docker.root).includes(thirdVolume));
});

test("transfer text, box_status and box_release refusal say a machine's home volume is kept instead of disk and all", async (t) => {
  const { harness, app, world, tool, machine } = await startWithHomeVolume(t);
  await app.boxes.enrolled(machine);
  const volume = `bbbox-${machine.id}-home`;
  const RECEIVER = "thr_receiver_home";
  world.threads.set(RECEIVER, makeThreadResponse({ id: RECEIVER, title: "Carry on with QA", projectId: PROJECT, environmentId: "env_two", providerId: "claude-code" }));
  const toThread = await harness.behavior.runCli(["transfer", "worker", "--machine", "--to", THREAD]);
  assert.equal(toThread.exitCode, 0, toThread.stderr);
  assert.doesNotMatch(toThread.stdout ?? "", /disk and all/);
  assert.match(toThread.stdout ?? "", new RegExp(`Its home volume ${volume} is kept on release, while everything outside it is deleted\\.`));

  const status = text(await tool("box_status", { box: "worker" }));
  assert.doesNotMatch(status, /deletes it and its disk/);
  assert.match(status, new RegExp(`Releasing it keeps its home volume ${volume} and deletes everything outside it, and box_release refuses it: only the user releases it\\.`));

  const refused = await tool("box_release", { box: "worker" });
  assert.ok(isError(refused), text(refused));
  assert.doesNotMatch(text(refused), /deletes it and its disk/);
  assert.match(text(refused), new RegExp(`Releasing it keeps its home volume ${volume} and deletes everything outside it, so box_release does not release it: only the user releases it, from the Boxes page\\.`));

  const passedOn = await tool("box_transfer", { box: "worker", to: RECEIVER });
  assert.doesNotMatch(text(passedOn), /disk and all/);
  assert.match(text(passedOn), new RegExp(`Its home volume ${volume} is kept on release, while everything outside it is deleted\\.`));

  const view = app.view((await app.boxes.find(machine.id))!);
  assert.equal(view.homeVolume, volume);
  assert.equal(view.usersMachine, true);
});

test("after a failed deleteHome removal, an unchecked machines.remove retry or CLI remove keeps the home volume", async (t) => {
  const { docker, harness, app, machine } = await startWithHomeVolume(t);
  const volume = `bbbox-${machine.id}-home`;
  execFileSync(docker.binary, ["container", "create", "--name", "backup-1", "--cpus", "1", "--memory", "1024m", "--network", "bbbox", "--volume", `${volume}:/from:ro`, "bbbox/linux:1"]);

  const failedRpc = (await harness.behavior.callRpc("machines.remove", { box: machine.id, deleteHome: true })) as { box: { state: string } | null; error: string | null };
  assert.equal(failedRpc.box?.state, "releasing");
  assert.ok(homeVolumesOf(docker.root).includes(volume));

  execFileSync(docker.binary, ["container", "rm", "--force", "backup-1"]);
  const retryRpc = (await harness.behavior.callRpc("machines.remove", { box: machine.id })) as { box: unknown; error: string | null };
  assert.deepEqual(retryRpc, { box: null, error: null });
  assert.ok(homeVolumesOf(docker.root).includes(volume));

  const second = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker-cli", "--no-wait", "--on", "docker"]);
  assert.equal(second.exitCode, 0, second.stderr);
  const secondMachine = (await app.boxes.settled((await app.boxes.list(OPERATOR))[0]!))!;
  const secondVolume = `bbbox-${secondMachine.id}-home`;
  execFileSync(docker.binary, ["container", "create", "--name", "backup-2", "--cpus", "1", "--memory", "1024m", "--network", "bbbox", "--volume", `${secondVolume}:/from:ro`, "bbbox/linux:1"]);

  const failedCli = await harness.behavior.runCli(["machines", "remove", "worker-cli", "--delete-home"]);
  assert.equal(failedCli.exitCode, 1);
  assert.ok(homeVolumesOf(docker.root).includes(secondVolume));

  execFileSync(docker.binary, ["container", "rm", "--force", "backup-2"]);
  const retryCli = await harness.behavior.runCli(["machines", "remove", "worker-cli"]);
  assert.equal(retryCli.exitCode, 0, retryCli.stderr);
  assert.equal(retryCli.stdout, `Removed machine worker-cli. Its home volume ${secondVolume} was kept. Attach it later with bb box machines add <kind> --home ${secondMachine!.id}.\n`);
  assert.ok(homeVolumesOf(docker.root).includes(secondVolume));
});

test("stale machines.remove RPC bound to a removed machine's ID never falls back to another machine named after that ID", async (t) => {
  const { docker, harness, app, machine: first } = await startWithHomeVolume(t);
  const secondAdd = await harness.behavior.runCli(["machines", "add", "linux", "--name", first.id, "--no-wait", "--on", "docker"]);
  assert.equal(secondAdd.exitCode, 0, secondAdd.stderr);
  const second = (await app.boxes.settled((await app.boxes.list(OPERATOR)).find((box) => box.name === first.id)!))!;
  const secondVolume = `bbbox-${second.id}-home`;

  const removedFirst = await harness.behavior.runCli(["machines", "remove", "worker"]);
  assert.equal(removedFirst.exitCode, 0, removedFirst.stderr);

  for (const force of [false, true]) {
    const stale = (await harness.behavior.callRpc("machines.remove", { box: first.id, force, deleteHome: true })) as { box: unknown; error: string | null };
    assert.equal(stale.box, null);
    assert.ok(stale.error, `force=${force} refuses missing ID`);
  }
  assert.ok(await app.boxes.find(second.id), "second machine stays");
  assert.ok(homeVolumesOf(docker.root).includes(secondVolume), "second machine's home volume stays");
});

test("a custom image with an anonymous VOLUME at /home/box reports no kept home volume in view or CLI", async (t) => {
  const { docker, harness, app } = await startWithHomeVolume(t, {});
  writeFileSync(join(docker.root, "image-volumes.json"), JSON.stringify({ "bbbox/linux:1": ["/home/box"] }));
  const added = await harness.behavior.runCli(["machines", "add", "linux", "--name", "anon", "--no-wait", "--on", "docker"]);
  assert.equal(added.exitCode, 0, added.stderr);
  const anon = (await app.boxes.settled((await app.boxes.list(OPERATOR)).find((box) => box.name === "anon")!))!;
  const mount = docker.inspect(anon.guest!.ref).HostConfig.Mounts!.find((each) => each.Target === "/home/box");
  assert.ok(mount?.Name);
  assert.equal(app.view(anon).homeVolume, null);

  const { homeVolume: _dropped, ...legacyGuest } = anon.guest!;
  await app.boxes.update(anon, () => ({ guest: { ...legacyGuest, data: { ...legacyGuest.data, home: "volume" } } }));
  assert.equal(app.view((await app.boxes.find(anon.id))!).homeVolume, undefined);

  const removed = await harness.behavior.runCli(["machines", "remove", "anon", "--json"]);
  assert.equal(removed.exitCode, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout ?? "").home, "none");
  const allVolumes = JSON.parse(readFileSync(join(docker.root, "volumes.json"), "utf8")) as Record<string, unknown>;
  assert.ok(!(mount.Name in allVolumes), "anonymous volume was removed with container");
});

test("bb box machines remove binds its final release to the resolved ID even if the machine disappears during homeVolumeNow", async (t) => {
  const { docker, harness, app, machine: first } = await startWithHomeVolume(t);
  const secondAdd = await harness.behavior.runCli(["machines", "add", "linux", "--name", first.id, "--no-wait", "--on", "docker"]);
  assert.equal(secondAdd.exitCode, 0, secondAdd.stderr);
  const second = (await app.boxes.settled((await app.boxes.list(OPERATOR)).find((box) => box.name === first.id)!))!;
  const secondVolume = `bbbox-${second.id}-home`;

  const { homeVolume: _dropped, ...legacyGuest } = first.guest!;
  await app.boxes.update(first, () => ({ guest: legacyGuest }));

  const backend = app.backends.get(first.backend)!;
  const originalLookup = backend.homeVolumeNow!.bind(backend);
  let entered!: () => void;
  const lookupEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finishLookup!: () => void;
  const lookupGate = new Promise<void>((resolve) => {
    finishLookup = resolve;
  });
  (backend as { homeVolumeNow: typeof backend.homeVolumeNow }).homeVolumeNow = async (guest, signal) => {
    entered();
    await lookupGate;
    return originalLookup(guest, signal);
  };

  const cliPromise = harness.behavior.runCli(["machines", "remove", "worker", "--delete-home", "--json"]);
  await lookupEntered;

  const rpcRemoved = (await harness.behavior.callRpc("machines.remove", { box: first.id })) as { box: unknown; error: string | null };
  assert.deepEqual(rpcRemoved, { box: null, error: null });

  finishLookup();
  const cliResult = await cliPromise;
  assert.equal(cliResult.exitCode, 1);
  assert.equal(JSON.parse(cliResult.stdout ?? "").code, "not_found");
  assert.ok(await app.boxes.find(second.id), "second machine stays");
  assert.ok(homeVolumesOf(docker.root).includes(secondVolume), "second machine's home volume stays");
});

test("bb box machines remove reports an unmounted labelled migration volume when deleting or keeping it", async (t) => {
  const { docker, harness, app, machine } = await startWithHomeVolume(t, {});
  const createMigrationVolume = (box: { readonly id: string; readonly guest?: { readonly ref: string } | null }) => {
    const installId = docker.inspect(box.guest!.ref).Config.Labels["bbbox.install"]!;
    const volume = `bbbox-${box.id}-home`;
    execFileSync(docker.binary, ["volume", "create", "--label", `bbbox.install=${installId}`, "--label", `bbbox.box=${box.id}`, "--label", "bbbox.home=true", volume]);
    return volume;
  };

  await app.boxes.stop(OPERATOR, machine.id);
  const firstVolume = createMigrationVolume(machine);
  assert.equal(app.view((await app.boxes.find(machine.id))!).homeVolume, null);

  const deletedJson = await harness.behavior.runCli(["machines", "remove", "worker", "--delete-home", "--json"]);
  assert.equal(deletedJson.exitCode, 0, deletedJson.stderr);
  assert.equal(JSON.parse(deletedJson.stdout ?? "").home, "deleted");
  assert.ok(!homeVolumesOf(docker.root).includes(firstVolume), "migration volume was deleted");

  const secondAdd = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker-text", "--no-wait", "--on", "docker"]);
  assert.equal(secondAdd.exitCode, 0, secondAdd.stderr);
  const second = (await app.boxes.settled((await app.boxes.list(OPERATOR)).find((box) => box.name === "worker-text")!))!;
  await app.boxes.stop(OPERATOR, second.id);
  const secondVolume = createMigrationVolume(second);
  const deletedText = await harness.behavior.runCli(["machines", "remove", "worker-text", "--delete-home"]);
  assert.equal(deletedText.exitCode, 0, deletedText.stderr);
  assert.equal(deletedText.stdout, `Removed machine worker-text. Its home volume ${secondVolume} was deleted.\n`);
  assert.ok(!homeVolumesOf(docker.root).includes(secondVolume), "second migration volume was deleted");

  const thirdAdd = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker-keep", "--no-wait", "--on", "docker"]);
  assert.equal(thirdAdd.exitCode, 0, thirdAdd.stderr);
  const third = (await app.boxes.settled((await app.boxes.list(OPERATOR)).find((box) => box.name === "worker-keep")!))!;
  await app.boxes.stop(OPERATOR, third.id);
  const thirdVolume = createMigrationVolume(third);
  const keptJson = await harness.behavior.runCli(["machines", "remove", "worker-keep", "--json"]);
  assert.equal(keptJson.exitCode, 0, keptJson.stderr);
  assert.equal(JSON.parse(keptJson.stdout ?? "").home, "kept");
  assert.ok(homeVolumesOf(docker.root).includes(thirdVolume), "third migration volume was kept");
});

test("bb box machines remove on a still-starting machine reports deleted when cancelled acquire removes its new volume, and unknown when the second read fails", async (t) => {
  const { docker, harness, app } = await startWithHomeVolume(t);
  await harness.behavior.runCli(["machines", "remove", "worker", "--delete-home"]);

  const gate = join(docker.root, "release-start");
  docker.set({ holdStartUntil: gate });

  const addedJson = await harness.behavior.runCli(["machines", "add", "linux", "--name", "starting-json", "--on", "docker", "--no-wait"]);
  assert.equal(addedJson.exitCode, 0, addedJson.stderr);
  const startingJson = (await app.boxes.list(OPERATOR)).find((box) => box.name === "starting-json")!;
  const jsonVolume = `bbbox-${startingJson.id}-home`;
  for (let i = 0; i < 200 && !homeVolumesOf(docker.root).includes(jsonVolume); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(homeVolumesOf(docker.root).includes(jsonVolume), "starting machine made its volume before start finished");
  const removedJson = await harness.behavior.runCli(["machines", "remove", "starting-json", "--json"]);
  assert.equal(removedJson.exitCode, 0, removedJson.stderr);
  assert.equal(JSON.parse(removedJson.stdout ?? "").home, "deleted");
  assert.ok(!homeVolumesOf(docker.root).includes(jsonVolume), "cancelled acquire deleted the new volume");

  const addedText = await harness.behavior.runCli(["machines", "add", "linux", "--name", "starting-text", "--on", "docker", "--no-wait"]);
  assert.equal(addedText.exitCode, 0, addedText.stderr);
  const startingText = (await app.boxes.list(OPERATOR)).find((box) => box.name === "starting-text")!;
  const textVolume = `bbbox-${startingText.id}-home`;
  for (let i = 0; i < 200 && !homeVolumesOf(docker.root).includes(textVolume); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(homeVolumesOf(docker.root).includes(textVolume));
  const removedText = await harness.behavior.runCli(["machines", "remove", "starting-text"]);
  assert.equal(removedText.exitCode, 0, removedText.stderr);
  assert.equal(removedText.stdout, `Removed machine starting-text. Its home volume ${textVolume} was deleted.\n`);
  assert.ok(!homeVolumesOf(docker.root).includes(textVolume));

  docker.set({ holdStartUntil: null });
  const readyAdd = await harness.behavior.runCli(["machines", "add", "linux", "--name", "second-read-fails", "--on", "docker", "--no-wait"]);
  assert.equal(readyAdd.exitCode, 0, readyAdd.stderr);
  const ready = (await app.boxes.settled((await app.boxes.list(OPERATOR)).find((box) => box.name === "second-read-fails")!))!;
  const readyVolume = `bbbox-${ready.id}-home`;
  const backend = app.backends.get(ready.backend)!;
  const origLookup = backend.homeVolumeNow!.bind(backend);
  let calls = 0;
  (backend as { homeVolumeNow: typeof backend.homeVolumeNow }).homeVolumeNow = async (guest, boxId, sig) => {
    calls++;
    if (calls === 2) return undefined;
    return origLookup(guest, boxId, sig);
  };
  const failedSecond = await harness.behavior.runCli(["machines", "remove", "second-read-fails"]);
  assert.equal(failedSecond.exitCode, 0, failedSecond.stderr);
  assert.equal(failedSecond.stdout, `Removed machine second-read-fails. BB Box could not check whether its home volume ${readyVolume} was kept or deleted.\n`);

  calls = 0;
  const readyAdd2 = await harness.behavior.runCli(["machines", "add", "linux", "--name", "second-read-fails-json", "--on", "docker", "--no-wait"]);
  assert.equal(readyAdd2.exitCode, 0, readyAdd2.stderr);
  await app.boxes.settled((await app.boxes.list(OPERATOR)).find((box) => box.name === "second-read-fails-json")!);
  const failedSecondJson = await harness.behavior.runCli(["machines", "remove", "second-read-fails-json", "--json"]);
  (backend as { homeVolumeNow: typeof backend.homeVolumeNow }).homeVolumeNow = origLookup;
  assert.equal(failedSecondJson.exitCode, 0, failedSecondJson.stderr);
  assert.equal(JSON.parse(failedSecondJson.stdout ?? "").home, "unknown");
});

test("while the home fact is unknown, transfer words, view and refusals say any home volume is kept only on a backend with home volumes", async (t) => {
  const { harness, app, world, tool, machine } = await startWithHomeVolume(t);
  await app.boxes.enrolled(machine);
  const { homeVolume: _dropped, ...unknownGuest } = machine.guest!;
  await app.boxes.update(machine, () => ({ guest: unknownGuest }));
  const updated = (await app.boxes.find(machine.id))!;
  const view = app.view(updated);
  assert.equal(view.homeVolume, undefined);
  assert.equal(view.homeVolumeUnknown, true);

  world.threads.set(THREAD, makeThreadResponse({ id: THREAD, projectId: PROJECT, environmentId: "env_one", providerId: "claude-code" }));
  const transferred = await harness.behavior.runCli(["transfer", "worker", "--machine", "--to", THREAD]);
  assert.equal(transferred.exitCode, 0, transferred.stderr);
  assert.match(transferred.stdout ?? "", /Any home volume is kept on release, while everything outside it is deleted\./);

  const status = await tool("box_status", { box: "worker" });
  assert.match(text(status), /Releasing it keeps any home volume and deletes everything outside it/);
  const refused = await tool("box_release", { box: "worker" });
  assert.match(text(refused), /Releasing it keeps any home volume and deletes everything outside it/);

  const plain = await start({ "fake-enabled": true });
  t.after(() => plain.harness.lifecycle.dispose());
  const plainMachine = await addMachine(plain.harness, plain.app, { kind: "linux", name: "plain" });
  assert.equal(plain.app.view(plainMachine).homeVolumeUnknown, undefined);
  const plainTransferred = await plain.harness.behavior.runCli(["transfer", "plain", "--machine", "--to", THREAD]);
  assert.equal(plainTransferred.exitCode, 0, plainTransferred.stderr);
  assert.match(plainTransferred.stdout ?? "", /disk and all/);
  const plainRefused = await plain.tool("box_release", { box: "plain" });
  assert.match(text(plainRefused), /deletes it and its disk/);
});

test("ordinary machines add --json failures write to stderr without --home, while --home writes JSON to stdout", async (t) => {
  const { harness } = await startWithHomeVolume(t, {});
  const dup = await harness.behavior.runCli(["machines", "add", "linux", "--name", "worker", "--json"]);
  assert.equal(dup.exitCode, 1);
  assert.equal(dup.stdout ?? "", "");
  assert.match(dup.stderr ?? "", /called worker already/);

  const homeMissing = await harness.behavior.runCli(["machines", "add", "linux", "--home", "bxabsent0001", "--json"]);
  assert.equal(homeMissing.exitCode, 1);
  assert.equal(homeMissing.stderr ?? "", "");
  assert.equal(JSON.parse(homeMissing.stdout ?? "").code, "not_found");
});

test("bb box machines add --home prints mounted volume in machines, --json and doctor, prints exact --home ID on remove, and keeps failed --home volume even with --delete-home", async (t) => {
  const { bb, docker, harness, app, machine } = await startWithHomeVolume(t);
  const origId = machine.id;
  const volume = `bbbox-${origId}-home`;
  const firstRemoved = await harness.behavior.runCli(["machines", "remove", "worker", "--json"]);
  assert.equal(firstRemoved.exitCode, 0, firstRemoved.stderr);
  assert.equal(JSON.parse(firstRemoved.stdout ?? "").home, "kept");
  assert.equal(JSON.parse(firstRemoved.stdout ?? "").homeId, origId);
  writeFileSync(join(docker.root, "volume-homes", volume, "kept.txt"), "mine\n");

  docker.set({ failStart: true });
  const failedAdd = await harness.behavior.runCli(["machines", "add", "linux", "--home", origId, "--name", "reattach-fail", "--json"]);
  assert.equal(failedAdd.exitCode, 1);
  const failedRecord = (await app.boxes.list(OPERATOR)).find((each) => each.name === "reattach-fail")!;
  assert.notEqual(failedRecord.id, origId);
  assert.equal(failedRecord.state, "failed");
  assert.equal(failedRecord.guest, null);
  assert.equal(app.view(failedRecord).homeVolume, volume);
  assert.equal(app.view(failedRecord).keptHome, true);

  docker.set({ failStart: null });
  const removedFailed = await harness.behavior.runCli(["machines", "remove", "reattach-fail", "--delete-home", "--json"]);
  assert.equal(removedFailed.exitCode, 0, removedFailed.stderr);
  assert.equal(JSON.parse(removedFailed.stdout ?? "").home, "kept");
  assert.ok(homeVolumesOf(docker.root).includes(volume));

  const added = await harness.behavior.runCli(["machines", "add", "linux", "--home", origId, "--name", "reattach-ok", "--json"]);
  assert.equal(added.exitCode, 0, added.stderr);
  const addedView = JSON.parse(added.stdout ?? "") as { id: string; homeVolume: string };
  assert.notEqual(addedView.id, origId);
  assert.equal(addedView.homeVolume, volume);

  const listText = await harness.behavior.runCli(["machines"]);
  assert.match(listText.stdout ?? "", new RegExp(`home volume ${volume}`));
  const listJson = JSON.parse((await harness.behavior.runCli(["machines", "--json"])).stdout ?? "[]") as { homeVolume?: string; homeVolumeBoxId?: string; keptHome?: boolean }[];
  assert.equal(listJson[0]?.homeVolume, volume);
  assert.equal(listJson[0]?.homeVolumeBoxId, origId);
  assert.equal(listJson[0]?.keptHome, true);
  const doctorOut = (await harness.behavior.runCli(["doctor"])).stdout ?? "";
  assert.match(doctorOut, new RegExp(`reattach-ok.*${volume}`));

  const removedOk = await harness.behavior.runCli(["machines", "remove", "reattach-ok"]);
  assert.equal(removedOk.exitCode, 0, removedOk.stderr);
  assert.equal(removedOk.stdout, `Removed machine reattach-ok. Its home volume ${volume} and Docker data volume bbbox-${origId}-docker were kept. Attach them later with bb box machines add <kind> --home ${origId}.\n`);

  const third = await harness.behavior.runCli(["machines", "add", "linux", "--home", origId, "--name", "reattach-del", "--json"]);
  assert.equal(third.exitCode, 0, third.stderr);
  const thirdView = JSON.parse(third.stdout ?? "") as { id: string };
  const thirdContainer = docker.inspect(`bbbox-${thirdView.id}`);
  const installId = thirdContainer.Config.Labels["bbbox.install"]!;
  execFileSync(docker.binary, [
    "container", "create", "--name", "bbbox-bxcompeting1", "--cpus", "1", "--memory", "1024m", "--network", "bbbox",
    "--label", "bbbox.backend=docker", "--label", `bbbox.install=${installId}`, "--label", "bbbox.box=bxcompeting1",
    "--mount", `type=volume,source=${volume},target=/home/box,volume-nocopy`,
    "bbbox/linux:1",
  ]);
  const delLostJson = await harness.behavior.runCli(["machines", "remove", "reattach-del", "--delete-home", "--json"]);
  assert.equal(delLostJson.exitCode, 1);
  const delLostBody = JSON.parse(delLostJson.stdout ?? "{}") as { ok: boolean; code: string; error: string };
  assert.equal(delLostBody.ok, false);
  assert.equal(delLostBody.code, "home_in_use");
  assert.equal(delLostBody.error, `Machine reattach-del was removed, but its home volume ${volume} was not deleted because bbbox-bxcompeting1 still mounts it.`);
  assert.equal((await harness.behavior.runCli(["machines"])).stdout, "You have no machines. bb box machines add <kind> adds one.\n");
  assert.deepEqual(JSON.parse((await harness.behavior.runCli(["machines", "--json"])).stdout ?? "[]"), []);
  assert.ok(homeVolumesOf(docker.root).includes(volume));

  execFileSync(docker.binary, ["container", "rm", "--force", "bbbox-bxcompeting1"]);
  const fourth = await harness.behavior.runCli(["machines", "add", "linux", "--home", origId, "--name", "reattach-ext", "--json"]);
  assert.equal(fourth.exitCode, 0, fourth.stderr);
  execFileSync(docker.binary, [
    "container", "create", "--name", "not-ours-1", "--cpus", "1", "--memory", "1024m", "--network", "bbbox",
    "--mount", `type=volume,source=${volume},target=/from,readonly`,
    "bbbox/linux:1",
  ]);
  const delExtJson = await harness.behavior.runCli(["machines", "remove", "reattach-ext", "--delete-home", "--json"]);
  assert.equal(delExtJson.exitCode, 1);
  const delExtBody = JSON.parse(delExtJson.stdout ?? "{}") as { ok: boolean; code: string; error: string };
  assert.equal(delExtBody.ok, false);
  assert.equal(delExtBody.code, "release_pending");
  assert.match(delExtBody.error, /still being removed/);
  assert.match(delExtBody.error, /not-ours-1/);

  const owedText = await harness.behavior.runCli(["machines"]);
  assert.match(owedText.stdout ?? "", /reattach-ext.*being released.*deleting home/);
  const owedJson = JSON.parse((await harness.behavior.runCli(["machines", "--json"])).stdout ?? "[]") as { name: string; state: string; releaseDeletesHome?: boolean; error?: string | null }[];
  const owedRow = owedJson.find((each) => each.name === "reattach-ext");
  assert.equal(owedRow?.state, "releasing");
  assert.equal(owedRow?.releaseDeletesHome, true);
  assert.ok(owedRow?.error);

  execFileSync(docker.binary, ["container", "rm", "--force", "not-ours-1"]);
  await app.boxes.sweep();
  assert.ok(!homeVolumesOf(docker.root).includes(volume));

  const plainAdd = await harness.behavior.runCli(["machines", "add", "linux", "--name", "plain-releasing", "--no-wait", "--on", "docker"]);
  assert.equal(plainAdd.exitCode, 0, plainAdd.stderr);
  const plainMachine = (await app.boxes.settled((await app.boxes.list(OPERATOR)).find((each) => each.name === "plain-releasing")!))!;
  docker.set({ failRemoveMatching: `^bbbox-${plainMachine.id}$` });
  const plainFail = await harness.behavior.runCli(["machines", "remove", "plain-releasing"]);
  assert.equal(plainFail.exitCode, 1);
  assert.equal((await harness.behavior.runCli(["machines"])).stdout, "You have no machines. bb box machines add <kind> adds one.\n");
  assert.deepEqual(JSON.parse((await harness.behavior.runCli(["machines", "--json"])).stdout ?? "[]"), []);
  docker.set({ failRemoveMatching: null });
  await app.boxes.sweep();

  const rpcAdd = await harness.behavior.runCli(["machines", "add", "linux", "--name", "rpc-handed", "--no-wait", "--on", "docker"]);
  assert.equal(rpcAdd.exitCode, 0, rpcAdd.stderr);
  const rpcMachine = (await app.boxes.settled((await app.boxes.list(OPERATOR)).find((each) => each.name === "rpc-handed")!))!;
  const rpcVol = `bbbox-${rpcMachine.id}-home`;
  await bb.storage.kv.set(`kept-home-relinquished/${rpcMachine.id}`, { byBoxId: "bxnewowner1", at: Date.now() });
  const rpcRes = (await harness.behavior.callRpc("machines.remove", { box: rpcMachine.id, deleteHome: true })) as { box: unknown; error: string | null };
  assert.equal(rpcRes.box, null);
  assert.equal(rpcRes.error, `Machine rpc-handed was removed, but its home volume ${rpcVol} was not deleted.`);
  assert.ok(homeVolumesOf(docker.root).includes(rpcVol));

  const heldAdd = await harness.behavior.runCli(["machines", "add", "linux", "--name", "rpc-held", "--no-wait", "--on", "docker"]);
  assert.equal(heldAdd.exitCode, 0, heldAdd.stderr);
  const heldMachine = (await app.boxes.settled((await app.boxes.list(OPERATOR)).find((each) => each.name === "rpc-held")!))!;
  const heldVol = `bbbox-${heldMachine.id}-home`;
  execFileSync(docker.binary, [
    "container", "create", "--name", "holder-probe-1", "--cpus", "1", "--memory", "1024m", "--network", "bbbox",
    "--mount", `type=volume,source=${heldVol},target=/from,readonly`,
    "bbbox/linux:1",
  ]);
  await bb.storage.kv.set(`kept-home-relinquished/${heldMachine.id}`, { byBoxId: "bxnewowner2", at: Date.now() });
  const heldRpc = (await harness.behavior.callRpc("machines.remove", { box: heldMachine.id, deleteHome: true })) as { box: unknown; error: string | null };
  assert.equal(heldRpc.box, null);
  assert.equal(heldRpc.error, `Machine rpc-held was removed, but its home volume ${heldVol} was not deleted because holder-probe-1 still mounts it.`);

  const heldCliAdd = await harness.behavior.runCli(["machines", "add", "linux", "--name", "cli-held", "--no-wait", "--on", "docker"]);
  assert.equal(heldCliAdd.exitCode, 0, heldCliAdd.stderr);
  const heldCliMachine = (await app.boxes.settled((await app.boxes.list(OPERATOR)).find((each) => each.name === "cli-held")!))!;
  const heldCliVol = `bbbox-${heldCliMachine.id}-home`;
  execFileSync(docker.binary, [
    "container", "create", "--name", "holder-probe-2", "--cpus", "1", "--memory", "1024m", "--network", "bbbox",
    "--mount", `type=volume,source=${heldCliVol},target=/from,readonly`,
    "bbbox/linux:1",
  ]);
  await bb.storage.kv.set(`kept-home-relinquished/${heldCliMachine.id}`, { byBoxId: "bxnewowner3", at: Date.now() });
  const heldCli = await harness.behavior.runCli(["machines", "remove", "cli-held", "--delete-home"]);
  assert.equal(heldCli.exitCode, 1);
  assert.equal(heldCli.stderr, `Machine cli-held was removed, but its home volume ${heldCliVol} was not deleted because holder-probe-2 still mounts it.\n`);

  docker.set({ failStart: true, failRemoveMatching: "^bbbox-" });
  const downAdd = await harness.behavior.runCli(["machines", "add", "linux", "--name", "ord-down", "--on", "docker"]);
  assert.equal(downAdd.exitCode, 1);
  const downMachine = (await app.boxes.list(OPERATOR)).find((each) => each.name === "ord-down")!;
  const downVol = `bbbox-${downMachine.id}-home`;
  docker.set({ failStart: null, failRemoveMatching: null });
  execFileSync(docker.binary, ["container", "rm", "--force", `bbbox-${downMachine.id}`]);
  const downRm = await harness.behavior.runCli(["machines", "remove", "ord-down", "--delete-home"]);
  assert.equal(downRm.exitCode, 1);
  assert.equal(downRm.stderr, `Machine ord-down was removed, but its home volume ${downVol} was not deleted.\n`);
});

test("F9: transfer text for a recovered machine names its kept home and Docker data volumes, while an ordinary machine keeps main wording", async (t) => {
  const { docker, harness, app, world, tool, machine } = await startWithHomeVolume(t);
  const origId = machine.id;
  const origHome = `bbbox-${origId}-home`;
  const origDocker = `bbbox-${origId}-docker`;
  const RECEIVER = "thr_receiver_f9";
  world.threads.set(RECEIVER, makeThreadResponse({ id: RECEIVER, title: "Carry on with F9", projectId: PROJECT, environmentId: "env_two", providerId: "claude-code" }));

  await harness.behavior.runCli(["machines", "remove", "worker"]);
  writeFileSync(join(docker.root, "volume-homes", origHome, "f9.txt"), "kept\n");

  const reattached = await harness.behavior.runCli(["machines", "add", "linux", "--home", origId, "--name", "reborn-f9", "--json"]);
  assert.equal(reattached.exitCode, 0, reattached.stderr);
  const rebornRec = (await app.boxes.list(OPERATOR)).find((each) => each.name === "reborn-f9")!;
  await app.boxes.enrolled(rebornRec);
  assert.equal(app.view(rebornRec).keptDockerVolume, origDocker);

  const cliReborn = await harness.behavior.runCli(["transfer", "reborn-f9", "--machine", "--to", THREAD]);
  assert.equal(cliReborn.exitCode, 0, cliReborn.stderr);
  assert.match(cliReborn.stdout ?? "", new RegExp(`Its home volume ${origHome} and Docker data volume ${origDocker} are kept on release, while everything outside them is deleted\\.`));

  const agentReborn = await tool("box_transfer", { box: "reborn-f9", to: RECEIVER });
  assert.match(text(agentReborn), new RegExp(`Its home volume ${origHome} and Docker data volume ${origDocker} are kept on release, while everything outside them is deleted\\.`));

  const ordAdded = await harness.behavior.runCli(["machines", "add", "linux", "--name", "ordinary-f9", "--on", "docker", "--json"]);
  assert.equal(ordAdded.exitCode, 0, ordAdded.stderr);
  const ordRec = (await app.boxes.list(OPERATOR)).find((each) => each.name === "ordinary-f9")!;
  await app.boxes.enrolled(ordRec);
  const ordHome = `bbbox-${ordRec.id}-home`;
  assert.equal(app.view(ordRec).keptDockerVolume, undefined);

  const cliOrd = await harness.behavior.runCli(["transfer", "ordinary-f9", "--machine", "--to", THREAD]);
  assert.equal(cliOrd.exitCode, 0, cliOrd.stderr);
  assert.match(cliOrd.stdout ?? "", new RegExp(`Its home volume ${ordHome} is kept on release, while everything outside it is deleted\\.`));
  assert.doesNotMatch(cliOrd.stdout ?? "", /Docker data volume/);

  const agentOrd = await tool("box_transfer", { box: "ordinary-f9", to: RECEIVER });
  assert.match(text(agentOrd), new RegExp(`Its home volume ${ordHome} is kept on release, while everything outside it is deleted\\.`));
  assert.doesNotMatch(text(agentOrd), /Docker data volume/);
});

test("an unanswered box after a failed start reports silence in tools, CLI text and JSON, refuses commands/files/resize/thread, and clears once it answers (#1783)", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.backend!.resizeWays = { cores: "restart", memory: "restart", disk: "live", shrinks: true };
  await tool("box_acquire", { kind: "linux" });
  const box = await app.boxes.enrolled(await only(app));
  await tool("box_stop", { box: box.name });

  world.backend!.faults.silent = box.guest!.ref;
  world.backend!.startFailsAfterPower = new Error("Port 22 never opened.");
  const startFailed = await tool("box_start", { box: box.name });
  assert.equal(isError(startFailed), true);
  assert.doesNotMatch(text(startFailed), /what is in its memory|turns it off/);

  const listTool = text(await tool("box_list", {}));
  assert.match(listTool, /running, does not answer; since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC, last answered \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC, last error: .*Port 22 never opened/);
  assert.doesNotMatch(listTool, /loses its memory|turns it off/);

  const statusTool = text(await tool("box_status", { box: box.name }));
  assert.match(statusTool, /State: running, does not answer/);
  assert.match(statusTool, /Reach: does not answer since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\. Last answered \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\. Last error: .*Port 22 never opened/);
  assert.doesNotMatch(statusTool, /what is in its memory|turns it off/);
  assert.match(statusTool, /box_start with box/);
  assert.match(statusTool, /box_stop with box/);

  const cliList = await harness.behavior.runCli(["list", "--thread", THREAD]);
  assert.equal(cliList.exitCode, 0);
  assert.match(cliList.stdout ?? "", /running, does not answer; since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);

  const cliListJson = await harness.behavior.runCli(["list", "--thread", THREAD, "--json"]);
  assert.equal(cliListJson.exitCode, 0);
  const parsed = JSON.parse(cliListJson.stdout ?? "[]") as { state: string; reach: { is: string; confirmed?: boolean; error?: string } }[];
  assert.equal(parsed[0]?.state, "starting");
  assert.equal(parsed[0]?.reach.is, "not-answering");
  assert.equal(parsed[0]?.reach.confirmed, true);

  const cliStatus = await harness.behavior.runCli(["status", box.name, "--thread", THREAD]);
  assert.equal(cliStatus.exitCode, 0);
  assert.match(cliStatus.stdout ?? "", /State: running, does not answer/);
  assert.match(cliStatus.stdout ?? "", /Reach: does not answer since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);

  const runRefused = await tool("box_run", { box: box.name, command: "true" });
  assert.equal(isError(runRefused), true);
  assert.match(text(runRefused), /is running but has not answered since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);
  assert.doesNotMatch(text(runRefused), /is still starting/);

  writeFileSync(join(world.workspace, "note.txt"), "hello\n");
  const copyRefused = await tool("box_copy", { box: box.name, direction: "to_box", from: "note.txt" });
  assert.equal(isError(copyRefused), true);
  assert.match(text(copyRefused), /is running but has not answered since/);

  const resizeRefused = await tool("box_resize", { box: box.name, cores: 4, restart: true });
  assert.equal(isError(resizeRefused), true);
  assert.match(text(resizeRefused), /is running but has not answered since/);

  const threadRefused = await tool("box_thread", { box: box.name, prompt: "hello" });
  assert.equal(isError(threadRefused), true);
  assert.match(text(threadRefused), /is running but has not answered since/);

  const snapshotRefused = await tool("box_snapshot", { box: box.name });
  assert.equal(isError(snapshotRefused), true);
  assert.match(text(snapshotRefused), /is running but has not answered since/);

  world.backend!.faults.silent = undefined;
  await app.checkNow(THREAD, box.id);
  const afterCheck = (await app.boxes.find(box.id))!;
  assert.equal(afterCheck.state, "ready");
  assert.equal(app.reachOf(afterCheck).is, "answers");
  assert.doesNotMatch(text(await tool("box_list", {})), /does not answer/);
  assert.doesNotMatch(text(await tool("box_status", { box: box.name })), /does not answer/);
});

test("on a keepsSession backend, tools and CLI state that stopping an unanswered box turns it off without keeping memory and call powerOff with discardSession (#1783)", async (t) => {
  const { harness, app, tool, world } = await start(undefined, { keepsSession: () => true });
  t.after(() => harness.lifecycle.dispose());
  const backend = world.backend!;
  const mutable = backend as unknown as { -readonly [K in keyof Backend]: Backend[K] };
  const powerOffCalls: { ref: string; discardSession?: boolean }[] = [];
  let stopCalls = 0;
  const origStop = backend.stop!.bind(backend);
  mutable.stop = async (guest) => {
    stopCalls++;
    return origStop(guest);
  };
  mutable.powerOff = async (guest, _sig, options) => {
    powerOffCalls.push({ ref: guest.ref, discardSession: options?.discardSession });
    return origStop(guest);
  };

  await tool("box_acquire", { kind: "linux" });
  const box = await app.boxes.enrolled(await only(app));
  await tool("box_stop", { box: box.name });
  assert.equal(stopCalls, 1);
  assert.equal(powerOffCalls.length, 0);

  backend.faults.silent = box.guest!.ref;
  backend.startFailsAfterPower = new Error("Port 22 never opened.");
  const startFailed = await tool("box_start", { box: box.name });
  assert.equal(isError(startFailed), true);
  assert.match(text(startFailed), /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop; its disk stays and its next start boots it\./);

  const listTool = text(await tool("box_list", {}));
  assert.match(listTool, /stopping turns it off and loses its memory unless it answers at the stop/);

  const statusTool = text(await tool("box_status", { box: box.name }));
  assert.match(statusTool, /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop; its disk stays and its next start boots it\./);
  assert.match(statusTool, /turns it off and loses what is in its memory unless it answers at the stop\./);

  const cliStatus = await harness.behavior.runCli(["status", box.name, "--thread", THREAD]);
  assert.equal(cliStatus.exitCode, 0);
  assert.match(cliStatus.stdout ?? "", /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop; its disk stays and its next start boots it\./);

  const runRefused = await tool("box_run", { box: box.name, command: "true" });
  assert.equal(isError(runRefused), true);
  assert.match(text(runRefused), /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop; its disk stays and its next start boots it\./);

  const snapshotRefused = await tool("box_snapshot", { box: box.name });
  assert.equal(isError(snapshotRefused), true);
  assert.match(text(snapshotRefused), /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop; its disk stays and its next start boots it\./);

  const enrolRefused = await tool("box_enrol", { box: box.name });
  assert.equal(isError(enrolRefused), true);
  assert.match(text(enrolRefused), /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop; its disk stays and its next start boots it\./);

  const stoppedReply = text(await tool("box_stop", { box: box.name }));
  assert.match(stoppedReply, /It did not answer at the stop, so it was turned off and what was in its memory was lost; its disk stays and its next start boots it\./);
  assert.equal(stopCalls, 1);
  assert.deepEqual(powerOffCalls, [{ ref: box.guest!.ref, discardSession: true }]);

  backend.startFailsAfterPower = new Error("Port 22 never opened.");
  assert.equal(isError(await tool("box_start", { box: box.name })), true);
  backend.faults.silent = undefined;
  const keptReply = text(await tool("box_stop", { box: box.name }));
  assert.match(keptReply, /It answered at the stop, so its session was kept and its next start resumes it\./);
  assert.equal(stopCalls, 2);
  assert.equal(powerOffCalls.length, 1);

  backend.faults.silent = box.guest!.ref;
  backend.startFailsAfterPower = new Error("Port 22 never opened.");
  assert.equal(isError(await tool("box_start", { box: box.name })), true);
  const cliStop = await harness.behavior.runCli(["stop", box.name, "--thread", THREAD]);
  assert.equal(cliStop.exitCode, 0);
  assert.match(cliStop.stdout ?? "", /It did not answer at the stop, so it was turned off and what was in its memory was lost; its disk stays and its next start boots it\./);
  assert.equal(powerOffCalls.length, 2);
});

test("an unconfirmed first missed check on a ready box does not mark it not-answering in reachOf, panel state or boxPage until a later check confirms it (#1783)", async (t) => {
  let clock = Date.UTC(2026, 9, 3, 12, 0, 0);
  const { harness, app, tool, world } = await start(undefined, { now: () => clock });
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", { kind: "linux" });
  const box = await app.boxes.enrolled(await only(app));

  const backend = world.backend!;
  const origTransports = backend.transports.bind(backend);
  let probeFails = true;
  let probeRan = false;
  (backend as unknown as { -readonly [K in keyof Backend]: Backend[K] }).transports = async (guest, kind) => {
    const found = await origTransports(guest, kind);
    if (!found.command) return found;
    return {
      ...found,
      command: {
        ...found.command,
        run: async () => ({ exitCode: null, stdout: "", stderr: "", timedOut: true, truncated: false, durationMs: 30_000 }),
        probe: async () => {
          probeRan = true;
          return !probeFails;
        },
      },
    };
  };

  await tool("box_run", { box: box.name, command: "slow", timeout_seconds: 25 });
  for (let i = 0; i < 20 && !probeRan; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(probeRan, true);
  assert.equal(app.reach.notAnswering(box.id), true);
  const raw = app.reach.reach(box);
  assert.equal(raw.is, "not-answering");
  assert.equal(raw.is === "not-answering" && raw.confirmed, false);

  assert.equal(app.reachOf(box).is, "answers");
  const page = (await harness.behavior.callRpc("boxPage", { box: box.id })) as { box: { reach: { is: string } } };
  assert.equal(page.box.reach.is, "answers");
  const state = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { boxes: { id: string; reach: { is: string } }[] };
  assert.equal(state.boxes.find((entry) => entry.id === box.id)?.reach.is, "answers");
  assert.doesNotMatch(text(await tool("box_list", {})), /does not answer/);
  assert.doesNotMatch(text(await tool("box_status", { box: box.name })), /does not answer/);

  clock += 60_000;
  await app.reach.checkNow(box);
  assert.equal(app.reachOf(box).is, "not-answering");
  const confirmedPage = (await harness.behavior.callRpc("boxPage", { box: box.id })) as { box: { reach: { is: string } } };
  assert.equal(confirmedPage.box.reach.is, "not-answering");

  probeFails = false;
  await app.reach.checkNow(box);
  assert.equal(app.reachOf(box).is, "answers");
});

test("manual Check now on a silent ready box confirms not-answering at once in reachOf, panel, boxPage, box_list and box_status (#1783)", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", { kind: "linux" });
  const box = await app.boxes.enrolled(await only(app));

  world.backend!.faults.silent = box.guest!.ref;
  await app.checkNow(THREAD, box.id);

  const after = (await app.boxes.find(box.id))!;
  const reach = app.reachOf(after);
  assert.equal(reach.is, "not-answering");
  assert.equal(reach.is === "not-answering" && reach.confirmed, true);
  const page = (await harness.behavior.callRpc("boxPage", { box: box.id })) as { box: { reach: { is: string } } };
  assert.equal(page.box.reach.is, "not-answering");
  const state = (await harness.behavior.callRpc("state", { threadId: THREAD })) as { boxes: { id: string; reach: { is: string } }[] };
  assert.equal(state.boxes.find((entry) => entry.id === box.id)?.reach.is, "not-answering");
  assert.match(text(await tool("box_list", {})), /does not answer since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);
  assert.match(text(await tool("box_status", { box: box.name })), /Reach: does not answer since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);
});

test("agent box_list and box_status use factual last-error text without troubleshooting imperatives before the first check and after restart (#1783)", async (t) => {
  const { harness, app, tool, world, setupOptions } = await start();
  let host = harness;
  t.after(() => host.lifecycle.dispose());
  await tool("box_acquire", { kind: "linux" });
  const box = await app.boxes.enrolled(await only(app));
  await tool("box_stop", { box: box.name });

  world.backend!.faults.silent = box.guest!.ref;
  world.backend!.startFailsAfterPower = new AudienceError(
    "The VM started, but SSH did not answer within 2 minutes. Check that the server's route to it works. Proxmox console holds the boot log.",
    "The VM started, but SSH did not answer within 2 minutes.",
  );
  assert.equal(isError(await tool("box_start", { box: box.name })), true);

  for (const out of [text(await tool("box_list", {})), text(await tool("box_status", { box: box.name }))]) {
    assert.match(out, /The VM started, but SSH did not answer within 2 minutes/);
    assert.doesNotMatch(out, /Check that|journalctl|Proxmox console/i);
  }
  const humanStatus = await host.behavior.runCli(["status", box.name, "--thread", THREAD]);
  assert.match(humanStatus.stdout ?? "", /Check that the server's route to it works/);

  const next = await host.lifecycle.reload(async (bb) => {
    await setup(bb, setupOptions);
  });
  host = next.harness;
  world.current = next.harness as never;
  const reloadedTool = (name: string, params: Record<string, unknown>) => host.behavior.callAgentTool(name, params, { threadId: THREAD, projectId: PROJECT });
  for (const out of [text(await reloadedTool("box_list", {})), text(await reloadedTool("box_status", { box: box.name }))]) {
    assert.match(out, /The VM started, but SSH did not answer within 2 minutes/);
    assert.doesNotMatch(out, /Check that|journalctl|Proxmox console/i);
  }
});

test("a failed start with provider power unreadable reports start failed and power unknown in tools, CLI and refusals, and settles on box_status once the provider answers (#1783)", async (t) => {
  const { harness, app, tool, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  await tool("box_acquire", { kind: "linux" });
  const box = await app.boxes.enrolled(await only(app));
  await tool("box_stop", { box: box.name });

  world.backend!.startFault = new AudienceError("Proxmox API timed out. Check that the server is up.", "Proxmox API timed out.");
  world.backend!.powerFault = new Error("Proxmox API timed out.");
  assert.equal(isError(await tool("box_start", { box: box.name })), true);

  const listTool = text(await tool("box_list", {}));
  assert.match(listTool, /start failed, power unknown; since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC, last error: .*Proxmox API timed out/);
  assert.match(listTool, /BB Box does not know whether its guest runs/);
  assert.doesNotMatch(listTool, /running, does not answer|Check that/i);

  const statusTool = text(await tool("box_status", { box: box.name }));
  assert.match(statusTool, /State: start failed, power unknown/);
  assert.match(statusTool, /Start failed: at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\. Last error: .*Proxmox API timed out\. BB Box does not know whether its guest runs\./);
  assert.doesNotMatch(statusTool, /is still starting|Check that/i);

  const runRefused = await tool("box_run", { box: box.name, command: "true" });
  assert.equal(isError(runRefused), true);
  assert.match(text(runRefused), /start failed at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC and BB Box does not know whether its guest runs/);
  assert.doesNotMatch(text(runRefused), /is still starting/);

  const cliJson = await harness.behavior.runCli(["list", "--thread", THREAD, "--json"]);
  assert.equal(cliJson.exitCode, 0);
  const parsed = JSON.parse(cliJson.stdout ?? "[]") as { state: string; startFailed?: { since: number; error: string } }[];
  assert.equal(parsed[0]?.state, "starting");
  assert.ok(parsed[0]?.startFailed);

  world.backend!.powerFault = null;
  const settled = text(await tool("box_status", { box: box.name }));
  assert.match(settled, /State: stopped/);
  assert.doesNotMatch(settled, /power unknown/);
});

test("box_status omits box_run/box_copy hints on a confirmed silent ready box, and backend-silent preserves box silence while stating the backend does not answer (#1783)", async (t) => {
  const { harness, app, tool, world, setupOptions } = await start();
  let host = harness;
  t.after(() => host.lifecycle.dispose());
  await tool("box_acquire", { kind: "linux" });
  const box = await app.boxes.enrolled(await only(app));

  world.backend!.faults.silent = box.guest!.ref;
  await app.checkNow(THREAD, box.id);

  const statusSilent = text(await tool("box_status", { box: box.name }));
  assert.match(statusSilent, /Reach: does not answer since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\. Last answered \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\./);
  assert.doesNotMatch(statusSilent, /Next:.*box_run runs commands/);
  assert.doesNotMatch(statusSilent, /Next:.*box_copy moves files/);
  assert.match(statusSilent, /Next:.*box_stop with box/);

  const reloaded = await host.lifecycle.reload(async (bb) => {
    await setup(bb, setupOptions);
  });
  host = reloaded.harness;
  world.current = reloaded.harness as never;
  const reloadedTool = (name: string, params: Record<string, unknown>) => host.behavior.callAgentTool(name, params, { threadId: THREAD, projectId: PROJECT });
  const afterReloadList = text(await reloadedTool("box_list", {}));
  assert.match(afterReloadList, /does not answer since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC, last answered \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);

  world.backend!.faults.held = new Error("API connection timed out.");
  const reloadedStatusBefore = text(await reloadedTool("box_status", { box: box.name }));
  assert.match(reloadedStatusBefore, /Reach: does not answer since/);

  const { harness: h2, app: app2, tool: tool2, world: world2 } = await start();
  t.after(() => h2.lifecycle.dispose());
  await tool2("box_acquire", { kind: "linux" });
  const box2 = await app2.boxes.enrolled(await only(app2));
  world2.backend!.faults.silent = box2.guest!.ref;
  await app2.checkNow(THREAD, box2.id);

  world2.backend!.faults.held = new Error("Proxmox API timed out.");
  await app2.boxes.sweep();
  assert.ok(app2.boxes.backendSilence(box2.backend));

  const listWhileBackendDown = text(await tool2("box_list", {}));
  assert.match(listWhileBackendDown, /does not answer since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);
  assert.match(listWhileBackendDown, /Fake host does not answer since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC, last error: .*Proxmox API timed out/);

  const statusWhileBackendDown = text(await tool2("box_status", { box: box2.name }));
  assert.match(statusWhileBackendDown, /Reach: does not answer since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);
  assert.match(statusWhileBackendDown, /Backend: Fake host does not answer since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\. Last error: .*Proxmox API timed out/);
  assert.doesNotMatch(statusWhileBackendDown, /Next:.*box_run runs commands/);

  world2.backend!.faults.held = undefined;
  await tool2("box_acquire", { kind: "linux" });
  const all2 = await app2.boxes.list(THREAD);
  const box3 = all2.find((entry) => entry.id !== box2.id)!;
  world2.backend!.powerFault = new Error("Proxmox API timed out.");
  const statusFailedBackend = await tool2("box_status", { box: box3.name });
  assert.equal(isError(statusFailedBackend), true);
  assert.doesNotMatch(text(statusFailedBackend), /Next: box_status gives the box's state\./);
});

test("on a keepsSession backend, startFailed with unreadable power sets stopTurnsOff and carries the stop-turns-off warning in start error, box_list, box_status and refusals (#1783)", async (t) => {
  const { harness, app, tool, world } = await start(undefined, { keepsSession: () => true });
  t.after(() => harness.lifecycle.dispose());
  const backend = world.backend!;
  const origStop = backend.stop!.bind(backend);
  (backend as unknown as { -readonly [K in keyof Backend]: Backend[K] }).powerOff = async (guest) => origStop(guest);

  await tool("box_acquire", { kind: "linux" });
  const box = await app.boxes.enrolled(await only(app));
  await tool("box_stop", { box: box.name });

  backend.startFault = new AudienceError("Proxmox API timed out.", "Proxmox API timed out.");
  backend.powerFault = new Error("Proxmox API timed out.");
  const startFailed = await tool("box_start", { box: box.name });
  assert.equal(isError(startFailed), true);
  assert.match(text(startFailed), /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop; its disk stays and its next start boots it\./);

  const unknown = (await app.boxes.find(box.id))!;
  assert.equal(app.boxes.stopTurnsOff(unknown), true);
  assert.equal(app.view(unknown).stopTurnsOff, true);
  assert.match(text(await tool("box_list", {})), /stopping turns it off and loses its memory unless it answers at the stop/);
  assert.match(text(await tool("box_status", { box: box.name })), /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop; its disk stays and its next start boots it\./);
  assert.match(text(await tool("box_status", { box: box.name })), /Next:.*turns it off and loses what is in its memory unless it answers at the stop/);
  assert.match(text(await tool("box_run", { box: box.name, command: "true" })), /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop/);
  assert.match(text(await tool("box_snapshot", { box: box.name })), /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop/);
  assert.match(text(await tool("box_enrol", { box: box.name })), /Stopping it turns it off and what is in its memory is lost, unless it answers at the stop/);
});

test("with nothing set box_acquire and box_status name no variable, and names left out are named there, in bb box status and on the box page", async (t) => {
  const daemon = await fakeDaemon([{ GH_TOKEN: "tok", API_KEY: "a", STRIPE_KEY: "s", PROJ_SECRET: "p" }]);
  t.after(daemon.stop);
  const { harness, app, world, tool } = await start(undefined, { daemonParent: daemon.parent });
  t.after(() => harness.lifecycle.dispose());
  world.machineVariables = ["API_KEY", "STRIPE_KEY"];
  world.projectVariables = ["PROJ_SECRET"];
  const notPassed = /BB has these variables that this box's commands do not get/;

  const acquired = text(await tool("box_acquire", { kind: "linux" }));
  assert.doesNotMatch(acquired, notPassed);
  const box = await only(app);
  assert.doesNotMatch(text(await tool("box_status", { box: box.name })), notPassed);
  assert.equal(harness.inspection.logEntries.some((entry) => /variables that boxes' commands do not get/.test(entry.message)), false);

  const set = await harness.behavior.runCli(["variables", "set", "--every-box", "--all", "--except", "API_KEY,STRIPE_KEY", "--json"]);
  assert.equal(set.exitCode, 0, set.stderr);
  assert.deepEqual(JSON.parse(set.stdout ?? "{}").notPassed, ["API_KEY", "STRIPE_KEY"]);

  const named = /BB has these variables that this box's commands do not get: API_KEY, STRIPE_KEY\./;
  assert.match(text(await tool("box_status", { box: box.name })), named);
  const statusCli = await harness.behavior.runCli(["status", box.name, "--thread", THREAD]);
  assert.match(statusCli.stdout ?? "", named);
  const statusJson = await harness.behavior.runCli(["status", box.name, "--thread", THREAD, "--json"]);
  assert.deepEqual(JSON.parse(statusJson.stdout ?? "{}").unpassedVariables, ["API_KEY", "STRIPE_KEY"]);
  const page = (await harness.behavior.callRpc("boxPage", { box: box.id })) as { unpassedVariables?: string[] };
  assert.deepEqual(page.unpassedVariables, ["API_KEY", "STRIPE_KEY"]);
});

test("bb box variables set takes exactly one place and one choice, stores what it is given and names what does not pass", async (t) => {
  const { harness, app, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.machineVariables = ["API_KEY", "STRIPE_KEY"];
  world.projectVariables = ["PROJ_SECRET"];
  const git = "GH_TOKEN, GIT_AUTHOR_EMAIL, GIT_AUTHOR_NAME, GIT_COMMITTER_EMAIL, GIT_COMMITTER_NAME";
  const notPassed = (names: string) => new RegExp(`BB has these variables that do not pass: ${names}\\.`);
  const cli = (...args: string[]) => harness.behavior.runCli(["variables", ...args]);
  const stored = () => app.configuration.document.variables;

  for (const refused of [
    ["set", "--all"],
    ["set", "--every-box", "--project", "Project one", "--all"],
    ["set", "--every-box"],
    ["set", "--every-box", "--all", "--none"],
    ["set", "--every-box", "--only", "A", "--except", "B"],
    ["set", "--every-box", "--except", "B"],
    ["set", "--every-box", "--follow"],
    ["set", "--project", "SecretNoSuchProject", "--all"],
    ["set", "--every-box", "--only", "BAD=SecretValue"],
  ]) {
    const result = await cli(...refused);
    assert.notEqual(result.exitCode, 0, refused.join(" "));
    assert.doesNotMatch(result.stderr ?? "", /SecretNoSuchProject|SecretValue/);
    assert.equal(stored(), undefined, refused.join(" "));
  }

  const only = await cli("set", "--project", "Project one", "--only", "PROJ_SECRET,MISSING_VAR");
  assert.equal(only.exitCode, 0, only.stderr);
  assert.deepEqual(stored(), { projects: { [PROJECT]: { pass: "only", names: ["MISSING_VAR", "PROJ_SECRET"] } } });
  assert.match(only.stdout ?? "", notPassed(`API_KEY, ${git}, STRIPE_KEY`));

  const listed = await cli("list", "--json");
  assert.equal(listed.exitCode, 0, listed.stderr);
  const parsed = JSON.parse(listed.stdout ?? "{}");
  assert.equal(parsed.problem, null);
  assert.deepEqual(parsed.everyBox.choice, { pass: "all" });
  assert.deepEqual(parsed.everyBox.doesNotPass, []);
  assert.equal(parsed.projects[0].follows, false);
  assert.deepEqual(parsed.projects[0].passes, ["PROJ_SECRET"]);
  assert.deepEqual(parsed.projects[0].doesNotPass, ["API_KEY", ...git.split(", "), "STRIPE_KEY"]);
  assert.deepEqual(parsed.projects[0].missing, ["MISSING_VAR"]);

  const none = await cli("set", "--every-box", "--none", "--check");
  assert.equal(none.exitCode, 0, none.stderr);
  assert.match(none.stdout ?? "", notPassed(`API_KEY, ${git}, PROJ_SECRET, STRIPE_KEY`));
  assert.equal(stored()?.everyBox, undefined, "a check saves nothing");

  const all = await cli("set", "--project", PROJECT, "--all");
  assert.equal(all.exitCode, 0, all.stderr);
  assert.deepEqual(stored(), { projects: { [PROJECT]: { pass: "all" } } });
  assert.match(all.stdout ?? "", /Every variable BB has passes\./);

  const followed = await cli("set", "--project", "Project one", "--follow");
  assert.equal(followed.exitCode, 0, followed.stderr);
  assert.equal(stored(), undefined);
  assert.match((await cli("list")).stdout ?? "", /Project one \([^)]+\): same as every box \(every variable\)/);

  world.namesError = new Error("BB is restarting.");
  const unanswered = await cli("set", "--every-box", "--only", "");
  assert.equal(unanswered.exitCode, 0, unanswered.stderr);
  assert.match(unanswered.stdout ?? "", /BB did not answer, so the variables that do not pass are not listed\./);
  assert.deepEqual(stored(), { everyBox: { pass: "only", names: [] } });
});

test("bb box variables list and the state say a stored setting that cannot be read gives boxes none of BB's variables", async (t) => {
  const { harness, app, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.machineVariables = ["API_KEY"];
  (app.configuration.document as { variables?: unknown }).variables = "SecretValue";

  const listed = await harness.behavior.runCli(["variables", "list"]);
  assert.equal(listed.exitCode, 0, listed.stderr);
  assert.match(listed.stdout ?? "", /BB Box cannot read the Variables setting, so boxes get none of BB's variables\./);
  assert.match(listed.stdout ?? "", /Every box: cannot be read/);
  assert.doesNotMatch(listed.stdout ?? "", /SecretValue/);
  const set = await harness.behavior.runCli(["variables", "set", "--every-box", "--all"]);
  assert.notEqual(set.exitCode, 0, "a save cannot drop what it cannot read");
  assert.equal((app.configuration.document as { variables?: unknown }).variables, "SecretValue");

  for (const stored of [{ projects: [1] }, "SecretValue"]) {
    for (const choice of [["--all"], ["--none"], ["--only", "A"], ["--follow"]]) {
      (app.configuration.document as { variables?: unknown }).variables = stored;
      const refused = await harness.behavior.runCli(["variables", "set", "--project", "Project one", ...choice]);
      assert.notEqual(refused.exitCode, 0, choice.join(" "));
      assert.match(refused.stderr ?? "", /Put it right with bb box config show and bb box config apply\./);
    }
  }

  const unread = { everyBox: { pass: "all", except: null } };
  (app.configuration.document as { variables?: unknown }).variables = unread;
  const other = await harness.behavior.runCli(["variables", "set", "--project", "Project one", "--none"]);
  assert.notEqual(other.exitCode, 0, "a save for a project cannot drop the choice for every box");
  assert.deepEqual((app.configuration.document as { variables?: unknown }).variables, unread);
});

test("a box a person adds is refused, and not recorded with no project, while BB cannot say which project the thread is in", async (t) => {
  const { harness, app, world } = await start();
  t.after(() => harness.lifecycle.dispose());
  world.threadErrors.set(THREAD, new Error("BB did not answer"));
  const answer = await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux" }).then((said) => JSON.stringify(said), String);
  assert.match(answer, new RegExp(`BB could not say which project thread ${THREAD} is in, so nothing was changed\\.`));
  assert.deepEqual(await app.boxes.list(THREAD), []);

  world.threadErrors.delete(THREAD);
  await harness.behavior.callRpc("acquire", { threadId: THREAD, kind: "linux" });
  assert.equal((await app.boxes.list(THREAD))[0]?.projectId, PROJECT);
});

test("Build and create changes nothing while BB cannot say which project the thread is in, and gives the box that project once it can", async (t) => {
  const KIND = "linux-desktop-cpu";
  const root = tempDir("desktop-on-demand");
  const { harness, app, world } = await start({ "fake-enabled": false }, {
    drivers: [{ ...dockerDriver, create: (_config, context) => new FakeBackend({ root, id: context.id, storage: context.storage, installId: context.installId, warm: context.warm, kinds: [{ ...FAKE_KINDS[0]!, id: KIND }] }) }],
  });
  t.after(() => harness.lifecycle.dispose());
  const before = app.configuration.exported();
  const applied = await app.configuration.apply({
    ...before,
    variables: { everyBox: { pass: "all" }, projects: { [PROJECT]: { pass: "none" } } },
    backends: [{ id: "docker", type: "docker", enabled: true, fields: { host: "bb:host-1", [DOCKER_KEYS.desktopImage]: "" } }],
  }, before.revision);
  assert.ok(applied.ok, JSON.stringify(applied));
  app.dockerImages.ensure = async () => ({ state: "built", targets: [], detail: null, startedAt: 0, endedAt: 0 });
  const desktopImage = () => app.configuration.document.backends[0]!.fields[DOCKER_KEYS.desktopImage];
  const build = (threadId: string) => harness.behavior.callRpc("setup.desktop", { threadId, hostId: "host-1" }).then((said) => JSON.stringify(said), String);

  world.threadErrors.set(THREAD, new Error("BB did not answer"));
  assert.match(await build(THREAD), new RegExp(`BB could not say which project thread ${THREAD} is in, so nothing was changed\\.`));
  assert.equal(desktopImage(), "");
  assert.deepEqual(await app.boxes.list(THREAD), []);

  world.threadErrors.delete(THREAD);
  await build(THREAD);
  assert.equal(desktopImage(), undefined);
  await until("the desktop box", async () => (await app.boxes.list(THREAD)).length === 1);
  assert.equal((await app.boxes.list(THREAD))[0]!.projectId, PROJECT);

  const turnedOff = app.configuration.exported();
  await app.configuration.apply({ ...turnedOff, backends: [{ id: "docker", type: "docker", enabled: true, fields: { host: "bb:host-1", [DOCKER_KEYS.desktopImage]: "" } }] }, turnedOff.revision);
  await build("operator");
  await until("the operator's desktop box", async () => (await app.boxes.list("operator")).length === 1);
  assert.equal((await app.boxes.list("operator"))[0]!.projectId, null);
});
