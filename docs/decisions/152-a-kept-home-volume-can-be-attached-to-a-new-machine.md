# 152. A kept home volume can be attached to a new machine

Status: Proposed, 25 December 2026

Extends: [146](146-a-docker-box-can-keep-its-home-in-a-volume-and-be-rebuilt-on-a-new-image.md), [147](147-a-rebuild-keeps-the-original-until-the-replacement-is-checked.md)

Partly supersedes [146](146-a-docker-box-can-keep-its-home-in-a-volume-and-be-rebuilt-on-a-new-image.md), section 2, on reusing box IDs and reattaching a kept home volume to a new box.

## Context

Decision 146 keeps a machine's home volume (`bbbox-<box ID>-home`) after `bb box machines remove`, and keeps the home volume of a box whose container is deleted outside BB Box (for example by `docker rm` or `docker container prune`). Today no command puts that kept volume back into a box, and a box whose container is gone cannot be rebuilt. Operators must mount the volume by hand and copy files out.

Reattaching a kept volume protects the user's only copy of their home. A volume must never be mounted by two containers at once, emptied, seeded over by Docker's first-mount copy, or deleted on a failed attempt. Reusing a box ID also breaks the earlier assumption in the codebase that box IDs are never reused.

## Decision

### 1. One command: `bb box machines add <kind> --home <box ID>`

`bb box machines add <kind> --home <box ID>` creates a user machine that reuses `<box ID>`, so the existing volume `bbbox-<box ID>-home` and its labels (`bbbox.install`, `bbbox.box`, `bbbox.home=true`) match without copying, renaming or seeding.

- It works whether the backend's `home-volume` setting is on or off.
- The result is always one of the user's machines (`OPERATOR`).
- It joins BB as a new machine using a fresh enrolment key (`enrolKey`), stored on the box record and in the container's `bbbox.enrol-key` label, so BB creates a new machine instead of returning an older machine entry for `<box ID>`.
- Before BB's installer runs, `setAsideOtherMachines` moves earlier BB machine data in `~/.bb-machines` into `~/.bb-machines/.set-aside/` without deleting an earlier set-aside folder of the same name (appending `-2`, `-3`, and so on when a target path exists).
- It never claims a warm spare, never uses a baked project image or project setup script, and never restores from a snapshot.
- Core remains free of the word Docker through an optional `checkKeptHome` backend method and generic `keptHome` and `enrolKey` fields on `BoxIdentity` and `BoxRecord`.

### 2. Refusals before anything is made

Each refusal stops before creating a container, volume or record, with a stable error code and a message that names the volume, container, box, image, backend or thread:

- `not_found`: no volume `bbbox-<box ID>-home` exists on the checked backend(s).
- `home_not_owned`: the volume lacks `bbbox.install` matching this install, `bbbox.box` matching `<box ID>`, or `bbbox.home=true`.
- `home_empty`: the volume is empty (which Docker would seed). The container mount also uses `--mount type=volume,source=...,target=/home/box,volume-nocopy` so Docker never seeds it.
- `home_in_use`: any container mounts the volume (running, stopped, parked `-rebuilding`, or created outside BB Box), any container of `<box ID>` (including a parked `-rebuilding` or restored-name container) still exists on the backend, a container with the target or parked name already exists, or a snapshot restore copy fence is active on its Docker data volume. Only this install's own read-only `bbbox.home-probe` helper containers are excluded from the mount check so two concurrent adds do not both fail against each other's helper. BB Box names the blocking container and never adopts it.
- `box_exists`: a box record with `<box ID>` is live, stopped, acquiring, starting, stopping, rebuilding, restoring, or has an unfinished fork cleanup.
- `release_pending`: a box record with `<box ID>` is still being released (including an owed release with `--delete-home`). The command refuses until that release finishes or is cleared.
- `unsupported`: the kind or named backend does not keep home volumes, or the kind cannot become a BB machine.
- `no_image`: the kind has no configured image or the Docker host lacks that image.
- `home_owner_mismatch`: the home directory's owner UID differs from `id -u box` in the target image. The helper container mounts the volume read-only with `volume-nocopy` (`--mount type=volume,source=...,target=/from,readonly,volume-nocopy --user 0`) and carries `bbbox.home-probe=<install>` so it cannot seed an empty volume, handles both rootful and rootless Docker without modifying owners or files, and does not block a concurrent add's mount check.
- `volume_not_remounted`: an existing Docker data volume for `<box ID>` cannot be mounted by the new box (for example Docker in boxes is off, rootless Docker, a GPU desktop image without `bbbox.gpu-bus-id=1`, or more than one matching Docker data volume exists).
- `multiple_backends`: more than one backend has the home volume and no `--on` was given. BB Box never picks one.
- `unreachable`: a candidate backend could not be read while searching for the volume. A backend that cannot be read does not count as not having the volume.
- `in_use`: replacing a `gone` or `failed` record held by a thread that is still open (or whose state BB cannot confirm) without `--force`, or the box has an unsettled snapshot operation. The refusal warns that archiving or deleting the thread deletes its home volume, and tells the person to pass `--force` to keep it as one of their machines.

