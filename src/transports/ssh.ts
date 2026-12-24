// The SSH command transport, through the system `ssh` client, built from a
// box's SshAccess. A box with no pinned host keys is a fresh guest, so its
// first key is accepted and not recorded; pinned keys are checked against a
// known_hosts file the backend writes. A jump host is reached with the same
// key and options. Every dial has a 2 s connect timeout and one attempt;
// callers retry on their own 1 s loop. A box that stops answering without
// closing the connection, as when it dies, ends it within about 20 s; a box
// that is busy for less, as near its memory limit, keeps its commands.
//
// With a directory for sockets, commands to one box share a connection, so
// each command after the first skips SSH's handshake. bb-box starts the
// shared connection itself, one at a time, and ssh keeps it in the
// background until it has been idle for two minutes. bb-box stops using it
// shortly before then, and never puts more than 8 commands on it at once;
// sshd allows 10 sessions per connection. A command waits for it to open no
// longer than the command's own timeout, or until it is aborted, and then
// dials alone. A command that exits with 255, SSH's own failure, times out,
// or fails a read by stalling or ending incomplete stops new commands using
// the connection it went through, and so does a connection whose socket has
// gone, as ssh removes it when the connection ends, for example as the box
// restarts. A stalled or incomplete read tries again on a new connection. A
// probe always dials afresh, so it
// says whether the box answers; the ready check opens the shared connection
// instead, for the commands that follow.

import { spawn } from "node:child_process";
import { startChild } from "./forker.ts";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTempFolder, shortTempBase } from "../core/temp-folders.ts";
import { CommandLine, PROBE, READ_TIMEOUT_MS, failure, quote, type CommandFailure } from "./process.ts";
import { COMMAND_LIMIT, powershellCommand, readFileScript, readFileSummedScript, scriptText, splitSummedRead, stageCommand, stagedCommand, stagedName, writeFileScript, writeFileSummedScript } from "./powershell.ts";
import { openRoute } from "./route.ts";
import { openTerminal } from "./terminal.ts";
import {
  TransportError,
  type ByteChannel,
  type CommandTransport,
  type FileSize,
  type GuestOs,
  type Route,
  type RunOptions,
  type Terminal,
  type TerminalSize,
  type RunResult,
  type SshAccess,
  type StreamOptions,
} from "./types.ts";

export { quote } from "./process.ts";

const SUM_TAIL_BYTES = 96;

export const CERTIFICATE_ALGORITHMS =
  "ssh-ed25519-cert-v01@openssh.com,ecdsa-sha2-nistp256-cert-v01@openssh.com,ecdsa-sha2-nistp384-cert-v01@openssh.com,ecdsa-sha2-nistp521-cert-v01@openssh.com,rsa-sha2-512-cert-v01@openssh.com,rsa-sha2-256-cert-v01@openssh.com";
export const CA_SIGNATURE_ALGORITHMS =
  "ssh-ed25519,ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521,rsa-sha2-512,rsa-sha2-256";
export const MIN_CERTIFICATE_RENEWAL_LEAD_MS = 5 * 60_000;
export const LOGIN_BACKOFF_INITIAL_MS = 60_000;
export const LOGIN_BACKOFF_MAX_MS = 15 * 60_000;

export type SshKeyType = "ssh-ed25519" | "ssh-rsa";

const SSH_LOGIN_HOST = String.raw`(?:[^\s:/@]+|\[[0-9A-Fa-f:]+\]|[0-9A-Fa-f:]*:[0-9A-Fa-f:]+)`;
const SSH_LOGIN_PREFIX = String.raw`(?:ssh: |[^\s:@/]+@${SSH_LOGIN_HOST}: |(?:[^\s:/@]+|\[[0-9A-Fa-f:]+\]): )`;
const OPENSSH_LOGIN_REFUSED_LINE = new RegExp(
  `^(?:debug\\d: |${SSH_LOGIN_PREFIX})?(?:Permission denied \\([^)\\r\\n]+\\)|Too many authentication failures|No more authentication methods to try)(?:[.\\s:]|$)`,
  "m",
);
const OPENSSH_AUTH_FAILED_LINE = new RegExp(`^(?:${SSH_LOGIN_PREFIX})?Authentication failed\\.?$`, "m");

export function isLoginRefused(stderr: string): boolean {
  return OPENSSH_LOGIN_REFUSED_LINE.test(stderr) || OPENSSH_AUTH_FAILED_LINE.test(stderr);
}

function formatUtcTimestamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

export function loginBackoffHostKey(host: string, port: number): string {
  return `${host}:${port}`;
}

function refusedHop(access: SshAccess, stderr: string): { readonly key: string; readonly host: string } {
  for (let hop: SshAccess | undefined = access.jump; hop; hop = hop.jump) {
    if (stderr.includes(`${hop.user}@${hop.host}`) || (stderr.includes(hop.host) && !stderr.includes(access.host))) {
      return { key: loginBackoffHostKey(hop.host, hop.port), host: hop.host };
    }
  }
  if (!stderr.trim() && access.jump) {
    return { key: loginBackoffHostKey(access.jump.host, access.jump.port), host: access.jump.host };
  }
  return { key: loginBackoffHostKey(access.host, access.port), host: access.host };
}

export function refusedHostKey(access: SshAccess, stderr: string): string {
  return refusedHop(access, stderr).key;
}

export class LoginBackoff {
  readonly #now: () => number;
  readonly #entries = new Map<string, { host: string; failures: number; at: number; until: number }>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  check(access: SshAccess): { readonly host: string; readonly refusedAt: number; readonly until: number; readonly remainingMs: number } | null {
    const now = this.#now();
    if (access.backoffKey) {
      const entry = this.#entries.get(access.backoffKey);
      if (entry && entry.until > now) return { host: entry.host, refusedAt: entry.at, until: entry.until, remainingMs: entry.until - now };
      return null;
    }
    for (let hop: SshAccess | undefined = access; hop; hop = hop.jump) {
      const entry = this.#entries.get(loginBackoffHostKey(hop.host, hop.port));
      if (entry && entry.until > now) return { host: hop.host, refusedAt: entry.at, until: entry.until, remainingMs: entry.until - now };
    }
    return null;
  }

  recordRefusal(access: SshAccess, stderr: string): number {
    const hop = refusedHop(access, stderr);
    const key = access.backoffKey ?? hop.key;
    const prev = this.#entries.get(key);
    const failures = (prev?.failures ?? 0) + 1;
    const at = this.#now();
    const waitMs = Math.min(LOGIN_BACKOFF_MAX_MS, LOGIN_BACKOFF_INITIAL_MS * 2 ** (failures - 1));
    this.#entries.set(key, { host: hop.host, failures, at, until: at + waitMs });
    return waitMs;
  }

  recordSuccess(access: SshAccess): void {
    this.reset(access);
  }

  reset(access: SshAccess): void {
    if (access.backoffKey) {
      this.#entries.delete(access.backoffKey);
      return;
    }
    for (let hop: SshAccess | undefined = access; hop; hop = hop.jump) {
      this.#entries.delete(loginBackoffHostKey(hop.host, hop.port));
    }
  }
}

