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
import { killsOnlyOnceStarted } from "../transports/spawns.ts";

/** What the held process runs: it only waits, about 68 years. */
export const HOLDER_COMMAND = ["sleep", "2147483647"] as const;

const PROC_ENVIRON_WAIT_MS = 5_000;

/** The held process's command on `platform`. */
export function holderCommand(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32" ? [process.execPath, "-e", "setInterval(() => {}, 1 << 30)"] : HOLDER_COMMAND;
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
  let held: { child: ChildProcess; fingerprint: string } | null = null;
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
      access: async ({ names }: { names: readonly string[] }, context: ExperimentalHostRpcContext) => {
        if (!lease) {
          lease = context.experimental_retainWorker();
          context.lifecycle.signal.addEventListener("abort", stop, { once: true });
        }
        const env = { ...process.env };
        const now = fingerprint(names, env);
        // BB can give a new machine some variables, such as GH_TOKEN, after others.
        const missing = [...new Set(names)].filter((name) => !env[name]);
        const run = async () => {
          if (stopping || context.lifecycle.signal.aborted) return { started: false, pid: null, missing };
          if (held && running(held.child) && held.fingerprint === now) return { started: false, pid: held.child.pid ?? null, missing };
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
          held = { child, fingerprint: now };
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
