# 131. Box stats count iOS and Android boxes as their own OS

Status: Accepted  
Date: 2026-12-13  
Extends: [115](115-box-stats-come-from-a-lasting-roll-up-of-the-box-log.md) and [127](127-box-stats-count-a-transfer-for-its-giver-and-fill-an-os-only-from-what-is-declared.md)

## Context

An iOS box is an iOS Simulator device on a Mac, and an Android box is an Android emulator on a Linux machine. Box stats recorded each box's OS as the machine it runs on, so they counted iOS boxes under macOS and Android boxes under Linux. A person reading "By OS" could not see how many device boxes they used.

The owner ruled on 12 December 2026 that, in box stats, an iOS box counts as iOS and an Android box as Android.

[Decision 127](127-box-stats-count-a-transfer-for-its-giver-and-fill-an-os-only-from-what-is-declared.md) fills a missing OS from the kind, or from a backend whose kinds all run on one OS. boat.dev makes Linux and Android boxes, which all run on Linux.

## Decision

1. Box stats count a box whose kind has a device as that device's platform: `ios` as iOS and `android` as Android. This holds for "By OS" in the Stats view, `--group os`, `--os`, the choices in the JSON and the text.
2. Box stats work this out when they read the box log, from the kind each box's record holds. Older boxes count as iOS or Android too. A record with no kind keeps the OS it holds.
3. The box log keeps the OS of the machine a box runs on. Nothing stored changes, and filling a missing OS still uses the machine's OS, so a boat.dev box with no recorded kind still counts as Linux.

## Consequences

- iOS and Android get their own rows, colours and legend entries in "By OS", and `--os ios` and `--os android` keep only those boxes.
- Every figure for other boxes is unchanged.
- The stored OS means one thing: the machine a box runs on. A reader of the box log that needs the device's platform reads the kind.
