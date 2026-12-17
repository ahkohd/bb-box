# Proxmox LXC and Proxmox QEMU

Both drive a Proxmox VE 8 or 9 host through its API, with a token of
bb-box's own. Proxmox LXC makes Linux boxes and desktops as containers,
linked clones of templates. Proxmox QEMU makes Windows desktops, and Linux
and Android VMs, on the same host. The guides are
`setup/proxmox-lxc/README.md` and `setup/proxmox-qemu/README.md`.

## Ask

- The host's address, and how you may reach it as root, such as
  `ssh root@192.0.2.10`. Every script runs on the host as root.
- Which storage has linked clones (LVM-thin, ZFS or Ceph RBD), and a free
  bridge name and subnet for boxes. The defaults are `vmbr200` and
  `10.200.0.1/24`.
- Which kinds they want: Linux, CPU desktops, GPU desktops (an NVIDIA GPU
  and driver on the host), Wayland desktops, Windows (their own Windows 11
  ISO and licence), Linux VMs, Android.
- BB's server URL, which boxes must reach.

## Prepare the host

Copy `setup/proxmox-lxc` from a checkout of bb-box at the installed commit
to the host, then, as root there:

```sh
mkdir -p /etc/bb-box && cp host/bb-box.env.example /etc/bb-box/bb-box.env
# edit /etc/bb-box/bb-box.env: BBBOX_BRIDGE, BBBOX_GATEWAY_CIDR, BBBOX_STORAGE, BBBOX_BB_URL
host/setup-host.sh
host/setup-network.sh
template/build.sh linux 9100                 # 5 to 10 minutes each
template/build.sh desktop 9103 --cpu         # a CPU desktop, if wanted
host/setup-token.sh
```

- The machine that runs BB must reach the box subnet. Add a route through
  the host, such as `ip route replace 10.200.0.0/24 via 192.0.2.10`, or on
  the LAN router. Ask the person before you change routes on BB's machine.
- `setup-token.sh` writes the token, the API URL, the node and the TLS
  fingerprint to `/root/bb-box/proxmox-token.env` on the host. It never
  prints the secret. Do not print that file either.
- The templates accept the SSH key `BBBOX_SSH_KEY` names,
  `/root/bb-box/ssh/id_ed25519` by default. bb-box must use that key.

## Get the token and key to bb-box without seeing them

Copy both files from the host into your thread's storage without printing
them, then read only the lines that are not secret:

```sh
umask 077
scp root@192.0.2.10:/root/bb-box/proxmox-token.env "$BB_THREAD_STORAGE/proxmox.env"
scp root@192.0.2.10:/root/bb-box/ssh/id_ed25519 "$BB_THREAD_STORAGE/proxmox-key"
grep -v SECRET "$BB_THREAD_STORAGE/proxmox.env"   # URL, node, token ID, fingerprint
```

Then add the backend. The key goes by `--secret-file`, which is read on the
machine BB's server runs on; if your thread runs elsewhere, ask the person
to put the key there, or leave the key out and see below.

```sh
grep '^PROXMOX_TOKEN_SECRET=' "$BB_THREAD_STORAGE/proxmox.env" | \
  bb box backend add proxmox-lxc \
    --field url=https://192.0.2.10:8006/api2/json --field node=pve \
    --field token-id='bbbox@pve!plugin' --field tls-fingerprint=<fingerprint> \
    --field linux-templates=9100 --field desktop-cpu-templates=9103 \
    --secret token-secret=PROXMOX_TOKEN_SECRET --secrets-stdin \
    --secret-file ssh-private-key="$BB_THREAD_STORAGE/proxmox-key" --check
```

Run it again without `--check` to save it. Delete the copies afterwards.

Left empty, `ssh-private-key` makes bb-box generate a key, and the backend's
checks give its public key; the templates must then be built with it.

## Fields worth knowing

