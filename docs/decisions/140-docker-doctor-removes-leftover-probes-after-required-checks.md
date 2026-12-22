# 140: Docker doctor removes expired leftover probes after required checks

Status: accepted, 22 December 2026. Partly supersedes [137](137-docker-doctor-probes-remove-by-name-and-expire-by-daemon-time.md) on when doctor removes expired leftover probe containers.

## Context

Decision [137](137-docker-doctor-probes-remove-by-name-and-expire-by-daemon-time.md) placed expired leftover probe removal at the start of `doctor`, right after reading daemon state. Removing expired probes one at a time avoids dropping a probe whose removal failed when another probe in the same batch is already gone, so each stale probe takes one Docker call. On a slow Docker connection, even two leftover probes at the start of `doctor` can consume enough of the 30 s budget to shorten the required Nested Bubblewrap probes below a healthy run and fail a working backend.

Nothing in `doctor` before the image-storage check depends on leftover probes being gone from `state.containers`: capacity, other-install notes and snapshot container counts all exclude probe containers.

## Decision

Docker's `doctor` runs expired leftover probe removal after the required image, network and Nested Bubblewrap checks, and before the diagnostic checks that follow (including image storage), removing each expired probe one at a time while enough budget remains for one more call. Any expired leftover that does not fit in the remaining doctor budget is removed on the next `maintain` sweep or `doctor` run.

## Consequences

Required checks keep their full time budget regardless of how many expired leftover probe containers sit on a slow Docker host. Image storage still sees the updated container list after leftover cleanup, and leftover probes are still removed during `doctor` whenever budget remains and during every `maintain` sweep.
