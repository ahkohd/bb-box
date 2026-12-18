import { LABELS, type ContainerInfo, type DockerCli } from "./cli.ts";
import { BOX_USER } from "./transport.ts";

export interface CodexSandboxProfiles {
  readonly seccomp: string;
  readonly apparmor: string;
}

export const CODEX_SANDBOX_CHECK = ["docker.codex-sandbox", "Codex and Claude Code Bubblewrap"] as const;

export const CODEX_SANDBOX_FIX = "See setup/docker/README.md: check the seccomp file where the Docker CLI runs and the enforcing AppArmor profile and user namespace policy on the Docker host.";

export function codexSandboxArgs(profiles: CodexSandboxProfiles | null): readonly string[] {
  return profiles ? ["--security-opt", `seccomp=${profiles.seccomp}`, "--security-opt", `apparmor=${profiles.apparmor}`] : [];
}

function compactPolicy(json: string): string | null {
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    let quoted = false;
    let offset = 0;
    let compact = "";
    for (const { 0: token, index } of json.matchAll(/"|\\.|[ \t\r\n]+/g)) {
      if (token === '"') quoted = !quoted;
      else if (!quoted && !token.startsWith("\\")) {
        compact += json.slice(offset, index);
        offset = index + token.length;
      }
    }
    return compact + json.slice(offset);
  } catch {
    return null;
  }
}

export async function requireMatchingCodexSandbox(
  cli: DockerCli, container: ContainerInfo, requested: CodexSandboxProfiles | null, signal: AbortSignal,
): Promise<void> {
  const labelled = container.labels[LABELS.sandboxAppArmor] || null;
  if (labelled !== (requested?.apparmor ?? null)) {
    throw new Error("The existing container was made without the configured Codex sandbox profiles. The profiles are set when a container is created.");
  }
  if (!requested) return;
  const options = container.securityOptions;
  const seccomp = options?.find((option) => option.startsWith("seccomp="))?.slice("seccomp=".length);
  const applied = seccomp ? compactPolicy(seccomp) : null;
  if (container.privileged !== false || options?.length !== 2 || !options.includes(`apparmor=${requested.apparmor}`) || !applied) {
    throw new Error("The existing container's Codex sandbox profiles cannot be verified from Docker. The profiles are set when a container is created.");
  }

  let desired: string | null;
  try {
    desired = compactPolicy(await cli.readClientFile(requested.seccomp, signal));
  } catch (error) {
    if (signal.aborted) throw error;
    desired = null;
  }
  if (desired === null) {
    throw new Error("The existing container's seccomp policy cannot be checked against the configured file. Use a readable JSON profile where the Docker CLI runs.");
  }
  if (applied !== desired) {
    throw new Error("The existing container uses a different seccomp policy. The profiles are set when a container is created.");
  }
}

const PROBE_PASSED = "BB Box Bubblewrap check passed";
const PROC_MOUNT_FAILURES = ["/proc", "/newroot/proc"].flatMap((mount) =>
  ["Operation not permitted", "Permission denied", "Invalid argument"].map((reason) => `"Can't mount proc on ${mount}: ${reason}"`),
).join("|");

const PROBE = `set -eu
fail() { printf '%s\\n' "$*" >&2; exit 1; }
bwrap=$(command -v bwrap) || fail "Bubblewrap (bwrap) is missing. Rebuild the box image or install its bubblewrap package."
[ ! -u "$bwrap" ] || fail "Bubblewrap is setuid. Use the non-setuid bubblewrap package."
profile=$(cat "/proc/$$/attr/apparmor/current" 2>/dev/null || cat "/proc/$$/attr/current" 2>/dev/null) ||
  fail "Cannot read the AppArmor profile from /proc. Check AppArmor support and access to the box user's own process profile."
[ "$profile" = "$1 (enforce)" ] || fail "AppArmor profile $1 is not enforcing in the container. Load it in enforce mode on the Docker host."
grep -Eq '^Seccomp:[[:space:]]+2$' "/proc/$$/status" || fail "Seccomp filter mode is not active in the container."
probe_bwrap() {
  ipc=$1
  shift
  LC_ALL=C "$bwrap" --new-session --die-with-parent --unshare-user \${ipc:+"$ipc"} --unshare-pid --unshare-net \\
    --ro-bind / / --dev /dev "$@" -- /bin/true
}
probe_mounts() {
  name=$1
  shift
  if first=$(probe_bwrap "$@" --proc /proc 2>&1); then
    printf '%s\\n' fresh
    return
  fi
  case "\${first#bwrap: }" in
    ${PROC_MOUNT_FAILURES}) ;;
    *)
      printf '%s\\n' "$first" >&2
      fail "$name Bubblewrap could not create namespaces and mounts. Check the host audit log and both profiles."
      ;;
  esac
  if ! again=$(probe_bwrap "$@" 2>&1); then
    printf '%s\\n' "$first" "$again" >&2
    fail "$name Bubblewrap also failed without a fresh procfs mount. Check the host audit log and both profiles."
  fi
  printf '%s\\n' existing
}
codex_proc=$(probe_mounts Codex --unshare-ipc) || exit 1
command -v socat >/dev/null || fail "socat is missing. Claude Code uses it for the sandbox proxy. Install it in the box image."
if ! claude=$(LC_ALL=C "$bwrap" --unshare-user --unshare-net --dev-bind / / -- socat -V 2>&1); then
  printf '%s\\n' "$claude" >&2
  fail "The Claude Code Bubblewrap trial failed. Check the user and network namespaces and the device bind in both profiles."
fi
claude_proc=$(probe_mounts "Claude Code Bash" "") || exit 1
printf '%s\\n' "${PROBE_PASSED}" "$codex_proc" "$claude_proc"
`;

type Procfs = "fresh" | "existing";
type SandboxProcfs = { readonly codex: Procfs; readonly claude: Procfs };

async function probe(cli: DockerCli, args: readonly string[], profile: string, signal?: AbortSignal): Promise<SandboxProcfs> {
  const result = await cli.run([...args, "-c", PROBE, "bbbox-codex-sandbox", profile], { timeoutMs: 30_000, signal });
  if (result.exitCode !== 0) throw cli.error("The Bubblewrap check", result);
  const [passed, codex, claude, ...extra] = result.stdout.trim().split("\n");
  if (passed === PROBE_PASSED && !extra.length &&
      (codex === "fresh" || codex === "existing") && (claude === "fresh" || claude === "existing")) return { codex, claude };
  throw new Error("The Bubblewrap check ended without confirming that the sandbox started.");
}

export function probeCodexSandboxImage(cli: DockerCli, image: string, profiles: CodexSandboxProfiles, signal?: AbortSignal): Promise<SandboxProcfs> {
  return probe(cli, [
    "container", "run", "--rm", "--pull", "never", "--network", "none", "--user", BOX_USER, "--entrypoint", "/bin/sh",
    ...codexSandboxArgs(profiles), image,
  ], profiles.apparmor, signal);
}

export async function probeCodexSandboxBox(cli: DockerCli, ref: string, profile: string, signal?: AbortSignal): Promise<void> {
  await probe(cli, ["exec", "--user", BOX_USER, ref, "/bin/sh"], profile, signal);
}
