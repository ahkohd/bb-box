# 114. A boat.dev sandbox that failed reads as stopped

Status: Accepted  
Date: 2026-12-10  
Supersedes in part: [068](068-boat-backend.md), its rule that boat's `error` state is `unknown` power

## Context

Decision 068 mapped boat.dev's sandbox states to bb-box's power. A sandbox in boat's `error` state read as `unknown`, as bb-box could not tell whether it ran.

A start resumes a stopped sandbox and waits for it to run. When boat moves the sandbox to `error` instead, the start fails. bb-box then reads the power once to settle the box, and the sweep reads it again later. Both read `unknown`, which leaves a box as it is, so the box stays "starting" for good. A boat.dev box was shown as starting for more than two weeks ([#1519](https://github.com/ahkohd/bb-box/issues/1519)), and this is one way that happens. No one could start or stop it, as both need a box that has settled.

A sandbox in `error` does not run. The backend's `stopped` already says so: it reports such a sandbox as stopped by a crash, with boat's error. And a start resumes any sandbox that does not run, `error` too.

## Decision

boat's `error` state is `stopped` power. A start that fails so leaves the box stopped, and its log says why. The box can be started again or released.

`archiving` and `archived` stay `stopped`, the starting and running states stay `running`, and `cancelled` or 404 stays gone. An answer with no state, or a state bb-box does not know, is `unknown` power, so the sweep leaves its box as it is rather than take a running box as stopped.

## Consequences

- A box whose start failed this way is stopped, not starting.
- A ready box whose sandbox fails reads as a crashed stop that bb-box did not ask for. bb-box starts it again, as for any crashed box, at most once in 10 minutes. A start that fails again leaves it stopped.
- Should boat move a sandbox from `error` to running by itself, the sweep reads it as a start from outside bb-box, and the box is ready again.
