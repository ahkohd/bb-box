# BB machines

A box joins BB as a machine a few seconds after it is ready, or a minute or
two for a Windows box, so threads and terminals can use it. `box_acquire`,
`box_start` and `box_run` wait up to 20 s for that.

- In a box that is a BB machine, commands get `GH_TOKEN` and the four `GIT_*`
  identity names by default, and only the other BB variables named for the
  box's project in BB Box's settings. `git` fetches GitHub through `gh`, over
  HTTPS, even for SSH URLs. When BB has variables that a box's commands do not
  get, `box_acquire` and `box_status` list their names.
- A user's machine transferred to a thread keeps all of BB's machine-wide
  variables. A box with no project gets only the five Git names.
- A project's own variables reach a box only while a thread of that project
  runs on it, and only when named for that project. A thread running on the
  box, and BB's terminals there, get their variables from BB rather than from
  this setting. `box_thread` starts a child thread on the box.
- A shell already open in a box keeps its values until it reads the env file
  again.
- `box_thread` starts the child on your thread's agent and model when the
  box has that agent's CLI, and otherwise on the first agent CLI the box
  has, with its default model. It refuses a box with none of BB's agent
  CLIs, and names them.
- A box that could not join BB, as when a DNS lookup of BB's address timed
  out, tries again by itself. `box_enrol` tries at once. It runs BB's
  installer in the box. It does not restart, stop or resize the box. It
  stops only the BB daemon of a machine that BB no longer has. A box whose
  machine BB still has is left as it is, and recorded as a BB machine.
- In BB's new-thread screen, "New box" starts a thread on a Linux or macOS
  box of its own, not a Windows one. From a terminal, `bb thread spawn`
  does the same with the environment provider `bb-box-new` and inputs such
  as `{"kind": "linux"}`; give `--model`, since a new box cannot list models
  until it exists.
