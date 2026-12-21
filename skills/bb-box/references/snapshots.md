# Snapshots and fork

Where a box's backend takes them (`box_status` and `box_list` say), a
snapshot keeps a box's disk, or with `memory` its running apps too, so you
can put the box back to it. A Windows desktop on Proxmox QEMU snapshots its
disk while it runs, including the EFI and TPM state volumes, and restores in
place with an undo on LVM-thin, Ceph RBD, BTRFS and qcow2. It takes no
memory snapshot. Fork and Keep refuse, because a Windows box has no identity
reset BB Box has checked. On ZFS, take and delete work, and restore refuses
for that reason.

A Windows desktop on arm64, on Tart, snapshots its disk only once Windows
has shut down: a take shuts Windows down and starts it again, in about
20 s, which closes its apps and loses work they have not saved. A
take of a stopped box leaves it stopped. A restore boots Windows afresh,
with an undo. Fork and Keep refuse: Windows has no identity reset. A
restore refuses when the Windows image build the snapshot stands on is gone.
An image refresh keeps every build a box or a snapshot stands on.

An Android box on Proxmox QEMU snapshots its whole VM disk while running,
including Android data and Linux host files. Restore uses a snapshot undo
on LVM-thin, Ceph RBD, BTRFS and qcow2; ZFS refuses restore. Memory, fork
and Keep are refused because memory restore and identity reset are unproved.

An iOS box with `dedicated` on Tart snapshots its whole macOS VM with its
memory, so a restore brings its device back booted, with the device, apps
and data it had when the snapshot was taken. A fork boots the device
afresh. A shared iOS box takes no snapshots: it has no VM of its own.

A box on the SSH host pool takes no snapshots yet. A take is refused with
its machine's own reason, such as its box homes being on a filesystem that
neither clones nor snapshots. A take on that box is refused the same way
until its machine changes.

BB Box starts an Android model cold when its unsaved marker is present. A snapshot taken while that model runs keeps the marker, as does an undo taken after a hard stop. A clean emulator save removes the marker, so a matching quick-boot save can still load after a host restart. New boxes can use the image's quick-boot saves. adb commands work once Android has finished booting.

- A snapshot from `box_snapshot` is the way back from a change that cannot
  be undone otherwise: a migration, an upgrade, a deletion, or a change to
  the system. Snapshots are taken before such changes or when the person
  asks, never on a schedule of the agent's own.
- A take can pause the box: nothing in it runs until the take is done.
  `box_snapshot` with `check` says whether a take pauses the box and for
  about how long. A pause of more than a few seconds, such as a
  large Docker box's, is one the person notices. Docker, microsandbox, Tart's
  macOS VMs, including iOS boxes with `dedicated`, and Proxmox all pause a
  box that runs. The take's answer says
  how long it paused the box, or that its backend cannot measure it, as
  Proxmox cannot.
- `box_restore` undoes an attempt that went wrong, as a whole. BB Box
  always takes an undo first, named "before the restore at 11:02", and a
  restore to it undoes the restore. On ZFS, a Proxmox
  LXC box restores only its newest snapshot, and its undo is a full copy
  of the stopped box. Restoring that undo moves the box to a new guest
  with the same identity, and its other snapshots then fork only.
- A restore cut short by a Proxmox node's restart, or one whose rollback
  BB Box cannot be sure of, fails saying the box's disk may be
  part-restored. BB Box does not roll it back again on its own, and leaves
  the box stopped, stopping it first if its node started it. Starting it,
  restoring it to a snapshot again and releasing it are the person's call,
  not the agent's. A new restore first takes a fresh undo, of
  the part-restored disk; the failed restore's undo holds the disk as it
  was before.
- If Proxmox left the guest locked, a new restore is refused with the
  commands to run on the node, such as `pct unlock 214`, and on LVM-thin
  how to make the box's volume again first. Only root on the node can run
  them, and no tool does.
- A restore stays open, with the box held, while BB Box cannot stop the
  box or read whether it runs. BB Box tries to stop it at each sweep,
  never rolls it back then, and ends the restore failed only once the box
  reads as stopped. The person can release the box.
- `box_snapshots` lists what you may see of a box's snapshots. `box_snapshot_delete`
  deletes your own. A box holds 5 unless the person set otherwise; when you take one
  past that, BB Box deletes the oldest one an agent of this thread took.
  You cannot delete or restore a kept snapshot. You delete only those an
  agent of this thread took; on a box you run on, you see only those.
- Only the person keeps a snapshot, so that it outlives the box's
  release; no tool keeps one. The person keeps one on the box's page or the
  Snapshots tab.
- To try two things from one set-up state, fork the box with `box_fork`:
  a new box of this thread from one of its snapshots, or from the box now.
  The fork has the snapshot's files and its own BB machine, address and
  keys; everything else on the disk comes with it. Only a snapshot taken
  with a working identity reset forks, and only from a box of this thread
  that you do not run on.
- A refusal that holds only for now, such as a host's storage too full or a
  backup running, says so.
- When Settings turn agents' restores off, `box_restore` asks for a yes
  in the thread with a form and answers at once. The result comes to the
  thread as a message once the person answers.
- A box threads run on, the box your thread runs on or one of the person's
  machines, is not restored for now: BB Box says so. When that changes, it
  too goes through the form, and on the box your thread runs on, nothing
  you do after asking survives the restore: your session there goes back
  too.
- Never answer one of BB Box's forms yourself, with `bb thread
  interactions` or any other way. Only the person answers them.

## Provider details

- Docker snapshots pause the box while copying its disk and Docker data, for about as long as `box_snapshot` with `check` says. They hold no memory or running programs. Take, list, delete, restore and fork are available, and the person can keep one: it stays on the box's Docker engine after the release, until its date. A restore makes a new container with the box's ID and name, after an undo, and deletes the old one once the new one runs. A fork is a new container with the fork's own ID, from a snapshot taken with identity reset version 7, or 9 for a desktop, of a box made from an image built with the fork hold, and it has no GPU. Nothing in a fork runs, not even its inner Docker or its desktop, until BB Box's check passes. Release deletes the snapshots nobody kept. Other writable mounts are refused before pausing. A box with a home volume at `/home/box` (the Docker backend's `home-volume` setting) has no snapshot or restore of its own, and a fork of an older snapshot never mounts a volume. Only a person rebuilds such a box onto a new image, with `bb box rebuild`, which keeps its home and BB machine.
- Linux boxes on Hetzner Cloud and Namespace take snapshots as Docker boxes do, on the box's host or machine. Hetzner Cloud forks on the same host, and refuses a fork the host has no room for before it makes anything. Namespace does not fork, and refuses a take or restore its machine would end before. Neither keeps a snapshot past the box's release: a release deletes them, and a Namespace machine's deadline ends them. A Namespace box whose container stopped keeps its machine, and its cost, until it is released.
- A snapshot whose price BB Box does not know shows it as unknown. There, `box_snapshot` and the undo before `box_restore` are refused for an agent, with that fact.

Docker snapshots allow LXCFS mounts and leave their contents out. A crash during
a take can leave the box paused for several minutes until maintenance recovers it.
