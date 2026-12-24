# 145: File reads omit the stderr end mark and jobs send only what is kept

Status: accepted, 24 December 2026. For #1723.

## Context

On Namespace Macs, a small write to stderr straight after a burst on stdout
can make one of the two streams stall until the command's limit. Where the
output is lost is not known: Namespace runs commands under its own agent.
Not every one of its Macs shows the fault.

BB Box's own command wrapper wrote an end mark to both stdout and stderr
after every POSIX script finished. After a file read or a `box_run` job
sent a large burst to stdout, that write to stderr could trigger the
stall.
Full measurements are in [145-results.md](145-results.md).

Earlier changes in this area have no separate decision records:

- File reads requiring stdout's end mark (#1116, commit `2d007c57`) still
  hold.
- Jobs keeping `out`, `err` and `status` under `~/.local/state/bb-box/jobs/`
  (#405) still hold, except that `inJob` and ended `jobScript` no longer
  send whole files over the limit.

### Tried and dropped

- **Retry on a new connection.** Small reads stalled with more commands at
  once than share a connection, so a new connection does not avoid the
  stall.
- **Hold the command open after the marks.** Waiting after writing the end
  marks still stalled 15 of 18 times.

### Not chosen

- **Stderr in a second command.** Costs an extra command for each `box_run`.
- **One stream for both stdout and stderr.** Would need a framing format
  of its own.

## Decision

BB Box avoids the stall in two ways: where it can avoid writing to stderr
straight after a burst on stdout, it does; where it cannot, it keeps the
stdout burst small.

1. **File reads (#1725).**
   A POSIX file read that exits 0 sets `omitStderrMarkOnSuccess`, writes
   its end mark to stdout only, and ends as soon as that mark arrives. A
   read that fails still writes both marks so stderr's error text arrives
   whole. BB Box gives a read up after 45 s of silence or 120 s in all. The
   message then says how many bytes came. At the 45 s limit it gives the
   script's own error instead, if a failed end mark had arrived. A shared SSH connection that loses a
   read takes no new commands while commands already on it finish.

2. **Job output in `box_run` and `box_job` (#1730).**
   For jobs, BB Box cannot avoid writing to stderr straight after stdout:
   `inJob` and ended `jobScript` send `out` and then `err` at once, and
   `CommandLine.run` does not set `omitStderrMarkOnSuccess`, so the stderr
   end mark still follows the stdout end mark at once. Instead, on Linux
   and macOS, `inJob` and ended `jobScript` keep each stream's burst
   small by sending only what `Capture` keeps of each stream, plus one
   byte so `Capture` still sets `truncated`:
   `half = max(1, floor(maxOutputBytes / 2))`, at most `2 * half + 1`
   bytes per stream (32,769 bytes for `box_run`'s 32 KiB limit). In the
   measurements ([145-results.md](145-results.md)), smaller bursts did not
   stall: 60 KiB and 68 KiB stalled 0 of 8 times each, and 32 KiB on
   stdout followed by 32 KiB on stderr stalled 0 of 8 times, whereas
   169 KB stalled 8 of 8 times on the shared connection and 8 of 10 with
   more commands at once than share a connection. Every job today has the
   32 KiB limit, and only that limit was measured. The size at which a
   stall starts is not known, so a higher limit needs a new measurement:
   at 128 KiB a stream is up to 131,073 bytes. For ended `jobScript`,
   stdout's head includes the `status` line. Running `jobScript` and
   Windows jobs are unchanged. `DEFAULT_MAX_OUTPUT_BYTES` (128 KiB) is
   exported from `src/transports/types.ts` and shared by
   `CommandLine.run`, `boxes.run` (forwarded through `JobOptions`) and
   `boxes.job`.

3. **Incomplete reads.**
   When `inJob` or ended `jobScript` cannot read a stream in full, it
   appends one factual line per failed stream last on stderr (after the
   rest of stderr so `Capture` keeps it even over the limit):
   `bb-box: job <id>: stdout could not be read in full from <path>.`
   (and the same for `stderr`). `box_run` keeps the command's exit
   status. `jobScript` still sends `err` when `out` fails, writes the
   line and exits 5; `Boxes.job` returns the ended job when stdout starts
   with a valid integer status line and the failure line is present, and
   still throws on any other exit 5. Neither marks the job as received,
   so the next command does not remove its files; `box_job` can be asked
   again meanwhile, and the files otherwise go with the box or by the
   existing prune of jobs older than `JOB_DAYS`. This holds where the
   job's status was saved and the file was there when its size was read.
   After a failed status write, as on a full disk, `inJob` removes the
   files and says that the output may be cut short. A file already gone
   by then is taken as empty by `inJob`, so `box_run` gives no line, while
   `jobScript` reports it (#1736).

4. **Truncation note.**
   `box_run` and `box_job` now state that truncated output keeps the
   first and last 16 KiB of each stream.

## Consequences

- `bb box run` and scripts that write a lot can still stall (#1728).
- Streamed copies have no limit on silence (#1726).
- iOS boxes that share a Namespace Mac read files another way (#1731).
- Commands and writes that lose a mark are tracked in #1727.
- Where `inJob` cannot make a job's files, the command runs directly and
  can still stall.
- On a Namespace Mac that shows the fault, no job stalled in the measured
  runs, and what `Capture` keeps is the same byte for byte as before
  (see [145-results.md](145-results.md)).
