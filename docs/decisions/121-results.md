# 121 results

What the build of [121](121-the-box-users-npm-global-packages-have-a-folder-of-their-own.md)
checked. Built on 11 December 2026 with BB 0.52.0, on Proxmox LXC boxes from
the standard Linux image, Ubuntu 24.04 on x86_64.

## What BB read before

On a box with Pi in `~/.local`, as images made it after 113, BB reported
Claude Code, Codex and Pi all as npm global installs, from `~/.local/bin`.
It took Claude Code's latest version from npm, 2.1.341, while the native
channel had 2.1.345, so its update of Claude Code did nothing.

## Three boxes

Each box was a BB machine. The move ran from the files and the command that
`bb box tools move` gives a box.

- **A new image.** The image's steps from this change, run as a refresh of a
  built image runs them, then a restart. Nothing for the move to do.
- **An image from before 113.** Claude Code 2.1.341, Codex 0.175.0 and Pi
  1.9.0 installed by root in `/opt/bb-box-tools` with that image's own
  installer, and npm's prefix in `~/.local`. A Pi ran from the root-owned
  copy throughout the move.
- **An image from after 113.** Claude Code 2.1.345 and Codex 0.177.1 in
  their updaters' layouts, Pi 1.9.1 in `~/.local`. A Pi started from
  `~/.local/bin/pi` ran throughout the move.

On the box from before 113, the move installed the three under the box user
at their pins and left the root-owned Pi, as a Pi ran from it. On the box
from after 113, it kept Claude Code and Codex, copied Pi 1.9.1 as it was to
`~/.npm-global`, and left the old package, as a Pi used it. Once each Pi
had ended, a later run removed what was left. A run after BB's updates kept
the updated versions.

## What BB read after

On all three boxes, and on the two moved ones from a BB daemon that had not
restarted since before the move:

| CLI | BB read | Where | Latest |
| --- | --- | --- | --- |
| Claude Code | native install | `~/.local/bin/claude` | 2.1.345, from the native channel |
| Codex | not an npm install | `~/.local/bin/codex` | 0.177.1 |
| Pi | npm global install | `~/.npm-global/bin/pi` | 1.9.1 |

The first status BB was asked for after the move, 4 s after it on one box
and 12 s on the other, already read this way.

## Updates

With each CLI behind, BB's update changed its version on all three boxes:

- Claude Code from 2.1.341 to 2.1.345, by `claude update`
- Pi from 1.9.0 to 1.9.1, by `npm install -g`, into `~/.npm-global`
- Codex from 0.175.0 to 0.177.1, by `codex update`

`pi update --self` updated Pi from 1.9.0 to 1.9.1 on each box, with
`npm --prefix ~/.npm-global`. Nothing new went into `~/.local/bin`.

## What stayed as it was

On each box, the BB daemon's and each running Pi's process ID and start
time were the same before the move, after it and after the updates. A
SHA-256 over every file in `~/.pi` was the same throughout.

## Tests

`test/move-home-tools.test.ts`, `test/refresh.test.ts`,
`test/draft.test.ts`, `test/ssh-pool-mac.test.ts` and
`test/pool-slots-helper.test.ts` run against the fakes. A script on the
test box made each of 24 reverts on its own, and a test failed each time,
among them:

- npm's prefix back in `~/.local`, in the image, the Mac template or the move
- the move not setting the prefix and `PATH`
- a Pi titled `pi`, or one started from `~/.local/bin/pi`, not counted as
  using the old package
- the doctor not reading a prefix in `~/.local`
- the Mac and iOS homes keeping their Pi in `~/.local`
- the lock not taken, or not in a folder the move makes
- a stopped move not stopping the download it runs
- a step a killed move left running holding the lock
- one script folder for every run
- the installer's temporary files outside the move's folder
- a reading recorded while a restore began
- the Windows lock, its two errors, and what it says of a copy it could not
  move aside
