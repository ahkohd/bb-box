# 126. What an agent reads states facts and pointers, not advice

Status: Accepted  
Date: 2026-12-11  
Extends: [119](119-what-an-agent-reads-about-a-transfer-says-what-is-and-what-is-refused.md), from transfers to every tool  
Partly supersedes: [070](070-snapshots.md), on telling the agent to end its turn after asking for a restore's yes

## Context

Decision 119 stopped what an agent reads about a transfer from telling it what to do. Every other tool still did. Each answer ended with a `Next:` line, and each refusal got a hint by its error code, and many of them were advice:

- "Try box_acquire again, or ask the user." when an acquire failed, and "Try again later, or ask the user." for no room ([#1575](https://github.com/ahkohd/bb-box/issues/1575)). One worker retried Hetzner Cloud 38 times after refusals like these.
- "Pick a preset, or a custom size within the largest." for a size that does not fit, which misleads where a preset is what does not fit, as `linux` at `large` on a Hetzner host that holds less.
- "Release it with box_release, then box_acquire another.", "Copy out anything you want to keep first." and "Call box_release when you are done."
- Refusals from the core and the backends that end with "Ask the user.", "Try again in a minute." or "Release a box, or raise the most boxes in BB Box's settings". Most of these are written once for people and agents alike.

The owner decided on 11 December 2026 to keep factual pointers in what agents read, and to drop advice.

## Decision

1. What an agent reads states facts: what is, what was done, and what is refused and why. It may point at a tool and say what that tool does to this box, such as "box_job with box "x" and job "y" gives its exit code and output once it ends", or name a value a tool takes, such as `gpu none`, a kind, a size or a thread ID.
2. It does not advise. It never says to try again, wait, try later, ask the user or the person, tell the user, release a box and acquire another, copy out what to keep first, or carry on. It never tells the agent what to do when it is done, or to change BB Box's settings.
3. This covers every `Next:` line, the hints added to refusals by error code, the agent's version of every refusal, the tools' descriptions, their parameters and the instructions BB gives agents for bb-box, and the bb-box skill. A hint whose code has no pointer, such as `no_capacity`, `limit_reached`, `released` and `in_use`, is left out, so the refusal ends with its fact. A refusal that already names the tool or the `bb box` command that works on it gets no hint either.
4. A refusal written once for people and agents keeps its next steps for people. When an agent reads it, bb-box leaves out each sentence, or the end of a sentence from a colon, semicolon or "or", that advises. One function, `factsOnly` in `src/core/advice.ts`, does this wherever an error or a box's error reaches an agent. A refusal that needs a pointer for agents has an agent's version of its own.
5. `src/core/advice.ts` holds the patterns of advice. `scripts/agent-advice.ts` lists every piece of text only agents read, from the source, and the advice in it. It follows the constants and the file's own functions that such text uses. `npm test` fails if it finds any, or if a tool's description, parameters or instructions hold any. The device server's words for a person holding control are skipped: changing them changes the device server's fingerprint, and they reach an agent only through `factsOnly`.
6. The `invalid_size` hint says that a box fits within the largest size the refusal names, and that a provider can hold less than a preset. The refusal names that size.
7. Rules that guard what is the user's stay, as limits: that only the user releases one of the user's machines, that the agent never releases, stops or resizes another thread's box to free a card, that it takes control back only when the person asks or has finished (038), and that `bb box setup docker` needs the user's yes. They say what the agent may not do, not what it should do next.
8. People still read what to do next: the CLI's answers and refusals, `bb box doctor`'s fixes, the panel and the Boxes page. An agent that runs the `bb box` command reads what a person reads, as 119 says for the CLI. The doctor's fixes are steps for whoever looks after the setup, and the `bb-box-setup` skill uses them when an agent sets bb-box up for a person.
9. `box_restore`, while Settings turn agents' restores off, says it asks for a yes and restores only on it. It no longer tells the agent to end its turn, which replaces that part of 070.

## Consequences

- An agent decides from the facts whether to try again, wait, use another tool or speak to the person. A refusal for no room says what is full, and nothing makes it retry the same provider.
- A new refusal shared by people and agents can be written with a next step for people and needs no second text; one written only for agents, or a hint, that advises fails `npm test`.
- `factsOnly` works on sentences. A next step that shares a sentence with a fact, as "Ask for less memory or release a box", keeps the part before "or". A refusal that is all advice for people leaves an agent nothing from that sentence.
- The `bb-box-setup` skill is a procedure an agent follows for a person, so its steps that need the person, such as a token or a command run as root, stay.
