# 155: A box's commands get only the variables named for its project

Status: superseded by [158](158-a-boxs-commands-get-every-variable-unless-a-person-chooses.md). Accepted, 27 December 2026. It extended and partly superseded [142](142-a-boxs-env-file-tracks-the-variable-names-bb-gives-it.md) and [143](143-the-access-holder-holds-only-fresh-listed-names-and-wins-over-workers.md).

## Context

Under [decisions 142](142-a-boxs-env-file-tracks-the-variable-names-bb-gives-it.md) and [143](143-the-access-holder-holds-only-fresh-listed-names-and-wins-over-workers.md), BB Box listed every machine-wide variable BB gave its daemon, plus every project variable of the box's project, in each box's env file and access holder. Every `box_run` command and shell sourcing the env file therefore received all of BB's variables, so any command or test that printed its environment also printed credentials it never needed. There was no setting to leave a variable out.

## Decision

This partly supersedes decision 142's point 1 (and point 6 where built-in Git is turned off for a project) and decision 143's points 1 to 4 on which listed names pass into a box's env file, access holder, env-file stamp and enrolment wait:

1. **Per-project allow-list with Git access by default.** Commands in a project's boxes get only the variable names set for that project, plus `GH_TOKEN` and the four `GIT_*` identity names (`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`) by default. No other BB variable, machine-wide or project-specific, passes.
2. **Exceptions and fallbacks.**
   - Your own machines (`threadId === "operator"` or `usersMachine === true`, including while transferred to a thread) are not filtered and keep every name.
   - Boxes with no project (`projectId === null`) and spares get only the five Git names.
   - Setting `git: false` for a project removes all five Git names; any of the five also listed in `names` still passes. When `GH_TOKEN` does not pass, a new box does not wait for it at enrolment.
   - A missing or malformed `variables` setting passes only the five Git names, never every name.
   - When BB cannot be asked, the last known list or fallback goes through the same filter.
3. **One pure filter at the end of `resolveAccess`.** `src/core/variables.ts` filters `names`, conditional `allOf` groups and `project.names` on every return path of `resolveAccess`, and also returns the sorted names BB has that are not passed. Because the env file, access holder, env-file stamp and `awaitedNames` all derive from `resolveAccess`, any unpassed name is absent from all four without changing the loaders or `ENV_FILE_FORMAT`.
4. **Configuration, immediate rewrite, CLI and settings.** The configuration document gains a top-level `variables` object keyed by BB project ID (`{ "<project ID>": { "names": ["A"], "git": false } }`; `git` omitted means `true`). A save that changes `variables` triggers `boxes.refreshEnvFiles()` (`#refreshEnvFiles`) at once for ready enrolled boxes instead of waiting for the next sweep. `bb box variables list` and `bb box variables set` manage the setting through the same checked save, resolving projects by name or ID (including BB's Personal project, which has an ID). The settings page adds a **Variables** page listing each project with switches for BB's variable names and Git access, and removal of set names BB no longer has.
5. **A late command does not leave old names.** Each command writes the env file with the names from when it was sent. If the recorded stamp is for other names when the command ends, BB Box drops the stamp, so the next sweep writes the file again.
6. **No guess at the project.** A person's new box and a fork are refused while BB cannot say which project the thread is in. A box recorded with no project would get Git access that the project may have turned off.
7. **Visibility and unconfigured notice.** `box_status`, `box_acquire`, `bb box status` and the box page show the sorted names BB has that the box's commands do not get (only when non-empty). While the stored configuration has no `variables` part at all and BB has unpassed variable names, one notice on the Boxes page, one line in the plugin log at start, and `bb box variables list` list those names with a way to the Variables settings page. Dismissing the notice saves an empty `variables: {}`, and any save of the setting ends it too. No variable value is ever read, shown or logged.

## Consequences

Commands and new shells in a thread's box see only Git access (unless turned off) and the variable names chosen for its project. Changing a project's variables rewrites ready boxes' env files and refreshes their holders at once.

Limits:

- This keeps values out of printed environments; it is not a security wall. BB gives its machine-wide variables to each machine that joins it, so a process of the same user in the box can still read them from BB's own processes.
- A thread that runs on the box, and BB's terminals there, get their variables from BB, not from this setting.
- A thread's commands on a user's machine transferred to it see all of BB's machine-wide variables.
- A variable set in BB for one project reaches a box only while a thread of that project runs there.
- A shell already open keeps its values until it reads the env file again.
- A box that is busy, starting or handed to another thread during a save gets its new env file with its next command, or at the next sweep, about 3 minutes later.
- While BB cannot list its variable names, the last known names are filtered. Commands follow a changed setting at once. The env file follows with the box's next command, or at the first sweep after BB answers.
- A box whose record the sweep rebuilds while BB cannot say the thread's project has no project, so it gets only Git access.
