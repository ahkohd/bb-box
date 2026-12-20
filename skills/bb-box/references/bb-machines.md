# BB machines

A box joins BB as a machine a few seconds after it is ready, or a minute or
two for a Windows box, so threads and terminals can use it. `box_acquire`,
`box_start` and `box_run` wait up to 20 s for that.

- In a box that is a BB machine, each command gets `GH_TOKEN`,
  your git identity and BB's machine variables from BB. `git` fetches GitHub
  through `gh`, over HTTPS, even for SSH URLs.
- A project's own variables reach a box only while a thread of that project
  runs on it. A command that needs one can run in a thread on the box: start
  one with `box_thread`.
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
