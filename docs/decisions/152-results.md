# Decision 152: results on a real Docker host

Run on a rootful Docker 29.1.3 daemon inside an x86_64 Ubuntu 24.04.5 LTS
Linux box (8 cores, 16 GiB memory, AMD Ryzen 7 9800X3D, kernel 6.6.87.2,
overlayfs storage driver, Node.js v24.21.0), using isolated test install IDs
and test Ubuntu 24.04 images (`box` UID 1000, a second image with `box` UID
2000, and a third image whose start script exits 1). Each box ran at 1 core
and 2 GiB memory.

Before and after every refusal and every failure before start, a read-only
`volume-nocopy` probe container recorded each volume's sorted file listing
(path, type, numeric UID, numeric GID, mode, size) and the SHA-256 checksum
of every regular file, and asserted both matched byte for byte.

| Check | Result |
| --- | --- |
| `volume-nocopy` prevents seeding | Pass. Mounting an empty volume at `/home/box` with `--mount type=volume,source=...,target=/home/box,volume-nocopy` against an image containing `/home/box/.image-seed` left 0 files in the volume. |
| Round trip after `machines remove` (with `home-volume` off) | Pass. Created a machine with `home-volume` on, wrote home files and `.bb-machines` data, removed it, turned `home-volume` off, and attached the volume with `--home <box ID>`. Box ID and files matched, `setAsideOtherMachines` preserved both an earlier and a repeated set-aside folder (`-2` suffix), and removing the new machine kept the volume. |
| Recovery after `docker rm` (record still listed as `gone`, and again after it left) | Pass. Deleted the container with `docker rm -f`, swept to `gone`, replaced the record with `--home <box ID>`, repeated after dropping the record completely, and confirmed `--delete-home` removed the volume afterward. |
| Refusal: `not_found` | Pass. Missing volume refused naming `bbbox-<box ID>-home`. |
| Refusal: `home_not_owned` (wrong `bbbox.install`, wrong `bbbox.box`, missing `bbbox.home`) | Pass. All three refused naming the volume; listing and checksums identical before and after. |
| Refusal: `home_empty` | Pass. Empty volume refused naming the volume; stayed at 0 files (no seeding). |
| Refusal: `home_in_use` (stopped outside container, running outside container, parked `-rebuilding` container) | Pass. All three refused naming the container and never adopted it; listing and checksums identical before and after. |
| Refusal: `home_owner_mismatch` (volume UID 1000 vs image `box` UID 2000) | Pass. Refused naming the volume and both UIDs without changing owners; listing and checksums identical before and after. |
| Refusal: `no_image` | Pass. Missing image refused naming the image; listing and checksums identical before and after. |
| Refusals: `box_exists` and `release_pending` (including `--delete-home`) | Pass. Live, stopped and releasing (`deleteHome: true`) records refused without touching the volume. |
| Refusals: `multiple_backends` and `unreachable` | Pass. Two Docker backends seeing the volume refused with `multiple_backends`; one reachable and one unreadable backend refused with `unreachable`; listing and checksums identical before and after. |
| Refusal: `in_use` on a live thread's gone box, and `--force` takeover | Pass. Refused without `--force` with volume listing and checksums identical; succeeded with `--force` and marked the box as one of the user's machines (`replacedThread` recorded). |
| Docker data kept (restored container name `bbbox-<id>-cafebabe-docker`) and `volume_not_remounted` | Pass. Discovered the restored Docker data volume by its `bbbox.install` and `bbbox.volume-of` labels. With `privileged: false`, refused with `volume_not_remounted` naming the volume and left both volumes identical. With Docker on, created the new container under `bbbox-<id>-cafebabe` and mounted both volumes intact. |
| Create failure and retry | Pass. Simulated a real `docker container create` exit-1 failure; both home and pre-existing Docker data volume listings and checksums matched before and after; retry succeeded and mounted both. |
| Start failure, failed-box release with `--delete-home`, and retry | Pass. Container created from the exit-1 start image failed start, was removed cleanly, and left both home and pre-existing Docker data volumes identical. Releasing the failed record with `deleteHome: true` still kept the home volume. Retry with the working image succeeded. |
| Two adds at once across two separate BB Box processes | Pass. Two concurrent Node processes ran against the same Docker daemon for one volume: one won (`ready`, files intact) and one refused with `home_in_use`, leaving the winner's container untouched. |
| BB Box killed (`SIGKILL`) mid-acquire (after claim, and after container create) | Pass. Killing after `claim` left the volume identical; a fresh process's sweep resumed to `ready`. Killing after `container create` on the failing-start image, then restarting and sweeping, removed only the failed container and left both home and pre-existing Docker data volumes identical; retry succeeded. |

Rootless Docker UID-mismatch handling was tested against the fake Docker host
(container UID 65534 vs `box` UID 1000) and was not run on a live rootless
daemon.
