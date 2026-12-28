import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginAgentToolResult } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { OPERATOR, SPARES } from "../src/core/boxes.ts";
import type { VariablesConfig } from "../src/core/document.ts";
import { HOLDER_MARK, HOLDER_MARK_VALUE } from "../src/core/holder-mark.ts";
import { command } from "../src/core/in-box.ts";
import { INSTALL_ID_KEY, newInstallId } from "../src/core/install.ts";
import { setup } from "../src/plugin/setup.ts";
import { fakeDriver, type FakeBackend } from "./fake-backend.ts";
import { FakeSnapshots } from "./fake-snapshots.ts";
import { fakeDaemon, tempDir } from "./helpers.ts";

const THREAD = "thr_upkeep";
const PROJECT = "prj_upkeep";

type GitStatus = "logged in" | "not logged in" | "disabled" | "overridden";

function variableItems(names: readonly string[]) {
  return names.map((name) => ({ name, note: null, secret: true as const, value: null }));
}

function replyText(result: PluginAgentToolResult): string {
  return typeof result === "string" ? result : result.content.map((part) => ("text" in part ? part.text : "")).join("");
}

async function waitUntil<T>(what: string, check: () => Promise<T | null | undefined | false>, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function startHarness(
  daemonParent: string,
  options: {
    readonly projectId?: string | null;
    readonly variablesWaitMs?: number;
    readonly onAccessCall?: (input: { readonly names: readonly string[]; readonly allOf?: readonly (readonly string[])[] }, hostId: string) => Promise<{ started?: boolean; pid?: number | null; missing?: readonly string[] } | void> | { started?: boolean; pid?: number | null; missing?: readonly string[] } | void;
    readonly onSystemRead?: (count: number) => void;
    readonly withSnapshots?: boolean;
    readonly variables?: VariablesConfig;
    readonly extraProjects?: readonly { readonly id: string; readonly name: string; readonly ownVariables?: readonly string[] }[];
    readonly spares?: number;
  } = {},
) {
  const root = tempDir("upkeep");
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const projectId = options.projectId === undefined ? PROJECT : options.projectId;
  const threads = new Map([
    [
      THREAD,
      {
        ...makeThreadResponse({
          id: THREAD,
          ...(projectId !== null ? { projectId } : {}),
          environmentId: "env_upkeep",
          providerId: "claude-code",
        }),
        projectId,
      },
    ],
  ]);
  const hosts = new Map<string, ReturnType<typeof makeHostResponse>>();
  const state = {
    threadsOnHost: new Map<string, readonly { id: string; title: string | null; status: string; hasPendingInteraction: boolean; archivedAt: number | null; deletedAt: number | null }[]>(),
    now: Date.now(),
    systemGit: "not logged in" as GitStatus,
    projectGit: null as GitStatus | null,
    machineVariables: [] as string[],
    projectVariables: [] as string[],
    extraProjectVariables: new Map((options.extraProjects ?? []).map((each) => [each.id, [...(each.ownVariables ?? [])]])),
    systemError: null as Error | null,
    projectError: null as Error | null,
    envCalls: [] as string[],
    hostCalls: [] as { method: string; hostId: string; input: unknown }[],
    commandRuns: [] as string[],
    backend: null as FakeBackend | null,
    threads,
  };

  const { bb, harness } = createFakePluginHost({
    pluginId: "bb-box",
    settings: { "fake-enabled": true },
    experimental_callHostRpc: async ({ method, hostId, input }) => {
      state.hostCalls.push({ method, hostId, input });
      if (method === "access" && options.onAccessCall) {
        const answer = await options.onAccessCall(input as { readonly names: readonly string[]; readonly allOf?: readonly (readonly string[])[] }, hostId);
        if (answer) return { started: answer.started ?? false, pid: answer.pid ?? null, missing: answer.missing ?? [] };
      }
      return { started: false, pid: null, missing: [] };
    },
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const found = threads.get(threadId);
          if (!found) throw Object.assign(new Error("HTTP 404: Thread not found"), { status: 404, code: "thread_not_found" });
          return found;
        },
        list: async ({ hostId }: { hostId?: string }) => (hostId ? (state.threadsOnHost.get(hostId) ?? []) : []) as never,
      },
      environments: {
        get: async () => ({ id: "env_upkeep", hostId: "host-workspace", path: workspace }) as never,
      },
      system: {
        config: async () => ({ generalSettings: {}, serverAccess: { defaultProviderId: "bb-connect", providers: [] } }) as never,
        machineEnvironment: async () => {
          state.envCalls.push("system");
          if (state.systemError) throw state.systemError;
          const answer = { builtInGit: { status: state.systemGit, statusMessage: "" }, variables: variableItems(state.machineVariables) };
          options.onSystemRead?.(state.envCalls.filter((call) => call === "system").length);
          return answer;
        },
      },
      projects: {
        list: async () =>
          [
            { id: PROJECT, name: "Upkeep project", kind: "standard", sources: [] },
            ...(options.extraProjects ?? []).map((each) => ({ id: each.id, name: each.name, kind: "standard", sources: [] })),
          ] as never,
        machineEnvironment: async ({ projectId: id }: { projectId: string }) => {
          state.envCalls.push(id);
          if (state.projectError) throw state.projectError;
          const own = id === PROJECT ? state.projectVariables : (state.extraProjectVariables.get(id) ?? []);
          return {
            builtInGit: { status: state.projectGit ?? state.systemGit, statusMessage: "" },
            inheritedVariables: variableItems(state.machineVariables),
            variables: variableItems(own),
          };
        },
      },
      hosts: {
        experimental_create: async ({ key, inputs }: { key: string; inputs: { boxId: string } }) => {
          const id = `host-${key}`;
          const host = makeHostResponse({ id, status: "disconnected", machineProviderId: "bb-box" });
          hosts.set(id, { ...host, lifecycle: { ...host.lifecycle, phase: "creating" } });
          void (async () => {
            const provider = harness.inspection.registrations.machineProviders.get("bb-box")!;
            const result = await provider.create({
              inputs,
              key,
              attempt: 1,
              checkpoint: async () => {},
              report: { step: () => {}, log: () => {} },
              signal: new AbortController().signal,
            } as never);
            const current = hosts.get(id);
            if (!current) return;
            hosts.set(
              id,
              result.status === "created"
                ? { ...current, name: result.name, status: "connected", lifecycle: { ...current.lifecycle, phase: "active" } }
                : { ...current, lifecycle: { ...current.lifecycle, phase: "destroyed", message: result.message } },
            );
          })();
          return hosts.get(id)!;
        },
        get: async ({ hostId }: { hostId: string }) => {
          const found = hosts.get(hostId);
          if (!found) throw Object.assign(new Error("host not found"), { status: 404, code: "not_found" });
          return found;
        },
        list: async () => [...hosts.values()],
        delete: async ({ hostId }: { hostId: string }) => {
          hosts.delete(hostId);
          return {} as never;
        },
        update: async ({ hostId, name }: { hostId: string; name?: string }) => {
          const found = hosts.get(hostId);
          if (found && name) hosts.set(hostId, { ...found, name });
          return hosts.get(hostId)!;
        },
      },
      terminals: {
        list: async () => ({ sessions: [] }),
        close: async () => ({}),
      },
    } as never,
    machineBootstrap: {
      async bootstrap({ key, executor, signal }) {
        await executor.exec({ command: ["sh", "-c", "true"], timeoutMs: 10_000, signal, stdin: "", onOutput: () => {} });
        const hostId = `host-${key}`;
        const host = hosts.get(hostId);
        if (host?.lifecycle.phase === "active") hosts.set(hostId, { ...host, status: "connected" });
        return { hostId };
      },
    },
  });

  await bb.storage.kv.set(INSTALL_ID_KEY, newInstallId());
  const app = await setup(bb, {
    drivers: [fakeDriver(root, state)],
    daemonParent,
    variablesWaitMs: options.variablesWaitMs ?? 1_500,
    now: () => state.now,
  });
  if (options.variables !== undefined || options.spares !== undefined) {
    const doc = app.configuration.exported();
    const applied = await app.configuration.apply(
      {
        ...doc,
        ...(options.spares !== undefined ? { kinds: { ...doc.kinds, linux: { ...doc.kinds.linux, spares: options.spares } } } : {}),
        ...(options.variables !== undefined ? { variables: options.variables } : {}),
      },
      doc.revision,
    );
    assert.equal(applied.ok, true);
  }

  const backend = state.backend!;
  if (options.withSnapshots) new FakeSnapshots().attach(backend, () => state.now);
  const originalTransports = backend.transports.bind(backend);
  backend.transports = async (guest, kind) => {
    const transports = await originalTransports(guest, kind);
    const command = transports.command;
    if (!command) return transports;
    const origRun = command.run.bind(command);
    command.run = async (script, runOptions) => {
      state.commandRuns.push(script);
      return origRun(script, runOptions);
    };
    return transports;
  };

  const envFilePath = (guestRef: string) => join(root, "fake", guestRef, ".config", "bb-box", "env");

  const sourceInShell = (guestRef: string, expr: string) => {
    const file = envFilePath(guestRef);
    const run = spawnSync("sh", ["-c", `. '${file}'; ${expr}`], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };

  const acquire = async () => {
    if (projectId === null) {
      const created = await app.boxes.acquire({ threadId: THREAD, projectId: null, kind: "linux" });
      await app.boxes.settled(created);
      const enrolled = await waitUntil("enrolled box", async () => {
        const current = await app.boxes.find(created.id);
        return current?.enrol.state === "enrolled" ? current : null;
      });
      assert.ok(enrolled.guest);
      return enrolled;
    }
    const reply = await harness.behavior.callAgentTool("box_acquire", { kind: "linux" }, { threadId: THREAD, projectId });
    const content = replyText(reply);
    assert.match(content, /BB machine: enrolled/, content);
    const [box] = await app.boxes.list(THREAD);
    assert.ok(box?.guest);
    return box;
  };

  const runInBox = async (boxName: string, command: string) => {
    const { result } = await app.boxes.run(THREAD, boxName, command);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };

  return { harness, app, state, acquire, runInBox, sourceInShell, envFilePath };
}

