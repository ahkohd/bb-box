# 145 results

Measurements for
[145](145-file-reads-omit-the-stderr-end-mark-and-jobs-send-only-what-is-kept.md),
for #1723, on 24 December 2026.

## Stalls

All these runs were on Namespace Macs with macOS 27.3.1.

| Run | Result |
| --- | --- |
| Copies before | 169,109 bytes: 26 of 29 failed, each after 121 to 126 s. 8 MiB: 0 of 3. 20 MiB, streamed: 0 of 13 |
| Sweep of plain commands, stalled | 169 KB: 8 of 10 with more commands at once than share a connection, 8 of 8 on the shared one. Random bytes 7 of 8, base64 7 of 8. 1 MiB 2 of 8, 8 MiB 4 of 8. 60 KiB and 68 KiB 0 of 8 each. 169 KB and then 2 s of waiting 0 of 8, 169 KB sent slowly 0 of 8 |
| Hold after the marks, stalled | 15 of 18, controls 2 of 2 |
| Where the marks go, stalled | stdout only 0 of 16. stdout, 0.3 s, then stderr 0 of 8. stderr at once 4 of 4. Controls 2 of 2 |
| Copies after #1725 | 0 of 69 failed, from 0 bytes to 20 MiB. No control stalled on that Mac. On another, where the controls stalled, 0 of 8 copies of 169 KB failed |
| What #1730 sends, stalled | 0 of 32: the kept part of 169 KB on stdout 0 of 8, the same with a short line on stderr 0 of 8, 32 KiB on stdout then 32 KiB on stderr 0 of 8, the kept part of 169 KB on both streams 0 of 8. 11 of 11 controls stalled on the same Mac before and after |
| `box_run` and `box_job` live after #1730, stalled | `box_run` 0 of 24: 169 KB to stdout 8, the same with a short line on stderr 8, 169 KB to both streams 4, a small command 4. The slowest took 0.6 s. `box_job` 0 of 2, for a job that wrote 169 KB to both streams. 6 of 6 controls stalled on the same Mac before and after |

The fault did not appear on every Namespace Mac tested, so each
comparison after a fix notes whether controls stalled on the same Mac.

## The same bytes as before

The whole `box_run` and `box_job` scripts from before and after #1730 ran on
the same files, in `sh`, `zsh` and `bash`. What `Capture` keeps of stdout and
stderr was compared, and the exit codes.

| System | Comparisons in each shell | Different |
| --- | --- | --- |
| macOS 27.0, a Tart VM | 168 | 0 |
| Linux | 168 | 0 |

On a Namespace Mac with macOS 27.3.1, the function that sends the kept bytes
was compared alone: 85 comparisons in each of the three shells, 0 different.
