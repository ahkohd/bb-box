# 120. A backend can offer only some of its kinds

Status: Accepted  
Date: 2026-12-11  
Extends: [092](092-a-backend-can-be-kept-for-bb-projects.md)

## Context

A backend kept for projects (092) comes first for its projects' threads, for every kind it can make. A person who keeps a paid cloud account for a project's Macs then gets that project's Linux boxes there too, billed to that account, when Linux should come from a server of their own ([#1587](https://github.com/ahkohd/bb-box/issues/1587)).

The only switch was a kind's own, `bb box kind set <kind> --off`, which stops every backend offering the kind. No backend type had a setting for the kinds it offers.

## Decision

1. **Every backend has one more setting, `kinds`**: the kinds it offers, by their IDs. Left out or empty, it offers every kind its type can make, as before. It sits beside `projects` and `warm`, not among the driver's fields, as the core applies it to every backend type alike and no driver reads it.
2. **It is set with `bb box backend set <id> --field kinds=a,b`**, the form the issue asked for, and cleared with `--unset kinds` or an empty value. `--field` passes the key `kinds` to this setting unless the backend's type has a field of that name. `bb box backend fields` lists it after the driver's fields. On a backend's settings page, Kinds has a switch for each kind its type can make. All on saves no list, so a kind a later release adds is offered too, and the last kind on stays on: a backend offers at least one kind, or is turned off.
3. **A kind its type cannot offer is refused when saved**, with the kinds it can: "Namespace cannot offer linux-arm64 boxes. Namespace can offer macos, macos-desktop, linux, linux-desktop-cpu, linux-desktop-wayland-cpu, ios." The kinds a type can offer are those it makes and those it lends on shared hosts, as Namespace lends ios. It is checked against the type, not what the backend offers just now, so a list does not fail as a host goes down.
4. **The core applies it where it applies a kind's own switch.** A backend's offers, its warm counts and its context's kind settings, its withheld kinds and the desktops built on demand all ask whether the kind is on and the backend's list has it. So acquire, `on`, spares made, forks, warm pools and the kinds listed follow, with no rule of their own. A backend never makes a box of a kind it does not offer, and the next backend in order that offers the kind takes it. A backend kept for projects still comes first for its projects' threads, for the kinds it offers.
5. **Spares already made** on a backend of a kind it no longer offers are released at the next upkeep, and a backend that offers the kind makes the next. No thread could claim them, and they would hold the kind's count.
6. **Warm counts** for a kind a backend no longer offers stay in the configuration, unused: the backend keeps no warm box of it, and releases those it has, as for a kind turned off. They come back if the backend offers the kind again. The doctor says which counts are unused.
7. **Forks** stay on their source's backend, so a fork of a kind the backend no longer offers is refused there. A fork is a new box. The box itself keeps working: it can stop, start, grow, shrink, be snapshotted, be restored in place or onto a new guest, and be released. The list says where new boxes go, and this box is already there and is its thread's. Refusing would leave it unable to grow or to come back from its own snapshots, and the person can release it to move its kind elsewhere. A backend kept for projects (092) refuses growing and a restore onto a new guest to a thread outside its projects, as that setting says who may use the backend. The kinds field says only which new boxes it makes.
8. **Projects' images** are not baked or tried for a kind on a backend that does not offer it, and its builds there are not wanted for spares. The night's rebuild leaves that backend's standard images of the kind, and says so; `bb box images build <name>` still rebuilds one by name. Builds already made stay until the usual clean-up.
9. **What people read** names the setting: `bb box backend list` says "offers macos, macos-desktop, ios (set in its kinds field)", and `bb box kinds` and the doctor say "namespace:a offers macos, macos-desktop, ios (set in its kinds field)." In a thread, they show only backends that serve its project.
10. **What agents read states behaviour only** (119). `box_list` lists "Providers that make only some kinds", each as "Namespace (a) makes only macos, macos-desktop and ios boxes." It does not name the setting or say how to change it. The bb-box skill says the same.

## Consequences

- A person keeps a paid account for a project's Macs, and the project's Linux boxes come from the next backend, with no change to other backends or kinds.
- A list is a choice about each backend, so a kind turned off for every backend still needs its own switch, and a kind a backend's list has can still be off everywhere.
- A backend whose list names only kinds that are off offers nothing. The doctor lists its kinds, and the kinds page shows each kind's switch.
- An existing configuration has no lists, so nothing it did before changes.
