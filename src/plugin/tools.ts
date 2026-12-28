import { factsOnly } from "../core/advice.ts";
import { byAgent } from "../core/box-log.ts";
import { mayReadEvent, type Caller, type Standing } from "../core/snapshot.ts";
import { inSlot, noDesktopRefusal, noDesktopRefusalForAgent, SHARED_MACOS_WORDS } from "../core/device-host.ts";
import { toolsForPurposes } from "./purposes.ts";
import type { BbPluginApi, PluginAgentToolResult } from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { z } from "zod";
import { ONLY_THE_USER_RELEASES, ONLY_THE_USER_RELEASES_USERS_MACHINE, BoxError, ChangedHands, OPERATOR, SPARES, describeErrorForAgent, errorForAgent, failedStartErrorForAgent, isAcquiring, isFailedStartUnknown, isUnansweredStart, silenceErrorForAgent, stopOutcomeWords, unansweredErrorForAgent, usersMachineRefusal, usersMachineWarning, type BoxErrorCode, type BoxRecord } from "../core/boxes.ts";
import { kindsSetForAgent } from "../core/backend-kinds.ts";
import { namedOnlyKindLine } from "../core/only-when-named.ts";
import { boxFileSum, readStream, settlePart, writePart, type FileSum } from "../core/copy.ts";
import { SCAN_SCRIPT, draftImage } from "../core/draft.ts";
import { JOB_DAYS, JOB_ID, newJobId } from "../core/in-box.ts";
import { unpassedVariablesLine } from "../core/variables.ts";
import { describeSize } from "../core/sizes.ts";
import { listWords, type DeviceState } from "../core/device.ts";
import { wholeCardsOffInList } from "../core/gpu.ts";
import { fontFiles } from "../core/record-font.ts";
import { RECORD_DIR, RECORD_LIMIT_S, RECORD_START_EXITS, RECORD_STEP_EXITS, RECORD_STOP_EXITS, SCENE_BUNDLE, boxClockScript, chaptersOf, clockOffset, parsePrepared, parseRecordResult, planClip, previewFrameHeight, recordMakeScript, recordPage, recordPrepareScript, recordStartScript, recordStepScript, sceneBundle, driverDrawsAgentCursor, withAgentCursorHidden, withInputs, type Chapter, type ClipPlan, type ClockReading } from "../core/record.ts";
import { GRANT_PERMISSIONS, desktopDisplays, type Backend, type BoxGrants, type GrantBlock } from "../backends/types.ts";
import type { RunResult } from "../transports/types.ts";
import { DRAIN_MS, Detached, Drain, Restarted } from "./drain.ts";
import { ANDROID_ID_FIRST_BOOT_WORDS } from "../core/device-settings.ts";
import { wantsDevice, type ClaimSwitch } from "./devices.ts";
import { captionDeviceRecording, deviceClipWords, fetchedWords, readyClipFfmpeg, recordsDevice, startDeviceRecording, stopDeviceRecording, type DeviceRecordDeps } from "./record-device.ts";
import type { BbBox } from "./setup.ts";
import { snapshotStatusLine } from "./snapshot-words.ts";
import { adminText, boxDetail, eventForAgent, historyText, RECENT_EVENTS, transferWords, TO_YOUR_MACHINES, deviceLines, devicesText, joinAgainWords, placementText, kindResizeText, kindSnapshotText, resizeText, dockerText, boxLine, boxSize, draftText, idleWords, imagesText, next, startingWords, tryText, type KindView, type ReachView } from "./views.ts";

/** Output kept per stream; beyond it, the head and tail are kept. */
import { PRODUCT } from "../brand.ts";
export const RUN_OUTPUT_BYTES = 32 * 1024;
/** Largest file box_copy moves through BB's file API; a larger one streams through the worker on the thread's machine (#492). */
export const COPY_MAX_BYTES = 16 * 1024 * 1024;
const RUN_TIMEOUT_S = 10 * 60;
/**
 * How long box_run waits for a command (#486). BB ends a tool call at about
 * five minutes with "terminated", without telling the plugin, so box_run
 * returns before then, and the command goes on as a job (#414). A Windows
 * command in the desktop session, which has no job yet, is stopped then.
 */
export const RUN_WAIT_MS = 270_000;
export const COPY_SMALL_SUM_TIMEOUT_MS = 45_000;
/** How long box_run waits, after a command lost its box, to see whether bb-box is stopping for a deploy (#415). */
const LOST_BOX_MS = 10_000;
const TOOL_JOIN_WAIT_MS = 2 * 60_000;
const RUN_TIMEOUT_MAX_S = 60 * 60;

export const HINTS: Record<BoxErrorCode, string | null> = {
  not_found: "box_list lists this thread's boxes.",
  unknown_kind: "box_list lists the kinds this thread can acquire.",
  unknown_provider: "box_list ends each kind's line with its providers, in the words \"on\" takes, one or a list. Without \"on\", a box goes to the first provider with room, skipping providers offered only when named.",
  invalid_size: "A box fits within the largest size this names. box_list gives each kind's presets and largest custom size, and a provider can hold less than a preset.",
  limit_reached: null,
  no_capacity: null,
  not_ready: "box_status gives the box's state, and box_start starts a stopped box.",
  unsupported: "box_status says what the box can do.",
  backend_off: null,
  released: null,
  unreachable: "box_status gives the box's state.",
  invalid_name: "A name is a lower-case letter, then letters, digits and \"-\".",
  unknown_device: "device takes one of the devices this names. Without it, the box has the kind's first.",
  not_owner: "box_run, box_copy and the other box tools work on it. Its owner releases or stops it.",
  memory_in_use: "A size with at least the memory this names fits. box_resize with check says what a size would change.",
  needs_restart: "box_resize with restart true makes the change, and ends everything running in the box. box_resize with check says which parts change live.",
  in_use: null,
  no_image: null,
  home_in_container: null,
  volume_not_remounted: null,
  home_not_owned: null,
  home_empty: null,
  home_in_use: null,
  home_owner_mismatch: null,
  multiple_backends: null,
  box_exists: null,
  release_pending: null,
  restarting: `box_run takes new commands once ${PRODUCT} is back.`,
  reconnecting: `${PRODUCT} is usually back within a minute. The box, and the commands and jobs in it, go on.`,
  locked: `${PRODUCT} cannot unlock a guest itself. The command this names unlocks it on the host.`,
  failed: "box_status gives the box's state.",
  reused_request: "A request ID names one take, delete or restore. The same ID repeats the same call.",
  try_again: "This holds only for now, not for good. It ends once what it names has changed.",
  needs_yes: "box_restore asks for a yes in the thread with a form.",
  unflushed: "Nothing changed.",
  invalid_value: "It takes a value within what this names.",
};

const NO_HINT = "";

const REFUSAL_DIRECTS = /\b(?:A box with gpu \w+ (?:has|shares)|The box keeps its|A linux-desktop-cpu box has|A fork with gpu)\b|\bWithout gpu,/;
const REFUSAL_NAMES_ITS_TOOL = /(?:^|[.:] )box_[a-z_]+ (?:with [^.]*? )?[a-z]+s\b|\bbb box [a-z]/m;

function refusalTakesNoHint(said: string): boolean {
  return REFUSAL_DIRECTS.test(said) || REFUSAL_NAMES_ITS_TOOL.test(said) || refusesUsersMachine(said);
}

function refusesUsersMachine(said: string): boolean {
  return said.includes(ONLY_THE_USER_RELEASES);
}

export function agentErrorText(error: unknown, action: string, hint: string): string {
  const said = describeErrorForAgent(error, action);
  return error instanceof ChangedHands ? said : withHint(said, hint);
}

function withHint(said: string, hint: string): string {
  return `${said}${hint === NO_HINT || refusalTakesNoHint(said) ? "" : next(hint)}`;
}

const ACQUIRE_HINTS: Partial<Record<BoxErrorCode, string>> = { unsupported: HINTS.unknown_kind! };
const STATUS_HINTS: Partial<Record<BoxErrorCode, string>> = { not_ready: NO_HINT, unsupported: NO_HINT, unreachable: NO_HINT, failed: NO_HINT };

export function failure(
  error: unknown,
  action: string,
  hints: Partial<Record<BoxErrorCode, string>> = {},
  fallback = "box_status gives the box's state.",
): PluginAgentToolResult {
  const hint = error instanceof BoxError ? (hints[error.code] ?? HINTS[error.code] ?? NO_HINT) : fallback;
  return { content: [{ type: "text", text: agentErrorText(error, action, hint) }], isError: true };
}

export function withoutStop(text: string): string {
  return text.replace(/[.!?]+$/, "");
}

export function seenByAgent(box: BoxRecord): BoxRecord {
  const rawWaiting = box.agentWaitingOn !== undefined && box.agentWaitingOn !== null ? box.agentWaitingOn : box.waitingOn;
  const waitingOn = rawWaiting ? factsOnly(rawWaiting, "").replace(/:\s*\./g, ".") || null : rawWaiting;
  const backendLabel = factsOnly(box.backendLabel, "").replace(/\.+$/, "").trim() || box.backend;
  const enrol =
    box.enrol.state === "failed"
      ? {
          ...box.enrol,
          error: box.enrol.agentError ?? (box.enrol.error ? factsOnly(box.enrol.error, "Enrolment failed.") : null),
        }
      : box.enrol;
  return {
    ...box,
    backendLabel,
    enrol,
    error: errorForAgent(box),
    unanswered: box.unanswered ? { ...box.unanswered, error: unansweredErrorForAgent(box.unanswered), agentError: null } : box.unanswered,
    startFailed: box.startFailed ? { ...box.startFailed, error: failedStartErrorForAgent(box.startFailed), agentError: null } : box.startFailed,
    silence: box.silence ? { ...box.silence, error: silenceErrorForAgent(box.silence), agentError: null } : box.silence,
    waitingOn,
    resize: box.resize?.error ? { ...box.resize, error: factsOnly(box.resize.error, "") || null } : box.resize,
    guest: box.guest?.facts ? { ...box.guest, facts: box.guest.facts.map((fact) => ({ ...fact, value: factsOnly(fact.value, "") })).filter((fact) => fact.value) } : box.guest,
  };
}

function reachSeenByAgent(reach: ReachView | null | undefined): ReachView | null | undefined {
  if (!reach) return reach;
  if (reach.is === "not-answering") return { ...reach, error: factsOnly(reach.error, "It did not answer.") };
  if (reach.is === "backend-silent") {
    return {
      ...reach,
      backend: factsOnly(reach.backend, "").replace(/\.+$/, "").trim() || reach.backend,
      error: factsOnly(reach.error, "Its backend did not answer."),
      ...(reach.boxSilent ? { boxSilent: { ...reach.boxSilent, error: factsOnly(reach.boxSilent.error, "It did not answer.") } } : {}),
    };
  }
  return reach;
}

function readySilentHints(box: BoxRecord, app: BbBox, reach: ReachView | null | undefined): string[] {
  const backend = app.backends.get(box.backend);
  if (reach?.is === "backend-silent") {
    return [`box_status with box "${box.name}" checks its provider.`];
  }
  return [
    ...(app.boxes.canStopStart(box) ? [`box_stop with box "${box.name}" stops it.`] : []),
    ...releaseOr(box, `box_release deletes it and its disk.`, backend),
  ];
}

function unansweredHints(box: BoxRecord, app: BbBox): string[] {
  const backend = app.backends.get(box.backend);
  const stopHint = app.boxes.stopTurnsOff(box)
    ? `box_start with box "${box.name}" checks whether it answers, and box_stop with box "${box.name}" turns it off and loses what is in its memory unless it answers at the stop.`
    : `box_start with box "${box.name}" checks whether it answers, and box_stop with box "${box.name}" stops it.`;
  return [
    ...(app.boxes.canStopStart(box) ? [stopHint] : []),
    ...releaseOr(box, `box_release deletes it and its disk.`, backend),
  ];
}

function failedStartHints(box: BoxRecord, app: BbBox): string[] {
  const backend = app.backends.get(box.backend);
  const stopHint = app.boxes.stopTurnsOff(box)
    ? `box_start with box "${box.name}" starts it, and box_stop with box "${box.name}" turns it off and loses what is in its memory unless it answers at the stop.`
    : `box_start with box "${box.name}" starts it, and box_stop with box "${box.name}" stops it.`;
  return [
    `box_status with box "${box.name}" checks its provider.`,
    ...(app.boxes.canStopStart(box) ? [stopHint] : []),
    ...releaseOr(box, `box_release deletes it and its disk.`, backend),
  ];
}

export function deviceSeenByAgent(state: DeviceState): DeviceState {
  const power = state.power;
  return power.is === "failed" ? ({ ...state, power: { ...power, error: { ...power.error, words: factsOnly(power.error.words, "It failed.") } } } as DeviceState) : state;
}

