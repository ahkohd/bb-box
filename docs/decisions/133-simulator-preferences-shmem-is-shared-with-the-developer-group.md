# 133. Simulator preferences shared memory is shared with the developer group

Status: Accepted  
Date: 2026-12-13  
Extends: [064](064-ios-shared-hosts.md)

## Context

On iOS 27.0 (build 24A434, Xcode 27.0 on macOS 27.0), the simulator's `cfprefsd` uses one host-wide POSIX shared memory object across every local user, named `apple.sim.cfprefs.user.daemonv` (16384 bytes: 4096 32-bit generation counters, no preference values). When the object does not exist, the first simulator user to boot creates it with mode `0644`.

On a cold boot, if user A (for example a carried slot `bbd-i1`) boots a simulator first, user A owns `apple.sim.cfprefs.user.daemonv` with mode `0644` and advances its counters during boot. When user B (the box user or a second slot `bbd-i2`) later boots a simulator, user B's `cfprefsd` receives `EACCES` on `shm_open(O_RDWR | O_CREAT)`, logs a fault, and falls back to a private heap counter array starting at 0. User B's clients still open the `0644` object read-only and compare their cached counter against user A's frozen slot in shared memory (`com.apple.Accessibility` uses index 220).

Whenever user B's private counter catches up to user A's frozen integer (`Cached == Newest`), clients conclude preferences need no refresh and stop reading updates permanently:

