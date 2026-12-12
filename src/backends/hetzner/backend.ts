import type { CheckId } from "../../core/checks.ts";
import { keyDescription, tailnetHostname } from "../../core/tailnet.ts";
import { hostUserData } from "./cloud-init.ts";
import { BUILD_ABANDONED_AFTER_MS, BUILD_LABEL, bbBoxIsStopping, BuildGaveWayToBoxes, BuildWaitsForTheCoolDown, HostImages, localRemoteBuild, runBuildScript, scriptRemoteBuild, type Architecture, type BuildImage, type RemoteBuild } from "./host-image.ts";
import { setupArchive } from "../namespace/linux-images.ts";
import { HostReach } from "./reach.ts";
import { sleep as abortableSleep } from "../proxmox/api.ts";
import { DockerBackend, dockerKinds, type DockerBackendOptions } from "../docker/backend.ts";
import type { DockerCli } from "../docker/cli.ts";
import { dockerOffer, snapshotLinesOf } from "../docker/snapshots.ts";
import { withDesktopForkSafety } from "../../core/identity.ts";
import { gbWords } from "../../core/snapshot.ts";
import type { DockerConfig, DockerKind } from "../docker/config.ts";
import { kindInfo } from "../kinds.ts";
import {
  BackendError,
  type AcquireHooks,
  type Backend,
  type CopyHooks,
  type ForkArming,
  type GuestIdentity,
  type HeldSnapshot,
  type IdentitySource,
  type LeasedAddressNow,
  type SnapshotHooks,
  type SnapshotPlan,
  type SnapshotRef,
  type SnapshotStorage,
  type SnapshotTake,
  type SnapshotTaken,
  type Snapshotting,
  type TaskOutcome,
  type TaskRef,
  type BackendContext,
  type BackendStorage,
  type BoxIdentity,
  type BoxKind,
  type MachineSize,
  type BoxTransports,
  type Capacity,
  type DoctorCheck,
  type DoctorReport,
  type Guest,
  type HeldGuest,
  type HostCapacity,
  type PowerState,
  type ReleaseHooks,
  type ResizePlan,
  type Resizing,
  type BilledCharge,
  type BoxMeter,
} from "../types.ts";
import { Hetzner, HetznerError, type EurosBeforeVat, type HetznerFetch, type HetznerImage, type HetznerPricing, type HetznerPrimaryIp, type HetznerServer, type HetznerVolume, type ServerType } from "./api.ts";
import { HetznerHosts, IMAGE_BUILD_ROLE, LABEL, UNCLAIMED_SERVER_GRACE_MS, serverNamePrefix, serverNamePrefixBeforeHz, type HostRecord } from "./hosts.ts";
import { HOURS_AT_LIST_PRICE, HOURS_LEAVE_OUT, billedBetween, billedThisMonth, euros, serverAndIpv4, spentThisMonth, startOfMonthUtc, type BilledServer } from "./spend.ts";
import { PRODUCT } from "../../brand.ts";
import { AccountLimit, refusedWords, type AccountLimitRefusal } from "./account-limit.ts";
import { list, sizesCheck } from "../fit.ts";
import { Wait } from "./wait.ts";
import { describeSize, fits, formatMiB } from "../../core/sizes.ts";

export interface HetznerConfig {
  readonly token: string;
  readonly location: string;
  readonly serverType: string;
  readonly armServerType?: string | null;
  readonly hostImage: string | number;
  readonly hostImageLabel: string;
  readonly mostHosts: number;
  readonly idleMinutes: number;
  readonly monthlyLimitEurosBeforeVat: number | null;
  readonly sshFrom: readonly string[];
  readonly docker: DockerConfig;
}

export interface HetznerBackendOptions {
  readonly fetch?: HetznerFetch;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly reachHost?: (host: HostRecord) => DockerCli;
  readonly sshBinary?: string;
  readonly hostImageFingerprint?: () => string;
  readonly buildImage?: BuildImage;
  readonly remoteBuild?: RemoteBuild;
  readonly runOnHost?: (host: HostRecord, script: string, options: { timeoutMs: number; signal?: AbortSignal }) => Promise<{ exitCode: number | null; stdout?: string; stderr: string }>;
  readonly userData?: (hostId: string, serverName: string) => Promise<string> | string;
  readonly dockerOptions?: Omit<DockerBackendOptions, "cliReachingAHostAnotherBackendMade">;
  readonly hostAnswersWithinMs?: number;
  readonly pollMs?: number;
}

type Pending = { readonly kind: string; readonly size: MachineSize };

interface Making {
  readonly architecture: Architecture;
  readonly part: Promise<HostPart>;
  readonly placed: Pending[];
}

interface HostPart {
  readonly record: HostRecord;
  readonly architecture: Architecture;
  readonly cli: DockerCli;
  readonly docker: DockerBackend;
}

interface HostRoom {
  readonly part: HostPart;
  readonly capacity: HostCapacity;
  readonly ok: boolean;
  readonly why: string | null;
  readonly freeMemoryMiB: number;
  readonly usedMemoryMiB: number;
  readonly totalMemoryMiB: number;
}

interface BilledServerOfType extends BilledServer {
  readonly serverType?: string;
  readonly heldBoxes?: boolean;
}

export const HETZNER_COST_ESTIMATE =
  "each host's started hours each day, at most its monthly price with its IPv4, at the price when box stats copied the day, shared among that day's boxes by their hours. A host that held no boxes, such as an image build, is not shared. Today counts up to the last sweep.";

const HOST_KEY = "hetznerHost";
export const HETZNER_KEEP_OFF = `a box's snapshots stay on its Hetzner Cloud host and go when the box is released, as ${PRODUCT} never keeps a host running to hold a snapshot`;
const SNAPSHOTS_TAKEN_ON = "snapshots-taken-on:";

export function hostPartOptions(given: Omit<DockerBackendOptions, "cliReachingAHostAnotherBackendMade"> | undefined, cli: DockerCli): DockerBackendOptions {
  return { ...given, cliReachingAHostAnotherBackendMade: cli, keepOffBecause: HETZNER_KEEP_OFF };
}
const BILLED_PREFIX = "billed:";
const PRICE_CACHE_MS = 3_600_000;
const MAKE_NEXT_AHEAD_ABOVE = 0.75;
const SILENT_HOST_DELETED_AFTER_MS = 24 * 3_600_000;
const ANSWERED_NOTED_EVERY_MS = 60_000;
const OS_MEMORY_MiB = 1024;
const PLAIN_IMAGE_HOST_ANSWERS_WITHIN_MS = 600_000;
const HOST_IMAGE_CACHE_MS = 10 * 60_000;
const HOST_IMAGE_FAILED_KEY: Readonly<Record<Architecture, string>> = { x86: "host-image-failed-at:x86", arm: "host-image-failed-at:arm" };
const HOST_IMAGE_RETRIES_AFTER_MS = [10, 20, 40, 60].map((minutes) => minutes * 60_000);

interface BuildInputs {
  readonly fingerprint: string;
  readonly appSha256: string | null;
  readonly settings: string;
}

interface HostImageFailures {
  readonly atMs: number;
  readonly inARow: number;
  readonly inputs?: BuildInputs;
}

const BUILDS_STOP_AFTER_FAILURES_IN_A_ROW = 3;
const WANTED_BOXES_LIFT_THE_STOP_AFTER_MS = 24 * 3_600_000;
const BUILDS_ONLY_WHEN_WANTED_WITHIN_MS = 3 * 24 * 3_600_000;
const WANTED_NOTED_EVERY_MS = 60_000;
const BOXES_WANTED_AT_KEY: Readonly<Record<Architecture, string>> = { x86: "boxes-wanted-at:x86", arm: "boxes-wanted-at:arm" };

function inputsChanged(before: BuildInputs, now: BuildInputs): boolean {
  const appChanged = before.appSha256 !== null && now.appSha256 !== null && before.appSha256 !== now.appSha256;
  return appChanged || now.fingerprint !== before.fingerprint || now.settings !== before.settings;
}

function retryAfterMs(failures: HostImageFailures): number {
  return HOST_IMAGE_RETRIES_AFTER_MS[Math.min(failures.inARow, HOST_IMAGE_RETRIES_AFTER_MS.length) - 1]!;
}
const HOST_IMAGE_WAITING_KEY: Readonly<Record<Architecture, string>> = { x86: "host-image-waiting", arm: "host-image-waiting:arm" };

const BOXES_REFUSED_FOR_ROOM_KEY = "boxes-refused-for-room-at";
const BUILDS_WAIT_AFTER_BOXES_REFUSED_MS = 30 * 60_000;
const BUILD_TAKES_ABOUT_MS: Readonly<Record<Architecture, number>> = { x86: 45 * 60_000, arm: 20 * 60_000 };
const ROOM_FREED_WITHIN_MS = 60_000;
const ROOM_POLL_MS = 5_000;
const SNAPSHOT_WAITED_FOR_BY_BOXES_MS = 10 * 60_000;
const SNAPSHOT_POLL_FOR_BOXES_MS = 15_000;
const ROOM_ADVICE = "Hetzner limits the shared vCPUs of the whole account, 20 for a new one, across all its projects: free some, or ask Hetzner for more on the account's Limits page in the Console.";

type BuildServerState = "building" | "snapshot" | "left" | "unused" | "deleting";

const BUILD_SERVER_STATE_WORDS: Readonly<Record<BuildServerState, string>> = {
  building: "being built now",
  snapshot: "kept until Hetzner Cloud makes its snapshot",
  left: "left for the next run to carry on with",
  unused: "left with no build to take it",
  deleting: "being deleted",
};

interface BuildServer {
  readonly server: HetznerServer;
  readonly record: HostRecord | null;
  readonly state: BuildServerState;
  readonly why: string | null;
}

interface WaitingForRoom {
  readonly atMs: number;
  readonly why: string;
}
const HOST_IMAGE_BUILD_HOURS = 2;
const BUILD_TARGET: Readonly<Record<string, string>> = { linux: "linux", "linux-desktop-cpu": "desktop", "linux-desktop-wayland-cpu": "desktop-wayland" };
const DOCKER_TARGETS: Readonly<Record<Architecture, readonly DockerKind[]>> = { x86: ["linux", "linux-desktop-cpu", "linux-desktop-wayland-cpu"], arm: ["linux", "linux-desktop-cpu"] };
const ARM_KIND_OF: Readonly<Record<string, string>> = { linux: "linux-arm64", "linux-desktop-cpu": "linux-arm64-desktop-cpu" };
const DOCKER_KIND_OF_ARM: Readonly<Record<string, DockerKind>> = { "linux-arm64": "linux", "linux-arm64-desktop-cpu": "linux-desktop-cpu" };
const ARCHITECTURE_WORDS: Readonly<Record<Architecture, string>> = { x86: "x86", arm: "Arm" };

export function forkRoomRefusal(serverName: string, noRoomBecause: string | null, storage: SnapshotStorage, forkBytes: number | null): string | null {
  const sameHost = `a fork goes on the same Hetzner Cloud host as its snapshot, ${serverName}`;
  if (noRoomBecause) return `${sameHost}, and it has no room for one: ${firstSentence(noRoomBecause)}. Release a box there, then try again`;
  if (storage.totalBytes === null || storage.usedBytes === null || forkBytes === null) return null;
  const free = storage.totalBytes - storage.usedBytes;
  return forkBytes >= free ? `${sameHost}, and its Docker disk has ${gbWords(Math.max(0, free))} free, less than the fork's ${gbWords(forkBytes)}. Delete snapshots or release a box there, then try again` : null;
}

function firstSentence(text: string): string {
  return text.split(/\.(?:\s|$)/)[0]!;
}

function tasksOnHost<Hooks extends SnapshotHooks>(hooks: Hooks, hostId: string): Hooks {
  return { ...hooks, task: (task: TaskRef) => hooks.task({ ...task, host: hostId }) };
}

function unlessAborted<T>(waited: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const leave = () => reject(signal.reason);
    signal.addEventListener("abort", leave, { once: true });
    waited.then(
      (value) => {
        signal.removeEventListener("abort", leave);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", leave);
        reject(error);
      },
    );
  });
}

const LOOK_AGAIN = Symbol("look again");