| Field | What it takes |
| --- | --- |
| `linux-templates`, `desktop-cpu-templates`, `desktop-wayland-cpu-templates` | VMIDs, separated by spaces or commas. Empty offers none of that kind |
| `desktop-templates` | One line per GPU desktop template: its VMID. On a host without the GPU helper, a space and the GPU its device lines name, such as `9101 GPU-<uuid>`. Use `--field-file` or `--add-line` |
| `boxes-per-card` | The most of this install's boxes running on one card, 4 unless set, 0 for no limit. Unset, the replaced `desktops-per-gpu` is read, 0 included |
| `whole-cards` | A card to itself for a box: needs `bb-box-gpu` 0.4.3 or later. Unset, `general.wholeCards` says, off unless set |
| `gpu-memory-mib` | The memory a card must have free for a new server, 1024 unless set |
| `bridge`, `subnet`, `gateway`, `addresses` | Must match `/etc/bb-box/bb-box.env` when it changed them |
| `vmid-first`, `vmid-last` | The VMIDs boxes take. Keep other guests out of the range |
| `start-memory-margin-mib` | Free host memory, in MiB, that must remain after a guest starts, capped at a quarter of node RAM. Untouched RAM of running heavy VMs under 10 minutes old counts against it. 16384 (16 GiB) unless set. On both Proxmox LXC and Proxmox QEMU |
| `start-memory-wait-seconds` | Seconds a guest start waits for free host memory, low memory stalls and free swap before failing, polled every 10 s. 600 unless set; 0 refuses at once. On both Proxmox LXC and Proxmox QEMU |
| `start-memory-pressure-percent` | Highest memory stall percentage allowed before a guest starts, from the newest completed minute's mean (`cf=AVERAGE`) of Proxmox VE 9's 10-second samples in RRD data (up to two minutes old, or three minutes with the 60 s cache). Skipped on Proxmox VE 8 or when stale or missing. 5 unless set; 0 off; up to 99. On both Proxmox LXC and Proxmox QEMU |
| `start-swap-free-mib` | Free swap, in MiB, required on the node before a guest starts, capped at 5% of total swap (holds alone only without a usable Proxmox VE 9 memory stall reading); skipped when the node has no swap. 2048 unless set; 0 off. On both Proxmox LXC and Proxmox QEMU |
| `swap-percent` | Swap given to each container as a percentage of its memory, from 0 to 100, with a floor of 512 MiB. 25 unless set; 0 gives 512 MiB. Containers made with another value pick it up on a resize that changes their size, a restore or when made again. Lower it when containers' swap caps add up to more than host swap. On Proxmox LXC |
| `idle-cache-reclaim` | Reclaim cold inactive page cache from idle containers during upkeep (after warm top-ups) through cgroup `memory.reclaim` with `swappiness=0`, keeping 128 MiB of non-shmem file cache warm and leaving busy boxes, warm boxes, spares, active file pages, anonymous memory and shmem untouched. On (`true`) unless set. On Proxmox LXC |
| `idle-cache-minutes` | Minutes a running container must stay at low CPU before its cold page cache is reclaimed. 15 unless set; accepts 1 to 1440. On Proxmox LXC |
| `heavy-start-settle-seconds` | Seconds a running heavy VM (Windows, Android, or balloon off over 4 GiB) must be up before another heavy VM starts on the same node. 120 unless set. Containers do not wait for this delay. On Proxmox QEMU |
| `windows-balloon-min-percent` | Minimum memory, as a percentage of a Windows box's memory, for Proxmox's balloon device. 100 unless set (balloon equal to memory, no auto-ballooning); from 25 to 99, a cold-booted box starts at that floor and Proxmox adds about 100 MiB per cycle while host memory use is under 80%, and above 80% can shrink even a busy box to its floor. On Proxmox QEMU |

Both Proxmox backends on one node share a single start gate (decision 106):
recent heavy VMs and their untouched RAM are read from the node's running QEMU
VMs (covering multiple installs and manual starts), containers and ballooned
VMs never count as held, the effective margin is capped at a quarter of node
RAM and enforced at placement and in `bb box doctor`, free swap (capped at 5%
of total swap; holding alone only when no usable Proxmox VE 9 memory stall
reading exists) and Proxmox VE 9 RRD memory stalls (cached for 60 s per node,
ignored when over 3 minutes old, skipped when absent) are checked before
admission and reported by `bb box doctor` (warning when currently holding
starts, alongside a note that per-bank NUMA free memory is not read from
Proxmox's API), fitting guests bypass larger waiting ones without head-of-line
blocking,
and warm and spare refills check the gate before cloning with a wait of 0 s.

## GPU boxes

On a host with NVIDIA cards and its driver, the GPU helper gives each Linux
box and desktop its card: none, shared or a whole card. Ask the person
first: it runs as root on the host, and once its writes are on, bb-box's
token can give a box in its pool a card's device nodes. Follow "The GPU
helper" in `setup/proxmox-lxc/README.md`: build the templates on the host
with its driver, run `host/setup-gpu.sh`, which starts in a dry run, mark
running GPU desktops with `bb box gpu mark`, and after a day turn writes on
with `host/setup-gpu.sh --writes on --check`, then `--writes on`. Then set
the backend's GPUs fields above. Prove it with
`bb box acquire linux --gpu shared` and `nvidia-smi -L` in the box.

## Proxmox QEMU

It needs the Proxmox LXC host's settings, network and token: steps 1, 2, 3
and 5 above. Its connection, token and SSH key, left empty, are Proxmox
LXC's. Build templates on the host with `setup/proxmox-qemu/build.sh`:
`windows 9104` takes about 50 minutes, `linux 9106` and `linux-desktop 9107`
less, and `android 9108` needs nested virtualization and the Android SDK
licence. Keep its addresses and VMIDs apart from Proxmox LXC's:

```sh
bb box backend add proxmox-qemu --field windows-templates=9104 \
  --field addresses=10.200.0.150-10.200.0.254 --field vmid-first=9700 --field vmid-last=9799
```

Set `linux-templates`, `linux-desktop-templates` and `android-templates`
for the others, and `linux-kvm=true` when the build said KVM works in a
clone. BB Box enables the virtio balloon device on Linux VMs (`balloon` equal
to `memory`, so free page reporting returns large free page blocks without
auto-ballooning and they do not count as heavy) and on Windows boxes (`balloon`
set to `windows-balloon-min-percent` of `memory`, 100% by default so boxes
cold-boot at full memory with auto-ballooning off; lowering it starts cold
boxes at the floor, ramps up by about 100 MiB per cycle while host memory use
is under 80%, and above 80% lets Proxmox shrink even busy boxes to the floor,
decision 107). Windows does not return unused memory on its own today because
upstream `virtio-win` lacks free page reporting (PR 1657 open). Android VMs
keep `balloon` off. A Windows box counts as heavy at boot, and a spare or warm
one waits hibernated, so keep their counts small on a small host. When the
doctor warns that a Windows template's box user's password can expire, refresh
it with `bb box images build proxmox-qemu/<vmid>`, or rebuild it: its boxes
otherwise need a repair and one more restart as they start.

## Check and prove

`test/smoke.sh 9100 9900 10.200.0.50` on the host clones, starts, checks and
deletes a box with the token. Then `bb box doctor`, and a first box:
`bb box acquire linux --on proxmox-lxc`, or `windows-desktop --on
proxmox-qemu`. A Windows box takes a minute or two to join BB.
