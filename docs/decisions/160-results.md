# 160: results

Measured on 28 December 2026 from a Linux client (OpenSSH 9.6p1, Node 24.21) to a Windows 11 10.0.26300 VM (8 cores, 16 GiB, PowerShell 7.6.6, `OpenSSH_for_Windows_9.5p2`). "Before" is commit `81459456`, "after" is this decision. SSH `MaxStartups` refusals (exit 255, tracked separately in #1799) are counted apart from hangs.

## Cause isolation (plain `ssh` and debug `sshd`)

- Debug `sshd.exe -d -d -d` at 5 together with 14,000-byte stdin: 4 of 30 hung. All 4 hung PowerShell processes received all 14,000 bytes in 20 to 38 ms and received EOF at the same millisecond when `ssh -O exit` closed the shared connection. All 4 hung channels (and 0 of 26 succeeding channels) logged `chan_shutdown_write: channel <n>: close() failed for fd -1 [i0 o1]: Interrupted function call` beside `Received SIGCHLD`.
- Pipe buffer boundary at 5 together on a shared connection (50 commands each): 0 B: 0/50 hung, 100 B: 0/50, 4,000 B: 0/50, 4,096 B: 0/50, **4,097 B: 9/50**, 8,192 B: 8/50, 14,000 B: 9/50.
- Shared vs direct at 5 together (14,000 B): shared 8/50 and 9/50 hung; direct (`ControlPath=none`) 0/50 hung. Asymmetric c=2 (14,000 B reader and fast `exit 0` sibling): shared 9/40 hung; direct 0/40 hung. Shared c=1: 0/40 hung.
- Exact byte count with stdin held open on debug `sshd.exe -d -d -d`: 50/50 ok at c=5 and 40/40 ok at asymmetric c=2, with 0 `close() failed` lines across 129 `SIGCHLD` events.
- PowerShell startup at 20 together (60 commands, 58 ok and 2 exit 255): min 844 ms, p50 1,604 ms, p95 8,893 ms, max 9,091 ms.

## Runs through BB Box, before and after

| Case | Commands | Before hung (exit 255) | After hung (exit 255) |
| --- | --- | --- | --- |
| Staged 14,000-char run, 1 together | 5 | 0 (0) | 0 (0) |
| Staged 14,000-char run, 2 together | 10 | 0 (0) | 0 (0) |
| Staged 14,000-char run, 5 together | 25 | 6 (0) | 0 (0) |
| Staged 14,000-char run, 10 together | 50 | 10 (0) | 0 (0) |
| Staged 14,000-char run, 20 together | 100 | 13 (7) | 0 (5) |
| `box_run` jobs (1,500-char script), 20 together | 100 before, 140 after | 18 (3) | 0 (6) |
| `box_run` jobs (14,000-char staged script), 20 together | 140 after | - | 0 (2) |
| Staged 14,000-char asymmetric c=2 | 40 | - | 0 (0) |
| `writeFile` 14 KB, 5 together | 50 | 15 (0) | 0 (0) |
| `writeFileSummed` 14 KB, 5 together | 50 | 3 (0) | 0 (0) |
| `writeFileSummed` 14 KB, asymmetric c=2 | 40 | 9 (0) | 0 (0) |
| `writePart` 14 KB (streamed, direct `ssh.spawn`), 5 together | 50 | 0 (0) | 0 (0) |
| User stdin in command, 0 / 4,096 / 4,097 / 14,000 B (asym c=2) | 40 each | 0 / 0 / 0 / 0 (3/50 at c=5 14 KB) | 0 / 0 / 0 / 0 |
| User stdin in job, 0 / 4,096 / 4,097 / 14,000 B (asym c=2) | 50, 50, 40, 40 before; 40 each after | 0 / 0 / 40 / 40 | 0 / 0 / 0 / 0 |

Forced non-arrival (`stageCommand` expecting 14,000 B with 3 s progress stall timeout, 100 B sent and stdin held open): exited 1 in 3,519 ms with `bb-box: the command did not run: no input arrived within 3 s.`. Across all 1,021 after-fix runs plus the forced non-arrival run, 0 staged `.ps1` files and 0 PowerShell processes stayed behind.

## Shared-connection stdin jobs and staged file cleanup

Measured on 28 December 2026 on a second Windows 11 10.0.26300 VM (4 cores, 8 GiB, PowerShell 7.6.6, `OpenSSH_for_Windows_9.5p2`) comparing `main` (`efc5cc72`) against this decision with jobs, desktop commands and panel file saves back on the shared connection (`stdinExact: true`).

20 Windows jobs together with non-ASCII UTF-8 stdin of 0, 4,096, 4,097 and 14,000 bytes (40 of each, 160 jobs total) beside 4 fast `exit 0` siblings per batch (32 siblings; 24 concurrent commands per batch):

| Build | 0 B hung (exit 255) | 4,096 B hung (exit 255) | 4,097 B hung (exit 255) | 14,000 B hung (exit 255) | Total jobs hung (exit 255) | Fast siblings refused | Waiting PowerShell left |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `main` (`efc5cc72`) | 0 (0) | 0 (0) | 3 (3) | 0 (4) | 3 (7 of 160) | 14 of 32 | 3 |
| After (`stdinExact: true`) | 0 (0) | 0 (0) | 0 (3) | 0 (2) | 0 (5 of 160) | 6 of 32 | 0 |

Every non-refused job on the branch returned the exact byte count and SHA-256 (155 of 155). Desktop commands with 14,000 B non-ASCII stdin (5 together on the shared connection): 5 of 5 exact byte count and SHA-256. Box panel file saves (`writeScript`) with 14,000 B non-ASCII stdin (5 together on the shared connection): 5 of 5 exact byte count and SHA-256.

- Forced stalled stdin on a Windows job (14,000 B expected, 1 B sent with stdin held open): threw `SshError: The command did not run: no input arrived within 30 s.` after 30.5 s, leaving neither the job directory nor the temporary `.in` file behind.
- 40 long (33,000-char) staged commands together across 4 batches (160 commands): 117 ok, 43 refused (exit 255), 0 hung, 0 other errors, and 0 leftover `bb-box-*.ps1` files in the temp folder.
- 10-minute staged file prune (`PRUNE_STAGED`): one staged command removed a 15-minute-old `bb-box-<16 hex>.ps1` file while keeping a fresh `bb-box-<16 hex>.ps1` file and a 15-minute-old non-matching `bb-box-keep.ps1` file.

## Staged file cleanup under concurrent cancels

Measured on 28 December 2026 on a Windows 11 10.0.26300 VM (4 cores, 8 GiB, PowerShell 7.6.6, `OpenSSH_for_Windows_9.5p2`) comparing unbatched 3 s removal (`7e05cbb1`) against coalesced removal with `<name>.gone` tombstones.

Order diagnosis on `7e05cbb1` with in-box timestamps:
- At 1 Mbit/s (`tc` on the VM route only), cancelling 100 staged commands (10 batches of 10 with 2 long commands beside each batch) left 20 whole 40,394-byte `.ps1` files. All 20 had `#removeStaged` time out at 3,000 ms (`exit=null, timedOut=true`) while queued payloads finished draining to `stageCommand` on Windows.
- At normal speed under 16-way burst cancels (6 batches of 16 with 4 long commands beside each batch), 4 whole `.ps1` files stayed: 2 where `#removeStaged` timed out at 3,000 ms and 2 where simultaneous removal dials hit `MaxStartups` (`exit=255`).
- On Windows NTFS, `removeStagedCommand` running before `stageCommand` creates the file or while `[IO.File]::Create` holds it open hits `Test-Path` false or a sharing violation; with `<name>.gone` tombstones, both orders leave 0 `.ps1` and 0 `.gone` files (`whileOpen=True,True`, `afterClose=False,False`; remove-before-stage `ps1=[], gone=[]`).

Before (`7e05cbb1`) vs after (tombstones and coalesced queue) on the same Windows 11 VM with long commands running beside every batch:

| Case | Cancelled | Before `.ps1` left | After `.ps1` left (immediate / 10 s / 60 s) | After beside ok (failed) | Cancel wait p50 before / after |
| --- | --- | --- | --- | --- | --- |
| Normal speed, cancelled at once (16 x 3, 2 beside) | 48 | 0 (4 of 96 in 16 x 6 diagnostic) | 0 / 0 / - | 6 of 6 (0) | 3,004 ms / 1,765 ms |
| Normal speed, cancelled after start (8 x 6, 2 beside) | 48 | 0 | 0 / 0 / - | 12 of 12 (0) | 3,003 ms / 2,084 ms |
| 1 Mbit/s, cancelled during send (10 x 10, 2 beside) | 100 | 20 (same workload on `7e05cbb1`) | 0 / 0 / 0 | 20 of 20 (0) | 3,002 ms / 1,953 ms |
| 1 Mbit/s repeat of diagnostic workload (10 x 10, 2 beside) | 100 | 20 | 0 / 0 / - | 20 of 20 (0) | - |

- `PRUNE_STAGED` on `.ps1.gone` marks on Windows 11: one staged command removed a 15-minute-old `bb-box-<16 hex>.ps1.gone` mark while keeping a fresh `.ps1.gone` mark (`False,True`).
- Windows job `.in` prune on Windows 11: removed a 15-minute-old closed `<12 hex>.in` file while keeping a 15-minute-old open `<12 hex>.in` file, a fresh `<12 hex>.in` file and a 15-minute-old `short.in` (`False,True,True,True`).

## Windows job command length (no gzip)

Measured with realistic variable names (`SAMPLE_SERVICE_API_TOKEN_01..20`), 4 box env vars and `BB_THREAD_ID`, and a 15-char script (before) or empty script (after). "Max script" is the longest ASCII script that fits within 32,000 characters without staging.

| Variables | Finished jobs | Before length | Before max script | After length | After max script | After with 4,000-char script |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 0 | 17,507 | 6,115 | 12,186 | 14,861 | 17,518 |
| 0 | 13 | 19,567 | 5,245 | 12,562 | 14,579 | 17,894 |
| 0 | 50 | 25,439 | 2,768 | 13,202 | 14,098 | 18,534 |
| 8 | 0 | 30,059 | 818 | 24,738 | 5,445 | 30,074 |
| 8 | 13 | 32,123 | 0 (over limit) | 25,114 | 5,163 | 30,450 |
| 8 | 50 | 37,995 | 0 (over limit) | 25,758 | 4,682 | 31,090 |
| 20 | 0 | 30,587 | 596 | 25,266 | 5,049 | 30,602 |
| 20 | 13 | 32,651 | 0 (over limit) | 25,642 | 4,767 | 30,978 |
| 20 | 50 | 38,523 | 0 (over limit) | 26,286 | 4,286 | 31,618 |

## Windows job behaviour parity and trivial command speed

All 12 side-by-side cases matched before and after on the Windows 11 VM: `exit 0`, `exit 7`, native exit code 9, failing cmdlet, parse error, `param` at top, `using` at top, non-ASCII text with curly and ASCII single quotes, single- and double-quoted here-strings, `\r\n`/`\r`/`\n` line endings, `$PSScriptRoot` (empty), and env load order before `cwd`. `Start-Detached` inside a job succeeded, and process-tree timeout killed child processes (child PID gone after timeout).

Trivial command (`Write-Output ok`), interleaved 30 runs before and 30 runs after on the same warm VM:

- Before median: 270 ms (min 246 ms, p90 277 ms)
- After median: 268 ms (min 243 ms, p90 286 ms)
