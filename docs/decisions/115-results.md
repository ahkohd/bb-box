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
a life: 12 MB, 12,582,912 bytes, over 656 bytes is 19,181 lives, the cap
the code sets and the Box stats check gives. The table's 19,176 comes from
the measured bytes before they were rounded to 656. Both are under the
50,000 the decision allows. Where the box log lives in BB's database, the
cap stays 2,000.

### Budgets

- Event pruning counts event rows only: at most 20,000 events, 1,000 in
  BB's database. The check of the file's size every 64 writes, which pruned
  events as the file filled, is gone, as stats now share the file.
- A full file keeps 30% of the events, then writes again. The month fold
  comes before that in a later change.
- `box-log.db`'s cap is 24 MB.
- Lives are kept 400 days after they end, and the oldest ended lives go past the
  cap, with their stretches, until the month fold keeps them as months. The
  second build below replaces this with the month fold.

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

## The month fold and bb box stats

Built on 10 December 2026, on top of the lasting box log.

### What it adds

- **Fixes from review of the first build.**
  - The reconcile tells boxes made while it lists the records by when the
    fold wrote their life, a new `folded_at`, not by the event's time. An
    acquire in flight has a "made" from before the listing that is folded
    after it, and it is no longer ended.
  - The reconcile reopens a life it ended "not known" once its box has a
    record again, as when the sweep restores a lost record in a later pass.
    The stretch it cut runs on where the box runs.
  - The reconcile ends a live life whose record has failed, as a failed
    acquire, as the backfill's merge does.
  - A spare claim no longer waits up to 2 s for BB to say the asker's
    provider and model. It claims first, then writes its "made" and "ready"
    in the box's own queue once BB answers, so they come before any later
    event of the box.
  - Events shown to a thread or a person, in `bb box history`, `box_status`
    and the panel, carry no facts, so a new holder cannot read an old
    holder's project, provider or model. Box stats still read them.
  - A lost record restored from a stopped guest says "Found stopped by BB
    Box", in its history and on its page, and one from a running guest
    "Found running". Its event carries what BB Box observed.
  - When SQLite rolls back the whole write as the file is full during the
    fold, the box log writes the event again without the fold, and only
    stats miss it.
  - A snapshot event for a box with no life starts none.
  - Folding stats into months has its own error handling in the prune, so
    the prune still says how many events it removed.
  - The Box stats check says times as "1 January 1970 at 00:00 UTC" and
    numbers with thousands separators.
- **The month fold.** Each prune folds whole calendar months before a
  boundary into `box_months`, one row a month for each holder, OS, kind,
  backend, size and project, with boxes made, where they came from, failed
  acquires, starts and releases, box hours, backfilled hours, a 12-bin
  histogram of ready times for each origin, and the time zone it was folded
  in. `box_month_peaks` keeps the most running at once for each month, by
  holder and across all holders. The boundary is the start of the month 400
  days ago, moved on a month at a time while more lives than the cap would
  stay. A stretch that crosses it is cut there, and each life keeps the
  boundary in `folded_to`, so a box that runs for 2 years is counted once.
  Lives that ended before it go. The boundary is saved as the mark
  `lives-from`, which is `livesFrom` in the output.
- **A full file** folds months, then prunes events.
- **`bb box stats`**, with `--since`, `--until`, `--by`, `--group`,
  `--backend`, `--os`, `--project` and `--json`, as the decision says, and
  the RPC `stats`, which returns the same JSON for the Stats view.
  - Days and weeks start where lives do. Groups by thread or model, past
    lives, are one group, "Not known". Most at once with a filter or group,
    past lives, is null in the JSON and "not kept" in the text.
  - The text gives a table for each holder, a total and an all-time total,
    the most running at once across holders, and where history starts.
  - Median time to ready in the text is for cold boxes, then for boxes from
    a spare. The JSON gives it for each origin, with the 90th percentile.

### Not in this build

- Cost. Each `cost` is an empty list, `notShared` is empty, and the JSON has
  no `unpricedHours`. The text's Cost column says "-", and its last line
  says cost is not counted yet. Month rows have no cost column: the meters'
  change adds one.
