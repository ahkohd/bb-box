# Box stats

Box stats say how you used boxes over time: how many you made, how many failed, how long they ran, how many ran at once and how fast they were ready. They count released boxes too.

Run `bb box stats` from a terminal or a thread, or open Stats on the Boxes page. The panel shows the same numbers.

## In the panel

Open **Boxes** in BB's sidebar, then **Stats**. From the Box panel, choose **Box stats** in a box's menu.

- **Day**, **Month** and **Year** show the last 30 days, the last 12 months or every year since history starts.
- **Backend**, **OS** and **Project** keep only those boxes.
- **Thread boxes**, **Your machines** and **Spares** choose whose boxes the figures, the chart and the table count.
- The figures give boxes made, box hours, the most running at once, the median time to ready and what failed. Estimated cost shows when a backend you use bills.
- The chart shows boxes made or box hours over time, each bar split by OS. Point at a bar, or tab to the chart and use the arrow keys, to read its numbers.
- The table gives the same figures for each OS, or for each kind, backend, project, size, thread or model with **Group by**.
- The line under the chart says where history starts and what is not counted.

## What it shows

There is a table for each holder, in this order:

- **Thread boxes**: the boxes of threads, including a thread's own BB machine
- **Your machines**: the machines you made on the Boxes page, or that a thread started on from BB's picker
- **Spares**: the boxes BB Box made ahead, until a thread claims one

Holders are never added together. A spare a thread claims ends its time as a spare and counts as a thread box made "from a spare".

A box counts as made, with its time to ready, for the holder, thread and project it was made for, or that claimed it from a spare. A box moved to another thread or to your machines is not made again: the new holder gets only its box hours from the move.

Each table has a row for each day, week, month or year, then a total for the dates you asked for and an all-time total. The text leaves out days, weeks, months or years with no boxes, and holders with none in those dates, and a line says so. Each row gives:

| Column | What it means |
| --- | --- |
| Made | Boxes made, failed acquires included. An acquire refused before a box was recorded, such as when no backend had room, is not counted |
| Failed | Acquires, starts and releases that failed |
| Box hours | Hours boxes ran |
| Most at once | The most boxes running at the same moment |
| Median ready (new, spare) | The median time to ready of new boxes, then of boxes claimed from a spare |
| Cost | Not counted yet |

After the tables come the most boxes running at once across all three holders, then where history starts.

## Choosing what to see

By default you see the last 30 days, a row a day. Days follow the time zone of the machine BB runs on, and weeks start on Monday.

```sh
bb box stats --since 2026-11-01 --until 2026-11-30
bb box stats --since all --by month
bb box stats --by week --group os
bb box stats --backend "Docker on build-1" --project "My project"
```

- `--since` and `--until` take a date as YYYY-MM-DD. Stats count only the days from one to the other. A week, month or year they cut short counts only its days inside them, and is named by those days, such as "1 to 10 December 2026". An `--until` before the `--since` is refused.
- `--by` takes day, week, month or year.
- `--group` splits each row by OS, kind, backend, project, size, thread or the asking agent's model. Threads are shown by their titles, and your machines as "Your machines".
- `--backend`, `--os` and `--project` keep only those boxes. Give a backend by its name, as `bb box kinds` shows it, or its ID, and a project by its name or ID. A name box stats do not know is refused, and the error lists the names they know, so you can type it again.
- `--json` gives the numbers for scripts, with every period, empty ones too. With `--group`, each holder also has `groups`: the totals of each group over all the dates. `choices` lists the backends, OSes and projects box stats know, with their IDs and names, which the panel's filters offer. Each period has a `start` and an `end`, the first and last days it covers. The JSON keeps the IDs of backends, projects and threads, with their names beside them: `label` on each group, and `filterLabels` for the filters. The [command-line reference](../reference/cli.md#bb-box-stats) lists every option.

## Where history starts

The first time BB Box swept with box stats, it read the boxes it had then and what its box log still held. The last lines of the output say:

- where history starts: the earliest box it knows of
- from when counts are complete: boxes released before then are not counted

## How long the detail is kept

Box stats keep each box for about 400 days after it ends, up to about 19,000 boxes. After that, whole calendar months are kept as month totals: boxes made, failures, hours, times to ready and the most running at once for each holder.

Before the date the output gives, you can see months and years only. Days and weeks, groups by thread or model, and the most at once with a filter or a group are not kept there, and the output says so. A month kept as a total counts only when the dates you ask for take in all of it.

A box that runs for longer than that, such as one of your machines, is still counted once: its hours are cut at the start of each month that is kept as totals.