export function knownHostsTarget(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

export function knownHostsEntries(hop: {
  readonly host: string;
  readonly port: number;
  readonly hostKeys?: readonly string[];
  readonly hostAuthorities?: readonly string[];
}): string[] {
  const target = knownHostsTarget(hop.host, hop.port);
  return [
    ...(hop.hostKeys ?? []).map((key) => `${target} ${key}`),
    ...(hop.hostAuthorities ?? []).map((ca) => `@cert-authority ${target} ${ca}`),
  ];
}

export function certificateNeedsRenewal(issuedAt: number, until: number, now: number): boolean {
  const life = until - issuedAt;
  if (life <= 0) return true;
  if (life <= MIN_CERTIFICATE_RENEWAL_LEAD_MS) return now >= until || now - issuedAt >= Math.max(1_000, life / 2);
  return until - now <= Math.max(life / 3, MIN_CERTIFICATE_RENEWAL_LEAD_MS);
}

export interface SshReadLimits {
  readonly timeoutMs?: number;
  readonly firstByteMs?: number;
  readonly stallMs?: number;
  readonly shortStallAgeMs?: number;
  readonly afterStderrMarkMs?: number;
  readonly finalFirstByteMs?: number;
  readonly finalStallMs?: number;
  readonly finalAfterStderrMarkMs?: number;
  readonly retryDelayMs?: number;
}

export interface SshOptions {
  /** Path to the private key file, mode 0600. */
  readonly keyPath: string;
  /** A known_hosts file with every pinned key, needed when an access has host keys. */
  readonly knownHostsPath?: string | null;
  readonly certificatePath?: string | null;
  readonly binary?: string;
  /** A directory for shared connections' sockets. Without it, every command dials. */
  readonly shareDir?: string | null;
  /** How long a shared connection stays open with nothing using it. */
  readonly shareIdleMs?: number;
  /** After a command's connection is lost, how long the box has to answer again before it counts as unreachable. */
  readonly lostWaitMs?: number;
  readonly readLimits?: SshReadLimits;
  readonly holdAfterMarksMs?: number | ((access: SshAccess, os: GuestOs) => number | undefined);
  readonly loginBackoff?: LoginBackoff;
  readonly countAnyLoginFailure?: boolean;
  readonly onConnected?: (access: SshAccess) => void;
}

const SHARE_IDLE_MS = 120_000;
/**
 * A link that stalls, as a Mac's over Tailscale can for half a minute when
 * its network changes, or a host too busy to answer at once, gets this long
 * to answer again after it dropped a command, before it counts as gone.
 */
const LOST_WAIT_MS = 15_000;
/** Between probes in that wait. */
const LOST_PROBE_GAP_MS = 2_500;
/** A shared connection this close to closing gets no new commands. */
const SHARE_MARGIN_MS = 10_000;
const SHARE_MAX_SESSIONS = 8;
/** After a shared connection could not be made, commands dial alone for this long. */
const SHARE_RETRY_MS = 5_000;
const SHARE_START_TIMEOUT_MS = 15_000;
const READ_TRIES = 3;
const READ_FIRST_BYTE_MS = 25_000;
const READ_STALL_MS = 10_000;
const READ_SHORT_STALL_AGE_MS = 60_000;
const READ_AFTER_STDERR_MARK_MS = 3_000;
const READ_FINAL_FIRST_BYTE_MS = 45_000;
const READ_FINAL_STALL_MS = 45_000;
const READ_FINAL_AFTER_STDERR_MARK_MS = 45_000;
const READ_RETRY_DELAY_MS = 250;
const REMOVAL_RACING_SOCKETS = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 } as const;

/** A connection that commands to one box share. */
interface Shared {
  readonly path: string;
  readonly target: string;
  /** Which box it reaches: see route(). */
  readonly route: string;
  state: "opening" | "open" | "failed" | "retired";
  readonly opened: Promise<boolean>;
  users: number;
  readonly holdTimers: Set<ReturnType<typeof setTimeout>>;
  /** When the last command on it finished, or when it opened or failed. */
  since: number;
}

/** A command's place on a shared connection. */
interface Lease {
  readonly args: readonly string[];
  done(failed: boolean, hold?: boolean): void;
}

export class SshError extends Error {
  readonly failure?: CommandFailure;

  constructor(message: string, failure?: CommandFailure) {
    super(message);
    this.name = "SshError";
    if (failure) this.failure = failure;
  }
}

function retiresShared(error: unknown): boolean {
  if (!(error instanceof SshError) || !error.failure) return false;
  const { kind, exitCode } = error.failure;
  return kind === "timed_out" || kind === "stalled" || kind === "incomplete" || exitCode === 255;
}

