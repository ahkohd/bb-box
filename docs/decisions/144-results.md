# Decision 144: results on a real Docker host

Run on a rootful Docker 29.6 host (overlay2, x86_64, AppArmor on) over SSH, with
a test install and a custom image made `FROM` the standard one. One box at a
time, 1 core and 2 GiB (the least a Linux box takes).

| Check | Result |
| --- | --- |
| Create with the field on, the AppArmor profile and the seccomp file | `.Mounts` holds one entry: `Type volume`, `Destination /home/box`, `Name bbbox-<id>-home`. The code reads it. The volume has the labels `bbbox.install`, `bbbox.box` and `bbbox.home`. `/home/box` is `box:box`, mode 750, and writable. |
| Nested Bubblewrap with the home on a volume | The box probe passes. `bwrap` runs as `box` and writes to `/home/box` on the volume, and the file shows outside it. A bare `bwrap --ro-bind / / --proc /proc --dev /dev true` fails on this host with or without a volume: the seccomp profile and the missing fresh procfs, not the volume. |
| Rebuild onto a new image | The home file and `~/.bb-machines` survive. A file outside the home goes. The new image's file is there. The identity marker is written again after the new container started. The box keeps its ID and name and answers commands. |
| Rebuild onto an image that does not start | The first run left the box down on the new image. In a follow-up run, core made a fresh container from the old image, started it and reported `failed`. The home survived. |
| Refusals | `home_in_container` with the field on and off, `no_image`, and an image with no BB Box files (it fell back as above). Found a bug: a refusal left a running box stopped. The core now starts it again. `in_use` is covered by a plugin test. |
| Move a home into a volume | Listings (type, mode, numeric owner, size, mtime, name, link target) and the SHA-256 of 22,421 files were identical before and after the copy. This held for a setuid root file, a `root:adm` file, a hard link, absolute, relative and dangling symlinks, a dotfile, a name with a space, and a 0440 file with an old mtime. |
| Remove | `machines remove` kept the volume. `--delete-home` deleted it. The doctor reported the kept volume as 1.0 GiB, which `du` in a helper container confirmed. |
| Rootless | Not measured. The home volume code has no rootless branch: Docker seeds a new volume from the image's `/home/box`. |
| Conformance (home volume on) | 19 passed. The snapshot, fork and recovery checks fail because such a box refuses snapshots. The medium size and the second-install checks fail for the host's memory and the two-container limit. |
| Conformance (home volume off) | The snapshot, keep and take recovery checks pass. The fork check needs a second container. The restore-kill check finished the restore before it could kill it. |

A home is about 1 GiB when the box is new, from the tools the image seeds.

## Results in Lima virtual machines

Run on an arm64 Ubuntu 26.04 virtual machine with Docker 29.10 as root, with the real standard Linux image (built with `setup/docker/build.sh --arch arm64 linux`, about 10 minutes), the AppArmor profile and the seccomp file the first host used, and the host's containerd image store. A box cap of 4 and the suite's 8 GiB medium size fit. `--kind linux`, `--disposable` only for the group that replaces the standard image, which leaves the image unable to start a sandboxed box and so runs last. Run 1 is the branch with the home volume off, run 2 the branch with it on, run 3 the base (8558c66f).

| Check | Run 1 | Run 2 | Run 3 | Cause |
| --- | --- | --- | --- | --- |
| Every check not named below (doctor, acquire, transports, copy 32 MiB, test device, stop and start, snapshot take and keep, take recovery, fork, medium size, resize, interrupted acquires, build a small image, release) | pass | pass, or refused by design for snapshots, keep, fork and the two recoveries | pass | The refusals say the home is in a volume. |
| Two installs on one backend | pass | **fail, then fixed** | pass | A release by the other install tried to remove this install's home volume and threw. It now leaves it alone (a bug in this branch). Passes after the fix. |
| Killed-restore recovery | fail | fail | fail | The restore finishes before the suite kills it, on this host, 3 times. On the second store below the branch and the base failed the same way on a retry. The base failed once with `kill EPERM` first. Not measured here. |
| Replace the standard image | fail | fail | fail | The suite's stand-in image has no Bubblewrap, and the sandbox profile is set, so the next box is refused. Fails on the base too. A suite matter, not this branch. |
| Architecture | skipped | skipped | skipped | The suite expects x86_64. |

The fork check had failed on a hand-made image that had no SSH server: the identity reset only makes SSH host keys where `/etc/ssh/sshd_config` exists, and the fork check refuses a box with none. The real image has the server, and the check passes.

Rootless Docker (a second virtual machine): a new home volume's `/home/box` is `box:box`, mode 750, from inside the box, and a file and a 0700 folder keep their owners and modes after a rebuild onto a second image. On the host the volume's folder is owned by the user ID the container's 1000 maps to (524287 plus 1000), and the host user cannot read inside, before and after. Files made by `docker exec` in rootless Docker get mode 666 because exec there runs with umask 0000, with or without a volume (the same exec in the root Docker virtual machines gives 0022). To make this daemon work the virtual machine needed `modprobe br_netfilter` and a restart of the user's systemd manager.

The same killed-restore check on the overlay2 store (containerd store off) finished too fast for the branch and, on a retry, for the base.

## Rebuild rollback on Docker Desktop

Run on arm64 with Docker Engine 29.10.1 in Docker Desktop. The smoke run used
core and the Docker backend with local custom images. The box had 2 cores,
2 GiB of memory and a named volume at `/home/box`. It ran without privileged
mode or host bind mounts.

- Failed boot, failed project setup and failed project check each restored
  the original running container with the same Docker ID. The original
  project setup and a separate file outside `/home/box` survived, along with
  the file in the home volume.
- While the replacement's project check was held open, the original container
  stayed parked. Core published no ready state and did not call the smoke
  run's reconnect callback.
- After the check passed, core marked the box ready and called the reconnect
  callback for the replacement. The replacement had a new Docker ID and the
  same home volume and file. It held the new project setup. The old container
  and the separate file from its writable layer were gone.
- A command transport opened before rebuild could not run commands on the
  replacement during its check or after it became ready. A new transport
  reached the replacement after the check passed.
- When core was killed after Docker created the replacement but before core
  recorded its guest, the restart sweep restored the original container and
  its writable layer. When core was killed after it recorded the checked
  replacement, the sweep kept that replacement and removed the original.
  The home file survived both recoveries.