- When user A booted once and left index 220 at 2 (as a shared host's first slot does), user B's `SpringBoard` started at `Cached: 2`, froze at boot, missed `_AXSSetAutomationEnabled(1)`, and failed every XCUITest launch with `XCTDaemonErrorDomain Code=18 "Timed out waiting for AX loaded notification"` (two of two runs in live trials).
- When user A ran two boots first and left index 220 at 6 or 8 (as `bb-box-check-ios` does when checking `bbd-i1` before the box user's devices), `SpringBoard` raced through `2 -> 4 -> 6 -> 8` as `_AXSSetAutomationEnabled(1)` wrote three keys: hitting `Cached == 6` froze `SpringBoard` mid-enable and timed out; reading 2 ms later skipped 6 and passed the enable, then froze at teardown when `testmanagerd` wrote 0.

We tested four alternatives on cold-booted macOS 27.0 clones:

1. **Root-owned `0600` (so no simulator maps shared memory).** Refuted. `CoreFoundation` logs `Couldn't map preferences shmem`, marks the preference source volatile (`going volatile, because unable to obtain shmem entry`), and refuses writes (`defaults write` exits non-zero with `attempt to set ... in non-persistent preferences domain`).
2. **Per-user shared memory names.** Unavailable: the literal name `apple.sim.cfprefs.user.daemonv` is compiled into Apple's signed iOS 27.0 `CoreFoundation`.
3. **World-writable `0666`.** Works, but grants every local account, including `nobody` and service accounts, write and unlink access to the counter array.
4. **Root-owned `_developer` group `0660`.** Works. Every simulator account on a BB Box host (`admin` in the Tart image, `bbbox-admin` on pool Macs via `setup-mac.sh` and `mac-ios.sh`, pool box users `bbx-*`, and shared host slots `bbd-*`) is in `_developer`. Any local account that runs simulators on a shared host must be in `_developer`; an account outside `_developer` (such as `nobody`) gets `EACCES` on `apple.sim.cfprefs.user.daemonv`. Because Darwin returns `EINVAL` from `fchown` on POSIX shared memory descriptors, the object is created as root with effective GID `_developer`, `umask(0)`, `shm_open(O_RDWR | O_CREAT | O_EXCL, 0o660)`, and `ftruncate(16384)`.

## Decision

1. `device-host` (version 8) owns a boot LaunchDaemon, `app.bb-box.device-host.sim-shmem` (installed by `device-host install` and kept loaded by `init` and `open`, logging errors to `/var/log/bb-box-device-host.log`). It runs `/bin/sh /usr/local/libexec/bb-box/device-host sim-shmem` at boot.
2. `device-host sim-shmem` serialises under `/var/db/bb-box/host/sim-shmem.lock`, ensures `apple.sim.cfprefs.user.daemonv` is owned by `root`, group `_developer`, mode `0660`, and at least 16384 bytes, and writes the current boot session UUID (`kern.bootsessionuuid`) to `/var/run/bb-box-sim-shmem.ready` (a path macOS clears at boot).
3. If the object already exists with wrong ownership, mode or size while any `launchd_sim` process is running (in the default device set or any custom set), `sim-shmem` leaves the running simulator's object untouched, removes the ready marker, and fails with exit code 1 and an error on standard error. If no `launchd_sim` is running, it unlinks the object and recreates it.
4. `install`, `init`, `open` (before changing settings, the closed marker or the held ports), `carry`, `claim` (for `ios`), and `boot_device` (`make` and `warm`) run this check and fail if it fails, so a shared host never silently lends a broken second slot. `resume` logs a failure to standard error without aborting boot recovery or pending sweeps.
5. Each slot's device server LaunchDaemon waits up to 30 seconds for `/var/run/bb-box-sim-shmem.ready` to hold the current boot session UUID before starting `bb-box-device.sh serve`, logging a timeout to `$HOME/.bb-box/device/server.log` and standard error if the wait runs out. This orders `sim-shmem` ahead of held slots' device servers on reboot.
6. Pool setup (`setup-mac.sh` and `mac-ios.sh`) adds the admin account (`bbbox-admin`) to `_developer` and verifies it can open `apple.sim.cfprefs.user.daemonv` read-write.
7. Each slot lender (SSH host pool, Tart and Namespace) checks the `device-host` helper version (8), refuses to offer new iOS slots on hosts running an older helper while keeping recovery and release of held boxes working, and warns in `bb box doctor` with the update step.
8. `bb-box-check-ios` checks that `/Library/LaunchDaemons/app.bb-box.device-host.sim-shmem.plist` is installed and that `apple.sim.cfprefs.user.daemonv` is openable read-write, owned by `root`, group `_developer`, mode `0660`, and at least 16384 bytes.

## Consequences

- **Rollout by backend:**
  - **Fresh Tart hosts** get the boot daemon from a refreshed iOS image and also receive the current `device-host` helper when BB Box starts the host (`init`).
  - **A Tart host already serving** with an older helper stops lending new iOS slots while its held boxes stay reachable and releasable; once its last box is released, BB Box deletes the host and starts a fresh one with helper version 8.
  - **SSH host pool Macs** pick up the new helper when an operator reruns `setup-mac.sh` (or `mac-ios.sh`). Until then, BB Box refuses to offer new iOS slots on them while keeping held boxes recoverable and releasable, and `bb box doctor` warns with the setup command. If a simulator is already running with the old `0644` object, `mac-ios.sh` installs the boot daemon and stops rather than unlinking under a running simulator: restart the Mac, then run the script again.
  - **Namespace hosts** receive the current setup archive (`mac-ios.sh` and `device-host`) each time a new host is made; an already-serving Namespace host with an older helper stops lending new iOS slots until its boxes are released and a fresh host starts.
- **Cross-slot isolation trade-off against [064](064-ios-shared-hosts.md):** Every slot on a shared iOS host (and any other member of `_developer` on the Mac) has read-write access to the 4096 32-bit generation counters in `apple.sim.cfprefs.user.daemonv`. Any local account that runs simulators on a shared host must be in `_developer`; one outside `_developer` gets `EACCES`. No preference values or credentials are stored in the shared memory object; preference files stay inside each slot's `0700` home directory. However, any writer can perturb counter integers to cause extra preference reloads or stale reads in another slot, and on Darwin any writer can call `shm_unlink` on the object name so later simulators attach to a different object. This matches [064](064-ios-shared-hosts.md)'s trust model: shared iOS hosts are not a security boundary between slots, and a thread that needs isolation from other boxes asks for `dedicated: true`.
- An already-running host whose `apple.sim.cfprefs.user.daemonv` was created `0644` by an older helper cannot be repaired while any `launchd_sim` runs; new slot operations fail loudly until every simulator shuts down or the host restarts.
- `app.bb-box.device-host.sim-shmem` is part of `device-host`'s daemon set and is removed alongside `app.bb-box.device-host` and `app.bb-box.device-host.ports`.
