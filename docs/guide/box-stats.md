# Box stats

Box stats say how you used boxes over time: how many you made, how many failed, how long they ran, how many ran at once and how fast they were ready. They count released boxes too.

Run `bb box stats` from a terminal or a thread. The panel's Stats view will read the same numbers.

## What it shows

There is a table for each holder, in this order:

- **Thread boxes**: the boxes of threads, including a thread's own BB machine
- **Your machines**: the machines you made on the Boxes page, or that a thread started on from BB's picker
- **Spares**: the boxes BB Box made ahead, until a thread claims one

Holders are never added together. A spare a thread claims ends its time as a spare and counts as a thread box made "from a spare".

Each table has a row for each day, week, month or year, then a total for the period you asked for and an all-time total. Each row gives:

| Column | What it means |
| --- | --- |
| Made | Boxes made, failed acquires included |
| Failed | Acquires, starts and releases that failed |
| Box hours | Hours boxes ran |
| Most at once | The most boxes running at the same moment |
| Median ready (cold, spare) | The median time to ready of boxes made new, then of boxes claimed from a spare |
| Cost | Not counted yet |

After the tables come the most boxes running at once across all three holders, then where history starts.

## Choosing what to see

By default you see the last 30 days, a row a day. Days follow the time zone of the machine BB runs on, and weeks start on Monday.

```sh
bb box stats --since 2026-11-01 --until 2026-11-30
bb box stats --since all --by month
bb box stats --by week --group os
bb box stats --backend docker --project "My project"
```

- `--by` takes day, week, month or year.
- `--group` splits each row by OS, kind, backend, project, size, thread or the asking agent's model.
- `--backend`, `--os` and `--project` keep only those boxes. A backend or project can be given by its name or its ID.
- `--json` gives the numbers for scripts. The [command-line reference](../reference/cli.md#bb-box-stats) lists every option.

## Where history starts

The first time BB Box swept with box stats, it read the boxes it had then and what its box log still held. The last lines of the output say:

- where history starts: the earliest box it knows of
- from when counts are complete: boxes released before then are not counted

## How long the detail is kept

Box stats keep each box for about 400 days after it ends, up to about 19,000 boxes. After that, whole calendar months are kept as month totals: boxes made, failures, hours, times to ready and the most running at once for each holder.

Before the date the output gives, you can see months and years only. Days and weeks, groups by thread or model, and the most at once with a filter or a group are not kept there, and the output says so.

A box that runs for longer than that, such as one of your machines, is still counted once: its hours are cut at the start of each month that is kept as totals.
