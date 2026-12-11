# 116. Failed and gone boxes go an hour after they end

Status: Accepted  
Date: 2026-12-10  
Extends: [069](069-boxes-page.md) and [115](115-box-stats-come-from-a-lasting-roll-up-of-the-box-log.md)

## Context

A box whose acquire failed, or whose guest was deleted outside bb-box, kept its record for good. Nothing removed it: archiving a thread releases its boxes, but most threads that hold dead boxes are idle, not archived, and the sweep left failed and gone records alone. On one install, 82 of 105 records were dead, and one idle thread held 38 failed boxes ([#1530](https://github.com/ahkohd/bb-box/issues/1530)). They filled the Boxes page, the Box panel and `bb box list --all`, and made live boxes hard to find.

A dead record still matters for a while. Its error says why the box failed. A failed acquire may have left a guest on its backend, which the sweep's leftover release removes. A failed fork may hold a guest bb-box could not delete yet. A gone box may have kept snapshots. Box stats (115) were first built from the records that exist when they first run, so a record dropped before then would be missing from them.

## Decision

The sweep collects a record in state "failed" or "gone" when all of these hold:

1. It died at least an hour ago (`COLLECT_AFTER_MS`). The record notes when it moved to failed or gone, in `diedAt`, set where the box log writes "acquire-failed" and "gone". A dead record from before this has no such time: the first sweep that finds it stamps it with its own time, so it goes an hour after the upgrade.
2. Box stats have counted the records from before them. While the box log says its backfill has not finished, nothing is collected, and the sweep's log says so once. With no box log, nothing needs keeping, and records are collected.
3. Its backend holds nothing for it, as this sweep found. The backend answered `held()` at this sweep, and listed no guest that names the box and none with the record's guest reference. A box with a guest reference also has its guest's power read, which must say the guest is gone: a read that fails, or says anything else, keeps the box. A backend that did not answer keeps its records until it answers. A backend in the settings whose settings did not load, as when they do not parse, keeps its records too. A backend no longer in the settings cannot hold anything bb-box could delete, so its dead records are collected.
4. It has no snapshot that is not kept and that its backend still holds, such as one in a provider's account. Such a snapshot may be the only copy of a guest that was lost, and a release would delete it. The box stays until the snapshot ends: a person deletes or keeps it, or, for a snapshot that lived on the lost guest, the snapshot sweep finds it lost, usually within 10 minutes. Kept snapshots do not hold the box, as a release keeps them.
5. No task holds the box.

The release checks the record again as it starts: if the box is no longer dead, or died again since the sweep read it, nothing is released. If the guest's power, read again as the release starts, does not say it is gone, the record goes back to failed or gone, with its time of death, and the log records that the release did not finish.

Collecting a record is a release by bb-box, as a person's Release of that box would be: its BB machine is removed, its snapshots are settled as for any release, and its end is recorded. The box log records "release asked" and "released", by bb-box, with why, such as "collected an hour after it failed, with nothing left on Proxmox LXC", and the state the box was in. A failed box that holds nothing writes both events too, though the release has nothing to delete.

- A dead box with a guest reference has its guest's power read first. A guest that is gone finishes the release with no delete asked of the backend.
- A box whose backend is no longer in the settings goes with no call to any backend. Its snapshots are settled as for a forgotten box: bb-box deleted nothing, so a snapshot held on that provider is marked unavailable rather than deleted.
- A failed fork whose guest bb-box could not delete keeps going through the fork's clean-up at each sweep. It holds a guest the backend lists, so it is collected only once that guest is gone.
- A failed acquire that left a guest is released by the sweep's leftover release. The guest was listed at that sweep, so the record goes at a later one.

`bb box sweep` says how many dead boxes it removed, and its JSON has `collected`.

### Kept snapshots

Collection cannot lose a kept snapshot. A release of a box whose guest is gone does not copy kept snapshots, as there is no guest to copy from, and it ends each snapshot record as any release does: a record that is kept stays, marked with its box gone, and can still be kept longer, forked or deleted. A kept snapshot held on the provider, apart from the guest, stays there. So collection does not wait for kept snapshots.

A release deletes the snapshots that are not kept and that its provider holds apart from the guest. A person who releases a box chooses that. Nobody chose it for a box whose guest was lost, so collection waits for such snapshots to end, by their own rules, before it releases the box.

## Consequences

- The Boxes page, the Box panel and `bb box list --all` list a failed or gone box for about an hour, then no more.
- The box log keeps a collected box's events for about 24 hours after it goes, as for any released box. Box stats keep its life for 400 days.
- A gone box whose guest reference the backend has given to another guest stays until that guest goes, as bb-box cannot tell it holds nothing for the dead box.
- A gone box with a snapshot its provider holds, and that is not kept, stays listed until the snapshot is deleted or kept.
- The first sweep after an upgrade writes `diedAt` on every dead record, and those records go an hour later, once box stats have finished their backfill.
