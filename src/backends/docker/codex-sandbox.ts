import { randomBytes } from "node:crypto";
import { AudienceError, type ScheduleTimer, type SpareSettingsCheck } from "../types.ts";
import { LABELS, type ContainerInfo, type DockerCli } from "./cli.ts";
import { BOX_USER } from "./transport.ts";

export interface CodexSandboxProfiles {
  readonly seccomp: string;
  readonly apparmor: string;
}

export interface PassedRequiredSandboxProbe {
  readonly image: string;
  readonly isolated: string;
}

export interface CodexSandboxRequiredOptions {
  readonly installId: string;
  readonly deadlineMs: number;
  readonly dockerCallMs?: number;
  readonly laterChecksReserveMs?: number;
  readonly optionalLaterChecksReserveMs?: number;
  readonly now?: () => number;
  readonly schedule?: ScheduleTimer;
}

export interface CodexSandboxRequiredResult {
  readonly passed: readonly PassedRequiredSandboxProbe[];
  readonly failures: readonly string[];
  readonly details: readonly string[];
  readonly timedOut: boolean;
  readonly policyFailed: boolean;
  readonly maxProbeMs: number;
}

export interface CodexSandboxOptionalOptions {
  readonly installId: string;
  readonly deadlineMs: number;
  readonly maxProbeMs: number;
  readonly dockerCallMs?: number;
  readonly now?: () => number;
  readonly schedule?: ScheduleTimer;
}

export interface SeccompBomProblem {
  readonly detail: string;
  readonly fix: string;
}

export const CODEX_SANDBOX_CHECK = ["docker.codex-sandbox", "Nested Bubblewrap"] as const;

export const CODEX_SANDBOX_FIX = "See setup/docker/README.md: check the seccomp file where the Docker CLI runs and the enforcing AppArmor profile and user namespace policy on the Docker host.";

export const CODEX_SANDBOX_TIMEOUT_FIX = "Check whether the Docker connection is slow or Bubblewrap hangs in the image, as well as the seccomp file where the Docker CLI runs and the enforcing AppArmor profile and user namespace policy on the Docker host (see setup/docker/README.md).";

export const CODEX_SANDBOX_MIXED_FIX = "For the check that failed, check the seccomp file where the Docker CLI runs and the enforcing AppArmor profile and user namespace policy on the Docker host (see setup/docker/README.md). For the check that did not finish in time, check whether the Docker connection is slow or Bubblewrap hangs in the image.";

export function codexSandboxFix(required: Pick<CodexSandboxRequiredResult, "timedOut" | "policyFailed">): string {
  if (required.policyFailed && required.timedOut) return CODEX_SANDBOX_MIXED_FIX;
  return required.timedOut ? CODEX_SANDBOX_TIMEOUT_FIX : CODEX_SANDBOX_FIX;
}

const UTF8_BOM = "\uFEFF";
const REQUIRED_PROBE_TIMEOUT_MS = 30_000;
export const REQUIRED_DOCTOR_RESERVE_MS = 5_000;
const REQUIRED_CLEANUP_RESERVE_MS = 2_500;
const MIN_REQUIRED_PROBE_MS = 250;
const REQUIRED_ATTEMPT_HEADROOM = 4.5;
const MEASURED_REQUIRED_PROBE_HEADROOM = 1.25;
const OPTIONAL_PROBE_TIMEOUT_MS = 10_000;
const OPTIONAL_PROBES_BUDGET_MS = 10_000;
const OPTIONAL_PROBE_FLOOR_MS = 3_000;
const MIN_OPTIONAL_PROBE_MS = 250;
const CLEANUP_RESERVE_MS = 1_500;
const CLEANUP_DOCKER_CALLS = 1;
const CLEANUP_MARGIN_MS = 500;
const DEADLINE_CLEANUP_WAIT_MS = 750;
const OPTIONAL_CLEANUP_MARGIN_MS = 1_000;
const OPTIONAL_TRIAL_HEADROOM = 1.1;
const REQUIRED_DOCTOR_TIMEOUT_DETAIL = "The Bubblewrap check did not finish within doctor's time limit.";
const REQUIRED_DOCTOR_SKIPPED_DETAIL = "The Bubblewrap check did not run before doctor's time limit.";

