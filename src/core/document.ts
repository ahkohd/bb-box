// bb-box's configuration: one checked document in plugin storage (029). It
// holds what the operator set; a value left out takes bb-box's default, so a
// later release's default reaches it. Secrets are kept apart from it, under
// a key of their own, and never leave bb-box: the document shows each as
// { set: true } or { set: false }.
//
// Every problem has a path, such as "backends.proxmox-lxc.url" or
// "kinds.linux.presets.small", so the settings page can show it by its field.

import { KIND_INFO, currentKindId, featureWord, isEarlierKindId, kindRequest } from "../backends/kinds.ts";
import { GPU_PARTS, isSecret, type BackendDriver, type BackendPart, type MachineSize, type FieldDescriptor, type FieldValue, type GpuPart } from "../backends/types.ts";
import { TAILNET_CLIENT_ID, TAILNET_CLIENT_SECRET, exportedTailnet, keptTailnetSecrets, readTailnet, tailnetProblems, type TailnetSetting } from "./tailnet-settings.ts";
import { GENERAL_SECRETS, MAX_BOX_FILES, MAX_BOX_FILE_BYTES, contentKey, pathProblem, type BoxFileSetting } from "./box-files.ts";
import { PRESETS, belowLeast, describeSize, fits, kindSizes, type KindSizesChange, type Preset, type SizeChange, type SizeChanges } from "./sizes.ts";
import { PRODUCT } from "../brand.ts";
import { KEPT_NOT_USED, keyPath, ordinal, unknownKey, unnamedValue, type ProblemAt, type UnnamedProblem } from "./problems.ts";
import { MAX_VARIABLE_NAMES, MAX_VARIABLE_PROJECTS, VARIABLE_NAME, listedNames, parseChoice } from "./variables.ts";

export const SCHEMA = 1;

/** How a secret shows outside bb-box. In a draft, { set: true } keeps it. */
export interface SecretState {
  /** Whether it has a value. In a draft, true keeps it and false clears it. */
  readonly set: boolean;
  /**
   * As the settings page reads the configuration, from config.get and config.apply: the revision that last set or
   * cleared it, so the page can tell that it changed while a person edited. A secret never has the same version twice,
   * and the version says nothing of its value. bb box config show leaves it out; a draft may send it back, and it is
   * ignored.
   */
  readonly version?: number;
}

/** A save the settings page made with an operation ID, as config.get lists it. */
export interface SaveReceipt {
  /** The ID the page gave the save. config.apply applies an ID at most once and refuses it with another submission. */
  readonly operation: string;
  /** The revision the save made. */
  readonly revision: number;
  /** When it was saved, in milliseconds since 1970. Receipts are kept for 24 hours, and at least the last 100. */
  readonly at: number;
}

export interface HostConfig {
  /** Lower-case letters, digits and "-", unique in its backend. */
  readonly name: string;
  /** Off, the host takes no new boxes; its boxes keep working. */
  readonly enabled: boolean;
  /** The host's own fields, as its driver lists them. */
  readonly fields: Readonly<Record<string, FieldValue>>;
}

export interface BackendConfig {
  /** The type, or "<type>:<name>" for another backend of the type. */
  readonly id: string;
  /** The driver. */
  readonly type: string;
  /** Display name. The driver's label when left out. */
  readonly label?: string;
  /** Off, the backend takes no new boxes; its boxes keep working. */
  readonly enabled: boolean;
  /** What the operator set. Stored without secrets; shown with each as its state. */
  readonly fields: Readonly<Record<string, FieldValue | SecretState>>;
  /** Ready guests to keep, by kind. */
  readonly warm?: Readonly<Record<string, number>>;
  /**
   * The BB projects it is kept for, by their IDs (#1458). Left out or empty, it serves every project. With a list, only
   * threads in those projects place boxes and forks on it or claim its spares, and they use it before the backends every
   * project shares. Threads elsewhere, or in no project, never see it. Spares are made on it in the backend list's
   * order, as on any backend. Your own machines may still be made on it.
   */
  readonly projects?: readonly string[];
  /**
   * The kinds it offers, by their IDs (#1587). Left out or empty, it offers every kind its type can make, as a backend
   * did before. With a list, it makes no box of another kind: not for a thread, a spare, a warm pool, a fork or a build
   * of a project's image, and the next backend in order that offers the kind takes it. Each kind must be one its type
   * can make. Spares already made of another kind are released; warm counts for another kind stay, unused.
   */
  readonly kinds?: readonly string[];
  /**
   * When true, this backend is picked only when an acquire names it in on (#1661). Unnamed acquires, spares,
   * warm boxes, on-demand desktops and fallbacks skip it. Left out or false, it joins ordinary placement.
   * Projects still decide which threads may name it. Spares already on it are released; warm counts stay, unused.
   */
  readonly onlyWhenNamed?: boolean;
  /** For a driver with host fields. */
  readonly hosts?: readonly HostConfig[];
}

export interface KindConfig {
  /** Off, no backend offers new boxes of the kind. On when left out. */
  readonly enabled?: boolean;
  /** Changes to the small, medium and large sizes: cores, memoryGiB and diskGiB, each optional. */
  readonly presets?: Partial<Readonly<Record<Preset, SizeChange>>>;
  /** The preset a box gets when it asks for no size. */
  readonly default?: Preset;
  /** The most a custom size may ask for, as a size change. */
  readonly largest?: SizeChange;
  /** Spare boxes to keep: ready, enrolled and owned by no thread (032). None by default, ios and android included: a device spare waits with its device booted and its memory saved to disk (063). */
  readonly spares?: number;
  /**
   * The GPU a box of the kind gets when a request leaves gpu out, and the New box form's first choice until the
   * person's own is remembered (071): none, shared or whole. Only linux and linux-desktop take it. Left out, none for
   * linux and shared for linux-desktop. A spare or a warm box of a kind whose GPU is whole is made shared.
   */
  readonly gpu?: GpuPart;
}

/**
 * A project's image (049): a script run as root on a kind's standard image,
 * for the boxes of its projects' threads. Linux for now.
 */
export interface ImageConfig {
  /** The kinds it builds on, such as linux and linux-desktop-cpu. */
  readonly kinds: readonly string[];
  /** The script, run as root in a box of the kind's standard image. */
  readonly script: string;
  /** Run as the box user after the script: the image fails when it fails. */
  readonly check?: string;
  /** When it is built ahead: auto, after two boxes in 14 days; always; or never, so it runs at each start. */
  readonly bake?: ImageBake;
  /** The BB projects whose threads' boxes get it. */
  readonly projects: readonly string[];
  /** Where the files came from in the project's repository, such as .bb/box-setup.sh. */
  readonly source?: { readonly script?: string; readonly check?: string };
  /** When it was set, as an ISO 8601 time. */
  readonly updated?: string;
}

export const IMAGE_BAKES = ["auto", "always", "never"] as const;
export type ImageBake = (typeof IMAGE_BAKES)[number];
/** An image's name: a lower-case letter first, then letters, digits and "-". "standard" is the kinds' own images. */
export const IMAGE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** The largest script or check bb-box keeps. */
export const IMAGE_SCRIPT_BYTES = 256 * 1024;

export interface GeneralSettings {
  /** The most boxes a thread may hold at once. 0 means no limit. */
  readonly boxesPerThread?: number;
  /** Whether boxes join BB as machines, so threads and terminals can use them with the thread's credentials. */
  readonly enrol?: boolean;
  /** The kind a thread gets when it asks for none. */
  readonly defaultKind?: string;
  /** Files for every box (#455): paths under the box user's home, whose contents are secrets. */
  readonly files?: readonly BoxFileSetting[];
  /**
   * Whether viewers of a Linux X11 desktop on the CPU show it as video,
   * through Selkies (056), unless one chose VNC in its menu. On unless set
   * off: an install with no value takes the default.
   */
  readonly video?: boolean;
  /**
   * Whether bb-box rebuilds the standard images that are due each night (049), on a schedule of its own at 03:00 on
   * BB's server. Off unless set; first-run setup turns it on.
   */
  readonly nightlyImages?: boolean;
  /** The backends whose new Linux boxes get an identity marker, so that a copy of one resets its identity (070). None by default. */
  readonly identityResetBackends?: readonly string[];
  /**
   * Advanced: whether linux, linux-desktop-cpu, macos and macos-desktop boxes offer the test device (063), a test card
   * served by bb-box's device server in place of a phone, for checking the device path with no simulator or emulator.
   * It stands in for an Android phone or tablet on Linux and an iPhone on macOS, under those models' names, so a box
   * acquired with device "Pixel 8" or "Test device" gets one. Off unless set; the conformance suite turns it on.
   */
  readonly testDevice?: boolean;
  /**
   * Whether a Linux box or desktop on a backend that can give one may have a whole card: a GPU to itself, on which
   * bb-box places no other box (071). Off, gpu whole is refused and not offered, and boxes that hold a card whole keep
   * it until they are released. Off unless set. A backend's own whole-cards field, in its GPUs section, wins where it
   * is set: this is what a backend gets while that field is unset.
   */
  readonly wholeCards?: boolean;
  /**
   * Advanced: whether bb-box keeps the iOS devices it streams on each Mac within that Mac's video encoder (064), giving
   * room first to the person in control of a device, then recordings, other viewers and the agent's waits, and showing
   * the others at a lower resolution. Off, every stream of a shared ios box is capped at two thirds and nothing else is.
   * On unless set off.
   */
  readonly encoderLedger?: boolean;
  /**
   * Advanced: how an ios box's device server encodes the device's video (065). auto uses the Mac's hardware H.264
   * encoder where it has one, and bb-box-h264 in software where it has none or its encoder fails; hardware never uses
   * software; software always does, as to test it on a Mac that has an encoder. A box takes it when its device server
   * is delivered. auto unless set.
   */
  readonly iosEncoder?: "auto" | "hardware" | "software";
  /**
   * How bb-box joins machines it makes to the operator's tailnet: off, where BB is reached without one, or through a
   * Tailscale OAuth client, from which it makes a single-use key for each machine. The client's ID and secret are
   * general secrets.
   */
  readonly tailnet?: TailnetSetting;
  /** Snapshots of boxes (070): how many a box holds, how full a host's storage may get, and what paid ones may cost. */
  readonly snapshots?: SnapshotSettings;
}

