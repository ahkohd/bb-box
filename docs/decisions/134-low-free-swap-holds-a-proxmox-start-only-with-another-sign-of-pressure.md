# 134. Low free swap holds a Proxmox start only with another sign of pressure

Status: Accepted  
Date: 2026-12-17  
Partly supersedes: [106](106-proxmox-guests-wait-for-free-host-memory-and-heavy-vms-boot-one-at-a-time.md), on when low free swap holds a start

## Context

Decision 106 added a free swap check (`start-swap-free-mib`, default 2048 MiB, capped at 5% of total swap) to the Proxmox start gate because a node can thrash while `MemAvailable` still looks large.

On 17 December 2026, a Proxmox VE 9 node with 251 GiB of memory had 26.6 GiB of available memory (against a 16 GiB start memory margin), 339 MiB of 72 GiB swap free (an 8 GB disk and two 32 GB zram devices), and memory stalls (`pressurememorysome`) at 0.7% against a 5% limit. Six boxes waited with `"Waiting for memory on the node: free swap 1 MiB, needs at least 2 GiB."`, read at a moment when free swap had fallen to 1 MiB, even though RAM was free and nothing was thrashing. The swap held cold pages of long-running guests, which do not need to come back to start a new guest, so full swap alone does not show that the node cannot take one.

Where Proxmox VE 9 records memory stalls, the stall check already catches thrashing directly. On Proxmox VE 8, or when no usable stall reading exists, low free swap remains the only signal beyond `MemAvailable`.

## Decision

1. When a usable memory stall reading exists (Proxmox VE 9, `start-memory-pressure-percent` above 0, and a fresh reading under 3 minutes old), low free swap no longer holds a Proxmox guest start on its own. It holds only together with another sign of pressure: available memory minus held recent starts under the guest's memory plus the effective `start-memory-margin-mib`, or memory stalls strictly over `start-memory-pressure-percent`.
2. When no usable memory stall reading exists (Proxmox VE 8 with no stall series, `start-memory-pressure-percent` set to 0, a stale reading over 3 minutes old, or an `rrddata` read error with no fresh cached reading), keep decision 106's rule: low free swap holds the start on its own.
3. One evaluation function in `src/backends/proxmox/start-gate.ts` decides which signs hold a start for `canStartNow`, the waiter loop, and the words. Waiting messages and timeout errors name every sign that held the start: when available memory is short and swap is also low (or stalls are also over the limit), all holding signs appear together.
4. `proxmox.memory` in `bb box doctor` warns that new starts will wait for low free swap only when swap would hold a start under rules 1 and 2: with no usable stall reading, with memory stalls over the limit, or with available memory below the effective margin. When free swap is below the floor while stalls are within the limit and available memory is at or above the margin, the note says swap is below the floor but does not hold starts while memory stalls are within the limit and available memory covers the guest plus the start memory margin, and gives no warning. The doctor checks the margin alone, as it does not know the next guest's size.
5. Where a usable stall reading exists, the words people read after a timeout do not offer the free swap limit as a fix, because lowering it alone does not let a held start through.

## Consequences

- Nodes with cold swapped pages, available RAM above the margin, and low memory stalls continue starting guests instead of stalling indefinitely.
- Proxmox VE 8 nodes, and Proxmox VE 9 nodes whose stall series is turned off, stale, or failing, retain the swap-floor safeguard on its own.
- People and agents see every contributing sign in waiting progress, timeout refusals, and `bb box doctor`.
