# 120. Existing boxes move their harness CLIs in place when a person asks

Status: Accepted  
Date: 2026-12-11  
Extends: [113](113-harness-clis-are-installed-under-the-box-user-in-their-updaters-own-layouts.md), on boxes made before it

## Context

Decision 113 installs Claude Code, Codex and Pi under the box user, in the layouts their own updaters use, but only in images. A box made before it keeps root-owned copies: on Linux in `/opt/bb-box-tools/<tool>-<version>`, linked from `/usr/local/bin`; on Windows in `C:\Program Files\bb-box-tools`, first on the machine `PATH`. BB's "Update all" fails for them there. A person's own machines live for months, and remaking one loses what is in it, so "release it and acquire a new one" does not serve them.

Such a box is often busy. An agent may be running Codex or Pi from the old copy, and a person may have signed the tools in or changed their settings. Some boxes already have a newer copy in the box user's home, from the tool's own updater, which the old copy shadows.

## Decision

`bb box tools move` moves the tools of a running Linux or Windows box, one or several, a thread's or the person's own, or `--all` of the person's machines. `--check` says what it would do. It runs only when a person asks: bb-box never moves a box's tools by itself.

For each tool, in this order:

1. A tool already in the box user's home is kept as it is, at its version. On Linux, that is `~/.local/bin/<command>` resolving to a file under the home, whatever installed it. On Windows, it is Claude Code's `.local\bin\claude.exe`, the release Codex's `current` names, read without following the junction, or an npm copy in `%APPDATA%\npm`. A version its updater installed is never replaced by the pin, so the move never downgrades.
2. A tool that is not there is installed as images install it. Its pinned file comes from this bb-box's `pins.json`, checked against its SHA-256, and goes to the same script: `install-home-tools.sh` on Linux and `home-tools.ps1` on Windows. A tool whose updater's folder has a process running from it is left, and named, as installing would replace a file in use.
3. Once the box user's copy is there, what shadows it goes. On Linux, that is each link in `/usr/local/bin` into `/opt/bb-box-tools/<tool>-*`, so no `PATH` finds the old copy first. On Windows, it is the machine `PATH`'s entries for the tool's `bb-box-tools` folder. The box user's folders go first on the user `PATH`, with `codex-elevated` after Codex's own bin, as 113 says.
4. The old copy is removed only when no process runs from it. On Linux, that means no `/proc/*/exe`, open map or command line under it. On Windows, it means no process whose path is in it. Otherwise the copy stays, the result names the program, and a later run removes it. A program running from it keeps its files.

On Windows, an old copy is first renamed beside itself, then deleted, so it goes whole or stays whole. What a failed delete leaves beside it goes at the next run.

Each run downloads into one fixed folder, which it clears first and removes when it ends: `/var/cache/bb-box/move-tools` on Linux, owned by root, and `bb-box-move-tools` in the box user's temporary folder on Windows. A lock keeps a second move from running at the same time. So a run that is killed part way leaves its download only until the next run, and a pinned file whose SHA-256 does not match is downloaded once, not retried. Only a failed download is tried again.

The move stops, restarts and signals nothing. `home-tools.ps1` takes `-LeaveRunning` for it: where it would stop a program, it leaves the program and refuses that step instead. So the move never takes the path that stops Codex to replace a release. It never touches `~/.claude`, `~/.claude.json`, `~/.pi`, or `~/.codex` outside `packages/standalone`, or their Windows equivalents. Each run converges, so a second run changes nothing that the first finished.

`bb box doctor` names the boxes still in the old layout, the person's machines first, with the command for each. It reads each running Linux and Windows box with a command of a few lines, no root needed, and keeps the answer on the box's record. A box it once found without old copies is not read again, until a snapshot restore replaces its disk: the restore clears the reading, as the snapshot may hold the old copies. A box it found with old copies is read again at each check, so a move or a release clears it. A box that does not answer is not read again for 30 minutes, so a silent box costs one check its read time, up to 15 seconds, not every check. A stopped box is named as it was last read. The move records its own result the same way.

## Consequences

- A person's long-lived machines get BB's updates without being remade, and keep their work, settings and sign-ins.
- A box needs root for the move: sudo on Linux, an elevated command on Windows. A box without it is refused, and keeps its copies.
- An old copy that a long-running agent uses stays until a run after that agent ends. Until then that agent runs the old version, and new runs find the box user's copy.
- The first doctor run after this lands reads every running Linux and Windows box once, 4 at a time. On a Proxmox LXC box the read itself took 23 ms, plus the command's round trip.
- macOS boxes are not moved here. The SSH host pool's box users get the new copies from `setup-mac.sh`, as 113 says.