/** Snapshots of boxes (070). A value left out takes its default. */
export interface SnapshotSettings {
  /** The most snapshots a box holds, 1 to 50; kept ones count, and undos are counted apart, 2 a box. 5 unless set. */
  readonly perBox?: number;
  /**
   * How full a host's storage may be, in percent, 50 to 90, for bb-box to take a snapshot on it: a take is refused past
   * it, and past 5 points below it of a thin pool's metadata. 7 points above it, bb-box deletes agents' snapshots on
   * that storage that nobody kept, oldest first. 85 unless set.
   */
  readonly roomPercent?: number;
  /** Days Keep keeps a snapshot from the day the person keeps it, or adds to a keep that has not ended, unless they choose a date: 1 to 365, 30 unless set. bb-box deletes a kept snapshot after its date. */
  readonly keepDays?: number;
  /**
   * Whether an agent restores its thread's own boxes without asking, always with an undo first. Off, it asks for a yes
   * in its thread through a form. A box threads run on always needs that yes. On unless set off.
   */
  readonly agentsRestore?: boolean;
  /** Whether an agent may restore a snapshot that holds a box's memory; off, only the person restores one. On unless set off. */
  readonly agentsMemory?: boolean;
  /** Whether bb-box keeps a small picture of a box's screen with each snapshot: a JPEG 320 px wide, taken as the snapshot is, kept with it in snapshots.db and shown to the person on the box's page. On unless set off. */
  readonly pictures?: boolean;
  /**
   * The ceiling on paid snapshots, by backend ID: the most a month, in the provider's currency, that the paid snapshots
   * held on it may cost at their prices, 0 to 1000. A take, an undo, a Keep, a renewal or a held copy that would pass it
   * is refused. 5 for a backend not set.
   */
  readonly ceilings?: Readonly<Record<string, number>>;
}

export const SNAPSHOT_DEFAULTS = { perBox: 5, roomPercent: 85, keepDays: 30, agentsRestore: true, agentsMemory: true, pictures: true, ceiling: 5 } as const;
export const SNAPSHOT_LIMITS = { perBox: { least: 1, most: 50 }, roomPercent: { least: 50, most: 90 }, keepDays: { least: 1, most: 365 }, ceiling: { least: 0, most: 1000 } } as const;

/** The snapshot settings with defaults filled in. */
export interface SnapshotConfig {
  readonly perBox: number;
  readonly roomPercent: number;
  readonly keepDays: number;
  readonly agentsRestore: boolean;
  readonly agentsMemory: boolean;
  readonly pictures: boolean;
  readonly ceilings: Readonly<Record<string, number>>;
}

export function snapshotConfig(document: Pick<ConfigDocument, "general">): SnapshotConfig {
  const snapshots = document.general.snapshots ?? {};
  return {
    perBox: snapshots.perBox ?? SNAPSHOT_DEFAULTS.perBox,
    roomPercent: snapshots.roomPercent ?? SNAPSHOT_DEFAULTS.roomPercent,
    keepDays: snapshots.keepDays ?? SNAPSHOT_DEFAULTS.keepDays,
    agentsRestore: snapshots.agentsRestore ?? SNAPSHOT_DEFAULTS.agentsRestore,
    agentsMemory: snapshots.agentsMemory ?? SNAPSHOT_DEFAULTS.agentsMemory,
    pictures: snapshots.pictures ?? SNAPSHOT_DEFAULTS.pictures,
    ceilings: snapshots.ceilings ?? {},
  };
}

export function ceilingOf(config: Pick<SnapshotConfig, "ceilings">, backendId: string): number {
  return config.ceilings[backendId] ?? SNAPSHOT_DEFAULTS.ceiling;
}

export function isCents(value: unknown, least: number, most: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= least && value <= most && Math.abs(Math.round(value * 100) - value * 100) < 1e-6;
}

const SNAPSHOT_SETTING_NAMES = "perBox, roomPercent, keepDays, agentsRestore, agentsMemory, pictures and ceilings";

function readSnapshots(value: unknown, problem: ProblemAt): SnapshotSettings | null {
  if (!isRecord(value)) {
    problem("general.snapshots", `snapshots is an object with ${SNAPSHOT_SETTING_NAMES}.`);
    return null;
  }
  const snapshots: Record<string, unknown> = {};
  const whole = (key: "perBox" | "roomPercent" | "keepDays", entry: unknown, words: string) => {
    const { least, most } = SNAPSHOT_LIMITS[key];
    if (isWhole(entry, least, most)) snapshots[key] = entry;
    else problem(`general.snapshots.${key}`, `Use a whole number ${words} from ${least} to ${most}.`);
  };
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || entry === null) continue;
    if (key === "perBox") whole(key, entry, "of snapshots a box");
    else if (key === "roomPercent") whole(key, entry, "of percent");
    else if (key === "keepDays") whole(key, entry, "of days");
    else if (key === "agentsRestore" || key === "agentsMemory" || key === "pictures") {
      if (typeof entry === "boolean") snapshots[key] = entry;
      else problem(`general.snapshots.${key}`, `${key} is true or false.`);
    } else if (key === "ceilings") {
      if (!isRecord(entry)) {
        problem("general.snapshots.ceilings", "ceilings is an object with a ceiling a month for each backend, by its ID.");
        continue;
      }
      const ceilings: Record<string, number> = {};
      const { least, most } = SNAPSHOT_LIMITS.ceiling;
      for (const [backend, ceiling] of Object.entries(entry)) {
        if (isCents(ceiling, least, most)) ceilings[backend] = ceiling;
        else {
          const message = `Use an amount a month from ${least} to ${most}, in whole cents, such as 5 or 7.50.`;
          problem(`general.snapshots.ceilings.${backend}`, message, { path: keyPath("general.snapshots.ceilings", Object.keys(entry), backend), message });
        }
      }
      if (Object.keys(ceilings).length) snapshots[key] = ceilings;
    } else problem(`general.snapshots.${key}`, `There is no snapshots setting "${key}". There are ${SNAPSHOT_SETTING_NAMES}.`, unknownKey("general.snapshots", Object.keys(value), key, `There are ${SNAPSHOT_SETTING_NAMES}.`));
  }
  return Object.keys(snapshots).length ? (snapshots as SnapshotSettings) : null;
}

export interface MonitorSettings {
  /** Whether the Monitor runs: the machine status in BB's sidebar footer, its sampling, background monitoring and the Mac sensors helper. Off, none of them runs. On unless set off. */
  readonly enabled?: boolean;
  /** Seconds between readings while the machine status is open, 2 to 60. Background monitoring keeps its own 30 seconds. */
  readonly refreshIntervalSeconds?: number;
  /** Whether bb-box checks BB's server's CPU and memory every 30 seconds while nobody looks, and keeps diagnostic logs for bb box monitor logs. Off unless set. */
  readonly backgroundMonitoring?: boolean;
  /** Whether background monitoring shows a toast in BB when CPU or memory stays high, and when it recovers. On unless set off. */
  readonly pressureNotifications?: boolean;
  /** Whether bb-box keeps each box's history: a light reading of every running box once a minute, kept 24 hours by the minute and 7 days by the hour, for the 1 h, 24 h and 7 d of a box's page (069). Off, nothing is read in the background, and what was kept stays until it ages out. On unless set off. */
  readonly boxHistory?: boolean;
}

/** Every variable BB has but the named ones. One added in BB later passes. */
export interface EveryVariableChoice {
  readonly pass: "all";
  /** Names that do not pass. */
  readonly except?: readonly string[];
}

/** The named variables alone. One added in BB later does not pass. */
export interface ListedVariableChoice {
  readonly pass: "only";
  /** Names that pass. An empty list passes nothing. */
  readonly names: readonly string[];
}

/** None of BB's variables, the Git names included. */
export interface NoVariableChoice {
  readonly pass: "none";
}

export type VariablesChoice = EveryVariableChoice | ListedVariableChoice | NoVariableChoice;

/** Which of BB's variables commands in boxes get. */
export interface VariablesConfig {
  /** For every box, spares and boxes with no project included. Every variable when left out. */
  readonly everyBox?: VariablesChoice;
  /** By BB project ID. A project's choice replaces the one for every box. */
  readonly projects?: Readonly<Record<string, VariablesChoice>>;
}

export interface ConfigDocument {
  /** The document's format: 1. */
  readonly schema: typeof SCHEMA;
  /** Counts each save. A file applied with a revision is refused when the configuration has changed since. */
  readonly revision: number;
  /** In the order the registry tries them. */
  readonly backends: readonly BackendConfig[];
  /** Each kind's entry, by its ID: only what differs from its defaults. */
  readonly kinds: Readonly<Record<string, KindConfig>>;
  /** Settings for every backend and kind. */
  readonly general: GeneralSettings;
  /** Projects' images, by name (049). */
  readonly images?: Readonly<Record<string, ImageConfig>>;
  /** The Monitor (066): machine status in BB's sidebar footer, and background monitoring of BB's server. */
  readonly monitor?: MonitorSettings;
  /** Which of BB's variables commands in boxes get (158). */
  readonly variables?: VariablesConfig;
}

/** Secret values by backend ID and field. Never leaves bb-box. */
export type Secrets = Readonly<Record<string, Readonly<Record<string, string>>>>;

export interface Problem {
  readonly path: string;
  readonly message: string;
  readonly unnamed?: UnnamedProblem;
  readonly warning?: true;
  readonly blocks?: true;
}

export const GENERAL_DEFAULTS = { boxesPerThread: 0, enrol: true, defaultKind: "linux", video: true, nightlyImages: false, testDevice: false, encoderLedger: true, iosEncoder: "auto" } as const;

export const WHOLE_CARDS_BY_DEFAULT = false;

export const WHOLE_CARDS_FIELD = "whole-cards";

export const KINDS_WITH_GPU_DEFAULT: readonly string[] = ["linux", "linux-desktop"];

export type WholeCardsSource = "backend" | "install";

export function backendWholeCards(backend: Pick<BackendConfig, "fields">, general: Pick<GeneralSettings, "wholeCards">): { readonly on: boolean; readonly from: WholeCardsSource } {
  const own = backend.fields[WHOLE_CARDS_FIELD];
  if (typeof own === "boolean") return { on: own, from: "backend" };
  return { on: general.wholeCards ?? WHOLE_CARDS_BY_DEFAULT, from: "install" };
}

export function wholeCardsAnywhere(document: Pick<ConfigDocument, "backends" | "general">): boolean {
  return document.backends.some((backend) => backend.enabled && backendWholeCards(backend, document.general).on);
}

export function kindGpuDefaults(kinds: Readonly<Record<string, KindConfig>>): Readonly<Record<string, GpuPart>> {
  return Object.fromEntries(Object.entries(kinds).flatMap(([kind, config]) => (config.gpu ? [[kind, config.gpu]] : [])));
}

export const MONITOR_DEFAULTS = { enabled: true, refreshIntervalSeconds: 5, backgroundMonitoring: false, pressureNotifications: true, boxHistory: true } as const;
export const MONITOR_REFRESH_SECONDS = { least: 2, most: 60 } as const;

export type MonitorConfig = { readonly [Key in keyof typeof MONITOR_DEFAULTS]: (typeof MONITOR_DEFAULTS)[Key] extends boolean ? boolean : number };

export function monitorConfig(document: Pick<ConfigDocument, "monitor">): MonitorConfig {
  const monitor = document.monitor ?? {};
  return {
    enabled: monitor.enabled ?? MONITOR_DEFAULTS.enabled,
    refreshIntervalSeconds: monitor.refreshIntervalSeconds ?? MONITOR_DEFAULTS.refreshIntervalSeconds,
    backgroundMonitoring: monitor.backgroundMonitoring ?? MONITOR_DEFAULTS.backgroundMonitoring,
    pressureNotifications: monitor.pressureNotifications ?? MONITOR_DEFAULTS.pressureNotifications,
    boxHistory: monitor.boxHistory ?? MONITOR_DEFAULTS.boxHistory,
  };
}

