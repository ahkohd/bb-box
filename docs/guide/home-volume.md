# A Docker box's home in a volume

By default a Docker box keeps everything in its container: its tools, its sign-ins, its checkouts and its BB machine. Make the container again and all of it is lost. With **Home volume** on, each box also gets a named Docker volume at `/home/box`, the box user's home. The container becomes something you can replace, with `bb box rebuild`, while the home stays.

Use it for a machine of your own that lives for months, on an image you build and update.

## Turn it on

In BB Box's settings, turn on **Home volume** for the Docker backend, or run `bb box backend set docker --field home-volume=true`. It applies to boxes made after that. A box made before keeps its home in its container until you move it (below).

Each box's volume is `bbbox-<box ID>-home`. It is labelled `bbbox.install`, `bbbox.box` and `bbbox.home`. BB Box never uses or removes a volume of that name that lacks those labels.

## What stays, and what goes

| Where | On `bb box rebuild` |
| --- | --- |
| `/home/box`: sign-ins, checkouts, tools BB updates, BB's machine data in `~/.bb-machines` | Stays |
| `/var/lib/docker`, on a box with Docker in it | Stays |
| Everything else: apt packages, files outside the home, `/etc` changes | Replaced by the image |

An image's own `/home/box` is a seed. Docker copies it into a new volume once, at its first mount, and never again. So keep tools in the home only when BB updates them there: Claude Code, Codex, Pi and BB's app. Put every other tool in `/usr/local`, `/opt` or an apt package, and it follows the image at each rebuild.

## Rebuild a box on a new image

```sh
bb box machines rebuild <machine>
bb box rebuild <box> --thread <thread>
```

The command stops the box and makes its container again from the image its kind names now. A box of a project's image uses that image's current build instead. When the image has no build on the backend, the replacement starts from the kind's image and runs the project's setup script and any check. BB Box makes the replacement available and reconnects its BB machine only after its startup and project checks pass. A running box starts again, and a stopped box stays stopped after any setup or marker write. The box keeps its name, its record, its size, its GPU card, its volumes and its BB machine. A box a thread is working on is refused unless you give `--force`.

For a script, add `--json`. A success prints:

```json
{ "ok": true, "box": { "id": "bx1", "name": "worker", "state": "ready" }, "image": { "from": "sha256:...", "to": "sha256:..." }, "home": true, "started": false }
```

`home` says whether the new container mounts a home volume. `started` is true when a stopped box was started and stopped again to write its identity marker. A refusal exits 1. With `--json` it prints `{ "ok": false, "code": "...", "error": "..." }`, and without it the last word of the message is the code in brackets:

| Code | Meaning |
| --- | --- |
| `home_in_container` | The box keeps its home in its container, and a rebuild would delete it. This holds with the setting on or off. Move the home into a volume first (below). It is also the code when a volume was made for the home but the box is running, or the volume lacks a file, holds an older copy of one or holds a file the home does not. |
| `volume_not_remounted` | The box keeps its home or its Docker data in a volume a new container would not mount: a home volume with another name or without the box's labels, Docker data in an unnamed volume from before BB Box named it, or Docker data while **Docker in boxes** is off now. It is also the code for a machine made with `--home` when both its container and its home volume are gone from the Docker host: the message says so, and BB Box makes nothing. Otherwise the box keeps working on its current image. Copy a home into a volume named for the box (below), or make a new box to move Docker data to a new image. |
| `no_image` | The Docker host has no image by the name the kind's image setting gives. BB Box never pulls one. |
| `in_use` | A thread is working on the box. |
| `not_found` | No such box. |
| `not_ready` | The box is not running or stopped, or its container runs although BB Box had the box stopped. |
| `unsupported` | The box's backend cannot rebuild. |
| `release_pending` | From `machines remove` only: the backend has not finished. BB Box's sweep keeps trying. |
| `failed` | The rebuild failed, or the box's project image was removed. The message says whether BB Box put the original container back. |

The command first checks everything that can refuse the rebuild, before it stops the box, so a refusal ends no work in it. It keeps the original container under `<name>-rebuilding` until the replacement passes its checks. If creation, startup, project setup or its check fails, BB Box puts the original container back with its writable layer intact. It starts again if it was running before. Both containers use the same volumes, so changes the replacement writes to a volume stay there.

