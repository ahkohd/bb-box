# 120. Hetzner Cloud backs off at the account's limit and builds host images only when wanted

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
- No host image build starts. A build an earlier run left is carried on, as it holds its server already. A build that finds a cool-down running when it would ask for its server asks for none, and keeps no failure.
- The doctor's **Account's limit** check (`hetzner.limit`) fails, with Hetzner's words and the time of the next try.

The cool-down is 15 minutes after the first refusal, then 30, 60 and 120 minutes after each refusal in a row. A refusal during a cool-down, as from a build that was already asking, does not lengthen it. The first box after it asks Hetzner again. A server Hetzner makes of the type it last refused ends the record. A server of another type does not: it shows room for its own vCPUs, and the refused type can need more, so the refusals in a row still count. A refusal more than 24 hours after the last one starts again at 15 minutes, as the limit that bound then has most likely lifted and bound again.

The cool-down is one for the whole backend. A refusal of an Arm server holds back x86 hosts too, and the other way round, as Hetzner's limit on shared vCPUs is one for the account, whatever the architecture.

The refusal that starts a cool-down can come while bb-box's own host image build holds some of the room. Then the backend asks again only while that build is what holds it:

- A build still at its building step stops and its server is deleted. The backend asks again every 5 seconds for up to 1 minute, while Hetzner frees the build's vCPUs.
- A build whose snapshot Hetzner is making keeps its server until the snapshot is made. The backend asks Hetzner for no server meanwhile, and waits at most 10 minutes. Once the build's server is gone, it asks again for up to 1 minute, as above.
- Any other build server, such as one an earlier run left past its building step with no snapshot being made, is deleted as a build at its building step is, as no build would finish on it while the box waits.
- A build server no build of this run uses is deleted for the box too, once it is 10 minutes old: one with no record, one an earlier run left while it made it, and one whose delete failed before, such as while Hetzner answered `423 locked`. A delete that fails again leaves that server for the sweep.
- Still refused after that, the box is refused, as other projects in the account hold the room.

Why 10 minutes: the box's acquire waits all that time, and bb-box gives a new host from the base image 10 minutes to answer, so a longer wait costs the box more than a new host would. The wait cannot tell whether the build's room alone is enough, as other projects may hold the rest. A snapshot that takes longer, as one of a 320 GB disk can, still ends; the box is refused, and the cool-down sends the boxes after it to another backend.

Why these lengths: a refusal costs nothing, but each one fails a box and keeps a worker waiting on an answer that is not coming. The limit lifts when servers elsewhere in the account go or Hetzner raises it, which takes from minutes to days. A first cool-down of 15 minutes catches the short cases, such as another project's server that is about to go, and keeps a box from waiting long for room that came back. Doubling to 2 hours means a limit that lasts asks Hetzner about 12 times a day, rather than at every acquire, and a person who raises the limit waits at most 2 hours for bb-box to notice. A box needing Hetzner meanwhile goes to another backend.

### Build host images only when wanted

A host image build starts only when all of these hold, besides the rules it had:

1. No cool-down from the account's limit is running.
2. Hetzner boxes are in use or wanted: a host of that architecture runs, or a box of that architecture was asked for in the last 3 days. The backend records when `acquire()` is called for each architecture's kinds, at most once a minute. Spares are made through `acquire()`, so they count; Hetzner keeps no warm boxes. A call to `capacity()` alone does not count, as the new box form and the provider profile ask it only to show the room.
3. The last 3 builds did not all fail. After 3 failures in a row, no build starts until something changes: bb-box's image scripts, BB's app, or the backend's settings that shape the build (server type, location, base image and box images). Each change gives one more try at once. A box asked for after the last failure gives one more try too, but only once 24 hours have passed since that failure, so on an install in use a build that keeps failing costs at most one server hour a day. When BB's app cannot be read, it counts as unchanged, so a failure to reach BB's server does not lift the stop.

The 3 days cover a weekend, so a team that works through the week comes back on Monday to a current image. An install that stopped using Hetzner stops building within 3 days. An image that is a little old still works: a host starts from it, and pulls or builds what is missing.

A failed build deletes its server, and a snapshot that Hetzner did not make, at once. A snapshot still being made keeps its server until it is done, as before.

A build waits for room only when Hetzner refuses its server, at `POST /servers`. A limit Hetzner answers on any other call, such as the project's snapshot limit when the build takes its snapshot, is a failed build: it counts toward the 3 failures and their wait, and starts no cool-down. Otherwise each sweep would build again, a server hour at a time, with nothing to stop it.

### Delete build servers no build uses

A build runs on a server of its own, so a reload of bb-box, as for a deploy, leaves it running for the next run to carry on with. On one install a deploy changed the image scripts as it reloaded bb-box. The next run could not carry on with the build, as its scripts were old, so the server ran on with no build, held 8 of the account's vCPUs, and Hetzner refused each new build for the account's limit until it was deleted by hand. The doctor did not show it, as it listed only hosts.

The next run carries on with a build an earlier run left only when the build's image scripts, BB's app and architecture are still the ones it would build, a host of that architecture runs or a box of it was asked for in the last 3 days, and nothing holds a build back now: the hosts can be reached, no wait after a failed build runs, Hetzner is making no snapshot of another build, a build is still due, and an hour more of it keeps within the monthly limit. A server whose build it cannot carry on with, or that has no build saved on it, is deleted at the first sweep after the 10 minutes' grace every unclaimed server of the install gets, rather than 3 hours after it was made. A server it can carry on with is still deleted 3 hours after it was made, as before. A server whose snapshot Hetzner is still making keeps its server until the snapshot ends, as before.