export const MAX_WARM = 20;
export const MAX_SPARES = 10;

export function emptyDocument(revision = 0): ConfigDocument {
  return { schema: SCHEMA, revision, backends: [], kinds: {}, general: {} };
}

/** The general settings with defaults filled in, and each kind's sizes as core reads them. */
export interface GeneralConfig {
  /** Most boxes one thread may hold, or null for no limit. */
  readonly perThreadLimit: number | null;
  /** Enrol boxes whose kind can enrol as BB machines. */
  readonly enrol: boolean;
  /** The kind a box gets when none is asked for. */
  readonly defaultKind: string;
  /** Changes to the shipped box sizes, by kind (028). */
  readonly sizes: SizeChanges;
  /** Spare boxes to keep, by kind (032). A kind that is off keeps none. */
  readonly spares: Readonly<Record<string, number>>;
  /** The backends whose new Linux boxes get an identity marker (070). */
  readonly identityResetBackends?: readonly string[];
  readonly wholeCards?: boolean;
  readonly gpuWhenNotAsked?: Readonly<Record<string, GpuPart>>;
}

export function generalConfig(document: ConfigDocument): GeneralConfig {
  const limit = document.general.boxesPerThread ?? GENERAL_DEFAULTS.boxesPerThread;
  return {
    perThreadLimit: limit > 0 ? limit : null,
    enrol: document.general.enrol ?? GENERAL_DEFAULTS.enrol,
    defaultKind: document.general.defaultKind ?? GENERAL_DEFAULTS.defaultKind,
    sizes: sizeChanges(document.kinds),
    spares: Object.fromEntries(
      Object.entries(document.kinds).flatMap(([kind, config]) => (config.spares && kindOn(document, kind) ? [[kind, config.spares]] : [])),
    ),
    identityResetBackends: document.general.identityResetBackends ?? [],
    wholeCards: wholeCardsAnywhere(document),
    gpuWhenNotAsked: kindGpuDefaults(document.kinds),
  };
}

/** The kinds' sizes in the form sizes.ts reads. */
export function sizeChanges(kinds: Readonly<Record<string, KindConfig>>): SizeChanges {
  const changes: Record<string, KindSizesChange> = {};
  for (const [kind, config] of Object.entries(kinds)) {
    const change: KindSizesChange = { ...config.presets, ...(config.default ? { default: config.default } : {}), ...(config.largest ? { largest: config.largest } : {}) };
    if (Object.keys(change).length) changes[kind] = change;
  }
  return changes;
}

export function kindOn(document: ConfigDocument, kind: string): boolean {
  return document.kinds[kind]?.enabled !== false;
}

/** Every kind a driver can make, in driver order. */
export function knownKinds(drivers: readonly BackendDriver<any>[]): string[] {
  return [...new Set(drivers.flatMap((driver) => driver.kinds))];
}

function anyKnownKind(drivers: readonly BackendDriver<any>[]): string[] {
  return [...new Set([...Object.keys(KIND_INFO), ...knownKinds(drivers)])];
}

function isUnknownKind(id: string, drivers: readonly BackendDriver<any>[]): boolean {
  return !isEarlierKindId(id) && !anyKnownKind(drivers).includes(id);
}

/**
 * The document with each earlier kind ID moved to its kind, or null when it
 * has none. An alias's entry, such as linux-docker's, moves to its kind once,
 * unless the kind has an entry of its own (041). It does not take its
 * "enabled": turning linux-docker off never meant turning linux off. A warm
 * count adds to the kind's, as both were the same guests.
 */
export function upgradeDocument(document: ConfigDocument): ConfigDocument | null {
  const earlier = (id: string) => isEarlierKindId(id);
  const warmed = document.backends.some((backend) => Object.keys(backend.warm ?? {}).some(earlier));
  const defaultKind = document.general.defaultKind;
  if (!Object.keys(document.kinds).some(earlier) && !warmed && !(defaultKind !== undefined && earlier(defaultKind))) return null;

  const kinds: Record<string, KindConfig> = {};
  for (const [id, kind] of Object.entries(document.kinds)) if (!earlier(id)) kinds[id] = kind;
  for (const [id, kind] of Object.entries(document.kinds)) {
    if (!earlier(id)) continue;
    const to = currentKindId(id);
    if (to in kinds) continue;
    const { enabled, ...rest } = kind;
    const moved = kindRequest(id).features.length ? rest : kind;
    if (Object.keys(moved).length) kinds[to] = moved;
  }
  const backends = document.backends.map((backend) => {
    if (!Object.keys(backend.warm ?? {}).some(earlier)) return backend;
    const warm: Record<string, number> = {};
    for (const [id, count] of Object.entries(backend.warm!)) {
      const to = currentKindId(id);
      warm[to] = Math.min(MAX_WARM, (warm[to] ?? 0) + count);
    }
    return { ...backend, warm };
  });
  const general = defaultKind !== undefined && earlier(defaultKind) ? { ...document.general, defaultKind: currentKindId(defaultKind) } : document.general;
  return { ...document, backends, kinds, general };
}

/** Why an earlier kind ID is not a kind of its own, for a problem. */
function earlierWords(id: string): string {
  const { kind, features } = kindRequest(id);
  return features.length ? `${id} is now ${kind} with ${features.map(featureWord).join(", ")}, not a kind of its own. Use ${kind}.` : `${id} is now called ${kind}. Use that.`;
}

/** The ID of the first backend of a type is the type; another is "<type>:<name>". */
const ID = /^([a-z0-9][a-z0-9-]*)(?::([a-z0-9][a-z0-9-]{0,62}))?$/;
const HOST_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWhole(value: unknown, least: number, most = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= least && value <= most;
}

function isSecretState(value: unknown): value is SecretState {
  return isRecord(value) && typeof value.set === "boolean" && Object.keys(value).every((key) => key === "set" || (key === "version" && typeof value.version === "number"));
}

/** What a draft does to the stored secrets: a string replaces one, null clears it. Left out keeps it. */
export type SecretChanges = Readonly<Record<string, Readonly<Record<string, string | null>>>>;

/**
 * A draft as JSON: the document, its secret changes, and problems with its
 * shape. Parts in the wrong shape are left out of the document, so the
 * problems block the write.
 */
const MONITOR_SETTINGS = "There are enabled, refreshIntervalSeconds, backgroundMonitoring, pressureNotifications and boxHistory.";
const TOP_LEVEL_SETTINGS = "It has backends, kinds, general, images, monitor and variables.";
const VARIABLES_PART_SETTINGS = "It has everyBox and projects.";
const CHOICE_RULE = 'A choice is pass "all" with an optional except list, pass "only" with a names list, or pass "none".';
const NAME_RULE = "Each variable name starts with a letter or underscore, followed by letters, digits and underscores.";
const VARIABLE_PROJECT_ID = /^[A-Za-z0-9._:-]+$/;
const GENERAL_SETTINGS = "There are boxesPerThread, enrol, defaultKind, files, video, nightlyImages, identityResetBackends, testDevice, wholeCards, encoderLedger, iosEncoder, tailnet and snapshots.";
const IMAGE_SETTINGS = "It has kinds, script, check, bake, projects, source and updated.";
const SIZE_SETTINGS = "A size has cores, memoryMiB and diskGiB.";
const PRESET_NAMES = "The presets are small, medium and large.";
const KIND_SETTINGS = "A kind has enabled, presets, default, largest, spares and gpu.";
const BACKEND_SETTINGS = "A backend has id, type, label, enabled, fields, warm, projects, kinds, onlyWhenNamed and hosts.";
const HOST_SETTINGS = "A host has name, enabled and fields.";
const IMAGE_NAME_RULE = 'Name an image with a lower-case letter first, then letters, digits and "-", up to 40, and not "standard".';

function readMonitor(input: unknown, problem: ProblemAt): MonitorSettings | null {
  if (input === undefined || input === null) return null;
  if (!isRecord(input)) {
    problem("monitor", "monitor must be an object with enabled, refreshIntervalSeconds, backgroundMonitoring, pressureNotifications and boxHistory.");
    return null;
  }
  const monitor: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (key === "refreshIntervalSeconds") {
      if (isWhole(value, MONITOR_REFRESH_SECONDS.least, MONITOR_REFRESH_SECONDS.most)) monitor[key] = value;
      else problem("monitor.refreshIntervalSeconds", `Use a whole number of seconds from ${MONITOR_REFRESH_SECONDS.least} to ${MONITOR_REFRESH_SECONDS.most}.`);
    } else if (key === "enabled" || key === "backgroundMonitoring" || key === "pressureNotifications" || key === "boxHistory") {
      if (typeof value === "boolean") monitor[key] = value;
      else problem(`monitor.${key}`, `${key} is true or false.`);
    } else problem(`monitor.${key}`, `There is no monitor setting "${key}". ${MONITOR_SETTINGS}`, unknownKey("monitor", Object.keys(input), key, MONITOR_SETTINGS));
  }
  return Object.keys(monitor).length ? (monitor as MonitorSettings) : null;
}

function readChoice(path: string, unnamedPath: string, value: unknown, problem: ProblemAt): VariablesChoice | undefined {
  const refuse = (at: string, unnamedAt: string, rule: string) => problem(at, rule, unnamedValue(unnamedAt, rule));
  const choice = parseChoice(value);
  if (!choice) {
    const listKey = isRecord(value) && value.pass === "only" ? "names" : isRecord(value) && value.pass === "all" ? "except" : null;
    const list = listKey && isRecord(value) ? value[listKey] : undefined;
    const badName = Array.isArray(list) && !list.every((item) => typeof item === "string" && VARIABLE_NAME.test(item));
    if (listKey && badName) refuse(`${path}.${listKey}`, `${unnamedPath}.${listKey}`, NAME_RULE);
    else refuse(path, unnamedPath, CHOICE_RULE);
    return undefined;
  }
  if (listedNames(choice).length > MAX_VARIABLE_NAMES) {
    const listKey = choice.pass === "only" ? "names" : "except";
    refuse(`${path}.${listKey}`, `${unnamedPath}.${listKey}`, `Give at most ${MAX_VARIABLE_NAMES} variable names in a choice.`);
  }
  return choice;
}