Do not install an older BB Box while a rebuild is unfinished. One without this feature does not know the `-rebuilding` container. Its sweep deletes it, and with it the box's files outside the home and maybe its Docker data. When Docker is down or its disk is full, an interrupted rebuild waits for BB Box's sweep: let it finish first.

## Remove a machine

Removing a machine that has a home volume keeps the volume by default, in the panel and on the command line.

- In BB Box's panel, the remove dialog names the kept home volume and offers a separate checkbox, off by default, to delete the home volume with the machine.
- `bb box machines remove <machine>` keeps the machine's home volume and names it in the answer. Add `--delete-home` to delete it with the machine. With `--json` the answer has `"home": "kept"`, `"home": "deleted"`, `"home": "none"` (when the machine has no home volume) or `"home": "unknown"` (when BB Box could not check the volume after removal). The value reports what happened on the host, including when removing a machine that never finished starting. With `--delete-home` on a machine that has no home volume, it removes the machine and says there was none. A refusal exits 1 with a code, as above.

A machine you transferred to a thread stays yours. Its home volume is kept when that thread ends, and when you release the machine there, and the panel's release dialog and transfer text say so. The machine's container is deleted, so everything outside the volumes is lost. To delete such a volume, use `docker volume rm` as below.

Every other release deletes the home volume with the box: a thread's own box when its thread ends, and a spare replaced for a newer image.

If BB Box loses its record of a box, as when its storage is lost, the container alone cannot say for certain whose box it is. BB Box then keeps the home volume when it releases the box, also after it restores the record from the container. `bb box doctor` lists the volumes it kept, as below.

Do not delete a box's container outside BB Box, as `docker rm` and `docker container prune` do. Prune deletes every stopped container, so it takes stopped boxes, and both containers of a box whose rebuild is unfinished. Everything outside the volumes is lost. The box cannot start or be rebuilt after that. BB Box removes the box from its list an hour later and keeps its home volume. When a thread's own box is released or its thread ends before that, the volume goes with it. To put a kept home volume back into a machine, use `bb box machines add <kind> --home <box ID>` (below), or back up or copy files out of the volume.

While another container mounts the volume, such as one for a backup, Docker does not delete it. The machine then stays in `bb box list --all` as being released, and BB Box's sweep deletes the volume once it is free.

A kept volume stays until you remove it. `bb box doctor` and the backend's checks in settings list them under **Kept home volumes** as a passing check, with the sizes they have time to measure and how to attach or remove one. To remove one:

```sh
docker volume rm bbbox-<box ID>-home
```

To look inside one, mount it in a container:

```sh
docker run --rm -it --pull never --volume bbbox-<box ID>-home:/home/box <linux image> bash
```

## Put a kept home volume into a new machine

```sh
bb box machines add <kind> --home <box ID>
```

This creates a new machine of your own, with a new box ID, that mounts the existing `bbbox-<box ID>-home` volume with `volume-nocopy`, so nothing is copied, renamed or seeded. It works with **Home volume** on or off. The machine joins BB as a new machine, and earlier BB machine data in `~/.bb-machines` is set aside under `~/.bb-machines/.set-aside/`.

`--home` takes the box ID in the volume's name (`bbbox-<box ID>-home`). `bb box machines`, `bb box machines --json`, `bb box machines remove` and `bb box doctor` print the mounted or kept volume and the exact `--home` ID to use on a later attach.

If the old box's container was deleted outside BB Box and its record is still listed as `gone`, BB Box takes that record off the list with its home kept. If a live thread still holds that `gone` box, pass `--force` rather than archiving or deleting the thread (ending the thread while the record is still listed deletes the home volume); the new machine is one of your machines.

If the old box's Docker data volume still exists, BB Box mounts it when the new kind has Docker, and refuses with `volume_not_remounted` when the new box would not mount it. When more than one Docker backend holds the volume, pass `--on <backend>`.

A refusal stops before creating anything, leaves the volume untouched and exits 1 with a stable code:

