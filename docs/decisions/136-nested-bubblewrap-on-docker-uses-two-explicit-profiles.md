# 136: Nested Bubblewrap on Docker uses two explicit profiles

Status: proposed, 18 December 2026. Refined by
[137](137-docker-verifies-sandbox-policies-on-recovery.md) on procfs probing
and recovery.

## Context

Codex runs in unprivileged Docker boxes, but Docker's default seccomp and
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

The standard Docker images include Bubblewrap. The doctor checks each
available configured image offline, as the box user. A new box checks
the actual container before it is handed over. A snapshot holds neither
profile: a restore or fork uses the current backend settings. An existing
box keeps the settings it was made with.

## Consequences

The default configuration, privileges and sandbox settings do not change.
An opted-in backend does not fall back to weaker settings when its check
fails. The probe checks one namespace and mount setup, not the whole
Codex sandbox or the scope of the operator's policies. A daemon without
enforcing AppArmor cannot use this opt-in.
