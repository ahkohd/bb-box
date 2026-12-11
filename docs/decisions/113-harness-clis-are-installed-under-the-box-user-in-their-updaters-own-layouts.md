# 113. Harness CLIs are installed under the box user in their updaters' own layouts

Status: Accepted  
Date: 2026-12-10  
Extends: [049](049-a-project-image-is-a-script-on-the-standard-image-and-images-are-rebuilt-when-stale.md), [054](054-windows-images-are-refreshed-in-a-box-of-the-current-build.md)  
Partly superseded by: [125](125-the-box-users-npm-global-packages-have-a-folder-of-their-own.md), on the box user's npm prefix on Linux and macOS

## Context

BB keeps the agent CLIs it runs threads with, its harnesses, current with each tool's own updater, run as the machine's user: Settings, Provider CLIs, "Update all", or `bb machine provider-cli install <machine> <provider> --action update`. bb-box's images installed Claude Code, Codex and Pi as copies root owned, so on boxes those updates failed, and a long-lived box kept the versions it was made with. One box still had Codex 0.166.0 from 1 November on 10 December.

- On Linux, `/usr/local/bin/codex` and `pi` linked into `/opt/bb-box-tools/<tool>-<version>`. `codex update` said it could not detect the installation method, and `pi update` that it could not update a standalone binary. npm's retries failed with EACCES on `/usr/local`.
- On Windows, all three were in `C:\Program Files\bb-box-tools`, first on the machine `PATH`. `claude update` installed into the box user's `.local\bin`, which the machine `PATH` shadowed, so the old version kept running.
- On a Mac in the SSH host pool, all three were in `/usr/local/lib/bb-box`, linked from `/usr/local/bin`. A box user without sudo cannot replace them.

bb-box is not a security boundary, so the box user owning its CLIs costs nothing.

On Windows, every command bb-box runs in a box runs elevated, and BB runs updaters unelevated. Windows 11 26H2 (build 26300) does not let an elevated process follow a junction that an unelevated one made or changed: it says "The path cannot be traversed because it contains an untrusted mount point". Codex's installer changes the `current` junction in place when it updates, so after BB's own Codex update, `codex` was "not recognized" in every elevated session, though unelevated ones still ran it. Setting `current` again to the same release from an elevated session makes it trusted again.

Each updater looks for its own layout:

- `claude update` looks for a native install: versions in `~/.local/share/claude/versions/<version>`, and `~/.local/bin/claude` linked to one. On Windows, `claude.exe` is a copy in `%USERPROFILE%\.local\bin`.
- `codex update` runs Codex's standalone installer again. It keeps releases in `$CODEX_HOME/packages/standalone/releases/<version>-<target>`, with `current` linked to one and `~/.local/bin/codex` linked to `current/bin/codex`. On Windows, `current` is a junction, and `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin` is a junction to `current\bin`, on the user `PATH`.
- `pi update --self` uses npm when npm installed Pi, and Pi's own managed install otherwise.

## Decision

Images install Claude Code, Codex and Pi under the box user, in the layouts above, and keep their pins and SHA-256 checks.