export function codexSandboxArgs(profiles: CodexSandboxProfiles | null): readonly string[] {
  return profiles ? ["--security-opt", `seccomp=${profiles.seccomp}`, "--security-opt", `apparmor=${profiles.apparmor}`] : [];
}

export async function seccompFileBomProblem(cli: DockerCli, path: string, signal?: AbortSignal): Promise<SeccompBomProblem | null> {
  let content: string | null;
  try {
    content = await cli.readClientFile(path, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
  if (!content.startsWith(UTF8_BOM)) return null;
  return {
    detail: `The seccomp file ${path} starts with a UTF-8 byte order mark (BOM), which Docker rejects.`,
    fix: "Save the seccomp JSON file as plain UTF-8 without a byte order mark, then run bb box doctor again.",
  };
}

export async function throwIfSeccompBom(cli: DockerCli, profiles: CodexSandboxProfiles | null, signal?: AbortSignal): Promise<void> {
  if (!profiles) return;
  const bom = await seccompFileBomProblem(cli, profiles.seccomp, signal);
  if (bom) {
    throw new AudienceError(`${bom.detail} Save the seccomp JSON file as plain UTF-8 without a byte order mark.`, bom.detail);
  }
}

function compactPolicy(json: string): string | null {
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    let quoted = false;
    return json.replace(/"|\\.|[ \t\r\n]+/g, (token) => {
      if (token === '"') quoted = !quoted;
      return !quoted && /^[ \t\r\n]/.test(token) ? "" : token;
    });
  } catch {
    return null;
  }
}

export async function requireMatchingCodexSandbox(
  cli: DockerCli, container: ContainerInfo, requested: CodexSandboxProfiles | null, signal: AbortSignal,
): Promise<void> {
  const problem = await sandboxProfileProblem(cli, container, requested, signal);
  if (problem) {
    throw new AudienceError(problem + " Check the sandbox profile settings, then create a new box.", problem);
  }
}

type RequestedSeccomp =
  | { readonly ok: true; readonly policy: string }
  | { readonly ok: false; readonly agentProblem: string; readonly releaseReason: string };

