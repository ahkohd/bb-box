# 143: The access holder holds only fresh listed names and wins over workers

Status: accepted, 22 December 2026. Extends and partly supersedes [142](142-a-boxs-env-file-tracks-the-variable-names-bb-gives-it.md).

## Context

Under [decision 142](142-a-boxs-env-file-tracks-the-variable-names-bb-gives-it.md), three faults still allowed commands or shells in a box to go back to an older value of a thread's variable:

1. **Removed values returning.** `Boxes.run` read variable names from a cache fresh for 60 s (`NAMES_FRESH_MS`), which returned a stale list immediately after a pause while refreshing in the background. It then called the access holder with that stale list. Because BB overlays only current variables onto `process.env`, a removed variable's worker startup value reappeared in `process.env`, and the holder spawned a new process carrying that startup value. Also, the holder inherited all of `process.env`, keeping removed values in its environment until the worker restarted.
2. **Changed values going back in shells.** On BB 0.52.0, changing a machine variable causes BB's daemon to spawn short-lived provider-bridge workers (`bb-provider-bridge-worker.mjs`) with the new value. Because the loaders picked the newest process below BB's daemon with the most listed names, shells saw the new value while those workers lived (about 60 s), then fell back to the older access holder carrying the old value until the next 3-minute sweep refreshed the holder.
3. **Removed `GIT_*` variables while `GH_TOKEN` is overridden.** When a machine variable sets `GH_TOKEN`, BB reports `builtInGit.status` as `"overridden"`, and decision 142 listed all four `GIT_*` identity names unconditionally. If a user had set `GIT_AUTHOR_NAME` before the worker started and later removed it while `GH_TOKEN` stayed set, the list still named `GIT_AUTHOR_NAME` and its worker startup value persisted.

In both `bb-app` 0.45.0 (`resolveGitCredentials`) and 0.52.0 (`loadGitCredentials`), BB emits all four built-in `GIT_*` identity names (`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`) together whenever server `gh` is logged in, or none of them.

## Decision

This partly supersedes decision 142's points 1, 3 and 4:

1. **Fresh name read inside each holder call.** Before every host-entry `access` call, `Holders` reads variable names afresh from BB inside the call, sharing any in-flight fresh read across concurrent callers (`Refreshing.read(..., { fresh: true })`). When a holder already holds the requested names, `ensure` still returns immediately so steady-state commands do not wait for the fresh read or host RPC. If the fresh read fails while a holder exists, the existing holder is left alone and retried after `RETRY_MS` (2 s); when no holder exists yet, `ensure` falls back to the last known list and retries after `RETRY_MS`. When `ensure` or `refresh` waits and receives a fresh list, `setup.ts` uses that fresh list for the env file too. If a holder swap occurs while refreshing an existing holder (`started: true`), a second fresh read checks whether a removal raced between the pre-read and the host RPC and immediately replaces the holder if the list changed.
2. **Minimal, marked holder environment.** `src/host/access.ts` starts the holder with only what it needs to run (`PATH` on Linux and macOS; `PATH`, `SystemRoot` and `WINDIR` on Windows), the effective listed variables, and the marker `BB_BOX_ACCESS_HOLDER=1`. Removed variables are absent from the holder's environment. When all listed variables are removed from a box that already had a holder, the holder is replaced once with an empty marked holder (carrying no listed variables), and steady-state empty-list sweeps make no further holder calls.
3. **Loaders take the marked holder when present.** On Linux, macOS and Windows, the env-file loader picks the newest process below BB's daemon carrying `BB_BOX_ACCESS_HOLDER=1` whenever one exists (even if it holds zero of the listed names) and exports only the listed names found in it. It chooses among BB's workers (newest with the most listed names) only when no marked holder exists, such as right after a plugin reload, before the first holder starts, or with an older unmarked holder.
4. **Conditional `GIT_*` identity under `"overridden"`.** When machine built-in Git is `"overridden"` (alone or alongside a project `"overridden"` status), the four `GIT_*` identity names not explicitly set by a machine or project variable are passed as a conditional `allOf` group rather than unconditional names. Both the host entry and all three loaders include a conditional group only when every name in the group is present and non-empty.
5. **Env-file format 4.** `ENV_FILE_FORMAT` rises from 3 to 4, and the env-file stamp hashes the sorted conditional `allOf` groups alongside the format version, identity fields and sorted unconditional names, so existing enrolled boxes receive the updated loader on the next sweep without a `box_run`.

## Consequences

Once a command or shell in a box observes a variable's new value or removal, later commands and shells do not go back to an older value. Steady-state `bb box run` commands keep the same latency because fresh reads run in the background once a holder exists. Removed secrets no longer remain in the holder process's environment.

Two narrow limits remain by construction of BB's worker model:

- If a user explicitly set all four `GIT_*` identity variables before the worker started while `GH_TOKEN` is overridden at machine level, and then removes them while keeping `GH_TOKEN`, all four startup values remain in the worker's `process.env` and cannot be distinguished from server built-in Git until the worker restarts.
- If a variable is removed in the narrow millisecond window between the fresh name read and BB resolving the host RPC environment, the post-check immediately replaces a swapped holder, leaving only that millisecond window (or an initial cold start with no prior holder).
