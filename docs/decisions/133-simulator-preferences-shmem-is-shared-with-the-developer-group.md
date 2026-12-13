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
4. **Root-owned `_developer` group `0660`.** Works. Every simulator user on a BB Box host (`admin`, `bbbox-admin`, pool box users `bbx-*`, and shared host slots `bbd-*`) is already in `_developer`. `nobody` and other non-developer accounts receive `EACCES`. Because Darwin returns `EINVAL` from `fchown` on POSIX shared memory descriptors, the object is created as root with effective GID `_developer`, `umask(0)`, `shm_open(O_RDWR | O_CREAT | O_EXCL, 0o660)`, and `ftruncate(16384)`.

## Decision

1. `device-host` owns a boot LaunchDaemon, `app.bb-box.device-host.sim-shmem` (installed by `device-host install` and kept loaded by `init` and `open`, logging errors to `/var/log/bb-box-device-host.log`). It runs `/bin/sh /usr/local/libexec/bb-box/device-host sim-shmem` at boot.
2. `device-host sim-shmem` serialises under `/var/db/bb-box/host/sim-shmem.lock` and ensures `apple.sim.cfprefs.user.daemonv` is owned by `root`, group `_developer`, mode `0660`, and at least 16384 bytes.
3. If the object already exists with wrong ownership, mode or size while any simulator (`launchd_sim`) is running, `sim-shmem` leaves the running simulator's object untouched and fails with exit code 1 and an error on standard error. If no simulator is running, it unlinks the object and recreates it.
4. `install`, `init`, `open`, `carry`, `claim` (for `ios`), and `boot_device` (`make` and `warm`) run this check and fail if it fails, so a shared host never silently lends a broken second slot. `resume` logs a failure to standard error without aborting boot recovery or pending sweeps.
5. `bb-box-check-ios` checks that `/Library/LaunchDaemons/app.bb-box.device-host.sim-shmem.plist` is installed and that `apple.sim.cfprefs.user.daemonv` is openable read-write, owned by `root`, group `_developer`, mode `0660`, and at least 16384 bytes.

## Consequences

- Every shared iOS host (Tart image and Tart shared hosts, SSH host pool Macs, and Namespace hosts) gets the boot job and runtime check through `device-host`.
- **Cross-slot isolation trade-off against [064](064-ios-shared-hosts.md):** Every slot on a shared iOS host (and any other member of `_developer` on the Mac) has read-write access to the 4096 32-bit generation counters in `apple.sim.cfprefs.user.daemonv`. No preference values or credentials are stored in the shared memory object; preference files stay inside each slot's `0700` home directory. However, any writer can perturb counter integers to cause extra preference reloads or stale reads in another slot, and on Darwin any writer can call `shm_unlink` on the object name so later simulators attach to a different object. This matches [064](064-ios-shared-hosts.md)'s trust model: shared iOS hosts are not a security boundary between slots, and a thread that needs isolation from other boxes asks for `dedicated: true`.
- An already-running host whose `apple.sim.cfprefs.user.daemonv` was created `0644` by an older helper cannot be repaired while a simulator is booted; new slot operations fail loudly until running simulators shut down or the host restarts.
- `app.bb-box.device-host.sim-shmem` is part of `device-host`'s daemon set and is removed alongside `app.bb-box.device-host` and `app.bb-box.device-host.ports`.
