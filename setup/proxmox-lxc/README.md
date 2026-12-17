# Proxmox LXC backend

This backend runs boxes as unprivileged LXC containers on a Proxmox VE host.
A box is a linked clone of a CT template that you build once. There are four
templates:

- **Linux**: Ubuntu 24.04 with development tools, agent CLIs and Docker.
- **GPU desktop**: the same, plus an XFCE desktop on an NVIDIA GPU, streamed
  over VNC, with Chrome and Cua Driver for computer use. Each carries one
  GPU.
- **CPU desktop**: the desktop with no GPU, drawn by the CPU.
- **Wayland desktop**: a Sway desktop on Wayland, drawn by the CPU, on
  Ubuntu 26.04, whose Sway and wayvnc carry the box's own pointer shapes.

bb-box drives the host through the Proxmox API with a token of its own, and
reaches inside boxes over SSH and VNC. A new box takes a few seconds; a warm
box or a spare is ready at once. How bb-box drives a box is in the
[architecture](../../docs/architecture.md#backends).

| Path | What it does |
| --- | --- |
| `host/bb-box.env.example` | Example settings for every script here |
| `host/setup-host.sh` | Kernel modules for Docker and TUN in boxes, NVIDIA device nodes at boot |
| `host/setup-network.sh` | The box bridge, NAT and a unit that keeps them up |
| `host/setup-token.sh` | Pool, user, role, API token and ACLs for bb-box |
| `host/setup-gpu-report.sh` | With GPU desktops: the host's report of each GPU's free memory, which bb-box reads |
| `host/setup-gpu.sh` | Installs, upgrades and removes the GPU helper, `bb-box-gpu`, which gives each box its card. It writes the report in the timer's place |
| `template/build.sh` | Builds the templates |
| `test/smoke.sh` | Clones, starts, checks and deletes a box with bb-box's token |

## What you need

- Proxmox VE 8 or 9, and root on the host. The scripts use `pct`, `pveum`,
  `pveam`, `nft`, `ifupdown2`, `curl`, `jq` and `python3`.
- Storage that supports linked clones for containers: LVM-thin, ZFS or Ceph
  RBD, not a plain directory.
- Internet access from the host while templates build.
- For GPU desktops: an NVIDIA GPU with NVIDIA's driver loaded on the host,
  with `nvidia-modprobe` and `nvidia-smi`. Desktops share the GPU with
  anything else on the host. Without a GPU, build CPU desktops instead.
- A route from the machine that runs BB to the boxes' subnet (step 3).

## Steps

### 1. Settings

```sh
mkdir -p /etc/bb-box
cp host/bb-box.env.example /etc/bb-box/bb-box.env
```

Edit `/etc/bb-box/bb-box.env`. The example lists every setting with its
default. Check at least:

- `BBBOX_BRIDGE` and `BBBOX_GATEWAY_CIDR`: a bridge name and a subnet that
  are free on your host and network. Boxes get addresses in this subnet.
- `BBBOX_STORAGE`: storage with linked clones.
- `BBBOX_BB_URL`: your BB server's URL. Templates then carry BB's app for the
  box user, so a box joins BB faster. Boxes must be able to reach this URL.

A setting in the environment wins over the file, for example
`BBBOX_BUILD_ADDRESS=10.200.0.3 template/build.sh ...` for a second build at
the same time.

### 2. Host prerequisites

```sh
host/setup-host.sh
```

- An unprivileged container cannot load kernel modules. So the modules
  Docker needs in boxes, and `tun` for each template's TUN device, load at
  every boot from `/etc/modules-load.d/bb-box.conf`.
- With an NVIDIA driver, `bb-box-nvidia-devices.service` makes every NVIDIA
  device node at boot. Without it, `/dev/nvidia-uvm*` appear only on first
  CUDA use, and a desktop box fails to start. The script lists each GPU's PCI
  address, which a desktop template needs.

### 3. Network

```sh
host/setup-network.sh
```

Boxes live on a bridge with no physical port. The host has the gateway
address on it, routes the subnet, and masquerades boxes out of every other
interface. Nothing is filtered: a box reaches what the host reaches, as the
host's address.

The script:

- adds the bridge to `/etc/network/interfaces`, after a backup in
  `/root/bb-box/backup`, and brings it up. Proxmox's network API reads only
  that file. It refuses to change a different bridge of the same name;
- turns on IPv4 forwarding (`/etc/sysctl.d/90-bb-box.conf`);
- writes the nft table `ip bbbox` to `/etc/bb-box/network.nft`: masquerade,
  TCP MSS clamping for VPNs with a small MTU, and any `BBBOX_DNAT` rules;
- installs `bb-box-network.service` (at boot) and `bb-box-network.timer`
  (every 30 s), which run `bb-box-network repair`. It brings back a missing
  bridge or table, and never takes anything down. To take the network down
  on purpose, stop the timer first.

bb-box sets each box's address before it starts, so there is no DHCP. DNS in
boxes uses `BBBOX_DNS`, which the templates carry.

#### Reaching boxes

bb-box reaches boxes by address, over SSH (port 22) and VNC (port 5900). On
the machine that runs BB, and any other that should reach boxes, add a route
to the box subnet through the host, for example with the host's LAN address
`192.0.2.10`:

```sh
ip route replace 10.200.0.0/24 via 192.0.2.10
```

To keep it on a machine with systemd-networkd, add a drop-in for its
interface, such as `/etc/systemd/network/eth0.network.d/bb-box.conf`:

```ini
[Route]
Destination=10.200.0.0/24
Gateway=192.0.2.10
```

A static route on your LAN router covers every LAN machine at once. On a VPN
such as Tailscale, advertise the subnet from the host, keeping any routes it
advertises already, and approve it.

#### Names that resolve to the host

A name boxes need, such as your BB server's, may resolve to one of the
host's own addresses whose port forward matches only traffic from elsewhere,
such as a VPN address. Boxes then get no answer. Add a DNAT rule for boxes:

```sh
BBBOX_DNAT="198.51.100.1:443=192.0.2.20"   # the host's VPN address -> the real server
```

### 4. Templates

Build the Linux template, then the desktops you want. Each build takes 5 to
10 minutes, mostly downloads.

```sh
template/build.sh linux 9100
template/build.sh desktop 9101                                # every card, through the GPU helper
template/build.sh desktop 9103 --cpu                          # no GPU
template/build.sh desktop 9105 --cpu --wayland                # Wayland, no GPU
```

On a host without the GPU helper, give each desktop template one card's
device lines instead:

```sh
template/build.sh desktop 9101 --gpu 0000:01:00.0
template/build.sh copy-desktop 9101 9102 --gpu 0000:02:00.0   # a second GPU
```

- `build.sh` makes a CT from Proxmox's Ubuntu 24.04 template, or for
  `--wayland` its 26.04 template (`BBBOX_OS_TEMPLATE_WAYLAND`), customises it,
  boots it once and runs its checks as the box user. It then cleans it,
  makes it a template in `BBBOX_POOL` and protects it.
- On a host with an NVIDIA driver, `linux` and `desktop` install NVIDIA's
  userspace for exactly that driver, with no kernel modules, so the host's
  GPU helper can give their boxes a card (071). It adds about 1.4 GB to the
  template, which linked clones share. `--cpu` leaves it out. In a box with no
  card, `bb-box-nvidia-drivers.service` hides NVIDIA's EGL and Vulkan
  drivers from their loaders at each boot, as they would otherwise crash
  EGL's GBM platform and slow every Vulkan program, and shows them again
  once the box has a card. NVIDIA's GBM platform is shown only with a DRM
  render node, which a server's card does not have. In a box,
  `bb-box-nvidia-drivers --check` prints each of those files' state and
  changes nothing. Both templates install the userspace with
  `guest/nvidia-userspace.sh <build-dir>`, as root in the build CT, which
  prints the version it installed. `build.sh` asks for it with `LINUX_GPU=nvidia`
  in the build's `build.env` for a Linux template, `none` by default, and
  fetches the installer with `fetch-artifacts.sh <dir> linux-nvidia`: the
  Linux artifacts and NVIDIA's installer for the host's driver. A refresh
  of the Linux template, each night or with `bb box images build`, does the
  same in a box of it: in a container whose host has an NVIDIA driver it
  builds with `LINUX_GPU=nvidia`, so the template gets that driver's
  userspace and its record the version, even if it was built with `--cpu`;
  in a VM, on arm64 or on a host with no driver it builds as before. A GPU
  desktop template's refresh installs the userspace as `build.sh desktop`
  does.
- `desktop` gives the template no device lines: the GPU helper gives each
  box its card, and a box with none draws on the CPU, with x264 video. List
  it in bb-box's GPU desktop templates by its VMID alone. `--gpu` gives the
  template one card's device lines, for a host without the helper; list it
  with that GPU's ID.
- Only root can give a container device nodes or features, and a clone copies
  them, so bb-box's token never needs those rights.
- `copy-desktop` makes a full copy of a desktop template with another GPU's
  device lines, to spread desktops across GPUs on a host without the helper.
- `desktop --cpu` makes a desktop with no GPU device nodes and no NVIDIA
  userspace. A host without an NVIDIA driver gets it without `--cpu`. A GPU
  host can offer CPU desktops with it, without using GPU memory.
- Each build trims its CT's file system (`pct fstrim`) before it becomes a
  template, so the template does not keep the blocks of files the build
  deleted, such as NVIDIA's 400 MB installer.
- `desktop --cpu --wayland` makes the Wayland desktop (048).

Every template gets `/dev/net/tun`, so its boxes can run Tailscale and other
VPNs (050). Its check confirms the device opens.

Every download is checked against a pinned SHA-256, and kept in
`/var/cache/bb-box/artifacts`:

- `template/apt-snapshot`: the Ubuntu archive snapshot each build installs
  from, so builds repeat. Every step that installs Ubuntu's packages
  through bb-box's apt helper, in every image, downloads them first, then
  installs them from the cache. A download is tried again only when the
  archive did not serve it: an HTTP 5xx or 429, a connection refused, reset
  or timed out, a temporary failure to resolve the archive's name, or a
  half-served file whose hash does not match. A download that is still
  arriving is never stopped, however slow: apt itself ends one that sends
  nothing for 30 s, which counts as a connection timed out. It waits 30,
  60, 90 and 120 s between tries, and tries again for at most 10 minutes
  after the first failure. Then it fails with the archive's errors and the
  time it took: build again later. Any other error, such as an unknown package,
  unmet dependencies, a held package or a broken apt setting, fails at once
  with apt's own message. The two scripts that call `apt-get` themselves,
  Android's build-tree server and Docker on WSL, are not retried;
- `template/pins.json`: Node.js, GitHub CLI, ripgrep, fd, Jujutsu, uv, Claude
  Code, Codex (its complete release package, including `codex-code-mode-host`
  beside `codex`) and Pi, for x86_64 and arm64. Claude Code, Codex and Pi are
  installed as the box user, in `~/.local`, `~/.codex` and npm's own folder,
  `~/.npm-global`, where their own updaters and BB's provider CLI updates work
  ([113](../../docs/decisions/113-harness-clis-are-installed-under-the-box-user-in-their-updaters-own-layouts.md),
  [125](../../docs/decisions/125-the-box-users-npm-global-packages-have-a-folder-of-their-own.md)).
  `bb box tools move` moves a box made before that, in place
  ([124](../../docs/decisions/124-existing-boxes-move-their-harness-clis-in-place-when-a-person-asks.md)).
  Pi's pin is its npm tarball, checked like the rest. npm installs its
  dependencies from the registry when the image is built, without running
  their scripts. A Pi release with an `npm-shrinkwrap.json` locks them to
  its versions. One without, such as Pi 1.9.0, takes the newest versions
  its `package.json` allows;
- `template/desktop-pins.tsv`: TigerVNC, VirtualGL, Selkies, Google Chrome,
  Cua Driver and rustup, for x86_64 and arm64;
- the NVIDIA installer for the host's driver version, checked against the
  SHA-256 NVIDIA publishes beside it.

### 5. The plugin's API token

```sh
host/setup-token.sh
```

This makes the pool, a user with no password, an API token with privilege
separation, and the role `BBBoxPlugin` with only what bb-box uses:

| Privilege | Used for |
| --- | --- |
| VM.Clone | linked-clone a template |
| VM.Allocate | create boxes in the pool, and delete them |
| VM.Config.CPU, VM.Config.Memory, VM.Config.Disk | cores, memory, disk size |
| VM.Config.Network | the box's address on `net0` |
| VM.Config.Options | description, tags, and clearing the protection a clone inherits |
| VM.Config.HWType | a Windows box's SMBIOS serial, which carries its address (Proxmox QEMU) |
| VM.Console | a Windows box's desktop, through the API's VNC proxy (Proxmox QEMU) |
| VM.PowerMgmt | start and stop |
| VM.Snapshot | take and delete a box's snapshots (070) |
| VM.Snapshot.Rollback | restore a box to one of its snapshots (070) |
| VM.Audit, Pool.Audit | status, config and the pool's members |

The role applies on `/pool/<pool>`. The token also gets `PVEDatastoreUser` on
the storage and `PVESDNUser` on the bridge, which cloning and the network
need, and `Sys.Audit` on `/nodes/<node>` (the role `BBBoxPlugin-node`), so
bb-box can read the node's memory, disk and network. The token cannot touch
guests outside the pool, pass host devices through, or set container
features other than nesting.

The token can refresh the templates that exist: clone one, make the clone a
template and put it in the old one's place. It cannot make a template from
nothing or give a container host devices. So a new template, a template for
another GPU, and a new image contract need `template/build.sh` as root.

The script writes the token to `BBBOX_TOKEN_FILE` (mode 0600), with the API
URL, the node and the SHA-256 fingerprint of the host's certificate. It never
prints the secret.

Run the script again after an update that adds a privilege, such as
`VM.Snapshot` and `VM.Snapshot.Rollback` for snapshots. It keeps the token,
its secret and the token file, and sets the role's privileges to the list
above. The doctor's Snapshots check says when the token lacks either
privilege, and what each template's storage restores:

| Storage | Snapshots |
| --- | --- |
| LVM-thin, Ceph RBD, BTRFS | restores any snapshot |
| ZFS | containers: restores only the newest snapshot, as Proxmox rolls ZFS back only to the newest. The undo is a full copy of the stopped box that cannot start, so it needs about the box's disk size free and the box's identity reset. VMs: takes and deletes snapshots, but restores none yet |
| directory, NFS or CIFS | VMs with qcow2 disks: restores any snapshot. Containers and raw disks: takes none |
| LVM (thick) | none: Proxmox VE 9 takes snapshots of VMs on it only as a preview |

#### The GPU memory report

With GPU desktops, have the host report each GPU's free memory:

```sh
host/setup-gpu-report.sh
```

Proxmox's API cannot read GPU memory, and the token cannot read files on the
host. Without the report, bb-box reads GPU memory in desktops, as one starts
and every few minutes while one runs, so a GPU that other work frees shows as
free only once a desktop reads it. With the report, it shows within about
25 s.

The script:

- makes a VM named `bb-box-gpu-memory` that is never started: no disk, no
  network, 16 MiB of memory and protection on. It is outside bb-box's pool,
  so the pool's role does not reach it. Its VMID is
  `BBBOX_GPU_REPORT_VMID`, and the script refuses to run without it. Choose
  a free VMID outside bb-box's VMID range. Do not use the next free VMID:
  `template/build.sh` builds there unless `BBBOX_BUILD_VMID` is set;
- gives bb-box's user and token `PVEAuditor`, Proxmox's read-only role, on
  `/vms/<vmid>` alone. The token can read the VM's notes, and can change
  nothing it could not before;
- installs `/usr/local/sbin/bb-box-gpu-memory` and
  `bb-box-gpu-memory.timer`, which runs it as root every 15 s. It reads
  `nvidia-smi` and writes each GPU's free and total memory in the VM's notes
  with `qm set --description`. It writes only when a GPU's free memory moves
  to another 64 MiB step, or after 4 minutes, so `/etc/pve` sees few writes.

bb-box reads the notes at most every 10 s, and finds each GPU by the ID its
desktop templates give it: its UUID, its PCI address or its index. A report
under 10 minutes old stands for every GPU it names. Without one, bb-box
reads memory in desktops. The doctor's "Host's GPU report" check says which.

#### The GPU helper

The GPU helper gives each box its card: none, shared or a whole card, for
servers and desktops alike. It moves a box to another card when the box is
resized. Without it, only desktops can have a card, and only the one their
template's device lines name. What a box with a GPU has is in [GPU
boxes](../../docs/guide/gpu-boxes.md).

