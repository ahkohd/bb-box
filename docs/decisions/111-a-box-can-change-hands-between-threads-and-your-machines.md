# 111. A box can change hands between threads and your machines

Status: Accepted  
Date: 2026-12-10  
Extends: [036](036-your-machines-are-boxes-you-own.md)

## Context

A box belongs to the thread that acquired it, and goes when that thread is archived or deleted. Work often outlives the thread that started it:

- a builder finishes, and a QA or follow-up thread should carry on with the same build, data and signed-in apps
- an orchestrator prepares a box, with an image, a checkout and sign-ins, and hands it to a worker
- a thread about to be archived holds a box another thread still needs, so the work has to be copied off first, or the thread kept alive only to hold the box
- one of your machines cannot be lent to a thread and taken back

Each of these meant copying work off a box, or keeping a thread alive. Nothing about the box itself needs to change: only bb-box's record says who holds it.

## Decision

A box changes hands by changing its record alone. `bb box transfer <box> --to <thread>` and the `box_transfer` tool move the record from `box/<from>/<id>` to `box/<to>/<id>` and point `index/<id>` at the new holder. The backend, the guest's disk and processes, its BB machine, its desktop session and its snapshots stay as they are. `--to machines` gives the box to your machines.

The owner made these calls:

1. An agent's `box_transfer` moves only boxes its own thread holds, to another thread or to your machines. The `bb box transfer` command acts as you and may move any box, including lending one of your machines to a thread and taking it back.
2. The receiver need not be in the same project. It must be a live thread whose project the box's backend serves. The box takes the receiver's project.
3. Commands started with `box_run` do not block a transfer. They keep running, and the receiver reads them with `box_job`. Only bb-box's own work in progress on the box, or a release, blocks it.
4. Also refused: spares, a thread's own BB machine (role "machine"), a receiver at its per-thread box limit, and a receiver that is archived, deleted or missing.
5. A name clash in the receiver renames the box. The answer gives the new name, and the receiving thread is told it now holds the box.

How it works:

- The move runs in the box's turn of work, under both holders' locks, taken in a fixed order (by name), so two transfers in opposite directions cannot deadlock. A spare's adoption by your machines takes the same two locks in the same order.
- bb-box's own work on the box refuses a transfer, and the refusal says which: acquiring, starting, stopping, resizing, restoring, its image's script, joining BB, a GPU userspace update, reconnecting to BB, a running snapshot operation, or any other task in the box's turn of work. A box being released, gone or failed is refused too.
- A box going to your machines must be of a kind that can join BB, as an acquire of one of your machines requires, and takes a machine name if its own is not one.
- Snapshots of the box follow it: each live snapshot record's thread and box name change to the new holder's. Who a snapshot belongs to does not change, so a lent machine's snapshots stay yours and bb-box never deletes them by itself.
- The box's guest is relabelled with its new holder where the backend records one, as a claimed spare is (032), so the sweep's restore of a lost record gives it to the right thread. Its BB machine is renamed if the box was, and reconnected if BB shows it disconnected.
- The box log records a "transferred" event with who asked, the giver and the receiver.

## Consequences

- After a transfer, the receiver's box and computer tools work on the box, and the giver's no longer find it. `bb box list` shows it under the receiver. Archiving the giver leaves it; archiving the receiver releases it.
- Desktop and terminal tabs, grants and box_run jobs follow the box, as they look it up by its ID. A box_run call of the giver that is still waiting when the box moves ends without its result; the receiver reads it with `box_job`.
- Both threads' panels refresh, and the receiving thread gets a message that it holds the box, which starts a turn there if it is idle.
- A crash between writing the new record and deleting the old one leaves both. The index names the new holder, so tools and the panel find the box there.
- The box log has no list of events in the panel or the `bb box` command yet. The transfer event is in the log for when one is added.
