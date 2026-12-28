# 160: Windows stdin transfers read exact bytes without early EOF

Status: accepted, 28 December 2026. Results in [160-results.md](160-results.md).

## Context

On Windows boxes, commands longer than 32,000 characters are staged to a temporary `.ps1` file over stdin (`stageCommand`), then read, deleted and executed (`stagedCommand`). File writes (`writeFileScript`, `writeFileSummedScript`) and commands with user stdin also send bytes on stdin over the shared connection.

When two or more commands ran at once over a box's shared SSH connection (ControlMaster), commands sending more than 4,096 bytes on stdin hung at 13 to 30 percent, and up to 100 percent when a fast sibling exited beside a Windows job. Staged files were listed at 0 bytes while open, and after 270 s `box_run` falsely reported that the command still ran in the box as a job even though the job never started.

The cause is a bug in Win32-OpenSSH's `sshd` (`OpenSSH_for_Windows_9.5p2`, tracked in [PowerShell/Win32-OpenSSH#2496](https://github.com/PowerShell/Win32-OpenSSH/issues/2496), still present through v10.4.0.0 and `latestw_all`):

1. `sshd` gives each session child an overlapped named pipe for stdin with a 4,096-byte kernel buffer (`fileio.c`), while writing up to 100 KB per async `WriteFileEx`.
2. When a client sends more than 4,096 bytes and immediately sends `SSH_MSG_CHANNEL_EOF`, the async write stays pending while PowerShell starts (about 200 to 350 ms).
3. On receiving `SSH_MSG_CHANNEL_EOF`, `sshd` calls `chan_shutdown_write`, which clears `c->wfd` to `-1` and calls `fileio_close`. `fileio_close` waits for the pending write in `wait_for_any_event`.
4. Over a shared connection, concurrent channels share one `sshd` process. `wait_for_any_event` also waits on every live child process handle of that `sshd`. When another channel's child exits during the drain, `SIGCHLD` makes `wait_for_any_event` return `-1` with `EINTR` ("Interrupted function call"). `fileio_close` returns `-1` without calling `CloseHandle`, `w32_close` clears the descriptor slot anyway, and `sshd` never retries `close`.
5. The write end of the child's stdin pipe stays open inside `sshd` until the shared connection closes. All payload bytes arrive in 20 to 38 ms, and PowerShell blocks on stdin waiting for EOF forever. `.NET`'s `Stream.CopyTo` buffers up to 81,920 bytes, so the open staged file appears as 0 bytes on disk.

Short Windows `box_run` jobs hit the 32,000-character staging threshold too because `windowsJob` base64-encoded the script three times, embedded `Start-Detached` twice and repeated a full `Remove-Item` statement for each finished job to clear away.

## Decision

1. `stageCommand`, `writeFileScript` and `writeFileSummedScript` read exact `bytes` from `[Console]::OpenStandardInput()` instead of reading to EOF, and write an empty file without reading stdin when `bytes` is 0. On the client, `CommandLine` holds `child.stdin` open until the child exits, or until it is killed, aborted or timed out, in both the spawn helper and direct spawn. `sshd` never receives `SSH_MSG_CHANNEL_EOF` while a write is pending, so `fileio_close` does not wait on `wait_for_any_event`, takes no `EINTR`, and leaks no handle. These transfers stay on the shared connection with no extra SSH handshakes.
2. `writePartScript` stays unchanged and reads stdin to EOF because streamed parts do not know their byte count ahead of time. `Ssh.spawn` on Windows forces a direct connection with `ControlMaster=no` and `ControlPath=none` so an operator's SSH config cannot re-enable multiplexing for streamed uploads or other spawned channels.
3. In `Ssh.run` and `Ssh.stream`, any Windows command with non-empty user stdin bypasses the shared connection and passes `ControlMaster=no` and `ControlPath=none`. Scripts that read stdin to EOF cannot then share an `sshd` process with sibling child exits, even under a wildcard SSH config. `Ssh.terminal` runs an interactive PTY closed by hangup and does not hit this fault. When no stdin is given, `windowsJob` and `desktopScript` write an empty input file without reading stdin.
4. The in-box stdin reader uses `ReadAsync` with a per-read progress timeout of 30 s for staging and 45 s for file writes. Each received chunk resets the timer, so large transfers over a slow link finish, while file copies keep their existing total client limits. On a stall, short read or thrown read or write error, the script closes and deletes the partial file, flushes a factual error to stderr, and calls `[Environment]::Exit(1)` so PowerShell exits even while an async read is pending. `stagedCommand` catches read errors on the staged file and exits 1 with a factual error instead of continuing to `exit 0`.
5. Client-side staging caps its timeout at 60 s, above the 30 s in-box stall plus measured 9.1 s worst-case 20-way PowerShell startup and well under 270 s. A failed or timed-out staging always throws `SshError` rather than returning a command exit, so callers never mistake a staging failure for a command that ran. On staging exit 255, `SshTransport.run` and `SshTransport.stream` still run the reachability check, throwing `TransportError("unreachable")` if the box is down and surfacing the staging `SshError` if the box answers. Only link-related staging failures (timeout, exit 255, killed child, stall or short read) retire the shared connection for new commands; failures inside the box such as a full disk leave the shared connection open, and retiring never ends active commands on it.
6. When `box_run` stops waiting after 270 s, it aborts and awaits the in-flight send first, then asks the box for the job. If the box answers that it has no such job, `box_run` returns an error saying so. If the box does not answer, `box_run` returns an error saying BB Box does not know whether the command still runs. Only when the box reports the job running does `box_run` say it goes on as a job.
7. `windowsJob` encodes the script once as a PowerShell literal with runtime quote escaping for all five PowerShell single-quote delimiters when writing `script.ps1`. It omits the unused outer `Start-Detached` definition via a `NO_DETACH` marker and clears finished jobs in one `foreach` loop. Gzip is not used so long commands keep one plain path and do not look like packed PowerShell to scanners.

## Consequences

- Concurrent staged commands, file writes and user stdin on Windows no longer hang or leak pipe handles in `sshd`.
- Trivial Windows commands keep using the shared connection with no slowdown.
- A staged command whose text does not arrive fails within 30 to 60 s with a factual error, leaving no staged file or PowerShell process behind, and `box_run` never falsely claims a missing job runs.
- A Windows job with 20 variable names and 50 finished jobs to clear away fits a 4,000-character script under the 32,000-character command limit in one round trip.

Limits:

- An arbitrary Windows command that carries non-empty user stdin pays one direct SSH handshake (about 300 to 500 ms) instead of sharing the connection.
- Commands that exceed 32,000 characters still take a second round trip to stage the script.
