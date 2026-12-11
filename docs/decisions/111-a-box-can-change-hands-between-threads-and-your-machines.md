# 111. A box can change hands between threads and your machines

Status: Accepted. Partly superseded by [119](119-what-an-agent-reads-about-a-transfer-says-what-is-and-what-is-refused.md): what a thread that holds one of your machines is told  
Date: 2026-12-10  
Extends: [036](036-your-machines-are-boxes-you-own.md)

## Context

A box belongs to the thread that acquired it, and goes when that thread is archived or deleted. Work often outlives the thread that started it:

- a builder finishes, and a QA or follow-up thread should carry on with the same build, data and signed-in apps
- an orchestrator prepares a box, with an image, a checkout and sign-ins, and hands it to a worker
- a thread about to be archived holds a box another thread still needs, so the work has to be copied off first, or the thread kept alive only to hold the box
- boxes are scarce, as when a backend is full or at its limit, and a thread that needs one cannot have a box another thread no longer needs
- one of your machines cannot be transferred to a thread and back

Each of these meant copying work off a box, or keeping a thread alive. Nothing about the box itself needs to change: only bb-box's record says who holds it.

## Decision

A box changes hands by changing its record alone. `bb box transfer <box> --to <thread>` and the `box_transfer` tool move the record from `box/<from>/<id>` to `box/<to>/<id>` and point `index/<id>` at the new holder. The backend, the guest's disk and processes, its BB machine, its desktop session and its snapshots stay as they are. `--to machines` transfers the box to your machines.

The owner made these calls:

1. An agent's `box_transfer` moves only boxes its own thread holds, to another thread or to your machines. The `bb box transfer` command acts as you and may move any box, including transferring one of your machines to a thread and back.
2. The receiver need not be in the same project. It must be a live thread whose project the box's backend serves. The box takes the receiver's project.
3. Commands started with `box_run` do not block a transfer. They keep running, and the receiver reads them with `box_job`. Only bb-box's own work in progress on the box, or a release, blocks it.
4. Also refused: spares, a thread's own BB machine (role "machine"), a receiver at its per-thread box limit, and a receiver that is archived, deleted or missing.
5. A name clash in the receiver renames the box. The answer gives the new name, and the receiving thread is told it now holds the box.
6. A box follows its holder. A machine transferred from your machines to a thread is released, disk and all, when that thread is archived or deleted, unless it is transferred back first. Archiving the thread that transferred a box does nothing to it. The answer to a transfer from your machines says so, with the command that transfers it back.
7. The `box_transfer` description, the `bb box transfer` help, the answers and the bb-box skill say what a transfer does and its rules, with no use cases, so agents are not nudged towards transferring. Examples are in the guide only. The word is "transfer" throughout.

How it works:

- The move runs in the box's turn of work, under both holders' locks, taken in a fixed order (by name), so two transfers in opposite directions cannot deadlock. A spare's adoption by your machines takes the same two locks in the same order. Work queued in the box's turn behind a transfer runs after it.
- Under the locks, bb-box checks the box again, and asks BB again whether the receiver is open and which project it is in. A receiver archived while the transfer waited is refused. When BB cannot say which project the receiver is in, the transfer is refused, to be tried again, rather than leave the box with no project.
- The new record is written first, then the index, then the old record is deleted, so the box is found by its ID at every step. A record whose index names another holder that has the box is the old holder's record, which a crash left behind: listing, releasing, archiving and the sweep pass over it, and the sweep deletes it. A release deletes every record of the box, so the old holder's left-behind record cannot outlive the box.
- A stop, start, resize, release, GPU userspace update, or snapshot take, restore, fork, delete or keep that the old holder asked for, and that waited behind the transfer, is refused, and says who holds the box now, by the name the old holder knew it by and any new name.
- bb-box's own work on the box refuses a transfer, and the refusal says which: acquiring, starting, stopping, resizing, restoring, its image's script, joining BB, a GPU userspace update, reconnecting to BB, a running snapshot operation, or any other task in the box's turn of work. A box being released, gone or failed is refused too.
- A box going to your machines must be of a kind that can join BB, as an acquire of one of your machines requires, and takes a machine name if its own is not one. A box that is not a BB machine stays so: the transfer does not join it to BB.
- Snapshots of the box follow it: each live snapshot record's thread and box name change to the new holder's. If that is cut short, each snapshot sweep makes them match the box's record again. Who a snapshot belongs to does not change, so the snapshots of a machine transferred to a thread stay yours and bb-box never deletes them by itself.
- The box's guest is relabelled with its new holder where the backend records one, as a claimed spare is (032), so the sweep's restore of a lost record gives it to the right thread. The relabel also writes whether the box is one of your machines that a thread holds, and the restore reads it back, so the restored record still warns its holder. The relabel runs in the box's turn, before the answer. The record says the relabel is owed from the move on, so a relabel that fails, as for a stopped or hibernated VM, is tried again when the box starts and, while it runs, at each sweep. Its BB machine is renamed if the box was, and reconnected if BB shows it disconnected.
- A notice that the box's provider ends it soon does not carry over: the receiver is told of the end in its message, and again near the end.
- The box log records a "transferred" event with who asked, the old holder and the new holder, under the old holder's thread and the name it knew. Its words say "your machines" to you, and "the user's machines" to an agent in `box_status`. The old holder's tabs say who the box was transferred to only when the log has such an event; for a box the thread never transferred, they say it was not found.

## Consequences

- After a transfer, the new holder's box and computer tools work on the box, and the old holder's no longer find it. `bb box list` shows it under the new holder. Archiving the old holder leaves it; archiving the new holder releases it.
- Grants and box_run jobs follow the box. A box_run call of the old holder that is still waiting when the box moves ends without its result; the new holder reads it with `box_job`.
- Desktop and terminal tabs belong to a thread. The old holder's open tabs, including a bare Desktop or Terminal tab that opened the box by itself, say who the box was transferred to, by the thread's title where BB gives one, in place of "Released", and do nothing more with it. The new holder opens its own.
- A box command the old holder runs after the transfer is refused with who holds the box now, found in the box log by the name or ID the old holder used.
- Both threads' panels refresh, and the receiving thread gets a message that it holds the box, which starts a turn there if it is idle.
- A thread that receives one of your machines is told that it is one of the user's machines, and that releasing it deletes it and its disk, so to ask the user before releasing it. It is not told to release it when it is done, as a thread's own box is: `box_status` warns it as the transfer message does, and `box_release` refuses it and says to ask the user. No answer tells it to transfer the machine back, so agents are not nudged towards transfers. This holds however many threads the machine passed through: the box's record carries a mark from when it leaves your machines, through each transfer between threads, until it comes back to your machines.
- A crash during a transfer leaves the box with one holder: the old holder, before the index changes, and the new holder after.
- `bb box history` lists the box's events, the transfer included, for its current holder, `box_status` shows the last few, and the box's page in the panel lists them all.