test("removing GH_TOKEN after a change clears it for both box_run and sourcing the env file after sweep, even while a worker still holds the first value, and giving it again brings it back", async (t) => {
  const daemon = await fakeDaemon([{ GH_TOKEN: "first", MACHINE_VAR: "m-one" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, sourceInShell, envFilePath } = await startHarness(daemon.parent);
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "overridden";
  state.machineVariables = ["GH_TOKEN", "MACHINE_VAR"];

  const box = await acquire();
  await app.boxes.sweep();
  assert.equal(await runInBox(box.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "first|m-one");
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "first|m-one");

  const secondStarted = daemon.start({ GH_TOKEN: "second", MACHINE_VAR: "m-one" });
  await waitUntil("second worker", async () => secondStarted());
  assert.equal(await runInBox(box.name, 'printf "%s" "${GH_TOKEN:-not set}"'), "second");

  state.systemGit = "not logged in";
  state.machineVariables = ["MACHINE_VAR"];

  state.commandRuns.length = 0;
  state.hostCalls.length = 0;
  await app.boxes.sweep();
  assert.equal(state.commandRuns.length, 1, "sweep rewrites env file once on removal");
  assert.doesNotMatch(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GH_TOKEN/);

  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "not set|m-one");
  assert.equal(await runInBox(box.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "not set|m-one");

  state.systemGit = "logged in";
  state.machineVariables = ["MACHINE_VAR"];
  const thirdStarted = daemon.start({ GH_TOKEN: "third", MACHINE_VAR: "m-one" });
  await waitUntil("third worker", async () => thirdStarted());

  state.commandRuns.length = 0;
  await app.boxes.sweep();
  assert.equal(state.commandRuns.length, 1, "sweep rewrites env file once when GH_TOKEN returns");
  assert.match(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GH_TOKEN/);
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "third|m-one");
  assert.equal(await runInBox(box.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "third|m-one");
});

test("removing GIT_AUTHOR_NAME after a change clears it for both box_run and sourcing the env file after sweep while a worker still holds the first value", async (t) => {
  const daemon = await fakeDaemon([{ GIT_AUTHOR_NAME: "first", MACHINE_VAR: "m-one" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, sourceInShell, envFilePath } = await startHarness(daemon.parent);
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "not logged in";
  state.machineVariables = ["GIT_AUTHOR_NAME", "MACHINE_VAR"];

  const box = await acquire();
  await app.boxes.sweep();
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s" "${GIT_AUTHOR_NAME:-not set}"'), "first");

  const secondStarted = daemon.start({ GIT_AUTHOR_NAME: "second", MACHINE_VAR: "m-one" });
  await waitUntil("second git worker", async () => secondStarted());
  assert.equal(await runInBox(box.name, 'printf "%s" "${GIT_AUTHOR_NAME:-not set}"'), "second");

  state.machineVariables = ["MACHINE_VAR"];

  state.commandRuns.length = 0;
  await app.boxes.sweep();
  assert.equal(state.commandRuns.length, 1);
  assert.doesNotMatch(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GIT_AUTHOR_NAME/);

  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GIT_AUTHOR_NAME:-not set}" "${MACHINE_VAR:-not set}"'), "not set|m-one");
  assert.equal(await runInBox(box.name, 'printf "%s|%s" "${GIT_AUTHOR_NAME:-not set}" "${MACHINE_VAR:-not set}"'), "not set|m-one");
});

test("changing GH_TOKEN and GIT_AUTHOR_NAME values reaches a shell that only sources the env file after sweep with no box_run and no env-file rewrite", async (t) => {
  const daemon = await fakeDaemon([{ GH_TOKEN: "first", GIT_AUTHOR_NAME: "first" }]);
  t.after(daemon.stop);
  let liveValues: Record<string, string> = { GH_TOKEN: "first", GIT_AUTHOR_NAME: "first" };
  let heldFingerprint = JSON.stringify(liveValues);
  const { harness, app, state, acquire, sourceInShell } = await startHarness(daemon.parent, {
    onAccessCall: async () => {
      const next = JSON.stringify(liveValues);
      if (next === heldFingerprint) return;
      heldFingerprint = next;
      const started = daemon.start({ ...liveValues });
      await waitUntil("refreshed holder", async () => started());
    },
  });
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "overridden";
  state.machineVariables = ["GH_TOKEN", "GIT_AUTHOR_NAME"];

  const box = await acquire();
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "first|first");

  liveValues = { GH_TOKEN: "second", GIT_AUTHOR_NAME: "second" };
  state.hostCalls.length = 0;
  await app.boxes.sweep();
  assert.equal(state.hostCalls.length, 1, "first sweep refreshes the access holder even while stamping the env file");
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "second|second");

  liveValues = { GH_TOKEN: "third", GIT_AUTHOR_NAME: "third" };
  state.commandRuns.length = 0;
  state.hostCalls.length = 0;
  await app.boxes.sweep();
  assert.equal(state.commandRuns.length, 0, "value change with unchanged names does not rewrite env file");
  assert.equal(state.hostCalls.length, 1, "subsequent sweep refreshes the access holder once");
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "third|third");
});

test("when one name is removed while another changes, sweep rewrites the env file and renews the holder so the changed name comes out new even while a worker still holds first for both", async (t) => {
  const daemon = await fakeDaemon([{ GH_TOKEN: "first", GIT_AUTHOR_NAME: "first", MACHINE_VAR: "first" }]);
  t.after(daemon.stop);
  let liveValues: Record<string, string> = { GH_TOKEN: "first", GIT_AUTHOR_NAME: "first", MACHINE_VAR: "first" };
  let heldFingerprint = "";
  const { harness, app, state, acquire, runInBox, sourceInShell, envFilePath } = await startHarness(daemon.parent, {
    onAccessCall: async ({ names }) => {
      const picked = Object.fromEntries(
        [...names]
          .sort()
          .filter((name) => name in liveValues)
          .map((name) => [name, liveValues[name]!]),
      );
      const next = JSON.stringify(picked);
      if (next === heldFingerprint) return;
      heldFingerprint = next;
      const started = daemon.start(picked);
      await waitUntil("renewed holder", async () => started());
    },
  });
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "overridden";
  state.machineVariables = ["GH_TOKEN", "MACHINE_VAR"];

  const box = await acquire();
  await app.boxes.sweep();
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "first|first");

  liveValues = { GH_TOKEN: "second", GIT_AUTHOR_NAME: "first" };
  state.systemGit = "overridden";
  state.machineVariables = ["GH_TOKEN"];

  state.commandRuns.length = 0;
  state.hostCalls.length = 0;
  await app.boxes.sweep();
  assert.equal(state.commandRuns.length, 1, "sweep rewrites env file when MACHINE_VAR is removed");
  assert.equal(state.hostCalls.length, 1, "sweep renews the holder for the remaining changed GH_TOKEN");
  assert.doesNotMatch(readFileSync(envFilePath(box.guest!.ref), "utf8"), /MACHINE_VAR/);
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "second|not set");
  assert.equal(await runInBox(box.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "second|not set");

  liveValues = { GH_TOKEN: "second", GIT_AUTHOR_NAME: "second" };
  state.machineVariables = ["GH_TOKEN", "GIT_AUTHOR_NAME"];
  await app.boxes.sweep();
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "second|second");

  liveValues = { GIT_AUTHOR_NAME: "third" };
  state.systemGit = "not logged in";
  state.machineVariables = ["GIT_AUTHOR_NAME"];

  state.commandRuns.length = 0;
  state.hostCalls.length = 0;
  await app.boxes.sweep();
  assert.equal(state.commandRuns.length, 1, "sweep rewrites env file when GH_TOKEN is removed");
  assert.equal(state.hostCalls.length, 1, "sweep renews the holder for GIT_AUTHOR_NAME");
  assert.doesNotMatch(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GH_TOKEN/);
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "not set|third");
  assert.equal(await runInBox(box.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "not set|third");
});

