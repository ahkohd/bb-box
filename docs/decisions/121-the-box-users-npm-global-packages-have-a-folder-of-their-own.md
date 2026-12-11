# 121. The box user's npm global packages have a folder of their own

Status: Accepted  
Date: 2026-12-11  
Partly supersedes: [113](113-harness-clis-are-installed-under-the-box-user-in-their-updaters-own-layouts.md), on the box user's npm prefix on Linux and macOS  
Extends: [120](120-existing-boxes-move-their-harness-clis-in-place-when-a-person-asks.md)

## Context

Decision 113 put Pi in the box user's own npm prefix, `~/.local` on Linux and macOS. Linux images set it in Node's global npmrc, and the Macs' box users' `.zshenv` set `NPM_CONFIG_PREFIX`. So npm's bin folder was `~/.local/bin`, where Claude Code's native installer links `claude` too.

BB decides how each provider CLI was installed from where its command is. For Claude Code, Codex and Pi, BB 0.52.0 does this:

- It finds the command on the `PATH` of the box user's login shell, which it reads by running that shell, with `~/.local/bin`, `/usr/local/bin`, `/usr/bin` and `/bin` after it. It does not follow links. A BB daemon reads the login shell again whenever a command it looks for is missing, so a daemon started before a change sees a new `PATH` entry from `/etc/profile.d` within one look.
- It counts a command as an npm global install when the command is inside `$(npm prefix -g)/bin`, and as an external one otherwise.
- For Claude Code, an external command whose path ends in `/.local/bin/claude` is the native install: its latest version comes from Claude Code's native release channel, and its update is `claude update`. An npm global install takes its latest version from npm's dist-tags, and BB updates it only by npm.
- For Pi, an npm global install updates with `npm install -g`, and an external one with `pi update --self`. Codex updates with `codex update` either way.

With npm's bin folder at `~/.local/bin`, BB took Claude Code for an npm install. On 11 December 2026 npm's `latest` for `@anthropic-ai/claude-code` was 2.1.341 and the native channel's was 2.1.345, so BB showed no update for a box at 2.1.341, showed 2.1.341 as the latest for one at 2.1.345, and its update of Claude Code ran nothing. Windows does not overlap: npm's bin folder is `%APPDATA%\npm`, and `claude.exe` is in `.local\bin`.

## Decision

The box user's npm global prefix is `~/.npm-global`, on Linux and on the Macs in the SSH host pool. Its bin folder, `~/.npm-global/bin`, is on the box user's `PATH` right after `~/.local/bin`, so a command a native installer puts in `~/.local/bin` comes first. Pi is installed there.

- Linux images set `prefix=~/.npm-global` in Node's global npmrc, put `~/.npm-global/bin` after `~/.local/bin` in `/etc/environment`, which SSH sessions, desktop sessions and BB's daemon start with, and install `/etc/profile.d/bb-box-npm-global.sh`, which puts it on a login shell's `PATH` when it is missing. `install-home-tools.sh` installs npm-global tools there. A refresh of an older image removes the copy of each pinned npm-global tool, and its links, from `~/.local`.
- The Macs' `.zshenv` sets `NPM_CONFIG_PREFIX` to `~/.npm-global` and puts its bin after `~/.local/bin`. `setup-mac.sh` installs Pi in the box users' home template's `.npm-global` and removes the old one from its `.local`. A waiting box user's and a spare iOS slot's home lose `~/.local/bin/pi` and Pi's package in `~/.local/lib/node_modules` when they get the new agent CLIs.
- `bb box tools move` moves a Linux box to this layout, as 120 says. For Pi in `~/.local`, it copies Pi's package, as it is, to `~/.npm-global` and links its command there as npm does, so the version stays and nothing is downloaded. It sets the npmrc's prefix and both `PATH` entries first, then removes `~/.local/bin/pi`, and removes Pi's old package once no process runs from it, counting a process whose command line names `~/.local/bin/pi` and any process titled `pi`, as a running Pi names itself. Pi loads parts of itself from its package as it runs, so a Pi started from there keeps its files until it ends.
- `bb box doctor` names a Linux box whose npmrc still says `~/.local`, or that still has Pi's package in `~/.local`.

`~/.npm-global` is the folder npm's own guide suggests for a user's global packages. A folder of npm's own keeps every npm global command out of `~/.local/bin`, so no other tool's native install there is taken for npm's.

## Consequences

- BB reports Claude Code in a box as its native install, takes its latest version from the native channel, and updates it with `claude update`. It reports Pi as an npm global install and updates it with npm. Codex reads as external, and updates as before.
- A BB daemon that started before a box was moved finds Pi in `~/.npm-global/bin` without a restart, as it reads the login shell's `PATH` again when a command is missing. Measured on two Proxmox LXC boxes with BB 0.52.0, one from before 113 and one with Pi in `~/.local`: the first status BB asked for after the move, 4 s and 12 s after it, reported Claude Code as a native install with the native channel's latest version and Pi as an npm global install in `~/.npm-global/bin`, from daemons started 27 and 43 minutes before. Without the `/etc/profile.d` entry, a daemon reported Pi not installed.
- Other packages a person installed globally with npm before the move stay in `~/.local`, and their commands still run from `~/.local/bin`. npm no longer lists them, and a new `npm install -g` puts its package in `~/.npm-global`.
- A person who installs Claude Code with npm gets it in `~/.npm-global/bin`, after the native one in `~/.local/bin`, which stays first.
- A Mac box user made before `setup-mac.sh` runs again keeps Pi in `~/.local` until it is released. The Macs' host users are not changed.
