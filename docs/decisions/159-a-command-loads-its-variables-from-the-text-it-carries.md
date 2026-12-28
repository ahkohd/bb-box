# 159: A command loads its variables from the text it carries

Status: accepted, 28 December 2026. Partly supersedes [158](158-a-boxs-commands-get-every-variable-unless-a-person-chooses.md) on what a command does when it cannot write its env file (point 8 and the last limit). Results in [159-results.md](159-results.md).

## Context

A command wrote the box's env file and then loaded that file. Every command of a box shares it. On Windows it was written in place, so commands started together read half a file, failed to open it, or loaded nothing. On every system, a command that could not write the file, as on a full disk, ran with none of BB's variables, `GH_TOKEN` included, and said nothing. On a full Windows volume the file was left empty or cut short.

A command already carries the whole text it writes.

## Decision

1. **A command loads the text it carries**, not the file: with `eval` on Linux and macOS, and as a script block on Windows. The file is for shells. A command that carries no text loads the file.
2. **The text is in the command once.** A Windows job and a Windows desktop command run in a process of their own, so the command puts the text at the top of the script file it already writes for that process. A file of the text's own was tried: a Windows job then took about 0.4 s longer.
3. **Windows replaces the file in one step.** A command writes a file of its own in the same folder and moves it over the old one. It tries the move, and a load from the file, again for up to about 2 s while the file is in use, and removes its own file when the move fails. A file that already holds the text is left alone.
4. **A failed write** removes a file that does not hold the text. A file that cannot be read does not hold it. The command says `bb-box: the box's env file is not written.` on stderr. When BB Box reads that line, it forgets that the box has the file, so a sweep writes it.
5. **A text or file that cannot be loaded** gives one line, `bb-box: the box's variables did not load in this command.`, which quotes nothing, and the command runs on. The shell does not end, also on a parse error.

## Consequences

A command has the variables and names of the choice and holder it was built for, also while other commands run and while the disk is full.

Limits:

- A shell that reads the file while a failed write has removed it gets no variables until a command or a sweep writes it.
- When the file can be neither written nor removed, shells still read the old one.
- A Windows job's script file, in the job's folder, holds the text while the job's files stay. It holds no variable's value, as the env file holds none.
- A Windows command is about 600 characters longer. A command over 32,000 characters goes through a file in the box first, which takes one more round trip.
- A command that ends without its last output, as when BB Box loses its connection, may not report a failed write. The next command or change writes the file.
