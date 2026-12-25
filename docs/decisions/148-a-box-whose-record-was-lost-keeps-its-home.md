# 148: A box whose record was lost keeps its home

Status: accepted, 25 December 2026. Partly supersedes [146](146-a-docker-box-can-keep-its-home-in-a-volume-and-be-rebuilt-on-a-new-image.md), section 2, on the release of a box whose record was lost.

## Context

Release keeps the home volume of the user's machine and deletes the home of a
thread's own box. Core reads which one a box is from its record. When the
record was lost, the sweep read it from the guest: on Docker, the container's
labels, or the relabel record that replaces them after a transfer.

Those can be older than the box. A transfer writes the box record first and the
guest's owner after, and a write that fails is owed and tried again later. If
the record goes before that, the container still names the thread that made the
box, though the box is now the user's machine. When that thread ended, the
sweep deleted the machine's home. A restore of the record from the guest had
the same fault later, when the thread ended. A test shows both.

A relabel record from before the user's machine mark has no mark either, and
nothing in it says that the mark is missing.

## Decision

A release keeps the home of a guest that names a box without a record. A record
restored from a guest says so for as long as the box lives: only such a record
has `restoredAt`, a time or, once the box enrols again, null. Each later release
keeps the home of a box with one, also when an earlier version restored it.
`--delete-home` still deletes it. The guest's owner still decides which thread or person gets the box.

A guest that names no box is what an interrupted acquire left. Its release is
unchanged.

## Consequences

- Lost storage costs no home. It can leave the home volumes of threads' own
  boxes behind, which `bb box doctor` lists under Kept home volumes.
- A backend that keeps no home apart from its guest deletes the guest as
  before.
