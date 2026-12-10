# 112. An image is due 12 hours before its interval ends

Status: Accepted  
Date: 2026-12-10  
Supersedes in part: [049](049-a-project-image-is-a-script-on-the-standard-image-and-images-are-rebuilt-when-stale.md), its rule that a standard image is due once it is past its interval

## Context

Decision 049 made a standard image due once it was older than its interval: 7 days for Linux, 30 days for Windows, macOS and Android. The nightly run starts at 03:00 and builds images one at a time, so each build ends some minutes after the run starts, often 5 to 40 minutes later.

Seven nights on, the next run starts at 03:00 again. An image built at 03:05 is then 6 days, 23 hours and 55 minutes old, short of its interval, so that run skips it. It is rebuilt on the eighth night at the earliest. When that night's run is spent on other images, as when one long build fills the run's 4 hours, the image waits longer still. Linux images went 8 days without a rebuild this way.

## Decision

An image is due when its age plus 12 hours reaches its interval. A Linux image built between 03:00 and 15:00 is due at the 03:00 run 7 days later. The 12 hours are a named constant in `src/plugin/images.ts`.

12 hours is longer than a run may start images (4 hours), so every image a run builds is due 7 nights later, however late in the run it was built. It is short enough that no image is rebuilt more than 12 hours before its interval ends.

## Consequences

- A Linux image is rebuilt on the seventh night, as 049 meant, not the eighth.
- A monthly image may be rebuilt up to 12 hours before its 30 days end.
- An image built by hand between 15:00 and 03:00 is due at the first run at which it is at least 7 days old. That is at most one night later than one built in the morning.
- `bb box images list` says "it is 7 days old, and is rebuilt every 7 days", as an image can be due a little before its interval ends.
