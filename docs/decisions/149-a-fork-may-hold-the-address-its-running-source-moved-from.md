# 149: A fork may hold the address its running source moved from

Status: accepted, 25 December 2026. Partly supersedes [088](088-a-fork-may-hold-its-gone-sources-address-when-its-provider-gave-it.md) on a source that runs on another address now.

## Context

Docker gives a container an address at each start, the lowest free one. A box
that stops can start again on another address, and its old one goes to the next
container. BB Box recorded a Docker box's address when it made the box and
never again. So the address it showed went stale, and a fork that Docker gave
the old address was refused, as 088 accepts such a fork only when its source is
gone. The source ran on another address by then, and nothing was sent to it on
the old one.

## Decision

- A start of a Docker box reads the address the container has then, and core
  records it. The sweep records the address Docker lists for a running box, so a
  start outside BB Box, as after the Docker host restarts, is seen too. It does
  so only for a backend that says which addresses it gave: Proxmox lists the
  address its settings give, and Tart one it read earlier.
- The fork check takes a running source's address from the provider alone, when
  the provider also says which addresses it gave a guest. An address BB Box
  recorded earlier, for the box or with the snapshot, then counts as let go.
  Before the fork is handed over, core records the address the source has now,
  so its status does not give out the fork's. As in 088, a fork may hold it only
  when the provider says it gave that address to the fork.
- A stopped or paused source still keeps its last address from its forks, as in
  088.

## Consequences

- A fork of a snapshot works after its running source moved to another address.
- Tart and Proxmox do not say what they gave a guest, so nothing changes there.
- Each start of a Docker box reads its container once more.
