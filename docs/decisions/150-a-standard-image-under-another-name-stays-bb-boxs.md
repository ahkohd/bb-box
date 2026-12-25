# 150: A standard image under another name stays BB Box's

Status: accepted, 25 December 2026. Partly supersedes [146](146-a-docker-box-can-keep-its-home-in-a-volume-and-be-rebuilt-on-a-new-image.md), section 8, on how BB Box tells a custom image.

## Context

An image counted as custom when its `bbbox.built-as` label named another image.
`docker tag` gives an image another name and keeps its labels. So a standard
image that an operator renamed lost its nightly refresh and doctor check under
the new name.

The names alone cannot tell it from an image built `FROM` a standard one, which
inherits the label. The image ID can, while the first name is still on the same
build. It cannot once a refresh moves that name, or when only the renamed image
was pulled to the host.

## Decision

- `build.sh` also writes `bbbox.built-contents`, a SHA-256 of the image's
  layers, its settings and its labels, without the three labels it adds last. It
  hashes the text that one `docker image inspect` format gives. The Docker
  backend reads images with the same format, and a test keeps the two equal.
- When an image has the label, the hash alone decides. One that matches is what
  `build.sh` built, whatever its name. One that does not is custom, also under
  the name in `bbbox.built-as`, as an image built `FROM` a build and given that
  build's name has. An image without the label keeps 146's rule.
- A setting that is unset or empty adds nothing to the text. Docker versions
  print those in different ways, and a standard image must not turn custom when
  Docker is updated.
- Before a refresh moves a name to its new build, it reads the image again, with
  its ID. If a custom image took the name while the build ran, or the image
  cannot be read, the refresh fails and leaves it.
- The build that BB Box starts when a BB machine becomes a Docker host follows
  the same rule. It builds an image that is missing or outdated, and leaves a
  custom one, or one it could not read.
- `build.sh` builds under `<image>-building`, and gives the image its own name
  last, only if that name still means what it did when the script started.
- A refresh removes the old build, by the ID it checked, only when Docker says
  that no name is left on it. `docker image
  rm` by ID also takes the last name an image has, which would delete the
  standard name when a refresh moved the renamed one.

## Consequences

- A renamed standard image keeps its refresh. The new build's `bbbox.built-as`
  is the configured name.
- An image built before this label counts as custom under another name until
  `build.sh` builds it again.
- An image built `FROM` a standard one that changes no file, setting or
  label, such as one with only an `ARG`, holds what the standard image holds. It
  counts as BB Box's.
- An image built `FROM` a standard one under the same name is no longer
  refreshed over, once the standard one has the label.
