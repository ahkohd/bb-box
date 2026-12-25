# 149: A fork may hold the address its running source moved from

Status: accepted, 25 December 2026. Extends [088](088-a-fork-may-hold-its-gone-sources-address-when-its-provider-gave-it.md).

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
  records it. The sweep records the address a backend lists for a running box,
  so a start outside BB Box, as after the Docker host restarts, is seen too.
- The fork check takes a running source's address from the provider alone, when
  the provider also says which addresses it gave a guest. An address BB Box
  recorded earlier then counts as let go. As in 088, a fork may hold it only
  when the provider says it gave that address to the fork.
- A stopped source still keeps its last address from its forks, as in 088.

## Consequences

- A fork of a snapshot works after its running source moved to another address.
- Tart does not say what it gave a guest, so its check is unchanged.
- Each start of a Docker box reads its container once more.