To give boxes GPUs:

1. Install NVIDIA's driver on the host, and run `host/setup-host.sh`, which
   makes the cards' device nodes at each boot.
2. Build the Linux and desktop templates on the host with its driver, as in
   [templates](#4-templates), so they carry NVIDIA's userspace for it.
3. Install the helper. It starts with writes off, a dry run that changes no
   guest:

   ```sh
   host/setup-gpu.sh
   ```

4. If GPU desktops already run on the host, mark them from BB, so the
   helper knows which card each holds:

   ```sh
   bb box gpu mark --check
   bb box gpu mark
   ```

5. Leave it in the dry run for a day. Then run `bb box doctor`: its "Host's
   GPU helper" check passes but for a warning that writes are off, and its
   "Markers on GPU guests" check passes.
6. See what writes on would write, then turn them on:

   ```sh
   host/setup-gpu.sh --writes on --check
   host/setup-gpu.sh --writes on
   ```

7. In BB Box's settings, open Proxmox LXC and set its GPUs section: boxes
   per card, whole cards and the GPU memory a new box needs. Whole cards
   need `bb-box-gpu` 0.4.3 or later on the node, and a card no guest outside
   the install holds.
8. Check it worked, from BB, then in the box:

   ```sh
   bb box acquire linux --gpu shared
   nvidia-smi -L
   ```

`host/setup-gpu.sh` installs `bb-box-gpu`, the host's GPU helper, in the
timer's place. The helper writes the same report,
with its own lines added, and answers the GPU markers bb-box writes on its
guests. It installs with writes off, a dry run: it changes no guest until
`--writes on`, a step of its own.

```sh
host/setup-gpu.sh                    # install, or upgrade from an older release
host/setup-gpu.sh --pool team        # serve another install's pool as well
host/setup-gpu.sh --writes on --check  # what writes on would write, changing nothing
host/setup-gpu.sh --writes on        # let the helper write guests' GPU device lines
host/setup-gpu.sh --writes off       # a dry run again
host/setup-gpu.sh --remove           # remove it, and put the timer back; refused from 0.4.0, see below
```

Turning writes on lets anything that holds bb-box's token give any
unprivileged guest in the pools the helper serves a card's NVIDIA device
nodes, by writing a tag. That exposes NVIDIA's kernel driver to that guest.

- Install puts in `/usr/local/sbin/bb-box-gpu`, `bb-box-gpu.service`,
  `bb-box-gpu-boot.service` and `/etc/bb-box/gpu.conf`. That file lists the
  pools the helper serves, `BBBOX_POOL` and each `--pool`, and says
  `writes off`. The timer is retired only once the helper has written a
  fresh report. A second run says "nothing changed".
- Upgrade is running a newer release's `setup-gpu.sh`. It replaces the
  program, restarts the helper, and keeps `gpu.conf` and the ledger in
  `/var/lib/bb-box-gpu`. If the new helper writes no fresh, healthy report
  within 30 s, the one before is put back as it was, with its ledger. From
  0.2.0 the helper writes its report on its first pass after a start, within
  about 10 s, and each report names the process that wrote it, so a restart
  always gives a report that differs from the one before. A helper put back from an older release may write only on its
  one-minute heartbeat, so it is waited for 75 s.
- An older release refuses to replace a newer helper, or to use a ledger a
  newer protocol wrote, unless given `--downgrade`. It then sets that ledger
  aside, and the helper rebuilds it from the guests.
- A ledger rebuilt from the guests, as after a downgrade or a ledger that
  cannot be read, is rebuilt only from a full reading of every card, and
  writes no guest; until then the report says `ledger unknown` and nothing
  is decided. A guest it cannot match to its marker
  keeps its lines and is refused, and every card such a guest may hold takes
  no new guest and no whole claim until the guest has asked again and been
  answered. The report's `unsettled` lines, and the doctor's "Markers on GPU
  guests" check, name them; `bb box gpu mark` asks again for this
  install's.
- `--writes on` comes on only for this release's helper, already installed
  and reporting: run `setup-gpu.sh` without it first. It runs
  `bb-box-gpu --preview` first, which makes one pass as writes on would,
  writing no guest, ledger or report and locking no guest, and prints each
  write and answer it would give. If that would write any guest, or the
  preview is incomplete (it read no card, has an error line, could not read
  every guest, or `nvidia-smi` gave no full reading of every card the driver
  lists, or did not exit normally with status 0, or a card's device nodes
  could not be found), writes stay off and nothing changes: each such write
  must be explained, and each error put right, first. On a pve-container
  this release was not tested on, it is refused too. Then it
  writes `writes on` in `gpu.conf` and runs both units without `--dry-run`,
  which it sets together, restarts the helper and waits for its report to
  say `writes on`; if it does not, the helper before is put back as it was.
- With `--check`, `--writes on` prints the preview and changes nothing.
- `--writes off` writes `writes off` and puts `--dry-run` back in both
  units. The claims the helper granted stay in its ledger.
- An upgrade keeps writes as they are. With writes on, it first runs the new
  release's `--preview`, and changes nothing if that is incomplete or would
  write any guest: run `--writes off` first to upgrade with writes off. A
  helper put back by `--remove` and a later install comes back with writes
  off.
- A `--writes on` cut short once both units are written is finished by the
  next run of `setup-gpu.sh`, which keeps writes on, restarts the helper and
  waits for its report; cut short before that, writes stay off.
- `--remove` starts the timer and waits for it to write the report before
  it stops the helper. If the timer cannot write, as when `nvidia-smi`
  fails, the helper is left running and nothing is removed. It keeps
  `gpu.conf` and the ledger.
- From bb-box-gpu 0.4.0 the helper starts, stops and deletes bb-box's
  guests, and each BB that has read its report keeps that in its storage:
  with the helper removed, such a BB starts, stops and releases none of its
  boxes on that node. So `--remove` is refused while 0.4.0 or later is
  installed, unless `--force` is given. The ways back are `--writes off`,
  which stops the helper's writes but keeps it starting, stopping and
  deleting guests, and `setup-gpu.sh --downgrade` from the BB Box release
  with bb-box-gpu 0.2.0: each BB reads that version in the report at its
  next doctor run or box action on the node, and uses Proxmox's API again.
  Remove the helper only after that.
- Whenever a run stops the helper, the timer is already running, so the
  report always has a writer, even if the run is killed. A run that is
  interrupted, by Ctrl-C or a dropped SSH session, or fails part way, says
  which of the two writes the report. It keeps the install from before it in
  `/var/lib/bb-box-gpu/setup-backup`: run the same command again, and that
  install is put back if the helper does not report.
- No run of `setup-gpu.sh` changes a guest's device lines or tags. With
  writes on, the helper does: only the NVIDIA and DRM device lines of a
  stopped guest whose marker asks for a card, inside Proxmox's config lock,
  never a running or locked one.

Before writes come on, bb-box marks its guests that have a card's device
lines, so the helper knows which claim each holds. It needs bb-box-gpu 0.2.0
or later, whose report lists its ledger. From BB:

```sh
bb box gpu mark --check   # what it would mark, and what it leaves and why
bb box gpu mark           # mark them, and wait up to 10 s for the helper's answers
bb box gpu mark --undo    # clear the helper's claims and take the markers off, see below
```

- A guest of this install's pool whose device lines name a card gets one tag,
  `gpu.shared.<the card's UUID>.g<N>`, or `gpu.whole` where its box's record
  says a whole card. The UUID is the one the helper's report lists for the
  card those lines name. N is 1 for a guest the helper has never answered,
  and otherwise one above the last generation its ledger answered. Guests
  with no GPU device lines are not marked.
- It writes only the guest's tags, on the digest of the config Proxmox gave
  it just before, and keeps every other tag. It never restarts, stops or
  resizes a guest, and never changes a device line. A running box is marked
  as it runs.
- It leaves, and names, a guest the helper would refuse or rewrite: lines
  that name a node no card has, or two cards, or are not exactly the card's
  set for its kind; raw `lxc.*` lines for GPU devices; GPU lines waiting in
  its pending changes; a lock; a privileged container; a description that
  names another install; another guest that names the same box; a card
  another guest holds whole; another marker it did not write.
- Templates, held copies, earlier guests, image boxes, warm guests being
  filled or retired, and other installs' guests are never touched. Each of
  these is checked again from the config read just before the write.
- A guest counts as granted only from the helper's own answer to the marker
  just written, or, for a marker already there, from the helper's ledger
  holding that generation, part and card. Asked again, a guest the helper
  refused, or whose ledger holds another claim, gets the next generation once
  the checks above pass.
- The doctor's "Markers on GPU guests" check reads each guest's config and
  pending changes. It fails, naming them, on GPU lines with no marker, lines
  naming a node no card has, a write the helper would make, a refusal, a
  marker the helper's ledger does not hold as asked, and a guest a rebuilt
  ledger left unresolved; it warns for another install's. It never passes a report
  that leaves lines out or has no ledger lines.
- `--undo` clears each claim the helper holds for this install's guests,
  then takes their shared and whole markers off. It writes a
  `gpu.release.g<N>` marker in place of each, which the helper answers by
  clearing the claim and leaving the device lines as they are; once
  answered, that marker comes off too. A guest with a claim and no marker,
  as an undo before this release left it, is cleared the same way. It needs
  bb-box-gpu 0.3.0 or later. A later mark asks above the generation the
  ledger answered. `gpu.none` markers and tags it did not write stay.

From this release, bb-box writes the marker itself as it makes a GPU
desktop or a warm desktop, in the same config write as the box's labels,
and waits up to 10 s for the helper's answer before it starts the box
(071 unit 5):

- A new GPU desktop is placed under a lock per node: on a card one of its
  templates carries, held whole by no guest, with fewer of this install's
  boxes than the desktops per GPU, then on the card with the fewest boxes,
  the most memory free and the lowest index. The card is reserved for it
  until the helper answers. If the helper refuses it, bb-box releases the
  guest and places it once more, on another card; then it says why.
- With writes on, a stopped shared desktop holds no place: it starts on its
  last card if that card has room, and otherwise on another card with room,
  whose lines the helper writes while it is stopped. With no card that has
  room, it is not started, and stays as it was. With writes off, a stopped
  desktop starts on the card its lines name, as before.
- After bb-box restarts, it places nothing until the helper has answered
  the markers it wrote before, or a minute has passed. A box whose marker
  is still unanswered is not started.
- A box starts only on a grant of its current marker. A marker the helper
  refused is asked again, as the claim the helper still holds for it, before
  the start; with no claim it is not started. With the helper not reporting,
  as while `setup-gpu.sh` restarts it, a box with a marker waits up to 10 s,
  then is not started, and no new GPU desktop is made: remove the helper
  for good only after `bb box gpu mark --undo`.
- Where the helper is installed but cannot be used, as when its report is
  3 minutes old or does not serve this install's pool, new GPU desktops are
  refused with the reason. A helper on a pve-container its release was not
  tested on runs as with writes off, and from 0.4.1 only stops GPU
  desktops and marked guests: a desktop is made and marked but not started,
  none there starts or is released, and the doctor fails until a release
  tested on it is installed. Boxes with no GPU there go through Proxmox's
  API meanwhile, as before. With no helper and no guest of this install marked, GPU
  desktops are made as before, with no marker.
- From bb-box-gpu 0.4.0, bb-box starts, stops and deletes every guest of
  its install in its VMID range on that node only through the helper, GPU
  desktop or not, never through Proxmox's API, and outside the range a
  guest with a GPU's device lines or a GPU marker that is not a template. It
  adds a tag
  `bb-power.<action>.<install>.<box>.g<generation>.n<nonce>` to the guest
  (from 0.4.1 a warm guest is named by its `warm` token), and the helper,
  inside the guest's config lock, checks that the guest is still that
  install's box with that marker: for a box with no GPU, that it has no
  card's lines and no pending device change; for a start of a GPU desktop,
  that it holds a granted claim and that card's lines, and that no guest
  running on the card holds or claims it whole beside it. Then it calls
  Proxmox's own start, stop or delete. Its answer is a `power` line in the
  report, and bb-box takes the tag off. It does this with writes off too.
- From bb-box-gpu 0.4.4, a card `nvidia-smi` leaves out of a reading, or
  gives no reading of, is not known yet, and only that card. The service
  keeps each card's last row for up to 10 s, so a card left out of one
  tick, or a row that comes late, changes nothing. A start or a claim on a
  card it read goes ahead. A start on a card it has not read
  waits, tried again each pass, and goes ahead once the card is read; after
  60 s it is refused `card-unread`, or `no-cards` when `nvidia-smi` read no
  card at all. If bb-box gives up first, as when the start is cancelled, it
  takes its request off the box, so the helper does not start it later. A
  row `nvidia-smi` did not finish counts as no reading of that card. A claim
  on such a card waits too. No guest's lines for a card
  it has not read are changed, and no guest's lines are put right until a
  full reading. The report names each such card in an `unread` line with
  its device nodes, which the doctor's "Markers on GPU guests" check uses,
  and its error line goes at the next full reading.
  On a pve-container its release was not tested on, the helper only stops
  guests, and bb-box sends boxes with no GPU through the API. bb-box keeps in its storage which nodes' helpers do this, so after
  a restart too, while the helper is stopped, its report is 3 minutes old,
  has no helper line or cannot be read, no box of the install there starts,
  stops or is released. With an older helper, or one that does not serve the
  install's pool, bb-box uses the API as before.

Where the helper is installed, `setup-gpu-report.sh` makes the VM and its
rights but does not put the timer back. The doctor's "Host's GPU helper"
check says whether the helper reports, speaks this bb-box's protocol, serves
this install's pool and has writes on; it warns while writes are off, and
says how to turn them on. The
helper keeps one `nvidia-smi` running, so NVIDIA's kernel module cannot be
unloaded, and a card cannot be reset, while it runs: `systemctl stop
bb-box-gpu` first.

### 6. Configure bb-box

On BB Box's settings page in BB, open Proxmox LXC's setup and fill in its
fields. A host set up with this guide's defaults needs only the values from
the token file, the SSH key and the templates you built. Check tests the
fields against the host; Save and turn on saves them. From a terminal,
`bb box config show --json` prints the configuration and
`bb box config apply <file>` saves an edited copy.

| Field | Example | Notes |
| --- | --- | --- |
| `url` | `https://192.0.2.10:8006/api2/json` | from the token file |
| `node` | `pve` | from the token file; can be empty on a single-node host |
| `tls-fingerprint` |  | from the token file: the SHA-256 of the host's certificate, which bb-box then trusts alone |
| `ca-certificate` |  | only without a fingerprint, when a private CA signed the host's certificate |
| `token-id` | `bbbox@pve!plugin` | from the token file |
| `token-secret` |  | secret; from the token file |
| `ssh-private-key` |  | secret; the key `BBBOX_SSH_KEY` names. Left empty, bb-box makes one, and its doctor shows the public key the templates must accept |
| `pool` | `bbbox` | `BBBOX_POOL` |
| `linux-templates` | `9100` | VMIDs of Linux templates, separated by spaces or commas |
| `desktop-templates` | `9101` | one line per GPU desktop template: its VMID. On a host without the GPU helper, a space and the GPU its device lines name, such as `9101 GPU-<uuid>`, then `9102 GPU-<uuid>` on the next line |
| `desktop-cpu-templates` | `9103` | VMIDs of CPU desktop templates |
| `desktop-wayland-cpu-templates` | `9105` | VMIDs of Wayland desktop templates |
| `boxes-per-card` | `4` | the most of this install's boxes running on one card, servers and desktops together; 0 means no limit. Unset, a value set in the replaced `desktops-per-gpu` is read, 0 included |
| `whole-cards` |  | whether a box may have a card to itself. Unset, the install-wide option `general.wholeCards` says, which is off unless set |
| `gpu-memory-mib` | `1024` | the memory a card must have free, when last read, for a new server to be placed on it; a desktop needs 384 MiB |
| `bridge` | `vmbr200` | `BBBOX_BRIDGE` |
| `subnet` | `10.200.0.0/24` | the subnet of `BBBOX_GATEWAY_CIDR` |
| `gateway` | `10.200.0.1` | the address of `BBBOX_GATEWAY_CIDR` |
| `addresses` | `10.200.0.10-10.200.0.254` | box addresses; the n-th VMID gets the n-th address |
| `vmid-first` | `9900` | boxes take VMIDs from this range; give each install a range of its own and keep other guests out of it: bb-box takes no VMID while another install's guest, or a guest that is not bb-box's, is in it, and the doctor's VMID range check fails, naming them. The token sees only its pool's guests, so the check cannot see a guest elsewhere in the range, or another install's overlapping range |
| `vmid-last` | `9999` |  |
| `ssh-user` | `box` |  |
| `reserve-memory-mib` | `4096` | a new box is refused if the node would have less memory free |
| `reserve-disk-gib` | `50` | a new box is refused if the template's storage has less free |
| `start-memory-margin-mib` | `16384` | free host memory that must remain after a guest starts, capped at a quarter of node RAM |
| `start-memory-wait-seconds` | `600` | seconds a start waits for free memory, low memory stalls and free swap before failing, checked every 10 s; 0 refuses at once |
| `start-memory-pressure-percent` | `5` | highest memory stall percentage allowed before a start, from the newest completed minute's mean (`cf=AVERAGE`) of Proxmox VE 9's 10-second samples in RRD data (up to two minutes old, or three minutes with the 60 s cache); skipped on Proxmox VE 8 or when stale or missing; 0 turns the rule off |
| `start-swap-free-mib` | `2048` | free swap, in MiB, required on the node before a start, capped at 5% of total swap (holds alone only without a usable Proxmox VE 9 memory stall reading); skipped when the node has no swap; 0 turns the rule off |
| `swap-percent` | `25` | swap given to each container as a percentage of its memory, from 0 to 100, with a floor of 512 MiB; 0 gives 512 MiB |
| `idle-cache-reclaim` | `true` | reclaim cold page cache from idle containers during upkeep through cgroup `memory.reclaim` with `swappiness=0` |
| `idle-cache-minutes` | `15` | minutes a running container must stay at low CPU before its cold page cache is reclaimed (1 to 1440) |

- Linux templates serve `linux`, GPU desktop templates `linux-desktop`, CPU
  desktop templates `linux-desktop-cpu`, and Wayland desktop templates
  `linux-desktop-wayland-cpu`. Leave a list empty to offer none of its kind.
- A GPU's ID can be any name without spaces; templates with the same ID share
  a GPU. Use its UUID, which this lists beside the PCI address you gave
  `build.sh`: `nvidia-smi --query-gpu=pci.bus_id,uuid --format=csv`.
- A new box is a clone of its kind's least used template. A box with a
  shared GPU goes to the card with the fewest boxes. It is refused when
  every card has `boxes-per-card` of this install's boxes running, and the
  refusal names them.
  A lower limit stops nothing that runs: the doctor and the list of cards in
  BB Box's settings name the boxes over it.
- A GPU desktop needs 384 MiB of GPU memory free as it starts. bb-box reads
  each GPU's free memory from [the host's report](#the-gpu-memory-report).
  Without it, bb-box reads it as a desktop on it starts, and with
  `nvidia-smi` in a running one every few minutes. The doctor shows each
  GPU's last reading. A new desktop skips a GPU that has less free, and is
  refused at once when every GPU has; the refusal suggests
  `linux-desktop-cpu`. A reading in a desktop stands for 5 minutes.
- `warm` keeps started boxes waiting per kind, so a new box is ready at once.
  A warm box waits at its template's size: 2 cores and 4 GiB for Linux, 4
  cores and 8 GiB for desktops. It serves only boxes with the same cores,
  since a running container takes new cores only when Proxmox next balances
  its CPUs, up to 10 s later. A box with other cores is a new clone. If the
  configuration's `kinds` part gives a kind's default size other cores, its
  warm boxes serve only boxes with the template's cores.
- Every guest start on a Proxmox node, including warm and spare refills, image
  trial boxes, restores, forks, resumes and resizes, passes through one start
  gate shared by Proxmox LXC and Proxmox QEMU on that node (decision 106). Right
  before starting a guest, BB Box reads the node's available memory and
  subtracts untouched RAM from any running heavy VM on the node (Windows,
  Android, or a non-ballooning VM over 4 GiB) whose uptime is under 10 minutes
  and that the backend's token can see: the VMs in its pool, whoever started
  them. Memory that other VMs have already touched still shows in the node's
  available memory, but their untouched memory and their boot settle do not.
  Guests the gate admitted that are still starting count in full. Containers and
  ballooned VMs do not count as held. The remaining memory must cover the
  guest's memory plus the effective `start-memory-margin-mib` (16 GiB by
  default, capped at a quarter of the node's total memory and checked before
  cloning as well). On Proxmox VE 9, the gate checks memory stalls
  (`pressurememorysome`) from RRD data (`cf=AVERAGE`, 5 s timeout), cached for
  60 s per node: the newest completed minute's mean of Proxmox's 10-second
  samples (up to two minutes old, or up to three minutes with the cache) at most
  `start-memory-pressure-percent` (5%, 0 off). Readings over 3 minutes old are
  ignored; on an `rrddata` error, the last good reading stays in use while under
  3 minutes old and otherwise the next poll tries again. Proxmox VE 8 or missing
  fields skip the stall rule. When the node has swap, the gate also checks free
  swap against `start-swap-free-mib` (2048 MiB by default, capped at 5% of total
  swap, 0 off): with a usable stall reading, low free swap holds a start only
  together with short memory or stalls over the limit; without a usable stall
  reading, low free swap holds a start on its own (decision 134). `bb box
  doctor` reports each reading, its effective limit, any skipped or stale rule,
  warns when stalls, short memory or swap currently hold starts, and notes that
  per-bank (NUMA) free memory is not read from Proxmox's API. When any holding
  sign is active, the start waits and checks every 10 s for up to
  `start-memory-wait-seconds` (600 s by default), showing every holding sign on
  the box's progress, then fails rather than starting anyway.
  Among a thread's starts, the gate starts the first that fits, in arrival
  order, so a large waiting VM does not block smaller containers that fit. A
  refill never starts while a thread's start is waiting. Warm and spare refills check the gate before cloning
  and give up at once with a wait of 0 s until the next top-up.
