# 141: A pool Mac restores its system privacy grants and reports missing ones

Status: accepted, 21 December 2026. Extends
[058](058-a-mac-with-sip-off-grants-its-box-users-macos-permissions.md) and
[047](047-a-physical-mac-is-an-ssh-pool-machine-lent-with-a-new-user-at-its-console.md).
Partly supersedes
[058](058-a-mac-with-sip-off-grants-its-box-users-macos-permissions.md), on
noting only row keys at claim and deleting only added rows at reset.

## Context

On a Mac of the SSH host pool with System Integrity Protection off, a box can
run `tccutil reset Accessibility` or `tccutil reset ScreenCapture` with no
bundle ID, or with `com.trycua.driver`, which clears the Mac's own rows in the
system TCC database for Cua Driver, `/usr/bin/osascript` and
`/usr/libexec/sshd-keygen-wrapper` (#1690).

Decision 058 stored only each row's key at claim in `tcc-before` and deleted
added keys at reset. A row a box deleted, or changed from allowed to denied,
stayed that way, and the next claim recorded the damaged database as its
baseline. Every later `macos-desktop` box on that Mac then failed computer use
and viewer input without saying why.

In addition, `box_grant` takes an app's client from its `CFBundleIdentifier`
and refuses only Apple's bundle IDs, shells, terminals and interpreters. A box
can therefore sign an app of its own as `com.trycua.driver`, grant it a
permission, and obtain a system row under Cua Driver's key carrying the box's
own `csreq`. Checking a required grant by key and `auth_value` alone would
count that planted row as healthy and keep it for later boxes.

## Decision

**At each claim, the Mac helper snapshots whole rows of the system `access`
table; at each reset, it restores deleted and meaningfully changed rows in one
transaction, restarts Cua Driver only when rows were put back, and every
`machine status` checks the required grants live.**

1. **Whole-row snapshot.** With SIP off and a known schema (macOS 26's 17
   columns or macOS 27's 19 columns, as `tcc_known` checks), `machine claim`
   copies the system `access` table into `/var/db/bb-box/tcc-snapshot.db` with
   the claim's generation and column list in a `meta` table. Storing the
   snapshot in SQLite keeps every value's SQLite type and every `csreq` or
   indirect-object BLOB byte for byte. Before taking a snapshot, a claim always
   removes any earlier snapshot (`tcc-snapshot.db`, `tcc-before`,
   `cua-restart`), even when it takes none (SIP on, unknown schema, unreadable
   database or missing `sqlite3`). When SIP is off and the schema is known,
   snapshot reads and writes retry up to 3 times with a 5 s busy timeout; if
   the snapshot still fails, `machine claim` fails with a clear message and
   undoes itself so a box is never lent without a baseline.
2. **One-transaction restore.** During `finish`, when `tcc-snapshot.db` belongs
   to the generation being reset, SIP is off, and the live database's schema is
   known and matches the snapshot's columns, the helper attaches the snapshot
   and updates the live database inside one `BEGIN IMMEDIATE ... COMMIT`
   transaction:
   - removes rows whose primary key `(service, client, client_type,
     indirect_object_identifier)` is not in the snapshot;
   - puts back, whole, rows that were deleted or whose meaningful columns
     (`auth_value`, `auth_reason`, `auth_version`, `csreq`, `policy_id`,
     `indirect_object_identifier_type`, `indirect_object_code_identity`,
     `flags`) changed in value or SQLite type;
   - leaves alone rows that differ only in bookkeeping columns
     (`last_modified`, `last_reminded`, `pid`, `pid_version`, `boot_uuid`,
     `reminder_count`, `one_time_reprompt_eligible`).
3. **Healthy required grants and keeping a person's repair.** A required grant
   is healthy only when its row has `auth_value` 2 (as an integer) and a
   non-empty `csreq` BLOB equal to the designated requirement of the Mac's own
   installed program (`/Applications/CuaDriver.app`, `/usr/bin/osascript`, or
   `/usr/libexec/sshd-keygen-wrapper`), read with `codesign -d -r-`. A row with
   no `csreq` is not healthy. The helper compiles each installed program's
   designated requirement with `csreq -r- -b /dev/stdout` and compares raw
   bytes first; only when raw bytes differ does it decode both blobs with
   `csreq -r- -t` and compare canonical text for exact equality (so two binary
   encodings of the same requirement still match). It never tests whether the
   installed program satisfies the row's `csreq`, because a box can embed a
   loose requirement such as `identifier "com.trycua.driver"` that the real
   program also satisfies.
   Because a flagged Mac still lends `macos` boxes, a person may turn a missing
   grant on in System Settings while a box holds the Mac. For each required
   grant during reset:
   - when the snapshot's row is healthy, the snapshot's row wins byte for byte
     (so a row a box replaced with a foreign or loose `csreq` is restored and
     counts for restarting Cua Driver);
   - when the snapshot's row is absent or not healthy (denied, foreign, loose
     or lacking `csreq`) and the live row is healthy, the live row stays as a
     person's repair;
   - otherwise ordinary rules apply (an added row goes, a changed row is put
     back);
   - when an installed program's designated requirement cannot be read,
     ordinary rules apply, so an added row still goes.
   The reset never invents required grants that were missing from the snapshot
   too.
4. **Retries, crash safety and schemas.** Reads and writes set a SQLite busy
   timeout (5 s for snapshot and restore, 2 s for `status`), and every failed
   SIP probe, snapshot read, live schema read (including Full Disk Access) or
   write retries up to 3 times at both claim and reset. A schema that was read
   and is not known skips at once without retrying.
   - At claim: if a lock or snapshot write error, or an unsuccessful `csrutil`
     probe, outlasts retries, the claim fails and undoes itself. If another
     read error on the live database outlasts retries (such as Full Disk Access
     gone or a disk I/O error), the box is lent with no snapshot and `status`
     reports unknown, as `box_grant` cannot write to that database either.
   - At reset: while the helper holds a snapshot for this generation (or an
     old-format `tcc-before`) and SIP is off, any read or write failure that
     outlasts retries (locked, disk I/O error, Full Disk Access gone, unreadable
     snapshot or missing `sqlite3`) fails the reset, names the next step for a
     person, and keeps the snapshot (or `tcc-before`) for two reasons: the
     baseline would otherwise be lost, and a reset that cannot read the
     database cannot remove the grants the box added either, so the next box
     would inherit them. Once the database is readable again, both
     `machine reset` on the Mac and `SshPoolBackend.returnToService` finish
     from the kept snapshot. Out-of-service refusals shown to an agent state
     only the factual cause (decision 126), while the doctor shows the person's
     step.
   - Read-only leftover check when the database is readable but the helper must
     not write it: if a snapshot exists for this generation and either SIP was
     turned on after the snapshot was taken or the live schema is unknown or
     differs from the snapshot's, the helper still reads the live rows with
     retries (failing and keeping the snapshot if the read fails, including
     with SIP on) and compares `service`, `client`, `client_type`,
     `indirect_object_identifier`, `auth_value` and `csreq` read-only. A row
     counts as left by the box when `auth_value` is not 0 and the snapshot has
     no row with the same key, `auth_value` and `csreq`, leaving out any
     healthy required grant (by the same `csreq` match as elsewhere). If any
     such rows remain, the reset fails, keeps the snapshot and writes nothing,
     naming why (SIP is on, or the columns are not known), the count, up to 3
     grants (permission and sanitised program name with control characters
     removed and trimmed to length), and the recovery step for a person.
     Because the reset has already deleted the app with the box user's home,
     System Settings does not list it and `tccutil reset <service> <bundle ID>`
     refuses it; when SIP is on, the step is to turn SIP off in recovery and
     reset the Mac, and when the columns are not known, the step names
     `tccutil reset <service>` for each remaining `kTCCService[A-Za-z]+`
     service across all leftover rows (or to update bb-box and its helper if
     none matches), then turning the Mac's own grants on again in System
     Settings before running `machine reset`. The grants must go on before
     the reset because with unknown columns `status` reports `unknown` rather
     than `missing`, so once the reset passes the Mac is lent for
     `macos-desktop` at once; the leftover check leaves healthy required
     grants out, so turning them on first lets the reset pass. If
     none remain, the snapshot is dropped and the reset passes so the live
     `tcc_grants` check flags missing required grants or reports unknown schema
     with no stored flag. Known limit: if the live table lacks any of those 6
     comparison columns, the helper cannot compare and lets the reset pass.
     Old-format `tcc-before` keeps its existing behaviour when SIP is on or the
     schema is unknown (dropping `tcc-before` and passing), as it stores keys
     only and lasts at most one box per Mac across an upgrade.
   - A Mac with a custom SIP configuration (`status: unknown (Custom
     Configuration)`) is treated as SIP on by `status` (`sip=1`), claim and
     reset: nothing is written and only the four SIP-on grants are required.
   - The commit SQL is published atomically via a temporary file and `mv`, and
     the restore requires explicit proof that `COMMIT` ran before removing
     `tcc-snapshot.db`. A second run over an already-restored database changes
     nothing.
5. **Cua Driver restart.** When and only when the restore has at least one row
   to put back, the helper persists `/var/db/bb-box/cua-restart` (with the
   held generation) inside the `BEGIN IMMEDIATE` transaction right before
   `COMMIT`, and clears it if the transaction fails without committing or finds
   nothing to restore (while keeping a pre-existing marker for the same
   generation if a crash occurred between `COMMIT` and removing the snapshot).
   After the next box user is signed in at the console (surviving exit 10
   re-runs, userspace restarts and Mac restarts), the helper runs
   `launchctl kickstart -k gui/<uid>/com.trycua.cua-driver` and removes the
   marker. A failed kick does not fail the reset.
6. **Live required-grant check.** Every `machine status` reads the system
   database live in one read-only `sqlite3` query (`-readonly` and
   `PRAGMA query_only = ON`) and evaluates the rows in one `perl` process
   against the 3 installed programs' designated requirements (3 `codesign` and
   3 `csreq -r- -b` calls on the healthy fast path, plus `csreq -r- -t` only
   when raw bytes differ). It prints `tcc_grants=ok`,
   `tcc_grants=missing:<tokens>`, or
   `tcc_grants=unknown:<no-sqlite3|unreadable|unknown-schema|unreadable-requirement>`.
   An allowed row with a foreign, loose or missing `csreq` is reported as
   missing. If an installed program's designated requirement cannot be read,
   that grant is unknown rather than missing, so it does not flag the Mac
   unless another readable grant is missing. No flag is stored, so it clears by
   itself once a person restores the grants and stays accurate across resets,
   crashes and restarts. Required grants (each with `auth_value` 2, matching
   `csreq`, and `indirect_object_identifier` `'UNUSED'`):
   - Accessibility: `com.trycua.driver` (`client_type` 0,
     `/Applications/CuaDriver.app`), `/usr/bin/osascript` (1) and
     `/usr/libexec/sshd-keygen-wrapper` (1);
   - Screen Recording: `com.trycua.driver` (0, `/Applications/CuaDriver.app`)
     and, only with SIP off, `/usr/libexec/sshd-keygen-wrapper` (1), because
     `setup-mac.sh` writes that row only with SIP off and leaves it out of the
     steps for a person.
