import type { OfferedKind } from "../backends/index.ts";
import { homeVolumeState, KeptHomeRefusal, type Backend, type HomeVolumeState, type KeptHomeClaimCandidate, type KeptHomeProbe } from "../backends/types.ts";
import { PRODUCT } from "../brand.ts";
import { BoxError, isUnansweredStart, OPERATOR, ownedByThread, unansweredRefusal, type BoxRecord, type ThreadAnswer } from "./boxes.ts";

export function boxHomeVolumeState(
  box: Pick<BoxRecord, "guest" | "keptHomeRef" | "keptHomeVolume" | "readyAt">,
  backend?: Pick<Backend, "homeVolume"> | null,
): HomeVolumeState {
  const fromGuest = homeVolumeState(box.guest, backend);
  if (fromGuest.is === "volume") return fromGuest;
  if (box.readyAt !== null && box.guest?.homeVolume === null) return { is: "none" };
  if (box.keptHomeRef) {
    return box.keptHomeVolume ? { is: "volume", name: box.keptHomeVolume } : { is: "unknown" };
  }
  return fromGuest;
}

export function effectiveMachineDeleteHome(box: Pick<BoxRecord, "keptHomeRef" | "state" | "readyAt">, deleteHome: boolean): boolean {
  return deleteHome && !(Boolean(box.keptHomeRef) && (box.state === "failed" || box.readyAt === null));
}

export async function readHomeVolumeNow(
  box: Pick<BoxRecord, "id" | "guest" | "keptHomeRef" | "keptHomeVolume" | "readyAt">,
  backend: Pick<Backend, "homeVolume" | "homeVolumeNow"> | null,
): Promise<HomeVolumeState> {
  if (backend?.homeVolumeNow) {
    const resolved = await backend.homeVolumeNow(box.guest, box.keptHomeRef ?? box.id);
    if (typeof resolved === "string" && resolved) return { is: "volume", name: resolved };
    if (resolved === null) return { is: "none" };
    return { is: "unknown" };
  }
  return boxHomeVolumeState(box, backend);
}

export async function homeNotDeletedWords(
  machineName: string,
  volumeName: string,
  backend?: Pick<Backend, "homeVolumeHolders"> | null,
): Promise<string> {
  const holders = backend?.homeVolumeHolders ? await backend.homeVolumeHolders(volumeName).catch(() => []) : [];
  if (!holders.length) return `Machine ${machineName} was removed, but its home volume ${volumeName} was not deleted.`;
  return `Machine ${machineName} was removed, but its home volume ${volumeName} was not deleted because ${holders.join(", ")} still ${holders.length === 1 ? "mounts" : "mount"} it.`;
}

const VALID_BOX_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function validateKeptHomeId(home: string): string {
  const id = home.trim();
  if (!id || !VALID_BOX_ID.test(id) || id.includes("..")) {
    throw new BoxError("invalid_value", `"${home}" is not a valid box ID for --home.`);
  }
  return id;
}

export interface CheckExistingOptions {
  readonly force: boolean;
  readonly busyWith: string | null;
  readonly inFlight: boolean;
  readonly processId?: string;
  readonly thread: (threadId: string) => Promise<ThreadAnswer>;
}

