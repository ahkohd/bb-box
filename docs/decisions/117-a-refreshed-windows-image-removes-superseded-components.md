# 117. A refreshed Windows image removes superseded components

Status: Accepted  
Date: 2026-12-11  
Extends: [054](054-windows-images-are-refreshed-in-a-box-of-the-current-build.md)

## Context

054 refreshes a Windows image in a box of its current build, so each build carries the last one's disk. 054 expected that disk to grow by what the updates leave, and it did. A refresh of the x86_64 template on 11 December 2026 failed `check.ps1`, which wants at least 20 GB free on C:, with 17.8 GB free on a 64 GiB disk. A box of the build before it, from 28 November, had 22.0 GB free.

On that box, Windows 11 Pro 26300.9974, the space went to:

- **Superseded components.** DISM said the component store held 13.0 GB, 8.7 GB of it backups and superseded components, with 6 packages to reclaim. Windows removes superseded components itself only some weeks after an update, in automatic maintenance, which a refresh never waits for. Each month's cumulative update adds to them.
- **Edge's installers.** Edge and its WebView update themselves in a box, during a refresh too. Their installers leave a copy of each update in `Edge\Temp`, and the updater its downloads in `EdgeUpdate\Download`: 2.9 GB and 0.7 GB, one copy from a 24 November update that every build since had carried.

Growing the disk would also have passed the check, but every Windows box would get the larger disk, and the components would go on adding up each month.

## Decision

`refresh.ps1` removes what boxes do not need before the image is captured:

- **Superseded components**, with `DISM /Online /Cleanup-Image /StartComponentCleanup /ResetBase`, once nothing else waits for a restart. When DISM asks for a restart, with 0x800F082F, 0x800F0806 for operations still pending, or 3010, the refresh restarts the box and runs again, as for an update. A restart the refresh did not cause, such as one an optional feature left pending, gives 0x800F0806. Any other DISM error fails the refresh, with DISM's last lines.
- **Edge's installer copies and downloads**, the contents of `Edge\Temp` and `EdgeUpdate\Download`, once no Edge installer runs: `setup.exe`, or the `MicrosoftEdge_*.exe` package that unpacks it. If one still runs after 10 minutes, the files stay that month and the refresh goes on. An update of Edge, its WebView and EdgeCore took about 12 minutes on an x86_64 box, and Edge then emptied `Edge\Temp` itself. The refresh does not wait for Edge's updater, `MicrosoftEdgeUpdate.exe`: it keeps a process running for good, and a download it loses it makes again at its next check.

The disk stays at 64 GiB.

## Consequences

- On the box of the 28 November build, removing superseded components freed 5.8 GB in 3 minutes 40 seconds. A refresh takes that much longer, or more after a large update.
- `/ResetBase` makes the updates installed so far permanent: a box cannot uninstall one. A box that needs an older Windows starts from a rollback template or a build from the ISO.
- Edge's earlier versions, which Edge removes itself after a restart, and the Copilot app that Edge's updater installs, stay.
