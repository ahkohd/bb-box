# Settings

BB Box's settings page is where you see whether everything works, set up the places boxes come from, and choose which kinds of box are on offer and how big they are.

To open it, select the gear on the Boxes page, or open BB Box in BB's settings. The Monitor's settings are on it, under Monitor.

![BB Box's settings page](../design/mockups/built/settings-light.png)

The page is an overview. Each backend, each kind and each group of options has a page one step in: select its row to open it. Each page has its own address, so the browser's back and forward buttons, reload and links all work. At the top of each page, **BB Box settings** goes back to the overview.

A switch saves at once, and says **Saved** once BB Box has saved it. If BB Box refuses the change, or someone else's changes keep getting in first, the switch goes back and says why under its row. A form, such as a backend's settings, saves when you select **Save**.

When no backend is on yet, the page starts with the same offer as the Box panel: where one of your BB machines has Docker, **Use Docker on this machine** turns it on and builds the Linux image. See [the Box panel](boxes.md).

## Status

The first line says how many backends are on and ready, how many are off, how many kinds are on offer, and how long ago the backends were checked. A backend is ready only if it passed a check within the hour; an older pass reads 'passed their last check'. **Check all** checks every backend that is on.

When something needs you, a box under the line lists each thing with how to fix it, and **Open** goes to its page. It lists backends that fail their checks or need settings, warm boxes short for want of room, the default kind turned off, and kinds whose backends cannot make them now.

## Backends

A backend is a place boxes come from, such as Proxmox, a pool of your own machines, Docker or Tart on a Mac. Each backend you have is a row. Its switch turns it on or off. A backend that is off makes no new boxes, but boxes it already made keep working.

The row says how the backend is:

| What it says | What it means |
| --- | --- |
| Off | it is set up but turned off |
| Not finished | it was saved off with a setting missing or wrong, and the row names it |
| Not checked yet | it is on, and has no check on record |
| Not checked since it changed | its settings changed after its last check |
| Last check passed | it passed its last check, over an hour ago, and the row says when |
| Ready | it passed a check within the hour |
| Needs attention | a check gave a warning |
| Not working | a check failed, or a setting is wrong |

Docker on one of your BB machines shows as a Docker row with a **BB machine** chip.

### A backend's page

A backend's page has its switch, its health with its last check, and its settings. Each backend needs different settings, which its setup guide explains:

- [Proxmox LXC](../../setup/proxmox-lxc/README.md)
- [Proxmox QEMU](../../setup/proxmox-qemu/README.md)
- [SSH host pool](../../setup/ssh-pool/README.md)
- [Docker](../../setup/docker/README.md), and [Docker in WSL on a Windows PC](../../setup/docker-wsl/README.md)
- [microsandbox](../../setup/microsandbox/README.md)
- [Tart](../../setup/tart/README.md)
- [Hetzner Cloud](hetzner.md), for Docker hosts rented by the hour
- [Namespace](namespace.md), for Macs and Linux machines rented by the minute
- [boat.dev](boat.md), for Linux VMs rented by the second

Every setting is also in the [configuration reference](../reference/configuration.md).

A secret, such as a password or an API token, never shows its value. Its field says whether it is set, and you can replace or clear it.

A backend with NVIDIA cards, Proxmox LXC or Docker, has a GPUs section: boxes per card, whole cards, and the GPU memory a new box needs, then the list of its cards and the boxes on each. Whole cards is a switch, and saves at once; the rest waits for **Save**. These set limits and defaults only, and a lower limit stops nothing that runs. See [GPU boxes](gpu-boxes.md#settings).

Only when named keeps a backend out of unnamed acquires, spares, warm boxes, on-demand desktops and fallbacks. Turn it on when a backend holds scarce machines that should only be used when named explicitly, such as a pool of physical Macs booked outside BB Box. It saves at once. See [backends offered only when named](#backends-offered-only-when-named).

Projects lists your BB projects, each with a switch. While none is on, every project uses the backend, as a new backend does. Turn on the projects a backend is for, such as a work account billed to your employer or a server bought for one project, to keep it for them. Each switch saves at once. See [backends kept for projects](#backends-kept-for-projects).

Kinds lists the kinds the backend can make, each with a switch. While every switch is on, it offers every kind it can, as a new backend does. Turn a kind off to have the next backend in the list make it instead, such as a paid cloud account kept for Macs while Linux comes from your own server. The last kind left on stays on: turn the backend off instead. Each switch saves at once. See [the kinds a backend offers](#the-kinds-a-backend-offers).

A backend with several hosts lists them under Hosts. A new box goes to the first host in the list with room. Each host has its own switch.

A backend with standard images lists them under Images, each with its state and age, and **Try again** on one whose last rebuild failed. **Open the Images page** goes to all of them.

Select **Check** to run the backend's health checks with the settings in the form, without saving them. Each check says what is wrong and how to fix it.

Select **Save**. Changes reach new boxes; boxes already made keep theirs.

### Backends kept for projects

A backend kept for projects serves only threads in those projects:

- A thread in one of them uses the backends kept for its project first, in the order of the backend list, then the backends every project shares. Work boxes go to work's backends before personal ones.
- When those backends are full, the thread's box goes to a shared backend.
- A thread in another project, or in no project, never sees the backend. Its kinds are not listed to that thread, its boxes never go there, and an agent that names it is refused.
- Spare and warm boxes on the backend go only to threads in its projects. Spares are made in the order of the backend list, as before, so put a shared backend first if every thread should have them.
- A fork of a box or a snapshot on the backend goes only to a thread in its projects. You can still fork it as one of your machines.
- You can still make your own machines on any backend.
- A thread's boxes stay its own when it moves to another project, or when you change a backend's projects. They keep running and can still stop, start, shrink and be released. They cannot grow, be restored onto a new guest, be forked there or start a child thread until the thread is in one of the backend's projects again. A New box that BB had not finished setting up is released, and the thread gets a box where its project may go.
- BB Box asks BB for the thread's project each time. If BB cannot say just then, the thread uses only the backends every project shares, and a child thread on a box on a kept backend is refused until BB answers. On a backend every project shares, a child thread starts as before.

`bb box doctor` lists each backend's projects. In a thread, it says only whether each backend serves that thread's project. It warns when none of them is still in BB, as after the projects were deleted: no thread can use that backend until you choose its projects again or let every project use it.

### The kinds a backend offers

A backend's kinds field lists the kinds it offers. Left empty, it offers every kind it can. With a list:

- It makes no box of another kind: not for a thread, a spare, a warm pool, a fork, a project's image or a desktop built on demand. The next backend in the list that offers the kind makes it instead.
- A backend kept for projects still comes first for its projects' threads, but only for the kinds it offers. Linux boxes for those threads come from the next backend.
- A spare already made there of a kind it no longer offers is released, and a backend that offers the kind makes the next one.
- A warm count for a kind it no longer offers is kept but unused, and its warm boxes are released. They come back if the backend offers the kind again.
- A fork of a box of a kind it no longer offers is refused there, as a fork stays on its source's backend. The box itself keeps working. It can stop, start, grow, shrink, be snapshotted, be restored, even onto a new guest, and be released.
- Its builds of projects' images for those kinds are not used or made again, and the night's rebuild leaves its standard images of those kinds. `bb box images build` still rebuilds one by name.

Turning a kind off in the Kinds list above is different: it stops every backend offering it.

Set it on the backend's page, under Kinds, or from a terminal:

```sh
bb box backend set namespace:a --field kinds=macos,macos-desktop,ios
bb box backend set namespace:a --unset kinds
```

A kind the backend cannot make is refused, with the kinds it can. `bb box backend list`, `bb box kinds` and `bb box doctor` show the list, such as "namespace:a offers macos, macos-desktop, ios (set in its kinds field)". In a thread, they show only backends that serve its project.

### Backends offered only when named

Turn on **Only when named** on a backend's page, or run `bb box backend set <id> --only-when-named`, when a backend should only serve acquires that name it in `on` (or `--on`). Clear it with `--no-only-when-named`.

- Unnamed acquires never pick it, even when it is kept for the thread's project in Projects, and even when every other backend is full or refuses.
- Shared iOS and macOS slots, on-demand desktops and the New box thread-machine provider skip it unless named (New box takes no backend name, so it always skips it).
- Spares (for kinds and for projects' images) and warm boxes are not kept on it. Existing spares are released at the next upkeep; warm counts stay saved, unused, until you turn the switch off.
- Acquires that name it still use it, within its Projects list if set. Unlike Projects, Only when named does not shut out threads of other projects that name it.
- Existing boxes stay working and can still grow, be restored onto a new guest, be forked, host child threads and be transferred (still subject to Projects and Kinds).
- `bb box kinds` and `box_list` mark the backend `(only when named)`, and list any kind offered only by such backends as offered only by naming a backend. `bb box doctor` reports each such backend and any paused warm counts.

### Adding a backend

Select **Add backend**. The page lists every kind of backend. Select one to set it up, then **Save and turn on**. If the backend cannot work with these settings, BB Box says what to fix and keeps it off. **Save** keeps it off, so you can finish later. Once it is saved, its own page opens.

Docker, microsandbox, Namespace and boat.dev can have more than one backend each. Docker and microsandbox take one per host. Namespace takes one per workspace, each with its own token and limits: adding Namespace again adds another, with the ID `namespace:2`, and the first keeps the ID `namespace`. boat.dev takes one per account in the same way, each with its own API key, Most boxes and auto-stop, as `boat:2`, and the first keeps the ID `boat`. See [several Namespace workspaces](namespace.md#several-workspaces) and [several boat.dev accounts](boat.md#several-accounts).

The same page lists **Docker on your BB machines** first: your own BB machines that run Docker, such as a PC with WSL. BB Box can make boxes there. A box on such a machine is a container with full access to the machine, so BB Box uses none of these machines until you select **Add**. Then the machine's Docker is a backend like the others, with a **BB machine** chip: its row and page say whether it hosts boxes, its image build, and whether it is offline in BB. A machine whose Docker does not work says **Cannot host boxes**, why, and how to fix it when BB Box knows, such as the command that adds BB's user to the docker group; fix it, then select **Check again**. One line names the machines with no Docker. Turning the backend off keeps it, as for any backend; **Remove backend…** in its menu removes it. A server you rent from a cloud provider can be one of these machines: see [a cloud server as a Docker host](cloud-docker-host.md).

## Kinds

A kind is a type of box, such as a Linux desktop. A kind is offered when it is on and a backend that is on makes it.

Each kind is a row with a switch, in one list: Linux kinds first, then macOS and iOS, then Windows and Android. The row gives the kind's default size, how many backends make it, and how many warm and spare boxes it keeps. Kinds that are off, and kinds no backend you have makes, are folded into one line at the end. A kind you turn off stays where it is, dimmed, until you leave the settings.

The default kind's switch stays on. To turn it off, choose another default first: **Choose another default** on its page, or **Change the default** above the list, opens the Default kind menu.

Select a kind's row to open its page. **Make default** makes it the default at once. The rest is one form, saved with **Save**:

- Sizes: the cores, memory and disk of Small, Medium and Large, and the Largest a custom size can ask for. An empty disk keeps the size the image comes with.
- Default: the size a box gets when no one says.
- Where it runs: each backend that makes the kind, in the order a new box tries them, with whether it makes it now. Where a backend keeps warm boxes of the kind, **Warm** sets how many wait ready there, so a new box is ready at once. Other backends say why they keep none: most make each box when a thread asks, and shared iOS hosts keep slots ready instead.
- Spares to keep: ready boxes that are already BB machines and belong to no thread, so a thread can have one at once. See [spare boxes](spares.md).

The Linux and Linux desktop kinds, where a backend has cards, have **GPU when not asked for**: None, Shared or Whole card. It is a menu that saves at once, apart from the form. See [GPU boxes](gpu-boxes.md#settings).

The kinds and their shipped sizes are in [kinds and sizes](../reference/kinds.md).

## Options

### Boxes

- Default kind: the kind a thread gets when it does not say.
- Boxes per thread: the most boxes a thread can have at once. 0 means no limit. It saves when you leave the field.
- Boxes join BB as machines: when on, each box joins BB as a machine, so the thread's commands and terminals can use it, with the thread's access.
- Linux desktops as video: a Linux desktop drawn by the CPU, X11 or Wayland, shows as video, with **Show as VNC** under **Display** in the viewer's menu to go back. See [video](desktops.md#video). On unless you turn it off.
- Files for every box: files you choose, put into the home folder of every Linux and macOS box. See [files for every box](files.md#files-for-every-box).

### Variables

Commands in a box get every variable BB has for them, Git access (`GH_TOKEN` and the four `GIT_*` identity names) included. The **Variables** page narrows that. It has a card for **Every box** and one for each BB project, Personal included. Each card takes one choice:

| Choice | What passes | A variable added in BB later |
| --- | --- | --- |
| **All** | Every variable but the ones you switch off | Passes |
| **Only listed** | The ones you switch on. In the panel, it starts with the five Git names on | Does not pass |
| **None** | No BB variable, the Git names included | Does not pass |
| **Same as every box** (projects only, the default) | What the card for every box says | As there |

A project's choice replaces the one for every box; it adds nothing to it. Spares and boxes with no project follow the card for every box. Your own machines, including while transferred to a thread, are not filtered and keep every name.

The page shows names only; BB Box never reads, shows or logs values. A listed name that BB no longer has shows with **Remove**. Each change saves at once and rewrites the env files of ready boxes immediately. A claimed spare and a transferred box have their project's names before the first command.

If BB Box cannot read a stored choice, the boxes it covers get none of BB's variables, and the page says so.

You can also view and change the choices from a terminal:

```sh
bb box variables list
bb box variables list --project "Project A"
bb box variables set --every-box --all --except API_KEY,NPM_TOKEN
bb box variables set --project "Project A" --only GH_TOKEN,API_KEY
bb box variables set --project "Project A" --none
bb box variables set --project "Project A" --follow
```

Limits:

- This keeps values out of printed environments; it is not a wall, as a process of the same user can read BB's own processes in the box.
- A thread that runs on the box, and BB's terminals there, get their variables from BB, not from this setting.
- A thread's commands on a user's machine transferred to it see all of BB's machine-wide variables.
- A variable set in BB for one project reaches a box only while a thread of that project runs there.
- A variable added in BB can take about a minute to reach boxes, as BB Box keeps the list of names for 60 seconds.
- A shell already open keeps its values until it reads the env file again.
- A command that cannot write a box's env file, as on a full disk, still has its variables and says so in one line. New shells in the box read no old values from the file where BB Box can remove it, and get the current ones once a command or a sweep writes it.
- A stopped spare that a thread claims gets its names as it starts.
- A box that is busy, starting or handed to another thread while you save gets its new env file with its next command, or within about 3 minutes.
- While BB does not answer for its variable names, a changed choice reaches a box's commands at once, but its env file only with its next command or once BB answers.

### Images

- Rebuild each night: at 03:00 on BB's server, BB Box rebuilds the standard images that are due, so new boxes have current tools and updates. After a BB update, it also refreshes the Linux images with BB's old app within the hour. Setting up Docker from the Box panel, or with `bb box setup docker`, turns it on; otherwise it is off unless you turn it on.
- Standard images: an image that needs you has its own row: one that is due, rebuilding or next in a rebuild, waiting for room, or whose last rebuild failed, with **Try again**. The rest are one row, such as "18 images up to date"; select it to list them, and again to fold them.
- Rebuild now: lists the images that are due and why, and starts the same rebuild at once, one image at a time, showing how far each is. It does not start while a rebuild goes on, and says so. See [images](images.md#standard-images-stay-up-to-date).
- Projects' images: the images projects set with `bb box image set`.

### Snapshots

How many snapshots each box holds, how long Keep keeps one, how full a host's storage may get, a ceiling on paid snapshots for each backend that charges, whether agents may restore their own boxes and memory snapshots, and whether a picture of the screen is kept with each snapshot. The page also says what each backend's snapshots hold and cost. See [snapshots' settings](snapshots.md#settings).

### Devices

Each setting here acts at once.

- **iOS video encoding**: Automatic uses a Mac's hardware encoder, and software where it has none or its encoder fails. Hardware only and Software only are for testing one of them. A box takes a change when its device server is next delivered.
- **Share each Mac's encoder fairly**: the person in control of a device streams at full size first; recordings, other viewers and agents share what is left, at a lower size. Off, every shared iOS stream is capped at two thirds.
- **Set on other pages**: each backend's shared iOS hosts, and each device kind's spares. Spares of device boxes are off unless you set a number on the kind's page, as each waits with its device booted and its memory saved to disk. See [spares](spares.md#spares-of-device-boxes).
- **Test device**: Linux and macOS boxes offer a test card in place of a phone, to check the device path without a simulator or emulator.

### Network

Network is for machines BB Box rents and makes, such as Namespace Macs, when BB's server is on a Tailscale tailnet. Each such machine must join the tailnet to reach BB.

- **No: BB is reached without one**: machines join no tailnet. Choose this when BB is reached through bb connect or a public address.
- **Yes, with a Tailscale OAuth client**: BB Box makes a single-use, pre-approved key for each machine with the OAuth client, and the machine leaves the tailnet when its box goes. Give the client's ID and secret, and the tags machines join with. Leave **Tags** empty for `tag:bb-box`. The client needs the `auth_keys` scope with those tags, and `devices:core` so BB Box can remove machines that went without leaving.

The client's ID and secret are kept secret: the page shows only whether each is set, with **Set** or **Replace**. The choice, the tags and the client are saved together, with **Save** or Enter. If BB Box refuses the save, for example because the secret is missing, nothing is saved: your changes stay, and the reason is under the field it names. Choosing **No** and saving deletes the saved client. See [joining cloud machines to your tailnet](tailnet.md) for making the client.

### Monitor

The Monitor's machine status in BB's sidebar, how often it refreshes, background monitoring, pressure notifications, and whether BB Box keeps each box's history. If box history's file ever fills, a line here says so. Machine status also has its switch on the overview's row. When you turn it on or off, the sidebar changes when BB next loads: select **Reload BB now**.

### Configuration

The configuration's revision, and the `bb box config` commands that show and change it from a terminal.

After a downgrade, a backend key written by a newer version is kept unchanged and reported as a warning saying it is kept, not used, and that a newer version may have written it. It does not stop saves, and upgrading again reads it as its own setting. To remove a stored unknown field (plain or secret), run `bb box backend set <id> --unset <key>`, or `bb box backend host set <id> <host> --unset <key>` for a host field. To remove an unknown key on the backend or host object itself, export the file, edit it, and run `bb box config apply`. `bb box config show --json` prints a kept plain value (a stored unknown secret shows only `{ "set": true }`); plain `bb box config show` hides its value. New or changed unknown keys stay refused.

### Your machines

Your machines are on the Boxes page, under Machines. This row opens that tab. See [your machines](boxes.md#your-machines).

## When someone else saves first

If someone saves the settings while you are changing a form, BB Box reloads the page and asks you to make your change again. The form keeps what you typed. A switch tries again by itself, up to 3 times.

## From the command line

You can see and change the same settings from a terminal. `bb box backend add`, `bb box backend set` and `bb box backend remove` change a backend, and `bb box backend set <id> --projects "Work, Client"` keeps one for projects by name, or for every project again with `--projects ""`. `bb box backend set <id> --field kinds=macos,ios` sets the kinds it offers, and `--unset kinds` gives it every kind again. `bb box backend set <id> --only-when-named` keeps unnamed acquires, spares, warm boxes and fallbacks off it, and `--no-only-when-named` turns that back off. `bb box kind set` a kind, and `bb box option set` the options under Options. Each makes one checked save, as the page does: it is refused for the same reasons, and it says what it changed and how the backend's checks went. `bb box config show` prints the whole configuration, and `bb box config apply` saves a whole file. `bb box doctor` runs every health check. See the [command-line reference](../reference/cli.md) and [health checks](../reference/checks.md).

To have an agent set bb-box up for you, ask it in a thread, such as "set up Docker boxes here". bb-box gives agents the `bb-box-setup` skill, which says what to ask you, which scripts to run where, how to take a secret from you without seeing it, and how to prove it worked with a first box.