function readVariables(input: unknown, problem: ProblemAt): VariablesConfig | undefined {
  if (input === undefined) return undefined;
  if (!isRecord(input)) {
    problem("variables", `variables must be an object. ${VARIABLES_PART_SETTINGS}`);
    return undefined;
  }
  const partKeys = Object.keys(input);
  for (const key of partKeys) {
    if (key !== "everyBox" && key !== "projects") problem(`variables.${key}`, `variables has no "${key}". ${VARIABLES_PART_SETTINGS}`, unknownKey("variables", partKeys, key, VARIABLES_PART_SETTINGS));
  }
  const everyBox = input.everyBox === undefined ? undefined : readChoice("variables.everyBox", "variables.everyBox", input.everyBox, problem);
  const projects: Record<string, VariablesChoice> = {};
  if (input.projects !== undefined && !isRecord(input.projects)) {
    problem("variables.projects", "projects must be an object with a choice per BB project, by its ID.");
  } else if (input.projects !== undefined) {
    const entries = Object.entries(input.projects);
    const projectKeys = Object.keys(input.projects);
    if (entries.length > MAX_VARIABLE_PROJECTS) problem("variables.projects", `Give variables for at most ${MAX_VARIABLE_PROJECTS} projects.`);
    for (const [projectId, value] of entries.slice(0, MAX_VARIABLE_PROJECTS)) {
      if (!projectId || projectId.trim() !== projectId || projectId.length > 200 || !VARIABLE_PROJECT_ID.test(projectId)) {
        problem(`variables.projects.${projectId}`, "A projects key must be a BB project ID.", unknownKey("variables.projects", projectKeys, projectId, "Each key is a BB project ID."));
        continue;
      }
      const choice = readChoice(`variables.projects.${projectId}`, keyPath("variables.projects", projectKeys, projectId), value, problem);
      if (choice) projects[projectId] = choice;
    }
  }
  const isDefault = everyBox?.pass === "all" && !everyBox.except?.length;
  const part: VariablesConfig = {
    ...(everyBox && !isDefault ? { everyBox } : {}),
    ...(Object.keys(projects).length ? { projects } : {}),
  };
  return Object.keys(part).length ? part : undefined;
}

export const BACKEND_KNOWN_KEYS = ["id", "type", "label", "enabled", "fields", "warm", "projects", "kinds", "onlyWhenNamed", "hosts"] as const;
export const HOST_KNOWN_KEYS = ["name", "enabled", "fields"] as const;

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameJson(item, b[index]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
}

function matchesStoredUnknown(stored: Record<string, unknown> | undefined, key: string, value: unknown): boolean {
  return stored !== undefined && Object.hasOwn(stored, key) && sameJson(value, stored[key]);
}

function matchesStoredUnknownSecret(stored: Readonly<Record<string, string>> | undefined, key: string, value: unknown): boolean {
  return stored !== undefined && Object.hasOwn(stored, key) && isSecretState(value) && value.set === true;
}

export interface SecretFieldsSource {
  readonly drivers: readonly { readonly type: string; readonly fields: readonly { readonly key: string; readonly type: string; readonly secret?: boolean }[] }[];
  readonly backends: readonly { readonly id: string; readonly type: string; readonly unknownSecretFields?: readonly string[] }[];
}

export function backendSecretFields(state: SecretFieldsSource): Readonly<Record<string, readonly string[]>> {
  const byBackend: Record<string, string[]> = {};
  for (const backend of state.backends) {
    const driver = state.drivers.find((candidate) => candidate.type === backend.type);
    const known = (driver?.fields ?? []).filter((field) => field.type === "string" && field.secret === true).map((field) => field.key);
    const unknown = backend.unknownSecretFields ?? [];
    const keys = [...new Set([...known, ...unknown])];
    if (keys.length) byBackend[backend.id] = keys;
  }
  return byBackend;
}

function unknownKeyProblem(path: string, message: string, unnamed: UnnamedProblem): Problem {
  return { path, message, unnamed, blocks: true };
}

export function readDraft(
  input: unknown,
  drivers: readonly BackendDriver<any>[],
  stored?: ConfigDocument,
  storedSecrets?: Secrets,
): { document: ConfigDocument; secrets: SecretChanges; problems: Problem[] } {
  const problems: Problem[] = [];
  const secrets: Record<string, Record<string, string | null>> = {};
  const problem: ProblemAt = (path, message, unnamed) => problems.push({ path, message, ...(unnamed ? { unnamed } : {}) });
  const blockingProblem: ProblemAt = (path, message, unnamed) => problems.push(unknownKeyProblem(path, message, unnamed!));
  if (!isRecord(input)) {
    problem("", "The configuration must be a JSON object with backends, kinds and general.");
    return { document: emptyDocument(), secrets, problems };
  }
  const known = new Set(["schema", "revision", "backends", "kinds", "general", "images", "monitor", "variables"]);
  for (const key of Object.keys(input)) if (!known.has(key)) problem(key, `There is no "${key}" in the configuration. ${TOP_LEVEL_SETTINGS}`, unknownKey("", Object.keys(input), key, TOP_LEVEL_SETTINGS));
  if (input.schema !== undefined && input.schema !== SCHEMA) {
    problem("schema", `This ${PRODUCT} reads schema ${SCHEMA}, not ${String(input.schema)}.`, unnamedValue("schema", `This ${PRODUCT} reads schema ${SCHEMA}, and the file names another.`));
  }
  const revision = isWhole(input.revision, 0) ? input.revision : 0;

  const general: Record<string, unknown> = {};
  if (input.general !== undefined) {
    if (!isRecord(input.general)) problem("general", "general must be an object with boxesPerThread, enrol, defaultKind, files, video, nightlyImages, identityResetBackends, testDevice, wholeCards, encoderLedger, iosEncoder, tailnet and snapshots.");
    else {
      for (const [key, value] of Object.entries(input.general)) {
        if (value === undefined || value === null) continue;
        if (key === "boxesPerThread") {
          if (isWhole(value, 0, 10_000)) general[key] = value;
          else problem("general.boxesPerThread", "Use a whole number of boxes per thread, or 0 for no limit.");
        } else if (key === "enrol") {
          if (typeof value === "boolean") general[key] = value;
          else problem("general.enrol", "enrol is true or false.");
        } else if (key === "defaultKind") {
          if (typeof value === "string" && isUnknownKind(value, drivers)) {
            const known = `The kinds are ${anyKnownKind(drivers).join(", ")}.`;
            problem("general.defaultKind", `There is no kind "${value}". ${known}`, unnamedValue("general.defaultKind", `There is no kind by the name general.defaultKind gives. ${known}`));
          } else if (typeof value === "string" && value) general[key] = value;
          else problem("general.defaultKind", "Name the default kind, such as linux.");
        } else if (key === "files") {
          const files = readFiles(value, problem, secrets);
          if (files) general[key] = files;
        } else if (key === "video") {
          if (typeof value === "boolean") general[key] = value;
          else problem("general.video", "video is true or false.");
        } else if (key === "nightlyImages") {
          if (typeof value === "boolean") general[key] = value;
          else problem("general.nightlyImages", "nightlyImages is true or false.");
        } else if (key === "identityResetBackends") {
          if (Array.isArray(value) && value.every((id) => typeof id === "string" && id)) general[key] = [...new Set(value as string[])];
          else problem("general.identityResetBackends", "identityResetBackends is a list of backend IDs.");
        } else if (key === "testDevice") {
          if (typeof value === "boolean") general[key] = value;
          else problem("general.testDevice", "testDevice is true or false.");
        } else if (key === "wholeCards") {
          if (typeof value === "boolean") general[key] = value;
          else problem("general.wholeCards", "wholeCards is true or false.");
        } else if (key === "encoderLedger") {
          if (typeof value === "boolean") general[key] = value;
          else problem("general.encoderLedger", "encoderLedger is true or false.");
        } else if (key === "iosEncoder") {
          if (value === "auto" || value === "hardware" || value === "software") general[key] = value;
          else problem("general.iosEncoder", "iosEncoder is auto, hardware or software.");
        } else if (key === "tailnet") {
          const changes: Record<string, string | null> = {};
          const tailnet = readTailnet(value, problem, changes);
          if (tailnet) general[key] = tailnet;
          if (Object.keys(changes).length) secrets[GENERAL_SECRETS] = { ...secrets[GENERAL_SECRETS], ...changes };
        } else if (key === "snapshots") {
          const snapshots = readSnapshots(value, problem);
          if (snapshots) general[key] = snapshots;
        } else problem(`general.${key}`, `There is no general setting "${key}". ${GENERAL_SETTINGS}`, unknownKey("general", Object.keys(input.general), key, GENERAL_SETTINGS));
      }
    }
  }

  const kinds: Record<string, KindConfig> = {};
  if (input.kinds !== undefined) {
    if (!isRecord(input.kinds)) problem("kinds", "kinds must be an object with an entry per kind, such as linux.");
    else for (const [id, value] of Object.entries(input.kinds)) {
      if (isUnknownKind(id, drivers)) {
        const known = `The kinds are ${anyKnownKind(drivers).join(", ")}.`;
        problem(`kinds.${id}`, `There is no kind "${id}". ${known}`, unknownKey("kinds", Object.keys(input.kinds), id, known));
        continue;
      }
      const kind = readKind(`kinds.${id}`, value, problem);
      if (kind) kinds[id] = kind;
    }
  }

  const backends: BackendConfig[] = [];
  if (input.backends !== undefined) {
    if (!Array.isArray(input.backends)) problem("backends", "backends must be a list.");
    else input.backends.forEach((value, index) => {
      const backend = readBackend(index, value, drivers, problem, blockingProblem, secrets, stored, storedSecrets);
      if (backend) backends.push(backend);
    });
  }
  const images: Record<string, ImageConfig> = {};
  if (input.images !== undefined) {
    if (!isRecord(input.images)) problem("images", "images must be an object with an entry per image, by its name.");
    else for (const [name, value] of Object.entries(input.images)) {
      if (!IMAGE_NAME.test(name) || name === "standard") {
        problem(`images.${name}`, `${IMAGE_NAME_RULE} "${name}" is not one.`, unknownKey("images", Object.keys(input.images), name, IMAGE_NAME_RULE));
        continue;
      }
      const image = readImage(`images.${name}`, value, problem);
      const unknown = image?.kinds.findIndex((kind) => isUnknownKind(kind, drivers)) ?? -1;
      if (image && unknown !== -1) {
        const known = `The kinds are ${anyKnownKind(drivers).join(", ")}.`;
        problem(`images.${name}.kinds`, `There is no kind "${image.kinds[unknown]}". ${known}`, unnamedValue(`images.${name}.kinds`, `The ${ordinal(unknown + 1)} kind of image ${name} is not one ${PRODUCT} knows. ${known}`));
      } else if (image) images[name] = image;
    }
  }
  const monitor = readMonitor(input.monitor, problem);
  const variables = readVariables(input.variables, problem);
  return {
    document: { schema: SCHEMA, revision, backends, kinds, general: general as GeneralSettings, ...(Object.keys(images).length ? { images } : {}), ...(monitor ? { monitor } : {}), ...(variables ? { variables } : {}) },
    secrets,
    problems,
  };
}

/**
 * The files for every box: each path, checked, and its content into the
 * general secrets' changes. No problem quotes a content.
 */