- The Stats view. The RPC it will read is built and tested.

### Time and space

`scripts/measure-box-stats.ts` folds 19,181 lives, one an hour from
1 January 2025, each with 2 stretches, across 5 OSes, 4 backends, 3 sizes,
12 projects and 997 threads, in the time zone Europe/London. It then times
the reads and the fold. Node 24.21.0, SQLite 3.53.2, on a box with 8 cores
of an AMD Ryzen Threadripper PRO 9975WX. Two runs:

| What | Before the fold | After the fold |
| --- | --- | --- |
| Reading every life, stretch and month | 139 to 150 ms | 39 to 45 ms |
| The last 30 days by day, the read included | 155 to 165 ms | 99 to 102 ms |
| All history by month, the read included | 154 to 164 ms | 83 to 85 ms |
| All history by month and OS, the read included | 151 to 192 ms | 103 to 107 ms |

- Reading the lives is most of the time: the report itself takes about
  15 ms before the fold.
- The fold took 467 to 561 ms. It folded 13 months, 9,504 lives and their
  stretches, into 468 month rows, and left 9,677 lives.
- The month rows and their peaks take about 6 KB a month here, with 36
  rows a month.

### Tests

`test/box-stats.test.ts`, `test/box-stats-report.test.ts` and a test in
`test/plugin.test.ts` run against the fakes. A script on the test box
made each of these 32 reverts on its own, and a test failed each time:

- the reconcile's guard by when the fold wrote, its reopening of a life and
  of its stretch, and its end of a failed record's life
- the claim not waiting for the asker
- facts left out of shown events, from the store and from the CLI and RPC
- "Found stopped" in the history and on the page
- the event kept when the fold loses the write
- a snapshot event starting no life
- the prune's own error handling for the fold
- the check's words for time and numbers
- the fold's cut at the boundary, `folded_to`, the time zone on rows and
  its month boundaries, the cap moving the boundary, and peaks
- a full file folding months first
- peaks not kept with a filter, groups past lives, and days starting where
  lives do
- weeks from Monday, a claim's wait as its time to ready, a spare counted
  as made for the spares, the default of 30 days, and project names
- ready times kept to the millisecond, shown in milliseconds under a
  second, and a group named as people see it, such as "OS"

### On a real BB

A fresh BB 0.52.0 ran on a Linux box with Docker, with bb-box from the
branch. It made 2 threads in one project, with 1 spare kept, and:

- 2 boxes for the threads, each claimed from a spare in 36 to 37 ms
- 1 box made new for a thread, ready in 447 ms
- 1 machine, ready in 485 ms
- 3 spares made new, ready in about 0.5 s
- 1 acquire refused for want of memory, which made no box record, so it
  wrote no event and is not counted as failed

`bb box stats` counted 3 thread boxes, 1 from new and 2 from a spare, 1
machine and 3 spares, with at most 3 running at once across holders. The
first run showed a spare's 36 ms as "0 s" and the group as "os", which this
build then fixed.


## Failures on the day they happen

Fixed on 11 December 2026, from review of the month fold.

### What was wrong

Failed starts and releases were counters on a box's life. Stats counted
them when the box was made or claimed, and the month fold the same way. A
machine made on 1 November whose start failed on 11 December showed no
failure in the last 30 days, and one on 1 November. Once the fold had taken
a life's "made", a later failure showed nowhere until the next fold, which
put it in the month before its boundary.

### What changed

- **A row a failure.** A migration at the end of the box log's list adds
  the table `box_failures`: one row for each "start-failed" and
  "release-failed", with its life, time, kind, thread and project, in the
  style of `box_spans`. The fold writes a row for each such event, with the
  box's holder and project at that time. The backfill writes a row for each
  failure in the events it reads, at the event's time.
- **Counts from before the migration.** The migration gives each failed
  start and release a life had already counted a row at the time the life
  was made or claimed, where stats counted it before, or when it was first
  seen if neither is known. It then sets the old counters to 0, and nothing
  reads them.
- **Stats and the month fold count by the failure's time.** A failed
  acquire counts when the life ended, not when it was made. A failure on a
  life with no made or claim time counts too. The month fold counts each
  failure in its own month, then deletes the rows before its boundary, so
  stats count it once.

