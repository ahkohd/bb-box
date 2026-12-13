# Box stats

Box stats say how you used boxes over time: how many you made, how many failed, how many were transferred, how long they ran, how many ran at once, and how fast they were ready. They count released boxes too. They give no cost: see [Cost](#cost).

Run `bb box stats` from a terminal or a thread, or open Stats on the Boxes page. The panel shows the same numbers.

## In the panel

Open **Boxes** in BB's sidebar, then **Stats**. From the Box panel, choose **Box stats** in a box's menu.

- **Day**, **Month** and **Year** show the last 30 days, the last 12 months or every year since history starts.
- **Backend**, **OS** and **Project** keep only those boxes.
- **Thread boxes**, **Your machines** and **Spares** choose whose boxes the figures, the chart and the table count.
- The figures give boxes made, box hours, the most running at once, the median time to ready, what failed and the boxes transferred.
- The chart shows boxes made or box hours over time, each bar split by OS. Point at a bar, or tab to the chart and use the arrow keys, to read its numbers.
- The table gives the same figures for each OS, or for each kind, backend, project, size, thread or model with **Group by**.
- A line under the chart says from when counts are complete, and before when stats are kept by month only. The first part shows when the dates shown start on or before the day counts became complete. The second shows when the dates you ask for start before the date stats are kept by month only, as days and weeks before it are left out, and months and years before it count only whole months. With dates after both, there is no line.
- Where the table has a "Not known" row by OS, kind, backend or size, a line under it says what it holds: boxes from before counts became complete whose OS, kind, backend or size was not recorded. By size, it also holds boxes whose record was rebuilt after it was lost, as those records keep no size.

## What it shows

There is a table for each holder, in this order:

- **Thread boxes**: the boxes of threads, including a thread's own BB machine
- **Your machines**: the machines you made on the Boxes page, or that a thread started on from BB's picker
- **Spares**: the boxes BB Box made ahead, until a thread claims one

Holders are never added together. A spare a thread claims ends its time as a spare and counts as a thread box made "from a spare".

A box counts as made, with its time to ready, for the holder, thread and project it was made for, or that claimed it from a spare. A box moved to another thread or to your machines is not made again: the new holder gets only its box hours from the move.

A transfer counts once, for the holder, thread and project that gave the box, on the day it happened. So Thread boxes count transfers from a thread to another thread and from a thread to your machines, and Your machines count transfers from your machines to a thread. Grouped by thread, a thread that handed boxes on shows them. The backend and OS filters and groups go by the box. A thread claiming a spare is not a transfer: it counts as made from a spare.

iOS and Android boxes count as iOS and Android by OS, not as the macOS or Linux machine they run on.

Each table has a row for each day, week, month or year, then a total for the dates you asked for and an all-time total. The text leaves out days, weeks, months or years with no boxes, and holders with none in those dates, and a line says so. Each row gives:

| Column | What it means |
| --- | --- |
| Made | Boxes made, failed acquires included. An acquire refused before a box was recorded, such as when no backend had room, is not counted |
| Failed | Acquires, starts and releases that failed |
| Transferred | Boxes this holder handed to a thread or to your machines. A line under the table splits them by where they went. Spares have no Transferred column, as a spare is never handed on |
| Box hours | Hours boxes ran |
| Most at once | The most boxes running at the same moment |
| Median ready (new, spare) | The median time to ready of new boxes, then of boxes claimed from a spare |

After the tables come the most boxes running at once across all three holders, then the lines on history that [Where history starts](#where-history-starts) describes, when the dates reach back to them.

## Cost

Box stats show no cost. A backend's bill holds what box stats cannot see, such as what a plan includes, hosts that ran with no box and template builds, so a cost worked out from box hours would not match it. Each provider's own bill says what boxes cost.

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
- `--backend`, `--os` and `--project` keep only those boxes. `--os` takes Linux, macOS, Windows, iOS or Android (or `linux`, `macos`, `windows`, `ios` or `android`). Give a backend by the name box stats print for it, or its ID, and a project by its name or ID. A name box stats do not know is refused, and the error lists the names they know, so you can type it again. A name two backends share, such as "Namespace", is refused too, and the error lists the name stats print and the ID of each.
- Box stats name a backend as its boxes and `bb box kinds` do, such as "Proxmox LXC on build-1". Where two backends have the same name, such as two Namespace accounts, each is followed by the part of its ID after the colon, such as "Namespace (a)" for `namespace:a`. Where that part does not tell them apart, each is followed by its whole ID. This holds in the tables, the JSON and the panel's filters. `--backend` takes that name and the ID.
- A backend you remove from your settings keeps the name its boxes carried, such as "Docker on build-1". One removed before box stats kept these names, whose boxes' events are gone, shows the name of its type, such as "Namespace", told apart in the same way.
- `--json` gives the numbers for scripts, with every period, empty ones too. With `--group`, each holder also has `groups`: the totals of each group over all the dates. `choices` lists the backends, OSes and projects box stats know, with their IDs and names, which the panel's filters offer. Each period has a `start` and an `end`, the first and last days it covers. `from` is the first day shown, and `askedFrom` the first day asked for: days and weeks asked for before the date stats are kept by month only start on that date. Each `totals` has `transfers`, with the count of each kind: `threadToThread`, `threadToMachines` and `machinesToThread`. `history` has `startsAt`, the earliest box box stats know of, `completeFrom`, from when counts are complete, and `livesFrom`, from when days and weeks are kept. The JSON keeps the IDs of backends, projects and threads, with their names beside them: `label` on each group, and `filterLabels` for the filters. The [command-line reference](../reference/cli.md#bb-box-stats) lists every option.

## Where history starts

The first time BB Box swept with box stats, it read the boxes it had then and what its box log still held. Counts are complete from then. Before then, they count only the boxes the box log still held. The last lines of the text, and the line under the panel's chart, say so when the dates shown start on or before the day counts became complete. History starts with the earliest box box stats know of, where the chart and the tables start with `--since all` or Year.

A box that had already gone when box stats began has no backend in its record. Each sweep takes it from the box's events, where they name one backend that one backend in your settings has now. Its hours stay under "Not known" when:

- its events name no backend, or a name two backends share
- a backend in your settings is not fully set up, or its settings are wrong: no box of that type, such as any Namespace box, gets a backend until you fix it
- the name its backend gives boxes has changed, such as a Docker host renamed in BB: its events carry the old name, which no backend gives now

Such a box has no OS or kind in its record either. Each sweep fills them from what is known, and never guesses:

- an event that names the box's kind gives the kind, and the kind gives the OS
- a backend type whose kinds all have one OS, such as Docker, Proxmox LXC and microsandbox, all Linux, gives that OS
- a backend type that makes several OSes, such as Proxmox QEMU, Tart and the SSH host pool, gives none, so with no event naming the kind, the OS and kind stay "Not known"

This reaches the boxes box stats already hold, and the months kept as totals, with no new backfill.

Grouped by OS, kind, backend or size, the output says what "Not known" holds: boxes from before counts became complete whose OS, kind, backend or size was not recorded. By size, it also holds boxes whose record BB Box rebuilt after it was lost, as a rebuilt record keeps no size.

`bb box doctor`'s "Box stats" line says how many box lives and box hours of the last 30 days have no known backend, and how many have no known OS, and says nothing when none have.

## How long the detail is kept

Box stats keep each box for about 400 days after it ends, up to about 19,000 boxes. After that, whole calendar months are kept as month totals: boxes made, failures, transfers, hours, times to ready and the most running at once for each holder.

Before the date the output gives, you can see months and years only. The output gives it when the dates you ask for start before it. Days and weeks, groups by thread or model, and the most at once with a filter or a group are not kept there, and the output says so. A month kept as a total counts only when the dates you ask for take in all of it.

A box that runs for longer than that, such as one of your machines, is still counted once: its hours are cut at the start of each month that is kept as totals.