export async function checkExistingForKeptHome(
  existing: BoxRecord,
  options: CheckExistingOptions,
): Promise<{ readonly removeRecord: boolean; readonly replacedThread: string | null }> {
  if (existing.state === "releasing") {
    const why = existing.deleteHome === true
      ? `Box ${existing.name} (${existing.id}) still has a pending release that deletes its home volume.`
      : `Box ${existing.name} (${existing.id}) is still being released.`;
    throw new BoxError("release_pending", `${why} Wait for that release to finish or clear it before adding a machine from its home.`, why);
  }
  if (existing.deleteHome === true) {
    const why = `Box ${existing.name} (${existing.id}) has a pending home-volume deletion.`;
    throw new BoxError("release_pending", `${why} Wait for it to finish or clear it before adding a machine from its home.`, why);
  }
  if (existing.rebuilding) {
    const why = `Box ${existing.name} (${existing.id}) is being rebuilt.`;
    throw new BoxError("box_exists", why, why);
  }
  if (existing.restoring) {
    const why = `Box ${existing.name} (${existing.id}) is being restored from a snapshot.`;
    throw new BoxError("box_exists", why, why);
  }
  if (existing.state === "failed") {
    return { removeRecord: false, replacedThread: null };
  }
  if (isUnansweredStart(existing)) {
    const why = unansweredRefusal(existing, existing.unanswered, false);
    throw new BoxError("box_exists", `${why} Only a gone box's kept home can be attached with --home.`, unansweredRefusal(existing, existing.unanswered, true));
  }
  if ((existing.state === "acquiring" || existing.state === "starting") && !options.inFlight && options.processId && existing.acquireProcess === options.processId) {
    return { removeRecord: false, replacedThread: null };
  }
  if (existing.state === "acquiring" || existing.state === "starting") {
    const why = `Box ${existing.name} (${existing.id}) is still being created for this home volume.`;
    throw new BoxError("box_exists", `${why} It clears when that attach finishes, or at the next sweep (within 3 minutes) if it stopped.`, why);
  }
  if (existing.state !== "gone") {
    const why = `Box ${existing.name} (${existing.id}) is ${existing.state}.`;
    throw new BoxError("box_exists", `${why} Only a gone box's kept home can be attached with --home.`, why);
  }
  if (options.inFlight) {
    const why = `Box ${existing.name} (${existing.id}) has an operation in progress.`;
    throw new BoxError("box_exists", why, why);
  }
  if (existing.fork && existing.guest) {
    const why = `Box ${existing.name} (${existing.id}) still has an unfinished fork cleanup.`;
    throw new BoxError("box_exists", why, why);
  }
  if (options.busyWith) {
    const why = `Box ${existing.name} (${existing.id}) has an unfinished snapshot operation: ${options.busyWith}.`;
    throw new BoxError("in_use", why, why);
  }
  if (ownedByThread(existing.threadId)) {
    const answer = await options.thread(existing.threadId);
    if (answer.state !== "ended" && answer.state !== "missing" && !options.force) {
      const stateWords = answer.state === "live"
        ? `thread ${existing.threadId} is still open`
        : `BB could not confirm whether thread ${existing.threadId} has ended (${answer.said})`;
      const fact = `Box ${existing.name} (${existing.id}) belongs to thread ${existing.threadId}, and ${stateWords}. Archiving or deleting that thread deletes its home volume.`;
      throw new BoxError(
        "in_use",
        `${fact} Pass --force to attach its home volume as one of your machines and take the gone record off the list.`,
        fact,
      );
    }
    return { removeRecord: true, replacedThread: existing.threadId };
  }
  return { removeRecord: true, replacedThread: null };
}

export function keptHomeThreadNotice(replacedThread: string | null): string | null {
  if (!replacedThread || replacedThread === OPERATOR) return null;
  return `This box is now one of your machines (removed the gone record from thread ${replacedThread}).`;
}

export interface FindKeptHomeOptions {
  readonly offers: readonly OfferedKind[];
  readonly activeBackends: readonly Backend[];
  readonly named: boolean;
  readonly homeRef: string;
  readonly kind: string;
  readonly signal?: AbortSignal;
  readonly canClearClaim?: (claim: KeptHomeClaimCandidate) => Promise<boolean>;
}

type ProbeOutcome =
  | { readonly backend: Backend; readonly offer: OfferedKind | null; readonly outcome: "probe"; readonly probe: KeptHomeProbe }
  | { readonly backend: Backend; readonly offer: OfferedKind | null; readonly outcome: "unread"; readonly error: string };

function backendWords(backend: Backend): string {
  return backend.label.includes(backend.id) ? backend.label : `${backend.label} (${backend.id})`;
}

export interface FoundKeptHomeOffer {
  readonly offer: OfferedKind;
  readonly homeVolume: string;
}

