# 127. Box stats count a transfer for its giver, and fill an OS only from what is recorded or declared

Status: Accepted  
Date: 2026-12-11  
Extends: [115](115-box-stats-come-from-a-lasting-roll-up-of-the-box-log.md)  
Partly superseded by: [129](129-box-stats-show-no-cost-because-they-could-not-be-accurate.md), point 5, on the line that counts are complete from a date, which shows only when the dates shown start on or before it

## Context

Box stats showed boxes made, box hours, the most at once, the median time to ready and what failed, but not transfers. The box log records each transfer ([111](111-a-box-can-change-hands-between-threads-and-your-machines.md)), but events are kept for days, not the 400 days box stats keep.

Box stats also showed most box hours of the first month under "Not known" by OS. These are the lives the first sweep backfilled from events of boxes that had already gone. Those events carried no OS or kind. An earlier change filled their backend from the events, but not their OS.

## Decision

1. A transfer is counted in the same roll-up as the other figures: a row for each transfer beside the box's life, folded into month totals with the life. It takes the transfers the box log still holds when the roll-up is added, and again when its first sweep backfills, so an install that had no box stats counts them too. A transfer already counted is not counted again.
2. A transfer counts once, for the holder, thread and project that gave the box, at the time it happened. There are three kinds: thread to thread, thread to your machines and your machines to a thread. A spare claimed by a thread or for your machines is not a transfer: it counts as made from a spare. A transfer to the thread that already holds the box is not counted. The backend, OS, kind and size of a transfer are its box's.
3. A life's kind and OS are filled only from what is recorded or declared, never guessed:
   - an event that names the box's kind gives the kind, and the kind gives the OS
   - a backend type whose declared kinds all have one OS gives that OS, and one that declares one kind gives that kind
   - otherwise they stay unknown
   The core names no provider ([001](001-provider-agnostic-core.md)): each backend driver declares its kinds, and each kind its OS.
4. The fill runs on every sweep and changes only what is unknown, so it reaches the lives and month totals already stored, and a second run changes nothing. It needs no mark and no new backfill.
5. "Not known" in a group by OS, kind, backend or size is said to be the boxes from before counts became complete whose value was not recorded, with the date the store recorded the backfill. By size, it also names boxes whose record was rebuilt after it was lost, as a rebuilt record keeps no size. The line above it says that before that date, counts take only the boxes the box log still held. The doctor counts the box hours with no known OS, as it does for backends.
6. Each life keeps the name its backend gave the box, from the newest event that carries one, and each month total keeps it from the lives it folds, so the name outlives the events. A backend no longer in settings is named from that stored name, then from the events the box log still holds, then from its driver's name, then by its ID, and told apart from names it shares as [118](118-charges-not-shared-to-any-box-are-shown-by-backend-apart-from-the-holders.md) says.

## Consequences

- `totals.transfers` in the JSON, a Transferred column in the text and the table, and a Transferred figure in the Stats view. Spares have no Transferred column or figure, as a spare is never handed on; their JSON still has `transfers`, all 0.
- A receiving thread shows no transfer. Grouped by thread, the thread that handed boxes on shows them.
- A backend type that later declares a kind with another OS stops filling OSes for lives still unknown. Lives already filled keep their OS.
- Lives on Proxmox QEMU, Tart and the SSH host pool with no event naming the kind stay "Not known".
