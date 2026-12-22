# 141: A rebuild keeps the original until the replacement is checked

Status: proposed, 21 December 2026. Partly supersedes [140](140-a-docker-box-can-keep-its-home-in-a-volume-and-be-rebuilt-on-a-new-image.md), section 4, on readiness and rollback.

## Context

A box can hold project setup and other changes in its writable layer. Making
another container from the old image loses those changes, even when both
containers use the same image. An unbaked project image also needs its setup
script and check to pass before a replacement is ready for work.

## Decision

The backend keeps the original while core starts and prepares the replacement.
Core records the rebuild and whether the box was running before it stops the
box. The backend marks the replacement with this attempt's ID, so sweep
recovery can identify it before core records the guest. The replacement stays
unavailable to commands and BB while core checks it. An unbaked project image
needs its definition to run setup. If that definition is gone, the rebuild
fails.

Core records the checked replacement before it asks the backend to keep it.
The backend then removes the original. Core publishes the replacement and
reconnects BB only after that step. If a box was stopped, its replacement stays
stopped. Core only boots it during rebuild when project setup or an identity
marker requires it.

On failure or cancellation before that decision is recorded, core asks the
backend to put the original back, with its writable layer. A box that was
running starts again, and a stopped box stays stopped. After an interruption,
the sweep undoes an unchecked rebuild or finishes keeping a checked one. A
failed undo keeps the rebuild record for the next sweep. The box stays
unavailable while its outcome is uncertain.

## Consequences

- A failed replacement leaves the original project's setup and local changes
  outside the shared volumes intact.
- The volumes are shared across both containers. Undo keeps the original
  writable layer and leaves changes the replacement made to the volumes.
