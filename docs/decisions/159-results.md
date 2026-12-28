# 159: results

Measured on 28 December 2026. "Before" is the code of [decision 158](158-a-boxs-commands-get-every-variable-unless-a-person-chooses.md), "after" is this decision. Each command had a made-up variable of its own, and a loader for 20 made-up names.

## Commands started at once, Windows

A Windows 11 VM, 8 cores, 16 GiB, PowerShell 7.6.6. Each command ran in a `pwsh` of its own, as over SSH. 20 started at once, in rounds: half with the same text, over a file that held other text, and half with two texts in turn. A count is the commands that did not have their own variable.

| What | Commands | Before | After |
| --- | --- | --- | --- |
| Commands | 400 | 128 | 0 |
| Jobs | 400 | 111 | 0 |
| Desktop commands | 200 | 53 | 1 |
| Reads of the file during writes | 400 | 54 | 0 |

The one desktop command that failed after could not read its own exit status file, as one did before. No file of a command's own stayed in the folder.

A watchdog of a command with a timeout must end with the command, as `sshd` makes it. A test that runs commands without `sshd` leaves the watchdogs, which later stop other processes. These runs gave their commands no timeout.

## A full volume and a file held open, Windows

The env folder on a 40 MB NTFS volume, filled, with another process appending to a log there. 30 commands, with two texts in turn.

| | Before | After |
| --- | --- | --- |
| Commands without their variables | 20 | 0 |
| The file afterwards | part-written (0, 4,096 or 8,192 bytes) 20 times | whole or absent |
| Most lines on stderr | 16 | 1 |

A file held open with no sharing while the access file is written: after, the write exits 1 with one line. A file held open for reading for 1.5 s: before, the command had no variable; after, it had it and printed nothing.

## A full volume or a folder that cannot be written, Linux and macOS

Linux in a Proxmox LXC container, and a macOS 26 VM in Tart. Before, a command whose file held other text had no variables and printed nothing. After, it had its variables and one line, for commands, commands with a timeout, jobs and macOS desktop commands. 200 commands in rounds of 20: before, 18 (Linux) and 41 (macOS) did not have their own variable; after, none.

## Speed

Medians of 30 runs for Windows and 60 for Linux and macOS, in ms, old and new in turn, twice. Windows times are the `pwsh` process alone, with no SSH.

| | Before | After |
| --- | --- | --- |
| Windows command | 423, 432 | 423, 406 |
| Windows job | 1014, 1082 | 1018, 1059 |
| Windows desktop command | 930, 958 | 873, 894 |
| Linux command | 18.6, 17.4 | 18.1, 14.7 |
| macOS command | 32.9, 37.9 | 31.8, 33.0 |

A Windows job whose text went to a second new file took 1358 to 1435 ms, so the script file carries the text.
