# 146. A Docker box can keep its home in a volume and be rebuilt on a new image

Status: Proposed, 20 December 2026

Extends: [041](041-every-linux-box-has-docker.md), [113](113-harness-clis-are-installed-under-the-box-user-in-their-updaters-own-layouts.md), [125](125-the-box-users-npm-global-packages-have-a-folder-of-their-own.md), [136](136-nested-bubblewrap-on-docker-uses-two-explicit-profiles.md)

Partly superseded by [147](147-a-rebuild-keeps-the-original-until-the-replacement-is-checked.md) on when a replacement is ready and how a rebuild rolls back, by [148](148-a-box-whose-record-was-lost-keeps-its-home.md) on the home of a box whose record was lost (2), by [150](150-a-standard-image-under-another-name-stays-bb-boxs.md) on what a custom image is (8), and by [152](152-a-kept-home-volume-can-be-attached-to-a-new-machine.md) on reusing box IDs and reattaching a kept home volume.

## Context

A Docker box keeps everything in its container's writable layer, apart from the
volume that holds a privileged box's Docker data. That covers the tools the
agents install, their sign-ins, checkouts, BB's machine identity in
`~/.bb-machines` and, for a box that uses a development engine, its client
certificate. Making the container again loses all of it. The image is the only
way to change a box's tools, so an operator who wants the image to carry the
tools and a volume to carry the state has no setting for it. Docker's
`mounts` are rejected by the draft's validation, and the backend has no volume
field.

Three things already exist:

- A privileged box has a volume for `/var/lib/docker`, named after its
  container, labelled `bbbox.volume-of` and removed with the box.
- A snapshot restore makes a new container under a new name and swaps it in for
  the box, which keeps its ID. Nothing makes a container again from an image.
- A refresh builds a new image and moves its tag, so new boxes use it. Existing
  boxes keep the container they have.

## Decision

### 1. A boolean field, a name from the box ID, three labels

The Docker backend gets `home-volume`, a boolean that is off by default. A
name template would add a way to collide two boxes' volumes and a way to
reach a volume that is not bb-box's, for no use that a derived name lacks.

When it is on, each box made after that gets a named volume mounted at
`/home/box`. Boxes made before keep their container as it is until it is
rebuilt (4). The volume is:

- named `bbbox-<box ID>-home`, from the box ID and not the container's name, so
  it is the same after a restore or a rebuild, which change the name;
- labelled `bbbox.install=<install>`, `bbbox.box=<box ID>` and
  `bbbox.home=true`.

It carries neither `bbbox.volume-of` nor the labels of snapshot volumes, so the
sweep that removes orphan Docker-data volumes and the snapshot code never take
it. A volume of that name without the install and box labels is refused, as
a Docker-data volume of another name is: bb-box does not use or remove a
volume it did not make.

Image boxes, which capture an image (049), never get one: the captured image
must carry the home.

### 2. A machine's volume is kept on release, any other box's goes with it

`bb box machines remove` keeps the home volume, and `bb box machines remove
--delete-home` deletes it. A machine transferred to a thread is still the
user's, so its volume is kept too, when that thread ends or the user releases
the machine there. Every other release deletes it with the box: a thread's own
box ending, a spare replaced for a newer image, a failed acquire, a
sweep. Those happen without a person asking and often. Keeping a volume at each
would leak one for every spare the nightly refresh replaces.

A machine is the box whose release only a person asks for, and whose home holds
the sign-ins and checkouts the person would grieve. Core passes `home: "keep" |
"delete"` in the release hooks, a generic word for storage that outlives the
guest. It is also `keep` when the sweep drops the record of a thread's own box
that died, as after `docker container prune`: its thread is still open, and
nobody asked for the home to go. `keep` is set for every release of a user's machine without
`--delete-home`, whoever holds it, also when the sweep releases a container
whose record was lost. It is set too when core releases one guest of a box that
lives on, as after a restore. A
backend that does not read it deletes, as today. The Docker backend then leaves
a volume that has the box's label, and `#removeLabelledVolumes` skips it.

When a volume cannot be deleted, as while another container mounts it, the box
stays in the list as being released, and each sweep tries again, though its
container is gone.

A spare whose container has a home volume when the setting is off, or none when
it is on, does not match the settings: no box is made from it, and it is
replaced.