Each part of the sweep runs even when a part before it fails: the sweep of build servers, deleting the build servers no build uses, labelling primary IPs and deleting idle hosts. A failure in one, such as a list Hetzner does not answer, should not keep a build server running or a host billed. The sweep then throws each failure.

The doctor's **What this install has** check says of each build server whether it is being built now, kept until its snapshot is made, left for the next run to carry on with, left with no build to take it, or being deleted. **Servers no host claims** warns of a build server no build uses, with why. When Hetzner refuses a server for the account's limit, the log of a refused build, the refusal of a box and the **Account's limit** check name each build server of the install's own, with its vCPUs and what it is doing.

The doctor's **Host image** check says why a due build does not start: the cool-down, the failures, or no box in use or wanted. The nightly rebuild settings are untouched: these rules decide.

### Offer only sizes that fit

The largest box a host holds is the server type's cores, and its memory less 1 GiB for the host and the memory kept free. A box asked for above that is refused at once, before any host is made. The check runs in `capacity()`, at the start of an acquire's placement, before it joins a host being made, and in a resize's plan. When the server type cannot be read, a box is refused as no room now, as the backend cannot tell whether it fits.

The refusal says it can never fit, rather than that there is no room now. `Capacity` has `largestItHolds`, the largest box the backend can ever hold, given only when the size asked for is above it. When every backend that offers the kind gives it, or lacks a feature asked for, the core refuses with `invalid_size`, whose hint is to pick a size within the largest. A resize refused this way is `invalid_size` too. A backend that gives it is not counted as full, so no spare is released to make room for such a box.

The doctor's **Room for each kind** checks (`hetzner.sizes` and `hetzner.arm-sizes`) warn when a kind's default size does not fit a host of the server type, as other backends' sizes checks do. They also name each preset of each kind that never fits, with the largest box a host holds, as on a CPX42 the large Linux preset and the medium and large desktop presets never fit. The kinds' presets stay the same for every backend, so a backend says its largest box through `largestBox()`, read from what it already holds, with no call to the provider. `bb box kinds` and `box_list` show it beside a kind's sizes where it is smaller than they are. bb-box does not choose a larger server type for a larger box.

### Count each box on its host until it is made

A box placed on a host counts against that host's room from when it is placed until its acquire ends, and a box that joins a host being made counts there once the host is ready. Before, a box counted only once Docker began to make its container. A box placed while the box before it waited for its image could go beside it, though together they needed more than the host holds.

Boxes are placed one at a time. A box that needs a new host keeps the next box waiting until that host's Docker answers, so that box and its host's room decide where the next one goes. A host made ahead, while a host is more than three quarters full, is made outside that order. A box joins it only while every box that joined it, with this one, fits a host of the server type together, and then waits for it without keeping the next box waiting. Until a host's Docker answers, it takes boxes only by joining, so no box goes beside the boxes that joined it before they count there. If a host's Docker answers while a box is being placed, the box looks at the hosts again before it is refused or a host is made, so it can take room on that host.

A box whose acquire ends while it waits, as when it is released, leaves at once: from its place in the order, or from the host it joined, where it no longer counts. Before, a box queued behind a host being made was released only once that host answered or gave up, up to 10 minutes later.

The sweep never waits for a box to be placed. It deletes an idle host only when no box is being placed, as placing reads which hosts have room, and leaves it for a later sweep otherwise. It leaves alone a host whose Docker it waits for, as that host is not idle but still being made. Before, the sweep waited for the box being placed, so a host that took 10 minutes to answer held up the sweep's other work, such as deleting a build server left running.

### Waits are measured by the clock

Each wait of the Hetzner Cloud backend, for a host's Docker, a build server, a build's progress, a snapshot, an action or room, ends when the backend's clock says its time is up. A build server that does not answer for 5 minutes while it builds fails the build, however long each unanswered call takes. It no longer counts its polls, as one poll can itself take long: an SSH probe of a host that does not answer takes 10 seconds, so a wait of 600 s took 23 minutes, a billed server's time.

## Consequences

- A Hetzner account at its limit costs one refused create per cool-down, and a box goes elsewhere at once, or is refused at once with Hetzner's words.
- A person who raises the limit waits up to 2 hours for bb-box to ask again, less after a short spell at the limit.
- An install that uses Hetzner only now and then has an older host image when it comes back, and a first box that may wait for a build already under way.
- A build that keeps failing costs one server hour per change, and at most one a day while boxes are asked for, not one an hour for good.
- A box that meets the account's limit while bb-box's own build takes its snapshot waits up to 10 minutes for it, then is refused, rather than up to 30 minutes.
- Releasing a box that waits to be placed takes seconds, not the up to 10 minutes another box's host takes to answer.
- An idle host can live one sweep longer while a box is being placed.
- A refusal for one architecture's server stops new hosts of both, as Hetzner counts them against one limit.
- A deploy that changes the image scripts costs about one more started hour of the build server it leaves, not one an hour until a person notices.
- Any backend can say a size never fits through `largestItHolds`, and its largest box through `largestBox()`. Only Hetzner Cloud does now; the others still refuse such a size as no room.
