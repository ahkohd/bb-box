# 142: A box's env file tracks the variable names BB gives it

Status: accepted, 22 December 2026. Extends [139](139-a-boxs-env-file-keeps-a-threads-own-bb-thread-id.md). Points 1, 3 and 4 are partly superseded by [143](143-the-access-holder-holds-only-fresh-listed-names-and-wins-over-workers.md).

## Context

In a box enrolled as a BB machine, BB's plugin worker starts with the environment BB gave it at launch. BB overlays current variable values into `process.env` per call, so when a variable is removed from BB, the worker's startup value reappears in its own `/proc/<pid>/environ` and in any holder process started from it.

Ordinary machine and project variables cleared once their name left the env file's loader list. `GH_TOKEN` and the four `GIT_*` identity names (`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`) were always added unconditionally to every box's list, so removing `GH_TOKEN` or a `GIT_*` variable caused commands and shells in the box to keep exporting its original startup value until BB Box reloaded.

In both `bb-app` 0.45.0 and 0.52.0, `resolveHostEnvironment()` calls `resolveGitCredentials()` whenever `machineGitCredentialsEnabled` is on, emitting `GH_TOKEN` and all four `GIT_*` identity names together when server `gh` is logged in, then merges user machine and project variables on top. When a project alone overrides `GH_TOKEN`, `project.builtInGit.status` reports `"overridden"` while `system.builtInGit.status` still reports whether server built-in Git is `"logged in"`. When a machine variable overrides `GH_TOKEN` (with or without a project override), `system.builtInGit.status` short-circuits to `"overridden"` before checking `gh`, so the status alone cannot tell whether BB still emits the four built-in `GIT_*` identity names.

Also, decision 139's env-file stamp hashed only the format version and the box's identity fields, so a change to a box's variable name list did not trigger an upkeep rewrite without a `box_run`.

## Decision

1. A box's access variable list includes `GH_TOKEN` and the four `GIT_*` identity names while BB's built-in Git gives them or may still give the identity: when built-in Git is `"logged in"`, when the machine's status is `"overridden"` (alone or alongside a project `"overridden"` status, where BB's status cannot tell whether server `gh` is logged in), when a project overrides `GH_TOKEN` while machine built-in Git is `"logged in"`, or when a user sets that name as a machine or project variable. The project's own answer goes before the machine's.
2. When BB cannot be asked or has not answered yet, BB Box keeps the last known list for that scope, or falls back to all five built-in names (`GH_TOKEN` and the four `GIT_*` names) union any known scope when nothing is known. A failed read never removes `GH_TOKEN` from a box.
3. The env-file stamp (`env-file/<boxId>`) extends decision 139 by hashing the box's sorted valid access variable names alongside the format version (now 3) and identity fields. Only names are hashed, never values.
4. During `Boxes.sweep`, `#refreshEnvFiles` checks each ready enrolled box's current variable names through a read-only `accessNames` lookup (deduplicated per sweep) without calling the box or starting holders. When the answer is unknown, sweep skips rewriting and skips holder calls. When the known names differ from the stored stamp (added or removed), sweep rewrites the env file once through `writeAccess` and records the new stamp. When the stamp already matches on a non-spare box with at least one variable name, sweep refreshes the box's access holder through `holders.refresh` (one host-entry RPC per ready non-spare box per sweep, with no env-file rewrite or process spawn when values did not change) so changed variable values also reach shells that only source the env file without a `box_run`.
5. Whenever a stopped, unreachable or restored box comes back (on start, restart-resize, reconnect, reach recovery, the first `box_run` after unreachability, and snapshot restore via `writeAccess`), BB Box checks or fetches fresh variable names from BB and rewrites the env file before commands run.
6. `awaitedNames` and `accessCheck` derive directly from the box's resolved list: wait for `GH_TOKEN` when `GH_TOKEN` is in the list, wait for any variable when the list is non-empty, and wait for nothing when the list is empty.

## Consequences

Removing `GH_TOKEN` or a `GIT_*` variable stops both `box_run` commands and shells that only source the env file from exporting stale worker startup values after the next sweep, without needing a `box_run` or plugin reload. Changing a variable's value also reaches shells that only source the env file on the next sweep, at the cost of one lightweight host-entry RPC per ready non-spare box with variables every 3 minutes. Giving `GH_TOKEN` again restores it on the next sweep. Stopped, unreachable and snapshot-restored boxes rewrite their env files with fresh variable names before their first command after returning. Failed reads from BB never strip `GH_TOKEN` or cause churn in sweeps.