A kept volume is not removed by maintenance, and bb-box never reattaches it to
another box: box IDs are not reused, so it is for recovery by hand. `bb box
doctor` lists them under **Kept home volumes**, and gives the `docker volume rm`
command. One Docker call lists the volumes no container uses. It measures their
sizes last, in the time the other checks leave, and names every volume whether
or not it has a size for it. `bb box forget`, which applies only to boxes whose
backend has left the settings, leaves the volume as it does the container. The
setup guide's Remove section lists it with
`docker volume ls --filter label=bbbox.home`.

### 3. The image's home is a seed, and the tools BB updates live there by design

Docker copies an image's folder into a named volume only when the volume is
empty, at the first mount. It never copies again, so after an image changes,
whatever it holds in `/home/box` is hidden by the volume's older copy.

Today the image puts these in `/home/box`: Claude Code, Codex and Pi, in
`~/.local`, `~/.codex/packages` and `~/.npm-global`; BB's app in
`~/.bb-machines/<server>/npm`; and the box user's dotfiles. The first group is
there on purpose (113, 125): BB updates each tool in place as the box user, and
the doctor fails an image whose `claude`, `codex` or `pi` runs from outside the
home. So the rule for images is:

- **The home is a seed.** What the image holds there is copied once, to a
  volume's first mount. Nothing there changes with the image after that.
- **Tools that BB updates stay in the home.** The three agent CLIs and BB's
  app are updated in the volume by BB's own updaters, and by `bb box tools move`
  for an older layout. An image that pins a newer version does not change a
  box that has a volume.
- **Every other tool goes outside the home**: `/usr/local`, `/opt` or apt. It
  follows the image at each rebuild.
- **An image puts nothing else in the home** that it expects to change later.

This needs no change to the standard images. The setup guide says the rule, and
a custom image follows it. A test reads the image's build scripts and fails when
one writes to `/home/box` outside the folders above.

Reseeding a volume is out of scope.

### 4. A box is rebuilt in place, with the same ref, volumes and identity

Nothing makes a container again today, and a restore needs a snapshot, which a
box with a home volume cannot have (5). So:

- `bb box rebuild <box>` and `bb box machines rebuild <machine>` are new. They
  refuse a box a thread is working on unless `--force`, as release does.
- Core stops the box, calls a new backend method `rebuild`, then starts the
  box as any start does and writes the identity marker again, the one acquire
  writes when the box is ready, so a fork of the rebuilt box is safe. A new
  container has no marker, and its first boot finds nothing to compare, so it
  keeps `~/.bb-machines` as it is. A box that was stopped is started to write
  the marker and stopped again, and the result says so.
- The backend first checks everything that can refuse the rebuild: the
  configured image exists, and a new container would mount the box's home and
  its Docker data. Core does this before it stops the box, so a refusal ends no
  work in it. The backend then renames the old container to
  `<name>-rebuilding` and makes a new one under the **same name**, from that
  image and the current settings
  (network, privileged, the two sandbox profiles, LXCFS), with the same cores,
  memory and GPU card. The box's ref is unchanged, so its record, its thread and
  its BB machine are untouched, and the box rejoins BB as the same machine: its
  `host-id` and `auth.json` are in the volume, and the enrolment keeps the
  machine the box's record names.
- The old container is removed only once the new one exists. Until then it
  holds the box's volumes, so no sweep can remove them, even when BB Box
  restarts or the rebuild is cut short. If the new container cannot be made,
  the old one gets its name back. A box whose container is missing while a
  parked one exists gets the parked one back the next time BB Box reads its
  power state or rebuilds it. The sweep never lists a parked container as a
  guest, and a release removes it with the box.
- The container's own volumes are not removed: the `/var/lib/docker` volume is
  named after the container, so it is attached again, and the home volume is
  named after the box. A box made before the Docker data volume had a name keeps
  its Docker data in an anonymous volume, which a new container would not mount,
  so the rebuild refuses it with the code `volume_not_remounted`. It refuses
  a box with a Docker data volume the same way while `privileged` is off, and a
  container whose home is a volume with another name, or one without the box's
  labels, since a new container mounts only the box's own home volume.
- Everything else in the old writable layer is gone. That is the point, and the
  command's help and the guide say it: packages installed with apt, files
  outside `/home/box` and `/var/lib/docker`, and the identity marker, which
  core writes again.