function readFiles(value: unknown, problem: ProblemAt, secrets: Record<string, Record<string, string | null>>): BoxFileSetting[] | undefined {
  if (!Array.isArray(value)) {
    problem("general.files", "files is a list of files, each a path under the box user's home and its content.");
    return undefined;
  }
  if (value.length > MAX_BOX_FILES) problem("general.files", `Give at most ${MAX_BOX_FILES} files for every box.`);
  const changes: Record<string, string | null> = {};
  const files: BoxFileSetting[] = [];
  const seen = new Set<string>();
  value.slice(0, MAX_BOX_FILES).forEach((entry, index) => {
    const at = `general.files.${index}`;
    if (!isRecord(entry) || typeof entry.path !== "string") {
      problem(at, "A file is an object with a path and its content.");
      return;
    }
    const path = entry.path.trim();
    const wrong = pathProblem(path);
    if (wrong) return problem(`${at}.path`, wrong, unnamedValue(`${at}.path`, pathProblem(path, "This path")!));
    if (seen.has(path)) return problem(`${at}.path`, `${path} is in the list twice.`);
    seen.add(path);
    const content = entry.content;
    if (content === undefined || isSecretState(content)) {
      if (isSecretState(content) && !content.set) changes[contentKey(path)] = null;
    } else if (content === null || content === "") changes[contentKey(path)] = null;
    else if (typeof content !== "string") return problem(`${at}.content`, `${path}'s content is a secret: give it as text, null to clear it, or {"set": true} to keep it.`);
    else if (Buffer.byteLength(content) > MAX_BOX_FILE_BYTES) return problem(`${at}.content`, `${path}'s content is over ${MAX_BOX_FILE_BYTES / 1024 / 1024} MiB.`);
    else changes[contentKey(path)] = content;
    files.push({ path });
  });
  if (Object.keys(changes).length) secrets[GENERAL_SECRETS] = { ...secrets[GENERAL_SECRETS], ...changes };
  return files;
}

/** An image's entry, or undefined when its shape is wrong. */
function readImage(path: string, value: unknown, problem: ProblemAt): ImageConfig | undefined {
  if (!isRecord(value)) {
    problem(path, "An image is an object with kinds, script, projects, and optionally check, bake and source.");
    return undefined;
  }
  const strings = (key: string) => (Array.isArray(value[key]) && value[key].every((item: unknown) => typeof item === "string" && item) ? (value[key] as string[]) : null);
  const kinds = strings("kinds");
  const projects = strings("projects");
  let ok = true;
  const bad = (key: string, message: string, unnamed?: UnnamedProblem) => {
    problem(`${path}.${key}`, message, unnamed);
    ok = false;
  };
  if (!kinds?.length) bad("kinds", "Give the kinds it builds on, such as [\"linux\"].");
  if (!projects?.length) bad("projects", "Give the BB projects whose boxes get it, by their IDs.");
  if (typeof value.script !== "string" || !value.script.trim()) bad("script", "Give its script: the shell script run as root on the kind's standard image.");
  if (value.check !== undefined && typeof value.check !== "string") bad("check", "Its check is a shell script, run as the box user.");
  if (value.bake !== undefined && !(IMAGE_BAKES as readonly unknown[]).includes(value.bake)) bad("bake", `bake is ${IMAGE_BAKES.join(", ")}.`);
  const source = value.source;
  if (source !== undefined && !(isRecord(source) && Object.values(source).every((item) => typeof item === "string"))) bad("source", "source gives the files' paths in the repository, as script and check.");
  if (value.updated !== undefined && (typeof value.updated !== "string" || Number.isNaN(Date.parse(value.updated)))) bad("updated", "updated is an ISO 8601 time.");
  for (const key of Object.keys(value)) {
    if (!["kinds", "script", "check", "bake", "projects", "source", "updated"].includes(key)) bad(key, `An image has no "${key}". ${IMAGE_SETTINGS}`, unknownKey(path, Object.keys(value), key, IMAGE_SETTINGS));
  }
  if (!ok) return undefined;
  return {
    kinds: kinds!,
    script: value.script as string,
    ...(typeof value.check === "string" && value.check.trim() ? { check: value.check } : {}),
    ...(value.bake !== undefined ? { bake: value.bake as ImageBake } : {}),
    projects: projects!,
    ...(source !== undefined ? { source: source as ImageConfig["source"] & object } : {}),
    ...(typeof value.updated === "string" ? { updated: value.updated } : {}),
  };
}

function readSize(path: string, value: unknown, largest: boolean, problem: ProblemAt): SizeChange | undefined {
  if (!isRecord(value)) {
    problem(path, "A size is an object with cores, memoryMiB and diskGiB.");
    return undefined;
  }
  const size: { cores?: number; memoryMiB?: number; diskGiB?: number | null } = {};
  for (const [key, part] of Object.entries(value)) {
    if (part === undefined) continue;
    if (key === "cores") {
      if (isWhole(part, 1, 1024)) size.cores = part;
      else problem(`${path}.cores`, "Cores is a whole number from 1 to 1024.");
    } else if (key === "memoryMiB") {
      if (isWhole(part, 256, 16_777_216)) size.memoryMiB = part;
      else problem(`${path}.memoryMiB`, "Memory is a whole number of MiB, at least 256.");
    } else if (key === "diskGiB") {
      if (part === null && !largest) size.diskGiB = null;
      else if (isWhole(part, 1, 65_536)) size.diskGiB = part;
      else problem(`${path}.diskGiB`, `Disk is a whole number of GiB, at least 1${largest ? "" : ", or null for the base disk"}.`);
    } else problem(`${path}.${key}`, `A size has cores, memoryMiB and diskGiB, not "${key}".`, unknownKey(path, Object.keys(value), key, SIZE_SETTINGS));
  }
  return size;
}

function readKind(path: string, value: unknown, problem: ProblemAt): KindConfig | undefined {
  if (!isRecord(value)) {
    problem(path, "A kind is an object with enabled, presets, default, largest, spares and gpu.");
    return undefined;
  }
  const kind: { enabled?: boolean; presets?: Partial<Record<Preset, SizeChange>>; default?: Preset; largest?: SizeChange; spares?: number; gpu?: GpuPart } = {};
  for (const [key, part] of Object.entries(value)) {
    if (part === undefined || part === null) continue;
    if (key === "enabled") {
      if (typeof part === "boolean") kind.enabled = part;
      else problem(`${path}.enabled`, "enabled is true or false.");
    } else if (key === "default") {
      if (PRESETS.includes(part as Preset)) kind.default = part as Preset;
      else problem(`${path}.default`, "The default preset is small, medium or large.");
    } else if (key === "largest") {
      kind.largest = readSize(`${path}.largest`, part, true, problem);
    } else if (key === "spares") {
      if (typeof part === "number") kind.spares = part;
      else problem(`${path}.spares`, "Give the spare boxes as a number.");
    } else if (key === "gpu") {
      if ((GPU_PARTS as readonly unknown[]).includes(part)) kind.gpu = part as GpuPart;
      else problem(`${path}.gpu`, "A kind's GPU when not asked for is none, shared or whole.");
    } else if (key === "presets") {
      if (!isRecord(part)) {
        problem(`${path}.presets`, "presets is an object with small, medium and large.");
        continue;
      }
      const presets: Partial<Record<Preset, SizeChange>> = {};
      for (const [name, size] of Object.entries(part)) {
        if (size === undefined || size === null) continue;
        if (!PRESETS.includes(name as Preset)) problem(`${path}.presets.${name}`, `The presets are small, medium and large, not "${name}".`, unknownKey(`${path}.presets`, Object.keys(part), name, PRESET_NAMES));
        else presets[name as Preset] = readSize(`${path}.presets.${name}`, size, false, problem);
      }
      kind.presets = presets;
    } else problem(`${path}.${key}`, `A kind has enabled, presets, default, largest, spares and gpu, not "${key}".`, unknownKey(path, Object.keys(value), key, KIND_SETTINGS));
  }
  return kind;
}

/**
 * Whose fields `readFields` reads, for its messages: "Backend tart" or a
 * host of it, and the prefix the backend's keys had in BB's settings, if any.
 */
interface FieldOwner {
  readonly name: string;
  readonly unnamed: string;
  readonly settingsPrefix: string | null;
}

/**
 * Why `key` is not a field of `owner`'s, naming the key it has now when it
 * is the name BB's settings gave it before the document (029), such as
 * "tart-linux-image" for "linux-image".
 */
function unknownField(owner: FieldOwner, key: string, descriptors: Readonly<Record<string, FieldDescriptor>>): string {
  const prefix = owner.settingsPrefix;
  const current = prefix && key.startsWith(prefix) ? key.slice(prefix.length) : null;
  const hint =
    current && Object.hasOwn(descriptors, current)
      ? `That was its name in BB's settings; here it is "${current}".`
      : `The fields are ${Object.keys(descriptors).join(", ") || "none"}.`;
  return `${owner.name} has no field "${key}". ${hint}`;
}

function readFields(
  path: string,
  value: unknown,
  descriptors: Readonly<Record<string, FieldDescriptor>>,
  owner: FieldOwner,
  problem: ProblemAt,
  blockingProblem: ProblemAt,
  secrets: Record<string, string | null> | null,
  retired: readonly string[] = [],
  storedFields?: Record<string, unknown>,
  storedSecrets?: Readonly<Record<string, string>>,
): Record<string, FieldValue> {
  const fields: Record<string, unknown> = {};
  if (value === undefined) return fields as Record<string, FieldValue>;
  if (!isRecord(value)) {
    problem(path, "fields is an object.");
    return fields as Record<string, FieldValue>;
  }
  for (const [key, raw] of Object.entries(value)) {
    const descriptor = Object.hasOwn(descriptors, key) ? descriptors[key] : undefined;
    const at = `${path}.${key}`;
    if (!descriptor) {
      if (retired.includes(key)) continue;
      if (matchesStoredUnknownSecret(storedSecrets, key, raw)) continue;
      if (matchesStoredUnknown(storedFields, key, raw)) {
        fields[key] = raw;
        continue;
      }
      blockingProblem(at, unknownField(owner, key, descriptors), unknownKey(`${path}.fields`, Object.keys(value), key, `The fields of ${owner.unnamed} are ${Object.keys(descriptors).join(", ") || "none"}.`));
      continue;
    }
    if (isSecret(descriptor) && secrets) {
      if (raw === undefined || isSecretState(raw)) {
        if (isSecretState(raw) && !raw.set) secrets[key] = null;
        continue;
      }
      if (raw === null || typeof raw === "string") secrets[key] = raw === "" ? null : raw;
      else problem(at, `${descriptor.label} is a secret: give it as a string, null to clear it, or {"set": true} to keep it.`);
      continue;
    }
    if (raw === undefined || raw === null) continue;
    const type = descriptor.type === "select" || descriptor.type === "project" ? "string" : descriptor.type;
    if (typeof raw !== type) {
      problem(at, `${descriptor.label} is a ${type}.`);
      continue;
    }
    if (descriptor.type === "select" && !descriptor.options.includes(raw as string)) {
      problem(at, `${descriptor.label} is one of ${descriptor.options.join(", ")}.`);
      continue;
    }
    fields[key] = raw as FieldValue;
  }
  return fields as Record<string, FieldValue>;
}

