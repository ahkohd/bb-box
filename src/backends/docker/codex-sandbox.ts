import type { DockerCli } from "./cli.ts";

export interface CodexSandboxProfiles {
  readonly seccomp: string;
  readonly apparmor: string;
}

export const CODEX_SANDBOX_CHECK = ["docker.codex-sandbox", "Codex Bubblewrap sandbox"] as const;

export const CODEX_SANDBOX_FIX = "See setup/docker/README.md: check the seccomp file where the Docker CLI runs and the enforcing AppArmor profile and user namespace policy on the Docker host.";

export function codexSandboxArgs(profiles: CodexSandboxProfiles | null): readonly string[] {
  return profiles ? ["--security-opt", `seccomp=${profiles.seccomp}`, "--security-opt", `apparmor=${profiles.apparmor}`] : [];
}

const PROBE_PASSED = "BB Box Bubblewrap check passed";

const PROBE = `set -eu
fail() { printf '%s\\n' "$*" >&2; exit 1; }
bwrap=$(command -v bwrap) || fail "Bubblewrap (bwrap) is missing. Rebuild the box image or install its bubblewrap package."
[ ! -u "$bwrap" ] || fail "Bubblewrap is setuid. Use the non-setuid bubblewrap package."
profile=$(cat "/proc/$$/attr/apparmor/current" 2>/dev/null || cat "/proc/$$/attr/current" 2>/dev/null) ||
  fail "Cannot read the AppArmor profile from /proc. Check AppArmor support and access to the box user's own process profile."
[ "$profile" = "$1 (enforce)" ] || fail "AppArmor profile $1 is not enforcing in the container. Load it in enforce mode on the Docker host."
grep -Eq '^Seccomp:[[:space:]]+2$' "/proc/$$/status" || fail "Seccomp filter mode is not active in the container."
"$bwrap" --new-session --die-with-parent --unshare-user --unshare-ipc --unshare-pid --unshare-net \\
  --ro-bind / / --dev /dev --proc /proc -- /bin/true || fail "Bubblewrap could not create namespaces and mounts. Check the host audit log and both profiles."
printf '%s\\n' "${PROBE_PASSED}"
`;

async function probe(cli: DockerCli, args: readonly string[], profile: string, signal?: AbortSignal): Promise<void> {
  const result = await cli.run([...args, "-c", PROBE, "bbbox-codex-sandbox", profile], { timeoutMs: 30_000, signal });
  if (result.exitCode !== 0) throw cli.error("The Codex Bubblewrap check", result);
  if (result.stdout.trim() !== PROBE_PASSED) throw new Error("The Codex Bubblewrap check ended without confirming that the sandbox started.");
}

export function probeCodexSandboxImage(cli: DockerCli, image: string, profiles: CodexSandboxProfiles, signal?: AbortSignal): Promise<void> {
  return probe(cli, [
    "container", "run", "--rm", "--pull", "never", "--network", "none", "--user", "box", "--entrypoint", "/bin/sh",
    ...codexSandboxArgs(profiles), image,
  ], profiles.apparmor, signal);
}

export function probeCodexSandboxBox(cli: DockerCli, ref: string, profile: string, signal?: AbortSignal): Promise<void> {
  return probe(cli, ["exec", "--user", "box", ref, "/bin/sh"], profile, signal);
}
