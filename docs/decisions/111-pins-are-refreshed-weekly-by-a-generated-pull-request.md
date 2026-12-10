# 111: Pins are refreshed weekly by a generated pull request

Status: accepted, 10 December 2026. Extends
[049](049-a-project-image-is-a-script-on-the-standard-image-and-images-are-rebuilt-when-stale.md):
a Linux build still follows upstream, and its pins are its floor; and
[054](054-windows-images-are-refreshed-in-a-box-of-the-current-build.md):
the Windows pins move each week, not with BB Box's releases. Supersedes
049's rule that a Linux image is due only once it is more than its
interval old.

## Context

Claude Code, Codex, pi, gh and Chrome change every few days. BB Box pins
each one by version and SHA-256, for each family and architecture, in
several files:

| File | Family | Tools |
| --- | --- | --- |
| `setup/proxmox-lxc/template/pins.json` | Linux x86_64 and arm64 | Claude Code, Codex, pi, gh, and Chrome for the QEMU desktop |
| `setup/proxmox-lxc/template/desktop-pins.tsv` | Linux desktops, x86_64 and arm64 | Chrome |
| `setup/windows/pins.json` | Windows x86_64 and arm64 | Claude Code, Codex, pi, gh |
| `setup/proxmox-qemu/build.sh` | Windows x86_64 | Claude Code, Codex, pi, gh |
| `setup/tart/prepare-windows-image.sh` | Windows arm64 | Claude Code, Codex, pi, gh |
| `setup/ssh-pool/setup-mac.sh` | macOS arm64 | Claude Code, Codex, pi |

A person moved these pins by hand, and nobody did for 2.5 months. On 10
December 2026 they named Claude Code 2.1.283, Codex 0.157.1, pi 0.87.1 and
gh 2.101.0, while upstream had 2.1.341, 0.175.0, 1.9.0 and 2.106.1.

What that meant differed by family:

- **Linux.** A build follows upstream (049), so Linux images carried
  Codex 0.173.0 and pi 1.7.0. But `bb box images versions` said "pinned
  0.157.1", which read as if images used the pins.
- **Windows and macOS.** `refresh.ps1`, the first logon and
  `setup-mac.sh` install the pins as they are (054). Windows images still
  ran every tool 2.5 months old.

Separately, Linux images went 8 days without a rebuild. A nightly run
starts at 03:00, and builds end a few minutes later, at 03:03 to 03:37. An
image was due only when it was more than 7 days old, so on the seventh
night it was 6.99 days old and waited for the eighth.

## Decision

**A generator moves every pin, and a weekly pull request runs it.**

- `npm run pins` (`scripts/pins.ts`) reads each file above, asks upstream
  for each tool's latest stable release through the resolver Linux builds
  use (049), with its signature checks, and writes the new version, URL and
  SHA-256 into every file, for every family and architecture. Claude
  Code's SHA-256 comes from its signed `manifest.json`, which lists each
  platform. Codex's, pi's and gh's come from GitHub's asset digests, and
  Chrome's from Google's signed Packages index. When at least one tool
  moves, it also moves the apt snapshot to the day's. A week in which no
  tool moved changes nothing, and opens no pull request.
- It never writes a version older than a pin. A second run with the same
  upstream changes nothing.
- A tool moves in every file or in none. When upstream lacks one family's
  asset, or a signature does not verify, the tool keeps all its pins, and
  the run exits with an error that names it. So does Chrome when Google's
  amd64 and arm64 indexes give different versions.
- `npm run pins` signs in to GitHub's API with `GITHUB_TOKEN` or
  `GH_TOKEN` when one is set, so the weekly job is not held to GitHub's
  limit for requests that are not signed in. It passes the token to the
  resolver itself. The resolver reads no environment, so BB Box's own
  `bb box images versions` and nightly rebuilds never send the BB server's
  token, which may have expired and make GitHub refuse the request.
- `.github/workflows/pins.yml` runs it each Monday at 04:00 UTC, and on
  request, on main only. Its first job, with a read-only token, runs
  `npm run pins`, `npm run reference`, the typecheck and `npm test`, and
  hands the changes on as a patch. Its second job, the only one whose token
  can write, runs no npm and no repository script: it applies the patch,
  pushes the branch `pins/weekly` and opens or updates one pull request. So
  no package or upstream code runs while a token that can push is there.
  The first job runs install scripts, as the tests need better-sqlite3's
  native binding, which its install script fetches or builds.