async function readRequestedSeccomp(cli: DockerCli, path: string, signal?: AbortSignal): Promise<RequestedSeccomp> {
  let raw: string | null;
  try {
    raw = await cli.readClientFile(path, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    raw = null;
  }
  if (raw === null) {
    return {
      ok: false,
      agentProblem: "The existing container's seccomp policy cannot be checked against the configured file. The file is unreadable or is not a JSON profile where the Docker CLI runs.",
      releaseReason: `the configured seccomp file ${path} is unreadable where the Docker CLI runs`,
    };
  }
  if (raw.startsWith(UTF8_BOM)) {
    return {
      ok: false,
      agentProblem: "The configured seccomp file starts with a UTF-8 byte order mark (BOM), which Docker rejects.",
      releaseReason: `the configured seccomp file ${path} starts with a UTF-8 byte order mark (BOM), which Docker rejects`,
    };
  }
  const policy = compactPolicy(raw);
  if (policy === null) {
    return {
      ok: false,
      agentProblem: "The existing container's seccomp policy cannot be checked against the configured file. The file is unreadable or is not a JSON profile where the Docker CLI runs.",
      releaseReason: `the configured seccomp file ${path} is not a JSON profile where the Docker CLI runs`,
    };
  }
  return { ok: true, policy };
}

type SandboxProfileComparison =
  | { readonly matches: true }
  | { readonly matches: false; readonly agentProblem: string; readonly releaseReason?: string };

async function compareSandboxProfiles(
  cli: DockerCli,
  container: ContainerInfo,
  requested: CodexSandboxProfiles | null,
  signal?: AbortSignal,
): Promise<SandboxProfileComparison> {
  const labelled = container.labels[LABELS.sandboxAppArmor] || null;
  if (labelled !== (requested?.apparmor ?? null)) {
    return {
      matches: false,
      agentProblem: "The existing container was made without the configured sandbox profiles. The profiles are set when a container is created.",
    };
  }
  if (!requested) return { matches: true };
  const options = container.securityOptions;
  const seccomp = options?.find((option) => option.startsWith("seccomp="))?.slice("seccomp=".length);
  const applied = seccomp ? compactPolicy(seccomp) : null;
  if (container.privileged !== false || options?.length !== 2 || !options.includes(`apparmor=${requested.apparmor}`) || !applied) {
    return {
      matches: false,
      agentProblem: "The existing container's sandbox profiles cannot be verified from Docker. The profiles are set when a container is created.",
    };
  }

  const desired = await readRequestedSeccomp(cli, requested.seccomp, signal);
  if (!desired.ok) {
    return {
      matches: false,
      agentProblem: desired.agentProblem,
      releaseReason: desired.releaseReason,
    };
  }
  if (applied !== desired.policy) {
    return {
      matches: false,
      agentProblem: "The existing container uses a different seccomp policy. The profiles are set when a container is created.",
    };
  }
  return { matches: true };
}

export async function sandboxProfileProblem(
  cli: DockerCli, container: ContainerInfo, requested: CodexSandboxProfiles | null, signal?: AbortSignal,
): Promise<string | null> {
  const comparison = await compareSandboxProfiles(cli, container, requested, signal);
  return comparison.matches ? null : comparison.agentProblem;
}

export async function spareSandboxSettingsCheck(
  cli: DockerCli, container: ContainerInfo, requested: CodexSandboxProfiles | null, signal?: AbortSignal,
): Promise<SpareSettingsCheck> {
  const comparison = await compareSandboxProfiles(cli, container, requested, signal);
  if (comparison.matches) return { is: "matches" };
  return comparison.releaseReason ? { is: "mismatch", reason: comparison.releaseReason } : { is: "mismatch" };
}

const FRESH_PROC = "Ran with fresh procfs.";
const EXISTING_PROC = "Ran with the container's existing procfs, which can show the outer container's processes.";
const CLAUDE_PREFIX = "Claude Code: ";
const PROC_MOUNT_FAILURES = ["/proc", "/newroot/proc"].flatMap((mount) =>
  ["Operation not permitted", "Permission denied", "Invalid argument"].map((reason) => `"Can't mount proc on ${mount}: ${reason}"`),
).join("|");

const PROBE = `set -eu
fail() {
  printf 'Bubblewrap failure: %s\\n' "$1"
  printf '%s\\n' "$*" >&2
  exit 1
}
bwrap=$(command -v bwrap) || fail "Bubblewrap (bwrap) is missing." "Rebuild the box image or install its bubblewrap package."
[ ! -u "$bwrap" ] || fail "Bubblewrap is setuid." "Use the non-setuid bubblewrap package."
profile=$(cat "/proc/$$/attr/apparmor/current" 2>/dev/null || cat "/proc/$$/attr/current" 2>/dev/null) ||
  fail "Cannot read the AppArmor profile from /proc." "Check AppArmor support and access to the box user's own process profile."
[ "$profile" = "$1 (enforce)" ] || fail "AppArmor profile $1 is not enforcing in the container." "Load it in enforce mode on the Docker host."
grep -Eq '^Seccomp:[[:space:]]+2$' "/proc/$$/status" || fail "Seccomp filter mode is not active in the container."
probe_bwrap() {
  ipc=$1
  net=$2
  shift 2
  LC_ALL=C "$bwrap" --new-session --die-with-parent --unshare-user \${ipc:+"$ipc"} --unshare-pid \${net:+"$net"} \\
    --ro-bind / / --dev /dev "$@" -- /bin/true
}
proc_denied() {
  case "\${1#bwrap: }" in
    ${PROC_MOUNT_FAILURES}) return 0 ;;
    *) return 1 ;;
  esac
}
probe_mounts() {
  if first=$(probe_bwrap "$@" --proc /proc 2>&1); then
    printf '%s\\n' "${FRESH_PROC}"
  elif ! proc_denied "$first"; then
    printf '%s\\n' "$first" >&2
    fail "Bubblewrap could not create the required namespaces and mounts." "Check the host audit log and both profiles."
  else
    if ! again=$(probe_bwrap "$@" 2>&1); then
      printf '%s\\n' "$first" "$again" >&2
      fail "Bubblewrap also failed without a fresh procfs mount." "Check the host audit log and both profiles."
    fi
    printf '%s\\n' "${EXISTING_PROC}"
  fi
}
if [ "$2" = claude ]; then
  if ! command -v socat >/dev/null; then
    echo "Claude Code: socat is missing."
  elif ! LC_ALL=C "$bwrap" --unshare-user --unshare-net --dev-bind / / -- socat -V >/dev/null 2>&1; then
    echo "Claude Code: the Bubblewrap dependency trial failed."
  elif bash_probe=$(probe_bwrap "" --unshare-net --proc /proc 2>&1); then
    echo "Claude Code: the dependency and Bash mount trials passed."
  elif proc_denied "$bash_probe"; then
    echo "Claude Code: the Bash probe could not mount fresh procfs."
  else
    echo "Claude Code: the Bash namespace or mount probe failed."
  fi
elif [ "$2" = shared ]; then
  probe_mounts --unshare-ipc ""
else
  probe_mounts --unshare-ipc --unshare-net
fi
`;

type ProbeMode = "box" | "claude" | "shared";

const ACTIVE_DOCTOR_PROBES = new Set<string>();

export function isActiveDoctorProbe(name: string): boolean {
  return ACTIVE_DOCTOR_PROBES.has(name);
}

export async function trackActiveDoctorProbe<T>(name: string, run: () => Promise<T>): Promise<T> {
  ACTIVE_DOCTOR_PROBES.add(name);
  try {
    return await run();
  } finally {
    ACTIVE_DOCTOR_PROBES.delete(name);
  }
}

async function removeProbeContainer(cli: DockerCli, name: string): Promise<void> {
  await cli.run(["container", "rm", "--force", name], { timeoutMs: 30_000 }).catch(() => undefined);
}

export function isTimeoutAbort(signal?: AbortSignal): boolean {
  return !!signal?.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError";
}

class ProbeTimeoutError extends AudienceError {
  constructor(human: string, agent: string) {
    super(human, agent);
  }
}

type ProbeCleanup = {
  readonly name: string;
  readonly installId: string;
  readonly deadlineMs: number;
  readonly waitUntilMs?: number;
  readonly now: () => number;
  readonly schedule: ScheduleTimer;
};

export function unrefSchedule(fn: () => void, delayMs: number): () => void {
  const timer = setTimeout(fn, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

function cleanupWaitMs(waitUntilMs: number | undefined, deadlineMs: number, now: number, signal?: AbortSignal): number {
  const graceLimitMs = deadlineMs + DEADLINE_CLEANUP_WAIT_MS;
  if (isTimeoutAbort(signal)) return Math.max(0, Math.min(DEADLINE_CLEANUP_WAIT_MS, graceLimitMs - now));
  const targetMs = waitUntilMs === undefined
    ? graceLimitMs
    : Math.min(graceLimitMs, Math.max(waitUntilMs, now + DEADLINE_CLEANUP_WAIT_MS));
  return Math.max(0, targetMs - now);
}

async function waitForProbeCleanup(
  removing: Promise<void>,
  cleanup: ProbeCleanup,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted && !isTimeoutAbort(signal)) {
    await removing;
    return;
  }
  const initialWaitMs = cleanupWaitMs(cleanup.waitUntilMs, cleanup.deadlineMs, cleanup.now(), signal);
  if (initialWaitMs <= 0) {
    void removing;
    return;
  }
  let cancelTimer: (() => void) | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      removing,
      new Promise<void>((resolve) => {
        const waitEndsAt = cleanup.now() + initialWaitMs;
        cancelTimer = cleanup.schedule(resolve, initialWaitMs);
        if (signal && !signal.aborted) {
          onAbort = () => {
            if (!isTimeoutAbort(signal)) return;
            const shortWaitMs = cleanupWaitMs(cleanup.waitUntilMs, cleanup.deadlineMs, cleanup.now(), signal);
            if (cleanup.now() + shortWaitMs >= waitEndsAt) return;
            cancelTimer?.();
            if (shortWaitMs <= 0) {
              resolve();
              return;
            }
            cancelTimer = cleanup.schedule(resolve, shortWaitMs);
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    cancelTimer?.();
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function probe(
  cli: DockerCli,
  args: readonly string[],
  profile: string,
  mode: ProbeMode,
  timeoutMs: number,
  signal?: AbortSignal,
  cleanup?: ProbeCleanup,
): Promise<string> {
  const runCommand = async () => {
    let result;
    try {
      result = await cli.run([...args, "-c", PROBE, "bbbox-codex-sandbox", profile, mode], { timeoutMs, signal });
    } catch (error) {
      if (cleanup) {
        await waitForProbeCleanup(removeProbeContainer(cli, cleanup.name), cleanup, signal);
      }
      throw error;
    }
    if (result.timedOut && cleanup) {
      await waitForProbeCleanup(removeProbeContainer(cli, cleanup.name), cleanup, signal);
    }
    return result;
  };
  const result = cleanup ? await trackActiveDoctorProbe(cleanup.name, runCommand) : await runCommand();
  if (result.exitCode !== 0 || result.timedOut) {
    const reason = result.stdoutTruncated ? undefined : /^Bubblewrap failure: ([^\r\n]+)$/.exec(result.stdout.trim())?.[1];
    const agent = result.timedOut ? "The Bubblewrap check did not finish in time."
      : reason ?? "The required Bubblewrap check failed without reporting a reason.";
    const human = cli.error("The Bubblewrap check", result).message;
    throw result.timedOut ? new ProbeTimeoutError(human, agent) : new AudienceError(human, agent);
  }
  const [detail] = result.stdout.trim().split("\n", 1);
  if (!result.stdoutTruncated && (mode === "claude" ? detail?.startsWith(CLAUDE_PREFIX) : detail === FRESH_PROC || detail === EXISTING_PROC)) {
    return result.stdout.trim().replaceAll("\n", " ");
  }
  throw new Error("The Bubblewrap check ended without confirming that the sandbox started.");
}

function sliceOptionalTimeout(deadline: number, remainingProbes: number, minTrialMs: number, floorMs: number, now: number): number {
  const remainingMs = deadline - now;
  if (remainingMs < minTrialMs) return 0;
  const share = Math.floor(remainingMs / Math.max(1, remainingProbes));
  return Math.min(OPTIONAL_PROBE_TIMEOUT_MS, remainingMs, Math.max(minTrialMs, floorMs, share));
}

async function runImageProbe(
  cli: DockerCli,
  image: string,
  profiles: CodexSandboxProfiles,
  installId: string,
  mode: ProbeMode,
  timeoutMs: number,
  deadlineMs: number,
  cleanupWaitUntilMs: number,
  now: () => number,
  schedule: ScheduleTimer,
  signal?: AbortSignal,
): Promise<string> {
  const name = `bbbox-sandbox-probe-${randomBytes(6).toString("hex")}`;
  const args = [
    "container", "run", "--rm", "--pull", "never", "--network", "none",
    "--name", name,
    "--label", `${LABELS.backend}=docker`,
    "--label", `${LABELS.install}=${installId}`,
    "--label", `${LABELS.sandboxProbe}=${installId}`,
    "--user", BOX_USER, "--entrypoint", "/bin/sh",
    ...codexSandboxArgs(profiles), image,
  ];
  return probe(cli, args, profiles.apparmor, mode, timeoutMs, signal, {
    name,
    installId,
    deadlineMs,
    waitUntilMs: cleanupWaitUntilMs,
    now,
    schedule,
  });
}

function sliceRequiredTimeout(deadline: number, remainingImages: number, now: number): number {
  const remainingMs = deadline - now;
  const share = Math.floor(remainingMs / Math.max(1, remainingImages));
  if (share < MIN_REQUIRED_PROBE_MS) return 0;
  return Math.min(REQUIRED_PROBE_TIMEOUT_MS, share);
}

export function sandboxRequiredCleanupReserveMs(dockerCallMs: number): number {
  const callMs = Math.max(0, dockerCallMs);
  return Math.max(CLEANUP_RESERVE_MS, callMs * CLEANUP_DOCKER_CALLS + CLEANUP_MARGIN_MS);
}

export function sandboxRequiredReserveCapMs(imageCount: number, remainingMs: number, dockerCallMs: number): number {
  const callMs = Math.max(0, dockerCallMs);
  const cleanupReserveMs = sandboxRequiredCleanupReserveMs(callMs);
  const minAttemptMs = imageCount * Math.max(MIN_REQUIRED_PROBE_MS, Math.ceil(callMs * REQUIRED_ATTEMPT_HEADROOM));
  return Math.max(cleanupReserveMs, Math.max(0, remainingMs) - minAttemptMs);
}

export async function probeCodexSandboxRequired(
  cli: DockerCli,
  images: readonly string[],
  profiles: CodexSandboxProfiles,
  options: CodexSandboxRequiredOptions,
  signal?: AbortSignal,
): Promise<CodexSandboxRequiredResult> {
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? unrefSchedule;
  const dockerCallMs = Math.max(0, options.dockerCallMs ?? 0);
  const cleanupReserveMs = sandboxRequiredCleanupReserveMs(dockerCallMs);
  const laterChecksReserveMs = Math.max(0, options.laterChecksReserveMs ?? 0);
  const optionalLaterChecksReserveMs = Math.min(laterChecksReserveMs, Math.max(0, options.optionalLaterChecksReserveMs ?? 0));
  const coreLaterChecksReserveMs = laterChecksReserveMs - optionalLaterChecksReserveMs;
  const desiredReserveMs = Math.max(REQUIRED_DOCTOR_RESERVE_MS, cleanupReserveMs + laterChecksReserveMs);
  const coreDesiredReserveMs = Math.max(REQUIRED_DOCTOR_RESERVE_MS, cleanupReserveMs + coreLaterChecksReserveMs);
  const remainingAtStartMs = Math.max(0, options.deadlineMs - now());
  const maxReserveForAttemptMs = sandboxRequiredReserveCapMs(images.length, remainingAtStartMs, dockerCallMs);
  const requiredReserveMs = Math.min(desiredReserveMs, maxReserveForAttemptMs);
  const coreReserveMs = Math.min(coreDesiredReserveMs, maxReserveForAttemptMs);
  const requiredCleanupReserveMs = Math.min(
    Math.max(REQUIRED_CLEANUP_RESERVE_MS, laterChecksReserveMs),
    Math.max(0, requiredReserveMs - cleanupReserveMs),
  );
  const failures: string[] = [];
  const passed: PassedRequiredSandboxProbe[] = [];
  const details: string[] = [];
  const requiredDeadline = options.deadlineMs - requiredReserveMs;
  const borrowableDeadline = options.deadlineMs - coreReserveMs;
  const cleanupWaitUntilMs = options.deadlineMs - requiredCleanupReserveMs;
  let remainingImages = images.length;
  let maxProbeMs = 0;
  let timedOut = false;
  let policyFailed = false;
  let budgetExhausted = isTimeoutAbort(signal);
  let firstImage = true;
  for (const image of images) {
    let sliceMs = 0;
    if (!budgetExhausted) {
      const strictSliceMs = sliceRequiredTimeout(requiredDeadline, remainingImages, now());
      const borrowableSliceMs = optionalLaterChecksReserveMs > 0
        ? sliceRequiredTimeout(borrowableDeadline, remainingImages, now())
        : strictSliceMs;
      if (firstImage && remainingImages > 1) {
        sliceMs = Math.max(strictSliceMs, borrowableSliceMs);
      } else if (maxProbeMs > 0) {
        const measuredTargetMs = Math.min(REQUIRED_PROBE_TIMEOUT_MS, Math.ceil(maxProbeMs * MEASURED_REQUIRED_PROBE_HEADROOM));
        sliceMs = Math.max(strictSliceMs, Math.min(borrowableSliceMs, measuredTargetMs));
      } else {
        sliceMs = strictSliceMs;
      }
    }
    firstImage = false;
    remainingImages--;
    if (sliceMs === 0) {
      timedOut = true;
      const entry = `${image}: ${REQUIRED_DOCTOR_SKIPPED_DETAIL}`;
      failures.push(entry);
      details.push(entry);
      continue;
    }
    const started = now();
    try {
      const isolated = await runImageProbe(
        cli, image, profiles, options.installId, "box", sliceMs, options.deadlineMs, cleanupWaitUntilMs, now, schedule, signal,
      );
      maxProbeMs = Math.max(maxProbeMs, Math.max(0, now() - started));
      passed.push({ image, isolated });
      details.push(`${image}: Network-isolated Bubblewrap: ${isolated}`);
    } catch (error) {
      if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
      if (isTimeoutAbort(signal) || error instanceof ProbeTimeoutError) {
        timedOut = true;
        if (isTimeoutAbort(signal)) budgetExhausted = true;
        const entry = `${image}: ${REQUIRED_DOCTOR_TIMEOUT_DETAIL}`;
        failures.push(entry);
        details.push(entry);
      } else {
        policyFailed = true;
        const entry = `${image}: ${error instanceof Error ? error.message : String(error)}`;
        failures.push(entry);
        details.push(entry);
      }
    }
  }
  return { passed, failures, details, timedOut, policyFailed, maxProbeMs };
}

export async function probeCodexSandboxOptional(
  cli: DockerCli,
  passed: readonly PassedRequiredSandboxProbe[],
  profiles: CodexSandboxProfiles,
  options: CodexSandboxOptionalOptions,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? unrefSchedule;
  const callLatencyMs = Math.max(options.maxProbeMs, Math.max(0, options.dockerCallMs ?? 0));
  const cleanupReserveMs = Math.max(CLEANUP_RESERVE_MS, callLatencyMs * CLEANUP_DOCKER_CALLS + CLEANUP_MARGIN_MS);
  const minTrialMs = Math.max(MIN_OPTIONAL_PROBE_MS, Math.ceil(options.maxProbeMs * OPTIONAL_TRIAL_HEADROOM));
  const optionalDeadline = Math.min(now() + OPTIONAL_PROBES_BUDGET_MS, options.deadlineMs - cleanupReserveMs);
  const cleanupWaitUntilMs = options.deadlineMs - OPTIONAL_CLEANUP_MARGIN_MS;
  let remainingProbes = passed.length * 2;
  let budgetExhausted = isTimeoutAbort(signal);
  const details: string[] = [];
  for (const { image, isolated } of passed) {
    const claudeTimeout = budgetExhausted ? 0 : sliceOptionalTimeout(optionalDeadline, remainingProbes, minTrialMs, OPTIONAL_PROBE_FLOOR_MS, now());
    remainingProbes--;
    let claude: string;
    if (claudeTimeout === 0) {
      claude = `${CLAUDE_PREFIX}skipped after the optional checks reached their time limit.`;
    } else {
      try {
        claude = await runImageProbe(
          cli, image, profiles, options.installId, "claude", claudeTimeout, options.deadlineMs, cleanupWaitUntilMs, now, schedule, signal,
        );
      } catch (error) {
        if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
        if (isTimeoutAbort(signal)) {
          budgetExhausted = true;
          claude = `${CLAUDE_PREFIX}skipped after the optional checks reached their time limit.`;
        } else {
          claude = `${CLAUDE_PREFIX}${error instanceof Error ? error.message : String(error)}`;
        }
      }
    }

    const sharedTimeout = budgetExhausted ? 0 : sliceOptionalTimeout(optionalDeadline, remainingProbes, minTrialMs, OPTIONAL_PROBE_FLOOR_MS, now());
    remainingProbes--;
    let shared: string;
    if (sharedTimeout === 0) {
      shared = "Skipped after the optional checks reached their time limit.";
    } else {
      try {
        shared = await runImageProbe(
          cli, image, profiles, options.installId, "shared", sharedTimeout, options.deadlineMs, cleanupWaitUntilMs, now, schedule, signal,
        );
      } catch (error) {
        if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
        if (isTimeoutAbort(signal)) {
          budgetExhausted = true;
          shared = "Skipped after the optional checks reached their time limit.";
        } else {
          shared = "Unavailable. " + (error instanceof Error ? error.message : String(error));
        }
      }
    }
    details.push(`${image}: Network-isolated Bubblewrap: ${isolated} ${claude} Shared-network Bubblewrap: ${shared}`);
  }
  return details;
}

export async function probeCodexSandboxBox(cli: DockerCli, ref: string, profile: string, signal?: AbortSignal): Promise<void> {
  await probe(cli, ["exec", "--user", BOX_USER, ref, "/bin/sh"], profile, "box", REQUIRED_PROBE_TIMEOUT_MS, signal);
}
