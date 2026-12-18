import { AudienceError } from "../types.ts";
import { LABELS, type ContainerInfo, type DockerCli } from "./cli.ts";
import { BOX_USER } from "./transport.ts";

export interface CodexSandboxProfiles {
  readonly seccomp: string;
  readonly apparmor: string;
}

export const CODEX_SANDBOX_CHECK = ["docker.codex-sandbox", "Nested Bubblewrap"] as const;

export const CODEX_SANDBOX_FIX = "See setup/docker/README.md: check the seccomp file where the Docker CLI runs and the enforcing AppArmor profile and user namespace policy on the Docker host.";

export function codexSandboxArgs(profiles: CodexSandboxProfiles | null): readonly string[] {
  return profiles ? ["--security-opt", `seccomp=${profiles.seccomp}`, "--security-opt", `apparmor=${profiles.apparmor}`] : [];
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

  let desired: string | null;
  try {
    desired = compactPolicy(await cli.readClientFile(requested.seccomp, signal));
  } catch (error) {
    if (signal?.aborted) throw error;
    desired = null;
  }
  if (desired === null) {
    return "The existing container's seccomp policy cannot be checked against the configured file. The file is unreadable or is not a JSON profile where the Docker CLI runs.";
  }
  if (applied !== desired) {
    return "The existing container uses a different seccomp policy. The profiles are set when a container is created.";
  }
  return null;
}

const FRESH_PROC = "Ran with fresh procfs.";
const EXISTING_PROC = "Ran with the container's existing procfs, which can show the outer container's processes.";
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
if [ "$2" = shared ]; then
  probe_mounts --unshare-ipc ""
else
  probe_mounts --unshare-ipc --unshare-net
fi
if [ "$2" = doctor ]; then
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
fi
`;

async function probe(cli: DockerCli, args: readonly string[], profile: string, mode: "doctor" | "box" | "shared", signal?: AbortSignal): Promise<string> {
  const result = await cli.run([...args, "-c", PROBE, "bbbox-codex-sandbox", profile, mode], { timeoutMs: mode === "shared" ? 10_000 : 30_000, signal });
  if (result.exitCode !== 0 || result.timedOut) {
    const reason = result.stdoutTruncated ? undefined : /^Bubblewrap failure: ([^\r\n]+)$/.exec(result.stdout.trim())?.[1];
    const agent = result.timedOut ? "The Bubblewrap check did not finish in time."
      : reason ?? "The required Bubblewrap check failed without reporting a reason.";
    throw new AudienceError(cli.error("The Bubblewrap check", result).message, agent);
  }
  const [detail] = result.stdout.trim().split("\n", 1);
  if (!result.stdoutTruncated && (detail === FRESH_PROC || detail === EXISTING_PROC)) {
    return result.stdout.trim().replaceAll("\n", " ");
  }
  throw new Error("The Bubblewrap check ended without confirming that the sandbox started.");
}

export async function probeCodexSandboxImage(cli: DockerCli, image: string, profiles: CodexSandboxProfiles, signal?: AbortSignal): Promise<string> {
  const args = [
    "container", "run", "--rm", "--pull", "never", "--network", "none", "--user", BOX_USER, "--entrypoint", "/bin/sh",
    ...codexSandboxArgs(profiles), image,
  ];
  const isolated = await probe(cli, args, profiles.apparmor, "doctor", signal);
  let shared: string;
  try {
    shared = await probe(cli, args, profiles.apparmor, "shared", signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    shared = "Unavailable. " + (error instanceof Error ? error.message : String(error));
  }
  return "Network-isolated Bubblewrap: " + isolated + " Shared-network Bubblewrap: " + shared;
}

export async function probeCodexSandboxBox(cli: DockerCli, ref: string, profile: string, signal?: AbortSignal): Promise<void> {
  await probe(cli, ["exec", "--user", BOX_USER, ref, "/bin/sh"], profile, "box", signal);
}
