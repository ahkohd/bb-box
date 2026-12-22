// The access holder in bb-box's host entry (src/host/entry.ts), which BB's
// daemon runs in a worker on each box that is a BB machine. BB gives GH_TOKEN, the git identity and the machine
// variables only to processes its daemon starts, and its other workers come
// and go (a plugin reload stops them, and nothing starts them again). For
// each call, BB's worker puts the daemon's current variables in
// process.env, so "access" keeps a `sleep` started with them, below the
// daemon, where the env file's loader finds them. It starts a new one only
// when the values of the names bb-box asks for change, and holds a worker
// lease so BB's idle timer leaves the worker, and with it the sleep, alone.
// The sleep ends with the worker. Windows has no sleep, so there the held
// process is Node, which runs BB's daemon, waiting for ever (#560).

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ExperimentalHostRpcContext, ExperimentalHostWorkerLease } from "@get-bb/plugin-sdk/host";
import { HOLDER_MARK, HOLDER_MARK_VALUE } from "../core/holder-mark.ts";
import { killsOnlyOnceStarted } from "../transports/spawns.ts";

/** How long one held process runs on its own before ending if nothing refreshes it. */
export const HOLDER_TTL_SECONDS = 30 * 60;
export const HOLDER_RENEW_AFTER_MS = 15 * 60_000;
/** What the held process runs: it waits until HOLDER_TTL_SECONDS elapses. */
export const HOLDER_COMMAND = ["sleep", String(HOLDER_TTL_SECONDS)] as const;

const PROC_ENVIRON_WAIT_MS = 5_000;
const WINDOWS_RUNTIME_ENV = new Set(["path", "systemroot", "windir"]);

/** The held process's command on `platform`. */
export function holderCommand(platform: NodeJS.Platform = process.platform, ttlSeconds: number = HOLDER_TTL_SECONDS): readonly string[] {
  return platform === "win32" ? [process.execPath, "-e", `setTimeout(() => {}, ${ttlSeconds * 1000})`] : ["sleep", String(ttlSeconds)];
}

function effectiveAccessNames(
  names: readonly string[],
  allOf: readonly (readonly string[])[] | undefined,
  source: NodeJS.ProcessEnv,
): string[] {
  const effective = new Set(names);
  for (const group of allOf ?? []) {
    if (group.length > 0 && group.every((name) => Boolean(source[name]))) {
      for (const name of group) effective.add(name);
    }
  }
  return [...effective].sort();
}

function buildHolderEnv(
  effectiveNames: readonly string[],
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (platform === "win32") {
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined && WINDOWS_RUNTIME_ENV.has(key.toLowerCase())) env[key] = value;
    }
  } else if (source.PATH !== undefined) {
    env.PATH = source.PATH;
  }
  for (const name of effectiveNames) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  env[HOLDER_MARK] = HOLDER_MARK_VALUE;
  return env;
}

/** The values of `names` in `env`, as a hash, so no value is kept apart from the process. */
function fingerprint(names: readonly string[], env: NodeJS.ProcessEnv): string {
  const values = [...new Set(names)].sort().map((name) => [name, env[name] ?? null]);
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

export interface AccessOptions {
  readonly command?: readonly string[];
  readonly readProc?: (path: string) => Promise<Buffer>;
  readonly renewAfterMs?: number;
  readonly now?: () => number;
}

const PROC_ENVIRON_POLL_MS = 1;

function waitPollInterval(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, PROC_ENVIRON_POLL_MS);
    timer.unref();
  });
}

async function waitUntilExecPopulatesProc(
  child: ChildProcess,
  hasEnv: boolean,
  readProc: (path: string) => Promise<Buffer>,
  cancelled: () => boolean,
): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  const path = hasEnv ? `/proc/${pid}/environ` : `/proc/${pid}/cmdline`;
  const deadline = Date.now() + PROC_ENVIRON_WAIT_MS;
  while (running(child) && !cancelled()) {
    let data: Buffer;
    try {
      data = await readProc(path);
    } catch {
      return;
    }
    if (data.length > 0 || Date.now() >= deadline) return;
    await waitPollInterval();
  }
}

export function accessHandlers(options: AccessOptions = {}) {
  const [program, ...args] = options.command ?? holderCommand();
  const readProc = options.readProc ?? readFile;
  const renewAfterMs = options.renewAfterMs ?? HOLDER_RENEW_AFTER_MS;
  const nowMs = options.now ?? Date.now;
  let held: { child: ChildProcess; fingerprint: string; startedAt: number } | null = null;
  let lease: ExperimentalHostWorkerLease | null = null;
  const live = new Set<ChildProcess>();
  let stopping = false;
  let turn: Promise<unknown> = Promise.resolve();
  const stop = () => {
    stopping = true;
    held = null;
    for (const child of live) child.kill("SIGTERM");
    live.clear();
  };
  return {
    handlers: {
      access: async (
        { names, allOf }: { names: readonly string[]; allOf?: readonly (readonly string[])[] },
        context: ExperimentalHostRpcContext,
      ) => {
        if (!lease) {
          lease = context.experimental_retainWorker();
          context.lifecycle.signal.addEventListener("abort", stop, { once: true });
        }
        const source = process.env;
        const effective = effectiveAccessNames(names, allOf, source);
        const env = buildHolderEnv(effective, source, process.platform);
        const now = fingerprint(effective, env);
        // BB can give a new machine some variables, such as GH_TOKEN, after others.
        const missing = [...new Set(names)].filter((name) => !source[name]);
        const run = async () => {
          if (stopping || context.lifecycle.signal.aborted) return { started: false, pid: null, missing };
          if (held && running(held.child) && held.fingerprint === now && nowMs() - held.startedAt < renewAfterMs) {
            return { started: false, pid: held.child.pid ?? null, missing };
          }
          const child = killsOnlyOnceStarted(spawn(program!, args, { env, stdio: "ignore", windowsHide: true }));
          let failed = false;
          live.add(child);
          const forget = () => {
            live.delete(child);
          };
          child.on("error", () => {
            failed = true;
            forget();
          });
          child.on("exit", forget);
          if (process.platform === "linux" && child.pid) {
            await waitUntilExecPopulatesProc(child, Object.keys(env).length > 0, readProc, () => failed || stopping || context.lifecycle.signal.aborted);
          }
          if (stopping || context.lifecycle.signal.aborted) {
            child.kill("SIGTERM");
            return { started: false, pid: null, missing };
          }
          const old = held;
          held = { child, fingerprint: now, startedAt: nowMs() };
          old?.child.kill("SIGTERM");
          return { started: true, pid: child.pid ?? null, missing };
        };
        const next = turn.then(run, run);
        turn = next.catch(() => undefined);
        return next;
      },
    },
    async dispose() {
      stop();
      await lease?.dispose();
      lease = null;
    },
  };
}