export async function findKeptHomeOffer(options: FindKeptHomeOptions): Promise<FoundKeptHomeOffer> {
  const { offers, activeBackends, named, homeRef, kind, signal, canClearClaim } = options;
  const offerByBackend = new Map(offers.map((offer) => [offer.backend.id, offer]));
  const probedBackends = named
    ? offers.map((offer) => offer.backend).filter((backend) => typeof backend.probeKeptHome === "function")
    : activeBackends.filter((backend) => typeof backend.probeKeptHome === "function");

  if (!probedBackends.length) {
    const fact = named
      ? `The chosen backend does not keep home volumes for ${kind} boxes.`
      : `No active backend keeps home volumes for ${kind} boxes.`;
    throw new BoxError("unsupported", fact, fact);
  }

  const outcomes: ProbeOutcome[] = await Promise.all(
    probedBackends.map(async (backend): Promise<ProbeOutcome> => {
      const offer = offerByBackend.get(backend.id) ?? null;
      try {
        const probe = await backend.probeKeptHome!(homeRef, kind, signal, canClearClaim ? { canClearClaim } : undefined);
        return { backend, offer, outcome: "probe", probe };
      } catch (error) {
        if (error instanceof KeptHomeRefusal) {
          return { backend, offer, outcome: "probe", probe: { state: "refused", refusal: error } };
        }
        return { backend, offer, outcome: "unread", error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );

  const present = outcomes.filter((entry) => entry.outcome === "probe" && entry.probe.state !== "absent");
  const unread = outcomes.filter((entry): entry is Extract<ProbeOutcome, { outcome: "unread" }> => entry.outcome === "unread");

  if (!named && present.length > 1) {
    const names = present.map((entry) => backendWords(entry.backend)).join(", ");
    const fact = `More than one backend holds a home volume for box ${homeRef}: ${names}.`;
    throw new BoxError("multiple_backends", `${fact} Name the backend with --on.`, fact);
  }

  if (unread.length > 0) {
    const first = unread[0]!;
    const detail = unread.map((entry) => `${backendWords(entry.backend)} (${entry.error})`).join("; ");
    const fact = `Could not check ${detail} for box ${homeRef}'s home volume.`;
    const next = !named && present.length === 1
      ? `Name ${backendWords(present[0]!.backend)} with --on, or restore ${backendWords(first.backend)} first.`
      : `Restore ${backendWords(first.backend)} or name another backend with --on.`;
    throw new BoxError("unreachable", `${fact} ${next}`, fact);
  }

  if (present.length === 0) {
    const volumeName = outcomes.find(
      (entry): entry is Extract<ProbeOutcome, { outcome: "probe" }> & { readonly probe: Extract<KeptHomeProbe, { state: "absent" }> } =>
        entry.outcome === "probe" && entry.probe.state === "absent",
    );
    const volume = volumeName ? volumeName.probe.name : homeRef;
    const where = probedBackends.length === 1 ? ` on ${backendWords(probedBackends[0]!)}` : "";
    const fact = `No home volume ${volume} for box ${homeRef} was found${where}.`;
    throw new BoxError("not_found", fact, fact);
  }

  const chosen = present[0]!;
  if (chosen.outcome !== "probe") throw new BoxError("unreachable", `Could not read ${backendWords(chosen.backend)}.`);
  if (chosen.probe.state === "refused") {
    throw new BoxError(chosen.probe.refusal.code, chosen.probe.refusal.message, chosen.probe.refusal.agentMessage);
  }
  if (!chosen.offer) {
    const fact = `${backendWords(chosen.backend)} holds box ${homeRef}'s home volume, but does not offer ${kind} boxes.`;
    throw new BoxError("unsupported", fact, fact);
  }
  if (!chosen.offer.kind.capabilities.enrol) {
    const fact = `${chosen.offer.kind.label} boxes cannot become BB machines, so ${PRODUCT} cannot add one with --home.`;
    throw new BoxError("unsupported", fact, fact);
  }
  return { offer: chosen.offer, homeVolume: chosen.probe.name };
}