When a `gone` or `failed` record held by a thread is replaced (after the thread ended, or with `--force`), the command states that the box is now one of the user's machines.

### 3. Docker data volume discovery and preservation

Existing Docker data volumes for `<box ID>` are discovered by labels (`bbbox.install=<install>` and `bbbox.volume-of=<name>` where `<name>` matches `bbbox-<box ID>` or a restored container name `bbbox-<box ID>-<8hex>`).

- When one matching volume exists and the new kind has Docker, the new container uses `<name>` from `bbbox.volume-of` and mounts that volume at `/var/lib/docker`, so later rebuilds, orphan cleanup and removals recognise it cleanly.
- When one exists and the new box would not mount Docker data, the command refuses with `volume_not_remounted` and names the volume.
- A pre-existing Docker data volume is marked on the claimed guest during acquire (`keptDockerVolume`) and is never deleted if the attempt fails or BB Box restarts mid-acquire. Maintenance (`#removeOrphanVolumes`) also keeps any Docker data volume whose box still has a kept home volume on the host, so sweeps between a failed attach and a retry never delete it. Only a Docker data volume created by the failed attempt itself is removed on failure.

### 4. Concurrency across one or two BB Box processes

- Within one BB Box process, kept-home adds serialise per `<box ID>` and re-check the box record under `#admission`, so only one add records an acquiring box and the second refuses with `box_exists`.
- Just before `docker container create`, the Docker backend checks `docker container ls --all --filter volume=...` again and refuses with `home_in_use` if any container mounts the home or Docker data volume.
- Across two BB Box processes targeting the same Docker host, Docker's unique container name decides who wins: both derive the same deterministic container name (`bbbox-<box ID>`, or `bbbox.volume-of` when remounting restored Docker data), and Docker Engine's container name creation is atomic so only one `docker container create` succeeds. On `Conflict`, a kept-home acquire adopts an existing container only when resuming its own attempt with matching `bbbox.enrol-key`; otherwise it refuses with `home_in_use`. Every newly created Docker data volume for a kept-home attempt also carries `bbbox.enrol-key`, and the loser compares the attempt label in immediate cleanup, sweep leftover handling and shared-KV `update` so it never removes or overwrites the winner's container, Docker data volume or box record.
- Right after `docker container create` and before `docker container start`, the backend checks `docker container ls --all --filter volume=...` once more; if an outside container mounted the volume during creation, the newly created unstarted container is removed and the attempt refuses with `home_in_use`.

### 5. Failure and retry safety

Every failure path for a kept-home box keeps the home volume, including `#acquire` failures, releases of a `failed` record (even if `--delete-home` is passed), and recovery after BB Box restarts mid-acquire. Once the new machine reaches `ready`, `bb box machines remove` behaves as for any machine: it keeps the home volume unless `--delete-home` is passed.

### 6. Audit of state keyed by box ID or container name

Because box IDs can now be reused when attaching a kept home volume, every place keyed by box ID or container name was audited and handled:

