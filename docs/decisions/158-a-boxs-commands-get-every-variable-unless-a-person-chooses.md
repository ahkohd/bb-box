# 158: A box's commands get every variable BB has unless a person chooses otherwise

Status: accepted, 27 December 2026. Partly superseded by [159](159-a-command-loads-its-variables-from-the-text-it-carries.md), on what a command does when it cannot write its env file (point 8 and the last limit). Supersedes [155](155-a-boxs-commands-get-only-the-variables-named-for-its-project.md). Partly supersedes [142](142-a-boxs-env-file-tracks-the-variable-names-bb-gives-it.md) and [143](143-the-access-holder-holds-only-fresh-listed-names-and-wins-over-workers.md) on which listed names pass.

## Context

[Decision 155](155-a-boxs-commands-get-only-the-variables-named-for-its-project.md) passed only the variables a person named for a project. It was not released. An update to it would have taken every other variable away until each project had a list, and each new project would have started with none. Some people want exactly that for some projects, and others want only to keep a few names back.

## Decision

1. **A choice, and every variable by default.** A choice is one of:
   - every variable but the named ones (`pass: "all"`, with an optional `except` list). A variable added in BB later passes;
   - the named variables alone (`pass: "only"`, with a `names` list, which may be empty). A variable added later does not pass;
   - none (`pass: "none"`).
2. **One choice for every box, and one per project.** The configuration's `variables` part holds `everyBox` and `projects`, keyed by BB project ID. A project's choice replaces the one for every box and adds nothing to it, so `{ "pass": "all" }` for a project is kept. A project with no choice, a spare and a box with no project follow `everyBox`. Absent, `everyBox` is `{ "pass": "all" }`, so with nothing set boxes get what they got in 0.6.1. There is nothing per provider.
3. **Git names are ordinary names.** `GH_TOKEN` and the four `GIT_*` identity names pass or not as any other name does. When `GH_TOKEN` does not pass, a new box does not wait for it.
4. **Your own machines keep every name**, also while transferred to a thread.
5. **What cannot be read passes nothing.** A stored choice can be unreadable, as when a later version wrote it. If the `variables` part is not an object or has an unknown key, no BB variable passes to any filtered box. An unreadable `everyBox` passes nothing to the boxes that follow it. An unreadable `projects` passes nothing to any box with a project. An unreadable entry passes nothing to that project's boxes. One parser in `src/core/variables.ts` gives each choice or says it is unreadable.
6. **One filter at the end of `resolveAccess`.** It filters `names`, the `allOf` groups and `project.names` on every path, so a name that does not pass is absent from the env file, the access holder, the env-file stamp and the enrolment wait. It also gives the names BB has that do not pass, which `box_status`, `box_acquire`, `bb box status` and the box page name.
7. **A new holder has its names at once.** A claim of a spare and a transfer between threads write the env file and the holder before they return and wait for `GH_TOKEN` as a new box does when the new holder lists other names than the file holds. When the write fails, the claim or transfer reports it only if the new holder lists other names, or the variables of another project, than the old one did. Otherwise it goes through, and the sweep writes the file.
8. **A failed write.** A command that cannot write its env file keeps the old one only when it already holds what the command wants. Otherwise it removes it, and does not read it even when it cannot remove it.
9. **Saving, late commands and unknown projects.** A save that changes `variables` rewrites ready boxes' env files at once. A command that ends after such a change drops a stale env-file stamp. A new box, a fork, a transfer and a restored record are refused, or wait, while BB cannot say the thread's project.
10. **Settings, CLI and import.** The settings page's Variables page, `bb box variables list` and `bb box variables set` show and change the choices, with names only. No value is ever read, shown or logged.

## Consequences

An update changes nothing by itself. A person narrows what boxes get, for every box or one project.

Limits:

- This keeps values out of printed environments; it is not a security wall. BB gives its machine-wide variables to each machine that joins it, so a process of the same user in the box can still read them from BB's own processes.
- A thread that runs on the box, and BB's terminals there, get their variables from BB, not from this setting.
- A thread's commands on a user's machine transferred to it see all of BB's machine-wide variables.
- A variable set in BB for one project reaches a box only while a thread of that project runs there.
- A shell already open keeps its values until it reads the env file again.
- A box that is busy, starting or handed to another thread during a save gets its new env file with its next command, or at the next sweep, about 3 minutes later.
- While BB cannot list its variable names, the last known names are filtered. Commands follow a changed choice at once. The env file follows with the box's next command, or at the first sweep after BB answers.
- A claim of a stopped spare rewrites the env file as the box starts, not before the claim returns.
- On Windows, a desktop command runs in a process of its own. If its env file can be neither written nor removed, it still reads the old one.
