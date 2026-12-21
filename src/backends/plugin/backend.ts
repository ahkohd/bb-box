import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PRODUCT } from "../../brand.ts";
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
import type { GuestOs, SshAccess } from "../../transports/types.ts";
import {
  MAC_CUA_SOCKET,
  MAC_TAILSCALE,
  joinGuestTailnet,
  leaveGuestTailnet,
  linuxTailscaleScript,
  prepareMacComputerUse,
  prepareMacDesktop,
} from "../mac-guest.ts";
import { MAC_VIDEO, macStreamCommand } from "../mac-stream.ts";
import { MacVmHelper, macVmHelperCommand } from "../mac-vm-helper.ts";
import { storedKeyPair } from "../ssh-key.ts";
import { CUA_VERSION } from "../tart/backend.ts";
import {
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
  type MachineSize,
  type MappedPresetSize,
  type PluginRpcAccess,
  type PowerState,
  type ReleaseHooks,
} from "../types.ts";
import type { PluginConfig } from "./config.ts";
import {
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
export const DEFAULT_LEASE_MINUTES = 60;
export const DEFAULT_EXTEND_LEAD_MS = 15 * 60_000;
export const PLUGIN_SSH_CONNECT_TIMEOUT_SECONDS = 15;
export const MAX_ACQUIRE_REASON_LENGTH = 200;

const SSH_KEY_STORAGE = "ssh-key";
const DESCRIBE_STORAGE = "describe";
const RECORDS_STORAGE = "records";
const UNRECORDED_SEEN_STORAGE = "unrecorded-seen";
const JUMP_TOFU_STORAGE = "jump-tofu-known-hosts";
const SSH_READY_TIMEOUT_MS = 5 * 60_000;
const SSH_POLL_MS = 2_000;
const RPC_RETRY_DELAY_MS = 2_000;
const STALE_DEVICE_MS = 15 * 60_000;
const MIN_EXTEND_LEAD_MS = 10_000;
const DEFAULT_MIN_UPKEEP_DELAY_MS = 1_000;
const MIB_PER_GIB = 1024;
const SSH_COMMAND: CommandCapability = { transport: "ssh", shell: "sh", admin: true, inDesktopSession: false, streaming: true };

class QueueWaitLimitError extends Error {
  readonly lateMachineRef: string | undefined;

  constructor(lateMachineRef?: string) {
    super("queue wait limit reached");
    this.name = "QueueWaitLimitError";
    this.lateMachineRef = lateMachineRef;
  }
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
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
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

function queueWaitTimeoutWords(label: string, waitedSeconds: number, limitSeconds: number, ahead: number | undefined, note: string | undefined): string {
  const parts = [`${label} did not supply a machine within ${waitedSeconds} s (wait limit ${limitSeconds} s).`];
  if (ahead !== undefined) parts.push(`Last queue position: ${ahead} ahead.`);
  if (note) parts.push(`Last provider note: ${note}.`);
  return parts.join(" ");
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
  readonly #config: PluginConfig;
  readonly #context: BackendContext;
  readonly #options: PluginBackendOptions;
  readonly #owner: PluginOwner;
  readonly #keyFile = new KeyFile();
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
  readonly #renewing = new Map<string, RenewingSshAccess>();
  readonly #sshByType = new Map<PluginKeyType, Promise<{ readonly ssh: Ssh; readonly publicKey: string }>>();
  #recordsTurn: Promise<unknown> = Promise.resolve();
  #unrecordedTurn: Promise<unknown> = Promise.resolve();
  #jumpTofuTurn: Promise<unknown> = Promise.resolve();
  #described: PluginDescribe | null = null;
  #jumpTofuPath: Promise<string> | null = null;
  #macHelper: MacVmHelper | null = null;
  #describeLoad: Promise<void> | null = null;
  #upkeepTimer: { clear(): void } | null = null;
  #upkeepRunning = false;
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
    void this.#scheduleUpkeep();
  }

  #rpc(): PluginRpcAccess {
    const rpc = this.#options.rpc ?? this.#context.plugins;
    if (!rpc) {
      throw new BackendError("unsupported", `Provider plugin ${this.#config.pluginId} cannot be reached because BB plugin RPC is not available.`);
    }
    return rpc;
  }

  async #call<T>(method: string, input: unknown, parse: (raw: unknown) => T, signal?: AbortSignal): Promise<T> {
    const raw = await this.#rpc().call(this.#config.pluginId, method, input, signal);
    return parse(raw);
  }

  async #callWithinDeadline<T>(
    method: string,
    input: unknown,
    parse: (raw: unknown) => T,
    waitDeadline: number,
    signal: AbortSignal,
  ): Promise<T> {
    const remaining = waitDeadline - this.#now();
    if (remaining <= 0) throw new QueueWaitLimitError();
    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new QueueWaitLimitError());
    }, remaining);
    try {
      const result = await this.#call(method, input, parse, controller.signal);
      if (timedOut || this.#now() >= waitDeadline) {
        const raw = result as unknown as { readonly state?: unknown; readonly machine?: { readonly ref?: unknown } } | null;
        const lateRef = method === PLUGIN_RPC_METHODS.poll && raw?.state === "ready" && typeof raw.machine?.ref === "string" ? raw.machine.ref : undefined;
        throw new QueueWaitLimitError(lateRef);
      }
      return result;
    } catch (error) {
      if (timedOut && !signal.aborted) throw new QueueWaitLimitError();
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onCallerAbort);
    }
  }

  async #refreshDescribe(signal?: AbortSignal): Promise<PluginDescribe> {
    if (this.#describeLoad) {
      await this.#describeLoad;
      this.#describeLoad = null;
    }
    const previous = this.#described ? JSON.stringify(this.#described) : null;
    const described = await this.#call(PLUGIN_RPC_METHODS.describe, null, parseDescribe, signal);
    this.#described = described;
    await this.#context.storage.set(DESCRIBE_STORAGE, described);
    if (previous !== JSON.stringify(described)) this.#context.kindsChanged?.();
    return described;
  }

  async #ensureDescribe(signal?: AbortSignal): Promise<PluginDescribe> {
    if (this.#describeLoad) {
      await this.#describeLoad;
      this.#describeLoad = null;
    }
    if (this.#described) return this.#described;
    return this.#refreshDescribe(signal);
  }

  kinds(): readonly BoxKind[] {
    if (!this.#described) return [];
    const readyTimeoutMs = this.#options.readyTimeoutMs ?? this.#config.waitLimitSeconds * 1000 + SSH_READY_TIMEOUT_MS;
    return this.#described.kinds.map((entry) => this.#boxKind(entry.kind, readyTimeoutMs));
  }

  #boxKind(kind: PluginKind, readyTimeoutMs: number): BoxKind {
    const provider = this.label;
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
      return {
        ok: false,
        message: `${this.label} did not answer describe: ${errorMessageOf(error)}`,
        warm: null,
        hosts: [{ host: this.label, ok: false, limits: [] }],
      };
    }
    const offer = described.kinds.find((entry) => entry.kind === kind);
    if (!offer) {
      return {
        ok: false,
        message: `${this.label} does not offer ${kind}.`,
        warm: null,
        hosts: [{ host: this.label, ok: false, limits: [] }],
      };
    }
    if (!pickPluginSize(offer, size)) {
      return {
        ok: false,
        message: `${this.label} offers no sizes for ${kind}.`,
        warm: null,
        hosts: [{ host: this.label, ok: false, limits: [] }],
      };
    }
    let listed: readonly PluginListedMachine[];
    try {
      listed = (await this.#call(PLUGIN_RPC_METHODS.list, null, parseList, signal)).machines;
    } catch (error) {
      if (signal?.aborted) throw error;
      return {
        ok: false,
        message: `${this.label} did not answer list: ${errorMessageOf(error)}`,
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
    return described.maxMinutes !== undefined ? Math.min(DEFAULT_LEASE_MINUTES, described.maxMinutes) : DEFAULT_LEASE_MINUTES;
  }

  async #readRecords(): Promise<Record<string, StoredPluginRecord>> {
    await this.#recordsTurn;
    return { ...((await this.#context.storage.get<Record<string, StoredPluginRecord>>(RECORDS_STORAGE)) ?? {}) };
  }

  #mutateRecords<T>(fn: (records: Record<string, StoredPluginRecord>) => Promise<T> | T): Promise<T> {
    const turn = this.#recordsTurn.then(async () => {
      const records = { ...((await this.#context.storage.get<Record<string, StoredPluginRecord>>(RECORDS_STORAGE)) ?? {}) };
      const result = await fn(records);
      await this.#context.storage.set(RECORDS_STORAGE, records);
      return result;
    });
    this.#recordsTurn = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  async #saveRecord(record: StoredPluginRecord): Promise<void> {
    await this.#mutateRecords((records) => {
      records[record.requestId] = record;
    });
  }

  async #deleteRecordByRequestId(requestId: string): Promise<void> {
    await this.#mutateRecords((records) => {
      delete records[requestId];
    });
  }

  async #findRecordByRefOrRequest(ref: string, requestId?: string | null): Promise<StoredPluginRecord | null> {
    const records = await this.#readRecords();
    if (requestId) return records[requestId] ?? null;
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
    const described = await this.#ensureDescribe(signal);
    const offer = described.kinds.find((entry) => entry.kind === box.kind);
    if (!offer) throw new BackendError("unsupported", `${this.label} does not offer ${box.kind}.`);
    const chosenSize = pickPluginSize(offer, box.size);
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
    const existing = (await this.#readRecords())[requestId] ?? null;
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

    const cancelTicketBestEffort = async (): Promise<void> => {
      if (!ticket) return;
      const toCancel = ticket;
      ticket = null;
      await this.#call(PLUGIN_RPC_METHODS.cancel, { ticket: toCancel }, parseCancel).catch((error) =>
        this.#context.logError(`cancel ticket on ${this.label}`, error),
      );
    };

    const failWaitLimit = async (lateMachineRef?: string): Promise<never> => {
      await cancelTicketBestEffort();
      if (lateMachineRef) {
        await this.#call(PLUGIN_RPC_METHODS.release, { ref: lateMachineRef }, parseRelease).catch((error) =>
          this.#context.logError(`release late machine ${lateMachineRef} on ${this.label}`, error),
        );
      }
      const waitedSeconds = Math.max(1, Math.round((this.#now() - waitStarted) / 1000));
      throw new BackendError("no_capacity", queueWaitTimeoutWords(this.label, waitedSeconds, this.#config.waitLimitSeconds, lastAhead, lastNote));
    };

    try {
      await step("queue", async () => {
        while (!machine) {
          signal.throwIfAborted();
          if (this.#now() >= waitDeadline) await failWaitLimit();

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
              if (error instanceof QueueWaitLimitError) await failWaitLimit(error.lateMachineRef);
              if (signal.aborted || error instanceof PluginContractError) throw error;
              const remaining = waitDeadline - this.#now();
              if (remaining <= 0) await failWaitLimit();
              await this.#sleep(Math.min(RPC_RETRY_DELAY_MS, remaining), signal);
              continue;
            }
            if ("refused" in acquired) {
              throw new BackendError("no_capacity", `${this.label} refused the request: ${acquired.refused}`);
            }
            ticket = acquired.ticket;
            await this.#saveRecord({ ...baseRecord, ticket });
          }

          let polled;
          try {
            polled = await this.#callWithinDeadline(PLUGIN_RPC_METHODS.poll, { ticket }, parsePoll, waitDeadline, signal);
          } catch (error) {
            if (error instanceof QueueWaitLimitError) await failWaitLimit();
            if (signal.aborted || error instanceof PluginContractError) throw error;
            const remaining = waitDeadline - this.#now();
            if (remaining <= 0) await failWaitLimit();
            await this.#sleep(Math.min(RPC_RETRY_DELAY_MS, remaining), signal);
            continue;
          }

          if (polled.state === "refused") {
            ticket = null;
            throw new BackendError("no_capacity", `${this.label} refused the request: ${polled.reason}`);
          }
          if (polled.state === "unknown") {
            ticket = null;
            await this.#saveRecord({ ...baseRecord, ticket: null });
            continue;
          }
          if (polled.state === "ready") {
            if (this.#now() >= waitDeadline) await failWaitLimit(polled.machine.ref);
            machine = polled.machine;
            const nowMs = this.#now();
            const untilMs = Date.parse(machine.until);
            leaseDurationMs = Number.isFinite(untilMs) && untilMs > nowMs ? untilMs - nowMs : minutes * 60_000;
            certIssuedAt = machine.ssh.certificate ? nowMs : null;
            break;
          }

          if (polled.ahead !== undefined) lastAhead = polled.ahead;
          if (polled.note !== undefined) lastNote = polled.note;
          const waitWords = `Waiting in ${this.label}'s queue${lastAhead !== undefined ? ` (${lastAhead} ahead)` : ""}${lastNote ? `: ${lastNote}` : ""}`;
          await hooks.waiting?.(waitWords);
          const remaining = waitDeadline - this.#now();
          if (remaining <= 0) await failWaitLimit();
          await this.#sleep(Math.min(this.#pollIntervalMs, remaining), signal);
        }
      });

      await hooks.waiting?.(null);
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
      await step("ssh", () => this.#waitForSsh(command, readyMachine.ref, sshDeadline, signal));
      await this.#syncJumpTofu();

      if (offer.kind === "macos" || offer.kind === "macos-desktop") {
        if (described.grants === "tcc") {
          await step("grants", () => this.#readyMacGrants(command, readyMachine.ref, signal));
        }
        if (offer.kind === "macos-desktop") {
          await step("desktop", () =>
            prepareMacDesktop(command, `${this.label} machine ${readyMachine.ref}`, {
              writeTcc: described.grants === "tcc",
              ...(this.#options.desktopScript !== undefined ? { desktopScript: this.#options.desktopScript } : {}),
              ...(this.#options.streamSource !== undefined ? { streamSource: this.#options.streamSource } : {}),
              signal,
            }),
          );
          await step("computer use", () =>
            prepareMacComputerUse(command, `${this.label} machine ${readyMachine.ref}`, {
              writeTcc: described.grants === "tcc",
              ...(this.#options.cuaScript !== undefined ? { cuaScript: this.#options.cuaScript } : {}),
              signal,
            }),
          );
        }
      }

      const tailnet = this.#context.tailnet?.() ?? null;
      if (tailnet) {
        await step("tailnet", () => this.#joinTailnet(command, readyMachine.ref, box.name, offer.kind, tailnet, signal));
      }

      void this.#scheduleUpkeep();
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
      throw error;
    }
  }

  #guestDetailsOf(record: StoredPluginRecord, machine: PluginMachine): Pick<Guest, "facts" | "endsAt"> {
    const endsAt = Date.parse(machine.until);
    const facts: GuestFact[] = [
      { label: "Provider machine", value: machine.name },
      ...(Number.isFinite(endsAt) ? [{ label: "Lease ends", value: formatClockUtc(endsAt) }] : []),
    ];
    return {
      facts,
      ...(record.extendRefused && Number.isFinite(endsAt) ? { endsAt } : {}),
    };
  }

  #guestFromMachine(record: StoredPluginRecord, machine: PluginMachine): Guest {
    const details = this.#guestDetailsOf(record, machine);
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

  async guestDetails(guest: Guest): Promise<Pick<Guest, "facts" | "endsAt"> | null> {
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
    void this.#scheduleUpkeep();
    hooks.timing("release", Math.round(performance.now() - started));
  }

  async power(guest: Guest, signal?: AbortSignal): Promise<PowerState | null> {
    if (this.#belongsToOtherInstall(guest)) return null;
    const { machines } = await this.#call(PLUGIN_RPC_METHODS.list, null, parseList, signal);
    const requestId = typeof guest.data?.requestId === "string" ? guest.data.requestId : null;
    const found = machines.find((machine) => machine.ref === guest.ref && (requestId === null || machine.requestId === requestId));
    if (!found) return null;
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
        const power: PowerState = listed.state === "ending" ? "unknown" : "running";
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
                ...(record.extendRefused && Number.isFinite(Date.parse(listed.until)) ? { endsAt: Date.parse(listed.until) } : {}),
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

    const extendMinutes = described ? this.#leaseMinutes(described) : DEFAULT_LEASE_MINUTES;
    for (const listed of machines) {
      signal?.throwIfAborted();
      const record = records[listed.requestId] ?? null;
      if (!record) continue;
      if (recordedGuests && !recordedGuests.has(listed.ref)) continue;
      if (listed.state === "ending") continue;
      await this.#maintainRecordedMachine(record, listed, extendMinutes, signal);
    }

    await this.#removeStaleTailnetDevices(machines, records, signal).catch((error) =>
      this.#context.logError(`remove ${this.label}'s leftover tailnet devices`, error),
    );
    void this.#scheduleUpkeep();
  }

  async #maintainRecordedMachine(
    record: StoredPluginRecord,
    listed: PluginListedMachine,
    extendMinutes: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const now = this.#now();
    const untilMs = Date.parse(listed.until);
    const leadMs = effectiveLeaseExtendLeadMs(record.leaseDurationMs, this.#extendLeadMs);
    let currentRecord = record;

    if (!currentRecord.extendRefused && Number.isFinite(untilMs) && untilMs - now <= leadMs) {
      try {
        const extended = await this.#call(PLUGIN_RPC_METHODS.extend, { ref: listed.ref, minutes: extendMinutes }, parseExtend, signal);
        if ("refused" in extended) {
          this.#context.log?.(`${this.label} refused to extend ${listed.ref}: ${extended.refused}`);
          currentRecord = { ...currentRecord, extendRefused: true };
          await this.#saveRecord(currentRecord);
        } else if (currentRecord.machine) {
          const nextUntilMs = Date.parse(extended.until);
          currentRecord = {
            ...currentRecord,
            machine: { ...currentRecord.machine, until: extended.until },
            leaseDurationMs: Number.isFinite(nextUntilMs) && nextUntilMs > now ? nextUntilMs - now : extendMinutes * 60_000,
            extendRefused: false,
          };
          await this.#saveRecord(currentRecord);
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        this.#context.logError(`extend ${listed.ref} on ${this.label}`, error);
      }
    }

    const cert = currentRecord.machine?.ssh.certificate;
    if (cert && currentRecord.certIssuedAt !== null) {
      const certUntil = Date.parse(cert.until);
      if (Number.isFinite(certUntil) && certificateNeedsRenewal(currentRecord.certIssuedAt, certUntil, now)) {
        await this.#renewMachine(listed.ref, currentRecord.requestId, signal).catch((error) => {
          if (signal?.aborted) throw error;
          this.#context.logError(`renew certificate for ${listed.ref} on ${this.label}`, error);
        });
      }
    }
  }

  async #scheduleUpkeep(): Promise<void> {
    if (this.#disposed || !this.#scheduleUpkeepEnabled) return;
    if (this.#upkeepTimer) {
      this.#upkeepTimer.clear();
      this.#upkeepTimer = null;
    }
    const records = await this.#readRecords().catch(() => ({} as Record<string, StoredPluginRecord>));
    if (this.#disposed) return;
    const now = this.#now();
    let earliest: number | null = null;
    for (const record of Object.values(records)) {
      if (!record.ref || !record.machine) continue;
      if (!record.extendRefused) {
        const untilMs = Date.parse(record.machine.until);
        if (Number.isFinite(untilMs)) {
          const leadMs = effectiveLeaseExtendLeadMs(record.leaseDurationMs, this.#extendLeadMs);
          const extendAt = untilMs - leadMs;
          earliest = earliest === null ? extendAt : Math.min(earliest, extendAt);
        }
      }
      const cert = record.machine.ssh.certificate;
      if (cert && record.certIssuedAt !== null) {
        const certUntil = Date.parse(cert.until);
        if (Number.isFinite(certUntil)) {
          const renewAt = certificateRenewAtMs(record.certIssuedAt, certUntil);
          earliest = earliest === null ? renewAt : Math.min(earliest, renewAt);
        }
      }
    }
    if (earliest === null) return;
    const delay = Math.max(this.#minUpkeepDelayMs, earliest - now);
    this.#upkeepTimer = this.#scheduleFn(() => {
      this.#upkeepTimer = null;
      void this.#runScheduledUpkeep();
    }, delay);
  }

  async #runScheduledUpkeep(): Promise<void> {
    if (this.#disposed || this.#upkeepRunning) return;
    this.#upkeepRunning = true;
    try {
      const records = await this.#readRecords();
      const active = Object.values(records).filter((record) => record.ref && record.machine);
      if (!active.length) return;
      const { machines } = await this.#call(PLUGIN_RPC_METHODS.list, null, parseList);
      const extendMinutes = this.#described ? this.#leaseMinutes(this.#described) : DEFAULT_LEASE_MINUTES;
      for (const listed of machines) {
        if (this.#disposed) break;
        const record = records[listed.requestId] ?? null;
        if (!record || listed.state === "ending") continue;
        await this.#maintainRecordedMachine(record, listed, extendMinutes);
      }
    } catch (error) {
      if (!this.#disposed) this.#context.logError(`scheduled upkeep on ${this.label}`, error);
    } finally {
      this.#upkeepRunning = false;
      void this.#scheduleUpkeep();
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
    const renewing = await this.#renewingAccessFor(record, record.machine);
    const { ssh } = await this.#keysFor(record.keyType ?? "ssh-ed25519");
    const os = osOf(record.kind);
    const command = new SshTransport(ssh, (signal) => renewing.resolve(signal), os);
    const displays =
      kind === "macos-desktop"
        ? [
            {
              ...MAC_VIDEO,
              label: "Desktop, as video",
              open: async (signal?: AbortSignal) => ({
                route: ssh.commandRoute(await renewing.resolve(signal), macStreamCommand()),
                auth: { type: "none" as const },
              }),
            },
          ]
        : [];
    return { command, displays, access: { ssh: renewing.current, dockerHost: null } };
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

  async #buildSshAccess(machine: PluginMachine): Promise<SshAccess> {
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
        const tofuPath = await this.#jumpTofuKnownHosts();
        jumpAccess = {
          host: jump.host,
          port: jump.port,
          user: jump.user,
          hostKeys: [],
          hostKeyChecking: "accept-new",
          knownHostsPath: tofuPath,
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
      ...(certPath ? { certificatePath: certPath } : {}),
      ...(machine.ssh.certificate ? { certificate: { text: machine.ssh.certificate.text, until: Date.parse(machine.ssh.certificate.until) } } : {}),
      ...(jumpAccess ? { jump: jumpAccess } : {}),
    };
  }

  #jumpTofuKnownHosts(): Promise<string> {
    this.#jumpTofuPath ??= (async () => {
      const stored = (await this.#context.storage.get<string[]>(JUMP_TOFU_STORAGE)) ?? [];
      const clean = Array.isArray(stored) ? stored.filter((line): line is string => typeof line === "string" && line.trim().length > 0) : [];
      return this.#keyFile.namedKnownHosts("jump-tofu", clean);
    })();
    return this.#jumpTofuPath;
  }

  async #syncJumpTofu(): Promise<void> {
    if (!this.#jumpTofuPath) return;
    const path = await this.#jumpTofuPath.catch(() => null);
    if (!path) return;
    const raw = await readFile(path, "utf8").catch(() => null);
    if (raw === null) return;
    const fileLines = raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!fileLines.length) return;
    const turn = this.#jumpTofuTurn.then(async () => {
      const existing = (await this.#context.storage.get<string[]>(JUMP_TOFU_STORAGE)) ?? [];
      const merged = [...new Set([...(Array.isArray(existing) ? existing : []), ...fileLines])];
      if (merged.length !== existing.length || merged.some((line, index) => line !== existing[index])) {
        await this.#context.storage.set(JUMP_TOFU_STORAGE, merged);
      }
    });
    this.#jumpTofuTurn = turn.then(
      () => undefined,
      () => undefined,
    );
    await turn;
  }

  async #renewingAccessFor(record: StoredPluginRecord, machine: PluginMachine): Promise<RenewingSshAccess> {
    const key = allocationKey(machine.ref, record.requestId);
    const existing = this.#renewing.get(key);
    if (existing) return existing;
    const access = await this.#buildSshAccess(machine);
    const until = machine.ssh.certificate ? Date.parse(machine.ssh.certificate.until) : null;
    const issuedAt = record.certIssuedAt ?? this.#now();
    const { ssh } = await this.#keysFor(record.keyType ?? "ssh-ed25519");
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
      now: this.#now,
      onError: (error) => this.#context.logError(`renew certificate for ${machine.ref} on ${this.label}`, error),
      onReplace: async (previous, next) => {
        this.#loginBackoff.reset(previous);
        this.#loginBackoff.reset(next);
        ssh.retire(previous);
      },
    });
    this.#renewing.set(key, renewing);
    return renewing;
  }

  async #renewMachine(
    ref: string,
    requestId: string | null,
    signal?: AbortSignal,
  ): Promise<{ readonly machine: PluginMachine; readonly access: SshAccess; readonly issuedAt: number }> {
    const record = await this.#findRecordByRefOrRequest(ref, requestId);
    const described = this.#described ?? (await this.#ensureDescribe(signal).catch(() => null));
    const listedTypes = described?.keyTypes ?? [];
    const preferredKeyType: PluginKeyType =
      record?.keyType && (listedTypes.length === 0 || listedTypes.includes(record.keyType))
        ? record.keyType
        : (pickPluginKeyType(listedTypes) ?? record?.keyType ?? "ssh-ed25519");
    const { ssh, publicKey } = await this.#keysFor(preferredKeyType);
    const answer = await this.#call(PLUGIN_RPC_METHODS.renew, { ref, publicKey }, parseRenew, signal);
    if ("refused" in answer) {
      throw new BackendError("gone", `${this.label} refused to renew the certificate for ${ref}: ${answer.refused}`);
    }
    const issuedAt = this.#now();
    if (record) {
      await this.#saveRecord({ ...record, keyType: preferredKeyType, machine: answer.machine, certIssuedAt: answer.machine.ssh.certificate ? issuedAt : null });
    }
    const access = await this.#buildSshAccess(answer.machine);
    this.#loginBackoff.reset(access);
    const key = allocationKey(ref, record?.requestId ?? requestId);
    const existing = this.#renewing.get(key);
    if (existing) {
      const previous = existing.current;
      this.#loginBackoff.reset(previous);
      existing.update({ access, issuedAt, until: answer.machine.ssh.certificate ? Date.parse(answer.machine.ssh.certificate.until) : null });
      ssh.retire(previous);
    }
    void this.#scheduleUpkeep();
    return { machine: answer.machine, access, issuedAt };
  }

  async #transportFor(record: StoredPluginRecord, machine: PluginMachine): Promise<SshTransport> {
    const { ssh } = await this.#keysFor(record.keyType ?? "ssh-ed25519");
    const renewing = await this.#renewingAccessFor(record, machine);
    return new SshTransport(ssh, (signal) => renewing.resolve(signal), osOf(record.kind));
  }

  async #waitForSsh(command: SshTransport, ref: string, deadline: number, signal?: AbortSignal): Promise<void> {
    let last = "";
    while (this.#now() < deadline) {
      signal?.throwIfAborted();
      const result = await command.run("true", { timeoutMs: 20_000, signal }).catch((error: unknown) => {
        if (signal?.aborted) throw error;
        return { exitCode: -1, stderr: errorMessageOf(error) };
      });
      if (result.exitCode === 0) return;
      last = result.stderr.trim();
      await this.#sleep(SSH_POLL_MS, signal);
    }
    throw new Error(`${this.label} machine ${ref} did not answer SSH in time${last ? `: ${last}` : ""}.`);
  }

  #helper(): MacVmHelper {
    this.#macHelper ??= new MacVmHelper(
      this.#options.macHelper ?? macVmHelperCommand(),
      this.#options.macHelperReadyTimeoutMs ? { readyMs: this.#options.macHelperReadyTimeoutMs } : {},
    );
    return this.#macHelper;
  }

  async #readyMacGrants(command: SshTransport, ref: string, signal?: AbortSignal): Promise<void> {
    const answer = await this.#helper().ready(command, signal);
    if (!answer.state?.signingIdentity) {
      this.#context.logError(
        "ready the box's grants",
        new Error(`${this.label} machine ${ref}: the box's signing identity was not made: ${answer.failure ?? "the helper said signing=0"}`),
      );
    }
  }

  async #joinTailnet(command: SshTransport, ref: string, boxName: string, kind: PluginKind, tailnet: Tailnet, signal?: AbortSignal): Promise<void> {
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
    const renewing = this.#renewing.get(key);
    this.#renewing.delete(key);
    if (!renewing) return;
    this.#loginBackoff.reset(renewing.current);
    for (const pending of this.#sshByType.values()) {
      const resolved = await pending.catch(() => null);
      if (resolved) await resolved.ssh.forget(renewing.current).catch(() => undefined);
    }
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
    if (this.#upkeepTimer) {
      this.#upkeepTimer.clear();
      this.#upkeepTimer = null;
    }
    await this.#syncJumpTofu();
    this.#renewing.clear();
    const pending = [...this.#sshByType.values()];
    this.#sshByType.clear();
    await Promise.all(pending.map(async (entry) => (await entry.catch(() => null))?.ssh.dispose()));
    await this.#keyFile.dispose();
  }
}
