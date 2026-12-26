# The bb box command

The `bb box` command checks and sets up BB Box; the
[CLI reference](../../../docs/reference/cli.md) lists it. To set up a backend,
or change kinds, sizes, spares or options, use the `bb-box-setup` skill. An
agent mostly needs:

- `bb box doctor`, which checks each backend and says how to fix what is
  wrong.
- `bb box setup docker`, when no backend is set up and the user agrees: it
  turns Docker on, on the machine that runs BB, as the Box panel's first run
  does, and waits while the Linux image builds, usually 5 to 12 minutes. A
  box there is a privileged container, root on that machine, so it needs the
  user's yes. `--no-wait` starts it and says how far the build is, as each
  later run does.
  Where BB's user cannot use Docker, it prints the lines that fix it, for
  the user to run.
- `bb box tools move <box>`, which moves Claude Code, Codex and Pi in a
  Linux or Windows box into the layouts their own updaters use, where an
  older image left root-owned copies. It installs a missing tool from the
  pins as the box user, keeps one already in its updater's layout, removes
  what shadows it, and removes each old copy no program runs from. On Linux
  it moves Pi from `~/.local` to `~/.npm-global`, sets npm's prefix there,
  and leaves `/usr/local/bin/pi` leading to it for shells open before the
  move. A second run finishes a move that was stopped. It stops nothing and leaves settings and sign-ins alone. `--check` changes nothing.
  It is refused in a stopped box, in a macOS box, and where the box gives no
  root.
- `bb plugin logs bb-box`, which says why each box was released, and how long
  each step of joining BB took.
- `bb box machines add <kind> --home <box ID>` creates a new machine with a new
  box ID that mounts the kept home volume `bbbox-<box ID>-home` with
  `volume-nocopy` and any existing Docker data volume for that box, removes any
  `gone` record for it (`--force` while a live thread holds it), and refuses
  empty, unowned, mounted, mismatched-UID, ambiguous or releasing volumes.
- `bb box stats`, which says how boxes were used over time: boxes made,
  failures, transfers, box hours, the most running at once and the median time to ready,
  for thread boxes, your machines and spares apart. It gives no cost. `--by day|week|month|year`,
  `--group os|kind|backend|project|size|thread|model`, `--since`, `--until`
  and `--json`. Before about 400 days ago it answers by month and year only.
  The JSON's `history` gives where history starts, from when counts are complete
  and from when days are kept; the text says counts are complete from a day
  only when the dates start on or before it, and stats are kept by month only
  before a date only when the dates asked for start before it. `askedFrom`
  is the first day asked for, and `from` the first day shown, as days and
  weeks start no earlier than that date. It counts only the days from `--since`
  to `--until`, so a week, month or year they cut short counts only its days
  inside them. JSON periods have a `start` and an `end`. A box counts as made
  for the thread or holder that made or claimed it: a transfer is not a made
  for the new holder. A transfer counts once, for the holder, thread and
  project that gave the box, as `threadToThread`, `threadToMachines` or
  `machinesToThread` in each `transfers`; spares never transfer. "Not
  known" in a group by OS, kind, backend or size is boxes from before
  counts became complete whose value was not recorded, and by size also
  boxes whose record was rebuilt after it was lost. Acquires refused before a box was recorded are not
  counted. A backend, OS or project it does not know is refused, with the
  names it knows. The text leaves out empty periods and holders. The JSON
  keeps them, and with `--group` gives each holder's totals by group over
  all the dates as `groups`. The Boxes page's Stats tab shows the same, and
  "Box stats" in a box's menu in the Box panel opens it.
