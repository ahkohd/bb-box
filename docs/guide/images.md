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

To see a project's images, run `bb box image list` or `bb box image show`. To remove one, run `bb box image remove`. See the [command-line reference](../reference/cli.md).

### How a box gets the project's image

At first, the setup script runs as each new box starts, before the box is yours. This adds the script's time to the start.

Once 2 boxes of the image have started on the same backend within 14 days, BB Box builds the image there in the background. The next box then starts from the build, with no wait for the script. An image can also be set to build straight away, or never.

When the script changes, BB Box builds the image again. A build that no box has started from for 30 days is deleted.

If the script fails as a box starts, the box shows 'Failed', and says the script failed and why.

To see which image a box has, run `bb box status` for the box. It says, for example, 'rust-tools, built 2 October', or 'its script ran as the box started, in 40 s'.

## Standard images stay up to date

With **Rebuild each night** on, on the Images page of [settings](settings.md#images), BB Box runs the rebuilds at 03:00 on BB's server. A BB update starts one sooner: when BB's server gives another build of BB's app than the Linux images have, BB Box refreshes those images within the hour, and leaves the rest for the night. Meanwhile `bb box doctor` and `bb box images list` say when it starts. To rebuild the due images at once, use **Rebuild now** on the same page: it lists them with why each is due, then shows the rebuild image by image. Setting up Docker from the Box panel, or with `bb box setup docker`, turns it on. Another way to run them is a BB automation: see [rebuild images each night](../../setup/README.md#rebuild-images-each-night). It rebuilds the standard images that are due:

- a Linux image is due after a week
- a macOS image is due after a month
- a Windows image is due after a month
- a Linux or Android image is due when a file it is built from changes: any file in the guest folder its build copies, its backend's build script, or, for Docker and microsandbox, any file that `setup/docker/image-sources` lists. Hidden files count too. Only the `.DS_Store` and `._` files a Mac adds to a copy do not

An image counts as due from 12 hours before its week or month is up. A build ends some minutes after the night's run starts, so a weekly image is rebuilt on the seventh night, not the eighth.

A Windows image is refreshed in a box of its current build, which installs Windows' updates and the pinned tools. The build before stays as a rollback until the next refresh succeeds. How to go back to it is in the [Proxmox QEMU](../../setup/proxmox-qemu/README.md#update) and [Tart](../../setup/tart/README.md#update) guides. Proxmox QEMU's Linux images are refreshed the same way, in a box, with the build before kept as a rollback.

## Tool versions and their pins

Claude Code, Codex, pi, gh and Chrome change often. BB Box pins each one, with the SHA-256 its upstream publishes, in the files under `setup`. What a pin means depends on the image:

- a Linux image's build takes upstream's latest stable release of each, checked against the SHA-256 upstream publishes, and never a version older than the pin. The pin is the oldest version a build takes
- a Windows image, and a Mac in the SSH host pool, install the pinned version as it is

`bb box images versions` shows both, and the versions the standard images carry now, such as "Standard images carry codex 0.175.0 (9 images)". It reads upstream, so it takes a few seconds.

The pins move each week. Every Monday at 04:00 UTC, a GitHub workflow runs `npm run pins`, which rewrites every pin file to upstream's latest stable releases. When at least one tool moves, it also moves the apt snapshot to the day's, so a week in which no tool moved changes nothing. It then runs the tests, and opens or updates one pull request from the branch `pins/weekly`. A person reviews the new versions and digests, and merges it. The workflow rewrites `pins/weekly` each week, so commits added to it by hand are lost.

The repository must let GitHub Actions create pull requests. In its Settings, open Actions, then General, and select "Allow GitHub Actions to create and approve pull requests". Without it, the workflow pushes `pins/weekly` but cannot open the pull request, and fails.

The job that pushes applies the patch, then checks what it changed. Each change must be a change to a regular file at an allowed path, keeping its mode. The allowed paths are the pin files, the apt snapshot and the pages in `docs/reference`. A created or deleted file, a renamed file, a changed mode or a symbolic link is refused. So is a patch that changes nothing. When the check refuses, the job pushes nothing. The job installs gh at the pin in the commit it checked out, not at the pin the patch writes, so it never runs a gh that no one has reviewed. It also refuses a proposal with no title or commit message, and keeps the pull request's title, commit message and body to printable ASCII. It writes `(at)` for `@` and `(hash)` for `#`, so the pull request mentions no one and names no issue. Every action the workflow uses is pinned by its full commit SHA.

After a pins pull request is merged and BB Box updated, Windows and Android images are rebuilt with the new pins that night or the next. So they are rebuilt about weekly, rather than monthly. Windows images install the pins as they are, and Android images carry the Linux tools, so both take each new pin.

To move the pins by hand, run `npm run pins` in a checkout of BB Box. It says what it changed. It:

- never writes a version older than a pin
- changes nothing when upstream has nothing newer
- keeps every pin of a tool when upstream lacks one family's file, or its signature does not verify, so Linux, Windows and macOS stay on one version, and exits with an error that names the tool
- keeps Chrome's pins when Google's amd64 and arm64 indexes give different versions, and exits with an error
- signs in to GitHub's API with `GITHUB_TOKEN` or `GH_TOKEN` when one is set, as GitHub allows few requests that are not signed in. `bb box images versions` and nightly rebuilds never sign in

To check a digest yourself, download the file its pin names and compare: `curl -fsSL -o file <URL>`, then `sha256sum file`.

## How a rebuild runs

BB Box rebuilds one image at a time, the most needed first, and starts none after 4 hours. Each new build is tried in a box first. It replaces the old one only if the box passes its checks. On Docker, an old image that a container still uses stays untagged until that container is removed, when BB Box's maintenance prunes it; when a Docker host lacks free disk to start a build, `setup/docker/build.sh` prunes build cache unused for 24 hours first and measures again before refusing. A project's image is then built again on the new standard image.

When a rebuild fails, the image's old build stays, and later runs skip the image until something it is built from changes: its pins, BB's app, the versions of the tools it takes, or the program that builds it. A BB Box update that changes how the image is built makes it due again, with no one asking. To try it again sooner, run `bb box images build <name>`.

A rebuild does not fail for a short outage of Ubuntu's package archive. Each step that installs packages through BB Box's helper retries a download the archive did not serve, for at most 10 minutes after the first failure. A slow download is never stopped while it is still arriving. Any other package error, such as a package that does not exist, fails at once with apt's own message.

To see each standard image's age and its last rebuild, run `bb box images list`. `bb box doctor` warns when a rebuild failed, when no nightly run has finished for 8 days, or when a backend's image storage check finds low free disk, leftover build guests or unreadable image state. See [health checks](../reference/checks.md).
