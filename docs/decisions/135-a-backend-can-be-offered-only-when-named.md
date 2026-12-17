# 135. A backend can be offered only when named

Status: accepted  
Date: 17 December 2026  
Partly supersedes: [092](092-a-backend-can-be-kept-for-bb-projects.md), on the point that a backend used only when named is not built  
Extends: [092](092-a-backend-can-be-kept-for-bb-projects.md) and [120](120-a-backend-can-offer-only-some-of-its-kinds.md)

## Context

Some backends hold scarce machines, such as physical Macs in an SSH host pool, that people book outside BB Box for particular work. A thread that asks for a macOS box without naming a backend could still land on one of those machines and block booked work ([#1661](https://github.com/ahkohd/bb-box/issues/1661)).

Keeping a backend for certain BB projects (092) solves a different problem: it restricts who may use the backend and shuts out threads of other projects even when they name it. Booked work can come from any project, and ordinary acquires from any project (including projects listed in `projects`) must skip the backend unless they name it.

Decision 092 chose not to build a backend used only when named, assuming placement order, cost and special kinds were enough. Placement order alone still lets an unnamed acquire fall back onto the pool when earlier backends are full or refuse.

## Decision

1. Every backend has an optional boolean setting, `onlyWhenNamed`. It sits beside `projects` and `kinds` on `BackendConfig`, omitted when false or unset. The core applies it to every backend type alike, and no driver reads it (001). Existing configurations have it unset, so their behaviour does not change.
2. Unnamed acquires never pick an `onlyWhenNamed` backend. Before splitting offers into project-reserved and shared tiers, choosing a shared iOS or macOS slot, claiming a spare or falling back after a refusal or lack of room, `Boxes.acquire` removes every `onlyWhenNamed` backend when `on` is left out. This holds even when the backend is kept for the thread's project in `projects`. If no backend remains for the kind, the acquire is refused with `unknown_provider`, naming the backends that offer it only when named.
3. Named acquires still reach it, subject to `projects` and `kinds`. Passing the backend in `on` (`box_acquire` or `bb box acquire --on <backend>`) includes it. If `projects` is set on the backend, a thread outside those projects is still refused, as in 092. If `kinds` excludes the requested kind, it is still refused, as in 120.
4. Spares and warm boxes are not kept on it:
   - Kind spares and project image spares skip `onlyWhenNamed` backends, even though image-spare upkeep names its target backend.
   - When every backend offering a kind has `onlyWhenNamed` on, spare upkeep skips that kind without recording a shortfall, and `bb box doctor` reports `ok` stating that no spare is kept because the kind's backend or backends are offered only when named.
   - Any spare already on a backend when `onlyWhenNamed` is turned on is released at the next upkeep.
   - An unnamed acquire never claims a spare there.
   - `Backends.context().warm()` returns 0 while `onlyWhenNamed` is true, so the backend keeps no warm boxes and releases existing ones at its next maintenance pass. Its saved `warm` counts remain in the configuration, unused, and resume if the switch is turned off, matching 120.
5. Other paths that act without an acquire naming a backend:
   - Forks are allowed, still subject to `projects` and `kinds`. A fork stays on its source's backend; the caller names a specific source box or kept snapshot rather than placing an unnamed acquire.
   - Restores onto a new guest are allowed, still subject to `projects`. The box already sits on that backend, and refusing would prevent recovering it from its own snapshot, matching 120.
   - Growing resizes are allowed, still subject to `projects`. The box already sits on that backend, matching 120.
   - Child threads are allowed, still subject to `projects`. A child thread runs on an existing box and creates no new guest.
   - Transfers are allowed, still subject to `projects` for the receiving thread. A transfer moves an existing box without allocating a new one.
   - On-demand desktops are skipped. `desktopsOnDemand` excludes `onlyWhenNamed` backends, so opening the New box form does not silently pick one to build a desktop image and acquire a box on.
   - New box (ephemeral thread machine provider) skips `onlyWhenNamed` backends because it takes no backend name. Its `validate` refuses a kind offered only by `onlyWhenNamed` backends. A half-made New box already placed before the switch was turned on finishes setting up as before.
   - Nightly standard image rebuilds and project image builds are unchanged. The backend still serves named acquires, so its images still stay current; only its image spares are skipped.
6. The switch appears as Only when named on each backend's settings page (saving at once, with a badge on the backend row and header, and a note when warm counts are paused) and in settings search. In the CLI, `bb box backend add` and `bb box backend set` take `--only-when-named` and `--no-only-when-named` (refused if given together). `bb box backend list` appends `only when named` when set.
7. Discovery and diagnostics:
   - `KindView` sorts `onlyWhenNamed` offers after ordinary ones and marks `onlyWhenNamed: true` on each such offer, and on the kind itself when every offer of that kind is `onlyWhenNamed`. `ProviderProfile` carries `onlyWhenNamed: true` and the provider info popover displays it.
   - `box_list` and `bb box kinds` mark each such offer `(only when named)`, list a kind whose offers are all `onlyWhenNamed` as offered only by naming a backend (naming those backends), and list `onlyWhenNamed` backends visible to the thread's audience.
   - In the panel's New box form, when every offer shown is `onlyWhenNamed`, "First with room" is hidden. When there is more than one such offer, none is pre-checked and Create stays disabled until the person picks one. When there is only one offer, or a filter leaves one provider, shown checked and labelled only when named, that counts as the person naming it and the form sends it in `on`. When a filter leaves both ordinary and `onlyWhenNamed` providers while "First with room" is chosen, `onlyWhenNamed` providers are excluded from the sent list. When every ordinary provider shown is full while an `onlyWhenNamed` provider has room, "First with room" stays visible and checked so the form does not name the `onlyWhenNamed` provider on the person's behalf.
   - `bb box doctor` adds an Only when named section with an `only-when-named.<backend>` check for each such backend visible to the caller's audience, noting any warm counts held unused.
8. Agent-facing text states facts only (126, 128). Tool descriptions, `box_list`, refusals and the `bb-box` skill state what is and which backend is only when named, with no imperative step, advice or examples.

## Consequences

- Operators can keep scarce pools such as an SSH host pool out of ordinary placement without blocking threads of other projects that name them.
- A backend can combine `onlyWhenNamed` with `projects` and `kinds` independently.
- Spares and warm boxes do not occupy scarce machines while the switch is on.
- `onlyWhenNamed` does not enforce a booking system or stop a thread that explicitly names the backend; bookings remain outside BB Box.