/** box_run's answer when bb-box restarted while its command ran: `sure` when bb-box stopped it itself (#405). */
function restarted(box: BoxRecord, job: string, sure: boolean, jobless: boolean): PluginAgentToolResult {
  const text =
    jobless
      ? `${PRODUCT} restarted, as for an update, while the command ran in box ${box.name}. A Windows command in the desktop session ends with ${PRODUCT}'s connection, so it stopped.`
      : `${PRODUCT} restarted, as for an update, while the command ran in box ${box.name}. It ${sure ? "goes" : "may go"} on there as job ${job}.${next(`box_job with box "${box.name}" and job "${job}" gives its exit code and output once it ends. ${PRODUCT} is usually back within seconds, and until then the box may not answer.`)}`;
  return { content: [{ type: "text", text }], isError: true };
}

export async function runsOnBox(app: Pick<BbBox, "workspace">, threadId: string, box: Pick<BoxRecord, "enrol">, signal?: AbortSignal): Promise<boolean> {
  if (!box.enrol.hostId) return false;
  try {
    return (await app.workspace(threadId, signal)).hostId === box.enrol.hostId;
  } catch {
    return true;
  }
}

export function thread(threadId: string | undefined): string {
  if (!threadId) throw new BoxError("unsupported", `${PRODUCT} tools work only inside a BB thread.`);
  return threadId;
}

export function using(box: BoxRecord, backend?: Pick<Backend, "homeVolume"> | null): string[] {
  return [`box_run runs commands in box "${box.name}", and box_copy moves files.`, ...whenDone(box, backend)];
}


function whenDone(box: BoxRecord, backend?: Pick<Backend, "homeVolume"> | null): string[] {
  return box.usersMachine ? [usersMachineWarning(box, backend)] : [`box_release deletes it and its disk.`];
}


function releaseOr(box: BoxRecord, words: string, backend?: Pick<Backend, "homeVolume"> | null): string[] {
  return box.usersMachine ? [usersMachineWarning(box, backend)] : [words];
}

function releaseDeadOr(box: BoxRecord, words: string): string[] {
  return box.usersMachine ? [ONLY_THE_USER_RELEASES_USERS_MACHINE] : [words];
}

function runText(box: BoxRecord, result: RunResult): string {
  return outputText(
    result.timedOut
      ? `Timed out in box ${box.name} after ${(result.durationMs / 1000).toFixed(1)} s.`
      : `Exit code ${result.exitCode ?? "none (killed)"} in box ${box.name}, after ${(result.durationMs / 1000).toFixed(1)} s.`,
    result,
  );
}

function outputText(headline: string, result: { stdout: string; stderr: string; truncated?: boolean }): string {
  const parts = [headline];
  if (result.stdout) parts.push(`stdout:\n${result.stdout}`);
  if (result.stderr) parts.push(`stderr:\n${result.stderr}`);
  if (!result.stdout && !result.stderr) parts.push("No output.");
  if (result.truncated) parts.push(`Output was cut to the first and last ${RUN_OUTPUT_BYTES / 2 / 1024} KiB of each stream. A file the command writes keeps the whole of it, and box_copy copies it out.`);
  return parts.join("\n\n");
}

/** Path rules for a workspace: Windows ones when its directory is a Windows path. */
function pathsOf(root: string | null): typeof posix {
  return root && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(root) ? win32 : posix;
}

/** BB's file API takes absolute paths: a relative one is under the workspace's directory. */
export function workspacePath(root: string | null, path: string): string {
  const paths = pathsOf(root);
  if (paths.isAbsolute(path)) return paths.normalize(path);
  if (!root) throw new Error(`${path} is a relative path, and this thread's workspace has no directory. Give an absolute path.`);
  return paths.resolve(root, path);
}

/** How a path names the thread's storage folder: `$BB_THREAD_STORAGE` or `${BB_THREAD_STORAGE}` first, as an agent's shell would expand it. */
const STORAGE_PREFIX = /^\$(?:\{BB_THREAD_STORAGE\}|BB_THREAD_STORAGE)(?=$|[\\/])/;

/** A file of the thread's own, for BB's file API: its host, its absolute path and the folder BB keeps it within. */
export interface ThreadFile {
  readonly hostId: string;
  readonly path: string;
  readonly rootPath: string | undefined;
  /** In the thread's storage folder, not the workspace. */
  readonly stored: boolean;
}

/**
 * A path in the thread's storage folder (#482), named by its variable or by
 * its absolute path, or null when the path is not in it.
 */
export function storageFile(path: string, storage: { hostId: string; path: string } | null): ThreadFile | null {
  if (!storage) return null;
  const paths = pathsOf(storage.path);
  const named = STORAGE_PREFIX.test(path) ? paths.join(storage.path, path.replace(STORAGE_PREFIX, "")) : path;
  if (!paths.isAbsolute(named)) return null;
  const full = paths.normalize(named);
  const inside = paths.relative(storage.path, full);
  return inside.startsWith("..") || paths.isAbsolute(inside) ? null : { hostId: storage.hostId, path: full, rootPath: storage.path, stored: true };
}

/** Whether BB's file API refused a file for its size: it takes a file whole, up to 25 MB (#485, BB request 20). */
function refusedForSize(error: unknown): boolean {
  return /\b413\b|exceeds the \d+ ?MB limit/.test(error instanceof Error ? error.message : String(error));
}

/** The words for a copy's bytes and SHA-256. */
function summed(sum: FileSum): string {
  return `${sum.bytes} bytes, SHA-256 ${sum.sha256}`;
}

function sumOf(data: Uint8Array): FileSum {
  return { bytes: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") };
}

function sameSum(one: FileSum, other: FileSum): boolean {
  return one.bytes === other.bytes && one.sha256 === other.sha256;
}

/** The box's transport runs in the box user's home, so a relative path is under it; so is one that starts with ~/. */
export function boxPath(path: string): string {
  return path.startsWith("~/") ? path.slice(2) || "." : path;
}

function bytes(content: string, encoding: "base64" | "utf8"): Uint8Array {
  return encoding === "base64" ? Buffer.from(content, "base64") : new TextEncoder().encode(content);
}

const READY_WAIT_POLL_MS = 250;

export async function ready(
  app: BbBox,
  box: BoxRecord,
  signal: AbortSignal,
  options: { readonly pollMs?: number; readonly maxWaitMs?: number; readonly now?: () => number } = {},
): Promise<BoxRecord | null> {
  const timeoutMs = app.boxes.kinds().find((kind) => kind.id === box.kind)?.readyTimeoutMs ?? 5 * 60_000;
  const maxWaitMs = options.maxWaitMs ?? Math.max(timeoutMs, RUN_WAIT_MS);
  const pollMs = options.pollMs ?? READY_WAIT_POLL_MS;
  const now = options.now ?? Date.now;
  let done = false;
  let settledValue: BoxRecord | null = null;
  let timer: NodeJS.Timeout | undefined;
  let wakeAbort: (() => void) | null = null;

  const settled = app.boxes.settled(box).then((value) => {
    settledValue = value;
    done = true;
    clearTimeout(timer);
    wakeAbort?.();
    return value;
  });

  const watched = (async (): Promise<BoxRecord | null> => {
    const startedAt = now();
    let lastAt = startedAt;
    let nonWaitingMs = 0;

    while (!done && !signal.aborted) {
      const latest = await app.boxes.find(box.id).catch(() => null);
      if (done) return settledValue;
      if (signal.aborted) break;
      const currentAt = now();
      const delta = Math.max(0, currentAt - lastAt);
      lastAt = currentAt;
      if (!latest?.waitingOn) nonWaitingMs += delta;

      const totalElapsed = currentAt - startedAt;
      if (nonWaitingMs >= timeoutMs || totalElapsed >= maxWaitMs) return done ? settledValue : null;

      const remainingTotal = maxWaitMs - totalElapsed;
      const stepMs = latest?.waitingOn
        ? Math.min(pollMs, remainingTotal)
        : Math.min(pollMs, Math.max(1, timeoutMs - nonWaitingMs), remainingTotal);
      if (stepMs <= 0) return done ? settledValue : null;

      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          wakeAbort = null;
          resolve();
        };
        wakeAbort = finish;
        signal.addEventListener("abort", finish, { once: true });
        timer = setTimeout(finish, stepMs);
      });
    }
    return done ? settledValue : null;
  })();

  return await Promise.race([settled, watched]);
}

/** A kind's presets and largest size in words, for box_list. */
/** Each form's words for box_list, where a kind's providers make it differently. */
const FORM_PLURAL: Record<string, string> = { VM: "VMs", LXC: "LXC containers", Docker: "Docker containers", Physical: "physical machines" };

/** A kind's providers, in acquire order: each with what its boxes are, where that differs between them or the provider says more. */
const DEVICE_BOOT_WAIT_MS = 120_000;
const DEVICE_POLL_MS = 250;

function deviceText(app: BbBox, box: BoxRecord): string {
  const view = app.devices.view(box.id);
  const state = view.is === "connected" ? deviceSeenByAgent(view.state) : null;
  const server =
    view.is === "down"
      ? `not known: its device server is down: ${view.words}`
      : view.is === "waiting"
        ? `not known while its device server waits for version ${view.for}`
        : view.is === "superseded"
          ? `not known here: another ${PRODUCT} instance holds its device server`
          : null;
  const lines = deviceLines(box, state, server, app.devices.encoderWords(box));
  return lines.length ? `\n${lines.join("\n")}` : "";
}

async function deviceBooted(app: BbBox, box: BoxRecord, signal: AbortSignal, after: "booted" | "came back" = "booted"): Promise<string> {
  if (!wantsDevice(box)) return "";
  const began = Date.now();
  const model = box.askedDevice ?? box.capabilities.device!.devices[0].model;
  let firstBootHere: boolean | null = null;
  const claimed = box.timings.spare !== undefined;
  while (Date.now() - began < DEVICE_BOOT_WAIT_MS && !signal.aborted) {
    const view = app.devices.view(box.id);
    const claimSwitch = claimed ? app.devices.claimSwitch(box.id) : null;
    if (claimSwitch?.is === "failed") return `\n${claimSwitchFailedWords(claimSwitch)}`;
    if (view.is === "connected" && firstBootHere === null) firstBootHere = view.state.power.is !== "booted" && !(view.bootedHere ?? []).includes(view.state.model);
    const awaitsSwitch = claimed && view.is === "connected" && view.state.model !== model;
    if (view.is === "connected" && view.state.power.is === "booted" && !awaitsSwitch) {
      const switched = claimSwitch?.is === "switched" ? `, switched from the spare's ${claimSwitch.from} in ${(claimSwitch.ms / 1000).toFixed(1)} s` : "";
      return `\nThe ${view.state.model} ${after} ${((Date.now() - began) / 1000).toFixed(1)} s after the box was ready${switched}${view.state.platform === "android" && firstBootHere ? `, ${ANDROID_ID_FIRST_BOOT_WORDS}` : ""}.`;
    }
    if (view.is === "connected" && view.state.power.is === "failed") return `\nThe ${view.state.model} did not boot: ${factsOnly(view.state.power.error.words, "It failed.")}`;
    await new Promise((resolve) => setTimeout(resolve, DEVICE_POLL_MS));
  }
  const view = app.devices.view(box.id);
  if (view.is === "down") return `\nThe ${model} has not booted after ${DEVICE_BOOT_WAIT_MS / 1000} s: its device server is down: ${view.words}`;
  return `\nThe ${model} is still booting after ${DEVICE_BOOT_WAIT_MS / 1000} s. box_status says when it has booted.`;
}

function sentence(text: string): string {
  return /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
}

function claimSwitchFailedWords(failed: Extract<ClaimSwitch, { readonly is: "failed" }>): string {
  if (!failed.from) return `The box came from a spare, and its device did not switch to the ${failed.to}: ${sentence(failed.words)} The box has the device it booted with; box_device with action switch switches it.`;
  return `The box came from a spare with the ${failed.from}, which did not switch to the ${failed.to}: ${sentence(failed.words)} The box has the ${failed.from}; box_device with action switch switches it.`;
}

export function spareRestoreWords(box: BoxRecord): string {
  const boot = box.timings["start.boot"];
  if (box.timings.spare === undefined || boot === undefined) return "";
  return `\nThe spare's saved state did not restore, so its VM booted afresh from its disk, in ${(boot / 1000).toFixed(1)} s, and its device booted again.`;
}

const IN_BOX_USERS_SESSION = 'sudo launchctl asuser "$(id -u)" sudo -u "$(id -un)"';

export function ownProcessHint(backend: string, program: string): string {
  const provider = backend.split(":")[0];
  if (provider === "namespace" || provider === "plugin") return `On this backend, box_run runs outside the box user's launchd session, so launchctl submit alone fails. A process launched through ${IN_BOX_USERS_SESSION} launchctl submit -l <label> -o <log> -- ${program} <arguments> runs in that session as its own responsible process, where its grants apply; ${IN_BOX_USERS_SESSION} launchctl remove <label> removes it.`;
  if (provider === "ssh-pool") return `Run it through bb-box-own, as bb-box-own ${program} <arguments>, so that it is its own responsible process and its grants apply.`;
  return `Start it through launchd from a box_run command with desktop true, as launchctl submit -l <label> -o <log> -- ${program} <arguments>, so that it is its own responsible process and its grants apply; launchctl remove <label> when it is done.`;
}

