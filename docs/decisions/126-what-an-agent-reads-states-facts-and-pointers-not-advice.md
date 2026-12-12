# 126. What an agent reads states facts and pointers, not advice

Status: Accepted  
Date: 2026-12-11  
Amended: 2026-12-12, points 2 and 4: `factsOnly` keeps no imperative step ([#1608](https://github.com/ahkohd/bb-box/issues/1608))  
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

1. What an agent reads states facts: what is, what was done, and what is refused and why. It may point at a tool and say what that tool does to this box, such as "box_job with box "x" and job "y" gives its exit code and output once it ends", or name a value a tool takes, such as `gpu none`, a kind, a size or a thread ID. When a refusal ends at a known time, it says so as a fact, such as "BB Box counts them full for 4 more minutes".
2. It does not advise. It never says to try again, wait, try later, ask the user or the person, tell the user, release a box and acquire another, copy out what to keep first, or carry on. It never tells the agent what to do when it is done, or to change BB Box's settings. It does not tell the agent how to use a tool, such as "ask for less memory", "leave gpu out" or "keep the GPU shared": it says what a value does, such as "A box with gpu none has no GPU."
3. This covers every `Next:` line, the hints added to refusals by error code, the agent's version of every refusal, the tools' descriptions, their parameters and the instructions BB gives agents for bb-box, the messages bb-box sends to a thread, such as the notice before a box's longest life ends, and the bb-box skill. A hint whose code has no pointer, such as `no_capacity`, `limit_reached`, `released`, `in_use` and `backend_off`, is left out, so the refusal ends with its fact. A refusal that already names the tool or the `bb box` command that works on it gets no hint either.
4. A refusal written once for people and agents keeps its next steps for people. When an agent reads it, bb-box leaves out the advice and keeps the facts and pointers. One function, `factsOnly` in `src/core/advice.ts`, does this wherever an error or a box's error reaches an agent:
   - It reads each sentence, and a sentence starts after a full stop whatever letter follows, so "box_device reboot reboots its device." after advice stays.
   - In a sentence that advises, it keeps what comes before the advice. From a list of next steps, such as "Ask for less memory, release a box, or lower the memory kept free", it keeps only a step that starts with a tool's name or `bb box`, such as "box_status gives its state", in any order. It keeps no imperative step, such as "ask for less memory", "ask for dedicated", "acquire a macos box without shared", "leave gpu out" or "keep the GPU shared".
   - A kept step keeps the word that joined it, such as "and", and a step that starts with a tool's name or `bb box` keeps its lower case, so "bb box doctor says why, and bb box sweep checks again now." reads as written.
   - An opening clause whose main clause is advice goes with it, as "To have a GPU again," before "release the box and make a new one". "Stop and start" is one step.
   - When nothing is left, an agent reads what was refused, such as "Acquiring a box was refused.", never an empty answer.
   A refusal that needs a pointer for agents has an agent's version of its own. Where a step for people carries a value an agent needs, the agent's version states that value as a fact. A refusal for room in memory says how much memory the box or the resize asks for and the most that fits now, in GiB, as box_acquire and box_resize take it, from the provider's memory limits. A shared ios or macos box's refusal says what a box of its own is, such as "An ios box with dedicated: true is a VM of its own, which stops on its own." A box's events reach an agent in `box_status` through `factsOnly` too, so "Release the box again." on a failed release stays in `bb box history` for people.
5. `src/core/advice.ts` holds the patterns of advice. `scripts/agent-advice.ts` lists every piece of text only agents read, from the source, and the advice in it. It follows the constants and functions such text uses, in its own file or imported from another, and reads `caller.is === "agent"` branches and messages sent to a thread. `npm test` fails if it finds any, if a tool's description, parameters or instructions hold any, or if the bb-box skill holds any. A test also runs helpers that print text agents read, such as the ending notice and a starting box's words, and checks what they print. The device server's words for a person holding control are skipped: changing them changes the device server's fingerprint, and they reach an agent only through `factsOnly`.
6. The `invalid_size` hint says that a box fits within the largest size the refusal names, and that a provider can hold less than a preset. The refusal names that size.
7. Rules that guard what is the user's stay, as limits: that only the user releases one of the user's machines, that the agent never releases, stops or resizes another thread's box to free a card, that it takes control back only when the person asks or has finished (038), that `bb box setup docker` needs the user's yes, that only the person answers BB Box's forms, and that starting, restoring again or releasing a box a restore left part-restored is the person's call. They say what the agent may not do, not what it should do next. A refusal says when something is the person's to do, not an agent's, and does not tell the agent to ask them.
8. People still read what to do next: the CLI's answers and refusals, `bb box doctor`'s fixes, the panel and the Boxes page. An agent that runs the `bb box` command reads what a person reads, as 119 says for the CLI. The doctor's fixes are steps for whoever looks after the setup, and the `bb-box-setup` skill uses them when an agent sets bb-box up for a person.
9. `box_restore`, while Settings turn agents' restores off, says it asks for a yes and restores only on it. It no longer tells the agent to end its turn, which replaces that part of 070.

## Consequences

- An agent decides from the facts whether to try again, wait, use another tool or speak to the person. A refusal for no room says what is full, and nothing makes it retry the same provider.
- A new refusal shared by people and agents can be written with a next step for people and needs no second text; one written only for agents, or a hint, that advises fails `npm test`.
- `factsOnly` works on sentences and the steps listed in them. A sentence of steps for people that names no value leaves an agent nothing from that sentence.
- bb-box also writes plain errors, so `factsOnly` cannot tell its own words from a program's output quoted in an error, and reads both. A program's words that read as advice, such as "; wait for Xvfb", are dropped for an agent. The patterns leave out known facts that look like advice, such as "Retry count", "wait,", "the user's", "prefer-ipv4", "Redirect loop", "Start tries again" and "and do not have".
- The patterns read text the scanner builds from templates, where each value is `{}`, so advice after a value, as in `${why} Try again later`, is found.
- The bb-box skill states each use as a fact, such as "Cloud providers cost money while a box exists, until it is released" and "`box_snapshot` with `check` says whether a take pauses the box". Limits stay as limits, as point 7 says.
- The `bb-box-setup` skill is a procedure an agent follows for a person, so its steps that need the person, such as a token or a command run as root, stay.