- Pi is a global npm package in the box user's own prefix: `~/.local` on Linux and macOS, with `NPM_CONFIG_PREFIX` set on macOS, and `%APPDATA%\npm` on Windows. Superseded by 125 on Linux and macOS: the prefix there is `~/.npm-global`, as BB took every command in `~/.local/bin` for an npm install, Claude Code's native one too. Its pin is npm's tarball, whose SHA-256 is checked, and which must match npm's own integrity for it when its version is resolved. It is installed with `--ignore-scripts`. Its dependencies come from npm when the image is built: Pi's `npm-shrinkwrap.json` locks their versions where a release has one, as 0.87.1 does, and a release without one, as 1.9.0 is, gets the newest its `package.json` allows. bb-box does not refuse a newer Pi for lacking one. Pi's managed install needs a launcher, an install root setting and its own `npm ci` from pi.dev: more to pin and check for the same result.
- `pins.json` says each tool's layout in its `home` field: `claude-native`, `codex-standalone` or `npm-global`. A tool with a layout is not installed root owned.
- On Linux, `install-home-tools.sh` installs them as the box user, and `install-tools.sh` removes the copies and links an older image has in `/opt/bb-box-tools` and `/usr/local/bin`. `~/.local/bin` is already first on the image's `PATH`.
- On Windows, `home-tools.ps1` installs each one as the box user, puts its folder first on the user `PATH`, and removes its folder in `C:\Program Files\bb-box-tools` and the machine `PATH`'s entries for it. The first logon and `refresh.ps1` run it.
- On Windows, `home-tools.ps1` also puts `%LOCALAPPDATA%\bb-box\codex-elevated` on the user `PATH`, after Codex's own bin. An unelevated session finds Codex's own `codex.exe` first, as before. An elevated session skips a folder it cannot follow and finds `codex.ps1` and `codex.cmd` there. They read which release `current` names without following it, set `current` to that release again when the session cannot follow it, which makes it trusted, and run that release's `codex.exe`. So `codex update` still finds its release under `.codex\packages\standalone\releases`, with `codex-code-mode-host.exe` beside it, and later elevated sessions use Codex's own bin again.
- When `home-tools.ps1` replaces a Codex release, it stops Codex whether it was started through Codex's own bin or from the release, moves the old release aside before it moves the new one in, and fails if it cannot move the old one aside or remove it. It never puts the new release inside the old one.
- On a Mac in the SSH host pool, `setup-mac.sh` installs them in the box users' home template, which each box user's home is copied from, and in the iOS slots' home. `.zshenv` puts `~/.local/bin` first. `setup-mac.sh` stages the slots' home's new `.local`, `.codex` and `.zshenv` beside it and renames each into place, so a slot made meanwhile copies a whole old or a whole new set. `machine init` replaces the agent CLIs and `.zshenv` in the waiting box user's home with the template's, and the slots' helper does the same in each spare iOS slot's home, ready or being made, so a spare made before `setup-mac.sh` ran gets them. The helper reports a spare whose user it is still making, as that user's home may have been copied from the old slots' home, and any spare it could not refresh. Then, when no box holds the Mac or an iOS slot or waits for a slot, and the helper says every spare has the new copies, `setup-mac.sh` removes the copies in `/usr/local/lib/bb-box` and their links. Otherwise a box's user may still run them, so they stay until `setup-mac.sh` runs again.
- The image checks fail when `claude`, `codex` or `pi` runs from outside the box user's home, or, on Windows, when the machine `PATH` still has a `bb-box-tools` entry for one.

## Consequences

- BB's provider CLI updates, and each tool's own updater, work on boxes. A box can run a newer version than its image's record says. The record still says what the image was built with.
- A change to `pins.json` makes images due, as 049 and 054 say, and their refresh moves existing images to the new layout. A spare from an older build is replaced, as each backend's `fromCurrentBuild` says it is old.
- `pi update --self` gives npm the prefix Pi is installed in, so BB's Pi update works on a Mac whatever its daemon's environment.
- Each box user has its own copy, about 700 MB on a Mac, cloned on APFS where it can be. A Mac's next box user is made with them ahead of its claim.
- The slots' helper holds the host's lock while it copies the agent CLIs into every spare slot's home, and a claim waits up to 30 s for that lock. With the usual 1 or 2 spares ahead, each an APFS clone, that is well within it. A Mac kept with many more spares ahead could see a claim fail while `setup-mac.sh` runs, and BB Box then asks for a slot again.
- A running box keeps the copies its image had until it is replaced or moved, and BB's updates of them still fail there. Releasing it and acquiring a new box gives the new layout; [124](124-existing-boxes-move-their-harness-clis-in-place-when-a-person-asks.md) moves a box in place.
- A box can update its harnesses to versions bb-box has not checked. The pins say what a new box starts with, not what it keeps.
- Tart's macOS images install no harnesses, and the ACP Pooler plugin's Antigravity CLI is left as that plugin has it.
- On Windows, after an unelevated Codex update, the first elevated `codex` runs through `codex.ps1` or `codex.cmd`. A program that starts `codex` without a shell finds only `.exe` files, so in an elevated session it finds no Codex until an elevated `codex` or a refresh has run. Unelevated sessions, and BB's provider CLI status, see `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe` as before.
- Windows' protection stays on, as the fallback works with it. Other ways were weighed and not taken. A `PATH` entry for the release itself is wrong after the next update. Codex's installer changes its bin back to a junction to `current\bin` when it points anywhere else, unelevated, so that junction would be untrusted too. Setting `current` again after each update needs an elevated step, and nothing elevated runs then. The fallback is that step, taken the first time an elevated session needs it.
- `bb box doctor` does not warn about harnesses that are behind. That is [#1524](https://github.com/ahkohd/bb-box/issues/1524).