7. **Placement, doctor and Monitor.**
   - Missing grants hold a free Mac back from `macos-desktop` through `#ready`
     (as Screen Sharing off does) while still lending `macos` and `ios` slots.
     The refusal names each missing grant (program and permission). Once the
     grants are back, the Mac lends `macos-desktop` again with nothing else
     done.
   - Unknown (`unreadable`, `unknown-schema`, `no-sqlite3`,
     `unreadable-requirement`) keeps the Mac in use, and
     `machine.<machine>.privacy` in `bb box doctor` warns that the database or
     a required program's code requirement could not be read.
   - Missing grants fail `machine.<machine>.privacy`, naming each missing grant
     and giving System Settings steps for a person (noting `setup-mac.sh` for
     `sshd-keygen-wrapper` Screen Recording while SIP is off), and appear in
     `machine.<machine>.state` and the Monitor health issues
     (`Backend.guestIssues`) for a running box on that Mac.
8. **Upgrades and rolling deploys.**
   - `HELPER_VERSION` stays at 1. When an updated bb-box talks to an older
     helper that omits `tcc_grants`, the Mac stays in use and
     `machine.<machine>.privacy` warns to run `setup-mac.sh` again.
   - An older bb-box ignores the new `tcc_grants=` line in `status`.
   - If a claim made before an update left an old-format `tcc-before` key file,
     the reset deletes added rows in one transaction with the same busy timeout
     and retries, failing the reset and keeping `tcc-before` if writes still
     fail; it cannot put deleted rows back, and the live `tcc_grants` check
     reports anything missing.