- Before it pushes, the second job applies the patch to its index and
  checks the result, not the patch's text. Each staged change must be a
  change to a regular file at an allowed path, keeping its mode: each line
  of `git diff --cached --raw --no-renames` must read
  `:100644 100644 <sha> <sha> M`, or the same with `100755 100755`,
  followed by one of the pin files above,
  `setup/proxmox-lxc/template/apt-snapshot` or a page under
  `docs/reference/`. It refuses anything else, and a patch that stages
  nothing. A created or deleted file has mode `000000` on one side, so it
  is refused, and so are a renamed or moved file, a changed mode, and a
  symbolic link, even one already at an allowed path. This holds however
  the patch's headers name the files: a patch whose `---` line names
  `AGENTS.md` and whose `+++` line names a page in `docs/reference`
  deletes `AGENTS.md`, and that is what the check sees. The list is in
  the workflow, as that job runs no repository script, and a test checks
  it against `src/backends/pin-files.ts`. So a first job that went wrong
  cannot push other code under the second job's token.
- The second job installs gh at the pin in the commit it checked out,
  read with `git show HEAD:`, not at the pin in its working tree. Applying
  the patch also writes the working tree, so a patch that moved gh's pin
  would otherwise run a gh that no one has reviewed, with the token that
  can push.
- Every action the workflow uses is pinned by its full commit SHA, and the
  step's name says which version that is. So a moved tag cannot change
  what runs with either token.
- The second job refuses a proposal with no title or no commit message
  before it pushes, so it never moves `pins/weekly` without opening or
  updating the pull request.
- It updates only an open pull request from this repository's
  `pins/weekly` made by GitHub Actions, not a fork's branch of that name.
- The job log shows what `npm run pins` said with GitHub's workflow
  commands stopped, so a line from upstream that starts with `::` is shown
  and not obeyed. The pull request's text is ASCII: it drops carriage
  returns, and shows `?` for any other character outside printable ASCII,
  `(at)` for `@` and `(hash)` for `#`. The second job filters the title,
  commit message and body again before gh reads them: it keeps only tabs,
  newlines and printable ASCII, and writes `(at)` for `@` and `(hash)` for
  `#`. So the pull request notifies no one, and names no issue that a
  merge could close or link to, even when the first job went wrong.
- The repository must let GitHub Actions create pull requests: in its
  Settings, Actions, General, "Allow GitHub Actions to create and approve
  pull requests". Without it, the push succeeds and the pull request is not
  opened, and the job fails.
- A pull request made with GITHUB_TOKEN starts no other workflow, so the
  first job runs the tests itself, and the pull request says so. The
  workflow rewrites `pins/weekly` each week, and the pull request says that
  commits added to it by hand are lost.
- A person reviews each new digest, and merges.

**A pin says what it is for.** `bb box images versions` says that a
Linux build takes upstream's latest, never older than the pin; which
versions Windows images and the pool's Macs install as they are; and which
versions the standard images carry now, from their records.

**An image is due from 12 hours before its interval is up**, so a weekly
image is rebuilt on the seventh night.

## Consequences

- Windows images and the pool's Macs are at most about a week, plus review,
  behind upstream, once BB Box is updated and they are refreshed or set up
  again.
- Merging a pin move changes the pins' digest that each standard image
  records, so every image counts as built with other pins, and the next
  nightly runs rebuild them, one at a time.
- This includes Windows and Android images, which are otherwise due
  monthly. Windows images install the pins as they are, and Android images
  carry the Linux tools, so both should take each new pin. After a pins
  pull request is merged and BB Box updated, Windows and Android images
  are rebuilt with the new pins that night or the next: about weekly,
  rather than monthly.
- A major release, such as pi 1.0, reaches Windows and macOS with no person
  choosing it. The review of the pull request, and the trial box each
  refresh checks, are what stop a release that breaks an install.
- Each nightly rebuild comes up to 12 hours early. A weekly image is
  rebuilt every 7 nights, not every 8.
- A new file that pins one of these tools must be added to
  `src/backends/pin-files.ts`. A test checks that each family and
  architecture has a pin of each tool, and that every file agrees.
