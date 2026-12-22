# macOS, Windows and cloud providers

- A `macos` box is a macOS VM of its own unless it asks for `shared: true`,
  where `box_list` says so on the macos kind's line. A shared macos box is a
  macOS user on a shared iOS host, ready in seconds, for commands, builds,
  `simctl` and XCUITest runs, with its own files and keychain. It has no
  sudo, Homebrew installs, desktop, app windows, screenshots, computer use
  or `box_grant`, and its cores, ports and processes are shared: start
  servers on its ports, from `BB_PORT_BASE`. It has no device of its own;
  make one with `simctl create`. Without `shared`, a macos box is a VM of its
  own, with its own cores, sudo and `brew install`, and a `macos-desktop`
  box has app windows, for macOS UI tests.
- Cloud providers cost money while a box exists, until it is released.
  Hetzner Cloud's Linux boxes are containers on hosts
  BB Box makes as boxes need them: a box on a host with room is ready in
  seconds, and one that needs a new host in about a minute. It refuses a
  box larger than one host holds, naming the largest, which `box_list`
  shows beside the kind's sizes, and, for 15 minutes
  to 2 hours after Hetzner refuses a server for the account's limit, a box
  that needs a new host, naming when it asks Hetzner again. A Namespace Mac
  is a Mac of its own, ready in about 20 s, or about a minute with its
  desktop, that ends at the plan's longest
  life whatever you do: `box_status` says when ("Ends"), and the thread is
  told an hour before. Where the user
  has several Namespace workspaces, `box_list` names each, such as
  Namespace (team-b), and `on` takes that name. Several boat.dev accounts
  are named the same way, such as boat.dev (team-b).

## Running commands on macOS

- On a Mac, only a desktop command (`desktop: true`) reaches the login
  keychain, which git's keychain helper and Xcode's signing use.
- macOS boxes have Google Chrome as well as Safari, on Tart images and pool
  Macs set up since Chrome was added. Chrome updates itself.
- A macOS box's microphone is BlackHole 2ch, a virtual device: what is
  played to it comes back as the microphone. Feed an app speech with
  `say -a BlackHole "Hello"`; its system audio is what plays to the default
  output. Start the app with `desktop: true`, which has the microphone and
  the system's audio without a prompt.

## macOS permissions

On Tart's and Namespace's macOS boxes, on provider plugin macOS boxes whose
provider allows TCC writes (`grants: "tcc"`), and on Macs of the SSH host pool
with System Integrity Protection off, `box_grant` grants a program macOS permissions
with no prompt: Accessibility, Screen Recording, Input Monitoring, the
microphone, the camera, the system's audio (`system-audio`, which Screen
Recording does not cover), or Automation of one app. `box_status` lists the
box's grants. They go with the box: a Tart VM, Namespace Mac or plugin box is
deleted, and a pool Mac's reset removes them. Linux, Windows, shared boxes and
provider plugin boxes with `grants: "none"` refuse.

- Grant only the program that needs it, under the box user's home or in
  `/Applications`. BB Box grants nothing to Apple's programs, shells,
  terminals or interpreters.
- Sign the program first, with the box's own identity, so a rebuild keeps
  the grant: `codesign -s "bb-box local code signing" --identifier
  <id> <program>`. Xcode can sign with it too. A command-line program
  signed only ad hoc is granted by its path, which also survives a rebuild.
- A grant applies only when the program is its own responsible process.
  Open an app with `open`. On a Mac of the SSH host pool, run a
  command-line program through `bb-box-own <program> <arguments>`. On
  other Macs, start it through launchd from a `box_run` command with
  `desktop: true`: `launchctl submit -l <label> -o <log> -- <program>
  <arguments>`, then `launchctl remove <label>`. A program `box_run` runs directly is
  charged to SSH instead, which has Accessibility, Screen Recording, the
  microphone and the camera already.
- On Namespace, `box_run`'s commands run outside the box user's session,
  and are charged to Namespace's agent, which has neither the microphone
  nor the camera. Run `codesign` and `launchctl submit` in the user's
  session: `sudo launchctl asuser "$(id -u)" sudo -u "$(id -un)" codesign
  ...`, and the same for `launchctl submit` and `launchctl remove`. `open`
  works as it is.
- macOS reads some permissions only at launch, so a program running when
  they are granted gets them when it starts again.
- The Mac's microphone is BlackHole 2ch, as above. A box has a camera only
  if one is attached to the Mac.
- On a pool Mac, `tccutil reset <service>` with no bundle ID, or with
  `com.trycua.driver`, also clears the Mac's own grants that computer use
  needs.

## Windows

The Windows kinds' descriptions in `box_list` say how commands run there.
Beyond those:

- A Windows box is a BB machine, as a Linux or macOS box is, so
  `box_thread` can start a thread there, on an agent CLI in its image. It
  takes a minute or two to join BB, or none from a spare.
- Type `pwsh` for PowerShell 7, never `powershell`, which is Windows
  PowerShell 5.1.
- `Start-Detached` gives the command it starts the environment variables,
  but not PowerShell variables: pass values in `$env:`.
- For a GUI program's window to show, call `Start-Detached` in a desktop
  command (`desktop: true`).
- A Windows box that is not logged in to its desktop, so it cannot join BB
  or use computer use, may have a box user whose password expired. BB Box
  repairs that as the box starts, with one restart, unless someone is
  logged in or a step fails: then `box_status` has a Desktop line saying
  why. To repair it yourself,
  run `Set-LocalUser -Name box -PasswordNeverExpires $true; net accounts
  /maxpwage:unlimited` in it with `box_run`, then `Restart-Computer -Force`:
  its desktop is back about a minute later.
