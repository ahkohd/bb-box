#!/bin/bash
# Install the pinned tools into an image, as root, during the template build.
# Each archive or executable was downloaded into <artifact-dir> under its URL's
# file name and is checked against its pinned SHA-256 again here. Each tool is
# unpacked into its own directory, <prefix>/<name>-<version>, owned by root,
# and only its declared commands are linked into <bindir>. Run again on a
# built image, as a refresh does (049), it keeps a version that is there,
# moves its links to the new version, and removes the tool's other versions.
#
# usage: install-tools.sh <pins.json> <artifact-dir> [<prefix>] [<bindir>]
# It installs the entries for the image's architecture (x86_64 or arm64).
set -euo pipefail
umask 022

pins=$1
artifacts=$2
prefix=${3:-/opt/bb-box-tools}
bindir=${4:-/usr/local/bin}

die() {
  echo "install-tools: $*" >&2
  exit 1
}

for tool in jq sha256sum tar xz; do
  command -v "$tool" >/dev/null || die "missing $tool"
done
install -d -m 0755 "$prefix" "$bindir"

case "$(uname -m)" in
  x86_64) arch=x86_64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) die "no tools are pinned for $(uname -m)" ;;
esac
root_owned='.tools[] | select(.arch == $arch and .home == null)'
count=$(jq -er --arg arch "$arch" "[$root_owned] | length" "$pins")
[ "$count" -gt 0 ] || die "pins.json has no tools for $arch"
has_links() {
  local dir=$1 entry=$2 path real
  while IFS= read -r path; do
    real=$(realpath -e "$dir/$path" 2>/dev/null) || return 1
    case "$real" in "$dir"/*) ;; *) return 1 ;; esac
    [ -f "$real" ] && [ -x "$real" ] || return 1
  done < <(jq -r '.links[]' <<<"$entry")
}

for index in $(seq 0 $((count - 1))); do
  entry=$(jq -c --arg arch "$arch" "[$root_owned][$index]" "$pins")
  name=$(jq -er .name <<<"$entry")
  version=$(jq -er .version <<<"$entry")
  url=$(jq -er .url <<<"$entry")
  sha=$(jq -er .sha256 <<<"$entry")
  strip=$(jq -er .strip <<<"$entry")
  [[ "$name" =~ ^[a-z][a-z0-9-]{0,31}$ && "$version" =~ ^[0-9][0-9A-Za-z.+~-]*$ ]] || die "invalid name or version in entry $index"
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || die "$name has no SHA-256"
  file=$artifacts/${url##*/}
  [ -f "$file" ] || die "$name artifact ${url##*/} is missing"
  echo "$sha  $file" | sha256sum -c --quiet - || die "$name artifact does not match its pinned SHA-256"

  dest=$prefix/$name-$version
  rm -rf "$dest.partial"
  if [ -d "$dest" ] && has_links "$dest" "$entry"; then
    echo "keeping $name $version in $dest"
  else
    mkdir -m 0755 "$dest.partial"
    case "$url" in
      *.tar.gz | *.tgz) tar -xzf "$file" -C "$dest.partial" --strip-components="$strip" --no-same-owner --no-same-permissions ;;
      *.tar.xz) tar -xJf "$file" -C "$dest.partial" --strip-components="$strip" --no-same-owner --no-same-permissions ;;
      *)
        target=$(jq -er .file <<<"$entry")
        [[ "$target" =~ ^[A-Za-z0-9._-]+$ ]] || die "$name has an invalid file name"
        install -m 0755 "$file" "$dest.partial/$target"
        ;;
    esac
    if [ "$(id -u)" = 0 ]; then chown -R root:root "$dest.partial"; fi
    chmod -R go-w "$dest.partial"
    rm -rf "$dest"
    mv "$dest.partial" "$dest"
  fi

  while IFS=$'\t' read -r command path; do
    [[ "$command" =~ ^[a-z][a-z0-9-]{0,31}$ ]] || die "$name has an invalid command name"
    real=$(realpath -e "$dest/$path" 2>/dev/null) || die "$name does not contain $path"
    case "$real" in "$dest"/*) ;; *) die "$name link $command leaves $dest" ;; esac
    [ -f "$real" ] && [ -x "$real" ] || die "$name $path is not an executable file"
    link=$bindir/$command
    # A link of an earlier install moves; anything else there stays, and stops the install.
    if [ -L "$link" ] && case "$(readlink "$link")" in "$prefix"/*) true ;; *) false ;; esac; then
      rm -f "$link"
    elif [ -e "$link" ] || [ -L "$link" ]; then
      die "$link already exists"
    fi
    ln -s "$dest/$path" "$link"
  done < <(jq -r '.links | to_entries[] | "\(.key)\t\(.value)"' <<<"$entry")
  for old in "$prefix/$name"-[0-9]*; do
    [ "$old" = "$dest" ] || [ ! -d "$old" ] || { rm -rf "$old"; echo "removed $old"; }
  done
  echo "installed $name $version in $dest"
done

remove_root_owned_copies_of_home_tools() {
  local name link old
  while IFS= read -r name; do
    for link in "$bindir"/*; do
      [ -L "$link" ] || continue
      case "$(readlink "$link")" in "$prefix/$name"-[0-9]*) rm -f "$link" && echo "removed $link" ;; esac
    done
    for old in "$prefix/$name"-[0-9]*; do
      [ ! -d "$old" ] || { rm -rf "$old"; echo "removed $old"; }
    done
  done < <(jq -r --arg arch "$arch" '[.tools[] | select(.arch == $arch and .home != null) | .name] | unique[]' "$pins")
}
remove_root_owned_copies_of_home_tools
