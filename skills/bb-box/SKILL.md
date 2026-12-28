---
name: bb-box
description: Boxes for BB threads, Linux, macOS or Windows computers for commands, builds, tests, servers and Docker, and the bb box command to set up, check and clean up their backends.
---

# bb-box

BB Box gives each BB thread its own boxes: Linux, macOS or Windows
computers that start in seconds. A box belongs to the thread that acquired
it. It goes when the thread releases it with `box_release`, or a few
minutes after the thread is archived or deleted. Boxes do not expire. Its disk goes with it, and so
does work not pushed to Git or copied out with `box_copy`.
To free a box's memory and CPU but keep its disk, stop it with `box_stop`.
When a box runs without answering after a failed start or resize restart,
`box_list` and `box_status` state that it does not answer, since when (UTC),
and the last error. When a start or resize restart fails and the provider
cannot report power, they state that the start failed, the last error, and
that BB Box does not know whether its guest runs; `box_status` and the
1-minute check settle it once the provider answers. While in either
condition, `box_stop`, `box_start` (which checks whether a running guest
answers without restarting it) and `box_release` work; commands, file
copies, snapshots, resizes and child threads are refused until it answers.
On a backend whose ordinary stop keeps a box's session, `box_stop` on an
unanswered box checks once more whether it answers (for up to 10 s): if it
answers, the ordinary stop runs and keeps its session; if it does not
answer, it is turned off and what is in its memory is lost while its disk
stays, so its next start boots it. The reply says which happened. A ready
box that stops answering keeps the ordinary stop. For a ready box that stops
answering, `box_run` reports the failure at once, and `box_list` and
`box_status` show the silence once a later check also fails at least 1
minute after the first failure; the words clear automatically once it
answers.

`box_transfer` transfers one of your thread's boxes as it is, with its disk,
running processes and snapshots, to another thread, by the thread's ID, or
to the user's machines with `to: "machines"`. The box then follows the
receiving thread: that thread is told it holds it, and it is released when
that thread is archived or deleted.
A box your thread receives that came from the user's machines, straight
or through other threads, is still one of the user's machines, and the
message that says your thread holds it says so: releasing it deletes it
and its disk, or keeps its home volume and deletes everything outside it
when it has one. `box_status` says so too, and `box_release` refuses such
a box: only the user releases it.
Your thread can no longer use a box it transferred, and archiving your
thread does nothing to it. A transfer is refused while BB Box works on the box, as
during a start, stop or snapshot, but not while your commands run in it:
the receiver reads a `box_run` job with `box_job`. `box_status` ends with
the box's last 5 events, such as who transferred it to your thread, stopped
it or took a snapshot.

- Never release, stop or resize another thread's box to free a GPU card.
- After an interrupted restore leaves a box's disk part-restored, starting
  it, restoring it again and releasing it are the person's call, not the
  agent's.
- `bb box setup docker` makes privileged containers (root on the machine
  that runs BB), so it needs the user's yes.
