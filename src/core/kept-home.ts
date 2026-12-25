import type { OfferedKind } from "../backends/index.ts";
import { homeVolumeState, KeptHomeRefusal, type Backend, type HomeVolumeState, type KeptHomeProbe } from "../backends/types.ts";
import { PRODUCT } from "../brand.ts";
import { BoxError, OPERATOR, ownedByThread, type BoxRecord, type ThreadAnswer } from "./boxes.ts";

export function boxHomeVolumeState(
  box: Pick<BoxRecord, "guest" | "keptHome" | "keptHomeVolume">,
  backend?: Pick<Backend, "homeVolume"> | null,
): HomeVolumeState {
  const fromGuest = homeVolumeState(box.guest, backend);
  if (fromGuest.is === "volume") return fromGuest;
  if (box.keptHome) {
    return box.keptHomeVolume ? { is: "volume", name: box.keptHomeVolume } : { is: "unknown" };
  }
  return fromGuest;
}

const VALID_BOX_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function validateKeptHomeId(home: string): string {
  const id = home.trim();
  if (!id || !VALID_BOX_ID.test(id) || id.includes("..")) {
    throw new BoxError("invalid_value", `"${home}" is not a valid box ID for --home.`);
  }
  return id;
}

export function enrolKeyForKeptHome(boxId: string, random: (bytes: number) => Uint8Array): string {
  const suffix = [...random(6)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${boxId}-h-${suffix}`;
}

export interface CheckExistingOptions {
  readonly force: boolean;
  readonly busyWith: string | null;
  readonly inFlight: boolean;
  readonly thread: (threadId: string) => Promise<ThreadAnswer>;
}

export async function checkExistingForKeptHome(existing: BoxRecord, options: CheckExistingOptions): Promise<{ readonly replacedThread: string | null }> {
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
  if (existing.state !== "gone" && existing.state !== "failed") {
    const why = `Box ${existing.name} (${existing.id}) is ${existing.state}.`;
    throw new BoxError("box_exists", `${why} Only a gone or failed box can be replaced with --home.`, why);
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
        `${fact} Pass --force to replace it as one of your machines and keep the home volume.`,
        fact,
      );
    }
    return { replacedThread: existing.threadId };
  }
  return { replacedThread: null };
}

export function keptHomeThreadNotice(replacedThread: string | null): string | null {
  if (!replacedThread || replacedThread === OPERATOR) return null;
  return `This box is now one of your machines (replaced the record from thread ${replacedThread}).`;
}

export interface FindKeptHomeOptions {
  readonly offers: readonly OfferedKind[];
  readonly activeBackends: readonly Backend[];
  readonly named: boolean;
  readonly boxId: string;
  readonly kind: string;
  readonly signal?: AbortSignal;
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
  const { offers, activeBackends, named, boxId, kind, signal } = options;
  const offerByBackend = new Map(offers.map((offer) => [offer.backend.id, offer]));

  const candidates: { readonly backend: Backend; readonly offer: OfferedKind | null }[] = [];
  if (named) {
    for (const offer of offers) {
      if (typeof offer.backend.checkKeptHome === "function") candidates.push({ backend: offer.backend, offer });
    }
    if (!candidates.length) {
      const labels = [...new Set(offers.map((offer) => offer.backend.label))].join(", ");
      const fact = `${labels || "The named backend"} does not keep home volumes.`;
      throw new BoxError("unsupported", fact, fact);
    }
  } else {
    const seen = new Set<string>();
    for (const offer of offers) {
      if (typeof offer.backend.checkKeptHome === "function" && !seen.has(offer.backend.id)) {
        seen.add(offer.backend.id);
        candidates.push({ backend: offer.backend, offer });
      }
    }
    for (const backend of activeBackends) {
      if (typeof backend.checkKeptHome === "function" && !seen.has(backend.id)) {
        seen.add(backend.id);
        candidates.push({ backend, offer: offerByBackend.get(backend.id) ?? null });
      }
    }
    if (!candidates.length) {
      const fact = `No backend offering ${kind} keeps home volumes.`;
      throw new BoxError("unsupported", fact, fact);
    }
  }

  const outcomes: ProbeOutcome[] = await Promise.all(
    candidates.map(async ({ backend, offer }): Promise<ProbeOutcome> => {
      try {
        const probe = await backend.checkKeptHome!(boxId, kind, signal);
        if (probe.state === "refused" && probe.refusal.code === "unreachable") {
          return { backend, offer, outcome: "unread", error: probe.refusal.message };
        }
        return { backend, offer, outcome: "probe", probe };
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof KeptHomeRefusal && error.code !== "unreachable") {
          return { backend, offer, outcome: "probe", probe: { state: "refused", refusal: error } };
        }
        return { backend, offer, outcome: "unread", error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );

  const unread = outcomes.filter((each): each is Extract<ProbeOutcome, { outcome: "unread" }> => each.outcome === "unread");
  const present = outcomes.filter(
    (each): each is Extract<ProbeOutcome, { outcome: "probe" }> => each.outcome === "probe" && each.probe.state !== "absent",
  );
  const absent = outcomes.filter(
    (each): each is Extract<ProbeOutcome, { outcome: "probe" }> => each.outcome === "probe" && each.probe.state === "absent",
  );

  if (unread.length > 0) {
    const details = unread.map((each) => `${backendWords(each.backend)} (${each.error.replace(/\.$/, "")})`).join("; ");
    const found = present.length ? ` Found a matching volume on ${present.map((each) => backendWords(each.backend)).join(", ")}.` : "";
    const fact = `Could not read ${details} while looking for box ${boxId}'s home volume.${found} A backend that cannot be read does not count as not having the volume.`;
    throw new BoxError("unreachable", `${fact} Name a reachable backend with --on, or fix the connection.`, fact);
  }

  if (present.length > 1) {
    const names = present.map((each) => backendWords(each.backend)).join(", ");
    const fact = `More than one backend has the home volume for box ${boxId}: ${names}.`;
    throw new BoxError("multiple_backends", `${fact} Pass --on <backend> to choose one.`, fact);
  }

  if (present.length === 0) {
    const volume = absent[0]?.probe.state === "absent" ? absent[0].probe.name : `bbbox-${boxId}-home`;
    const checked = candidates.map((each) => backendWords(each.backend)).join(", ");
    const fact = `Home volume ${volume} was not found on ${checked}.`;
    throw new BoxError("not_found", fact, fact);
  }

  const chosen = present[0]!;
  if (chosen.probe.state === "refused") {
    throw new BoxError(chosen.probe.refusal.code, chosen.probe.refusal.message, chosen.probe.refusal.agentMessage);
  }
  if (!chosen.offer) {
    const fact = `${backendWords(chosen.backend)} has home volume ${chosen.probe.name} but does not offer ${kind} boxes.`;
    throw new BoxError("unsupported", fact, fact);
  }
  if (!chosen.offer.kind.capabilities.enrol) {
    const fact = `A ${chosen.offer.kind.label} box cannot become a BB machine, so it cannot be one of your machines.`;
    throw new BoxError("unsupported", fact, fact);
  }
  return { offer: chosen.offer, homeVolume: chosen.probe.name };
}
