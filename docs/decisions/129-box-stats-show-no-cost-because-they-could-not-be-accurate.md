# 129. Box stats show no cost, because they could not be accurate

Status: Accepted  
Date: 2026-12-12  
Partly supersedes: [115](115-box-stats-come-from-a-lasting-roll-up-of-the-box-log.md), on cost, prices on spans and events, stretches while a box is stopped, and the lines under the stats; [118](118-charges-not-shared-to-any-box-are-shown-by-backend-apart-from-the-holders.md), on charges not shared to any box; [127](127-box-stats-count-a-transfer-for-its-giver-and-fill-an-os-only-from-what-is-declared.md), point 5, on when the line on complete counts shows

## Context

Decision 115 gave box stats an estimated cost for the backends that bill: boat.dev, Namespace and Hetzner Cloud. Decision 118 showed the charges no box carried apart from the holders. The owner ruled on 12 December 2026 that a price that is not accurate must not be shown. None of these estimates could be checked against an invoice.

- Hetzner Cloud. Over the 30 days to 12 December 2026, box stats split the backend's charges so that EUR 0.73 was shared to boxes, which is all the Stats view's figure showed, and EUR 45.79 was not shared to any box. Most of that was one host that ran with no box from 27 November to 10 December, at EUR 2.69 a day.
- boat.dev. The estimate was the list price of each sandbox's size for its running time. It left out what the plan includes, the paid starts, the time a sandbox runs on for its auto-stop after bb-box stops it, and template builds.
- Namespace. The estimate came from prices the person typed into the backend's settings, under Price a machine hour. 62.2 box hours had no price.

The lines under the stats also said more than a reader needed. The Stats view's line read "History starts on 4 October 2026. Counts are complete from 11 December 2026. Before then, they count only the boxes the box log still held. Acquires refused before a box was made are not counted. Days are in UTC.", then the sentences on cost. The chart and the table already start where history starts.

## Decision

### No cost

Box stats give no cost: not in the Stats view, the text of `bb box stats` or its JSON.

- The Stats view loses its Estimated cost figure, the Cost column of its table, the charges not shared to any box under the table, and the sentence on what cost leaves out.
- The text loses its Estimated cost column, the table and the line of charges not shared to any box, and its last lines on cost, prices not set and hours not billed.
- The JSON loses `cost`, `unpricedHours` and `notBilledHours` from each `totals`, and `notShared`, `notSharedPeriods` and `costEstimates` from the report.
- Backends no longer price boxes for stats. The optional meter on the backend interface goes, with boat.dev's price for a box, Namespace's price for a box and Hetzner Cloud's charges for a day. The sweep no longer copies billed charges.
- Namespace's Price a machine hour setting, `machine-prices`, goes. A configuration that still holds it loads as before: the setting is read and dropped, and is never a problem.
- Box stats keep no prices. A migration of the box log drops the price of each life and span, the cost of each month total, the tables of daily and monthly charges, the marks of how far charges were copied, and the price in each event's facts. Box hours and the most at once counted running time only, so none of them change.
- The stretches a box existed while stopped stay, and every box now gets one when it stops, not only a box billed while it exists. They count towards no figure. They mark that the box was stopped, so a box whose record goes missing after it stops, and comes back running, is not counted as running while it was gone.
- Stops recorded from this version on are kept for every box. Before this version, a box with no price got no stretch when it stopped, and that stop cannot be recovered. Such a box, stopped before this version, whose record then goes missing and comes back running, counts the time it was stopped as running, as it did before this version. A box that ran from 01:00 to 02:00, stopped, went missing and came back at 05:00 gives 5 box hours at 06:00, where 2 are right.

Everything else that names a price stays, as it says what exists now or what a person sets, not an estimate of a bill: the doctor's list of Hetzner Cloud resources with their prices, the Hetzner monthly limit and the hosts' hours at list price it is checked against, boat.dev's sizes with their prices, and the snapshot ledger's storage cost.

### The lines under the stats

- "History starts on" goes. The chart and the tables start there.
- "Acquires refused before a box was made are not counted." and "Days are in" go from the Stats view and the text. The guide says both.
- The line that counts are complete from a date, and the line that stats before a date are kept by month only, stay.
  - Counts become complete part way through a day, such as at 07:31 on 11 December. The line on complete counts shows when the dates shown start on or before that day, as that day holds time before then.
  - Stats are kept by month only before the start of a month. The line on months shows when the dates asked for start before that date. Months and years that start on it hold nothing before it. Days and weeks asked for before it are left out, so the dates shown start on it, and the line shows. Days and weeks asked for from it leave nothing out, and the line does not show.
  - The report carries `askedFrom`, the first day asked for, beside `from`, the first day shown, so the Stats view and the text decide the same way.
  - With dates after both, the Stats view shows no line, and the text has neither line.
- The JSON's `history` stays as it was.

## Consequences

- Box stats count boxes, failures, transfers, box hours, the most at once and times to ready. A person reads what boxes cost from each provider's bill.
- A store with the old cost columns and rows opens, reads and sweeps after the migration.
- Hetzner Cloud keeps its billed records of hosts, which its monthly limit and the doctor use, but no longer marks which hosts held boxes.
- The default Stats view shows no line under its chart once both dates are past the last 30 days.