export function offersText(kind: KindView): string {
  const differ = new Set(kind.offers.map((offer) => offer.form)).size > 1;
  return kind.offers
    .map((offer) => {
      const what = [offer.note ?? (differ && offer.form ? FORM_PLURAL[offer.form] : null), offer.onlyWhenNamed ? "only when named" : null, offer.devices ?? null].filter((part): part is string => part !== null).join("; ");
      return what ? `${offer.name} (${what})` : offer.name;
    })
    .join(", ");
}

function kindSizesText(kind: KindView): string {
  const presets = kind.presets.map((preset) => `${preset.name} (${preset.words}${preset.name === kind.defaultPreset ? ", the default" : ""})`);
  const smaller = kind.offers.flatMap((offer) => (offer.largest ? [`, and on ${offer.name} up to ${offer.largest.words}`] : []));
  const mapped = kind.offers.flatMap((offer) =>
    offer.presetSizes?.length
      ? [`; on ${offer.name}: ${offer.presetSizes.map((entry) => `${entry.preset} -> ${entry.name} (${entry.words})`).join(", ")}`]
      : [],
  );
  return `${presets.join(", ")}; custom up to ${kind.largest.words}${smaller.join("")}${mapped.join("")}`;
}

/** "just now", "1 minute ago", "3 hours ago", "2 days ago". */
function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const [count, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 1440 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  return count ? `${count} ${unit}${count === 1 ? "" : "s"} ago` : "just now";
}

/**
 * A GPU desktop kind's room as each provider last read it (#603), for
 * box_list: each GPU's free memory, or that no GPU has room and what to do
 * instead. Empty when no provider has read a GPU.
 */
export function gpuRoomText(kind: KindView, kinds: readonly KindView[], now = Date.now()): string {
  const cpu = kinds.find((other) => other.desktop && !other.gpu && other.os === kind.os && other.arch === kind.arch && other.windowing === kind.windowing);
  return kind.offers
    .flatMap((offer) => {
      const room = offer.gpuRoom;
      if (!room?.readings.length) return [];
      const on = kind.offers.length > 1 ? ` on ${offer.name}` : "";
      const needs = `a desktop needs ${room.readings[0]!.neededMiB} MiB`;
      if (room.fullUntil !== null && room.fullUntil > now) {
        const minutes = Math.max(1, Math.ceil((room.fullUntil - now) / 60_000));
        const until = `${PRODUCT} counts it full for ${minutes} more ${minutes === 1 ? "minute" : "minutes"}`;
        const each = room.readings.map((gpu) => `${gpu.id} ${gpu.freeMiB} MiB free, ${ago(now - gpu.at)}`).join("; ");
        return [` No GPU${on} has room for a desktop now (${each}; ${needs}). ${until}.${cpu ? ` ${cpu.id} needs no GPU.` : ""}`];
      }
      if (room.cards?.length) return [];
      const each = room.readings.map((gpu) => `${gpu.id} ${gpu.freeMiB}${gpu.totalMiB === null ? "" : ` of ${gpu.totalMiB}`} MiB free, ${ago(now - gpu.at)}`).join("; ");
      return [` GPU memory${on}: ${each}; ${needs}.`];
    })
    .join("");
}

function gibWords(mib: number): string {
  return `${(mib / 1024).toFixed(1)} GiB`;
}

export function gpuPartsText(kind: KindView, now = Date.now()): string {
  return kind.offers
    .flatMap((offer) => {
      const room = offer.gpuRoom;
      const on = kind.offers.length > 1 || room?.parts ? ` on ${offer.name}` : "";
      const words: string[] = [];
      const full = room?.fullUntil != null && room.fullUntil > now;
      if (room?.parts?.includes("shared") && room.cards?.length && !full) {
        const whole = room.parts.includes("whole");
        const cards = room.cards.map((card) => {
          const name = card.index === null ? "a card" : `card ${card.index}`;
          if (card.whole) return !card.wholeBy ? `${name} held whole` : /^CT \d+\b/.test(card.wholeBy) ? `${name} held whole by ${card.wholeBy}` : `${name} whole, ${card.wholeBy}'s`;
          const boxes = `${card.boxes}${room.limit ? ` of ${room.limit}` : ""} ${card.boxes === 1 && !room.limit ? "box" : "boxes"}`;
          const free = card.freeMiB === null ? "free memory unknown" : `${gibWords(card.freeMiB)} free`;
          return `${name}, shared, ${boxes}, ${free}${whole && card.freeForWhole ? ", free for a whole card" : ""}`;
        });
        const read = room.at ? `, when read ${ago(now - room.at)}` : "";
        const needs = room.neededMiB ? `; a new box needs ${room.neededMiB} MiB free on its card` : "";
        const asks = room.parts.filter((part) => part !== "none").map((part) => `gpu ${part}`);
        const parts = `${listWords(room.parts, "or")}; box_acquire takes ${asks.join(" or ")}`;
        words.push(` GPU${on}: ${parts} (${room.host ?? offer.name}: ${room.cards.length} ${room.cards.length === 1 ? "card" : "cards"}; ${cards.join("; ")}${read}${needs}).`);
        if (room.wholeOff) words.push(` ${wholeCardsOffInList(offer.name)}`);
      } else if (room?.parts && !room.parts.includes("shared") && room.withheld && offer.gpuParts?.includes("shared")) {
        words.push(` No GPU${on} now: ${room.withheld}.`);
      }
      if (kind.desktop && offer.gpuParts?.includes("none") && offer.gpuParts.includes("shared")) words.push(` gpu none${on} gives a desktop drawn by the CPU, from the same image.`);
      return words;
    })
    .join("")
    .concat(gpuDefaultText(kind));
}

function gpuDefaultText(kind: KindView): string {
  if (!kind.gpuWhenNotAsked || !kind.offers.some((offer) => offer.gpuParts?.some((part) => part !== "none"))) return "";
  return ` With gpu left out, a box of this kind gets gpu ${kind.gpuWhenNotAsked}.`;
}

export function cardReachText(kind: KindView): string {
  const said = [...new Set(kind.offers.flatMap((offer) => (offer.cardReach ? [offer.cardReach] : [])))];
  return said.map((words) => ` ${words}`).join("");
}

/** Why the box this thread runs on, but does not own, is not released or stopped from here (036). */
function runsOnRefusal(box: BoxRecord, action: "release" | "stop"): BoxError {
  // A spare a thread started on becomes your machine at the next spare upkeep (036).
  if (box.threadId === SPARES) return new BoxError("not_owner", `Box ${box.name} is a spare, which becomes your machine, and this thread runs on it. Once it is, only the user removes or stops it, on the Boxes page, under Machines.`);
  if (box.threadId === OPERATOR) return new BoxError("not_owner", `Box ${box.name} is your machine, which this thread runs on. Only the user removes or stops it, on the Boxes page, under Machines.`);
  return new BoxError("not_owner", `Box ${box.name} is thread ${box.threadId}'s, and this thread runs on it. ${action === "release" ? "Release" : "Stop"} it from that thread.`);
}

/** Why the box this thread runs on is not restarted from here (061): the restart would end the call that asked for it. */
function runsOnRestartRefusal(box: BoxRecord): BoxError {
  const command = box.threadId === OPERATOR ? `bb box machines resize ${box.name} --restart` : `bb box resize ${box.name} --thread ${box.threadId} --restart`;
  return new BoxError(
    "needs_restart",
    `Resizing box ${box.name} needs a restart, which would end this thread's session on it. ${command} with the size resizes it from a terminal elsewhere, and restarts it; the thread's session comes back once it is up.`,
  );
}

/** Whose the box a thread runs on is, for box_list. */
function ownerWords(box: BoxRecord): string {
  if (box.threadId === OPERATOR) return "yours";
  if (box.threadId === SPARES) return "a spare, which becomes your machine";
  return `thread ${box.threadId}'s`;
}

export const boxParam = z.string().min(1).describe("The box's name or ID, from box_acquire or box_list.");

/** A Mac box's grants, for box_status (058). */
const GRANT_BLOCK_WORDS: Readonly<Record<GrantBlock, string>> = {
  "sip-on": "System Integrity Protection is on",
  "unknown-database": "its TCC database has columns BB Box does not know, as a newer macOS may have",
  "provider-disabled": "its provider plugin does not allow writing macOS permission rows",
};

export function grantsText(grants: BoxGrants): string {
  const listed = grants.grants.map((grant) => `${grant.permission} to ${grant.client}${grant.target ? ` (for ${grant.target})` : ""}`);
  const signing =
    grants.signingIdentity === false
      ? '\nSigning identity: missing, so codesign -s "bb-box local code signing" fails in this box. Its helper could not make it on this Mac.'
      : "";
  if (grants.blockedBy) return `\nmacOS permissions: box_grant cannot grant them on this Mac, as ${GRANT_BLOCK_WORDS[grants.blockedBy]}.${signing}`;
  return `\nmacOS permissions granted with box_grant: ${listed.length ? listed.join(", ") : "none"}.${signing}`;
}

export function gpuParameter(wholeCards: boolean) {
  return wholeCards
    ? z
        .enum(["none", "shared", "whole"])
        .optional()
        .describe(
          "The box's GPU: none; shared, one card other boxes may share; or whole, a card to itself, on which bb-box places no other box, where its provider has whole cards on. Left out: the kind's GPU when not asked for, which box_list gives; shared for linux-desktop and none for linux unless the user changed it. Only linux and linux-desktop take one, where a provider has cards; box_list says which do, the room on each card, and whether whole cards are on.",
        )
    : z
        .enum(["none", "shared"])
        .optional()
        .describe(
          "The box's GPU: none, or shared, one card other boxes may share. Left out: the kind's GPU when not asked for, which box_list gives; shared for linux-desktop and none for linux unless the user changed it. Only linux and linux-desktop take one, where a provider has cards; box_list says which do and the room on each card.",
        );
}

export function resizeGpuParameter(wholeCards: boolean) {
  return z
    .enum(wholeCards ? ["none", "shared", "whole"] : ["none", "shared"])
    .optional()
    .describe(
      wholeCards
        ? "The box's GPU: none, shared, one card other boxes may share, or whole, its card to itself, where this install has whole cards on. Left out, the GPU stays as it is. Shared and whole switch live where the box's card allows; adding a GPU, removing it or moving the box to another card restarts it on Proxmox LXC and cannot be done on Docker. A box with no NVIDIA userspace for the host's driver gets it installed in the same restart, about 60 s more, and a linux-desktop-cpu box becomes a GPU desktop, linux-desktop. A stopped box stays stopped. With check true, the answer says what would change and changes nothing, and a resize whose plan changed since that check is refused, saying what changed. box_list says what each provider can change."
        : "The box's GPU: none, or shared, one card other boxes may share. Left out, the GPU stays as it is. Adding a GPU or removing it restarts the box on Proxmox LXC and cannot be done on Docker. A box with no NVIDIA userspace for the host's driver gets it installed in the same restart, about 60 s more, and a linux-desktop-cpu box becomes a GPU desktop, linux-desktop. A stopped box stays stopped. With check true, the answer says what would change and changes nothing, and a resize whose plan changed since that check is refused, saying what changed. box_list says what each provider can change.",
    );
}

export function resizeParameters(wholeCards: boolean) {
  return z.object({
    box: boxParam,
    size: z.string().min(1).optional().describe("small, medium or large, from box_list: the preset's cores and memory. The disk stays as it is."),
    cores: z.number().int().positive().optional().describe("Cores. Left out, the box keeps its own."),
    memory_gib: z.number().int().positive().optional().describe("Memory in GiB: at least 2 for a Linux box. Left out, the box keeps its own."),
    disk_gib: z.number().int().positive().optional().describe("Root disk in GiB, which only grows. Left out, the box keeps its own."),
    gpu: resizeGpuParameter(wholeCards),
    restart: z.boolean().optional().describe("Allow a restart, which ends everything running in the box, where a part needs one. Defaults to false: bb-box then changes nothing and says so."),
    check: z.boolean().optional().describe("Only say what the resize would change, how, and whether there is room. Defaults to false."),
  });
}

