# 117. Hetzner Cloud backs off at the account's limit and builds host images only when wanted

Status: Accepted  
Date: 2026-12-11  
Extends: [055](055-cloud-boxes-run-on-cloud-hosts-first-and-a-cloud-vm-per-box-later.md)

## Context

Hetzner caps the shared vCPUs of a whole account, across all its projects. Servers in other projects count, so the cap can bind while bb-box has no host at all. Hetzner answers a server past it with `403 resource_limit_exceeded`, such as "shared core limit exceeded".

The Hetzner Cloud backend offered its kinds whenever its own rules found no reason not to. So the core kept choosing it, each create was refused, and the next acquire did the same. On one install, 55 Hetzner boxes were asked for over 32 hours and none was made: 54 were refused for the account's limit, and one worker thread retried 38 times, as Hetzner stayed on offer and nothing sent it to another backend ([#1572](https://github.com/ahkohd/bb-box/issues/1572)).

Meanwhile the host image kept being rebuilt. The sweep started a build whenever the image was due: a week old, a new build of BB's app, or new image scripts. That held with no box in use. Refused builds were tried at the next check, and failed ones after 10, 20 and 40 minutes, then every hour, for good. That month's Hetzner spend went on builds and their snapshots, with no box hours.

One box asked for more memory than a host of the server type has. The backend found that out only once the core had chosen it, and refused it as no room, so it read as something waiting would fix.

Hetzner's API documents one code for an account's limits, `resource_limit_exceeded`, "exceeding the maximum quantity of a resource for an account", with the limit named in its details. It documents no code for a spending or billing limit. Hetzner has no spending limit an account can set; bb-box's own monthly limit is its setting, checked before any create.

## Decision

### Back off after the account's limit

When Hetzner refuses a server with `resource_limit_exceeded`, for a box's host or a host image build, the backend records the time, Hetzner's own words and how many refusals came in a row, in its storage, so a reload keeps it.

For a cool-down after a refusal, the backend makes no new server:

- `capacity()` refuses every Hetzner kind at once, with no call to POST /servers. The refusal quotes Hetzner and says when Hetzner is asked again. It is a refusal for room, so the core moves to the next backend, or refuses at once when there is none.
- A box still goes on a ready host with room: only a new host is out. No host is made ahead and no idle host is deleted to make room for one.
- No host image build starts. A build an earlier run left is carried on, as it holds its server already.
- The doctor's **Account's limit** check (`hetzner.limit`) fails, with Hetzner's words and the time of the next try.

The cool-down is 15 minutes after the first refusal, then 30, 60 and 120 minutes after each refusal in a row. A refusal during a cool-down, as from a build that was already asking, does not lengthen it. The first box after it asks Hetzner again. A server Hetzner makes ends the record.

Why these lengths: a refusal costs nothing, but each one fails a box and keeps a worker waiting on an answer that is not coming. The limit lifts when servers elsewhere in the account go or Hetzner raises it, which takes from minutes to days. A first cool-down of 15 minutes catches the short cases, such as another project's server that is about to go, and keeps a box from waiting long for room that came back. Doubling to 2 hours means a limit that lasts asks Hetzner about 12 times a day, rather than at every acquire, and a person who raises the limit waits at most 2 hours for bb-box to notice. A box needing Hetzner meanwhile goes to another backend.

### Build host images only when wanted

A host image build starts only when all of these hold, besides the rules it had:

1. No cool-down from the account's limit is running.
2. Hetzner boxes are in use or wanted: a host of that architecture runs, or a box of that architecture was asked for in the last 3 days. The backend records when `capacity()` or `acquire()` is asked for each architecture's kinds, at most once a minute. Spares are asked for through `capacity()`, so they count; Hetzner keeps no warm boxes.
3. The last 3 builds did not all fail. After 3 failures in a row, no build starts until something changes: bb-box's image scripts, BB's app, the backend's settings that shape the build (server type, location, base image and box images), or a box asked for after the last failure. Each change gives one more try.

The 3 days cover a weekend, so a team that works through the week comes back on Monday to a current image. An install that stopped using Hetzner stops building within 3 days. An image that is a little old still works: a host starts from it, and pulls or builds what is missing.

A failed build deletes its server, and a snapshot that Hetzner did not make, at once. A snapshot still being made keeps its server until it is done, as before.

The doctor's **Host image** check says why a due build does not start: the cool-down, the failures, or no box in use or wanted. The nightly rebuild settings are untouched: these rules decide.

### Offer only sizes that fit

The largest box a host holds is the server type's cores, and its memory less 1 GiB for the host and the memory kept free. A box asked for above that is refused at once, before any host is made. The check runs in `capacity()`, at the start of an acquire's placement, before it joins a host being made, and in a resize's plan. When the server type cannot be read, a box is refused as no room now, as the backend cannot tell whether it fits.

The refusal says it can never fit, rather than that there is no room now. `Capacity` has `largestItHolds`, the largest box the backend can ever hold, given only when the size asked for is above it. When every backend that offers the kind gives it, or lacks a feature asked for, the core refuses with `invalid_size`, whose hint is to pick a size within the largest. A resize refused this way is `invalid_size` too. A backend that gives it is not counted as full, so no spare is released to make room for such a box.

The doctor's **Room for each kind** checks (`hetzner.sizes` and `hetzner.arm-sizes`) warn when a kind's default size does not fit a host of the server type, as other backends' sizes checks do. bb-box does not choose a larger server type for a larger box.

## Consequences

- A Hetzner account at its limit costs one refused create per cool-down, and a box goes elsewhere at once, or is refused at once with Hetzner's words.
- A person who raises the limit waits up to 2 hours for bb-box to ask again, less after a short spell at the limit.
- An install that uses Hetzner only now and then has an older host image when it comes back, and a first box that may wait for a build already under way.
- A build that keeps failing costs one server hour per change, not one an hour for good.
- Any backend can say a size never fits through `largestItHolds`. Only Hetzner Cloud does now; the others still refuse such a size as no room.