- Each container's swap is set to `swap-percent` of its memory (25% by default,
  range 0 to 100), with a floor of 512 MiB (decision 108). Setting
  `swap-percent` to 0 gives every container 512 MiB. BB Box sets `swap`
  alongside `memory` when making boxes, filling or claiming warm boxes, filling
  spares, resizing (live, so swap follows memory), forking, restoring and
  starting image boxes. A resize that changes a container's size or a restore
  also updates its swap to the current `swap-percent`. Per-container swap caps
  can add up to more than the host's swap (for example, five 64 GiB containers
  at 25% can swap up to 80 GiB on a host with 72 GiB of swap). Full swap does
  not drain by itself: when free swap falls below `start-swap-free-mib`, new
  starts and warm refills wait only if memory stalls are over the limit,
  available memory is short, or no usable memory stall reading exists (such as
  on Proxmox VE 8), and containers that cannot swap fall back to file cache
  reclaim. On hosts whose swap is zram, swapped pages consume host RAM outside any
  container's memory limit, which only the start gate's free-memory rule sees.
  Lower `swap-percent` when the containers' swap caps add up to more than the
  host's swap.
- During upkeep, after warm pool top-ups, Proxmox LXC reclaims cold inactive
  page cache from idle containers so busy boxes keep their working set (decision
  109). It is on by default (`idle-cache-reclaim`) with a 15-minute idle
  threshold (`idle-cache-minutes`). Warm boxes and spares are never reclaimed,
  and claiming or relabelling a box resets its idle tracker. Proxmox's `cpu`
  reading acts as a cheap pre-filter while `/sys/fs/cgroup/cpu.stat` `usage_usec`
  inside the container is the authority: the first visit records a baseline
  without reclaiming, and a later visit reclaims only if CPU usage across the
  whole idle window is at most 5% and `memory.pressure` is low. Each sweep
  visits at most 3 containers and runs for at most 20 s, one container at a time,
  using direct SSH and `timeout(1)` inside the box. It writes
  `/sys/fs/cgroup/memory.reclaim` with `swappiness=0` for at most
  `min(inactive_file, file - shmem - 128 MiB)` in 256 MiB steps, stopping early
  if `active_file` falls by more than 32 MiB or 10% from the start of the run,
  swap grows, memory pressure or file refaults rise, or
  `EAGAIN` occurs. Older kernels without `swappiness=0` (such as Proxmox VE 8)
  are always skipped rather than risked. Unanswered containers get the same
  cooldown and are skipped quietly, freed bytes are logged, sweeps that checked
  at least one container are kept, and `bb box doctor` reports them (warning
  when every checked container failed `sudo`, was unsupported or did not answer).