export function acquireParameters(wholeCards: boolean) {
  return z.object({
    kind: z
      .string()
      .min(1)
      .optional()
      .describe("The kind, from box_list: linux, linux-desktop and the rest, or linux-docker for a linux box that must have Docker. Defaults to the user's default kind."),
    size: z
      .string()
      .min(1)
      .optional()
      .describe("small, medium or large. Defaults to the kind's default preset; box_list shows each kind's sizes."),
    cores: z.number().int().positive().optional().describe("Cores, for a custom size. Parts you leave out come from the preset."),
    memory_gib: z.number().int().positive().optional().describe("Memory in GiB, for a custom size: at least 2 for a Linux box."),
    disk_gib: z.number().int().positive().optional().describe("Root disk in GiB, for a custom size. Presets keep the kind's own disk."),
    wait: z.boolean().optional().describe("Whether it waits until the box answers, and up to 20 s more while it becomes a BB machine. Defaults to true."),
    on: z
      .union([z.string().min(1), z.array(z.string().min(1))])
      .optional()
      .describe("Where the box goes, from box_list: a provider such as Docker on devpc, or a list of them for the first with room among them. Left out, the box goes to the first with room among providers that are not set to only when named: the providers kept for this thread's project first, then the shared ones. A provider kept for other projects is refused, and so is a provider for a kind it does not make."),
    image: z
      .string()
      .min(1)
      .optional()
      .describe('The image the box starts from, from box_list: a project\'s image by name, or "standard" for bb-box\'s own. Left out, it is this project\'s image for the kind, or the standard one.'),
    device: z
      .string()
      .min(1)
      .optional()
      .describe("For an ios or android box, the device it boots, from box_list, such as iPhone 18 Pro or Pixel Fold. Defaults to the kind's first."),
    slim: z
      .boolean()
      .optional()
      .describe(
        "For an ios box: its iOS Simulator runs without the services a device box does not need, such as widgets, Siri, iCloud, Health and Wallet, for about a quarter of the memory and almost no idle CPU. Defaults to true. An app that uses one of them needs false.",
      ),
    gpu: gpuParameter(wholeCards),
    dedicated: z
      .boolean()
      .optional()
      .describe(
        "For an ios box: a macOS VM of its own, with sudo, brew install, its own cores, ports and desktop, instead of a macOS user on a shared host. It takes one of the Mac's two VMs, so it may wait for one. Without it, an ios box is shared where a shared iOS host has room, and a VM of its own otherwise. A size, cores, memory_gib or disk_gib needs it: where a shared iOS host is set up, a size without it is refused.",
      ),
    shared: z
      .boolean()
      .optional()
      .describe(
        `For an ios box: a macOS user on a Mac or VM shared with other ios boxes, ready in seconds, with its own device, files and keychain, but no sudo, Homebrew installs or app windows; an ios box is one already where a shared iOS host has room, and shared: true refuses rather than give it a VM of its own. For a macos box: ${SHARED_MACOS_WORDS}. Only where a shared iOS host is set up; box_list says. Without it a macos box is a VM of its own, which takes one of the Mac's two VMs.`,
      ),
  });
}

export interface StopTimings {
  stopping: number;
  planning: number;
  drawing: number;
  encoding: number;
  copying: number;
}

export function timingWords(timings: StopTimings, total: number): string {
  const seconds = (value: number) => `${value.toFixed(1)} s`;
  return `Making it took ${seconds(total)}: ${seconds(timings.stopping)} to stop and find the idle stretches, ${seconds(timings.planning)} to plan, ${seconds(timings.drawing)} to draw the pills, ${seconds(timings.encoding)} to draw the rest and encode, and ${seconds(timings.copying)} to copy it here.`;
}

export function sceneWords(plan: ClipPlan): string[] {
  const scene = plan.scene;
  if (!scene) return [];
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const clicks = new Set(scene.pointer.rings.map((ring) => Math.round(ring.at * 10))).size;
  const zooms = scene.camera.filter((key, index) => key.view.zoom > 1 && (index === 0 || scene.camera[index - 1]!.view.zoom === 1)).length;
  const keys = plan.overlays.filter((overlay) => overlay.look === "key").length;
  return [
    ...(scene.drawsPointer ? ["the pointer drawn"] : []),
    ...(clicks ? [count(clicks, "click", "clicks") + " shown"] : []),
    ...(keys ? [count(keys, "key pill", "key pills")] : []),
    ...(zooms ? [count(zooms, "zoom", "zooms")] : []),
    ...(scene.frame ? ["framed"] : []),
  ];
}

export const DETACHED_JOB_CHECK_MS = 15_000;

