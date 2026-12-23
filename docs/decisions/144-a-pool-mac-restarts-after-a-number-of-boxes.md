# 144: A pool Mac restarts after a number of boxes

Status: accepted, 23 December 2026. Extends
[047](047-a-physical-mac-is-an-ssh-pool-machine-lent-with-a-new-user-at-its-console.md).

## Context

On macOS 27.0.1 (26A434), a pool Mac suffered a kernel panic in the Secure
Enclave's key store (`SEP Panic: sks`) after every 38 or 39 resets. Ten of
eleven intervals between its restarts were 38 or 39 resets; the other was an
ordinary restart after 29 resets with no crash report, and the next crash
came 38 resets after it. Every crash that could be matched to a time came
during a reset, between boxes.

The exact cause is not proven. On macOS 27, each reset does two things that
could fill the key store, and the count alone cannot tell them apart:

- it deletes the previous box user and creates the next
  (`sysadminctl -deleteUser` and `sysadminctl -addUser`);
- it restarts userspace to sign the next user in
  (`launchctl reboot userspace`).

An ordinary full restart appears to clear whatever builds up. The helper
already has `restart` as a sign-in method in `begin_sign_in`, so restarting
the whole Mac during a reset before reaching 38 resets avoids the panic
without losing any box.

To count resets since the last full restart, the helper needs a boot marker
that stays the same across userspace restarts and changes on a full restart.
Measured on macOS 27.0 (26A428) in a VM:

- `launchctl reboot userspace`: `kern.bootsessionuuid` stayed unchanged, while
  `kern.boottime` moved by 0.4 s.
- `shutdown -r now`: `kern.bootsessionuuid` changed.

So `kern.bootsessionuuid` is the boot marker. `kern.boottime` is not used.

## Decision

1. **Setting and ownership.**
   bb-box owns the limit and the gate; the helper compares that limit with
   its own count while holding its lock. Each Mac line in `ssh-pool-machines`
   takes an optional `restart-after=<boxes>` option: a whole number from 0
   to 1000. It defaults to 30 on a Mac and `0` turns planned restarts off.
   On a Linux line, `restart-after` is a configuration error.
   `restartAfterToSend` in `protocol.ts` sends `restart-after=<n>` on stdin
   to `release` and `reset` only when `restartAfter > 0` and the Mac's
   `status` reports `restart.can=yes`. Other helper commands (`display`,
   `granted`) never send it.

2. **Boot record and count rules.**
   The Mac helper stores `/var/db/bb-box/last-restart` with `boot=<uuid>` and
   `generation=<n>` (or `generation=` empty when unknown), written atomically
   with `put`.
   - `note_restart` runs only under the helper's lock, in `init`, `claim`,
     before creating a fresh `resetting` marker in `reset`, and at the top
     of `finish` before renaming `owner` to `resetting`.
   - If the recorded boot differs from the present `kern.bootsessionuuid`,
     it writes the present boot. With no prior record, the recorded
     generation is empty (unknown), except in `init` when it has just
     created the `generation` file for a new Mac (recorded generation `0`).
     With a prior record for another boot, the recorded generation is the
     current generation, or, if `resetting` is present, the marker's
     generation plus 1 (because the restart happened during that reset).
   - If `status` runs before `note_restart`, it writes nothing.
   - The box count is `generation - recorded generation`, clamped at 0. It is
     `unknown` when the record is missing, the boot ID cannot be read, or
     the recorded generation is empty for the present boot. It is `0` when
     the record is for another boot.
   - An operator's own `machine reset` advances the generation and therefore
     counts toward the total. An operator's `machine reset` with no input
     passes no `restart-after`, so it never triggers a planned restart.
   - iOS slot users are not counted. Whether creating and deleting them
     affects the key store is not known, so a Mac that makes many iOS slots
     could still reach the fault, and the doctor's count does not include
     them.