function readBackend(
  index: number,
  value: unknown,
  drivers: readonly BackendDriver<any>[],
  problem: ProblemAt,
  blockingProblem: ProblemAt,
  secrets: Record<string, Record<string, string | null>>,
  stored?: ConfigDocument,
  storedSecrets?: Secrets,
): BackendConfig | null {
  if (!isRecord(value)) {
    problem(`backends.${index}`, "A backend is an object with id, type, enabled and fields.");
    return null;
  }
  const driver = drivers.find((candidate) => candidate.type === value.type);
  if (!driver) return unknownBackend(index, value, drivers, problem);
  const id = typeof value.id === "string" ? value.id : driver.type;
  const match = ID.exec(id);
  if (!match || match[1] !== driver.type) {
    problem(`backends.${index}.id`, `A ${driver.type} backend's ID is "${driver.type}", or "${driver.type}:<name>" with lower-case letters, digits and "-".`);
    return null;
  }
  const name = match[2];
  if (name !== undefined && driver.longestName !== undefined && name.length > driver.longestName) {
    const rule = `A ${driver.label} backend's name is at most ${driver.longestName} characters, so its tailnet names have room for each box's own name.`;
    problem(`backends.${index}.id`, `${rule} Give ${id} a shorter name.`, unnamedValue(`backends.${index}.id`, `${rule} Give this one a shorter name.`));
    return null;
  }
  const path = `backends.${id}`;
  const storedBackend = stored?.backends.find((candidate) => candidate.id === id && candidate.type === driver.type);
  const storedBackendObject = storedBackend as unknown as Record<string, unknown> | undefined;
  const known = new Set<string>(BACKEND_KNOWN_KEYS);
  const keptBackendKeys: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (known.has(key)) continue;
    if (matchesStoredUnknown(storedBackendObject, key, value[key])) keptBackendKeys[key] = value[key];
    else blockingProblem(`${path}.${key}`, `A backend has id, type, label, enabled, fields, warm, projects, kinds, onlyWhenNamed and hosts, not "${key}".`, unknownKey(path, Object.keys(value), key, BACKEND_SETTINGS));
  }
  let label: string | undefined;
  if (value.label !== undefined && value.label !== null) {
    if (typeof value.label === "string" && value.label.trim() && value.label.length <= 64) label = value.label.trim();
    else problem(`${path}.label`, "Give the backend a name of up to 64 characters, or leave it out.");
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") problem(`${path}.enabled`, "enabled is true or false.");
  const backendSecrets: Record<string, string | null> = {};
  const owner = `Backend ${id}`;
  const storedFields = storedBackend?.fields as Record<string, unknown> | undefined;
  const storedOwnSecrets = storedSecrets?.[id];
  const fields = readFields(`${path}`, value.fields, driver.fields, { name: owner, unnamed: `backend ${id}`, settingsPrefix: `${driver.type}-` }, problem, blockingProblem, backendSecrets, driver.retiredFields, storedFields, storedOwnSecrets);
  if (Object.keys(backendSecrets).length) secrets[id] = backendSecrets;

  const warm: Record<string, number> = {};
  if (value.warm !== undefined && value.warm !== null) {
    if (!isRecord(value.warm)) problem(`${path}.warm`, "warm is an object with a count per kind.");
    else for (const [kind, count] of Object.entries(value.warm)) {
      if (isUnknownKind(kind, drivers)) {
        const known = `The kinds are ${anyKnownKind(drivers).join(", ")}.`;
        problem(`${path}.warm.${kind}`, `There is no kind "${kind}". ${known}`, unknownKey(`${path}.warm`, Object.keys(value.warm), kind, known));
        continue;
      }
      if (typeof count !== "number") problem(`${path}.warm.${kind}`, `Give the warm ${kind} boxes as a number.`);
      else if (count !== 0) warm[kind] = count;
    }
  }

  const projects = readBackendProjects(`${path}.projects`, value.projects, problem);
  const kinds = readBackendKinds(`${path}.kinds`, value.kinds, driver, problem);
  if (value.onlyWhenNamed !== undefined && typeof value.onlyWhenNamed !== "boolean") problem(`${path}.onlyWhenNamed`, "onlyWhenNamed is true or false.");

  let hosts: HostConfig[] | undefined;
  if (value.hosts !== undefined && value.hosts !== null) {
    if (!driver.hostFields) problem(`${path}.hosts`, `${driver.label} has no hosts.`);
    else if (!Array.isArray(value.hosts)) problem(`${path}.hosts`, "hosts is a list.");
    else {
      hosts = [];
      value.hosts.forEach((host, n) => {
        const at = `${path}.hosts.${n}`;
        if (!isRecord(host)) return problem(at, "A host is an object with name, enabled and fields.");
        const storedHost = typeof host.name === "string" ? storedBackend?.hosts?.find((candidate) => candidate.name === host.name) : undefined;
        const storedHostObject = storedHost as unknown as Record<string, unknown> | undefined;
        const keptHostKeys: Record<string, unknown> = {};
        for (const key of Object.keys(host)) {
          if (HOST_KNOWN_KEYS.includes(key as (typeof HOST_KNOWN_KEYS)[number])) continue;
          if (matchesStoredUnknown(storedHostObject, key, host[key])) keptHostKeys[key] = host[key];
          else blockingProblem(`${at}.${key}`, `A host has name, enabled and fields, not "${key}".`, unknownKey(at, Object.keys(host), key, HOST_SETTINGS));
        }
        if (typeof host.name !== "string" || !HOST_NAME.test(host.name)) return problem(`${at}.name`, 'Name the host with lower-case letters, digits and "-".');
        if (host.enabled !== undefined && typeof host.enabled !== "boolean") problem(`${at}.enabled`, "enabled is true or false.");
        hosts!.push({
          ...keptHostKeys,
          name: host.name,
          enabled: host.enabled !== false,
          fields: readFields(`${at}`, host.fields, driver.hostFields!, { name: `Host ${host.name} of backend ${id}`, unnamed: `host ${n + 1} of backend ${id}`, settingsPrefix: null }, problem, blockingProblem, null, [], storedHost?.fields as Record<string, unknown> | undefined),
        });
      });
    }
  }
  return {
    ...keptBackendKeys,
    id,
    type: driver.type,
    ...(label ? { label } : {}),
    enabled: value.enabled === true,
    fields,
    ...(Object.keys(warm).length ? { warm } : {}),
    ...(projects.length ? { projects } : {}),
    ...(kinds.length ? { kinds } : {}),
    ...(value.onlyWhenNamed === true ? { onlyWhenNamed: true } : {}),
    ...(hosts ? { hosts } : {}),
  };
}

function readBackendKinds(path: string, value: unknown, driver: BackendDriver<any>, problem: ProblemAt): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    problem(path, "kinds is a list of kind IDs, or empty for every kind the backend can offer.");
    return [];
  }
  const kinds = [...new Set((value as string[]).map((kind) => kind.trim()).filter((kind) => kind.length))];
  const offerable = offerableKinds(driver);
  const canOffer = `${driver.label} can offer ${offerable.join(", ")}.`;
  for (const kind of kinds) {
    if (isEarlierKindId(kind)) problem(path, earlierWords(kind));
    else if (KIND_INFO[kind] && !offerable.includes(kind)) problem(path, `${driver.label} cannot offer ${kind} boxes. ${canOffer}`);
    else if (!offerable.includes(kind)) problem(path, `There is no kind "${kind}". ${canOffer}`);
  }
  return kinds;
}

export function offerableKinds(driver: Pick<BackendDriver<any>, "kinds" | "sharedKinds">): string[] {
  return [...new Set([...driver.kinds, ...(driver.sharedKinds ?? [])])];
}

export function backendOffersKind(backend: Pick<BackendConfig, "kinds">, kind: string): boolean {
  return !backend.kinds?.length || backend.kinds.includes(kind);
}

export function offeredOn(document: ConfigDocument, backend: Pick<BackendConfig, "kinds">, kind: string): boolean {
  return kindOn(document, kind) && backendOffersKind(backend, kind);
}

export const MOST_BACKEND_PROJECTS = 100;

function readBackendProjects(path: string, value: unknown, problem: ProblemAt): string[] {
  if (value === undefined || value === null) return [];
  const listed = Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim() && item.length <= 200);
  if (!listed) {
    problem(path, "projects is a list of BB project IDs, or empty for every project.");
    return [];
  }
  const projects = [...new Set((value as string[]).map((project) => project.trim()))];
  if (projects.length > MOST_BACKEND_PROJECTS) problem(path, `Keep a backend for up to ${MOST_BACKEND_PROJECTS} projects, or for every project with an empty list.`);
  return projects;
}

/**
 * A backend of a type this bb-box has no driver for, as after going back to
 * an earlier version: kept as it is, unchecked, so a draft that leaves it
 * alone can still be saved. checkDocument says it cannot run.
 */
function unknownBackend(
  index: number,
  value: Record<string, unknown>,
  drivers: readonly BackendDriver<any>[],
  problem: ProblemAt,
): BackendConfig | null {
  const type = value.type;
  const match = typeof value.id === "string" ? ID.exec(value.id) : null;
  if (typeof type !== "string" || !match || match[1] !== type) {
    const types = `The types are ${drivers.map((each) => each.type).join(", ")}.`;
    problem(`backends.${index}.type`, `There is no backend type "${String(type)}". ${types}`, unnamedValue(`backends.${index}.type`, `There is no backend type by the name backend ${index + 1} gives. ${types}`));
    return null;
  }
  const fields: Record<string, FieldValue> = {};
  for (const [key, field] of Object.entries(isRecord(value.fields) ? value.fields : {})) {
    if (typeof field === "string" || typeof field === "number" || typeof field === "boolean") fields[key] = field;
  }
  return {
    ...(value as unknown as BackendConfig),
    id: value.id as string,
    type,
    enabled: value.enabled === true,
    fields,
  };
}

/** The secrets once a draft's changes are applied. Only backends in the document keep theirs, and only its files theirs. */
export function withSecretChanges(stored: Secrets, changes: SecretChanges, document: ConfigDocument): Secrets {
  const next: Record<string, Record<string, string>> = {};
  const files: Record<string, string> = {};
  for (const file of document.general.files ?? []) {
    const key = contentKey(file.path);
    const change = changes[GENERAL_SECRETS]?.[key];
    const value = change === undefined ? stored[GENERAL_SECRETS]?.[key] : change;
    if (typeof value === "string") files[key] = value;
  }
  Object.assign(files, keptTailnetSecrets(document.general.tailnet, stored[GENERAL_SECRETS] ?? {}, changes[GENERAL_SECRETS] ?? {}));
  if (Object.keys(files).length) next[GENERAL_SECRETS] = files;
  for (const backend of document.backends) {
    const values: Record<string, string> = { ...stored[backend.id] };
    for (const [field, value] of Object.entries(changes[backend.id] ?? {})) {
      if (value === null) delete values[field];
      else values[field] = value;
    }
    if (Object.keys(values).length) next[backend.id] = values;
  }
  return next;
}

/**
 * A backend's part for its driver: every declared field, set or default, with
 * its secrets. A set of fields the driver inherits, all empty here, takes the
 * values of the first other backend of the type it names among `backends`,
 * the document's.
 */