## Consequences

- `tccutil reset` in a box on a pool Mac with SIP off no longer breaks computer
  use or viewer input for later boxes: the reset restores the Mac's rows and
  restarts Cua Driver for the next box user.
- A damaged baseline, or a Mac with SIP on whose grants were cleared, is held
  back from `macos-desktop` immediately and named in refusals, the doctor and
  the Monitor, while still serving `macos` boxes.
- Plain `machine status` runs 8 processes for the grant check on the healthy
  path: 1 read-only `sqlite3` query, 1 `perl` evaluator, 3 `codesign -d -r-`
  calls and 3 `csreq -r- -b` calls (calling `csreq -r- -t` only when raw bytes
  differ).
- A box that signs its own app as `com.trycua.driver` cannot poison Cua
  Driver's system grant across a reset or disguise a missing grant as healthy.
- Measured on macOS 27.0 (26A428): with SIP off, macOS does not enforce Full
  Disk Access, so root and an administrator could read
  `/Library/Application Support/com.apple.TCC/TCC.db` with the grant denied,
  and `fulldisk` stayed `1`. With SIP off, an unreadable database therefore
  means a lock or an I/O error rather than missing Full Disk Access; the Full
  Disk Access check stays as it is (and still applies with SIP on and on
  versions that enforce it), and the `unreadable` doctor fix tells a person
  to run the doctor again first in case another program held the database
  before checking Full Disk Access.
- Live verification on macOS 27.0 (26A428) confirmed the helper's snapshot,
  restore, live grant status and Cua Driver restart behaviour.
