# 137: Docker verifies sandbox policies on recovery

Status: proposed, 18 December 2026. Refines
[136](136-nested-bubblewrap-on-docker-uses-two-explicit-profiles.md).

## Context

Docker may deny mounting a new procfs even when Bubblewrap can create the
namespaces and the rest of the sandbox. Codex can run with the container's
existing procfs in that case. An interrupted acquire can also outlive a
change to the seccomp file, even when its path and the AppArmor name stay
the same.

## Decision

Retry the Bubblewrap probe without a fresh procfs only when it reports
that mounting that procfs is not permitted. Keep the namespaces and all
other probe arguments and checks. Report the retry in the doctor when it
passes, and report failure if it does not.

Before reusing an existing container for an interrupted acquire, compare
Docker's recorded security options to the requested AppArmor name and the
seccomp JSON on the CLI's filesystem. For direct WSL, read the file in the
CLI's distribution as the same user. Ignore whitespace between JSON tokens.
Refuse reuse if the policies differ or cannot be verified.

## Consequences

The probe can pass without mounting a new procfs. The existing procfs can
still show the outer container's processes. No Docker security settings
change on the retry. Recovery does not silently keep a stale seccomp policy.
It checks the AppArmor name and enforce mode, not the contents of the
profile loaded in the kernel.