function isFieldValue(value: unknown): value is FieldValue {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function declaredFields(fields: Readonly<Record<string, unknown>> | undefined, driver: BackendDriver<any>): Record<string, unknown> {
  const declared: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (Object.hasOwn(driver.fields, key)) declared[key] = value;
  }
  return declared;
}

export function backendPart(backend: BackendConfig, driver: BackendDriver<any>, secrets: Secrets, backends: readonly BackendConfig[] = []): BackendPart {
  const filled = (descriptors: Readonly<Record<string, FieldDescriptor>>, set: Readonly<Record<string, unknown>>, secret: Readonly<Record<string, string>>) => {
    const fields: Record<string, FieldValue | undefined> = {};
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (isSecret(descriptor)) fields[key] = secret[key];
      else {
        const value = set[key];
        const replacedIsSet = descriptor.replaces !== undefined && isFieldValue(set[descriptor.replaces]);
        fields[key] = isFieldValue(value) ? value : replacedIsSet ? undefined : (descriptor.default as FieldValue | undefined);
      }
    }
    return fields;
  };
  const fields = filled(driver.fields, backend.fields, secrets[backend.id] ?? {});
  const inherits = driver.inherits;
  const source = inherits && backends.find((other) => other.type === inherits.from && other.id !== backend.id);
  if (inherits && source) {
    const empty = (value: FieldValue | undefined) => value === undefined || (typeof value === "string" && !value.trim());
    for (const set of inherits.sets) {
      if (!set.every((key) => empty(fields[key]))) continue;
      for (const key of set) {
        const descriptor = driver.fields[key];
        const value = descriptor && isSecret(descriptor) ? secrets[source.id]?.[key] : source.fields[key];
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") fields[key] = value;
      }
    }
  }
  return {
    id: backend.id,
    fields,
    hosts: (backend.hosts ?? []).map((host) => ({ name: host.name, fields: filled(driver.hostFields ?? {}, host.fields, {}) })),
  };
}

/** The document as it leaves bb-box: each secret field as whether it is set, and with `versionOf`, its version. */
export function exported(document: ConfigDocument, secrets: Secrets, drivers: readonly BackendDriver<any>[], versionOf?: (owner: string, key: string) => number): ConfigDocument {
  const state = (owner: string, key: string, set: boolean): SecretState => (versionOf ? { set, version: versionOf(owner, key) } : { set });
  const files = document.general.files?.map((file) => ({ path: file.path, content: state(GENERAL_SECRETS, contentKey(file.path), secrets[GENERAL_SECRETS]?.[contentKey(file.path)] !== undefined) }));
  const tailnet = document.general.tailnet && exportedTailnet(document.general.tailnet, secrets[GENERAL_SECRETS] ?? {});
  return {
    ...document,
    general: {
      ...document.general,
      ...(files ? { files } : {}),
      ...(tailnet
        ? {
            tailnet: {
              ...tailnet,
              ...(tailnet.clientId ? { clientId: state(GENERAL_SECRETS, TAILNET_CLIENT_ID, tailnet.clientId.set) } : {}),
              ...(tailnet.clientSecret ? { clientSecret: state(GENERAL_SECRETS, TAILNET_CLIENT_SECRET, tailnet.clientSecret.set) } : {}),
            },
          }
        : {}),
    },
    backends: document.backends.map((backend) => {
      const driver = drivers.find((candidate) => candidate.type === backend.type);
      const ownDescriptor = (key: string) => (driver && Object.hasOwn(driver.fields, key) ? driver.fields[key] : undefined);
      const fields: Record<string, FieldValue | SecretState> = {};
      const ownSecrets = secrets[backend.id];
      for (const [key, value] of Object.entries(backend.fields)) {
        const descriptor = ownDescriptor(key);
        if (descriptor && isSecret(descriptor)) continue;
        if (isSecretState(value) && ownSecrets && Object.hasOwn(ownSecrets, key)) continue;
        fields[key] = value;
      }
      for (const [key, descriptor] of Object.entries(driver?.fields ?? {})) {
        if (isSecret(descriptor)) fields[key] = state(backend.id, key, ownSecrets !== undefined && Object.hasOwn(ownSecrets, key));
      }
      for (const key of Object.keys(ownSecrets ?? {})) {
        const descriptor = ownDescriptor(key);
        if (descriptor && isSecret(descriptor)) continue;
        if (!Object.hasOwn(fields, key)) fields[key] = state(backend.id, key, true);
      }
      return { ...backend, fields };
    }),
  };
}

/** An exported document as a person reads it: each secret as whether it is set, without its version. */
export function withoutSecretVersions(document: ConfigDocument, secretFields: Readonly<Record<string, readonly string[]>> = {}): ConfigDocument {
  const bare = <T,>(value: T): T => (isSecretState(value) ? ({ set: value.set } as T) : value);
  const tailnet = document.general.tailnet;
  return {
    ...document,
    general: {
      ...document.general,
      ...(document.general.files ? { files: document.general.files.map((file) => (file.content === undefined ? file : { ...file, content: bare(file.content) })) } : {}),
      ...(tailnet ? { tailnet: { ...tailnet, ...(tailnet.clientId ? { clientId: bare(tailnet.clientId) } : {}), ...(tailnet.clientSecret ? { clientSecret: bare(tailnet.clientSecret) } : {}) } } : {}),
    },
    backends: document.backends.map((backend) => {
      const keys = secretFields[backend.id];
      if (!keys?.length) return backend;
      const secrets = new Set(keys);
      return { ...backend, fields: Object.fromEntries(Object.entries(backend.fields).map(([key, value]) => [key, secrets.has(key) ? bare(value) : value])) };
    }),
  };
}

/** The document as stored: no secret field, and of the files for every box only their paths. */
export function withoutSecrets(document: ConfigDocument, drivers: readonly BackendDriver<any>[], secrets?: Secrets): ConfigDocument {
  const files = document.general.files?.map((file) => ({ path: file.path }));
  const tailnet = document.general.tailnet;
  return {
    ...document,
    general: { ...document.general, ...(files ? { files } : {}), ...(tailnet ? { tailnet: { mode: tailnet.mode, ...(tailnet.tags ? { tags: tailnet.tags } : {}) } } : {}) },
    backends: document.backends.map((backend) => {
      const driver = drivers.find((candidate) => candidate.type === backend.type);
      const ownDescriptor = (key: string) => (driver && Object.hasOwn(driver.fields, key) ? driver.fields[key] : undefined);
      const ownSecrets = secrets?.[backend.id];
      const fields: Record<string, FieldValue> = {};
      for (const [key, value] of Object.entries(backend.fields)) {
        const descriptor = ownDescriptor(key);
        if (descriptor && isSecret(descriptor)) continue;
        if (!descriptor && isSecretState(value) && ownSecrets && Object.hasOwn(ownSecrets, key)) continue;
        fields[key] = value as FieldValue;
      }
      return { ...backend, fields };
    }),
  };
}

/** Boxes in use, for the checks that refuse to remove or rename what has boxes. */
export interface InUse {
  /** Boxes by backend ID, any state but gone, acquiring and releasing too. */
  readonly backends: ReadonlyMap<string, number>;
  /** Boxes by backend ID and the name of a host the configuration lists. */
  readonly hosts: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Snapshots bb-box records by backend ID (070), with how many there are and their size and price in words. */
  readonly snapshots?: ReadonlyMap<string, { readonly count: number; readonly words: string }>;
  /** Snapshots a provider holds on its account for this install, kept or not, by the ID of a backend being removed (070 unit 11b), or why they could not be listed. */
  readonly onProvider?: ReadonlyMap<string, ({ readonly count: number; readonly words: string } | { readonly unread: string }) & { readonly charges?: boolean }>;
  readonly previousBackends?: readonly BackendConfig[];
}

export const NOTHING_IN_USE: InUse = { backends: new Map(), hosts: new Map() };

/**
 * Every problem in a document whose shape `readDraft` checked. With `before`,
 * the document it replaces, also refuses removing a backend or host that has
 * boxes.
 */
