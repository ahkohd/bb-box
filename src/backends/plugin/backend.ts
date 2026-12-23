import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PRODUCT } from "../../brand.ts";
import { abortable } from "../../core/abortable.ts";
import { factsOnly } from "../../core/advice.ts";
import type { Tailnet } from "../../core/tailnet.ts";
import {
  KeyFile,
  LoginBackoff,
  MIN_CERTIFICATE_RENEWAL_LEAD_MS,
  RenewingSshAccess,
  Ssh,
  SshTransport,
  certificateNeedsRenewal,
  knownHostsEntries,
} from "../../transports/ssh.ts";
import { TransportError, type ByteChannel, type CommandTransport, type FileSize, type GuestOs, type Route, type RunOptions, type RunResult, type SshAccess, type StreamOptions, type Terminal, type TerminalSize } from "../../transports/types.ts";
import {
  MAC_CUA_SOCKET,
  MAC_TAILSCALE,
  joinGuestTailnet,
  leaveGuestTailnet,
  linuxTailscaleScript,
  prepareMacComputerUse,
  prepareMacDesktop,
  prepareMacZshenv,
} from "../mac-guest.ts";
import { MAC_VIDEO, macStreamCommand } from "../mac-stream.ts";
import { MacVmHelper, macVmHelperCommand } from "../mac-vm-helper.ts";
import { storedKeyPair } from "../ssh-key.ts";
import { CUA_VERSION } from "../tart/backend.ts";
import {
  AudienceError,
  BackendError,
  type AcquireHooks,
  type Backend,
  type BackendContext,
  type BoxGrants,
  type BoxIdentity,
  type BoxKind,
  type BoxTransports,
  type Capacity,
  type CommandCapability,
  type DoctorCheck,
  type DoctorReport,
  type GrantAnswer,
  type GrantRequest,
  type Guest,
  type GuestFact,
  type HeldGuest,
  type InstalledPluginState,
  type MachineSize,
  type MappedPresetSize,
  type PluginRpcAccess,
  type PowerState,
  type ReleaseHooks,
  type WithheldKind,
} from "../types.ts";
import type { PluginConfig } from "./config.ts";
import {
  MIN_PROVIDER_LEASE_MINUTES,
  PLUGIN_RPC_METHODS,
  PluginContractError,
  parseAcquire,
  parseCancel,
  parseDescribe,
  parseDoctor,
  parseExtend,
  parseList,
  parsePoll,
  parseRelease,
  parseRenew,
  pickPluginKeyType,
  type PluginDescribe,
  type PluginKeyType,
  type PluginKind,
  type PluginKindOffer,
  type PluginListedMachine,
  type PluginMachine,
  type PluginSizeOffer,
} from "./contract.ts";
import { PluginOwner } from "./owner.ts";

export const PLUGIN_GONE_REASON = "Its provider no longer lists this machine.";
export const UNRECORDED_GRACE_MS = 10 * 60_000;
export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const MAX_POLL_INTERVAL_MS = 30_000;
export const MIN_LEASE_MINUTES = MIN_PROVIDER_LEASE_MINUTES;
export const DEFAULT_LEASE_MINUTES = 60;
export const CERT_VALIDITY_SKEW_MS = 60_000;
export const MIN_CERTIFICATE_VALIDITY_MS = 10 * 60_000;
export const MIN_CERTIFICATE_VALIDITY_ON_ARRIVAL_MS = MIN_CERTIFICATE_VALIDITY_MS - CERT_VALIDITY_SKEW_MS;
export const DEFAULT_EXTEND_LEAD_MS = 15 * 60_000;
export const PLUGIN_SSH_CONNECT_TIMEOUT_SECONDS = 15;
export const MAX_ACQUIRE_REASON_LENGTH = 200;

const SSH_KEY_STORAGE = "ssh-key";
const DESCRIBE_STORAGE = "describe";
const RECORD_KEY_PREFIX = "record:";
const UNRECORDED_SEEN_STORAGE = "unrecorded-seen";
const JUMP_TOFU_STORAGE = "jump-tofu-keys";
const SSH_READY_TIMEOUT_MS = 5 * 60_000;
const SSH_POLL_MS = 2_000;
const RPC_RETRY_DELAY_MS = 2_000;
const LATE_RPC_CLEANUP_TIMEOUT_MS = 30_000;
const UPKEEP_RETRY_DELAY_MS = 30_000;
const UPKEEP_MAX_RETRY_DELAY_MS = 5 * 60_000;
const STALE_DEVICE_MS = 15 * 60_000;
const MIN_EXTEND_LEAD_MS = 10_000;
const DEFAULT_MIN_UPKEEP_DELAY_MS = 1_000;
const DEFAULT_MAC_HELPER_READY_TIMEOUT_MS = 60_000;
const MIB_PER_GIB = 1024;
const SSH_COMMAND: CommandCapability = { transport: "ssh", shell: "sh", admin: true, inDesktopSession: false, streaming: true };

class PluginUnavailableError extends Error {
  readonly status: string;

  constructor(pluginId: string, status: string) {
    super(`Provider plugin ${pluginId} is ${status}.`);
    this.name = "PluginUnavailableError";
    this.status = status;
  }
}

function pluginUnavailableStatus(error: unknown): string | null {
  const code = errorCodeOf(error);
  const message = errorMessageOf(error);
  if (code === "plugin_not_found" || /\bplugin "[^"]+" not found\b/i.test(message)) return "not installed";
  const runningMatch = /\bplugin "[^"]+" is not running(?:\s*\(status:\s*([a-z0-9_-]+)\))?/i.exec(message);
  if (code === "plugin_not_running" || runningMatch) {
    const codeStatus = code === "plugin_not_running" ? /\(status:\s*([a-z0-9_-]+)\)/i.exec(message)?.[1] : undefined;
    return (runningMatch?.[1] ?? codeStatus)?.toLowerCase() ?? "not running";
  }
  return null;
}

class QueueWaitLimitError extends Error {
  readonly lateTicket: string | undefined;
  readonly lateMachineRef: string | undefined;

  constructor(late: { readonly ticket?: string; readonly machineRef?: string } = {}) {
    super("queue wait limit reached");
    this.name = "QueueWaitLimitError";
    this.lateTicket = late.ticket;
    this.lateMachineRef = late.machineRef;
  }
}

interface JumpTofuEntry {
  readonly key: string;
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly pinned: boolean;
}

interface AllocationAccess {
  readonly key: string;
  readonly requestId: string;
  keyType: PluginKeyType;
  ssh: Ssh;
  readonly renewing: RenewingSshAccess;
  trackedFiles: string[];
}

interface StoredPluginRecord {
  readonly requestId: string;
  readonly boxId: string;
  readonly threadId: string;
  readonly name: string;
  readonly kind: PluginKind;
  readonly sizeName: string;
  readonly size: MachineSize;
  readonly createdAt: number;
  readonly usersMachine: boolean;
  readonly keyType?: PluginKeyType;
  readonly ticket: string | null;
  readonly ref: string | null;
  readonly machine: PluginMachine | null;
  readonly certIssuedAt: number | null;
  readonly leaseDurationMs?: number | null;
  readonly extendRefused?: boolean;
  readonly extendRefusedWhy?: "limit" | "refused";
}

export interface PluginBackendOptions {
  readonly rpc?: PluginRpcAccess;
  readonly sshBinary?: string;
  readonly sshConnectTimeoutSeconds?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly readyTimeoutMs?: number;
  readonly extendLeadMs?: number;
  readonly unrecordedGraceMs?: number;
  readonly scheduleUpkeep?: boolean;
  readonly minUpkeepDelayMs?: number;
  readonly schedule?: (fn: () => void, ms: number) => { clear(): void };
  readonly streamSource?: string;
  readonly zshenvScript?: string;
  readonly desktopScript?: string;
  readonly cuaScript?: string;
  readonly linuxTailscaleScript?: string;
  readonly macTailscaleScript?: string;
  readonly macHelper?: string;
  readonly macHelperReadyTimeoutMs?: number;
}

function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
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

class BackendDisposedError extends AudienceError {
  constructor(message: string, agentMessage: string) {
    super(message, agentMessage);
    this.name = "BackendDisposedError";
  }
}

function errorCodeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function publicKeyWithoutComment(line: string): string {
  return line.trim().split(/\s+/).slice(0, 2).join(" ");
}

function osOf(kind: PluginKind): GuestOs {
  return kind === "macos" || kind === "macos-desktop" ? "macos" : "linux";
}

function allocationKey(ref: string, requestId: string | null): string {
  return requestId ? `${ref}:${requestId}` : ref;
}

function sortedPluginSizes(offer: PluginKindOffer): readonly PluginSizeOffer[] {
  return offer.sizes
    .map((size, index) => ({ size, index }))
    .sort((a, b) => {
      if (a.size.memoryGiB !== b.size.memoryGiB) return a.size.memoryGiB - b.size.memoryGiB;
      if (a.size.cpus !== b.size.cpus) return a.size.cpus - b.size.cpus;
      const aDisk = a.size.diskGiB ?? 0;
      const bDisk = b.size.diskGiB ?? 0;
      if (aDisk !== bDisk) return aDisk - bDisk;
      return a.index - b.index;
    })
    .map(({ size }) => size);
}

export function largestPluginSize(offer: PluginKindOffer): PluginSizeOffer | null {
  const ordered = sortedPluginSizes(offer);
  return ordered.at(-1) ?? null;
}

function sizeFits(offer: PluginSizeOffer, asked: MachineSize): boolean {
  if (offer.memoryGiB * MIB_PER_GIB < asked.memoryMiB) return false;
  if (offer.cpus < asked.cores) return false;
  if (asked.diskGiB !== null && offer.diskGiB !== undefined && offer.diskGiB < asked.diskGiB) return false;
  return true;
}

export function pickPluginSize(
  offer: PluginKindOffer,
  asked: MachineSize,
  options: { readonly largest?: boolean } = {},
): PluginSizeOffer | null {
  const ordered = sortedPluginSizes(offer);
  if (!ordered.length) return null;
  if (options.largest) return ordered.at(-1)!;
  return ordered.find((size) => sizeFits(size, asked)) ?? ordered.at(-1)!;
}

function sizeOfOffer(offer: PluginSizeOffer): MachineSize {
  return {
    cores: offer.cpus,
    memoryMiB: offer.memoryGiB * MIB_PER_GIB,
    diskGiB: offer.diskGiB ?? null,
  };
}

export function formatAcquireReason(box: Pick<BoxIdentity, "kind" | "name" | "threadId" | "projectId" | "projectName">): string {
  const clean = (text: string) => text.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  const prefix = `${PRODUCT} ${box.kind} box ${clean(box.name)}, thread ${clean(box.threadId)}`;
  const rawProject = box.projectName?.trim() ? clean(box.projectName) : box.projectId?.trim() ? clean(box.projectId) : null;
  if (!rawProject) return prefix.slice(0, MAX_ACQUIRE_REASON_LENGTH);
  const head = `${prefix}, project `;
  const budget = MAX_ACQUIRE_REASON_LENGTH - head.length;
  if (budget <= 0) return prefix.slice(0, MAX_ACQUIRE_REASON_LENGTH);
  if (rawProject.length <= budget) return `${head}${rawProject}`;
  if (budget <= 3) return `${head}${rawProject.slice(0, budget)}`;
  return `${head}${rawProject.slice(0, budget - 3).trimEnd()}...`;
}

function formatClockUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(11, 16)} UTC`;
}

function queueWaitTimeoutWords(label: string, waitedSeconds: number, limitSeconds: number, ahead: number | undefined, note?: string | undefined): string {
  const parts = [`${label} did not supply a machine within ${waitedSeconds} s (wait limit ${limitSeconds} s).`];
  if (ahead !== undefined) parts.push(`Last queue position: ${ahead} ahead.`);
  if (note) parts.push(`Last provider note: ${note}.`);
  return parts.join(" ");
}

function assertCertificateValidity(machine: PluginMachine, nowMs: number, path: string): void {
  const cert = machine.ssh.certificate;
  if (!cert) return;
  const certUntil = Date.parse(cert.until);
  const machineUntil = Date.parse(machine.until);
  const runsToUntil = Number.isFinite(machineUntil) && Number.isFinite(certUntil) && certUntil === machineUntil;
  if (!Number.isFinite(certUntil) || (!runsToUntil && certUntil - nowMs < MIN_CERTIFICATE_VALIDITY_ON_ARRIVAL_MS)) {
    throw new PluginContractError(
      `Invalid provider response at ${path}.ssh.certificate.until: certificate must be valid for at least 10 minutes (9 minutes on arrival) or until machine.until.`,
    );
  }
}

function stripTrailingPeriod(text: string): string {
  return text.replace(/\.+$/, "");
}

function certificateRunsToUntil(record: StoredPluginRecord | null): boolean {
  const certUntil = record?.machine?.ssh.certificate?.until;
  const machineUntil = record?.machine?.until;
  if (!certUntil || !machineUntil) return false;
  const certMs = Date.parse(certUntil);
  const machineMs = Date.parse(machineUntil);
  return Number.isFinite(certMs) && Number.isFinite(machineMs) && certMs >= machineMs;
}

function switchingCommandTransport(
  allocation: AllocationAccess,
  os: GuestOs,
  checkUsable?: () => Promise<string | null>,
): CommandTransport & { answers(signal?: AbortSignal): Promise<boolean> } {
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    const blocked = checkUsable ? await checkUsable() : null;
    if (blocked) throw new TransportError("unreachable", blocked);
    return run();
  };
  const transport = new SshTransport(() => allocation.ssh, (signal) => allocation.renewing.resolve(signal), os);
  return {
    probe: async (signal) => ((checkUsable ? await checkUsable() : null) ? false : transport.probe(signal)),
    answers: async (signal) => ((checkUsable ? await checkUsable() : null) ? false : transport.answers(signal)),
    run: (script, options) => guard(() => transport.run(script, options)),
    stream: (script, options) => guard(() => transport.stream(script, options)),
    writeFile: (path, data, options) => guard(() => transport.writeFile(path, data, options)),
    readFile: (path, options) => guard(() => transport.readFile(path, options)),
    writeFileSummed: (path, data, options) => guard(() => transport.writeFileSummed(path, data, options)),
    readFileSummed: (path, options) => guard(() => transport.readFileSummed(path, options)),
    route: (port, signal) => guard(() => transport.route(port, signal)),
    spawn: (script, signal) => guard(() => transport.spawn(script, signal)),
    terminal: (size, signal) => guard(() => transport.terminal(size, signal)),
  };
}

function recordStorageKey(requestId: string): string {
  return `${RECORD_KEY_PREFIX}${requestId}`;
}

function jumpTofuKey(pluginId: string, host: string, port: number): string {
  return `${pluginId}\0${host}:${port}`;
}

function jumpTofuFileName(key: string): string {
  return `jump-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

function storedJumpTofuMap(raw: unknown): Record<string, string[]> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const result: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue;
    const clean = value.filter((line): line is string => typeof line === "string" && line.trim().length > 0);
    if (clean.length) result[key] = clean;
  }
  return result;
}

function accessTrackedFiles(access: SshAccess): string[] {
  const files: string[] = [];
  if (access.certificatePath) files.push(access.certificatePath);
  if (access.knownHostsPath && !access.knownHostsPath.includes("known_hosts-jump-")) files.push(access.knownHostsPath);
  if (access.jump?.knownHostsPath && !access.jump.knownHostsPath.includes("known_hosts-jump-")) files.push(access.jump.knownHostsPath);
  return [...new Set(files)];
}

function effectiveLeaseExtendLeadMs(leaseDurationMs: number | null | undefined, maxLeadMs: number): number {
  if (leaseDurationMs === null || leaseDurationMs === undefined || leaseDurationMs <= 0) return maxLeadMs;
  const halfLife = Math.floor(leaseDurationMs / 2);
  return Math.min(maxLeadMs, Math.max(MIN_EXTEND_LEAD_MS, halfLife));
}

function certificateRenewAtMs(issuedAt: number, untilMs: number): number {
  const life = untilMs - issuedAt;
  if (life <= 0) return untilMs;
  if (life <= MIN_CERTIFICATE_RENEWAL_LEAD_MS) return issuedAt + Math.max(1_000, Math.floor(life / 2));
  return untilMs - Math.max(Math.floor(life / 3), MIN_CERTIFICATE_RENEWAL_LEAD_MS);
}

export class PluginBackend implements Backend {
  readonly id: string;
  readonly nature = "virtual" as const;
  readonly goneReason = PLUGIN_GONE_REASON;
  readonly needsProjectName = true;
  readonly #config: PluginConfig;
  readonly #context: BackendContext;
  readonly #options: PluginBackendOptions;
  readonly #owner: PluginOwner;
  readonly #keyFile = new KeyFile();
  readonly #disposeController = new AbortController();
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #pollIntervalMs: number;
  readonly #extendLeadMs: number;
  readonly #unrecordedGraceMs: number;
  readonly #connectTimeoutSeconds: number;
  readonly #scheduleUpkeepEnabled: boolean;
  readonly #minUpkeepDelayMs: number;
  readonly #scheduleFn: (fn: () => void, ms: number) => { clear(): void };
  readonly #loginBackoff: LoginBackoff;
  readonly #allocations = new Map<string, AllocationAccess>();
  readonly #sshByType = new Map<PluginKeyType, Promise<{ readonly ssh: Ssh; readonly publicKey: string }>>();
  readonly #jumpTofuEntries = new Map<string, Promise<JumpTofuEntry>>();
  readonly #upkeepTimers = new Map<string, { clear(): void }>();
  readonly #upkeepRunning = new Set<string>();
  readonly #upkeepFailures = new Map<string, number>();
  readonly #certUnrenewable = new Set<string>();
  readonly #certRunsToUntil = new Set<string>();
  readonly #retainedCertFiles = new Map<string, number>();
  readonly #retainedCertTimers = new Map<string, { clear(): void }>();
  #pluginStatus: string | null = null;
  #unrecordedTurn: Promise<unknown> = Promise.resolve();
  #jumpTofuTurn: Promise<unknown> = Promise.resolve();
  #described: PluginDescribe | null = null;
  #macHelper: MacVmHelper | null = null;
  #describeLoad: Promise<void> | null = null;
  #coldDescribe: Promise<PluginDescribe | null> | null = null;
  #disposed = false;

