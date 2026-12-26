// The Docker backend: Linux boxes as containers on one Docker host, through
// the docker CLI on BB's server (cli.ts). Commands, file copies and the
// desktop's stream all go through `docker exec` (transport.ts), so bb-box
// needs no network path to a box, and a Docker host over SSH works as the
// local socket does (031).
//
// - Acquire: the box's container is named bbbox-<box ID>, so it is claimed
//   before anything is made. It is made with its owner in its labels, on a
//   network of bb-box's own, then started; its main process, setup/docker/
//   start, writes /run/bb-box/ready once the box is up. There is no warm
//   pool: a container is ready in about a second.
// - Capacity: the host's memory, less a reserve and the limits of the
//   running bb-box containers; a most-boxes setting, counting every
//   install's; and boxes per card for GPU boxes, from the cards the
//   NVIDIA Container Toolkit lists as CDI devices. Boxes share the host's
//   disk, so there is no disk limit, and a box keeps its image's disk.

import { CODEX_SANDBOX_CHECK, CODEX_SANDBOX_FIX, codexSandboxFix, isActiveDoctorProbe, isTimeoutAbort, probeCodexSandboxBox, probeCodexSandboxOptional, probeCodexSandboxRequired, requireMatchingCodexSandbox, seccompFileBomProblem, spareSandboxSettingsCheck, throwIfSeccompBom, unrefSchedule, type CodexSandboxProfiles, type CodexSandboxRequiredResult } from "./codex-sandbox.ts";
import { DockerSnapshotEngine, SKIPPED_DOCTOR_TIME_LIMIT_DETAIL, SNAPSHOT_DOCTOR_BASE_CALLS, SNAPSHOT_FACTS_CALLS, type RestorableSnapshot } from "./snapshot-engine.ts";
import { dockerOffer, FORK_HOLD_MISSING, isBoxContainerName, restoredName, SNAPSHOT_LABEL } from "./snapshots.ts";
import { doctorDockerImageStorage } from "./image-storage.ts";
import { RestoreCopies, type CopyFence } from "./restore-copies.ts";
import type { CopyHooks, ForkArming, GuestIdentity, SnapshotHooks, SnapshotPlan, SnapshotRef, SnapshotTake, SnapshotTaken, Snapshotting, HeldSnapshot, TaskRef, TaskOutcome } from "../types.ts";
import type { CheckId } from "../../core/checks.ts";
import { spawn } from "node:child_process";
import { timedSpawn } from "../../transports/spawns.ts";
import { randomBytes } from "node:crypto";
import { hostname as localHostname } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as pause } from "node:timers/promises";
import { LEFT_TO_STREAM_SERVER, MIN_DESKTOP, type BoxPointer, type Display, type DisplaySize } from "../../transports/types.ts";
import {
  type GuestOs,
  agentMessageOf,
  AudienceError,
  BackendError,
  type ScheduleTimer,
  type AcquireHooks,
  type Backend,
  type BackendContext,
  type BackendImages,
  type BackendStorage,
  type DockerDaemonIdentity,
  type DockerDaemonReached,
  type BoxIdentity,
  type BoxKind,
  type CapacityAsking,
  type CardHolding,
  type CardInUse,
  type CardsInUse,
  type GpuPart,
  type GpuRefusal,
  type GpuResize,
  type GpuRoom,
  type GuestFact,
  GuestStartExitedError,
  type ResizeTarget,
  type SpareSettingsCheck,
  type Started,
  type BoxOwner,
  type MachineSize,
  type BoxTransports,
  type Capacity,
  type ResizePlan,
  type Resizing,
  type CommandCapability,
  type ComputerUse,
  type DoctorCheck,
  type DoctorReport,
  type Guest,
  type HeldGuest,
  type HostCapacity,
  type ImageBox,
  type LeasedAddressNow,
  type ImageBuild,
  type Limit,
  withMemoryFit,
  type MachineAccess,
  type PowerState,
  type ReleaseHooks,
  type RebuildOutcome,
  type RebuildRequest,
  RebuildRefusal,
  KeptHomeRefusal,
  AcquireSuperseded,
  type KeptHomeProbe,
  type ProbeKeptHomeOptions,
  type Rebuilt,
  type RecoveredRebuild,
  type IdentitySource,
} from "../types.ts";
import { sizesCheck } from "../fit.ts";
import { endpointOf } from "../../host/relay.ts";
import { ATTACH_PING, forwarderReason, isLocalhost, readAfterHalfClose } from "./attach.ts";
import { DockerCli, DockerError, LABELS, NO_SUCH, abortable, sshReuse, type ContainerInfo, type DockerInfo, type DockerResult } from "./cli.ts";
import { BOX_START, boxVolumeName, boxVolumesOf, containerName, createArgs, dockerVolumeCreateArgs, dockerVolumesOfArgs, HOME_FOLDER, HOME_LABEL, homeClaimName, homeVolumeCreateArgs, homeVolumeName, homeVolumesArgs, hostnameOf, isHomeClaimName, isParkedName, labelledHomeVolumesArgs, parkedName, REBUILD_ATTEMPT_LABEL, REBUILD_FROM_LABEL, VOLUME_OF, type BoxContainerSettings, type FirstStart } from "./box-container.ts";
import { containersMountingVolume, inspectKeptHome, keptHomeProbeOf, removeUnstartedContainer, requireVolumesUnmounted, verifyVolumesAfterCreate, type KeptHomePlan, type KeptHomePlanResult } from "./kept-home.ts";
import { containerLxcfsProbeArgs, lxcfsFromContainerProbe, lxcfsFromProbe, lxcfsProbeArgs, type LxcfsOnHost } from "./lxcfs.ts";
import { allotCpus, cpusBothAllow, cpusToPinTo, daemonCpusFromRefusal, formatCpuList, hostCpusFromProbe, movesOntoFreeCpus, resizeCpus, type CpuList } from "./cpus.ts";
import { builtByBbBox, IMAGE_FORMAT, imageFacts, NO_SUCH_IMAGE } from "./own-image.ts";
import { BB_MACHINE, DOCKER_KINDS, IMAGE_VERSION, type DockerConfig, type DockerKind } from "./config.ts";
import { judgeImage, recordFromJson, type ImageRecord } from "../images.ts";
import { CURSOR_HELPER, ImageFile, SELKIES_DISPLAY, followPointer, SelkiesPresence, WAYLAND_SELKIES_DISPLAY, selkiesDisplay } from "../selkies.ts";
import { BOX_USER, DockerTransport } from "./transport.ts";
import { restartWayvnc, wayvncAttached, waylandPointer } from "../wayvnc.ts";
import { dockerImageBuilding } from "./building.ts";
import { backendsOn, daemonKey, daemonShare, engineKey, joinDaemon, leaveDaemon, underDaemonLock, type DaemonShare } from "./daemons.ts";
import { gpuPartWords, wholeCardsOff, wholeCardsOffForResize } from "../../core/gpu.ts";
import type { CardCheck } from "../card-check.ts";
import {
  ALL_CARDS_DEVICE,
  AVOID_CARD_MS,
  DESKTOP_GPU_MIB,
  DOCKER_CARD_CHECK,
  PROBE_SCRIPT,
  READING_FRESH_MS,
  READING_KEPT_MS,
  auditCards,
  wholeHoldersOnNoCard,
  cardName,
  cardKeyOf,
  cardOfLabels,
  cardOfUuid,
  cardRooms,
  hostListsCards,
  oneDeviceForEveryCardOf,
  cardsOnHost,
  claimOf,
  cudaVisible,
  deviceCard,
  environmentScript,
  factWords,
  holderName,
  judgeDockerCardCheck,
  noCardsRefusal,
  parseProbe,
  partOfLabel,
  placeCard,
  placementOf,
  placementRefusal,
  reachWords,
  seeItWords,
  threadsNamed,
  wrongCard,
  type BoxWhat,
  type CardHolder,
  type CardPart,
  type CardsOnHost,
  type DockerCard,
  type ProbedCard,
  type ThreadTitles,
} from "./gpus.ts";

/** The images start a box in about a second; a desktop takes a few more. This leaves room for a busy host. */
import { PRODUCT } from "../../brand.ts";
import { withDesktopForkSafety } from "../../core/identity.ts";
const READY_TIMEOUT_MS = 60_000;
/** setup/docker/start writes it once the box is up. /run is a tmpfs, so it is new at each start. */
const READY_FILE = "/run/bb-box/ready";
const HELD_FILE = "/run/bb-box/held";
const FORK_RELEASES = "/var/lib/bb-box/";
const RELEASE_FORK = `install -d -m 0755 ${FORK_RELEASES} && printf '%s' "$1" >${FORK_RELEASES}fork-released`;
const MACHINE_ATTACH_FIX = "Set machine-docker-host to wsl://<distro> on this backend. The host stays bb:<machine ID>. dockerd stays on its unix socket.";
const VNC_PORT = 5900;
/** The desktop image writes a fresh VNC password here at each start, readable by the box user. */
const VNC_PASSWORD_FILE = "/var/lib/bb-box/vnc-password";
const DISPLAY_MODE_FILE = "/run/bb-box/display-mode";
const DISPLAY_ENV = "DISPLAY=:99 XAUTHORITY=/run/bb-box/Xauthority";
/** The Wayland desktop's display script, which resizes it (048). */
const DISPLAY_SCRIPT = "/usr/local/libexec/bb-box/display";
/** The user wayvnc signs in, with the VNC password, on a Wayland desktop (048). */
const WAYVNC_USER = "box";
const MiB_PER_GiB = 1024;
/** Statuses in which a container holds its memory. */
const ACTIVE = new Set(["running", "paused", "restarting"]);
const HOST_CPUS_KEPT_FOR_MS = 10 * 60_000;
const VOLUME_IN_USE_TRIES = 5;
const VOLUME_IN_USE_PAUSE_MS = 1_000;
const LATE_COPY_POLL_MS = 250;
const VOLUME_IN_USE = /volume is in use/i;

type LateCopies = "waited-for" | "left-to-maintenance";

const PROBES_REFRESHED_AFTER_MS = 6 * 60_000;
const CPUS_NOT_AVAILABLE = /Requested CPUs are not available|for cpuset cpus/i;

export const CUA_DRIVER: ComputerUse = { driver: "cua", version: "0.28.3", socket: "/home/box/.cache/cua-driver/cua-driver.sock" };
const DOCKER_COMMAND: CommandCapability = { transport: "docker", shell: "sh", admin: true, inDesktopSession: false, streaming: true };

type Step = <T>(name: string, run: () => Promise<T>) => Promise<T>;
type Pending = { readonly kind: string; readonly size: MachineSize };
type CardPlacing = ({ readonly is: "placed"; readonly card: DockerCard } | { readonly is: "refused"; readonly refusal: GpuRefusal }) & { readonly limits: readonly Limit[] };
type StoredPart = { readonly part: CardPart; readonly generation: number };
type PartRecord = StoredPart & { readonly writtenUnder: DockerDaemonIdentity };
const GPU_PARTS = "docker/gpu-part/";
const GPU_PART_KEY = (containerId: string) => `${GPU_PARTS}${containerId}`;
const RELABELS = "docker/relabel/";

function relabelRecordKey(daemon: string, containerId: string): string {
  return `${RELABELS}${encodeURIComponent(daemon)}/${containerId}`;
}

function sameDaemon(record: DockerDaemonIdentity | undefined, info: DockerInfo): boolean {
  return !!record && record.engineId === info.id && record.name === info.name && record.rootDir === info.rootDir;
}
const GPU_FACT = "GPU";
const GPU_CHECK_FACT = "GPU check";
const CARDS_FACT = "Cards";
interface CardProbeRun {
  readonly done: Promise<void>;
  readonly controller: AbortController;
  waiters: number;
}

const TITLE_WAIT_MS = 2_000;
const GPU_DOCTOR_CALLS = 2;
const IMAGE_STORAGE_META_CALLS = 6;
const CONTAINER_RUN_FALLBACK_MULTIPLIER = 2;
const PROBE_LEFTOVER_MAX_AGE_MS = 2 * 60_000;
const PROBE_LEFTOVER_FALLBACK_AGE_MS = 10 * 60_000;
const IMAGE_METADATA_WAIT_MS = 2_000;
const MIN_LATER_CHECK_MS = 500;
const LATER_CHECK_MARGIN_MS = 500;
const LATER_CHECKS_BUFFER_MS = 500;
const MAX_LATER_CHECKS_RESERVE_MS = 12_000;
const TIME_LIMIT_REQUIRED_FIX = "Check the Docker connection, then run the checks again.";

class DoctorStepSkipped extends Error {}

function probeLifetimeExpired(container: ContainerInfo, daemonNowMs: number | null | undefined, localNowMs: number): boolean {
  if (container.createdAtMs == null) return false;
  if (daemonNowMs != null) return daemonNowMs - container.createdAtMs >= PROBE_LEFTOVER_MAX_AGE_MS;
  return localNowMs - container.createdAtMs >= PROBE_LEFTOVER_FALLBACK_AGE_MS;
}

function isProbeContainer(container: ContainerInfo, installId?: string): boolean {
  const sandbox = container.labels[LABELS.sandboxProbe];
  const doctor = container.labels[LABELS.doctorProbe];
  const home = container.labels[LABELS.homeProbe];
  if (!sandbox && !doctor && !home) return false;
  if (installId === undefined) return true;
  return container.labels[LABELS.install] === installId && (sandbox === installId || doctor === installId || home === installId);
}

function medianMs(samples: readonly number[]): number {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

export interface DockerBackendOptions {
  /** The docker CLI, instead of `docker` on the PATH. */
  readonly binary?: string;
  readonly cliReachingAHostAnotherBackendMade?: DockerCli;
  /** The ssh client the docker CLI runs for an ssh:// host, instead of `ssh` on the PATH. */
  readonly ssh?: string;
  /** Where a Wayland box's image has Selkies' launcher, instead of SELKIES_LAUNCHER: a file the fake docker finds, in tests. */
  readonly selkiesLauncher?: string;
  /** Where a Wayland box's image has bb-box-cursor, instead of CURSOR_HELPER: a file the test finds, in tests. */
  readonly cursorHelper?: string;
  /** The longest an acquire may take, instead of the kind's. */
  readonly readyTimeoutMs?: number;
  readonly now?: () => number;
  readonly schedule?: ScheduleTimer;
  /** Runs setup/docker/build.sh with `args`, for tests; bash by default. Resolves with its exit code. */
  readonly script?: (script: string, args: readonly string[], env: NodeJS.ProcessEnv, onLine: (line: string) => void, signal: AbortSignal) => Promise<number | null>;
  readonly keepOffBecause?: string;
}

/** setup/docker/build.sh's target for the image of each kind. */
const BUILD_TARGET: Readonly<Record<DockerKind, string>> = {
  linux: "linux",
  "linux-desktop-cpu": "desktop",
  "linux-desktop": "desktop",
  "linux-desktop-wayland-cpu": "desktop-wayland",
};

/**
 * A Docker box's checks as the box user (049): the tools, Docker on first
 * use in a box that has it, and a desktop's display and Chrome's DevTools,
 * which a host's AppArmor profile for Chrome can refuse (#596). A line per
 * check, with ok or FAIL, as the templates' checks print them.
 */
export const DOCKER_CHECK = String.raw`t() { name=$1; shift; if out=$("$@" 2>&1); then echo "$name ok   $(echo "$out" | head -n 1)"; else echo "$name FAIL $(echo "$out" | head -n 1)"; fi; }
for tool in node git gh claude codex pi rg fd jj uv; do t "$tool" "$tool" --version; done
t "agent CLIs the box user owns" sh -c 'for c in claude codex pi; do p=$(command -v $c) || { echo "missing $c"; exit 1; }; r=$(readlink -f "$p"); case $r in "$HOME"/*) [ -O "$r" ] || { echo "$r is not owned by $(id -un)"; exit 1; } ;; *) echo "$c runs $r, outside $HOME"; exit 1 ;; esac; done; echo "claude, codex and pi in $HOME"'
t "codex code-mode host" sh -c 'codex=$(command -v codex) || { echo "missing codex"; exit 1; }; real=$(readlink -f "$codex") || { echo "cannot resolve $codex"; exit 1; }; host="$(dirname "$real")/codex-code-mode-host"; [ -f "$host" ] && [ -x "$host" ] && echo "$host" || { echo "missing $host"; exit 1; }'
[ "${"$"}{BBBOX_DOCKERD:-0}" != 1 ] || t "docker on first use" docker version --format '{{.Server.Version}}'
if [ -e /usr/local/libexec/bb-box/display ]; then
  for i in $(seq 1 60); do [ -s /run/bb-box/display-mode ] && break; sleep 1; done
  t "display" cat /run/bb-box/display-mode
  ! command -v google-chrome >/dev/null || t "Chrome DevTools" sh -c 'd=$(mktemp -d); google-chrome --headless=new --no-first-run --user-data-dir="$d" --remote-debugging-port=9334 about:blank >/dev/null 2>&1 & c=$!; v=; for i in $(seq 1 60); do v=$(curl -sf http://127.0.0.1:9334/json/version) && break; sleep 0.25; done; kill $c; wait $c; rm -rf "$d"; echo "$v" | grep -o "Chrome/[0-9.]*"'
fi`;

/** Runs a script with bash, a line of its output at a time. */
function runScript(script: string, args: readonly string[], env: NodeJS.ProcessEnv, onLine: (line: string) => void, signal: AbortSignal): Promise<number | null> {
  return new Promise((resolve) => {
    const child = timedSpawn(() => spawn("bash", [script, ...args], { env, stdio: ["ignore", "pipe", "pipe"], signal }), "Docker backend script");
    let rest = "";
    const read = (chunk: Buffer) => {
      const lines = (rest + chunk.toString("utf8")).split(/\r?\n|\r/);
      rest = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) onLine(line);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", (error) => {
      onLine(error.message);
      resolve(null);
    });
    child.on("close", (code) => {
      if (rest.trim()) onLine(rest);
      resolve(code);
    });
  });
}

/** A container bb-box is making, counted against the host until docker lists it. */
interface Placing {
  readonly backendId: string;
  readonly name: string;
  readonly memoryMiB: number;
  readonly gpu: string | null;
  readonly cpus: CpuList | null;
  readonly card: string | null;
  readonly part: GpuPart;
  readonly needMiB: number;
  readonly boxName: string;
  readonly threadId: string;
}

interface MadeGpu {
  readonly gpu: string | null;
  readonly card: string | null;
  readonly part: GpuPart;
}

interface WrongCard {
  readonly is: "wrong";
  readonly card: string;
  readonly named: string;
  readonly why: string;
}

type CheckedFacts = { readonly is: "facts"; readonly facts: readonly GuestFact[] } | WrongCard;

const NO_GPU: MadeGpu = { gpu: null, card: null, part: "none" };

function madeOnCard(card: DockerCard | null, part: GpuPart): MadeGpu {
  if (!card) return NO_GPU;
  return { gpu: card.device, card: card.uuidKnown ? card.uuid : null, part };
}

function madeOf(guest: Guest): MadeGpu {
  const gpu = typeof guest.data?.gpu === "string" ? guest.data.gpu : null;
  if (!gpu) return { gpu: null, card: null, part: "none" };
  const card = typeof guest.data?.card === "string" ? guest.data.card : deviceCard(gpu);
  return { gpu, card, part: guest.data?.part === "whole" ? "whole" : "shared" };
}

interface PlacedBox {
  readonly host: string;
  readonly gpu: string | null;
  readonly card: DockerCard | null;
  readonly part: GpuPart;
  readonly cpus: CpuList | null;
}

/** Boxes the registry is acquiring that have not been placed yet. */
interface Unplaced {
  readonly count: number;
  readonly memoryMiB: number;
  readonly gpuDesktops: number;
}

const NONE_UNPLACED: Unplaced = { count: 0, memoryMiB: 0, gpuDesktops: 0 };

