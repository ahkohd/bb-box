# 136: Nested Bubblewrap on Docker uses two explicit profiles

Status: proposed, 18 December 2026. Partly superseded by [137](137-docker-doctor-probes-remove-by-name-and-expire-by-daemon-time.md) on removing timed-out probe containers by ID.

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

Standard images include Bubblewrap and socat. Doctor refuses a UTF-8 BOM
in the seccomp file with a plain message because Docker rejects it, and
probes the configured images offline in labelled containers, removing any
timed-out probe by ID. The box lifecycle checks the required namespaces
and mounts under the requested Docker policies before use. After a known
fresh procfs denial, the probe may retry with existing procfs, keeping
the namespaces and read-only root. Optional Claude Code and
shared-network trials run in separate containers with their own timeouts
and give information in doctor only.

Snapshots hold neither policy. A restore or fork uses current settings.
Existing boxes keep their profiles. Interrupted acquire and spare claims
check the recorded Docker security options against the requested AppArmor
name and seccomp JSON on the CLI filesystem before reuse. When both sandbox fields are unset, spare checks skip extra inspection
and a ready spare is handed out as before even if the daemon is
temporarily unreachable. When profiles are configured and the daemon is
temporarily unreachable, upkeep keeps ready spares and claims skip them
as unchecked rather than mismatched.

## Consequences

The default configuration, privileges and sandbox settings do not change.
A daemon without enforcing AppArmor cannot use this opt-in. The probe does
not run either CLI or verify the scope of the policies. The existing
procfs can show the outer container's processes. Recovery refuses a changed
or unverifiable policy. It checks AppArmor by name and enforce mode, not
by the contents of the loaded policy.