function sessionProven(detail: CommandFailure): boolean {
  return detail.remoteRan || detail.bytes > 0;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The box an access reaches, through its jump hosts. Boxes behind one host
 * can share a user, host and address, as the Windows VMs on a Mac do,
 * reached through it at 127.0.0.1 on ports of their own.
 */
function route(access: SshAccess): string {
  const self = `${access.user}@${access.host}:${access.port}`;
  return access.jump ? `${self} via ${route(access.jump)}` : self;
}

export class Ssh {
  readonly #options: SshOptions;
  readonly #shared = new Map<string, Shared>();
  /** Shared connections new commands no longer use, until their socket goes. */
  readonly #retired = new Set<Shared>();
  #count = 0;
  #disposed = false;

  constructor(options: SshOptions) {
    this.#options = options;
  }

  get binary(): string {
    return this.#options.binary ?? "ssh";
  }

  get lostWaitMs(): number {
    return this.#options.lostWaitMs ?? LOST_WAIT_MS;
  }

  /** Options for every dial to `access`, including the jump host. */
  options(access: SshAccess): string[] {
    const known = access.knownHostsPath ?? this.#options.knownHostsPath;
    const hasHostAuthorities = (access.hostAuthorities?.length ?? 0) > 0;
    const checking = access.hostKeyChecking ?? (access.hostKeys.length > 0 || hasHostAuthorities ? "yes" : "no");
    if ((checking === "yes" || checking === "accept-new") && !known) {
      throw new SshError(`${access.host} has pinned host keys but no known_hosts file was given.`);
    }
    const hostKeys =
      checking === "no"
        ? ["-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null"]
        : ["-o", `StrictHostKeyChecking=${checking}`, "-o", `UserKnownHostsFile=${known}`];
    const certPath = access.certificatePath ?? this.#options.certificatePath ?? null;
    const certOptions = certPath ? ["-o", `CertificateFile=${certPath}`, "-o", `PubkeyAcceptedAlgorithms=+${CERTIFICATE_ALGORITHMS}`] : [];
    const authOptions = access.publicKeyOnly ? ["-o", "IdentityAgent=none", "-o", "PreferredAuthentications=publickey"] : [];
    const hostCaOptions = hasHostAuthorities
      ? ["-o", `HostKeyAlgorithms=+${CERTIFICATE_ALGORITHMS}`, "-o", `CASignatureAlgorithms=+${CA_SIGNATURE_ALGORITHMS}`]
      : [];
    const connectTimeout = access.connectTimeoutSeconds ?? 2;
    const jumpAccess = access.jump
      ? {
          ...access.jump,
          ...(certPath && !access.jump.certificatePath ? { certificatePath: certPath } : {}),
          ...(access.publicKeyOnly && access.jump.publicKeyOnly === undefined ? { publicKeyOnly: true } : {}),
          ...(access.connectTimeoutSeconds !== undefined && access.jump.connectTimeoutSeconds === undefined
            ? { connectTimeoutSeconds: access.connectTimeoutSeconds }
            : {}),
        }
      : undefined;
    const forwardTarget = access.host.includes(":") && !access.host.startsWith("[") ? "[%h]:%p" : "%h:%p";
    const jump = jumpAccess
      ? [
          "-o",
          `ProxyCommand=${[this.binary, ...this.options(jumpAccess), "-W", forwardTarget, `${jumpAccess.user}@${jumpAccess.host}`]
            .map((part) => (part === forwardTarget ? part : quote(part.replaceAll("%", "%%"))))
            .join(" ")}`,
        ]
      : [];
    return [
      "-p", String(access.port),
      "-i", this.#options.keyPath,
      ...certOptions,
      "-o", "IdentitiesOnly=yes",
      ...authOptions,
      "-o", "BatchMode=yes",
      "-o", `ConnectTimeout=${connectTimeout}`,
      "-o", "ConnectionAttempts=1",
      ...hostKeys,
      ...hostCaOptions,
      "-o", "GlobalKnownHostsFile=/dev/null",
      "-o", "LogLevel=ERROR",
      "-o", "ServerAliveInterval=5",
      // A link that stalls for up to half a minute keeps its commands (#707).
      "-o", "ServerAliveCountMax=6",
      ...jump,
    ];
  }

  args(access: SshAccess, remoteCommand: string, share: readonly string[] = []): string[] {
    return [...this.options(access), ...share, "-T", `${access.user}@${access.host}`, "--", remoteCommand];
  }

  get #idleMs(): number {
    return this.#options.shareIdleMs ?? SHARE_IDLE_MS;
  }

  isLoginBackedOff(access: SshAccess): boolean {
    return this.#options.loginBackoff?.check(access) != null;
  }

  loginBackoffError(access: SshAccess): SshError | null {
    const blocked = this.#options.loginBackoff?.check(access);
    if (!blocked) return null;
    return new SshError(`Login to ${blocked.host} was refused at ${formatUtcTimestamp(blocked.refusedAt)}. BB Box makes no login to it before ${formatUtcTimestamp(blocked.until)}.`);
  }

  #throwIfLoginBackedOff(access: SshAccess): void {
    const error = this.loginBackoffError(access);
    if (error) throw error;
  }

  #shouldRecordLoginFailure(exitCode: number | null, stderr: string, preSession: boolean): boolean {
    if (exitCode !== 255) return false;
    return isLoginRefused(stderr) || (preSession && this.#options.countAnyLoginFailure === true);
  }

  #recordDirectResult(access: SshAccess, exitCode: number | null, stderr: string, preSession = false): void {
    if (exitCode === 0) {
      this.#options.loginBackoff?.recordSuccess(access);
      this.#options.onConnected?.(access);
      return;
    }
    if (this.#shouldRecordLoginFailure(exitCode, stderr, preSession)) {
      this.#options.loginBackoff?.recordRefusal(access, stderr);
    }
  }

  #recordDirectError(access: SshAccess, error: unknown): void {
    const backoff = this.#options.loginBackoff;
    if (!backoff || !(error instanceof SshError)) return;
    if (isLoginRefused(error.message)) backoff.recordRefusal(access, error.message);
  }

  #recordDirectReadError(access: SshAccess, error: unknown, os?: GuestOs): void {
    if (!(error instanceof SshError)) return;
    const detail = error.failure;
    if (!detail) return;
    if (sessionProven(detail)) {
      this.#recordDirectResult(access, 0, "");
      return;
    }
    this.#recordDirectResult(access, detail.exitCode, detail.stderr, os !== "windows");
  }

  /** A place on the box's shared connection, opening it first. Null dials alone. */
  async #lease(access: SshAccess, waitMs?: number, signal?: AbortSignal, holdMs = 0): Promise<Lease | null> {
    const dir = this.#options.shareDir;
    if (!dir || this.#disposed || process.platform === "win32") return null;
    const options = this.options(access);
    const target = `${access.user}@${access.host}`;
    const key = createHash("sha256").update([...options, target].join("\0")).digest("hex").slice(0, 12);
    let shared = this.#shared.get(key);
    const now = Date.now();
    if (shared?.state === "failed" && now - shared.since < SHARE_RETRY_MS) return null;
    const ended = shared?.state === "open" && !existsSync(shared.path);
    if (shared && (ended || shared.state === "failed" || (shared.users === 0 && now - shared.since > this.#idleMs - SHARE_MARGIN_MS))) {
      this.#retire(key, shared);
      shared = undefined;
    }
    if (!shared) {
      if (this.isLoginBackedOff(access)) return null;
      shared = this.#open(access, options, target, route(access), join(dir, `${key}-${++this.#count}`));
      this.#shared.set(key, shared);
    }
    if (shared.users >= SHARE_MAX_SESSIONS) return null;
    shared.users++;
    const releaseNow = (failed: boolean) => {
      shared.users = Math.max(0, shared.users - 1);
      shared.since = Date.now();
      if (failed) this.#retire(key, shared);
    };
    const finish = (failed: boolean, hold = false) => {
      if (!failed && hold && holdMs > 0 && shared.state === "open") {
        const timer = setTimeout(() => {
          shared.holdTimers.delete(timer);
          shared.users = Math.max(0, shared.users - 1);
          shared.since = Date.now();
        }, holdMs);
        timer.unref();
        shared.holdTimers.add(timer);
        return;
      }
      releaseNow(failed);
    };
    if (!(await this.#opened(shared, waitMs, signal))) {
      releaseNow(false);
      return null;
    }
    return { args: ["-o", "ControlMaster=no", "-o", `ControlPath=${shared.path}`], done: finish };
  }

  /** Whether `shared` opened within `waitMs`. A wait that ends sooner leaves it opening. */
  #opened(shared: Shared, waitMs?: number, signal?: AbortSignal): Promise<boolean> {
    if (!waitMs && !signal) return shared.opened;
    return new Promise((resolve) => {
      const done = (open: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        resolve(open);
      };
      const stop = () => done(false);
      const timer = waitMs ? setTimeout(stop, waitMs) : undefined;
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
      void shared.opened.then(done);
    });
  }

  #open(access: SshAccess, options: readonly string[], target: string, box: string, path: string): Shared {
    const persist = `${Math.ceil(this.#idleMs / 1000)}s`;
    const argv = [...options, "-o", "ControlMaster=yes", "-o", `ControlPath=${path}`, "-o", `ControlPersist=${persist}`, "-N", target];
    const backoff = this.#options.loginBackoff;
    const errPath = backoff ? `${path}.err` : null;
    const shared: Shared = {
      path,
      target,
      route: box,
      state: "opening",
      users: 0,
      holdTimers: new Set(),
      since: Date.now(),
      opened: new Promise<boolean>((resolve) => {
        let fd: number | null = null;
        if (errPath) {
          try {
            fd = openSync(errPath, "w", 0o600);
          } catch {
            fd = null;
          }
        }
        const child =
          fd !== null
            ? spawn(this.binary, argv, { stdio: ["ignore", "ignore", fd] })
            : startChild(this.binary, argv, { stdio: "ignore", site: "ssh master open" });
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            fd = null;
          }
        }
        const timer = setTimeout(() => child.kill("SIGKILL"), SHARE_START_TIMEOUT_MS);
        const settle = (open: boolean, exitCode: number | null = null) => {
          clearTimeout(timer);
          if (backoff) {
            let stderr = "";
            if (errPath) {
              try {
                stderr = readFileSync(errPath, "utf8");
              } catch {
                stderr = "";
              }
              try {
                unlinkSync(errPath);
              } catch {
                stderr = stderr;
              }
            }
            if (open) {
              backoff.recordSuccess(access);
              this.#options.onConnected?.(access);
            } else if (this.#shouldRecordLoginFailure(exitCode, stderr, true)) {
              backoff.recordRefusal(access, stderr);
            }
          } else if (open) {
            this.#options.onConnected?.(access);
          }
          if (shared.state === "opening") shared.state = open ? "open" : "failed";
          shared.since = Date.now();
          resolve(open);
        };
        child.on("error", () => settle(false, null));
        child.on("exit", (code) => settle(code === 0, code));
      }),
    };
    return shared;
  }

  #clearHoldTimers(shared: Shared): void {
    for (const timer of shared.holdTimers) clearTimeout(timer);
    shared.holdTimers.clear();
  }

  /** New commands stop using a shared connection. ssh closes it once its commands finish and it has been idle. */
  #retire(key: string, shared: Shared): void {
    if (this.#shared.get(key) === shared) this.#shared.delete(key);
    this.#clearHoldTimers(shared);
    if (shared.state === "failed") return;
    shared.state = "retired";
    this.#retired.add(shared);
    for (const old of this.#retired) if (!existsSync(old.path)) this.#retired.delete(old);
  }

  /** Closes a shared connection that opened, now. */
  #end(shared: Shared): Promise<void> {
    this.#clearHoldTimers(shared);
    return shared.opened.then((open) => (open ? this.#close(shared) : undefined));
  }

  /** Closes a shared connection now, and ends what runs on it. */
  #close(shared: Shared): Promise<void> {
    this.#clearHoldTimers(shared);
    shared.state = "retired";
    return new Promise((resolve) => {
      const child = startChild(this.binary, ["-o", `ControlPath=${shared.path}`, "-O", "exit", shared.target], { stdio: "ignore", site: "ssh master close" });
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      child.on("error", done);
      child.on("exit", done);
    });
  }

  retire(access: SshAccess): void {
    const box = route(access);
    for (const [key, shared] of this.#shared) {
      if (shared.route !== box) continue;
      this.#retire(key, shared);
    }
  }

  /** Closes the box's shared connections, retired ones too, as before it stops or goes. */
  async forget(access: SshAccess): Promise<void> {
    const box = route(access);
    const closing: Promise<void>[] = [];
    for (const [key, shared] of this.#shared) {
      if (shared.route !== box) continue;
      this.#shared.delete(key);
      closing.push(this.#end(shared));
    }
    for (const shared of this.#retired) {
      if (shared.route !== box) continue;
      this.#retired.delete(shared);
      closing.push(this.#end(shared));
    }
    await Promise.all(closing);
  }

  /** Closes every shared connection, retired ones too. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    const all = [...this.#shared.values(), ...this.#retired];
    this.#shared.clear();
    this.#retired.clear();
    await Promise.all(all.map((shared) => this.#end(shared)));
  }

  #holdAfterMarksMs(access: SshAccess, os: GuestOs = "linux"): number {
    if (os === "windows") return 0;
    const configured = this.#options.holdAfterMarksMs;
    const value = typeof configured === "function" ? configured(access, os) : configured;
    return value && value > 0 ? value : 0;
  }

  /** Runs `task` with a place on the box's shared connection, when there is one. */
  async #leased<T>(
    access: SshAccess,
    options: { timeoutMs?: number; signal?: AbortSignal; holdMs?: number },
    task: (share: readonly string[], direct: boolean, onMarked: () => void) => Promise<T>,
    failed: (result: T) => boolean,
    recordDirectError: (error: unknown) => void = (error) => this.#recordDirectError(access, error),
  ): Promise<T> {
    const lease = await this.#lease(access, options.timeoutMs, options.signal, options.holdMs ?? 0);
    if (!lease) this.#throwIfLoginBackedOff(access);
    let marked = false;
    const onMarked = () => {
      marked = true;
    };
    try {
      const result = await task(lease?.args ?? [], lease === null, onMarked);
      lease?.done(failed(result), marked);
      return result;
    } catch (error) {
      if (!lease) recordDirectError(error);
      lease?.done(retiresShared(error), marked);
      throw error;
    }
  }

  /**
   * The box user's login shell over `ssh -tt`, on the box's shared connection when there is one: a fresh connection's
   * handshake was most of the shell's first output (#916). The place on it is given back as the terminal closes.
   */
  async terminal(access: SshAccess, size: TerminalSize, signal?: AbortSignal): Promise<Terminal> {
    const lease = await this.#lease(access, undefined, signal);
    if (!lease) this.#throwIfLoginBackedOff(access);
    let terminal: Terminal;
    try {
      terminal = await openTerminal([this.binary, ...this.options(access), ...(lease?.args ?? []), "-tt", `${access.user}@${access.host}`], size, signal);
    } catch (error) {
      lease?.done(true);
      throw error;
    }
    if (!lease) return terminal;
    let given = false;
    const giveBack = () => {
      if (given) return;
      given = true;
      lease.done(false);
    };
    return {
      ...terminal,
      close: async () => {
        try {
          await terminal.close();
        } finally {
          giveBack();
        }
      },
    };
  }

  /** A route to `port` inside the box, carried by `ssh -W`. */
  /** A route to what a command on the host serves on its stdin and stdout, such as a unix socket through `nc -U`. */
  commandRoute(access: SshAccess, command: string): Route {
    this.#throwIfLoginBackedOff(access);
    const onExit =
      this.#options.loginBackoff || this.#options.onConnected
        ? (code: number | null, stderr: string) => this.#recordDirectResult(access, code, stderr, true)
        : undefined;
    return { type: "command", argv: [this.binary, ...this.args(access, command)], ...(onExit ? { onExit } : {}) };
  }

  route(access: SshAccess, port: number): Route {
    this.#throwIfLoginBackedOff(access);
    const onExit =
      this.#options.loginBackoff || this.#options.onConnected
        ? (code: number | null, stderr: string) => this.#recordDirectResult(access, code, stderr, true)
        : undefined;
    return {
      type: "command",
      argv: [this.binary, ...this.options(access), "-o", "ExitOnForwardFailure=yes", "-W", `127.0.0.1:${port}`, `${access.user}@${access.host}`],
      ...(onExit ? { onExit } : {}),
    };
  }

  /** Scripts for `os`: POSIX sh unless it is Windows. */
  #line(access: SshAccess, os: GuestOs = "linux", share: readonly string[] = [], onMarked?: () => void): CommandLine {
    const holdAfterMarksMs = this.#holdAfterMarksMs(access, os);
    return new CommandLine({
      argv: (script) => [this.binary, ...this.args(access, script, share)],
      error: (message, detail) => new SshError(message, detail),
      posix: os !== "windows",
      ...(holdAfterMarksMs > 0 ? { holdAfterMarksMs } : {}),
      ...(onMarked ? { onMarked } : {}),
    });
  }

  /** Runs `remoteCommand` with its stdin and stdout as the channel, over `ssh -T`, and in PowerShell on Windows, as run does. */
  async spawn(access: SshAccess, remoteCommand: string, signal?: AbortSignal, os?: GuestOs): Promise<ByteChannel> {
    this.#throwIfLoginBackedOff(access);
    const command = os === "windows" ? await this.#powershell(access, remoteCommand, { signal }) : remoteCommand;
    if (typeof command !== "string") throw new SshError(`The command could not start: ${command.stderr.trim() || `exit ${command.exitCode}`}`);
    const onExit =
      this.#options.loginBackoff || this.#options.onConnected
        ? (code: number | null, stderr: string) => this.#recordDirectResult(access, code, stderr, true)
        : undefined;
    return openRoute({ type: "command", argv: [this.binary, ...this.args(access, command)], ...(onExit ? { onExit } : {}) }, signal);
  }

  /** Runs `remoteCommand` in the box user's shell. It returns when that shell exits, even if it left something running. */
  async run(access: SshAccess, remoteCommand: string, options: RunOptions = {}, os?: GuestOs): Promise<RunResult> {
    const command = os === "windows" ? await this.#powershell(access, remoteCommand, options) : remoteCommand;
    if (typeof command !== "string") return command;
    return this.#leased(
      access,
      { ...options, holdMs: this.#holdAfterMarksMs(access, os) },
      async (share, direct, onMarked) => {
        let remoteRan = false;
        const result = await this.#line(access, os, share, () => {
          remoteRan = true;
          onMarked();
        }).run(command, options);
        if (direct) {
          if (remoteRan) this.#recordDirectResult(access, 0, "");
          else this.#recordDirectResult(access, result.exitCode, result.stderr, os !== "windows");
        }
        return result;
      },
      lost,
    );
  }

  /** Runs `remoteCommand` and passes its output on as it arrives. */
  async stream(access: SshAccess, remoteCommand: string, options: StreamOptions, os?: GuestOs): Promise<{ exitCode: number | null; timedOut: boolean }> {
    const command = os === "windows" ? await this.#powershell(access, remoteCommand, options) : remoteCommand;
    if (typeof command !== "string") {
      if (command.stderr) options.onOutput(Buffer.from(command.stderr), "stderr");
      return { exitCode: command.exitCode, timedOut: command.timedOut };
    }
    return this.#leased(
      access,
      { ...options, holdMs: this.#holdAfterMarksMs(access, os) },
      async (share, direct, onMarked) => {
        let stderrSample = "";
        let remoteRan = false;
        const wrappedOptions: StreamOptions = direct && this.#options.loginBackoff
          ? {
              ...options,
              onOutput: (chunk, from) => {
                if (from === "stderr" && stderrSample.length < 2048) stderrSample += Buffer.from(chunk).toString("utf8");
                options.onOutput(chunk, from);
              },
            }
          : options;
        const result = await this.#line(access, os, share, () => {
          remoteRan = true;
          onMarked();
        }).stream(command, wrappedOptions);
        if (direct) {
          if (remoteRan) this.#recordDirectResult(access, 0, "");
          else this.#recordDirectResult(access, result.exitCode, stderrSample, os !== "windows");
        }
        return result;
      },
      lost,
    );
  }

  /**
   * The command that runs a PowerShell script. One too long for Windows'
   * command line is first written to a file in the box, over stdin; when
   * that fails, its result stands for the script's.
   */
  async #powershell(access: SshAccess, script: string, options: { timeoutMs?: number; signal?: AbortSignal }): Promise<string | RunResult> {
    const command = powershellCommand(script);
    if (command.length <= COMMAND_LIMIT) return command;
    const name = stagedName();
    const staging = { stdin: Buffer.from(scriptText(script), "utf8"), timeoutMs: options.timeoutMs, signal: options.signal };
    const staged = await this.#leased(access, staging, (share) => this.#line(access, "windows", share).run(stageCommand(name), staging), lost);
    return staged.exitCode === 0 ? stagedCommand(name) : staged;
  }

  /** Writes `data` to `path` in the box, creating parent directories. On Windows, `mode` does not apply. */
  async writeFile(access: SshAccess, path: string, data: Uint8Array, options: { mode?: string; timeoutMs?: number; signal?: AbortSignal } = {}, os?: GuestOs): Promise<void> {
    const script = os === "windows" ? await this.#fileScript(access, writeFileScript(path), `write ${path}`, options) : undefined;
    return this.#leased(
      access,
      { ...options, holdMs: this.#holdAfterMarksMs(access, os) },
      async (share, direct, onMarked) => {
        await this.#line(access, os, share, onMarked).writeFile(path, data, { ...options, script });
        if (direct) this.#recordDirectResult(access, 0, "");
      },
      () => false,
    );
  }

  #readAttemptLimits(attempt: number, deadline: number, startedAt: number): {
    readonly timeoutMs: number;
    readonly firstByteMs: number;
    readonly stallMs: number;
    readonly stallAfterAgeMs?: number;
    readonly shortStallAgeMs?: number;
    readonly startedAt?: number;
    readonly afterStderrMarkMs: number;
  } {
    const configured = this.#options.readLimits;
    const retry = attempt > 0;
    const last = attempt >= READ_TRIES - 1;
    const remaining = Math.max(1, deadline - Date.now());
    const patientStallMs = configured?.finalStallMs ?? READ_FINAL_STALL_MS;
    return {
      timeoutMs: remaining,
      firstByteMs: retry ? (configured?.finalFirstByteMs ?? READ_FINAL_FIRST_BYTE_MS) : (configured?.firstByteMs ?? READ_FIRST_BYTE_MS),
      stallMs: retry ? patientStallMs : (configured?.stallMs ?? READ_STALL_MS),
      ...(!retry
        ? {
            stallAfterAgeMs: patientStallMs,
            shortStallAgeMs: configured?.shortStallAgeMs ?? READ_SHORT_STALL_AGE_MS,
            startedAt,
          }
        : {}),
      afterStderrMarkMs: last
        ? (configured?.finalAfterStderrMarkMs ?? READ_FINAL_AFTER_STDERR_MARK_MS)
        : (configured?.afterStderrMarkMs ?? READ_AFTER_STDERR_MARK_MS),
    };
  }

  #shouldRetryRead(access: SshAccess, error: unknown, usedShared: boolean): boolean {
    if (!(error instanceof SshError) || !error.failure) return false;
    if (this.isLoginBackedOff(access)) return false;
    const detail = error.failure;
    if (detail.kind === "stalled" || detail.kind === "incomplete") return true;
    if (detail.kind === "exit" && detail.exitCode === 255) {
      if (!sessionProven(detail)) {
        if (isLoginRefused(detail.stderr)) return false;
        if (!usedShared && this.#options.countAnyLoginFailure === true) return false;
      }
      return usedShared || detail.bytes > 0;
    }
    return false;
  }

  async #readWithRetries<T>(
    access: SshAccess,
    options: { timeoutMs?: number; signal?: AbortSignal },
    os: GuestOs | undefined,
    runAttempt: (
      share: readonly string[],
      limits: {
        readonly timeoutMs: number;
        readonly firstByteMs: number;
        readonly stallMs: number;
        readonly stallAfterAgeMs?: number;
        readonly shortStallAgeMs?: number;
        readonly startedAt?: number;
        readonly afterStderrMarkMs: number;
      },
      onMarked?: () => void,
    ) => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    const totalTimeoutMs = options.timeoutMs ?? this.#options.readLimits?.timeoutMs ?? READ_TIMEOUT_MS;
    const deadline = startedAt + totalTimeoutMs;
    const retryDelayMs = this.#options.readLimits?.retryDelayMs ?? READ_RETRY_DELAY_MS;
    for (let attempt = 0; attempt < READ_TRIES; attempt++) {
      options.signal?.throwIfAborted();
      const limits = this.#readAttemptLimits(attempt, deadline, startedAt);
      let usedShared = false;
      try {
        if (attempt === 0) {
          return await this.#leased(
            access,
            { timeoutMs: Math.min(limits.timeoutMs, limits.firstByteMs), signal: options.signal, holdMs: this.#holdAfterMarksMs(access, os) },
            async (share, direct, onMarked) => {
              usedShared = !direct;
              const value = await runAttempt(share, limits, onMarked);
              if (direct) this.#recordDirectResult(access, 0, "");
              return value;
            },
            () => false,
            (error) => this.#recordDirectReadError(access, error, os),
          );
        }
        this.#throwIfLoginBackedOff(access);
        try {
          const value = await runAttempt([], limits);
          this.#recordDirectResult(access, 0, "");
          return value;
        } catch (error) {
          this.#recordDirectReadError(access, error, os);
          throw error;
        }
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason;
        const hasMore = attempt + 1 < READ_TRIES && Date.now() < deadline;
        if (!hasMore || !this.#shouldRetryRead(access, error, usedShared)) throw error;
        const pauseMs = Math.min(retryDelayMs, Math.max(0, deadline - Date.now()));
        await sleepWithAbort(pauseMs, options.signal);
      }
    }
    throw new SshError("Read retries ended unexpectedly.");
  }

  /** Reads `path` from the box. Fails when it is larger than `maxBytes`. */
  async readFile(access: SshAccess, path: string, options: { maxBytes: number; timeoutMs?: number; signal?: AbortSignal }, os?: GuestOs): Promise<Buffer> {
    return this.#readWithRetries(access, options, os, async (share, limits, onMarked) => {
      const script = os === "windows" ? await this.#fileScript(access, readFileScript(path), `read ${path}`, { timeoutMs: limits.timeoutMs, signal: options.signal }) : undefined;
      return this.#line(access, os, share, onMarked).readFile(path, { ...options, ...limits, script });
    });
  }

  async writeFileSummed(access: SshAccess, path: string, data: Uint8Array, options: { timeoutMs?: number; signal?: AbortSignal } = {}, os?: GuestOs): Promise<FileSize | null> {
    if (os !== "windows") return null;
    const script = await this.#fileScript(access, writeFileSummedScript(path), `write ${path}`, options);
    const result = await this.#leased(access, options, (share) => this.#line(access, os, share).run(script, { stdin: data, timeoutMs: options.timeoutMs ?? 120_000, signal: options.signal }), () => false);
    if (result.exitCode !== 0) throw new SshError(failure(`write ${path}`, result));
    const sum = /([0-9a-f]{64}) (\d+)\s*$/.exec(result.stdout);
    if (!sum) throw new SshError(`Could not write ${path}: the box gave no size and SHA-256 for what it wrote.`);
    return { sha256: sum[1]!, bytes: Number(sum[2]) };
  }

  async readFileSummed(access: SshAccess, path: string, options: { maxBytes: number; timeoutMs?: number; signal?: AbortSignal }, os?: GuestOs): Promise<{ readonly data: Uint8Array; readonly sum: FileSize } | null> {
    if (os !== "windows") return null;
    return this.#readWithRetries(access, options, os, async (share, limits) => {
      const script = await this.#fileScript(access, readFileSummedScript(path), `read ${path}`, { timeoutMs: limits.timeoutMs, signal: options.signal });
      const output = await this.#line(access, os, share).readFile(path, { ...options, ...limits, maxBytes: options.maxBytes + SUM_TAIL_BYTES, script });
      const read = splitSummedRead(output);
      if (!read) {
        throw new SshError(`Could not read ${path}: the box gave no size and SHA-256 after it.`, {
          kind: "incomplete",
          exitCode: 0,
          bytes: output.length,
          stderr: "",
          remoteRan: true,
        });
      }
      if (read.data.length > options.maxBytes) {
        throw new SshError(`${path} is larger than ${options.maxBytes} bytes.`, {
          kind: "too_large",
          exitCode: 0,
          bytes: read.data.length,
          stderr: "",
          remoteRan: true,
        });
      }
      return read;
    });
  }

  /** The command for a Windows file copy's script, whose stdin or stdout is the file's bytes. */
  async #fileScript(access: SshAccess, script: string, action: string, options: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
    const command = await this.#powershell(access, script, options);
    if (typeof command !== "string") {
      throw new SshError(failure(action, command), {
        kind: command.timedOut ? "timed_out" : "exit",
        exitCode: command.exitCode,
        bytes: 0,
        stderr: command.stderr,
        remoteRan: false,
      });
    }
    return command;
  }

  async probe(access: SshAccess, signal?: AbortSignal, os?: GuestOs): Promise<boolean> {
    if (this.isLoginBackedOff(access)) return false;
    const result = await this.#line(access, os).run(PROBE, { timeoutMs: 5_000, signal });
    this.#recordDirectResult(access, result.exitCode, result.stderr, true);
    return result.exitCode === 0;
  }

  /**
   * True when the shell runs, on the box's shared connection, which this
   * opens. The connection costs a probe's handshake, and the box's next
   * commands skip theirs. Without one, it dials afresh as a probe does.
   */
  async answers(access: SshAccess, signal?: AbortSignal, os?: GuestOs): Promise<boolean> {
    if (this.isLoginBackedOff(access)) return false;
    try {
      return (await this.run(access, PROBE, { timeoutMs: 5_000, signal }, os)).exitCode === 0;
    } catch (error) {
      if (error instanceof SshError && this.isLoginBackedOff(access)) return false;
      throw error;
    }
  }
}