- A box of a project's image is rebuilt from that image's current build, not
  the build it was made from. When the image has no build on the backend, core
  rebuilds it from the kind's image, starts it and runs the image's script
  again, as acquire does.
- The home volume is mounted when the field is on, or when the old container
  had one, so turning the field off never hides a home.
- The rebuild refuses, whatever `home-volume` says, when the old container has
  no home volume and no volume labelled as the box's home exists. Its home is
  then in the
  container, and the rebuild removes the container. Mounting an empty volume
  would hide it, and mounting none would lose it. So a box that keeps its home
  in its container cannot be rebuilt until its home is in a volume (section
  7). Its error code is `home_in_container`.
- When the old container's home is in the container and a volume labelled as
  its home exists, the move may be unfinished, or the box may have run since the
  copy. So the box must be stopped, and the backend compares the container's
  home with the volume, with `tar --diff`, before it changes anything. A file
  that is missing from the volume or differs refuses the rebuild with
  `home_in_container` and names the first ones. So does a file that only the
  volume holds, such as one deleted in the box after an earlier copy. The
  comparison reads the whole home once, through BB's server as the copy did.
- The new container's mounts are decided by the image it is made from. A GPU
  desktop has Docker data only when that image's `bbbox.gpu-bus-id` label says
  so, read from the target image and not from what the backend last saw. After
  the container is made, the backend checks its image and its volumes, and puts
  the original back when either differs.
- Core does not stop a box it records as stopped. So the backend looks at the
  original container after it has parked it, and refuses with `not_ready` when
  it runs, as two containers would write the same volumes.
- A refusal, or a new container that cannot be made, leaves a running box
  running on its old container. When the new container is made but
  does not start, core makes the container again from the old image, starts it,
  writes its marker and reports the error code `failed`, with the home as it
  was. Real Docker showed that both were missing from the first version.
- The backend's step is safe to run again: when the container is already gone,
  it makes one from the box's record and the recorded GPU in the guest's data.
  Core rebuilds only a running or stopped box, so a box whose container was
  deleted outside bb-box is not recovered this way.

### 5. A box with a home volume has no snapshots, and no fork or spare ever shares one

The snapshot engine already refuses any writable volume other than
`/var/lib/docker` (`mountRefusal`). That stands for `/home/box`: a snapshot of
a box with a home volume is refused, with words that name the home volume. It
holds the disk and Docker data only. This also refuses forks and restores of
such a box, which need a snapshot of it.

A volume is never shared or copied, by construction:

- Its name comes from one box ID, and forks, restores onto another box, and
  spares are other boxes with other IDs.
- A container made from a snapshot, a restore or a fork never mounts a home
  volume, even with the field on. The snapshot's image holds the home, and a
  volume over it would hide it.
- A restore onto a box that has a home volume is refused for the same reason,
  as the old container's volume would be hidden by the restored layer.
- A spare is an ordinary box with its own volume. When a thread claims it,
  relabelling changes names and owner, not the ID, so the volume stays. When
  the sweep replaces a spare, the release deletes its volume (2).
- The identity reset does the rest: a guest that finds a clone's marker
  removes the BB machine data, as it does from the writable layer today.

Copying a home volume into a snapshot, as the Docker-data volume is, is out of
scope. It is the work for a later record, and the one reason to take it up is
a fork of a box that has a home volume.

### 6. The existing fields

| Setting | Effect |
| --- | --- |
| `privileged` on or off | None. A privileged box has both volumes. |
| AppArmor and seccomp profiles | None. A volume is mounted before the profile confines the process. The required probe runs in a fresh container from the image, so it does not see the volume. |
| LXCFS | None. Its binds are other mounts. |
| Rootless Docker | The volume is seeded with the image's owner for the box user, in the user namespace. |
| SSH and `bb:` hosts | The volume is made through the same `docker` CLI on that daemon's host and lives there. Labels tell installs apart. |
| `gpus` | None. A rebuild keeps the card. |
| Boxes' disk limits | None. There is still no disk size: a volume shares the host's disk. The guide says so. |

### 7. Moving an existing box's home into a volume

A manual procedure, in the setup guide, on the Docker host:

1. Stop the box with `bb box stop`.
2. Read its box ID from its `bbbox.box` label.
3. Make the volume `bbbox-<box ID>-home` with the three labels in section 1.
4. Copy the home in: `docker cp <container>:/home/box/. -` piped to `tar -x -p`
   in a one-off container of the box's image, running as root, with the volume
   mounted at `/to`.