### Tests

`test/box-stats-report.test.ts` and `test/box-stats.test.ts` run against
the fakes. A script on the test box made each of these 9 reverts on its own,
and a test failed each time:

- the report counting a failure at the made time, or dropping one on a life
  with no made time
- the month fold putting a failure in the month before its boundary, or not
  counting it
- a failed acquire counted at the made time
- the fold keeping failure rows from before its boundary
- the migration moving no counts
- the backfill, or the fold of an event, writing a failure at the made time

## Cost

Built on 11 December 2026, on top of the month fold.

### What it adds

- **A meter on the backend interface.** A backend may have `meter`, with
  `price(kind, size)`, the price of a box of that kind and size from what
  the backend already holds, `chargesForTheDay(from, to)`, what it billed in
  that time that no box's price carries, and `howEstimated`, a sentence on
  how its cost is estimated and what it leaves out. The core names no
  provider: it records what the meter says.
- **A price is one of three things:** priced, with an amount an hour, a
  currency, whether it bills while the box runs or while it exists, and
  whether it rounds up to the second, minute or hour; unpriced, where the
  backend bills but has no price; or not billed, with why, such as a free
  trial. Each says whether it bills while running or while existing.
- **The price on the stretches.** "made", for a new, forked or claimed box,
  and "resized" carry the price from the meter. The fold keeps it on each
  stretch, and a resize to a new price splits the stretch, so a later price
  change rewrites nothing. A box made before its backend had a meter, or
  made unpriced before its backend had a price for it, is priced by the
  sweep's reconcile from the time it first sees the price; its earlier
  stretches, and any with no price on a backend whose meter prices boxes,
  are marked unpriced. A price that goes away again leaves a priced stretch
  as it is.
- **Billing while a box exists.** A stretch now says whether the box ran.
  Where a box's price bills while it exists, the fold keeps a stretch open
  while the box is stopped too, marked as not running, so cost runs from
  "made" to the life's end. Box hours, most at once and the shares of day
  charges count running stretches only.
- **Charges for a day.** The sweep copies each day's charges from each
  backend that reads them into the table `box_charges`, one row a backend,
  day, currency and whether it is shared. The first copy starts at the
  start of last month; each later one reads again from today, replacing the
  rows of the days it reads. A shared charge is shared among the day's boxes
  of its backend by their running hours, across holders. A charge that is
  not shared, or a shared one on a day with no boxes of the backend, is not
  shared to any box.
- **The month fold keeps cost.** `box_months` has `cost`, an amount for
  each currency, `unpriced_ms` and `not_billed_ms`. The fold shares the
  folded days' charges into them, puts what is not shared into
  `box_month_charges`, by month, backend and currency, and deletes the
  folded charges.
- **`bb box stats`.** Each totals has `cost`, one entry a currency,
  `unpricedHours` and `notBilledHours`. The report has `notShared`, by
  backend and currency, and `costEstimates`, each backend's sentence, for
  the backends in the stats. The text's Estimated cost column gives a figure
  a currency, such as "EUR 1.80, $0.05", and its last lines say that cost is
  before VAT and never adds currencies, what each backend leaves out, the
  hours with no price or not billed, and the charges not shared. With an OS
  or project filter, `notShared` is empty, as those charges are no box's.

### The backends

| Backend | Meter |
| --- | --- |
| boat.dev | `price`: the list price of the smallest size that holds the box, from the prices bb-box quotes, in US dollars, while it runs, by the second. On the free trial, as last read from boat's limits, not billed. No `chargesForTheDay`: boat's API gives no usage by sandbox, and bb-box keeps only the last good build of each template, so template builds are not counted, and the estimate says so |
| Namespace | `price`: from the new setting `machine-prices`, the price a machine hour for each shape, such as `macos 6x14=0.42, linux 4x8=0.08`, in US dollars, while the machine exists, by the minute. Empty by default; a shape with no price is unpriced. iOS boxes on a shared Mac are unpriced |
| Hetzner Cloud | `chargesForTheDay`: each host's started hours in the time, from the billed records of ended hosts and the records of live ones, at the price read then, with its IPv4, keeping to each host's monthly cap. A day's charge is the bill up to its end less the bill up to its start, within each UTC billing month, so a host's days add up to its month. Box hosts' charges are shared; image build hosts' are not. Ended records now say which they were; older ones count as box hosts |

