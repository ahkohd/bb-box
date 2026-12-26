# Images

Every box starts from an image. A standard image has the system and the tools most work needs. A project's image adds what one project needs, so its boxes start ready for it. BB Box rebuilds the standard Linux, macOS and Windows images as they come due, so they stay up to date.

## Project images

A project's image is the standard image with the project's own setup script run on it. The script runs as root. An optional check then runs as the box user, to make sure the setup worked. Both live in the project's repository, as `.bb/box-setup.sh` and `.bb/box-check.sh`.

A new box for one of the project's threads starts from the project's image, when the image covers that kind of box. You can choose Standard or another project's image instead in the New box form: see [making a box](making-a-box.md#image).

### Getting a project image

Ask an agent to make it. For a Linux box, the New box form offers this when your project has no image: select **Make a box image for this project**.

The agent:

1. Drafts the setup script from the project's own files, such as its devcontainer, Dockerfile and version files.
2. Tries the script in a new box, and fixes it until its checks pass.
3. Commits the scripts to the repository.
4. Sets the project's image.

Setting the image changes every new box of those kinds in the project, so the agent asks you first.

To see a project's images, run `bb box image list` or `bb box image show`. To try a project's image yourself, run `bb box image try <name>`: when the build box fails before the setup script runs, the try ends with the reason it did not finish rather than reporting a failed script check. To remove an image, run `bb box image remove`. See the [command-line reference](../reference/cli.md).

### How a box gets the project's image

At first, the setup script runs as each new box starts, before the box is yours. This adds the script's time to the start.

