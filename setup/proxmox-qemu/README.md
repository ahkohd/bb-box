# Proxmox QEMU backend

This backend runs `windows-desktop` boxes as Windows 11 VMs on a Proxmox VE
host. A box is a linked clone of a template you build once, installed
unattended from your own ISO. The warm pool keeps boxes hibernated, and one of
those is ready in under 10 s. A new clone takes about a minute, sometimes
more, mostly Windows booting.

The backend shares the Proxmox LXC backend's host settings, bridge, pool, API
token and SSH key. How bb-box drives a box is in the
[architecture](../../docs/architecture.md#backends).

## Snapshots

A Windows desktop takes a snapshot of its disk while it runs. The snapshot
includes the EFI disk and the TPM state volume, and a restore puts them back
with the disk. The undo is another snapshot, on LVM-thin, Ceph RBD, BTRFS and
qcow2 disks. On ZFS, take and delete work, and restore is refused: the undo
would be a held copy, and a Windows box has no identity reset BB Box has
checked. There is no snapshot of the memory, no fork and no Keep. Linux boxes
on this backend keep the snapshots they had. The
[snapshots guide](../../docs/guide/snapshots.md#what-each-backend-offers) has
the full table.

| Path | What it does |
| --- | --- |
| `build.sh` | Builds and checks the template, on the Proxmox host as root |
| `build-linux.sh` | Builds and checks the Linux VM template, for `build.sh linux` |
| `linux/boot.sh` | Gives each Linux VM box its address at boot, and grows its disk |
| `linux/customize-vm.sh` | Sets the Linux VM template up beyond the Proxmox LXC guest scripts |
| `answer/autounattend.xml` | The answer file: disk, edition, user `box`, no setup screens |
| `answer/bb-box/firstlogon.ps1` | Runs once at the first logon and sets the VM up |
| `answer/bb-box/boot.ps1` | Gives each box its address at boot without WMI or IPv4 DAD delay |
| `answer/bb-box/logon.ps1` | Turns on browsers' full accessibility tree at each logon |
| [`../windows/check.ps1`](../windows/check.ps1) | Checks a clone of the new template over SSH, and a refresh's trial box |
| [`../windows/refresh.ps1`](../windows/refresh.ps1) | Refreshes the image in a box: Windows' updates and the pinned tools ([054](../../docs/decisions/054-windows-images-are-refreshed-in-a-box-of-the-current-build.md)) |
| [`../windows/bb-box-stream.cs`](../windows/bb-box-stream.cs) | The desktop as H.264 video, compiled in the image ([060](../../docs/decisions/060-every-desktop-streams-as-video-through-one-viewer.md)) |
| [`../windows/install-stream.ps1`](../windows/install-stream.ps1) | Installs it, with Cisco's OpenH264, from the first logon and the refresh |

## What you need

- **A Proxmox host set up for Proxmox LXC**: its settings, network and API
  token, steps 1, 2, 3 and 5 of the
  [Proxmox LXC guide](../proxmox-lxc/README.md). Its templates are not needed.
- **A Windows 11 x64 ISO, English (United States).** Download it from
  Microsoft (<https://www.microsoft.com/software-download/windows11>,
  "Download Windows 11 Disk Image"), or use the 90-day Enterprise
  evaluation. Put it in an ISO storage on the host, by default as
  `local:iso/win11.iso` (`/var/lib/vz/template/iso/win11.iso`).
- **The virtio-win drivers**, as `local:iso/virtio-win.iso`:

  ```sh
  wget -O /var/lib/vz/template/iso/virtio-win.iso \
    https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win.iso
  ```

- **A licence for each box.** By default the template installs Windows 11 Pro
  with Microsoft's generic install key, which installs without activating:
  Windows works, with a watermark and some personalisation settings locked.
  Set `BBBOX_WINDOWS_KEY` to your own key, or `BBBOX_WINDOWS_EDITION` to the
  edition your ISO and key are for. bb-box never ships Windows images.
- **About 40 GiB free** on the box storage, and internet access from the box
  bridge: the first logon downloads OpenSSH, PowerShell 7, Git, GitHub CLI,
  Cua Driver and the build tools, about 2 GB.

## Steps

### 1. Build the template

```sh
./build.sh windows 9104
```

It takes about 50 minutes, most of it Windows Setup. The VM's console in the
Proxmox UI shows how far it is. At the end it clones the new template, starts
the clone, and runs `../windows/check.ps1` in it over SSH with bb-box's key. It then
hibernates the clone and resumes it, as the warm pool does, and checks SSH
and Cua again:

```text
ok    PowerShell 7 over SSH              7.6.6
ok    UTF-8 code page                    ACP 65001, output utf-8
ok    SSH session elevated               box, elevated
...
ok    Edge page in the accessibility tree  <n> elements in <ms> ms
```

### 2. Configure bb-box

On BB Box's settings page in BB, open Proxmox QEMU's setup. Its connection,
token and SSH key, left empty, are Proxmox LXC's. Set at least:

| Field | Example | Notes |
| --- | --- | --- |
| `windows-templates` | `9104` | VMIDs of the Windows templates, separated by spaces or commas |
| `addresses` | `10.200.0.150-10.200.0.254` | box addresses: keep them apart from Proxmox LXC's |
| `vmid-first`, `vmid-last` | `9700`, `9799` | the VMIDs boxes take: keep them apart from Proxmox LXC's |

The [configuration reference](../../docs/reference/configuration.md#proxmox-qemu)
lists every field. Check tests the fields against the host; Save and turn on
saves them.

#### Memory admission and heavy VM starts

Proxmox QEMU shares one start gate per node with Proxmox LXC (decision 106).
Every start on that node, including warm and spare refills, image trial boxes,
restores (including snapshots with memory), forks, resumes and resizes, reads
the node's available memory and subtracts untouched RAM from any running heavy
VM whose uptime is under 10 minutes and that the backend's token can see (the
VMs in its pool, whoever started them; VMs outside it count only through the
memory they have already touched). Guests the gate admitted that are still
starting count in full. Containers and ballooned Linux VMs never count as held.
The remaining memory must cover the guest's memory plus the effective
`start-memory-margin-mib` (16384 MiB by default, capped at a quarter of the
node's total memory and enforced at placement as well). On Proxmox VE 9, the
gate also checks memory stalls (`pressurememorysome`) from RRD data
(`cf=AVERAGE`, 5 s timeout), cached for 60 seconds per node: the newest
completed minute's mean of Proxmox's 10-second samples (up to two minutes old,
or up to three minutes with the cache) at most `start-memory-pressure-percent`
(5%, 0 off). Readings over 3 minutes old are ignored; on an `rrddata` error, the
last good reading stays in use while under 3 minutes old and otherwise the next
poll tries again. On Proxmox VE 8 or when fields are missing, the stall rule is
skipped. When the node has swap, the gate checks free swap against
`start-swap-free-mib` (2048 MiB by default, capped at 5% of total swap, 0 off):
with a usable stall reading, low free swap holds a start only together with
short memory or stalls over the limit; without a usable stall reading, low free
swap holds a start on its own (decision 134). `bb box doctor` reports each
reading with its effective limit, notes any skipped or stale rule, warns when
stalls, short memory or swap would hold starts, and notes that per-bank (NUMA)
free memory is not read from Proxmox's API. When any holding sign is active,
the start waits and checks every 10 seconds for up to
`start-memory-wait-seconds` (600 seconds by default), showing every holding sign
on the box's progress, then fails rather than starting anyway.

Heavy VMs boot one at a time on each node: the next heavy start waits until no
running heavy VM on the node has an uptime under `heavy-start-settle-seconds`
(120 seconds by default). A VM is heavy when it is a Windows or Android VM, or
when it has `balloon` off and more than 4 GiB of memory. Containers on Proxmox
LXC do not wait for the heavy settle delay, though they still check free
memory. Among a thread's starts, the first that fits starts, in arrival order,
so a smaller guest that fits can start while a larger one waits. A refill never
starts while a thread's start is waiting. Warm and spare refills check the gate before
cloning and use a wait of 0 seconds so they retry at the next top-up.

#### Virtio balloon device and memory reclamation

BB Box enables QEMU's `virtio-balloon-pci` device (configured with
`free-page-reporting=on` by Proxmox VE 7.2 and later for Q35 machines) on Linux
VMs and Windows desktops (decision 107). Android VMs keep `balloon` off.

- **Linux VMs:** BB Box sets `balloon` equal to `memory` on acquire, resize,
  fork, image boxes and capture, and `build-linux.sh` sets it the same way on
  templates. Because `balloon` equals `memory`, Proxmox never auto-balloons
  Linux VMs; Ubuntu 24.04's kernel returns large free page blocks to the host
  through free page reporting (page cache stays until reclaimed). Ballooned
  Linux VMs allocate memory lazily and do not count as heavy in the start gate,
  though admission still checks each guest's full `memory`.
- **Windows desktops:** BB Box sets `balloon` to `windows-balloon-min-percent`
  of the box's `memory` (100% by default, whole numbers from 25 to 100), rounded
  to MiB, on acquire, warm fill, resize and image boxes. `build.sh` and template
  capture write templates with `balloon` equal to `memory`. Templates install
  `balloon.sys` and `BalloonService` (`blnsvr.exe`) from
  `virtio-win-gt-x64.msi`, so Windows binds the driver at boot and reports real
  guest memory usage to Proxmox. Windows does not return unused memory on its
  own today because upstream `virtio-win` does not yet implement free page
  reporting (`virtio-win/kvm-guest-drivers-windows` PR 1657 is open).
- **Trade-offs of lowering `windows-balloon-min-percent` below 100:** on every
  cold start without a saved state, Proxmox sets the VM's balloon target to the
  configured `balloon` value. A cold-booted Windows box therefore starts at that
  floor, and `pvestatd` adds memory back toward full RAM only while host memory
  use (total minus `MemAvailable`, which on ZFS hosts can stay high with ARC) is
  under 80%, at up to 100 MiB per 10-second cycle (about 27 minutes for 16 GiB).
  A warm VM hibernated soon after boot is claimed still near the floor. Above
  80% host memory use, Proxmox shrinks idle VMs first and then falls through to
  every ballooned VM, so it can shrink even a busy Windows box to its floor.
  While inflated, `balloon.sys` locks those pages in kernel memory, so Task
  Manager shows full installed RAM with higher in-use memory and less available
  RAM. Resetting a cold-started VM's balloon target back to full memory through
  Proxmox's monitor API (`balloon <MiB>`) requires `Sys.Modify` on `/`, which BB
  Box's pool-scoped token does not hold.
- **Start gate and hibernated warm VMs:** Windows desktops count as heavy in the
  start gate and admission checks their full `memory`. BB Box never changes a
  hibernated warm VM's hardware before resuming it.

#### Windows boxes as BB machines

A box joins BB as a machine, as a Linux box does, so threads and terminals
can use it. Set `windows-enrol` off to keep Windows boxes out of BB. It
needs:

- BB 0.45.0 or later, whose Windows installer each box runs in its desktop
  session
- Node.js 22.19 or later in the template, which `build.sh` installs: a
  template without it still works, but each box then installs it as it
  joins BB, about 11 s more
- an agent CLI in the template for `box_thread`: `build.sh` installs Claude
  Code, Codex (its complete release package, with `bin\codex.exe` and
  `bin\codex-code-mode-host.exe`) and Pi as the box user, where their own
  updaters and BB's provider CLI updates work, first on the user's `PATH`
  ([113](../../docs/decisions/113-harness-clis-are-installed-under-the-box-user-in-their-updaters-own-layouts.md)).
  `bb box tools move` moves a box made before that, in place
  ([124](../../docs/decisions/124-existing-boxes-move-their-harness-clis-in-place-when-a-person-asks.md))

A box takes about a minute to join BB, most of it BB's installer. A spare is
a BB machine already. Give `windows-desktop` a spare in Kinds, and it waits
hibernated, holding no memory, in the place of a warm box. BB's machine list
names its machine "(spare, stopped)" and shows it offline while it waits. A
box that takes it is a BB machine about 12 seconds later, and the New box
form says "ready in seconds".

A Windows box's machine is a machine of BB's manual provider, which bb-box
makes and removes with the box. Removing it from BB's machine list does not
release the box: release the box instead. "New box" in BB's new-thread
screen cannot make a Windows box (BB request 1 in the
[requests log](../../docs/bb-requests.md)).

### 3. Linux VM boxes, if you want them

The backend can also make `linux` boxes as VMs, for a kernel of their own
([057](../../docs/decisions/057-linux-boxes-can-be-proxmox-vms-for-their-own-kernel.md)).
Build their template with:

```sh
./build.sh linux 9106
```

It needs no ISO: it downloads Ubuntu 24.04's cloud image, pinned by its
SHA-256, and sets it up with the Proxmox LXC Linux template's guest scripts.
It needs about 16 GiB on the box storage. `linux/customize-vm.sh` writes
`/etc/default/grub.d/60-bb-box.cfg` to pass `no-kvmapf` on the guest kernel
command line and runs `update-grub`, so KVM asynchronous page faults stay off
across kernel updates and refreshes for `linux`, `linux-desktop` and `android`
templates. At the end it checks a clone of the new template: its address, its
disk grown, `no-kvmapf` in `/proc/cmdline`, the box user's tools, and a
hibernate and resume. `--replace` and `--keep` work as for Windows.

Then add the template's VMID to `linux-templates` in Proxmox QEMU's setup.

For `linux-desktop-cpu` boxes as VMs, build the desktop template too, and
add its VMID to `linux-desktop-templates`:

```sh
./build.sh linux-desktop 9107
```

It is the Linux template with the Proxmox LXC desktop-cpu template's
desktop, drawn by the CPU, on a 24 GiB disk. Its boxes show their desktop
through the guest's own VNC server and Selkies, as Proxmox LXC's desktops
do, not the VM's console.
A `linux` acquire chooses a VM only when it asks for one, with `on` or the
`linux-vm` kind, or when the other backends have no room.

The build also says whether KVM works in a clone, which needs the host to
allow nested virtualization. If it does, turn on `linux-kvm` too: boxes
then have `/dev/kvm`, for VMs and emulators of their own, and the
`linux-kvm` kind asks for one.

### 4. Android templates, if you want them

On a host with nested virtualization, `./build.sh android 9108` builds the
Android template: the Linux template with the Android SDK, the emulator and
a booted device for each model bb-box offers
([063](../../docs/decisions/063-device-boxes.md)). It needs your acceptance
of the Android SDK's licence first. The [Android template guide](../android/README.md)
says how. Add its VMID to `android-templates`, and turn `linux-kvm` on if
it is not. bb-box then offers android boxes, cloned from the template, once
it has read the devices the template's record lists.

## Check it worked

`build.sh`'s own check, above, runs in a clone of the new template. Then run
`bb box doctor`. Its "Image of" check for each template:

- fails when the template keeps an older contract than bb-box needs;
- warns when the template is more than 60 days old, or was built with other
  pins than this bb-box's `build.sh`;
- warns when Windows boxes join BB and the template has no Node.js 22.19 or
  later, or none of the agent CLIs;
- warns when the template's box user's password can expire, as in templates
  built before BB Box set it never to expire.

Its fix is the `build.sh windows <vmid> --replace` command. A refresh, below,
fixes the password too, in about the time Windows' updates take.

## Update

bb-box refreshes each Windows template monthly
([054](../../docs/decisions/054-windows-images-are-refreshed-in-a-box-of-the-current-build.md)),
in the nightly run of `bb box images refresh`. In a box cloned from the
template, [`../windows/refresh.ps1`](../windows/refresh.ps1) installs
Windows' updates and the tools pinned in
[`../windows/pins.json`](../windows/pins.json), then removes Windows'
superseded components and Edge's installer files, so the disk does not
fill with each month's updates
([117](../../docs/decisions/117-a-refreshed-windows-image-removes-superseded-components.md)).
The box is then made a template, a trial box of it runs `check.ps1`, and the new template takes the
old one's place under its VMID only if every check passes. The old template
stays as a rollback, at a free VMID of bb-box's range with "rollback" in its
name, until the next refresh succeeds: to go back to it, list its VMID as the
Windows template in bb-box's settings. `bb box doctor` lists each rollback,
which holds one of the range's VMIDs and box addresses meanwhile. To refresh one now, or to try a
refresh and keep the old template:

```sh
bb box images build proxmox-qemu/9104
bb box images build proxmox-qemu/9104 --try
```

For a new Windows release or a broken template, build it again from the ISO
by hand, with `--replace`:

```sh
./build.sh windows 9104 --replace
```

The new template is built and checked in another VM, and takes the old one's
place only then. Boxes cloned from the old one keep running on LVM-thin. To
change a tool's version, change its pin in `../windows/pins.json` and its
pin lines in `build.sh` (`NAME_VERSION=`, `NAME_SHA256=` and `NAME_URL=`),
which a test keeps equal. For Claude Code, Codex, Pi and gh, `npm run pins`
changes both ([tool versions and their
pins](../../docs/guide/images.md#tool-versions-and-their-pins)).

bb-box refreshes each Linux template weekly, as other Linux images
([057](../../docs/decisions/057-linux-boxes-can-be-proxmox-vms-for-their-own-kernel.md)).
In a box cloned from the template it runs the Proxmox LXC template's guest
scripts and `linux/customize-vm.sh`, with the versions a rebuild takes. The
checks, the replace and the rollback are as for Windows: to go back, list
the rollback's VMID as the Linux template. For a new Ubuntu cloud image,
change its pin lines in `build-linux.sh` (`IMAGE_RELEASE=` and
`IMAGE_SHA256=`) and build it again with `./build.sh linux 9106 --replace`.
The image must be older than the apt snapshot in
`../proxmox-lxc/template/apt-snapshot`, and the build refuses one that is
not: a newer image has libraries the snapshot's -dev packages cannot
match, which the desktop template installs.

bb-box refreshes each Android template monthly, in a box cloned from it, as
the [Android template guide](../android/README.md#update) says.

#### Rolling out a Linux VM template change on a live host

Changing `build-linux.sh` changes the prepare digest bb-box records in every
Proxmox QEMU Linux VM template (`linux`, `linux-desktop-cpu` and `android`),
so bb-box marks those templates due automatically
([085](../../docs/decisions/085-an-image-is-due-when-its-guest-folder-or-build-files-change.md)).
How you roll the change out depends on whether your VM storage allows
replacing a template while boxes from it still exist:

- **On LVM-thin storage (in-place update; running boxes can stay):** each
  linked clone owns an independent thin snapshot, so existing Linux VM boxes
  do not depend on the template's base volume and can keep running while the
  template is replaced. Use either of these:

  1. **Refresh in place through bb-box (recommended on LVM-thin):** let the
     nightly `bb box images refresh` run, or trigger each configured template
     immediately from BB's host:

     ```sh
     bb box images build proxmox-qemu/9106
     bb box images build proxmox-qemu/9107
     bb box images build proxmox-qemu/9108
     ```

     Each refresh clones the current template, runs the guest scripts and
     `linux/customize-vm.sh` (writing `/etc/default/grub.d/60-bb-box.cfg` and
     running `update-grub`), checks a trial box, replaces the template under
     the same VMID, and keeps the previous template as a rollback until the
     next refresh succeeds.

  2. **Rebuild from scratch on the Proxmox host as root:** pull the updated
     repository on the Proxmox host and run `--replace` for each Linux VM
     template you use (replacing the VMIDs with yours):

     ```sh
     cd setup/proxmox-qemu
     ./build.sh linux 9106 --replace
     ./build.sh linux-desktop 9107 --replace
     ./build.sh android 9108 --replace
     ```

     On LVM-thin, live boxes cloned from the old template keep running and do
     not need to be released.

- **On storage where linked clones depend on the template's base volume (such
  as directory storage with qcow2 disks, ZFS or Ceph RBD):** do not release
  active boxes just to replace the template in place (releasing a box deletes
  the VM and any data kept only on its disk), and do not remove an active
  template's VMID from `linux-templates` (`linux-desktop-templates`,
  `android-templates`) while any box cloned from it still exists. BB Box
  identifies an existing VM box's kind from its template VMID in that list, so
  unlisting an active Linux template VMID makes surviving boxes from it fall
  back to Windows (`windows-desktop`) and breaks commands, starts and snapshots
  on them. Both `bb box images build` / `bb box images refresh` and
  `build.sh ... --replace` also destroy the original template before placing
  the new one at the same VMID, which Proxmox refuses while any linked clone
  references the base volume (and on directory-backed qcow2 storage, a
  refresh's own build VM is a linked clone of the original template, so
  in-place refresh fails even with no user boxes running, leaving the old
  template unreplaced with its protection cleared). Instead, pause new boxes
  from the old template until its active boxes finish, then switch templates:

  1. On the Proxmox host as root, build the updated template at a free VMID
     (for example `9116`, `9117` or `9118`):

     ```sh
     cd setup/proxmox-qemu
     ./build.sh linux 9116
     ./build.sh linux-desktop 9117
     ./build.sh android 9118
     ```

  2. Keep the old VMID in `linux-templates` (`linux-desktop-templates`,
     `android-templates`) while any box cloned from it still exists. To stop
     new boxes and spares from using the old template while active boxes
     finish, turn the Proxmox QEMU backend off in BB Box's settings (its
     existing boxes keep working), or leave it on and restrict its `kinds`
     list to exclude the Linux kind you are replacing (spares of that kind are
     released automatically while active boxes keep running).
  3. Once every box cloned from the old template has finished and been
     released, replace the old VMID with the new VMID in `linux-templates`
     (`linux-desktop-templates`, `android-templates`), turn the backend (or
     its `kinds` list) back on, and delete the old template on Proxmox:
     `qm set <old-vmid> --protection 0 && qm destroy <old-vmid>`.

What else on the host needs attention after the template updates:

- **Warm and spare VMs:** retired and rebuilt from the new template
  automatically once the template's build ID tag changes.
- **Project images:** Proxmox QEMU does not pre-bake project images; each new
  box runs its project image script on top of the updated standard template.
- **Snapshots taken earlier:** keep the old disk (and, for disk-and-memory
  snapshots, the old booted kernel). Restoring an older snapshot does not add
  `no-kvmapf`; apply the steps below inside the restored box if needed.
- **Running boxes made earlier:** keep their existing disk and booted kernel.
  To turn KVM asynchronous page faults off in a Linux VM box made earlier, run
  this inside the box as the box user and restart it:

  ```sh
  sudo install -d -m 0755 /etc/default/grub.d
  sudo tee /etc/default/grub.d/60-bb-box.cfg >/dev/null <<'EOF'
  case " ${GRUB_CMDLINE_LINUX:-} " in
    *" no-kvmapf "*) ;;
    *) GRUB_CMDLINE_LINUX="${GRUB_CMDLINE_LINUX:+$GRUB_CMDLINE_LINUX }no-kvmapf" ;;
  esac
  EOF
  sudo update-grub
  sudo reboot
  ```

  After it comes back, confirm with `grep -w no-kvmapf /proc/cmdline`.

#### Turning KVM asynchronous page faults back on

- **In one Linux VM box:** remove the GRUB drop-in, regenerate the GRUB config
  and restart the box:

  ```sh
  sudo rm -f /etc/default/grub.d/60-bb-box.cfg
  sudo update-grub
  sudo reboot
  ```

  After it comes back, check that `grep -w no-kvmapf /proc/cmdline` returns
  nothing and `grep -w HYP /proc/interrupts` shows the `HYP:` hypervisor
  callback interrupt row (with `sudo modprobe msr`, reading `0x4b564d02` also
  shows bit 0 set).

- **For templates:** `build-linux.sh` fails any build whose clone lacks
  `no-kvmapf` in `/proc/cmdline`, and `bb box images refresh` /
  `bb box images build` runs `linux/customize-vm.sh` again, which writes
  `/etc/default/grub.d/60-bb-box.cfg` again. To turn the option off for
  templates:
  1. Remove the `60-bb-box.cfg` drop-in block from `linux/customize-vm.sh` (or,
     to clear it during an in-place refresh of existing templates, replace that
     block with `rm -f /etc/default/grub.d/60-bb-box.cfg && update-grub`).
  2. Remove the `no-kvmapf` check on `clone_cmdline` from `build-linux.sh`.
  3. Update the matching test in `test/proxmox-qemu.test.ts`.
  4. On LVM-thin, rebuild each template with `./build.sh <kind> <vmid> --replace`,
     or refresh it with `bb box images build proxmox-qemu/<vmid>` after step 1
     removes the drop-in. On storage where linked clones depend on the base
     volume, build under a new VMID, pause new allocations while active boxes
     from the old template finish, and switch Proxmox QEMU's template list
     once they are released, as described above.

## Remove

1. In BB, release the backend's boxes, turn the backend off and remove it on
   BB Box's settings page.
2. On the host, delete the templates:
   `qm set <vmid> --protection 0 && qm destroy <vmid>`.
3. Delete the ISOs if nothing else uses them.

The host's Proxmox LXC parts stay until you remove that backend too.

## When it goes wrong

- **INACCESSIBLE_BOOT_DEVICE on the console, in a restart loop:** Windows did
  not get the VirtIO SCSI driver. Build with `--sata`.
- **Setup stops on a screen:** the ISO is not English (United States), or the
  edition is not on it. Check `BBBOX_WINDOWS_EDITION`.
- **A box is not logged in to its desktop, and does not join BB:** in a
  template built before BB Box set the box user's password never to expire,
  the password expires 42 days after it was set, and Windows then shows its
  sign-in screen. BB Box repairs such a box as it starts: it sets the
  password never to expire and the maximum password age to unlimited, reads
  both back, then restarts Windows once, which takes about a minute. It does
  not restart a box that someone is logged in to, or one where any step
  fails: the box's status then has a Desktop line that says it is not ready
  for computer use, and why. To repair a box by hand,
  run `Set-LocalUser -Name box -PasswordNeverExpires $true; net accounts
  /maxpwage:unlimited` in it, then restart it. Refresh or rebuild the
  template, so that new boxes need no repair.
- **A box has no address:** it reads its address at each boot, from the
  SMBIOS serial bb-box gives it, and logs to `C:\bb-box\boot.log`.
- **Anything else in a build:** run it again with `--keep`, and look at the
  build VM's console and `C:\bb-box\firstlogon.log` in it:
  `qm guest exec <vmid> -- powershell -Command "Get-Content C:\bb-box\firstlogon.log"`.
  A failed build also leaves a picture of its console in `/var/tmp`, named
  after the build VM.

## What a box has

- Windows 11, not generalized: every box is a linked clone of the same
  installed Windows, so machine SIDs repeat, which matters only in a domain.
  The time zone and the VM's clock are UTC.
- User `box`, an administrator, logged on to the console automatically, with
  no lock screen, sleep, screen saver or UAC prompt. Its password is random
  per build and kept nowhere else, and never expires: the first logon sets
  that, and the machine's maximum password age to unlimited, as Windows'
  default of 42 days would stop the automatic logon. OneDrive is off by
  policy, so it does not start at sign-in or ask to back the box up.
- OpenSSH Server with PowerShell 7 as its shell, bb-box's key, and its
  firewall rule open on every network profile. SSH sessions are elevated.
- UTF-8 as the system code page.
- The VirtIO drivers and the QEMU guest agent.
- Cua Driver, started at logon in the desktop session.
- Browsers that show their whole page to Cua.
- Build tools, pinned in `build.sh`: Visual Studio Build Tools (MSVC and the
  Windows SDK), LLVM (`clang`, and libclang for `bindgen`), and Rust through
  rustup with the stable MSVC toolchain. Every new shell, SSH's included,
  finds `cargo`, `rustc` and `clang`. They take about 12 GB, and a box keeps
  about 28 GB free. DirectX apps run on WARP, Windows' software renderer, as a
  box has no GPU.
- No Windows Update, no BitLocker device encryption, and no hibernation
  inside the guest: Proxmox hibernates boxes from outside.
