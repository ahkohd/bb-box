# A project's image

A project's image is a script run as root on the standard image of its Linux
kinds, so the project's boxes start with what it needs. When asked to make
one, follow these steps:

1. **Draft.** Read the project's files and pass them to `box_image_draft`:
   `.devcontainer/devcontainer.json` and the Dockerfile it names, a
   Dockerfile, `.tool-versions`, `mise.toml`, `.nvmrc`, `.python-version`,
   `rust-toolchain.toml`, or `flake.nix` with `flake.lock`. For a box someone
   set up by hand, give its name as `box` too.
2. **Finish.** Settle what the draft left to you: its answer and the top of
   the script list it. Leave out what needs the checkout, such as `npm ci`:
   a build has no repository. Write the script to `.bb/box-setup.sh`, and a
   check that fails when the script did not do its work, such as
   `cargo --version`, to `.bb/box-check.sh`.
3. **Try.** Call `box_image_try`, which builds the script in a clean box as a
   build will, from a clean standard image each time. With `keep: true`, a box
   of what it built stays to look inside with `box_run`, until it is
   released.
4. **Register.** Commit the two files, then call `box_image_set` with their
   text and paths. It changes every new box of those kinds in the project.
   Proxmox LXC, Docker and
   Tart then build the image ahead once it is used, and later boxes start from
   the build; the SSH host pool and GPU desktops run the script as each box
   starts.

Deleting an image used by another container removes its tag; its layers stay
until Docker can reclaim them. Report the size as an estimate, not space freed.
