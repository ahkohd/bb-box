# 142: A box's env file tracks the variable names BB gives it

Status: accepted, 22 December 2026. Extends [139](139-a-boxs-env-file-keeps-a-threads-own-bb-thread-id.md).

## Context

In a box enrolled as a BB machine, BB's plugin worker starts with the environment BB gave it at launch. BB overlays current variable values into `process.env` per call, so when a variable is removed from BB, the worker's startup value reappears in its own `/proc/<pid>/environ` and in any holder process started from it.

Ordinary machine and project variables cleared once their name left the env file's loader list. `GH_TOKEN` and the four `GIT_*` identity names (`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`) were always added unconditionally to every box's list, so removing `GH_TOKEN` or a `GIT_*` variable caused commands and shells in the box to keep exporting its original startup value until BB Box reloaded.

In both `bb-app` 0.45.0 and 0.52.0, `resolveGitCredentials()` emits `GH_TOKEN` and all four `GIT_*` names together only when BB's built-in Git is enabled and logged in on the server (`builtInGit.status === "logged in"`), while user-configured machine or project variables are merged on top. When a project overrides `GH_TOKEN`, `project.builtInGit.status` reports `"overridden"` while `system.builtInGit.status` still reports whether server built-in Git is `"logged in"`.

Also, decision 139's env-file stamp hashed only the format version and the box's identity fields, so a change to a box's variable name list did not trigger an upkeep rewrite without a `box_run`.

## Decision

1. A box's access variable list includes `GH_TOKEN` and the four `GIT_*` identity names only while BB gives them to that box: when built-in Git is `"logged in"` (or a project overrides `GH_TOKEN` while machine built-in Git is `"logged in"`), or when a user sets that name as a machine or project variable. The project's own answer goes before the machine's.
2. When BB cannot be asked or has not answered yet, BB Box keeps the last known list for that scope, or falls back to all five built-in names (`GH_TOKEN` and the four `GIT_*` names) union any known scope when nothing is known. A failed read never removes `GH_TOKEN` from a box.
3. The env-file stamp (`env-file/<boxId>`) extends decision 139 by hashing the box's sorted valid access variable names alongside the format version (now 3) and identity fields. Only names are hashed, never values.
4. During `Boxes.sweep`, `#refreshEnvFiles` checks each ready enrolled box's current variable names through a read-only `accessNames` lookup (deduplicated per sweep) without calling the box or starting holders. When the answer is unknown, sweep skips rewriting. When the known names differ from the stored stamp (added or removed), sweep rewrites the env file once through `writeAccess` and records the new stamp. Steady-state sweeps do not rewrite.
5. `awaitedNames` and `accessCheck` derive directly from the box's resolved list: wait for `GH_TOKEN` when `GH_TOKEN` is in the list, wait for any variable when the list is non-empty, and wait for nothing when the list is empty.

## Consequences

Removing `GH_TOKEN` or a `GIT_*` variable stops both `box_run` commands and shells that only source the env file from exporting stale worker startup values after the next sweep, without needing a `box_run` or plugin reload. Giving `GH_TOKEN` again restores it on the next sweep. Failed reads from BB never strip `GH_TOKEN` or cause churn in sweeps, and unchanged boxes incur no in-box commands or holder calls during upkeep.