/**
 * Whether a command's connection may be gone: SSH's own failure, or a
 * timeout here. Where they can, callers have the box stop a command first,
 * so a timeout here mostly means the box stopped answering.
 */
function lost(result: { exitCode: number | null; timedOut: boolean }): boolean {
  return result.exitCode === 255 || result.timedOut;
}

export type SshAccessResolver = (signal?: AbortSignal) => Promise<SshAccess>;

export interface RenewedSshAccess {
  readonly access: SshAccess;
  readonly issuedAt: number;
  readonly until: number | null;
}

export class RenewingSshAccess {
  #current: RenewedSshAccess;
  readonly #renew: (signal?: AbortSignal) => Promise<RenewedSshAccess>;
  readonly #now: () => number;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #onReplace: ((previous: SshAccess, next: SshAccess) => Promise<void>) | undefined;
  readonly #shouldRenew: (() => boolean) | undefined;
  #inflight: Promise<SshAccess> | null = null;

  constructor(options: {
    readonly initial: RenewedSshAccess;
    readonly renew: (signal?: AbortSignal) => Promise<RenewedSshAccess>;
    readonly now?: () => number;
    readonly onError?: (error: unknown) => void;
    readonly onReplace?: (previous: SshAccess, next: SshAccess) => Promise<void>;
    readonly shouldRenew?: () => boolean;
  }) {
    this.#current = options.initial;
    this.#renew = options.renew;
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError;
    this.#onReplace = options.onReplace;
    this.#shouldRenew = options.shouldRenew;
  }