| Keyed state | What happens on reuse |
| --- | --- |
| Box records and index (`box/<thread>/<id>`, `index/<id>`) | Live, stopped, acquiring, rebuilding, restoring and releasing records (including owed `--delete-home` releases) are refused. Only `gone` or `failed` records are replaced, after checking thread liveness or `--force` and confirming no container of that box (including any parked container) remains on the backend. |
| Snapshots (`snapshots`, `snapshot_operations`, `snapshot_pictures`) | Unsettled snapshot operations refuse the add. Replacing a dead record runs `boxEnded` so old snapshots are marked `boxGone`. `holdKept`, `boxEnded`, `holdsUnkept`, `unkeepForRelease`, and take limits filter to `boxGone === null`, and reconciliation never clears `boxGone` for a released/forgotten snapshot or a newer `keptHome` box, so old kept snapshots are never altered by the new box. |
| Docker relabel records (`relabels/<daemon>/<containerId>`, legacy `relabel/<containerName>`) | Modern relabels are keyed by 64-hex container ID, so a new container never inherits them. Legacy `relabel/<containerName>` is deleted before container creation. |
| Rebuild and release state (`box.rebuilding`, `state="releasing"`, Docker `#rebuilding`) | Any active rebuild or pending release refuses the add. |
| Project images (`box.image`, `bakes` `kept/<backend>/<ref>`) | `--home` never uses project images or baked builds. Replacing an old record calls `recorded(existing, true)` so any old tried-image kept build is released. |
| Warm and spare state (`SPARES`, warm pools) | `--home` never claims spares or warm guests. |
| Snapshot copy fences (`docker-restore-copy:<volume>`) | Checked before create; an active fence on the Docker data volume refuses the add with `home_in_use`. |
| Enrolment and old BB machine (`enrol.ts`, `new-box.ts`, `manual-machine/<hostId>`, `setAsideOtherMachines`) | Each kept-home add generates a fresh `enrolKey` (also labelled `bbbox.enrol-key` on the container for restore after storage loss) so BB creates a new machine. The New box provider's `remove` callback verifies the record still belongs to the original thread machine (`role === "machine"`, owned by a thread, not `keptHome`, matching `hostId`) before releasing it. Replacing a dead record calls best-effort `unenrol` on the old machine only after every refusal has passed; even if that removal fails, the fresh `enrolKey` and `setAsideOtherMachines` keep the new box from acting as the old machine. `setAsideOtherMachines` preserves existing set-aside folders using unique suffixes instead of `rm -rf`. |
| Box log (`box_events`, `#gaps`) | `latestOfEach`, `latest` and `newestEvents` scope to events at or after the first `made` event following the latest terminal event that precedes a `made` event, so old lives stay hidden even after the replacement itself fails or goes away. |
| Box stats (`box_lives`, `box_spans`, `box_failures`, `box_transfers`) | A single-transaction, idempotent SQLite migration drops `UNIQUE` on `box_lives.box` while keeping all existing rows, IDs and columns, and adds `box_lives_by_box(box, id)`. Because the previous release never uses `ON CONFLICT(box)` and ignores later migration rows in `_migrations`, the previous release can still open and write to the migrated database. `#life(box)` reads the latest row by `id DESC`, `fold` starts a new `box_lives` row on `made` when the previous life ended or was `gone`, and stats reports and monthly folding join spans, failures and transfers by `life` ID instead of box ID. |
| Box history (`series`, `counters`, `minutes`, `hours`, in-memory `BoxHistory`) | `resetBoxState` calls `history.forget(boxId)` to delete stale series, counters and in-memory state before the new box starts. |
| Per-box KV and runtime state (`env-file/<id>`, `gpu-check/<id>`, `desktop-sharp/<id>`, `desktop-control`, `reach`, `#powerCheckedAt`, `terminals`, `computer`) | Cleared on reuse and on replacement of a dead record. |
| Sweep orphan handling (`sweep`, `#removeOrphanVolumes`) | Claimed guests record `keptHome`, `enrolKey` and `keptDockerVolume`, and placement reserves the container name (including restored names), protecting both the home and pre-existing Docker data volumes across restarts and maintenance sweeps. |

## Consequences

- Operators can recover a machine after `bb box machines remove` or after an outside `docker rm` with one command while keeping their home directory and Docker data intact.
- Old stats lives remain accurate alongside the new life for the reused box ID.
- Live Docker measurements and checksum checks are recorded in [152-results.md](152-results.md).
