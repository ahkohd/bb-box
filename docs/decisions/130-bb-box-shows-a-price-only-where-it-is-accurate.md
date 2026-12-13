# 130. BB Box shows a price only where it is accurate

Status: Accepted  
Date: 2026-12-12  
Partly supersedes: [070](070-snapshots.md), section 8, on this month's spend beside each paid ceiling and the ledger behind it

## Context

The owner ruled on 12 December 2026 that BB Box shows no price that is not accurate. [Decision 129](129-box-stats-show-no-cost-because-they-could-not-be-accurate.md) takes cost out of box stats. Four other places showed a price or a figure that was not what it said:

- Hetzner Cloud's doctor called a figure "This month's spend", the Hosts check gave each host's "EUR x this month", and the monthly limit's refusals said "this month's spend". The figure comes from BB Box's own host records: each host's started hours this month, at the location's current price for its server type and an IPv4 address. It leaves out volumes, snapshot images, primary IPs on no server, traffic and servers BB Box has no record of. It is not the bill.
- Settings, Snapshots, Paid snapshots said "Spent this month so far, deleted ones included". Its ledger, the `snapshot_charges` table, charged every boat.dev saved snapshot at its full daily price, and left out the snapshots boat.dev's plan includes, which cost nothing.
- Where boat.dev gave no price for a saved snapshot, BB Box used $0.056 a day. boat.dev's pricing page says $0.0448 a day now.
- The boat.dev "Most boxes" setting listed the hourly prices of 3 sizes and left out xlarge, $0.200 an hour for 16 cores and 32 GB.

## Decision

1. Hetzner Cloud's figure and its monthly limit work as before. The figure counts each host and each host image build server BB Box has a record of. Everything that shows the figure says what it counts: "the hours of hosts and image builds so far this month at list price, with IPv4", before VAT. The doctor's check, named "Hours of hosts and image builds at list price", and the limit's setting also say what it leaves out. Where the doctor cannot read a new host's list price, it says what an hour more would come to is not known, and gives no figure for it. The Hosts check gives each host's hours so far this month at list price, with IPv4. The refusals of a new host and of a host image build use the same words. No place calls it spend. The check keeps its ID, `hetzner.spend`, so earlier doctor runs still match it.
2. The month's spend for snapshots goes: the line in Settings, the `spent` field behind it, and the `snapshot_charges` table. A migration drops the table from `snapshots.db`. An install that still holds it in BB Box's own database, from before `snapshots.db`, drops it there when the records move. The rate held, "Held now: N snapshots, about $x a month", and the ceiling stay. Snapshots whose price is not known get no figure: Settings and the Snapshots tab say how many there are, and give a figure for the rest only.
3. A price is known only where it comes from the provider now. For a backend whose provider bills snapshots, as boat.dev does, the one source of a snapshot's price is the provider's bill: boat.dev's count of the account's saved snapshots, with the daily price it bills them at. BB Box reads it before each take, undo, restore, Keep and renewal, and at each sweep, about every 3 minutes, and a price from it is known for 10 minutes after the read. Without such a read, because the read failed, boat.dev gave no allowance, or the last read is older, the price is not known: a price with `known` false, never a figure BB Box chose, and never a figure from an earlier read. Every decision and every figure reads this one source:
   - the offer the core gives for the backend, and so the price a take records and the undo a restore quotes;
   - the price the ceiling judges for a take, an undo, Keep and a renewal, which is also the price Keep and a renewal quote, not the price saved with the snapshot;
   - the rate held, which counts the bill's snapshots past the plan's included ones. With no bill to go by, Settings says BB Box has no current bill from the backend, which covers a failed read as well as one more than 10 minutes old, and that a take reads the bill first, the Snapshots tab says "N held, at a price BB Box does not know", and both say how many snapshots it holds there, with no figure;
   - each snapshot's row in the panel and the Snapshots tab, its line in `bb box snapshot list` and what an agent reads of it. Each shows the price the bill read in the last 10 minutes gives, or not known, and never the price saved with the snapshot: so after a restart until the first read, while the bill cannot be read, and while BB Box has no backend for it, the price is not known, and a price an earlier version saved, such as its $0.056 fallback, is never shown.
   - every other place a snapshot's record leaves the core: the JSON of `bb box snapshot list`, Keep and its check, unkeep, a take and a restore, the rate held, and the words for what a backend holds.

   The boat.dev backend's own offer, which lists of what a backend offers show before the core reads the bill, takes the price from the count only within the same 10 minutes, and from the plan's overage price only within 30 seconds of reading the plan. Everywhere a price is shown, people and agents read that it is not known: "price unknown" in lists and offers, "Price: not known." after a take, "at a price BB Box does not know" for Keep and an undo, and "Its price is not known." in the panel's dialogs.

   One boundary enforces this, not each surface. The core never hands out a record as it was saved. It holds the snapshot store only through a view, `ledgerAtPriceNow`, that gives each record the price it has now, and its type has no way to the store itself. The rest of BB Box reads records through the same view, so a new surface, sum or JSON output cannot reach the saved price by accident. The price now is:
   - on a backend that bills snapshots, the price in its bill read in the last 10 minutes for a snapshot the provider holds, and not known otherwise: while the bill is unread, and for a lost or failed snapshot. A fresh bill's price is shown even where the backend's offer gives no price, as a trial plan's does, as it is the provider's own figure read now;
   - on a backend that does not bill, the price saved with the snapshot, as BB Box itself set it, such as the live checks' made-up price, or none on a person's own storage;
   - for a snapshot whose backend is not in BB Box's settings, not known, as no provider gives it now.

   So the rate held for such a snapshot is not known either, and no sum counts its saved price. The sweep writes no price on records, as nothing reads one that a bill gives.

4. The paid ceiling stays safe when the price is not known. A snapshot the provider holds on a backend that bills snapshots is never judged as free: with no price, it is judged by the bill, and with no bill, every paid change there is refused, a person's as well as an agent's, with "BB Box cannot read what (backend) bills for snapshots just now". As a read bill always gives its price, on such a backend the price of a snapshot the provider holds is not known only while the bill is unread. On a backend that does not bill, an unknown price refuses an agent's take, undo, Keep, renewal or held copy with the fact "BB Box does not know what a snapshot on (backend) costs, so a take there is a person's to make, not an agent's.", and a person's goes ahead. An agent's change is refused too where a snapshot already held there has a price BB Box does not know, as the rate held is then not known. The ceiling judges the offer as it stands after the backend's plan, which reads the provider again, so an offer read before it cannot admit a paid change as free.
5. The "Most boxes" setting's help is made from boat.dev's size table, so it lists every size's hourly price, xlarge included, and a size added to the table reaches the help.

## Consequences

- Hetzner Cloud's figure remains an estimate of the hours of hosts and image builds, not the bill. Hetzner's Console shows the bill. The guide says so. Where Hetzner Cloud gives no price for a part, such as an IPv4 address, a server type or a snapshot's size, the doctor says how many parts it could not price and gives no total that counts them as nothing, and the figure says it cannot be counted.
- BB Box keeps no record of what snapshots cost over a month. boat.dev's dashboard shows what it billed.
- On boat.dev, a price is not known from a restart until the first read of the count, and for as long as boat.dev cannot be read. Then a person cannot take, restore with an undo or keep a saved snapshot either, as BB Box cannot tell what it would cost.
- A row shows the price from a bill read up to 10 minutes before, as each sweep reads the bill about every 3 minutes and a read is good for 10. Every decision reads the bill again first.
- Keep and renewal are made only by people today, so point 4 refuses them for agents only if a tool for them is added.