interface HostState {
  readonly info: DockerInfo;
  /** Every bb-box container on the host, of every install. */
  readonly containers: readonly ContainerInfo[];
  readonly placing: readonly Placing[];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatMiB(value: number): string {
  return value >= MiB_PER_GiB ? `${Math.round((value / MiB_PER_GiB) * 10) / 10} GiB` : `${value} MiB`;
}

export { containerName, hostnameOf };

function keepsHomeInVolume(guest: Guest): boolean {
  return guest.homeVolume !== null && guest.data?.home === "volume";
}

function powerOf(status: string): PowerState {
  if (status === "running") return "running";
  if (status === "created" || status === "exited" || status === "dead") return "stopped";
  return "unknown";
}

/** The size the container's limits give it. A box shares the host's disk, so its disk is null. */
function sizeOf(container: ContainerInfo): MachineSize | null {
  if (!container.cores || !container.memoryMiB) return null;
  return { cores: container.cores, memoryMiB: container.memoryMiB, diskGiB: null };
}

/** A container's owner and name since its box changed hands, which its labels cannot say (036). */
interface Relabelled {
  readonly threadId: string;
  readonly name: string;
  readonly usersMachine?: boolean;
}

type RelabelRecord = Relabelled & { readonly writtenUnder: DockerDaemonIdentity };

/** The storage key of the host's last known name (#265). */
const NAME_KEY = "host-name";
/** The storage key of the host's OS, learned from a daemon over ssh://. */
const OS_KEY = "host-os";

/** This process's platform as a guest OS word: BB's server, for a local daemon. */
function platformOs(platform: string): GuestOs {
  return platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
}

/** The OS of a daemon's machine, from docker info: WSL2's kernel says microsoft; Docker Desktop or OrbStack on another kernel is a Mac; Colima and Rancher Desktop read as plain Linux. */
export function daemonOs(info: Pick<DockerInfo, "kernelVersion" | "operatingSystem">): GuestOs {
  if (/microsoft/i.test(info.kernelVersion)) return "windows";
  if (/docker desktop|orbstack/i.test(info.operatingSystem)) return "macos";
  return "linux";
}

function relabelKey(ref: string): string {
  return `relabel/${ref}`;
}

function ownerOf(labels: Readonly<Record<string, string>>): BoxOwner | null {
  const boxId = labels[LABELS.box];
  const threadId = labels[LABELS.thread];
  if (!boxId || !threadId) return null;
  const created = Number(labels[LABELS.created]);
  return {
    boxId,
    threadId,
    name: labels[LABELS.name] || null,
    kind: labels[LABELS.kind] || null,
    createdAt: Number.isFinite(created) && created > 0 ? created : null,
    usersMachine: labels[LABELS.usersMachine] === "true",
  };
}

/** Where #imageLabels keeps the image's size beside its labels. */
const SIZE = Symbol("size");
const BUILT_BY_BB_BOX = Symbol("built by BB Box");

/**
 * An image's record with Docker's size of the image (#474): what finalizing
 * measures in a container is the Docker host's whole filesystem, and records
 * built before the fix carry it.
 */
function withSize(record: ImageRecord | null, sizeBytes: number | null): ImageRecord | null {
  return record && sizeBytes !== null ? { ...record, sizeGiB: Math.round((sizeBytes / 1024 ** 3) * 10) / 10 } : record;
}

function dataOf(container: ContainerInfo, card: string | null, part: GpuPart, homeVolume: string | null = null): Record<string, string> {
  const box = container.labels[LABELS.box];
  const gpu = container.labels[LABELS.gpu];
  const sandboxAppArmor = container.labels[LABELS.sandboxAppArmor];
  const vols = boxVolumesOf({ ref: container.name, labels: container.labels, homeVolume });
  const dockerVolume = container.labels[LABELS.dockerVolume];
  const dockerVolumeOf = container.labels[LABELS.dockerVolumeOf];
  return {
    containerId: container.id,
    ...(homeVolume ? { home: "volume" } : {}),
    ...(box ? { box } : {}),
    ...(vols.keptHomeRef ? { keptHomeRef: vols.keptHomeRef } : {}),
    ...(homeVolume && box && homeVolume !== homeVolumeName(box) ? { homeVolume } : {}),
    ...(dockerVolume ? { dockerVolume } : {}),
    ...(dockerVolumeOf ? { dockerVolumeOf } : {}),
    ...(isHomeClaimName(container.name) ? { homeClaim: "true" } : {}),
    ...(container.status === "created" && vols.keptHomeRef ? { neverStarted: "true" } : {}),
    ...(gpu ? { gpu, part } : {}),
    ...(card ? { card } : {}),
    ...(sandboxAppArmor ? { sandboxAppArmor } : {}),
  };
}

function guestCard(guest: Guest): { readonly card: string; readonly part: CardPart } | null {
  const card = typeof guest.data?.card === "string" ? guest.data.card : typeof guest.data?.gpu === "string" ? deviceCard(guest.data.gpu) : null;
  if (!card) return null;
  return { card, part: guest.data?.part === "whole" ? "whole" : "shared" };
}

const DOCKER_GPU_GUIDE = "setup/docker/README.md#gpu-boxes";

function neededMiB(kind: string, serverMiB: number): number {
  return kind === "linux-desktop" ? DESKTOP_GPU_MIB : serverMiB;
}

function boxWhat(kind: string): BoxWhat {
  return kind === "linux-desktop" ? "desktop" : "server";
}

function withoutGpuFacts(facts: readonly GuestFact[] | undefined): GuestFact[] {
  return (facts ?? []).filter((fact) => fact.label !== GPU_FACT && fact.label !== GPU_CHECK_FACT && fact.label !== CARDS_FACT);
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function listOf(items: readonly string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function machineSize(size: MachineSize): MachineSize {
  return { cores: size.cores, memoryMiB: size.memoryMiB, diskGiB: size.diskGiB };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

/**
 * The kinds a config offers: those with an image. A box has Docker when the
 * setting is on and the host is not rootless Docker, which cannot run the
 * privileged containers it needs (041). A GPU desktop has it only when its
 * image can point Xorg at the GPU placed (`gpuDocker`), as an image built
 * before #283 cannot.
 */
export function dockerKinds(config: DockerConfig, rootless = false, gpuDocker = true): BoxKind[] {
  const kinds = kindTable(config.docker && !rootless ? ["docker"] : [], gpuDocker);
  return DOCKER_KINDS.filter((kind) => config.images[kind]).map((kind) => kinds[kind]);
}

/** Kind `id` as a Docker backend offers it once its image is set, with Docker in its boxes or not: for a desktop built on demand. */
export function dockerKind(id: DockerKind, docker: boolean): BoxKind {
  return kindTable(docker ? ["docker"] : [], true)[id];
}

function kindTable(docker: string[], gpuDocker: boolean): Record<DockerKind, BoxKind> {
  return {
    linux: {
      id: "linux",
      label: "Linux",
      description: "A Linux box for builds, backend services and the agent's own work.",
      requires: [],
      capabilities: {
        os: "linux",
        arch: "x86_64",
        gpu: false,
        features: docker,
        command: DOCKER_COMMAND,
        displays: [],
        computerUse: null,
        enrol: true,
        device: null,
      },
      readyTimeoutMs: READY_TIMEOUT_MS,
    },
    "linux-desktop": {
      id: "linux-desktop",
      label: "Linux desktop",
      description: "A Linux desktop on the host's GPU, for computer use, browsers and app development.",
      requires: [],
      capabilities: {
        os: "linux",
        arch: "x86_64",
        gpu: true,
        features: gpuDocker ? docker : [],
        command: DOCKER_COMMAND,
        // As in a Proxmox LXC box, x0vncserver on the GPU refuses a viewer's
        // resize, so transports() gives this display a resize that runs xrandr (021).
        displays: [{ id: "desktop", protocol: "rfb", resizable: true }],
        computerUse: CUA_DRIVER,
        enrol: true,
        device: null,
      },
      readyTimeoutMs: READY_TIMEOUT_MS,
    },
    "linux-desktop-cpu": {
      id: "linux-desktop-cpu",
      label: "Linux desktop",
      description:
        "A Linux desktop drawn by the CPU, for computer use and browsers when no GPU is needed or free. Graphics are slower; WebGL and Vulkan still work.",
      requires: [],
      capabilities: {
        os: "linux",
        arch: "x86_64",
        gpu: false,
        features: docker,
        command: DOCKER_COMMAND,
        displays: [{ id: "desktop", protocol: "rfb", resizable: true }, SELKIES_DISPLAY],
        computerUse: CUA_DRIVER,
        enrol: true,
        device: null,
      },
      readyTimeoutMs: READY_TIMEOUT_MS,
    },
    "linux-desktop-wayland-cpu": {
      id: "linux-desktop-wayland-cpu",
      label: "Linux desktop on Wayland",
      description:
        "A Linux desktop on Wayland (Sway), drawn by the CPU, for computer use, browsers and apps built for Wayland. X11-only apps do not run there.",
      requires: [],
      capabilities: {
        os: "linux",
        arch: "x86_64",
        gpu: false,
        features: docker,
        command: DOCKER_COMMAND,
        // wayvnc refuses a viewer's resize, so transports() gives this display
        // a resize that runs the display script's (048). Video by default, from
        // Selkies on Sway, where the box's image has it (060).
        displays: [{ id: "desktop", protocol: "rfb", resizable: true, refresh: "viewer" }, WAYLAND_SELKIES_DISPLAY],
        computerUse: CUA_DRIVER,
        enrol: true,
        device: null,
      },
      readyTimeoutMs: READY_TIMEOUT_MS,
    },
  };
}

/** Where the docker CLI goes, for people: the host of an ssh:// address, a BB machine's name, or the local daemon. */
function hostWords(host: string | null, machines?: MachineAccess): string {
  if (!host) return "the local Docker host";
  const machine = BB_MACHINE.exec(host)?.[1];
  if (machine) return machines?.name(machine) ?? `BB machine ${machine}`;
  if (host.startsWith("ssh://")) return host.slice(6).replace(/^[^@]*@/, "");
  if (host.startsWith("wsl://")) return host.slice("wsl://".length);
  return host;
}

const SETGID_PROBE = ["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups", "/usr/sbin/unix_chkpwd", "nobody", "chkexpiry"];

export function refusedByAppArmor(result: { readonly exitCode: number | null; readonly stderr: string }): boolean {
  return result.exitCode === 127 && /cannot apply additional memory protection after relocation: Permission denied/.test(result.stderr);
}

function daemonIdentityOf(info: DockerInfo): DockerDaemonIdentity {
  return { engineId: info.id, name: info.name, rootDir: info.rootDir };
}


const UNSTOPPABLE = new AbortController().signal;
const HOME_COMPARE_MS = 60 * 60_000;

interface RebuildPlan {
  readonly image: string;
  readonly current: ContainerInfo | null;
  readonly found: ContainerInfo | null;
  readonly homeVolume: string | null;
  readonly homeBoxId: string | null;
  readonly keptHomeRef: string | null;
  readonly dockerVolume: string | null;
  readonly dockerVolumeOf: string | null;
  readonly imageId: string;
  readonly privileged: boolean;
}

const HOME_COMPARISON = `
cd /to || exit 2
work=$(mktemp -d) || exit 2
tar --quoting-style=literal -df - -v > "$work/listed"
status=$?
if [ "$status" -ne 0 ]; then
  grep -E ': (Mod time differs|Contents differ|Mode differs|Uid differs|Gid differs|Size differs|File type differs|Symlink differs|Device number differs|Not linked to)' "$work/listed"
  exit "$status"
fi
sed -e 's#^\\./##' -e 's#/$##' "$work/listed" | LC_ALL=C sort -u > "$work/in-container"
find . -mindepth 1 -printf '%P\\n' | LC_ALL=C sort > "$work/in-volume" || exit 2
LC_ALL=C comm -13 "$work/in-container" "$work/in-volume" > "$work/only-in-volume"
[ ! -s "$work/only-in-volume" ] || { sed 's#.*#./&: only in the volume#' "$work/only-in-volume"; exit 1; }
`;

const KEPT_HOMES_CHECK = ["docker.home-volumes", "Kept home volumes"] as const;
const HOME_SIZE_TIMEOUT_MS = 120_000;

export class DockerBackend implements Backend {
  readonly id: string;
  readonly nature = "virtual" as const;
  readonly #config: DockerConfig;
  readonly #context: BackendContext;
  readonly #options: DockerBackendOptions;
  readonly #kinds: BoxKind[];
  /** The kinds on a rootless Docker host, which has no Docker to give boxes. */
  readonly #rootlessKinds: BoxKind[];
  /** The kinds when the desktop image cannot point Xorg at the GPU placed, so a GPU desktop has no Docker (#283). */
  readonly #oldDesktopKinds: BoxKind[];
  readonly #cli: DockerCli;
  /** The daemon's facts, as it last gave them. */
  #info: DockerInfo | null = null;
  /** Whether the desktop image's start points Xorg at the GPU placed, from its labels as last seen; null until bb-box has looked (#283). */
  #gpuBusId: boolean | null = null;
  /** The host's name as last known, kept in storage so a restart shows it before the daemon or BB has answered again (#265). */
  #knownName: string | null = null;
  /** The host's OS as last learned, from BB for a BB machine or from the daemon over ssh://, kept with the name. */
  #knownOs: GuestOs | null = null;
  /** Whether each Wayland box's image has Selkies (060). */
  readonly #selkies: SelkiesPresence;
  /** Whether each Wayland box's image has bb-box-cursor (060). */
  readonly #cursor: ImageFile;
  readonly #rebuilding: Map<string, string | null>;
  readonly #cursorHelper: string;

  /**
   * Image operations (049): a container from an image, its commit as an
   * image with its record, a standard image built by setup/docker/build.sh
   * under another tag, and the image's tag moved to a new build.
   */
  readonly images: BackendImages = {
    list: (signal) => this.#imageList(signal),
    box: (build, label, signal) => this.#imageBox(build, label, signal),
    capture: (box, from, image, signal) => this.#capture(box, from, image, signal),
    replace: (build, current, signal) => this.#replaceImage(build, current, signal),
    remove: (ref, signal) => this.#removeImage(ref, signal),
    build: (current, setup, options) => this.#buildStandard(current, setup, options),
    check: () => DOCKER_CHECK,
    startsFrom: true,
    spares: true,
  };
  #share: DaemonShare<Placing> | null = null;
  readonly #reservedIn = new Map<string, DaemonShare<Placing>>();
  #joined = false;
  #hostCpus: { readonly at: number; readonly cpus: CpuList } | null = null;
  #daemonCpus: CpuList | null = null;
  #lxcfs: { readonly at: number; readonly on: LxcfsOnHost | null } | null = null;
  #reading: { readonly at: number; readonly probed: readonly ProbedCard[] | null; readonly unread: string | null } | null = null;
  #probing: CardProbeRun | null = null;
  #lastProbed: readonly ProbedCard[] | null = null;

  readonly #snapshots: DockerSnapshotEngine;
  readonly #copies: RestoreCopies;

  constructor(config: DockerConfig, context: BackendContext, options: DockerBackendOptions = {}) {
    this.id = context.id;
    this.#config = config;
    this.#context = context;
    this.#rebuilding = context.shared?.(`docker.rebuilding:${context.id}`, () => new Map<string, string | null>()) ?? new Map();
    this.#options = options;
    this.#selkies = new SelkiesPresence(options.selkiesLauncher);
    this.#cursorHelper = options.cursorHelper ?? CURSOR_HELPER;
    this.#cursor = new ImageFile(this.#cursorHelper);
    this.#kinds = dockerKinds(config);
    this.#rootlessKinds = dockerKinds(config, true);
    this.#oldDesktopKinds = dockerKinds(config, false, false);
    const machine = config.machine;
    const machines = context.machines;
    this.#cli = options.cliReachingAHostAnotherBackendMade ?? (machine
      ? new DockerCli(machines?.dockerHost(machine) ?? null, options.binary, async () => {
          if (!machines) throw new Error(`${PRODUCT} reaches BB machine ${machine} only when it runs in BB.`);
          await machines.ready(machine);
        })
      : new DockerCli(config.host, options.binary));
    this.#snapshots = new DockerSnapshotEngine(this.#cli, context, () => this.#now(), options.keepOffBecause ?? null);
    this.#copies = new RestoreCopies(this.#cli, context, () => this.#now());
    void this.#recallName();
  }

  /** Reads the name kept from the last run, and asks the daemon once when none is kept and the host is not a BB machine. */
  async #recallName(): Promise<void> {
    try {
      const kept = await this.#context.storage.get<string>(NAME_KEY);
      if (kept && !this.#info && !this.#config.machine) this.#knownName = kept;
      const keptOs = await this.#context.storage.get<GuestOs>(OS_KEY);
      if (keptOs && !this.#info) this.#knownOs = keptOs;
      if (!kept && !this.#config.machine && this.#config.host) {
        const info = await this.#cli.info();
        if (!this.#info) this.#info = info;
        await this.#keepName(info.name);
      }
    } catch {
      // The name shows once the doctor or a capacity check has asked.
    }
  }

  /** Remembers the host's name for the next start, when it changed. */
  async #keepName(name: string | null): Promise<void> {
    if (!name || name === this.#knownName) return;
    this.#knownName = name;
    await this.#context.storage.set(NAME_KEY, name).catch(() => {});
  }

  /** Remembers the host's OS, as BB or the daemon over ssh:// said it, for the next start. */
  async #keepOs(os: GuestOs): Promise<void> {
    if (os === this.#knownOs) return;
    this.#knownOs = os;
    await this.#context.storage.set(OS_KEY, os).catch(() => {});
  }

  /**
   * The OS of the machine the daemon runs on: BB's word for a BB machine
   * (its host entry knows a Windows PC under WSL), kept so a restart knows
   * it before the host entry has answered again; this process's platform
   * for a local daemon; and the daemon's own words for one over ssh://,
   * where a kernel saying "microsoft" is a Windows PC and Docker Desktop
   * or OrbStack on any other kernel is a Mac. Null until known.
   */
  get hostOs(): GuestOs | null {
    if (this.#config.machine) {
      const live = this.#context.machines?.platform?.(this.#config.machine) ?? null;
      if (live) void this.#keepOs(live);
      return live ?? this.#knownOs;
    }
    if (!this.#config.host) return platformOs(process.platform);
    if (this.#info) {
      const os = daemonOs(this.#info);
      void this.#keepOs(os);
      return os;
    }
    return this.#knownOs;
  }

  /** "Docker on" the host as hosts names it, so the kinds' text and the picker agree; "Docker" for a local daemon not yet asked. */
  get label(): string {
    const [host] = this.hosts;
    return host ? `Docker on ${host}` : "Docker";
  }

  /**
   * The Docker host for people: a BB machine by its name in BB, else by its
   * own name once the daemon has answered (docker info's Name), else by its
   * address; none for a local daemon not yet asked.
   */
  get hosts(): readonly string[] {
    if (this.#config.machine) {
      // The machine's name as BB has it (042); the last known one while BB's list has not answered yet.
      const named = this.#context.machines?.name(this.#config.machine) ?? null;
      if (named) void this.#keepName(named);
      return [named ?? this.#knownName ?? hostWords(this.#config.host, this.#context.machines)];
    }
    if (this.#info?.name) {
      void this.#keepName(this.#info.name);
      return [this.#info.name];
    }
    if (this.#knownName) return [this.#knownName];
    return this.#config.host ? [hostWords(this.#config.host)] : [];
  }

  /** The kinds, with Docker until the daemon has said it is rootless, and a GPU desktop's until its image has said it is too old. */
  identitySource(kind: string): IdentitySource | null {
    return this.kinds().some((offered) => offered.id === kind) ? "value" : null;
  }

  kinds(): BoxKind[] {
    const kinds = this.#info?.rootless ? this.#rootlessKinds : this.#gpuBusId === false ? this.#oldDesktopKinds : this.#kinds;
    return kinds.map((kind) => {
      const parts = this.#gpuParts(kind.id);
      return parts ? { ...kind, gpuParts: parts } : kind;
    });
  }

  #wholeOn(): boolean {
    return this.#context.wholeCards?.() ?? false;
  }

  #gpuParts(kind: string): readonly GpuPart[] | null {
    if (!this.#config.gpus) return null;
    const whole: readonly GpuPart[] = this.#wholeOn() ? ["whole"] : [];
    if (kind === "linux" && this.#config.images.linux) return ["none", "shared", ...whole];
    if (kind === "linux-desktop" && this.#config.images["linux-desktop"]) return ["shared", ...whole];
    return null;
  }

  #gpuAsked(kind: string, gpu: GpuPart | undefined): GpuPart {
    if (gpu !== undefined) return gpu;
    return kind === "linux-desktop" ? "shared" : "none";
  }

  /**
   * Whether a box of `kind` is a privileged container with its own Docker
   * daemon (041). A privileged GPU desktop sees every GPU on the host, so it
   * is one only when its image's start can point Xorg at the GPU placed (#283).
   */
  #privileged(kind: string, gpuBusId = this.#gpuBusId === true): boolean {
    return this.#config.docker && !this.#info?.rootless && (kind !== "linux-desktop" || gpuBusId);
  }

  /** Reads from the desktop image's labels whether its start points Xorg at the GPU placed, keeping what was known when it cannot (#283). */
  async #readGpuBusId(signal?: AbortSignal): Promise<void> {
    const image = this.#config.images["linux-desktop"];
    if (!image || !this.#config.docker) return;
    const labels = await this.#imageLabels(image, signal).catch(() => null);
    if (!labels) return;
    this.#gpuBusId = labels[LABELS.gpuBusId] === "1";
  }

  #kind(id: string): BoxKind {
    const kind = this.kinds().find((candidate) => candidate.id === id);
    if (!kind) throw new BackendError("unsupported", `${this.label} does not offer ${id} boxes.`);
    return kind;
  }

  /** How to build a missing or old image: on a BB machine, through bb-box itself (042). */
  #buildFix(otherwise: string): string {
    const machine = this.#config.machine;
    if (!machine) return otherwise;
    // By its name in BB, which the command takes, else by its ID.
    const named = this.#context.machines?.name(machine) ?? machine;
    return `Run bb box docker-build ${/^[A-Za-z0-9_.-]+$/.test(named) ? named : machine}, or turn Docker on ${this.#host} off and on in ${PRODUCT}'s settings, to build it there.`;
  }

  /** The host's name for people: a BB machine's as BB has it, else as the daemon gives it once it has answered. */
  get #host(): string {
    if (this.#config.machine) return hostWords(this.#config.host, this.#context.machines);
    return this.#info?.name || hostWords(this.#config.host);
  }

  async capacity(kind: string, size: MachineSize & { readonly gpu?: GpuPart }, pending: readonly Pending[], signal?: AbortSignal, asking?: CapacityAsking): Promise<Capacity> {
    this.#kind(kind);
    const part = this.#gpuAsked(kind, size.gpu);
    const refusedPart = this.#partRefusal(kind, part);
    if (refusedPart) return { ok: false, message: refusedPart.person, agentMessage: refusedPart.agent, warm: null, hosts: [{ host: this.#host, ok: false, limits: [] }] };
    // A BB machine that is offline takes no box, said at once from BB's view of it, with no call to it (042).
    const machine = this.#config.machine;
    if (machine && (await abortable(this.#context.machines?.connected(machine) ?? Promise.resolve(null), signal)) !== true) {
      return { ok: false, message: `${this.#host} is offline in BB.`, warm: null, hosts: [{ host: this.#host, ok: false, limits: [] }] };
    }
    let state: HostState;
    try {
      [state] = await Promise.all([this.#state(signal), kind === "linux-desktop" ? this.#readGpuBusId(signal) : null]);
    } catch (error) {
      if (signal?.aborted) throw error;
      return {
        ok: false,
        message: `${this.#host} did not answer: ${message(error)}`,
        warm: null,
        hosts: [{ host: this.#host, ok: false, limits: [] }],
      };
    }
    const placed = state.placing;
    const unplaced: Unplaced = {
      count: Math.max(0, pending.length - placed.length),
      memoryMiB: Math.max(0, pending.reduce((sum, other) => sum + other.size.memoryMiB, 0) - placed.reduce((sum, other) => sum + other.memoryMiB, 0)),
      gpuDesktops: Math.max(0, pending.filter((other) => other.kind === "linux-desktop").length - placed.filter((other) => other.gpu).length),
    };
    const shared = this.#sharedDaemonRefusal(part);
    if (shared) return { ok: false, message: shared.person, agentMessage: shared.agent, warm: null, hosts: [{ host: state.info.name || this.#host, ok: false, limits: [] }] };
    const room = this.#room(state, kind, size, unplaced);
    if (room.why !== null || part === "none") return { ok: room.why === null, message: room.why === null ? null : this.#full(kind, room.why), warm: null, hosts: [room.capacity] };
    const onCard = await this.#cardPlacement(state, kind, part, asking?.threadId ?? null, kind === "linux-desktop" && part === "shared" ? unplaced.gpuDesktops : 0, READING_KEPT_MS, signal);
    const limits = [...room.capacity.limits, ...onCard.limits];
    if (onCard.is === "refused") return { ok: false, message: onCard.refusal.person, agentMessage: onCard.refusal.agent, warm: null, hosts: [{ ...room.capacity, ok: false, limits }] };
    return { ok: true, message: null, warm: null, hosts: [{ ...room.capacity, limits }] };
  }

  #partRefusal(kind: string, part: GpuPart): GpuRefusal | null {
    if (part === "none") return kind === "linux-desktop" ? { person: `${this.label} gives linux-desktop boxes a GPU. Ask for a linux-desktop-cpu box for a desktop drawn by the CPU.`, agent: `Not made: a linux-desktop on Docker always has a GPU. A linux-desktop-cpu box has a desktop drawn by the CPU. ${PRODUCT} changed nothing.` } : null;
    if (!this.#gpuParts(kind)?.includes(part)) {
      if (part === "whole" && this.#gpuParts(kind)?.includes("shared")) return wholeCardsOff(this);
      return {
        person: `${this.label} gives ${kind} boxes no GPU${this.#config.gpus ? "" : ": GPU boxes are off in its settings"}. Ask for gpu none.`,
        agent: `Not made: ${this.label} gives ${kind} boxes no GPU. A box with gpu none has no GPU. ${PRODUCT} changed nothing.`,
      };
    }
    return null;
  }

  async #titles(threads: readonly string[]): Promise<ThreadTitles> {
    const lookup = this.#context.threadTitle;
    const titles = new Map<string, string | null>();
    if (!lookup) return titles;
    await Promise.all(
      threads.map(async (threadId) => {
        titles.set(threadId, await Promise.race([lookup(threadId).catch(() => null), sleep(TITLE_WAIT_MS).then(() => null)]));
      }),
    );
    return titles;
  }

  get #storageOfEveryBackend(): BackendStorage {
    return this.#context.sharedStorage ?? this.#context.storage;
  }

  async #storedPart(containerId: string): Promise<StoredPart | null> {
    const stored = await this.#storageOfEveryBackend.get<PartRecord>(GPU_PART_KEY(containerId)).catch(() => undefined);
    return stored && (stored.part === "shared" || stored.part === "whole") && Number.isInteger(stored.generation) ? { part: stored.part, generation: stored.generation } : null;
  }

  async #writtenUnder(signal?: AbortSignal): Promise<DockerDaemonIdentity> {
    await this.#shared(signal);
    return this.#info ? daemonIdentityOf(this.#info) : { engineId: "", name: "", rootDir: "" };
  }

  async dockerDaemons(signal?: AbortSignal): Promise<readonly DockerDaemonReached[]> {
    const [info, containers] = await Promise.all([this.#cli.info(signal), this.#cli.ids({ [LABELS.backend]: "docker", [LABELS.install]: this.#context.installId }, signal)]);
    return [{ ...daemonIdentityOf(info), containers }];
  }

  async #partOf(container: ContainerInfo): Promise<StoredPart> {
    const mine = container.labels[LABELS.install] === this.#context.installId;
    const switched = mine ? await this.#storedPart(container.id) : null;
    return switched ?? { part: partOfLabel(container.labels[LABELS.gpuPart]), generation: 1 };
  }

  async #dropDaemonRecords(prefix: string, state: HostState, signal?: AbortSignal): Promise<void> {
    const here = daemonIdentityOf(state.info);
    const there = new Set(state.containers.map((container) => container.id));
    const keys = (await this.#storageOfEveryBackend.list(prefix).catch(() => [] as string[])).filter((key) => !there.has(key.slice(prefix.length)));
    const gone = await Promise.all(keys.map(async (key) => ({ key, writtenUnder: (await this.#storageOfEveryBackend.get<{ writtenUnder?: DockerDaemonIdentity }>(key).catch(() => undefined))?.writtenUnder })));
    const ofThisEngine = gone.filter((record) => record.writtenUnder !== undefined && record.writtenUnder.engineId === here.engineId);
    if (!ofThisEngine.length) return;
    const reached = await (this.#context.dockerDaemonsReached?.(signal) ?? Promise.resolve(null)).catch(() => null);
    if (!reached) return;
    const listedSomewhere = new Set(reached.flatMap((daemon) => daemon.containers));
    await Promise.all(ofThisEngine.filter((record) => !listedSomewhere.has(record.key.slice(prefix.length))).map((record) => this.#storageOfEveryBackend.delete(record.key).catch(() => undefined)));
  }

  async #relabelKey(containerId: string, signal?: AbortSignal): Promise<{ readonly key: string; readonly info: DockerInfo } | null> {
    const info = this.#info ?? (await this.#cli.info(signal).catch(() => null));
    if (!info) return null;
    this.#info = info;
    return { key: relabelRecordKey(daemonKey(info, this.#daemonFallback), containerId), info };
  }

  async #relabelled(container: ContainerInfo, signal?: AbortSignal): Promise<Relabelled | undefined> {
    const here = await this.#relabelKey(container.id, signal);
    if (here) {
      const stored = await this.#storageOfEveryBackend.get<RelabelRecord>(here.key).catch(() => undefined);
      if (stored?.threadId && stored.name && sameDaemon(stored.writtenUnder, here.info)) return { threadId: stored.threadId, name: stored.name, usersMachine: stored.usersMachine === true };
    }
    const legacy = await this.#context.storage.get<Relabelled>(relabelKey(container.name)).catch(() => undefined);
    if (!legacy?.threadId || !legacy.name) return undefined;
    if (here) {
      const shared = await this.#storageOfEveryBackend.set(here.key, { threadId: legacy.threadId, name: legacy.name, writtenUnder: daemonIdentityOf(here.info) }).then(() => true, () => false);
      if (shared) await this.#context.storage.delete(relabelKey(container.name)).catch(() => undefined);
    }
    return { threadId: legacy.threadId, name: legacy.name };
  }

  async #dropRelabels(state: HostState): Promise<void> {
    const prefix = `${RELABELS}${encodeURIComponent(daemonKey(state.info, this.#daemonFallback))}/`;
    const there = new Set(state.containers.map((container) => container.id));
    const keys = (await this.#storageOfEveryBackend.list(prefix).catch(() => [] as string[])).filter((key) => !there.has(key.slice(prefix.length)));
    if (!keys.length) return;
    await Promise.all(keys.map((key) => this.#storageOfEveryBackend.delete(key).catch(() => undefined)));
  }

  async #readCards(info: DockerInfo, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    let run = this.#probing;
    if (!run) {
      const controller = new AbortController();
      const started: CardProbeRun = {
        controller,
        waiters: 0,
        done: (async () => {
          const at = this.#now();
          const image = this.#probeImage();
          if (!image) {
            this.#reading = { at, probed: null, unread: "no box image is on the host to read them from" };
            return;
          }
          const devices = info.allGpus ? [ALL_CARDS_DEVICE] : info.gpus;
          const result = await this.#cli
            .run(["container", "run", "--rm", "--pull", "never", "--network", "none", ...devices.flatMap((device) => ["--device", device]), image, "sh", "-c", PROBE_SCRIPT], { timeoutMs: 30_000, signal: controller.signal })
            .catch((error: unknown) => (controller.signal.aborted ? null : { exitCode: null, stdout: "", stderr: message(error), timedOut: false }));
          if (!result || controller.signal.aborted) return;
          const probed = result.exitCode === 0 ? parseProbe(result.stdout) : [];
          const said = `${result.stderr}`.trim().split("\n").at(-1) || `exit code ${result.exitCode ?? "none"}`;
          this.#reading = probed.length ? { at, probed, unread: null } : { at, probed: null, unread: `nvidia-smi in a container given the cards answered ${result.exitCode === 0 ? "with no card" : said}` };
          if (probed.length) this.#lastProbed = probed;
        })().finally(() => {
          if (this.#probing === started) this.#probing = null;
        }),
      };
      this.#probing = started;
      run = started;
    }
    run.waiters++;
    try {
      await abortable(run.done, signal);
    } finally {
      run.waiters--;
      if (run.waiters === 0 && signal?.aborted) {
        run.controller.abort(signal.reason);
        if (this.#probing === run) this.#probing = null;
      }
    }
  }

  async #cardsOn(info: DockerInfo, signal?: AbortSignal, freshMs = READING_FRESH_MS): Promise<CardsOnHost> {
    if (!info.gpus.length && !info.allGpus) return { cards: [], oneDeviceForEveryCard: false, readAt: null, unread: null };
    if (!this.#reading || this.#now() - this.#reading.at > freshMs) await this.#readCards(info, signal);
    const reading = this.#reading;
    const lastKnown = this.#lastProbed?.map((card) => ({ ...card, freeMiB: null }));
    return cardsOnHost({ devices: info.gpus, allListed: info.allGpus, probed: reading?.probed ?? lastKnown ?? null, readAt: reading?.probed ? reading.at : null, unread: reading?.unread ?? null });
  }

  #avoidedCards(): ReadonlySet<string> {
    const now = this.#now();
    for (const [card, until] of this.#avoided) if (until <= now) this.#avoided.delete(card);
    return new Set(this.#avoided.keys());
  }

  async #holders(state: HostState, cards: CardsOnHost): Promise<CardHolder[]> {
    const placing = new Map(state.placing.map((each) => [each.name, each]));
    const held = await Promise.all(
      state.containers.map(async (container): Promise<CardHolder | null> => {
        if (container.labels[LABELS.imageBox] || placing.has(container.name)) return null;
        const card = cardOfLabels(container.labels, cards.cards, LABELS.gpuCard, LABELS.gpu);
        if (!card) return null;
        const own = container.labels[LABELS.install] === this.#context.installId;
        const relabelled = own ? await this.#relabelled(container) : undefined;
        return {
          card,
          part: (await this.#partOf(container)).part,
          name: relabelled?.name ?? (container.labels[LABELS.name] || container.name),
          threadId: own ? (relabelled?.threadId ?? container.labels[LABELS.thread] ?? null) : null,
          otherInstall: !own,
          state: ACTIVE.has(container.status) ? "running" : "stopped",
          container: container.name,
          needMiB: 0,
        };
      }),
    );
    const making = [...placing.values()].flatMap((each): CardHolder[] => {
      const card = each.part !== "none" ? cardKeyOf(each.card, each.gpu, cards.cards) : null;
      return card ? [{ card, part: each.part as CardPart, name: each.boxName, threadId: each.threadId, otherInstall: false, state: "making", container: each.name, needMiB: each.needMiB }] : [];
    });
    return [...held.filter((holder): holder is CardHolder => holder !== null), ...making];
  }

  async #cardPlacement(state: HostState, kind: string, part: CardPart, threadId: string | null, unplacedPerCard: number, freshMs: number, signal?: AbortSignal): Promise<CardPlacing> {
    const host = state.info.name || this.#host;
    const what = boxWhat(kind);
    const cards = await this.#cardsOn(state.info, signal, freshMs);
    if (!cards.cards.length) {
      const why = cards.unread ? `${PRODUCT} could not read its cards: ${cards.unread}` : "it lists no NVIDIA card as a CDI device";
      return { is: "refused", refusal: noCardsRefusal(host, why, what), limits: [] };
    }
    const holders = await this.#holders(state, cards);
    const lost = wholeHoldersOnNoCard(holders, cards.cards);
    if (lost.length) {
      const names = listOf(lost.map((holder) => holderName(holder, new Map(), { to: "agent", threadId: null })));
      const why = `${names} ${lost.length === 1 ? "holds" : "hold"} a card whole that ${PRODUCT} cannot match to a card it reads now${cards.unread ? `, as it could not read the cards: ${cards.unread}` : ""}`;
      return {
        is: "refused",
        refusal: {
          person: `${capitalise(host)} cannot give a box a GPU now: ${why}. Run bb box doctor.`,
          agent: `Not made: ${host} cannot give a box a GPU now: ${why}. A box with gpu none has no GPU. ${PRODUCT} changed nothing.`,
        },
        limits: [],
      };
    }
    const limits: Limit[] = cards.cards.map((card) => ({
      resource: "gpu-desktops",
      id: cards.oneDeviceForEveryCard ? cudaVisible(card.uuid) : card.device,
      used: holders.filter((holder) => holder.card === card.uuid).length + unplacedPerCard,
      total: this.#config.boxesPerCard,
      reserve: 0,
      unit: "count",
    }));
    const result = placeCard({ part, needMiB: neededMiB(kind, this.#config.gpuMemoryMiB), what, cards: cards.cards, holders, perCard: this.#config.boxesPerCard, avoided: this.#avoidedCards(), unplacedPerCard });
    if (result.is === "placed") return { is: "placed", card: result.card, limits };
    return { is: "refused", refusal: placementRefusal(host, part, what, result.blocks, await this.#titles(threadsNamed(result.blocks)), threadId), limits };
  }

  /** The daemon's facts and every bb-box container on the host. */
  async #state(signal?: AbortSignal): Promise<HostState> {
    const [info, containers] = await Promise.all([this.#cli.info(signal), this.#cli.list({ [LABELS.backend]: "docker" }, signal)]);
    this.#info = info;
    const share = this.#shareOf(info);
    return { info, containers, placing: await this.#placingOnDaemon(share, info, signal) };
  }

  async #placingOnDaemon(share: DaemonShare<Placing>, info: DockerInfo, signal?: AbortSignal): Promise<Placing[]> {
    const here = daemonKey(info, this.#daemonFallback);
    const owners = new Map<string, Promise<string | null>>();
    const ownerDaemon = (backendId: string): Promise<string | null> => {
      let read = owners.get(backendId);
      if (!read) {
        const owner = share.backends.get(backendId);
        read = owner ? owner.daemonNow(signal).catch(() => null) : Promise.resolve(null);
        owners.set(backendId, read);
      }
      return read;
    };
    const entries = [...share.placing.values()];
    const counted = await Promise.all(entries.map(async (each) => ((await ownerDaemon(each.backendId)) ?? here) === here));
    return entries.filter((_, index) => counted[index]);
  }

  async #daemonRead(signal?: AbortSignal): Promise<string> {
    return daemonKey(await this.#cli.info(signal), this.#daemonFallback);
  }

  #shareOf(info: DockerInfo): DaemonShare<Placing> {
    const daemon = engineKey(info, this.#daemonFallback);
    if (this.#share?.daemon === daemon) return this.#share;
    if (this.#share && this.#joined) leaveDaemon(this.#share, this.id);
    this.#joined = false;
    this.#share = daemonShare<Placing>(daemon);
    return this.#share;
  }

  get #daemonFallback(): string {
    return this.#config.machine ?? this.#config.host ?? "local";
  }

  #daemonNow(): string {
    return this.#info ? daemonKey(this.#info, this.#daemonFallback) : `host:${this.#daemonFallback}`;
  }

  #join(): void {
    if (!this.#share || this.#joined) return;
    joinDaemon(this.#share, this.id, { on: () => this.#context.on?.() ?? true, daemon: () => this.#daemonNow(), daemonNow: (signal) => this.#daemonRead(signal) });
    this.#joined = true;
  }

  async #shared(signal?: AbortSignal): Promise<DaemonShare<Placing>> {
    if (this.#share) return this.#share;
    const info = await this.#cli.info(signal);
    this.#info = info;
    return this.#shareOf(info);
  }

  #reserve(boxId: string, placing: Placing): void {
    const share = this.#share;
    if (!share) return;
    this.#unreserve(boxId);
    share.placing.set(boxId, placing);
    this.#reservedIn.set(boxId, share);
  }

  #unreserve(boxId: string): void {
    this.#reservedIn.get(boxId)?.placing.delete(boxId);
    this.#reservedIn.delete(boxId);
  }

  get #avoided(): Map<string, number> {
    return this.#share?.avoided ?? new Map();
  }

  #otherBackendOnDaemon(): string | null {
    if (!this.#share) return null;
    const first = backendsOn(this.#share, this.#daemonNow()).find((id) => id !== this.id && id < this.id) ?? null;
    return first;
  }

  #sharedDaemonRefusal(part: GpuPart): GpuRefusal | null {
    this.#join();
    if (part === "none") return null;
    const other = this.#otherBackendOnDaemon();
    if (other === null) return null;
    return {
      person: `${this.label} reaches the same Docker daemon as the backend ${other}, so ${PRODUCT} places no GPU box through it: two backends on one daemon would each count only their own boxes on its cards. Ask for gpu none here, or remove one of them in BB Box's settings.`,
      agent: `Not made: ${this.label} reaches the same Docker daemon as another backend, so ${PRODUCT} places no GPU box through it. A box with gpu none has no GPU, and box_list says which providers have cards. ${PRODUCT} changed nothing.`,
    };
  }

  async dispose(): Promise<void> {
    if (this.#share && this.#joined) leaveDaemon(this.#share, this.id);
    this.#share = null;
    this.#joined = false;
  }

  /** Whether a box of `size` fits, and if not, why, with what to do. */
  #room(state: HostState, _kind: string, size: MachineSize, unplaced: Unplaced = NONE_UNPLACED): { capacity: HostCapacity; why: string | null } {
    const { info } = state;
    const containers = state.containers.filter((container) => !isProbeContainer(container));
    const host = info.name || this.#host;
    const listed = new Set(containers.map((container) => container.name));
    const active = containers.filter((container) => ACTIVE.has(container.status));
    const holding = new Set(active.map((container) => container.name));
    const placing = state.placing;
    const unlisted = placing.filter((other) => !listed.has(other.name));
    const guests = containers.length + unlisted.length + unplaced.count;
    const memoryUsed =
      active.reduce((sum, container) => sum + (container.memoryMiB ?? 0), 0) +
      placing.filter((other) => !holding.has(other.name)).reduce((sum, other) => sum + other.memoryMiB, 0) +
      unplaced.memoryMiB;
    const memoryFree = info.memoryMiB - memoryUsed;
    const reserve = this.#config.reserveMemoryMiB;
    const limits: Limit[] = [
      { resource: "guests", used: guests, total: this.#config.boxes, reserve: 0, unit: "count" },
      { resource: "memory", used: memoryUsed, total: info.memoryMiB, reserve, unit: "MiB" },
    ];

    let why: string | null = null;
    let fitsMiB: number | null = null;
    if (size.diskGiB !== null) {
      why = `a Docker box shares the host's disk, so ${PRODUCT} cannot give it a ${size.diskGiB} GiB disk of its own. Ask for the base disk`;
    } else if (info.cpus && size.cores > info.cpus) {
      why = `${host} has ${info.cpus} cores, fewer than the ${size.cores} asked for. Ask for at most ${info.cpus} cores`;
    } else if (guests >= this.#config.boxes) {
      why =
        `${host} has ${guests} of the ${this.#config.boxes} ${PRODUCT} containers it may have, counting stopped boxes and other installs' boxes. ` +
        `Release a box, or raise the most boxes in ${PRODUCT}'s settings`;
    } else if (memoryFree - size.memoryMiB < reserve) {
      fitsMiB = memoryFree - reserve;
      // Leads with what binds: the box when it needs more than is free, otherwise the memory kept free.
      const box = `a box with ${formatMiB(size.memoryMiB)}`;
      why =
        size.memoryMiB > memoryFree
          ? `${host} has ${formatMiB(Math.max(0, memoryFree))} of memory free, less than ${box} needs. Ask for less memory or release a box`
          : `${host} has ${formatMiB(memoryFree)} of memory free and keeps ${formatMiB(reserve)} free, so ${box} does not fit. ` +
            (memoryFree > reserve
              ? `Ask for less memory, release a box, or lower the memory kept free in ${PRODUCT}'s settings`
              : `Release a box, or lower the memory kept free in ${PRODUCT}'s settings`);
    }
    return { capacity: { host, ok: why === null, limits: withMemoryFit(limits, fitsMiB) }, why };
  }

  #full(kind: string, why: string): string {
    return `${this.label} cannot take this ${kind} box: ${why}.`;
  }

  async #underPlacement<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return underDaemonLock(await this.#shared(signal), work, signal);
  }

  #pinsCpus(info: DockerInfo): boolean {
    return info.cpuset && info.cpus > 0;
  }

  #cpusHeldBesides(state: HostState, name: string | null): CpuList[] {
    const running = new Set(state.containers.filter((container) => ACTIVE.has(container.status)).map((container) => container.name));
    return [
      ...state.containers.filter((container) => running.has(container.name) && container.name !== name && container.cpus).map((container) => container.cpus!),
      ...state.placing.filter((other) => !running.has(other.name) && other.name !== name && other.cpus).map((other) => other.cpus!),
    ];
  }

  #learnRefusal(error: unknown): boolean {
    const said = message(error);
    if (!CPUS_NOT_AVAILABLE.test(said)) return false;
    this.#daemonCpus = daemonCpusFromRefusal(said) ?? this.#daemonCpus;
    return true;
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  async maintain(signal?: AbortSignal): Promise<void> {
    await this.#snapshots.maintain().catch((error) => this.#context.logError("maintaining Docker snapshots", error));
    await this.#pruneDanglingImages(signal).catch((error) => this.#context.logError("pruning old Docker images", error));
    await this.#underPlacement(async () => {
      const state = await this.#state(signal);
      await this.#dropDaemonRecords(GPU_PARTS, state, signal);
      await this.#dropRelabels(state);
      const needsProbe = state.containers.some((container) => ACTIVE.has(container.status))
        && (!this.#hostCpus || this.#now() - this.#hostCpus.at >= PROBES_REFRESHED_AFTER_MS);
      if (needsProbe) {
        await this.#lxcfsOnHost(signal, true);
        if (this.#pinsCpus(state.info)) {
          this.#daemonCpus = null;
          await this.#probedCpus(state.info, signal, true);
          await this.#moveSharingBoxes(signal);
        }
      }

      await this.#copies.sweep(new Set(state.placing.map((placing) => placing.name)), (volume) => this.#dropVolumeMadeAgain(volume, signal), signal)
        .catch((error) => this.#context.logError("removing copies of snapshots' Docker data", error));
      await this.#removeOrphanVolumes(state, signal);
      await this.#removeLeftoverProbes(state, signal)
        .catch((error) => this.#context.logError("removing leftover Docker probe containers", error));
    }, signal);
  }

  async #removeLeftoverProbes(state: HostState, signal?: AbortSignal, canContinue?: () => boolean): Promise<ContainerInfo[]> {
    const stale = state.containers.filter((container) =>
      isProbeContainer(container, this.#context.installId) &&
      !isActiveDoctorProbe(container.name) &&
      probeLifetimeExpired(container, state.info.systemTimeMs, this.#now()),
    );
    if (!stale.length) return [...state.containers];
    const removedIds = new Set<string>();
    for (const container of stale) {
      if (canContinue && !canContinue()) break;
      const result = await this.#cli.run(["container", "rm", "--force", container.id], { timeoutMs: 30_000, signal });
      if (result.exitCode === 0 || NO_SUCH.test(result.stderr)) removedIds.add(container.id);
    }
    return state.containers.filter((container) => !removedIds.has(container.id));
  }

  async #pruneDanglingImages(signal?: AbortSignal): Promise<void> {
    await this.#cli.ok(
      [
        "image", "prune", "--force",
        "--filter", "dangling=true",
        "--filter", `label=${LABELS.install}=${this.#context.installId}`,
        "--filter", `label=${LABELS.image}`,
        "--filter", `label!=${SNAPSHOT_LABEL}`,
      ],
      { timeoutMs: 120_000, signal },
    );

    await this.#cli.ok(
      [
        "image", "prune", "--force",
        "--filter", "dangling=true",
        "--filter", `label=${LABELS.imageVersion}`,
        "--filter", `label!=${LABELS.install}`,
        "--filter", `label!=${SNAPSHOT_LABEL}`,
      ],
      { timeoutMs: 120_000, signal },
    );
  }

  #probeImage(): string | null {
    return DOCKER_KINDS.map((kind) => this.#config.images[kind]).find((each): each is string => Boolean(each)) ?? null;
  }

  async #lxcfsOnHost(signal?: AbortSignal, again = false, canContinue?: () => boolean): Promise<LxcfsOnHost | null> {
    if (!again && this.#lxcfs && this.#now() - this.#lxcfs.at < HOST_CPUS_KEPT_FOR_MS) return this.#lxcfs.on;
    const image = this.#probeImage();
    let on = image ? lxcfsFromProbe(await this.#cli.run(lxcfsProbeArgs(image), { timeoutMs: 30_000, signal })) : null;
    if (image && on && !on.serves) {
      if (canContinue && !canContinue()) throw new DoctorStepSkipped();
      on = lxcfsFromContainerProbe(await this.#cli.run(containerLxcfsProbeArgs(image), { timeoutMs: 30_000, signal }));
    }
    this.#lxcfs = { at: this.#now(), on };
    return on;
  }

  async #cpusOfHost(info: DockerInfo, signal?: AbortSignal, again = false): Promise<CpuList> {
    return cpusBothAllow(await this.#probedCpus(info, signal, again), this.#daemonCpus);
  }

  async #probedCpus(info: DockerInfo, signal?: AbortSignal, again = false): Promise<CpuList> {
    if (!again && this.#hostCpus && this.#now() - this.#hostCpus.at < HOST_CPUS_KEPT_FOR_MS) return this.#hostCpus.cpus;
    if (!again) this.#daemonCpus = null;
    const image = this.#probeImage();
    const probe = image
      ? await this.#cli.run(["container", "run", "--rm", "--pull", "never", "--network", "none", image, "cat", "/sys/fs/cgroup/cpuset.cpus.effective"], { timeoutMs: 30_000, signal })
      : null;
    const cpus = hostCpusFromProbe(probe?.exitCode === 0 ? probe.stdout : null, info.cpus);
    this.#hostCpus = { at: this.#now(), cpus };
    return cpus;
  }

  async #allot(state: HostState, name: string, cores: number, signal?: AbortSignal, again = false): Promise<CpuList | null> {
    const host = await this.#cpusToPinTo(state.info, cores, signal, again);
    return host ? allotCpus(host, this.#cpusHeldBesides(state, name), cores) : null;
  }

  async #cpusToPinTo(info: DockerInfo, cores: number, signal?: AbortSignal, again = false): Promise<CpuList | null> {
    if (!this.#pinsCpus(info)) return null;
    return cpusToPinTo(await this.#probedCpus(info, signal, again), this.#daemonCpus, cores);
  }

  /** Checks room and counts the box against the host, one acquire at a time. */
  #place(box: BoxIdentity, signal: AbortSignal, name = containerName(box.boxId)): Promise<PlacedBox> {
    return this.#underPlacement(async () => {
      this.#unreserve(box.boxId);
      const state = await this.#state(signal);
      const room = this.#room(state, box.kind, box.size);
      if (room.why !== null) throw new BackendError("no_capacity", this.#full(box.kind, room.why));
      const part = this.#gpuAsked(box.kind, box.size.gpu);
      const shared = this.#sharedDaemonRefusal(part);
      if (shared) throw new BackendError("no_capacity", shared.person, shared.agent);
      const refusedPart = this.#partRefusal(box.kind, part);
      if (refusedPart) throw new BackendError("unsupported", refusedPart.person, refusedPart.agent);
      let card: DockerCard | null = null;
      if (part !== "none") {
        const placed = await this.#cardPlacement(state, box.kind, part, box.threadId, 0, READING_FRESH_MS, signal);
        if (placed.is === "refused") throw new BackendError("no_capacity", placed.refusal.person, placed.refusal.agent);
        card = placed.card;
      }
      const cpus = await this.#allot(state, name, box.size.cores, signal);
      this.#reserve(box.boxId, this.#placingOf(box, card?.device ?? null, card?.uuid ?? null, part, cpus, name));
      return { host: room.capacity.host, gpu: card?.device ?? null, card, part, cpus };
    }, signal);
  }

  #placingOf(box: BoxIdentity, gpu: string | null, card: string | null, part: GpuPart, cpus: CpuList | null, name = containerName(box.boxId)): Placing {
    return { backendId: this.id, name, memoryMiB: box.size.memoryMiB, gpu, cpus, card, part: card ? part : "none", needMiB: card ? neededMiB(box.kind, this.#config.gpuMemoryMiB) : 0, boxName: box.name, threadId: box.threadId };
  }

  #resumePlacement(box: BoxIdentity, gpu: string | null, card: string | null, part: GpuPart, signal: AbortSignal, again = false): Promise<CpuList | null> {
    return this.#underPlacement(async () => {
      const name = containerName(box.boxId);
      const cpus = await this.#allot(await this.#state(signal), name, box.size.cores, signal, again);
      this.#reserve(box.boxId, this.#placingOf(box, gpu, card, part, cpus));
      if (again) await this.#moveSharingBoxes(signal).catch((error) => this.#context.logError("moving boxes onto the host's CPUs as they are now", error));
      return cpus;
    }, signal);
  }

  async #moveSharingBoxes(signal?: AbortSignal): Promise<void> {
    const state = await this.#state(signal);
    if (!this.#pinsCpus(state.info)) return;
    const running = state.containers.filter((container) => ACTIVE.has(container.status) && container.cpus);
    const runningNames = new Set(state.containers.filter((container) => ACTIVE.has(container.status)).map((container) => container.name));
    const mine = running.filter((container) => container.labels[LABELS.install] === this.#context.installId);
    const held = [
      ...running.filter((container) => !mine.includes(container)).map((container) => container.cpus!),
      ...state.placing.filter((other) => !runningNames.has(other.name) && other.cpus).map((other) => other.cpus!),
    ];
    const moves = movesOntoFreeCpus(await this.#cpusOfHost(state.info, signal), mine.map((container) => ({ id: container.id, cpus: container.cpus! })), held);
    for (const move of moves) {
      try {
        await this.#cli.ok(["container", "update", "--cpuset-cpus", formatCpuList(move.cpus), move.id], { timeoutMs: 60_000, signal });
      } catch (error) {
        if (this.#learnRefusal(error)) this.#hostCpus = null;
        throw error;
      }
    }
  }

  async #planKeptHome(homeRef: string, kind: string, excludeBoxId: string | undefined, signal?: AbortSignal, options?: ProbeKeptHomeOptions): Promise<KeptHomePlanResult> {
    await this.#cli.prepare(signal);
    const kindOffered = this.kinds().some((offered) => offered.id === kind);
    const image = kindOffered ? (this.#config.images[kind as DockerKind] ?? null) : null;
    return inspectKeptHome({
      cli: this.#cli,
      host: this.#host,
      installId: this.#context.installId,
      homeRef,
      kind,
      kindOffered,
      image,
      privilegedFor: async (img, sig) => {
        if (!this.#info) await this.#state(sig);
        const rootless = this.#info?.rootless === true;
        const gpuBusId = kind === "linux-desktop" && (await this.#imageLabels(img, sig))?.[LABELS.gpuBusId] === "1";
        const privileged = this.#privileged(kind, gpuBusId);
        const gpuDesktopLacksDocker = !privileged && !rootless && this.#privileged(kind, true);
        return { privileged, gpuDesktopLacksDocker, rootless };
      },
      hasCopyFence: async (volume) => Boolean(await this.#copies.fenceOf(volume)),
      excludeBoxId,
      canClearClaim: options?.canClearClaim,
      signal,
    });
  }

  async probeKeptHome(homeRef: string, kind: string, signal?: AbortSignal, options?: ProbeKeptHomeOptions): Promise<KeptHomeProbe> {
    return keptHomeProbeOf(await this.#planKeptHome(homeRef, kind, undefined, signal, options));
  }

  async acquire(box: BoxIdentity, previous: Guest | null, hooks: AcquireHooks, signal: AbortSignal): Promise<Guest> {
    const kind = this.#kind(box.kind);
    const image = box.from ?? this.#config.images[box.kind as DockerKind]!;
    const readyTimeoutMs = this.#options.readyTimeoutMs ?? kind.readyTimeoutMs;
    const name = containerName(box.boxId);
    const step: Step = async (stepName, run) => {
      const started = performance.now();
      try {
        return await run();
      } finally {
        hooks.timing(stepName, Math.round(performance.now() - started));
      }
    };
    let keptPlan: KeptHomePlan | null = null;
    if (box.keptHome) {
      const planned = await this.#planKeptHome(box.keptHome, box.kind, box.boxId, signal);
      if (planned.state === "absent") {
        const fact = `No home volume ${planned.name} for box ${box.keptHome} was found on ${this.#host}.`;
        throw new KeptHomeRefusal("not_found", fact, fact);
      }
      if (planned.state === "refused") throw planned.refusal;
      keptPlan = planned.plan;
      const expectedPriorDocker =
        typeof previous?.data?.dockerVolume === "string" && previous.data.dockerVolume
          ? previous.data.dockerVolume
          : null;
      if (expectedPriorDocker && keptPlan.existingDockerVolume !== expectedPriorDocker) {
        const staleClaim = await this.#owned(homeClaimName(keptPlan.homeBoxId), box.boxId, signal, true).catch(() => null);
        if (staleClaim && staleClaim.status === "created") {
          await removeUnstartedContainer(this.#cli, staleClaim.id).catch(() => undefined);
        }
        const fact = `Docker data volume ${expectedPriorDocker} on ${this.#host} disappeared or lost its ownership labels before startup.`;
        throw new KeptHomeRefusal("volume_not_remounted", fact, fact);
      }
      await this.#context.storage.set(`home-seen/${containerName(keptPlan.homeBoxId)}`, true).catch(() => undefined);
    }
    const claimName = keptPlan ? homeClaimName(keptPlan.homeBoxId) : undefined;
    const resumed = previous?.ref === name;
    let host: string;
    let made: MadeGpu;
    let placedCard: DockerCard | null = null;
    let cpus: CpuList | null;
    if (resumed) {
      host = previous.host ?? this.#host;
      made = madeOf(previous);
      cpus = await this.#resumePlacement(box, made.gpu, made.card ?? made.gpu, made.part, signal);
    } else {
      const placed = await step("place", () => this.#place(box, signal));
      host = placed.host;
      cpus = placed.cpus;
      placedCard = placed.card;
      made = madeOnCard(placed.card, placed.part);
    }
    const keptDockerOf = keptPlan && keptPlan.privileged
      ? (keptPlan.existingDockerVolumeOf ?? containerName(keptPlan.homeBoxId))
      : null;
    const keptDockerVol = keptPlan && keptPlan.privileged
      ? (keptPlan.existingDockerVolume ?? boxVolumeName(keptDockerOf!))
      : null;
    const guest = (address: string | null, size: MachineSize | null = null, sandboxAppArmor: string | null = this.#config.codexSandbox?.apparmor ?? null): Guest => ({
      ref: name,
      host,
      address,
      size,
      ...(keptPlan ? { homeVolume: keptPlan.homeVolume } : {}),
      data: {
        box: box.boxId,
        ...(keptPlan ? {
          keptHomeRef: keptPlan.homeBoxId,
          homeVolume: keptPlan.homeVolume,
          ...(keptPlan.existingDockerVolume && keptDockerOf
            ? { dockerVolume: keptPlan.existingDockerVolume, dockerVolumeOf: keptDockerOf }
            : {}),
        } : {}),
        ...(made.gpu ? { gpu: made.gpu, part: made.part } : {}),
        ...(made.card ? { card: made.card } : {}),
        ...(sandboxAppArmor ? { sandboxAppArmor } : {}),
      },
    });
    const missed: WrongCard[] = [];
    let ownContainerId: string | null = null;
    let startedContainer = false;
    const createOpts = () =>
      keptPlan
        ? {
            name,
            claimName,
            claimProcessId: box.claimProcessId ?? null,
            home: true,
            homeVolume: keptPlan.homeVolume,
            homeBoxId: keptPlan.homeBoxId,
            homeCreatedAt: keptPlan.homeCreatedAt,
            homeVolumeNoCopy: true,
            ...(keptPlan.existingDockerVolume
              ? {
                  dockerVolume: keptPlan.existingDockerVolume,
                  dockerVolumeOf: keptPlan.existingDockerVolumeOf ?? containerName(keptPlan.homeBoxId),
                  dockerCreatedAt: keptPlan.existingDockerCreatedAt,
                }
              : keptDockerVol && keptDockerOf
                ? {
                    createDockerVolume: keptDockerVol,
                    dockerVolumeOf: keptDockerOf,
                  }
                : {}),
            privileged: keptPlan.privileged,
            verifyAfterCreate: hooks.verifyAfterCreate,
            onContainer: (id: string) => {
              ownContainerId = id;
            },
          }
        : {};
    try {
      await hooks.claim(guest(null));
      await step("network", () => this.#network(signal));
      for (;;) {
        made = await step("create", async () => {
          let lxcfs = await this.#lxcfsOnHost(signal);
          try {
            return await this.#create(box, image, made, cpus, lxcfs, signal, createOpts());
          } catch (error) {
            if (cpus && this.#learnRefusal(error)) cpus = await this.#resumePlacement(box, made.gpu, made.card ?? made.gpu, made.part, signal, true);
            else if (lxcfs?.serves && /lxcfs/i.test(message(error))) lxcfs = await this.#lxcfsOnHost(signal, true);
            else throw error;
            return this.#create(box, image, made, cpus, lxcfs, signal, createOpts());
          }
        });
        if (!missed.length) await hooks.starting();
        startedContainer = true;
        await step("start", () => this.#cli.ok(["container", "start", name], { timeoutMs: 120_000, signal }));
        await step("ready", () => this.#ready(name, readyTimeoutMs, signal));
        const [container] = await this.#cli.inspect([name], signal);
        if (!container) throw new Error(`The container ${name} went from ${host} as it started.`);
        const profile = this.#config.codexSandbox?.apparmor ?? container.labels[LABELS.sandboxAppArmor];
        if (profile) await step("sandbox check", () => this.#checkBoxSandbox(container.id, profile, signal));
        const checked = await this.#cardFacts(box, container, made, placedCard, step, signal);
        if (checked.is === "facts") {
          const claimed = guest(this.#address(container), sizeOf(container), container.labels[LABELS.sandboxAppArmor] || null);
          const ownedHome = await this.#ownedHomeVolume(container, box.boxId, signal);
          const ready: Guest = {
            ...claimed,
            homeVolume: ownedHome,
            data: { ...claimed.data, ...dataOf(container, made.card, made.part, ownedHome) },
            ...(checked.facts.length ? { facts: checked.facts } : {}),
            ...(made.card && made.part !== "none" ? { claim: claimOf(made.card, made.part, 1) } : {}),
          };
          await hooks.claim(ready);
          return ready;
        }
        missed.push(checked);
        await this.#remove(name, box.boxId, undefined, box.keptHome ? "keep" : "delete");
        startedContainer = false;
        ownContainerId = null;
        this.#avoided.set(checked.card, this.#now() + AVOID_CARD_MS);
        if (missed.length > 1) throw this.#missedCards(box, host, missed, null);
        const again = await step("place", () => this.#place(box, signal)).catch((error: unknown) => {
          throw error instanceof BackendError && error.code === "no_capacity" ? this.#missedCards(box, host, missed, { person: error.message, agent: error.agentMessage ?? error.message }) : error;
        });
        cpus = again.cpus;
        placedCard = again.card;
        made = madeOnCard(again.card, again.part);
        await hooks.claim(guest(null));
      }
    } catch (error) {
      if (error instanceof AcquireSuperseded) throw error;
      if (box.keptHome) {
        if (ownContainerId) {
          if (!startedContainer) {
            const removed = await removeUnstartedContainer(this.#cli, ownContainerId);
            if (removed === "failed" && error instanceof Error) {
              (error as Error & { guestKept?: boolean }).guestKept = true;
            }
          } else {
            const alreadyReady = hooks.isReady ? await hooks.isReady().catch(() => false) : false;
            if (!alreadyReady) {
              let current: ContainerInfo | null = null;
              let inspected = true;
              try {
                current = await this.#owned(name, box.boxId, undefined, true);
              } catch (cause) {
                inspected = false;
                this.#context.logError("inspect after a failed acquire", cause);
                if (error instanceof Error) (error as Error & { guestKept?: boolean }).guestKept = true;
              }
              if (inspected && current?.id === ownContainerId) {
                try {
                  await this.#remove(name, box.boxId, undefined, "keep");
                } catch (cause) {
                  this.#context.logError("release after a failed acquire", cause);
                  if (error instanceof Error) (error as Error & { guestKept?: boolean }).guestKept = true;
                }
              }
            }
          }
        }
      } else {
        await this.#remove(name, box.boxId, undefined, "delete").catch((cause) => this.#context.logError("release after a failed acquire", cause));
      }
      throw error;
    } finally {
      this.#unreserve(box.boxId);
    }
  }

  async #cardFacts(box: BoxIdentity, container: ContainerInfo, made: MadeGpu, placed: DockerCard | null, step: Step, signal: AbortSignal): Promise<CheckedFacts> {
    const reach = this.#reachFacts(box.kind, made.gpu !== null);
    if (!made.gpu || made.part === "none") return { is: "facts", facts: reach };
    const part = made.part;
    const card = made.card;
    if (!card) return { is: "facts", facts: [{ label: GPU_FACT, value: factWords(part, placed, null) }, ...(placed ? [{ label: GPU_CHECK_FACT, value: seeItWords(placed) }] : []), ...reach] };
    await step("gpu", () => this.#writeEnvironment(container.name, card, signal));
    const check = await step("card check", () => this.#checkCard(container.name, card, signal));
    const known = placed ?? (await this.#knownCard(card, signal));
    if (!check.ok && wrongCard(check, card)) return { is: "wrong", card, named: cardName(known ?? { index: null, uuid: card }), why: check.why };
    const seen = known ?? { uuid: card, uuidKnown: true, index: null };
    return { is: "facts", facts: [{ label: GPU_FACT, value: factWords(part, known, check) }, { label: GPU_CHECK_FACT, value: seeItWords(seen) }, ...reach] };
  }

  #missedCards(box: BoxIdentity, host: string, missed: readonly WrongCard[], refusal: GpuRefusal | null): BackendError {
    const said = missed.map((wrong, at) => `${at ? "then " : ""}${wrong.named}: ${wrong.why}`).join("; ");
    const cards = listOf(missed.map((wrong) => wrong.named));
    const person = `${box.name} did not get its card on ${host}: ${said}. ${PRODUCT} removed what it made, and new boxes leave ${cards} out for 10 minutes.${refusal ? ` No other card could take it: ${refusal.person}` : " Run bb box doctor."}`;
    const agentRefusal = refusal?.agent.replace(/^Not made: /, "").replace(new RegExp(` ${PRODUCT} changed nothing\\.$`), "");
    const agent = `Not made: ${box.name} did not get its card: ${said}. ${PRODUCT} removed what it made.${agentRefusal ? ` No other card could take it: ${agentRefusal}` : ""}`;
    return new BackendError("no_capacity", person, agent);
  }

  #reachFacts(kind: string, hasCard: boolean): GuestFact[] {
    const words = this.cardReach(kind, hasCard);
    return words ? [{ label: CARDS_FACT, value: words }] : [];
  }

  cardReach(kind: string, hasCard = false): string | null {
    const info = this.#info;
    if (!info || !hostListsCards(info) || !this.kinds().some((offer) => offer.id === kind)) return null;
    return reachWords(info.name || this.#host, this.#privileged(kind), oneDeviceForEveryCardOf(info) && hasCard);
  }

  async #knownCard(card: string, signal?: AbortSignal): Promise<DockerCard | null> {
    if (!this.#info) return null;
    const cards = await this.#cardsOn(this.#info, signal, READING_KEPT_MS).catch(() => null);
    return cards?.cards.find((each) => each.uuid === card) ?? null;
  }

  async #writeEnvironment(ref: string, card: string, signal?: AbortSignal): Promise<void> {
    const result = await this.#cli.run(["exec", "--user", "0", ref, "/bin/sh", "-c", environmentScript(card)], { timeoutMs: 30_000, signal });
    if (result.exitCode !== 0) throw new Error(`${PRODUCT} could not point CUDA at ${cudaVisible(card)} in /etc/environment of ${ref}: ${result.stderr.trim() || `exit code ${result.exitCode}`}.`);
  }

  async #checkCard(ref: string, card: string, signal?: AbortSignal): Promise<CardCheck> {
    const command = new DockerTransport(this.#cli, ref);
    const once = async () => {
      const result = await command.run(DOCKER_CARD_CHECK, { timeoutMs: 30_000, signal, maxOutputBytes: 16 * 1024 }).catch((error: unknown) => ({ exitCode: null, stdout: "", stderr: message(error), timedOut: false }));
      return judgeDockerCardCheck(`${result.stdout}\n${result.stderr}`, card);
    };
    const first = await once();
    return !first.ok && first.reading === "incomplete" ? once() : first;
  }

  snapshotting(kind: string): Snapshotting | null {
    return this.kinds().some((offer) => offer.id === kind) ? withDesktopForkSafety(kind, dockerOffer(this.#options.keepOffBecause ?? null)) : null;
  }

  planSnapshots(guest: Guest, _kind: string, target: SnapshotRef | null, signal?: AbortSignal): Promise<SnapshotPlan> {
    return this.#snapshots.plan(guest, target, signal);
  }

  snapshot(guest: Guest, take: SnapshotTake, hooks: SnapshotHooks, signal?: AbortSignal): Promise<SnapshotTaken> {
    return this.#snapshots.take(guest, take, hooks, signal);
  }

  heldSnapshots(signal?: AbortSignal): Promise<readonly HeldSnapshot[]> {
    return this.#snapshots.listed(signal);
  }

  async snapshotsOn(guest: Guest, signal?: AbortSignal): Promise<readonly HeldSnapshot[]> {
    return (await this.heldSnapshots(signal)).filter((snapshot) => snapshot.box === guest.data?.box);
  }

  deleteSnapshot(ref: SnapshotRef, hooks: SnapshotHooks, signal?: AbortSignal): Promise<void> {
    return this.#snapshots.remove(ref, hooks, signal);
  }

  providerTask(task: TaskRef): Promise<TaskOutcome> {
    return this.#snapshots.settle(task);
  }

  labelKept(ref: SnapshotRef, kept: string | null, signal?: AbortSignal): Promise<void> {
    return this.#snapshots.keep(ref, kept, signal);
  }

  async powerOff(guest: Guest, signal?: AbortSignal): Promise<void> {
    const found = await this.#owned(guest.ref, this.#boxOf(guest), signal);
    if (!found) throw this.#gone(guest);
    if (found.status === "paused") throw new Error(`The container ${guest.ref} is paused, so ${PRODUCT} left it running. Unpause it, or wait for its snapshot to finish, then try again.`);
    if (!ACTIVE.has(found.status)) return;
    await this.#cli.ok(["container", "kill", found.id], { timeoutMs: 60_000, signal });
  }

  async adoptSnapshot(ref: SnapshotRef, box: BoxIdentity, _identity: GuestIdentity, hooks: CopyHooks, signal?: AbortSignal): Promise<Guest> {
    const snapshot = await this.#snapshots.restorable(ref, signal);
    const name = restoredName(containerName(box.boxId), randomBytes(4).toString("hex"));
    await hooks.claimed({ ref: name, host: this.#host, address: null, size: null, data: { box: box.boxId } });
    await hooks.submitting();

    const made = await this.#placementOfCurrent(box, name, signal);
    const restored: BoxIdentity = { ...box, size: snapshot.size ? { ...box.size, cores: snapshot.size.cores, memoryMiB: snapshot.size.memoryMiB } : box.size };
    const cpus = await this.#reserveRestored(restored, name, made, signal);
    const stops = signal ?? new AbortController().signal;
    try {
      await this.#network(stops);
      await this.#createFromSnapshot(restored, name, snapshot, made, cpus, "runs-its-services", stops);
    } finally {
      this.#unreserve(name);
    }

    const [container] = await this.#cli.inspect([name], signal);
    if (!container) throw new Error(`The container ${name} went from ${this.#host} as ${PRODUCT} made it.`);
    const ownedHome = await this.#ownedHomeVolume(container, box.boxId, signal);
    const guest: Guest = { ref: name, host: this.#host, address: null, size: sizeOf(container), homeVolume: ownedHome, data: dataOf(container, made.card, made.part, ownedHome) };
    await hooks.claimed(guest);
    return guest;
  }

  async checkRebuild(guest: Guest, box: RebuildRequest, signal?: AbortSignal): Promise<void> {
    await this.#planRebuild(guest, box, signal);
  }

  async rebuild(guest: Guest, box: RebuildRequest, signal?: AbortSignal): Promise<Rebuilt> {
    const name = guest.ref;
    if (this.#rebuilding.has(name)) throw new Error(`Box ${box.name} already has a rebuild in progress.`);
    this.#rebuilding.set(name, null);
    try {
      return await this.#stageRebuild(guest, box, box.attempt ?? randomBytes(16).toString("hex"), signal ?? UNSTOPPABLE);
    } finally {
      if (this.#rebuilding.get(name) === null) this.#rebuilding.delete(name);
    }
  }

  async #planRebuild(guest: Guest, box: BoxIdentity, stops?: AbortSignal): Promise<RebuildPlan> {
    this.#kind(box.kind);
    const image = box.from ?? this.#config.images[box.kind as DockerKind];
    if (!image) throw new RebuildRefusal("no_image", `${PRODUCT} has no image set for ${box.kind} boxes on ${this.#host}.`, `No image is set for ${box.kind} boxes on ${this.#host}.`);
    const name = guest.ref;
    const parked = parkedName(name);
    const current = await this.#owned(name, box.boxId, stops);
    const old = await this.#owned(parked, box.boxId, stops, true);
    if (current && old) throw new Error(`Box ${box.name} already has a parked container on ${this.#host}.`);
    const found = current ?? old;
    if (found && guest.data?.containerId && found.id !== guest.data.containerId) throw this.#gone(guest);
    const vols = boxVolumesOf({ ref: name, boxId: box.boxId, keptHomeRef: box.keptHome ?? null, labels: found?.labels, data: guest.data, homeVolume: found?.homeVolume ?? guest.homeVolume });
    const homeName = vols.homeVolume ?? homeVolumeName(box.boxId);
    const homeBoxId = vols.homeBoxId ?? box.boxId;
    const homeLabels = await this.#dockerVolumeLabels(homeName, stops);
    const ownHome = !!homeLabels && this.#isOwnHome(homeBoxId, homeLabels);
    if (!found && vols.keptHomeRef && !ownHome) {
      const fact = homeLabels
        ? `Box ${box.name}'s home is gone: its container is not on ${this.#host}, and the volume ${homeName} there is not labelled as its home.`
        : `Box ${box.name}'s home is gone: neither its container nor its home volume ${homeName} is on ${this.#host}.`;
      throw new RebuildRefusal(
        "volume_not_remounted",
        `${fact} ${PRODUCT} made nothing. Remove this machine. If you have a backup of that home, restore it into a volume named ${homeName}, labelled as docs/guide/home-volume.md says, and add a new machine with bb box machines add ${box.kind} --home ${homeBoxId}. If not, add one with bb box machines add ${box.kind}.`,
        fact,
        true,
      );
    }
    if (found?.homeVolume && (found.homeVolume !== homeName || !ownHome)) {
      const why = found.homeVolume === homeName ? "which is not labelled as its home" : `and a new container mounts ${homeName}`;
      throw new RebuildRefusal(
        "volume_not_remounted",
        `Box ${box.name} keeps its home in the volume ${found.homeVolume}, ${why}. ${PRODUCT} left the box as it was, on its current image. Copy the home into a volume named ${homeName}, labelled as docs/guide/home-volume.md says, then rebuild.`,
        `Box ${box.name} keeps its home in the volume ${found.homeVolume}, ${why}.`,
      );
    }
    if (found && !found.homeVolume && !ownHome) {
      const why = homeLabels ? `the volume ${homeName} is not labelled as its home` : "it has no home volume";
      throw new RebuildRefusal(
        "home_in_container",
        `Box ${box.name} keeps its home in its container, and a rebuild removes the container, and ${why}. Move its home into a volume first (docs/guide/home-volume.md), then rebuild.`,
        `Box ${box.name} keeps its home in its container, which a rebuild removes, and ${why}.`,
      );
    }
    if (found && !found.homeVolume && found.status !== "exited" && found.status !== "created") {
      throw new RebuildRefusal(
        "home_in_container",
        `Box ${box.name} keeps its home in its container and is running, so the volume ${homeName} cannot hold all of it. Stop the box, copy its home into the volume again (docs/guide/home-volume.md), then rebuild.`,
        `Box ${box.name} keeps its home in its container and is running, so the volume ${homeName} cannot hold all of it.`,
      );
    }
    const built = await this.#cli.run(["image", "inspect", "--format", "{{.Id}}", image], { timeoutMs: 30_000, signal: stops });
    if (built.exitCode !== 0) {
      if (!/No such image|not found|No such object/i.test(built.stderr)) throw this.#cli.error("docker image inspect", built);
      throw new RebuildRefusal(
        "no_image",
        `${this.#host} has no image ${image}, and ${PRODUCT} never pulls one. Build it on that host first.`,
        `${this.#host} has no image ${image}, and ${PRODUCT} never pulls one.`,
      );
    }
    if (!this.#info) await this.#state(stops);
    const gpuBusId = box.kind === "linux-desktop" && (await this.#imageLabels(image, stops))?.[LABELS.gpuBusId] === "1";
    const privileged = this.#privileged(box.kind, gpuBusId);
    if (found?.dockerDataVolume && !privileged) {
      if (this.#privileged(box.kind, true)) {
        const why = `the image ${image} cannot give a GPU desktop Docker, so a new container would not mount it`;
        throw new RebuildRefusal(
          "volume_not_remounted",
          `Box ${box.name} keeps its Docker data in the volume ${found.dockerDataVolume}, and ${why}. ${PRODUCT} left the box as it was, on its current image. Build the image again with setup/docker/build.sh, then rebuild.`,
          `Box ${box.name} keeps its Docker data in the volume ${found.dockerDataVolume}, and ${why}.`,
        );
      }
      throw new RebuildRefusal(
        "volume_not_remounted",
        `Box ${box.name} keeps its Docker data in the volume ${found.dockerDataVolume}, and Docker in boxes is off now, so a new container would not mount it. ${PRODUCT} left the box as it was, on its current image. Turn on Docker in boxes to rebuild it.`,
        `Box ${box.name} keeps its Docker data in the volume ${found.dockerDataVolume}, and Docker in boxes is off now, so a new container would not mount it.`,
      );
    }
    const expectedDockerVolume = vols.dockerVolume ?? boxVolumeName(name);
    if (found?.dockerDataVolume && found.dockerDataVolume !== expectedDockerVolume) {
      throw new RebuildRefusal(
        "volume_not_remounted",
        `Box ${box.name} keeps its Docker data in the volume ${found.dockerDataVolume}, which a new container would not mount. ${PRODUCT} left the box as it was, on its current image. Make a new box to move to a new image.`,
        `Box ${box.name} keeps its Docker data in the volume ${found.dockerDataVolume}, which a new container would not mount.`,
      );
    }
    if (found?.dockerDataVolume && vols.dockerVolumeOf && vols.dockerVolumeOf !== name) {
      const dockerLabels = await this.#dockerVolumeLabels(found.dockerDataVolume, stops);
      if (!dockerLabels || dockerLabels[VOLUME_OF] !== vols.dockerVolumeOf || dockerLabels[LABELS.install] !== this.#context.installId) {
        throw new RebuildRefusal(
          "volume_not_remounted",
          `Box ${box.name} keeps its Docker data in the volume ${found.dockerDataVolume}, which does not carry this install's labels for ${vols.dockerVolumeOf}. ${PRODUCT} left the box as it was, on its current image.`,
          `Box ${box.name} keeps its Docker data in the volume ${found.dockerDataVolume}, which does not carry this install's labels.`,
        );
      }
    }
    await this.#network(stops);
    return {
      image,
      current,
      found,
      homeVolume: found?.homeVolume || homeLabels || this.#config.homeVolume ? homeName : null,
      homeBoxId: vols.homeBoxId,
      keptHomeRef: vols.keptHomeRef,
      dockerVolume: vols.dockerVolume,
      dockerVolumeOf: vols.dockerVolumeOf,
      imageId: built.stdout.trim(),
      privileged,
    };
  }

  async #checkHomeCopied(box: BoxIdentity, container: ContainerInfo, volume: string, image: string, stops: AbortSignal): Promise<void> {
    const { from, to } = await this.#cli.pipe(
      ["container", "cp", `${container.id}:${HOME_FOLDER}/.`, "-"],
      ["run", "--rm", "--interactive", "--pull", "never", "--network", "none", "--user", "0", "--entrypoint", "sh", "--volume", `${volume}:/to:ro`, image, "-c", HOME_COMPARISON],
      { timeoutMs: HOME_COMPARE_MS, signal: stops },
    );
    const differs = to.exitCode === 1;
    if (!differs && from.exitCode !== 0) throw this.#cli.error("docker container cp", from);
    if (!differs && to.exitCode !== 0) throw this.#cli.error("comparing the home with its volume", to);
    if (!differs) return;
    const first = `${to.stdout}\n${to.stderr}`.split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 3).join("; ");
    const fact = `Box ${box.name} keeps its home in its container, and the volume ${volume} does not hold all of it as it is now: ${first}.`;
    throw new RebuildRefusal("home_in_container", `${fact} Copy the home into the volume again with the box stopped (docs/guide/home-volume.md), then rebuild.`, fact);
  }

  async #stageRebuild(guest: Guest, box: BoxIdentity, attempt: string, stops: AbortSignal): Promise<Rebuilt> {
    const name = guest.ref;
    const parked = parkedName(name);
    const { image, current, found, homeVolume, homeBoxId, keptHomeRef, dockerVolume, dockerVolumeOf, imageId, privileged } = await this.#planRebuild(guest, box, stops);
    if (found && !found.homeVolume && homeVolume) await this.#checkHomeCopied(box, found, homeVolume, image, stops);
    const made = madeOf(guest);
    const home = homeVolume !== null;
    const externalDocker = dockerVolume && dockerVolumeOf && dockerVolumeOf !== name;
    try {
      const cpus = await this.#reserveRestored(box, name, made, stops);
      const lxcfs = await this.#lxcfsOnHost(stops);
      stops.throwIfAborted();
      const rebuild = { attempt, original: found?.id ?? null };
      try {
        if (current) await this.#cli.ok(["container", "rename", current.id, parked], { timeoutMs: 60_000 });
        stops.throwIfAborted();
        if (found) await this.#requireInactive(box, found.id, stops);
        const placed = await this.#create(box, image, made, cpus, lxcfs, UNSTOPPABLE, {
          name,
          home,
          ...(homeVolume && keptHomeRef ? { homeVolume, homeBoxId: homeBoxId ?? keptHomeRef, homeVolumeNoCopy: true } : {}),
          ...(privileged && externalDocker
            ? found?.dockerDataVolume === dockerVolume
              ? { dockerVolume, dockerVolumeOf }
              : { createDockerVolume: dockerVolume, dockerVolumeOf }
            : {}),
          privileged,
          rebuild,
        });
        const container = await this.#owned(name, box.boxId, stops);
        if (container?.labels[REBUILD_ATTEMPT_LABEL] !== attempt) throw new Error(`The replacement container for box ${box.name} is missing on ${this.#host}.`);
        if (container.imageId !== imageId) throw new Error(`The image ${image} changed on ${this.#host} while ${PRODUCT} made box ${box.name}'s new container.`);
        const dockerData = privileged ? (externalDocker ? dockerVolume : boxVolumeName(name)) : null;
        if (container.dockerDataVolume !== dockerData || container.homeVolume !== homeVolume) {
          throw new Error(`The new container for box ${box.name} on ${this.#host} does not mount the volumes the box keeps.`);
        }
        stops.throwIfAborted();
        const ownedHome = await this.#ownedHomeVolume(container, box.boxId, stops);
        this.#rebuilding.set(name, container.id);
        return {
          guest: {
            ref: name, host: this.#host, address: null, size: sizeOf(container), homeVolume: ownedHome,
            data: { ...dataOf(container, placed.card, placed.part, ownedHome), rebuildFrom: found?.id ?? "", rebuildTo: container.id },
          },
          from: found?.imageId ?? null,
          to: container.imageId,
          home: ownedHome !== null,
        };
      } catch (error) {
        try {
          await this.#recoverAttempt(guest, box.boxId, attempt, UNSTOPPABLE);
        } catch (cause) {
          this.#context.logError(`undoing the container changes after box ${box.name}'s rebuild failed`, cause);
        }
        throw error;
      }
    } finally {
      this.#unreserve(name);
      this.#selkies.forget(name);
      this.#cursor.forget(name);
    }
  }

  async #requireInactive(box: BoxIdentity, containerId: string, signal: AbortSignal): Promise<void> {
    const [original] = await this.#cli.inspect([containerId], signal);
    if (!original || original.status === "exited" || original.status === "created") return;
    const fact = `Box ${box.name}'s container is ${original.status}, though ${PRODUCT} had the box stopped, and a new container would share its volumes.`;
    throw new RebuildRefusal("not_ready", `${fact} Stop its container on the Docker host, then rebuild.`, fact);
  }

  async recoverRebuild(guest: Guest, box: RebuildRequest, signal?: AbortSignal): Promise<RecoveredRebuild | null> {
    const name = guest.ref;
    if (this.#rebuilding.has(name)) throw new Error(`Box ${box.name} already has a container change in progress.`);
    this.#rebuilding.set(name, null);
    try {
      return await this.#recoverAttempt(guest, box.boxId, box.attempt, signal ?? UNSTOPPABLE);
    } finally {
      this.#rebuilding.delete(name);
    }
  }

  async #recoverAttempt(guest: Guest, boxId: string, attempt: string | undefined, signal: AbortSignal): Promise<RecoveredRebuild | null> {
    const name = guest.ref;
    const current = await this.#owned(name, boxId, signal, true);
    const previousId = guest.data?.containerId;
    if (current && (!attempt || current.labels[REBUILD_ATTEMPT_LABEL] !== attempt)) {
      if (current.id === previousId || (!previousId && !current.labels[REBUILD_ATTEMPT_LABEL])) {
        return { guest: await this.#withContainer(guest, current, signal), is: "original" };
      }
      throw new Error(`The container ${name} on ${this.#host} does not match this rebuild or its original container.`);
    }
    const originalId = current ? current.labels[REBUILD_FROM_LABEL] : previousId;
    const old = await this.#owned(parkedName(name), boxId, signal, true);
    signal.throwIfAborted();
    if (current) {
      if (originalId && old?.id !== originalId) return { guest: await this.#withContainer(guest, current, signal), is: "replacement" };
      await this.#dropRebuildContainer(current.id);
      if (!originalId) return null;
    }
    if (!old || (originalId && old.id !== originalId)) return null;
    return { guest: await this.#withContainer(guest, await this.#returnParked(old, name), signal), is: "original" };
  }

  async endRebuild(guest: Guest, box: BoxIdentity, outcome: RebuildOutcome, signal?: AbortSignal): Promise<Guest> {
    const name = guest.ref;
    const { rebuildFrom, rebuildTo, ...data } = guest.data ?? {};
    if (typeof rebuildFrom !== "string" || typeof rebuildTo !== "string" || this.#boxOf(guest) !== box.boxId) {
      throw new Error(`Box ${box.name} has no replacement container recorded for this rebuild.`);
    }
    const active = this.#rebuilding.get(name);
    if (active !== undefined && active !== rebuildTo) throw new Error(`Box ${box.name} has another container change in progress.`);
    if (outcome === "keep") signal?.throwIfAborted();
    this.#rebuilding.set(name, null);
    try {
      const current = await this.#owned(name, box.boxId, outcome === "keep" ? signal : undefined, true);
      if (outcome === "keep") {
        if (current?.id !== rebuildTo) throw this.#gone(guest);
        const old = await this.#owned(parkedName(name), box.boxId, signal, true);
        signal?.throwIfAborted();
        if (old) {
          if (old.id !== rebuildFrom) throw new Error(`The parked container for box ${box.name} changed during its rebuild.`);
          await this.#dropRebuildContainer(old.id);
        }
        const ownedHome = await this.#ownedHomeVolume(current, box.boxId, signal);
        return { ...guest, address: this.#address(current), homeVolume: ownedHome, data };
      }
      if (current && current.id !== rebuildTo && current.id !== rebuildFrom) {
        throw new Error(`The container ${name} on ${this.#host} does not match this rebuild or its original container.`);
      }
      if (current?.id === rebuildFrom) return await this.#withContainer(guest, current, signal);
      if (!rebuildFrom) {
        if (current) await this.#dropRebuildContainer(current.id);
        return { ...guest, data };
      }
      const old = await this.#owned(parkedName(name), box.boxId, undefined, true);
      if (old?.id !== rebuildFrom) throw new BackendError("gone", `Box ${box.name}'s original container is gone from ${this.#host}.`);
      if (current) await this.#dropRebuildContainer(current.id);
      return await this.#withContainer(guest, await this.#returnParked(old, name));
    } catch (error) {
      if (outcome === "keep") this.#rebuilding.set(name, rebuildTo);
      throw error;
    } finally {
      if (this.#rebuilding.get(name) === null) this.#rebuilding.delete(name);
      this.#selkies.forget(name);
      this.#cursor.forget(name);
    }
  }

  async #dropRebuildContainer(id: string, signal?: AbortSignal): Promise<void> {
    const result = await this.#cli.run(["container", "rm", "--force", id], { timeoutMs: 120_000, signal });
    if (result.exitCode !== 0 && !NO_SUCH.test(result.stderr)) throw this.#cli.error("docker container rm", result);
  }

  async #withContainer(guest: Guest, container: ContainerInfo, signal?: AbortSignal): Promise<Guest> {
    const { card, part } = madeOf(guest);
    const ownedHome = await this.#ownedHomeVolume(container, this.#boxOf(guest), signal);
    return { ...guest, size: sizeOf(container), homeVolume: ownedHome, data: dataOf(container, card, part, ownedHome) };
  }

  async #returnParked(old: ContainerInfo, name: string, signal?: AbortSignal): Promise<ContainerInfo> {
    signal?.throwIfAborted();
    await this.#cli.ok(["container", "rename", old.id, name], { timeoutMs: 60_000 });
    this.#selkies.forget(name);
    this.#cursor.forget(name);
    return { ...old, name };
  }

  async #recoverParked(guest: Guest, boxId: string, signal?: AbortSignal): Promise<ContainerInfo | null> {
    const name = guest.ref;
    if (this.#rebuilding.has(name)) return null;
    const old = await this.#owned(parkedName(name), boxId, signal, true);
    if (!old || this.#rebuilding.has(name) || (guest.data?.containerId && old.id !== guest.data.containerId)) return null;
    this.#rebuilding.set(name, null);
    try {
      return (await this.#owned(name, boxId, signal, true)) ?? await this.#returnParked(old, name, signal);
    } finally {
      this.#rebuilding.delete(name);
    }
  }

  async #placementOfCurrent(box: BoxIdentity, making: string, signal?: AbortSignal): Promise<MadeGpu> {
    const current = await this.#currentContainers(box.boxId, making, signal);
    const placements = await Promise.all(current.map((container) => this.#placementOn(container)));
    const [made = NO_GPU, ...others] = placements;
    if (others.some((other) => other.gpu !== made.gpu || other.card !== made.card)) {
      throw new Error(`Box ${box.name} has ${current.length} containers on ${this.#host} with different GPUs (${current.map((each) => each.name).join(", ")}), so ${PRODUCT} cannot tell which GPU to restore it with. It left the box as it was. Remove the one its box status does not name, with docker rm, then try again.`);
    }
    if (!made.gpu && box.size.gpu !== "none") {
      const where = current.length ? `its container ${current[0]!.name} has no GPU` : `${PRODUCT} cannot find its container on ${this.#host}`;
      throw new Error(`Box ${box.name} has ${gpuPartWords(box.size.gpu)}, but ${where}, so ${PRODUCT} did not restore it without one. It left the box as it was. To have a GPU again, release the box and make a new one.`);
    }
    return made;
  }

  async #currentContainers(boxId: string, making: string, signal?: AbortSignal): Promise<ContainerInfo[]> {
    const listed = await this.#cli.list({ [LABELS.backend]: "docker", [LABELS.install]: this.#context.installId, [LABELS.box]: boxId }, signal);
    return listed.filter((container) => container.name !== making && !container.labels[LABELS.imageBox]);
  }

  async #placementOn(container: ContainerInfo): Promise<MadeGpu> {
    const gpu = container.labels[LABELS.gpu] || null;
    if (!gpu) return NO_GPU;
    const card = container.labels[LABELS.gpuCard] || deviceCard(gpu);
    return { gpu, card, part: card ? (await this.#partOf(container)).part : "none" };
  }

  #reserveRestored(box: BoxIdentity, name: string, made: MadeGpu, signal?: AbortSignal): Promise<CpuList | null> {
    return this.#underPlacement(async () => {
      const cpus = await this.#allot(await this.#state(signal), name, box.size.cores, signal);
      signal?.throwIfAborted();
      this.#reserve(name, this.#placingOf(box, made.gpu, made.card, made.part, cpus, name));
      return cpus;
    }, signal);
  }

  async forkSnapshot(ref: SnapshotRef, box: BoxIdentity, previous: Guest | null, hooks: AcquireHooks, signal: AbortSignal): Promise<Guest> {
    const snapshot = await this.#snapshots.restorable(ref, signal);
    if (!snapshot.holdsForks) throw new BackendError("unsupported", FORK_HOLD_MISSING);
    if (previous) await this.#remove(previous.ref, box.boxId, signal);

    const name = restoredName(containerName(box.boxId), randomBytes(4).toString("hex"));
    const placed = await this.#place(box, signal, name);
    const made = madeOnCard(placed.card, placed.part);
    try {
      await hooks.claim({ ref: name, host: placed.host, address: null, size: null, data: { box: box.boxId } });
      await this.#network(signal);
      await this.#createFromSnapshot(box, name, snapshot, made, placed.cpus, "holds-them-for-the-fork-check", signal);
    } finally {
      this.#unreserve(box.boxId);
    }

    const [container] = await this.#cli.inspect([name], signal);
    if (!container) throw new Error(`The container ${name} went from ${placed.host} as ${PRODUCT} made it.`);
    const ownedHome = await this.#ownedHomeVolume(container, box.boxId, signal);
    const guest: Guest = { ref: name, host: placed.host, address: null, size: sizeOf(container), homeVolume: ownedHome, data: dataOf(container, made.card, made.part, ownedHome) };
    await hooks.claim(guest);
    return guest;
  }

  async leasedAddressNow(guest: Guest, signal?: AbortSignal): Promise<LeasedAddressNow> {
    const found = await this.#containerOfBoxNow(guest.ref, this.#boxOf(guest), signal);
    if (!found) return { power: "gone", leased: null };
    const address = found.addresses[this.#config.network] ?? null;
    if (found.status === "running" || found.status === "restarting") return { power: "running", leased: address };
    if (found.status === "paused") return { power: "suspended", leased: address };
    return { power: "stopped", leased: null };
  }

  async boxHasNoGuest(boxId: string, lastKnown: Guest, signal?: AbortSignal): Promise<boolean> {
    return (await this.#containerOfBoxNow(lastKnown.ref, boxId, signal)) === null;
  }

  async #containerOfBoxNow(ref: string, boxId: string | null, signal?: AbortSignal): Promise<ContainerInfo | null> {
    const byRef = await this.#owned(ref, boxId, signal);
    if (byRef || boxId === null) return byRef;
    const byLabel = await this.#currentContainers(boxId, "", signal);
    return byLabel.find((container) => ACTIVE.has(container.status)) ?? byLabel[0] ?? null;
  }

  async addressesGivenByProvider(guest: Guest, signal?: AbortSignal): Promise<readonly string[]> {
    const found = await this.#owned(guest.ref, this.#boxOf(guest), signal);
    if (!found) throw this.#gone(guest);
    return found.status === "running" ? Object.values(found.addresses) : [];
  }

  async startForForkCheck(guest: Guest, signal: AbortSignal): Promise<Started> {
    const found = await this.#owned(guest.ref, this.#boxOf(guest), signal);
    if (!found) throw this.#gone(guest);
    await this.#cli.ok(["container", "start", found.id], { timeoutMs: 120_000, signal });
    await this.#ready(found.id, this.#options.readyTimeoutMs ?? READY_TIMEOUT_MS, signal, HELD_FILE);
    const profile = found.labels[LABELS.sandboxAppArmor];
    if (profile) await this.#checkBoxSandbox(found.id, profile, signal);
    return this.#addressAfterStart(found.id, signal);
  }

  async armFork(guest: Guest, arming: ForkArming, signal?: AbortSignal): Promise<void> {
    if (arming !== "boot") return;
    const box = this.#boxOf(guest);
    const found = box ? await this.#owned(guest.ref, box, signal) : null;
    if (!box || !found) throw this.#gone(guest);
    await this.#restartPolicy(found.name, "unless-stopped", signal);
    await this.#releaseFork(found.name, box, signal);
    await this.#ready(found.id, this.#options.readyTimeoutMs ?? READY_TIMEOUT_MS, signal);
  }

  async #releaseFork(container: string, box: string, signal?: AbortSignal): Promise<void> {
    await this.#cli.ok(["exec", "--user", "root", container, "/bin/sh", "-c", RELEASE_FORK, "sh", box], { timeoutMs: 60_000, signal });
  }

  async disarmFork(guest: Guest, signal?: AbortSignal): Promise<void> {
    const found = await this.#owned(guest.ref, this.#boxOf(guest), signal);
    if (!found) return;
    await this.#restartPolicy(found.name, "no", signal);
    if (ACTIVE.has(found.status)) await this.#cli.ok(["container", "kill", found.name], { timeoutMs: 60_000, signal });
  }

  async guestIdentity(guest: Guest): Promise<GuestIdentity> {
    return { macs: {}, smbios: null, value: this.#boxOf(guest) };
  }

  async #restartPolicy(container: string, policy: "unless-stopped" | "no", signal?: AbortSignal): Promise<void> {
    await this.#cli.ok(["container", "update", "--restart", policy, container], { timeoutMs: 60_000, signal });
  }

  async #createFromSnapshot(box: BoxIdentity, name: string, snapshot: RestorableSnapshot, made: MadeGpu, cpus: CpuList | null, firstStart: FirstStart, signal: AbortSignal): Promise<void> {
    if (box.kind === "linux-desktop" && made.gpu) await this.#readGpuBusId(signal);
    const privileged = this.#privileged(box.kind);
    const dockerVolume = privileged ? boxVolumeName(name) : null;
    if (dockerVolume) {
      await this.#ensureDockerVolume(name, dockerVolume, signal);
      await this.#copies.copy(snapshot, dockerVolume, name, signal);
    }

    const created = await this.#cli.run(
      createArgs({
        box,
        installId: this.#context.installId,
        name,
        image: snapshot.image,
        dockerVolume,
        homeVolume: null,
        placement: { gpu: made.gpu, card: made.card, part: made.part, cpus },
        lxcfs: await this.#lxcfsOnHost(signal),
        privileged,
        codexSandbox: this.#config.codexSandbox,
        network: this.#config.network,
        firstStart,
        fromSnapshot: snapshot.id,
      }),
      { timeoutMs: 120_000, signal },
    );
    if (created.exitCode !== 0) {
      await throwIfSeccompBom(this.#cli, this.#config.codexSandbox, signal);
      throw this.#cli.error("docker container create", created);
    }
  }

  releaseStorage(guest: Guest, hooks: ReleaseHooks, signal?: AbortSignal): Promise<void> {
    return this.release(guest, hooks, signal);
  }

  async release(guest: Guest, hooks: ReleaseHooks, signal?: AbortSignal): Promise<void> {
    const started = performance.now();
    this.#selkies.forget(guest.ref);
    this.#cursor.forget(guest.ref);
    const name = guest.ref;
    if (this.#rebuilding.get(name) === null) throw new Error(`The container ${name} is changing and cannot be released yet.`);
    this.#rebuilding.set(name, null);
    const handedOver = hooks.handedOver === true;
    const failedKeptHome = hooks.failedKeptHome === true || handedOver || guest.data?.homeClaim === "true" || isHomeClaimName(name);
    const home = failedKeptHome ? "keep" : (hooks.home ?? "delete");
    let removed: string | null;
    try {
      removed = await this.#remove(name, this.#boxOf(guest), signal, home, {
        removeDockerData: !failedKeptHome,
        canDeleteHome: hooks.canDeleteHome,
        guestData: guest.data,
        guestHomeVolume: guest.homeVolume,
      });
    } finally {
      this.#rebuilding.delete(name);
    }
    await this.#context.storage.delete(relabelKey(guest.ref));
    if (removed) {
      await this.#storageOfEveryBackend.delete(GPU_PART_KEY(removed));
      const relabel = await this.#relabelKey(removed, signal);
      if (relabel) await this.#storageOfEveryBackend.delete(relabel.key);
    }
    await this.#underPlacement(() => this.#moveSharingBoxes(signal), signal).catch((error) => this.#context.logError("moving boxes onto CPUs a release freed", error));
    hooks.timing("delete", Math.round(performance.now() - started));
  }

  /**
   * A box's new owner and name, as when a spare becomes yours or a thread's
   * (036). A container's labels cannot change, so they are kept in this
   * backend's storage and given over the labels by held(). The hostname
   * inside stays: changing it needs a privilege boxes do not have.
   */
  async relabel(guest: Guest, box: BoxIdentity, _from?: string, signal?: AbortSignal): Promise<void> {
    const found = await this.#owned(guest.ref, this.#boxOf(guest), signal);
    if (!found) return;
    const writtenUnder = await this.#writtenUnder(signal);
    const relabel = await this.#relabelKey(found.id, signal);
    if (relabel) await this.#storageOfEveryBackend.set(relabel.key, { threadId: box.threadId, name: box.name, ...(box.usersMachine ? { usersMachine: true } : {}), writtenUnder });
    await this.#context.storage.delete(relabelKey(guest.ref)).catch(() => undefined);
    await this.#context.storage.delete(relabelKey(found.name)).catch(() => undefined);
  }

  async power(guest: Guest, signal?: AbortSignal): Promise<PowerState | null> {
    const name = guest.ref;
    if (this.#rebuilding.has(name)) return "unknown";
    try {
      const boxId = this.#boxOf(guest);
      const current = await this.#owned(name, boxId, signal);
      const found = current ?? (boxId ? await this.#recoverParked(guest, boxId, signal) : null);
      if (this.#rebuilding.has(name)) return "unknown";
      if (found?.labels[REBUILD_ATTEMPT_LABEL] && !(await this.#isGuestsContainer(guest, found, boxId, signal))) return "unknown";
      return found ? powerOf(found.status) : null;
    } catch (error) {
      if (signal?.aborted) throw error;
      return "unknown";
    }
  }

  async start(guest: Guest, signal?: AbortSignal): Promise<Started | void> {
    const boxId = this.#boxOf(guest);
    const current = await this.#owned(guest.ref, boxId, signal);
    const found = current ?? (boxId ? await this.#recoverParked(guest, boxId, signal) : null);
    if (!found) throw this.#gone(guest);
    this.#needRebuildGuest(guest, found.id);
    if (!(await this.#isGuestsContainer(guest, found, boxId, signal))) throw this.#gone(guest);
    await this.#cli.ok(["container", "start", found.id], { timeoutMs: 120_000, signal });
    await this.#ready(found.id, this.#options.readyTimeoutMs ?? READY_TIMEOUT_MS, signal);
    const profile = found.labels[LABELS.sandboxAppArmor];
    if (profile) {
      try {
        await this.#checkBoxSandbox(found.id, profile, signal);
      } catch (error) {
        if (!ACTIVE.has(found.status)) {
          await this.#cli.ok(["container", "stop", "--time", "10", found.id], { timeoutMs: 60_000 })
            .catch((cause) => this.#context.logError("stopping a box after its sandbox check failed", cause));
        }
        throw error;
      }
    }
    const address = await this.#addressAfterStart(found.id, signal);
    const held = typeof guest.data?.card === "string" ? guestCard(guest) : null;
    if (!held) return address;
    if (found.labels[REBUILD_ATTEMPT_LABEL]) await this.#writeEnvironment(found.id, held.card, signal);
    const stored = await this.#partOf(found);
    const check = await this.#checkCard(found.id, held.card, signal);
    const known = await this.#knownCard(held.card, signal);
    const kept = withoutGpuFacts(guest.facts);
    const reach = (guest.facts ?? []).filter((fact) => fact.label === CARDS_FACT);
    return {
      ...address,
      facts: [{ label: GPU_FACT, value: factWords(stored.part, known, check) }, { label: GPU_CHECK_FACT, value: seeItWords({ uuid: held.card, uuidKnown: true, index: null }) }, ...reach, ...kept],
      claim: claimOf(held.card, stored.part, stored.generation),
    };
  }

  async #addressAfterStart(containerId: string, signal?: AbortSignal): Promise<Pick<Started, "address">> {
    this.#info ??= await this.#cli.info(signal).catch(() => null);
    const [container] = await this.#cli.inspect([containerId], signal).catch(() => []);
    const address = container ? this.#address(container) : null;
    return address ? { address } : {};
  }

  async stop(guest: Guest, signal?: AbortSignal): Promise<void> {
    const found = await this.#owned(guest.ref, this.#boxOf(guest), signal);
    if (!found) throw this.#gone(guest);
    await this.#cli.ok(["container", "stop", "--time", "10", found.id], { timeoutMs: 60_000, signal });
  }

  /**
   * `docker update` changes a container's CPUs and memory while it runs,
   * within seconds, as its cgroup's limits; a box has no disk of its own
   * (028). `/dev/shm` keeps the size it had at create (061).
   */
  resizing(kind: string): Resizing | null {
    if (!this.kinds().some((offer) => offer.id === kind)) return null;
    return { cores: "live", memory: "live", disk: "no", shrinks: true, ...(this.#gpuParts(kind) ? { gpu: { add: "no", share: "live", move: "no" } } : {}) };
  }

  async planResize(guest: Guest, kind: string, to: ResizeTarget, pending: readonly Pending[], signal?: AbortSignal): Promise<ResizePlan> {
    this.#kind(kind);
    const found = await this.#owned(guest.ref, this.#boxOf(guest), signal);
    if (!found) throw this.#gone(guest);
    const from = sizeOf(found) ?? guest.size;
    if (!from) throw new Error(`Container ${found.name} has no CPU or memory limit, so ${PRODUCT} cannot resize it.`);
    const parts: ResizePlan["parts"][number][] = [];
    if (to.cores !== from.cores) parts.push({ part: "cores", from: from.cores, to: to.cores, way: "live" });
    if (to.memoryMiB !== from.memoryMiB) parts.push({ part: "memory", from: from.memoryMiB, to: to.memoryMiB, way: "live" });
    if (to.diskGiB !== null) parts.push({ part: "disk", from: null, to: to.diskGiB, way: "no" });
    const gpu = to.gpu === undefined ? null : await this.#planGpu(await this.#state(signal), found, kind, to.gpu, signal);
    return { parts, room: await this.#resizeRoom(from, to, pending, signal), downSeconds: null, ...(gpu ? { gpu } : {}) };
  }

  async #planGpu(state: HostState, found: ContainerInfo, kind: string, to: GpuPart, signal?: AbortSignal): Promise<GpuResize | null> {
    const cards = await this.#cardsOn(state.info, signal, READING_FRESH_MS);
    const card = found.labels[LABELS.gpu] ? cardOfLabels(found.labels, cards.cards, LABELS.gpuCard, LABELS.gpu) : null;
    const stored = card ? await this.#partOf(found) : null;
    const from: GpuPart = stored?.part ?? "none";
    if (from === to) return null;
    const host = state.info.name || this.#host;
    const relabelled = await this.#relabelled(found);
    const name = relabelled?.name ?? (found.labels[LABELS.name] || found.name);
    const known = card ? (cards.cards.find((each) => each.uuid === card) ?? null) : null;
    const placement = known ? placementOf(known) : null;
    const named = card ? cardName(known ?? { index: null, uuid: card }) : null;
    const change = (way: GpuResize["way"], words: string, refusal: GpuRefusal | null, others: GpuResize["others"] = []): GpuResize => ({
      from,
      to,
      way,
      card: placement,
      fromCard: placement,
      toCard: to === "none" ? null : placement,
      stopped: found.status !== "running",
      installs: null,
      others,
      words,
      refusal,
    });
    if (from === "none" || to === "none") {
      const fixed = from === "none" ? `gain a card` : `lose ${named}`;
      const words = `GPU: ${from} → ${to} · Cannot change on Docker. A container's devices are fixed when it is made, so ${name} cannot ${fixed}. Make a new box with the GPU it needs.`;
      const refusal: GpuRefusal = {
        person: `${capitalise(name)} cannot ${fixed} on Docker: a container's devices are fixed when it is made. Make a new box with the GPU it needs.`,
        agent: `Not resized: ${name} cannot ${fixed} on Docker: a container's devices are fixed when it is made. ${PRODUCT} changed nothing.`,
      };
      return change("no", words, refusal);
    }
    if (to === "whole" && !this.#wholeOn()) return change("no", wholeCardsOffForResize(this).person, wholeCardsOffForResize(this));
    const shared = this.#sharedDaemonRefusal(to);
    if (shared) {
      const refusal = { person: shared.person, agent: shared.agent.replace(/^Not made: /, "Not resized: ") };
      return change("live", refusal.person, refusal);
    }
    if (to === "whole" && known && !known.uuidKnown) {
      const refusal: GpuRefusal = {
        person: `No card is free for ${name} alone: ${PRODUCT} could not read ${named}, so it cannot tell what uses it. Keep the GPU shared, or run bb box doctor.`,
        agent: `Not resized: no card is free for ${name} alone: ${PRODUCT} could not read ${named}. The box keeps its shared GPU. ${PRODUCT} changed nothing.`,
      };
      return change("live", refusal.person, refusal);
    }
    const reach = reachWords(host, this.#privileged(kind), cards.oneDeviceForEveryCard);
    const tail = reach ? ` ${reach}` : "";
    if (to === "shared") {
      const words = `GPU: whole ${named} → shared · Live. ${capitalise(named!)} opens to other boxes, up to ${this.#config.boxesPerCard}. They share its memory and its time. Nothing in ${name} stops.${tail}`;
      return change("live", words, null);
    }
    const holders = (await this.#holders(state, cards)).filter((holder) => holder.card === card && holder.container !== found.name);
    const others = holders.map((holder) => ({ box: null, name: holder.name, stopped: holder.state === "stopped" }));
    if (holders.length) {
      const titles = await this.#titles([...new Set(holders.flatMap((holder) => (holder.threadId ? [holder.threadId] : [])))]);
      const list = (audience: "person" | "agent") => holders.map((holder) => `${holderName(holder, titles, audience === "person" ? { to: "person" } : { to: "agent", threadId: null })}${holder.state === "stopped" ? " (stopped)" : holder.state === "making" ? " (being made)" : ""}`);
      const on = (audience: "person" | "agent") => `${capitalise(named!)} has ${listOf(list(audience))} on it, and on Docker a box cannot move to another card`;
      const refusal: GpuRefusal = {
        person: `No card is free for ${name} alone. ${on("person")}. Release ${holders.length === 1 ? "it" : "one of them"}, or keep the GPU shared.`,
        agent: `Not resized: no card is free for ${name} alone. ${on("agent")}. The box keeps its shared GPU. ${PRODUCT} changed nothing.`,
      };
      return change("live", refusal.person, refusal, others);
    }
    const words = `GPU: shared → whole ${named} · Live. ${capitalise(named!)} becomes ${name}'s alone: no other box is placed on it while ${name} holds it. Nothing in ${name} stops.${tail}`;
    return change("live", words, null);
  }

  /** Changes a container's CPUs and memory, swap with it, as `docker update` does at once, running or stopped (061). */
  async resize(guest: Guest, kind: string, to: ResizeTarget, _options: { readonly restart: boolean }, signal?: AbortSignal): Promise<Guest> {
    if (to.diskGiB !== null) throw new BackendError("unsupported", "A Docker box shares its host's disk, so it has no disk of its own to grow.");
    return this.#underPlacement(async () => {
      const found = await this.#owned(guest.ref, this.#boxOf(guest), signal);
      if (!found) throw this.#gone(guest);
      const from = sizeOf(found);
      const state = await this.#state(signal);
      const gpu = to.gpu === undefined ? null : await this.#planGpu(state, found, kind, to.gpu, signal);
      if (gpu?.refusal) throw new BackendError(gpu.way === "no" ? "unsupported" : "no_capacity", gpu.refusal.person, gpu.refusal.agent);
      if (gpu && gpu.way !== "live") throw new BackendError("unsupported", gpu.words);
      const pinTo = async (again: boolean) => {
        const host = await this.#cpusToPinTo(state.info, to.cores, signal, again);
        return host ? resizeCpus(host, this.#cpusHeldBesides(state, found.name), found.cpus ?? [], to.cores) : null;
      };
      // Memory and swap together, as Docker refuses memory above the swap limit it has.
      const update = (cpus: CpuList | null) =>
        this.#cli.ok(
          ["container", "update", "--cpus", String(to.cores), ...(cpus ? ["--cpuset-cpus", formatCpuList(cpus)] : []), "--memory", `${to.memoryMiB}m`, "--memory-swap", `${to.memoryMiB}m`, found.id],
          { timeoutMs: 60_000, signal },
        );
      const cpus = await pinTo(false);
      const repinned = cpus !== null && formatCpuList(cpus) !== formatCpuList(found.cpus ?? []);
      if (!from || from.cores !== to.cores || from.memoryMiB !== to.memoryMiB || repinned) {
        try {
          await update(cpus);
        } catch (error) {
          if (!cpus || !this.#learnRefusal(error)) throw error;
          await update(await pinTo(true));
        }
      }
      if (from && to.cores < from.cores) await this.#moveSharingBoxes(signal).catch((error) => this.#context.logError("moving boxes onto CPUs a shrink freed", error));
      const [now] = await this.#cli.inspect([found.id], signal);
      const ownedHome = now ? await this.#ownedHomeVolume(now, this.#boxOf(guest), signal) : undefined;
      const resized: Guest = { ...guest, size: (now && sizeOf(now)) ?? machineSize(to), ...(ownedHome !== undefined ? { homeVolume: ownedHome } : {}) };
      return gpu ? this.#switchShare(resized, found, gpu, signal) : resized;
    }, signal);
  }

  async #switchShare(guest: Guest, found: ContainerInfo, change: GpuResize, signal?: AbortSignal): Promise<Guest> {
    const held = guestCard(guest);
    const card = change.card?.card ?? held?.card ?? found.labels[LABELS.gpuCard] ?? null;
    if (!card || change.to === "none") return guest;
    const part = change.to;
    const generation = (await this.#partOf(found)).generation + 1;
    const claimed = cardOfUuid(card);
    await this.#storageOfEveryBackend.set(GPU_PART_KEY(found.id), { part, generation, writtenUnder: await this.#writtenUnder(signal) } satisfies PartRecord);
    const known = await this.#knownCard(card, signal);
    const facts = guest.facts?.some((fact) => fact.label === GPU_FACT)
      ? guest.facts.map((fact) => (fact.label === GPU_FACT ? { ...fact, value: factWords(part, known, null) } : fact))
      : [{ label: GPU_FACT, value: factWords(part, known, null) }, { label: GPU_CHECK_FACT, value: seeItWords({ uuid: card, uuidKnown: true, index: null }) }, ...(guest.facts ?? [])];
    return { ...guest, data: { ...guest.data, ...(claimed ? { card } : {}), part }, facts, ...(claimed ? { claim: claimOf(card, part, generation) } : {}) };
  }

  /** Room on the host for a container to grow from `from` to `to`: the memory it adds, kept within the reserve, and cores within the host's (061). */
  async #resizeRoom(from: MachineSize, to: MachineSize, pending: readonly Pending[], signal?: AbortSignal): Promise<Capacity> {
    const state = await this.#state(signal);
    const { info, containers } = state;
    const host = info.name || this.#host;
    const active = containers.filter((container) => ACTIVE.has(container.status));
    const memoryUsed = active.reduce((sum, container) => sum + (container.memoryMiB ?? 0), 0) + pending.reduce((sum, other) => sum + other.size.memoryMiB, 0);
    const memoryFree = info.memoryMiB - memoryUsed;
    const reserve = this.#config.reserveMemoryMiB;
    const limits: Limit[] = [{ resource: "memory", used: memoryUsed, total: info.memoryMiB, reserve, unit: "MiB" }];
    const grow = to.memoryMiB - from.memoryMiB;
    let why: string | null = null;
    let fitsMiB: number | null = null;
    if (info.cpus && to.cores > info.cpus) {
      why = `${host} has ${info.cpus} cores, fewer than the ${to.cores} asked for. Ask for at most ${info.cpus} cores.`;
    } else if (grow > 0 && memoryFree - grow < reserve) {
      fitsMiB = from.memoryMiB + memoryFree - reserve;
      why =
        grow > memoryFree
          ? `${host} has ${formatMiB(Math.max(0, memoryFree))} of memory free, less than the ${formatMiB(grow)} more the box needs. Ask for less memory or release a box.`
          : `${host} has ${formatMiB(memoryFree)} of memory free and keeps ${formatMiB(reserve)} free, so the ${formatMiB(grow)} more the box needs does not fit. ` +
            `Ask for less memory, release a box, or lower the memory kept free in ${PRODUCT}'s settings.`;
    }
    return { ok: why === null, message: why, warm: null, hosts: [{ host, ok: why === null, limits: withMemoryFit(limits, fitsMiB) }] };
  }

  async gpuRoom(kind: string): Promise<GpuRoom> {
    const offered = this.#gpuParts(kind);
    if (!offered) return { readings: [], fullUntil: null };
    let state: HostState;
    try {
      state = await this.#state();
    } catch (error) {
      return { readings: [], fullUntil: null, parts: kind === "linux" ? ["none"] : [], withheld: `${this.#host} did not answer: ${message(error)}` };
    }
    const host = state.info.name || this.#host;
    const cards = await this.#cardsOn(state.info, undefined, READING_KEPT_MS);
    if (!cards.cards.length) {
      const why = cards.unread ? `${PRODUCT} could not read its cards: ${cards.unread}` : "it lists no NVIDIA card as a CDI device";
      return { readings: [], fullUntil: null, parts: kind === "linux" ? ["none"] : [], withheld: `${host}: ${why}` };
    }
    const holders = await this.#holders(state, cards);
    const whole = offered.includes("whole");
    const ask = { needMiB: neededMiB(kind, this.#config.gpuMemoryMiB), what: boxWhat(kind), cards: cards.cards, holders, perCard: this.#config.boxesPerCard, avoided: this.#avoidedCards() } as const;
    const freeForWhole = (card: DockerCard) => whole && placeCard({ ...ask, part: "whole", only: card.uuid }).is === "placed";
    return {
      readings: [],
      fullUntil: null,
      parts: offered,
      withheld: null,
      cards: cardRooms({ cards: cards.cards, holders, freeForWhole }),
      host,
      limit: this.#config.boxesPerCard,
      at: cards.readAt,
      neededMiB: neededMiB(kind, this.#config.gpuMemoryMiB),
      wholeOff: !this.#wholeOn(),
      reach: reachWords(host, this.#privileged(kind), cards.oneDeviceForEveryCard),
    };
  }

  async cardsInUse(signal?: AbortSignal): Promise<CardsInUse> {
    if (!this.#config.gpus) return { is: "unread", host: this.#host, why: `GPU boxes are off, so ${PRODUCT} does not read the cards.`, setup: DOCKER_GPU_GUIDE };
    let state: HostState;
    try {
      state = await this.#state();
    } catch (error) {
      return { is: "unread", host: this.#host, why: `${this.#host} did not answer: ${message(error)}`, setup: null };
    }
    const host = state.info.name || this.#host;
    const cards = await this.#cardsOn(state.info, signal, READING_KEPT_MS);
    if (!cards.cards.length) {
      const why = cards.unread ? `${PRODUCT} could not read the cards on ${host}: ${cards.unread}` : `${host} lists no NVIDIA card as a CDI device.`;
      return { is: "unread", host, why, setup: DOCKER_GPU_GUIDE };
    }
    const holders = (await this.#holders(state, cards)).filter((holder) => holder.state !== "making");
    const inUse: CardInUse[] = cards.cards.map((card) => {
      const on = holders.filter((holder) => holder.card === card.uuid);
      const holdings = on.map((holder): CardHolding => {
        const held = { part: holder.part, running: holder.state === "running", counts: true };
        return holder.otherInstall ? { is: "other-install", guest: holder.name, ...held } : { is: "box", name: holder.name, ...held };
      });
      return { uuid: card.uuid, index: card.index, model: card.model, totalMiB: card.totalMiB, freeMiB: card.freeMiB, holders: holdings, counted: on.length };
    });
    return { is: "read", host, source: "docker", at: cards.readAt, limit: this.#config.boxesPerCard, counts: "every-install", cards: inUse };
  }

  async spareMatchesSettings(guest: Guest, signal?: AbortSignal): Promise<SpareSettingsCheck> {
    if (keepsHomeInVolume(guest) !== this.#config.homeVolume) return { is: "mismatch" };
    const recordedAppArmor = typeof guest.data?.sandboxAppArmor === "string" && guest.data.sandboxAppArmor ? guest.data.sandboxAppArmor : null;
    if (!this.#config.codexSandbox) return recordedAppArmor === null ? { is: "matches" } : { is: "mismatch" };
    if (recordedAppArmor !== this.#config.codexSandbox.apparmor) return { is: "mismatch" };
    let found: ContainerInfo | null;
    try {
      found = await this.#owned(guest.ref, this.#boxOf(guest), signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof AudienceError) return { is: "mismatch" };
      return { is: "unchecked" };
    }
    if (found === null) return { is: "mismatch" };
    return spareSandboxSettingsCheck(this.#cli, found, this.#config.codexSandbox, signal);
  }

  /** Whether a container comes from the build its kind's image names now: false once a refresh has moved the tag (049); null without either. */
  async fromCurrentBuild(guest: Guest, kind: string, signal?: AbortSignal): Promise<boolean | null> {
    const image = this.#config.images[kind as DockerKind];
    if (!image) return null;
    const found = await this.#owned(guest.ref, this.#boxOf(guest), signal);
    if (!found?.imageId) return null;
    const current = await this.#cli.run(["image", "inspect", "--format", "{{.Id}}", image], { timeoutMs: 30_000, signal });
    const id = current.exitCode === 0 ? current.stdout.trim() : "";
    return id ? id === found.imageId : null;
  }

  homeVolume(guest: Guest): string | null | undefined {
    return guest.homeVolume;
  }

  async homeVolumeHolders(volume: string, signal?: AbortSignal): Promise<readonly string[]> {
    return (await containersMountingVolume(this.#cli, volume, signal)).map((each) => each.name);
  }

  async homeVolumeNow(guest: Guest | null, boxId?: string, signal?: AbortSignal): Promise<string | null | undefined> {
    let vols = boxVolumesOf({
      ref: guest?.ref ?? null,
      boxId: boxId ?? null,
      data: guest?.data,
      homeVolume: guest?.homeVolume ?? null,
    });
    if ((!vols.homeVolume || !vols.homeBoxId) && guest) {
      const found = await this.#owned(guest.ref, null, signal, true).catch(() => null);
      if (found) vols = boxVolumesOf({ ref: found.name, labels: found.labels, homeVolume: found.homeVolume });
    }
    if (!vols.homeVolume || !vols.homeBoxId) return undefined;
    const labels = await this.#dockerVolumeLabels(vols.homeVolume, signal).catch(() => undefined);
    if (labels === undefined) return undefined;
    return labels && this.#isOwnHome(vols.homeBoxId, labels) ? vols.homeVolume : null;
  }

  async #labelledHomeVolumes(signal?: AbortSignal): Promise<Map<string, string> | null> {
    try {
      const listed = await this.#cli.ok([...labelledHomeVolumesArgs(this.#context.installId)], { timeoutMs: 30_000, signal });
      const found = new Map<string, string>();
      for (const line of listed.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [volumeName, boxLabel = ""] = trimmed.split("\t");
        if (volumeName) found.set(volumeName, boxLabel);
      }
      return found;
    } catch (error) {
      if (signal?.aborted) throw error;
      this.#context.logError("listing Docker home volumes", error);
      return null;
    }
  }

  /** This install's containers, from their labels. */
  async held(signal?: AbortSignal): Promise<HeldGuest[]> {
    const [info, containers] = await Promise.all([
      this.#cli.info(signal),
      this.#cli.list({ [LABELS.backend]: "docker", [LABELS.install]: this.#context.installId }, signal),
    ]);
    this.#info = info;
    this.#shareOf(info);
    const parked = new Map(containers.filter((container) => isParkedName(container.name)).map((container) => [container.name, container]));
    const kept = containers.filter((container) =>
      !container.labels[LABELS.imageBox] && !container.labels[LABELS.sandboxProbe] && !container.labels[LABELS.doctorProbe] &&
      !container.labels[LABELS.homeProbe] &&
      !isParkedName(container.name) && !this.#rebuilding.has(container.name) &&
      !(container.labels[REBUILD_FROM_LABEL] &&
        container.labels[REBUILD_FROM_LABEL] === parked.get(parkedName(container.name))?.id)
    );
    const ownedHomes = kept.some((container) => container.homeVolume) ? await this.#labelledHomeVolumes(signal) : null;
    return Promise.all(
      kept.map(async (container) => {
        const owner = ownerOf(container.labels);
        const relabelled = owner ? await this.#relabelled(container) : undefined;
        const card = container.labels[LABELS.gpu] ? (container.labels[LABELS.gpuCard] ?? null) : null;
        const part = container.labels[LABELS.gpu] ? await this.#partOf(container) : null;
        const vols = boxVolumesOf({ ref: container.name, boxId: owner?.boxId ?? null, labels: container.labels, homeVolume: container.homeVolume });
        const ownedHome: string | null | undefined = !container.homeVolume
          ? null
          : ownedHomes === null
            ? undefined
            : vols.homeBoxId && container.homeVolume === vols.homeVolume && ownedHomes.get(container.homeVolume) === vols.homeBoxId
              ? container.homeVolume
              : null;
        return {
          ref: container.name,
          host: info.name || this.#host,
          address: this.#address(container),
          size: sizeOf(container),
          ...(ownedHome !== undefined ? { homeVolume: ownedHome } : {}),
          data: dataOf(container, card, part?.part ?? "none", ownedHome === undefined ? container.homeVolume : ownedHome),
          ...(card && part ? { claim: claimOf(card, part.part, part.generation) } : {}),
          owner: owner && relabelled ? { ...owner, threadId: relabelled.threadId, name: relabelled.name, usersMachine: relabelled.usersMachine === true } : owner,
          power: powerOf(container.status),
        };
      }),
    );
  }

  async transports(guest: Guest, kind: string): Promise<BoxTransports> {
    // The transport's commands go straight to the CLI, so a BB machine's relay is made ready first.
    await this.#cli.prepare();
    const recorded = typeof guest.data?.containerId === "string" ? guest.data.containerId : undefined;
    this.#needRebuildGuest(guest, recorded);
    const command = new DockerTransport(this.#cli, recorded && keepsHomeInVolume(guest) ? recorded : guest.ref);
    const capabilities = this.kinds().find((candidate) => candidate.id === kind)?.capabilities;
    // wayvnc offers Apple's sign-in, not a VNC password (048).
    const wayland = kind === "linux-desktop-wayland-cpu";
    // A Wayland box of an image built before Selkies was in it has no video (060).
    const video = !wayland || (await this.#selkies.has(guest.ref, command));
    // An image with bb-box-cursor (060): Sway 1.11, whose streams paint no pointer, so none is hidden, and Sway keeps a theme
    // the cursor session and wayvnc send as the pointer's shape. One without keeps #707's hidden theme.
    const sends = wayland && (await this.#cursor.has(guest.ref, command));
    const displays = (capabilities?.displays ?? []).filter((display) => video || display.protocol !== "selkies").map(
      (display): Display =>
        display.protocol === "selkies"
          ? selkiesDisplay((port) => command.route(port), display)
          : {
              ...display,
              label: "Desktop",
              open: async (signal) => {
                const password = await this.#vncPassword(command, signal);
                return {
                  route: await command.route(VNC_PORT),
                  auth: !password ? { type: "none" } : wayland ? { type: "apple", user: WAYVNC_USER, password } : { type: "vnc-password", password },
                };
              },
              ...(kind === "linux-desktop" ? { resize: (size: DisplaySize, signal?: AbortSignal) => this.#resize(command, size, signal) } : {}),
              ...(wayland ? { resize: (size: DisplaySize, signal?: AbortSignal) => this.#resizeWayland(command, size, signal), restartServer: (signal?: AbortSignal) => restartWayvnc(command, signal), serverAttached: async (signal?: AbortSignal) => (await wayvncAttached(command, signal)) !== false, pointer: (shown: boolean, signal?: AbortSignal) => waylandPointer(command, shown || sends, signal) } : {}),
              ...(sends ? { followPointer: (onEvent: (event: BoxPointer) => void, signal: AbortSignal) => followPointer(command, onEvent, signal, this.#cursorHelper) } : {}),
              minSize: MIN_DESKTOP,
            },
    );
    // No SSH server runs in a box, and its Docker is reached only through it, so only BB's server reaches it.
    return { command, displays, access: null };
  }

  async #isGuestsContainer(guest: Guest, found: ContainerInfo, boxId: string | null, signal?: AbortSignal): Promise<boolean> {
    const recorded = guest.data?.containerId;
    if (recorded === found.id) return true;
    if (!found.labels[REBUILD_ATTEMPT_LABEL]) return !keepsHomeInVolume(guest);
    return recorded === undefined && !(await this.#owned(parkedName(guest.ref), boxId, signal, true));
  }

  #needRebuildGuest(guest: Guest, containerId?: string): void {
    const active = this.#rebuilding.get(guest.ref);
    if (active !== undefined && (active !== containerId || active !== guest.data?.rebuildTo)) {
      throw new Error(`The container ${guest.ref} is changing and cannot be reached through this guest.`);
    }
  }

  async doctor(signal?: AbortSignal, deadlineMs?: number): Promise<DoctorReport> {
    const doctorStartedAt = this.#now();
    const hasExplicitDeadline = deadlineMs !== undefined;
    const doctorDeadlineMs = deadlineMs ?? (doctorStartedAt + 30_000);
    const dockerCallSamplesMs: number[] = [];
    const containerRunSamplesMs: number[] = [];
    let stateCallMs = 0;
    const remainingMs = () => Math.max(0, doctorDeadlineMs - this.#now());
    const timedOut = () => isTimeoutAbort(signal);
    const measuredDockerCallMs = () => (dockerCallSamplesMs.length ? medianMs(dockerCallSamplesMs) : stateCallMs);
    const measuredContainerRunMs = () =>
      containerRunSamplesMs.length
        ? Math.max(medianMs(containerRunSamplesMs), measuredDockerCallMs())
        : Math.max(MIN_LATER_CHECK_MS, Math.ceil(measuredDockerCallMs() * CONTAINER_RUN_FALLBACK_MULTIPLIER));
    const hasBudget = (neededMs: number) => !timedOut() && (!hasExplicitDeadline || remainingMs() >= neededMs);
    const callNeededMs = (calls = 1) => Math.max(MIN_LATER_CHECK_MS, calls * measuredDockerCallMs() + LATER_CHECK_MARGIN_MS);
    const runNeededMs = (runs = 1, extraCalls = 0) =>
      Math.max(MIN_LATER_CHECK_MS, runs * measuredContainerRunMs() + extraCalls * measuredDockerCallMs() + LATER_CHECK_MARGIN_MS);

    let cliCheck: DoctorCheck;
    let daemonCheck: DoctorCheck | null = null;
    const attachChecks: DoctorCheck[] = [];
    let sshCheck: DoctorCheck | null = null;
    let limitsCheck: DoctorCheck | null = null;
    let cpusetCheck: DoctorCheck | null = null;
    let lxcfsCheck: DoctorCheck | null = null;
    let apparmorCheck: DoctorCheck | null = null;
    const imageChecks: DoctorCheck[] = [];
    let imageStorageCheck: DoctorCheck | null = null;
    let networkCheck: DoctorCheck | null = null;
    let privilegedCheck: DoctorCheck | null = null;
    let sandboxCheck: DoctorCheck | null = null;
    const oneBackendChecks: DoctorCheck[] = [];
    const gpuChecks: DoctorCheck[] = [];
    let capacityCheck: DoctorCheck | null = null;
    let sizesCheckResult: DoctorCheck | null = null;
    const snapshotChecks: DoctorCheck[] = [];
    const keptHomesChecks: DoctorCheck[] = [];
    let keptHomes: readonly { readonly volume: string; readonly boxId: string }[] = [];
    let unmountedDockerVolumes: readonly string[] = [];
    const keptHomesFailed = (error: unknown) => {
      if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
      keptHomesChecks.push(isTimeoutAbort(signal)
        ? makeCheck(...KEPT_HOMES_CHECK, "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL)
        : makeCheck(...KEPT_HOMES_CHECK, "warn", message(error), "Check Docker's disk and try the doctor again."));
    };

    let sandboxPending: { readonly profiles: CodexSandboxProfiles; readonly required: CodexSandboxRequiredResult } | null = null;
    const notes: string[] = [`This install's ID is ${this.#context.installId}. Its containers carry the label ${LABELS.install}=${this.#context.installId}.`];
    const makeCheck = (id: CheckId, name: string, status: DoctorCheck["status"], detail: string, fix: string | null = null): DoctorCheck => ({ id, name, status, detail, fix });
    const skipDetail = () => (timedOut() ? SKIPPED_DOCTOR_TIME_LIMIT_DETAIL : "Skipped until the checks above pass.");
    const images = [...new Set(DOCKER_KINDS.map((kind) => this.#config.images[kind]).filter((image): image is string => image !== null))];
    const pushSnapshotsSkipped = () => {
      snapshotChecks.push(
        makeCheck("docker.snapshots", "Snapshots", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL),
        makeCheck("docker.snapshot-leftovers", "Snapshot leftovers", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL),
        makeCheck("docker.kept-snapshots", "Kept snapshots", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL),
        makeCheck("docker.snapshot-layers", "Snapshot layers", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL),
      );
    };

    try {
      const version = await this.#cli.run(["--version"], { timeoutMs: 15_000, signal });
      if (version.exitCode !== 0) {
        cliCheck = makeCheck(
          "docker.cli",
          "docker CLI",
          "fail",
          version.stderr.trim() || `exit code ${version.exitCode}`,
          this.#config.host?.startsWith("wsl://")
            ? `Check that wsl.exe can start ${hostWords(this.#config.host)} and that docker system dial-stdio there reaches Docker.`
            : "Install the docker CLI on BB's server, on the PATH of the user BB runs as.",
        );
      } else {
        cliCheck = makeCheck("docker.cli", "docker CLI", "ok", version.stdout.trim());
      }
    } catch (error) {
      if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
      cliCheck = isTimeoutAbort(signal)
        ? makeCheck("docker.cli", "docker CLI", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL, TIME_LIMIT_REQUIRED_FIX)
        : makeCheck(
            "docker.cli",
            "docker CLI",
            "fail",
            error instanceof Error ? error.message : String(error),
            this.#config.host?.startsWith("wsl://")
              ? `Check that wsl.exe can start ${hostWords(this.#config.host)} and that docker system dial-stdio there reaches Docker.`
              : "Install the docker CLI on BB's server, on the PATH of the user BB runs as.",
          );
    }

    let state: HostState | null = null;
    if (cliCheck.status === "ok" && !timedOut()) {
      const stateStarted = this.#now();
      try {
        state = await this.#state(signal);
        stateCallMs = Math.max(0, this.#now() - stateStarted);
      } catch (error) {
        if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
        if (isTimeoutAbort(signal)) {
          daemonCheck = makeCheck("docker.daemon", "Docker daemon", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL, TIME_LIMIT_REQUIRED_FIX);
        } else {
          const fix = this.#config.machine
            ? `Check that ${this.#host} is connected in BB and that Docker runs there. bb box docker-check ${this.#config.machine} reaches it through ${PRODUCT}'s relay.`
            : !this.#config.host
            ? `Start Docker on BB's server, and let the user BB runs as use it (on Linux, add it to the docker group), or set the Docker host in ${PRODUCT}'s settings.`
            : this.#config.host.startsWith("ssh://")
              ? `Check that the user BB runs as logs in to ${hostWords(this.#config.host)} over SSH without a prompt, and that the user it logs in as may use Docker there.`
              : this.#config.host.startsWith("wsl://")
                ? `Check that wsl.exe can start ${hostWords(this.#config.host)} and that docker system dial-stdio there reaches Docker.`
                : `Check that ${this.#config.host} is a Docker socket the user BB runs as may use.`;
          daemonCheck = makeCheck("docker.daemon", "Docker daemon", "fail", message(error), fix);
        }
      }
    } else {
      daemonCheck = makeCheck("docker.daemon", "Docker daemon", "skipped", skipDetail(), timedOut() ? TIME_LIMIT_REQUIRED_FIX : null);
    }

    if (state) {
      const { info } = state;
      const facts = `Docker ${info.version} on ${info.name} (${info.operatingSystem}, ${info.arch}, ${info.cpus} cores, ${formatMiB(info.memoryMiB)})`;
      if (info.osType !== "linux") {
        daemonCheck = makeCheck("docker.daemon", "Docker daemon", "fail", `${facts} runs ${info.osType || "non-Linux"} containers.`, "Switch Docker to Linux containers.");
      } else if (info.arch !== "x86_64") {
        daemonCheck = makeCheck(
          "docker.daemon",
          "Docker daemon",
          "warn",
          `${facts}. The images are x86_64, so boxes run under emulation, slowly.`,
          "Use an x86_64 Docker host for everyday boxes.",
        );
      } else {
        daemonCheck = makeCheck("docker.daemon", "Docker daemon", "ok", `${facts}.`);
      }

      if (this.#attachCheckApplies()) {
        if (timedOut()) {
          attachChecks.push(makeCheck("docker.attach", "Attached output", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL));
        } else {
          try {
            await this.#attached((id, name, status, detail, fix = null) => {
              attachChecks.push(makeCheck(id, name, status, detail, fix));
            }, signal);
          } catch (error) {
            if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
            if (isTimeoutAbort(signal)) attachChecks.push(makeCheck("docker.attach", "Attached output", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL));
            else throw error;
          }
        }
      }

      if (this.#sshCheckApplies()) {
        if (timedOut()) {
          sshCheck = makeCheck("docker.ssh", "SSH connection reuse", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
        } else {
          try {
            const reuse = await sshReuse(this.#cli.host, this.#options.ssh, signal);
            if (isTimeoutAbort(signal)) {
              sshCheck = makeCheck("docker.ssh", "SSH connection reuse", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
            } else if (reuse?.shared) {
              sshCheck = makeCheck("docker.ssh", "SSH connection reuse", "ok", `The docker calls to ${reuse.host} share one SSH connection.`);
            } else if (reuse) {
              sshCheck = makeCheck(
                "docker.ssh",
                "SSH connection reuse",
                "warn",
                `Each docker call to ${reuse.host} logs in over SSH again, which took about 0.2 s on a LAN against 30 ms on a shared connection (#97).`,
                `In the ~/.ssh/config of the user BB runs as, give Host ${reuse.host} the lines ControlMaster auto, ControlPath ~/.ssh/cm-%C and ControlPersist 10m. See setup/docker/README.md.`,
              );
            }
          } catch (error) {
            if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
            if (isTimeoutAbort(signal)) sshCheck = makeCheck("docker.ssh", "SSH connection reuse", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
            else throw error;
          }
        }
      }

      const limits = ["docker.limits", "CPU and memory limits"] as const;
      const limitsFix = info.rootless
        ? `Have systemd delegate the cgroup controllers to the user that runs rootless Docker on ${info.name}: put Delegate=cpu cpuset io memory pids under [Service] in /etc/systemd/system/user@.service.d/delegate.conf, run sudo systemctl daemon-reload, and restart the host.`
        : `Turn on the kernel's cpu and memory cgroup controllers on ${info.name}. docker info names what is missing in its warnings.`;
      if (!info.cpuLimit) {
        limitsCheck = makeCheck(...limits, "fail", `Docker on ${info.name} cannot limit a container's CPU, so it refuses the CPU limit each box has, and no box starts.${info.memoryLimit ? "" : " Nor can it limit memory."}`, limitsFix);
      } else if (!info.memoryLimit) {
        limitsCheck = makeCheck(...limits, "warn", `Docker on ${info.name} cannot limit a container's memory, so boxes there start without their memory limit, and one box can take all of the host's memory.`, limitsFix);
      } else {
        limitsCheck = makeCheck(...limits, "ok", "Docker limits each box's CPU and memory.");
      }

      if (!this.#config.docker) {
        privilegedCheck = makeCheck("docker.privileged", "Docker in boxes", "ok", "Off: boxes run unprivileged and say No Docker.");
      } else if (info.rootless) {
        privilegedCheck = makeCheck(
          "docker.privileged",
          "Docker in boxes",
          "warn",
          "Rootless Docker cannot run the privileged containers that give boxes Docker, so boxes run unprivileged and say No Docker.",
          "Use rootful Docker to give boxes Docker, or turn off Docker in boxes.",
        );
      } else {
        privilegedCheck = makeCheck(
          "docker.privileged",
          "Docker in boxes",
          "ok",
          `Each box is a privileged container with its own Docker daemon, so a box can become root on ${info.name}. This is not a security boundary.`,
        );
      }

      this.#checkOneBackend((id, name, status, detail, fix = null) => {
        oneBackendChecks.push(makeCheck(id, name, status, detail, fix));
      });

      const room = this.#room(state, "linux", this.#context.kind("linux").defaultSize);
      capacityCheck = makeCheck(
        "docker.capacity",
        `Room on ${info.name}`,
        room.why === null ? "ok" : "warn",
        room.why ??
          room.capacity.limits.map((limit) => `${limit.resource} ${limit.unit === "MiB" ? `${formatMiB(limit.used)} of ${formatMiB(limit.total ?? 0)}` : `${limit.used} of ${limit.total}`}`).join(", "),
        room.why === null ? null : `Release a box, or change the most boxes or the memory kept free in ${PRODUCT}'s settings.`,
      );
      sizesCheckResult = sizesCheck({
        id: "docker.sizes",
        name: "Box sizes",
        host: info.name,
        has: `${info.cpus ? `${info.cpus} cores and ` : ""}${formatMiB(info.memoryMiB)} memory`,
        keepsMiB: this.#config.reserveMemoryMiB,
        kinds: DOCKER_KINDS.filter((kind) => this.#config.images[kind]).map((kind) => ({
          kind,
          settings: this.#context.kind(kind),
          largest: { cores: info.cpus || Infinity, memoryMiB: info.memoryMiB - this.#config.reserveMemoryMiB, diskGiB: null },
        })),
      });

      const others = new Map<string, number>();
      for (const container of state.containers) {
        if (isProbeContainer(container)) continue;
        const install = container.labels[LABELS.install];
        if (install === this.#context.installId) continue;
        others.set(install || "none", (others.get(install || "none") ?? 0) + 1);
      }
      if (others.size) {
        notes.push(
          `${PRODUCT} leaves alone the containers of other installs on ${info.name}: ${[...others].map(([install, count]) => `${count} of install ${install}`).join(", ")}. They still count against its room.`,
        );
      }

      const judgingController = new AbortController();
      const abortJudging = () => judgingController.abort(signal?.reason);
      if (signal?.aborted) abortJudging();
      else signal?.addEventListener("abort", abortJudging, { once: true });
      const judgingSignal = judgingController.signal;
      const judgingPromises = [
        Promise.resolve(this.#context.images?.pins("linux") ?? null).catch(() => null),
        Promise.resolve(this.#context.images?.pins("linux-desktop") ?? null).catch(() => null),
        Promise.resolve(this.#context.images?.bbApp(judgingSignal) ?? null).catch(() => null),
        Promise.resolve(this.#context.images?.chrome?.("x86_64") ?? null).catch(() => null),
        Promise.resolve(this.#context.images?.chrome?.("arm64") ?? null).catch(() => null),
      ] as const;
      let judgingResult: Promise<readonly [string | null, string | null, string | null, string | null, string | null]> | null = null;
      const readJudging = () => {
        if (signal?.aborted && !isTimeoutAbort(signal)) return Promise.reject(signal.reason);
        if (!judgingResult) {
          const schedule = this.#options.schedule ?? unrefSchedule;
          const waitMs = hasExplicitDeadline ? Math.min(IMAGE_METADATA_WAIT_MS, remainingMs()) : IMAGE_METADATA_WAIT_MS;
          let cancelTimer: (() => void) | undefined;
          let onAbort: (() => void) | undefined;
          const deadlineReached = new Promise<null>((resolve) => {
            if (signal?.aborted || waitMs <= 0) {
              judgingController.abort();
              resolve(null);
              return;
            }
            cancelTimer = schedule(() => {
              judgingController.abort();
              resolve(null);
            }, waitMs);
            if (signal) {
              onAbort = () => {
                judgingController.abort(signal.reason);
                resolve(null);
              };
              signal.addEventListener("abort", onAbort, { once: true });
            }
          });
          judgingResult = Promise.all([
            Promise.race([judgingPromises[0], deadlineReached]),
            Promise.race([judgingPromises[1], deadlineReached]),
            Promise.race([judgingPromises[2], deadlineReached]),
            Promise.race([judgingPromises[3], deadlineReached]),
            Promise.race([judgingPromises[4], deadlineReached]),
          ] as const).finally(() => {
            cancelTimer?.();
            if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          });
        }
        return judgingResult;
      };
      const existingImages: string[] = [];
      let skippedAnyImage = false;
      try {
        for (const image of images) {
          const serves = DOCKER_KINDS.filter((kind) => this.#config.images[kind] === image);
          const kinds = serves.join(", ");
          const id = `image.${image}` as const;
          const name = `Image ${image}`;
          if (!hasBudget(callNeededMs(1))) {
            skippedAnyImage = true;
            imageChecks.push(makeCheck(id, name, "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL, TIME_LIMIT_REQUIRED_FIX));
            continue;
          }
          const inspectStarted = this.#now();
          let result: DockerResult;
          try {
            result = await this.#cli.run(["image", "inspect", "--format", IMAGE_FORMAT, image], { timeoutMs: 30_000, signal });
          } catch (error) {
            if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
            if (isTimeoutAbort(signal)) {
              skippedAnyImage = true;
              imageChecks.push(makeCheck(id, name, "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL, TIME_LIMIT_REQUIRED_FIX));
              continue;
            }
            throw error;
          }
          dockerCallSamplesMs.push(Math.max(0, this.#now() - inspectStarted));
          if (result.exitCode !== 0) {
            imageChecks.push(makeCheck(id, name, "fail", `${info.name} has no image ${image}, which ${kinds} boxes run. ${PRODUCT} never pulls images.`, this.#buildFix("Build it with setup/docker/build.sh, or pull or load it on the Docker host.")));
            continue;
          }
          existingImages.push(image);
          const { labels, sizeBytes, contents } = imageFacts(result.stdout.trim());
          const gpuDesktops = image === this.#config.images["linux-desktop"];
          if (gpuDesktops) this.#gpuBusId = labels[LABELS.gpuBusId] === "1";
          const built = labels[LABELS.imageVersion];
          if (!builtByBbBox(image, labels, contents)) {
            const missing = built === IMAGE_VERSION ? [] : ["bbbox.image-version"];
            if (labels["bbbox.fork-hold"] !== "1") missing.push("bbbox.fork-hold");
            imageChecks.push(makeCheck(
              id,
              name,
              built === IMAGE_VERSION ? "ok" : "fail",
              `For ${kinds} boxes. ${PRODUCT} did not build this image, so it never rebuilds, retags or judges it.${missing.length ? ` It lacks the label ${listOf(missing)}${built === IMAGE_VERSION ? ", so a fork of a box on it is refused" : ", which every image keeps for its layout"}.` : ""}`,
              missing.length ? "Build the image FROM a standard image and keep its labels (setup/docker/README.md, Custom images)." : null,
            ));
            continue;
          }
          const record = withSize(recordFromJson(labels[LABELS.imageRecord]), sizeBytes);
          if (built === IMAGE_VERSION && gpuDesktops && !this.#gpuBusId && this.#config.docker && !info.rootless) {
            imageChecks.push(makeCheck(
              id,
              name,
              "warn",
              "Built before GPU desktops could have Docker, so they have none: its start cannot point Xorg at the GPU placed in a privileged container (#283).",
              this.#buildFix(`Build it again with this ${PRODUCT}'s setup/docker/build.sh to give GPU desktops Docker.`),
            ));
          } else if (record || built === IMAGE_VERSION) {
            const [linuxPins, desktopPins, app, chromeAmd, chromeArm] = await readJudging();
            if (signal?.aborted && !isTimeoutAbort(signal)) throw signal.reason;
            const judged = judgeImage(
              record,
              { os: "linux", pins: serves.includes("linux") ? linuxPins : desktopPins, bbApp: app, pinChrome: record?.arch === "arm64" ? chromeArm : chromeAmd },
              this.#buildFix(`Build it again with this ${PRODUCT}'s setup/docker/build.sh --bb-url <BB's server URL>.`),
            );
            imageChecks.push(makeCheck(id, name, judged.status, `For ${kinds} boxes. ${judged.detail}`, judged.fix));
          } else {
            imageChecks.push(makeCheck(
              id,
              name,
              "warn",
              built ? `Built for layout ${String(built)}; this ${PRODUCT} expects layout ${IMAGE_VERSION}.` : `Not built by setup/docker/build.sh, so boxes may not start.`,
              this.#buildFix(`Build it again with this ${PRODUCT}'s setup/docker/build.sh.`),
            ));
          }
        }
      } finally {
        signal?.removeEventListener("abort", abortJudging);
        judgingController.abort();
      }

      if (!hasBudget(callNeededMs(1))) {
        networkCheck = makeCheck("docker.network", `Network ${this.#config.network}`, "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
      } else {
        const networkStarted = this.#now();
        try {
          const network = await this.#cli.run(["network", "inspect", "--format", "{{json .Labels}}", this.#config.network], { timeoutMs: 30_000, signal });
          dockerCallSamplesMs.push(Math.max(0, this.#now() - networkStarted));
          if (network.exitCode !== 0) {
            networkCheck = makeCheck("docker.network", `Network ${this.#config.network}`, "ok", `${PRODUCT} makes it with the first box.`);
          } else if (network.stdout.includes(`"${LABELS.backend}":"docker"`)) {
            networkCheck = makeCheck("docker.network", `Network ${this.#config.network}`, "ok", `Made by ${PRODUCT}. Its boxes cannot reach each other on it.`);
          } else {
            networkCheck = makeCheck(
              "docker.network",
              `Network ${this.#config.network}`,
              "warn",
              `${PRODUCT} did not make the network ${this.#config.network}, so boxes on it may reach the host's other containers and each other.`,
              `Give ${PRODUCT} a network name not in use in its settings.`,
            );
          }
        } catch (error) {
          if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
          if (isTimeoutAbort(signal)) {
            networkCheck = makeCheck("docker.network", `Network ${this.#config.network}`, "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
          } else {
            throw error;
          }
        }
      }

      const ownContainers = state.containers.filter((container) => !isProbeContainer(container) && container.labels[LABELS.install] === this.#context.installId);
      const hasOwnBox = ownContainers.some((container) => container.labels[LABELS.box]);
      const uniqueOwnImageCount = new Set(ownContainers.map((container) => container.imageId)).size;
      const snapshotDockerCalls = SNAPSHOT_DOCTOR_BASE_CALLS + (ownContainers.length ? 1 + uniqueOwnImageCount : 0) + (hasOwnBox ? SNAPSHOT_FACTS_CALLS : 0);
      const dockerCallMs = measuredDockerCallMs();
      const hasGpuDevices = info.gpus.length > 0 || info.allGpus;
      const gpuReserveMs = !this.#config.gpus || !hasGpuDevices
        ? 0
        : Math.max(MIN_LATER_CHECK_MS, GPU_DOCTOR_CALLS * dockerCallMs + LATER_CHECK_MARGIN_MS);
      const snapshotsReserveMs = Math.max(MIN_LATER_CHECK_MS, snapshotDockerCalls * dockerCallMs + LATER_CHECK_MARGIN_MS);
      const gpuNeededMs = () => {
        if (!this.#config.gpus || !hasGpuDevices) return 0;
        const callEstimate = GPU_DOCTOR_CALLS * measuredDockerCallMs();
        return Math.max(MIN_LATER_CHECK_MS, Math.max(callEstimate, measuredContainerRunMs()) + LATER_CHECK_MARGIN_MS);
      };
      const snapshotsNeededMs = () => {
        const callMs = measuredDockerCallMs();
        const runMs = measuredContainerRunMs();
        const metaCalls = hasOwnBox ? snapshotDockerCalls - 1 : snapshotDockerCalls;
        return Math.max(MIN_LATER_CHECK_MS, metaCalls * callMs + (hasOwnBox ? runMs : 0) + LATER_CHECK_MARGIN_MS);
      };
      const laterChecksReserveMs = hasExplicitDeadline
        ? Math.min(MAX_LATER_CHECKS_RESERVE_MS, gpuReserveMs + snapshotsReserveMs + LATER_CHECKS_BUFFER_MS)
        : 0;
      const sandboxDeadlineMs = hasExplicitDeadline ? doctorDeadlineMs : this.#now() + 30_000;

      if (this.#config.codexSandbox) {
        const profiles = this.#config.codexSandbox;
        if (!existingImages.length) {
          const becauseTimeLimit = skippedAnyImage || timedOut();
          sandboxCheck = makeCheck(
            ...CODEX_SANDBOX_CHECK,
            "skipped",
            becauseTimeLimit ? SKIPPED_DOCTOR_TIME_LIMIT_DETAIL : "Skipped until the checks above pass.",
            becauseTimeLimit ? TIME_LIMIT_REQUIRED_FIX : null,
          );
        } else {
          let bom: Awaited<ReturnType<typeof seccompFileBomProblem>> | "timed-out";
          try {
            bom = await seccompFileBomProblem(this.#cli, profiles.seccomp, signal);
          } catch (error) {
            if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
            if (isTimeoutAbort(signal)) bom = "timed-out";
            else throw error;
          }
          if (bom === "timed-out") {
            sandboxCheck = makeCheck(...CODEX_SANDBOX_CHECK, "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL, TIME_LIMIT_REQUIRED_FIX);
          } else if (bom) {
            sandboxCheck = makeCheck(...CODEX_SANDBOX_CHECK, "fail", bom.detail, bom.fix);
          } else {
            const required = await probeCodexSandboxRequired(
              this.#cli,
              existingImages,
              profiles,
              {
                installId: this.#context.installId,
                deadlineMs: sandboxDeadlineMs,
                dockerCallMs,
                laterChecksReserveMs,
                now: () => this.#now(),
                schedule: this.#options.schedule,
              },
              signal,
            );
            if (required.maxProbeMs > 0) containerRunSamplesMs.push(required.maxProbeMs);
            if (required.failures.length) {
              sandboxCheck = makeCheck(
                ...CODEX_SANDBOX_CHECK,
                "fail",
                required.details.join(" "),
                codexSandboxFix(required),
              );
            } else if (!required.passed.length) {
              sandboxCheck = makeCheck(...CODEX_SANDBOX_CHECK, "skipped", skipDetail(), timedOut() ? TIME_LIMIT_REQUIRED_FIX : null);
            } else {
              sandboxPending = { profiles, required };
              sandboxCheck = makeCheck(...CODEX_SANDBOX_CHECK, "ok", required.details.join(" ") + " Neither CLI was run.");
            }
          }
        }
      }

      if (hasBudget(callNeededMs(1))) {
        try {
          const cleaned = await this.#removeLeftoverProbes(state, signal, () => hasBudget(callNeededMs(1)));
          state = { ...state, containers: cleaned };
        } catch (error) {
          if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
        }
      }

      if (this.#config.gpus) {
        if (!hasGpuDevices) {
          await this.#checkCards(state, (id, name, status, detail, fix = null) => {
            gpuChecks.push(makeCheck(id, name, status, detail, fix));
          }, signal);
        } else if (!hasBudget(gpuNeededMs())) {
          gpuChecks.push(makeCheck("docker.gpus", "GPUs", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL));
        } else {
          const gpuStarted = this.#now();
          try {
            await this.#checkCards(state, (id, name, status, detail, fix = null) => {
              gpuChecks.push(makeCheck(id, name, status, detail, fix));
            }, signal);
            containerRunSamplesMs.push(Math.max(0, this.#now() - gpuStarted));
          } catch (error) {
            if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
            if (isTimeoutAbort(signal)) {
              gpuChecks.length = 0;
              gpuChecks.push(makeCheck("docker.gpus", "GPUs", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL));
            } else {
              throw error;
            }
          }
        }
      }

      if (daemonCheck.status === "ok") {
        if (!hasBudget(snapshotsNeededMs())) {
          pushSnapshotsSkipped();
        } else {
          try {
            snapshotChecks.push(...await this.#snapshots.doctor(
              signal,
              await this.#copies.volumesLeft(),
              hasExplicitDeadline
                ? {
                    deadlineMs: doctorDeadlineMs,
                    dockerCallMs: measuredDockerCallMs(),
                    containerRunMs: measuredContainerRunMs(),
                    now: () => this.#now(),
                    schedule: this.#options.schedule,
                  }
                : undefined,
            ));
          } catch (error) {
            if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
            if (isTimeoutAbort(signal)) pushSnapshotsSkipped();
            else snapshotChecks.push(makeCheck("docker.snapshots", "Snapshots", "warn", message(error), "Check Docker's disk and try the doctor again."));
          }
        }
      }

      if (daemonCheck.status === "ok") {
        if (!hasBudget(callNeededMs(1))) {
          keptHomesChecks.push(makeCheck(...KEPT_HOMES_CHECK, "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL));
        } else {
          try {
            keptHomes = await this.#keptHomeVolumes(signal);
            if (hasBudget(callNeededMs(1))) {
              unmountedDockerVolumes = await this.#unmountedDockerVolumes(signal);
            }
          } catch (error) {
            keptHomesFailed(error);
          }
        }
      }

      if (info.cpuLimit) {
        const pinning = ["docker.cpuset", "Cores a box sees"] as const;
        if (!this.#pinsCpus(info)) {
          cpusetCheck = makeCheck(
            ...pinning,
            "warn",
            `Docker on ${info.name} cannot pin a container to CPUs, so nproc in a box says the host's CPUs, not the box's cores, and make -j$(nproc) and the like start too many jobs. Boxes there get OMP_NUM_THREADS set to their cores, which nproc follows, and which keeps its first value after a resize.`,
            info.rootless
              ? `Have systemd delegate the cpuset cgroup controller to the user that runs rootless Docker on ${info.name}: put Delegate=cpu cpuset io memory pids under [Service] in /etc/systemd/system/user@.service.d/delegate.conf, run sudo systemctl daemon-reload, and restart the host.`
              : `Turn on the kernel's cpuset cgroup controller on ${info.name}. docker info names what is missing in its warnings.`,
          );
        } else if (!hasBudget(runNeededMs(1))) {
          cpusetCheck = makeCheck(...pinning, "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
        } else {
          const cpusetStarted = this.#now();
          try {
            const probed = await this.#probedCpus(info, signal, true);
            containerRunSamplesMs.push(Math.max(0, this.#now() - cpusetStarted));
            const daemon = this.#daemonCpus;
            if (daemon && formatCpuList(daemon) !== formatCpuList(probed)) {
              cpusetCheck = makeCheck(
                ...pinning,
                "warn",
                `Docker on ${info.name} keeps the CPUs it had when it started (${formatCpuList(daemon)}), but its containers may now have ${formatCpuList(probed)}, as when Proxmox moves an LXC container's CPUs. A box is pinned to CPUs in both (${formatCpuList(cpusBothAllow(probed, daemon))}) when there are as many as its cores. One with more cores is not pinned, so it keeps all its cores' time, and gets OMP_NUM_THREADS set to its cores, which nproc follows.`,
                `Restart Docker on ${info.name} (sudo systemctl restart docker), which restarts its boxes too, so it takes the CPUs as they are now.`,
              );
            } else {
              cpusetCheck = makeCheck(...pinning, "ok", `Each box is pinned to as many of ${info.name}'s CPUs (${formatCpuList(cpusBothAllow(probed, daemon))}) as it has cores, so nproc, make -j$(nproc) and the like see its cores.`);
            }
          } catch (error) {
            if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
            if (isTimeoutAbort(signal)) cpusetCheck = makeCheck(...pinning, "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
            else throw error;
          }
        }
      }

      const hasProbeImage = Boolean(this.#probeImage()) && (skippedAnyImage || existingImages.length > 0);

      if (!info.apparmor) {
        apparmorCheck = makeCheck("docker.apparmor", "Programs in boxes under the host's AppArmor", "ok", `${info.name} runs no AppArmor, so no profile of its own confines programs in boxes.`);
      } else if (!hasProbeImage) {
        apparmorCheck = makeCheck("docker.apparmor", "Programs in boxes under the host's AppArmor", "skipped", `Skipped until a box image is on the host, as ${PRODUCT} tries a setgid program in a container of it.`);
      } else if (!hasBudget(runNeededMs(1))) {
        apparmorCheck = makeCheck("docker.apparmor", "Programs in boxes under the host's AppArmor", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
      } else {
        const apparmorStarted = this.#now();
        try {
          await this.#checkAppArmor(info, (id, name, status, detail, fix = null) => {
            apparmorCheck = makeCheck(id, name, status, detail, fix);
          }, signal);
          containerRunSamplesMs.push(Math.max(0, this.#now() - apparmorStarted));
        } catch (error) {
          if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
          if (isTimeoutAbort(signal)) apparmorCheck = makeCheck("docker.apparmor", "Programs in boxes under the host's AppArmor", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
          else throw error;
        }
      }

      if (!hasProbeImage) {
        lxcfsCheck = makeCheck("docker.lxcfs", "Memory and CPUs a box sees", "skipped", `Skipped until a box image is on the host, as ${PRODUCT} looks for LXCFS from a container of it.`);
      } else if (!hasBudget(runNeededMs(1))) {
        lxcfsCheck = makeCheck("docker.lxcfs", "Memory and CPUs a box sees", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
      } else {
        const lxcfsStarted = this.#now();
        try {
          await this.#checkLxcfs(
            info,
            state.containers,
            (id, name, status, detail, fix = null) => {
              lxcfsCheck = makeCheck(id, name, status, detail, fix);
            },
            signal,
            () => hasBudget(runNeededMs(1)),
          );
          containerRunSamplesMs.push(Math.max(0, this.#now() - lxcfsStarted));
        } catch (error) {
          if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
          if (error instanceof DoctorStepSkipped || isTimeoutAbort(signal)) {
            lxcfsCheck = makeCheck("docker.lxcfs", "Memory and CPUs a box sees", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
          } else {
            throw error;
          }
        }
      }

      const imageStorageNeededMs = existingImages.length
        ? runNeededMs(1, IMAGE_STORAGE_META_CALLS)
        : callNeededMs(IMAGE_STORAGE_META_CALLS);
      if (!hasBudget(imageStorageNeededMs)) {
        imageStorageCheck = makeCheck("docker.image-storage", "Image storage", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
      } else {
        try {
          imageStorageCheck = await doctorDockerImageStorage({
            cli: this.#cli,
            installId: this.#context.installId,
            images: this.#config.images,
            existingImages,
            containers: state.containers,
            hostName: info.name,
            signal,
          });
        } catch (error) {
          if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
          if (isTimeoutAbort(signal)) {
            imageStorageCheck = makeCheck("docker.image-storage", "Image storage", "skipped", SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
          } else {
            throw error;
          }
        }
      }

      if (sandboxPending) {
        const details = await probeCodexSandboxOptional(
          this.#cli,
          sandboxPending.required.passed,
          sandboxPending.profiles,
          {
            installId: this.#context.installId,
            deadlineMs: hasExplicitDeadline ? doctorDeadlineMs : this.#now() + 30_000,
            maxProbeMs: sandboxPending.required.maxProbeMs,
            dockerCallMs: measuredDockerCallMs(),
            now: () => this.#now(),
            schedule: this.#options.schedule,
          },
          signal,
        );
        sandboxCheck = makeCheck(
          ...CODEX_SANDBOX_CHECK,
          "ok",
          details.join(" ") + " Neither CLI was run.",
        );
      }

      const mountedHomes = state.containers
        .filter((container) =>
          container.labels[LABELS.install] === this.#context.installId &&
          container.labels[LABELS.backend] === "docker" &&
          !container.labels[LABELS.imageBox] && !container.labels[LABELS.sandboxProbe] && !container.labels[LABELS.doctorProbe] && !container.labels[LABELS.homeProbe] &&
          !isParkedName(container.name) && !isHomeClaimName(container.name) &&
          container.homeVolume && container.labels[LABELS.homeVolume],
        )
        .map((container) => `${container.labels[LABELS.name] || container.name} (${container.labels[LABELS.box] || container.name}) mounts ${container.homeVolume}`);
      if (mountedHomes.length) {
        notes.push(`Mounted kept home volumes: ${mountedHomes.join(", ")}.`);
      }

      if (keptHomes.length || unmountedDockerVolumes.length) {
        keptHomesChecks.push(await this.#keptHomesCheck(keptHomes, unmountedDockerVolumes, async (args) => {
          if (!hasBudget(runNeededMs(1, 1))) return null;
          const timeoutMs = hasExplicitDeadline ? Math.min(HOME_SIZE_TIMEOUT_MS, remainingMs() - callNeededMs(1)) : HOME_SIZE_TIMEOUT_MS;
          const started = this.#now();
          const result = await this.#cli.run(args, { timeoutMs, signal });
          containerRunSamplesMs.push(Math.max(0, this.#now() - started));
          return result;
        }, signal));
      }
    } else {
      const detail = skipDetail();
      const requiredFix = timedOut() ? TIME_LIMIT_REQUIRED_FIX : null;
      if (timedOut()) {
        if (this.#attachCheckApplies()) attachChecks.push(makeCheck("docker.attach", "Attached output", "skipped", detail));
        if (this.#sshCheckApplies()) sshCheck = makeCheck("docker.ssh", "SSH connection reuse", "skipped", detail);
        limitsCheck = makeCheck("docker.limits", "CPU and memory limits", "skipped", detail);
        cpusetCheck = makeCheck("docker.cpuset", "Cores a box sees", "skipped", detail);
        lxcfsCheck = makeCheck("docker.lxcfs", "Memory and CPUs a box sees", "skipped", detail);
        apparmorCheck = makeCheck("docker.apparmor", "Programs in boxes under the host's AppArmor", "skipped", detail);
      }
      for (const image of images) imageChecks.push(makeCheck(`image.${image}`, `Image ${image}`, "skipped", detail, requiredFix));
      imageStorageCheck = makeCheck("docker.image-storage", "Image storage", "skipped", detail);
      if (this.#config.codexSandbox) sandboxCheck = makeCheck(...CODEX_SANDBOX_CHECK, "skipped", detail, requiredFix);
      if (timedOut()) {
        networkCheck = makeCheck("docker.network", `Network ${this.#config.network}`, "skipped", detail);
        privilegedCheck = !this.#config.docker
          ? makeCheck("docker.privileged", "Docker in boxes", "ok", "Off: boxes run unprivileged and say No Docker.")
          : makeCheck("docker.privileged", "Docker in boxes", "skipped", detail);
        if (this.#config.gpus) gpuChecks.push(makeCheck("docker.gpus", "GPUs", "skipped", detail));
        capacityCheck = makeCheck("docker.capacity", `Room on ${this.#host}`, "skipped", detail);
        if (images.length) sizesCheckResult = makeCheck("docker.sizes", "Box sizes", "skipped", detail);
        pushSnapshotsSkipped();
      }
    }

    const checks: DoctorCheck[] = [
      cliCheck,
      daemonCheck!,
      ...attachChecks,
      ...(sshCheck ? [sshCheck] : []),
      ...(limitsCheck ? [limitsCheck] : []),
      ...(cpusetCheck ? [cpusetCheck] : []),
      ...(lxcfsCheck ? [lxcfsCheck] : []),
      ...(apparmorCheck ? [apparmorCheck] : []),
      ...imageChecks,
      ...(imageStorageCheck ? [imageStorageCheck] : []),
      ...(networkCheck ? [networkCheck] : []),
      ...(privilegedCheck ? [privilegedCheck] : []),
      ...(sandboxCheck ? [sandboxCheck] : []),
      ...oneBackendChecks,
      ...gpuChecks,
      ...(capacityCheck ? [capacityCheck] : []),
      ...(sizesCheckResult ? [sizesCheckResult] : []),
      ...snapshotChecks,
      ...keptHomesChecks,
    ];

    const firstFailure = checks.find((check) => check.status === "fail");
    const requiredTimedOut = [
      cliCheck,
      daemonCheck!,
      ...imageChecks,
      ...(sandboxCheck ? [sandboxCheck] : []),
    ].find((check) => check.status === "skipped" && check.detail === SKIPPED_DOCTOR_TIME_LIMIT_DETAIL);
    const ok = Boolean(state) && !firstFailure && !requiredTimedOut;
    const summaryCheck = firstFailure ?? requiredTimedOut ?? (state ? null : checks.find((check) => check.status === "skipped"));
    return {
      ok,
      summary: ok ? `Docker ${state!.info.version} on ${state!.info.name}` : `${summaryCheck!.name}: ${summaryCheck!.detail}`,
      checks,
      notes,
    };
  }

  async #keptHomeVolumes(signal?: AbortSignal): Promise<{ readonly volume: string; readonly boxId: string }[]> {
    const listed = await this.#cli.ok([...homeVolumesArgs(this.#context.installId)], { timeoutMs: 30_000, signal });
    return listed
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [volume = "", boxId = ""] = line.split("\t");
        return { volume, boxId };
      })
      .filter((entry) => entry.volume.length > 0);
  }

  async #unmountedDockerVolumes(signal?: AbortSignal): Promise<string[]> {
    const listed = await this.#cli.ok(
      ["volume", "ls", "--filter", "dangling=true", "--filter", `label=${LABELS.install}=${this.#context.installId}`, "--filter", `label=${VOLUME_OF}`, "--format", "{{.Name}}"],
      { timeoutMs: 30_000, signal },
    );
    return listed.split("\n").map((line) => line.trim()).filter(Boolean);
  }

  async #keptHomesCheck(
    kept: readonly { readonly volume: string; readonly boxId: string }[],
    unmountedDocker: readonly string[],
    measure: (args: readonly string[]) => Promise<DockerResult | null>,
    signal?: AbortSignal,
  ): Promise<DoctorCheck> {
    const helper = DOCKER_KINDS.map((kind) => this.#config.images[kind]).find((image) => image);
    const sized: string[] = [];
    let unmeasured = 0;
    for (const { volume } of kept) {
      const kib = helper ? await this.#homeSizeKiB(volume, helper, measure, signal) : null;
      if (kib === null) unmeasured += 1;
      sized.push(kib === null ? volume : `${volume} (${(kib / 1024 ** 2).toFixed(1)} GiB)`);
    }
    const [id, name] = KEPT_HOMES_CHECK;
    const dockerWords = unmountedDocker.length
      ? ` Unmounted Docker data ${unmountedDocker.length === 1 ? "volume" : "volumes"} kept on ${this.#host}: ${unmountedDocker.join(", ")}.`
      : "";
    if (!kept.length) {
      return {
        id,
        name,
        status: "ok",
        detail: `${this.#host} keeps ${unmountedDocker.length} unmounted Docker data ${unmountedDocker.length === 1 ? "volume" : "volumes"}: ${unmountedDocker.join(", ")}. ${PRODUCT} leaves them alone while a home volume may have been kept. Remove one you do not need with docker volume rm <name>.`,
        fix: null,
      };
    }
    const left = unmeasured ? ` ${PRODUCT} has no size for ${unmeasured} of them: it measures only in the time the checks have left.` : "";
    const ids = kept.map((entry) => entry.boxId).filter(Boolean);
    const attachWords =
      kept.length === 1 && ids[0]
        ? `To put it into a new machine, run bb box machines add <kind> --home ${ids[0]}.`
        : ids.length
          ? `To put one into a new machine, run bb box machines add <kind> --home <box ID> (${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", ..." : ""}).`
          : `To put one into a new machine, run bb box machines add <kind> --home <box ID>.`;
    return {
      id,
      name,
      status: "ok",
      detail: `${this.#host} keeps ${kept.length} home ${kept.length === 1 ? "volume" : "volumes"} that no container uses: ${sized.join(", ")}. Each is the home of a box whose container is gone. ${PRODUCT} removes none of them once the box has left its list.${left}${dockerWords} ${attachWords} Remove one you do not need with docker volume rm <name>.`,
      fix: null,
    };
  }

  async #homeSizeKiB(volume: string, image: string, measure: (args: readonly string[]) => Promise<DockerResult | null>, signal?: AbortSignal): Promise<number | null> {
    const install = this.#context.installId;
    const probe = `bbbox-disk-probe-${randomBytes(6).toString("hex")}`;
    const args = [
      "container", "run", "--rm", "--pull", "never", "--network", "none",
      "--name", probe,
      "--label", `${LABELS.backend}=docker`,
      "--label", `${LABELS.install}=${install}`,
      "--label", `${LABELS.doctorProbe}=${install}`,
      "--entrypoint", "/bin/sh", "--volume", `${volume}:/from:ro`, image, "-c", "du -sk /from",
    ];
    try {
      const du = await measure(args);
      if (!du) return null;
      if (du.timedOut) await this.#cli.run(["container", "rm", "--force", probe], { timeoutMs: 30_000, signal });
      const kib = du.exitCode === 0 ? Number(du.stdout.trim().split(/\s+/)[0]) : Number.NaN;
      return Number.isFinite(kib) ? kib : null;
    } catch (error) {
      if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
      return null;
    }
  }

  #attachCheckApplies(): boolean {
    if (this.hostOs !== "windows") return false;
    if (this.#config.machine) return Boolean(this.#context.machines?.dockerProbe);
    const tcp = this.#config.host ? endpointOf(this.#config.host) : null;
    return Boolean(tcp && "host" in tcp && isLocalhost(tcp.host));
  }

  #sshCheckApplies(): boolean {
    if (!this.#cli.host?.startsWith("ssh://") || process.platform === "win32") return false;
    try {
      new URL(this.#cli.host);
      return true;
    } catch {
      return false;
    }
  }

  #checkOneBackend(push: (id: CheckId, name: string, status: DoctorCheck["status"], detail: string, fix?: string | null) => void): void {
    const sharing = this.#share ? backendsOn(this.#share, this.#daemonNow()).filter((id) => id !== this.id) : [];
    if (!sharing.length) return;
    const refused = this.#otherBackendOnDaemon();
    const fix = "Remove the other backend in BB Box's settings, or point it at another Docker host.";
    if (refused) {
      push("docker.one-backend", "One backend for this daemon", "warn", `${this.label} reaches the same Docker daemon as the backend ${refused}, so ${PRODUCT} places no GPU box through it, as two backends on one daemon would each count only their own boxes on its cards. Boxes with no GPU are made as usual.`, fix);
      return;
    }
    push("docker.one-backend", "One backend for this daemon", "warn", `The ${sharing.length === 1 ? "backend" : "backends"} ${listOf(sharing)} ${sharing.length === 1 ? "reaches" : "reach"} the same Docker daemon as this one, so ${PRODUCT} places GPU boxes there through this one alone.`, fix);
  }

  async #checkCards(state: HostState, push: (id: CheckId, name: string, status: DoctorCheck["status"], detail: string, fix?: string | null) => void, signal?: AbortSignal): Promise<void> {
    const { info } = state;
    const fix = "Install the NVIDIA Container Toolkit and generate its CDI spec (setup/docker/README.md), or turn off GPU boxes.";
    const cards = await this.#cardsOn(info, signal, 0);
    if (!cards.cards.length) {
      const why = cards.unread ? `lists cards as CDI devices, but ${PRODUCT} could not read them: ${cards.unread}` : "lists no NVIDIA card as a CDI device";
      push("docker.gpus", "GPUs", "fail", `${info.name} ${why}, so no box there can have a GPU.`, fix);
      return;
    }
    const holders = await this.#holders(state, cards);
    const listed = cards.cards.map((card) => `${cardName(card)}${card.model ? `, ${card.model}` : ""}${card.totalMiB !== null ? `, ${Math.round(card.totalMiB / 1024)} GiB` : ""}${card.freeMiB !== null ? `, ${card.freeMiB} MiB free when read` : ""}`).join("; ");
    const one = cards.oneDeviceForEveryCard ? ` Docker gives them as one device, ${ALL_CARDS_DEVICE}, as in WSL.` : "";
    const reach = reachWords(info.name, this.#config.docker && !info.rootless, cards.oneDeviceForEveryCard);
    const unread = cards.unread ? ` ${PRODUCT} could not read them just now (${cards.unread}), so it names them as last read and their free memory is not known: no box gets a whole card until it can read them.` : "";
    const facts = `${cards.cards.length} NVIDIA card${cards.cards.length === 1 ? "" : "s"} as CDI devices (${listed}), up to ${this.#config.boxesPerCard} boxes each.${one}${reach ? ` ${reach}` : ""}${unread}`;
    const others = holders.filter((holder) => holder.otherInstall);
    const lost = wholeHoldersOnNoCard(holders, cards.cards);
    const lostNames = listOf(lost.map((holder) => holderName(holder, new Map(), { to: "agent", threadId: null })));
    const fixes = [
      lost.length ? `Release ${lostNames}, or give ${info.name} ${lost.length === 1 ? "its card" : "their cards"} back.` : null,
      others.length ? "Give each install its own Docker host for GPU boxes, or switch none of them between shared and whole." : null,
      unread ? `Check that nvidia-smi answers in a container given the cards on ${info.name}: docker run --rm --device ${info.allGpus ? ALL_CARDS_DEVICE : (info.gpus[0] ?? ALL_CARDS_DEVICE)} <a box image> nvidia-smi -L.` : null,
    ].filter((fix): fix is string => fix !== null);
    if (fixes.length) {
      const otherWords = others.length ? ` Another install's GPU boxes are on ${info.name}: ${listOf(others.map((holder) => holder.name))}. ${PRODUCT} counts them on their cards, but sees the GPU part they were made with, not a later switch, and they see this install's boxes the same way.` : "";
      const lostWords = lost.length ? ` ${lostNames} ${lost.length === 1 ? "holds" : "hold"} a card whole that ${PRODUCT} cannot match to a card it reads now, so it places no GPU box on ${info.name} until it can.` : "";
      push("docker.gpus", "GPUs", lost.length ? "fail" : "warn", `${facts}${otherWords}${lostWords}`, fixes.join(" "));
    } else {
      push("docker.gpus", "GPUs", "ok", facts);
    }
    for (const audit of auditCards(cards.cards, holders, this.#config.boxesPerCard)) {
      const card = audit.card;
      const named = (list: readonly CardHolder[]) => listOf(list.map((holder) => holderName(holder, new Map(), { to: "agent", threadId: null })));
      const label = card.index === null ? cudaVisible(card.uuid) : String(card.index);
      if (audit.whole.length) {
        const clean = audit.whole.length === 1 && !audit.others.length;
        push(
          `gpu.${card.uuid}.whole`,
          `GPU ${label} whole`,
          clean ? "ok" : "fail",
          clean ? `${capitalise(cardName(card))} is ${named(audit.whole)}'s whole card, with no other box on it.` : `${capitalise(cardName(card))} is held whole by ${named(audit.whole)}, and ${named(audit.holders.filter((holder) => !audit.whole.includes(holder) || audit.whole.length > 1))} ${audit.holders.length - 1 === 1 ? "is" : "are"} on it too: a placement went wrong.`,
          clean ? null : "Release the boxes that should not be on the card, or switch the whole box to shared.",
        );
      }
      if (audit.over) {
        push(
          `gpu.${card.uuid}.limit`,
          `GPU ${label} boxes`,
          "warn",
          `${capitalise(cardName(card))} has ${audit.holders.length} boxes, ${audit.over} over the limit of ${this.#config.boxesPerCard}: ${named(audit.holders)}. They keep running; no new box goes on ${cardName(card)} until it has room.`,
          `Release boxes on the card, or raise the boxes per card in ${PRODUCT}'s Docker settings.`,
        );
      }
    }
  }

  // The host's side.

  async #checkBoxSandbox(ref: string, profile: string, signal?: AbortSignal): Promise<void> {
    try {
      await probeCodexSandboxBox(this.#cli, ref, profile, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new AudienceError(
        `${message(error)} ${CODEX_SANDBOX_FIX}`,
        agentMessageOf(error) ?? "The required Bubblewrap check did not confirm that the sandbox started.",
      );
    }
  }

  async #checkAppArmor(info: DockerInfo, push: (id: CheckId, name: string, status: DoctorCheck["status"], detail: string, fix?: string | null) => void, signal?: AbortSignal): Promise<void> {
    const name = "Programs in boxes under the host's AppArmor";
    if (!info.apparmor) {
      push("docker.apparmor", name, "ok", `${info.name} runs no AppArmor, so no profile of its own confines programs in boxes.`);
      return;
    }
    const image = this.#probeImage();
    if (!image) {
      push("docker.apparmor", name, "skipped", `Skipped until a box image is on the host, as ${PRODUCT} tries a setgid program in a container of it.`);
      return;
    }
    const probe = await this.#cli.run(
      ["container", "run", "--rm", "--pull", "never", "--network", "none", ...(this.#config.docker ? ["--privileged"] : []), image, ...SETGID_PROBE],
      { timeoutMs: 30_000, signal },
    );
    if (!refusedByAppArmor(probe)) {
      push("docker.apparmor", name, "ok", `Setgid programs in boxes on ${info.name}, as sudo runs, work under its AppArmor profiles.`);
      return;
    }
    push(
      "docker.apparmor",
      name,
      "warn",
      `${info.name} is itself a container, and its own AppArmor profile for unix_chkpwd cannot see into boxes, so sudo fails in them with "account validation failure", and unix_chkpwd with "cannot apply additional memory protection after relocation".`,
      `On ${info.name}, as root, disable that profile: ln -s /etc/apparmor.d/unix-chkpwd /etc/apparmor.d/disable/ && apparmor_parser -R /etc/apparmor.d/unix-chkpwd. Both last across a reboot. This only drops AppArmor's confinement of unix_chkpwd on ${info.name}; boxes need not be made again.`,
    );
  }

  async #checkLxcfs(
    info: DockerInfo,
    containers: readonly ContainerInfo[],
    push: (id: CheckId, name: string, status: DoctorCheck["status"], detail: string, fix?: string | null) => void,
    signal?: AbortSignal,
    canContinue?: () => boolean,
  ): Promise<void> {
    const name = "Memory and CPUs a box sees";
    const lxcfs = await this.#lxcfsOnHost(signal, true, canContinue);
    if (lxcfs === null) {
      push("docker.lxcfs", name, "skipped", `Skipped until a box image is on the host, as ${PRODUCT} looks for LXCFS from a container of it.`);
      return;
    }
    if (!lxcfs.serves) {
      const desktop = /Docker Desktop/i.test(info.operatingSystem);
      push(
        "docker.lxcfs",
        name,
        "warn",
        `${info.name} has no LXCFS, so in a box free, /proc/meminfo and /proc/cpuinfo say the host's memory and CPUs, though the box's limits hold.` +
          (desktop ? " Docker Desktop's VM cannot have LXCFS." : ""),
        desktop
          ? null
          : `Install LXCFS on ${info.name}, as root: apt install lxcfs, or the distribution's package, then systemctl enable --now lxcfs. Boxes made after see their own memory and CPUs; boxes made before keep the host's until they are made again. Reload LXCFS (systemctl reload lxcfs) rather than restart it, as a restart breaks the files of the boxes running. If ${info.name} is itself a container, LXCFS cannot run in it: it runs on the machine that runs the container, as Proxmox VE's does for its LXC containers, and ${PRODUCT} then uses the files it gives the container.`,
      );
      return;
    }
    const where = lxcfs.via === "host" ? `LXCFS on ${info.name}` : `the LXCFS of the machine that runs ${info.name}'s own container`;
    const mine = containers.filter((container) => container.lxcfs && ACTIVE.has(container.status) && container.labels[LABELS.install] === this.#context.installId);
    const broken = (
      await Promise.all(
        mine.map(async (container) => {
          const read = await this.#cli.run(["exec", container.id, "head", "-c", "1", "/proc/meminfo"], { timeoutMs: 10_000, signal }).catch((error: unknown) => {
            if (signal?.aborted) throw error;
            return null;
          });
          return read && read.exitCode !== 0 && /Transport endpoint is not connected/i.test(read.stderr) ? container.labels[LABELS.name] || container.name : null;
        }),
      )
    ).filter((each): each is string => each !== null);
    if (broken.length) {
      push(
        "docker.lxcfs",
        name,
        "warn",
        `${where.charAt(0).toUpperCase()}${where.slice(1)} was restarted under running boxes, so in ${broken.join(", ")} free, /proc/meminfo and /proc/cpuinfo fail with "Transport endpoint is not connected".`,
        `Stop and start each of them, from the panel or with box_stop and box_start, to see its memory again. Reload LXCFS (systemctl reload lxcfs) rather than restart it.`,
      );
      return;
    }
    push("docker.lxcfs", name, "ok", `Boxes on ${info.name} see their own memory and CPUs through ${where}, in free, /proc/meminfo and /proc/cpuinfo.`);
  }

  #boxOf(guest: Guest): string | null {
    return typeof guest.data?.box === "string" ? guest.data.box : null;
  }

  #gone(guest: Guest): BackendError {
    return new BackendError("gone", `The container ${guest.ref} no longer exists on ${guest.host ?? this.#host}.`);
  }

  /**
   * The container `ref` when its labels name this install and the box, or
   * null. Without a box ID, the box its labels name must be the one its name
   * gives.
   */
  async #owned(ref: string, boxId: string | null, signal?: AbortSignal, forRemoval = false): Promise<ContainerInfo | null> {
    const found = forRemoval ? await this.#cli.inspectForRemoval(ref, signal) : (await this.#cli.inspect([ref], signal))[0];
    if (!found?.id) return null;
    const labels = found.labels;
    if (labels[LABELS.backend] !== "docker" || labels[LABELS.install] !== this.#context.installId) return null;
    const box = labels[LABELS.box];
    if (!box || (boxId !== null ? box !== boxId : !isBoxContainerName(containerName(box), found.name))) return null;
    return found;
  }

  /** Removes the box's container and its volumes, if it is this install's and the box's. */
  async #remove(
    ref: string,
    boxId: string | null,
    signal?: AbortSignal,
    home: "keep" | "delete" = "delete",
    options: { readonly removeDockerData?: boolean; readonly canDeleteHome?: () => Promise<boolean>; readonly guestData?: Guest["data"]; readonly guestHomeVolume?: string | null } = {},
  ): Promise<string | null> {
    const found = await this.#owned(ref, boxId, signal, true);
    const boxOfFound = boxId ?? found?.labels[LABELS.box] ?? null;
    if (!boxOfFound) return found?.id ?? null;
    const old = isHomeClaimName(ref) ? null : await this.#owned(parkedName(ref), boxOfFound, signal, true);
    const vols = boxVolumesOf({
      ref: found?.name ?? ref,
      boxId: boxOfFound,
      labels: found?.labels,
      data: options.guestData,
      homeVolume: found?.homeVolume ?? options.guestHomeVolume ?? null,
    });
    if (found) {
      const result = await this.#cli.run(["container", "rm", "--force", "--volumes", found.id], { timeoutMs: 120_000, signal });
      if (result.exitCode !== 0 && !NO_SUCH.test(result.stderr) && !/already in progress/i.test(result.stderr)) {
        throw this.#cli.error("docker container rm", result);
      }
    }
    if (old) await this.#dropRebuildContainer(old.id, signal);

    const mayDeleteStorage = options.canDeleteHome ? await options.canDeleteHome() : true;
    const knownHome = found?.homeVolume ?? options.guestHomeVolume ?? (vols.keptHomeRef ? vols.homeVolume : null);
    const homeDeleted =
      mayDeleteStorage && home === "delete" && knownHome
        ? await this.#dropHomeVolume(knownHome, vols.homeBoxId ?? boxOfFound, boxOfFound, signal)
        : true;
    if (mayDeleteStorage && options.removeDockerData !== false && homeDeleted) {
      const ownContainerRef = isHomeClaimName(found?.name ?? ref) ? containerName(boxOfFound) : (found?.name ?? ref);
      await this.#removeLabelledVolumes(ownContainerRef, signal, boxOfFound);
      if (home === "delete") {
        const mountedDocker = found?.dockerDataVolume ?? null;
        const externalDocker =
          mountedDocker && mountedDocker !== boxVolumeName(ownContainerRef)
            ? mountedDocker
            : vols.dockerVolume && vols.dockerVolumeOf && vols.dockerVolumeOf !== ownContainerRef
              ? vols.dockerVolume
              : null;
        if (externalDocker) {
          const dockerLabels = await this.#dockerVolumeLabels(externalDocker, signal);
          const ownerOfVolume = dockerLabels?.[VOLUME_OF];
          if (
            dockerLabels &&
            dockerLabels[LABELS.install] === this.#context.installId &&
            ownerOfVolume &&
            (ownerOfVolume === vols.dockerVolumeOf || ownerOfVolume === ownContainerRef)
          ) {
            await this.#dropDockerVolumeIfUnused(externalDocker, ownerOfVolume, signal, dockerLabels, "waited-for", boxOfFound);
          }
        }
      }
    }
    if (mayDeleteStorage && home === "delete" && !knownHome) {
      await this.#dropHomeVolume(homeVolumeName(boxOfFound), vols.homeBoxId ?? boxOfFound, boxOfFound, signal);
    }
    return found?.id ?? old?.id ?? null;
  }

  async #ensureDockerVolume(containerName: string, volume: string, signal: AbortSignal, homeBoxId?: string | null): Promise<boolean> {
    const labels = await this.#dockerVolumeLabels(volume, signal);
    if (labels) {
      this.#requireOwnVolume(volume, containerName, labels);
      return false;
    }

    const made = await this.#cli.run([...dockerVolumeCreateArgs(volume, containerName, this.#context.installId, homeBoxId)], { timeoutMs: 60_000, signal });
    if (made.exitCode !== 0) throw this.#cli.error("docker volume create", made);

    const again = await this.#dockerVolumeLabels(volume, signal);
    if (!again) throw new Error(`The Docker volume ${volume} disappeared after creation. Make the box again.`);
    this.#requireOwnVolume(volume, containerName, again);
    return true;
  }

  #isOwnHome(boxId: string, labels: Readonly<Record<string, string>>): boolean {
    return labels[LABELS.box] === boxId && labels[LABELS.install] === this.#context.installId && labels[HOME_LABEL] === "true";
  }

  async #ownedHomeVolume(container: ContainerInfo, boxId: string | null, signal?: AbortSignal): Promise<string | null> {
    const vols = boxVolumesOf({ ref: container.name, boxId, labels: container.labels, homeVolume: container.homeVolume });
    if (!vols.homeBoxId || !container.homeVolume || container.homeVolume !== vols.homeVolume) return null;
    const labels = await this.#dockerVolumeLabels(container.homeVolume, signal);
    return labels && this.#isOwnHome(vols.homeBoxId, labels) ? container.homeVolume : null;
  }

  #requireOwnHome(volume: string, boxId: string, labels: Readonly<Record<string, string>>): void {
    if (this.#isOwnHome(boxId, labels)) return;
    throw new Error(`The Docker volume ${volume} on ${this.#host} is not labelled as box ${boxId}'s home, so ${PRODUCT} left it alone.`);
  }

  async #ensureHomeVolume(boxId: string, volume: string, signal: AbortSignal): Promise<boolean> {
    const labels = await this.#dockerVolumeLabels(volume, signal);
    if (labels) {
      this.#requireOwnHome(volume, boxId, labels);
      return false;
    }
    const made = await this.#cli.run([...homeVolumeCreateArgs(volume, boxId, this.#context.installId)], { timeoutMs: 60_000, signal });
    if (made.exitCode !== 0) throw this.#cli.error("docker volume create", made);
    const again = await this.#dockerVolumeLabels(volume, signal);
    if (!again) throw new Error(`The Docker volume ${volume} disappeared after creation.`);
    this.#requireOwnHome(volume, boxId, again);
    await this.#context.storage.set(`home-seen/${containerName(boxId)}`, true).catch(() => undefined);
    return true;
  }

  async #heldByAnotherOwnBox(volume: string, releasingBoxId: string, signal?: AbortSignal): Promise<boolean> {
    const holders = await containersMountingVolume(this.#cli, volume, signal).catch(() => []);
    if (!holders.length) return false;
    const inspected = await this.#cli.inspect(holders.map((each) => each.id || each.name), signal).catch(() => []);
    return inspected.some(
      (container) =>
        container.labels[LABELS.backend] === "docker" &&
        container.labels[LABELS.install] === this.#context.installId &&
        ((Boolean(container.labels[LABELS.box]) && container.labels[LABELS.box] !== releasingBoxId) ||
          container.labels[LABELS.homeProbe] === this.#context.installId),
    );
  }

  async #dropHomeVolume(volume: string, homeBoxId: string, releasingBoxId: string, signal?: AbortSignal): Promise<boolean> {
    const labels = await this.#dockerVolumeLabels(volume, signal);
    if (!labels) return true;
    if (!this.#isOwnHome(homeBoxId, labels)) return true;
    const result = await this.#cli.run(["volume", "rm", volume], { timeoutMs: 60_000, signal });
    if (result.exitCode === 0 || /no such volume/i.test(result.stderr)) return true;
    if (VOLUME_IN_USE.test(result.stderr)) {
      if (await this.#heldByAnotherOwnBox(volume, releasingBoxId, signal)) return false;
      const holders = await this.homeVolumeHolders(volume, signal).catch(() => []);
      if (holders.length) throw new Error(`Could not delete home volume ${volume} on ${this.#host}: volume is in use by ${holders.join(", ")}.`);
    }
    throw this.#cli.error("docker volume rm", result);
  }

  #requireOwnVolume(volume: string, containerName: string, labels: Readonly<Record<string, string>>): void {
    if (labels[VOLUME_OF] === containerName && labels[LABELS.install] === this.#context.installId) return;
    throw new Error(
      `The Docker volume ${volume} on ${this.#host} is not labelled as ${containerName}'s, so ${PRODUCT} left it alone. Make the box again to use a new volume name.`,
    );
  }

  async #dockerVolumeLabels(volume: string, signal?: AbortSignal): Promise<Record<string, string> | null> {
    const result = await this.#cli.run(["volume", "inspect", "--format", "{{json .Labels}}", volume], { timeoutMs: 30_000, signal });
    if (result.exitCode !== 0) {
      if (/no such volume/i.test(result.stderr)) return null;
      throw this.#cli.error("docker volume inspect", result);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout.trim() || "null");
    } catch {
      throw new Error(`docker volume inspect of ${volume} on ${this.#host} did not return labels.`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    const labels: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) if (typeof value === "string") labels[key] = value;
    return labels;
  }

  async #dropDockerVolumeIfUnused(volume: string, containerName: string, signal?: AbortSignal, knownLabels?: Readonly<Record<string, string>>, lateCopies: LateCopies = "waited-for", releasingBoxId?: string): Promise<void> {
    const fence = await this.#copies.fenceOf(volume);
    if (fence) return this.#dropVolumeACopyMayFill(volume, containerName, fence, lateCopies, signal);

    const labels = knownLabels ?? await this.#dockerVolumeLabels(volume, signal);
    if (!labels) return;
    this.#requireOwnVolume(volume, containerName, labels);
    const result = await this.#cli.run(["volume", "rm", volume], { timeoutMs: 60_000, signal });
    if (result.exitCode === 0 || /no such volume/i.test(result.stderr)) return;
    if (VOLUME_IN_USE.test(result.stderr) && releasingBoxId && (await this.#heldByAnotherOwnBox(volume, releasingBoxId, signal))) return;
    const heldByACopy = VOLUME_IN_USE.test(result.stderr) && (await this.#copies.removeCopiesInto(volume, signal)).size > 0;
    if (heldByACopy) return this.#removeVolumeOnceFree(volume, containerName, signal);
    throw this.#cli.error("docker volume rm", result);
  }

  async #removeVolumeOnceFree(volume: string, containerName: string, signal?: AbortSignal): Promise<void> {
    for (let tries = 1; ; tries++) {
      const inUse = await this.#removeVolumeOrSayInUse(volume, containerName, signal);
      if (!inUse) return;
      if (tries >= VOLUME_IN_USE_TRIES) throw this.#cli.error("docker volume rm", inUse);
      await pause(VOLUME_IN_USE_PAUSE_MS, undefined, { signal });
    }
  }

  async #dropVolumeACopyMayFill(volume: string, containerName: string, fence: CopyFence, lateCopies: LateCopies, signal?: AbortSignal): Promise<void> {
    const removedOps = new Set<string>();
    let inUseTries = 0;
    for (;;) {
      for (const op of await this.#copies.removeCopiesInto(volume, signal)) removedOps.add(op);
      const inUse = await this.#removeVolumeOrSayInUse(volume, containerName, signal);
      if (inUse) {
        if (++inUseTries >= VOLUME_IN_USE_TRIES) throw this.#cli.error("docker volume rm", inUse);
        await pause(VOLUME_IN_USE_PAUSE_MS, undefined, { signal });
        continue;
      }

      if (!this.#copies.mayStillAppear(fence, removedOps)) return this.#copies.settle(fence);
      if (lateCopies === "left-to-maintenance") return;
      await pause(LATE_COPY_POLL_MS, undefined, { signal });
    }
  }

  async #removeVolumeOrSayInUse(volume: string, containerName: string, signal?: AbortSignal): Promise<DockerResult | null> {
    const labels = await this.#dockerVolumeLabels(volume, signal);
    if (!labels) return null;
    const madeAgainByCopy = !Object.keys(labels).length;
    if (!madeAgainByCopy) this.#requireOwnVolume(volume, containerName, labels);

    const result = await this.#cli.run(["volume", "rm", volume], { timeoutMs: 60_000, signal });
    if (result.exitCode === 0 || /no such volume/i.test(result.stderr)) return null;
    if (VOLUME_IN_USE.test(result.stderr)) return result;
    throw this.#cli.error("docker volume rm", result);
  }

  async #dropVolumeMadeAgain(volume: string, signal?: AbortSignal): Promise<void> {
    const labels = await this.#dockerVolumeLabels(volume, signal);
    if (!labels || Object.keys(labels).length) return;
    const result = await this.#cli.run(["volume", "rm", volume], { timeoutMs: 60_000, signal });
    if (result.exitCode !== 0 && !/no such volume/i.test(result.stderr)) throw this.#cli.error("docker volume rm", result);
  }

  async #allVolumeNames(signal?: AbortSignal): Promise<ReadonlySet<string> | null> {
    try {
      const listed = await this.#cli.ok(["volume", "ls", "--format", "{{.Name}}"], { timeoutMs: 30_000, signal });
      return new Set(listed.split("\n").map((line) => line.trim()).filter(Boolean));
    } catch (error) {
      if (signal?.aborted) throw error;
      this.#context.logError("listing Docker volumes", error);
      return null;
    }
  }

  async #removeOrphanVolumes(state: HostState, signal?: AbortSignal): Promise<void> {
    if (this.#config.homeVolume) return;
    const listed = await this.#cli.ok(["volume", "ls", "--filter", `label=${LABELS.install}=${this.#context.installId}`, "--filter", `label=${VOLUME_OF}`, "--format", "{{.Name}}"], { timeoutMs: 30_000, signal });
    const making = new Set(state.placing.map((placing) => placing.name));
    const usedDockerVolumes = new Set<string>();
    for (const container of state.containers) {
      if (container.dockerDataVolume) usedDockerVolumes.add(container.dockerDataVolume);
      const labelled = container.labels[LABELS.dockerVolume];
      if (labelled) usedDockerVolumes.add(labelled);
    }
    let allVolumes: ReadonlySet<string> | null | undefined = undefined;
    for (const volume of listed.split("\n").map((name) => name.trim()).filter(Boolean)) {
      try {
        const labels = await this.#dockerVolumeLabels(volume, signal);
        const name = labels?.[VOLUME_OF];
        if (!name || labels?.[LABELS.install] !== this.#context.installId || making.has(name)) continue;
        if (labels[LABELS.homeBox]) continue;
        const containers = await this.#cli.inspect([name, parkedName(name)], signal);
        if (containers.length) continue;
        if (usedDockerVolumes.has(volume)) continue;
        const seenKeys = await this.#context.storage.list("home-seen/");
        if (seenKeys.some((key) => isBoxContainerName(key.slice("home-seen/".length), name))) continue;
        if (allVolumes === undefined) allVolumes = await this.#allVolumeNames(signal);
        if (allVolumes === null) continue;
        const hasAnyHomeNamed = [...allVolumes].some((each) => each.endsWith("-home") && isBoxContainerName(each.slice(0, -"-home".length), name));
        if (hasAnyHomeNamed) continue;
        await this.#dropDockerVolumeIfUnused(volume, name, signal, labels, "left-to-maintenance");
      } catch (error) {
        this.#context.logError(`removing orphan Docker volume ${volume}`, error);
      }
    }
  }

  async #removeLabelledVolumes(containerName: string, signal?: AbortSignal, releasingBoxId?: string): Promise<void> {
    const listed = await this.#cli.run([...dockerVolumesOfArgs(containerName, this.#context.installId)], { timeoutMs: 30_000, signal });
    if (listed.exitCode !== 0) throw this.#cli.error("docker volume ls", listed);

    const names = listed.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((name) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name));
    for (const name of names) await this.#dropDockerVolumeIfUnused(name, containerName, signal, undefined, "waited-for", releasingBoxId);

    const copiedInto = boxVolumeName(containerName);
    if (!names.includes(copiedInto) && await this.#copies.fenceOf(copiedInto)) await this.#dropDockerVolumeIfUnused(copiedInto, containerName, signal, undefined, "waited-for", releasingBoxId);
  }

  /** The network bb-box keeps its boxes on, made the first time, on which they cannot reach each other. */
  async #network(signal?: AbortSignal): Promise<void> {
    const network = this.#config.network;
    const found = await this.#cli.run(["network", "inspect", "--format", "{{.Name}}", network], { timeoutMs: 30_000, signal });
    if (found.exitCode === 0) return;
    if (!/No such network|not found/i.test(found.stderr)) throw this.#cli.error("docker network inspect", found);
    const made = await this.#cli.run(
      ["network", "create", "--label", `${LABELS.backend}=docker`, "--opt", "com.docker.network.bridge.enable_icc=false", network],
      { timeoutMs: 60_000, signal },
    );
    if (made.exitCode !== 0 && !/already exists/i.test(made.stderr)) throw this.#cli.error("docker network create", made);
  }

  /**
   * Makes the box's container, labelled with its owner from the first write.
   * When a container of that name is there already, it goes on with it if it
   * is this box's, as after a restart, and fails if not. Returns the GPU the
   * container has.
   */
  async #create(
    box: BoxIdentity,
    image: string,
    made: MadeGpu,
    cpus: CpuList | null,
    lxcfs: LxcfsOnHost | null,
    signal: AbortSignal,
    own: {
      readonly name?: string;
      readonly claimName?: string;
      readonly claimProcessId?: string | null;
      readonly home?: boolean;
      readonly homeVolume?: string;
      readonly homeBoxId?: string;
      readonly homeCreatedAt?: string | null;
      readonly homeVolumeNoCopy?: boolean;
      readonly dockerVolume?: string;
      readonly createDockerVolume?: string;
      readonly dockerVolumeOf?: string;
      readonly dockerCreatedAt?: string | null;
      readonly privileged?: boolean;
      readonly rebuild?: BoxContainerSettings["rebuild"];
      readonly verifyAfterCreate?: () => Promise<void>;
      readonly onContainer?: (id: string) => void;
    } = {},
  ): Promise<MadeGpu> {
    const finalName = own.name ?? containerName(box.boxId);
    const createName = own.claimName ?? finalName;
    const { gpu, card, part } = made;
    if (box.kind === "linux-desktop" && gpu) await this.#readGpuBusId(signal);

    if (own.claimName) {
      const alreadyRenamed = await this.#owned(finalName, box.boxId, signal);
      if (alreadyRenamed) {
        if (alreadyRenamed.status === "created") {
          await verifyVolumesAfterCreate(
            this.#cli,
            this.#host,
            this.#context.installId,
            {
              homeVolume: own.homeVolume!,
              homeBoxId: own.homeBoxId ?? box.boxId,
              homeCreatedAt: null,
              dockerVolume: own.dockerVolume ?? null,
              dockerVolumeOf: own.dockerVolumeOf ?? null,
              dockerCreatedAt: null,
            },
            alreadyRenamed,
            signal,
          );
          await requireVolumesUnmounted(this.#cli, this.#host, this.#context.installId, own.homeVolume!, own.dockerVolume ?? null, alreadyRenamed.id, signal);
          await own.verifyAfterCreate?.();
          own.onContainer?.(alreadyRenamed.id);
        }
        const foundGpu = alreadyRenamed.labels[LABELS.gpu] ?? null;
        const foundCard = foundGpu ? (alreadyRenamed.labels[LABELS.gpuCard] ?? deviceCard(foundGpu)) : null;
        return { gpu: foundGpu, card: foundCard, part: foundCard ? partOfLabel(alreadyRenamed.labels[LABELS.gpuPart]) : "none" };
      }
      const existingClaim = await this.#owned(createName, box.boxId, signal);
      if (existingClaim && existingClaim.status === "created") {
        await verifyVolumesAfterCreate(
          this.#cli,
          this.#host,
          this.#context.installId,
          {
            homeVolume: own.homeVolume!,
            homeBoxId: own.homeBoxId ?? box.boxId,
            homeCreatedAt: own.homeCreatedAt ?? null,
            dockerVolume: own.dockerVolume ?? null,
            dockerVolumeOf: own.dockerVolumeOf ?? null,
            dockerCreatedAt: own.dockerCreatedAt ?? null,
          },
          existingClaim,
          signal,
        );
        await requireVolumesUnmounted(this.#cli, this.#host, this.#context.installId, own.homeVolume!, own.dockerVolume ?? null, existingClaim.id, signal);
        await own.verifyAfterCreate?.();
        await this.#cli.ok(["container", "rename", existingClaim.id, finalName], { timeoutMs: 60_000, signal });
        own.onContainer?.(existingClaim.id);
        const foundGpu = existingClaim.labels[LABELS.gpu] ?? null;
        const foundCard = foundGpu ? (existingClaim.labels[LABELS.gpuCard] ?? deviceCard(foundGpu)) : null;
        return { gpu: foundGpu, card: foundCard, part: foundCard ? partOfLabel(existingClaim.labels[LABELS.gpuPart]) : "none" };
      }
    }

    const privileged = own.privileged ?? this.#privileged(box.kind);
    const dockerVolume = own.dockerVolume ?? own.createDockerVolume ?? (privileged ? boxVolumeName(finalName) : null);
    const dockerVolumeOf = own.dockerVolumeOf ?? finalName;
    const createdVolume = dockerVolume && !own.dockerVolume ? await this.#ensureDockerVolume(dockerVolumeOf, dockerVolume, signal, own.homeBoxId ?? null) : false;
    const homeVolume = own.homeVolume ?? ((own.home ?? this.#config.homeVolume) ? homeVolumeName(box.boxId) : null);
    const createdHome = homeVolume && !own.homeVolume ? await this.#ensureHomeVolume(box.boxId, homeVolume, signal).catch(async (error) => {
      if (createdVolume && dockerVolume) await this.#dropDockerVolumeIfUnused(dockerVolume, dockerVolumeOf, signal);
      throw error;
    }) : false;
    const result = await this.#cli.run(
      createArgs({
        box,
        installId: this.#context.installId,
        name: createName,
        image,
        dockerVolume,
        dockerVolumeOf,
        homeVolume,
        homeBoxId: own.homeBoxId ?? null,
        homeVolumeNoCopy: own.homeVolumeNoCopy === true,
        claimProcessId: own.claimName ? (own.claimProcessId ?? null) : null,
        placement: { gpu, card, part, cpus },
        lxcfs,
        privileged,
        codexSandbox: this.#config.codexSandbox,
        network: this.#config.network,
        firstStart: "runs-its-services",
        fromSnapshot: null,
        rebuild: own.rebuild,
      }),
      { timeoutMs: 120_000, signal },
    );
    if (result.exitCode === 0) {
      if (own.claimName) {
        const created = await this.#owned(createName, box.boxId, signal);
        if (!created) {
          if (createdVolume && dockerVolume) await this.#dropDockerVolumeIfUnused(dockerVolume, dockerVolumeOf, signal);
          throw new Error(`The container ${createName} disappeared on ${this.#host} before it could be renamed.`);
        }
        try {
          await verifyVolumesAfterCreate(
            this.#cli,
            this.#host,
            this.#context.installId,
            {
              homeVolume: homeVolume!,
              homeBoxId: own.homeBoxId ?? box.boxId,
              homeCreatedAt: own.homeCreatedAt ?? null,
              dockerVolume: own.dockerVolume ?? null,
              dockerVolumeOf: own.dockerVolumeOf ?? null,
              dockerCreatedAt: own.dockerCreatedAt ?? null,
            },
            created,
            signal,
          );
          await requireVolumesUnmounted(this.#cli, this.#host, this.#context.installId, homeVolume!, own.dockerVolume ?? null, created.id, signal);
          await own.verifyAfterCreate?.();
          await this.#cli.ok(["container", "rename", created.id, finalName], { timeoutMs: 60_000, signal });
          own.onContainer?.(created.id);
        } catch (error) {
          const removed = await removeUnstartedContainer(this.#cli, created.id);
          if (removed === "failed" && error instanceof Error) {
            (error as Error & { guestKept?: boolean }).guestKept = true;
          }
          if (removed === "removed" && createdVolume && dockerVolume) {
            await this.#dropDockerVolumeIfUnused(dockerVolume, dockerVolumeOf).catch(() => undefined);
          }
          throw error;
        }
      }
      return made;
    }

    if (createdVolume && dockerVolume) await this.#dropDockerVolumeIfUnused(dockerVolume, dockerVolumeOf, signal);
    if (createdHome) await this.#dropHomeVolume(homeVolume!, box.boxId, box.boxId, signal);
    if (/Conflict|already in use/i.test(result.stderr)) {
      if (own.claimName) {
        const fact = `Home volume ${homeVolume} on ${this.#host} is already being attached by container ${createName}.`;
        throw new KeptHomeRefusal("home_in_use", `${fact} It clears when that attach finishes, or at the next sweep (within 3 minutes) if it stopped.`, fact);
      }
      const found = await this.#owned(finalName, box.boxId, signal);
      if (!found) throw new Error(`The container ${finalName} on ${this.#host} belongs to another box, so ${PRODUCT} left it alone.`);
      if (own.rebuild && found.labels[REBUILD_ATTEMPT_LABEL] !== own.rebuild.attempt) throw this.#cli.error("docker container create", result);
      await requireMatchingCodexSandbox(this.#cli, found, this.#config.codexSandbox, signal);
      const foundGpu = found.labels[LABELS.gpu] ?? null;
      const foundCard = foundGpu ? (found.labels[LABELS.gpuCard] ?? deviceCard(foundGpu)) : null;
      return { gpu: foundGpu, card: foundCard, part: foundCard ? partOfLabel(found.labels[LABELS.gpuPart]) : "none" };
    }
    if (/No such image/i.test(result.stderr)) {
      const building = dockerImageBuilding(this.#config.machine, image);
      throw new Error(
        building
          ? `${this.#host} has no image ${image} yet. ${PRODUCT} is still building it.`
          : `${this.#host} has no image ${image}, and ${PRODUCT} never pulls one. Build it with setup/docker/build.sh (setup/docker/README.md).`,
      );
    }
    await throwIfSeccompBom(this.#cli, this.#config.codexSandbox, signal);
    throw this.#cli.error("docker container create", result);
  }

  /** An image's labels, or null when the host has no such image. */
  async #imageLabels(ref: string, signal?: AbortSignal): Promise<(Record<string, unknown> & { readonly [SIZE]?: number | null; readonly [BUILT_BY_BB_BOX]: boolean }) | null> {
    const result = await this.#cli.run(["image", "inspect", "--format", IMAGE_FORMAT, ref], { timeoutMs: 30_000, signal });
    if (result.exitCode !== 0) {
      if (/No such image|not found|No such object/i.test(result.stderr) || !result.stderr.trim()) return null;
      throw this.#cli.error("docker image inspect", result);
    }
    const { labels, sizeBytes, contents } = imageFacts(result.stdout.trim());
    return { ...labels, [SIZE]: sizeBytes, [BUILT_BY_BB_BOX]: builtByBbBox(ref, labels, contents) };
  }

  #imageBuild(ref: string, kind: string, image: string, labels: Record<string, unknown> & { readonly [SIZE]?: number | null }, current: boolean): ImageBuild {
    const record = withSize(recordFromJson(labels[LABELS.imageRecord]), labels[SIZE] ?? null);
    return { ref, image, kind, build: record?.build ?? null, record, current };
  }

  async #customImageBuild(ref: string, kind: string, labels: Record<string, unknown>, signal?: AbortSignal): Promise<ImageBuild> {
    const id = (await this.#cli.ok(["image", "inspect", "--format", "{{.Id}}", ref], { timeoutMs: 30_000, signal })).trim();
    const listed = this.#imageBuild(ref, kind, "standard", labels, true);
    const inherited = listed.build ? `${listed.build}+` : "";
    return { ...listed, build: `${inherited}${id.replace(/^sha256:/, "").slice(0, 12)}`, builtElsewhere: true };
  }

  #isCapturedTag(ref: string): boolean {
    return ref.startsWith("bbbox-image/");
  }

  #isRefreshTag(ref: string): boolean {
    return DOCKER_KINDS.some((kind) => this.#config.images[kind] && ref.startsWith(`${this.#config.images[kind]!.replace(/:[^:/]*$/, "")}:refresh-`));
  }

  /** The configured images and their refresh builds, as standard builds, and this install's captured images and image boxes. */
  async #imageList(signal?: AbortSignal): Promise<{ builds: ImageBuild[]; boxes: string[] }> {
    await this.#cli.prepare(signal);
    const install = this.#context.installId;
    const builds: ImageBuild[] = [];
    for (const image of [...new Set(DOCKER_KINDS.map((kind) => this.#config.images[kind]))]) {
      if (!image) continue;
      const labels = await this.#imageLabels(image, signal);
      const kind = DOCKER_KINDS.find((candidate) => this.#config.images[candidate] === image)!;
      if (!labels) builds.push({ ref: image, image: "standard", kind, build: null, record: null, current: true });
      else if (labels[BUILT_BY_BB_BOX]) builds.push(this.#imageBuild(image, kind, "standard", labels, true));
      else builds.push(await this.#customImageBuild(image, kind, labels, signal));
    }
    builds.push(...(await this.#refreshBuilds(signal)));
    const listed = await this.#cli.ok(
      ["image", "ls", "--filter", `label=${LABELS.install}=${install}`, "--filter", `label=${LABELS.image}`, "--format", "{{.Repository}}:{{.Tag}}"],
      { timeoutMs: 30_000, signal },
    );
    for (const ref of listed.split("\n").map((line) => line.trim()).filter(Boolean)) {
      if (!this.#isCapturedTag(ref)) continue;
      const labels = await this.#imageLabels(ref, signal);
      const image = labels?.[LABELS.image];
      if (labels && typeof image === "string" && image && image !== "standard") {
        builds.push(this.#imageBuild(ref, String(labels[LABELS.kind] ?? ""), image, labels, false));
      }
    }
    const boxes = await this.#cli.list({ [LABELS.backend]: "docker", [LABELS.install]: install, [LABELS.imageBox]: install }, signal);
    return { builds, boxes: boxes.map((container) => container.name) };
  }

  async #refreshBuilds(signal?: AbortSignal): Promise<ImageBuild[]> {
    const kindOfRepository = new Map<string, DockerKind>();
    for (const kind of DOCKER_KINDS) {
      const image = this.#config.images[kind];
      const repository = image?.replace(/:[^:/]*$/, "");
      if (repository && !kindOfRepository.has(repository)) kindOfRepository.set(repository, kind);
    }
    const builds: ImageBuild[] = [];
    for (const [repository, kind] of kindOfRepository) {
      const listed = await this.#cli.ok(["image", "ls", "--filter", `reference=${repository}:refresh-*`, "--format", "{{.Repository}}:{{.Tag}}"], { timeoutMs: 30_000, signal });
      for (const ref of listed.split("\n").map((line) => line.trim()).filter(Boolean)) {
        const labels = await this.#imageLabels(ref, signal);
        if (labels) builds.push(this.#imageBuild(ref, kind, "standard", labels, false));
      }
    }
    return builds;
  }

  /** A container from a build's image, made as a box of its kind is, at its default size, labelled so that no sweep takes it. */
  async #imageBox(build: ImageBuild, label: string, signal: AbortSignal): Promise<ImageBox> {
    await this.#cli.prepare(signal);
    await this.#network(signal);
    const kind = this.#kind(build.kind);
    const name = `bbbox-image-${randomBytes(6).toString("hex")}`;
    const { cores, memoryMiB } = this.#context.kind(build.kind).defaultSize;
    const privileged = this.#privileged(build.kind);
    const args = createArgs({
      imageBox: true,
      name,
      image: build.ref,
      installId: this.#context.installId,
      kind: build.kind,
      label,
      cores,
      memoryMiB,
      privileged,
      codexSandbox: this.#config.codexSandbox,
      network: this.#config.network,
    });
    try {
      const created = await this.#cli.run(args, { timeoutMs: 120_000, signal });
      if (created.exitCode !== 0) {
        await throwIfSeccompBom(this.#cli, this.#config.codexSandbox, signal);
        throw this.#cli.error("docker container create", created);
      }
      await this.#cli.ok(["container", "start", name], { timeoutMs: 120_000, signal });
      await this.#ready(name, this.#options.readyTimeoutMs ?? kind.readyTimeoutMs, signal);
      if (this.#config.codexSandbox) await this.#checkBoxSandbox(name, this.#config.codexSandbox.apparmor, signal);
      return { ref: name, command: new DockerTransport(this.#cli, name) };
    } catch (error) {
      await this.#cli.run(["container", "rm", "--force", "--volumes", name], { timeoutMs: 120_000 }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Stops an image box and commits it as bbbox-image/<image>:<build>, with
   * its record in the image's labels; the container then goes. Docker is
   * off in the image, and the image-box label empty, so a box of it is a box.
   */
  async #capture(box: ImageBox, from: ImageBuild, image: string, signal: AbortSignal): Promise<ImageBuild> {
    const read = await box.command.run("cat /usr/share/bb-box/image.json", { timeoutMs: 15_000, signal, maxOutputBytes: 64 * 1024 });
    const record = read.exitCode === 0 ? recordFromJson(read.stdout.trim()) : null;
    if (!record) throw new Error(`Image box ${box.ref} has no image record in /usr/share/bb-box/image.json, which finalizing writes.`);
    const tag = `bbbox-image/${image}:${record.build.replace(/^build\./, "")}`;
    await this.#cli.ok(["container", "stop", "--time", "30", box.ref], { timeoutMs: 120_000, signal });
    const label = (key: string, value: string) => ["--change", `LABEL ${key}=${JSON.stringify(value)}`];
    await this.#cli.commit(
      [
        ...label(LABELS.imageRecord, JSON.stringify(record)),
        ...label(LABELS.image, image),
        ...label(LABELS.kind, from.kind),
        ...label(LABELS.imageBox, ""),
        "--change", "ENV BBBOX_DOCKERD=0",
        box.ref,
        tag,
      ],
      { timeoutMs: 30 * 60_000, signal },
    );
    await this.#cli.run(["container", "rm", "--force", "--volumes", box.ref], { timeoutMs: 120_000, signal });
    return { ref: tag, image, kind: from.kind, build: record.build, record, current: false };
  }

  /**
   * Moves a standard image's tag to a new build. The old image goes once no
   * container uses it: now if none does, else it stays, untagged, with them.
   */
  async #replaceImage(build: ImageBuild, current: ImageBuild, signal: AbortSignal): Promise<ImageBuild> {
    if (!current.current || build.current) throw new Error(`${current.ref} is not a configured image, or ${build.ref} is one.`);
    const old = await this.#standardImageAt(current.ref, signal);
    if (old === "custom") throw new Error(`The image ${current.ref} on ${this.#host} was replaced during its refresh by one ${PRODUCT} did not build, so ${PRODUCT} left it.`);
    await this.#cli.ok(["image", "tag", build.ref, current.ref], { timeoutMs: 60_000, signal });
    await this.#cli.ok(["image", "rm", build.ref], { timeoutMs: 60_000, signal });
    if (old && (await this.#hasNoNames(old.id, signal))) await this.#cli.run(["image", "rm", old.id], { timeoutMs: 120_000, signal });
    return { ...build, ref: current.ref, image: "standard", current: true };
  }

  async #standardImageAt(ref: string, signal?: AbortSignal): Promise<{ readonly id: string } | "custom" | null> {
    const read = await this.#cli.run(["image", "inspect", "--format", `{{.ID}} ${IMAGE_FORMAT}`, ref], { timeoutMs: 30_000, signal });
    if (read.exitCode !== 0) {
      if (NO_SUCH_IMAGE.test(read.stderr)) return null;
      throw this.#cli.error("docker image inspect", read);
    }
    const [id = ""] = read.stdout.split(" ", 1);
    const { labels, contents, readable } = imageFacts(read.stdout.slice(id.length + 1).trim());
    if (!id || !readable || read.stdoutTruncated) throw new Error(`${PRODUCT} could not read what the image ${ref} on ${this.#host} holds, so it left it.`);
    return builtByBbBox(ref, labels, contents) ? { id } : "custom";
  }

  async #hasNoNames(imageId: string, signal?: AbortSignal): Promise<boolean> {
    const tags = await this.#cli.run(["image", "inspect", "--format", "{{json .RepoTags}}", imageId], { timeoutMs: 30_000, signal });
    return tags.exitCode === 0 && ["[]", "null"].includes(tags.stdout.trim());
  }

  /** Removes an image box, a captured image or a refresh's build of this install's, and nothing else. */
  async #removeImage(ref: string, signal?: AbortSignal): Promise<void> {
    await this.#cli.prepare(signal);
    const install = this.#context.installId;
    const container = await this.#cli.inspectForRemoval(ref, signal);
    if (container) {
      if (container.labels[LABELS.imageBox] !== install) throw new Error(`The container ${ref} is not an image box of this install's, so ${PRODUCT} leaves it.`);
      await this.#cli.run(["container", "rm", "--force", "--volumes", container.id], { timeoutMs: 120_000, signal });
      return;
    }
    const labels = await this.#imageLabels(ref, signal);
    if (!labels) return;
    const configured = DOCKER_KINDS.some((kind) => this.#config.images[kind] === ref);
    const captured = labels[LABELS.install] === install && typeof labels[LABELS.image] === "string" && !!labels[LABELS.image] && labels[LABELS.image] !== "standard" && this.#isCapturedTag(ref);
    const refreshing = this.#isRefreshTag(ref);
    if (configured || !(captured || refreshing)) throw new Error(`The image ${ref} is not an image build of this install's, so ${PRODUCT} leaves it.`);
    await this.#cli.run(["image", "rm", ref], { timeoutMs: 120_000, signal });
  }

  /** A new build of a configured image, by setup/docker/build.sh from `setup`, under a tag of its own until it replaces the image. */
  async #buildStandard(current: ImageBuild, setup: string, options: { bbUrl: string | null; log: (line: string) => void; signal: AbortSignal }): Promise<ImageBuild> {
    const kind = DOCKER_KINDS.find((candidate) => this.#config.images[candidate] === current.ref);
    if (!kind || !current.current) throw new Error(`${current.ref} is not a configured image.`);
    const tag = `${current.ref.replace(/:[^:/]*$/, "")}:refresh-${Date.now().toString(36)}`;
    await this.#cli.prepare(options.signal);
    const env = { ...process.env, ...(this.#cli.host ? { DOCKER_HOST: this.#cli.host } : {}) };
    const args = [...(options.bbUrl ? ["--bb-url", options.bbUrl] : []), "--tag", tag, "--built-as", current.ref, BUILD_TARGET[kind]];
    const code = await (this.#options.script ?? runScript)(join(setup, "docker", "build.sh"), args, env, options.log, options.signal);
    if (code !== 0) {
      await this.#cli.run(["image", "rm", tag], { timeoutMs: 120_000 }).catch(() => undefined);
      throw new Error(`setup/docker/build.sh exited with ${code ?? "a signal"}.`);
    }
    const labels = await this.#imageLabels(tag, options.signal);
    if (!labels) throw new Error(`setup/docker/build.sh made no image ${tag}.`);
    return this.#imageBuild(tag, current.kind, "standard", labels, false);
  }

  async #attached(push: (id: CheckId, name: string, status: DoctorCheck["status"], detail: string, fix?: string | null) => void, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw signal.reason;
    if (this.#config.machine) {
      if (this.hostOs !== "windows") return;
      const probe = this.#context.machines?.dockerProbe;
      if (!probe) return;
      let answer: { endpoint: string; attached: boolean | null };
      try {
        answer = await probe(this.#config.machine, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        push("docker.attach", "Attached output", "fail", `An attached command on ${this.#host} failed: ${message(error)}`, MACHINE_ATTACH_FIX);
        return;
      }
      const named = answer.endpoint.includes("://") ? answer.endpoint : `tcp://${answer.endpoint}`;
      const tcp = endpointOf(named);
      if (!tcp || !("host" in tcp) || !isLocalhost(tcp.host)) return;
      const where = `${tcp.host}:${tcp.port}`;
      if (answer.attached === false) {
        push("docker.attach", "Attached output", "fail", forwarderReason(where), MACHINE_ATTACH_FIX);
        return;
      }
      push("docker.attach", "Attached output", "ok", `An attached command's output comes back from tcp://${where} on ${this.#host}.`);
      return;
    }
    const address = this.#config.host;
    const tcp = address ? endpointOf(address) : null;
    if (!tcp || !("host" in tcp) || !isLocalhost(tcp.host) || this.hostOs !== "windows") return;
    const where = `${tcp.host}:${tcp.port}`;
    let text = "";
    let failed: string | null = null;
    try {
      text = await readAfterHalfClose(tcp.port, tcp.host, ATTACH_PING);
    } catch (error) {
      if (signal?.aborted) throw error;
      failed = message(error);
    }
    if (text.trim()) {
      push("docker.attach", "Attached output", "ok", `An attached command's output comes back from tcp://${where}.`);
      return;
    }
    push(
      "docker.attach",
      "Attached output",
      "fail",
      failed ? `An attached command to tcp://${where} failed: ${failed}` : forwarderReason(where),
      "Set the Docker host to wsl://<distro>, as setup/docker-wsl does. dockerd stays on its unix socket.",
    );
  }

  /** Waits for the box's main process to say the box is up, in one `docker exec`. */
  async #ready(ref: string, timeoutMs: number, signal?: AbortSignal, file = READY_FILE): Promise<void> {
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    const script = `i=0; while [ ! -e ${file} ]; do i=$((i+1)); [ "$i" -le ${seconds * 10} ] || exit 3; sleep 0.1; done; echo bb-box-ready`;
    const result = await this.#cli.run(["exec", "--user", BOX_USER, ref, "/bin/sh", "-c", script], { timeoutMs: (seconds + 30) * 1000, signal });
    if (result.exitCode === 0 && result.stdout.includes("bb-box-ready")) return;
    if (result.exitCode === 0) throw new Error(`docker exec ended without an exit status: ${ref} printed nothing, so exit 0 is not the command's status.`);
    if (signal?.aborted) throw signal.reason;
    const execError = result.exitCode !== 3 ? this.#cli.error("docker exec", result) : null;
    if (execError?.unreachable) throw execError;
    let [found] = await this.#cli.inspect([ref], signal).catch((error) => {
      if (error instanceof DockerError && error.unreachable) throw error;
      return [];
    });
    const endedOnStart = (container: ContainerInfo | undefined): boolean =>
      !!container && (container.status === "exited" || container.status === "dead" || (container.status === "restarting" && container.exitCode !== null));
    if (result.exitCode !== 3 && found && !endedOnStart(found) && (found.restartCount ?? 0) > 0) {
      const inspectUntil = this.#now() + 3_000;
      while (!endedOnStart(found) && this.#now() < inspectUntil) {
        await pause(150, undefined, { signal }).catch(() => undefined);
        if (signal?.aborted) throw signal.reason;
        const [again] = await this.#cli.inspect([ref], signal).catch((error) => {
          if (error instanceof DockerError && error.unreachable) throw error;
          return [];
        });
        if (!again) break;
        found = again;
      }
    }
    const logs = await this.#logs(ref, signal);
    const output = logs ? ` Its last output: ${logs}` : "";
    if (found && endedOnStart(found)) {
      throw new GuestStartExitedError(`The container ${ref} stopped as it started (${found.status}, exit code ${found.exitCode ?? "unknown"}).${output}`, found.exitCode);
    }
    if (found && found.status !== "running") {
      throw new Error(`The container ${ref} stopped as it started (${found.status}, exit code ${found.exitCode ?? "unknown"}).${output}`);
    }
    if (result.exitCode !== 3) throw new Error(`docker exec could not wait for ${ref}: ${result.stderr.trim() || `exit code ${result.exitCode}`}.${output}`);
    throw new Error(`The container ${ref} was not ready within ${seconds} s.${output}`);
  }

  async #logs(ref: string, signal?: AbortSignal): Promise<string> {
    const result = await this.#cli.run(["container", "logs", "--tail", "20", ref], { timeoutMs: 15_000, signal }).catch(() => null);
    if (!result) return "";
    return `${result.stdout}${result.stderr}`.trim().split("\n").slice(-20).join(" | ").slice(-1500);
  }

  /**
   * The container's address on bb-box's network, shown to people, when the
   * BB server can reach it: on Linux with rootful Docker on this machine.
   * Docker Desktop and rootless Docker keep the bridge in a VM or a namespace.
   */
  #address(container: ContainerInfo): string | null {
    const facts = this.#info;
    if (!facts) return null;
    const local = facts.osType === "linux" && !/Docker Desktop/i.test(facts.operatingSystem) && !facts.rootless && facts.name === localHostname();
    return local ? (container.addresses[this.#config.network] ?? null) : null;
  }

  async #vncPassword(command: DockerTransport, signal?: AbortSignal): Promise<string | null> {
    const result = await command.run(`cat ${VNC_PASSWORD_FILE} 2>/dev/null || :`, { timeoutMs: 15_000, signal, maxOutputBytes: 1024 });
    if (result.exitCode !== 0) {
      throw new Error(`Cannot read the desktop's VNC password through docker exec: ${result.stderr.trim() || `exit code ${result.exitCode}`}.`);
    }
    return result.stdout.trim() || null;
  }

  /**
   * Sets the GPU desktop's size with xrandr, as in a Proxmox LXC box (021).
   * Back on the CPU it does nothing: Xtigervnc has taken the viewer's
   * SetDesktopSize.
   */
  async #resize(command: DockerTransport, size: DisplaySize, signal?: AbortSignal): Promise<void | typeof LEFT_TO_STREAM_SERVER> {
    const { width, height } = wholeSize(size);
    const script = `if [ "$(cat ${DISPLAY_MODE_FILE} 2>/dev/null)" = cpu ]; then echo ${LEFT_TO_STREAM_SERVER}; else ${DISPLAY_ENV} xrandr --fb ${width}x${height}; fi`;
    const result = await command.run(script, { timeoutMs: 15_000, signal, maxOutputBytes: 4096 });
    if (result.exitCode !== 0) {
      throw new Error(`xrandr could not set the desktop to ${width}x${height}: ${result.stderr.trim() || `exit code ${result.exitCode}`}.`);
    }
    if (result.stdout.trim() === LEFT_TO_STREAM_SERVER) return LEFT_TO_STREAM_SERVER;
  }

  /**
   * Sets the Wayland desktop's size with its display script, as the box user:
   * Sway's output takes the size, and the floating windows are fitted into it,
   * as in a Proxmox LXC box (048). A size Sway cannot take fails with the
   * script's reason.
   */
  async #resizeWayland(command: DockerTransport, size: DisplaySize, signal?: AbortSignal): Promise<void> {
    const { width, height } = wholeSize(size);
    const result = await command.run(`${DISPLAY_SCRIPT} resize ${width}x${height}`, { timeoutMs: 15_000, signal, maxOutputBytes: 4096 });
    if (result.exitCode !== 0) {
      throw new Error(`Sway could not set the desktop to ${width}x${height}: ${result.stderr.trim() || `exit code ${result.exitCode}`}.`);
    }
  }
}

/** A size a desktop can take, in whole pixels, or an error. */
function wholeSize({ width, height }: DisplaySize): DisplaySize {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`The desktop cannot be ${width} by ${height} pixels.`);
  }
  return { width, height };
}
