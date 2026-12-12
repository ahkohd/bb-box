# 128. What an agent reads keeps no imperative step

Status: Accepted  
Date: 2026-12-12  
Partly supersedes: [126](126-what-an-agent-reads-states-facts-and-pointers-not-advice.md), points 2 and 4, on the steps `factsOnly` keeps

## Context

Decision 126 let `factsOnly` keep a step from a list of next steps when the step named a value a tool takes, such as "Ask for less memory", "ask for dedicated" or "acquire a macos box without shared". Text written only for agents used such steps too, such as "Ask for gpu none." and "Keep the GPU shared.", and tool parameters said "Leave it out for the first with room".

The review of [#1608](https://github.com/ahkohd/bb-box/issues/1608) found that these steps still tell the agent how to use a tool. "Ask for less memory." also leaves out what the agent needs to decide: how much memory fits. The owner ruled on 12 December 2026 that what an agent reads holds facts and pointers only, and never tells the agent how to use a tool.

## Decision

1. What an agent reads keeps no imperative step. Steps such as "ask for less memory", "ask for dedicated", "acquire a macos box without shared", "leave gpu out" and "keep the GPU shared" are advice, and `src/core/advice.ts` holds their patterns with the rest. The rule holds for the text this change wrote and for what the patterns find. Older text agents read that holds steps the patterns miss, 110 texts when this was written, is listed in [#1636](https://github.com/ahkohd/bb-box/issues/1636) to be rewritten as facts.
2. From a list of next steps, `factsOnly` keeps only a step that starts with a tool's name or `bb box`, such as "box_status gives its state". Every other step goes.
3. Where a step for people carries a value an agent needs, the refusal's agent version states that value as a fact:
   - A refusal for room in memory, when a box is acquired or resized, says how much memory the box or the resize asks for and the most that fits now, in GiB, as box_acquire and box_resize take it. The backend works out the most memory one box fits with, by its own rules, and gives it on the host's memory limit as `oneBoxFitsMiB`: Tart counts QEMU's 2 GiB for a Windows box, microsandbox counts what a box takes as it starts against the memory available now, and a resize counts the box's own memory. It gives the value only where memory alone refuses the box. bb-box states the fact from that value, the smallest a host gives and the most across hosts, such as "The box asks for 8 GiB memory, and at most 2 GiB fits on build-1 now." Where no backend gives a value, as where a host also refuses the box's cores or its count, an agent reads no memory fact.
   - A shared ios or macos box's refusal to stop, restart, resize, grant, show a desktop, take a size or take a slot says what a box of its own is, such as "An ios box with dedicated: true is a VM of its own, which stops on its own."
   - A GPU refusal says what a value gives, such as "A box with gpu none has no GPU." or "A linux-desktop-cpu box has a desktop drawn by the CPU."
   - A refusal that holds a step only a person can take gives agents its facts without it, as Proxmox's memory snapshot refusal leaves out "Set vmstatestorage on the VM".
4. Text written only for agents, the tools' descriptions and parameters, and the bb-box skill state each use as a fact, such as "Left out, the box goes to the first with room" and "`slim: false` turns them on".
5. The patterns leave out facts that read like advice at a glance, such as "prefer-ipv4", "Redirect loop", "Start tries again at" and "and do not have ports".
6. `factsOnly` finds advice by its patterns, so a step that matches none reaches an agent whole. Text that reaches agents, words that people and agents both read from a backend or a device server among them, is written as facts, such as "box_device reboot starts it again." and "It grows with growpart and resize2fs in the box". The patterns check that text; they are not how advice leaves it.

## Consequences

- A refusal written only as steps for people, with no facts and no agent version, leaves an agent "X was refused." and nothing more, such as "Acquiring a box was refused.".
- A step for people that carries a value an agent needs takes an agent's version of its own refusal, written from facts, not filtered from the person's words.
- The memory fact comes only from a backend that gives `oneBoxFitsMiB`. Docker, Proxmox LXC, Proxmox QEMU, microsandbox and Tart give it, and a refusal from another backend has no memory fact.
- Words a device server sends change with the server's version, so a box with an older device server still sends its older words until the new version reaches it.
- A refusal from a backend that has no agent version, such as the waiting words of a shared iOS host's slot model, gives an agent its facts only.