| Code | Meaning |
| --- | --- |
| `not_found` | No home volume for that box ID exists on the checked backend. |
| `home_not_owned` | The volume lacks this install's `bbbox.install`, `bbbox.box` or `bbbox.home=true` labels. |
| `home_empty` | The volume is empty, so BB Box does not seed it. |
| `home_in_use` | Another container mounts the volume, a claim container exists, or a restore copy is unfinished. |
| `home_owner_mismatch` | The home directory's owner UID differs from the target image's `box` user. |
| `box_exists` | A box record using that home volume is live, stopped, acquiring, rebuilding or restoring. |
| `release_pending` | A release for a box using that home volume (including `--delete-home`) has not finished. |
| `volume_not_remounted` | A Docker data volume for that box ID exists, and the new box would not mount it. |
| `no_image` | The kind has no configured image, or the Docker host lacks that image. |
| `multiple_backends` | More than one backend holds the volume; choose one with `--on`. |
| `unreachable` | A candidate backend could not be read while checking for the volume. |
| `in_use` | A live thread still holds the gone box (pass `--force`), or a snapshot operation is unsettled. |
| `unsupported` | The kind or backend does not keep home volumes, or cannot become a BB machine. |

A failed attempt deletes only what that attempt created and never deletes the home volume or pre-existing Docker data. Removing the new machine without `--delete-home` keeps its home volume and its taken-over Docker data volume beside it (and says so in the output). Passing `--delete-home` on a machine that reached ready deletes both the mounted home and Docker data volumes by their recorded names and labels.

BB Box 0.5.0, 0.5.1 and 0.5.2 do not have `--home`. If you go back to one of them and remove a machine made with `--home`, BB Box's maintenance there deletes the old Docker data volume that the machine used. The home volume stays. To keep that Docker data, do not remove the machine until you are back on a version that has `--home`.

## Snapshots

A box with a home volume has no snapshots, restores or forks of its own. A snapshot holds the container's disk and its Docker data, and not other volumes. Back up the home as below. A fork of an older snapshot, taken before the box had a volume, is a new box and never mounts or copies another box's volume.

## Back up and restore a home volume

