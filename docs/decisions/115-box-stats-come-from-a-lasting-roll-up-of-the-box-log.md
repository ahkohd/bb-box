# 115. Box stats come from a lasting roll-up of the box log

Status: Accepted  
Date: 2026-12-10  
Extends: [069](069-boxes-page.md), [111](111-a-box-can-change-hands-between-threads-and-your-machines.md)  
Extended by [118](118-charges-not-shared-to-any-box-are-shown-by-backend-apart-from-the-holders.md): grouped by backend, charges not shared to any box are shown for each period and backend in a table of their own, which replaces their last line  
Extended by [127](127-box-stats-count-a-transfer-for-its-giver-and-fill-an-os-only-from-what-is-declared.md): transfers are counted in the roll-up for the holder that gave the box, and a life's OS and kind are filled only from what is recorded or declared  
Partly superseded by: [129](129-box-stats-show-no-cost-because-they-could-not-be-accurate.md), on cost: the Cost section, prices on spans, lives and events, cost in the month totals, `cost`, `unpricedHours` and `notShared` in the JSON, and Estimated cost in the Stats view; on stretches while a box is stopped, which every box now has, not only one billed while it exists; and on the lines under the stats, which no longer say where history starts

## Context

People want to know how they use boxes over time: how many they made, of
which OS and kind, on which backend and for which project, how long they ran,
how many ran at once, how fast they were ready, how often they failed, and
what the billed backends cost. They want it per day, week, month and year,
with your machines apart from thread boxes, in the panel and as
`bb box stats` for scripts and agents.

What bb-box keeps today does not answer this.

- Box records last only as long as the box. Released boxes drop out, and
  dead records will soon be dropped about an hour after they fail or go.
- The box log (069) keeps a box's events for 7 days, and a released box's
  for 24 hours. It is capped at 8 MB and 20,000 events. It is built to say
  what happened to a box now, not over a year.
- The box log writes no event when an acquire fails, when a guest is
  deleted outside bb-box, when a spare becomes one of your machines, or when
  the sweep restores a lost record. Some releases drop a record with no event.
- No event says what a box was: its kind, OS, size, project or whether it
  came from a spare.

The owner decided that stats build on the box log rather than a second
store, and that they must outlive released boxes.

## Decision

### The box log keeps box lives beside its events

The box log's store folds each event it records into two lasting tables in
the same file, `box-log.db`. Nothing outside the store writes them. The
24-hour and 7-day prunes do not touch them.

| Table | One row per | Holds |
| --- | --- | --- |
| Box lives | box | when it was made, first ready and ended, and how it ended; its backend, kind, OS, size with any GPU, and where it came from (cold, spare, warm where the backend says so, or fork); the asking thread's provider and model; failed starts and releases; whether it is partial or backfilled |
| Spans | stretch a box ran, or existed where its backend bills for that, under one holder, project and price | start and end, the end empty while it runs |

The fold runs in a savepoint inside the event's write. If the fold fails,
the event is still written and only stats lose it. A doctor check, "Box
stats", says how many events stats missed and since when.

### Holders

A box's holder comes from its record's thread: your machines, the spares, or
a thread. A thread's own BB machine is a thread box like any other. Holders
are shown apart and never added. A spare claimed by a thread ends the spare's
time as a spare and starts a thread box that counts as made "from a spare".

A box's "made" and its time to ready count under the holder, thread and
project it had when it was made or claimed. Each life keeps them. A transfer
moves the box's hours from then on, but is not a "made" for the new holder,
and the month fold counts the same way. The owner decided this on
11 December 2026, after QA saw a transfer change counts already reported.

### The fold follows power, not event kinds

Every event that changes a box's power carries its power after the event:
running, stopped or none. The fold opens a span when power becomes running
and closes it when power leaves running. An event that does not change power
does nothing to spans, so a repeated or late event is harmless.

- A span's end is never before its start: an end time earlier than the
  span's start, such as a backend's stop time, is taken as the start.
- "resized" and "transferred" split a span only if one is open. A box
  resized or transferred while stopped gathers no hours.
- "restored" and "restore-failed" carry the box's power after the restore,
  so a restore that leaves the box stopped closes its span.
- A spare claim keeps its "made" and "ready", as the box's history shows
  them, and its "made" carries `facts` from a spare. The fold takes a "made"
  for a box with a live life as a change of holder, not a new life. The
  "ready" changes no power, so it opens no second span. The time the thread
  waited for the spare, which bb-box already times, is its time to ready.
- A spare that becomes one of your machines writes "transferred" by
  bb-box, with the new holder.
- A lost record restored by the sweep writes "started" or "stopped" by
  bb-box, with the power it found.
- An event for a box with no life starts a life marked partial, with "Not
  known" for what it does not say.
- "acquire-failed", "released" and "forgotten" end the life once. A later
  event for an ended life is ignored.