test("when BB fails to answer, the env file keeps GH_TOKEN and sweep does not rewrite, call the box, or start holders; unchanged sweeps do not rewrite", async (t) => {
  const daemon = await fakeDaemon([{ GH_TOKEN: "kept-token", MACHINE_VAR: "m-one" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, sourceInShell, envFilePath } = await startHarness(daemon.parent);
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "logged in";
  state.machineVariables = ["MACHINE_VAR"];

  const box = await acquire();
  await app.boxes.sweep();
  const initialEnv = readFileSync(envFilePath(box.guest!.ref), "utf8");
  assert.match(initialEnv, /GH_TOKEN/);

  state.commandRuns.length = 0;
  state.hostCalls.length = 0;
  for (let i = 0; i < 3; i++) {
    state.now += 120_000;
    await app.boxes.sweep();
  }
  assert.equal(state.commandRuns.length, 0, "unchanged sweeps run no command in the box");
  assert.equal(state.hostCalls.length, 3, "each sweep refreshes the holder once for non-empty names");

  state.systemError = new Error("BB temporarily unavailable");
  state.hostCalls.length = 0;
  state.now += 120_000;
  await app.boxes.sweep();
  assert.equal(state.commandRuns.length, 0, "failed BB read triggers no rewrite");
  assert.equal(state.hostCalls.length, 0, "failed BB read starts no holder");
  assert.equal(readFileSync(envFilePath(box.guest!.ref), "utf8"), initialEnv);
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s" "${GH_TOKEN:-not set}"'), "kept-token");
  assert.equal(await runInBox(box.name, 'printf "%s" "${GH_TOKEN:-not set}"'), "kept-token");

  state.systemError = null;
  state.projectError = new Error("project endpoint down");
  state.commandRuns.length = 0;
  state.hostCalls.length = 0;
  state.now += 120_000;
  await app.boxes.sweep();
  assert.equal(state.commandRuns.length, 0, "failed project read triggers no rewrite");
  assert.equal(state.hostCalls.length, 0, "failed project read starts no holder");
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s" "${GH_TOKEN:-not set}"'), "kept-token");

  state.projectError = null;
  state.systemGit = "not logged in";
  state.machineVariables = [];
  await app.boxes.sweep();
  state.commandRuns.length = 0;
  state.hostCalls.length = 0;
  for (let i = 0; i < 2; i++) {
    state.now += 120_000;
    await app.boxes.sweep();
  }
  assert.equal(state.commandRuns.length, 0, "unchanged empty-list sweeps run no command");
  assert.equal(state.hostCalls.length, 0, "unchanged empty-list sweeps call no holder");
});

test("when BB has never answered yet, a box starts with all five built-in names so GH_TOKEN is kept, and sweep updates once BB answers", async (t) => {
  const daemon = await fakeDaemon([{ GH_TOKEN: "cold-token", GIT_AUTHOR_NAME: "author" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, sourceInShell, envFilePath } = await startHarness(daemon.parent, { projectId: null });
  t.after(() => harness.lifecycle.dispose());

  state.systemError = new Error("BB unreachable at start");
  const box = await acquire();
  assert.equal(box.projectId, null);
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "cold-token|author");

  state.commandRuns.length = 0;
  state.hostCalls.length = 0;
  await app.boxes.sweep();
  assert.equal(state.commandRuns.length, 0, "unknown answer does not rewrite on sweep");
  assert.equal(state.hostCalls.length, 0);

  state.systemError = null;
  state.systemGit = "not logged in";
  state.machineVariables = [];
  await app.boxes.sweep();
  assert.equal(state.commandRuns.length, 1, "once BB answers, unstamped box is rewritten");
  assert.doesNotMatch(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GH_TOKEN|GIT_AUTHOR_NAME/);
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "not set|not set");
});

test("project variables and project built-in Git answers take precedence over machine settings", async (t) => {
  const daemon = await fakeDaemon([{ BB_PROJECT_ID: PROJECT, GH_TOKEN: "proj-token", GIT_AUTHOR_NAME: "git-author" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, sourceInShell, envFilePath } = await startHarness(daemon.parent, { variablesWaitMs: 300 });
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "not logged in";
  state.projectGit = "overridden";
  state.machineVariables = [];
  state.projectVariables = ["GH_TOKEN"];

  const box = await acquire();
  await app.boxes.sweep();
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "proj-token|not set");

  state.systemGit = "logged in";
  state.projectGit = "overridden";
  state.projectVariables = ["GH_TOKEN"];
  await app.boxes.sweep();
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "proj-token|git-author");

  state.systemGit = "logged in";
  state.projectGit = "disabled";
  state.projectVariables = [];
  await app.boxes.sweep();
  assert.doesNotMatch(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GH_TOKEN|GIT_AUTHOR_NAME/);
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "not set|not set");

  state.systemGit = "not logged in";
  state.projectGit = "logged in";
  state.projectVariables = [];
  await app.boxes.sweep();
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "proj-token|git-author");
});

test("when the machine overrides GH_TOKEN (alone or with a project override), the four built-in GIT_ identity names stay in the list", async (t) => {
  const daemon = await fakeDaemon([
    {
      GH_TOKEN: "override-token",
      GIT_AUTHOR_NAME: "built-in-author",
      GIT_AUTHOR_EMAIL: "author@example.com",
      GIT_COMMITTER_NAME: "built-in-committer",
      GIT_COMMITTER_EMAIL: "committer@example.com",
    },
  ]);
  t.after(daemon.stop);

  const machineOnly = await startHarness(daemon.parent, { projectId: null });
  t.after(() => machineOnly.harness.lifecycle.dispose());
  machineOnly.state.systemGit = "overridden";
  machineOnly.state.machineVariables = ["GH_TOKEN"];

  const machineBox = await machineOnly.acquire();
  assert.equal(
    machineOnly.sourceInShell(
      machineBox.guest!.ref,
      'printf "%s|%s|%s|%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}" "${GIT_AUTHOR_EMAIL:-not set}" "${GIT_COMMITTER_NAME:-not set}" "${GIT_COMMITTER_EMAIL:-not set}"',
    ),
    "override-token|built-in-author|author@example.com|built-in-committer|committer@example.com",
  );

  const bothOverridden = await startHarness(daemon.parent);
  t.after(() => bothOverridden.harness.lifecycle.dispose());
  bothOverridden.state.systemGit = "overridden";
  bothOverridden.state.projectGit = "overridden";
  bothOverridden.state.machineVariables = ["GH_TOKEN"];
  bothOverridden.state.projectVariables = ["GH_TOKEN"];

  const projectBox = await bothOverridden.acquire();
  assert.equal(
    bothOverridden.sourceInShell(
      projectBox.guest!.ref,
      'printf "%s|%s|%s|%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}" "${GIT_AUTHOR_EMAIL:-not set}" "${GIT_COMMITTER_NAME:-not set}" "${GIT_COMMITTER_EMAIL:-not set}"',
    ),
    "override-token|built-in-author|author@example.com|built-in-committer|committer@example.com",
  );
});

test("enrolment does not wait for GH_TOKEN when project built-in Git is disabled and no variable sets GH_TOKEN", async (t) => {
  const daemon = await fakeDaemon([{ UNLISTED: "only-unlisted" }]);
  t.after(daemon.stop);
  const { harness, state, acquire } = await startHarness(daemon.parent, { variablesWaitMs: 2_000 });
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "logged in";
  state.projectGit = "disabled";
  state.machineVariables = [];
  state.projectVariables = [];

  const started = Date.now();
  await acquire();
  assert.ok(Date.now() - started < 1_500, `enrolment waited unnecessarily: ${Date.now() - started} ms`);
  const messages = harness.inspection.logEntries.map((entry) => entry.message);
  assert.ok(!messages.some((line) => line.includes("had no process with the thread's")), messages.join("\n"));
});

