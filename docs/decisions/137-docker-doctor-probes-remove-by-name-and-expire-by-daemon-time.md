# 137: Docker doctor probes are removed by name and expired leftovers by daemon time

Status: accepted, 21 December 2026. Partly supersedes [136](136-nested-bubblewrap-on-docker-uses-two-explicit-profiles.md) on removing timed-out probe containers by ID; partly superseded by [140](140-docker-doctor-removes-leftover-probes-after-required-checks.md) on when doctor removes expired leftover probes.

## Context

Under slow Docker connections, removing a timed-out sandbox probe container by inspecting it first and then calling `docker container rm --force <id>` needed two sequential Docker calls. When a single Docker call took more than about 400 ms, two calls could not finish inside the 750 ms wait left before `boundedDoctor`'s 1 s grace ended, and an in-flight `docker run` killed after container creation left a `Created` container that `--rm` never removes.

The image-storage disk probe (`df -Pk /`) ran unlabelled, so no later run or sweep could identify and remove a leftover container.

Overlapping plugin instances on reload share the same install ID ([045](045-a-persons-control-lasts-through-a-restart-of-the-plugin.md)), so an in-process set of active probe names alone cannot prevent one instance's cleanup from force-removing another instance's live probe container.

## Decision

Doctor removes a timed-out sandbox probe container directly with `docker container rm --force <name>` using its unique generated name (`bbbox-sandbox-probe-<hex>`), without inspecting it first. This cuts timed-out probe cleanup from two Docker calls to one.

The image-storage disk probe container carries a generated name (`bbbox-disk-probe-<hex>`) and the labels `bbbox.backend=docker`, `bbbox.install=<installId>` and `bbbox.doctor-probe=<installId>`. Both `bbbox.sandbox-probe` and `bbbox.doctor-probe` containers are excluded from `held()` and from box capacity counts.

At the start of `doctor` (after reading daemon state) and during `maintain` (run on every sweep), the Docker backend removes leftover `bbbox.sandbox-probe` and `bbbox.doctor-probe` containers of this install only when they are not active in the current process and their lifetime has expired according to the Docker daemon's own clock: the container's `Created` timestamp must be at least 2 minutes older than `docker info`'s `SystemTime`. If `SystemTime` is absent, a 10 minute bound against the local clock applies; containers without a `Created` timestamp are left alone.

Doctor runs required checks (configured images and Nested Bubblewrap when profiles are set) before heavy diagnostic container runs, guards every check against its deadline, and bounds the image metadata wait. Any unfinished check is reported as skipped with the time-limit reason, and an unfinished required check stops the report from passing.

## Consequences

Timed-out sandbox probe cleanup takes one Docker call instead of two. A `docker container create` already in flight when the CLI is killed still cannot be prevented client-side, so the guarantee is that the next doctor run or sweep removes any leftover labelled probe container once it is 2 minutes old on the daemon's clock. Overlapping plugin instances never remove each other's live probes.
