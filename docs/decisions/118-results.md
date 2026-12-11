# 118 results

What the build of [118](118-charges-not-shared-to-any-box-are-shown-by-backend-apart-from-the-holders.md)
checked. Built on 11 December 2026, with the fix for backend names from
issue #1571.

## Tests

`test/box-cost.test.ts`, `test/box-stats-report.test.ts` and
`test/stats-view.test.tsx` run against the fakes. One works through a
Hetzner Cloud day by day:

- 30 November: EUR 0.50 that no box carries.
- 1 December: EUR 1.80 shared among that day's one box, and EUR 0.84 that
  no box carries.
- 2 December: EUR 1.00 shared, on a day with no Hetzner box, so no box
  carries it.

Grouped by backend and by day, the table of charges not shared gives
EUR 0.50, EUR 0.84 and EUR 1.00, a total of EUR 2.34. The thread boxes'
cost is EUR 1.80, the same as with no group.

A script on the test box made each of these 6 reverts on its own, and a
test failed each time:

- each period taking every charge in the dates, not those of its days
- the periods given for every group, not only by backend
- no table in the text, and the last line kept beside the table
- the Stats view showing the charges for every group, or not at all

A later round added one more, and a test failed: a backend that is off,
with no lives but with charges not shared, named by its ID, not its name.

## The Stats view

The preview harness in `scripts/preview` rendered the Boxes page's Stats
tab at 360 px, in both themes, from the JSON `bb box stats --json` gives
for a fake box log with generic names, grouped by backend. Two Namespace
backends with the same name show as "Namespace (a)" and "Namespace (b)".
The rows wrap, and the charges not shared sit under the backend rows. A
long backend name wraps, and its amount stays on the right of the line
below it. Each screenshot shows the whole page, from its title to its last
row.

![Stats by backend, dark, 360 px](118-stats-view/not-shared-dark-360.png)
![Stats by backend, light, 360 px](118-stats-view/not-shared-light-360.png)