- Never answer one of BB Box's forms yourself, with `bb thread
  interactions` or any other way. Only the person answers them.

Most tools' answers end with a `Next:` line that names the tools that work
on the box next, and values they take. Answers and refusals state facts and pointers,
with no advice. The
tools, and each of their parameters, are in the
[tool reference](../../docs/reference/tools.md). This skill says what the
tools do not.

## Choosing a box

`box_list` shows the kinds on offer, their sizes, where each can come from
("On: ..."), and the project's images, with whether each has a spare ready
where it is built ahead, which its boxes claim at once (#440). The
[kinds reference](../../docs/reference/kinds.md) describes every kind.

`box_list` lists only the providers this thread's project may use. A
provider the user kept for certain projects comes first for their threads,
and is not listed for any other thread; naming it in `on` is refused. Only
the user changes which projects a provider is kept for. The thread's project is read when you
act: after the thread moves, or the user changes a provider's projects, a
box already there keeps working but cannot grow, restore onto a new guest,
be forked there or start a child thread.

A provider may make only some kinds. `box_list` names such providers under
"Providers that make only some kinds", and does not list them for the
other kinds: the next provider in order makes those, even for a project
the first is kept for. `on` that names one for a kind it does not make is
refused, and so is a fork of such a kind there.

A provider may be set to only when named. `box_list` marks such a provider
`(only when named)` and lists it under "Providers offered only when named".
An acquire without `on` skips it, even when it is kept for the thread's
project or when other providers are full. It holds no spares or warm boxes.
When every provider of a kind is only when named, `box_list` states that
the kind is offered only by naming a backend, and an acquire without `on`
is refused with `unknown_provider`. Naming it in `on` reaches it, subject
to any projects list the user set on it.

- A kind's providers say what their boxes are, in brackets after each
  name, where that differs: VMs, containers, or an SSH host pool's
  physical machines, each lent whole with its own cores, memory and, on a
  Mac, GPU and Xcode. A physical Mac gives its whole GPU and speed, and a
  VM gives root or a size of your own. `on` takes the
  name, with or without the brackets. `box_acquire` and `box_status` say a
  box's form on their Form line, such as "a physical Mac, lent whole".
- A kind can keep spare boxes ready at its default size, and then a box at
  that size is ready at once. On Proxmox's Windows
  VMs and Tart's macOS and Windows VMs, a spare waits stopped, and it takes
  a few seconds to resume.
- Linux boxes run Ubuntu 24.04 with build tools, Git, Python with `uv`,
  Node.js with pnpm and Yarn, Docker, `gh`, `rg`, `fd`, `jj`, and the Claude
  Code, Codex (complete release package with `codex-code-mode-host`) and Pi
  CLIs. Desktops add XFCE, Chrome, Mousepad, Ristretto,
  Evince and CJK fonts. Wayland desktops (`linux-desktop-wayland-cpu`) run
  Ubuntu 26.04 with Sway instead of XFCE, and the same apps on Wayland; X11
  apps do not run there.
- `sudo apt-get install -y <package>` works at once. If apt answers 404 Not
  Found, its package lists are out of date: `sudo apt-get update` refreshes
  them. `box_status` says whether
  the box user can use `sudo`.
- `linux-docker` is a `linux` box that always has Docker: it skips offers
  without it. A box in Docker runs no systemd, so `systemctl` does not work
  there.
- Docker images include Bubblewrap and socat. Nested Bubblewrap depends
  on the backend's [sandbox profiles](../../setup/docker/README.md#codex-and-claude-code-bubblewrap).
- `linux-vm` has a kernel of its own: it loads kernel modules, and runs
  systemd as on a real machine. `linux-kvm` runs VMs or emulators itself, through `/dev/kvm`: a VM on
  Proxmox, which starts in about 10 s,
  or a box on a Namespace Linux machine of its own, ready in about 25 s and
  billed by the minute. A plain `linux` box starts sooner than
  either.
- Windows boxes have Visual Studio Build Tools (MSVC and the Windows SDK),
  LLVM (`clang`), Rust (`cargo`, `rustc`), Node.js, and the Claude Code,
  Codex and Pi CLIs. They have no GPU: DirectX apps render on WARP,
  Windows' software renderer.
- Cloud providers cost money while a box exists, until it is released.

## Running commands

`box_run`'s description gives its timeout, its jobs after 270 s and how to
keep a server running. Its answers, and `box_job`'s, say what to do when
BB Box restarts. Beyond those:

- A command that exits with a non-zero code is not a tool error. A command
  that times out is.
- A box can stop on its own, as when its VM crashes. The tool's error and
  `box_status` say when and why. BB Box starts it again unless it crashed in
  the last 10 minutes.
- Each command has `BB_BOX_ID`, `BB_BOX_NAME`, `BB_BOX_KIND`, and
  `BB_HOST_ID` once the box is a BB machine. For a box held by a thread, it
  also has `BB_THREAD_ID` when its shell does not already have one; a user
  machine or spare sets no `BB_THREAD_ID`.
- BB Box writes the same settings to `~/.config/bb-box/env`
  (`~/.config/bb-box/env.ps1` on Windows), which shells in the box read. A
  command that cannot write that file, as on a full disk, still has its
  variables, and says `bb-box: the box's env file is not written.` on
  stderr.

## Copying files

`box_copy`'s description gives its sizes and paths. Beyond those:

- A copy that fails leaves the target as it was.
- The machine that holds the workspace or storage folder must be connected
  to BB, as it is while the thread runs there.

## References

- [references/devices.md](references/devices.md): iOS and Android boxes, simulator and emulator setup, computer use on a device, and `box_device` controls.
- [references/desktops.md](references/desktops.md): desktop computer use (`computer_windows`, `computer_launch`, `computer_observe`, `computer_screenshot`, `computer_act`, `computer_type`, `computer_take_control`) and the Files view.
- [references/recording.md](references/recording.md): recording a desktop or device screen with `box_record`.
- [references/snapshots.md](references/snapshots.md): `box_snapshot`, `box_snapshots`, `box_snapshot_delete`, `box_restore`, and `box_fork`.
- [references/images.md](references/images.md): project images (`box_image_draft`, `box_image_try`, `box_image_set`) and deleting images.
- [references/gpu-and-resize.md](references/gpu-and-resize.md): resizing boxes with `box_resize`, the `gpu` parameter and NVIDIA GPUs, and Docker data volumes.
- [references/platforms.md](references/platforms.md): macOS shared and dedicated boxes, `BB_PORT_BASE`, the macOS keychain, macOS permissions (`box_grant`), Windows details, and cloud providers.
- [references/bb-machines.md](references/bb-machines.md): GitHub access, git identity and project variables in a box; the enrolment wait for `box_acquire`, `box_run` and `box_start`; BB machine enrolment (`box_enrol`); and child threads (`box_thread`).
- [references/cli.md](references/cli.md): the `bb box` command (`doctor`, `setup docker`, `tools move`, `stats`) and `bb plugin logs bb-box`.