test("a stopped box whose GH_TOKEN was removed while stopped rewrites its env file on start before any command runs", async (t) => {
  const daemon = await fakeDaemon([{ GH_TOKEN: "first", MACHINE_VAR: "m-one" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, sourceInShell, envFilePath } = await startHarness(daemon.parent);
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "overridden";
  state.machineVariables = ["GH_TOKEN", "MACHINE_VAR"];

  const box = await acquire();
  await app.boxes.sweep();
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s" "${GH_TOKEN:-not set}"'), "first");

  await app.boxes.stop(THREAD, box.name);
  state.systemGit = "not logged in";
  state.machineVariables = ["MACHINE_VAR"];
  await app.boxes.sweep();
  assert.match(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GH_TOKEN/, "stopped box was not rewritten while stopped");

  const started = await app.boxes.start(THREAD, box.name);
  assert.doesNotMatch(readFileSync(envFilePath(started.guest!.ref), "utf8"), /GH_TOKEN/, "start rewrote env file before returning");
  assert.equal(sourceInShell(started.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "not set|m-one");
  assert.equal(await runInBox(started.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "not set|m-one");
});

test("reconnecting a box rewrites its env file with fresh names before commands run", async (t) => {
  const daemon = await fakeDaemon([{ GH_TOKEN: "first", MACHINE_VAR: "m-one" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, sourceInShell, envFilePath } = await startHarness(daemon.parent);
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "overridden";
  state.machineVariables = ["GH_TOKEN", "MACHINE_VAR"];

  const box = await acquire();
  await app.boxes.sweep();
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s" "${GH_TOKEN:-not set}"'), "first");

  state.systemGit = "not logged in";
  state.machineVariables = [];

  await app.enrolment.reconnect(box);
  assert.doesNotMatch(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GH_TOKEN/, "reconnect rewrote env file even when list became empty");
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s" "${GH_TOKEN:-not set}"'), "not set");
  assert.equal(await runInBox(box.name, 'printf "%s" "${GH_TOKEN:-not set}"'), "not set");
});

test("an unreachable box rewrites its env file when reach recovers and on its first box_run if it answers first", async (t) => {
  const daemon = await fakeDaemon([{ GH_TOKEN: "first", MACHINE_VAR: "m-one" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, sourceInShell, envFilePath } = await startHarness(daemon.parent);
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "overridden";
  state.machineVariables = ["GH_TOKEN", "MACHINE_VAR"];

  const box = await acquire();
  await app.boxes.sweep();

  app.reach.failed(box, "network unreachable");
  state.systemGit = "not logged in";
  state.machineVariables = ["MACHINE_VAR"];
  await app.boxes.sweep();
  assert.match(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GH_TOKEN/, "sweep skipped unreachable box");

  await app.reach.checkNow(box);
  assert.equal(app.reach.notAnswering(box.id), false);
  assert.doesNotMatch(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GH_TOKEN/, "reach recovery rewrote env file");
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "not set|m-one");

  state.systemGit = "logged in";
  await app.boxes.sweep();
  assert.match(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GH_TOKEN/);

  app.reach.failed(box, "network unreachable again");
  state.systemGit = "not logged in";
  assert.equal(
    await runInBox(box.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'),
    "not set|m-one",
    "first box_run after unreachability reads fresh names and drops GH_TOKEN",
  );
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "not set|m-one");
});

test("restoring a box from a snapshot taken while GH_TOKEN existed rewrites its env file with fresh names before any command runs", async (t) => {
  const daemon = await fakeDaemon([{ GH_TOKEN: "first", MACHINE_VAR: "m-one" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, sourceInShell, envFilePath } = await startHarness(daemon.parent, {
    withSnapshots: true,
  });
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "overridden";
  state.machineVariables = ["GH_TOKEN", "MACHINE_VAR"];

  const box = await acquire();
  await app.boxes.sweep();
  const took = replyText(await harness.behavior.callAgentTool("box_snapshot", { box: box.name, name: "before-removal" }, { threadId: THREAD, projectId: PROJECT }));
  assert.match(took, /Took snapshot "before-removal"/, took);

  state.systemGit = "not logged in";
  state.machineVariables = ["MACHINE_VAR"];

  const restoredText = replyText(
    await harness.behavior.callAgentTool("box_restore", { box: box.name, snapshot: "before-removal", replace: true }, { threadId: THREAD, projectId: PROJECT }),
  );
  assert.match(restoredText, /Restored box /, restoredText);
  const restored = (await app.boxes.find(box.id))!;
  assert.doesNotMatch(readFileSync(envFilePath(restored.guest!.ref), "utf8"), /GH_TOKEN/, "snapshot restore rewrote env file with fresh names");
  assert.equal(sourceInShell(restored.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "not set|m-one");
  assert.equal(await runInBox(restored.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${MACHINE_VAR:-not set}"'), "not set|m-one");
});

function simulateWorkerAccess(
  daemon: Awaited<ReturnType<typeof fakeDaemon>>,
  startupValues: Readonly<Record<string, string>>,
  getCurrentValues: () => Readonly<Record<string, string>>,
) {
  let heldFingerprint = "";
  return async ({ names, allOf }: { readonly names: readonly string[]; readonly allOf?: readonly (readonly string[])[] }) => {
    const workerProcessEnv: Record<string, string> = { ...startupValues, ...getCurrentValues() };
    const effective = new Set(names);
    for (const group of allOf ?? []) {
      if (group.length > 0 && group.every((name) => Boolean(workerProcessEnv[name]))) {
        for (const name of group) effective.add(name);
      }
    }
    const holderEnv: Record<string, string> = { [HOLDER_MARK]: HOLDER_MARK_VALUE };
    for (const name of [...effective].sort()) {
      if (workerProcessEnv[name] !== undefined) holderEnv[name] = workerProcessEnv[name]!;
    }
    const next = JSON.stringify(Object.entries(holderEnv).sort());
    if (next === heldFingerprint) return { started: false, pid: null, missing: [] };
    heldFingerprint = next;
    const started = daemon.start(holderEnv);
    await waitUntil("simulated holder", async () => started());
    return { started: true, pid: 1, missing: [] };
  };
}

test("removing GH_TOKEN after first -> third never goes back to first on 5 s runs or a single run 150 s later", async (t) => {
  const startupValues = { GH_TOKEN: "first" };
  let currentValues: Record<string, string> = { GH_TOKEN: "first" };
  const daemon = await fakeDaemon([startupValues]);
  t.after(daemon.stop);
  const { harness, state, acquire, runInBox, sourceInShell } = await startHarness(daemon.parent, {
    onAccessCall: simulateWorkerAccess(daemon, startupValues, () => currentValues),
  });
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "overridden";
  state.machineVariables = ["GH_TOKEN"];
  const box = await acquire();
  assert.equal(await runInBox(box.name, 'printf "%s" "${GH_TOKEN:-not set}"'), "first");

  currentValues = { GH_TOKEN: "third" };
  state.now += 30_000;
  await runInBox(box.name, "true");
  await waitUntil("holder updated to third", async () => (await runInBox(box.name, 'printf "%s" "${GH_TOKEN:-not set}"')) === "third");

  currentValues = {};
  state.systemGit = "not logged in";
  state.machineVariables = [];

  const seen: string[] = [];
  for (let elapsed = 5; elapsed <= 90; elapsed += 5) {
    state.now += 5_000;
    const out = await runInBox(box.name, 'printf "%s" "${GH_TOKEN:-not set}"');
    seen.push(out);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(seen.includes("first"), false, `saw older startup value: ${seen.join(",")}`);
  assert.equal(seen.at(-1), "not set");
  let sawNotSet = false;
  for (const value of seen) {
    if (value === "not set") sawNotSet = true;
    else assert.equal(sawNotSet, false, `reverted after not set: ${seen.join(",")}`);
  }

  currentValues = { GH_TOKEN: "third" };
  state.systemGit = "overridden";
  state.machineVariables = ["GH_TOKEN"];
  state.now += 65_000;
  await runInBox(box.name, "true");
  await waitUntil("holder restored to third", async () => (await runInBox(box.name, 'printf "%s" "${GH_TOKEN:-not set}"')) === "third");

  currentValues = {};
  state.systemGit = "not logged in";
  state.machineVariables = [];
  state.now += 150_000;

  const afterPause = await runInBox(box.name, 'printf "%s" "${GH_TOKEN:-not set}"');
  assert.notEqual(afterPause, "first", "single run 150 s after removal must not see startup value");
  await new Promise((resolve) => setTimeout(resolve, 30));
  const shellAfter = sourceInShell(box.guest!.ref, 'printf "%s" "${GH_TOKEN:-not set}"');
  assert.notEqual(shellAfter, "first", "shell after single run must not see startup value");
  if (afterPause === "not set") assert.equal(shellAfter, "not set");
  assert.equal(shellAfter, "not set");
});

test("a short-lived newer worker carrying a changed value does not make shells go forward then back to the old holder", async (t) => {
  const startupValues = { GH_TOKEN: "first" };
  let currentValues: Record<string, string> = { GH_TOKEN: "first" };
  const daemon = await fakeDaemon([startupValues]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, sourceInShell } = await startHarness(daemon.parent, {
    onAccessCall: simulateWorkerAccess(daemon, startupValues, () => currentValues),
  });
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "overridden";
  state.machineVariables = ["GH_TOKEN"];
  const box = await acquire();
  assert.equal(await runInBox(box.name, 'printf "%s" "${GH_TOKEN:-not set}"'), "first");

  currentValues = { GH_TOKEN: "second" };
  const shortLived = daemon.start({ GH_TOKEN: "second" });
  await waitUntil("short-lived worker started", async () => shortLived());

  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s" "${GH_TOKEN:-not set}"'), "first", "shell stays on holder instead of jumping to short-lived worker");

  await app.boxes.sweep();
  assert.equal(sourceInShell(box.guest!.ref, 'printf "%s" "${GH_TOKEN:-not set}"'), "second", "shell advances once sweep refreshes holder");
});

test("removing GIT_AUTHOR_NAME while GH_TOKEN is overridden as a machine variable clears GIT_AUTHOR_NAME without returning its startup value", async (t) => {
  for (const projectId of [PROJECT, null] as const) {
    const startupValues = { GH_TOKEN: "dummy-gh", GIT_AUTHOR_NAME: "first" };
    let currentValues: Record<string, string> = { GH_TOKEN: "dummy-gh", GIT_AUTHOR_NAME: "first" };
    const daemon = await fakeDaemon([startupValues]);
    t.after(daemon.stop);
    const { harness, app, state, acquire, runInBox, sourceInShell } = await startHarness(daemon.parent, {
      projectId,
      onAccessCall: simulateWorkerAccess(daemon, startupValues, () => currentValues),
    });
    t.after(() => harness.lifecycle.dispose());

    state.systemGit = "overridden";
    state.machineVariables = ["GH_TOKEN", "GIT_AUTHOR_NAME"];
    const box = await acquire();
    assert.equal(await runInBox(box.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "dummy-gh|first");

    currentValues = { GH_TOKEN: "dummy-gh", GIT_AUTHOR_NAME: "third" };
    state.now += 30_000;
    await runInBox(box.name, "true");
    await waitUntil("GIT_AUTHOR_NAME updated to third", async () => (await runInBox(box.name, 'printf "%s" "${GIT_AUTHOR_NAME:-not set}"')) === "third");

    currentValues = { GH_TOKEN: "dummy-gh" };
    state.machineVariables = ["GH_TOKEN"];

    state.now += 150_000;
    const runAfter = await runInBox(box.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"');
    assert.notEqual(runAfter, "dummy-gh|first");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "dummy-gh|not set");

    await app.boxes.sweep();
    assert.equal(sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "dummy-gh|not set");
    assert.equal(await runInBox(box.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'), "dummy-gh|not set");
  }
});

test("project-only and project-overriding variables reach commands while a thread of the project runs, and box transfer rewrites the env file", async (t) => {
  const startupValues = { MACH_A: "first-mach", SHARED_VAR: "first-shared", PROJ_A: "stale-worker-proj" };
  let currentValues: Record<string, string> = { MACH_A: "live-mach", SHARED_VAR: "machine-shared" };
  const daemon = await fakeDaemon([startupValues]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, sourceInShell, envFilePath } = await startHarness(daemon.parent, {
    onAccessCall: simulateWorkerAccess(daemon, startupValues, () => currentValues),
  });
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "not logged in";
  state.machineVariables = ["MACH_A", "SHARED_VAR"];
  state.projectVariables = ["PROJ_A", "SHARED_VAR"];

  const box = await acquire();
  await app.boxes.sweep();
  assert.equal(
    await runInBox(box.name, 'printf "%s|%s|%s" "${MACH_A:-not set}" "${SHARED_VAR:-not set}" "${PROJ_A:-not set}"'),
    "live-mach|machine-shared|not set",
    "without a thread of the project, PROJ_A is unset and SHARED_VAR has the machine value",
  );

  const agentStarted = daemon.start({
    BB_PROJECT_ID: PROJECT,
    MACH_A: "agent-old-mach",
    SHARED_VAR: "project-shared",
    PROJ_A: "project-only",
  });
  await waitUntil("project agent started", async () => agentStarted());

  assert.equal(
    await runInBox(box.name, 'printf "%s|%s|%s" "${MACH_A:-not set}" "${SHARED_VAR:-not set}" "${PROJ_A:-not set}"'),
    "live-mach|project-shared|project-only",
    "while a thread of the project runs, PROJ_A and SHARED_VAR come from the project agent and MACH_A from the holder",
  );
  assert.equal(
    sourceInShell(box.guest!.ref, 'printf "%s|%s|%s" "${MACH_A:-not set}" "${SHARED_VAR:-not set}" "${PROJ_A:-not set}"'),
    "live-mach|project-shared|project-only",
  );

  state.projectVariables = ["SHARED_VAR"];
  state.commandRuns.length = 0;
  await app.boxes.sweep();
  assert.equal(state.commandRuns.length, 1, "removing a project-only variable changes the stamp and rewrites the env file");
  assert.equal(
    sourceInShell(box.guest!.ref, 'printf "%s|%s|%s" "${MACH_A:-not set}" "${SHARED_VAR:-not set}" "${PROJ_A:-not set}"'),
    "live-mach|project-shared|not set",
    "removed project-only variable is no longer read even while the old project agent still runs",
  );

  const envBeforeTransfer = readFileSync(envFilePath(box.guest!.ref), "utf8");
  assert.match(envBeforeTransfer, new RegExp(PROJECT));

  await app.boxes.transfer(THREAD, box.name, OPERATOR);
  const envAfterTransfer = readFileSync(envFilePath(box.guest!.ref), "utf8");
  assert.doesNotMatch(envAfterTransfer, new RegExp(PROJECT));
  assert.equal(
    sourceInShell(box.guest!.ref, 'printf "%s|%s|%s" "${MACH_A:-not set}" "${SHARED_VAR:-not set}" "${PROJ_A:-not set}"'),
    "live-mach|machine-shared|not set",
  );
});

test("when built-in Git is logged in on the server and GH_TOKEN is overridden only at project scope, box commands still get the built-in token without a project agent and use the project override while one runs", async (t) => {
  const startupValues = {
    GH_TOKEN: "machine-built-in",
    GIT_AUTHOR_NAME: "built-in-author",
    GIT_AUTHOR_EMAIL: "author@example.com",
    GIT_COMMITTER_NAME: "built-in-committer",
    GIT_COMMITTER_EMAIL: "committer@example.com",
  };
  const daemon = await fakeDaemon([startupValues]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, sourceInShell } = await startHarness(daemon.parent, {
    onAccessCall: simulateWorkerAccess(daemon, startupValues, () => startupValues),
  });
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "logged in";
  state.projectGit = "overridden";
  state.machineVariables = [];
  state.projectVariables = ["GH_TOKEN"];

  const box = await acquire();
  await app.boxes.sweep();
  assert.equal(
    await runInBox(box.name, 'test -n "${GH_TOKEN:-}" && printf "%s|%s" "$GH_TOKEN" "${GIT_AUTHOR_NAME:-not set}"'),
    "machine-built-in|built-in-author",
  );
  assert.equal(
    sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'),
    "machine-built-in|built-in-author",
  );

  const agentStarted = daemon.start({
    BB_PROJECT_ID: PROJECT,
    GH_TOKEN: "project-override",
  });
  await waitUntil("project agent with GH_TOKEN override", async () => agentStarted());
  assert.equal(
    await runInBox(box.name, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'),
    "project-override|built-in-author",
  );
  assert.equal(
    sourceInShell(box.guest!.ref, 'printf "%s|%s" "${GH_TOKEN:-not set}" "${GIT_AUTHOR_NAME:-not set}"'),
    "project-override|built-in-author",
  );
});

test("a sweep's holder call reads names afresh instead of reusing a completed sweep symbol", async (t) => {
  const daemon = await fakeDaemon([{ DEMO_A: "a", DEMO_B: "b" }]);
  t.after(daemon.stop);
  let mutateAfterSweepRead = false;
  let stateRef!: Awaited<ReturnType<typeof startHarness>>["state"];
  const { harness, app, state, acquire } = await startHarness(daemon.parent, {
    onSystemRead: () => {
      if (!mutateAfterSweepRead) return;
      mutateAfterSweepRead = false;
      stateRef.machineVariables = ["DEMO_A"];
    },
  });
  stateRef = state;
  t.after(() => harness.lifecycle.dispose());

  state.systemGit = "not logged in";
  state.machineVariables = ["DEMO_A", "DEMO_B"];
  await acquire();
  await app.boxes.sweep();

  state.hostCalls.length = 0;
  mutateAfterSweepRead = true;
  await app.boxes.sweep();
  assert.equal(state.hostCalls.length, 1);
  assert.deepEqual(
    (state.hostCalls[0]!.input as { names: string[] }).names,
    ["DEMO_A"],
    "refreshHolder during an unchanged sweep reads fresh names instead of reusing the settled sweep symbol",
  );

  state.machineVariables = ["DEMO_A", "DEMO_B"];
  state.hostCalls.length = 0;
  mutateAfterSweepRead = true;
  await app.boxes.sweep();
  assert.equal(state.hostCalls.length, 1);
  assert.deepEqual(
    (state.hostCalls[0]!.input as { names: string[] }).names,
    ["DEMO_A"],
    "access during a sweep rewrite reads fresh names instead of reusing the settled sweep symbol",
  );
});

const OTHER_PROJECT = "prj_other";
const OTHER_THREAD = "thr_other";
const FOUR_NAMES = 'printf "%s|%s|%s|%s" "${GH_TOKEN:-no}" "${VAR_A:-no}" "${VAR_B:-no}" "${PROJ_A:-no}"';

test("names left out for a project or for every box are absent from env file, holder call, stamp and enrolment wait", async (t) => {
  const startupValues = { GH_TOKEN: "tok", VAR_A: "val-a", VAR_B: "val-b", PROJ_A: "val-proj" };
  const daemon = await fakeDaemon([startupValues]);
  t.after(daemon.stop);
  for (const variables of [
    { everyBox: { pass: "all", except: ["GH_TOKEN", "PROJ_A", "VAR_B"] } },
    { everyBox: { pass: "none" }, projects: { [PROJECT]: { pass: "all", except: ["GH_TOKEN", "PROJ_A", "VAR_B"] } } },
  ] as const) {
    const { harness, app, state, acquire, runInBox, sourceInShell, envFilePath } = await startHarness(daemon.parent, {
      variables,
      variablesWaitMs: 4_000,
      onAccessCall: simulateWorkerAccess(daemon, startupValues, () => startupValues),
    });
    t.after(() => harness.lifecycle.dispose());
    state.systemGit = "logged in";
    state.machineVariables = ["VAR_A", "VAR_B"];
    state.projectVariables = ["PROJ_A"];

    const started = Date.now();
    const box = await acquire();
    assert.ok(Date.now() - started < 3_500, "no wait for a GH_TOKEN that is left out");
    await app.boxes.sweep();

    assert.doesNotMatch(readFileSync(envFilePath(box.guest!.ref), "utf8"), /GH_TOKEN|VAR_B|PROJ_A/);
    assert.match(readFileSync(envFilePath(box.guest!.ref), "utf8"), /VAR_A/);
    const accessCalls = state.hostCalls.filter((call) => call.method === "access");
    assert.ok(accessCalls.length > 0);
    for (const call of accessCalls) assert.doesNotMatch(JSON.stringify(call.input), /GH_TOKEN|VAR_B|PROJ_A/);
    assert.equal(await runInBox(box.name, FOUR_NAMES), "no|val-a|no|no");
    assert.equal(sourceInShell(box.guest!.ref, FOUR_NAMES), "no|val-a|no|no");

    state.commandRuns.length = 0;
    state.machineVariables = ["VAR_A", "VAR_B"];
    state.projectVariables = [];
    await app.boxes.sweep();
    assert.equal(state.commandRuns.length, 0, "a change to a name left out does not change the stamp");
  }
});

test("leaving a name out and putting it back while the box runs rewrites its env file, and a name added in BB later passes", async (t) => {
  const startupValues = { GH_TOKEN: "tok", VAR_A: "val-a", VAR_B: "val-b", PROJ_A: "val-proj" };
  const daemon = await fakeDaemon([startupValues]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, sourceInShell, envFilePath } = await startHarness(daemon.parent, {
    onAccessCall: simulateWorkerAccess(daemon, startupValues, () => startupValues),
  });
  t.after(() => harness.lifecycle.dispose());
  state.systemGit = "logged in";
  state.machineVariables = ["VAR_A"];
  const box = await acquire();
  await app.boxes.sweep();
  const envFile = () => readFileSync(envFilePath(box.guest!.ref), "utf8");
  const save = async (variables: VariablesConfig | undefined) => {
    const { variables: _, ...document } = app.configuration.exported();
    assert.equal((await app.configuration.apply({ ...document, ...(variables ? { variables } : {}) }, document.revision)).ok, true);
  };
  assert.equal(await runInBox(box.name, FOUR_NAMES), "tok|val-a|no|no");

  await save({ projects: { [PROJECT]: { pass: "all", except: ["VAR_A"] } } });
  await waitUntil("the name leaves the env file", async () => !envFile().includes("VAR_A"));
  assert.equal(sourceInShell(box.guest!.ref, FOUR_NAMES), "tok|no|no|no");

  await save(undefined);
  await waitUntil("the name comes back", async () => envFile().includes("VAR_A"));
  assert.equal(sourceInShell(box.guest!.ref, FOUR_NAMES), "tok|val-a|no|no");

  state.machineVariables = ["VAR_A", "VAR_B"];
  await waitUntil("a name added in BB reaches the env file", async () => {
    await app.boxes.sweep();
    return envFile().includes("VAR_B");
  });
  assert.equal(sourceInShell(box.guest!.ref, FOUR_NAMES), "tok|val-a|val-b|no");
});

async function startSpareHarness(
  daemonParent: string,
  variables: VariablesConfig | undefined,
  onAccessCall?: Parameters<typeof startHarness>[1] extends infer Options ? Options extends { readonly onAccessCall?: infer Call } ? Call : never : never,
) {
  const harness = await startHarness(daemonParent, {
    ...(variables ? { variables } : {}),
    extraProjects: [{ id: OTHER_PROJECT, name: "Other project" }],
    spares: 1,
    ...(onAccessCall ? { onAccessCall } : {}),
  });
  harness.state.threads.set(OTHER_THREAD, {
    ...makeThreadResponse({ id: OTHER_THREAD, projectId: OTHER_PROJECT, environmentId: "env_b", providerId: "claude-code" }),
    projectId: OTHER_PROJECT,
  });
  const readySpare = async () => {
    await harness.app.boxes.keepSpares();
    const spare = await waitUntil("enrolled spare", async () => {
      const [found] = await harness.app.boxes.list(SPARES);
      return found?.state === "ready" && found.enrol.state === "enrolled" ? found : null;
    });
    await harness.app.boxes.sweep();
    return spare;
  };
  return { ...harness, readySpare };
}

function onFirstSpareOnly(handler: ReturnType<typeof simulateWorkerAccess>) {
  let first: string | null = null;
  return async (input: Parameters<typeof handler>[0], hostId: string) => {
    first ??= hostId;
    return hostId === first ? handler(input) : undefined;
  };
}

test("with nothing set, a claimed spare has every name in a new shell and in its first command", async (t) => {
  const startupValues = { GH_TOKEN: "tok", VAR_A: "val-a", VAR_B: "val-b" };
  const daemon = await fakeDaemon([startupValues]);
  t.after(daemon.stop);
  const { harness, app, state, runInBox, sourceInShell, readySpare } = await startSpareHarness(daemon.parent, undefined, onFirstSpareOnly(simulateWorkerAccess(daemon, startupValues, () => startupValues)));
  t.after(() => harness.lifecycle.dispose());
  state.systemGit = "logged in";
  state.machineVariables = ["VAR_A", "VAR_B"];
  const spare = await readySpare();
  const claimed = await app.boxes.acquire({ threadId: THREAD, projectId: PROJECT, kind: "linux" });
  assert.equal(claimed.id, spare.id, "claimed the spare");
  assert.equal(sourceInShell(claimed.guest!.ref, FOUR_NAMES), "tok|val-a|val-b|no");
  assert.equal(await runInBox(claimed.name, FOUR_NAMES), "tok|val-a|val-b|no");
  for (const call of state.hostCalls.filter((each) => each.method === "access")) {
    assert.deepEqual((call.input as { names: string[] }).names, ["GH_TOKEN", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME", "VAR_A", "VAR_B"]);
  }
});

test("a claimed spare and a transferred box have the new project's names and no more before any command", async (t) => {
  const startupValues = { GH_TOKEN: "tok", VAR_A: "val-a", VAR_B: "val-b" };
  const daemon = await fakeDaemon([startupValues]);
  t.after(daemon.stop);
  for (const [own, expected] of [
    [{ pass: "only", names: ["VAR_A"] }, "no|val-a|no|no"],
    [{ pass: "none" }, "no|no|no|no"],
  ] as const) {
    const { harness, app, state, sourceInShell, readySpare } = await startSpareHarness(
      daemon.parent,
      { projects: { [PROJECT]: own, [OTHER_PROJECT]: { pass: "only", names: ["VAR_B"] } } },
      onFirstSpareOnly(simulateWorkerAccess(daemon, startupValues, () => startupValues)),
    );
    t.after(() => harness.lifecycle.dispose());
    state.systemGit = "logged in";
    state.machineVariables = ["VAR_A", "VAR_B"];
    const spare = await readySpare();
    assert.equal(sourceInShell(spare.guest!.ref, FOUR_NAMES), "tok|val-a|val-b|no", "a spare follows the choice for every box");

    const claimed = await app.boxes.acquire({ threadId: THREAD, projectId: PROJECT, kind: "linux" });
    assert.equal(claimed.id, spare.id, "claimed the spare");
    assert.equal(sourceInShell(claimed.guest!.ref, FOUR_NAMES), expected);

    await app.boxes.transfer(THREAD, claimed.name, OTHER_THREAD);
    assert.equal(sourceInShell(claimed.guest!.ref, FOUR_NAMES), "no|no|val-b|no");
    const after = await app.boxes.run(OTHER_THREAD, claimed.name, FOUR_NAMES);
    assert.equal(after.result.stdout, "no|no|val-b|no");
  }
});

test("a claim for a project with more names than every box gets waits for GH_TOKEN as a new box does", async (t) => {
  const daemon = await fakeDaemon([{ VAR_B: "val-b" }]);
  t.after(daemon.stop);
  const { harness, app, state, sourceInShell, runInBox, readySpare } = await startSpareHarness(daemon.parent, {
    everyBox: { pass: "none" },
    projects: { [PROJECT]: { pass: "all" } },
  });
  t.after(() => harness.lifecycle.dispose());
  state.systemGit = "logged in";
  state.machineVariables = ["VAR_A"];
  const spare = await readySpare();
  assert.equal(sourceInShell(spare.guest!.ref, FOUR_NAMES), "no|no|no|no");

  const later = setTimeout(() => daemon.start({ GH_TOKEN: "tok", VAR_A: "val-a" }), 500);
  t.after(() => clearTimeout(later));
  const claimed = await app.boxes.acquire({ threadId: THREAD, projectId: PROJECT, kind: "linux" });
  assert.equal(claimed.id, spare.id, "claimed the spare");
  assert.equal(sourceInShell(claimed.guest!.ref, FOUR_NAMES), "tok|val-a|no|no");
  assert.equal(await runInBox(claimed.name, FOUR_NAMES), "tok|val-a|no|no");
});

function toolsThatCannotChangeTheEnvFile(t: TestContext): string {
  const bin = mkdtempSync(join(tmpdir(), "bb-box-failing-tools-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  for (const tool of ["mv", "rm"]) {
    const script = `#!/bin/sh\nfor argument; do case "$argument" in */.config/bb-box/env*) exit 1 ;; esac; done\nexec /bin/${tool} "$@"\n`;
    writeFileSync(join(bin, tool), script, { mode: 0o755 });
  }
  return bin;
}

const isEnvFileRewrite = (script: string) => /= [0-9a-f]{64} \]$/.test(script);

async function enrolledBoxBeside(daemonParent: string, variables?: VariablesConfig) {
  const harness = await startHarness(daemonParent, { ...(variables ? { variables } : {}), extraProjects: [{ id: OTHER_PROJECT, name: "Other project" }] });
  harness.state.threads.set(OTHER_THREAD, {
    ...makeThreadResponse({ id: OTHER_THREAD, projectId: OTHER_PROJECT, environmentId: "env_b", providerId: "claude-code" }),
    projectId: OTHER_PROJECT,
  });
  harness.state.systemGit = "not logged in";
  harness.state.projectVariables = ["BUILD_MODE"];
  return harness;
}

test("a transfer between projects with the same names rewrites the env file for the new project before any command", async (t) => {
  const daemon = await fakeDaemon([{ MACHINE_VAR: "m" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, envFilePath, sourceInShell } = await enrolledBoxBeside(daemon.parent);
  t.after(() => harness.lifecycle.dispose());
  state.machineVariables = ["MACHINE_VAR"];
  state.extraProjectVariables.set(OTHER_PROJECT, ["BUILD_MODE"]);
  const box = await acquire();
  await app.boxes.sweep();
  const file = () => readFileSync(envFilePath(box.guest!.ref), "utf8");
  assert.ok(file().includes(PROJECT));

  await app.boxes.transfer(THREAD, box.name, OTHER_THREAD);
  assert.ok(file().includes(OTHER_PROJECT) && !file().includes(PROJECT), "the loader names the new project");
  assert.equal(sourceInShell(box.guest!.ref, 'printf %s "$BB_THREAD_ID"'), OTHER_THREAD);
});

for (const failure of ["the rewrite fails and leaves the old file", "the box cannot replace any file"] as const) {
  test(`a transfer whose env file cannot be written is reported and leaves no old file to source: ${failure}`, async (t) => {
    const daemon = await fakeDaemon([{ BUILD_MODE: "from-a" }]);
    t.after(daemon.stop);
    const { harness, app, state, acquire, envFilePath } = await enrolledBoxBeside(daemon.parent, { projects: { [OTHER_PROJECT]: { pass: "none" } } });
    t.after(() => harness.lifecycle.dispose());
    state.machineVariables = ["BUILD_MODE"];
    state.projectVariables = [];
    const box = await acquire();
    await app.boxes.sweep();
    assert.match(readFileSync(envFilePath(box.guest!.ref), "utf8"), /BUILD_MODE/);

    let full = true;
    const transportsOf = state.backend!.transports.bind(state.backend!);
    state.backend!.transports = async (guest, kind) => {
      const transports = await transportsOf(guest, kind);
      const command = transports.command!;
      return {
        ...transports,
        command: {
          ...command,
          run: async (script, options) => {
            if (!full) return command.run(script, options);
            if (failure === "the rewrite fails and leaves the old file" && isEnvFileRewrite(script)) {
              return { exitCode: 1, stdout: "", stderr: "No space left on device", timedOut: false, truncated: false, durationMs: 0 };
            }
            return command.run(`mv() { return 1; }; ${script}`, options);
          },
        },
      };
    };

    await assert.rejects(app.boxes.transfer(THREAD, box.name, OTHER_THREAD), /is transferred, but its env file is not written/);
    assert.equal((await app.boxes.find(box.id))!.threadId, OTHER_THREAD);
    assert.equal(existsSync(envFilePath(box.guest!.ref)), false, "no old file stays for a new shell to source");
    const during = await app.boxes.run(OTHER_THREAD, box.name, 'printf %s "${BUILD_MODE:-no}"');
    assert.equal(during.result.stdout, "no");

    full = false;
    await app.boxes.sweep();
    assert.equal(existsSync(envFilePath(box.guest!.ref)), true, "the next sweep writes it");
  });
}

test("after a save's env file write fails, going back to the earlier choice writes the file again with no command run", async (t) => {
  const daemon = await fakeDaemon([{ DUMMY_A: "a", DUMMY_B: "b" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, envFilePath } = await enrolledBoxBeside(daemon.parent, { everyBox: { pass: "all" } });
  t.after(() => harness.lifecycle.dispose());
  state.machineVariables = ["DUMMY_A", "DUMMY_B"];
  state.projectVariables = [];
  const box = await acquire();
  await app.boxes.sweep();
  const path = envFilePath(box.guest!.ref);
  const withEvery = readFileSync(path, "utf8");
  const save = async (variables: VariablesConfig) => {
    const document = app.configuration.exported();
    assert.equal((await app.configuration.apply({ ...document, variables }, document.revision)).ok, true);
  };

  let full = true;
  const transportsOf = state.backend!.transports.bind(state.backend!);
  state.backend!.transports = async (guest, kind) => {
    const transports = await transportsOf(guest, kind);
    const command = transports.command!;
    return { ...transports, command: { ...command, run: (script, options) => command.run(full ? `mv() { return 1; }; ${script}` : script, options) } };
  };
  await save({ everyBox: { pass: "only", names: ["DUMMY_B"] } });
  await waitUntil("the failed write removes the old file", async () => !existsSync(path));

  full = false;
  await save({ everyBox: { pass: "all" } });
  await waitUntil("the file is written again", async () => existsSync(path) && readFileSync(path, "utf8") === withEvery);
});

test("a command after a transfer to a box that cannot replace or remove its env file does not source the old file", async (t) => {
  const daemon = await fakeDaemon([{ BUILD_MODE: "from-a" }]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, envFilePath, runInBox } = await enrolledBoxBeside(daemon.parent, { projects: { [OTHER_PROJECT]: { pass: "none" } } });
  t.after(() => harness.lifecycle.dispose());
  state.machineVariables = ["BUILD_MODE"];
  state.projectVariables = [];
  const box = await acquire();
  await app.boxes.sweep();
  assert.equal(await runInBox(box.name, 'printf %s "${BUILD_MODE:-no}"'), "from-a");
  const failingTools = toolsThatCannotChangeTheEnvFile(t);
  const transportsOf = state.backend!.transports.bind(state.backend!);
  state.backend!.transports = async (guest, kind) => {
    const transports = await transportsOf(guest, kind);
    const command = transports.command!;
    return { ...transports, command: { ...command, run: (script, options) => command.run(`PATH='${failingTools}':"$PATH"; ${script}`, options) } };
  };

  await assert.rejects(app.boxes.transfer(THREAD, box.name, OTHER_THREAD), /is transferred, but its env file is not written/);
  assert.match(readFileSync(envFilePath(box.guest!.ref), "utf8"), /BUILD_MODE/, "the old file could be neither replaced nor removed");
  const after = await app.boxes.run(OTHER_THREAD, box.name, 'printf %s "${BUILD_MODE:-no}"');
  assert.equal(after.result.stdout, "no");
});

test("a spare BB's picker makes yours has your machine's names before any command", async (t) => {
  const values = { VAR_A: "val-a" };
  const daemon = await fakeDaemon([values]);
  t.after(daemon.stop);
  const { harness, app, state, sourceInShell, readySpare } = await startSpareHarness(daemon.parent, { everyBox: { pass: "none" } }, onFirstSpareOnly(simulateWorkerAccess(daemon, values, () => values)));
  t.after(() => harness.lifecycle.dispose());
  state.machineVariables = ["VAR_A"];
  const spare = await readySpare();
  assert.equal(sourceInShell(spare.guest!.ref, FOUR_NAMES), "no|no|no|no");

  state.threadsOnHost.set(spare.enrol.hostId!, [{ id: "thr_picker", title: null, status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  await app.boxes.keepSpares();
  assert.equal((await app.boxes.find(spare.id))!.threadId, OPERATOR);
  assert.equal(sourceInShell(spare.guest!.ref, FOUR_NAMES), "no|val-a|no|no");
});

test("a sweep clears the names a holder kept when the call that should have cleared them failed", async (t) => {
  const values = { BUILD_MODE: "from-a" };
  const daemon = await fakeDaemon([values]);
  t.after(daemon.stop);
  let failing = false;
  const cleared: boolean[] = [];
  const simulate = simulateWorkerAccess(daemon, values, () => values);
  const { harness, app, state, acquire } = await startHarness(daemon.parent, {
    variables: { projects: { [OTHER_PROJECT]: { pass: "none" } } },
    extraProjects: [{ id: OTHER_PROJECT, name: "Other project" }],
    onAccessCall: async (input) => {
      if (input.names.length === 0) {
        cleared.push(!failing);
        if (failing) throw new Error("the call did not reach the worker");
      }
      return simulate(input);
    },
  });
  t.after(() => harness.lifecycle.dispose());
  state.threads.set(OTHER_THREAD, {
    ...makeThreadResponse({ id: OTHER_THREAD, projectId: OTHER_PROJECT, environmentId: "env_b", providerId: "claude-code" }),
    projectId: OTHER_PROJECT,
  });
  state.machineVariables = ["BUILD_MODE"];
  const box = await acquire();
  await app.boxes.sweep();

  failing = true;
  await app.boxes.transfer(THREAD, box.name, OTHER_THREAD);
  assert.deepEqual(cleared, [false], "the one call to clear the holder failed");
  failing = false;
  await app.boxes.sweep();
  assert.deepEqual(cleared, [false, true]);
  await app.boxes.sweep();
  assert.deepEqual(cleared, [false, true], "a cleared holder is left alone");
});

test("a command does not source an env file it could not replace or remove, with or without a job", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bb-box-env-"));
  const folder = join(home, ".config", "bb-box");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "env"), "export BUILD_MODE=old\n");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = `${toolsThatCannotChangeTheEnvFile(t)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  for (const job of [undefined, { id: "0123456789ab", forget: [], prune: false }]) {
    for (const timeoutMs of [undefined, 30_000]) {
      const script = command("linux", 'printf %s "${BUILD_MODE:-no}"', { env: "export BUILD_MODE=new\n", ...(job ? { job } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
      const run = spawnSync("sh", ["-c", script], { encoding: "utf8", env: { PATH: path, HOME: home } });
      assert.equal(run.stdout, "no", run.stderr);
      assert.equal(readFileSync(join(folder, "env"), "utf8"), "export BUILD_MODE=old\n", "the old file could be neither replaced nor removed");
    }
  }
});

async function spareWhoseEnvFileCannotBeRewritten(daemonParent: string, variables: VariablesConfig | undefined) {
  const harness = await startSpareHarness(daemonParent, variables);
  harness.state.machineVariables = ["VAR_A"];
  const spare = await harness.readySpare();
  const transportsOf = harness.state.backend!.transports.bind(harness.state.backend!);
  harness.state.backend!.transports = async (guest, kind) => {
    const transports = await transportsOf(guest, kind);
    const command = transports.command!;
    return {
      ...transports,
      command: {
        ...command,
        run: async (script, options) =>
          isEnvFileRewrite(script) ? { exitCode: 1, stdout: "", stderr: "No space left on device", timedOut: false, truncated: false, durationMs: 0 } : command.run(script, options),
      },
    };
  };
  return { ...harness, spare };
}

test("a claim that changes no names succeeds though its env file cannot be written", async (t) => {
  const daemon = await fakeDaemon([{ VAR_A: "val-a" }]);
  t.after(daemon.stop);
  const { harness, app, spare } = await spareWhoseEnvFileCannotBeRewritten(daemon.parent, undefined);
  t.after(() => harness.lifecycle.dispose());

  const claimed = await app.boxes.acquire({ threadId: THREAD, projectId: PROJECT, kind: "linux" });
  assert.equal(claimed.id, spare.id);
});

test("a claim that changes names reports an env file that cannot be written", async (t) => {
  const daemon = await fakeDaemon([{ VAR_A: "val-a" }]);
  t.after(daemon.stop);
  const { harness, app, spare, envFilePath } = await spareWhoseEnvFileCannotBeRewritten(daemon.parent, { projects: { [PROJECT]: { pass: "none" } } });
  t.after(() => harness.lifecycle.dispose());

  await assert.rejects(app.boxes.acquire({ threadId: THREAD, projectId: PROJECT, kind: "linux" }), /is acquired, but its env file is not written/);
  assert.equal(existsSync(envFilePath(spare.guest!.ref)), false);
});

test("a handover whose write fails keeps an env file that already holds what is wanted", async (t) => {
  const daemon = await fakeDaemon([{ VAR_A: "val-a" }]);
  t.after(daemon.stop);
  const { harness, app, state, spare, envFilePath } = await spareWhoseEnvFileCannotBeRewritten(daemon.parent, undefined);
  t.after(() => harness.lifecycle.dispose());

  state.threadsOnHost.set(spare.enrol.hostId!, [{ id: "thr_picker", title: null, status: "active", hasPendingInteraction: false, archivedAt: null, deletedAt: null }]);
  await app.boxes.keepSpares();
  assert.equal((await app.boxes.find(spare.id))!.threadId, OPERATOR);
  assert.equal(existsSync(envFilePath(spare.guest!.ref)), true);
});

function runWithEnvFile(t: TestContext, stored: string, prelude: string, script: string): string {
  const home = mkdtempSync(join(tmpdir(), "bb-box-env-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".config", "bb-box"), { recursive: true });
  writeFileSync(join(home, ".config", "bb-box", "env"), stored);
  const run = spawnSync("sh", ["-c", `${prelude}${script}`], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } });
  return run.stdout;
}

const PRINT_BUILD_MODE = 'printf %s "${BUILD_MODE:-no}"';

const decodedScript = (script: string) => Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script)![1]!, "base64").toString("utf8");

test("a Windows command and its job load no env file after a write that failed and left a stale one", () => {
  const session = command("windows", "x", { env: "new" });
  assert.match(session, /\$bbBoxStale = \$true \}; .*if \(-not \$bbBoxStale -and \(Test-Path -LiteralPath \$bbBoxEnv\)\) \{ \. \$bbBoxEnv \}/);
  const job = command("windows", "x", { env: "new", job: { id: "0123456789ab", forget: [], prune: false } });
  assert.match(job, /\$\(if\(\$bbBoxStale\)\{'set BB_BOX_ENV_STALE=1&'\}\)\+/);
  assert.match(decodedScript(decodedScript(job)), /if \(-not \$env:BB_BOX_ENV_STALE -and \(Test-Path -LiteralPath \$bbBoxEnv\)\) \{ \. \$bbBoxEnv \}/);
});

test("a command keeps its variables when it cannot write an env file that is already right", (t) => {
  const env = "export BUILD_MODE=new\n";
  assert.equal(runWithEnvFile(t, env, "mv() { return 1; }; ", command("linux", PRINT_BUILD_MODE, { env })), "new");
});

test("a command keeps variables when another command writes a different env file at the same time", (t) => {
  const another = `mv() { command mv "$@"; printf 'export BUILD_MODE=other\\n' > "$HOME/.config/bb-box/env"; }; `;
  assert.equal(runWithEnvFile(t, "export BUILD_MODE=old\n", another, command("linux", PRINT_BUILD_MODE, { env: "export BUILD_MODE=new\n" })), "other");
});

test("a command whose env file cannot be replaced does not source the old one", (t) => {
  assert.equal(runWithEnvFile(t, "export BUILD_MODE=old\n", "mv() { return 1; }; ", command("linux", PRINT_BUILD_MODE, { env: "export BUILD_MODE=new\n" })), "no");
});

test("a user's machine keeps all variables unfiltered, including after transfer to a thread", async (t) => {
  const PROJECT_B = "prj_other";
  const THREAD_B = "thr_other";
  const startupValues = { GH_TOKEN: "tok", VAR_A: "val-a", VAR_B: "val-b", SECRET_ALL: "all" };
  const daemon = await fakeDaemon([startupValues]);
  t.after(daemon.stop);
  const { harness, app, state } = await startHarness(daemon.parent, {
    variables: { everyBox: { pass: "none" }, projects: { [PROJECT_B]: { pass: "only", names: ["VAR_B"] } } },
    extraProjects: [{ id: PROJECT_B, name: "Other project" }],
    onAccessCall: simulateWorkerAccess(daemon, startupValues, () => startupValues),
  });
  t.after(() => harness.lifecycle.dispose());

  state.threads.set(
    THREAD_B,
    {
      ...makeThreadResponse({ id: THREAD_B, projectId: PROJECT_B, environmentId: "env_b", providerId: "claude-code" }),
      projectId: PROJECT_B,
    },
  );
  state.systemGit = "logged in";
  state.machineVariables = ["VAR_A", "VAR_B", "SECRET_ALL"];

  const ownMachine = await app.boxes.acquire({ threadId: OPERATOR, projectId: null, kind: "linux", name: "my-box" });
  const enrolledMachine = await app.boxes.enrolled((await app.boxes.settled(ownMachine)) ?? ownMachine);
  assert.equal(enrolledMachine.enrol.state, "enrolled");
  const ownOut = await app.boxes.run(OPERATOR, enrolledMachine.name, 'printf "%s|%s|%s|%s" "${GH_TOKEN:-no}" "${VAR_A:-no}" "${VAR_B:-no}" "${SECRET_ALL:-no}"');
  assert.equal(ownOut.result.stdout, "tok|val-a|val-b|all");

  await app.boxes.transfer(OPERATOR, enrolledMachine.name, THREAD_B);
  const transferredMachine = (await app.boxes.find(enrolledMachine.id))!;
  assert.equal(transferredMachine.usersMachine, true);
  const machineOut = await app.boxes.run(THREAD_B, transferredMachine.name, 'printf "%s|%s|%s|%s" "${GH_TOKEN:-no}" "${VAR_A:-no}" "${VAR_B:-no}" "${SECRET_ALL:-no}"');
  assert.equal(machineOut.result.stdout, "tok|val-a|val-b|all");
});

test("a command sent with names from before a save, and written after it, is followed by a sweep that takes the removed name out", async (t) => {
  const startupValues = { VAR_A: "val-a" };
  const daemon = await fakeDaemon([startupValues]);
  t.after(daemon.stop);
  const { harness, app, state, acquire, runInBox, envFilePath } = await startHarness(daemon.parent, {
    variables: { everyBox: { pass: "only", names: ["VAR_A"] } },
    onAccessCall: simulateWorkerAccess(daemon, startupValues, () => startupValues),
  });
  t.after(() => harness.lifecycle.dispose());
  state.systemGit = "not logged in";
  state.machineVariables = ["VAR_A"];
  const box = await acquire();
  await app.boxes.sweep();
  const envFile = () => readFileSync(envFilePath(box.guest!.ref), "utf8");
  assert.match(envFile(), /VAR_A/);

  const lateCommand = "echo late";
  let sent = () => {};
  const commandSent = new Promise<void>((resolve) => (sent = resolve));
  let arrive = () => {};
  const mayArrive = new Promise<void>((resolve) => (arrive = resolve));
  const transportsOf = state.backend!.transports.bind(state.backend!);
  state.backend!.transports = async (guest, kind) => {
    const transports = await transportsOf(guest, kind);
    const command = transports.command!;
    return {
      ...transports,
      command: Object.assign(Object.create(command) as typeof command, {
        run: async (script: string, options: Parameters<typeof command.run>[1]) => {
          if (script.includes(lateCommand)) {
            sent();
            await mayArrive;
          }
          return command.run(script, options);
        },
      }),
    };
  };
  const late = runInBox(box.name, lateCommand);
  await commandSent;
  const document = app.configuration.exported();
  assert.equal((await app.configuration.apply({ ...document, variables: { everyBox: { pass: "none" } } }, document.revision)).ok, true);
  await waitUntil("the save's rewrite", async () => !envFile().includes("VAR_A"));
  await app.boxes.sweep();
  arrive();
  await late;
  assert.match(envFile(), /VAR_A/);

  await app.boxes.sweep();
  assert.doesNotMatch(envFile(), /VAR_A/);
});