- "gone" sets the power to none and marks the life gone, but does not end
  it. A backend can report the guest again, and the record goes back to ready
  or stopped with no event. Any later event means the life goes on, and a
  later disappearance writes "gone" again. A gone life ends when its record
  is dropped.
- A claimed spare whose start fails writes "start-failed", not
  "acquire-failed": the thread still holds the box and can start it later.
  Stats count a failed claim as a "made" from a spare followed by
  "start-failed".

The dead-records work (#1530, #1519 and #1548) adds "acquire-failed" and "gone",
agreed with its orchestrator. It writes "acquire-failed" when a normal or forked
acquire fails, "gone" once for each disappearance, "released" by bb-box when it drops a dead
record, and "stopped" or "started" by bb-box at the time upkeep saw a settled
record.

### Events carry what the box was

"made" gets an optional `facts` field: backend id, kind, OS, size with any
GPU, project, holder, where it came from and its price. The asking thread's
provider and model come from BB when the asker is an agent, and are left
empty if BB cannot say. "transferred" carries the new holder, thread and
project. "resized" carries the new size and price.

### Reconciling with box records

The sweep reconciles lives with box records each time it runs.

- A life whose box has no record, and no end, ends at the last time the box
  was seen, marked "end not known". This covers a lost "released" and the
  releases that drop a record with no event.
- A box record with no life gets one, marked backfilled. A record that is
  already failed ends its life as a failed acquire. A record that is already
  gone gets a life marked gone, which ends when the record is dropped. Records
  that failed or went before "acquire-failed" and "gone" existed never write
  them, so this is the only place they end.
- A life whose open span disagrees with its record's power is corrected.

The first reconcile is the backfill. It reads box records, live and dead,
the snapshot records of released boxes (their id, thread, name and when they
went) and the box log's remaining events. Backfilled spans start at ready
and end at the record's stop, or run on. Stats flag backfilled hours. When it
has finished, it saves a mark the dead-records work reads before it drops
any record. It merges with lives the fold made meanwhile, so it can run after
Boxes has started taking work. It matches lives by box id, never by event
sequence numbers, which start again at 1 if the box log was empty when a
migration ran.

### Where history starts

Stats say where history starts: the earliest backfilled box. They say counts
are complete only from the backfill, and that boxes released before it are
not counted. Acquires refused before a box was recorded, such as when no
backend had room, were never boxes and are not counted.

### Keeping it small

- Lives and spans are kept 400 days after a life ends, up to a cap set
  from the bytes a life takes, with its spans and indexes, at about 12 MB
  and never more than 50,000 lives. The first build measured 656 bytes a
  life with 2 spans, which gives 19,176 lives.
- Past 400 days, or past the cap, the sweep folds whole calendar months into
  month totals: by holder, OS, kind, backend, size and project, with boxes
  made, failures, hours, a 12-bin histogram of ready times, cost, the time
  zone the month was folded in, and the most boxes running at once by holder
  and across all holders. A span that crosses the month is cut at its
  boundary, and the life remembers how far it has been folded, so a kept
  machine running for 2 years is counted once.
- `livesFrom` in the output says where lives start. Past it, stats answer by
  month and year only, and peaks with filters are not kept.
- Events and stats have separate budgets. Event pruning counts event rows
  only, and the "file full" retry folds months before it prunes events. The
  file's cap rises from 8 MB to 24 MB.
- Where BB refuses to attach the file and the log lives in BB's database,
  lives are capped at 2,000.

### Cost

Cost is an estimate, before VAT, in the backend's own currency. Totals in
different currencies are never added. A backend says what it bills through
an optional meter on its interface:

- a price for a box of a kind and size: an amount an hour, a currency,
  whether it bills while running or while the box exists, and how it rounds
- charges it can read for a day that no box carries, which stats show as
  not shared to any box

The price is recorded on the span, so a later price change does not rewrite
history. Billing while a box exists runs from "made" to the life's end,
whatever its power.

| Backend | Bills | How stats estimate it |
| --- | --- | --- |
| boat.dev | each sandbox by the second while it runs, by size | list price on each span, before the plan's included hours and paid starts, which stats do not see. A sandbox can run on for its auto-stop time after bb-box stops it, which stats do not count. Template builds are charges not shared. Free-trial use is shown as not billed |
| Namespace | each machine by the minute while it exists | price on each span from a setting, the price a machine hour for each shape, empty until the owner sets it. Hours with no price are counted as unpriced |
| Hetzner | each host by the started hour, at most its monthly price | the sweep copies each day's host hours from the backend's billed records before they are deleted, at that day's price, keeping to each host's monthly cap. A day's charges are shared among that day's Hetzner boxes by their hours. A host with no boxes that day, such as an image build, is not shared |
| Others | nothing bb-box can see | no cost |

Snapshot storage is not in stats. The snapshot ledger shows it.

### `bb box stats`

```
bb box stats [--since <date>|all] [--until <date>] [--by day|week|month|year]
             [--group os|kind|backend|project|size|thread|model]
             [--backend <name>] [--os <os>] [--project <name>] [--json]
```

- By default, the last 30 days by day. Days follow the BB machine's time
  zone, and weeks start on Monday.
- Thread boxes, your machines and spares are shown apart, in that order,
  then the most running at once across all three.
- `--by day` and `--by week`, `--group thread` and `--group model`, and
  peaks with filters work only within lives, and say so past them.
- Stats count only from `--since` to `--until`. A first or last period they
  cut short counts only its days inside them, and is named by the days it
  covers, in the text and in the JSON, where each period has an `end` beside
  its `start`. A month kept only as a month total counts only when the dates
  take in all of it. An `--until` before the `--since` is refused.
- A backend, OS or project filter that stats do not know is refused, with the
  names they know. Filters take the names people see, as well as IDs.

The text output is a table for each holder: the period, boxes made, failed,
box hours, most at once, median time to ready and cost, then a total row and
an all-time total, then where history starts. It names backends, projects and
threads as BB shows them, and leaves out periods with no boxes and holders with
none in the dates, saying so in one line. The JSON keeps every period, and the
IDs beside the names.

The JSON:

```json
{
  "from": "2026-11-09",
  "to": "2026-12-10",
  "by": "week",
  "group": "os",
  "timeZone": "Europe/London",
  "history": { "startsAt": "2026-09-02T08:14:00Z", "completeFrom": "2026-11-20T10:00:00Z", "livesFrom": "2026-09-02" },
  "holders": [
    {
      "holder": "threads",
      "totals": {},
      "allTime": {},
      "periods": [
        { "start": "2026-11-09", "end": "2026-11-15", "totals": {}, "groups": [{ "key": "linux", "label": "Linux", "totals": {} }] }
      ]
    }
  ],
  "peakAcrossHolders": [{ "start": "2026-11-09", "end": "2026-11-15", "peak": 14 }],
  "notShared": [{ "backend": "hetzner", "label": "Hetzner Cloud", "currency": "EUR", "amount": 0.84 }]
}
```

Each `totals` is:

```json
{
  "made": 41,
  "from": { "cold": 25, "spare": 12, "warm": 2, "fork": 2 },
  "failed": { "acquires": 3, "starts": 0, "releases": 1 },
  "boxHours": 112.5,
  "backfilledHours": 0,
  "unpricedHours": 4.5,
  "peak": 9,
  "ready": {
    "cold": { "count": 25, "medianSeconds": 48, "p90Seconds": 140 },
    "spare": { "count": 12, "medianSeconds": 3, "p90Seconds": 9 }
  },
  "cost": [{ "currency": "USD", "amount": 1.2, "estimated": true }]
}
```

"made" counts failed acquires too, and "failed.acquires" says how many.
`peak` is null where it is not kept. `unpricedHours` counts only backends
that bill. Ready times past lives come from the histogram and are rounded to
its bins.

### The Stats view

The Boxes page gets a Stats view beside its list, at `stats`, and the Box
panel's menu gets "Box stats", which opens it. Stats are about every box, so
they live on the page that shows every box. The owner chose this on
10 December 2026.

- A Day, Month and Year switch: the last 30 days, the last 12 months or every
  year since history starts.
- Filters for backend, OS and project, as BB's select.
- Thread boxes, Your machines and Spares as a switch above the totals.
- The totals as figures: boxes made, box hours, most at once, median time to
  ready, failed and estimated cost. They wrap two to a row at 360 px.
- One bar chart over time, of boxes made or box hours, stacked by OS, in the
  chart colours the Activity view uses. Hovering or focusing a bar reads out
  its numbers.
- A table by group below it, with the same figures.
- A line under the chart says where history starts, and what cost leaves
  out.

The view reads stats through one RPC that returns the CLI's JSON.

## Consequences

- Stats survive releases, dead-record drops and restarts, in about 12 MB of
  lives and a few hundred KB of months a year.
- The box log is still one store, with one write path. A fold that fails
  loses stats for that event only, and the doctor says so.
- The sweep's reconcile bounds the harm of any lost event to the time
  between sweeps.
- Detail by day, week, thread and model, and peaks with filters, are kept
  for 400 days or the cap of lives, whichever ends first.
- History before the backfill is partial, and stats say so.
- Cost is an estimate that says what it leaves out: boat.dev plan
  allowances, sandbox overruns and snapshot storage. Namespace cost needs its
  price setting. Hetzner cost per OS or project is a share of host hours.
- The dead-records work adds "acquire-failed" and "gone" in its own
  migration, and holds dropping records until the backfill's mark is saved.
- Build order: first the tables, the fold, power on events, `facts`, the new
  events on adoption and restored records, and the reconcile
  with its backfill, right after the dead-records work's first change lands.
  Then `bb box stats`, the meters, the month fold and the Stats view.