Once 2 boxes of the image have started on the same backend within 14 days, BB Box builds the image there in the background. The next box then starts from the build, with no wait for the script. While the image is in use, BB Box also keeps one spare of the build on each backend and kind it covers; if that spare fails, BB Box backs off by fault and reports the stage and error in `bb box doctor` (see [when a project image's spare fails](spares.md#when-a-project-images-spare-fails)). An image can also be set to build straight away, or never.

When the script changes, BB Box builds the image again. A build that no box has started from for 30 days is deleted.

If the script fails as a box starts, the box shows 'Failed', and says the script failed and why.

To see which image a box has, run `bb box status` for the box. It says, for example, 'rust-tools, built 2 October', or 'its script ran as the box started, in 40 s'.

## Standard images stay up to date

With **Rebuild each night** on, on the Images page of [settings](settings.md#images), BB Box runs the rebuilds at 03:00 on BB's server. A BB update starts one sooner: when BB's server gives another build of BB's app than the Linux images have, BB Box refreshes those images within the hour, and leaves the rest for the night. Meanwhile `bb box doctor` and `bb box images list` say when it starts. To rebuild the due images at once, use **Rebuild now** on the same page: it lists them with why each is due, then shows the rebuild image by image. Setting up Docker from the Box panel, or with `bb box setup docker`, turns it on. Another way to run them is a BB automation: see [rebuild images each night](../../setup/README.md#rebuild-images-each-night). It rebuilds the standard images that are due:

- a Linux image is due after a week
- a macOS image is due after a month
- a Windows image is due after a month
- a Linux or Android image is due when a file it is built from changes: any file in the guest folder its build copies, its backend's build script, or, for Docker and microsandbox, any file that `setup/docker/image-sources` lists. Hidden files count too. Only the `.DS_Store` and `._` files a Mac adds to a copy do not

One run goes at a time. In the same BB Box, `bb box images refresh` joins a run that goes on. **Rebuild now** and **Try again** do not start another run while one goes on, in this BB Box or another, and say which run holds the image lock. Each run holds that lock, and renews it every minute. When BB Box stops or reloads during a run, the run stops and the lock goes within about 6 seconds, so the next run starts at once. The image being rebuilt keeps its old build, and a stop does not count as a failed rebuild: the next run rebuilds it. If BB Box ends without stopping, as when BB's server is killed, its lock counts as ended once it has not been renewed for 5 minutes. The next run then removes the build and trial boxes the ended run left. A run refused while another holds the lock says which run, since when, and when it was last heard from. `bb box doctor` says the same, under **Image run lock**, and so does the Images page.

A single build, `bb box images build <name>`, does not read the image lock, so it runs beside a run, and a run beside it. **Try again** is not a single build: it starts a run of that one image, so it is refused while a run holds the lock, as **Rebuild now** is. A single build keeps a record in the same way as the lock, renewed every minute, and so does not lose its boxes to a run. While any single build goes on, in this BB Box or another, a run leaves the image boxes and builds that earlier runs and builds left. It says so in its result, as a `clean-up: skipped` line, and on the Images page. A later run removes them. A single build not heard from for 5 minutes counts as ended, and the next run with no single build going on removes its boxes. **Image run lock** lists the single builds that go on too. When BB Box stops or reloads during a single build, the build stops, the image keeps its build, and nothing records a failure. The command says the build stopped, and exits 1.

An image counts as due from 12 hours before its week or month is up. A build ends some minutes after the night's run starts, so a Linux image is rebuilt on the seventh night, not the eighth.

A Windows image is refreshed in a box of its current build, which installs Windows' updates and the pinned tools. The build before stays as a rollback until the next refresh succeeds. How to go back to it is in the [Proxmox QEMU](../../setup/proxmox-qemu/README.md#update) and [Tart](../../setup/tart/README.md#update) guides. Proxmox QEMU's Linux images are refreshed the same way, in a box, with the build before kept as a rollback.

A standard image installs Claude Code, Codex and Pi as the box user: Claude Code in `~/.local`, Codex in `~/.codex`, and Pi in npm's own folder, `~/.npm-global`, whose `bin` is on the box user's PATH after `~/.local/bin`. On Windows they go in the matching folders in the user's profile. npm's folder is apart from `~/.local/bin` so that BB counts Claude Code there as its native install, takes its latest version from Claude Code's own releases, and updates it with `claude update` ([125](../decisions/125-the-box-users-npm-global-packages-have-a-folder-of-their-own.md)). Their own updaters, and BB's provider CLI updates, keep them current on a box between rebuilds. So a box can run a newer version than its image's record says. A rebuild moves an older image's copies there, and a new box starts with the versions the image pins.

A box made before that rebuild keeps the copies its image had, owned by root or, on Windows, on the machine's PATH, so BB's updates of them fail there. A Linux box made before npm had its own folder has Pi and npm's prefix in `~/.local`, so BB's update of Claude Code does nothing there. `bb box doctor` names these boxes, your machines first. Move a box's tools without remaking it:

```sh
bb box tools move <box> --check     # says what it would do, and changes nothing
bb box tools move <box>             # a thread's box, in the thread or with --thread <id>
bb box tools move <machine> --machine
bb box tools move --all             # every one of your Linux and Windows machines
```

For each tool, it works like this:

- A tool already in its updater's layout, as when its own updater installed it, stays as it is, at its version.
- On Linux, a Pi in `~/.local` is copied as it is to `~/.npm-global`, at its own version, and npm's prefix and the box user's PATH are set to that folder. When both folders have a Pi, the newer one is kept.
- Any other is installed as the box user from the pins of this BB Box, checked against their SHA-256, as a new image installs it.
- Then the old copy stops shadowing it. On Linux, the links in `/usr/local/bin` into `/opt/bb-box-tools` go, and so does `~/.local/bin/pi`. `/usr/local/bin/pi` then leads to `~/.npm-global/bin/pi`, so a terminal, SSH connection or desktop session that was open before the move still finds Pi. A new one finds it in `~/.npm-global/bin` first. A shell that already ran Pi from `~/.local/bin` remembers that place: run `hash -r` in it, or open a new one. On Windows, the machine PATH's `bb-box-tools` entries go, and the box user's folders go first on the user PATH.
- The old copy is removed once no program runs from it. A Codex or Pi that runs from it keeps running, and the command leaves the copy and says so. Run the command again once that program has ended. A BB daemon that is already running finds Pi in its new folder without a restart.

It stops and restarts nothing, and never touches the tools' settings or sign-ins, in `~/.claude`, `~/.codex` and `~/.pi`. Running it again changes nothing that is done. A move that is stopped part way, as at BB's time limit, says so; run it again to finish it. It took about 25 s on a Linux box and a minute on a Windows one, most of it downloads and npm. It needs root in the box: sudo on Linux. Afterwards, BB's "Update all" and each tool's own updater, run as the box user, update them.

## Tool versions and their pins

Claude Code, Codex, pi, gh and Chrome change often. BB Box pins each one, with the SHA-256 its upstream publishes, in the files under `setup`. Pi's pin is npm's tarball of `@earendil-works/pi-coding-agent`, with its SHA-256, which BB Box takes only once the tarball matches the SHA-512 integrity npm gives for it. What a pin means depends on the image:

- a Linux image's build takes upstream's latest stable release of each, checked against the SHA-256 upstream publishes, and never a version older than the pin. The pin is the oldest version a build takes
- a Windows image, and a Mac in the SSH host pool, install the pinned version as it is

`bb box images versions` shows both, and the versions the standard images carry now, such as "Standard images carry codex 0.175.0 (9 images)". It reads upstream, so it takes a few seconds.

To move the pins, run `npm run pins` in a checkout of BB Box, then review the change with `git diff` and commit it. It rewrites every pin file to upstream's latest stable releases and says what it changed. When at least one tool moves, it also moves the apt snapshot to the day's. It:

- never writes a version older than a pin
- changes nothing, the apt snapshot included, when upstream has nothing newer
- keeps every pin of a tool when upstream lacks one family's file, or its signature does not verify, so Linux, Windows and macOS stay on one version, and exits with an error that names the tool
- keeps Chrome's pins when Google's amd64 and arm64 indexes give different versions, and exits with an error
- signs in to GitHub's API with `GITHUB_TOKEN` or `GH_TOKEN` when one is set, as GitHub allows few requests that are not signed in. `bb box images versions` and nightly rebuilds never sign in

Once new pins are merged and BB Box updated, Windows and Android images are rebuilt with them that night or the next. Windows images install the pins as they are, and Android images carry the Linux tools, so both take each new pin.

To check a digest yourself, download the file its pin names and compare: `curl -fsSL -o file <URL>`, then `sha256sum file`.

## How a rebuild runs

BB Box rebuilds one image at a time, the most needed first, and starts none after 4 hours. Each new build is tried in a box first. It replaces the old one only if the box passes its checks. On Docker, an old image that a container still uses stays untagged until that container is removed, when BB Box's maintenance prunes it; when a Docker host lacks free disk to start a build, `setup/docker/build.sh` prunes build cache unused for 24 hours first and measures again before refusing. A project's image is then built again on the new standard image.

When a rebuild fails, the image's old build stays, and later runs skip the image until something it is built from changes: its pins, BB's app, the versions of the tools it takes, or the program that builds it. A BB Box update that changes how the image is built makes it due again, with no one asking. To try it again sooner, run `bb box images build <name>`.

A rebuild does not fail for a short outage of Ubuntu's package archive. Each step that installs packages through BB Box's helper retries a download the archive did not serve, for at most 10 minutes after the first failure. A slow download is never stopped while it is still arriving. Any other package error, such as a package that does not exist, fails at once with apt's own message.

To see each standard image's age and its last rebuild, run `bb box images list`. `bb box doctor` warns when a rebuild failed, when no nightly run has finished for 8 days, or when a backend's image storage check finds low free disk, leftover build guests or unreadable image state. See [health checks](../reference/checks.md).