## Check it worked

```sh
test/smoke.sh 9100 9900 10.200.0.50
test/smoke.sh 9101 9901 10.200.0.51
```

It does what bb-box does, with the token: clone, configure, start, wait for
SSH, run the template's check as `box`, delete the box, and print how long
each step took.

Then run `bb box doctor`. For each template, its "Image of" check:

- fails when the image keeps an older contract than bb-box needs, or when its
  NVIDIA userspace is not the host's driver, since its desktops then start
  without the GPU;
- warns when the image is more than 14 days old, has another build of BB's
  app than BB's server gives, or was built with other pins than this
  bb-box's.

Its fix is the `build.sh` command that rebuilds the template.

## Update

- **Templates rebuild each night** once the nightly run is set up
  ([setup](../README.md#rebuild-images-each-night)). A nightly rebuild takes
  the latest Claude Code, Codex, Pi, gh and Chrome, and the day's apt
  snapshot, each checked against the SHA-256 its upstream publishes, and
  never older than its pin. The other tools stay pinned. `bb box images
  versions` shows what a rebuild would take.
- **Rebuild a template by hand** with `--replace`:

  ```sh
  template/build.sh linux 9100 --replace
  template/build.sh copy-desktop 9101 9102 --gpu 0000:02:00.0 --replace
  ```

  The new template is built and checked in another CT, and takes the old
  one's VMID only then, so a failure leaves the old template as it was.
  Boxes cloned from the old one keep running on LVM-thin. On storage where a
  linked clone needs its template, as on ZFS or Ceph RBD, `--replace` refuses
  while such boxes exist: release them first. Two builds at once each need
  their own `BBBOX_BUILD_ADDRESS` and `BBBOX_BUILD_VMID`.
- **Warm boxes follow the template.** Each template has a build ID in its
  tags, such as `build.20260101-120000-3f62`. bb-box hands out no warm box
  of an older build, and makes new ones. If you replace a template some
  other way, give it a new build ID, keeping its other tags (`--tags`
  replaces them all): `pct set 9100 --tags "build.$(date -u +%s)"`.
- **To change a tool's version**, change its pins (URL and SHA-256 for each
  architecture) and rebuild. For Claude Code, Codex, Pi, gh and Chrome,
  `npm run pins` does it in every pin file ([tool versions and their
  pins](../../docs/guide/images.md#tool-versions-and-their-pins)).
- **After the host's NVIDIA driver changes**, desktops start on the CPU until
  you rebuild the desktop templates. To update the driver on a host with the
  GPU helper, run `systemctl stop bb-box-gpu` first, as its `nvidia-smi`
  keeps NVIDIA's module in use, and `systemctl start bb-box-gpu` after.
  Boxes that already exist keep the userspace on their disks, so `nvidia-smi`
  and CUDA fail in them with "Driver/library version mismatch". `bb box
  doctor` names each such box with a GPU, and `bb box gpu update <box>`
  updates it: it installs NVIDIA's userspace for the new driver in the box,
  downloaded from NVIDIA and checked against NVIDIA's SHA-256, then restarts
  the box and checks its card. Everything running in the box stops, so bb-box
  never does this by itself. `--check` says what it would do first, and
  `--snapshot` takes a snapshot of the box before it.
- **Adding a GPU to a box without the host's userspace**, such as a
  `linux-desktop-cpu` box or a server made before its template had it:
  `bb box resize <box> --gpu shared --restart` installs NVIDIA's userspace
  for the host's driver in the running box first, the same way, then restarts
  it with the card, in about 60 s more. It refuses a box with NVIDIA or CUDA
  packages from apt, or one that is stopped, before anything changes. A
  `linux-desktop-cpu` box becomes a `linux-desktop` with the GPU, which needs
  a GPU desktop template in `desktop-templates`.
- **After a bb-box update that adds a privilege**, run `host/setup-token.sh`
  again: it changes the role in place and keeps the token. Run
  `host/setup-host.sh` again if the update says so.

## Remove

1. In BB, release the backend's boxes, turn the backend off and remove it on
   BB Box's settings page.
2. On the host, delete what is left in the pool, such as image boxes and
   projects' image templates, then the templates:
   `pct set <vmid> --protection 0 && pct destroy <vmid>`.
3. Remove the token, the user, the roles and the pool:
   `pveum user delete <user>` (its tokens go with it),
   `pveum role delete BBBoxPlugin`, `pveum role delete BBBoxPlugin-node` and
   `pveum pool delete <pool>`, then delete `BBBOX_TOKEN_FILE`.
4. Take the network down: `systemctl disable --now bb-box-network.timer
   bb-box-network.service`, `nft delete table ip bbbox`, then remove the
   bridge's lines from `/etc/network/interfaces` and run `ifdown <bridge>`.
   Delete `/etc/systemd/system/bb-box-network.*`,
   `/usr/local/sbin/bb-box-network` and, if nothing else needs forwarding,
   `/etc/sysctl.d/90-bb-box.conf`.
5. Remove the GPU memory report: with the GPU helper, first go back to
   bb-box-gpu 0.2.0 with `setup-gpu.sh --downgrade` from that BB Box
   release, run each BB's doctor, then run that release's
   `host/setup-gpu.sh --remove`. Then `systemctl disable --now
   bb-box-gpu-memory.timer`, delete `/etc/systemd/system/bb-box-gpu-memory.*`
   and `/usr/local/sbin/bb-box-gpu-memory`, then
   `qm set <vmid> --protection 0 && qm destroy <vmid>`. Proxmox removes the
   VM's ACLs with it.
6. Remove the host's parts: `systemctl disable --now
   bb-box-nvidia-devices.service`, then delete that unit,
   `/etc/modules-load.d/bb-box.conf`, `/etc/bb-box` and
   `/var/cache/bb-box`.

## When it goes wrong

- **A desktop box does not start**, with an error about a missing device: run
  `systemctl status bb-box-nvidia-devices` on the host.
- **A desktop shows the CPU path**: read `/run/bb-box/display-reason` in the
  box. After a driver upgrade on the host, rebuild the desktop templates.
- **A `linux-desktop` acquire fails, naming each GPU**: every GPU's desktop
  started on the CPU, for the reasons given. `bb plugin logs bb-box` shows
  each box released. Fix the reason, or ask for `linux-desktop-cpu`.
- **A `linux-desktop` acquire is refused at once for GPU memory**: every GPU
  had less than 384 MiB free when bb-box last looked. `bb box doctor` shows
  each GPU's reading. Free memory on a GPU, or ask for `linux-desktop-cpu`.
- **The doctor says the host's GPU report is old**: run
  `systemctl status bb-box-gpu-memory` on the host, or
  `systemctl status bb-box-gpu` where the GPU helper is installed. Its log names a missing
  VM or an `nvidia-smi` that gave no memory. A host clock 10 minutes or more
  behind the BB server's also makes the report look old.
- **The doctor fails the host's GPU helper**: do what its fix says. A report
  3 minutes old needs `systemctl status bb-box-gpu` on the host. A pool it
  does not serve needs `host/setup-gpu.sh --pool <pool>`. A helper of an
  older protocol needs this release's `host/setup-gpu.sh`, and one of a
  newer protocol needs a newer BB Box.
- **The desktop viewer says the box refused its VNC password**: VNC runs with
  another password than `/var/lib/bb-box/vnc-password`. Restart
  `bb-box-display` in the box, or release the box.
- **Boxes cannot reach a name that resolves to the host**: see
  [Names that resolve to the host](#names-that-resolve-to-the-host).
- **The box network is missing after changes on the host**:
  `bb-box-network check` says which part is missing; the timer restores it
  within 30 s.

## What a box has

Every template:

- Ubuntu 24.04 in an unprivileged container with `nesting=1`, no cloud-init,
  snapd or maintenance timers, and no apt run at start;
- the user `box` (uid 1000), with passwordless sudo, in the `sudo` and
  `docker` groups, with bb-box's SSH key; root accepts that key too. Linger is
  on for `box`, so its systemd user manager runs without a login, where BB's
  daemon runs once the box joins BB;
- build tools, Python, Git with Git LFS, the pinned tools, Docker with compose
  and buildx, which starts at its first use (041), the Postgres, Redis and
  SQLite clients, Vim and Neovim, and tools such as `tree`, `bc`, `zstd`,
  `socat` and `netstat`;
- pnpm and Yarn through Corepack, and `~/.local/bin`, then npm's
  `~/.npm-global/bin`, on `box`'s PATH;
- apt's package lists from the build, so `sudo apt-get install <package>`
  works at once. When apt answers 404 Not Found, run `sudo apt-get update`;
- SSH with keys only; each box makes its own host keys at first boot;
- systemd-networkd and systemd-resolved, IPv4 only, and a gratuitous ARP once
  the address is up, so the host forgets a deleted box's MAC at once;
- BB's app for `box`, if `BBBOX_BB_URL` was set;
- `/dev/net/tun`;
- `bb-box-check-headless`, a check bb-box runs as `box`. Its "first docker
  command" line times the first `docker` command, which starts Docker
  through its socket, and passes when it answers within 2 s. A slower
  start may come from a cold disk or a busy host, so the check stops Docker
  as boot leaves it and times a second first start. It passes only when
  that one answers within 2 s: "answered in 750 ms at a second first start;
  the first took 6240 ms, slowed by a cold or busy host (limit 2000 ms)".
  It fails when Docker does not answer within 30 s, refuses the connection
  or has no socket, or is slow both times. A delay at every start, such as
  a unit Docker waits for, fails. A delay at the first start after boot
  alone passes, and a host that stays busy through both starts fails a
  healthy image: build again when it is quieter.

The XFCE desktops add:

- an XFCE session on display `:99` as `box`, and VNC on port 5900, with a
  password each box makes at first boot (`/var/lib/bb-box/vnc-password`);
- Selkies 2.0, which streams `:99` as H.264 over WebSockets on
  `127.0.0.1:5980`, in `bb-box-selkies.service`, which starts and stops
  with the display. It captures nothing while no viewer is connected
  ([056](../../docs/decisions/056-linux-x11-desktops-add-a-selkies-stream-and-rfb-stays-for-the-rest-tuned.md)).
  On a GPU desktop it encodes with NVENC on the box's GPU, without NvFBC,
  which never answers on its X screen and would hold each viewer's first
  frame for 5 s (#863);
- on a GPU desktop, the NVIDIA userspace for the host's driver and
  VirtualGL; on every desktop, Vulkan and Mesa's CPU renderers;
- Google Chrome, Mousepad, Ristretto, Evince and Noto CJK fonts;
- Rust (rustup, stable) and the libraries Zed's GPUI needs to build;
- Cua Driver, as a daemon in the desktop session, with its telemetry and
  update check off;
- `bb-box-check-desktop`, which checks the display, VNC, Selkies, the GPU,
  Chrome, the fonts, Mousepad and Cua Driver. On the Wayland desktop it
  first waits up to 10 s for Sway to answer and write
  `/run/bb-box/display.env`, as `bb-box-display` does at its start, so a
  check run just after boot reads Sway's socket. Its first line, "Sway
  ready", fails when Sway does not.

The Docker and microsandbox images, made from the same scripts, carry both
checks. There, with no systemd, the lines for systemd and its units say
skip, as `bb-box-start` does what they do; Cua Driver's line checks its
process; and a Docker box whose host gives it no TUN device skips that
line, as Tailscale runs in userspace there
([050](../../docs/decisions/050-a-box-can-join-the-operators-tailnet-as-an-ephemeral-node.md)).

Each login of `box` gets `DISPLAY=:99` and
`XAUTHORITY=/run/bb-box/Xauthority`.

### The desktop's display

`bb-box-display.service` chooses a path each time it starts:

- **GPU**: a rootless Xorg server with NVIDIA's driver, served by TigerVNC.
  OpenGL and Vulkan run on the GPU.
- **CPU**: `Xtigervnc`, with OpenGL and Vulkan on Mesa's CPU renderers.
  Everything works, more slowly.

It takes the CPU path when the GPU's device nodes are missing, when the
host's driver no longer matches the template's NVIDIA userspace, or when the
GPU has less than `MIN_FREE_VRAM_MIB` free (384 by default). The path is in
`/run/bb-box/display-mode`, and why in `/run/bb-box/display-reason`.
Settings are in `/etc/bb-box/desktop.env` in the box. To move a CPU desktop
to the GPU once memory is free, run `sudo systemctl restart bb-box-display`.

- A desktop uses one GPU, and the GPU's free memory limits how many desktops
  get it at once. Each desktop's Xorg takes about 40 to 75 MiB; Chrome and
  GPU apps more.
- A desktop starts at 1920x1080, and takes the viewer's size while a person
  holds control.

### The Wayland desktop

The Wayland template has what the CPU desktop has, without XFCE, TigerVNC or
an X server:

- **Sway**, headless and drawn by the CPU, with floating windows and Waybar
  along the bottom (apps, a terminal, a button per window, a clock). Its
  config is `/etc/bb-box/sway.conf`.
- **wayvnc** on port 5900. It signs in user `box` with the password in
  `/var/lib/bb-box/vnc-password`.
- **Selkies 2.0** on `127.0.0.1:5980`, in `bb-box-selkies.service`, which
  streams Sway as H.264 video, capturing it as a client: screencopy for
  frames, Sway's virtual keyboard and pointer for input. The build patches
  it (`guest/files/selkies-host-size.py`) to stream Sway at Sway's own size:
  unpatched, each viewer set Sway to 1024x768, and a lone viewer's capture,
  as the first on a fresh box, set it to 1024x768 or an earlier layout's
  size.
- **No Xwayland and no `DISPLAY`**, so Cua Driver can see every window.
  X11-only apps, such as xterm, Java Swing, Wine and older Electron apps,
  need `linux-desktop-cpu`.
- `/usr/local/libexec/bb-box/type`, built from `guest/files/bb-box-type.c`,
  which types text with a virtual keyboard of a fixed US layout, for computer
  use: wtype's keys lost characters in Chrome.
- `/usr/local/libexec/bb-box/cursor`, built from `guest/files/bb-box-cursor.c`
  where Sway is 1.11 or later, which has ext-image-copy-capture: it reports
  where the box's pointer is and what it looks like, from a pointer cursor
  session, for bb-box to show the person with control the pointer's shape and
  to draw the agent's pointer for people watching, as neither stream sends
  either. An image with Sway 1.9 has none, and bb-box hides the pointer from
  the picture while a person holds control (#707).
- `wl-clipboard`, `grim`, `slurp` and `wtype` stand in for `xclip`, `scrot`
  and `xdotool`.