### Tests

`test/box-cost.test.ts`, with tests added to `test/box-stats.test.ts`,
`test/boat.test.ts`, `test/namespace.test.ts` and
`test/hetzner-backend.test.ts`, runs against the fakes. Each priced case has
a worked figure:

- 3 running hours of boat's small size, $0.018 an hour, are $0.054.
- A Namespace Mac at $0.42 an hour that runs 1 hour, then stays stopped 2
  hours and 30 seconds, costs $0.42 and $0.847, 121 minutes, so $1.267,
  with 1 box hour.
- A resize from $0.018 to $0.036 an hour after 1 hour, then 1 hour more,
  is $0.054.
- A day's EUR 2.40 shared among a box of 3 hours and one of 1 hour is
  EUR 1.80 and EUR 0.60.
- The fake Hetzner host of a box, at EUR 0.1122 an hour with its IPv4, costs
  EUR 0.2244 after 90 minutes and EUR 0.3366 once deleted after 121; a
  build host's started hour is not shared.
- A host at EUR 0.10 an hour, capped at EUR 50.00 a month, costs EUR 2.40 a
  day for 20 days, EUR 2.00 on the 21st and nothing after.

A script on the test box made each of these 29 reverts on its own, and a
test failed each time:

- stopped time billed while a box exists, and costed; rounding up to the
  unit; unpriced and not-billed hours counted; box hours from running
  stretches only
- the price on "made" and on "resized"
- the reconcile pricing a life from now, and marking its older hours
  unpriced; and pricing a live box made unpriced from when it sees its
  price, worked as 1 unpriced hour, then 2 hours at $0.42, $0.84
- a charge with no boxes not shared, sharing by hours, no charges not shared
  under a project filter, a copied day replacing itself
- the month fold keeping priced cost, shared cost and charges not shared,
  and deleting the charges it folded
- the first copy starting last month, later copies starting today, and one
  backend's failure not stopping another
- the text's cost per currency, and backends' sentences only for those in
  the stats
- boat's free trial not billed; Namespace billing while a machine exists,
  and refusing a price it cannot read; Hetzner's monthly cap, its started
  hours, and build hosts not shared

### Not in this build

- The Stats view. Its RPC returns the cost with the rest of the JSON.
- boat.dev template builds, plan allowances, paid starts and the auto-stop
  time after bb-box stops a sandbox.
- Hetzner days before the start of last month on the first copy, and a
  day's price later than the day: the sweep copies each day at the price it
  reads then.

## The Stats view

Built on 11 December 2026.

### What it adds

- **A Stats tab on the Boxes page,** at `stats`, and "Box stats" in each
  box's menu in the Box panel, after "Details", which opens it.