  get current(): SshAccess {
    return this.#current.access;
  }

  get until(): number | null {
    return this.#current.until;
  }

  needsRenewal(): boolean {
    if (this.#shouldRenew && !this.#shouldRenew()) return false;
    return this.#current.until !== null && certificateNeedsRenewal(this.#current.issuedAt, this.#current.until, this.#now());
  }

  update(next: RenewedSshAccess): void {
    this.#current = next;
  }

  async resolve(signal?: AbortSignal): Promise<SshAccess> {
    if (!this.needsRenewal()) return this.#current.access;
    if (!this.#inflight) {
      const previous = this.#current.access;
      const run = this.#renew(signal)
        .then(async (next) => {
          this.#current = next;
          if (this.#onReplace) await this.#onReplace(previous, next.access);
          return next.access;
        })
        .catch((error: unknown) => {
          if (this.#current.until !== null && this.#now() < this.#current.until) {
            this.#onError?.(error);
            return this.#current.access;
          }
          throw error;
        })
        .finally(() => {
          if (this.#inflight === run) this.#inflight = null;
        });
      this.#inflight = run;
    }
    return this.#inflight;
  }
}

export class SshTransport implements CommandTransport {
  readonly #sshSource: Ssh | (() => Ssh);
  readonly #access: SshAccess | SshAccessResolver;
  readonly #os: GuestOs;
  #lastHost: string;

  constructor(ssh: Ssh | (() => Ssh), access: SshAccess | SshAccessResolver, os: GuestOs) {
    this.#sshSource = ssh;
    this.#access = access;
    this.#os = os;
    this.#lastHost = typeof access === "function" ? "ssh" : access.host;
  }

  #ssh(): Ssh {
    return typeof this.#sshSource === "function" ? this.#sshSource() : this.#sshSource;
  }

  async #resolve(signal?: AbortSignal): Promise<SshAccess> {
    const resolved = typeof this.#access === "function" ? await this.#access(signal) : this.#access;
    this.#lastHost = resolved.host;
    return resolved;
  }

  async probe(signal?: AbortSignal): Promise<boolean> {
    const access = await this.#resolve(signal);
    return this.#ssh().probe(access, signal, this.#os);
  }

  async answers(signal?: AbortSignal): Promise<boolean> {
    const access = await this.#resolve(signal);
    return this.#ssh().answers(access, signal, this.#os);
  }

  #unreachable(): TransportError {
    return new TransportError("unreachable", `The box at ${this.#lastHost} did not answer on SSH.`);
  }

