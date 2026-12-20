import { randomBytes } from "node:crypto";
import { AudienceError, type SpareSettingsCheck } from "../types.ts";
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
}

export interface CodexSandboxRequiredResult {
  readonly passed: readonly PassedRequiredSandboxProbe[];
  readonly failures: readonly string[];
  readonly maxProbeMs: number;
}

export interface CodexSandboxOptionalOptions {
  readonly installId: string;
  readonly deadlineMs: number;
  readonly maxProbeMs: number;
}

export interface SeccompBomProblem {
  readonly detail: string;
  readonly fix: string;
}

export const CODEX_SANDBOX_CHECK = ["docker.codex-sandbox", "Nested Bubblewrap"] as const;

export const CODEX_SANDBOX_FIX = "See setup/docker/README.md: check the seccomp file where the Docker CLI runs and the enforcing AppArmor profile and user namespace policy on the Docker host.";

const UTF8_BOM = "\uFEFF";
const REQUIRED_PROBE_TIMEOUT_MS = 30_000;
const REQUIRED_DOCTOR_BUDGET_MS = 10_000;
const REQUIRED_DOCTOR_RESERVE_MS = 5_000;
const REQUIRED_CLEANUP_RESERVE_MS = 2_500;
const MIN_REQUIRED_PROBE_MS = 250;
const OPTIONAL_PROBE_TIMEOUT_MS = 10_000;
const OPTIONAL_PROBES_BUDGET_MS = 10_000;
const MIN_OPTIONAL_PROBE_MS = 250;
const CLEANUP_RESERVE_MS = 1_500;
const CLEANUP_DOCKER_CALLS = 2;
const CLEANUP_MARGIN_MS = 500;
const OPTIONAL_CLEANUP_MARGIN_MS = 1_000;
const OPTIONAL_TRIAL_HEADROOM = 1.1;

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

export async function sandboxProfileProblem(
  cli: DockerCli, container: ContainerInfo, requested: CodexSandboxProfiles | null, signal?: AbortSignal,
): Promise<string | null> {
  const labelled = container.labels[LABELS.sandboxAppArmor] || null;
  if (labelled !== (requested?.apparmor ?? null)) {
    return "The existing container was made without the configured sandbox profiles. The profiles are set when a container is created.";
  }
  if (!requested) return null;
  const options = container.securityOptions;
  const seccomp = options?.find((option) => option.startsWith("seccomp="))?.slice("seccomp=".length);
  const applied = seccomp ? compactPolicy(seccomp) : null;
  if (container.privileged !== false || options?.length !== 2 || !options.includes(`apparmor=${requested.apparmor}`) || !applied) {
    return "The existing container's sandbox profiles cannot be verified from Docker. The profiles are set when a container is created.";
  }

  const desired = await readRequestedSeccomp(cli, requested.seccomp, signal);
  if (!desired.ok) return desired.agentProblem;
  if (applied !== desired.policy) {
    return "The existing container uses a different seccomp policy. The profiles are set when a container is created.";
  }
  return null;
}

