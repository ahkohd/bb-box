# 121. Hetzner Cloud labels all it makes and reports what carries no label

Status: Accepted  
Date: 2026-12-11  
Extends: [055](055-cloud-boxes-run-on-cloud-hosts-first-and-a-cloud-vm-per-box-later.md) and [123](123-hetzner-cloud-backs-off-at-the-account-limit-and-builds-host-images-only-when-wanted.md)

## Context

Box stats on one install showed EUR 44.79 of Hetzner Cloud charges over 3 weeks that no box shared, about EUR 2.69 a day, close to one CPX42 running all day ([#1572](https://github.com/ahkohd/bb-box/issues/1572)). bb-box could not say where it went. It listed only servers with its `bbbox-install` label, and could not list primary IPs, volumes or servers without the label.

bb-box labelled its servers, snapshots, SSH key and firewall. It did not label the primary IPs Hetzner makes with each server. `POST /servers` takes the IDs of primary IPs that exist already, and makes new ones, with no labels, when they are left out: Hetzner's API cannot label them as the server is made.

## Decision

- Every server bb-box makes, a host image build server too, has its primary IPs labelled with `bbbox-install`, its host and its role, by `PUT /primary_ips/{id}` just after the create. A failed label is logged, and the host is kept: deleting a server Hetzner made would still bill its started hour, and the sweep labels the primary IP later. The doctor counts a primary IP on one of this install's servers as the install's own meanwhile.
- At each sweep, bb-box labels any primary IP on one of its labelled servers that has no `bbbox-install` label, such as one made before this.
- bb-box makes no volumes.
- The doctor's **What this install has** check (`hetzner.resources`) lists every server, primary IP, volume and snapshot with this install's label, with its cost: by the hour and so far this month for servers and primary IPs, from their price and the hours since they were made this month, and by the month for volumes and snapshots, from their size.
- The doctor's **Resources with no label** check (`hetzner.unlabelled`) warns of any server, primary IP or volume in the project with no `bbbox-install` label, with its name, age and cost. A primary IP on one of this install's servers counts as the install's own. Resources with another install's label are that install's, and are not named.
- bb-box never deletes anything with no label. It cannot tell whether it is the person's own.

## Consequences

- A person can see from the doctor what in the project costs money, and which of it bb-box made.
- The doctor makes 4 more list calls to Hetzner: all servers, all primary IPs, all volumes and the prices.
- A primary IP bb-box made before this, or one whose label failed, carries no label until the next sweep, within about 3 minutes. The doctor treats it as the install's own meanwhile, as it is on one of its servers.
