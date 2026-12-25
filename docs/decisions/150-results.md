# 150: results

Measured on 25 December 2026 with the linux image, built by `build.sh` on Docker
29.1.3 with the containerd image store.

- The hash read back after the labelling build and after `docker tag` was the
  one in the label. After `docker save` and `docker load`, it was the same on
  Docker 24.0.9 and 27.5.1, both with overlay2.
- `ENV`, `USER`, `HEALTHCHECK`, `STOPSIGNAL`, `LABEL`, `ONBUILD`, `SHELL` and `RUN`
  in an image built `FROM` another each changed the hash.
- `docker image rm <id>` of an image with one name left removed that name.
- `docker image inspect` with `{{.Id}}` in a format reads the raw JSON, in which a
  field that is not set is an error. `{{.ID}}` does not.
