# 132. The iOS image build installs BB's app itself

Status: Accepted  
Date: 2026-12-13  
Extends: [049](049-a-project-image-is-a-script-on-the-standard-image-and-images-are-rebuilt-when-stale.md) and [063](063-device-boxes.md)

## Context

The iOS Tart image is built on the macOS Tart image by `setup/tart/prepare-ios-image.sh`. Before this change, `prepare-ios-image.sh` accepted `--bb-url` and dropped it, `iosPrepareCommand` in `src/backends/tart/backend.ts` did not pass `--bb-url`, and `setup/tart/ios/record-ios.py` copied `bbApp` from the macOS image's record.

During an image refresh, `refreshImage` checks BB's app in a trial box against both the captured image record and the server's digest. When the server had a newer build of BB's app than the macOS base carried, the iOS image rebuild inherited the older app from its base and failed the trial check.

Under [decision 049](049-a-project-image-is-a-script-on-the-standard-image-and-images-are-rebuilt-when-stale.md), only Linux and Android images are due when BB's app changes, because rebuilding a Linux Docker image for BB's app updates only its last layer. A macOS Tart image rebuild clones and customises a full macOS VM, which is far heavier, so a new build of BB's app does not make a macOS image due. A macOS image picks it up when it is rebuilt after 30 days or for other pins.

## Decision

1. Move the BB app installation from `setup/tart/guest/customize.sh` into one shared script, `setup/tart/guest/install-bb-app.sh`, which both `customize.sh` and `prepare-ios-image.sh` run. The script replaces the install for the server's BB host with the server's build, verified against its SHA-256 header, and after the swap removes every other folder under `$HOME/.bb-machines` (as an image holds no enrolment) so the install leaves only the server's folder.
2. `setup/tart/prepare-image.sh` packs only `guest/customize.sh` and `guest/install-bb-app.sh` into the macOS build VM.
3. Given `--bb-url`, `setup/tart/prepare-ios-image.sh` runs `guest/install-bb-app.sh` in the iOS build VM before `bb-box-check-ios`. Without `--bb-url`, it keeps the macOS base's installed app.
4. `setup/tart/prepare-ios-image.sh` reads `host-artifact.sha256` from the iOS build VM and passes it to `setup/tart/ios/record-ios.py` as `--bb-app`. `record-ios.py` records that digest rather than copying `bbApp` from the macOS image's record.
5. `iosPrepareCommand` passes `--bb-url` when an iOS image rebuild has one.
6. A new build of BB's app does not make a macOS image due, keeping [decision 049](049-a-project-image-is-a-script-on-the-standard-image-and-images-are-rebuilt-when-stale.md) unchanged for macOS.

## Consequences

- Rebuilding the iOS image no longer fails when its macOS base carries an older build of BB's app, including when the macOS base was built against a different BB server URL, because the install leaves only the server's folder.
- macOS images avoid unnecessary full-VM rebuilds after every BB server update.
- Dedicated iOS boxes get the server's current BB app when built with `--bb-url`, while carried shared slots still hold no BB app and receive it from the host helper.
- Running `prepare-ios-image.sh` without `--bb-url` keeps the macOS base's app and still records the digest present in the build VM.
