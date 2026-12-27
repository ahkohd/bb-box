# 155: A box whose start failed is ready only once it answers

Status: accepted, 27 December 2026. Extends [069](069-boxes-page.md) and [126](126-what-an-agent-reads-states-facts-and-pointers-not-advice.md).

## Context

When a stopped box or a restart for a resize failed to start while its guest was running at the provider (for example, a VM whose kernel panicked or whose SSH port never opened), `Boxes.#start` read the guest's power state via `#observedAfterFailure`, and `observed()` promoted any `starting` box with power `running` directly to `ready`. The sweep's idle settlement (`#observe` with `idle: true`), a failed resize restart, and a failed stop made the same assumption on power alone.

In addition, `ReachCheck` (`src/core/reach.ts`) only fed the UI's `boxView`. `boxLine` and `boxDetail` in `src/plugin/views.ts` took no reach state, so `box_list`, `box_status`, `bb box list` and `bb box status` could report a box as `ready` for days even while BB Box knew it did not answer.

## Decision

1. **No new `BoxState`.** A box whose start or resize restart fails while its guest runs without answering stays in `state: "starting"` with a persisted field `unanswered: { since, error, agentError }` on `BoxRecord`. `#write` clears `unanswered` whenever `state !== "starting"` or `guest` is null so illegal combinations cannot persist.
2. **Ready only when the command transport answers.** `observed()` never promotes `starting` to `ready` on power alone; power `stopped` moves it to `stopped`, a missing guest moves it to `gone`, and `unknown` changes nothing. After a failed start or resize restart, or during upkeep settlement of a cut-short start, BB Box probes the guest with `#answers` (a kind with no command transport counts as answering, as before). If it already answers, it becomes `ready` at once, logs `started` with "found it answering", and runs `#afterStart`. Otherwise it stays `starting` with `unanswered` set, logs no `started`, and runs no `#afterStart`.
3. **Reuse `ReachCheck` for ongoing checks and recovery.** Unanswered-start boxes use `ReachCheck`'s existing 1, 5 and 15 minute schedule with no second scheduler. `Boxes.resumeUnanswered()` and `sweep()` pick them back up after a BB Box restart. When a probe answers, `Boxes.settleAnswering()` runs inside the box's `#chain`, re-checks that the box is still unanswered and answers, moves it to `ready`, logs `started` once, and runs `#afterStart` once. A late check racing a stop, start or release cannot overwrite a newer state.
4. **Actions while unanswered.**
   - `release` works as for any box, and thread archive or delete still releases it.
   - `stop` runs the backend's ordinary stop and moves the box to `stopped`; if that stop fails while the guest still runs without answering, the box returns to `starting` with `unanswered`, never to `ready`.
   - `start` runs the backend's `start` on the running guest, waiting for it to answer again without restarting it.
   - Commands, file copies, snapshots, restores, forks, resizes, enrolments and child threads are refused with facts stating that the box runs but has not answered since the UTC timestamp and giving the last error, never "is still starting".
5. **No premature silence claim.** A box that is still starting or whose start was cut short by a BB Box restart does not claim to be unanswered until a check finds it so. Nothing stops, restarts or releases a silent box by itself.
6. **What people and agents read.** `box_list`, `box_status`, `bb box list` and `bb box status` state when a box does not answer, since when (UTC), and the last error, in facts only. For a `ready` box, those words appear only once a later reach check has also failed at least 1 minute after the first failure (`Reach.confirmed`), so a brief silence does not make a healthy box look broken; a failing `box_run` still reports at once that the command got no answer. The words clear automatically once it answers. In the Box panel, Boxes page, menu, box page and `bb box list --json`, unanswered-start boxes show as "Not answering" with Stop, Start, Check now and Release available and Terminal, Desktop, Files, Resize and New thread unavailable.

## Consequences

- A silent VM or container after a failed start or resize restart never claims `ready` or logs a false `started` event, and automatically settles to `ready` if it recovers later.
- Persisting `unanswered` on `BoxRecord` keeps `BoxState` unchanged for callers, stats and storage migrations while surviving BB Box restarts.
- `starting` checks that assumed a short-lived in-flight operation (`isAcquiring`, `#pending`, `TRANSFER_HOLDS`, 1-second UI polling timers and the box page's `<Starting>` view) explicitly exclude unanswered-start boxes so a box can stay in this condition for days without double-counting capacity or polling every second.