5. Set `home-volume` on and run `bb box machines rebuild <machine>`.

The rebuild's refusal in section 4 stops anyone from skipping steps 3 and 4.
The copy keeps owners and modes, `~/.bb-machines` with the machine's identity
included.

### 8. A custom image built on a standard one is not BB Box's

A custom image is how an operator puts tools in the image, so BB Box must not
rebuild over it. `build.sh` labels each image it builds with `bbbox.built-as`,
the image's name. That is `--tag`'s name when it has one, or `--built-as` for a
caller whose tag is only temporary, such as a refresh.

A configured image is not BB Box's only when its label names another image. It
is then never rebuilt, retagged or judged by age, and the doctor checks the
labels every image keeps. An image with no label is BB Box's, whatever its
name: an image `build.sh` built before the label, under a name of the
operator's own, cannot be told from a custom one, and it keeps the refresh and
checks it had.

A project's baked image is current while the build it was made on is. A custom
image inherits its record from the standard one, so two builds of it have the
same record. Its build is the record's build ID with the image ID added, and a
new custom build makes the baked images due.

## Consequences

- With the field off, nothing changes for an existing install.
- A box with a home volume survives a rebuild on a new image, with its
  sign-ins, checkouts and BB machine. Its tools that BB updates are not
  updated by the image, and the doctor does not say so. A person sees them
  updated through BB.
- A machine removed without `--delete-home` leaves its volume, sized like the
  home, until someone removes it. The doctor says how much.
- A box with a home volume cannot be snapshotted, restored or forked. It can
  be rebuilt. A person who needs a snapshot of such a box has none yet.
- `rebuild` is a new backend method that other backends may add. The core does
  not name Docker. A backend without it refuses with its name.
- Measured on a real rootful Docker 29 host over SSH (see
  [146-results](146-results.md)): the mount format, ownership, the nested
  Bubblewrap probe with a volume at `/home/box`, a rebuild with the home and
  marker kept, the fall back to the old image, each refusal, the move of a home
  into a volume, and a kept and a deleted volume. Not measured: rootless
  ownership, and a rebuild through a BB machine.

## Tests

Each fails when its change is reverted. All run against the Docker fakes, which
gain volumes that hold files, so a test can see a file survive a rebuild.

1. Config: `home-volume` parses, is off by default, and a value that is not a
   boolean is a problem. `npm run reference` lists the field.
2. Create arguments: `--volume bbbox-<id>-home:/home/box` with the field on,
   none with it off, none for an image box, none for a container made from a
   snapshot or fork.
3. Acquire: the volume is made once with the three labels; a second acquire of
   the same box reuses it; a same-named volume without the labels is refused
   and not removed.
4. A failed acquire leaves no home volume. (It does not keep one that existed
   before: the box never became ready, and no box ID is made twice.)
5. Release: a thread box's, a spare's and a failed acquire's volume go with the
   box.
6. `bb box machines remove` keeps the volume, `--delete-home` removes it, and a
   second box's volume is never touched.
7. Rebuild: the new container has the configured image's current ID, the same
   name and labels, the same cores, memory and card, the home volume with a
   file written before, the Docker-data volume, and none of the old writable
   layer's files. With the identity reset on, the new container gets its
   marker, and its first boot keeps the BB machine's files in the volume.
8. Rebuild refuses, with a stable error code: a box in use without `--force`;
   a box whose home is in its container, with the field on or off; a missing
   image, with the container left untouched; a backend without `rebuild`.
9. Rebuild with the field off mounts a home volume the old container had, and
   after the container was lost between its removal and creation it makes
   one again.
10. Snapshots: a take on a box with a home volume is refused; a restore onto
    one is refused; a fork of an older snapshot with the field on mounts no
    volume.
11. Doctor: the **Kept home volumes** check lists a kept volume with its size
    and does not list one a box holds.
12. The image build scripts write nothing to `/home/box` outside the seed
    folders (3).
13. Ownership of images (8): `build.sh` labels an image with `--tag`'s name, or
    `--built-as`'s; a refresh and every builder with a temporary tag give the
    final name; an image labelled with another name is left alone; an unlabelled
    one is refreshed and judged.
14. Doctor with many kept volumes: one listing call, every volume named, sizes
    only in the time left, and no later check skipped for them.