export function checkDocument(
  document: ConfigDocument,
  secrets: Secrets,
  drivers: readonly BackendDriver<any>[],
  inUse: InUse = NOTHING_IN_USE,
): Problem[] {
  const problems: Problem[] = [];
  const problem: ProblemAt = (path, message, unnamed) => problems.push({ path, message, ...(unnamed ? { unnamed } : {}) });
  const kinds = knownKinds(drivers);

  for (const [id, kind] of Object.entries(document.kinds)) {
    const path = `kinds.${id}`;
    if (isEarlierKindId(id)) {
      problem(path, earlierWords(id));
      continue;
    }
    if (!kinds.includes(id)) {
      problem(path, `There is no kind "${id}". The kinds are ${kinds.join(", ")}.`, isUnknownKind(id, drivers) ? unknownKey("kinds", Object.keys(document.kinds), id, `The kinds are ${kinds.join(", ")}.`) : undefined);
      continue;
    }
    const sizes = kindSizes(id, sizeChanges({ [id]: kind }));
    for (const preset of PRESETS) {
      if (!fits(sizes.presets[preset], sizes.largest)) {
        problem(`${path}.presets.${preset}`, `The ${preset} ${id} preset, ${describeSize(sizes.presets[preset])}, is above the largest size, ${describeSize(sizes.largest)}.`);
      }
      const tooSmall = belowLeast(id, sizes.presets[preset]);
      if (tooSmall) problem(`${path}.presets.${preset}`, `The ${preset} ${id} preset is too small. ${tooSmall}`);
    }
    if (kind.spares !== undefined && !isWhole(kind.spares, 0, MAX_SPARES)) problem(`${path}.spares`, `Keep 0 to ${MAX_SPARES} spare ${id} boxes.`);
    if (kind.gpu !== undefined && !KINDS_WITH_GPU_DEFAULT.includes(id)) problem(`${path}.gpu`, `${id} boxes have no GPU part, so the kind has no GPU when not asked for. Only ${KINDS_WITH_GPU_DEFAULT.join(" and ")} have one.`);
  }

  for (const missing of tailnetProblems(document.general.tailnet, secrets[GENERAL_SECRETS] ?? {})) problem(missing.path, missing.message);

  const defaultKind = document.general.defaultKind;
  if (defaultKind !== undefined) {
    if (isEarlierKindId(defaultKind)) problem("general.defaultKind", earlierWords(defaultKind));
    else if (!kinds.includes(defaultKind)) problem("general.defaultKind", `There is no kind "${defaultKind}". The kinds are ${kinds.join(", ")}.`, isUnknownKind(defaultKind, drivers) ? unnamedValue("general.defaultKind", `No backend offers the kind general.defaultKind names. The kinds are ${kinds.join(", ")}.`) : undefined);
    else if (!kindOn(document, defaultKind)) problem("general.defaultKind", `The default kind, ${defaultKind}, is off. Turn it on, or pick another.`);
  }

  const seen = new Set<string>();
  const types = new Set<string>();
  /** Backends of a type that may have several, by type and host. */
  const hosts = new Map<string, string>();
  for (const backend of document.backends) {
    const path = `backends.${backend.id}`;
    const driver = drivers.find((candidate) => candidate.type === backend.type);
    if (seen.has(backend.id)) {
      problem(path, `Backend ${backend.id} is listed twice.`);
      continue;
    }
    seen.add(backend.id);
    if (!driver) {
      problem(path, `This version of ${PRODUCT} has no ${backend.type} backend, so ${backend.id} does not run. Its boxes wait for a version that has it.`, unnamedValue(`backends.${document.backends.indexOf(backend)}`, `This version of ${PRODUCT} has no backend of the type backend ${document.backends.indexOf(backend) + 1} gives, so it does not run. Its boxes wait for a version that has it.`));
      continue;
    }
    for (const [kind, count] of Object.entries(backend.warm ?? {})) {
      if (isEarlierKindId(kind)) problem(`${path}.warm.${kind}`, earlierWords(kind));
      else if (!driver.kinds.includes(kind)) problem(`${path}.warm.${kind}`, `${driver.label} makes ${driver.kinds.join(", ")}, not ${kind}.`);
      else if (!isWhole(count, 0, MAX_WARM)) problem(`${path}.warm.${kind}`, `Keep 0 to ${MAX_WARM} warm ${kind} boxes.`);
    }
    if (driver.several) {
      const own = driver.several(declaredFields(backend.fields, driver));
      const host = `${backend.type} ${own}`;
      const other = own === null ? undefined : hosts.get(host);
      if (other !== undefined) problem(path, `${backend.id} and ${other} are both ${driver.label} on ${own || "the default host"}. Give each its own host, or remove one.`);
      else if (own !== null) hosts.set(host, backend.id);
    } else if (types.has(backend.type)) problem(path, `${PRODUCT} runs one ${driver.label} backend for now. Remove ${backend.id}.`);
    types.add(backend.type);
    const names = new Set<string>();
    for (const [n, host] of (backend.hosts ?? []).entries()) {
      if (names.has(host.name)) problem(`${path}.hosts.${n}.name`, `Host ${host.name} is listed twice. Give each host its own name.`);
      names.add(host.name);
    }
    const warn = (at: string, message: string) => problems.push({ path: at, message, warning: true });
    const retired = driver.retiredFields ?? [];
    for (const key of Object.keys(backend)) {
      if (BACKEND_KNOWN_KEYS.includes(key as (typeof BACKEND_KNOWN_KEYS)[number])) continue;
      warn(`${path}.${key}`, `Backend ${backend.id} has unknown key "${key}". ${KEPT_NOT_USED}`);
    }
    const fieldKeys = Object.keys(backend.fields ?? {});
    const ownSecrets = secrets[backend.id] ?? {};
    const extraSecretKeys = Object.keys(ownSecrets).filter((key) => !(Object.hasOwn(driver.fields, key) && isSecret(driver.fields[key]!)) && !retired.includes(key) && !fieldKeys.includes(key));
    for (const key of fieldKeys) {
      if (Object.hasOwn(driver.fields, key) || retired.includes(key)) continue;
      warn(`${path}.${key}`, `Backend ${backend.id} has unknown field "${key}". ${KEPT_NOT_USED}`);
    }
    for (const key of extraSecretKeys) {
      warn(`${path}.${key}`, `Backend ${backend.id} has unknown secret field "${key}". ${KEPT_NOT_USED}`);
    }
    for (const [n, host] of (backend.hosts ?? []).entries()) {
      const at = `${path}.hosts.${n}`;
      for (const key of Object.keys(host)) {
        if (HOST_KNOWN_KEYS.includes(key as (typeof HOST_KNOWN_KEYS)[number])) continue;
        warn(`${at}.${key}`, `Host ${host.name} of backend ${backend.id} has unknown key "${key}". ${KEPT_NOT_USED}`);
      }
      for (const key of Object.keys(host.fields ?? {})) {
        if (Object.hasOwn(driver.hostFields ?? {}, key)) continue;
        warn(`${at}.${key}`, `Host ${host.name} of backend ${backend.id} has unknown field "${key}". ${KEPT_NOT_USED}`);
      }
    }
    const parsed = driver.parse(backendPart(backend, driver, secrets, document.backends));
    if (!parsed.ok) for (const each of parsed.problems) problem(each.path ? `${path}.${each.path}` : path, each.message);
  }

  for (const [id, count] of inUse.backends) {
    if (count > 0 && !seen.has(id)) problem(`backends.${id}`, `Backend ${id} has ${plural(count, "box")}, so it cannot be removed or renamed. Turn it off and release them first.`);
  }
  for (const previous of inUse.previousBackends ?? []) {
    const count = inUse.backends.get(previous.id) ?? 0;
    if (count <= 0) continue;
    const next = document.backends.find((backend) => backend.id === previous.id);
    if (!next || next.type !== previous.type) continue;
    const driver = drivers.find((candidate) => candidate.type === previous.type);
    if (!driver?.keepsIdentityWhileInUse || !driver.several) continue;
    const beforeId = driver.several(declaredFields(previous.fields, driver));
    const afterId = driver.several(declaredFields(next.fields, driver));
    if (beforeId !== null && afterId !== null && beforeId !== afterId) {
      problem(`backends.${previous.id}`, `Backend ${previous.id} has ${plural(count, "box")} on ${beforeId}, so it cannot switch to ${afterId}. Release them first.`);
    }
  }
  for (const [id, held] of inUse.snapshots ?? []) {
    if (held.count > 0 && !seen.has(id)) {
      problem(
        `backends.${id}`,
        `Backend ${id} holds ${held.words}, so it cannot be removed or renamed. Delete them first, or forget them with bb box snapshot forget ${id}: ${PRODUCT} then drops its records of them, and they may still exist there and be billed.`,
      );
    }
  }

  for (const [id, held] of inUse.onProvider ?? []) {
    if (seen.has(id)) continue;
    const left = leftAfterRemoval(held.charges ?? true);
    if ("unread" in held) {
      problem(`backends.${id}`, `${PRODUCT} could not list the snapshots backend ${id} holds ${left.where} (${held.unread.replace(/\.$/, "")}), so it does not remove it: one left there ${left.stays}, with nothing to delete it. Try again once it answers.`);
    } else if (held.count > 0) {
      problem(
        `backends.${id}`,
        `Backend ${id} has ${plural(held.count, "snapshot")} ${left.where}, kept or not, which ${left.stays} after it is removed, with nothing to delete ${held.count === 1 ? "it" : "them"}: ${held.words}. Delete ${held.count === 1 ? "it" : "them"} first: bb box snapshot delete <box> <snapshot> deletes each one ${PRODUCT} records, as bb box snapshot list --all names them; delete any other ${left.elsewhere}.`,
      );
    }
  }

  // Projects' images (049): Linux kinds for now, and one image a project's boxes of a kind get.
  const claimed = new Map<string, string>();
  for (const [name, image] of Object.entries(document.images ?? {})) {
    const path = `images.${name}`;
    if (!IMAGE_NAME.test(name) || name === "standard") problem(path, `${IMAGE_NAME_RULE} "${name}" is not one.`, unknownKey("images", Object.keys(document.images ?? {}), name, IMAGE_NAME_RULE));
    for (const kind of image.kinds) {
      if (!kinds.includes(kind)) problem(`${path}.kinds`, `There is no kind "${kind}". The kinds are ${kinds.join(", ")}.`, isUnknownKind(kind, drivers) ? unnamedValue(`${path}.kinds`, `No backend offers a kind image ${name} lists. The kinds are ${kinds.join(", ")}.`) : undefined);
      else if (!kind.startsWith("linux")) problem(`${path}.kinds`, `An image's script is a Linux one for now, and ${kind} is not a Linux kind.`);
    }
    for (const [key, text] of [["script", image.script], ["check", image.check ?? ""]] as const) {
      const bytes = new TextEncoder().encode(text).length;
      if (bytes > IMAGE_SCRIPT_BYTES) problem(`${path}.${key}`, `The ${key} is ${Math.ceil(bytes / 1024)} KiB; ${PRODUCT} keeps up to ${IMAGE_SCRIPT_BYTES / 1024} KiB.`);
    }
    for (const project of image.projects) {
      for (const kind of image.kinds) {
        const other = claimed.get(`${project} ${kind}`);
        if (other) problem(`${path}.kinds`, `Project ${project}'s ${kind} boxes would get both ${other} and ${name}. Give each project one image a kind.`);
        else claimed.set(`${project} ${kind}`, name);
      }
    }
  }
  for (const [id, hosts] of inUse.hosts) {
    const backend = document.backends.find((candidate) => candidate.id === id);
    if (!backend) continue;
    for (const [name, count] of hosts) {
      if (count > 0 && !(backend.hosts ?? []).some((host) => host.name === name)) {
        problem(`backends.${id}.hosts`, `Host ${name} has ${plural(count, "box")}, so it cannot be removed or renamed. Turn it off and release them first.`);
      }
    }
  }
  return problems;
}

function leftAfterRemoval(charges: boolean): { readonly where: string; readonly stays: string; readonly elsewhere: string } {
  return charges
    ? { where: "on its provider's account", stays: "would go on costing", elsewhere: "in the provider's own dashboard" }
    : { where: "on its host", stays: "would stay and take its disk", elsewhere: "on the host itself" };
}

function plural(count: number, word: string): string {
  return `${count} ${count === 1 ? word : word.endsWith("x") ? `${word}es` : `${word}s`}`;
}

/** The backend ID a problem's path is in, or null for the general and kinds parts and the document's shape. */
export function backendOf(problem: Problem, document: ConfigDocument): string | null {
  const match = /^backends\.([^.]+)(?:\.|$)/.exec(problem.path);
  if (!match) return null;
  return document.backends.some((backend) => backend.id === match[1]) ? match[1]! : null;
}

/**
 * The problems that stop a write: all but those of a backend that is off and
 * has no boxes, which can be saved part way through its setup (029).
 */
export function blocking(problems: readonly Problem[], document: ConfigDocument, inUse: InUse, drivers: readonly BackendDriver<any>[]): Problem[] {
  return problems.filter((problem) => {
    if (problem.warning) return false;
    if (problem.blocks) return true;
    const id = backendOf(problem, document);
    if (id === null) return true;
    const backend = document.backends.find((candidate) => candidate.id === id)!;
    // A backend of a type this version lacks cannot be fixed here, so it never stops a save.
    if (!drivers.some((driver) => driver.type === backend.type)) return false;
    return backend.enabled || (inUse.backends.get(id) ?? 0) > 0 || /^backends\.[^.]+$/.test(problem.path);
  });
}

/** The shipped sizes of each kind, for the page's placeholders. */
export function kindDefaults(drivers: readonly BackendDriver<any>[]): Record<string, { enabled: true; presets: Record<Preset, MachineSize>; default: Preset; largest: MachineSize }> {
  return Object.fromEntries(
    knownKinds(drivers).map((kind) => {
      const sizes = kindSizes(kind);
      return [kind, { enabled: true as const, presets: { ...sizes.presets }, default: sizes.default, largest: sizes.largest }];
    }),
  );
}