export async function spareSandboxSettingsCheck(
  cli: DockerCli, container: ContainerInfo, requested: CodexSandboxProfiles | null, signal?: AbortSignal,
): Promise<SpareSettingsCheck> {
  const labelled = container.labels[LABELS.sandboxAppArmor] || null;
  if (labelled !== (requested?.apparmor ?? null)) return { is: "mismatch" };
  if (!requested) return { is: "matches" };
  const options = container.securityOptions;
  const seccomp = options?.find((option) => option.startsWith("seccomp="))?.slice("seccomp=".length);
  const applied = seccomp ? compactPolicy(seccomp) : null;
  if (container.privileged !== false || options?.length !== 2 || !options.includes(`apparmor=${requested.apparmor}`) || !applied) {
    return { is: "mismatch" };
  }
  const desired = await readRequestedSeccomp(cli, requested.seccomp, signal);
  if (!desired.ok) return { is: "mismatch", reason: desired.releaseReason };
  return applied === desired.policy ? { is: "matches" } : { is: "mismatch" };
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

async function removeProbeContainer(cli: DockerCli, name: string, installId: string): Promise<void> {
  const found = await cli.inspectForRemoval(name).catch(() => null);
  if (
    !found ||
    found.labels[LABELS.backend] !== "docker" ||
    found.labels[LABELS.install] !== installId ||
    found.labels[LABELS.sandboxProbe] !== installId
  ) return;
  await cli.run(["container", "rm", "--force", found.id], { timeoutMs: 30_000 }).catch(() => undefined);
}

function isTimeoutAbort(signal?: AbortSignal): boolean {
  return !!signal?.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError";
}

type ProbeCleanup = {
  readonly name: string;
  readonly installId: string;
  readonly waitUntilMs?: number;
};

async function waitForProbeCleanup(removing: Promise<void>, waitUntilMs: number | undefined, signal?: AbortSignal): Promise<void> {
  if (isTimeoutAbort(signal)) {
    void removing;
    return;
  }
  if (signal?.aborted || waitUntilMs === undefined) {
    await removing;
    return;
  }
  const remainingMs = waitUntilMs - Date.now();
  if (remainingMs <= 0) {
    void removing;
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      removing,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remainingMs);
        timer.unref();
        if (signal) {
          onAbort = () => {
            if (isTimeoutAbort(signal)) resolve();
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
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
  let result;
  try {
    result = await cli.run([...args, "-c", PROBE, "bbbox-codex-sandbox", profile, mode], { timeoutMs, signal });
  } catch (error) {
    if (cleanup) {
      await waitForProbeCleanup(removeProbeContainer(cli, cleanup.name, cleanup.installId), cleanup.waitUntilMs, signal);
    }
    throw error;
  }
  if (result.timedOut && cleanup) {
    await waitForProbeCleanup(removeProbeContainer(cli, cleanup.name, cleanup.installId), cleanup.waitUntilMs, signal);
  }
  if (result.exitCode !== 0 || result.timedOut) {
    const reason = result.stdoutTruncated ? undefined : /^Bubblewrap failure: ([^\r\n]+)$/.exec(result.stdout.trim())?.[1];
    const agent = result.timedOut ? "The Bubblewrap check did not finish in time."
      : reason ?? "The required Bubblewrap check failed without reporting a reason.";
    throw new AudienceError(cli.error("The Bubblewrap check", result).message, agent);
  }
  const [detail] = result.stdout.trim().split("\n", 1);
  if (!result.stdoutTruncated && (mode === "claude" ? detail?.startsWith(CLAUDE_PREFIX) : detail === FRESH_PROC || detail === EXISTING_PROC)) {
    return result.stdout.trim().replaceAll("\n", " ");
  }
  throw new Error("The Bubblewrap check ended without confirming that the sandbox started.");
}

function sliceOptionalTimeout(deadline: number, remainingProbes: number, minTrialMs: number, now: number): number {
  const remainingMs = deadline - now;
  if (remainingMs < minTrialMs) return 0;
  const share = Math.floor(remainingMs / Math.max(1, remainingProbes));
  return Math.min(OPTIONAL_PROBE_TIMEOUT_MS, remainingMs, Math.max(minTrialMs, share));
}

async function runImageProbe(
  cli: DockerCli,
  image: string,
  profiles: CodexSandboxProfiles,
  installId: string,
  mode: ProbeMode,
  timeoutMs: number,
  cleanupWaitUntilMs: number,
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
  return probe(cli, args, profiles.apparmor, mode, timeoutMs, signal, { name, installId, waitUntilMs: cleanupWaitUntilMs });
}

function sliceRequiredTimeout(deadline: number, remainingImages: number, now: number): number {
  const remainingMs = deadline - now;
  if (remainingMs < MIN_REQUIRED_PROBE_MS) return 0;
  return Math.min(REQUIRED_PROBE_TIMEOUT_MS, Math.floor(remainingMs / Math.max(1, remainingImages)));
}

export async function probeCodexSandboxRequired(
  cli: DockerCli,
  images: readonly string[],
  profiles: CodexSandboxProfiles,
  options: CodexSandboxRequiredOptions,
  signal?: AbortSignal,
): Promise<CodexSandboxRequiredResult> {
  const failures: string[] = [];
  const passed: PassedRequiredSandboxProbe[] = [];
  const requiredDeadline = Math.min(Date.now() + REQUIRED_DOCTOR_BUDGET_MS, options.deadlineMs - REQUIRED_DOCTOR_RESERVE_MS);
  const cleanupWaitUntilMs = options.deadlineMs - REQUIRED_CLEANUP_RESERVE_MS;
  let remainingImages = images.length;
  let maxProbeMs = 0;
  let budgetExhausted = isTimeoutAbort(signal);
  for (const image of images) {
    const sliceMs = budgetExhausted ? 0 : sliceRequiredTimeout(requiredDeadline, remainingImages, Date.now());
    remainingImages--;
    if (sliceMs === 0) {
      failures.push(`${image}: The Bubblewrap check did not finish in time.`);
      continue;
    }
    const started = Date.now();
    try {
      const isolated = await runImageProbe(cli, image, profiles, options.installId, "box", sliceMs, cleanupWaitUntilMs, signal);
      maxProbeMs = Math.max(maxProbeMs, Date.now() - started);
      passed.push({ image, isolated });
    } catch (error) {
      if (signal?.aborted && !isTimeoutAbort(signal)) throw error;
      if (isTimeoutAbort(signal)) {
        budgetExhausted = true;
        failures.push(`${image}: The Bubblewrap check did not finish in time.`);
      } else {
        failures.push(`${image}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return { passed, failures, maxProbeMs };
}

export async function probeCodexSandboxOptional(
  cli: DockerCli,
  passed: readonly PassedRequiredSandboxProbe[],
  profiles: CodexSandboxProfiles,
  options: CodexSandboxOptionalOptions,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const cleanupReserveMs = Math.max(CLEANUP_RESERVE_MS, options.maxProbeMs * CLEANUP_DOCKER_CALLS + CLEANUP_MARGIN_MS);
  const minTrialMs = Math.max(MIN_OPTIONAL_PROBE_MS, Math.ceil(options.maxProbeMs * OPTIONAL_TRIAL_HEADROOM));
  const optionalDeadline = Math.min(Date.now() + OPTIONAL_PROBES_BUDGET_MS, options.deadlineMs - cleanupReserveMs);
  const cleanupWaitUntilMs = options.deadlineMs - OPTIONAL_CLEANUP_MARGIN_MS;
  let remainingProbes = passed.length * 2;
  let budgetExhausted = isTimeoutAbort(signal);
  const details: string[] = [];
  for (const { image, isolated } of passed) {
    const claudeTimeout = budgetExhausted ? 0 : sliceOptionalTimeout(optionalDeadline, remainingProbes, minTrialMs, Date.now());
    remainingProbes--;
    let claude: string;
    if (claudeTimeout === 0) {
      claude = `${CLAUDE_PREFIX}skipped after the optional checks reached their time limit.`;
    } else {
      try {
        claude = await runImageProbe(cli, image, profiles, options.installId, "claude", claudeTimeout, cleanupWaitUntilMs, signal);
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

    const sharedTimeout = budgetExhausted ? 0 : sliceOptionalTimeout(optionalDeadline, remainingProbes, minTrialMs, Date.now());
    remainingProbes--;
    let shared: string;
    if (sharedTimeout === 0) {
      shared = "Skipped after the optional checks reached their time limit.";
    } else {
      try {
        shared = await runImageProbe(cli, image, profiles, options.installId, "shared", sharedTimeout, cleanupWaitUntilMs, signal);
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
