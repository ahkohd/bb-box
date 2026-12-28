# Decision records

Each record gives the context, the decision and its consequences, as they
were when it was made. A decision that changes gets a new record, and the
old one says which parts the new one supersedes or extends. "Now" says
which records still stand as written. The current design as a whole is in
[the architecture](../architecture.md).

| | Decision | Now |
| --- | --- | --- |
| [001](001-provider-agnostic-core.md) | The core does not care who the provider is | Current |
| [002](002-bb-is-the-coordinator.md) | BB is the coordinator | Current |
| [003](003-boxes-live-until-released.md) | Boxes live until their thread ends or they are released | Current |
| [004](004-acquire-and-release.md) | Acquire and release, for virtual and real machines | Current |
| [005](005-linux-boxes-on-proxmox-lxc.md) | The first backend runs Linux boxes as unprivileged LXC containers on Proxmox VE | Current |
| [006](006-gpu-desktop-on-xorg.md) | The Linux GPU desktop runs Xorg with NVIDIA's driver, streamed by x0vncserver | Partly superseded by 021 |
| [007](007-desktop-stream-is-a-typed-transport.md) | The desktop stream is a typed transport, relayed through the plugin | Partly superseded by 011 and 056 |
| [008](008-shared-control.md) | You and the agent share one desktop, with one controller at a time | Partly superseded by 015, 038 and 045 |
| [009](009-conformance-suite-and-doctor.md) | A conformance suite and a doctor check for every backend | Partly superseded by 016 |
| [010](010-publishable-by-default.md) | The repository is publishable at all times | Current |
| [011](011-interface-v1.md) | Interface v1: shared kinds, routes and displays | Partly superseded by 012, 015, 016 and 028 |
| [012](012-offers-may-add-features.md) | A kind names what it promises, and offers may add features | Partly superseded by 027 and 041 |
| [013](013-docker-boxes-run-unprivileged.md) | Docker boxes run unprivileged, without systemd | Superseded by 031 and 041, but for no systemd and no `dockerHost` |
| [014](014-enrol-through-machine-providers.md) | Boxes enrol through BB's machine provider API, when claimed | Partly superseded by 032 |
| [015](015-computer-use-through-cua-driver.md) | Computer use drives a pinned Cua Driver through bb-box's own tools | Partly superseded by 022 and 039 |
| [016](016-changes-from-building-v1.md) | Changes from building Interface v1: jump hosts, first keys, setup, stale releases, facts | Current |
| [017](017-boxes-clear-bb-daemon-state-at-boot.md) | Boxes clear BB's daemon lock and PID file at boot | Current |
| [018](018-guests-name-their-install-and-box.md) | Guests name their install and their box, and backends check both before acting | Current |
| [019](019-lost-records-are-restored-from-guests.md) | The sweep restores lost records, and only BB ends a thread | Partly superseded by 025 |
| [020](020-control-belongs-to-a-viewer.md) | Control belongs to one viewer, and a GPU desktop is retried on another GPU | Partly superseded by 043 |
| [021](021-desktop-resize-through-the-backend.md) | A desktop whose VNC server cannot resize is resized by its backend | Current |
| [022](022-references-follow-renames-not-rows.md) | A reference follows its element through a rename, not into another row | Partly superseded by 023 |
| [023](023-a-reference-follows-its-element-through-its-own-rename.md) | A reference follows its element through its own rename | Partly superseded by 024 |
| [024](024-an-element-renamed-out-of-sight-is-refused-once.md) | An action on an element renamed out of sight is refused once | Current |
| [025](025-a-restored-box-enrols-again.md) | A restored box enrols again, keyed by its box ID | Partly superseded by 026 |
| [026](026-a-restored-box-enrols-once-it-answers.md) | A restored box enrols once it answers | Current |
| [027](027-a-kind-says-when-it-has-a-desktop.md) | A kind says when it has a desktop, and a plain box has no qualifier | Partly superseded by 029 and 041 |
| [028](028-a-box-size-is-chosen-when-it-is-made.md) | A box's size is chosen when it is made, from presets per kind | Current |
| [029](029-configuration-is-one-checked-document.md) | Configuration is one checked document in bb-box's storage, set through its page and CLI | Current |
| [030](030-a-mac-runs-desktop-commands-through-launchctl-asuser.md) | A Mac runs desktop commands through `launchctl asuser` | Current |
| [031](031-docker-boxes-are-reached-through-docker-exec.md) | Docker boxes are reached through `docker exec` | Current |
| [032](032-spare-boxes-are-enrolled-ahead.md) | Spare boxes are enrolled ahead, and BB shows them until claimed | Current |
| [033](033-a-thread-can-start-on-a-new-box.md) | A thread can start on a new box, from BB's new-thread screen | Partly superseded by 034 |
| [034](034-a-working-thread-holds-its-box.md) | A box a thread is working on is released or stopped only when forced | Current |
| [035](035-a-terminal-has-its-pty-on-bbs-server.md) | A box's terminal has its PTY on BB's server, and the plugin keeps the shell | Current |
| [036](036-your-machines-are-boxes-you-own.md) | Your machines are boxes you own, kept as BB machines | Current; extended by 153 on a removal in BB |
| [037](037-a-panel-keeps-a-boxs-desktop-and-terminal.md) | A panel keeps a box's desktop and terminal across tab switches | Current |
| [038](038-the-agent-can-take-control-back.md) | The agent can take control back when asked | Current |
| [039](039-windows-desktops-are-clones-of-a-template-that-is-not-generalized.md) | Windows desktops are clones of a template that is not generalized | Current; extended by 046, 100 and 110 |
| [040](040-linux-on-arm64-has-kinds-of-its-own.md) | Linux on arm64 has kinds of its own | Partly superseded by 041 |
| [041](041-every-linux-box-has-docker.md) | Every Linux box has Docker, started on first use | Current, but for its check's rule, superseded by 098 |
| [042](042-a-docker-host-can-be-a-bb-machine.md) | A Docker host can be a BB machine, reached through BB | Current |
| [043](043-a-viewer-has-5-s-to-come-back-after-the-box-ends-its-connection.md) | A viewer has 5 s to come back after the box ends its connection | Current |
| [044](044-a-box-can-be-asked-for-on-one-provider.md) | A box can be asked for on one provider | Current |
| [045](045-a-persons-control-lasts-through-a-restart-of-the-plugin.md) | A person's control lasts through a restart of the plugin | Current |
| [046](046-windows-on-a-mac-runs-in-qemu-in-the-tart-backend.md) | Windows on a Mac runs in QEMU, in the Tart backend | Current |
| [047](047-a-physical-mac-is-an-ssh-pool-machine-lent-with-a-new-user-at-its-console.md) | A physical Mac is an SSH pool machine, lent with a new user at its console | Current; a real Mac's live check is to come; extended by 144 |
| [048](048-a-wayland-desktop-is-sway-with-floating-windows-streamed-by-wayvnc.md) | A Wayland desktop is Sway with floating windows, streamed by wayvnc | Current |
| [049](049-a-project-image-is-a-script-on-the-standard-image-and-images-are-rebuilt-when-stale.md) | A project's image is a script on the standard image, and images are rebuilt when stale | Partly superseded by 112 |
| [050](050-a-box-can-join-the-operators-tailnet-as-an-ephemeral-node.md) | A box can join the operator's tailnet as an ephemeral node | Not built yet, but for TUN in Proxmox LXC templates |
| [053](053-microsandbox-runs-light-linux-boxes-as-microvms.md) | microsandbox runs light Linux boxes as microVMs | Current, amended: an option beside Docker, not the default |
| [054](054-windows-images-are-refreshed-in-a-box-of-the-current-build.md) | Windows images are refreshed in a box of the current build | Being built; extended by 110 and 117 |
| [055](055-cloud-boxes-run-on-cloud-hosts-first-and-a-cloud-vm-per-box-later.md) | Cloud boxes run on cloud hosts first, and a cloud VM per box later | Not built yet |
| [056](056-linux-x11-desktops-add-a-selkies-stream-and-rfb-stays-for-the-rest-tuned.md) | Linux X11 desktops add a Selkies stream, and RFB stays for the rest, tuned | Current, amended: video for every viewer, on by default |
| [057](057-linux-boxes-can-be-proxmox-vms-for-their-own-kernel.md) | Linux boxes can be Proxmox VMs, for their own kernel | Proposed |
| [058](058-a-mac-with-sip-off-grants-its-box-users-macos-permissions.md) | A Mac with SIP off grants its box users macOS permissions | Current; extended to Namespace's Macs and macOS 26 by 095; partly superseded by 141, on noting only row keys at claim and deleting only added rows at reset |
| [059](059-agents-record-their-desktop-box-with-box-record.md) | Agents record their desktop box with box_record | Accepted |
| [060](060-every-desktop-streams-as-video-through-one-viewer.md) | Every desktop streams as video through one viewer | Accepted |
| [061](061-a-box-can-be-resized-live-where-its-backend-can-and-restarted-only-when-asked.md) | A box can be resized after it is made, live where its backend can, and restarted only when asked | Accepted |
| [062](062-docker-boxes-are-pinned-to-their-cores-and-see-their-memory-through-lxcfs.md) | Docker boxes are pinned to their cores, and see their memory through LXCFS where the host has it | Accepted |
| [063](063-device-boxes.md) | Device boxes: one iOS Simulator or Android emulator per box, in a frame in the panel, shared with the agent | Accepted; not built yet |
| [064](064-ios-shared-hosts.md) | iOS shared hosts: ios boxes as macOS users with their own device, many to a Mac, on pool Macs, Tart VMs and Namespace Macs | Proposed; decision 14 superseded by 065 |
| [065](065-macs-say-what-they-offer-and-ios-streams-in-software-where-they-must.md) | Macs say what they offer, measured, and iOS streams in software where a Mac has no encoder | Proposed |
| [066](066-the-monitor-is-beacon-moved-into-bb-box.md) | The Monitor is Beacon moved into bb-box, and a container is judged by its own cgroup | Accepted |
| [067](067-settings-page.md) | The settings page is an overview, with a page one step in for each backend, kind and option | Accepted; built |
| [068](068-boat-backend.md) | A boat.dev box is a sandbox forked from a template sandbox, held on a renewed auto-stop and deleted on release | Proposed; being built; its power for a failed sandbox superseded by 114 |
| [069](069-boxes-page.md) | A box has a page of its own, and the Boxes page says how each box is now | Accepted; being built |
| [070](070-snapshots.md) | A box's snapshots are bb-box's own records, taken by each backend's own mechanism, and kept with the box unless the person keeps them | Proposed; not built yet; ZFS restores off is superseded by 086 for Proxmox LXC; G16's condition is superseded by 093 only for what its run proves; a missing rollback task left unknown, and an unanswered rollback request sent again more than once, are superseded by 093; telling the agent to end its turn after asking for a restore's yes is superseded by 126; this month's spend beside each paid ceiling, and its ledger, are superseded by 130 |
| [071](071-gpu-boxes.md) | A GPU is part of a box's size, on any Linux box: none, shared or a whole card, chosen when it is made and changed by Resize | Accepted, with the owner's answers; not built yet; 104 supersedes its rule for incomplete readings |
| [072](072-voxl.md) | voxl streams Linux X11 desktops, beside today's streamers, as an option the owner picks | Withdrawn by the owner; unit V1 removed |
| [073](073-recordings-draw-the-pointer-keys-and-zooms-from-the-event-log.md) | Recordings draw the pointer, keys and zooms from the event log | Accepted; amended 8 November 2026, including Inter and the owner's icons; the still disc and a field too large to zoom are superseded by 079; a zoom before a window has painted, a result that stays until the next step, and two captions for one moment are superseded by 080; still stretches alone where the pointer is drawn, captions that keep their places, the wait before typing into a clicked field and a zoom held until a change elsewhere are superseded by 081; device boxes not yet |
| [074](074-a-box-has-a-files-view.md) | A box has a files view: the box user's own files, in the panel | Accepted; the view itself is superseded by 075 |
| [075](075-the-files-view-is-the-editor-plugins-ui.md) | The files view is the editor plugin's own UI, reading the box | Accepted; creating, renaming and a narrow window are in 076; initial loading and placement are superseded by 077 |
| [076](076-the-files-view-can-create-rename-and-delete.md) | The files view can create, rename and delete, and a narrow window shows one surface | Accepted |
| [077](077-files-draw-one-level-before-walking-names.md) | Files draw one level before walking names; cached reopen and a right-hand tree | Accepted |
| [078](078-files-keep-the-workspace-in-memory.md) | Files keep the workspace in memory across panel switches | Accepted |
| [079](079-a-click-ring-fades-and-a-large-field-zooms-on-its-line.md) | A click ring fades, and a large field zooms on its line | Accepted |
| [080](080-a-window-is-zoomed-once-it-has-painted-and-a-result-fades.md) | A window is zoomed once it has painted, and a result fades | Accepted; a result that fades after 2.5 seconds, and a flat window after a click in its field, are superseded by 081 |
| [081](081-a-recording-is-cut-to-its-actions-and-its-captions-keep-clear.md) | A recording is cut to its actions, and its captions keep clear | Accepted |
| [082](082-docker-snapshots.md) | A Docker snapshot is a paused commit of the box and a copy of its Docker volume, kept on its engine | Accepted; take, list, delete, restore, fork and Keep are built, and a fork holds every service until its check passes; a kept snapshot stays on the engine as it is, with one keep tag after any recovery; a fork of it after the release follows 087; Hetzner Cloud and Namespace take snapshots (items 7 and 8), extended by 089; the conformance suite runs its snapshots live on Docker, locally and over SSH, on both image stores; its release rule for a volume a restore's copy made again is superseded by 095 |
| [083](083-android-devices-boot-cold-after-the-host-restarts.md) | Android snapshots use the existing unsaved marker | Accepted; preserves 063; boot-ID rule withdrawn |
| [084](084-a-take-says-how-long-it-pauses-the-box-before-and-after.md) | A take says how long it pauses the box, before and after | Accepted |
| [085](085-an-image-is-due-when-its-guest-folder-or-build-files-change.md) | An image is due when its guest folder or build files change | Accepted; extends 049 |
| [086](086-proxmox-lxc-boxes-restore-on-zfs-in-zfss-order.md) | Proxmox LXC boxes restore on ZFS in ZFS's order | Accepted; supersedes 070's "ZFS restores ship off" for Proxmox LXC; G16 accepted by the owner as unproved, and run in part in 097, which does not discharge it |
| [087](087-each-namespace-workspace-is-a-backend-that-labels-what-it-makes.md) | Each Namespace workspace is a backend that labels what it makes | Accepted; extends 042's several backends of a type to backends with no host; extended by 094 for tailnet names too long |
| [088](088-a-fork-may-hold-its-gone-sources-address-when-its-provider-gave-it.md) | A fork may hold its gone source's address when its provider gave it | Accepted; extends 070's fork check; partly superseded by 149 on a source that runs on another address |
| [089](089-windows-snapshots-on-tart-copy-a-disk-windows-shut-down.md) | Windows snapshots on Tart copy a disk Windows shut down | Accepted; extends 070 to Windows on Tart; fork and Keep wait for a Windows identity reset; image refreshes keep every build a box, snapshot or restore cut short stands on |
| [090](090-pool-machines-say-whether-they-snapshot.md) | Pool machines say whether they snapshot: home folders where they clone, or an operator's hook | Accepted, unit 1 of 5 built: machines report, and no pool snapshot is taken yet; extends 070 for the SSH host pool |
| [091](091-a-namespace-machine-with-snapshots-lives-while-its-box-has-a-container.md) | A Namespace machine with snapshots lives while its box has a container | Accepted; extends 082 with a release's scope, and Namespace's keep-alive, empty-machine and Docker outage rules |
| [092](092-a-backend-can-be-kept-for-bb-projects.md) | A backend can be kept for BB projects | Accepted; extended by 120 for the kinds a backend offers; partly superseded by 135 on backends used only when named |
| [093](093-each-boat-dev-account-is-a-backend-that-labels-what-it-makes.md) | Each boat.dev account is a backend that labels what it makes | Accepted; follows 087 for boat.dev; extended by 094 for tailnet names too long |
| [094](094-a-tailnet-name-too-long-is-shortened-with-a-code.md) | A tailnet name too long is shortened with a code | Accepted; extends 087 and 093 |
| [095](095-namespaces-macs-grant-macos-permissions-through-the-mac-helper.md) | Namespace's Macs grant macOS permissions through the Mac helper, measured per Mac | Accepted; extends 058; [results](095-results.md) |
| [096](096-a-docker-volume-a-restores-copy-made-again-is-removed-by-its-note.md) | A Docker volume a restore's copy made again is removed by its note | Accepted; supersedes 082's release rule for such a volume |
| [097](097-proxmox-restores-recover-from-a-nodes-restart.md) | Proxmox restores recover from a node's restart | Accepted; G16 run in part on LVM-thin and ZFS, with root's steps where needed; a rollback cut short by its node's restart, or one BB Box cannot be sure of, is not rolled back again: the box is stopped and the restore fails, and the person restores again or releases it; that decision is journalled, and the restore ends only once the box reads as stopped; the final rule run live on LVM-thin, not on ZFS; supersedes 070's missing rollback task left unknown, and its unanswered request sent again more than once; LVM-thin's rollback between its two steps needs root; a power cut can lose a recent undo, with no safe wait or recovery proved |
| [098](098-a-slow-first-docker-start-is-timed-again-from-a-fresh-start.md) | A slow first Docker start is timed again from a fresh start | Accepted; supersedes 041's check rule; [results](098-results.md) |
| [099](099-a-box-with-no-ffmpeg-fit-for-a-clip-gets-a-pinned-build-at-its-first-recording.md) | A box with no ffmpeg fit for a clip gets a pinned build at its first recording | Accepted; extends 059 and 063; [results](099-results.md) |
| [100](100-a-windows-box-users-password-never-expires.md) | A Windows box user's password never expires | Accepted; extends 039, 046 and 054; BB Box repairs a box from an older image as it starts, with one restart |
| [102](102-the-viewer-draws-the-agents-pointer-where-the-desktop-draws-none.md) | The viewer draws the agent's pointer where the desktop draws none | Accepted; extends 060 and 073; extended by 105 for the pointer's shape; Cua Driver's own cursor stays off on Linux (#1040); on Linux only actions by pixels show a pointer, live and in recordings; [results](102-results.md) |
| [103](103-a-mac-measurement-that-does-not-finish-says-not-known-and-never-replaces-one-that-did.md) | A Mac measurement that does not finish says not known, and never replaces one that did | Accepted; extends 065; [results](103-results.md) |
| [104](104-a-card-nvidia-smi-did-not-read-is-not-known-yet-and-blocks-only-itself.md) | A card nvidia-smi did not read is not known yet, and blocks only itself | Accepted; supersedes 071's rule for incomplete readings |
| [105](105-the-live-agent-pointer-changes-shape-by-the-rules-recordings-use.md) | The live agent pointer changes shape by the rules recordings use | Accepted; extends 073 and 102 |
| [106](106-proxmox-guests-wait-for-free-host-memory-and-heavy-vms-boot-one-at-a-time.md) | Proxmox guests wait for free host memory, and heavy VMs boot one at a time | Partly superseded by 134 |
| [107](107-proxmox-qemu-boxes-enable-the-virtio-balloon-device.md) | Proxmox QEMU boxes enable the virtio balloon device | Accepted; extends 106 |
| [108](108-proxmox-lxc-boxes-get-swap-in-proportion-to-their-memory.md) | Proxmox LXC boxes get swap in proportion to their memory | Accepted |
| [109](109-proxmox-lxc-reclaims-idle-page-cache-through-cgroup-memory-reclaim.md) | Proxmox LXC reclaims cold page cache from idle containers through cgroup memory.reclaim | Accepted |
| [110](110-windows-boot-address-runs-at-normal-priority-without-wmi-or-dad.md) | Windows boot address runs at normal priority without WMI or DAD | Accepted; extends 039 and 054 |
| [111](111-a-box-can-change-hands-between-threads-and-your-machines.md) | A box can change hands between threads and your machines | Accepted; extends 036; partly superseded by 119 |
| [112](112-an-image-is-due-12-hours-before-its-interval-ends.md) | An image is due 12 hours before its interval ends | Accepted; partly supersedes 049 |
| [113](113-harness-clis-are-installed-under-the-box-user-in-their-updaters-own-layouts.md) | Harness CLIs are installed under the box user in their updaters' own layouts | Accepted; extends 049 and 054; extended by 124; partly superseded by 125, on the box user's npm prefix |
| [114](114-a-boat-sandbox-that-failed-reads-as-stopped.md) | A boat.dev sandbox that failed reads as stopped | Accepted; supersedes 068's `unknown` power for boat's `error` state |
| [115](115-box-stats-come-from-a-lasting-roll-up-of-the-box-log.md) | Box stats come from a lasting roll-up of the box log | Accepted; extends 069 and 111; extended by 118 and 127; partly superseded by 129, on cost, stretches while stopped and the lines under the stats; first build in [115 results](115-results.md) |
| [116](116-failed-and-gone-boxes-go-an-hour-after-they-end.md) | Failed and gone boxes go an hour after they end | Accepted; extends 069 and 115 |
| [117](117-a-refreshed-windows-image-removes-superseded-components.md) | A refreshed Windows image removes superseded components | Accepted; extends 054 |
| [118](118-charges-not-shared-to-any-box-are-shown-by-backend-apart-from-the-holders.md) | Charges not shared to any box are shown by backend, apart from the holders | Accepted; extends 115; partly superseded by 129, on everything but filling a life's backend from its events; built in [118 results](118-results.md) |
| [119](119-what-an-agent-reads-about-a-transfer-says-what-is-and-what-is-refused.md) | What an agent reads about a transfer says what is, and what is refused | Accepted; partly supersedes 111; extended to every tool by 126 |
| [120](120-a-backend-can-offer-only-some-of-its-kinds.md) | A backend can offer only some of its kinds | Accepted; extends 092 |
| [121](121-hetzner-cloud-labels-all-it-makes-and-reports-what-carries-no-label.md) | Hetzner Cloud labels all it makes and reports what carries no label | Accepted; extends 055 and 123 |
| [122](122-the-image-lock-ends-with-its-run-and-a-run-spares-live-single-builds.md) | The image lock ends with its run, and a run spares live single builds | Accepted; extends 049 |
| [123](123-hetzner-cloud-backs-off-at-the-account-limit-and-builds-host-images-only-when-wanted.md) | Hetzner Cloud backs off at the account's limit and builds host images only when wanted | Accepted; extends 055 |
| [124](124-existing-boxes-move-their-harness-clis-in-place-when-a-person-asks.md) | Existing boxes move their harness CLIs in place when a person asks | Accepted; extends 113; extended by 125; [results](124-results.md) |
| [125](125-the-box-users-npm-global-packages-have-a-folder-of-their-own.md) | The box user's npm global packages have a folder of their own | Accepted; partly supersedes 113; extends 124; [results](125-results.md) |
| [126](126-what-an-agent-reads-states-facts-and-pointers-not-advice.md) | What an agent reads states facts and pointers, not advice | Accepted; extends 119; partly supersedes 070; partly superseded by 128, on the steps `factsOnly` keeps |
| [127](127-box-stats-count-a-transfer-for-its-giver-and-fill-an-os-only-from-what-is-declared.md) | Box stats count a transfer for its giver, and fill an OS only from what is recorded or declared | Accepted; extends 115; partly superseded by 129, point 5, on when the line on complete counts shows |
| [128](128-what-an-agent-reads-keeps-no-imperative-step.md) | What an agent reads keeps no imperative step | Accepted; partly supersedes 126 |
| [129](129-box-stats-show-no-cost-because-they-could-not-be-accurate.md) | Box stats show no cost, because they could not be accurate | Accepted; partly supersedes 115, 118 and 127 |
| [130](130-bb-box-shows-a-price-only-where-it-is-accurate.md) | BB Box shows a price only where it is accurate | Accepted; partly supersedes 070 |
| [131](131-box-stats-count-ios-and-android-boxes-as-their-own-os.md) | Box stats count iOS and Android boxes as their own OS | Accepted; extends 115 and 127 |
| [132](132-the-ios-image-build-installs-bbs-app-itself.md) | The iOS image build installs BB's app itself | Accepted; extends 049 and 063 |
| [133](133-simulator-preferences-shmem-is-shared-with-the-developer-group.md) | Simulator preferences shared memory is shared with the developer group | Accepted; extends 064 |
| [134](134-low-free-swap-holds-a-proxmox-start-only-with-another-sign-of-pressure.md) | Low free swap holds a Proxmox start only with another sign of pressure | Accepted; partly supersedes 106 |
| [135](135-a-backend-can-be-offered-only-when-named.md) | A backend can be offered only when named | Accepted; extends 092 and 120; partly supersedes 092 on backends used only when named |
| [136](136-nested-bubblewrap-on-docker-uses-two-explicit-profiles.md) | Nested Bubblewrap on Docker uses two explicit profiles | Proposed; extends 041 and 042; partly superseded by 137 on probe container removal |
| [137](137-docker-doctor-probes-remove-by-name-and-expire-by-daemon-time.md) | Docker doctor probes are removed by name and expired leftovers by daemon time | Accepted; partly supersedes 136 on probe container removal; partly superseded by 140 on when doctor removes leftover probes |
| [138](138-a-backend-can-come-from-another-plugin.md) | A backend can come from another plugin | Accepted |
| [139](139-a-boxs-env-file-keeps-a-threads-own-bb-thread-id.md) | A box's env file keeps a thread's own BB_THREAD_ID | Accepted; its env-file stamp is extended by 142 |
| [140](140-docker-doctor-removes-leftover-probes-after-required-checks.md) | Docker doctor removes expired leftover probes after required checks | Accepted; partly supersedes 137 on when doctor removes leftover probes |
| [141](141-a-pool-mac-restores-its-system-privacy-grants-and-reports-missing-ones.md) | A pool Mac restores its system privacy grants and reports missing ones | Accepted; extends 047 and 058; partly supersedes 058, on noting only row keys at claim and deleting only added rows at reset |
| [142](142-a-boxs-env-file-tracks-the-variable-names-bb-gives-it.md) | A box's env file tracks the variable names BB gives it | Accepted; extends 139; points 1, 3 and 4 partly superseded by 143; points 1 and 6 partly superseded by 155 |
| [143](143-the-access-holder-holds-only-fresh-listed-names-and-wins-over-workers.md) | The access holder holds only fresh listed names and wins over workers | Accepted; extends and partly supersedes 142; partly superseded by 155 on which listed names pass per project |
| [144](144-a-pool-mac-restarts-after-a-number-of-boxes.md) | A pool Mac restarts after a number of boxes | Accepted; extends 047 |
| [145](145-file-reads-omit-the-stderr-end-mark-and-jobs-send-only-what-is-kept.md) | File reads omit the stderr end mark and jobs send only what is kept | Accepted; [results](145-results.md) |
| [146](146-a-docker-box-can-keep-its-home-in-a-volume-and-be-rebuilt-on-a-new-image.md) | A Docker box can keep its home in a volume and be rebuilt on a new image | Proposed; extends 041, 113, 125 and 136; partly superseded by 147 on readiness and rollback, by 148 on a box whose record was lost, by 150 on what a custom image is, and by 152 on reattaching a kept home volume |
| [147](147-a-rebuild-keeps-the-original-until-the-replacement-is-checked.md) | A rebuild keeps the original until the replacement is checked | Proposed; partly supersedes 146 on readiness and rollback |
| [148](148-a-box-whose-record-was-lost-keeps-its-home.md) | A box whose record was lost keeps its home | Accepted; partly supersedes 146 on the release of a box whose record was lost |
| [149](149-a-fork-may-hold-the-address-its-running-source-moved-from.md) | A fork may hold the address its running source moved from | Accepted; partly supersedes 088 on a source that runs on another address |
| [150](150-a-standard-image-under-another-name-stays-bb-boxs.md) | A standard image under another name stays BB Box's | Accepted; partly supersedes 146 on what a custom image is; [results](150-results.md) |
| [151](151-stored-unknown-backend-keys-are-kept-and-warn.md) | Stored unknown backend keys are kept and warn | Accepted; extends 029 |
| [152](152-a-kept-home-volume-attaches-to-a-new-machine-with-a-new-box-id.md) | A kept home volume attaches to a new machine with a new box ID | Accepted; extends 146, 147 and 148; partly supersedes 146 on keeping a removed home volume unattached; [results](152-results.md) |
| [153](153-bb-box-releases-a-joining-machine-only-when-a-person-removed-it.md) | BB Box releases a joining machine only when a person removed it | Accepted; extends 036 |
| [154](154-server-join-faults-retry-and-image-spares-back-off-by-fault.md) | Server join faults retry without blaming the box, and image spares back off by fault | Accepted; extends 032, 049 and 153 |
| [155](155-a-boxs-commands-get-only-the-variables-named-for-its-project.md) | A box's commands get only the variables named for its project | Superseded by 158 |
| [156](156-a-box-whose-start-failed-is-ready-only-once-it-answers.md) | A box whose start failed is ready only once it answers | Accepted; extends 069 and 126 |
| [157](157-linux-vm-templates-disable-kvm-async-page-faults.md) | Linux VM templates disable KVM async page faults and stay halted on panic | Accepted; extends 057; [results](157-results.md) |
| [158](158-a-boxs-commands-get-every-variable-unless-a-person-chooses.md) | A box's commands get every variable BB has unless a person chooses otherwise | Accepted; supersedes 155; partly supersedes 142 and 143 on which names pass; partly superseded by 159 on a failed write |
| [159](159-a-command-loads-its-variables-from-the-text-it-carries.md) | A command loads its variables from the text it carries | Accepted; partly supersedes 158; [results](159-results.md) |
| [160](160-windows-stdin-reads-exact-bytes-without-early-eof.md) | Windows stdin transfers read exact bytes without early EOF | Accepted; [results](160-results.md) |
