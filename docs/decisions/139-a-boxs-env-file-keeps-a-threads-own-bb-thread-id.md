# 139: A box's env file keeps a thread's own BB_THREAD_ID

Status: accepted, 21 December 2026.

## Context

BB Box writes `~/.config/bb-box/env` on Linux and macOS, and `~/.config/bb-box/env.ps1` on Windows, with the box's identity and access loader. On enrolled Linux and macOS boxes, `~/.bashrc` or `~/.zshenv` sources that file in every shell.

Previously, the env file exported `BB_THREAD_ID=<box.threadId>` unconditionally. Any BB thread running on a box or on one of your machines had the `BB_THREAD_ID` BB gave its process overwritten whenever it started a shell:

- on one of your machines (`box.threadId` is `operator`), every shell got `BB_THREAD_ID=operator`, breaking `bb status` and `bb thread tell`;
- on a box held by thread A, a different thread B running on that box got `BB_THREAD_ID=A`, so `bb thread tell` acted as thread A.

## Decision

1. For a box held by a thread, the env file sets `BB_THREAD_ID` only when the shell has none: `if [ -z "${BB_THREAD_ID:-}" ]; then export BB_THREAD_ID='<id>'; fi` on Linux and macOS, and `if (-not $env:BB_THREAD_ID) { $env:BB_THREAD_ID = '<id>' }` on Windows. Commands BB Box runs over its transports (SSH, `docker exec`, `msb exec` and slot-user transports) start without `BB_THREAD_ID`, so they still receive the holder thread's ID.
2. For a box held by no thread, your machines (`operator`) and spares (`spare`), the env file sets no `BB_THREAD_ID` at all.
3. BB Box adds no second variable for the holder's thread. Nothing in BB Box reads `BB_THREAD_ID` inside a box, and a second name would add surface area with no reader.
4. BB Box stores an env file stamp per box in plugin storage (`env-file/<boxId>`): a hash of the env file format version and the box's identity fields (OS, box ID, name, kind, owning thread or null, and BB host ID). `writeAccess` and a successful `run` record the stamp, snapshot restores clear it, and releasing or forgetting a box deletes it. `Boxes.sweep` rewrites the env file once through `writeAccess` for any ready, enrolled box whose stored stamp is absent or differs (such as boxes created before this change or boxes that changed hands), and skips boxes whose stamp matches. `accessFileRewrite` verifies the digest with `shasum -a 256` on macOS, `sha256sum` on Linux, and `Get-FileHash` on Windows.

## Consequences

Every BB thread running on a box or one of your machines keeps the `BB_THREAD_ID` BB gave its process. Commands run over BB Box's transports on a thread's box still see the holder thread's ID. Existing enrolled boxes and machines receive the updated env file on the next sweep without being remade and without waiting for `box_run`, and steady-state sweeps run no command in boxes whose stamp is current.
