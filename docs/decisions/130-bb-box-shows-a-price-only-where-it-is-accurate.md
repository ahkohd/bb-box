# 130. BB Box shows a price only where it is accurate

Status: Accepted  
Date: 2026-12-12  
Partly supersedes: [070](070-snapshots.md), section 8, on this month's spend beside each paid ceiling and the ledger behind it

## Context

The owner ruled on 12 December 2026 that BB Box shows no price that is not accurate. A change of its own takes cost out of box stats. Four other places showed a price or a figure that was not what it said:

- Hetzner Cloud's doctor called a figure "This month's spend", the Hosts check gave each host's "EUR x this month", and the monthly limit's refusals said "this month's spend". The figure comes from BB Box's own host records: each host's started hours this month, at the location's current price for its server type and an IPv4 address. It leaves out volumes, snapshot images, primary IPs on no server, traffic and servers BB Box has no record of. It is not the bill.
- Settings, Snapshots, Paid snapshots said "Spent this month so far, deleted ones included". Its ledger, the `snapshot_charges` table, charged every boat.dev saved snapshot at its full daily price, and left out the snapshots boat.dev's plan includes, which cost nothing.
- Where boat.dev gave no price for a saved snapshot, BB Box used $0.056 a day. boat.dev's pricing page says $0.0448 a day now.
- The boat.dev "Most boxes" setting listed the hourly prices of 3 sizes and left out xlarge, $0.200 an hour for 16 cores and 32 GB.

## Decision

1. Hetzner Cloud's figure and its monthly limit work as before. Everything that shows the figure says what it counts: "the hosts' hours so far this month at list price, with IPv4", before VAT. The doctor's check, named "Hosts' hours at list price", and the limit's setting also say what it leaves out. The Hosts check gives each host's hours so far this month at list price, with IPv4. The refusals of a new host and of a host image build use the same words. No place calls it spend. The check keeps its ID, `hetzner.spend`, so earlier doctor runs still match it.
2. The month's spend for snapshots goes: the line in Settings, the `spent` field behind it, and the `snapshot_charges` table. A migration drops the table from `snapshots.db`. An install that still holds it in BB Box's own database, from before `snapshots.db`, drops it there when the records move. The rate held, "Held now: N snapshots, about $x a month", and the ceiling stay.
3. A boat.dev saved snapshot's price is the plan's overage price, or else the price in the account's allowance of saved snapshots. Where boat.dev gives neither, the price is not known: a price with `known` false, never a figure BB Box chose. Everywhere a price is shown, people and agents read that it is not known: "price unknown" in lists and offers, "Price: not known." after a take, "at a price BB Box does not know" for Keep and an undo, and "Its price is not known." in the panel's dialogs.
4. The paid ceiling stays safe when the price is not known. The price never becomes null, as a null price is a free snapshot that no ceiling refuses. An agent's take, undo, Keep, renewal or held copy is refused with the fact "BB Box does not know what a snapshot on (backend) costs, so a take there is a person's to make, not an agent's." This holds even where the provider's bill was read, so a bill does not admit an agent's change at a price BB Box cannot show. A person's change goes ahead under the same checks as before: where the backend bills, an unread bill refuses it, and a read bill's price is held against the ceiling.
5. The "Most boxes" setting's help is made from boat.dev's size table, so it lists every size's hourly price, xlarge included, and a size added to the table reaches the help.

## Consequences

- Hetzner Cloud's figure remains an estimate of the hosts' hours, not the bill. Hetzner's Console shows the bill. The guide says so.
- BB Box keeps no record of what snapshots cost over a month. boat.dev's dashboard shows what it billed.
- In practice an agent meets an unknown boat.dev price only before BB Box first reads the account's saved snapshots, as each take reads them and keeps the allowance's price.
- Keep and renewal are made only by people today, so point 4 refuses them for agents only if a tool for them is added.