Stop the box first, so its files do not change while you copy them. From `bb box machines --json`, take `homeVolume` as `HOME_VOLUME` and `homeVolumeBoxId` as `HOME_BOX` (for a machine attached with `--home`, these carry the original box's volume name and box ID). Use the image the backend's `linux-image` names. Run these on the Docker host, or with `DOCKER_HOST` set to it.

```sh
bb box stop <machine> --machine
HOME_VOLUME=<homeVolume from bb box machines --json>
HOME_BOX=<homeVolumeBoxId from bb box machines --json>
IMAGE=<the linux image>
(
  umask 077
  rm -f "home-$HOME_BOX.tar.gz.new"
  docker volume inspect "$HOME_VOLUME" >/dev/null &&
  docker run --rm --user 0 --pull never --network none \
    --mount "type=volume,source=$HOME_VOLUME,target=/home/box,readonly,volume-nocopy" --entrypoint tar "$IMAGE" \
    -C /home/box --xattrs --xattrs-include='*' --acls --sparse -czpf - . > "home-$HOME_BOX.tar.gz.new" &&
    gzip -t "home-$HOME_BOX.tar.gz.new" && mv "home-$HOME_BOX.tar.gz.new" "home-$HOME_BOX.tar.gz"
)
BACKUP=$?
bb box start <machine> --machine
[ "$BACKUP" = 0 ] || { echo "The backup failed. No archive was replaced." >&2; false; }
```

A backup that fails leaves an earlier archive as it was. Checking `docker volume inspect "$HOME_VOLUME"` first stops Docker from creating a missing empty volume by mistake. The archive keeps owners, modes, access lists, extended attributes and sparse files. Only you can read it. It holds the box's BB machine data, so keep it as private as the box.

To put it back, stop the box and unpack the archive. The command unpacks it beside the home, and replaces the home only once all of it is unpacked, so the disk needs room for both. If the volume was deleted, make it first, with the home volume's own box ID (`HOME_BOX`) and labels. Take the install's ID from any of its containers' `bbbox.install` label, as below. When no container is left, set `INSTALL` to the ID that `bb box install-id` prints. A volume made with an empty ID is refused by `--home`. If you removed the machine first, leave out the commands that stop and start it, and add a new machine with `--home` once the archive is unpacked.

```sh
INSTALL=$(docker inspect --format '{{ index .Config.Labels "bbbox.install" }}' <any bb-box container>)
docker volume create --label "bbbox.install=$INSTALL" --label "bbbox.box=$HOME_BOX" --label bbbox.home=true "$HOME_VOLUME"
gzip -t "home-$HOME_BOX.tar.gz" && docker run --rm -i --user 0 --pull never --network none \
  --mount "type=volume,source=$HOME_VOLUME,target=/home/box,volume-nocopy" --entrypoint sh "$IMAGE" -c '
    set -e
    cd /home/box
    new=.bb-box-restore
    old=.bb-box-before-restore
    [ ! -e "$old" ] || { echo "An earlier restore stopped part way. Look in $old in the home for the files it had moved there, before you remove it." >&2; exit 1; }
    rm -rf "$new"
    mkdir "$new"
    trap "rm -rf $new" EXIT
    tar -C "$new" --xattrs --xattrs-include="*" --acls -xzpf -
    mkdir "$old"
    find . -mindepth 1 -maxdepth 1 ! -name "$new" ! -name "$old" -exec mv -t "$old" {} +
    find "$new" -mindepth 1 -maxdepth 1 -exec mv -t . {} +
    chown --reference="$new" .
    chmod --reference="$new" .
    rm -rf "$old"
  ' < "home-$HOME_BOX.tar.gz"
RESTORE=$?
bb box start <machine> --machine
[ "$RESTORE" = 0 ] || { echo "The restore failed." >&2; false; }
```

When the archive cannot be unpacked, such as when it is cut short or the disk fills, the command fails and the home stays as it was.

To restore before a rebuild, restore with the box stopped, then run `bb box machines rebuild <machine>`. The rebuild mounts the volume that is there.

## Move an existing box's home into a volume

A box made before the setting was on keeps its home in its container. To move it once:

1. Turn on **Home volume**, so new boxes get one.
2. Stop the box with `bb box stop <machine> --machine`.
3. Find its container and ID: `docker ps -a --filter label=bbbox.box --format '{{.Names}} {{.Label "bbbox.box"}}'`.
4. Make the volume, with the three labels from the restore above, named `bbbox-<box ID>-home`.
5. Copy the home in, as root, keeping owners, modes and file capabilities. The command empties the volume first, so a second copy brings back no file you deleted since the first. It copies nothing when a container already mounts the volume, as after a rebuild that finished, because the home is then in the volume it would empty:

   ```sh
   CONTAINER=<container>
   BOX=<box ID>
   IMAGE=<the linux image>
   if USED=$(docker ps --all --quiet --filter "volume=bbbox-$BOX-home") && [ -z "$USED" ] &&
     [ "$(docker volume inspect --format '{{ index .Labels "bbbox.box" }}' "bbbox-$BOX-home")" = "$BOX" ] &&
     [ "$(docker inspect --format '{{ index .Config.Labels "bbbox.box" }}' "$CONTAINER")" = "$BOX" ]
   then
     docker cp "$CONTAINER:/home/box/." - | docker run --rm -i --user 0 --pull never --network none \
       --volume "bbbox-$BOX-home:/to" --entrypoint sh "$IMAGE" \
       -c "find /to -mindepth 1 -delete && tar -C /to --xattrs --xattrs-include='*' -xpf -"
   else
     echo "Nothing was copied. A container mounts the volume, or the volume or the container is not labelled for box $BOX." >&2
     false
   fi
   ```

   `docker cp` leaves out access lists and other extended attributes, writes sparse files in full and cuts times to whole seconds. Few homes use them. The rebuild cannot see that they are missing, and it removes the original container. If your home needs them, save them from the running box first, such as with `getfattr` and `getfacl`.

6. With the box still stopped, run `bb box machines rebuild <machine>`. The rebuild finds the volume and compares it with the home in the container. When the volume holds the same files as that home, no fewer and no more, it mounts the volume in the new container.
7. Start the box with `bb box start <machine> --machine`. It rejoins BB as the same machine.

The rebuild refuses with `home_in_container` until the volume matches the home. A file deleted in the box since the copy is a difference too. A skipped or unfinished copy, or work done in the box after the copy, loses nothing. The message names the first files that differ. Stop the box, copy again, and rebuild. The comparison takes about as long as the copy.

## What it does not do

- It does not limit a volume's size. Boxes share the Docker host's disk.
- It does not copy a home into a snapshot, or share one between boxes.
- It does not reseed a home from a new image.
- Two BB servers with the same install ID on one Docker host are not supported. An unfinished `--delete-home` on one server can delete a home volume and its Docker data volume that the other has since reused and kept. Two servers can share an install ID when a BB data folder is copied.
- Rootless Docker kept the home volume's owners and modes through a rebuild in a virtual machine. A rebuild through a BB machine remains unmeasured. See [the results](../decisions/146-results.md).
