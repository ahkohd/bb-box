import { BackendError, GuestStartExitedError, isBackendUnreachable, type DoctorCheck } from "../backends/types.ts";
import { TransportError } from "../transports/types.ts";
import { PRODUCT } from "../brand.ts";

export type ImageSpareStage = "start" | "join" | "after-ready";
export type ImageSpareFault = "host" | "build" | "join" | "not-the-build" | "unknown";

export interface ImageSpareBackoff {
  readonly ref: string;
  readonly at: number;
  readonly until: number;
  readonly inARow: number;
  readonly boxName: string | null;
  readonly error: string;
  readonly stage: ImageSpareStage;
  readonly fault: ImageSpareFault;
}

export interface ImageSpareFailureInput {
  readonly ref: string;
  readonly now: number;
  readonly boxName: string | null;
  readonly error: string;
  readonly stage: ImageSpareStage;
  readonly fault: ImageSpareFault;
}

export const SPARE_BACKOFF_LADDER_MS: readonly number[] = [5 * 60_000, 15 * 60_000, 60 * 60_000, 4 * 60 * 60_000];
export const SPARE_BACKOFF_SHORT_CAP_MS = 4 * 60 * 60_000;
export const SPARE_BACKOFF_LONG_CAP_MS = 24 * 60 * 60_000;
export const SPARE_BACKOFF_STREAK_MS = 24 * 60 * 60_000;

const EXTERNAL_STOP_EXIT_CODES = new Set([0, 137, 143]);
const VALID_STAGES = new Set<string>(["start", "join", "after-ready"]);
const VALID_FAULTS = new Set<string>(["host", "build", "join", "not-the-build", "unknown"]);

function isNoCapacityError(error: unknown): boolean {
  if (error instanceof BackendError && error.code === "no_capacity") return true;
  return error instanceof Error && error.name === "BoxError" && (error as { readonly code?: unknown }).code === "no_capacity";
}

export function classifySpareStartFault(error: unknown): ImageSpareFault {
  if (isNoCapacityError(error)) return "host";
  if ((error instanceof TransportError && error.code === "unreachable") || isBackendUnreachable(error)) return "host";
  if (error instanceof GuestStartExitedError && error.exitCode !== null && !EXTERNAL_STOP_EXIT_CODES.has(error.exitCode)) return "build";
  return "unknown";
}

export function imageSpareWaitMs(fault: ImageSpareFault, inARow: number): number {
  if (fault === "build") return SPARE_BACKOFF_LONG_CAP_MS;
  const cap = fault === "unknown" ? SPARE_BACKOFF_LONG_CAP_MS : SPARE_BACKOFF_SHORT_CAP_MS;
  return SPARE_BACKOFF_LADDER_MS[Math.max(0, inARow - 1)] ?? cap;
}

export function nextImageSpareBackoff(previous: ImageSpareBackoff | null, input: ImageSpareFailureInput): ImageSpareBackoff {
  const inStreak = previous !== null && previous.ref === input.ref && input.now - previous.until <= SPARE_BACKOFF_STREAK_MS;
  const inARow = inStreak ? previous.inARow + 1 : 1;
  const waitMs = imageSpareWaitMs(input.fault, inARow);
  return {
    ref: input.ref,
    at: input.now,
    until: input.now + waitMs,
    inARow,
    boxName: input.boxName,
    error: input.error,
    stage: input.stage,
    fault: input.fault,
  };
}

export function parseImageSpareBackoff(value: unknown): ImageSpareBackoff | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.ref !== "string" ||
    record.ref.length === 0 ||
    typeof record.at !== "number" ||
    !Number.isFinite(record.at) ||
    typeof record.until !== "number" ||
    !Number.isFinite(record.until) ||
    typeof record.inARow !== "number" ||
    !Number.isInteger(record.inARow) ||
    record.inARow < 1 ||
    (record.boxName !== null && typeof record.boxName !== "string") ||
    typeof record.error !== "string" ||
    typeof record.stage !== "string" ||
    !VALID_STAGES.has(record.stage) ||
    typeof record.fault !== "string" ||
    !VALID_FAULTS.has(record.fault)
  ) {
    return null;
  }
  return {
    ref: record.ref,
    at: record.at,
    until: record.until,
    inARow: record.inARow,
    boxName: typeof record.boxName === "string" && record.boxName.trim().length > 0 ? record.boxName : null,
    error: record.error,
    stage: record.stage as ImageSpareStage,
    fault: record.fault as ImageSpareFault,
  };
}

export function isImageSpareBlocked(record: ImageSpareBackoff | null, ref: string, now: number): boolean {
  return record !== null && record.ref === ref && now < record.until;
}

function utcMinute(at: number): string {
  return new Date(at).toISOString().slice(0, 16).replace("T", " ");
}

function endSentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "No error text was recorded.";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function stageLine(record: ImageSpareBackoff): string {
  const when = `${utcMinute(record.at)} UTC`;
  const reason = endSentence(record.error);
  const subject = record.boxName ? `Spare ${record.boxName} from build ${record.ref}` : `A spare from build ${record.ref}`;
  if (record.stage === "start") return `${subject} did not start at ${when}: ${reason}`;
  if (record.stage === "join") return `${subject} started, then did not join BB at ${when}: ${reason}`;
  return `${subject} was ready, then stopped or went at ${when}: ${reason}`;
}

export function imageSpareDoctorCheck(
  slot: { readonly name: string; readonly backend: string; readonly kind: string },
  record: ImageSpareBackoff,
): DoctorCheck {
  const until = `${utcMinute(record.until)} UTC`;
  const lead = stageLine(record);
  const meanwhile =
    record.stage === "start"
      ? "A box asked for meanwhile still uses that build."
      : "New boxes still start from the build meanwhile.";
  if (record.fault === "build") {
    return {
      id: `spares.image.${slot.name}.${slot.backend}.${slot.kind}`,
      name: `Spare of ${slot.name} for ${slot.kind} on ${slot.backend}`,
      status: "warn",
      detail: `${lead} The build appears at fault, so ${PRODUCT} keeps no spare of that build until ${until}. ${meanwhile}`,
      fix: "Fix the image's script and rebuild it; a new build is tried at once.",
    };
  }
  const streak = record.inARow === 1 ? "1 failure in a row" : `${record.inARow} failures in a row`;
  return {
    id: `spares.image.${slot.name}.${slot.backend}.${slot.kind}`,
    name: `Spare of ${slot.name} for ${slot.kind} on ${slot.backend}`,
    status: "warn",
    detail: `${lead} ${PRODUCT} waits until ${until} before trying another spare of that build (${streak}). ${meanwhile}`,
    fix: `A new spare is tried after ${until}, or at once for a new build.`,
  };
}
