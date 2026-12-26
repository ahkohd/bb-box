# 152. A kept home volume attaches to a new machine with a new box ID

- Status: Accepted
- Date: 2026-12-25
- Extends: [146](146-a-docker-box-can-keep-its-home-in-a-volume-and-be-rebuilt-on-a-new-image.md), [147](147-a-rebuild-keeps-the-original-until-the-replacement-is-checked.md), [148](148-a-box-whose-record-was-lost-keeps-its-home.md)
- Partly supersedes: [146](146-a-docker-box-can-keep-its-home-in-a-volume-and-be-rebuilt-on-a-new-image.md) (on keeping a removed home volume unattached)
- Results: [152-results.md](152-results.md)

## Context

Decision [146](146-a-docker-box-can-keep-its-home-in-a-volume-and-be-rebuilt-on-a-new-image.md) keeps a removed machine's home volume (`bbbox-<box ID>-home`) on the Docker host, and Decision [148](148-a-box-whose-record-was-lost-keeps-its-home.md) keeps it when a box's record is lost. People need a safe command to put that kept home volume back into a machine after `bb box machines remove`, or after a box's container was deleted outside BB Box, without copying, renaming, emptying or seeding over the only copy of their home.

An earlier design reused the old box's ID so the volume's name and `bbbox.box` label would match the new container automatically. In practice, every subsystem in BB Box assumes box IDs are unique and never reused: `box_lives` and monthly stats, box event logs and row pruning, box history, snapshot reconciliation and forks, the New box provider's remove callback, relabel records, and concurrent KV admission. Patching each subsystem to separate "lives" under one ID added 11 touched subsystems and produced 21 blocking review findings across three rounds.

## Decision

`bb box machines add <kind> --home <old box ID>` creates an ordinary new machine with a **new box ID** that mounts the existing `bbbox-<old box ID>-home` volume (and any matching Docker data volume) by recorded name and labels.

### Why the old box ID is not reused

Giving the new machine a fresh box ID preserves BB Box's core invariant that box IDs are never reused. Stats (`box_lives`), box logs and log pruning, box history, kept snapshots and forks, relabel storage, and New box's remove callback all keep working unchanged because the old box and the new machine have distinct IDs.

### Opaque core reference and mount-first volume resolution