- **A Day, Month and Year switch,** Thread boxes, Your machines and Spares,
  filters for backend, OS and project as BB's select, the figures, a bar
  chart of boxes made or box hours stacked by OS, a table by group with
  Group by, and a line on where history starts and what is not counted.
  [The panel's design](../design/panel.md#the-stats-view) says how each looks.
- **Two additions to the JSON** of `bb box stats --json` and the `stats` RPC,
  which the view needs and the decision's JSON did not have:
  - `groups` on each holder, with `--group`: each group's totals over all
    the dates. Medians and the most at once cannot be added up from the
    periods, so the table needs them from the report.
  - `choices`: the backends, OSes and projects box stats know, with their IDs
    and names, the ones a filter takes. The filters offer them.
- **Months by the BB machine's date.** The view asks for the last 12 months
  from the browser's date, then asks again if the answer's `to`, the BB
  machine's date, starts another month.
- **Cost** shows as a figure, a table column and a sentence in the line
  only when a `cost` list has an entry. While the meters are not built, the
  view shows nothing for cost.

### Tests

`test/stats-view.test.tsx`, new tests in `test/box-stats-report.test.ts` and
the Box panel's menu test in `test/app.test.tsx` run against the fakes. A
script on the test box made each of these 26 reverts on its own, and a test
failed each time:

- holder groups over the dates, only the groups inside them, and threads
  named by their titles in them
- `choices` in the answer
- "Box stats" in the Box panel's menu, and the `stats` route
- the last 12 months, asked again by the BB machine's date, and Year asking
  for every year
- the holder switch, filters asking by ID, the OS colours and their order in
  a bar
- the chart read out on focus, the arrow keys, Escape and the box hours
  measure
- the table asking for another group
- the cost figure and the cost sentence only with a cost
- the median ready words, the history line, no history yet, a holder with no
  boxes, and Try again after an error

### On a real BB

A fresh BB 0.52.0 ran on a Linux desktop box with Docker, with bb-box from
the branch. It made 5 threads in 2 projects, then:

- 4 Linux boxes for 3 threads, 3 of them running at once, ready in a median
  of 432 ms, and released 3 of them
- 1 machine, ready in 425 ms
- 1 acquire refused for want of memory, which made no box and is not counted

The Stats tab showed 4 thread boxes made, all new, at most 3 at once, and
1 machine, as `bb box stats` did. The screenshots below are from headless
Chrome at 360 px and 1,280 px wide, in both themes, with the BB machine's
name changed to "build-1" on the page.

![Stats, dark, wide](115-stats-view/stats-dark-wide.png)
![Stats, light, wide, a bar focused](115-stats-view/stats-light-wide-bar.png)
![Stats, dark, 360 px, a bar focused](115-stats-view/stats-dark-360-bar.png)
![Stats, light, 360 px](115-stats-view/stats-light-360.png)

### Not in this build

- Cost, which the meters' change adds. The view already shows what it
  gives.
- A fresh BB has Docker only, so the real run shows one OS. The tests cover
  a bar of two.

## Backend names

Fixed on 11 December 2026, from issue #1571.

### What was wrong

- Most box hours were under "Not known" by backend. The backfill takes a
  life's backend only from its box record, so a box that had already gone
  when box stats first ran had none. On one install, 299 of 398 lives had
  no backend. 160 of them had events that named one backend, and those held
  almost all the hours under "Not known".
- Stats named a backend by its name in settings, such as "Namespace",
  rather than the name its boxes carry, such as "Namespace (example)". Several
  Namespace accounts showed as several rows called "Namespace", with a cost
  line each that read the same.

### What changed

- **A backend from the box's events.** Each sweep's reconcile gives a life
  with no backend the backend its events name, where they name exactly one,
  and exactly one backend in settings could give that name, a built one.
  That name is the one a backend gives its boxes, the name `bb box kinds`
  shows. A backend in settings that is not built could give any name that
  starts with its driver's name. A life whose events name none, two, an
  unknown one or one two backends could give keeps no backend. Kind and OS
  stay unknown. It runs on every reconcile, so it reaches lives already
  backfilled, and changes nothing when run again.
- **Backends named as their boxes name them,** in the tables, the JSON,
  `choices`, the cost lines and the charges not shared. Two backends whose
  names read the same, in any case, are each followed by the part of their
  ID after the colon, as the settings page tells them apart, such as
  "Namespace (a)" for `namespace:a`. Where that does not tell them apart,
  each is followed by its whole ID. `--backend` takes that name and the ID,
  and refuses the shared name, listing the names it takes.

### What it cannot fill

- A backend whose boxes' name changed, such as a Docker host renamed in BB
  or a Proxmox backend moved to another node, leaves its older lives under
  "Not known". Their events carry the old name, which no backend gives now.
- A backend removed from settings cannot be seen, so another backend in
  settings that gives its boxes the same name can take its lives with no
  backend. [Decision 118](118-charges-not-shared-to-any-box-are-shown-by-backend-apart-from-the-holders.md#backends-for-lives-with-none)
  says why that is unlikely.
- A life that gets a backend that bills has its stretches with no price
  counted as unpriced hours, as any other life on that backend.

### Tests

`test/box-stats.test.ts`, `test/box-stats-report.test.ts` and a test in
`test/plugin.test.ts` run against the fakes. A script on the test box made
each of these 8 reverts on its own, and a test failed each time:

- no backend taken from events; a shared name taken; two names taken; a
  life with a backend changed
- the sweep matching backends by their names in settings; stats printing
  names from settings
- names that clash not told apart; names that differ only in case not told
  apart

A later round added 4 more, and a test failed for each:

- the store not counting a backend in settings that is not built
- the sweep passing only built backends
- names that clash followed by their whole IDs, not the part after the
  colon
- the part after the colon used where it reads as another backend's name

## The Stats view in a narrow panel, and the last of #1571

Fixed on 11 December 2026, from issue #1571 and QA on main.

### What was wrong

- **The table clipped in a 360 px panel in a wide window.** The table by
  group and the figures switched layout on the window's width. A 360 px Box
  panel in a window 640 px or wider kept the wide table, and its Failed and
  Cost columns, and half of Median ready, sat outside the card. The figures
  showed three to a row, and the cost figure was cut off.
- **A shared name given to `--backend`** was refused as a name box stats
  did not know.
- **"No cost is counted"** could show under costs. It followed the backends
  that have a bill BB Box can see now, not the costs in the report, so a
  billing backend removed from settings left costs with that line under
  them.
- **The doctor's "Box stats" line** did not say how many hours were under
  "Not known".

### What changed

- **The view's own width decides its layout.** The Stats view is a
  container, and its figures and table switch through container queries at
  42rem, 672 px, the width at which the wide table still fits with its Cost
  column. No class in the view follows the window's width.
- **A shared name is refused as shared.** `--backend Namespace`, where two
  backends share that name, says so and lists the name stats print and the
  ID of each, such as "Namespace (a), ID namespace:a". The help line says
  `--backend` takes the name stats print.
- **"No cost is counted"** shows only when no cost shows in the report:
  none in a shown holder's totals or all-time row, and no charges not
  shared.
- **The doctor's "Box stats" line** adds, when there are any, how many box
  lives and box hours of the last 30 days have no known backend, in the
  same days as `bb box stats` by default. The hours are the running time
  inside those days.
- **The panel's note on charges not shared** says, as the text does, that a
  backend's cost in the table and its line there make up its estimated
  bill.

### Screenshots

The preview harness in `scripts/preview` rendered the Boxes page's Stats
tab grouped by backend, from a fixture with generic names, in both themes:
`stats-by-backend-panel` is a 360 px panel in an 820 px window,
`stats-by-backend-narrow-window` a 360 px panel in a 392 px window,
`stats-by-backend-page` the page at 1,000 px, and `stats-by-backend-edge`
the page at 716 px, where the view is just over 672 px and the wide table
still fits.

Before, with main's Stats view, 360 px in a wide window:

![Before, dark](115-stats-view/narrow/before-by-backend-panel-dark.png)
![Before, light](115-stats-view/narrow/before-by-backend-panel-light.png)

After:

![360 px panel, wide window, dark](115-stats-view/narrow/by-backend-panel-dark.png)
![360 px panel, wide window, light](115-stats-view/narrow/by-backend-panel-light.png)
![360 px panel, narrow window, dark](115-stats-view/narrow/by-backend-narrow-window-dark.png)
![360 px panel, narrow window, light](115-stats-view/narrow/by-backend-narrow-window-light.png)
![Boxes page, 1,000 px, dark](115-stats-view/narrow/by-backend-page-dark.png)
![Boxes page, 1,000 px, light](115-stats-view/narrow/by-backend-page-light.png)
![Boxes page, 716 px, dark](115-stats-view/narrow/by-backend-edge-dark.png)
![Boxes page, 716 px, light](115-stats-view/narrow/by-backend-edge-light.png)

### Tests

`test/stats-view.test.tsx`, `test/box-stats-report.test.ts` and
`test/box-stats.test.ts` run against the fakes. Each of these 6 reverts was
made on its own on the test box, and a test failed each time:

- the Stats view's window breakpoints put back
- the panel's note on charges not shared put back
- the refusal of a shared name taken out
- "No cost is counted" following the cost estimates only
- the doctor's line without the hours with no backend
- those hours not cut at the start of the 30 days
