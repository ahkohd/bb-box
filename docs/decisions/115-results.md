# 115 results

What the first build of [115](115-box-stats-come-from-a-lasting-roll-up-of-the-box-log.md)
measured and checked.

## The lasting box log

Built on 10 December 2026.

### What it adds

- **Box lives and stretches of running time** in `box-log.db`, in the table
  `box_lives` (one row a box) and `box_spans` (one row a stretch), from a
  migration after the box log's others. The same migration gives each event
  `power` and `facts`.
- **The fold,** in the box log store's write, in a savepoint. It follows
  power: a stretch opens when power becomes running and closes when it
  leaves running. A "made" for a box with a life is a change of holder,
  "resized" and "transferred" split a stretch only while one is open, and
  "released", "forgotten" and "acquire-failed" end a life once. "gone"
  stops its stretch and marks it gone, and any later event clears the mark.
- **Power on events.** "started", "stopped", "stopped-unasked", "released"
  and "forgotten" carry it always. "made", "resized", "restored" and
  "restore-failed" carry the box's power after them.
- **A claimed spare** counts as made from a spare, and so does a spare that
  becomes one of your machines. Its life keeps when it was made as a spare
  and when it was claimed.
- **Facts on events.** "made" says the backend, kind, OS, size, holder,
  project, where the box came from and the asking agent's provider and
  model. A claimed spare's "made" adds how long the thread waited.
  "transferred" says the new holder and project, "resized" the new size.
- **New events.** "transferred" by BB Box when a spare becomes one of your
  machines from BB's picker. "started" or "stopped" by BB Box when the sweep
  restores a lost record from its guest.
- **The reconcile,** a step of each sweep. Its first run is the backfill
  from the box records, the snapshot records of released boxes and the box
  log's events from before each life's first folded event, matched by box
  ID and time, never by sequence number. A record that already failed ends
  its life as a failed acquire, and one already gone is marked gone. It then
  saves the mark `backfilled` in the table
  `box_stats_marks`, which `BoxLog.statsBackfilledAt()` reads. Each run
  leaves alone a life with an event since it began to list the records, so
  a box made or started meanwhile is not ended or stopped.
- **The Box stats check** in the doctor, and a read of lives and stretches
  for a time range.

### Bytes a life takes

`scripts/measure-box-lives.ts` folds 20,000 lives into an empty
`box-log.db`, each made, ready, stopped and started a number of times and
released, then deletes the events and vacuums the file. Every life has the
facts a real one has, with a 36-character project ID and a price on each
stretch. SQLite 3.53.2, through better-sqlite3 12.11.1 on Node 24.21.0.

| Stretches a life | Bytes a life, with its stretches and indexes | Lives in 12 MB |
| --- | --- | --- |
| 1 | 492 | 25,557 |
| 2 | 656 | 19,176 |
| 4 | 985 | 12,770 |

A life takes about 330 bytes and each stretch about 165 more. The stretch's
project, thread and price are most of that. The cap is set for 2 stretches
a life: 12 MB over 656 bytes, about 19,000 lives, under the 50,000 the
decision allows. Where the box log lives in BB's database, it stays 2,000.

### Budgets

- Event pruning counts event rows only: at most 20,000 events, 1,000 in
  BB's database. The check of the file's size every 64 writes, which pruned
  events as the file filled, is gone, as stats now share the file.
- A full file keeps 30% of the events, then writes again. The month fold
  comes before that in a later change.
- `box-log.db`'s cap is 24 MB.
- Lives are kept 400 days after they end, and the oldest ended lives go past the
  cap, with their stretches, until the month fold keeps them as months.

### Tests

`test/box-stats.test.ts` runs against the fake backend and the snapshot
fakes. Each change below was reverted on its own, and a test failed each
time:

- power on "resized", "restored" and "restore-failed"
- a claim's change of holder, its wait and its origin
- the reconcile's end of a lost life, its guard for boxes made while it
  lists the records, and its power check
- the savepoint around the fold
- the backfill's skip of lives it backfilled, its merge, its end of failed
  records, its mark on gone ones, and its read of only the events before
  each life's fold began
- event pruning by rows, and the cap on lives
- "acquire-failed" ending a life, "gone" not ending one, and a later event
  clearing "gone"
- a split only while a stretch is open
- the events on adoption and on a restored record
- the asker's provider and model

### Not in this build

- "acquire-failed" and "gone" are not event kinds yet: the dead-records
  work adds them. The fold handles them already, and the test adds them with
  a migration of its own.
- No backend says yet that a box came from its warm pool, so no life is
  "warm".
- A spare that waited stopped is started after its claim, and no "ready"
  follows the start. Its wait is the time to the claim, without the start.
- `bb box stats`, the meters, the month fold and the Stats view.
