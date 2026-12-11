# 123 results

What a fix round of [123](123-existing-boxes-move-their-harness-clis-in-place-when-a-person-asks.md)
measured, on 11 December 2026, on boxes from the standard images: a Proxmox
LXC Linux box with Codex 0.177.1, and a Proxmox QEMU Windows desktop box.

## A Codex whose link is gone

With `~/.local/bin/codex` removed and Codex 0.177.1 in
`~/.codex/packages/standalone`, named by `current`, the move before this
round installed the pin, 0.175.0, and removed 0.177.1. The move now keeps
0.177.1, links `~/.local/bin/codex` to `current` again, and downloads
nothing. `codex --version` then said 0.177.1.

## Script folders a stopped run left

On both boxes a run's folder dated 1 January 2000 and one written a minute
before were put beside the move's own. The move removed the old one, left
the new one, and its own was removed when it ended. On Windows, a command a
box runs goes through a script file, so no command line names a run's
folder there: the lock and the 30 minutes decide.

## A refusal on Windows

With another process holding the lock, the scripts before this round wrote
PowerShell's error view, whose last line was
`| another move of the tools is running in this box: run this again once it has ended`.
The scripts now write `move-home-tools: another move of the tools is running
in this box: run this again once it has ended`, as on Linux, and the command
says `BB Box could not move the tools in box <box>: another move of the
tools is running in this box: run this again once it has ended.`
