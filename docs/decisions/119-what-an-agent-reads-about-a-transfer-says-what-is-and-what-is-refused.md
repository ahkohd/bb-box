# 119. What an agent reads about a transfer says what is, and what is refused

Status: Accepted  
Date: 2026-12-11  
Partly supersedes: [111](111-a-box-can-change-hands-between-threads-and-your-machines.md), on what a thread that holds one of your machines is told  
Extended by: [126](126-what-an-agent-reads-states-facts-and-pointers-not-advice.md), to every tool

## Context

Decision 111 kept use cases out of the `box_transfer` description, the `bb box transfer` help and the bb-box skill, so that agents are not nudged towards transfers. Other things agents read about a transfer still told them what to do:

- The description and the skill said a box is released when its thread ends "unless it is transferred back first".
- The answer to `box_transfer` ended with "Carry on without it. Call box_acquire if this thread needs another box."
- The message a receiving thread gets said to use the box with `box_run` and `box_copy`, and to release it when done. For one of your machines, it said to ask the user before releasing it.
- Refusals said what to do instead: acquire another box, release it, try again, name another thread, ask the user or ask the thread that holds it now.

The owner decided that a tool should not suggest how it is used. What agents read says what a tool does, and what it refuses, and nothing else. Examples and use cases belong in the guide.

## Decision

1. The `box_transfer` description, the `bb box transfer` help and the bb-box skill say what a transfer does and when a box is released. They do not mention transferring a box back.
2. The `box_transfer` answer says who holds the box now, that it is as it was, and when it is released. It has no `Next:` line.
3. A thread that receives a box is told what the box is, who transferred it, that it is as it was, and when it is released, with any time its backend ends it. It is not told which tools to use, to release it when done, or to copy anything out.
4. Each transfer refusal an agent reads says what is refused and why, and who holds the box where that is the reason. It says nothing about what to do next, and no hint is added to it.
5. A thread that holds one of your machines is told that it is one of your machines, that releasing it deletes it and its disk, and that only you release it. `box_status`, `box_stop` and the refusals of `box_release`, `box_run` and `box_start` say the same. None of them tells the agent to ask you. This replaces "so to ask the user before releasing it" in 111.
6. People still read what to do next. The CLI's answers and refusals, and the panel's, keep their next steps, including the command that transfers one of your machines back (111, point 6).

## Consequences

- An agent that needs another box, or wants a box back, decides that from the facts it is given.
- A transfer refusal that tells people what to do next has a second text for agents, which stops at the fact. A refusal that only states a fact, such as a box being held by that thread already, has one text for both.
- Other tools still end their answers with a `Next:` line, and their refusals still get a hint by error code. The same rule would remove them, and that needs its own decision ([#1575](https://github.com/ahkohd/bb-box/issues/1575)).