export function registerTools(bb: BbPluginApi, app: BbBox, options: { drainMs?: number; runWaitMs?: number; detachCheckMs?: number } = {}): void {
  const registerTool = toolsForPurposes(bb);
  const runWaitMs = options.runWaitMs ?? RUN_WAIT_MS;
  const detachCheckMs = options.detachCheckMs ?? DETACHED_JOB_CHECK_MS;
  const { boxes } = app;

  /**
   * Copies a file from a box to the thread's workspace or storage folder:
   * whole through BB's file API up to COPY_MAX_BYTES, else streamed through
   * the thread's machine, which keeps it only if its size and SHA-256 match
   * the box's (#492).
   */
  const fromBox = async (owner: string, boxId: string, from: string, target: ThreadFile, signal: AbortSignal): Promise<{ box: BoxRecord; sum: FileSum; streamed: boolean }> => {
    const small = await boxes
      .reach(
        owner,
        boxId,
        async (transport, box) => {
          const read = await transport.readFileSummed?.(from, { maxBytes: COPY_MAX_BYTES, signal });
          if (read) return read;
          const data = await transport.readFile(from, { maxBytes: COPY_MAX_BYTES, signal });
          return { data, sum: await boxFileSum(transport, box.capabilities.os, from, signal, COPY_SMALL_SUM_TIMEOUT_MS) };
        },
        signal,
      )
      .catch((error: unknown) => {
        if (error instanceof Error && /is larger than \d+ bytes/.test(error.message)) return null;
        throw error;
      });
    if (!small) {
      const { box, result } = await boxes.reach(
        owner,
        boxId,
        async (transport, box) => {
          const os = box.capabilities.os;
          const sum = await boxFileSum(transport, os, from, signal);
          const send = (channel: NodeJS.WritableStream) =>
            readStream(transport, os, from, (data) => pipeline(Readable.fromWeb(data as NodeReadableStream<Uint8Array>), channel), signal);
          await app.files.copy(target.hostId, { file: target.path, root: target.rootPath, direction: "receive", expect: sum }, send, signal);
          return sum;
        },
        signal,
      );
      return { box, sum: result, streamed: true };
    }
    const arrived = sumOf(small.result.data);
    const inBox = small.result.sum;
    if (!sameSum(arrived, inBox)) throw new Error(`The copy of ${from} did not arrive whole: the box has ${summed(inBox)}, and ${summed(arrived)} came. Nothing was written.`);
    await bb.sdk.files.write({
      hostId: target.hostId,
      path: target.path,
      rootPath: target.rootPath,
      content: Buffer.from(small.result.data).toString("base64"),
      contentEncoding: "base64",
      createParents: true,
    });
    return { box: small.box, sum: arrived, streamed: false };
  };
  // Registered after the core's hooks, so it runs first, while boxes and
  // backends still work (#405).
  const drain = new Drain();
  bb.onDispose(async () => {
    const began = Date.now();
    const { running, stopped } = await drain.close(options.drainMs ?? DRAIN_MS);
    if (running) bb.log.info(`Stopping, ${PRODUCT} waited ${((Date.now() - began) / 1000).toFixed(2)} s for ${running} box_run ${running === 1 ? "command" : "commands"}, and stopped ${stopped}, which go on as jobs.`);
  });

  registerTool({
    name: "box_acquire",
    description:
      "Get a fresh box for this thread: a Linux or macOS computer for commands, builds, tests, servers or Docker, away from the thread's own machine. It starts in seconds and stays until it is released or the thread ends.",
    instructions:
      "bb-box: box_acquire gives this thread a clean machine of its own, with root where box_list says, Docker, and room for what does not run on the thread's machine. box_release deletes a box and its disk, and refuses one of the user's machines transferred to the thread, which only the user releases. A thread's boxes go when it is archived or deleted.",
    presentation: { label: { pending: "Acquiring a box", completed: "Acquired a box" } },
    parameters: acquireParameters(true),
    async execute({ kind, size, cores, memory_gib, disk_gib, wait, on, image, device, slim, gpu, dedicated, shared }, { threadId, projectId, signal }) {
      try {
        const box = await boxes.acquire({
          threadId: thread(threadId),
          projectId: projectId ?? null,
          kind: kind ?? (await app.general()).defaultKind,
          size: { preset: size, cores, memoryGiB: memory_gib, diskGiB: disk_gib },
          ...(on !== undefined ? { on } : {}),
          ...(image !== undefined ? { image } : {}),
          ...(device !== undefined ? { device } : {}),
          ...(slim !== undefined ? { slim } : {}),
          ...(gpu !== undefined ? { gpu } : {}),
          ...(dedicated !== undefined ? { dedicated } : {}),
          ...(shared !== undefined ? { shared } : {}),
          who: byAgent(thread(threadId)),
        });
        if (wait === false) {
          const asked = boxSize(box);
          return `Acquiring box ${box.name} (${box.kind}${asked ? `, ${describeSize(asked)}` : ""}).${next(`box_status with box "${box.name}" says when it is ready.`)}`;
        }
        const settled = await ready(app, box, signal);
        if (!settled || isAcquiring(settled)) {
          const latest = settled ?? (await boxes.find(box.id)) ?? box;
          return `${startingWords(seenByAgent(latest), !!settled && boxes.stopping)}${next(`box_status with box "${box.name}" says when it is ready.`)}`;
        }
        if (settled.state === "failed") {
          const said = `Box ${settled.name} failed: ${errorForAgent(settled) ?? "no reason given"}`;
          return { content: [{ type: "text", text: said }], isError: true };
        }
        if (isUnansweredStart(settled)) {
          return {
            content: [{ type: "text", text: `${boxDetail(seenByAgent(settled), app.control(settled), reachSeenByAgent(app.reachOf(settled)), app.boxes.stopTurnsOff(settled))}${next(...unansweredHints(settled, app))}` }],
            isError: true,
          };
        }
        if (isFailedStartUnknown(settled)) {
          return {
            content: [{ type: "text", text: `${boxDetail(seenByAgent(settled), app.control(settled), reachSeenByAgent(app.reachOf(settled)), app.boxes.stopTurnsOff(settled))}${next(...failedStartHints(settled, app))}` }],
            isError: true,
          };
        }
        // box_run would wait for enrolment anyway, so the result can say how it went.
        const enrolled = await boxes.enrolled(settled, signal);
        const booted = await deviceBooted(app, enrolled, signal);
        const unpassed = unpassedVariablesLine(await app.unpassedVariables(enrolled));
        return `${boxDetail(seenByAgent(enrolled), app.control(enrolled))}${unpassed ? `\n${unpassed}` : ""}${deviceText(app, enrolled)}${spareRestoreWords(enrolled)}${booted}${next(...using(enrolled, app.backends.get(enrolled.backend)))}`;
      } catch (error) {
        return failure(error, "Acquiring a box", ACQUIRE_HINTS);
      }
    },
  });

  registerTool({
    name: "box_list",
    description: "List this thread's boxes and the kinds of box you can acquire.",
    presentation: { label: { pending: "Listing boxes", completed: "Listed boxes" } },
    parameters: z.object({}),
    async execute(_params, { threadId, projectId }) {
      try {
        const id = thread(threadId);
        const project = projectId ?? (await app.projectOf(id).catch(() => null));
        const audience = await boxes.audienceNow(id, project);
        const withheld = await boxes.withheldKinds(undefined, audience);
        const [list, kinds, machine, images] = await Promise.all([boxes.list(id), app.kinds(audience), app.runsOn(id), app.imageOptions(project)]);
        const lines: string[] = [];
        // The box this thread runs on comes first, unless it is the thread's own and listed below (036).
        if (machine && !list.some((box) => box.id === machine.id)) {
          lines.push(`The machine this thread runs on:\n${boxLine(seenByAgent(machine), reachSeenByAgent(app.reachOf(machine)), app.boxes.stopTurnsOff(machine))}; ${ownerWords(machine)}`);
        }
        lines.push(list.length ? `This thread's boxes:\n${list.map((box) => boxLine(seenByAgent(box), reachSeenByAgent(app.reachOf(box)), app.boxes.stopTurnsOff(box))).join("\n")}` : "This thread has no boxes.");
        lines.push(
          kinds.length
            ? `Kinds:\n${kinds.map((kind) => `- ${kind.id}: ${kind.label}${kind.gpu ? " (GPU)" : ""}. ${kind.description} Sizes: ${kindSizesText(kind)}. ${[adminText(kind), dockerText(kind), kindResizeText(kind), kindSnapshotText(kind)].filter(Boolean).join(" ")} On: ${offersText(kind)}.${kind.onlyWhenNamed ? ` ${namedOnlyKindLine(kind.offers.map((offer) => offer.name))}` : ""}${placementText(kind)}${devicesText(kind)}${gpuRoomText(kind, kinds)}${gpuPartsText(kind)}${cardReachText(kind)}${imagesText(images, kind.id)}`).join("\n")}`
            : boxes.noKindsWords(audience, "kinds"),
        );
        const kindsSet = app.kindsSet(audience);
        if (kindsSet.length) lines.push(`Providers that make only some kinds:\n${kindsSet.map((backend) => `- ${kindsSetForAgent(backend.name, backend.kinds)}`).join("\n")}`);
        const namedOnly = app.onlyWhenNamed?.(audience) ?? [];
        if (namedOnly.length) lines.push(`Providers offered only when named:\n${namedOnly.map((backend) => `- ${backend.name}`).join("\n")}`);
        if (withheld.length) lines.push(`Kinds you cannot acquire now:\n${withheld.map((kind) => `- ${kind.kind}: ${kind.label}. ${factsOnly(kind.words)}`).join("\n")}`);
        const hints = list.length
          ? ["box_status gives a box's details.", "box_acquire gets another box, at a preset or a custom size."]
          : ["box_acquire gets a box, at a preset or a custom size."];
        return `${lines.join("\n\n")}${next(...hints)}`;
      } catch (error) {
        return failure(error, "Listing boxes");
      }
    },
  });

  registerTool({
    name: "box_status",
    description: "Show one box: its state, kind, address, whether it is a BB machine, and how long it took to start and to become one.",
    presentation: { label: { pending: "Checking a box", completed: "Checked a box" } },
    parameters: z.object({ box: boxParam }),
    async execute({ box: ref }, { threadId, signal }) {
      try {
        const { owner, box: found, runsOn: theirs } = await app.resolve(thread(threadId), ref, signal);
        const runsOn = theirs || (await runsOnBox(app, thread(threadId), found, signal));
        const box = await boxes.refresh(owner, found.id, signal).catch(async (error) => {
          if (error instanceof BoxError && error.code === "backend_off") return boxes.get(owner, found.id);
          throw error;
        });
        const caller: Caller = { is: "agent", threadId: thread(threadId) };
        const standing: Standing = { box: { id: box.id, threadId: box.threadId, name: box.name }, runsOn };
        const seen = app.snapshots.seen(caller, standing);
        const snapshotLine = snapshotStatusLine(box, app.snapshots.offerFor(app.backends.get(box.backend), box.kind), seen, app.snapshots.settings.perBox);
        const backend = app.backends.get(box.backend);
        const reach = reachSeenByAgent(app.reachOf(box));
        const readySilent =
          box.state === "ready" &&
          (reach?.is === "not-answering" || (reach?.is === "backend-silent" && !!reach.boxSilent) || box.silence?.confirmed === true);
        const hints: Record<string, string[]> = {
          ready: readySilent ? readySilentHints(box, app, reach) : using(box, backend),
          acquiring: [`box_status says when it is ready.`],
          starting: isUnansweredStart(box) ? unansweredHints(box, app) : isFailedStartUnknown(box) ? failedStartHints(box, app) : [`box_status says when it is ready.`],
          stopped: inSlot(box) ? [`${PRODUCT} starts its shared host again by itself, usually within a minute.`, ...releaseOr(box, `box_release deletes it and its disk.`, backend)] : [`box_start with box "${box.name}" starts it.`, ...(box.usersMachine ? [usersMachineWarning(box, backend)] : [])],
          failed: releaseDeadOr(box, `box_release removes it.`),
          gone: releaseDeadOr(box, `box_release removes it.`),
        };
        const grants = await boxes.grants(box, signal);
        if (box.state === "ready") await app.devices.freshSettings(box);
        const unavailable = app.backends.get(box.backend)?.unavailableReason?.() ?? null;
        const read = app.boxLog.newestEvents(box.id, RECENT_EVENTS);
        const events = (read?.events ?? []).map((event) => mayReadEvent(caller, standing, event)
          ? eventForAgent(event, box.agentError)
          : eventForAgent({ ...event, words: null, agentWords: null }));
        const recent = read && events.length ? `\n${historyText(box, events, RECENT_EVENTS, read.total)}` : "";
        const unpassed = unpassedVariablesLine(await app.unpassedVariables(box));
        return `${boxDetail(seenByAgent(box), app.control(box), reach, app.boxes.stopTurnsOff(box))}${unpassed ? `\n${unpassed}` : ""}${unavailable ? `\n${unavailable}` : ""}${snapshotLine ? `\n${snapshotLine}` : ""}${deviceText(app, box)}${grants ? grantsText(grants) : ""}${recent}${next(...(hints[box.state] ?? []))}`;
      } catch (error) {
        return failure(error, "Checking the box", STATUS_HINTS, NO_HINT);
      }
    },
  });

  registerTool({
    name: "box_grant",
    description:
      "Grant a program in a macOS box macOS permissions, such as Accessibility or Screen Recording, with no prompt. On Tart's and Namespace's macOS boxes, plugin macOS boxes whose provider allows TCC grants, and Macs of the SSH host pool with SIP off; Linux, Windows, shared boxes and plugin boxes without TCC grants refuse. The program must be the box user's, or an app in /Applications, and signed: sign it with the box's identity, codesign -s \"bb-box local code signing\", so a rebuild keeps the grant; on Namespace, run codesign in the box user's session, through sudo launchctl asuser \"$(id -u)\" sudo -u \"$(id -un)\". Commands box_run runs have the microphone and camera already, except on Namespace.",
    presentation: { label: { pending: "Granting permissions", completed: "Granted permissions" } },
    parameters: z.object({
      box: boxParam,
      program: z.string().min(1).describe("The app's path, such as /Users/bbx-3/Applications/Probe.app, or a program's full path in the box."),
      permissions: z.array(z.enum(GRANT_PERMISSIONS)).min(1).describe("The permissions to grant."),
      target: z.string().optional().describe("For automation: the bundle ID of the app the program sends Apple events to, such as com.apple.finder."),
    }),
    async execute({ box: ref, program, permissions, target }, { threadId, signal }) {
      try {
        const { owner, box: found } = await app.resolve(thread(threadId), ref, signal);
        const { box, answer } = await boxes.grant(owner, found.id, { program, permissions, ...(target ? { target } : {}) }, signal);
        const lines = [
          ...(answer.granted.length ? [`Granted ${answer.granted.join(", ")} to ${answer.client} in box ${box.name}.`] : []),
          ...answer.refused.map((refusal) => `Refused ${refusal.permission}: ${refusal.reason}`),
        ];
        const isApp = /\.app\/?$/.test(program);
        const hints = answer.granted.length
          ? [
              "macOS reads some permissions only at launch, so a program running now has them from its next start.",
              isApp
                ? "An app opened with open is its own responsible process, so its grants apply."
                : ownProcessHint(box.backend, program),
            ]
          : [];
        const text = `${lines.join("\n")}${next(...hints)}`;
        return answer.granted.length ? text : { content: [{ type: "text", text }], isError: true };
      } catch (error) {
        return failure(error, "Granting permissions");
      }
    },
  });

  /** After box_run stops waiting (#486): checks the job, or errors when missing or silent. */
  const detached = async (owner: string, box: BoxRecord, job: string, signal: AbortSignal): Promise<PluginAgentToolResult> => {
    const waited = Math.round(runWaitMs / 1000);
    const checkController = new AbortController();
    const onAbort = () => checkController.abort(signal.reason);
    if (signal.aborted) checkController.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
    let checkTimer: ReturnType<typeof setTimeout> | undefined;
    const checkTimedOut = new Promise<never>((_, reject) => {
      checkTimer = setTimeout(() => {
        const timeoutError = new Error("detached job check timed out");
        checkController.abort(timeoutError);
        reject(timeoutError);
      }, detachCheckMs);
    });
    checkTimedOut.catch(() => undefined);
    let so: Awaited<ReturnType<typeof boxes.job>>;
    try {
      const checking = boxes.job(owner, box.id, job, {
        signal: checkController.signal,
        maxOutputBytes: RUN_OUTPUT_BYTES,
        timeoutMs: detachCheckMs,
      });
      checking.catch(() => undefined);
      so = await Promise.race([checking, checkTimedOut]);
    } catch {
      const text = `Box ${box.name} did not answer after ${waited} s, so ${PRODUCT} does not know whether the command still runs there as job ${job}.`;
      return {
        content: [
          {
            type: "text",
            text: `${text}${next(`box_status with box "${box.name}" says whether the box answers, and box_job with box "${box.name}" and job "${job}" reads the job once it does.`)}`,
          },
        ],
        isError: true,
      };
    } finally {
      clearTimeout(checkTimer);
      signal.removeEventListener("abort", onAbort);
    }
    if (so.job === null) {
      const text = `The command did not finish within ${waited} s, and box ${box.name} has no job ${job}.`;
      return {
        content: [{ type: "text", text: `${text}${next(`box_run runs commands in box "${box.name}".`)}` }],
        isError: true,
      };
    }
    // It may have ended as box_run stopped waiting: then that is its result.
    if (so.job.state === "ended") return `${outputText(`Exit code ${so.job.exitCode} in box ${box.name}, as job ${job}.`, so.job)}${next("box_run runs more commands in it.")}`;
    const head = `The command still runs in box ${box.name} after ${waited} s, and goes on there as job ${job}: BB ends a tool call at about five minutes, so box_run returns before then.`;
    const text = outputText(`${head} The end of its output so far:`, so.job);
    return `${text}${next(`box_job with box "${box.name}" and job "${job}" gives its exit code and output once it ends.`)}`;
  };

  registerTool({
    name: "box_run",
    description:
      "Run a shell script in a box, as its user. It returns the exit code, stdout and stderr. box_status says whether the box user can use sudo.",
    presentation: { label: { pending: "Running in a box", completed: "Ran in a box" } },
    parameters: z.object({
      box: boxParam,
      command: z.string().min(1).describe("A shell script, run by the box user's shell (bash on Linux, PowerShell 7 on Windows)."),
      cwd: z.string().optional().describe("Directory to run in. Defaults to the box user's home."),
      timeout_seconds: z
        .number()
        .int()
        .positive()
        .max(RUN_TIMEOUT_MAX_S)
        .optional()
        .describe(
          `Seconds before the command, and everything it started, is stopped. Defaults to ${RUN_TIMEOUT_S}. box_run returns when the script's shell exits, or after ${RUN_WAIT_MS / 1000} s, as BB ends a tool call at about five minutes: a command still running then goes on as a job for box_job, except a Windows one in the desktop session, which is stopped then. A server started in the background with its output redirected keeps working after that: nohup <cmd> >server.log 2>&1 &, or on Windows Start-Detached { <cmd> } server.log`,
        ),
      stdin: z.string().optional().describe("Text to send to the command's standard input."),
      desktop: z.boolean().optional().describe("Run in the box's desktop session so it can open windows. Desktop boxes only."),
    }),
    async execute({ box: ref, command, cwd, timeout_seconds, stdin, desktop }, { threadId, signal }) {
      const job = newJobId();
      let target: { owner: string; box: BoxRecord; jobless?: boolean } | undefined;
      try {
        const { owner, box: found } = await app.resolve(thread(threadId), ref, signal);
        target = { owner, box: found };
        // A Windows command in the desktop session has no job (#414): it is stopped at the wait's end, with its output so far.
        const jobless = found.capabilities.os === "windows" && !!desktop;
        target.jobless = jobless;
        const asked = (timeout_seconds ?? RUN_TIMEOUT_S) * 1000;
        const cut = jobless && asked > runWaitMs;
        const { box, result } = await drain.run(
          signal,
          (signal) =>
            boxes.run(owner, found.id, command, {
              cwd,
              stdin,
              timeoutMs: cut ? runWaitMs : asked,
              session: desktop ? "desktop" : "default",
              signal,
              maxOutputBytes: RUN_OUTPUT_BYTES,
              job,
            }),
          { detachMs: jobless ? undefined : runWaitMs },
        );
        const text = runText(box, result);
        const background = found.capabilities.os === "windows" ? "Start-Detached { <cmd> } job.log" : "nohup <cmd> >job.log 2>&1 &";
        const hints = !result.timedOut
          ? [`box_run runs more commands in it, and box_copy with direction from_box copies files out.`]
          : cut
            ? [`BB ends a tool call at about five minutes, so box_run stops a Windows command in the desktop session after ${Math.round(runWaitMs / 1000)} s, as it has no job. One started with Start-Detached { <cmd> } job.log keeps running, with its output in job.log.`]
            : [`timeout_seconds takes up to ${RUN_TIMEOUT_MAX_S} s. A job started in the background with ${background} keeps running.`];
        return result.exitCode === 0 && !result.timedOut
          ? `${text}${next(...hints)}`
          : { content: [{ type: "text", text: `${text}${next(...hints)}` }], isError: result.timedOut };
      } catch (error) {
        // A box that stops answering as bb-box starts stopping, as a Docker box on a BB machine does at a deploy, when BB stops
        // bb-box's worker and the relay before it aborts the call (#415): the command may go on there as a job.
        if (target && !target.jobless && error instanceof BoxError && error.code === "unreachable" && (await drain.stoppingWithin(signal, LOST_BOX_MS))) {
          return restarted(target.box, job, false, false);
        }
        // A command that fails while bb-box stops may go on too.
        const stopping = drain.closed && !(error instanceof BoxError && error.code === "restarting");
        if (target && error instanceof Detached) return detached(target.owner, target.box, job, signal);
        if (target && (error instanceof Restarted || stopping)) return restarted(target.box, job, error instanceof Restarted, !!target.jobless);
        return failure(error, "Running the command");
      }
    },
  });

  registerTool({
    name: "box_job",
    description:
      `Get the exit code and output of a box_run command that went on in its box as a job: one still running after 270 s, or when ${PRODUCT} restarted, as for an update. box_run's answer names the job.`,
    presentation: { label: { pending: "Reading a job", completed: "Read a job" } },
    parameters: z.object({
      box: boxParam,
      job: z.string().regex(JOB_ID).describe("The job's ID, from box_run's error."),
    }),
    async execute({ box: ref, job }, { threadId, signal }) {
      try {
        const { owner, box: found } = await app.resolve(thread(threadId), ref, signal);
        const { box, job: result } = await boxes.job(owner, found.id, job, { signal, maxOutputBytes: RUN_OUTPUT_BYTES });
        if (!result) {
          const text = `Box ${box.name} has no job ${job}: its result was read already, or it ended more than ${JOB_DAYS} days ago.`;
          return { content: [{ type: "text", text: `${text}` }], isError: true };
        }
        if (result.state === "running") {
          return `${outputText(`Job ${job} is still running in box ${box.name}. The end of its output so far:`, result)}${next(`box_job gives its exit code and output once it ends.`)}`;
        }
        return `${outputText(`Job ${job} ended with exit code ${result.exitCode} in box ${box.name}.`, result)}${next("box_run runs more commands in it.")}`;
      } catch (error) {
        return failure(error, "Reading the job");
      }
    },
  });

  registerTool({
    name: "box_copy",
    description:
      `Copy one file, of any size, between this thread's workspace or its storage folder ($BB_THREAD_STORAGE) and a box. Every copy's size and SHA-256 are checked at both ends, and one that does not match fails. A file over 16 MiB streams through ${PRODUCT}'s worker on the thread's machine. A relative path on this side is under the workspace; a path under the storage folder, absolute or starting with $BB_THREAD_STORAGE/, is there. A relative box path, or one starting with ~/, is under the box user's home. It copies one file: a directory goes as a tar file.`,
    presentation: { label: { pending: "Copying a file", completed: "Copied a file" } },
    parameters: z.object({
      box: boxParam,
      direction: z.enum(["to_box", "from_box"]).describe("to_box copies from the workspace or storage folder into the box; from_box copies from the box into the workspace or storage folder."),
      from: z.string().min(1).describe("The file to copy."),
      to: z.string().min(1).optional().describe("Where to put it. Defaults to the file's own name, in the box user's home or in the workspace's directory."),
    }),
    async execute({ box: ref, direction, from, to }, { threadId, signal }) {
      try {
        const id = thread(threadId);
        const { owner, box: found } = await app.resolve(id, ref, signal);
        // A file in the thread's storage folder (#482), else in the workspace. BB is asked for the folder only for a path that may be in it.
        const local = async (path: string): Promise<ThreadFile> => {
          const mayBeStored = STORAGE_PREFIX.test(path) || posix.isAbsolute(path) || win32.isAbsolute(path);
          const stored = mayBeStored ? storageFile(path, await app.threadStorage(id, signal)) : null;
          if (stored) return stored;
          if (STORAGE_PREFIX.test(path)) throw new Error(`BB gives no storage folder for this thread, so ${path} is nowhere. Give a path in the workspace.`);
          const workspace = await app.workspace(id, signal);
          return { hostId: workspace.hostId, path: workspacePath(workspace.path, path), rootPath: workspace.path ?? undefined, stored: false };
        };
        if (direction === "to_box") {
          const source = await local(from);
          const target = boxPath(to ?? pathsOf(source.rootPath ?? null).basename(source.path));
          const file = await bb.sdk.files.read({ hostId: source.hostId, path: source.path, rootPath: source.rootPath, signal }).catch((error: unknown) => {
            if (refusedForSize(error)) return null;
            throw error;
          });
          if (file) {
            if (!("content" in file)) throw new Error(`BB did not return the contents of ${source.path}.`);
            const data = bytes(file.content, file.contentEncoding);
            const sent = sumOf(data);
            const { box, result: written } = await boxes.reach(
              owner,
              found.id,
              async (transport, box) => {
                const summedThere = await transport.writeFileSummed?.(target, data, { signal });
                if (summedThere) return summedThere;
                await transport.writeFile(target, data, { signal });
                return boxFileSum(transport, box.capabilities.os, target, signal);
              },
              signal,
            );
            if (!sameSum(sent, written)) throw new Error(`The copy of ${source.path} did not arrive whole: ${summed(sent)} went, and ${target} in the box has ${summed(written)}.`);
            return `Copied ${source.path} (${summed(sent)}) to ${target} in box ${box.name}.${next(`box_run works on it in box "${box.name}".`)}`;
          }
          // Too large for BB's file API: the worker on the file's machine streams it to a part file in the box, which replaces the target once the two SHA-256s match (#492).
          const { box, result } = await boxes.reach(
            owner,
            found.id,
            async (transport, box) => {
              const os = box.capabilities.os;
              try {
                const { done, result: written } = await app.files.copy(source.hostId, { file: source.path, root: source.rootPath, direction: "send" }, (channel) => writePart(transport, os, target, channel.iterator({ destroyOnReturn: false }), signal), signal);
                if (done.bytes !== written.bytes || done.sha256 !== written.sha256) {
                  throw new Error(`The copy of ${source.path} did not arrive whole: ${summed(done)} went, and the box has ${summed(written)}.`);
                }
                await settlePart(transport, os, target, true, signal);
                return written;
              } catch (error) {
                await settlePart(transport, os, target, false).catch(() => undefined);
                throw error;
              }
            },
            signal,
          );
          return `Copied ${source.path} (${summed(result)}) to ${target} in box ${box.name}, streamed through the thread's machine.${next(`box_run works on it in box "${box.name}".`)}`;
        }
        const target = await local(to ?? (found.capabilities.os === "windows" ? win32 : posix).basename(from));
        const { box, sum, streamed } = await fromBox(owner, found.id, boxPath(from), target, signal);
        const folder = target.stored ? "this thread's storage folder" : "the workspace";
        return `Copied ${from} (${summed(sum)}) from box ${box.name} to ${target.path} in ${folder}${streamed ? ", streamed through the thread's machine" : ""}.`;
      } catch (error) {
        return failure(error, "Copying the file");
      }
    },
  });

  /** How many parent threads up a recording is copied, so each can show it in a report it passes on. */
  const RECORD_PARENTS = 5;

  registerTool({
    name: "box_record",
    description:
      `Record a desktop box's screen, to show your work in the thread as a short video (059). start begins recording and returns at once, and the clip holds what the computer tools and box_run do until stop. While recording, step captions what you test next ("It keeps the draft when saving fails"), and result gives its outcome with passed true or false ("Draft kept; no error toast"); both are burned into the clip and listed as chapters, at the top of the video, or at the bottom with position "bottom" at start, which suits a check near the top of the screen, such as a menu bar or a window's title. A step whose captions would cover more of what changes during it than the other side would has them on the other side. A cut still stretch shows "▶▶ 18 s later" in a corner, and a faster clip its speed. The clip draws a larger pointer that glides to each click, a ring where each click lands, a pill for each shortcut or special key and one "Typing" pill for typing into an element by its ref, never the text typed; nothing shows for a password, or for typing whose field ${PRODUCT} cannot tell, as into a window, single keys, or a person's typing. It zooms in gently where you click, drag and type by ref, and shows the screen inset on a plain background (073): zoom false or frame false at stop turns either off. stop ends it and makes the clip in this thread's storage folder, with a page that plays it in the thread. Idle stretches, where nothing moves but a blinking caret or a clock, are cut to half a second unless stills is "keep", so a pause between steps does not reach the viewer. A recording ends by itself after ${RECORD_LIMIT_S / 60} minutes, and stop still gives its clip. Linux desktops, on X11 and Wayland, macOS and Windows desktops. On an ios or android box it records the device's own screen, not the host's: the device in its frame, turning as it turns, with touches shown as circles and the captions in a band above or below it; a stretch the device or its server lost is captioned in the clip. The clip is made in the box with ffmpeg: where the box has none fit for a clip, as on an Android box or an iOS box on a shared Namespace Mac, start first fetches ${PRODUCT}'s pinned ffmpeg into the box user's home, about 10 s once per box, or says why it cannot.`,
    presentation: { label: { pending: "Recording the screen", completed: "Recorded the screen" } },
    parameters: z.object({
      box: boxParam,
      action: z.enum(["start", "step", "result", "stop"]).describe("start begins recording; step captions the next check; result gives its outcome; stop ends it and makes the clip."),
      text: z.string().min(1).max(200).optional().describe("With step: what you check next. With result: what you saw. One short line each."),
      passed: z.boolean().optional().describe("With result: whether the check passed."),
      position: z.enum(["top", "bottom"]).optional().describe('With start: where step captions usually go. Defaults to "top"; "bottom" when what you check is near the top of the screen. A step moves its captions to the other side when theirs would cover more of what it changes.'),
      speed: z
        .union([z.literal(1), z.literal(2), z.literal(4)])
        .optional()
        .describe("With stop: the clip plays this many times faster. Defaults to 1."),
      stills: z.enum(["cut", "keep"]).optional().describe("With stop: cut, the default, cuts each idle stretch to half a second, and keep keeps them."),
      zoom: z.boolean().optional().describe("With stop: zoom in gently where you click, drag and type, and out between (the default), or false for the whole screen throughout."),
      frame: z.boolean().optional().describe("With stop: show the screen inset on a plain background with rounded corners (the default), or false for the screen edge to edge."),
    }),
    async execute({ box: ref, action, text, passed, position, speed, stills, zoom, frame }, { threadId, signal }) {
      try {
        const id = thread(threadId);
        const { owner, box: found } = await app.resolve(id, ref, signal);
        const onDevice = recordsDevice(found);
        const hasDesktop = desktopDisplays(found.capabilities.displays).length > 0;
        if (!onDevice && !hasDesktop) throw new BoxError("unsupported", inSlot(found) ? noDesktopRefusal(found.name, found.kind) : `Box ${found.name} has no desktop to record.`, inSlot(found) ? noDesktopRefusalForAgent(found.name, found.kind) : null);
        // On Windows both run in the desktop session: gdigrab reads the desktop it runs in, and the stop closes its window.
        const os = found.capabilities.os;
        const session = (os === "windows" || os === "macos") && hasDesktop ? ("desktop" as const) : undefined;
        const device: DeviceRecordDeps = {
          record: (request) => app.devices.record(found, request),
          run: async (script, timeoutMs) => (await boxes.run(owner, found.id, script, { timeoutMs, signal, session, maxOutputBytes: 1024 * 1024, waitForEnrolment: false })).result,
        };
        const desktopClipWords = async (box: BoxRecord): Promise<string> => {
          const ready = await readyClipFfmpeg(device.run, box);
          app.clipFfmpeg.note(box, ready);
          return ready.ok ? fetchedWords(ready.said) : ` Its clip will have no step captions: ${ready.text}`;
        };
        if (onDevice && action === "start") {
          const said = await startDeviceRecording(device, found, position ?? "top", (ready) => app.clipFfmpeg.note(found, ready));
          if (!said.ok) return { content: [{ type: "text", text: said.text }], isError: true };
          return `${said.text}${next(`box_record with box "${found.name}" and action "stop" ends it and makes the clip.`)}`;
        }
        if (action === "start") {
          const readings: ClockReading[] = [];
          for (let probe = 0; probe < 2; probe++) {
            const before = Date.now();
            const read = await boxes.run(owner, found.id, boxClockScript(os), { timeoutMs: 15_000, signal, waitForEnrolment: false }).catch(() => null);
            readings.push({ before, after: Date.now(), box: read?.result.exitCode === 0 ? Number(read.result.stdout.trim()) : NaN });
          }
          const offset = clockOffset(readings);
          const captureBegan = Date.now();
          const { result } = await boxes.run(owner, found.id, recordStartScript(os, position ?? "top"), { timeoutMs: 30_000, signal, session, waitForEnrolment: false });
          if (result.exitCode === RECORD_START_EXITS.started && offset !== null) app.recordings.begin(found.id, offset, os);
          if (result.exitCode === RECORD_START_EXITS.started && driverDrawsAgentCursor(os) && found.capabilities.computerUse) {
            await app.computer.hideAgentCursor(found, RECORD_LIMIT_S * 1000 - (Date.now() - captureBegan), signal).catch(() => false);
          }
          const refused: Partial<Record<number, string>> = {
            [RECORD_START_EXITS.running]: `Box ${found.name} is recording already.${next(`box_record with box "${found.name}" and action "stop" ends it and makes the clip.`)}`,
            [RECORD_START_EXITS.noRecorder]: `Box ${found.name} has no ${result.stderr.trim() || "recorder"} yet, which box_record needs there. It comes with the image's next rebuild, or on a Mac of the SSH host pool when its owner runs setup-mac.sh again.`,
            [RECORD_START_EXITS.noDisplay]: `Box ${found.name}'s desktop is not running.${next(`box_status with box "${found.name}" gives its state.`)}`,
          };
          const said = refused[result.exitCode ?? -1];
          if (said) return { content: [{ type: "text", text: said }], isError: true };
          if (result.exitCode !== 0) throw new BoxError("unreachable", `Recording box ${found.name} did not start: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
          if (os === "windows") app.clipFfmpeg.noteImageFfmpeg(found);
          const clipWords = os === "windows" ? "" : await desktopClipWords(found);
          return `Recording box ${found.name}'s desktop, for at most ${RECORD_LIMIT_S / 60} minutes.${clipWords}${next(`box_record with box "${found.name}" and action "stop" ends it and makes the clip.`)}`;
        }
        if (action === "step" || action === "result") {
          if (!text) return { content: [{ type: "text", text: `Give text with ${action}: ${action === "step" ? "what you check next" : "what you saw"}, in one short line.` }], isError: true };
          if (action === "result" && passed === undefined) return { content: [{ type: "text", text: "Give passed with result: true when the check passed, false when it failed." }], isError: true };
          const kind = action === "step" ? "step" : passed ? "pass" : "fail";
          if (onDevice) {
            const said = await captionDeviceRecording(device, found, kind, text);
            if (!said.ok) return { content: [{ type: "text", text: `${said.text}${next(`box_record with box "${found.name}" and action "start" begins a recording.`)}` }], isError: true };
          } else {
            const { result } = await boxes.run(owner, found.id, recordStepScript(kind, text, os), { timeoutMs: 15_000, signal, waitForEnrolment: false });
            if (result.exitCode === RECORD_STEP_EXITS.none) {
              return { content: [{ type: "text", text: `Box ${found.name} is not recording.${next(`box_record with box "${found.name}" and action "start" begins a recording.`)}` }], isError: true };
            }
            if (result.exitCode !== 0) throw new BoxError("unreachable", `Captioning box ${found.name}'s recording failed: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
          }
          return action === "step"
            ? `Captioned the next step: ▶ ${text}${next(`box_record with action "result", passed and what you saw captions its outcome.`)}`
            : `Captioned the result: ${passed ? "✓" : "✗"} ${text}${next(`box_record with action "step" captions the next check, and "stop" makes the clip.`)}`;
        }
        const storage = await app.threadStorage(id, signal);
        if (!storage) throw new BoxError("unsupported", "BB gives no storage folder for this thread, so there is nowhere to put the clip.");
        const times = speed ?? 1;
        const noRecording = { content: [{ type: "text" as const, text: `Box ${found.name} has no recording.${next(`box_record with box "${found.name}" and action "start" begins one.`)}` }], isError: true };
        const runLong = (script: string, maxOutputBytes = 256 * 1024) => boxes.run(owner, found.id, script, { timeoutMs: 240_000, signal, session, maxOutputBytes, waitForEnrolment: false });
        const stopBegan = Date.now();
        const timings: StopTimings = { stopping: 0, planning: 0, drawing: 0, encoding: 0, copying: 0 };
        const clip = onDevice
          ? await stopDeviceRecording(device, found, stills ?? "cut", times, os === "macos" ? "macos" : "linux").finally(() => app.devices.recordingEnded(found.id))
          : await (async () => {
              const cursorHidden = driverDrawsAgentCursor(os) && found.capabilities.computerUse ? await app.computer.showAgentCursor(found).catch(() => false) : false;
              const ready = os === "windows" ? null : await readyClipFfmpeg(device.run, found, "choose");
              const pair = ready?.ok ? ready.said.pair : null;
              const prepared = await runLong(recordPrepareScript(stills ?? "cut", os, pair), 4 * 1024 * 1024);
              const inputs = app.recordings.end(found.id);
              if (prepared.result.exitCode === RECORD_STOP_EXITS.none) return null;
              const facts = prepared.result.exitCode === 0 ? parsePrepared(prepared.result.stdout) : null;
              if (!facts) throw new BoxError("unreachable", `Stopping box ${found.name}'s recording failed: ${prepared.result.stderr.trim() || `exit code ${prepared.result.exitCode}`}`);
              app.devices.recordingEnded(found.id);
              timings.stopping = (Date.now() - stopBegan) / 1000;
              const planBegan = Date.now();
              const plan = planClip(withAgentCursorHidden(withInputs(facts, inputs), cursorHidden), times, { zoom: zoom ?? true, frame: frame ?? true, stills: stills ?? "cut" });
              const drawing = sceneBundle(plan);
              timings.planning = (Date.now() - planBegan) / 1000;
              if (drawing) await boxes.writeFile(owner, found.id, `${RECORD_DIR}/${SCENE_BUNDLE}`, drawing, { signal });
              for (const file of fontFiles()) await boxes.writeFile(owner, found.id, `${RECORD_DIR}/${file.name}`, file.bytes, { signal }).catch(() => undefined);
              const makeBegan = Date.now();
              const { result } = await runLong(recordMakeScript(plan, os, pair));
              const said = result.exitCode === 0 ? parseRecordResult(result.stdout) : null;
              if (!said) throw new BoxError("unreachable", `Making the clip in box ${found.name} failed: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
              timings.drawing = said.drawing ?? 0;
              timings.encoding = said.encoding ?? (Date.now() - makeBegan) / 1000 - timings.drawing;
              return { plan, made: { ...said, ended: facts.ended }, words: "" };
            })();
        if (!clip) return noRecording;
        if ("text" in clip) return { content: [{ type: "text", text: clip.text }], isError: true };
        const { plan, made } = clip;
        const deviceWords = "words" in clip ? clip.words : deviceClipWords(clip);
        const chapters: Chapter[] = made.captions ? chaptersOf(plan.captions) : [];
        const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
        const name = `recordings/${found.name}-${stamp}`;
        const html = recordPage(`Box ${found.name}`, pathsOf(storage.path).basename(`${name}.mp4`), chapters);
        // The clip and its page in a storage folder: the page loads the clip beside it, so a clip of any size plays.
        const put = async (folder: { hostId: string; path: string }) => {
          const paths = pathsOf(folder.path);
          const file = (path: string): ThreadFile => ({ hostId: folder.hostId, path: paths.join(folder.path, path), rootPath: folder.path, stored: true });
          await fromBox(owner, found.id, `${RECORD_DIR}/clip.mp4`, file(`${name}.mp4`), signal);
          const page = file(`${name}.html`);
          await bb.sdk.files.write({ hostId: page.hostId, path: page.path, rootPath: page.rootPath, content: Buffer.from(html).toString("base64"), contentEncoding: "base64", createParents: true });
        };
        const copyBegan = Date.now();
        await put(storage);
        timings.copying = (Date.now() - copyBegan) / 1000;
        // A thread's line resolves in the storage folder of the thread it is in: a parent that passes on its child's
        // report shows the clip only with a copy in its own (the owner's note of 19 October 2026).
        const parents = await app.ancestorStorages(id, RECORD_PARENTS, signal).catch(() => []);
        let copied = 0;
        for (const parent of parents) {
          try {
            await put(parent);
            copied += 1;
          } catch {
            // The line still shows the clip in this thread.
          }
        }
        const cut = plan.cuts.reduce((sum, [from, to]) => sum + (to - from), 0);
        const parts = [
          `a ${made.clip.toFixed(1)} s clip of ${made.recorded.toFixed(1)} s recorded`,
          ...(cut >= 0.5 ? [`${cut.toFixed(1)} s of idle stretches cut`] : []),
          ...(times > 1 ? [`played ${times}x`] : []),
          `${made.size}, ${Math.max(1, Math.round(made.bytes / 1024))} KB`,
          ...sceneWords(plan),
          ...(chapters.length ? [`${chapters.length} step${chapters.length === 1 ? "" : "s"} captioned${chapters.some((chapter) => chapter.result?.passed === false) ? `, ${chapters.filter((chapter) => chapter.result?.passed === false).length} failed` : ""}`] : []),
        ];
        const took = onDevice ? "" : ` ${timingWords(timings, (Date.now() - stopBegan) / 1000)}`;
        const steps = made.captions === false ? " The box could not draw the step captions, so the clip has none." : "";
        const limit = made.ended === "limit" ? ` It reached the ${RECORD_LIMIT_S / 60}-minute limit and ended by itself.` : "";
        const where = `The MP4 is in this thread's storage folder: $BB_THREAD_STORAGE/${name}.mp4${copied ? `, and in the storage folder of its parent thread${copied === 1 ? "" : `s, ${copied} of them`}` : ""}.`;
        const directive = `::inline-vis{source="thread-storage" file="${name}.html" height="${previewFrameHeight(made.size, chapters.length)}"}`;
        const shows = copied ? "this thread and in its parent threads, which have a copy, so a parent can pass the line on" : "this thread only";
        return `Recorded box ${found.name}${onDevice ? "'s device" : ""}: ${parts.join(", ")}.${limit}${deviceWords}${steps}${took} ${where}${next(`This line, on its own in a reply and outside any code block, shows the clip in ${shows}:\n${directive}`)}`;
      } catch (error) {
        return failure(error, "Recording the screen");
      }
    },
  });

  registerTool({
    name: "box_stop",
    description: "Stop a box to free its memory and CPU while keeping its disk. box_start starts it again.",
    presentation: { label: { pending: "Stopping a box", completed: "Stopped a box" } },
    parameters: z.object({ box: boxParam }),
    async execute({ box: ref }, { threadId, signal }) {
      try {
        const id = thread(threadId);
        const { box: found, runsOn } = await app.resolve(id, ref, signal);
        if (runsOn) throw runsOnRefusal(found, "stop");
        const idle = await app.checkInUse(found, "Stopping");
        const { box, how } = await boxes.stopResult(id, found.id, signal, byAgent(id));
        return `Box ${box.name} is stopped.${stopOutcomeWords(how)}${idleWords(idle, true)}${next(`box_start with box "${box.name}" starts it.`, ...whenDone(box, app.backends.get(box.backend)))}`;
      } catch (error) {
        return failure(error, "Stopping the box");
      }
    },
  });

  registerTool({
    name: "box_start",
    description: "Start a stopped box, with its disk as it was. It waits up to 20 s more while the box reconnects as a BB machine.",
    presentation: { label: { pending: "Starting a box", completed: "Started a box" } },
    parameters: z.object({ box: boxParam }),
    async execute({ box: ref }, { threadId, signal }) {
      try {
        // Its BB machine reconnects after the start; box_run would wait for that anyway.
        const { owner, box: found } = await app.resolve(thread(threadId), ref, signal);
        const box = await boxes.enrolled(await boxes.start(owner, found.id, signal, byAgent(thread(threadId))), signal);
        const back = await deviceBooted(app, box, signal, "came back");
        return `${boxDetail(seenByAgent(box), app.control(box))}${deviceText(app, box)}${back}${next(...using(box, app.backends.get(box.backend)))}`;
      } catch (error) {
        return failure(error, "Starting the box");
      }
    },
  });

  registerTool({
    name: "box_enrol",
    description:
      "Add a ready box that could not join BB, or is not a BB machine, to BB again, so threads can run on it. BB's installer runs in it as its user. It does not restart, stop or resize the box. It stops only the BB daemon of a machine that BB no longer has. A box whose machine BB still has is left as it is, and recorded as a BB machine.",
    presentation: { label: { pending: "Adding a box to BB", completed: "Added a box to BB" } },
    parameters: z.object({ box: boxParam }),
    async execute({ box: ref }, { threadId, signal }) {
      try {
        const { owner, box: found } = await app.resolve(thread(threadId), ref, signal);
        const answer = await app.joinAgain(owner, found.id, { waitMs: TOOL_JOIN_WAIT_MS, ...(signal ? { signal } : {}) });
        const said = joinAgainWords({ ...answer, box: seenByAgent(answer.box) }, `box_status with box "${answer.box.name}"`);
        if (!said.failed) return said.text;
        return { content: [{ type: "text", text: `${said.text}${next(`${PRODUCT} tries again by itself when the failure can pass. box_enrol tries at once.`)}` }], isError: true };
      } catch (error) {
        return failure(error, "Adding the box to BB");
      }
    },
  });

  registerTool({
    name: "box_resize",
    description:
      "Change a box's size: its cores, memory or disk, by a preset or by parts, and its GPU, where its backend can. Parts left out stay as they are, and the disk only grows. A change that needs a restart is made only with restart true, and a GPU change and cores or memory in the same call share one restart. check true only says what would change.",
    presentation: { label: { pending: "Resizing a box", completed: "Resized a box" } },
    parameters: resizeParameters(true),
    async execute({ box: ref, size, cores, memory_gib, disk_gib, gpu, restart, check }, { threadId, signal }) {
      try {
        const { owner, box: found, runsOn } = await app.resolve(thread(threadId), ref, signal);
        const answer = await boxes.resize(owner, found.id, { preset: size, cores, memoryGiB: memory_gib, diskGiB: disk_gib, ...(gpu ? { gpu } : {}) }, {
          restart: restart === true,
          check: check === true,
          signal,
          by: "the tool",
          who: byAgent(thread(threadId)),
          beforeRestart: async (box) => {
            // A thread can run on a box of its own too, as one started on a new box (033).
            if (runsOn || (await app.runsOn(thread(threadId), signal))?.id === box.id) throw runsOnRestartRefusal(box);
            await app.checkRestart(box, false);
          },
        });
        const hints = check ? [`box_resize without check makes the change.`] : [`box_status with box "${answer.box.name}" gives its size.`];
        const machine = check ? null : await app.machineCores(answer);
        return `${resizeText(answer, check === true, "agent")}${machine ? `\n${machine}` : ""}${next(...hints)}`;
      } catch (error) {
        return failure(error, "Resizing the box");
      }
    },
  });

  registerTool({
    name: "box_thread",
    description:
      "Start a child thread on a box, as a BB machine, in this thread's project, with the task as its prompt. It works in a worktree of the project's repository on the box, cloned there once, and is archived with this thread.",
    presentation: { label: { pending: "Starting a thread on a box", completed: "Started a thread on a box" } },
    parameters: z.object({
      box: boxParam,
      prompt: z.string().min(1).describe("The child thread's first message: the task it should do on the box."),
      title: z.string().min(1).max(120).optional().describe('A title for the child thread. Defaults to "On box <name>".'),
    }),
    async execute({ box: ref, prompt, title }, { threadId, signal }) {
      try {
        const id = thread(threadId);
        const box = await boxes.get(id, ref);
        const child = await app.startThread({ threadId: id, box: box.id, prompt, title, signal });
        return `Started thread ${child} on box ${box.name}.${next(`It reports back like any child thread; bb thread show ${child} shows its progress.`)}`;
      } catch (error) {
        return failure(error, "Starting a thread on the box");
      }
    },
  });

  registerTool({
    name: "box_release",
    description: "Release one of this thread's boxes: its disk and everything on it are deleted. Refused for one of the user's machines transferred to this thread, which only the user releases.",
    presentation: { label: { pending: "Releasing a box", completed: "Released a box" } },
    parameters: z.object({ box: boxParam }),
    async execute({ box: ref }, { threadId }) {
      try {
        const id = thread(threadId);
        const { box, runsOn } = await app.resolve(id, ref);
        if (runsOn) throw runsOnRefusal(box, "release");
        if (box.usersMachine) throw usersMachineRefusal(box, app.backends.get(box.backend));
        const idle = await app.checkInUse(box, "Releasing");
        const left = await boxes.release(id, box.id, "its thread released it with box_release", byAgent(id));
        if (left) {
          return `Box ${box.name} is still being released: ${withoutStop(left.error === null ? "the backend has not finished" : factsOnly(left.error))}. ${PRODUCT} keeps releasing it in the background.`;
        }
        return `Released box ${box.name}.${idleWords(idle, false)}`;
      } catch (error) {
        return failure(error, "Releasing the box");
      }
    },
  });

  registerTool({
    name: "box_transfer",
    description:
      "Transfer one of this thread's boxes to another thread, or to the user's own machines with to \"machines\", as it is: its disk, running processes, snapshots and BB machine stay, and commands still running in it go on. The box then follows the receiving thread: that thread is told it holds the box, and the box is released when that thread is archived or deleted. This thread can no longer use it, and archiving this thread does nothing to it. A box on the user's machines is released by no thread ending. Refused for a spare, this thread's own BB machine, a box being released, gone or failed, a box with BB Box work in progress on it, a receiving thread that is archived, deleted, missing or at its box limit, and a thread in a project the box's backend does not serve.",
    presentation: { label: { pending: "Transferring a box", completed: "Transferred a box" } },
    parameters: z.object({
      box: boxParam,
      to: z.string().min(1).describe(`The thread to transfer the box to, by its ID, or "${TO_YOUR_MACHINES}" for the user's own machines.`),
    }),
    async execute({ box: ref, to }, { threadId }) {
      try {
        const id = thread(threadId);
        const answer = await boxes.transfer(id, ref, to === TO_YOUR_MACHINES ? OPERATOR : to, byAgent(id));
        return transferWords(answer, "agent", app.backends.get(answer.box.backend));
      } catch (error) {
        if (error instanceof BoxError) return { content: [{ type: "text", text: describeErrorForAgent(error, "Transferring the box") }], isError: true };
        return failure(error, "Transferring the box");
      }
    },
  });

  registerTool({
    name: "box_image_draft",
    description:
      "Draft a project image's script (049) from the project's own files, for you to finish, try with box_image_try and register with box_image_set. Read these from the repository and pass each one's path and text: " +
      ".devcontainer/devcontainer.json (or .devcontainer.json, or one in a subfolder of .devcontainer) and the Dockerfile it names; a Dockerfile; .tool-versions; mise.toml; .nvmrc or .node-version; .python-version; rust-toolchain.toml or rust-toolchain; flake.nix with flake.lock, or shell.nix. " +
      `It returns a script for .bb/box-setup.sh, each part commented with the file it came from, a check for .bb/box-check.sh, and what it could not translate. The script runs as root on ${PRODUCT}'s standard Ubuntu 24.04 image, with no checkout of the repository: what needs one, such as npm ci, stays in the thread. ` +
      "With `box`, it also reads what a Linux box of this thread has that its image had not, for a box someone set up by hand: packages, package sources, npm globals, mise's tools, the Rust toolchain, uv tools, and what is new in /usr/local, /opt and ~/.local/bin.",
    presentation: { label: { pending: "Drafting the image's script", completed: "Drafted the image's script" } },
    parameters: z.object({
      files: z
        .array(z.object({ path: z.string().min(1).describe("The file's path in the repository, such as .devcontainer/devcontainer.json."), text: z.string().describe("The file's text.") }))
        .max(20)
        .describe("The project's files the draft reads. An empty list gives a template."),
      box: z.string().optional().describe("A Linux box of this thread to read what was set up in it by hand, by name or ID."),
    }),
    async execute({ files, box: ref }, { threadId, signal }) {
      try {
        let scan: { name: string; scan: string } | undefined;
        if (ref) {
          const { owner, box: found } = await app.resolve(thread(threadId), ref, signal);
          if (found.capabilities.os !== "linux") throw new BoxError("unsupported", `Box ${found.name} is not a Linux box, and an image's script is Linux's.`);
          const { result } = await boxes.run(owner, found.id, SCAN_SCRIPT, { timeoutMs: 60_000, signal, maxOutputBytes: 256 * 1024, waitForEnrolment: false });
          if (result.exitCode !== 0) throw new BoxError("unreachable", `Reading box ${found.name} failed: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
          scan = { name: found.name, scan: result.stdout };
        }
        const draft = draftImage(files, scan);
        const hint = draft.gaps.length
          ? "What it could not translate is listed above. box_image_try tries the files."
          : "box_image_try tries the files.";
        return `${draftText(draft)}${next(hint)}`;
      } catch (error) {
        return failure(error, "Drafting the script");
      }
    },
  });

  registerTool({
    name: "box_image_try",
    description:
      "Try a project image's script as a build runs it (049), before box_image_set: in a new box of the kind's current standard image, on a backend that builds images, the script runs as root with BB_BOX_IMAGE, BB_BOX_KIND, BB_BOX_BACKEND and BB_BOX_ARCH, then the check as the box user, then finalizing, which empties /tmp, /var/tmp and the caches. " +
      "A box of the build then runs the check again and the kind's own check. It returns each check's result, the time and the build's last 200 lines, and removes the boxes and the build, unless keep is true, when a box of it stays for you to look inside. " +
      "Each try starts from a clean standard image, as a build does. It can take as long as the script, plus about a minute.",
    presentation: { label: { pending: "Trying the image's script", completed: "Tried the image's script" } },
    parameters: z.object({
      kind: z.string().min(1).describe('The Linux kind to try it on, such as "linux". box_list shows the kinds.'),
      script: z.string().min(1).describe("The script's text, run as root, as in .bb/box-setup.sh."),
      check: z.string().optional().describe("The check's text, run as the box user, as in .bb/box-check.sh: it should fail when the script did not do its work."),
      name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).optional().describe('The image\'s name, which the script reads as BB_BOX_IMAGE. "try" when left out.'),
      on: z.string().optional().describe("A backend's ID from box_list, such as proxmox-lxc. The first that builds the kind's images when left out."),
      keep: z.boolean().optional().describe("Keep a box of what it built, to look inside with box_run: of the build, or of the build box as a failing script left it. It is this thread's box until it is released."),
    }),
    async execute({ kind, script, check, name, on, keep }, { signal, threadId, projectId }) {
      try {
        const result = await app.imageBakes.try(
          { name: name ?? "try", kind, script, ...(check?.trim() ? { check } : {}), ...(on ? { on } : {}), ...(keep ? { keep: { threadId: thread(threadId), projectId: projectId ?? null } } : {}) },
          signal,
        );
        const hints = [
          ...(result.kept?.box ? [`Box "${result.kept.box}" holds what it built: box_run works in it, and box_release deletes it.`] : []),
          ...(result.ok ? ["box_image_set registers the files as the project's image."] : []),
        ];
        return { content: [{ type: "text", text: `${tryText(result, "agent")}${next(...hints)}` }], ...(result.ok ? {} : { isError: true }) };
      } catch (error) {
        return failure(error, "Trying the script");
      }
    },
  });

  registerTool({
    name: "box_image_set",
    description:
      "Set this thread's project's image (049): a shell script run as root on the standard image of its kinds, so the project's boxes start with what it needs, such as a language's toolchain. " +
      "Pass the files' text: commit them in the repository as .bb/box-setup.sh and .bb/box-check.sh, and give their paths. The script runs in a booted box with the network, on any Linux backend, and reads BB_BOX_IMAGE, BB_BOX_KIND, BB_BOX_BACKEND and BB_BOX_ARCH where it must differ. It gets none of the project's secrets. " +
      "Setting it changes every new box of those kinds in the project.",
    presentation: { label: { pending: "Setting the project's image", completed: "Set the project's image" } },
    parameters: z.object({
      name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).describe('The image\'s name, such as "rust-tools": a lower-case letter first, then letters, digits and "-".'),
      kinds: z.array(z.string().min(1)).min(1).describe('The Linux kinds it builds on, such as ["linux", "linux-desktop-cpu"]. box_list shows the kinds.'),
      script: z.string().min(1).describe("The script's text, run as root."),
      check: z.string().optional().describe("A check's text, run as the box user after the script, such as `cargo --version`: the image fails when it fails."),
      bake: z.enum(["auto", "always", "never"]).optional().describe("auto (the default) builds it ahead once two boxes started within 14 days; always keeps a build; never runs the script at each start."),
      script_path: z.string().optional().describe("The script's path in the repository, such as .bb/box-setup.sh."),
      check_path: z.string().optional().describe("The check's path in the repository, such as .bb/box-check.sh."),
    }),
    async execute({ name, kinds, script, check, bake, script_path: scriptPath, check_path: checkPath }, { threadId }) {
      try {
        const project = await app.projectOf(thread(threadId));
        if (!project) throw new BoxError("unsupported", "This thread has no BB project, so it has no project's image to set.");
        // Another project's image of the name is theirs to change.
        const current = app.configuration.exported().images?.[name];
        if (current && !current.projects.includes(project)) {
          throw new BoxError("in_use", `Image ${name} belongs to ${current.projects.join(", ")}, not this thread's project.`);
        }
        const result = await app.setImage(name, {
          kinds,
          script,
          ...(check?.trim() ? { check } : {}),
          ...(bake ? { bake } : {}),
          projects: current ? current.projects : [project],
          ...(scriptPath || checkPath ? { source: { ...(scriptPath ? { script: scriptPath } : {}), ...(checkPath ? { check: checkPath } : {}) } } : {}),
          updated: new Date().toISOString(),
        });
        if (!result.ok) {
          const why = result.reason === "problems" ? result.problems.map((problem) => problem.message).join(" ") : "The configuration kept changing.";
          return { content: [{ type: "text", text: `The image was not saved: ${why}` }], isError: true };
        }
        return `Set image ${name} for ${kinds.join(", ")} boxes in this thread's project.${next("bb box image list shows the project's images, and bb box image remove removes one.")}`;
      } catch (error) {
        return failure(error, "Setting the project's image");
      }
    },
  });
}
