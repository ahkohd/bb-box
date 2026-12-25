# Docker backend

This backend runs Linux boxes as containers on one Docker host: the Docker on
the machine that runs BB, another machine's over SSH, or a BB machine's,
through BB. It is the quickest way to try bb-box, as it needs only Docker. It
offers four kinds:

- **linux**: Ubuntu 24.04 with the same tools as a Proxmox LXC linux box,
  with a shared or whole GPU when GPU boxes are on;
- **linux-desktop-cpu**: XFCE and Chrome, drawn by the CPU, with computer use
  through Cua Driver;
- **linux-desktop**: the same desktop on one of the host's NVIDIA cards,
  shared or whole (off by default);
- **linux-desktop-wayland-cpu**: Sway on Wayland, drawn by the CPU. X11-only
  apps do not run there. It is on Ubuntu 26.04 (the Dockerfile's
  `UBUNTU_WAYLAND`), whose Sway and wayvnc carry the box's own pointer
  shapes, as the Proxmox LXC Wayland template is.

Boxes join BB as machines, as Proxmox LXC boxes do. By default each box is a
privileged container with a Docker daemon of its own, which its first
`docker` command starts (041).

bb-box runs the `docker` CLI on the machine that runs BB, and reaches inside a
box with `docker exec`, so it needs no network path to the containers (031). A
box is ready in about a second, on a local Docker host or over SSH with a
shared connection. How bb-box drives a box is in the
[architecture](../../docs/architecture.md#backends).

| Path | What it does |
| --- | --- |
| `build.sh` | Builds the images on the Docker host |
| `Dockerfile` | The images, made by the Proxmox LXC template's guest scripts |
| `customize.sh` | Runs those scripts inside the image as it is built |
| `start` | A box's main process: starts its services, then waits |
| `fork-hold` | Holds a fork's services, at its first start, until BB Box has checked its identity |
| `image-sources` | The files the images are built from. A change to any of them makes the images due |

## What you need

- Docker Engine with BuildKit on Linux, or Docker Desktop. bb-box is tested
  with rootful Docker 29 on Linux, and with Docker Desktop on Windows as a BB
  machine's (below). Rootless Docker needs systemd 252 or later, which lets
  it limit each box's CPU, and the cpuset controller delegated to its user
  (below); boxes there have no Docker of their own.
- The `docker` CLI on the machine that runs BB, on the PATH of the user BB
  runs as, and that user allowed to use Docker: on Linux, in the `docker`
  group.
- For a Docker host over SSH: that user logs in to it with a key and no
  prompt, as a user who may use Docker there.
- Memory for the boxes: bb-box keeps 4 GiB of the host's memory free by
  default, and a small linux box has a 4 GiB limit, so the host needs at
  least 8 GiB. A small desktop box has 8 GiB, so for one the host needs at
  least 12 GiB.
- Disk to build the images, on the Docker host: about 36 GB free for all
  three, 10 GB for the linux image alone and 18 GB for either desktop image
  alone. When space is short, `build.sh` prunes Docker build cache unused for
  24 hours first, prints how much it freed, measures again, and refuses only
  if space is still short.

Before you rely on it:

- **Not a security boundary.** A box is a container that shares the host's
  kernel, and its user may use `sudo`. A privileged box, the default, can take
  over the Docker host. Turn `privileged` off where the agents may not do
  that; boxes then have no Docker.
- **No systemd.** `systemctl` does not work in a box. Use a Proxmox LXC box
  for work that needs systemd.
- **No disk size.** Boxes share the host's disk, so a box cannot have a disk
  size of its own.
- **Chrome without its sandbox.** Docker's default seccomp profile stops
  Chrome's sandbox, so a desktop box runs Chrome with `--no-sandbox`.
- **x86_64.** The images are x86_64. On an Arm host, such as a Mac with Apple
  silicon, boxes run under emulation, slowly.
- **Enrolment.** A box joins BB by reaching BB's server URL from inside its
  container. If BB listens only on the Docker host's localhost, a box cannot
  reach it. Make BB listen on an address the containers reach, or turn off
  **Boxes join BB as machines** on the Boxes page of BB Box's settings: commands, copies,
  desktops and computer use work without it.

## What a box sees

A box sees its own cores and memory, as on Proxmox LXC:

- **Cores.** bb-box pins each box to as many of the host's CPUs as it has
  cores, so `nproc` and `make -j$(nproc)` say the box's cores.
- **Memory.** Where the host runs LXCFS, `free`, `/proc/meminfo`,
  `/proc/cpuinfo` and the uptime are the box's own. Without LXCFS they
  show the host's, though the box's limits still hold. Docker Desktop
  cannot have LXCFS.

To add LXCFS on a Linux Docker host:

```sh
sudo apt install lxcfs
sudo systemctl enable --now lxcfs
```

Boxes made after that see their own memory. Boxes made before keep the
host's numbers until they are made again.

If the Docker host is itself a Proxmox LXC container, there is nothing to
add: Proxmox's LXCFS serves the container, and bb-box uses it.

**Reload LXCFS, never restart it.** A restart breaks `free` and
`/proc/meminfo` in every running box until that box stops and starts.
Use `sudo systemctl reload lxcfs`. To stop anything restarting it, as
bb-box's Hetzner Cloud hosts do:

```sh
sudo mkdir -p /etc/systemd/system/lxcfs.service.d
printf '[Unit]\nRefuseManualStop=yes\n' | sudo tee /etc/systemd/system/lxcfs.service.d/keep-running.conf
sudo systemctl daemon-reload
```

**Rootless Docker** pins boxes only when systemd gives its user the
cpuset controller. Until then a box gets `OMP_NUM_THREADS`, which `nproc`
follows. To give it:

```sh
sudo mkdir -p /etc/systemd/system/user@.service.d
printf '[Service]\nDelegate=cpu cpuset io memory pids\n' | sudo tee /etc/systemd/system/user@.service.d/delegate.conf
sudo systemctl daemon-reload
```

Then restart the host.

The doctor checks both: **Cores a box sees** and **Memory and CPUs a box
sees**.

## Steps

### 1. Reach Docker

On the machine that runs BB, as the user BB runs as, check that the `docker`
CLI reaches the Docker host:

```sh
docker info                                 # the local Docker
DOCKER_HOST=ssh://user@host docker info     # a Docker host over SSH
```

Over SSH, let the `docker` calls share one connection, in that user's
`~/.ssh/config`. Each call is then about 0.2 s faster, and the doctor warns
when they do not share:

```text
Host docker.example.com
  ControlMaster auto
  ControlPath ~/.ssh/cm-%C
  ControlPersist 10m
```

Calls beyond sshd's `MaxSessions`, 10 by default, open their own
connections. ssh on Windows cannot share connections.

### 2. Build the images

bb-box never pulls an image. Build them on the Docker host, from a checkout
of bb-box anywhere the `docker` CLI reaches it:

```sh
git clone <bb-box repository> && cd bb-box
setup/docker/build.sh                                 # all three images
setup/docker/build.sh linux                           # one: linux, desktop or desktop-wayland
setup/docker/build.sh --tag example.com/linux:1 linux # one, under a name of your own
DOCKER_HOST=ssh://user@host setup/docker/build.sh     # on a Docker host over SSH
```

- Building all three takes about 15 minutes, mostly downloads. The images are
  `bbbox/linux:1`, `bbbox/linux-desktop:1` and
  `bbbox/linux-desktop-wayland:1`.
- `--bb-url https://bb.example.com` puts BB's app in the images, so a box
  joins BB without downloading it.
- The build starts from Ubuntu's image, pinned by digest, installs Ubuntu's
  packages from a pinned snapshot, and checks every other download against
  its pinned SHA-256. When the snapshot service has an outage, the build
  retries for a few minutes, then fails: run it again later.
- The Docker host keeps the build's downloads between builds, in two of
  BuildKit's cache mounts (#96): the pinned tool files (`bb-box-artifacts`)
  and Ubuntu's packages (`bb-box-apt`). Each holds only what the current
  pins and snapshot use, and each file is still checked, so a rebuild
  downloads only what changed.
- `build.sh` touches the host's shared Docker build cache only when a build
  would otherwise fail for space. Before refusing, it runs
  `docker builder prune --force --filter until=24h` (with
  `--max-used-space 4GB` on buildx 0.17 and later, such as Docker 27, 28, 29
  and Docker Desktop, or `--keep-storage 4GB` on older buildx), prints how
  much it freed, and measures free space again. Cache used in the last 24
  hours is never pruned, and nothing is pruned when the host already has
  enough free space.
- Once the images are built, `docker builder prune` frees the build cache by
  hand, the downloads too.
- `--arch arm64`, on an arm64 Docker host, builds `bbbox/linux:1-arm64` and
  `bbbox/linux-desktop:1-arm64` for microsandbox on a Mac (053), from the
  same scripts with their arm64 pins, as for Tart's Linux images. Ubuntu has
  no snapshots of its arm64 archive, so those packages come from the live
  archive. There is no Wayland desktop for arm64 yet.

### 3. Configure bb-box

On BB Box's settings page in BB, set up the Docker backend: fill in its
fields, press Check, then Save and turn on.

| Field | Default | Meaning |
| --- | --- | --- |
| `host` | empty | `unix:///path/to/docker.sock`, `ssh://user@host`, `tcp://host:port`, `wsl://distro` for Docker in WSL, or `bb:<machine ID>` for a BB machine. Empty uses the `docker` CLI's own default: `DOCKER_HOST`, its current context, or the local socket. `wsl://` reaches the daemon through `wsl.exe` and `docker system dial-stdio`. Do not use `tcp://127.0.0.1` on Windows: WSL's localhost forwarder drops attached output |
| `machine-docker-host` | empty | For `bb:<machine ID>`: where Docker is on that machine (`wsl://distro`, a unix socket or `tcp://host:port`). Sent when the relay opens, instead of the machine's `DOCKER_HOST`. On a Windows machine set `wsl://<distro>` |
| `linux-image` | `bbbox/linux:1` | The image of linux boxes. Empty turns them off |
| `desktop-image` | `bbbox/linux-desktop:1` | The image of linux-desktop-cpu and linux-desktop boxes. Empty turns them off |
| `wayland-desktop-image` | `bbbox/linux-desktop-wayland:1` | The image of linux-desktop-wayland-cpu boxes. Empty turns them off |
| `privileged` | on | Each box is a privileged container with a Docker daemon of its own. Off, boxes have no Docker |
| `sandbox-seccomp-profile` | empty | Absolute path to a seccomp JSON file where the Docker CLI runs. Set both sandbox fields and turn off Docker in boxes |
| `sandbox-apparmor-profile` | empty | Name of a dedicated enforcing AppArmor profile loaded on the Linux Docker host. See [Codex and Claude Code Bubblewrap](#codex-and-claude-code-bubblewrap) |
| `home-volume` | off | Each box made after this is on gets a named volume at `/home/box`, so its home outlives its container. See [Home volume](#home-volume) |
| `gpus` | off | GPU boxes: offers linux boxes with a GPU and linux-desktop boxes, on the cards the NVIDIA Container Toolkit lists. Unset, the replaced `gpu-desktops` is read |
| `boxes-per-card` | 4 | Boxes per card: the most boxes on one card, servers and desktops, running or stopped, of every install. At least 1. Unset, the replaced `desktops-per-gpu` is read |
| `whole-cards` | unset | Whether a box may have a card to itself. Unset, the install-wide option `general.wholeCards` says, which is off unless set |
| `gpu-memory-mib` | 1024 | The memory a card must have free, when last read, for a new server to be placed on it. A desktop needs 384 MiB |
| `network` | `bbbox` | The network bb-box makes for its boxes, on which they reach the internet but not each other |
| `boxes` | 10 | The most bb-box containers on the host, running or stopped, of every bb-box install that uses it |
| `reserve-memory-mib` | 4096 | A new box is refused when the host would have less memory than this left, after the limits of the running boxes |

From a terminal, `bb box config show --json` prints the configuration, and
`bb box config apply <file>` saves it. The Docker backend's entry is
`{ "id": "docker", "type": "docker", "enabled": true, "fields": {} }`.

#### Home volume

With `home-volume` on, each box has a volume `bbbox-<box ID>-home` at
`/home/box`, labelled `bbbox.install`, `bbbox.box` and `bbbox.home`. A box's
container can then be made again on a new image with `bb box rebuild` while
its home, and so its BB machine, stays. The
[guide](../../docs/guide/home-volume.md) covers the commands, the JSON they
print and their error codes, the volume's lifecycle, and how to back it up,
restore it and move an existing box's home into one. In short:

- Removing a machine in the panel or with `bb box machines remove` keeps its
  home volume and names it, unless you tick **Also delete its home volume** or
  pass `--delete-home`. With `--json`, `bb box machines remove` answers
  `"home": "kept"`, `"deleted"`, `"none"` or `"unknown"`. A machine transferred
  to a thread keeps its volume when it is released. Every other release deletes
  it. `bb box doctor` lists kept volumes as a passing check.
- `bb box machines add <kind> --home <box ID>` attaches a kept home volume to a
  new machine of your own, reusing that box ID and replacing any `gone` or
  `failed` record for it. It works with `home-volume` on or off, mounts the
  volume without seeding, and refuses volumes that are empty, mounted
  elsewhere, unlabelled or owned by another UID.
- A rebuild keeps the home and Docker volumes, and replaces the rest of the
  container with the configured image.
- A box with a home volume cannot be snapshotted, restored or forked.
- It works with `privileged` on or off, with the sandbox profiles, LXCFS and
  GPU cards, and on every host kind, as the volume is made through the same
  `docker` CLI as the container.
- **The image's home is a seed.** Docker copies `/home/box` from the image into
  a volume once, at its first mount. Tools that BB updates in place stay
  there: Claude Code, Codex and Pi, and BB's app. Install every other tool
  system-wide, so it follows the image at each rebuild.

#### Custom images

`linux-image`, `desktop-image` and `wayland-desktop-image` may name an image
you build `FROM` one of BB Box's standard images, to add system-wide tools,
policy files under `/etc` or scripts under `/usr/local/bin`. BB Box makes each
box on exactly the tag the field names, and a rebuild uses the same tag.

BB Box never rebuilds, retags, removes or judges the age of an image whose
labels show it did not build it. `build.sh` labels each image it builds with
`bbbox.built-as`, the image's name, and `bbbox.built-contents`, a hash of its
layers, settings and labels. An image built `FROM` one inherits both labels. So
a configured image is not BB Box's when the second label does not match what the
image holds, whatever its name. An image without the second label is not BB
Box's when the first one names another image.
The nightly refresh and `bb box images list` leave it alone, and the doctor
checks only the contract below. Give a custom image a name of its own.

An image with no `bbbox.built-as` label counts as BB Box's, whatever its name,
as nothing tells who built it. That covers images `build.sh` built before it
wrote the label, and images built `FROM` those: the refresh rebuilds them and
the doctor judges them. Build the standard images again before you build on
them.

To build a standard image under a name of your own, give the configured name to
`--tag`, such as `build.sh --tag example.com/linux:1 linux`. The label follows
`--tag`, so the image stays BB Box's.

A standard image under another name from `docker tag` stays BB Box's too, as the
hash still matches. The refresh moves the configured name to its new build, and
leaves the image's other names as they are. An image from a `build.sh` that
wrote no `bbbox.built-contents` counts as custom under another name: build it
again to have it refreshed.

A custom image keeps:

- The labels `bbbox.image-version` (equal to the standard image's, `1`) and
  `bbbox.fork-hold` (`1`, for forks). Building `FROM` a standard image keeps
  them. The doctor fails without the first, and says forks are refused
  without the second.
- The start command, `/usr/local/sbin/bb-box-start`, and its helpers,
  including `/usr/local/libexec/bb-box/fork-hold` and
  `/usr/local/sbin/bb-box-identity`.
- The `box` user, uid 1000, with its home `/home/box`, passwordless `sudo`, and
  the agent CLIs in its home.
- `/usr/share/bb-box/image.json`, the image's record.
- Bubblewrap and `socat`, where nested sandboxes are used.

Do not change what the image puts in `/home/box` after the standard image.
With a home volume, whatever the image holds there is only a first-mount seed.

#### Codex and Claude Code Bubblewrap

Standard Docker images include `bwrap` and `socat` after a rebuild.
Docker's default policies can still deny the namespaces and mounts needed
for nested sandboxing. Custom images need non-setuid Bubblewrap.

On an unprivileged backend, set both administrator-supplied profiles in
the backend's `fields`, for example:

```json
{
  "privileged": false,
  "sandbox-seccomp-profile": "/etc/bb-box/nested-seccomp.json",
  "sandbox-apparmor-profile": "bbbox-nested"
}
```

The seccomp file must be plain UTF-8 JSON without a byte order mark
(BOM), which Docker rejects, and readable where the Docker CLI runs: on
BB's server, including for remote Docker contexts, SSH and BB relays, or
inside the selected distribution for a direct `wsl://` backend. The
AppArmor profile must already be loaded in enforce mode on the daemon's
Linux host. That host must allow unprivileged user namespaces under the
profile. BB Box does not install policies or alter host settings.

Run `bb box doctor`, then acquire a fresh box. Doctor checks each available
image offline as the box user. New containers, including image builds,
restores and forks, use the configured profiles and must pass the
required check before use. Existing containers keep their original
profiles. Starting a box made with sandbox profiles checks Bubblewrap
each time and stops the container again if the check fails, so a box
whose Bubblewrap is broken inside will not start and its files stay
reachable only with `docker cp`. An interrupted acquire reuses a container only when Docker's
recorded security options match the requested AppArmor name and seccomp
JSON (ignoring whitespace between tokens). BB Box applies the same
comparison before claiming a spare, including a project's image spare.
Saving a new sandbox policy starts upkeep to replace incompatible or
unverifiable spares, and acquiring a box through BB Box checks the
policy at once and skips outdated spares before upkeep finishes.
Upkeep keeps spares when the Docker daemon is temporarily unreachable
so an outage does not drop them. Picking an enrolled spare directly in
BB's machine picker before upkeep replaces it keeps its old container
policy. BB Box cannot compare the contents of the loaded AppArmor
policy.

The required probe checks AppArmor enforcement, seccomp filter mode, and
Bubblewrap with user, IPC, PID and network namespaces and a read-only
root. It retries without fresh procfs only after a recognised procfs mount
denial. The retry keeps the namespaces and Docker profiles, but the
existing procfs can show the outer container's processes.

After the required trial passes, Doctor runs optional Claude Code Bash
and `socat` trials and an optional shared-network trial without
`--unshare-net`, each in its own labelled offline container with its own
timeout. The optional trials share what is left of Doctor's time after
the required checks (up to 10 seconds) and may be skipped when little
time remains. A failure or timeout in an optional trial does not fail the
required check. Doctor removes a timed-out probe container directly by its
generated name, and later doctor runs and sweeps remove leftover labelled
probe containers once their lifetime has expired.
Doctor reports both network variants and whether each used fresh or
existing procfs. The shared-network trial models BB's Codex **Accept
Edits** mode (`workspace-write` with `networkAccess: true`). Sandboxed
commands in that mode share the box's network and can reach what the box
can reach. The filesystem sandbox still applies. The trial itself runs
with Docker networking disabled and does not test connectivity. Doctor
does not run either CLI, Claude's seccomp helper or its network proxy.
BB Box does not change agent settings or weaken Docker's security
options to make any probe pass.

##### Example deltas for a disposable host

These are test-only observations from Ubuntu 24.04 on amd64, Linux 6.8,
Docker 29.1.3, Bubblewrap 0.9.0, Codex 0.179 and Claude Code 2.1.341.
They are **not a vetted general-purpose policy**. The mount allowances
are broad and affect the container, not just Bubblewrap. Review both
policies together for your kernel and binaries. Use the audit log to
identify denials; do not copy syscall argument numbers across architectures.

Starting from [Moby seccomp v0.2.3's default.json](https://github.com/moby/profiles/blob/seccomp/v0.2.3/seccomp/default.json),
keep the default deny action and existing restrictions. The test added
`SCMP_ACT_ALLOW` rules with argument index 0 and `SCMP_CMP_EQ`:

| Syscall | Argument 0, one equality rule per value |
| --- | --- |
| `clone` | `0x78020011` (Codex, isolated network), `0x50020011` (Claude dependency trial), `0x70020011` (Claude Bash) |
| `unshare` | `0x10000000` (`CLONE_NEWUSER`), `0x20020000` (`CLONE_NEWPID \| CLONE_NEWNS`) |

A later live test on amd64 Linux 6.18.15 and Docker 29.6.2 used an earlier
BB Box build (`fef0235f`). Doctor passed the isolated trial, but a real
BB Accept Edits thread with Codex 0.179.0 failed at `clone` with
`EPERM`. Its flags were `CLONE_NEWNS`, `CLONE_NEWIPC`, `CLONE_NEWUSER`,
`CLONE_NEWPID` and `SIGCHLD`: `0x38020011`, without `CLONE_NEWNET`.
Adding a separate exact `clone` equality rule for that value and
recreating the box fixed the launch. Allow it only if the intended
workload needs the shared-network variant; it is not a replacement for
the isolated rule.

On that earlier build, real BB Codex and Claude Code 2.1.353 threads
created workspace files and reported the parent directory protected.
Codex shared the box network. Claude used `enableWeakerNestedSandbox: true`
and a separate network namespace. This verifies the workloads on that
build, not the Doctor trial.

The test also allowed `mount`, `umount2` and `pivot_root`. Use decimal
integers for the values in JSON. For AppArmor, the test used a separately
named profile derived from `docker-default`. It replaced the blanket
`deny mount,` (an explicit deny wins), kept the other restrictions
including `signal (receive) peer=runc,` and `signal (receive) peer=crun,`
from current `docker-default`, and added these rules:

```text
signal (receive) peer=runc,
signal (receive) peer=crun,
mount options=(rw,silent,rslave) -> /,
mount fstype=tmpfs,
mount options in (bind, rbind, ro, rw, remount, nosuid, nodev, noexec, relatime, silent),
mount fstype=proc,
mount fstype=devpts,
remount,
mount options=(rw,silent,rprivate) -> /oldroot/,
mount options=(rw,rprivate) -> /,
pivot_root,
```

Keep both `signal (receive)` lines in the derived profile. Without them,
AppArmor denies `runc`'s kill signal, so `docker rm -f` takes about 10 s
instead of 0.1 s and a timed-out doctor probe's container stays running
for about 10 s after `bb box doctor` returns.

##### Verify in a disposable box

Check `docker inspect` for `Privileged: false`, the two `SecurityOpt`
entries, and no added capabilities or host Docker socket. As the regular
box user, prepare a workspace and an otherwise writable sibling:

```sh
scratch=$(mktemp -d "$HOME/bwrap-check.XXXXXX")
mkdir "$scratch/work" "$scratch/outside"
cd "$scratch/work"
git init -q
touch ../outside/marker && rm ../outside/marker
```

For Codex versions with the `:workspace` permissions profile, run:

```sh
codex sandbox --permissions-profile :workspace -- sh -c 'touch inside-codex; touch ../outside/codex'
```

Confirm `inside-codex` exists and `../outside/codex` does not. The
second write must report a filesystem denial, not a sandbox startup error.

To verify Claude Code Bash, use a fresh guest without sandbox overrides.
Sign in there normally; this check can incur model usage. Pass settings
for this invocation only:

```sh
claude --tools Bash --settings '{
  "sandbox": {
    "enabled": true,
    "failIfUnavailable": true,
    "allowUnsandboxedCommands": false,
    "excludedCommands": []
  }
}'
```

Ask it to run exactly `touch inside-claude; touch ../outside/claude` once
with Bash. Inspect the actual tool call and result: the first file must
exist and the sibling write must report a filesystem denial. Startup,
authentication and tool approval failures do not count as a pass.

In the test guest, Claude's normal Bash launch could not mount
`/newroot/proc` even with the clone rules. If you accept the outer process
view described above, you can separately test with
[`enableWeakerNestedSandbox`](https://code.claude.com/docs/en/settings-reference.md#sandbox-enableweakernestedsandbox)
set to `true` in the same `sandbox` object. That setting need not be
enough: Claude's `apply-seccomp` helper also called both `unshare`
variants above and made `/` recursively private (`MS_REC | MS_PRIVATE`).
Verify the real Bash launch; enabling the setting is not a policy fix.

#### A cloud server

A server rented from a cloud provider, such as Hetzner Cloud, can be the
Docker host as a BB machine, with nothing open to the internet: see
[a cloud server as a Docker host](../../docs/guide/cloud-docker-host.md).

#### Docker Desktop on a Windows PC

A Windows PC with Docker Desktop can be the Docker host as a BB machine,
reached through BB (042), not over SSH. Docker Desktop runs only while
someone is signed in to Windows: for a PC that hosts boxes with nobody signed
in, use [Docker in WSL](../docker-wsl/README.md) instead.

1. Install WSL and Ubuntu, in PowerShell as an administrator:
   `wsl --install -d Ubuntu`. Restart Windows if it asks.
2. In Ubuntu, pick the user BB will run as. Make it the default user, under
   `[user]` in `/etc/wsl.conf`, so Docker Desktop puts it in the `docker`
   group. Turn on linger for it, so its services run with nobody logged in:
   `sudo loginctl enable-linger <user>`.
3. Install Node.js 22.19 or later, with npm, which BB's installer needs.
4. Install Docker Desktop with the WSL 2 backend. In its settings, turn on
   Start Docker Desktop when you sign in, and WSL integration for Ubuntu
   under Resources.
5. Check that `docker version` in Ubuntu, as that user, shows the server.
6. Add Ubuntu to BB as a machine, as that user. If BB's app was there before
   step 4, restart the user's services so it has the group:
   `sudo systemctl restart user@$(id -u <user>).service`.
7. In BB Box's settings, select **Add backend**, and select **Add** beside the machine under **Docker on your BB machines**.

Then:

- Docker has the memory WSL gives its VM, half the PC's by default. Set
  `memory` in `.wslconfig` in your Windows profile for more.
- `build.sh`'s check of free disk sees Docker Desktop's virtual disk, not the
  Windows drive: make sure the drive has about 36 GB free.
- After 5 minutes with no containers running, Docker Desktop's Resource Saver
  pauses Docker, and the next call takes about 2.5 s.

#### GPU boxes

A box with a GPU gets one NVIDIA card through the Container Device Interface
(CDI): a linux box with a shared GPU or a whole card, and a linux-desktop. On
the Docker host:

1. Install the NVIDIA driver and the
   [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).
2. Generate the toolkit's CDI spec, which names each card:
   `sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml`. Run it again
   after each driver upgrade. In WSL the spec has one device for every card,
   `nvidia.com/gpu=all`, and bb-box gives it to each box with a GPU.
3. Docker Engine 28.2 and later read CDI specs by default. For an older one,
   set `"features": {"cdi": true}` in `/etc/docker/daemon.json` and restart
   Docker.
4. Check that `docker info` lists the cards under Discovered Devices, then turn
   on **GPU boxes** in the backend's GPUs section in BB Box's settings, or
   with `bb box backend set docker --field gpus=true`.
5. Check it worked, from BB, then in the box:

   ```sh
   bb box acquire linux --gpu shared
   nvidia-smi -i "$NVIDIA_VISIBLE_DEVICES"
   ```

bb-box reads each card's UUID, model and memory with `nvidia-smi` in a
short-lived container given the cards, never loading them. If that fails, a
card the spec names by index still takes shared boxes, but no whole one. A shared box goes
to the card with the fewest boxes, then the most memory free, and needs
`gpu-memory-mib` free on it for a server, 1,024 MiB unless set, or 384 MiB
for a desktop, when last read. A whole box goes to a card no box holds, of
any install, where whole cards are on: the **Whole cards** switch in the
backend's GPUs section, or `bb box backend set docker --field
whole-cards=true`. A stopped box keeps its card.

bb-box sets `CUDA_VISIBLE_DEVICES` and `NVIDIA_VISIBLE_DEVICES` to the box's
card in the container's environment and in `/etc/environment`, so CUDA in
`box_run`, a terminal, `sudo -i` and a service started from either uses the
box's card. A desktop's session and its services get them from the image's
start script, in images built by this bb-box's `build.sh`. They choose a card; they are not a fence: `nvidia-smi` lists
every card the box can open, and `nvidia-smi -i "$NVIDIA_VISIBLE_DEVICES"`
shows its own.

- **With Docker in boxes on**, every box is privileged and can open every
  card, with a GPU or without. None and Whole card are where BB Box places
  boxes, not what a box can reach.
- **In WSL**, every box with a GPU has every card, as they are one device.
- A container's devices are fixed when it is made, so a box's GPU cannot be
  added, removed or moved to another card. Shared and whole switch live with
  `box_resize gpu` or `bb box resize --gpu`; the switch is this install's,
  and another install on the host sees the part a box was made with.
- A desktop whose card cannot drive its display falls back to the CPU, and
  the reason is in the container's log.
- Give each Docker daemon one backend. Where two of an install's backends
  that are on reach the same daemon, bb-box places GPU boxes there through
  the one whose ID sorts first, makes boxes with no GPU through either, and
  the doctor warns on both. A daemon is its engine ID with its name and its
  Docker root, so cloned hosts are told apart.

## Check it worked

Run `bb box doctor`. It checks the `docker` CLI, the daemon, that Docker can
limit a box's CPU and memory and pin it to its cores, whether boxes see
their own memory through LXCFS, each image, the network, Docker in boxes, the
cards when GPU boxes are on (each card's boxes, a whole card with another box
on it, a card over its limit, and other installs' GPU boxes), and the room on
the host. For each image it:

- fails when the image keeps an older contract than bb-box needs;
- warns when the image is more than 14 days old, has another build of BB's
  app than BB's server gives, or was built with other pins than this
  bb-box's.

To try the backend without BB, run the conformance suite from a checkout of
bb-box. It acquires a box of each kind whose image is set, checks it, and
releases it; without BB it skips enrolment, and says so:

```sh
npm install
echo '{ "backends": [{ "id": "docker", "type": "docker", "enabled": true, "fields": {} }] }' > docker.json
npm run conformance -- --backend docker --settings docker.json
```

## Update

- **Images rebuild each night** once the nightly run is set up
  ([setup](../README.md#rebuild-images-each-night)): BB Box builds a new
  image, checks a box of it, then moves the image's tag to it. The old image
  is removed straight away when no container uses it; otherwise it stays
  untagged until those containers go, when BB Box's maintenance prunes
  untagged images that carry BB Box's image labels. Images without BB Box's
  labels are left alone; untagged images built `FROM bbbox/*` inherit BB
  Box's image label and are pruned when unused and dangling.
- **Rebuild by hand** with `build.sh`. BB's app is the images' last layer, so
  after it changes, `build.sh` installs the new app and keeps the rest
  cached.
- **On a BB machine**, bb-box builds an image again itself when it has no
  record, an older contract, or another build of BB's app.
- **A change to a file the images are built from**, one that
  `image-sources` lists or one in the guest folder, makes them due. Add a
  file the Dockerfile copies or binds to `image-sources` too: a test fails
  until it is there.
- **After a driver upgrade** on a GPU host, generate the CDI spec again.

## Remove

1. In BB, release the backend's boxes, turn the backend off and remove it on
   BB Box's settings page.
2. On the Docker host, remove what bb-box left: its containers, its network
   and its images.

   ```sh
   docker ps -a --filter label=bbbox.box              # any boxes left
   docker network rm bbbox
   docker volume ls --filter label=bbbox.home         # kept home volumes
   docker image ls 'bbbox/*'
   docker image ls 'bbbox-image/*'                     # projects' images
   docker image rm <image>
   docker builder prune
   ```

## When it goes wrong

- **"has no image"**: build the images (step 2) on the Docker host the
  `host` field names.
- **"permission denied" on the Docker socket**: add the user BB runs as to the
  `docker` group, then restart BB. For a BB machine's Docker, that is the
  user BB's app runs as: restart its services so it has the group,
  `sudo systemctl restart user@$(id -u <user>).service`.
- **A box does not come up**: `docker logs bbbox-<box ID>` shows its main
  process's output. bb-box's error gives the last lines too.
- **A box does not join BB**: see Enrolment, under What you need.
- **Each `docker` call is slow over SSH**: share one connection (step 1).
- **Rootless Docker refuses a box's CPU limit**: its systemd is older than
  252. The doctor fails and gives the fix.

## Room for snapshots

Snapshots share Docker's disk. Allow the changed disk bytes once on overlay2 or
twice on the containerd image store, plus a copy of the box's Docker volume.
BB Box checks room before taking one. A restore or a fork copies the snapshot's
Docker data again, for the new container. A fork needs its box made from
images built with `fork-hold`: build them again, then make the box again. A
take pauses the box; see
[Snapshots](../../docs/guide/snapshots.md#docker).

A snapshot you keep stays on the engine after its box is released, as its
image, its copy of the Docker data and a keep tag,
`bbbox-kept/<install>/<snapshot>:<yyyy-mm-dd>`, until BB Box deletes it
after its date. It takes what no other image or container on the engine uses,
and up to its whole size once the box's image is refreshed. A running fork of
it uses its layers, so then only its Docker data is its own. The Keep dialog and the Kept
snapshots check in `bb box doctor` say both. BB Box refuses to remove the
Docker backend from its settings while the engine holds any of its snapshots,
kept or not: delete them first with `bb box snapshot delete <box> <snapshot>`,
as `bb box snapshot list --all` names them.

### Snapshots with LXCFS

Docker snapshots include the box's disk and Docker data. Hosts with LXCFS
also support them, including boxes with existing writable LXCFS binds.
The snapshot image does not include the mounted LXCFS file contents.
See [snapshots](../../docs/guide/snapshots.md#docker) for pause estimates,
crash recovery, restores, forks and Keep.
