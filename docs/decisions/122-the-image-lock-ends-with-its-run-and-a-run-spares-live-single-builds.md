# 122. The image lock ends with its run, and a run spares live single builds

Status: Accepted  
Date: 2026-12-11  
Extends: [049](049-a-project-image-is-a-script-on-the-standard-image-and-images-are-rebuilt-when-stale.md)

## Context

One image run goes at a time, under a lock in the plugin's storage. The lock held only the time its run started. A run deleted it when it ended, and a lock younger than 6 hours refused every other run.

A plugin reload or a BB restart during a run left the lock behind. Storage refuses an instance once it has stopped, so the run's own clean-up could not delete it. On 11 December 2026 a deploy at 07:31 UTC reloaded the plugin during the 03:00 nightly run, and every refresh was refused until 09:00 (#1573).

A single build, `bb box images build`, took no lock and told no one it was running. A run's first step removes the image boxes and builds that earlier runs left, so it removed the boxes of single builds that were still going. At 09:01 UTC the same day, a refresh removed the boxes of two Windows builds started at 08:57, and both failed (#1580).

## Decision

- **The lock names its owner and is renewed.** It holds the run, the plugin instance that runs it and that instance's heartbeat, renewed every minute on a timer of its own. A lock not heard from for 5 minutes counts as ended, and the next run takes it. A lock in the old format counts from its start. Five missed beats allow for a stalled event loop and slow storage, and keep a crashed run from blocking the next for more than 5 minutes.
- **Stopping releases the lock.** Stopping the plugin aborts the run and its single builds, waits up to 5 s for them to end, and then deletes the lock and their records if this instance owns them. After a stop the instance starts nothing. A stopped rebuild records no failure, so the next run rebuilds the image.
- **Single builds keep records, and a run spares them.** A single build writes a record with its owner and heartbeat, under the same rules, before it makes a box. A run lists the boxes left behind first, then reads the records, and removes nothing while any single build is live, in any instance. It says so in its result. A later run with no single build live removes them.
- **A single build runs beside a run.** It reads no lock. Rebuild now and Try again, which start a run, are refused while another instance's run holds the lock.

## Consequences

- A reload or restart during a run no longer blocks image rebuilds for hours: at most 5 minutes after a crash, and not at all after a clean stop or reload.
- A run never removes the boxes of a live single build. Leftovers can wait for a later run while single builds go on.
- A reload can take up to 5 s longer while a run or single build goes on.
- Recording each build's boxes, rather than skipping the clean-up, was not chosen: a backend makes a box before it can say its name, so such a list can miss a box being made.
- Taking and renewing the lock is a read then a write, as plugin storage has no compare-and-set. Two instances that start a run in the same moment can both take it. Two instances run at once only during a reload.
