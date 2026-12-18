# 136: Nested Bubblewrap on Docker uses two explicit profiles

Status: proposed, 18 December 2026.

## Context

Codex and Claude Code run in unprivileged Docker boxes, but Docker's default seccomp and
AppArmor profiles deny operations Bubblewrap needs. Installing Bubblewrap
does not change those profiles. A privileged container is not the answer
for a backend that has deliberately turned Docker in boxes off
([041](041-every-linux-box-has-docker.md)).

## Decision

The Docker backend accepts a seccomp JSON file path and an AppArmor
profile name together, only when Docker in boxes is off. The CLI reads the
file and sends the JSON to the daemon. The daemon attaches the named
profile loaded on its host. The BB relay carries the API, not the path
([042](042-a-docker-host-can-be-a-bb-machine.md)). BB Box neither sets up
host policy nor supplies a relaxed policy. Operators review profiles for
their engine, kernel and Bubblewrap version.

The standard Docker images include Bubblewrap and socat. The doctor checks each
available configured image offline, as the box user. A new box checks the
actual container before handover. If the Codex probe reports only a known fresh
procfs mount failure, the probe retries with the container's existing
procfs. The retry keeps the namespaces, read-only root and Docker profiles.
The same check exercises the Claude Code dependency trial with socat and
the distinct Bash namespace combination. It warns when fresh procfs is
unavailable for Claude Code. It does not run Claude's seccomp helper,
verify its proxy, or change its sandbox settings.

A snapshot holds neither profile: a restore or fork uses current settings.
An existing box keeps the settings it was made with. An interrupted acquire
reuses a container only when Docker's recorded security options match the
requested AppArmor name and the seccomp JSON on the CLI's filesystem.
For direct WSL, BB Box reads the file in the CLI's distribution as the same
user. The comparison ignores whitespace between JSON tokens.

## Consequences

The default configuration, privileges and sandbox settings do not change.
A daemon without enforcing AppArmor cannot use this opt-in. The probe does
not verify every Codex mode or the scope of the policies. The existing
procfs can show the outer container's processes. Recovery refuses a changed
or unverifiable policy. It checks AppArmor by name and enforce mode, not
by the contents of the loaded policy.
