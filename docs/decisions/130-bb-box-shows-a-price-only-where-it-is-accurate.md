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

1. Hetzner Cloud's figure and its monthly limit work as before. The figure counts each host and each host image build server BB Box has a record of. Everything that shows the figure says what it counts: "the hours of hosts and image builds so far this month at list price, with IPv4", before VAT. The doctor's check, named "Hours of hosts and image builds at list price", and the limit's setting also say what it leaves out. Where the doctor cannot read a new host's list price, it says what an hour more would come to is not known, and gives no figure for it. The Hosts check gives each host's hours so far this month at list price, with IPv4. The refusals of a new host and of a host image build use the same words. No place calls it spend. The check keeps its ID, `hetzner.spend`, so earlier doctor runs still match it.
2. The month's spend for snapshots goes: the line in Settings, the `spent` field behind it, and the `snapshot_charges` table. A migration drops the table from `snapshots.db`. An install that still holds it in BB Box's own database, from before `snapshots.db`, drops it there when the records move. The rate held, "Held now: N snapshots, about $x a month", and the ceiling stay. Snapshots whose price is not known get no figure: Settings and the Snapshots tab say how many there are, and give a figure for the rest only.
3. A boat.dev saved snapshot's price is the price in the account's allowance of saved snapshots, which is the one boat.dev bills and the ceiling counts, or, before BB Box reads the allowance, the plan's overage price. BB Box keeps the allowance only from its last read, and none across a restart, so a price boat.dev changed or stopped giving is not shown as known. Where boat.dev gives neither, the price is not known: a price with `known` false, never a figure BB Box chose. Each sweep prices every snapshot the provider holds at the provider's price then, so a price an earlier version saved, such as its $0.056 fallback, is not shown after the first sweep. Everywhere a price is shown, people and agents read that it is not known: "price unknown" in lists and offers, "Price: not known." after a take, "at a price BB Box does not know" for Keep and an undo, and "Its price is not known." in the panel's dialogs.
4. The paid ceiling stays safe when the price is not known. The price never becomes null, as a null price is a free snapshot that no ceiling refuses. An agent's take, undo, Keep, renewal or held copy is refused with the fact "BB Box does not know what a snapshot on (backend) costs, so a take there is a person's to make, not an agent's." This holds even where the provider's bill was read, so a bill does not admit an agent's change at a price BB Box cannot show. An agent's change is refused too where a snapshot already held there has a price BB Box does not know, as the rate held is then not known. The ceiling judges the offer as it stands after the backend's plan, which reads the provider again, so an offer read before it cannot admit a paid change as free. A person's change goes ahead under the same checks as before: where the backend bills, an unread bill refuses it, and a read bill's price is held against the ceiling.
5. The "Most boxes" setting's help is made from boat.dev's size table, so it lists every size's hourly price, xlarge included, and a size added to the table reaches the help.

## Consequences

- Hetzner Cloud's figure remains an estimate of the hours of hosts and image builds, not the bill. Hetzner's Console shows the bill. The guide says so.
- BB Box keeps no record of what snapshots cost over a month. boat.dev's dashboard shows what it billed.
- In practice an agent meets an unknown boat.dev price only where boat.dev's limits give no overage price and BB Box has not yet read the account's saved snapshots since it started, as each take reads them and keeps the allowance's price.
- Until the first read after a restart, a boat.dev snapshot row shows the plan's overage price, or that its price is not known, where before it showed the allowance's price kept in storage.
- Keep and renewal are made only by people today, so point 4 refuses them for agents only if a tool for them is added.
