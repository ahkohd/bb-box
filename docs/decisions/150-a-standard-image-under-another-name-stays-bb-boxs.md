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
- An image whose hash matches is what `build.sh` built, whatever its name. Any
  instruction in a Dockerfile, also one that changes only settings, changes the
  hash. A hash that does not match, or is not there, leaves 146's rule, so an
  error here only makes an image count as custom.
- Before a refresh moves a name to its new build, it reads the image again. If
  a custom image took the name while the build ran, the refresh fails and leaves
  it.
- A refresh removes the old build only when no name is left on it. `docker image
  rm` by ID also takes the last name an image has, which would delete the
  standard name when a refresh moved the renamed one.

## Consequences

- A renamed standard image keeps its refresh. The new build's `bbbox.built-as`
  is the configured name.
- An image built before this label counts as custom under another name until
  `build.sh` builds it again.
- An image built from nothing but a `FROM` line holds what the standard image
  holds, so it counts as BB Box's.
