# 139: A box's env file keeps a thread's own BB_THREAD_ID

Status: accepted, 21 December 2026.

## Context

BB Box writes `~/.config/bb-box/env` on Linux and macOS, and `~/.config/bb-box/env.ps1` on Windows, with the box's identity and access loader. On enrolled Linux and macOS boxes, `~/.bashrc` or `~/.zshenv` sources that file in every shell.

Previously, the env file exported `BB_THREAD_ID=<box.threadId>` unconditionally. Any BB thread running on a box or on one of your machines had the `BB_THREAD_ID` BB gave its process overwritten whenever it started a shell:

- on one of your machines (`box.threadId` is `operator`), every shell got `BB_THREAD_ID=operator`, breaking `bb status` and `bb thread tell`;
- on a box held by thread A, a different thread B running on that box got `BB_THREAD_ID=A`, so `bb thread tell` acted as thread A.

## Decision

1. For a box held by a thread, the env file sets `BB_THREAD_ID` only when the shell has none: `if [ -z "${BB_THREAD_ID:-}" ]; then export BB_THREAD_ID='<id>'; fi` on Linux and macOS, and `if (-not $env:BB_THREAD_ID) { $env:BB_THREAD_ID = '<id>' }` on Windows. `command()` drops any inherited `BB_THREAD_ID` (`unset BB_THREAD_ID` on Linux and macOS; `[Environment]::SetEnvironmentVariable('BB_THREAD_ID', $null)` on Windows) in both default and desktop sessions before sourcing the env file, so BB Box's own commands always act for the box's current holder even when a transport shell (such as `asSlotUser` running `cd ~` before `LOADS_ENV`) sourced an older env file through its startup hook.
2. For a box held by no thread, your machines (`operator`) and spares (`spare`), the env file sets no `BB_THREAD_ID` at all.
3. BB Box adds no second variable for the holder's thread. Nothing in BB Box reads `BB_THREAD_ID` inside a box, and a second name would add surface area with no reader.
4. BB Box stores an env file stamp per box in plugin storage (`env-file/<boxId>`): a hash of the env file format version and the box's identity fields (OS, box ID, name, kind, owning thread or null, and BB host ID), extended by [142](142-a-boxs-env-file-tracks-the-variable-names-bb-gives-it.md) to also hash the box's sorted access variable names. Only `writeAccess`, which verifies the written file's digest (`shasum -a 256` on macOS, `sha256sum` on Linux, and `Get-FileHash` on Windows), records the stamp; `run()` does not, because `command()` ignores env-file write errors. Handing a box over in a transfer clears the stamp, both BB Box's own restores and detected outside restores clear it before repair, and releasing or forgetting a box deletes it. `Boxes.sweep` rewrites the env file once through `writeAccess` for any ready, enrolled box whose stored stamp is absent or differs (such as boxes created before this change, boxes that changed hands or were borrowed and returned between sweeps, boxes whose known variable names changed, or stopped boxes rolled back outside BB Box once started again), and skips boxes whose stamp matches or whose access names are unknown.

## Consequences

Every BB thread running on a box or one of your machines keeps the `BB_THREAD_ID` BB gave its process. Commands run over BB Box's transports on a thread's box still see the holder thread's ID. Existing enrolled boxes and machines receive the updated env file on the next sweep without being remade and without waiting for `box_run`, and steady-state sweeps run no command in boxes whose stamp is current.