  constructor(config: PluginConfig, context: BackendContext, options: PluginBackendOptions = {}) {
    this.#config = config;
    this.#context = context;
    this.#options = options;
    this.id = context.id;
    this.#owner = new PluginOwner(context.id, context.installId);
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? sleepFor;
    this.#pollIntervalMs = Math.min(MAX_POLL_INTERVAL_MS, Math.max(1, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS));
    this.#extendLeadMs = options.extendLeadMs ?? DEFAULT_EXTEND_LEAD_MS;
    this.#unrecordedGraceMs = options.unrecordedGraceMs ?? UNRECORDED_GRACE_MS;
    this.#connectTimeoutSeconds = options.sshConnectTimeoutSeconds ?? PLUGIN_SSH_CONNECT_TIMEOUT_SECONDS;
    this.#scheduleUpkeepEnabled = options.scheduleUpkeep ?? true;
    this.#minUpkeepDelayMs = options.minUpkeepDelayMs ?? DEFAULT_MIN_UPKEEP_DELAY_MS;
    this.#scheduleFn =
      options.schedule ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return { clear: () => clearTimeout(handle) };
      });
    this.#loginBackoff = new LoginBackoff(this.#now);
    this.#describeLoad = this.#loadInitialDescribe();
  }

  get label(): string {
    const base = this.#described?.label ?? `Plugin (${this.#config.pluginId})`;
    return this.#owner.name ? `${base} (${this.#owner.name})` : base;
  }

  #agentLabel(): string {
    const clean = factsOnly(this.label, "").replace(/\.+$/, "").trim();
    if (clean) return clean;
    const fallback = `Plugin (${this.#config.pluginId})`;
    return this.#owner.name ? `${fallback} (${this.#owner.name})` : fallback;
  }

  #startColdDescribe(): void {
    if (this.#disposed || this.#described || this.#coldDescribe || !(this.#options.rpc ?? this.#context.plugins)) return;
    const pending = this.#refreshDescribeNow(this.#disposeController.signal)
      .catch((error) => {
        if (!this.#disposed && !this.#disposeController.signal.aborted) {
          this.#context.logError(`describe ${this.label}`, error);
        }
        return null;
      })
      .finally(() => {
        if (this.#coldDescribe === pending) this.#coldDescribe = null;
      });
    this.#coldDescribe = pending;
  }

  async #loadInitialDescribe(): Promise<void> {
    try {
      const cached = await this.#context.storage.get<unknown>(DESCRIBE_STORAGE);
      if (cached !== undefined) {
        this.#described = parseDescribe(cached);
        this.#context.kindsChanged?.();
      }
    } catch {
      this.#described = null;
    }
    void this.#scheduleAllUpkeep();
    if (!this.#described) this.#startColdDescribe();
  }

  #rpc(): PluginRpcAccess {
    const rpc = this.#options.rpc ?? this.#context.plugins;
    if (!rpc) {
      throw new BackendError("unsupported", `Provider plugin ${this.#config.pluginId} cannot be reached because BB plugin RPC is not available.`);
    }
    return rpc;
  }

  unavailableReason(): string | null {
    if (!this.#pluginStatus || this.#pluginStatus === "running") return null;
    return `Provider plugin ${this.#config.pluginId} is ${this.#pluginStatus}.`;
  }

  #setPluginStatus(next: string): void {
    if (this.#disposed) return;
    const wasUnavailable = this.#pluginStatus !== null && this.#pluginStatus !== "running";
    const isUnavailable = next !== "running";
    if (this.#pluginStatus === next) return;
    this.#pluginStatus = next;
    if (wasUnavailable !== isUnavailable) this.#context.kindsChanged?.();
  }

  #disposedError(): BackendDisposedError {
    return new BackendDisposedError(
      `${this.label} was reloaded or stopped while acquiring this box.`,
      `${this.#agentLabel()} was reloaded or stopped while acquiring this box.`,
    );
  }

  async #sleepDuringAcquire(ms: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.#disposed) throw this.#disposedError();
    const combined = AbortSignal.any([signal, this.#disposeController.signal]);
    let onDispose!: () => void;
    const disposePromise = new Promise<never>((_resolve, reject) => {
      onDispose = () => reject(this.#disposedError());
      this.#disposeController.signal.addEventListener("abort", onDispose, { once: true });
    });
    try {
      await Promise.race([this.#sleep(ms, combined), disposePromise]);
      if (signal.aborted) throw signal.reason;
      if (this.#disposed) throw this.#disposedError();
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (this.#disposed) throw this.#disposedError();
      throw error;
    } finally {
      this.#disposeController.signal.removeEventListener("abort", onDispose);
    }
  }

  async #call<T>(method: string, input: unknown, parse: (raw: unknown) => T, signal?: AbortSignal): Promise<T> {
    let raw: unknown;
    try {
      raw = await this.#rpc().call(this.#config.pluginId, method, input, signal);
    } catch (error) {
      const status = pluginUnavailableStatus(error);
      if (status !== null && !signal?.aborted) {
        this.#context.logError(`${method} on ${this.label}`, error);
        this.#setPluginStatus(status);
        throw new PluginUnavailableError(this.#config.pluginId, status);
      }
      throw error;
    }
    this.#setPluginStatus("running");
    return parse(raw);
  }

  async #cleanupLateResponse(method: string, raw: unknown): Promise<void> {
    const obj = raw as { readonly ticket?: unknown; readonly state?: unknown; readonly machine?: { readonly ref?: unknown } } | null;
    if (method === PLUGIN_RPC_METHODS.acquire && typeof obj?.ticket === "string") {
      await this.#call(PLUGIN_RPC_METHODS.cancel, { ticket: obj.ticket }, parseCancel).catch((error) =>
        this.#context.logError(`cancel late ticket on ${this.label}`, error),
      );
    }
    if (method === PLUGIN_RPC_METHODS.poll && obj?.state === "ready" && typeof obj.machine?.ref === "string") {
      const ref = obj.machine.ref;
      await this.#call(PLUGIN_RPC_METHODS.release, { ref }, parseRelease).catch((error) =>
        this.#context.logError(`release late machine ${ref} on ${this.label}`, error),
      );
    }
  }

  async #callWithinDeadline<T>(
    method: string,
    input: unknown,
    parse: (raw: unknown) => T,
    waitDeadline: number,
    signal: AbortSignal,
  ): Promise<T> {
    signal.throwIfAborted();
    if (this.#disposed) throw this.#disposedError();
    const remaining = waitDeadline - this.#now();
    if (remaining <= 0) throw new QueueWaitLimitError();
    const rpcController = new AbortController();
    let timedOut = false;
    let delivered = false;
    let cleanedUp = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lateCleanupTimer: ReturnType<typeof setTimeout> | undefined;
    const clearLateCleanup = () => {
      if (lateCleanupTimer !== undefined) {
        clearTimeout(lateCleanupTimer);
        lateCleanupTimer = undefined;
      }
    };
    const rpcPromise = this.#call(method, input, parse, rpcController.signal);
    void rpcPromise.then(clearLateCleanup, clearLateCleanup);
    const attachLateCleanup = (reason: unknown) => {
      if (cleanedUp || delivered) return;
      cleanedUp = true;
      lateCleanupTimer = setTimeout(() => {
        rpcController.abort(reason);
      }, LATE_RPC_CLEANUP_TIMEOUT_MS);
      lateCleanupTimer.unref?.();
      void rpcPromise.then(
        (lateResult) => {
          if (!delivered) return this.#cleanupLateResponse(method, lateResult);
        },
        () => undefined,
      );
    };
    let onCallerAbort!: () => void;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onCallerAbort = () => {
        attachLateCleanup(signal.reason);
        reject(signal.reason);
      };
      signal.addEventListener("abort", onCallerAbort, { once: true });
    });
    let onDispose!: () => void;
    const disposePromise = new Promise<never>((_resolve, reject) => {
      onDispose = () => {
        const disposedError = this.#disposedError();
        attachLateCleanup(disposedError);
        reject(disposedError);
      };
      this.#disposeController.signal.addEventListener("abort", onDispose, { once: true });
    });
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        attachLateCleanup(new QueueWaitLimitError());
        reject(new QueueWaitLimitError());
      }, remaining);
      timer.unref?.();
    });
    try {
      const result = await Promise.race([rpcPromise, timeoutPromise, abortPromise, disposePromise]);
      if (signal.aborted) {
        if (!cleanedUp) {
          cleanedUp = true;
          void this.#cleanupLateResponse(method, result);
        }
        throw signal.reason;
      }
      if (this.#disposed) {
        if (!cleanedUp) {
          cleanedUp = true;
          void this.#cleanupLateResponse(method, result);
        }
        throw this.#disposedError();
      }
      if (timedOut || this.#now() >= waitDeadline) {
        const shouldCleanInCaller = !cleanedUp;
        cleanedUp = true;
        const raw = result as unknown as {
          readonly ticket?: unknown;
          readonly state?: unknown;
          readonly machine?: { readonly ref?: unknown };
        } | null;
        const lateTicket = shouldCleanInCaller && method === PLUGIN_RPC_METHODS.acquire && typeof raw?.ticket === "string" ? raw.ticket : undefined;
        const lateMachineRef =
          shouldCleanInCaller && method === PLUGIN_RPC_METHODS.poll && raw?.state === "ready" && typeof raw.machine?.ref === "string" ? raw.machine.ref : undefined;
        throw new QueueWaitLimitError({
          ...(lateTicket ? { ticket: lateTicket } : {}),
          ...(lateMachineRef ? { machineRef: lateMachineRef } : {}),
        });
      }
      delivered = true;
      return result;
    } catch (error) {
      if (error instanceof QueueWaitLimitError) throw error;
      if (signal.aborted) throw signal.reason;
      if (this.#disposed) throw this.#disposedError();
      if (timedOut) throw new QueueWaitLimitError();
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onCallerAbort);
      this.#disposeController.signal.removeEventListener("abort", onDispose);
    }
  }

  async #refreshDescribeNow(signal?: AbortSignal): Promise<PluginDescribe> {
    const previous = this.#described ? JSON.stringify(this.#described) : null;
    const described = await this.#call(PLUGIN_RPC_METHODS.describe, null, parseDescribe, signal);
    if (this.#disposed) return described;
    this.#described = described;
    await this.#context.storage.set(DESCRIBE_STORAGE, described);
    if (previous !== JSON.stringify(described)) this.#context.kindsChanged?.();
    return described;
  }

  async #refreshDescribe(signal?: AbortSignal): Promise<PluginDescribe> {
    if (this.#describeLoad) {
      await this.#describeLoad;
      this.#describeLoad = null;
    }
    return this.#refreshDescribeNow(signal);
  }

  async #ensureDescribe(signal?: AbortSignal): Promise<PluginDescribe> {
    if (this.#describeLoad) {
      await this.#describeLoad;
      this.#describeLoad = null;
    }
    if (this.#described) return this.#described;
    if (this.#coldDescribe) {
      const result = await abortable(this.#coldDescribe, signal);
      if (result) return result;
    }
    return this.#refreshDescribe(signal);
  }

  async refreshAvailability(signal?: AbortSignal): Promise<void> {
    const rpc = this.#options.rpc ?? this.#context.plugins;
    if (!rpc?.plugin) return;
    let installed: InstalledPluginState | null;
    try {
      installed = await rpc.plugin(this.#config.pluginId, signal);
    } catch {
      return;
    }
    if (!installed) this.#setPluginStatus("not installed");
    else if (!installed.enabled) this.#setPluginStatus("disabled");
    else if (installed.status !== "running") this.#setPluginStatus(installed.status);
    else {
      this.#setPluginStatus("running");
      if (!this.#described) this.#startColdDescribe();
    }
  }

  kinds(): readonly BoxKind[] {
    if (!this.#described || this.unavailableReason() !== null) return [];
    const readyTimeoutMs = this.#options.readyTimeoutMs ?? this.#config.waitLimitSeconds * 1000 + SSH_READY_TIMEOUT_MS;
    return this.#described.kinds.map((entry) => this.#boxKind(entry.kind, readyTimeoutMs));
  }

  async withheldKinds(kind: string, signal?: AbortSignal): Promise<readonly WithheldKind[]> {
    if (!this.#described?.kinds.some((entry) => entry.kind === kind)) return [];
    await this.refreshAvailability(signal);
    if (!this.#pluginStatus || this.#pluginStatus === "running") return [];
    return [{ kind, why: `${this.#config.pluginId} is ${this.#pluginStatus}.`, passing: true }];
  }

  #boxKind(kind: PluginKind, readyTimeoutMs: number): BoxKind {
    const provider = this.#agentLabel();
    if (kind === "linux") {
      return {
        id: "linux",
        label: "Linux",
        description: `A Linux box from ${provider}.`,
        requires: [],
        capabilities: { os: "linux", arch: "x86_64", gpu: false, features: [], command: SSH_COMMAND, displays: [], computerUse: null, enrol: true, device: null },
        readyTimeoutMs,
      };
    }
    if (kind === "linux-arm64") {
      return {
        id: "linux-arm64",
        label: "Linux on arm64",
        description: `A Linux on arm64 box from ${provider}.`,
        requires: [],
        capabilities: { os: "linux", arch: "arm64", gpu: false, features: [], command: SSH_COMMAND, displays: [], computerUse: null, enrol: true, device: null },
        readyTimeoutMs,
      };
    }
    if (kind === "macos") {
      return {
        id: "macos",
        label: "macOS",
        description: `A macOS box from ${provider}.`,
        requires: [],
        capabilities: { os: "macos", arch: "arm64", gpu: false, features: [], command: SSH_COMMAND, displays: [], computerUse: null, enrol: true, device: null },
        readyTimeoutMs,
      };
    }
    return {
      id: "macos-desktop",
      label: "macOS desktop",
      description: `A macOS desktop box from ${provider}.`,
      requires: [],
      capabilities: {
        os: "macos",
        arch: "arm64",
        gpu: false,
        features: [],
        command: SSH_COMMAND,
        displays: [MAC_VIDEO],
        computerUse: { driver: "cua", version: CUA_VERSION, socket: MAC_CUA_SOCKET },
        enrol: true,
        device: null,
      },
      readyTimeoutMs,
    };
  }

  largestBox(kind: string): MachineSize | null {
    const offer = this.#described?.kinds.find((entry) => entry.kind === kind);
    if (!offer) return null;
    const largest = largestPluginSize(offer);
    return largest ? sizeOfOffer(largest) : null;
  }

  presetSizes(
    kind: string,
    sizes: { readonly presets: Readonly<Record<"small" | "medium" | "large", MachineSize>>; readonly largest: MachineSize },
  ): readonly MappedPresetSize[] | null {
    const offer = this.#described?.kinds.find((entry) => entry.kind === kind);
    if (!offer || !offer.sizes.length) return null;
    const mapped: MappedPresetSize[] = [];
    for (const preset of ["small", "medium", "large"] as const) {
      const chosen = pickPluginSize(offer, sizes.presets[preset]);
      if (chosen) mapped.push({ preset, name: chosen.name, size: sizeOfOffer(chosen) });
    }
    const largest = pickPluginSize(offer, sizes.largest, { largest: true });
    if (largest) mapped.push({ preset: "largest", name: largest.name, size: sizeOfOffer(largest) });
    return mapped;
  }

  async capacity(
    kind: string,
    size: MachineSize,
    pending: readonly { readonly kind: string; readonly size: MachineSize }[],
    signal?: AbortSignal,
  ): Promise<Capacity> {
    let described: PluginDescribe;
    try {
      described = await this.#ensureDescribe(signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof PluginUnavailableError) {
        return { ok: false, message: error.message, agentMessage: error.message, warm: null, hosts: [{ host: this.label, ok: false, limits: [] }] };
      }
      return {
        ok: false,
        message: `${this.label} did not answer describe: ${errorMessageOf(error)}`,
        agentMessage: `${this.#agentLabel()} did not answer describe.`,
        warm: null,
        hosts: [{ host: this.label, ok: false, limits: [] }],
      };
    }
    const offer = described.kinds.find((entry) => entry.kind === kind);
    if (!offer) {
      return {
        ok: false,
        message: `${this.label} does not offer ${kind}.`,
        agentMessage: `${this.#agentLabel()} does not offer ${kind}.`,
        warm: null,
        hosts: [{ host: this.label, ok: false, limits: [] }],
      };
    }
    if (!pickPluginSize(offer, size)) {
      return {
        ok: false,
        message: `${this.label} offers no sizes for ${kind}.`,
        agentMessage: `${this.#agentLabel()} offers no sizes for ${kind}.`,
        warm: null,
        hosts: [{ host: this.label, ok: false, limits: [] }],
      };
    }
    let listed: readonly PluginListedMachine[];
    try {
      listed = (await this.#call(PLUGIN_RPC_METHODS.list, null, parseList, signal)).machines;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof PluginUnavailableError) {
        return { ok: false, message: error.message, agentMessage: error.message, warm: null, hosts: [{ host: this.label, ok: false, limits: [] }] };
      }
      return {
        ok: false,
        message: `${this.label} did not answer list: ${errorMessageOf(error)}`,
        agentMessage: `${this.#agentLabel()} did not answer list.`,
        warm: null,
        hosts: [{ host: this.label, ok: false, limits: [] }],
      };
    }
    const used = listed.length + pending.length;
    return {
      ok: true,
      message: null,
      warm: null,
      hosts: [{ host: this.label, ok: true, limits: [{ resource: "machines", used, total: null, reserve: 0, unit: "count" }] }],
    };
  }

  #leaseMinutes(described: PluginDescribe): number {
    const chosen = described.maxMinutes !== undefined ? Math.min(DEFAULT_LEASE_MINUTES, described.maxMinutes) : DEFAULT_LEASE_MINUTES;
    return Math.max(MIN_LEASE_MINUTES, chosen);
  }

  async #readRecord(requestId: string): Promise<StoredPluginRecord | null> {
    return (await this.#context.storage.get<StoredPluginRecord>(recordStorageKey(requestId))) ?? null;
  }

  async #readRecords(): Promise<Record<string, StoredPluginRecord>> {
    const keys = await this.#context.storage.list(RECORD_KEY_PREFIX);
    const records: Record<string, StoredPluginRecord> = {};
    for (const key of keys) {
      const record = await this.#context.storage.get<StoredPluginRecord>(key);
      if (record) records[record.requestId] = record;
    }
    return records;
  }

  #syncCertStatus(record: StoredPluginRecord): void {
    if (certificateRunsToUntil(record)) {
      this.#certRunsToUntil.add(record.requestId);
    } else {
      this.#certRunsToUntil.delete(record.requestId);
    }
  }

  #canRenewCertificate(requestId: string): boolean {
    return !this.#certUnrenewable.has(requestId) && !this.#certRunsToUntil.has(requestId);
  }

  async #saveRecord(record: StoredPluginRecord): Promise<void> {
    this.#syncCertStatus(record);
    await this.#context.storage.set(recordStorageKey(record.requestId), record);
  }

  async #deleteRecordByRequestId(requestId: string): Promise<void> {
    this.#clearBoxUpkeep(requestId);
    this.#upkeepFailures.delete(requestId);
    this.#certUnrenewable.delete(requestId);
    this.#certRunsToUntil.delete(requestId);
    await this.#context.storage.delete(recordStorageKey(requestId));
  }

  async #findRecordByRefOrRequest(ref: string, requestId?: string | null): Promise<StoredPluginRecord | null> {
    if (requestId) return this.#readRecord(requestId);
    const records = await this.#readRecords();
    for (const record of Object.values(records)) {
      if (record.ref === ref) return record;
    }
    return null;
  }

  #mutateUnrecordedSeen<T>(fn: (seen: Record<string, number>) => Promise<T> | T): Promise<T> {
    const turn = this.#unrecordedTurn.then(async () => {
      const seen = { ...((await this.#context.storage.get<Record<string, number>>(UNRECORDED_SEEN_STORAGE)) ?? {}) };
      const result = await fn(seen);
      await this.#context.storage.set(UNRECORDED_SEEN_STORAGE, seen);
      return result;
    });
    this.#unrecordedTurn = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  async acquire(box: BoxIdentity, previous: Guest | null, hooks: AcquireHooks, signal: AbortSignal): Promise<Guest> {
    signal.throwIfAborted();
    if (this.#disposed) throw this.#disposedError();
    const acquireSignal = AbortSignal.any([signal, this.#disposeController.signal]);
    const described = await this.#ensureDescribe(acquireSignal).catch((error) => {
      if (signal.aborted) throw signal.reason;
      if (this.#disposed) throw this.#disposedError();
      throw error;
    });
    if (signal.aborted) throw signal.reason;
    if (this.#disposed) throw this.#disposedError();
    const offer = described.kinds.find((entry) => entry.kind === box.kind);
    if (!offer) throw new BackendError("unsupported", `${this.label} does not offer ${box.kind}.`);
    const chosenSize = pickPluginSize(offer, box.size, { largest: box.largest === true });
    if (!chosenSize) {
      throw new BackendError("no_capacity", `${this.label} offers no sizes for ${box.kind}.`);
    }

    const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      try {
        return await run();
      } finally {
        hooks.timing(name, Math.round(performance.now() - started));
      }
    };

    const keyType = pickPluginKeyType(described.keyTypes);
    if (!keyType) {
      throw new BackendError("unsupported", `${this.label} offered no SSH key type ${PRODUCT} supports.`);
    }
    const requestId = typeof previous?.data?.requestId === "string" ? previous.data.requestId : randomUUID();
    const existing = await this.#readRecord(requestId);
    const baseRecord: StoredPluginRecord = {
      requestId,
      boxId: box.boxId,
      threadId: box.threadId,
      name: box.name,
      kind: offer.kind,
      sizeName: chosenSize.name,
      size: sizeOfOffer(chosenSize),
      createdAt: box.createdAt,
      usersMachine: box.usersMachine === true,
      keyType: existing?.keyType ?? keyType,
      ticket: existing?.ticket ?? null,
      ref: existing?.ref ?? null,
      machine: existing?.machine ?? null,
      certIssuedAt: existing?.certIssuedAt ?? null,
      leaseDurationMs: existing?.leaseDurationMs ?? null,
      extendRefused: existing?.extendRefused ?? false,
    };
    await this.#saveRecord(baseRecord);

    await hooks.claim({
      ref: previous?.ref ?? requestId,
      host: null,
      address: null,
      size: baseRecord.size,
      sizeName: baseRecord.sizeName,
      data: { box: box.boxId, requestId, install: this.#context.installId },
    });

    const { publicKey } = await this.#keysFor(baseRecord.keyType ?? keyType);
    const minutes = this.#leaseMinutes(described);
    const reason = formatAcquireReason(box);
    const waitStarted = this.#now();
    const waitLimitMs = this.#config.waitLimitSeconds * 1000;
    const waitDeadline = waitStarted + waitLimitMs;

    let ticket: string | null = baseRecord.ticket;
    let machine: PluginMachine | null = baseRecord.machine;
    let certIssuedAt: number | null = baseRecord.certIssuedAt;
    let leaseDurationMs: number | null = baseRecord.leaseDurationMs ?? null;
    let lastAhead: number | undefined;
    let lastNote: string | undefined;

    const cancelTicketBestEffort = async (specific?: string): Promise<void> => {
      const toCancel = specific ?? ticket;
      if (!toCancel) return;
      if (!specific) ticket = null;
      await this.#call(PLUGIN_RPC_METHODS.cancel, { ticket: toCancel }, parseCancel).catch((error) =>
        this.#context.logError(`cancel ticket on ${this.label}`, error),
      );
    };

    const failWaitLimit = (late: { readonly lateTicket?: string; readonly lateMachineRef?: string } = {}): never => {
      const waitedSeconds = Math.max(1, Math.round((this.#now() - waitStarted) / 1000));
      void cancelTicketBestEffort();
      if (late.lateTicket) void cancelTicketBestEffort(late.lateTicket);
      if (late.lateMachineRef) {
        void this.#call(PLUGIN_RPC_METHODS.release, { ref: late.lateMachineRef }, parseRelease).catch((error) =>
          this.#context.logError(`release late machine ${late.lateMachineRef} on ${this.label}`, error),
        );
      }
      throw new BackendError(
        "no_capacity",
        queueWaitTimeoutWords(this.label, waitedSeconds, this.#config.waitLimitSeconds, lastAhead, lastNote),
        queueWaitTimeoutWords(this.#agentLabel(), waitedSeconds, this.#config.waitLimitSeconds, lastAhead),
      );
    };

    try {
      await step("queue", async () => {
        while (!machine) {
          signal.throwIfAborted();
          if (this.#disposed) throw this.#disposedError();
          if (this.#now() >= waitDeadline) failWaitLimit();

          if (!ticket) {
            let acquired;
            try {
              acquired = await this.#callWithinDeadline(
                PLUGIN_RPC_METHODS.acquire,
                { requestId, kind: offer.kind, size: chosenSize.name, publicKey, reason, minutes },
                parseAcquire,
                waitDeadline,
                signal,
              );
            } catch (error) {
              if (error instanceof QueueWaitLimitError) {
                failWaitLimit({ lateTicket: error.lateTicket, lateMachineRef: error.lateMachineRef });
              }
              if (signal.aborted) throw signal.reason;
              if (this.#disposed || error instanceof BackendDisposedError) throw this.#disposedError();
              if (error instanceof PluginContractError || error instanceof PluginUnavailableError) throw error;
              const remaining = waitDeadline - this.#now();
              if (remaining <= 0) failWaitLimit();
              await this.#sleepDuringAcquire(Math.min(RPC_RETRY_DELAY_MS, remaining), signal);
              continue;
            }
            if ("refused" in acquired) {
              throw new BackendError("no_capacity", `${this.label} refused the request: ${acquired.refused}`, `${this.#agentLabel()} refused the request.`);
            }
            ticket = acquired.ticket;
            if (signal.aborted) throw signal.reason;
            if (this.#disposed) throw this.#disposedError();
            await this.#saveRecord({ ...baseRecord, ticket });
          }

          let polled;
          const pollSentAt = this.#now();
          try {
            polled = await this.#callWithinDeadline(PLUGIN_RPC_METHODS.poll, { ticket }, parsePoll, waitDeadline, signal);
          } catch (error) {
            if (error instanceof QueueWaitLimitError) {
              failWaitLimit({ lateTicket: error.lateTicket, lateMachineRef: error.lateMachineRef });
            }
            if (signal.aborted) throw signal.reason;
            if (this.#disposed || error instanceof BackendDisposedError) throw this.#disposedError();
            if (error instanceof PluginContractError || error instanceof PluginUnavailableError) throw error;
            const remaining = waitDeadline - this.#now();
            if (remaining <= 0) failWaitLimit();
            await this.#sleepDuringAcquire(Math.min(RPC_RETRY_DELAY_MS, remaining), signal);
            continue;
          }

          if (polled.state === "refused") {
            ticket = null;
            throw new BackendError("no_capacity", `${this.label} refused the request: ${polled.reason}`, `${this.#agentLabel()} refused the request.`);
          }
          if (polled.state === "unknown") {
            ticket = null;
            await this.#saveRecord({ ...baseRecord, ticket: null });
            continue;
          }
          if (polled.state === "ready") {
            if (this.#now() >= waitDeadline) failWaitLimit({ lateMachineRef: polled.machine.ref });
            const nowMs = this.#now();
            try {
              assertCertificateValidity(polled.machine, pollSentAt, "poll.machine");
            } catch (error) {
              await this.#call(PLUGIN_RPC_METHODS.release, { ref: polled.machine.ref }, parseRelease).catch((cause) =>
                this.#context.logError(`release ${polled.machine.ref} with short certificate`, cause),
              );
              throw error;
            }
            machine = polled.machine;
            if (signal.aborted) throw signal.reason;
            if (this.#disposed) throw this.#disposedError();
            const untilMs = Date.parse(machine.until);
            leaseDurationMs = Number.isFinite(untilMs) && untilMs > nowMs ? untilMs - nowMs : minutes * 60_000;
            certIssuedAt = machine.ssh.certificate ? nowMs : null;
            break;
          }

          if (polled.ahead !== undefined) lastAhead = polled.ahead;
          if (polled.note !== undefined) lastNote = polled.note;
          const waitedSeconds = Math.max(0, Math.round((this.#now() - waitStarted) / 1000));
          const queueParts = [...(lastAhead !== undefined ? [`${lastAhead} ahead`] : []), `waited ${waitedSeconds} s`];
          const agentWaitWords = `Waiting in ${this.#agentLabel()}'s queue (${queueParts.join(", ")}).`;
          const personWaitWords = `Waiting in ${this.label}'s queue (${queueParts.join(", ")})${lastNote ? `: ${lastNote}` : ""}.`;
          await hooks.waiting?.(personWaitWords, agentWaitWords);
          const remaining = waitDeadline - this.#now();
          if (remaining <= 0) failWaitLimit();
          await this.#sleepDuringAcquire(Math.min(this.#pollIntervalMs, remaining), signal);
        }
      });

      if (signal.aborted) throw signal.reason;
      if (this.#disposed) throw this.#disposedError();
      await hooks.waiting?.(null, null);
      const readyMachine = machine!;
      const readyRecord: StoredPluginRecord = {
        ...baseRecord,
        ticket,
        ref: readyMachine.ref,
        machine: readyMachine,
        certIssuedAt,
        leaseDurationMs,
        extendRefused: false,
      };
      await this.#saveRecord(readyRecord);

      const guest = this.#guestFromMachine(readyRecord, readyMachine);
      await hooks.claim(guest);
      await hooks.starting();

      const command = await this.#transportFor(readyRecord, readyMachine);
      const sshDeadline = this.#now() + (this.#options.readyTimeoutMs ?? SSH_READY_TIMEOUT_MS);
      await step("ssh", () => this.#waitForSsh(command, readyMachine.ref, sshDeadline, acquireSignal));
      await this.#syncJumpTofu();

      if (offer.kind === "macos" || offer.kind === "macos-desktop") {
        await step("shell", () =>
          prepareMacZshenv(command, `${this.label} machine ${readyMachine.ref}`, {
            ...(this.#options.zshenvScript !== undefined ? { zshenvScript: this.#options.zshenvScript } : {}),
            signal: acquireSignal,
          }),
        );
        if (described.grants === "tcc") {
          await step("grants", () => this.#readyMacGrants(command, readyMachine.ref, acquireSignal));
        }
        if (offer.kind === "macos-desktop") {
          await step("desktop", () =>
            prepareMacDesktop(command, `${this.label} machine ${readyMachine.ref}`, {
              writeTcc: described.grants === "tcc",
              ...(this.#options.desktopScript !== undefined ? { desktopScript: this.#options.desktopScript } : {}),
              ...(this.#options.streamSource !== undefined ? { streamSource: this.#options.streamSource } : {}),
              signal: acquireSignal,
            }),
          );
          await step("computer use", () =>
            prepareMacComputerUse(command, `${this.label} machine ${readyMachine.ref}`, {
              writeTcc: described.grants === "tcc",
              ...(this.#options.cuaScript !== undefined ? { cuaScript: this.#options.cuaScript } : {}),
              signal: acquireSignal,
            }),
          );
        }
      }

      const tailnet = this.#context.tailnet?.() ?? null;
      if (tailnet) {
        await step("tailnet", () => this.#joinTailnet(command, readyMachine.ref, box.name, offer.kind, tailnet, acquireSignal));
      }

      if (signal.aborted) throw signal.reason;
      if (this.#disposed) throw this.#disposedError();
      this.#scheduleBoxUpkeep(readyRecord);
      return guest;
    } catch (error) {
      if (machine) {
        await this.#call(PLUGIN_RPC_METHODS.release, { ref: machine.ref }, parseRelease).catch((cause) =>
          this.#context.logError(`release ${machine!.ref} after failed acquire`, cause),
        );
        await this.#forgetSsh(machine.ref, requestId);
      } else {
        await cancelTicketBestEffort();
      }
      await this.#deleteRecordByRequestId(requestId);
      if (signal.aborted) throw signal.reason;
      if (this.#disposed) throw this.#disposedError();
      throw error;
    }
  }

  #leaseEndedReason(record: StoredPluginRecord | null, listedUntilMs?: number): string | null {
    if (!record?.extendRefused) return null;
    const recordUntil = record.machine ? Date.parse(record.machine.until) : NaN;
    const untilMs = listedUntilMs !== undefined && Number.isFinite(listedUntilMs) ? listedUntilMs : recordUntil;
    if (!Number.isFinite(untilMs) || untilMs > this.#now()) return null;
    return `The lease for ${record.name} ended at ${formatClockUtc(untilMs)}.`;
  }

  #guestDetailsOf(
    record: StoredPluginRecord,
    machine: PluginMachine,
  ): Pick<Guest, "facts" | "endsAt" | "endsWhy"> & { readonly endedReason?: string } {
    const endsAt = Date.parse(machine.until);
    const endedReason = this.#leaseEndedReason(record, endsAt);
    const ended = endedReason !== null;
    const facts: GuestFact[] = [
      { label: "Provider machine", value: machine.name },
      ...(Number.isFinite(endsAt) ? [{ label: ended ? "Lease ended" : "Lease ends", value: formatClockUtc(endsAt) }] : []),
    ];
    return {
      facts,
      ...(record.extendRefused && Number.isFinite(endsAt) ? { endsAt, endsWhy: record.extendRefusedWhy ?? "limit" } : {}),
      ...(endedReason !== null ? { endedReason } : {}),
    };
  }

  #unusableReason(record: StoredPluginRecord | null): string | null {
    if (!record?.machine) return null;
    const leaseEnded = this.#leaseEndedReason(record);
    if (leaseEnded) return leaseEnded;
    const now = this.#now();
    const cert = record.machine.ssh.certificate;
    if (cert) {
      const certUntil = Date.parse(cert.until);
      if (Number.isFinite(certUntil) && certUntil <= now && !this.#canRenewCertificate(record.requestId)) {
        return `The certificate for ${record.name} expired at ${formatClockUtc(certUntil)}.`;
      }
    }
    return null;
  }

  async #checkUsableByRequest(requestId: string): Promise<string | null> {
    const record = await this.#readRecord(requestId);
    return this.#unusableReason(record);
  }

  #guestFromMachine(record: StoredPluginRecord, machine: PluginMachine): Guest {
    const { endedReason: _, ...details } = this.#guestDetailsOf(record, machine);
    return {
      ref: machine.ref,
      host: null,
      address: machine.ssh.host,
      size: record.size,
      sizeName: record.sizeName,
      data: { box: record.boxId, requestId: record.requestId, install: this.#context.installId },
      ...details,
    };
  }

  async guestDetails(guest: Guest): Promise<(Pick<Guest, "facts" | "endsAt" | "endsWhy"> & { readonly endedReason?: string }) | null> {
    if (this.#belongsToOtherInstall(guest)) return null;
    const requestId = typeof guest.data?.requestId === "string" ? guest.data.requestId : null;
    const record = await this.#findRecordByRefOrRequest(guest.ref, requestId);
    if (!record?.machine || record.ref !== guest.ref) return null;
    return this.#guestDetailsOf(record, record.machine);
  }

  #belongsToOtherInstall(guest: Guest): boolean {
    return typeof guest.data?.install === "string" && guest.data.install !== this.#context.installId;
  }

  async release(guest: Guest, hooks: ReleaseHooks, signal?: AbortSignal): Promise<void> {
    const started = performance.now();
    if (this.#belongsToOtherInstall(guest)) {
      hooks.timing("release", Math.round(performance.now() - started));
      return;
    }
    const requestId = typeof guest.data?.requestId === "string" ? guest.data.requestId : null;
    const record = await this.#findRecordByRefOrRequest(guest.ref, requestId);
    const refToRelease = record?.ref ?? guest.ref;

    if (record && !record.ref && record.ticket) {
      await this.#call(PLUGIN_RPC_METHODS.cancel, { ticket: record.ticket }, parseCancel, signal);
      await this.#deleteRecordByRequestId(record.requestId);
      hooks.timing("release", Math.round(performance.now() - started));
      return;
    }

    if (requestId) {
      const { machines } = await this.#call(PLUGIN_RPC_METHODS.list, null, parseList, signal);
      const occupant = machines.find((machine) => machine.ref === refToRelease);
      if (!occupant || occupant.requestId !== requestId) {
        await this.#forgetSsh(refToRelease, requestId);
        if (record) await this.#deleteRecordByRequestId(record.requestId);
        hooks.timing("release", Math.round(performance.now() - started));
        return;
      }
    }

    const tailnet = this.#context.tailnet?.() ?? null;
    if (record?.machine && tailnet) {
      const command = await this.#transportFor(record, record.machine).catch(() => null);
      if (command) await leaveGuestTailnet(command, signal);
      const hostname = this.#owner.tailnetHostname(record.name);
      for (const device of await tailnet.devices(signal).catch(() => [])) {
        if (device.hostname === hostname) await tailnet.removeDevice(device.id, signal).catch(() => undefined);
      }
    }
    await this.#call(PLUGIN_RPC_METHODS.release, { ref: refToRelease }, parseRelease, signal);
    await this.#forgetSsh(refToRelease, requestId);
    if (record) await this.#deleteRecordByRequestId(record.requestId);
    await this.#mutateUnrecordedSeen((seen) => {
      delete seen[refToRelease];
    });
    hooks.timing("release", Math.round(performance.now() - started));
  }

  async power(guest: Guest, signal?: AbortSignal): Promise<PowerState | null> {
    if (this.#belongsToOtherInstall(guest)) return null;
    const { machines } = await this.#call(PLUGIN_RPC_METHODS.list, null, parseList, signal);
    const requestId = typeof guest.data?.requestId === "string" ? guest.data.requestId : null;
    const found = machines.find((machine) => machine.ref === guest.ref && (requestId === null || machine.requestId === requestId));
    if (!found) return null;
    const record = await this.#findRecordByRefOrRequest(guest.ref, requestId);
    if (this.#leaseEndedReason(record, Date.parse(found.until))) return null;
    return found.state === "ending" ? "unknown" : "running";
  }

  async held(signal?: AbortSignal): Promise<HeldGuest[]> {
    const { machines } = await this.#call(PLUGIN_RPC_METHODS.list, null, parseList, signal);
    const records = await this.#readRecords();
    const now = this.#now();
    const listedRefs = new Set(machines.map((machine) => machine.ref));

    const result: HeldGuest[] = [];
    await this.#mutateUnrecordedSeen((seen) => {
      for (const ref of Object.keys(seen)) {
        if (!listedRefs.has(ref)) delete seen[ref];
      }

      for (const listed of machines) {
        const record = records[listed.requestId] ?? null;
        const leaseEnded = this.#leaseEndedReason(record, Date.parse(listed.until)) !== null;
        const power: PowerState = listed.state === "ending" || leaseEnded ? "unknown" : "running";
        if (record) {
          const guest = record.machine
            ? this.#guestFromMachine(record, { ...record.machine, until: listed.until })
            : {
                ref: listed.ref,
                host: null,
                address: null,
                size: record.size,
                sizeName: record.sizeName,
                data: { box: record.boxId, requestId: record.requestId, install: this.#context.installId },
                ...(record.extendRefused && Number.isFinite(Date.parse(listed.until))
                  ? { endsAt: Date.parse(listed.until), endsWhy: record.extendRefusedWhy ?? "limit" }
                  : {}),
              };
          result.push({
            ...guest,
            owner: {
              boxId: record.boxId,
              threadId: record.threadId,
              name: record.name,
              kind: record.kind,
              createdAt: record.createdAt,
              usersMachine: record.usersMachine,
            },
            power,
          });
          continue;
        }
        if (!(listed.ref in seen)) {
          seen[listed.ref] = now;
        }
        if (now - seen[listed.ref]! >= this.#unrecordedGraceMs) {
          result.push({
            ref: listed.ref,
            host: null,
            address: null,
            size: null,
            data: { requestId: listed.requestId },
            owner: null,
            power,
          });
        }
      }
    });

    return result;
  }

  async maintain(signal?: AbortSignal, recordedGuests?: ReadonlySet<string>): Promise<void> {
    await this.#syncJumpTofu();
    await this.#pruneRetainedCertFiles();
    const described = await this.#refreshDescribe(signal).catch((error) => {
      if (signal?.aborted) throw error;
      this.#context.logError(`describe ${this.label}`, error);
      return this.#described;
    });
    const { machines } = await this.#call(PLUGIN_RPC_METHODS.list, null, parseList, signal);
    const records = await this.#readRecords();
    const now = this.#now();
    const listedRefs = new Set(machines.map((machine) => machine.ref));
    const toReleaseUnrecorded: string[] = [];

    await this.#mutateUnrecordedSeen((seen) => {
      for (const ref of Object.keys(seen)) {
        if (!listedRefs.has(ref)) delete seen[ref];
      }
      for (const listed of machines) {
        if (records[listed.requestId]) continue;
        if (recordedGuests?.has(listed.ref)) continue;
        if (!(listed.ref in seen)) {
          seen[listed.ref] = now;
          continue;
        }
        if (now - seen[listed.ref]! >= this.#unrecordedGraceMs) {
          toReleaseUnrecorded.push(listed.ref);
          delete seen[listed.ref];
        }
      }
    });

    for (const ref of toReleaseUnrecorded) {
      signal?.throwIfAborted();
      await this.#call(PLUGIN_RPC_METHODS.release, { ref }, parseRelease, signal).catch((error) =>
        this.#context.logError(`release unrecorded machine ${ref} on ${this.label}`, error),
      );
    }

    const liveIds = new Set<string>();
    const extendMinutes = described ? this.#leaseMinutes(described) : DEFAULT_LEASE_MINUTES;
    for (const listed of machines) {
      signal?.throwIfAborted();
      const record = records[listed.requestId] ?? null;
      if (!record) continue;
      if (recordedGuests && !recordedGuests.has(listed.ref) && !recordedGuests.has(record.requestId)) continue;
      if (listed.state === "ending") continue;
      liveIds.add(record.requestId);
      await this.#maintainRecordedMachine(record.requestId, listed, extendMinutes, signal);
    }

    await this.#removeStaleTailnetDevices(machines, records, signal).catch((error) =>
      this.#context.logError(`remove ${this.label}'s leftover tailnet devices`, error),
    );
    await this.#scheduleAllUpkeep(liveIds);
  }

  async #maintainRecordedMachine(
    requestId: string,
    listed: PluginListedMachine,
    extendMinutes: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    let currentRecord = await this.#readRecord(requestId);
    if (!currentRecord || (currentRecord.ref && currentRecord.ref !== listed.ref)) return true;
    const now = this.#now();
    const untilMs = Date.parse(listed.until);
    const leadMs = effectiveLeaseExtendLeadMs(currentRecord.leaseDurationMs, this.#extendLeadMs);
    let transientFailure = false;

    if (currentRecord.machine && Number.isFinite(untilMs)) {
      const recordUntilMs = Date.parse(currentRecord.machine.until);
      if (!Number.isFinite(recordUntilMs) || untilMs > recordUntilMs) {
        const fresh = await this.#readRecord(requestId);
        if (!fresh?.machine || (fresh.ref && fresh.ref !== listed.ref)) return true;
        currentRecord = {
          ...fresh,
          machine: { ...fresh.machine, until: listed.until },
          leaseDurationMs: untilMs > now ? untilMs - now : fresh.leaseDurationMs,
          extendRefused: false,
        };
        this.#certUnrenewable.delete(currentRecord.requestId);
        await this.#saveRecord(currentRecord);
        this.#context.factsChanged?.();
      }
    }

    if (!currentRecord.extendRefused && Number.isFinite(untilMs) && untilMs - now <= leadMs) {
      try {
        const extended = await this.#call(PLUGIN_RPC_METHODS.extend, { ref: listed.ref, minutes: extendMinutes }, parseExtend, signal);
        const fresh = await this.#readRecord(requestId);
        if (!fresh || (fresh.ref && fresh.ref !== listed.ref)) return true;
        if ("refused" in extended) {
          this.#context.log?.(`${this.label} refused to extend ${listed.ref}: ${extended.refused}`);
          currentRecord = { ...fresh, extendRefused: true, extendRefusedWhy: "refused" };
          await this.#saveRecord(currentRecord);
          if (Number.isFinite(untilMs)) this.#context.guestEnding?.(currentRecord.boxId, currentRecord.threadId, untilMs, "refused");
          this.#context.factsChanged?.();
        } else if (fresh.machine) {
          const nextUntilMs = Date.parse(extended.until);
          const reachedMax = Number.isFinite(nextUntilMs) && Number.isFinite(untilMs) && nextUntilMs <= untilMs;
          currentRecord = {
            ...fresh,
            machine: { ...fresh.machine, until: extended.until },
            leaseDurationMs: Number.isFinite(nextUntilMs) && nextUntilMs > now ? nextUntilMs - now : extendMinutes * 60_000,
            extendRefused: reachedMax,
            ...(reachedMax ? { extendRefusedWhy: "limit" as const } : {}),
          };
          await this.#saveRecord(currentRecord);
          if (reachedMax && Number.isFinite(nextUntilMs)) {
            this.#context.log?.(`${this.label} lease for ${listed.ref} reached its maximum at ${extended.until}.`);
            this.#context.guestEnding?.(currentRecord.boxId, currentRecord.threadId, nextUntilMs, "limit");
          } else {
            this.#certUnrenewable.delete(currentRecord.requestId);
          }
          this.#context.factsChanged?.();
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        transientFailure = true;
        this.#context.logError(`extend ${listed.ref} on ${this.label}`, error);
      }
    }

    const latestBeforeCert = await this.#readRecord(requestId);
    if (!latestBeforeCert || (latestBeforeCert.ref && latestBeforeCert.ref !== listed.ref)) return !transientFailure;
    currentRecord = latestBeforeCert;
    this.#syncCertStatus(currentRecord);
    const cert = currentRecord.machine?.ssh.certificate;
    if (cert && currentRecord.certIssuedAt !== null && this.#canRenewCertificate(currentRecord.requestId)) {
      const certUntil = Date.parse(cert.until);
      if (Number.isFinite(certUntil) && certificateNeedsRenewal(currentRecord.certIssuedAt, certUntil, now)) {
        await this.#renewMachine(listed.ref, currentRecord.requestId, signal).catch((error) => {
          if (signal?.aborted) throw error;
          if (this.#certUnrenewable.has(currentRecord.requestId)) {
            this.#context.logError(`renew certificate for ${listed.ref} on ${this.label}`, error);
            return;
          }
          transientFailure = true;
          this.#context.logError(`renew certificate for ${listed.ref} on ${this.label}`, error);
        });
      }
    }
    return !transientFailure;
  }

  #clearBoxUpkeep(requestId: string): void {
    const existing = this.#upkeepTimers.get(requestId);
    if (!existing) return;
    existing.clear();
    this.#upkeepTimers.delete(requestId);
  }

  async #scheduleAllUpkeep(liveIds?: ReadonlySet<string>): Promise<void> {
    if (this.#disposed || !this.#scheduleUpkeepEnabled) return;
    const records = await this.#readRecords().catch(() => ({} as Record<string, StoredPluginRecord>));
    if (this.#disposed) return;
    const allowedIds = liveIds ?? new Set(Object.keys(records));
    for (const requestId of [...this.#upkeepTimers.keys()]) {
      if (!allowedIds.has(requestId)) this.#clearBoxUpkeep(requestId);
    }
    for (const record of Object.values(records)) {
      if (!allowedIds.has(record.requestId)) continue;
      this.#scheduleBoxUpkeep(record);
    }
  }

  #scheduleBoxUpkeep(record: StoredPluginRecord, retryAfterFailure = false): void {
    if (this.#disposed || !this.#scheduleUpkeepEnabled) return;
    this.#clearBoxUpkeep(record.requestId);
    if (!record.ref || !record.machine) return;
    const now = this.#now();
    const untilMs = Date.parse(record.machine.until);
    if (record.extendRefused && Number.isFinite(untilMs) && untilMs <= now) return;
    let earliest: number | null = null;
    if (!record.extendRefused && Number.isFinite(untilMs)) {
      const leadMs = effectiveLeaseExtendLeadMs(record.leaseDurationMs, this.#extendLeadMs);
      const extendAt = untilMs - leadMs;
      earliest = earliest === null ? extendAt : Math.min(earliest, extendAt);
    }
    this.#syncCertStatus(record);
    const cert = record.machine.ssh.certificate;
    if (cert && record.certIssuedAt !== null && this.#canRenewCertificate(record.requestId)) {
      const certUntil = Date.parse(cert.until);
      if (Number.isFinite(certUntil)) {
        const renewAt = certificateRenewAtMs(record.certIssuedAt, certUntil);
        earliest = earliest === null ? renewAt : Math.min(earliest, renewAt);
      }
    }
    if (earliest === null) return;
    let delay: number;
    if (retryAfterFailure) {
      const failures = (this.#upkeepFailures.get(record.requestId) ?? 0) + 1;
      this.#upkeepFailures.set(record.requestId, failures);
      delay = Math.min(UPKEEP_MAX_RETRY_DELAY_MS, UPKEEP_RETRY_DELAY_MS * 2 ** (failures - 1));
    } else {
      this.#upkeepFailures.delete(record.requestId);
      delay = Math.max(this.#minUpkeepDelayMs, earliest - now);
    }
    const requestId = record.requestId;
    const timer = this.#scheduleFn(() => {
      this.#upkeepTimers.delete(requestId);
      void this.#runBoxUpkeep(requestId);
    }, delay);
    this.#upkeepTimers.set(requestId, timer);
  }

  async #runBoxUpkeep(requestId: string): Promise<void> {
    if (this.#disposed || this.#upkeepRunning.has(requestId)) return;
    this.#upkeepRunning.add(requestId);
    let ok = true;
    let keepScheduling = true;
    try {
      const record = await this.#readRecord(requestId);
      if (!record?.ref || !record.machine) {
        keepScheduling = false;
        return;
      }
      const { machines } = await this.#call(PLUGIN_RPC_METHODS.list, null, parseList);
      const listed = machines.find((entry) => entry.requestId === requestId && entry.ref === record.ref);
      if (!listed || listed.state === "ending") {
        keepScheduling = false;
        this.#upkeepFailures.delete(requestId);
        return;
      }
      const extendMinutes = this.#described ? this.#leaseMinutes(this.#described) : DEFAULT_LEASE_MINUTES;
      ok = await this.#maintainRecordedMachine(requestId, listed, extendMinutes);
    } catch (error) {
      ok = false;
      if (!this.#disposed) this.#context.logError(`scheduled upkeep on ${this.label}`, error);
    } finally {
      this.#upkeepRunning.delete(requestId);
      if (keepScheduling && !this.#disposed) {
        const latest = await this.#readRecord(requestId).catch(() => null);
        if (latest) this.#scheduleBoxUpkeep(latest, !ok);
      } else {
        this.#clearBoxUpkeep(requestId);
      }
    }
  }

  async #removeStaleTailnetDevices(
    machines: readonly PluginListedMachine[],
    records: Readonly<Record<string, StoredPluginRecord>>,
    signal?: AbortSignal,
  ): Promise<void> {
    const tailnet = this.#context.tailnet?.();
    if (!tailnet) return;
    const live = new Set<string>();
    for (const listed of machines) {
      const record = records[listed.requestId];
      live.add(this.#owner.tailnetHostname(record?.name ?? listed.ref));
    }
    for (const device of await tailnet.devices(signal)) {
      if (!this.#owner.holdsTailnetHostname(device.hostname) || live.has(device.hostname)) continue;
      if (device.lastSeen !== null && this.#now() - device.lastSeen < STALE_DEVICE_MS) continue;
      await tailnet.removeDevice(device.id, signal);
      this.#context.log?.(`Removed tailnet device ${device.hostname}, whose ${this.label} machine is gone.`);
    }
  }

  async transports(guest: Guest, kind: string): Promise<BoxTransports> {
    if (this.#belongsToOtherInstall(guest)) throw new BackendError("gone", this.goneReason);
    const requestId = typeof guest.data?.requestId === "string" ? guest.data.requestId : null;
    const record = await this.#findRecordByRefOrRequest(guest.ref, requestId);
    if (!record?.machine || record.ref !== guest.ref) throw new BackendError("gone", this.goneReason);
    const allocation = await this.#allocationFor(record, record.machine);
    const os = osOf(record.kind);
    const command = switchingCommandTransport(allocation, os, () => this.#checkUsableByRequest(record.requestId));
    const displays =
      kind === "macos-desktop"
        ? [
            {
              ...MAC_VIDEO,
              label: "Desktop, as video",
              open: async (signal?: AbortSignal) => {
                const blocked = await this.#checkUsableByRequest(record.requestId);
                if (blocked) throw new BackendError("gone", blocked);
                const access = await allocation.renewing.resolve(signal);
                return {
                  route: allocation.ssh.commandRoute(access, macStreamCommand()),
                  auth: { type: "none" as const },
                };
              },
            },
          ]
        : [];
    return { command, displays, access: { ssh: allocation.renewing.current, dockerHost: null } };
  }

  async grant(guest: Guest, request: GrantRequest, signal?: AbortSignal): Promise<GrantAnswer> {
    const described = await this.#ensureDescribe(signal);
    const requestId = typeof guest.data?.requestId === "string" ? guest.data.requestId : null;
    const record = await this.#findRecordByRefOrRequest(guest.ref, requestId);
    if (!record?.machine || record.ref !== guest.ref) throw new BackendError("gone", this.goneReason);
    if (osOf(record.kind) !== "macos") {
      throw new BackendError("unsupported", `Only a macOS box has macOS permissions to grant: ${guest.ref} runs Linux.`);
    }
    if (described.grants !== "tcc") {
      throw new BackendError("unsupported", `${this.label} does not allow writing macOS permission rows (grants is "none").`);
    }
    const command = await this.#transportFor(record, record.machine);
    return this.#helper().grant(command, `${this.label} machine ${record.machine.ref}`, this.#context.installId, record.boxId, request, signal);
  }

  async grants(guest: Guest, signal?: AbortSignal): Promise<BoxGrants | null> {
    const described = await this.#ensureDescribe(signal).catch(() => this.#described);
    const requestId = typeof guest.data?.requestId === "string" ? guest.data.requestId : null;
    const record = await this.#findRecordByRefOrRequest(guest.ref, requestId);
    if (!record?.machine || record.ref !== guest.ref || osOf(record.kind) !== "macos") return null;
    if (described?.grants === "none") {
      return { blockedBy: "provider-disabled", signingIdentity: null, grants: [] };
    }
    const command = await this.#transportFor(record, record.machine);
    return (await this.#helper().grants(command, signal))?.grants ?? null;
  }

  async doctor(signal?: AbortSignal): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];
    const notes: string[] = [];
    const rpc = this.#options.rpc ?? this.#context.plugins;

    if (!rpc) {
      checks.push({
        id: "plugin.installed",
        name: "Provider plugin",
        status: "fail",
        detail: `BB plugin RPC is not available, so ${PRODUCT} cannot reach plugin "${this.#config.pluginId}".`,
        fix: `Run ${PRODUCT} inside BB with plugin "${this.#config.pluginId}" installed and enabled.`,
      });
      checks.push({
        id: "plugin.contract",
        name: "Provider contract",
        status: "skipped",
        detail: "Skipped because the provider plugin could not be reached.",
        fix: null,
      });
      return { ok: false, summary: `Provider plugin "${this.#config.pluginId}" is unreachable.`, checks, notes };
    }

    let pluginReady = true;
    if (rpc.plugin) {
      try {
        const installed = await rpc.plugin(this.#config.pluginId, signal);
        if (!installed) {
          pluginReady = false;
          checks.push({
            id: "plugin.installed",
            name: "Provider plugin",
            status: "fail",
            detail: `Plugin "${this.#config.pluginId}" is not installed in BB.`,
            fix: `Install plugin "${this.#config.pluginId}" in BB, or change the provider plugin ID in ${PRODUCT}'s settings.`,
          });
        } else if (!installed.enabled || installed.status !== "running") {
          pluginReady = false;
          checks.push({
            id: "plugin.installed",
            name: "Provider plugin",
            status: "fail",
            detail: `Plugin "${this.#config.pluginId}" is ${installed.enabled ? installed.status : "disabled"}${installed.statusDetail ? `: ${installed.statusDetail}` : ""}.`,
            fix: `Enable and start plugin "${this.#config.pluginId}" in BB.`,
          });
        } else {
          checks.push({
            id: "plugin.installed",
            name: "Provider plugin",
            status: "ok",
            detail: `Plugin "${this.#config.pluginId}" is installed and running.`,
            fix: null,
          });
        }
      } catch (error) {
        pluginReady = false;
        checks.push({
          id: "plugin.installed",
          name: "Provider plugin",
          status: "fail",
          detail: `Could not inspect plugin "${this.#config.pluginId}": ${errorMessageOf(error)}`,
          fix: `Check that plugin "${this.#config.pluginId}" is installed and running in BB.`,
        });
      }
    }

    if (!pluginReady) {
      checks.push({
        id: "plugin.contract",
        name: "Provider contract",
        status: "skipped",
        detail: "Skipped because the provider plugin is not running.",
        fix: null,
      });
      return { ok: false, summary: `Provider plugin "${this.#config.pluginId}" is not running.`, checks, notes };
    }

    let described: PluginDescribe | null = null;
    try {
      described = await this.#refreshDescribe(signal);
      if (!rpc.plugin) {
        checks.push({
          id: "plugin.installed",
          name: "Provider plugin",
          status: "ok",
          detail: `Plugin "${this.#config.pluginId}" answers RPC calls.`,
          fix: null,
        });
      }
      const offered = described.kinds.map((entry) => entry.kind).join(", ") || "none";
      checks.push({
        id: "plugin.contract",
        name: "Provider contract",
        status: "ok",
        detail: `${described.label} implements contract v1; offers ${offered}; key types: ${described.keyTypes.join(", ")}; macOS grants: ${described.grants}.`,
        fix: null,
      });
    } catch (error) {
      const code = errorCodeOf(error);
      if (!rpc.plugin) {
        const missing = code === "plugin_not_found" || code === "plugin_not_running";
        checks.push({
          id: "plugin.installed",
          name: "Provider plugin",
          status: missing ? "fail" : "ok",
          detail: missing ? `Plugin "${this.#config.pluginId}" is not installed or not running (${code}).` : `Plugin "${this.#config.pluginId}" answered RPC.`,
          fix: missing ? `Install and enable plugin "${this.#config.pluginId}" in BB.` : null,
        });
      }
      checks.push({
        id: "plugin.contract",
        name: "Provider contract",
        status: "fail",
        detail: errorMessageOf(error),
        fix: `Update plugin "${this.#config.pluginId}" so ${PLUGIN_RPC_METHODS.describe} returns a valid contract v1 answer.`,
      });
      return { ok: false, summary: `${this.label} failed its contract check.`, checks, notes };
    }

    try {
      const providerDoctor = await this.#call(PLUGIN_RPC_METHODS.doctor, null, parseDoctor, signal);
      for (const check of providerDoctor.checks) {
        checks.push({
          id: `plugin.check.${check.id}`,
          name: check.name,
          status: check.status,
          detail: check.detail,
          fix: null,
        });
      }
    } catch (error) {
      checks.push({
        id: "plugin.doctor",
        name: "Provider checks",
        status: "fail",
        detail: errorMessageOf(error),
        fix: `Check plugin "${this.#config.pluginId}" logs; ${PLUGIN_RPC_METHODS.doctor} did not return valid checks.`,
      });
    }

    const failing = checks.some((check) => check.status === "fail");
    return {
      ok: !failing,
      summary: failing ? `${described.label} reported failing checks.` : `${described.label} (contract v1) is ready.`,
      checks,
      notes,
    };
  }

  async #buildSshAccess(machine: PluginMachine, requestId: string | null = null): Promise<SshAccess> {
    const certPath = machine.ssh.certificate ? await this.#keyFile.certificate(machine.ssh.certificate.text) : undefined;
    const targetLines = knownHostsEntries(machine.ssh);
    const jump = machine.ssh.jump;

    let knownHostsPath: string;
    let jumpAccess: SshAccess | undefined;
    if (jump) {
      const jumpLines = knownHostsEntries(jump);
      if (jumpLines.length > 0) {
        knownHostsPath = await this.#keyFile.knownHosts([...targetLines, ...jumpLines]);
        jumpAccess = {
          host: jump.host,
          port: jump.port,
          user: jump.user,
          hostKeys: jumpLines,
          ...(jump.hostAuthorities?.length ? { hostAuthorities: jump.hostAuthorities } : {}),
          hostKeyChecking: "yes",
          knownHostsPath,
          publicKeyOnly: true,
          connectTimeoutSeconds: this.#connectTimeoutSeconds,
          ...(certPath ? { certificatePath: certPath } : {}),
        };
      } else {
        knownHostsPath = await this.#keyFile.knownHosts(targetLines);
        const tofu = await this.#jumpTofuEntry(jump.host, jump.port);
        jumpAccess = {
          host: jump.host,
          port: jump.port,
          user: jump.user,
          hostKeys: [],
          hostKeyChecking: tofu.pinned ? "yes" : "accept-new",
          knownHostsPath: tofu.path,
          publicKeyOnly: true,
          connectTimeoutSeconds: this.#connectTimeoutSeconds,
          ...(certPath ? { certificatePath: certPath } : {}),
        };
      }
    } else {
      knownHostsPath = await this.#keyFile.knownHosts(targetLines);
    }

    return {
      host: machine.ssh.host,
      port: machine.ssh.port,
      user: machine.ssh.user,
      hostKeys: targetLines,
      ...(machine.ssh.hostAuthorities?.length ? { hostAuthorities: machine.ssh.hostAuthorities } : {}),
      hostKeyChecking: "yes",
      knownHostsPath,
      publicKeyOnly: true,
      connectTimeoutSeconds: this.#connectTimeoutSeconds,
      backoffKey: allocationKey(machine.ref, requestId),
      ...(certPath ? { certificatePath: certPath } : {}),
      ...(machine.ssh.certificate ? { certificate: { text: machine.ssh.certificate.text, until: Date.parse(machine.ssh.certificate.until) } } : {}),
      ...(jumpAccess ? { jump: jumpAccess } : {}),
    };
  }

  #jumpTofuEntry(host: string, port: number): Promise<JumpTofuEntry> {
    const key = jumpTofuKey(this.#config.pluginId, host, port);
    const existing = this.#jumpTofuEntries.get(key);
    if (existing) return existing;
    const pending = (async () => {
      const storedMap = storedJumpTofuMap(await this.#context.storage.get<unknown>(JUMP_TOFU_STORAGE));
      const storedLines = storedMap[key] ?? [];
      const path = await this.#keyFile.namedKnownHosts(jumpTofuFileName(key), storedLines);
      return { key, host, port, path, pinned: storedLines.length > 0 };
    })();
    this.#jumpTofuEntries.set(key, pending);
    pending.catch(() => {
      if (this.#jumpTofuEntries.get(key) === pending) this.#jumpTofuEntries.delete(key);
    });
    return pending;
  }

  async #syncJumpTofu(): Promise<void> {
    if (!this.#jumpTofuEntries.size) return;
    const entries = await Promise.all([...this.#jumpTofuEntries.values()].map((entry) => entry.catch(() => null)));
    const updates: { readonly entry: JumpTofuEntry; readonly lines: string[] }[] = [];
    for (const entry of entries) {
      if (!entry || entry.pinned) continue;
      const raw = await readFile(entry.path, "utf8").catch(() => null);
      if (raw === null) continue;
      const fileLines = raw
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (fileLines.length) updates.push({ entry, lines: fileLines });
    }
    if (!updates.length) return;
    const turn = this.#jumpTofuTurn.then(async () => {
      const current = storedJumpTofuMap(await this.#context.storage.get<unknown>(JUMP_TOFU_STORAGE));
      let changed = false;
      for (const { entry, lines } of updates) {
        if (current[entry.key]?.length) continue;
        current[entry.key] = [...new Set(lines)];
        changed = true;
        this.#jumpTofuEntries.set(entry.key, Promise.resolve({ ...entry, pinned: true }));
      }
      if (changed) await this.#context.storage.set(JUMP_TOFU_STORAGE, current);
    });
    this.#jumpTofuTurn = turn.then(
      () => undefined,
      () => undefined,
    );
    await turn;
  }

  #retainCertFile(path: string, expiresAt: number): void {
    const existingExpiry = this.#retainedCertFiles.get(path);
    if (existingExpiry !== undefined && existingExpiry >= expiresAt) return;
    this.#retainedCertFiles.set(path, expiresAt);
    this.#retainedCertTimers.get(path)?.clear();
    this.#retainedCertTimers.delete(path);
    if (this.#disposed || !this.#scheduleUpkeepEnabled) return;
    const delay = Math.max(this.#minUpkeepDelayMs, expiresAt - this.#now());
    const timer = this.#scheduleFn(() => {
      this.#retainedCertTimers.delete(path);
      void this.#pruneRetainedCertFiles();
    }, delay);
    this.#retainedCertTimers.set(path, timer);
  }

  async #pruneRetainedCertFiles(): Promise<void> {
    if (!this.#retainedCertFiles.size) return;
    const now = this.#now();
    const expired: string[] = [];
    for (const [path, expiresAt] of this.#retainedCertFiles) {
      if (expiresAt <= now) {
        this.#retainedCertFiles.delete(path);
        this.#retainedCertTimers.get(path)?.clear();
        this.#retainedCertTimers.delete(path);
        expired.push(path);
      }
    }
    if (expired.length) await this.#removeUnreferencedFiles(expired);
  }

  async #removeUnreferencedFiles(candidates: readonly string[]): Promise<void> {
    if (!candidates.length) return;
    const now = this.#now();
    const stillUsed = new Set<string>();
    for (const allocation of this.#allocations.values()) {
      for (const file of allocation.trackedFiles) stillUsed.add(file);
    }
    for (const [path, expiresAt] of this.#retainedCertFiles) {
      if (expiresAt > now) stillUsed.add(path);
    }
    for (const path of new Set(candidates)) {
      if (!stillUsed.has(path)) await this.#keyFile.remove(path);
    }
  }

  async #allocationFor(record: StoredPluginRecord, machine: PluginMachine): Promise<AllocationAccess> {
    const key = allocationKey(machine.ref, record.requestId);
    const existing = this.#allocations.get(key);
    if (existing) return existing;
    const access = await this.#buildSshAccess(machine, record.requestId);
    const until = machine.ssh.certificate ? Date.parse(machine.ssh.certificate.until) : null;
    const issuedAt = record.certIssuedAt ?? this.#now();
    const keyType = record.keyType ?? "ssh-ed25519";
    const { ssh } = await this.#keysFor(keyType);
    const allocation: AllocationAccess = {
      key,
      requestId: record.requestId,
      keyType,
      ssh,
      trackedFiles: accessTrackedFiles(access),
      renewing: undefined as unknown as RenewingSshAccess,
    };
    this.#syncCertStatus(record);
    const renewing = new RenewingSshAccess({
      initial: { access, issuedAt, until },
      renew: async (signal) => {
        const renewed = await this.#renewMachine(machine.ref, record.requestId, signal);
        return {
          access: renewed.access,
          issuedAt: renewed.issuedAt,
          until: renewed.machine.ssh.certificate ? Date.parse(renewed.machine.ssh.certificate.until) : null,
        };
      },
      shouldRenew: () => this.#canRenewCertificate(record.requestId),
      now: this.#now,
      onError: (error) => this.#context.logError(`renew certificate for ${machine.ref} on ${this.label}`, error),
    });
    (allocation as { renewing: RenewingSshAccess }).renewing = renewing;
    this.#allocations.set(key, allocation);
    return allocation;
  }

  async #renewMachine(
    ref: string,
    requestId: string | null,
    signal?: AbortSignal,
  ): Promise<{ readonly machine: PluginMachine; readonly access: SshAccess; readonly issuedAt: number }> {
    const record = await this.#findRecordByRefOrRequest(ref, requestId);
    if (record?.ref && record.ref !== ref) {
      throw new BackendError("gone", this.goneReason);
    }
    const described = this.#described ?? (await this.#ensureDescribe(signal).catch(() => null));
    const listedTypes = described?.keyTypes ?? [];
    const preferredKeyType: PluginKeyType =
      record?.keyType && (listedTypes.length === 0 || listedTypes.includes(record.keyType))
        ? record.keyType
        : (pickPluginKeyType(listedTypes) ?? record?.keyType ?? "ssh-ed25519");
    const { ssh, publicKey } = await this.#keysFor(preferredKeyType);
    const renewSentAt = this.#now();
    const answer = await this.#call(PLUGIN_RPC_METHODS.renew, { ref, publicKey }, parseRenew, signal);
    if ("refused" in answer) {
      throw new BackendError(
        "gone",
        `${this.label} refused to renew the certificate for ${ref}: ${answer.refused}`,
        `${this.#agentLabel()} refused to renew the certificate for ${ref}.`,
      );
    }
    if (answer.machine.ref !== ref) {
      throw new PluginContractError(
        `Invalid provider response at renew.machine.ref: expected ${ref}, got ${answer.machine.ref}.`,
      );
    }
    const issuedAt = this.#now();
    try {
      assertCertificateValidity(answer.machine, renewSentAt, "renew.machine");
    } catch (error) {
      const effectiveUntilMs = record?.machine ? Date.parse(record.machine.until) : Date.parse(answer.machine.until);
      if (record?.extendRefused && Number.isFinite(effectiveUntilMs) && effectiveUntilMs - issuedAt < MIN_CERTIFICATE_VALIDITY_MS) {
        this.#certUnrenewable.add(record.requestId);
      }
      throw error;
    }
    const latest = await this.#findRecordByRefOrRequest(ref, requestId);
    const mergedUntil =
      latest?.machine && Date.parse(latest.machine.until) > Date.parse(answer.machine.until)
        ? latest.machine.until
        : answer.machine.until;
    const mergedMachine: PluginMachine = { ...answer.machine, until: mergedUntil };
    const updatedRecord =
      latest && (!latest.ref || latest.ref === ref)
        ? { ...latest, keyType: preferredKeyType, machine: mergedMachine, certIssuedAt: mergedMachine.ssh.certificate ? issuedAt : null }
        : null;
    if (updatedRecord) {
      await this.#saveRecord(updatedRecord);
    }
    const access = await this.#buildSshAccess(mergedMachine, updatedRecord?.requestId ?? record?.requestId ?? requestId);
    this.#loginBackoff.reset(access);
    const key = allocationKey(ref, updatedRecord?.requestId ?? record?.requestId ?? requestId);
    const existing = this.#allocations.get(key);
    if (existing) {
      const previous = existing.renewing.current;
      const previousSsh = existing.ssh;
      const previousFiles = existing.trackedFiles;
      this.#loginBackoff.reset(previous);
      existing.keyType = preferredKeyType;
      existing.ssh = ssh;
      existing.trackedFiles = accessTrackedFiles(access);
      existing.renewing.update({ access, issuedAt, until: mergedMachine.ssh.certificate ? Date.parse(mergedMachine.ssh.certificate.until) : null });
      previousSsh.retire(previous);
      if (previousSsh !== ssh) ssh.retire(previous);
      if (
        previous.certificatePath &&
        !existing.trackedFiles.includes(previous.certificatePath) &&
        previous.certificate &&
        Number.isFinite(previous.certificate.until) &&
        previous.certificate.until > this.#now()
      ) {
        this.#retainCertFile(previous.certificatePath, previous.certificate.until);
      }
      await this.#removeUnreferencedFiles(previousFiles);
    }
    await this.#pruneRetainedCertFiles();
    if (updatedRecord) this.#scheduleBoxUpkeep(updatedRecord);
    return { machine: mergedMachine, access, issuedAt };
  }

  async #transportFor(record: StoredPluginRecord, machine: PluginMachine): Promise<CommandTransport> {
    const allocation = await this.#allocationFor(record, machine);
    return switchingCommandTransport(allocation, osOf(record.kind), () => this.#checkUsableByRequest(record.requestId));
  }

  async #waitForSsh(command: CommandTransport, ref: string, deadline: number, signal?: AbortSignal): Promise<void> {
    let last = "";
    while (this.#now() < deadline) {
      signal?.throwIfAborted();
      const result = await command.run("true", { timeoutMs: 20_000, signal }).catch((error: unknown) => {
        if (signal?.aborted) throw error;
        return { exitCode: -1, stderr: errorMessageOf(error) };
      });
      await this.#syncJumpTofu();
      if (result.exitCode === 0) return;
      last = stripTrailingPeriod(result.stderr.trim());
      await this.#sleep(SSH_POLL_MS, signal);
    }
    throw new Error(`${this.label} machine ${ref} did not answer SSH in time${last ? `: ${last}` : ""}.`);
  }

  #helper(): MacVmHelper {
    this.#macHelper ??= new MacVmHelper(
      this.#options.macHelper ?? macVmHelperCommand(),
      { readyMs: this.#options.macHelperReadyTimeoutMs ?? DEFAULT_MAC_HELPER_READY_TIMEOUT_MS },
    );
    return this.#macHelper;
  }

  async #readyMacGrants(command: CommandTransport, ref: string, signal?: AbortSignal): Promise<void> {
    const answer = await this.#helper().ready(command, signal);
    if (!answer.state?.signingIdentity) {
      this.#context.logError(
        "ready the box's grants",
        new Error(`${this.label} machine ${ref}: the box's signing identity was not made: ${answer.failure ?? "the helper said signing=0"}`),
      );
    }
  }

  async #joinTailnet(command: CommandTransport, ref: string, boxName: string, kind: PluginKind, tailnet: Tailnet, signal?: AbortSignal): Promise<void> {
    const isMac = osOf(kind) === "macos";
    const prepareScript = isMac
      ? (this.#options.macTailscaleScript ?? MAC_TAILSCALE)
      : (this.#options.linuxTailscaleScript ?? linuxTailscaleScript(kind === "linux-arm64" ? "arm64" : "amd64"));
    await joinGuestTailnet(command, `${this.label} machine ${ref}`, tailnet, {
      hostname: this.#owner.tailnetHostname(boxName),
      keyDescription: `${PRODUCT} ${this.label} ${boxName}`,
      prepareScript,
      ...(signal ? { signal } : {}),
    });
  }

  async #forgetSsh(ref: string, requestId: string | null): Promise<void> {
    const key = allocationKey(ref, requestId);
    const allocation = this.#allocations.get(key);
    this.#allocations.delete(key);
    if (!allocation) return;
    this.#loginBackoff.reset(allocation.renewing.current);
    for (const pending of this.#sshByType.values()) {
      const resolved = await pending.catch(() => null);
      if (resolved) await resolved.ssh.forget(allocation.renewing.current).catch(() => undefined);
    }
    await this.#removeUnreferencedFiles(allocation.trackedFiles);
  }

  #keysFor(keyType: PluginKeyType): Promise<{ readonly ssh: Ssh; readonly publicKey: string }> {
    const existing = this.#sshByType.get(keyType);
    if (existing) return existing;
    const storageKey = keyType === "ssh-ed25519" ? SSH_KEY_STORAGE : `${SSH_KEY_STORAGE}:${keyType}`;
    const pending = (async () => {
      const stored = await storedKeyPair(this.#context.storage, storageKey, keyType);
      const keyPath = await this.#keyFile.keyPath(keyType, stored.privateKey);
      const shareDir = await this.#keyFile.shareDir();
      return {
        ssh: new Ssh({
          keyPath,
          binary: this.#options.sshBinary,
          shareDir,
          loginBackoff: this.#loginBackoff,
          countAnyLoginFailure: true,
          onConnected: () => {
            void this.#syncJumpTofu();
          },
        }),
        publicKey: publicKeyWithoutComment(stored.publicKey),
      };
    })();
    this.#sshByType.set(keyType, pending);
    pending.catch(() => {
      if (this.#sshByType.get(keyType) === pending) this.#sshByType.delete(keyType);
    });
    return pending;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#disposeController.abort(new Error("plugin backend disposed"));
    for (const timer of this.#upkeepTimers.values()) timer.clear();
    this.#upkeepTimers.clear();
    for (const timer of this.#retainedCertTimers.values()) timer.clear();
    this.#retainedCertTimers.clear();
    this.#retainedCertFiles.clear();
    await this.#syncJumpTofu();
    this.#allocations.clear();
    this.#jumpTofuEntries.clear();
    const pending = [...this.#sshByType.values()];
    this.#sshByType.clear();
    await Promise.all(pending.map(async (entry) => (await entry.catch(() => null))?.ssh.dispose()));
    await this.#keyFile.dispose();
  }
}
