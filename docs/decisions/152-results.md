# 152. Results

Measured on a Linux x86_64 test container (AMD Ryzen 7 9800X3D, 8 allocated cores, 16 GiB memory, Linux 6.6.87.2, Node.js 24.21.0, rootful Docker 29.1.3) using an isolated test install ID, network and Alpine 3.21 test images (`bbbox/linux:live-v1`, `live-v2`, `live-uid2000`, `live-badstart`).

## Live rootful Docker 29.1.3 verification

Every refusal and failure before start compared the home volume's full file listing, owner UID/GID, mode and SHA-256 checksums before and after the attempt; all matched byte for byte.

| Check | Result | Notes |
| --- | --- | --- |
| Round trip after `machines remove` with `home-volume` off | Pass | New machine received a distinct box ID, mounted `bbbox-<old ID>-home` with `volume-nocopy` (deleted seed file did not reappear) and mounted pre-existing `bbbox-<old ID>-docker` with its marker intact. |
| Refusals (`not_found`, `home_not_owned`, `home_empty`, `home_owner_mismatch`, `no_image`, `volume_not_remounted`, `home_in_use`) | Pass | Each exited with the expected stable code; volume listing and SHA-256 checksums unchanged; empty volume remained empty after refusal. |
| Start failure (`live-badstart`, exit 42) | Pass | Failed container cleaned up; home volume and pre-existing Docker data volume unchanged (identical checksums); subsequent retry succeeded with a new box ID. |
| `docker volume rm` while mounted (running and stopped) and stale old-box release | Pass | Docker refused `docker volume rm` with `volume is in use` while the attached container was running and while it was stopped; a stale `home: "delete"` release of the original box finished cleanly without retrying forever once `#heldByAnotherOwnBox` saw the new container mounting the volume. |
| Rebuild of attached machine (`live-v1` to `live-v2`) | Pass | Upgraded container to `ver=2` while preserving both external home and Docker data volumes and checksums, with no claim-name collision. |
| Second attach round (remove keeping home, reattach twice in a row) | Pass | Distinct box IDs on each attach; home volume checksums preserved across rounds. |
| Two concurrent adds from separate `Boxes` instances | Pass | Exactly one winner reached `ready`; loser failed with `home_in_use` and left winner's container and volumes untouched. |
| Crash-claim cleanup (`bbbox-home-claim-<old ID>`) and recovery after `docker rm` | Pass | Immediate retry cleared a dead `created` claim container whose record was gone without waiting for sweep; `sweep()` removed orphaned claims without adopting them or touching volumes; after `docker rm` and `sweep()` marked the box `gone`, `--home` attached to a new machine and took the `gone` record off the list. |
| Second recovery preserving Docker data from first recovery | Pass | First recovery created `bbbox-<old ID>-docker` linked to the kept home; after `docker rm -f` and `sweep()`, maintenance kept it and the second `--home` recovery mounted it with its marker intact. |
| Home volume deleted right before `docker container create` | Pass | Real Docker 29.1.3 auto-created an unlabelled empty volume on `container create --mount type=volume`; the post-create check rejected it before `start` with `not_found` and removed the unstarted claim container without deleting any unlabelled volume. |
| Guide backup, restore and move recipes (`docs/guide/home-volume.md`, `ubuntu:24.04`) | Pass | Backed up two recovered machines in the same directory using `HOME_VOLUME` and `HOME_BOX` (`homeVolumeBoxId`), producing distinct `0600` archives (`home-<old ID>.tar.gz`) with separate markers; deleted one volume and restored it with the exact restore recipe, preserving `bbbox.install`, `bbbox.box=<old ID>` and `bbbox.home=true` and the marker; moved a pre-volume container's home into a labelled volume and verified refusal when a container mounts the volume. |
| Final `--delete-home` | Pass | Deleted `bbbox-<old ID>-home` by recorded name and labels (`docker volume inspect` returned non-zero). |

## Docker call parity against `ahkohd/main`

Recorded fake-Docker CLI calls for an ordinary (non-recovered) machine across `acquire`, `stop`, `start`, `sweep`, `rebuild` and `release` on `ahkohd/main` (`9a758ba2`) and this branch. Normalising box IDs, container hashes, timestamps and rebuild UUIDs produced identical Docker calls, volume names and container labels with zero extra calls.

## Rootless Docker

Not measured on a live rootless Docker daemon in this test box because `dockerd-rootless.sh`, `rootlesskit` and `slirp4netns` are not installed in the container environment. Rootless handling (`volume_not_remounted` when pre-existing Docker data exists on a rootless daemon, and UID mismatch probing) is covered against the fake Docker host.