  async #reachable(exitCode: number | null, signal?: AbortSignal, access?: SshAccess): Promise<void> {
    if (exitCode !== 255) return;
    const current = access ?? (await this.#resolve(signal));
    const ssh = this.#ssh();
    const backoff = ssh.loginBackoffError(current);
    if (backoff) throw new TransportError("unreachable", backoff.message);
    if (!(await this.#answersAgain(signal))) {
      const afterProbe = this.#ssh().loginBackoffError(current);
      if (afterProbe) throw new TransportError("unreachable", afterProbe.message);
      throw this.#unreachable();
    }
  }

  /**
   * Whether the box answers a probe within the Ssh's lost wait, probing
   * every few seconds: a link that stalled answers again soon, and a box
   * that is gone does not.
   */
  async #answersAgain(signal?: AbortSignal): Promise<boolean> {
    const until = Date.now() + this.#ssh().lostWaitMs;
    for (;;) {
      const current = await this.#resolve(signal);
      const ssh = this.#ssh();
      if (ssh.isLoginBackedOff(current)) return false;
      if (await ssh.probe(current, signal, this.#os)) return true;
      if (ssh.isLoginBackedOff(current)) return false;
      const left = until - Date.now();
      if (left <= 0 || signal?.aborted) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(LOST_PROBE_GAP_MS, left));
        signal?.addEventListener("abort", done, { once: true });
        function done() {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        }
      });
    }
  }

  async run(script: string, options: RunOptions = {}): Promise<RunResult> {
    const access = await this.#resolve(options.signal);
    const ssh = this.#ssh();
    try {
      const result = await ssh.run(access, script, options, this.#os);
      await this.#reachable(result.exitCode, options.signal, access);
      return result;
    } catch (error) {
      if (error instanceof SshError && ssh.isLoginBackedOff(access)) throw new TransportError("unreachable", error.message);
      throw error;
    }
  }

  async stream(script: string, options: StreamOptions): Promise<{ exitCode: number | null; timedOut: boolean }> {
    const access = await this.#resolve(options.signal);
    const ssh = this.#ssh();
    try {
      const result = await ssh.stream(access, script, options, this.#os);
      await this.#reachable(result.exitCode, options.signal, access);
      return result;
    } catch (error) {
      if (error instanceof SshError && ssh.isLoginBackedOff(access)) throw new TransportError("unreachable", error.message);
      throw error;
    }
  }

  async writeFile(path: string, data: Uint8Array, options: { mode?: string; signal?: AbortSignal } = {}): Promise<void> {
    const access = await this.#resolve(options.signal);
    try {
      await this.#ssh().writeFile(access, path, data, options, this.#os);
    } catch (error) {
      if (error instanceof SshError && !(await this.#answersAgain(options.signal))) throw this.#unreachable();
      throw error;
    }
  }

  async readFile(path: string, options: { maxBytes: number; timeoutMs?: number; signal?: AbortSignal }): Promise<Uint8Array> {
    const access = await this.#resolve(options.signal);
    try {
      return await this.#ssh().readFile(access, path, options, this.#os);
    } catch (error) {
      if (error instanceof SshError && error.failure?.kind !== "too_large" && !/larger than/.test(error.message)) {
        const backoff = this.#ssh().loginBackoffError(access);
        if (backoff) throw new TransportError("unreachable", backoff.message);
        if (!(await this.#answersAgain(options.signal))) {
          const afterProbe = this.#ssh().loginBackoffError(access);
          if (afterProbe) throw new TransportError("unreachable", afterProbe.message);
          throw this.#unreachable();
        }
      }
      throw error;
    }
  }

  async writeFileSummed(path: string, data: Uint8Array, options: { signal?: AbortSignal } = {}): Promise<FileSize | null> {
    const access = await this.#resolve(options.signal);
    try {
      return await this.#ssh().writeFileSummed(access, path, data, options, this.#os);
    } catch (error) {
      if (error instanceof SshError && !(await this.#answersAgain(options.signal))) throw this.#unreachable();
      throw error;
    }
  }

  async readFileSummed(path: string, options: { maxBytes: number; timeoutMs?: number; signal?: AbortSignal }): Promise<{ readonly data: Uint8Array; readonly sum: FileSize } | null> {
    const access = await this.#resolve(options.signal);
    try {
      return await this.#ssh().readFileSummed(access, path, options, this.#os);
    } catch (error) {
      if (error instanceof SshError && error.failure?.kind !== "too_large" && !/larger than/.test(error.message)) {
        const backoff = this.#ssh().loginBackoffError(access);
        if (backoff) throw new TransportError("unreachable", backoff.message);
        if (!(await this.#answersAgain(options.signal))) {
          const afterProbe = this.#ssh().loginBackoffError(access);
          if (afterProbe) throw new TransportError("unreachable", afterProbe.message);
          throw this.#unreachable();
        }
      }
      throw error;
    }
  }

  async route(port: number, signal?: AbortSignal): Promise<Route> {
    const access = await this.#resolve(signal);
    return this.#ssh().route(access, port);
  }

  async spawn(script: string, signal?: AbortSignal): Promise<ByteChannel> {
    const access = await this.#resolve(signal);
    return this.#ssh().spawn(access, script, signal, this.#os);
  }

  async terminal(size: TerminalSize, signal?: AbortSignal): Promise<Terminal> {
    const access = await this.#resolve(signal);
    return this.#ssh().terminal(access, size, signal);
  }
}

/** A private key written to a 0600 file for `ssh -i`, and known_hosts files beside it. */
export class KeyFile {
  #dir: string | null = null;
  #shareDir: string | null = null;
  #path: string | null = null;
  #key: string | null = null;
  #disposed = false;

  #refuseOnceDisposed(): void {
    if (this.#disposed) throw new SshError("bb-box is stopping, so it opens no new SSH connection.");
  }

  async path(privateKey: string): Promise<string> {
    this.#refuseOnceDisposed();
    const key = privateKey.replace(/\r\n/g, "\n").trim() + "\n";
    if (this.#path && this.#key === key) return this.#path;
    if (!this.#dir) this.#dir = await makeTempFolder("bb-box-ssh-");
    const path = join(this.#dir, "id");
    await writeFile(path, key, { mode: 0o600 });
    this.#path = path;
    this.#key = key;
    return path;
  }

  async keyPath(name: string, privateKey: string): Promise<string> {
    this.#refuseOnceDisposed();
    const key = privateKey.replace(/\r\n/g, "\n").trim() + "\n";
    if (!this.#dir) this.#dir = await makeTempFolder("bb-box-ssh-");
    const path = join(this.#dir, `id-${name}`);
    await writeFile(path, key, { mode: 0o600 });
    return path;
  }

  async knownHosts(lines: readonly string[]): Promise<string> {
    this.#refuseOnceDisposed();
    const text = lines.map((line) => line.trim()).filter(Boolean).join("\n") + "\n";
    if (!this.#dir) this.#dir = await makeTempFolder("bb-box-ssh-");
    const path = join(this.#dir, `known_hosts-${createHash("sha256").update(text).digest("hex").slice(0, 16)}`);
    await writeFile(path, text, { mode: 0o600 });
    return path;
  }

  async namedKnownHosts(name: string, initialLines: readonly string[] = []): Promise<string> {
    this.#refuseOnceDisposed();
    if (!this.#dir) this.#dir = await makeTempFolder("bb-box-ssh-");
    const path = join(this.#dir, `known_hosts-${name}`);
    if (!existsSync(path)) {
      const text = initialLines.map((line) => line.trim()).filter(Boolean).join("\n");
      await writeFile(path, text ? `${text}\n` : "", { mode: 0o600 });
    }
    return path;
  }

  async certificate(certificateLine: string): Promise<string> {
    this.#refuseOnceDisposed();
    const text = certificateLine.trim() + "\n";
    if (!this.#dir) this.#dir = await makeTempFolder("bb-box-ssh-");
    const path = join(this.#dir, `cert-${createHash("sha256").update(text).digest("hex").slice(0, 16)}-cert.pub`);
    await writeFile(path, text, { mode: 0o600 });
    return path;
  }

  async remove(path: string | null | undefined): Promise<void> {
    if (!path || !this.#dir) return;
    if (!path.startsWith(`${this.#dir}/`)) return;
    await rm(path, { force: true }).catch(() => undefined);
  }

  /** A directory for shared connections' sockets. A socket's path must fit in about 100 bytes, so it is short. */
  async shareDir(): Promise<string> {
    this.#refuseOnceDisposed();
    this.#shareDir ??= await makeTempFolder("bb-box-cm-", shortTempBase());
    return this.#shareDir;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await Promise.all([this.#dir, this.#shareDir].filter((dir) => dir !== null).map((dir) => rm(dir, REMOVAL_RACING_SOCKETS)));
    this.#dir = this.#shareDir = this.#path = this.#key = null;
  }
}

export async function generateKeyPair(binary = "ssh-keygen", keyType: SshKeyType = "ssh-ed25519"): Promise<{ privateKey: string; publicKey: string }> {
  const dir = await mkdtemp(join(tmpdir(), "bb-box-keygen-"));
  try {
    const path = join(dir, "id");
    const typeArgs = keyType === "ssh-rsa" ? ["-t", "rsa", "-b", "3072"] : ["-t", "ed25519"];
    await new Promise<void>((resolve, reject) => {
      const child = spawn(binary, ["-q", ...typeArgs, "-N", "", "-C", "bb-box", "-f", path], { stdio: "ignore" });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new SshError(`ssh-keygen exited with ${code}.`))));
    });
    const [privateKey, publicKeyText] = await Promise.all([readFile(path, "utf8"), readFile(`${path}.pub`, "utf8")]);
    return { privateKey, publicKey: `${publicKeyText.trim().split(/\s+/).slice(0, 2).join(" ")} bb-box` };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * An OpenSSH private key in its usual form. Accepts a key pasted into a
 * one-line field, whose line breaks became spaces, and a base64-encoded key file.
 */
export function normalisePrivateKey(value: string): string | null {
  let key = value.trim();
  if (!key) return null;
  if (!key.includes("-----BEGIN")) {
    try {
      const decoded = Buffer.from(key, "base64").toString("utf8").trim();
      if (!decoded.startsWith("-----BEGIN")) return null;
      key = decoded;
    } catch {
      return null;
    }
  }
  const match = /^-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----([\s\S]*?)-----END \1-----$/.exec(key);
  if (!match) return null;
  const body = match[2]!.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/=]+$/.test(body)) return null;
  const lines = body.match(/.{1,70}/g) ?? [];
  return `-----BEGIN ${match[1]}-----\n${lines.join("\n")}\n-----END ${match[1]}-----\n`;
}

/** The public key for a private key file, for the template's authorized_keys. */
export function publicKey(keyPath: string, binary = "ssh-keygen"): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(binary, ["-y", "-f", keyPath], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 && out.trim() ? `${out.trim().split(/\s+/).slice(0, 2).join(" ")} bb-box` : null));
  });
}
