# 153: BB Box releases a joining machine only when a person removed it

Status: accepted, 26 December 2026. Extends [036](036-your-machines-are-boxes-you-own.md) on the removal of a machine in BB.

## Context

Removing one of your machines in BB releases its box (036). BB also removes a
machine by itself, when adding it failed. A reload of BB Box ends BB's
installer, which BB takes as such a failure, and 30 s later BB calls BB Box's
`remove` for the half-made machine. BB Box took each such call as a person's
wish, and released the box (#1763). A machine that was ready before and was
joining again lost its work.

BB makes the same call, with the same arguments, in both cases. Its record of
the machine differs, on BB 0.52.0:

| Why BB removes the machine | `lifecycle.message` | `lifecycle.teardown.attempt` |
| --- | --- | --- |
| Adding it failed | The reason | 1 |
| A person removed it | null | 1 |
| Either, after a first try that failed | null | 2 or more |

BB calls `reconcileCleanup` in place of `remove` when BB Box had not yet told
it which box the machine is, with the same record. BB aborts `create` only when
someone removes the machine, not for a reload. When BB restarts while it adds a
machine, it calls `create` again and removes nothing.

BB removes a machine by itself only while it adds it. A box is recorded as
enrolled only once BB says that its machine is active, so `remove` for an
enrolled box is a person's.

A box's machine can also be missing from BB with no call to `remove`. When the
box did not answer at that moment, BB Box kept a note to look at it later,
which did not say that nobody had asked for a removal, and then released it.
The same note released a box between two tries to join, when BB removed the
machine of the last try.

The first installer runs on in a container after a reload, and can start BB's
daemon for the machine BB then removes. In a box without systemd, BB Box moved
that daemon's data aside but did not stop it, and it blocked the next join.

## Decision

- While a machine joins, BB Box reads BB's record of it when BB calls `remove`.
  It releases the box only when the record says `removing`, its message is
  null, and it is BB's first attempt.
- With a reason in the message, BB removed the machine by itself. The box stays
  `enrolling`, and BB Box adds it to BB again once BB has finished.
- Anything else is a doubt: no record, no answer within 10 s, another phase, a
  message in another form, or a later attempt. The box is kept as one that
  could not join. Its row, its page and the log say why it was kept, and how to
  add it to BB again or remove it.
- When a person removes a machine that BB is still adding, BB aborts BB Box's
  `create`. `create` then throws the abort and does not answer `failed`, as an
  answer would put a reason in BB's message.
- A machine that BB no longer has, with no call to `remove`, never releases its
  box. The note to look later says whether a person removed the machine that the
  box had then, and a note from an earlier version, which does not say, keeps
  the box.
- While BB still removes what a reload left, BB Box asks it to add the box again
  every 6 s for up to 5 minutes.
- A box that was stopped while BB removed its machine joins BB at the next sweep
  after its start, or at once with Join BB again.
- Before a join, BB Box stops a daemon it finds for another machine, also where
  no systemd runs it.

## Consequences

- A reload during a join costs a new try to join, and no work.
- A doubt can leave a machine that a person meant to remove. They remove it in
  BB Box.
- If a later BB fills in its record another way, machines removed while they
  join are kept, not lost. If a later BB leaves the message null when it
  removes a machine by itself, BB Box would take that for a person's removal.
  So check the table on a new BB version. Check too that BB refuses to add a
  machine it still removes with the code `machine_provider_rejected`, and gives
  that code for nothing else here.
