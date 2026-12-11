# 118. Charges not shared to any box are shown by backend, apart from the holders

Status: Accepted  
Date: 2026-12-11  
Extends: [115](115-box-stats-come-from-a-lasting-roll-up-of-the-box-log.md)

## Context

Box stats estimate what a backend bills. Some of what a backend bills is carried by no box: a Hetzner Cloud host that held no box that day, such as an image build, or a day's host hours on a day with no Hetzner box. Decision 115 shows these as one line at the end of `bb box stats`, "Charges not shared to any box", for all the dates together, and leaves them out of every holder's figures.

Grouped by backend, a person reads each backend's row to see what it cost. The charges not shared were far from those rows, and not split by period, so a backend's figures did not add up to its bill for a day, week, month or year. The owner asked for them beside each backend's figures, in the text, the JSON and the Stats view, without inventing box hours and without changing the holders' totals.

Decision 115 shows thread boxes, your machines and spares apart, and never adds them together. A charge not shared to any box belongs to none of them.

## Decision

- Grouped by backend, the report has `notSharedPeriods`: for each period, the charges not shared to any box whose day falls in it, as `cost`, and `groups`, one for each backend with its `key`, `label` and `cost`. A month kept only as a month total counts where the period takes in the whole month, as for other figures. Each amount is an estimate, as other cost is.
- These charges sit in no holder. The text shows them in a table of their own, "Charges not shared to any box", after the holder tables: each period with its total, a line for each backend under it, then a total for the dates. Its columns are the period and the estimated cost only, so it shows no box hours, boxes made or failures.
- The holder tables are as they were. A backend's cost in them, added to its line in this table, is its estimated bill for the period.
- With this table, the last line on charges not shared is left out, as the table's total says the same. Other groupings, and stats with no group, keep that line.
- The Stats view shows the charges under its table by backend, one line for each backend, for the dates it shows. They stay the same whichever holder is chosen, and the view says they belong to no holder.
- An OS or project filter still leaves these charges out, as they belong to no OS or project.

## Consequences

- A backend's figures can be added up to its bill for each period, from the holder tables and this table, with nothing counted twice.
- The holders' totals, and the figures in the Stats view, do not change.
- A backend whose boxes ran under several holders has its cost in each holder table, so its bill takes a row from each, and its line here.
- The Stats view's table shows the charges for the whole dates, not each period. The chart counts boxes and box hours, not cost, so it shows none.