function holdsTogether(boxes: readonly Pending[], largest: MachineSize): boolean {
  return boxes.reduce((sum, each) => sum + each.size.memoryMiB, 0) <= largest.memoryMiB;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scopedStorage(storage: BackendStorage, prefix: string): BackendStorage {
  return {
    get: (key) => storage.get(prefix + key),
    set: (key, value) => storage.set(prefix + key, value),
    delete: (key) => storage.delete(prefix + key),
    list: async (inner = "") => (await storage.list(prefix + inner)).map((key) => key.slice(prefix.length)),
  };
}

export function armImageOf(image: string | null): string | null {
  return image ? `${image}-arm64` : null;
}

export function dockerConfigForArm(config: DockerConfig): DockerConfig {
  return {
    ...config,
    images: {
      linux: armImageOf(config.images.linux),
      "linux-desktop-cpu": armImageOf(config.images["linux-desktop-cpu"]),
      "linux-desktop": null,
      "linux-desktop-wayland-cpu": null,
    },
  };
}

function armKind(kind: BoxKind): BoxKind {
  const id = ARM_KIND_OF[kind.id]!;
  const info = kindInfo(id);
  return { ...kind, id, label: info.label, description: info.description, capabilities: { ...kind.capabilities, arch: "arm64" } };
}

export class HetznerBackend implements Backend {
  readonly id: string;
  readonly nature = "virtual" as const;
  readonly hostOs = "linux" as const;
  readonly meter: BoxMeter = { chargesForTheDay: (from, to, signal) => this.#chargesForTheDay(from, to, signal), howEstimated: HETZNER_COST_ESTIMATE };
  readonly #config: HetznerConfig;
  readonly #context: BackendContext;
  readonly #options: HetznerBackendOptions;
  readonly #api: Hetzner;
  readonly hostRecords: HetznerHosts;
  readonly #kinds: BoxKind[];
  readonly #dockerConfig: Readonly<Record<Architecture, DockerConfig>>;
  readonly #parts = new Map<string, HostPart>();
  readonly #making = new Map<string, Making>();
  readonly #placedOn = new Map<string, Pending[]>();
  readonly #building = new Map<string, Promise<void>>();
  readonly #reach: HostReach | null;
  readonly #hostImages: HostImages;
  readonly #newestHostImage = new Map<Architecture, { at: number; image: { id: number; label: string } | null }>();
  readonly #buildingHostImage = new Map<Architecture, Promise<void>>();
  readonly #now: () => number;
  #placement: Promise<void> = Promise.resolve();
  #placementTurns = 0;
  readonly #awaitingDocker = new Set<string>();
  #dockerWaitsEnded = 0;
  readonly #prices = new Map<string, { at: number; price: EurosBeforeVat }>();
  #pricing: { at: number; pricing: HetznerPricing } | null = null;
  readonly #serverTypes = new Map<string, ServerType | null>();
  readonly #accountLimit: AccountLimit;
  readonly #wantedNotedAt = new Map<Architecture, number>();

  constructor(config: HetznerConfig, context: BackendContext, options: HetznerBackendOptions) {
    this.id = context.id;
    this.#config = config;
    this.#context = context;
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#accountLimit = new AccountLimit(context.storage, this.#now);
    this.#api = new Hetzner({ token: config.token, fetch: options.fetch, sleep: options.sleep, now: this.#now, ...(context.log ? { log: (line: string) => context.log!(line) } : {}) });
    this.hostRecords = new HetznerHosts({
      api: this.#api,
      storage: context.storage,
      installId: context.installId,
      now: this.#now,
      whenGone: (record, goneAtMs) => this.#billEnded(record, goneAtMs, true),
      rolesManagedElsewhere: [IMAGE_BUILD_ROLE],
      accountLimit: this.#accountLimit,
      log: (line) => context.log?.(line),
    });
    this.#hostImages = new HostImages({
      api: this.#api,
      builds: new HetznerHosts({ api: this.#api, storage: context.storage, installId: context.installId, now: this.#now, whenGone: (record, goneAtMs) => this.#billEnded(record, goneAtMs, false), role: IMAGE_BUILD_ROLE, readyAbandonedAfterMs: BUILD_ABANDONED_AFTER_MS, accountLimit: this.#accountLimit, log: (line) => context.log?.(line) }),
      installLabels: { "bbbox-install": context.installId },
      storage: context.storage,
      now: this.#now,
      fingerprint: options.hostImageFingerprint,
      accountLimit: this.#accountLimit,
    });
    this.#dockerConfig = { x86: config.docker, arm: dockerConfigForArm(config.docker) };
    const x86Kinds = dockerKinds(config.docker).filter((kind) => kind.id !== "linux-desktop");
    const armKinds = config.armServerType ? dockerKinds(this.#dockerConfig.arm).filter((kind) => ARM_KIND_OF[kind.id]).map(armKind) : [];
    this.#kinds = [...x86Kinds, ...armKinds];
    this.#reach = options.reachHost
      ? null
      : new HostReach({ api: this.#api, storage: context.storage, installId: context.installId, tailnet: () => context.tailnet?.() ?? null, sshFrom: config.sshFrom, sshBinary: options.sshBinary, dockerBinary: options.dockerOptions?.binary });
  }

  readonly #disposed = new AbortController();

  async dispose(): Promise<void> {
    this.#disposed.abort(new Error(`${PRODUCT} disposed this Hetzner Cloud backend, as it reloaded or disabled it`));
    await this.#reach?.dispose();
  }

  #untilDisposed(signal: AbortSignal | undefined): AbortSignal {
    return signal ? AbortSignal.any([signal, this.#disposed.signal]) : this.#disposed.signal;
  }

  get label(): string {
    return "Hetzner Cloud";
  }

  kinds(): BoxKind[] {
    return this.#kinds;
  }

  largestBox(kind: string): MachineSize | null {
    if (!this.#kinds.some((each) => each.id === kind)) return null;
    const type = this.#serverTypes.get(this.#typeOf(this.#architectureOfKind(kind)));
    return type ? this.#largestBoxOn(type) : null;
  }

  get #architectures(): Architecture[] {
    return this.#config.armServerType ? ["x86", "arm"] : ["x86"];
  }

  #kind(id: string): BoxKind {
    const kind = this.#kinds.find((each) => each.id === id);
    if (!kind) throw new BackendError("unsupported", `${this.label} does not offer ${id} boxes.`);
    return kind;
  }

  #architectureOfKind(kind: string): Architecture {
    return DOCKER_KIND_OF_ARM[kind] ? "arm" : "x86";
  }

  #dockerKindOf(kind: string): string {
    return DOCKER_KIND_OF_ARM[kind] ?? kind;
  }

  #architectureOfType(serverType: string): Architecture {
    return serverType === this.#config.armServerType || /^cax/.test(serverType) ? "arm" : "x86";
  }

  #typeOf(architecture: Architecture): string {
    return architecture === "arm" ? this.#config.armServerType! : this.#config.serverType;
  }

  async capacity(kind: string, size: MachineSize, _pending: readonly Pending[], signal?: AbortSignal): Promise<Capacity> {
    this.#kind(kind);
    const architecture = this.#architectureOfKind(kind);
    const misfit = await this.#misfit(size, architecture, signal);
    if (misfit?.largest) return { ok: false, message: `${this.label} cannot take this ${kind} box: ${misfit.why}.`, warm: null, hosts: [], largestItHolds: misfit.largest };
    const rooms = await this.#rooms(kind, size, signal);
    const hosts = rooms.map((room) => room.capacity);
    if (rooms.some((room) => room.ok)) return { ok: true, message: null, warm: null, hosts };
    const why = misfit?.why ?? (await this.#whyNoNewHost(size, architecture, signal));
    if (why === null || (!misfit && (await this.#idleHostToFree(size, architecture, signal)))) return { ok: true, message: null, warm: null, hosts: [...hosts, this.#newHostCapacity(architecture)] };
    const onHosts = rooms.map((room) => room.why).filter(Boolean);
    return { ok: false, message: `${this.label} cannot take this ${kind} box: ${[...onHosts, why].join("; ")}.`, warm: null, hosts };
  }

  async acquire(box: BoxIdentity, previous: Guest | null, hooks: AcquireHooks, signal: AbortSignal): Promise<Guest> {
    this.#kind(box.kind);
    await this.#noteWanted(this.#architectureOfKind(box.kind));
    const resumedOn = typeof previous?.data?.[HOST_KEY] === "string" ? String(previous.data[HOST_KEY]) : null;
    const dockerKind = this.#dockerKindOf(box.kind);
    const placing: Pending = { kind: dockerKind, size: box.size };
    const part = resumedOn ? await this.#partOf(resumedOn, signal) : await this.#place(box, placing, hooks, signal);
    if (!part) throw new BackendError("gone", `The Hetzner Cloud host of ${box.name} is gone.`);
    try {
      const own = (guest: Guest): Guest => ({ ...guest, host: part.record.serverName, data: { ...guest.data, [HOST_KEY]: part.record.hostId } });
      await this.hostRecords.markBusy(part.record.hostId);
      if (!resumedOn) {
        const started = performance.now();
        if (await this.#imageReady(part, dockerKind, signal)) hooks.timing("build image", Math.round(performance.now() - started));
      }
      const made = await part.docker.acquire({ ...box, kind: dockerKind }, previous ? { ...previous, data: { ...previous.data } } : null, { ...hooks, claim: (guest) => hooks.claim(own(guest)) }, signal);
      void this.#makeNextAhead(part.architecture).catch((error) => this.#context.logError("make the next Hetzner Cloud host ahead", error));
      return own(made);
    } finally {
      this.#placedNoLonger(part.record.hostId, placing);
    }
  }

  #placeOn(hostId: string, placing: Pending): void {
    const placed = this.#placedOn.get(hostId);
    if (placed) placed.push(placing);
    else this.#placedOn.set(hostId, [placing]);
  }

  #placedNoLonger(hostId: string, placing: Pending): void {
    const placed = this.#placedOn.get(hostId);
    if (!placed) return;
    const at = placed.indexOf(placing);
    if (at >= 0) placed.splice(at, 1);
    if (!placed.length) this.#placedOn.delete(hostId);
  }

  async release(guest: Guest, hooks: ReleaseHooks, signal?: AbortSignal): Promise<void> {
    const part = await this.#partOfGuest(guest, signal);
    if (!part) {
      hooks.timing("delete", 0);
      return;
    }
    await part.docker.release(guest, hooks, signal);
    await this.hostRecords.markBusy(part.record.hostId);
  }

  async relabel(guest: Guest, box: BoxIdentity): Promise<void> {
    const part = await this.#partOfGuest(guest);
    if (part) await part.docker.relabel(guest, { ...box, kind: this.#dockerKindOf(box.kind) });
  }

  async power(guest: Guest, signal?: AbortSignal): Promise<PowerState | null> {
    const hostId = this.#hostIdOf(guest);
    if (!hostId) return null;
    const record = await this.hostRecords.record(hostId);
    if (!record || record.state === "deleting") return null;
    const part = await this.#partOf(hostId, signal).catch(() => null);
    return part ? part.docker.power(guest, signal) : "unknown";
  }

  async start(guest: Guest, signal?: AbortSignal): Promise<void> {
    await (await this.#requirePart(guest, signal)).docker.start(guest, signal);
  }

  async stop(guest: Guest, signal?: AbortSignal): Promise<void> {
    await (await this.#requirePart(guest, signal)).docker.stop(guest, signal);
  }

  resizing(kind: string): Resizing | null {
    return this.#kinds.some((each) => each.id === kind) ? { cores: "live", memory: "live", disk: "no", shrinks: true } : null;
  }

  async planResize(guest: Guest, kind: string, to: MachineSize, pending: readonly Pending[], signal?: AbortSignal): Promise<ResizePlan> {
    const plan = await (await this.#requirePart(guest, signal)).docker.planResize(guest, this.#dockerKindOf(kind), to, pending, signal);
    const misfit = await this.#misfit(to, this.#architectureOfKind(kind), signal);
    if (!misfit?.largest) return plan;
    return { ...plan, room: { ...plan.room, ok: false, message: `${this.label} cannot resize this ${kind} box: ${misfit.why}.`, agentMessage: null, largestItHolds: misfit.largest } };
  }

  async resize(guest: Guest, kind: string, to: MachineSize, options: { readonly restart: boolean }, signal?: AbortSignal): Promise<Guest> {
    const part = await this.#requirePart(guest, signal);
    const resized = await part.docker.resize(guest, this.#dockerKindOf(kind), to, options, signal);
    return { ...resized, host: part.record.serverName, data: { ...resized.data, [HOST_KEY]: part.record.hostId } };
  }

  async fromCurrentBuild(guest: Guest, kind: string, signal?: AbortSignal): Promise<boolean | null> {
    const part = await this.#partOfGuest(guest, signal);
    return part ? part.docker.fromCurrentBuild(guest, this.#dockerKindOf(kind), signal) : null;
  }

  async held(signal?: AbortSignal): Promise<HeldGuest[]> {
    await this.hostRecords.adoptUnclaimedHosts(signal).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      this.#context.logError("find this install's Hetzner Cloud hosts", error);
    });
    const all: HeldGuest[] = [];
    for (const record of await this.hostRecords.records()) {
      if (record.state !== "ready") continue;
      try {
        const part = await this.#partOf(record.hostId, signal);
        if (!part) continue;
        for (const guest of await part.docker.held(signal)) {
          const owner = guest.owner && part.architecture === "arm" && guest.owner.kind && ARM_KIND_OF[guest.owner.kind] ? { ...guest.owner, kind: ARM_KIND_OF[guest.owner.kind]! } : guest.owner;
          all.push({ ...guest, owner, host: record.serverName, data: { ...guest.data, [HOST_KEY]: record.hostId } });
        }
        await this.#answered(record);
      } catch (error) {
        if (signal?.aborted) throw error;
        this.#context.logError(`list the boxes on Hetzner Cloud host ${record.serverName}`, error);
      }
    }
    return all;
  }

  async transports(guest: Guest, kind: string): Promise<BoxTransports> {
    return (await this.#requirePart(guest)).docker.transports(guest, this.#dockerKindOf(kind));
  }

  identitySource(kind: string): IdentitySource | null {
    return this.#kinds.some((each) => each.id === kind) ? "value" : null;
  }

  snapshotting(kind: string): Snapshotting | null {
    return this.#kinds.some((each) => each.id === kind) ? withDesktopForkSafety(kind, dockerOffer(HETZNER_KEEP_OFF)) : null;
  }

  async planSnapshots(guest: Guest, kind: string, target: SnapshotRef | null, signal?: AbortSignal): Promise<SnapshotPlan> {
    const part = await this.#requirePart(guest, signal);
    const plan = await part.docker.planSnapshots(guest, this.#dockerKindOf(kind), target, signal);
    if (!plan.fork.ok || !plan.fork.size) return plan;
    const room = await part.docker.capacity(this.#dockerKindOf(kind), plan.fork.size, [], signal);
    const why = forkRoomRefusal(part.record.serverName, room.ok ? null : room.message, plan.storage, plan.fork.bytes);
    return { ...plan, fork: why ? { ...plan.fork, ok: false, why } : plan.fork };
  }

  async snapshot(guest: Guest, take: SnapshotTake, hooks: SnapshotHooks, signal?: AbortSignal): Promise<SnapshotTaken> {
    const part = await this.#requirePart(guest, signal);
    await this.#context.storage.set(SNAPSHOTS_TAKEN_ON + part.record.hostId, true);
    return part.docker.snapshot(guest, take, tasksOnHost(hooks, part.record.hostId), signal);
  }

  async heldSnapshots(signal?: AbortSignal): Promise<readonly HeldSnapshot[]> {
    const all: HeldSnapshot[] = [];
    for (const key of await this.#context.storage.list(SNAPSHOTS_TAKEN_ON)) {
      const hostId = key.slice(SNAPSHOTS_TAKEN_ON.length);
      const record = await this.hostRecords.record(hostId);
      if (!record) {
        await this.#context.storage.delete(key);
        continue;
      }
      const part = await this.#partOf(hostId, signal);
      if (!part) continue;
      try {
        all.push(...(await part.docker.heldSnapshots(signal)).map((held) => this.#heldOn(part, held)));
      } catch (error) {
        if (signal?.aborted) throw error;
        this.#context.logError(`list the snapshots on Hetzner Cloud host ${record.serverName}`, error);
      }
    }
    return all;
  }

  async snapshotsOn(guest: Guest, signal?: AbortSignal): Promise<readonly HeldSnapshot[]> {
    const part = await this.#partOfGuest(guest, signal);
    if (!part || !(await this.#context.storage.get(SNAPSHOTS_TAKEN_ON + part.record.hostId))) return [];
    return (await part.docker.snapshotsOn(guest, signal)).map((held) => this.#heldOn(part, held));
  }

  async deleteSnapshot(ref: SnapshotRef, hooks: SnapshotHooks, signal?: AbortSignal): Promise<void> {
    const part = await this.#partOfGuest(ref.guest, signal);
    if (part) await part.docker.deleteSnapshot(ref, tasksOnHost(hooks, part.record.hostId), signal);
  }

  async providerTask(task: TaskRef, signal?: AbortSignal): Promise<TaskOutcome> {
    const part = task.host ? await this.#partOf(task.host, signal) : null;
    if (!part) return { state: "missing", words: "Its Hetzner Cloud host is gone, and the box's snapshots went with it." };
    return part.docker.providerTask(task);
  }

  async powerOff(guest: Guest, signal?: AbortSignal): Promise<void> {
    await (await this.#requirePart(guest, signal)).docker.powerOff(guest, signal);
  }

  async adoptSnapshot(ref: SnapshotRef, box: BoxIdentity, identity: GuestIdentity, hooks: CopyHooks, signal?: AbortSignal): Promise<Guest> {
    const part = await this.#requirePart(ref.guest, signal);
    const own = (guest: Guest) => this.#ownedBy(part, guest);
    const made = await part.docker.adoptSnapshot(ref, { ...box, kind: this.#dockerKindOf(box.kind) }, identity, { ...tasksOnHost(hooks, part.record.hostId), claimed: (guest) => hooks.claimed(own(guest)) }, signal);
    return own(made);
  }

  async forkSnapshot(ref: SnapshotRef, box: BoxIdentity, previous: Guest | null, hooks: AcquireHooks, signal: AbortSignal): Promise<Guest> {
    const part = await this.#requirePart(ref.guest, signal);
    const own = (guest: Guest) => this.#ownedBy(part, guest);
    await this.hostRecords.markBusy(part.record.hostId);
    const made = await part.docker.forkSnapshot(ref, { ...box, kind: this.#dockerKindOf(box.kind) }, previous, { ...hooks, claim: (guest) => hooks.claim(own(guest)) }, signal);
    return own(made);
  }

  async startForForkCheck(guest: Guest, signal: AbortSignal): Promise<void> {
    await (await this.#requirePart(guest, signal)).docker.startForForkCheck(guest, signal);
  }

  async armFork(guest: Guest, arming: ForkArming, signal?: AbortSignal): Promise<void> {
    await (await this.#requirePart(guest, signal)).docker.armFork(guest, arming, signal);
  }

  async disarmFork(guest: Guest, signal?: AbortSignal): Promise<void> {
    const part = await this.#partOfGuest(guest, signal);
    if (part) await part.docker.disarmFork(guest, signal);
  }

  async guestIdentity(guest: Guest): Promise<GuestIdentity> {
    return (await this.#requirePart(guest)).docker.guestIdentity(guest);
  }

  async leasedAddressNow(guest: Guest, signal?: AbortSignal): Promise<LeasedAddressNow> {
    const part = await this.#partOfGuest(guest, signal);
    return part ? part.docker.leasedAddressNow(guest, signal) : { power: "gone", leased: null };
  }

  async boxHasNoGuest(boxId: string, lastKnown: Guest, signal?: AbortSignal): Promise<boolean> {
    const part = await this.#partOfGuest(lastKnown, signal);
    return part ? part.docker.boxHasNoGuest(boxId, lastKnown, signal) : true;
  }

  async addressesGivenByProvider(guest: Guest, signal?: AbortSignal): Promise<readonly string[]> {
    return (await this.#requirePart(guest, signal)).docker.addressesGivenByProvider(guest, signal);
  }

  #ownedBy(part: HostPart, guest: Guest): Guest {
    return { ...guest, host: part.record.serverName, data: { ...guest.data, [HOST_KEY]: part.record.hostId } };
  }

  #heldOn(part: HostPart, held: HeldSnapshot): HeldSnapshot {
    const owner = held.owner && part.architecture === "arm" && held.owner.kind && ARM_KIND_OF[held.owner.kind] ? { ...held.owner, kind: ARM_KIND_OF[held.owner.kind]! } : held.owner;
    return { ...held, owner, guest: this.#ownedBy(part, held.guest) };
  }

  async maintain(given?: AbortSignal): Promise<void> {
    const signal = this.#untilDisposed(given);
    for (const architecture of this.#architectures) await this.#largestFor(architecture, signal);
    const hostSweepFailed = await this.hostRecords.sweep(signal).then(() => null, asError);
    await this.#hostImages.reconcile((line) => this.#context.log?.(line), signal).catch((error) => this.#context.logError("reconcile host image snapshots", error));
    const buildSweepFailed = await this.#hostImages.builds.sweep(signal).then(() => null, asError);
    const failed = [hostSweepFailed, buildSweepFailed].filter((each): each is Error => each !== null);
    await this.#deleteBuildServersNoBuildUses(signal).catch((error) => this.#context.logError("delete the Hetzner Cloud host image build servers no build uses", error));
    await this.#removeFromTailnet("every one this install has no host for", signal);
    await this.#labelOwnPrimaryIps(signal).catch((error) => this.#context.logError("label the primary IPs of this install's Hetzner Cloud servers", error));
    await this.#tendHosts(signal);
    if (failed.length === 1) throw failed[0];
    if (failed.length > 1) throw new Error(failed.map((each) => each.message).join(" Also: "));
    for (const architecture of this.#architectures) {
      const due = await this.#hostImageBuildDue(architecture, signal).catch(() => null);
      if (due) void this.buildHostImage(due, undefined, architecture).catch((error) => this.#context.logError(`build a Hetzner Cloud ${ARCHITECTURE_WORDS[architecture]} host image`, error));
    }
  }

  async #tendHosts(signal: AbortSignal): Promise<void> {
    const idleMs = this.#config.idleMinutes * 60_000;
    for (const record of await this.hostRecords.records()) {
      if (record.state !== "ready" || this.hostRecords.isMakingInThisProcess(record.hostId) || this.#awaitingDocker.has(record.hostId)) continue;
      const tended = await this.#partOf(record.hostId, signal).catch(() => null);
      await tended?.docker.maintain(signal).catch(() => undefined);
      if (this.#now() - record.lastBusyAtMs < idleMs || this.#placementTurns > 0) continue;
      await this.#inPlacementTurn(() => this.#deleteIfIdle(record, idleMs, signal), signal);
    }
  }

  async #deleteIfIdle(record: HostRecord, idleMs: number, signal: AbortSignal): Promise<void> {
    const part = await this.#partOf(record.hostId, signal).catch(() => null);
    const boxes = part ? await part.docker.held(signal).catch(() => null) : null;
    if (boxes === null) {
      if (this.#neverAnsweredOrLongSilent(record, idleMs)) await this.#deleteHost(record, signal);
      return;
    }
    await this.#answered(record);
    if (boxes.length > 0) {
      await this.hostRecords.markBusy(record.hostId);
      return;
    }
    await this.#deleteHost(record, signal);
  }

  async doctor(signal?: AbortSignal): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];
    const notes = [`This install's ID is ${this.#context.installId}. Its servers carry the label bbbox-install=${this.#context.installId}.`];
    const push = (id: CheckId, name: string, status: DoctorCheck["status"], detail: string, fix: string | null = null) => checks.push({ id, name, status, detail, fix });

    let records: HostRecord[] = [];
    try {
      records = await this.hostRecords.records();
      const unclaimed = await this.hostRecords.unclaimedServers(signal);
      const unusedBuilds = (await this.#buildServers(signal)).filter((build) => build.state === "unused");
      push("hetzner.api", "Hetzner Cloud API", "ok", `The token reads the project: ${records.length} host${records.length === 1 ? "" : "s"} of this install.`);
      if (unclaimed.length || unusedBuilds.length) {
        const hosts = unclaimed.length ? `${unclaimed.map((each) => `${each.name} (made ${new Date(each.createdAtMs).toISOString()})`).join(", ")} carry this install's label, but are not hosts ${PRODUCT} knows. The sweep adopts a host's server, as after lost storage, and deletes any other 10 minutes after it was made.` : "";
        const builds = unusedBuilds.length ? `${unusedBuilds.map((build) => `${build.server.name} (made ${new Date(build.server.createdAtMs).toISOString()}), as ${build.why}`).join("; ")}: ${unusedBuilds.length === 1 ? "a host image build server" : "host image build servers"} no build uses. The sweep deletes ${unusedBuilds.length === 1 ? "it" : "each"} 10 minutes after it was made.` : "";
        push("hetzner.unclaimed", "Servers no host claims", "warn", [hosts, builds].filter(Boolean).join(" "), "Wait for the next sweep, or delete them in Hetzner's Console.");
      } else {
        push("hetzner.unclaimed", "Servers no host claims", "ok", `Every server with this install's label is a host ${PRODUCT} knows, or a host image build server a build uses.`);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      const unauthorised = error instanceof HetznerError && error.unauthorised;
      push("hetzner.api", "Hetzner Cloud API", "fail", message(error), unauthorised ? "Make a Read & Write API token in the project's Security page, and paste it into the backend's settings." : "Check that BB's server reaches api.hetzner.cloud.");
      push("hetzner.unclaimed", "Servers no host claims", "skipped", "Skipped until the checks above pass.");
    }

    const unreachable = this.#reach?.canReach() ?? null;
    const tailnetOn = (this.#context.tailnet?.() ?? null) !== null;
    if (unreachable) push("hetzner.reach", "Reaching hosts", "fail", unreachable + ".", "Turn the tailnet on, or set SSH from.");
    else push("hetzner.reach", "Reaching hosts", "ok", tailnetOn ? `Over the tailnet: each host joins it as it starts, with a key ${PRODUCT} makes for it, and its SSH is closed to the internet.` : `Over the internet, from ${this.#config.sshFrom.join(", ")}, with ${PRODUCT}'s own SSH key.`);

    await this.#accountLimitCheck(push, signal);

    for (const architecture of this.#architectures) {
      await this.#serverTypeCheck(architecture, push, signal);
      await this.#sizesCheck(architecture, checks, signal);
      await this.#hostImageCheck(architecture, push, signal);
    }

    const live = records.filter((record) => record.state !== "deleting");
    if (!records.length) {
      push("hetzner.hosts", "Hosts", "ok", `None now. One is made when a box needs it, up to ${this.#config.mostHosts} at once, and deleted after ${this.#config.idleMinutes} minutes with no box.`);
    } else {
      const lines = [];
      for (const record of records) {
        const part = record.state === "ready" ? await this.#partOf(record.hostId, signal).catch(() => null) : null;
        const boxes = part ? await part.docker.held(signal).then((held) => held.length).catch(() => null) : null;
        const price = await this.#price(record.serverType, signal).catch(() => null);
        const hours = price ? `${euros(spentThisMonth([{ hostId: record.hostId, startedAtMs: record.claimedAtMs, endedAtMs: null }], price, this.#now()))} for its hours so far this month at list price, with IPv4` : `its hours this month, at a list price ${PRODUCT} could not read`;
        const state = record.state === "deleting" ? "being deleted" : record.state;
        lines.push(`${record.serverName} (${record.serverType}): ${state}, ${hostAgeWords(this.#now() - record.claimedAtMs)}, ${boxes === null ? "boxes unknown" : `${boxes} box${boxes === 1 ? "" : "es"}`}, ${hours}`);
      }
      push("hetzner.hosts", "Hosts", "ok", `${lines.join("; ")}.`);
    }

    await this.#resourceChecks(push, signal);

    const hours = await this.#hostHoursAtListPrice(signal).catch((error: unknown) => asError(error));
    if (hours instanceof Error) {
      const limited = this.#config.monthlyLimitEurosBeforeVat !== null;
      push("hetzner.spend", "Hours of hosts and image builds at list price", limited ? "warn" : "ok", `${PRODUCT} cannot count ${HOURS_AT_LIST_PRICE}: ${message(hours)}`, limited ? `${PRODUCT} makes no host while it cannot read the prices to keep to the monthly limit.` : null);
    } else {
      const limit = this.#config.monthlyLimitEurosBeforeVat;
      const status = limit !== null && hours >= limit ? "warn" : "ok";
      const running = live.length;
      const nextHour = await this.#nextHourWithANewHost("x86", signal).catch(() => null);
      const more = `an hour more of ${running ? `the ${running} host${running === 1 ? "" : "s"} and ` : ""}a new one`;
      const projection = nextHour === null ? `${PRODUCT} could not read the list price of a new host, so what ${more} would take it to is not known.` : `${more.charAt(0).toUpperCase()}${more.slice(1)} would take it to ${euros(hours + nextHour)}${limit !== null && hours + nextHour > limit ? ", past the limit, so no new host is made now" : ""}.`;
      const counted = `${HOURS_AT_LIST_PRICE.charAt(0).toUpperCase()}${HOURS_AT_LIST_PRICE.slice(1)}: ${euros(hours)} before VAT${limit === null ? ", with no limit set" : `, of the ${euros(limit)} limit`}. It leaves out ${HOURS_LEAVE_OUT}.`;
      push("hetzner.spend", "Hours of hosts and image builds at list price", status, `${counted} ${projection}`, status === "warn" ? `${PRODUCT} makes no host past the limit. Raise it in the backend's settings, or wait for next month.` : null);
    }

    for (const record of live.filter((each) => each.state === "ready")) {
      const part = await this.#partOf(record.hostId, signal).catch(() => null);
      const report = part ? await part.docker.doctor(signal).catch((error: unknown) => error as Error) : new Error(`${PRODUCT} cannot reach it`);
      if (report instanceof Error) push(`hetzner.host.${record.serverName}`, `Docker on ${record.serverName}`, "fail", message(report), "Check the host's network, or let the sweep delete it.");
      else push(`hetzner.host.${record.serverName}`, `Docker on ${record.serverName}`, report.ok ? "ok" : "fail", report.summary, report.ok ? null : report.checks.find((each) => each.status === "fail")?.fix ?? null);
      const lines = report instanceof Error || !(await this.#context.storage.get(SNAPSHOTS_TAKEN_ON + record.hostId)) ? null : snapshotLinesOf(report.checks);
      if (lines) push(`hetzner.snapshots.${record.serverName}`, `Snapshots on ${record.serverName}`, lines.status, `${lines.detail} Kept snapshots: off, as ${HETZNER_KEEP_OFF}.`);
    }

    const failed = checks.find((each) => each.status === "fail");
    return { ok: !failed, summary: failed ? `${failed.name}: ${failed.detail}` : `${this.label}: ${live.length} host${live.length === 1 ? "" : "s"}`, checks, notes };
  }

  async #labelOwnPrimaryIps(signal?: AbortSignal): Promise<void> {
    const install = this.hostRecords.installLabels;
    const ours = new Map((await this.#api.servers(install, signal)).map((server) => [server.id, server]));
    for (const ip of await this.#api.primaryIps({}, signal)) {
      const owner = ip.assigneeId === null ? undefined : ours.get(ip.assigneeId);
      if (!owner || ip.labels[LABEL.install] !== undefined) continue;
      const ownerLabels = Object.fromEntries([LABEL.install, LABEL.host, LABEL.role].flatMap((key) => (owner.labels[key] === undefined ? [] : [[key, owner.labels[key]!]])));
      await this.#api.setPrimaryIpLabels(ip.id, { ...ip.labels, ...ownerLabels }, signal);
      this.#context.log?.(`Labelled primary IP ${ip.ip} of Hetzner Cloud server ${owner.name} with ${LABEL.install}=${this.#context.installId}, as ${PRODUCT} made it with the server.`);
    }
  }

  async #resourceChecks(push: (id: CheckId, name: string, status: DoctorCheck["status"], detail: string, fix?: string | null) => void, signal?: AbortSignal): Promise<void> {
    const install = this.hostRecords.installLabels;
    let found: { servers: HetznerServer[]; ips: HetznerPrimaryIp[]; volumes: HetznerVolume[]; snapshots: HetznerImage[]; pricing: HetznerPricing | null };
    try {
      const [servers, ips, volumes, snapshots] = await Promise.all([this.#api.servers({}, signal), this.#api.primaryIps({}, signal), this.#api.volumes({}, signal), this.#api.snapshots(install, signal)]);
      found = { servers, ips, volumes, snapshots, pricing: await this.#pricingNow(signal).catch(() => null) };
    } catch (error) {
      if (signal?.aborted) throw error;
      push("hetzner.resources", RESOURCES_CHECK, "skipped", `Hetzner Cloud did not list the project's servers, primary IPs and volumes: ${message(error)}`);
      push("hetzner.unlabelled", UNLABELLED_CHECK, "skipped", "Skipped until the project's resources can be listed.");
      return;
    }
    const now = this.#now();
    const isOurs = (labels: Readonly<Record<string, string>>) => labels[LABEL.install] === this.#context.installId;
    const ourServers = new Map(found.servers.filter((server) => isOurs(server.labels)).map((server) => [server.id, server]));
    const ipIsOurs = (ip: HetznerPrimaryIp) => isOurs(ip.labels) || (ip.assigneeId !== null && ourServers.has(ip.assigneeId));
    const price = (byLocation: Readonly<Record<string, EurosBeforeVat>> | undefined, location: string) => byLocation?.[location] ?? null;
    const serverPrice = (server: HetznerServer) => price(found.pricing?.serverTypes[server.serverType], server.location);
    const ipPrice = (ip: HetznerPrimaryIp) => price(found.pricing?.primaryIps[ip.type], ip.location);
    const volumePrice = (volume: HetznerVolume) => (found.pricing?.volumePerGBMonth != null ? volume.sizeGB * found.pricing.volumePerGBMonth : null);
    const billed = (createdAtMs: number, each: EurosBeforeVat | null) => (each ? `${perHour(each.hourly)}, ${euros(billedThisMonth({ hostId: "", startedAtMs: createdAtMs, endedAtMs: null }, each, now))} so far this month` : "its price not known");
    const buildStates = new Map((await this.#buildServers(signal, found.servers).catch(() => [])).map((build) => [build.server.id, build.state]));
    const buildWords = (server: HetznerServer) => {
      const state = buildStates.get(server.id);
      return server.labels[LABEL.role] === IMAGE_BUILD_ROLE ? `, a host image build${state ? ` ${BUILD_SERVER_STATE_WORDS[state]}` : ""}` : "";
    };
    const serverWords = (server: HetznerServer) => `${server.name} (${server.serverType}${buildWords(server)}), ${billed(server.createdAtMs, serverPrice(server))}`;
    const ipWords = (ip: HetznerPrimaryIp) => {
      const on = ip.assigneeId === null ? "on no server" : `on ${found.servers.find((server) => server.id === ip.assigneeId)?.name ?? `server ${ip.assigneeId}`}`;
      return `${ip.ip} (${ip.type === "ipv4" ? "IPv4" : "IPv6"}, ${on}), ${billed(ip.createdAtMs, ipPrice(ip))}`;
    };
    const volumeWords = (volume: HetznerVolume) => {
      const monthly = volumePrice(volume);
      return `${volume.name} (${volume.sizeGB} GB), ${monthly === null ? "its price not known" : `about ${euros(monthly)} a month`}`;
    };
    const snapshotWords = (snapshot: HetznerImage) => {
      const perGB = found.pricing?.imagePerGBMonth ?? null;
      const size = snapshot.compressedSizeGB;
      return `${snapshot.id} (${size === null ? "size not known yet" : `${size.toFixed(1)} GB`}), ${size === null || perGB === null ? "its price not known" : `about ${euros(size * perGB)} a month`}`;
    };
    const group = (what: string, items: readonly string[]) => `${what}: ${items.length ? items.join("; ") : "none"}.`;
    const ourIps = found.ips.filter(ipIsOurs);
    const ourVolumes = found.volumes.filter((volume) => isOurs(volume.labels));
    const hourlyPrices = [...[...ourServers.values()].map(serverPrice), ...ourIps.map(ipPrice)];
    push(
      "hetzner.resources",
      RESOURCES_CHECK,
      "ok",
      [
        group("Servers", [...ourServers.values()].map(serverWords)),
        group("Primary IPs", ourIps.map(ipWords)),
        group("Volumes", ourVolumes.map(volumeWords)),
        group("Snapshots", found.snapshots.map(snapshotWords)),
        hourlyWords(hourlyPrices),
      ].join(" "),
    );
    const labelled = (labels: Readonly<Record<string, string>>) => labels[LABEL.install] !== undefined;
    const age = (createdAtMs: number) => `made ${new Date(createdAtMs).toISOString()}, ${ageWords(now - createdAtMs)} ago`;
    const unlabelled = [
      ...found.servers.filter((server) => !labelled(server.labels)).map((server) => `${server.name}, a ${server.serverType} server ${age(server.createdAtMs)}, ${billed(server.createdAtMs, serverPrice(server))}`),
      ...found.ips.filter((ip) => !labelled(ip.labels) && !ipIsOurs(ip)).map((ip) => `${ip.name || ip.ip}, a primary ${ip.type === "ipv4" ? "IPv4" : "IPv6"} address ${ip.ip} ${ip.assigneeId === null ? "on no server" : `on ${found.servers.find((server) => server.id === ip.assigneeId)?.name ?? `server ${ip.assigneeId}`}`}, ${age(ip.createdAtMs)}, ${billed(ip.createdAtMs, ipPrice(ip))}`),
      ...found.volumes.filter((volume) => !labelled(volume.labels)).map((volume) => `${volume.name}, a ${volume.sizeGB} GB volume ${age(volume.createdAtMs)}, ${volumePrice(volume) === null ? "its price not known" : `about ${euros(volumePrice(volume)!)} a month`}`),
    ];
    if (!unlabelled.length) {
      push("hetzner.unlabelled", UNLABELLED_CHECK, "ok", `Every server, primary IP and volume in the project carries a ${LABEL.install} label.`);
      return;
    }
    push(
      "hetzner.unlabelled",
      UNLABELLED_CHECK,
      "warn",
      `${unlabelled.join("; ")}. ${unlabelled.length === 1 ? "It carries" : "They carry"} no ${LABEL.install} label, so ${PRODUCT} cannot tell whether ${unlabelled.length === 1 ? "it is" : "they are"} yours. ${PRODUCT} never deletes ${unlabelled.length === 1 ? "it" : "them"}.`,
      "Check each in Hetzner's Console, and delete any you do not need.",
    );
  }

  async #accountLimitCheck(push: (id: CheckId, name: string, status: DoctorCheck["status"], detail: string, fix?: string | null) => void, signal?: AbortSignal): Promise<void> {
    const name = "Account's limit";
    const last = await this.#accountLimit.last();
    if (!last) {
      push("hetzner.limit", name, "ok", "Hetzner Cloud refused no server for the account's limit since it last made one.");
      return;
    }
    const builds = await this.#buildServersHoldWords(signal).catch(() => "");
    if (this.#now() < last.untilMs) {
      push("hetzner.limit", name, "fail", `${coolingDownWords(last)}. Until then ${PRODUCT} makes no new host and builds no host image: a box goes on a host with room, or to another backend.${builds}`, ROOM_ADVICE);
      return;
    }
    push("hetzner.limit", name, "ok", `${refusedWords(last)}. The next box that needs a new host asks Hetzner Cloud again.${builds}`);
  }

  async #sizesCheck(architecture: Architecture, checks: DoctorCheck[], signal?: AbortSignal): Promise<void> {
    const name = this.#typeOf(architecture);
    const type = await this.#serverTypeNow(name, signal).catch(() => null);
    if (!type) return;
    const largest = this.#largestBoxOn(type);
    const kinds = this.#kinds.filter((kind) => this.#architectureOfKind(kind.id) === architecture).map((kind) => ({ kind: kind.id, settings: this.#context.kind(kind.id), largest }));
    const sizes = sizesCheck({
      id: architecture === "arm" ? "hetzner.arm-sizes" : "hetzner.sizes",
      name: architecture === "arm" ? "Room for each Arm kind" : "Room for each kind",
      host: `A ${name} host`,
      has: `${type.cores} cores and ${type.memoryGB} GB memory`,
      keepsMiB: OS_MEMORY_MiB + this.#config.docker.reserveMemoryMiB,
      kinds,
    });
    if (!sizes) return;
    const neverFit = kinds
      .filter(({ settings }) => settings.enabled)
      .flatMap(({ kind, settings }) => {
        const over = settings.presets.filter((size) => !fits(size, largest));
        return over.length ? [`${kind} ${list(over.map((size) => (size.preset ? `${size.preset} (${describeSize(size)})` : describeSize(size))), "and")}`] : [];
      });
    const presets = neverFit.length ? ` The largest box it holds is ${sizeWords(largest)}, so these presets never fit: ${neverFit.join("; ")}.` : "";
    checks.push({ ...sizes, detail: sizes.detail + presets, ...(sizes.status === "ok" ? {} : { fix: `Choose a larger server type in the backend's settings, or make the kinds' presets smaller in ${PRODUCT}'s settings, under Kinds.` }) });
  }

  async #serverTypeCheck(architecture: Architecture, push: (id: CheckId, name: string, status: DoctorCheck["status"], detail: string, fix?: string | null) => void, signal?: AbortSignal): Promise<void> {
    const id: CheckId = architecture === "arm" ? "hetzner.arm-type" : "hetzner.type";
    const wanted = this.#typeOf(architecture);
    const type = await this.#serverTypeNow(wanted, signal).catch((error: unknown) => error as Error);
    const example = architecture === "arm" ? "cax31" : "cpx42";
    if (type instanceof Error || !type) {
      push(id, `Server type ${wanted}`, "fail", type instanceof Error ? message(type) : `Hetzner Cloud has no server type ${wanted}.`, `Choose a server type Hetzner Cloud sells, such as ${example}.`);
    } else if (this.#architectureOfType(type.name) !== architecture || (type.architecture !== "" && (type.architecture === "arm") !== (architecture === "arm"))) {
      push(id, `Server type ${type.name}`, "fail", `${type.name} is not an ${ARCHITECTURE_WORDS[architecture]} server type.`, `Choose an ${ARCHITECTURE_WORDS[architecture]} server type, such as ${example}.`);
    } else if (!type.soldIn.includes(this.#config.location)) {
      push(id, `Server type ${type.name}`, "fail", `${type.name} is not sold in ${this.#config.location}; it is in ${type.soldIn.join(", ")}.`, "Choose another location or server type.");
    } else {
      const price = await this.#price(type.name, signal).catch(() => null);
      push(id, `Server type ${type.name}`, "ok", `${type.cores} cores, ${type.memoryGB} GB memory, ${type.diskGB} GB disk in ${this.#config.location}${price ? `, ${euros(price.hourly)} an hour and at most ${euros(price.monthly)} a month with its IPv4, before VAT` : ""}.`);
    }
  }

  async #rooms(kind: string, size: MachineSize, signal?: AbortSignal): Promise<HostRoom[]> {
    const rooms: HostRoom[] = [];
    const architecture = this.#architectureOfKind(kind);
    const dockerKind = this.#dockerKindOf(kind);
    for (const record of await this.hostRecords.records()) {
      if (record.state !== "ready" || this.#architectureOfType(record.serverType) !== architecture || this.#awaitingDocker.has(record.hostId)) continue;
      const part = await this.#partOf(record.hostId, signal).catch(() => null);
      if (!part) continue;
      const capacity = await part.docker.capacity(dockerKind, size, this.#placedOn.get(record.hostId) ?? [], signal);
      const memory = capacity.hosts[0]?.limits.find((limit) => limit.resource === "memory");
      const total = memory?.total ?? 0;
      const used = memory?.used ?? 0;
      rooms.push({
        part,
        capacity: { ...(capacity.hosts[0] ?? { limits: [] }), host: record.serverName, ok: capacity.ok },
        ok: capacity.ok,
        why: capacity.message,
        freeMemoryMiB: total - used - (memory?.reserve ?? 0),
        usedMemoryMiB: used,
        totalMemoryMiB: total,
      });
    }
    return rooms;
  }

  #newHostCapacity(architecture: Architecture): HostCapacity {
    return { host: `a new ${this.#typeOf(architecture)} host`, ok: true, limits: [] };
  }

  #neverAnsweredOrLongSilent(record: HostRecord, idleMs: number): boolean {
    const now = this.#now();
    return record.answeredAtMs === null ? now - record.claimedAtMs > idleMs : now - record.answeredAtMs > SILENT_HOST_DELETED_AFTER_MS;
  }

  async #answered(record: HostRecord): Promise<void> {
    if (record.answeredAtMs === null || this.#now() - record.answeredAtMs > ANSWERED_NOTED_EVERY_MS) await this.hostRecords.markAnswered(record.hostId);
  }

  async #whyNoNewHost(size: MachineSize, architecture: Architecture, signal?: AbortSignal, options: { readonly hostLimit?: boolean } = {}): Promise<string | null> {
    const unreachable = this.#reach?.canReach() ?? null;
    if (unreachable) return unreachable;
    if (size.diskGiB !== null) return `a Docker box shares its host's disk, so ${PRODUCT} cannot give it a ${size.diskGiB} GiB disk of its own. Ask for the base disk`;
    const coolingDown = await this.#accountLimit.coolingDown();
    if (coolingDown) return coolingDownWords(coolingDown);
    const live = (await this.hostRecords.records()).filter((record) => record.state !== "deleting");
    if (options.hostLimit !== false && live.length >= this.#config.mostHosts) return `it has the ${this.#config.mostHosts} host${this.#config.mostHosts === 1 ? "" : "s"} it may have at once. Release a box, or raise the most hosts in the backend's settings`;
    const limit = this.#config.monthlyLimitEurosBeforeVat;
    if (limit !== null) {
      const hours = await this.#hostHoursAtListPrice(signal).catch(() => null);
      const more = await this.#nextHourWithANewHost(architecture, signal).catch(() => null);
      if (hours === null || more === null) return `${PRODUCT} could not read Hetzner Cloud's prices to keep to the monthly limit`;
      if (hours + more > limit) return `another host would take ${HOURS_AT_LIST_PRICE}, from ${euros(hours)} to ${euros(hours + more)} within the hour, past the ${euros(limit)} limit`;
    }
    return null;
  }

  async #largestFor(architecture: Architecture, signal?: AbortSignal): Promise<MachineSize | null> {
    const type = await this.#serverTypeNow(this.#typeOf(architecture), signal).catch(() => null);
    return type ? this.#largestBoxOn(type) : null;
  }

  #largestBoxOn(type: ServerType): MachineSize {
    return { cores: type.cores, memoryMiB: type.memoryGB * 1024 - OS_MEMORY_MiB - this.#config.docker.reserveMemoryMiB, diskGiB: null };
  }

  async #misfit(size: MachineSize, architecture: Architecture, signal?: AbortSignal): Promise<{ readonly why: string; readonly largest: MachineSize | null } | null> {
    const name = this.#typeOf(architecture);
    const type = await this.#serverTypeNow(name, signal).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
    if (type instanceof Error) return { why: `${PRODUCT} could not read the ${name} server type from Hetzner Cloud, so it cannot tell whether the box fits on a host: ${message(type)}`, largest: null };
    if (!type) return { why: `Hetzner Cloud has no ${name} server type, so ${PRODUCT} makes no host`, largest: null };
    const largest = this.#largestBoxOn(type);
    if (fits(size, largest)) return null;
    return { why: `the largest box a ${name} host holds is ${sizeWords(largest)}, and this one asks for ${sizeWords(size)}`, largest };
  }

  async #noteWanted(architecture: Architecture): Promise<void> {
    const now = this.#now();
    const noted = this.#wantedNotedAt.get(architecture);
    if (noted !== undefined && now - noted < WANTED_NOTED_EVERY_MS) return;
    this.#wantedNotedAt.set(architecture, now);
    await this.#context.storage.set(BOXES_WANTED_AT_KEY[architecture], now);
  }

  async #wantedAt(architecture: Architecture): Promise<number | null> {
    const at = await this.#context.storage.get<number>(BOXES_WANTED_AT_KEY[architecture]);
    return typeof at === "number" ? at : null;
  }

  async #inUseOrWanted(architecture: Architecture): Promise<boolean> {
    const live = (await this.hostRecords.records()).some((record) => record.state !== "deleting" && this.#architectureOfType(record.serverType) === architecture);
    if (live) return true;
    const wantedAt = await this.#wantedAt(architecture);
    return wantedAt !== null && this.#now() - wantedAt < BUILDS_ONLY_WHEN_WANTED_WITHIN_MS;
  }

  async #buildInputs(architecture: Architecture, signal?: AbortSignal): Promise<BuildInputs> {
    const settings = JSON.stringify({ serverType: this.#typeOf(architecture), location: this.#config.location, hostImage: this.#config.hostImage, images: this.#dockerConfig[architecture].images });
    return { fingerprint: this.#hostImages.fingerprint(), appSha256: await this.#bbApp(signal), settings };
  }

  async #stoppedAfterFailures(architecture: Architecture, signal?: AbortSignal): Promise<HostImageFailures | null> {
    const failures = await this.#failures(architecture);
    if (!failures || failures.inARow < BUILDS_STOP_AFTER_FAILURES_IN_A_ROW || !failures.inputs) return null;
    if (inputsChanged(failures.inputs, await this.#buildInputs(architecture, signal))) return null;
    const wantedAt = await this.#wantedAt(architecture);
    const wantedLiftsTheStop = wantedAt !== null && wantedAt > failures.atMs && this.#now() - failures.atMs >= WANTED_BOXES_LIFT_THE_STOP_AFTER_MS;
    return wantedLiftsTheStop ? null : failures;
  }

  async #whyNoBuildStarts(architecture: Architecture, signal?: AbortSignal): Promise<string | null> {
    const coolingDown = await this.#accountLimit.coolingDown();
    if (coolingDown) return `No build starts until ${new Date(coolingDown.untilMs).toISOString()}, as ${refusedWords(coolingDown)}.`;
    const stopped = await this.#stoppedAfterFailures(architecture, signal);
    if (stopped) return `No build starts, as the last ${stopped.inARow} builds failed. ${PRODUCT} builds again once its image scripts, BB's app or the backend's settings change, or after ${new Date(stopped.atMs + WANTED_BOXES_LIFT_THE_STOP_AFTER_MS).toISOString()} once a box has been asked for since the last failure.`;
    if (!(await this.#inUseOrWanted(architecture))) {
      const which = this.#architectures.length > 1 ? `${ARCHITECTURE_WORDS[architecture]} ` : "";
      return `No build starts, as no ${which}host runs and no ${which}box was asked for in the last ${BUILDS_ONLY_WHEN_WANTED_WITHIN_MS / (24 * 3_600_000)} days. The next box asked for starts one.`;
    }
    return null;
  }

  async #idleHostToFree(size: MachineSize, architecture: Architecture, signal?: AbortSignal): Promise<HostRecord | null> {
    const live = (await this.hostRecords.records()).filter((record) => record.state !== "deleting");
    if (live.length < this.#config.mostHosts) return null;
    if ((await this.#whyNoNewHost(size, architecture, signal, { hostLimit: false })) !== null) return null;
    for (const record of live) {
      if (record.state !== "ready" || this.#architectureOfType(record.serverType) === architecture || this.hostRecords.isMakingInThisProcess(record.hostId)) continue;
      const part = await this.#partOf(record.hostId, signal).catch(() => null);
      const boxes = part ? await part.docker.held(signal).catch(() => null) : null;
      if (boxes !== null && boxes.length === 0) return record;
    }
    return null;
  }

  async #nextHourWithANewHost(architecture: Architecture, signal?: AbortSignal): Promise<number> {
    let sum = (await this.#price(this.#typeOf(architecture), signal)).hourly;
    for (const record of await this.hostRecords.records()) {
      if (record.state !== "deleting") sum += (await this.#price(record.serverType, signal)).hourly;
    }
    return sum;
  }

  async #place(box: BoxIdentity, placing: Pending, hooks: AcquireHooks, signal: AbortSignal): Promise<HostPart> {
    const placed = await this.#placeInTurn(box, placing, hooks, signal);
    if (!("joined" in placed)) return placed;
    const making = placed.joined;
    try {
      return await unlessAborted(making.part, signal);
    } catch (error) {
      const at = making.placed.indexOf(placing);
      if (at >= 0) making.placed.splice(at, 1);
      making.part.then((part) => this.#placedNoLonger(part.record.hostId, placing), () => undefined);
      throw error;
    }
  }

  #placeInTurn(box: BoxIdentity, placing: Pending, hooks: AcquireHooks, signal: AbortSignal): Promise<HostPart | { readonly joined: Making }> {
    const architecture = this.#architectureOfKind(box.kind);
    return this.#inPlacementTurn(async (): Promise<HostPart | { readonly joined: Making }> => {
      for (;;) {
        const placed = await this.#placeOnceInTurn(box, placing, hooks, architecture, signal);
        if (placed !== LOOK_AGAIN) return placed;
      }
    }, signal);
  }

  async #placeOnceInTurn(box: BoxIdentity, placing: Pending, hooks: AcquireHooks, architecture: Architecture, signal: AbortSignal): Promise<HostPart | { readonly joined: Making } | typeof LOOK_AGAIN> {
    const dockerWaitsEndedBefore = this.#dockerWaitsEnded;
    const misfit = await this.#misfit(box.size, architecture, signal);
    if (misfit?.largest) throw new BackendError("unsupported", `${this.label} cannot take this ${box.kind} box: ${misfit.why}.`);
    const rooms = (await this.#rooms(box.kind, box.size, signal)).filter((room) => room.ok);
    const roomiest = rooms.sort((a, b) => b.freeMemoryMiB - a.freeMemoryMiB)[0];
    if (roomiest) {
      this.#placeOn(roomiest.part.record.hostId, placing);
      return roomiest.part;
    }
    if (misfit) throw new BackendError("no_capacity", `${this.label} cannot take this ${box.kind} box: ${misfit.why}.`);
    const largest = await this.#largestFor(architecture, signal);
    const inFlight = largest ? [...this.#making.values()].find((each) => each.architecture === architecture && holdsTogether([...each.placed, placing], largest)) : undefined;
    if (inFlight) {
      inFlight.placed.push(placing);
      return { joined: inFlight };
    }
    let why = await this.#whyNoNewHost(box.size, architecture, signal);
    const idle = why === null ? null : await this.#idleHostToFree(box.size, architecture, signal);
    if (idle) {
      this.#context.log?.(`Deleting ${this.label} host ${idle.serverName}, which holds no box, to make room for a ${this.#typeOf(architecture)} host for box ${box.name}: the most hosts at once is ${this.#config.mostHosts}.`);
      await this.#deleteHost(idle, signal);
      why = await this.#whyNoNewHost(box.size, architecture, signal);
    }
    if (this.#dockerWaitsEnded !== dockerWaitsEndedBefore) return LOOK_AGAIN;
    if (why !== null) throw new BackendError("no_capacity", `${this.label} cannot take this ${box.kind} box: ${why}.`);
    const started = performance.now();
    const part = await this.#makeHost(architecture, signal, [placing]);
    hooks.timing("make a host", Math.round(performance.now() - started));
    return part;
  }

  async #inPlacementTurn<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const before = this.#placement;
    let endTurn: () => void = () => {};
    const turn = new Promise<void>((resolve) => (endTurn = resolve));
    this.#placement = before.then(() => turn);
    this.#placementTurns++;
    try {
      await unlessAborted(before, signal);
      return await work();
    } finally {
      this.#placementTurns--;
      endTurn();
    }
  }

  async #makeNextAhead(architecture: Architecture): Promise<void> {
    if ([...this.#making.values()].some((each) => each.architecture === architecture)) return;
    const records = (await this.hostRecords.records()).filter((record) => record.state !== "deleting");
    if (!records.length || records.length >= this.#config.mostHosts) return;
    const kind = this.#kinds.find((each) => this.#architectureOfKind(each.id) === architecture);
    if (!kind) return;
    const rooms = await this.#rooms(kind.id, { cores: 1, memoryMiB: 1, diskGiB: null }, undefined);
    const total = rooms.reduce((sum, room) => sum + room.totalMemoryMiB, 0);
    const used = rooms.reduce((sum, room) => sum + room.usedMemoryMiB, 0);
    if (!total || used / total <= MAKE_NEXT_AHEAD_ABOVE) return;
    const smallest: MachineSize = { cores: 1, memoryMiB: 1, diskGiB: null };
    if ((await this.#misfit(smallest, architecture)) !== null || (await this.#whyNoNewHost(smallest, architecture)) !== null) return;
    await this.#makeHost(architecture, undefined);
  }

  #makeHost(architecture: Architecture, signal: AbortSignal | undefined, first: readonly Pending[] = []): Promise<HostPart> {
    const key = `making-${architecture}-${this.#making.size}-${this.#now()}`;
    const placed = [...first];
    const making = (async () => {
      const record = await this.#createOrSayWhyNoRoom(
        {
          serverType: this.#typeOf(architecture),
          location: this.#config.location,
          ...(await this.#hostImageForNewHost(architecture, signal)),
          sshKeys: this.#reach ? [await this.#reach.hetznerSshKeyId(signal)] : undefined,
          firewalls: this.#reach ? [await this.#reach.firewallId(signal)] : undefined,
          userData: this.#options.userData ?? ((_hostId, serverName) => this.#userData(serverName, signal)),
        },
        signal,
      );
      this.#awaitingDocker.add(record.hostId);
      try {
        const part = this.#partFor(record);
        await this.#untilDockerAnswers(part, signal);
        for (const each of placed) this.#placeOn(record.hostId, each);
        await this.hostRecords.markAnswered(record.hostId);
        return part;
      } catch (error) {
        await this.#deleteHost(record).catch((cause) => this.#context.logError(`delete Hetzner Cloud host ${record.serverName} that did not answer`, cause));
        throw error;
      } finally {
        this.#awaitingDocker.delete(record.hostId);
        this.#dockerWaitsEnded++;
      }
    })().finally(() => this.#making.delete(key));
    this.#making.set(key, { architecture, part: making, placed });
    return making;
  }

  async #createOrSayWhyNoRoom(spec: Parameters<HetznerHosts["create"]>[0], signal: AbortSignal | undefined): Promise<HostRecord> {
    try {
      return await this.hostRecords.create(spec, signal);
    } catch (error) {
      if (error instanceof HetznerError && error.overLimit) {
        await this.#context.storage.set(BOXES_REFUSED_FOR_ROOM_KEY, this.#now());
        const made = await this.#createInRoomBuildsGive(spec, signal);
        if (made) return made;
      }
      if (error instanceof HetznerError && (error.overLimit || error.unavailable)) {
        const building = error.overLimit ? await this.#ownBuildHoldingRoom(signal).catch(() => "") : "";
        const coolingDown = error.overLimit ? await this.#accountLimit.coolingDown() : null;
        const until = coolingDown ? ` ${PRODUCT} asks Hetzner Cloud for no new host until ${new Date(coolingDown.untilMs).toISOString()}.` : "";
        const said = `${this.label} could not make a ${spec.serverType} host: ${error.overLimit ? "the account is at Hetzner's limit" : `Hetzner has no ${spec.serverType} free in ${spec.location} now`} (${error.message.replace(/^Hetzner Cloud POST \/servers failed /, "")}).${building}${until}`;
        throw new BackendError("no_capacity", `${said} ${error.overLimit ? ROOM_ADVICE : "Try again later, or choose another location or server type."}`, error.overLimit ? said : null);
      }
      throw error;
    }
  }

  async #createInRoomBuildsGive(spec: Parameters<HetznerHosts["create"]>[0], signal: AbortSignal | undefined): Promise<HostRecord | null> {
    const sleep = this.#options.sleep ?? abortableSleep;
    const room = await this.#hostImages.giveRoomToBoxes(signal);
    for (const record of room.stopped) this.#context.log?.(`bb-box stopped its host image build on ${record.serverName}, a ${record.serverType}, and deleted the server, so a ${spec.serverType} host for a box gets its room.`);
    for (const record of room.snapshotting) {
      const endsBy = new Date(record.claimedAtMs + BUILD_TAKES_ABOUT_MS[this.#architectureOfType(record.serverType)]).toISOString();
      this.#context.log?.(`A ${spec.serverType} host for a box waits for room: bb-box's own host image build on ${record.serverName} is taking its snapshot, which ends by about ${endsBy}, and its room then goes to the box.`);
    }
    if (!room.stopped.length && !room.snapshotting.length) return null;
    const wait = new Wait({ now: this.#now, sleep, withinMs: SNAPSHOT_WAITED_FOR_BY_BOXES_MS });
    while (!wait.over) {
      const stillSnapshotting = await Promise.all(room.snapshotting.map((record) => this.#hostImages.isBuilding(record.hostId)));
      if (!stillSnapshotting.some(Boolean)) return this.#createWhileOwnBuildsRoomIsFreed(spec, signal);
      await wait.pause(SNAPSHOT_POLL_FOR_BOXES_MS, signal);
    }
    return null;
  }

  async #createWhileOwnBuildsRoomIsFreed(spec: Parameters<HetznerHosts["create"]>[0], signal: AbortSignal | undefined): Promise<HostRecord | null> {
    const sleep = this.#options.sleep ?? abortableSleep;
    const wait = new Wait({ now: this.#now, sleep, withinMs: ROOM_FREED_WITHIN_MS });
    while (!wait.over) {
      try {
        return await this.hostRecords.create(spec, signal);
      } catch (error) {
        if (!(error instanceof HetznerError && error.overLimit)) throw error;
      }
      await wait.pause(ROOM_POLL_MS, signal);
    }
    return null;
  }

  async #ownBuildHoldingRoom(signal: AbortSignal | undefined): Promise<string> {
    const told = await this.#buildServersWords(signal);
    if (!told.length) return "";
    return ` ${PRODUCT}'s own host image build holds some of that room: ${told.join("; ")}. ${PRODUCT} starts no other build while boxes wait for room.`;
  }

  async #buildServersHoldWords(signal: AbortSignal | undefined): Promise<string> {
    const told = await this.#buildServersWords(signal);
    return told.length ? ` ${PRODUCT}'s own host image build servers hold some of the account's vCPUs: ${told.join("; ")}.` : "";
  }

  async #buildServersWords(signal: AbortSignal | undefined): Promise<string[]> {
    return Promise.all(
      (await this.#buildServers(signal)).map(async ({ server, state }) => {
        const cores = (await this.#serverTypeNow(server.serverType, signal).catch(() => null))?.cores;
        const endsBy = new Date(server.createdAtMs + BUILD_TAKES_ABOUT_MS[this.#architectureOfType(server.serverType)]).toISOString();
        const ends = state === "deleting" ? "" : state === "unused" ? ", so the sweep deletes it" : `, which ends by about ${endsBy}`;
        return `${server.name}, a ${server.serverType}${cores ? ` of ${cores} vCPUs` : ""}, since ${new Date(server.createdAtMs).toISOString()}, ${BUILD_SERVER_STATE_WORDS[state]}${ends}`;
      }),
    );
  }

  async #buildServers(signal?: AbortSignal, listed?: readonly HetznerServer[]): Promise<BuildServer[]> {
    const isBuildServer = (server: HetznerServer) => server.labels[LABEL.install] === this.#context.installId && server.labels[LABEL.role] === IMAGE_BUILD_ROLE;
    const servers = (listed ?? (await this.#api.servers({ ...this.hostRecords.installLabels, [LABEL.role]: IMAGE_BUILD_ROLE }, signal))).filter(isBuildServer);
    const records = new Map((await this.#hostImages.builds.records()).map((record) => [record.hostId, record]));
    const found: BuildServer[] = [];
    for (const server of servers) {
      const known = records.get(server.labels[LABEL.host] ?? "");
      const record = known && known.serverName === server.name ? known : null;
      if (record?.state === "deleting") found.push({ server, record, state: "deleting", why: null });
      else if (record && this.#hostImages.runsHere(record.hostId)) found.push({ server, record, state: "building", why: null });
      else if (record && (await this.#hostImages.waitsForItsSnapshot(record.hostId))) found.push({ server, record, state: "snapshot", why: null });
      else {
        const why = record ? await this.#whyNoRunCarriesOn(record, signal) : `${PRODUCT} has no record of a build on it`;
        found.push({ server, record, state: why ? "unused" : "left", why });
      }
    }
    return found;
  }

  async #whyNoRunCarriesOn(record: HostRecord, signal?: AbortSignal): Promise<string | null> {
    const saved = await this.#hostImages.saved(record.hostId);
    if (record.state !== "ready" || !saved) return "no build on it was left to carry on with";
    const architecture = ARCHITECTURE_WORDS[saved.architecture];
    if (!this.#architectures.includes(saved.architecture) || !this.#buildsHostImages(saved.architecture)) return `${PRODUCT} builds no ${architecture} host image now`;
    if (saved.fingerprint !== this.#hostImages.fingerprint()) return `${PRODUCT}'s image scripts changed since the build started`;
    const app = await this.#bbApp(signal);
    if (app !== null && saved.appSha256 !== null && app !== saved.appSha256) return "BB's server gives another build of its app than the build started with";
    if (!(await this.#inUseOrWanted(saved.architecture))) return `no ${architecture} host runs and no ${architecture} box was asked for in the last ${BUILDS_ONLY_WHEN_WANTED_WITHIN_MS / (24 * 3_600_000)} days`;
    const now = await this.#buildNow(saved.architecture, signal, record.hostId).catch(() => null);
    return now && "notNow" in now ? now.notNow : null;
  }

  async #deleteBuildServersNoBuildUses(signal?: AbortSignal): Promise<void> {
    for (const build of await this.#buildServers(signal)) {
      if (build.state !== "unused" || !build.record || this.#now() - build.server.createdAtMs <= UNCLAIMED_SERVER_GRACE_MS || this.#hostImages.runsHere(build.record.hostId)) continue;
      this.#context.log?.(`Deleting host image build server ${build.server.name}, which an earlier run of ${PRODUCT} left, as ${build.why}.`);
      await this.#hostImages.deleteLeft(build.record, signal);
    }
  }

  async #boxesWaitedForRoomAt(): Promise<number | null> {
    const at = await this.#context.storage.get<number>(BOXES_REFUSED_FOR_ROOM_KEY);
    return typeof at === "number" && this.#now() - at < BUILDS_WAIT_AFTER_BOXES_REFUSED_MS ? at : null;
  }

  async #userData(serverName: string, signal: AbortSignal | undefined): Promise<string> {
    const tailnet = this.#context.tailnet?.() ?? null;
    const minted = tailnet ? await tailnet.mintKey({ description: keyDescription(`${PRODUCT} host ${serverName}`) }, signal) : null;
    return hostUserData({ serverName, tailnetKey: minted?.key ?? null });
  }

  async #imageReady(part: HostPart, dockerKind: string, signal: AbortSignal): Promise<boolean> {
    const image = this.#dockerConfig[part.architecture].images[dockerKind as DockerKind];
    const target = BUILD_TARGET[dockerKind];
    if (!image || !target) return false;
    const has = await part.cli.run(["image", "inspect", "--format", "{{.Id}}", image], { timeoutMs: 60_000, signal });
    if (has.exitCode === 0) return false;
    const key = `${part.record.hostId}/${image}`;
    let building = this.#building.get(key);
    if (!building) {
      const log = (line: string) => this.#context.log?.(`${part.record.serverName}: ${line}`);
      building = this.#buildImageOn(part.record, part.cli, image, target, log, signal, part.architecture).finally(() => this.#building.delete(key));
      this.#building.set(key, building);
    }
    await building;
    return true;
  }

  readonly #buildImageOn: BuildImage = async (record, cli, image, target, log, signal, architecture) => {
    if (this.#options.buildImage) return this.#options.buildImage(record, cli, image, target, log, signal, architecture);
    await cli.prepare(signal);
    const code = await runBuildScript(cli, image, target, this.#context.bbUrl?.() ?? null, log, signal, undefined, architecture);
    if (code !== 0) throw new Error(`setup/docker/build.sh could not build ${image} on ${record.serverName}: it exited with ${code ?? "a signal"}.`);
  };

  async #hostImageCheck(architecture: Architecture, push: (id: CheckId, name: string, status: DoctorCheck["status"], detail: string, fix?: string | null) => void, signal?: AbortSignal): Promise<void> {
    const id: CheckId = architecture === "arm" ? "hetzner.arm-image" : "hetzner.image";
    const name = architecture === "arm" ? "Arm host image" : "Host image";
    if (typeof this.#config.hostImage === "number" && architecture === "x86") {
      push(id, name, "ok", `Hosts start from snapshot ${this.#config.hostImage}, as the settings say; ${PRODUCT} builds none.`);
      return;
    }
    const snapshots = await this.#hostImages.snapshots(signal, architecture).catch((error: unknown) => error as Error);
    if (snapshots instanceof Error) {
      push(id, name, "skipped", `Hetzner Cloud did not list the snapshots: ${snapshots.message}`);
      return;
    }
    const failures = await this.#failures(architecture);
    const failedAt = failures?.atMs;
    const newest = snapshots[0] ?? null;
    const perGB = snapshots.length ? ((await this.#pricingNow(signal).catch(() => null))?.imagePerGBMonth ?? null) : null;
    const kept = snapshots.length ? ` ${keptImagesWords(snapshots.map((each) => each.compressedSizeGB), perGB)}` : "";
    const making = this.#buildingHostImage.has(architecture) ? null : await this.#hostImages.beingMade(signal, architecture).catch(() => null);
    const building = this.#buildingHostImage.has(architecture) ? " A new one is being built." : making ? ` Hetzner Cloud is making a new one, snapshot ${making.id}, which ${PRODUCT} takes once it is ready.` : "";
    const stopped = failures ? await this.#stoppedAfterFailures(architecture, signal) : null;
    const coolingDown = await this.#accountLimit.coolingDown();
    const failed = failures
      ? ` The last build failed at ${new Date(failures.atMs).toISOString()}${failures.inARow > 1 ? `, the ${failures.inARow}${ordinal(failures.inARow)} failure in a row` : ""}${building || stopped || coolingDown ? "." : `; ${PRODUCT} tries again ${retryWords(failures.atMs + retryAfterMs(failures), this.#now())}.`}`
      : "";
    const waiting = await this.#context.storage.get<WaitingForRoom>(HOST_IMAGE_WAITING_KEY[architecture]);
    const waits = waiting && !coolingDown && !this.#buildingHostImage.has(architecture) ? ` The last build waited for room: at ${new Date(waiting.atMs).toISOString()} Hetzner Cloud refused its server (${waiting.why.replace(/^Hetzner Cloud POST \/servers failed /, "")}); ${PRODUCT} tries again at its next check. ${ROOM_ADVICE}` : "";
    const fix = failedAt !== undefined ? "See BB Box's log for the build's last lines." : null;
    const why = this.#hostImages.whyBuild(newest, this.#now(), await this.#bbApp(signal));
    const held = why && !building ? await this.#whyBuildWaits(architecture, signal) : "";
    if (!newest) {
      push(id, name, failedAt !== undefined ? "warn" : "ok", `None yet: ${this.#whichHosts(architecture)} start from ${this.#baseImage()} and install Docker and Tailscale, and build each kind's image, as they start.${held}${building}${waits}${failed}`, fix);
      return;
    }
    const days = Math.floor((this.#now() - newest.createdAtMs) / (24 * 3_600_000));
    const whichHosts = this.#whichHosts(architecture);
    push(id, name, failedAt !== undefined ? "warn" : "ok", `${whichHosts === "hosts" ? "Hosts" : whichHosts} start from snapshot ${newest.id}, built ${days} day${days === 1 ? "" : "s"} ago.${kept}${why ? ` A new one is due, as ${why}.` : ""}${held}${building}${waits}${failed}`, fix);
  }

  async #whyBuildWaits(architecture: Architecture, signal?: AbortSignal): Promise<string> {
    const otherBuilding = [...this.#buildingHostImage.keys()].find((other) => other !== architecture);
    if (otherBuilding) return ` It waits for the ${ARCHITECTURE_WORDS[otherBuilding]} host image's build to finish, as ${PRODUCT} builds one at a time.`;
    if (await this.#hostImages.resumable(architecture, await this.#bbApp(signal))) return "";
    const noBuild = await this.#whyNoBuildStarts(architecture, signal);
    if (noBuild) return ` ${noBuild}`;
    const boxesWaited = await this.#boxesWaitedForRoomAt();
    if (boxesWaited === null) return "";
    return ` It waits until ${new Date(boxesWaited + BUILDS_WAIT_AFTER_BOXES_REFUSED_MS).toISOString()}, as boxes waited for room at ${new Date(boxesWaited).toISOString()}, and they come first.`;
  }

  #whichHosts(architecture: Architecture): string {
    return this.#architectures.length > 1 ? `${ARCHITECTURE_WORDS[architecture]} hosts` : "hosts";
  }

  #baseImage(): string {
    return typeof this.#config.hostImage === "string" ? this.#config.hostImage : "ubuntu-26.04";
  }

  async #bbApp(signal?: AbortSignal): Promise<string | null> {
    if (!this.#context.bbUrl?.()) return null;
    return (await this.#context.images?.bbApp(signal).catch(() => null)) ?? null;
  }

  #buildsHostImages(architecture: Architecture): boolean {
    return (typeof this.#config.hostImage === "string" || architecture === "arm") && (this.#reach !== null || this.#options.runOnHost !== undefined);
  }

  async #hostImageForNewHost(architecture: Architecture, signal?: AbortSignal): Promise<{ imageNameOrSnapshotId: string | number; imageLabel: string }> {
    if (typeof this.#config.hostImage === "number" && architecture === "x86") return { imageNameOrSnapshotId: this.#config.hostImage, imageLabel: this.#config.hostImageLabel };
    const cached = this.#newestHostImage.get(architecture);
    let image = cached?.image ?? null;
    if (!cached || this.#now() - cached.at > HOST_IMAGE_CACHE_MS) {
      const newest = await this.#hostImages.newest(signal, architecture).catch(() => null);
      image = newest ? { id: newest.id, label: `build-${newest.labels["bbbox-build"] ?? newest.id}` } : null;
      this.#newestHostImage.set(architecture, { at: this.#now(), image });
    }
    return image ? { imageNameOrSnapshotId: image.id, imageLabel: image.label } : { imageNameOrSnapshotId: this.#baseImage(), imageLabel: this.#baseImage() };
  }

  async #hostImageBuildDue(architecture: Architecture, signal?: AbortSignal): Promise<string | null> {
    if (!this.#buildsHostImages(architecture) || this.#buildingHostImage.size > 0) return null;
    const app = await this.#bbApp(signal);
    for (const other of this.#architectures) if (other !== architecture && (await this.#hostImages.resumable(other, app))) return null;
    if (!(await this.#inUseOrWanted(architecture))) return null;
    const resumable = await this.#hostImages.resumable(architecture, app);
    if (!resumable && (await this.#whyNoBuildStarts(architecture, signal)) !== null) return null;
    if ((await this.#boxesWaitedForRoomAt()) !== null && !resumable) return null;
    const now = await this.#buildNow(architecture, signal, resumable?.record.hostId ?? null);
    return "due" in now ? now.due : null;
  }

  async #buildNow(architecture: Architecture, signal: AbortSignal | undefined, leftBuildId: string | null): Promise<{ readonly due: string } | { readonly notNow: string }> {
    const unreachable = this.#reach?.canReach() ?? null;
    if (unreachable) return { notNow: `${PRODUCT} cannot reach a build server: ${unreachable}` };
    const failures = await this.#failures(architecture);
    if (failures && this.#now() - failures.atMs < retryAfterMs(failures)) return { notNow: `the last build failed, and ${PRODUCT} builds again after ${new Date(failures.atMs + retryAfterMs(failures)).toISOString()}` };
    const making = await this.#hostImages.beingMade(signal, architecture);
    if (making && making.labels[BUILD_LABEL] !== leftBuildId) return { notNow: `Hetzner Cloud is making snapshot ${making.id} of another build` };
    const due = this.#hostImages.whyBuild(await this.#hostImages.newest(signal, architecture), this.#now(), await this.#bbApp(signal));
    if (!due) return { notNow: "the host image is current, so no build is due" };
    const limit = this.#config.monthlyLimitEurosBeforeVat;
    if (limit !== null) {
      const price = await this.#price(this.#typeOf(architecture), signal).catch(() => null);
      const hours = await this.#hostHoursAtListPrice(signal).catch(() => null);
      if (!price || hours === null) return { notNow: `${PRODUCT} could not read Hetzner Cloud's prices to keep to the monthly limit` };
      if (hours + HOST_IMAGE_BUILD_HOURS * price.hourly > limit) return { notNow: `a build would take ${HOURS_AT_LIST_PRICE}, past the ${euros(limit)} limit` };
    }
    return { due };
  }

  #remoteBuild(): RemoteBuild {
    if (this.#options.remoteBuild) return this.#options.remoteBuild;
    if (this.#options.buildImage) return localRemoteBuild(this.#buildImageOn, (record) => (this.#options.reachHost ? this.#options.reachHost(record) : this.#reach!.cli(record)));
    return scriptRemoteBuild((record, script, options) => (this.#options.runOnHost ? this.#options.runOnHost(record, script, options) : this.#reach!.run(record, script, options)), () => setupArchive());
  }

  async #failures(architecture: Architecture): Promise<HostImageFailures | null> {
    const stored = await this.#context.storage.get<HostImageFailures | number>(HOST_IMAGE_FAILED_KEY[architecture]);
    if (stored === undefined || stored === null) return null;
    return typeof stored === "number" ? { atMs: stored, inARow: 1 } : stored;
  }

  buildHostImage(why: string, given?: AbortSignal, architecture: Architecture = "x86"): Promise<void> {
    const signal = this.#untilDisposed(given);
    const running = this.#buildingHostImage.get(architecture);
    if (running) return running;
    const build = (async () => {
      this.#context.log?.(`Building a Hetzner Cloud ${ARCHITECTURE_WORDS[architecture]} host image, as ${why}.`);
      const images = DOCKER_TARGETS[architecture].flatMap((kind) => {
        const image = this.#dockerConfig[architecture].images[kind];
        return image ? [{ image, target: BUILD_TARGET[kind]! }] : [];
      });
      try {
        await this.#hostImages.build(
          {
            spec: {
              serverType: this.#typeOf(architecture),
              location: this.#config.location,
              imageNameOrSnapshotId: this.#baseImage(),
              imageLabel: this.#baseImage(),
              sshKeys: this.#reach ? [await this.#reach.hetznerSshKeyId(signal)] : undefined,
              firewalls: this.#reach ? [await this.#reach.firewallId(signal)] : undefined,
              userData: this.#options.userData ?? ((_hostId, serverName) => this.#userData(serverName, signal)),
            },
            images,
            architecture,
            cliOf: (record) => (this.#options.reachHost ? this.#options.reachHost(record) : this.#reach!.cli(record)),
            run: (record, script, options) => (this.#options.runOnHost ? this.#options.runOnHost(record, script, options) : this.#reach!.run(record, script, options)),
            remote: this.#remoteBuild(),
            bbUrl: this.#context.bbUrl?.() ?? null,
            appSha256: await this.#bbApp(signal),
            log: (line) => this.#context.log?.(line),
            sleep: this.#options.sleep ?? abortableSleep,
          },
          signal,
        );
        this.#newestHostImage.delete(architecture);
        await this.#hostImages.prune(undefined, signal, architecture);
        await this.#context.storage.delete(HOST_IMAGE_FAILED_KEY[architecture]);
        await this.#context.storage.delete(HOST_IMAGE_WAITING_KEY[architecture]);
      } catch (error) {
        if (bbBoxIsStopping(error, signal)) return;
        if (error instanceof BuildGaveWayToBoxes || error instanceof BuildWaitsForTheCoolDown) {
          this.#context.log?.(error.message);
          return;
        }
        if (error instanceof HetznerError && error.noRoomForANewServer) {
          await this.#context.storage.set(HOST_IMAGE_WAITING_KEY[architecture], { atMs: this.#now(), why: error.message } satisfies WaitingForRoom);
          const builds = error.overLimit ? await this.#buildServersHoldWords(signal).catch(() => "") : "";
          this.#context.log?.(`The ${ARCHITECTURE_WORDS[architecture]} host image waits for room in the Hetzner Cloud project: ${error.message}${builds}`);
          return;
        }
        const making = await this.#hostImages.beingMade(signal, architecture).catch(() => null);
        if (making) {
          this.#context.log?.(`The ${ARCHITECTURE_WORDS[architecture]} host image build stopped waiting for snapshot ${making.id}, which Hetzner Cloud is still making: bb-box takes it once it is ready.`);
          return;
        }
        const before = await this.#failures(architecture);
        const inputs = await this.#buildInputs(architecture).catch(() => undefined);
        await this.#context.storage.set(HOST_IMAGE_FAILED_KEY[architecture], { atMs: this.#now(), inARow: (before?.inARow ?? 0) + 1, ...(inputs ? { inputs } : {}) } satisfies HostImageFailures);
        throw error;
      }
    })().finally(() => this.#buildingHostImage.delete(architecture));
    this.#buildingHostImage.set(architecture, build);
    return build;
  }

  async #untilDockerAnswers(part: HostPart, signal: AbortSignal | undefined): Promise<void> {
    const within = this.#options.hostAnswersWithinMs ?? PLAIN_IMAGE_HOST_ANSWERS_WITHIN_MS;
    const pollMs = this.#options.pollMs ?? 2_000;
    const sleep = this.#options.sleep ?? abortableSleep;
    const probeKind = part.docker.kinds()[0]?.id ?? "linux";
    let last: unknown = null;
    const wait = new Wait({ now: this.#now, sleep, withinMs: within });
    for (;;) {
      const report = await part.docker.capacity(probeKind, { cores: 1, memoryMiB: 1, diskGiB: null }, [], signal).catch((error: unknown) => error);
      if (!(report instanceof Error) && (report as Capacity).hosts.length && !/did not answer/.test((report as Capacity).message ?? "")) return;
      last = report instanceof Error ? report : (report as Capacity).message;
      if (wait.over) break;
      await wait.pause(pollMs, signal);
    }
    throw new Error(`Hetzner Cloud host ${part.record.serverName} ran, but its Docker did not answer within ${Math.round(within / 1000)} s: ${last instanceof Error ? last.message : String(last)}`);
  }

  async #deleteHost(record: HostRecord, signal?: AbortSignal): Promise<void> {
    this.#parts.delete(record.hostId);
    await this.#reach?.forget(record.hostId);
    await this.hostRecords.delete(record.hostId, signal);
    await this.#context.storage.delete(SNAPSHOTS_TAKEN_ON + record.hostId);
    await this.#removeFromTailnet([record.serverName], signal);
  }

  async #removeFromTailnet(serverNames: readonly string[] | "every one this install has no host for", signal?: AbortSignal): Promise<void> {
    const tailnet = this.#context.tailnet?.() ?? null;
    if (!tailnet) return;
    try {
      const prefixes = [serverNamePrefix(this.#context.installId), serverNamePrefixBeforeHz(this.#context.installId)].map(tailnetHostname);
      const records = [...(await this.hostRecords.records()), ...(await this.#hostImages.builds.records())];
      const known = new Set(records.map((record) => tailnetHostname(record.serverName)));
      const wanted = serverNames === "every one this install has no host for" ? null : new Set(serverNames.map(tailnetHostname));
      for (const device of await tailnet.devices(signal)) {
        const gone = wanted ? wanted.has(device.hostname) : prefixes.some((prefix) => device.hostname.startsWith(prefix)) && !known.has(device.hostname);
        if (gone) await tailnet.removeDevice(device.id, signal);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      this.#context.logError("remove a deleted Hetzner Cloud host from the tailnet", error);
    }
  }

  #partFor(record: HostRecord): HostPart {
    const known = this.#parts.get(record.hostId);
    if (known) return known;
    const architecture = this.#architectureOfType(record.serverType);
    const context: BackendContext = {
      ...this.#context,
      id: `${this.#context.id}/${record.hostId}`,
      storage: scopedStorage(this.#context.storage, `docker/${record.hostId}/`),
      machines: undefined,
    };
    const cli = this.#options.reachHost ? this.#options.reachHost(record) : this.#reach!.cli(record);
    const docker = new DockerBackend({ ...this.#dockerConfig[architecture], host: `hetzner://${record.serverName}`, machine: null }, context, hostPartOptions(this.#options.dockerOptions, cli));
    const part = { record, architecture, cli, docker };
    this.#parts.set(record.hostId, part);
    return part;
  }

  async #partOf(hostId: string, _signal?: AbortSignal): Promise<HostPart | null> {
    const record = await this.hostRecords.record(hostId);
    if (!record || record.state !== "ready") return null;
    return this.#partFor(record);
  }

  #hostIdOf(guest: Guest): string | null {
    const value = guest.data?.[HOST_KEY];
    return typeof value === "string" ? value : null;
  }

  async #partOfGuest(guest: Guest, signal?: AbortSignal): Promise<HostPart | null> {
    const hostId = this.#hostIdOf(guest);
    return hostId ? this.#partOf(hostId, signal) : null;
  }

  async #requirePart(guest: Guest, signal?: AbortSignal): Promise<HostPart> {
    const part = await this.#partOfGuest(guest, signal);
    if (!part) throw new BackendError("gone", `The Hetzner Cloud host of ${guest.ref} is gone.`);
    return part;
  }

  async #serverTypeNow(name: string, signal?: AbortSignal): Promise<ServerType | null> {
    if (!this.#serverTypes.has(name)) this.#serverTypes.set(name, await this.#api.serverType(name, signal));
    return this.#serverTypes.get(name) ?? null;
  }

  async #pricingNow(signal?: AbortSignal): Promise<HetznerPricing> {
    if (this.#pricing && this.#now() - this.#pricing.at < PRICE_CACHE_MS) return this.#pricing.pricing;
    const pricing = await this.#api.pricing(signal);
    this.#pricing = { at: this.#now(), pricing };
    return pricing;
  }

  async #price(serverType: string, signal?: AbortSignal): Promise<EurosBeforeVat> {
    const cached = this.#prices.get(serverType);
    if (cached && this.#now() - cached.at < PRICE_CACHE_MS) return cached.price;
    const prices = await this.#api.pricesBeforeVat(serverType, this.#config.location, signal);
    if (!prices) throw new Error(`Hetzner Cloud sells no ${serverType} in ${this.#config.location}.`);
    if (!prices.ipv4) throw new Error(`Hetzner Cloud gives no price for an IPv4 address in ${this.#config.location}, so the list price of a host with IPv4 is not known.`);
    const price = serverAndIpv4({ server: prices.server, ipv4: prices.ipv4 });
    this.#prices.set(serverType, { at: this.#now(), price });
    return price;
  }

  async #hostHoursAtListPrice(signal?: AbortSignal): Promise<number> {
    const now = this.#now();
    let sum = 0;
    for (const server of await this.#billedServers()) sum += spentThisMonth([server], await this.#price(server.serverType ?? this.#config.serverType, signal), now);
    return sum;
  }

  async #billedServers(): Promise<BilledServerOfType[]> {
    const ended = (await Promise.all((await this.#context.storage.list(BILLED_PREFIX)).map((key) => this.#context.storage.get<BilledServerOfType>(key)))).filter((each): each is BilledServerOfType => each !== undefined);
    const running = (records: readonly HostRecord[], heldBoxes: boolean): BilledServerOfType[] =>
      records.filter((record) => record.serverId !== null || record.state === "ready").map((record) => ({ hostId: record.hostId, startedAtMs: record.claimedAtMs, endedAtMs: null, serverType: record.serverType, heldBoxes }));
    const endedIds = new Set(ended.map((each) => each.hostId));
    const live = [...running(await this.hostRecords.records(), true), ...running(await this.#hostImages.builds.records(), false)].filter((each) => !endedIds.has(each.hostId));
    return [...ended, ...live];
  }

  async #chargesForTheDay(from: number, to: number, signal?: AbortSignal): Promise<readonly BilledCharge[]> {
    const charges: BilledCharge[] = [];
    for (const server of await this.#billedServers()) {
      if (server.startedAtMs >= to || (server.endedAtMs !== null && server.endedAtMs <= from)) continue;
      const amount = billedBetween(server, await this.#price(server.serverType ?? this.#config.serverType, signal), from, to);
      if (amount > 0) charges.push({ amount, currency: "EUR", sharedAmongTheDaysBoxes: server.heldBoxes ?? true });
    }
    return charges;
  }

  async #billEnded(record: HostRecord, goneAtMs: number, heldBoxes: boolean): Promise<void> {
    if (record.serverId === null) return;
    await this.#context.storage.set(BILLED_PREFIX + record.hostId, { hostId: record.hostId, startedAtMs: record.claimedAtMs, endedAtMs: goneAtMs, serverType: record.serverType, heldBoxes } satisfies BilledServerOfType);
    const before = startOfMonthUtc(startOfMonthUtc(goneAtMs) - 1);
    for (const key of await this.#context.storage.list(BILLED_PREFIX)) {
      const each = await this.#context.storage.get<BilledServer>(key);
      if (each && (each.endedAtMs ?? goneAtMs) < before) await this.#context.storage.delete(key);
    }
  }
}

const RESOURCES_CHECK = "What this install has";
const UNLABELLED_CHECK = "Resources with no label";

function perHour(amount: number): string {
  return `EUR ${amount.toFixed(4)} an hour`;
}

export function hourlyWords(prices: readonly (EurosBeforeVat | null)[]): string {
  const known = prices.filter((each): each is EurosBeforeVat => each !== null);
  const unknown = prices.length - known.length;
  const hourly = known.reduce((sum, each) => sum + each.hourly, 0);
  if (!unknown) return `Its servers and primary IPs cost ${perHour(hourly)} now.`;
  const notKnown = `so what they all cost now is not known`;
  if (!known.length) return `${PRODUCT} could not read the list price of any of its ${prices.length} servers and primary IPs, ${notKnown}.`;
  return `The ${known.length} of its servers and primary IPs whose list price ${PRODUCT} could read ${known.length === 1 ? "costs" : "cost"} ${perHour(hourly)} now. It could not read the list price of ${unknown}, ${notKnown}.`;
}

export function keptImagesWords(sizes: readonly (number | null)[], perGB: number | null): string {
  const known = sizes.filter((each): each is number => each !== null);
  const unknown = sizes.length - known.length;
  const total = known.reduce((sum, each) => sum + each, 0);
  const price = perGB === null ? "their price not known" : `about ${euros(total * perGB)} a month`;
  if (!unknown) return `${sizes.length} kept, ${total.toFixed(1)} GB, ${price}.`;
  if (!known.length) return `${sizes.length} kept, their size not known yet, so their price is not known.`;
  return `${sizes.length} kept. The ${known.length} whose size is known hold ${total.toFixed(1)} GB, ${price}. The size of ${unknown} is not known yet, so what they all cost is not known.`;
}

function hostAgeWords(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 1 ? "made less than a minute ago" : `${minutes} minute${minutes === 1 ? "" : "s"} old`;
}

function retryWords(atMs: number, nowMs: number): string {
  return atMs > nowMs ? `at ${new Date(atMs).toISOString()}` : `at its next sweep, as ${new Date(atMs).toISOString()} has passed`;
}

function ageWords(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return `${Math.floor(hours / 24)} days`;
}

function coolingDownWords(refusal: AccountLimitRefusal): string {
  return `${refusedWords(refusal)}, and is asked for one again after ${new Date(refusal.untilMs).toISOString()}`;
}

function sizeWords(size: MachineSize): string {
  return `${size.cores} ${size.cores === 1 ? "core" : "cores"} and ${formatMiB(size.memoryMiB)} memory`;
}

function ordinal(n: number): string {
  if (n % 100 >= 11 && n % 100 <= 13) return "th";
  return n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
}