- Core (`src/core/boxes.ts` and `src/core/kept-home.ts`) stays provider-agnostic. `acquire` takes an opaque `home` reference (the old box ID), validates it, checks all records matching either `id === homeRef` or `keptHomeRef === homeRef`, discovers the backend via `probeKeptHome`, enforces `only-when-named`, removes any `gone` old record so a thread's end cannot later delete the home, and records the new machine with `keptHomeRef` and `keptHomeVolume`.
- On Docker, a container mounting volumes not named after its own box ID carries up to four labels: `bbbox.home-volume`, `bbbox.home-box`, `bbbox.docker-volume` and `bbbox.docker-volume-of`. Existing non-recovered boxes carry none of these labels and keep the same volume names and labels as before.
- One helper (`boxVolumesOf` in `src/backends/docker/box-container.ts`) resolves a box's home and Docker data volume names and ownership IDs from container mounts, labels and guest records. Create, rebuild, rebuild recovery, release, `--delete-home`, `held`, `homeVolumeNow`, orphan maintenance, lost-record restore and `doctor` all go through it and check the volume's own labels (`bbbox.install`, `bbbox.home=true`, `bbbox.box`, and `bbbox.volume-of`).
- Mounts use `--mount type=volume,source=<volume>,target=/home/box,volume-nocopy` so Docker never seeds into the volume. The pre-create probe mounts the volume read-only with `volume-nocopy` and carries `bbbox.home-probe=<install>` so two concurrent probes do not block each other while any other container still refuses with `home_in_use`.
- The new machine joins BB as a new machine. `setAsideOtherMachines` moves earlier BB machine folders in `~/.bb-machines` into `~/.bb-machines/.set-aside/` with a numeric suffix when a folder of that name already exists, so repeated attaches keep prior set-aside folders.
- `machines`, `machines --json`, `machines remove` and `doctor` report the mounted or kept volume and the exact `--home <box ID>` value (the ID in the volume's name) to use for a later attach.

### Refusals and safety rules

Before creating anything, BB Box refuses with a stable code and leaves the volume untouched when:
- no volume exists (`not_found`), or its labels do not match this install, that box ID and `bbbox.home=true` (`home_not_owned`);
- the volume is empty (`home_empty`) or its `/home/box` UID differs from the target image's `box` user (`home_owner_mismatch`);
- any container mounts the home or Docker data volume, running, stopped, parked (`-rebuilding`), or created outside BB Box (`home_in_use`), or an unfinished restore copy fence exists (`home_in_use`);
- any box record for that ID or `keptHomeRef` is live, stopped, acquiring, rebuilding or restoring (`box_exists`), or has a release or `deleteHome` pending (`release_pending`);
- a live thread still holds a `gone` record without `--force` (`in_use`);
- an existing Docker data volume would not be mounted (`volume_not_remounted`), or the image is missing (`no_image`);
- the kind or backend has no home volumes or cannot enrol (`unsupported`), more than one Docker backend holds the volume without `--on` (`multiple_backends`), a candidate backend cannot be read (`unreachable`), or an unnamed add lands on an `only-when-named` backend (`unknown_provider`).

A warm spare, a project image or a snapshot is never used for `--home`. A failed or unready `--home` machine never deletes the home volume or pre-existing Docker data, in `acquire` cleanup, `machines remove --delete-home`, the panel remove dialog, or sweep retries.

### One winner and crash recovery

To let exactly one attach win across processes on one Docker daemon, `DockerBackend.#create` creates the container under `bbbox-home-claim-<old box ID>`, checks all mounts on the home and Docker data volumes immediately after creation (excluding only this claim container's ID and own probe containers), and renames the container to `bbbox-<new box ID>` before starting it.

- **Simultaneous creates**: Docker allows one container named `bbbox-home-claim-<old box ID>`. The loser gets a name conflict, made nothing, removes nothing, and fails with `home_in_use`.
- **Sequential race (create after rename)**: the second process creates `bbbox-home-claim-<old box ID>`, sees the winner's `bbbox-<new box ID>` in its post-create mount check, removes only its own unstarted claim container by ID, and fails with `home_in_use`.
- **Crash before create**: the `acquiring` record resumes on restart and runs create, check, rename and start.
- **Crash after create, before rename**: `bbbox-home-claim-<old box ID>` remains in `created` state carrying `bbbox.box=<new box ID>` and `bbbox.home-claim-process=<process ID>`. If the record is still `acquiring` in the same run, restart resumes, verifies volume labels, creation time and mounts, renames it to `bbbox-<new box ID>` and starts it. On an immediate retry, BB Box clears a `created` claim container immediately when its attempt is known to be over (its record is gone, `failed` or `gone`, or belongs to this process and is no longer running), without adopting it or deleting kept volumes. A claim whose attempt may still run (another process's `acquiring` record) or a claim container that actually started is refused with `home_in_use`, and the message says it clears when that attach finishes or at the next sweep (within 3 minutes) if it stopped.
- **Unstarted kept-home containers are never adopted or force-removed**: any container carrying `bbbox.home-box` in `created` state carries `neverStarted: "true"` in `held()` and is never restored as a machine by `sweep()`, whatever its name. Ordinary `created` containers without `bbbox.home-box` take the unchanged restore path. Pre-start cleanup removes a container only after checking `status === "created"` and uses `docker container rm` without `--force`, which Docker itself refuses if another worker has started it.
- **One deletion place for taken-over volumes**: taken-over home and Docker data volumes are deleted in one place only: removing a machine that has reached `ready` (`readyAt !== null`), with `--delete-home`. Plain removal keeps taken-over Docker data beside the kept home and says so in CLI output. Orphan maintenance leaves a Docker data volume alone unless `home-volume` is off, the volume has no `bbbox.home-box` label, no home was ever seen for that box, and Docker confirms no `<base>-home` volume exists (labelled or unlabelled). `bb box doctor` lists unmounted Docker data volumes under **Kept home volumes** so none are left invisible.
- **Deletion mark belongs to the machine's record**: `kept-home-deleting/<homeRef>` is cleared whenever its machine is forgotten (whatever removal option was chosen) or switched back to keep, and any mark whose machine has neither a record nor a container is voided automatically. When `--delete-home` hits `volume is in use` from another container of this install (a started machine, an unstarted `bbbox-home-claim-*` or a `bbbox-home-probe-*`), `#heldByAnotherOwnBox` ends the removal at once so nothing stays owed to delete a later box's kept home, clears the deletion mark, logs the fact on sweep, and the CLI (exit 1, `home_in_use`) and panel refuse naming the mounting container. When a container outside this install mounts the volume, `--delete-home` stays owed and visible (`releasing`, `releaseDeletesHome: true`, naming that container) until the container goes.
- **Post-create volume and record check**: because `docker container create --mount type=volume` silently creates an empty unlabelled volume if the volume disappeared between probe and create, BB Box re-inspects the home volume and any mounted Docker data volume immediately after `create` and on resume before `rename` and `start`, verifying actual mounts, ownership labels and `CreatedAt`, and re-checks KV records for any `releasing`, `deleteHome` or active deletion mark. On mismatch, it deletes only the unstarted claim container (never deleting an unlabelled volume it did not prove it created) and fails before `start`.
- **Later rebuilds**: rebuild parks `bbbox-<new box ID>` as `bbbox-<new box ID>-rebuilding` and creates the replacement under `bbbox-<new box ID>`, never using `bbbox-home-claim-<old box ID>`. While parked, the `-rebuilding` container still mounts the home volume, so a concurrent `--home` refuses with `home_in_use`.

### Every container and volume removal place

| Location | Target | One rule that allows it |
| --- | --- | --- |
| `src/backends/docker/kept-home.ts` (`removeUnstartedContainer`) | Unstarted claim or pre-start container (`docker container rm`, no `--force`) | Container is in `created` state, never started, and its attempt is dead, failed or rejected before start. |
| `src/backends/docker/kept-home.ts` (`probeHomeVolume`) and `backend.ts` (`#removeLeftoverProbes`) | Timed-out or expired `bbbox-home-probe-*` container | Read-only probe container timed out, or is at least 2 minutes old by daemon clock (10 minutes fallback) for this install. |
| `src/backends/docker/backend.ts` (`#remove`) | Box container (`bbbox-<id>`), parked `-rebuilding` container, own `bbbox.volume-of=bbbox-<id>` volumes | Box is being released (`release` or `acquire` cleanup of a non-ready container started by this worker) and was not handed over. |
| `src/backends/docker/backend.ts` (`#remove`) | Taken-over home volume and taken-over Docker data volume (`bbbox.volume-of !== bbbox-<id>`) | Only when `home === "delete"` (removing a machine that has reached `ready`, with `--delete-home`) and `canDeleteHome` confirms it was not handed over. |
| `src/backends/docker/backend.ts` (`#create` catch / conflict) | Freshly created `createdVolume` / `createdHome` | Volume was created by this `#create` call itself and container creation or pre-rename check failed after the claim container was removed. |
| `src/backends/docker/backend.ts` (`#dropRebuildContainer`) | Superseded or failed rebuild container | Container carries the box's install and box ID during rebuild commit or rollback. |
| `src/backends/docker/backend.ts` (`#removeOrphanVolumes`) | Orphan `bbbox.volume-of` Docker data volume | Only when `home-volume` is off, no container or active placement uses it, it lacks `bbbox.home-box`, no home was seen for its box, and a successful volume list shows no `<base>-home` volume. |
| `src/backends/docker/backend.ts` (image boxes, doctor/disk probes, `codex-sandbox.ts`, `restore-copies.ts`, `snapshot-engine.ts`) | Ephemeral probes, image-build containers, snapshot copy helpers and expired snapshot volumes | Owned by this install's dedicated probe, image, restore-copy or snapshot lifecycle; never touches a kept home or taken-over Docker data volume. |

### Remaining races with two BB Box processes

1. **Two processes run `machines add --home <old ID>` at once**: each creates a distinct box record with its own box ID, so KV records cannot collide or overwrite each other. Docker's unique container name `bbbox-home-claim-<old ID>` plus the post-create mount check serialises container creation; the loser fails without touching the winner's container, volumes or record.
2. **Process A runs `machines add --home <old ID>` while Process B releases an old `gone` thread box with `home: "delete"`**:
   - If Process B marks `releasing` before Process A deletes the `gone` record, Process A sees `releasing` (before or immediately after delete) and refuses with `release_pending`.
   - If Process A deletes the `gone` record before Process B enters `backend.release`, Process B re-reads its record before destructive work, sees it gone, and aborts.
   - If Process B is already inside `backend.release` when Process A's container mounts the volume, Docker refuses `docker volume rm` while the container exists (running or stopped). `#heldByAnotherOwnBox` sees another box of this install mounting the volume and finishes Process B's release cleanly instead of retrying forever, so removing Process A's machine later with its home kept does not let Process B's release come back and delete the home.
   - A two-key shared-KV handover protocol (`kept-home-relinquished/<old box ID>` written before deleting a `gone` record, and `kept-home-deleting/<home ref>` written before destructive release, plus `canDeleteHome` checked inside `DockerBackend.#remove` right before volume deletion) ensures a delayed release cannot delete the handed-over home or Docker data even if it already entered `DockerBackend.release`, while never disowning a newer winning machine.
   - If a stale process deletes the volume right before `docker container create`, the post-create check detects the missing labels and changed `CreatedAt` before `rename` and `start`, removes only the unstarted claim container (leaving any unlabelled replacement untouched), and fails before `start`.
3. **Process B runs `sweep()` while Process A is acquiring or between `create` and `rename`**: with shared KV, Process B may start a duplicate `#acquire` worker for the `acquiring` record. Each worker tracks only the container ID it itself created and renamed, and `#acquire` never overwrites a `ready` record with `failed`, so the duplicate worker leaves the winner's container and `ready` record intact. If a claim container has no KV record, `sweep()` removes only the claim container keeping the home and pre-existing Docker data.

### Compatibility with BB Box 0.5.0, 0.5.1 and 0.5.2

Checked by reading commits `096645d2` (0.5.0) and `9a758ba2` (0.5.1) in `src/backends/docker/backend.ts` and `src/core/boxes.ts`. 0.5.2 changes nothing in the Docker backend, so what is said of 0.5.1 holds for it too:
- **Release**: in both 0.5.0 and 0.5.1, `#dropHomeVolume(newBoxId)` looks only for `bbbox-<new ID>-home` with `bbbox.box=<new ID>`. Neither release ever matches or deletes `bbbox-<old ID>-home`, even with `--delete-home` or after a lost-record restore. `#removeLabelledVolumes` looks only for `bbbox.volume-of=bbbox-<new ID>`, leaving `bbbox-<old ID>-docker` behind for maintenance.
- **Sweep, UI and CLI**: both 0.5.0 and 0.5.1 list `bbbox-<new ID>` by `bbbox.install` and match its record normally; neither deletes `bbbox-<old ID>-home`. In 0.5.1 (which added `Guest.homeVolume` and `homeVolumeNow`), `held()` and `homeVolumeNow` require `container.homeVolume === bbbox-<new ID>-home` and `bbbox.box=<new ID>`, so after a sweep under 0.5.1 the panel and `machines remove` report no home volume (`home: "none"` in `--json`) until upgraded again, while the mounted `bbbox-<old ID>-home` volume stays untouched on disk. On a lost record, 0.5.1 restores the container with `home: "keep"`. If a crash left `bbbox-home-claim-<old ID>` before a downgrade, neither release knows the claim prefix, so `held()` lists it under `<new ID>` and any subsequent release still leaves `bbbox-<old ID>-home` untouched.
- **Rebuild**: in both 0.5.0 and 0.5.1, `#planRebuild` compares the mounted `bbbox-<old ID>-home` against `bbbox-<new ID>-home` and refuses with `volume_not_remounted` before stopping or changing anything.
- **Maintenance**: in both 0.5.0 and 0.5.1, `#removeOrphanVolumes` queries `label=bbbox.volume-of` only and never touches `bbbox-<old ID>-home`. For `bbbox-<old ID>-docker`, both inspect `bbbox-<old ID>` and `bbbox-<old ID>-rebuilding` (absent) and call `docker volume rm`: while `bbbox-<new ID>` exists (running or stopped), Docker refuses `volume is in use` and maintenance logs an error; once `bbbox-<new ID>` is removed or absent, maintenance deletes `bbbox-<old ID>-docker`.
- **Doctor**: in 0.5.1, `#keptHomeVolumes` filters `dangling=true`, so `bbbox-<old ID>-home` is hidden while mounted and listed under **Kept home volumes** once `bbbox-<new ID>` is removed.

## Consequences

- Every subsystem keyed by box ID stays simple and unchanged, with no database schema migration.
- A kept home volume can be attached, rebuilt, removed keeping its home, and reattached repeatedly across distinct machine IDs.
- Existing boxes without `--home` keep unchanged volume names, labels, and acquire, stop, start and rebuild calls. Their Docker calls differ here: `--delete-home` inspects the home volume once more; with **Home volume** on, `--delete-home` (and thread-box release) removes the home volume before the Docker data volume (and inspects mounting containers on `volume is in use`), and orphan maintenance returns early without listing or removing orphan Docker data volumes; with **Home volume** off, orphan maintenance lists volumes once more when it finds an orphan candidate; and `doctor` runs one extra dangling `bbbox.volume-of` volume list to report unmounted Docker data volumes.
- Because the volume keeps its original `<old box ID>` name, people pass that original ID to `--home` on subsequent attaches; `machines`, `machines --json`, `machines remove` and `doctor` print that exact ID.
- Two BB servers with the same install ID on one Docker host are not supported. An unfinished `--delete-home` on one server can delete a home volume and its Docker data volume that the other has since reused and kept. Two servers can share an install ID when a BB data folder is copied.