3. **When a reset restarts the whole Mac.**
   In `finish` step 3, when no sign-in has started for the next user, the
   reset chooses a planned restart if `restart-after > 0`, the Mac can
   restart (checked again after `automatic_login`: readable boot ID,
   FileVault off, `autoLoginUser` is a box user, and `/etc/kcpassword`
   matches that user), and the count is either `unknown` or
   `count + 1 >= restart-after`.
   - A planned restart is never saved before it starts. Step 3 records the
     decision only in shell variables and writes no `/var/db/bb-box/signin`
     and starts no `loginwindow`. Step 5, after cleanup and the dirt check,
     calls `begin_planned_restart`, which checks that no person is at the
     console (sharing `begin_sign_in`'s check), writes `user`,
     `method=restart`, `since=<now>`, `planned=1` and `boot=<uuid>` to
     `/var/db/bb-box/signin` once, runs `later shutdown -r now`, prints
     `signin=restart`, and exits 10.
   - A reset that fails or is cut off before step 5 leaves no saved plan, so
     the next ask decides afresh from its own `restart-after`, `can_restart`
     and count. An operator's `machine reset` with no input never carries
     out an old plan.
   - A planned restart does not count as done until the Mac's boot ID has
     changed from the recorded one and the next user is at the console. On
     macOS 26, loginwindow can sign the next user in by itself once the old
     one is logged out; so step 3 decides the planned restart even when the
     next user is already at the console, and while `planned=1` and the boot
     ID is unchanged (or unreadable), `finish`'s early exit and `sign_in`
     treat the reset as not done and return exit 10 with `signin=restart`
     within the 480 s limit.
   - When `sign_in` sees the new boot ID and the next user at the console
     after a planned restart, it does not write `/var/db/bb-box/signs-in-by`
     and keeps `done=1` in `/var/db/bb-box/signin` until `resetting` is
     removed after writing the new generation, so an interrupted reset does
     not restart twice. `done=1` counts only while the next user is at the
     console: if they are not, `sign_in` removes `/var/db/bb-box/signin` and
     signs them in by `first_way`, not by a planned restart. An unplanned
     restart (after userspace fails) still writes `signs-in-by`.
   - Asked again while the Mac is restarting, the helper exits 10 with
     `signin=restart` and never restarts twice, even if the caller stops
     sending `restart-after` or sends `restart-after=1`.
   - If a planned restart has not changed the boot ID within 480 s (or the
     boot ID cannot be read), the helper removes `/var/db/bb-box/signin` and
     fails with exit 1 saying the Mac did not restart within 480 seconds. If
     the boot ID changed and nobody signed in within 480 s, it fails with
     the existing sign-in reason. Both take the Mac out of service.
   - An unknown count counts as reached, so the first reset after updating
     the helper on an existing Mac restarts the Mac once and establishes the
     count. This avoids silently running past the panic threshold with an
     untracked count.

4. **Mixed versions and capability reporting.**
   `VERSION` and `HELPER_VERSION` stay unchanged; `restart.can` in `status`
   is the capability.
   - New bb-box with an old helper: `status` omits `restart.can`, so
     `MacStatus.restart` is `null`. bb-box sends no `restart-after=` line,
     and the reset behaves as before. The doctor check
     `machine.<machine>.restart` warns to run `setup-mac.sh` again.
   - Old bb-box with a new helper: old bb-box ignores the `restart.*` lines
     in `status` and sends no `restart-after=` line, so the helper behaves
     as before.

5. **Time limits and doctor check.**
   `MAC_SILENCE_MS` rises from 5 minutes to 10 minutes so it covers the
   helper's 480 s full restart wait (with `RESET_TIMEOUT_MS` at 15 minutes).
   A waiting box sees `1 resetting` while the Mac reboots.
   The doctor adds `machine.<machine>.restart` (`<machine>: restarts`) for
   Macs: ok when off (0) saying bb-box plans no restart (with the count when
   known), ok when enabled and able to restart (showing count of limit, with
   how many more boxes remain or saying the next reset restarts when 1 or
   fewer remain, or saying the count is unknown and the next reset restarts,
   and giving only the count or that it is unknown while the Mac is
   resetting), warning when unable to restart (with the Mac's reason, saying
   bb-box plans no restart, and count), and warning when the helper is older
   (saying bb-box plans no restart). The helper may still restart the whole
   Mac as a fallback when restarting userspace does not sign the next user
   in.

## Consequences

- Pool Macs restart proactively every 30 boxes by default, before reaching
  the observed 38-to-39-reset panic interval on macOS 27.0.1.
- The first reset after a helper update on an existing Mac restarts the Mac
  once, taking longer than a normal userspace reset.
- A Mac that restarts mid-reset (planned or unplanned) or while a box holds
  it resets its count cleanly from the boot marker.
- iOS slot users are outside the count; if they turn out to contribute to
  the fault, slot tracking will need a separate decision.
- Nothing an agent reads changes.
