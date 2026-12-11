#!/bin/bash
set -euo pipefail
umask 022

[ $# -ge 3 ] && [ $# -le 5 ] || { echo "usage: move-home-tools.sh check|move <pins.json> <user> [<prefix>] [<bindir>]" >&2; exit 2; }
mode=$1
pins=$2
user=$3
root=${BB_BOX_ROOT:-}
prefix=${4:-$root/opt/bb-box-tools}
bindir=${5:-$root/usr/local/bin}
here=$(cd "$(dirname "$0")" && pwd)
proc=${BB_BOX_PROC:-/proc}
download_limits=(--connect-timeout 30 --speed-limit 10240 --speed-time 30 --max-time 1800 --retry 3 --retry-max-time 1800)

die() {
  echo "move-home-tools: $*" >&2
  exit 1
}

case $mode in check | move) ;; *) die "the mode must be check or move" ;; esac
for tool in jq realpath runuser getent; do
  command -v "$tool" >/dev/null || die "missing $tool"
done
[ "$user" != root ] || die "commands in this box run as root, so it has no box user to install the tools for"
home=$(getent passwd "$user" | cut -d: -f6)
[ -n "$home" ] && [ -d "$home" ] || die "$user has no home directory"
home=$(realpath -e "$home")
case "$(uname -m)" in
  x86_64) arch=x86_64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) die "no tools are pinned for $(uname -m)" ;;
esac

lock_dir=$root/run/lock
if [ "$mode" = move ] && [ -d "$lock_dir" ] && [ -w "$lock_dir" ]; then
  exec 9>"$lock_dir/bb-box-move-home-tools.lock"
  flock -n 9 || die "another move of the tools is running in this box: run this again once it has ended"
fi

stage=$root/var/cache/bb-box/move-tools
user_stage=$stage/user
if [ "$mode" = move ]; then
  rm -rf "$stage"
  trap 'rm -rf "$stage"' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
fi

command_of() {
  case $1 in claude-native) echo claude ;; *) echo "$2" ;; esac
}

layout_dir_of() {
  local layout=$1 url=$2
  case $layout in
    claude-native) echo "$home/.local/share/claude" ;;
    codex-standalone) echo "$home/.codex/packages/standalone" ;;
    npm-global) echo "$home/.local/lib/node_modules/$(sed -n 's|^https://registry\.npmjs\.org/\(.*\)/-/.*|\1|p' <<<"$url")" ;;
    *) return 1 ;;
  esac
}

home_copy_of() {
  local real
  real=$(realpath -e "$home/.local/bin/$1" 2>/dev/null) || return 1
  case "$real" in "$home"/*) ;; *) return 1 ;; esac
  [ -f "$real" ] && [ -x "$real" ] || return 1
  echo "$real"
}

user_of() {
  local dir=$1 p exe
  [ -e "$dir" ] || return 1
  for p in "$proc"/[0-9]*; do
    exe=$(readlink "$p/exe" 2>/dev/null) || exe=
    if case "$exe" in "$dir"/*) true ;; *) false ;; esac ||
      grep -qF " $dir/" "$p/maps" 2>/dev/null ||
      tr '\0' '\n' 2>/dev/null <"$p/cmdline" | grep -qF -- "$dir/"; then
      printf '%s\t%s\n' "${p##*/}" "$(head -c 64 "$p/comm" 2>/dev/null | tr -d '\n\t' || echo '?')"
      return 0
    fi
  done
  return 1
}

version_of() {
  runuser -u "$user" -- env HOME="$home" PATH="$home/.local/bin:/usr/local/bin:/usr/bin:/bin" timeout 20 "$1" --version 2>/dev/null </dev/null |
    grep -oE '[0-9]+(\.[0-9]+)+' | head -1 || true
}

install_one() {
  local entry=$1 name url file
  name=$(jq -er .name <<<"$entry")
  url=$(jq -er .url <<<"$entry")
  if [ ! -d "$user_stage" ]; then
    mkdir -p "$stage"
    install -d -m 0700 -o "$user" "$user_stage"
  fi
  file=$stage/${url##*/}
  rm -f "$file"
  curl -fsSL "${download_limits[@]}" -o "$file" "$url" || { echo "could not download $url"; return 1; }
  jq -n --argjson entry "$entry" '{tools: [$entry]}' >"$stage/pins-$name.json"
  local said
  said=$(TMPDIR=$user_stage bash "$here/install-home-tools.sh" "$stage/pins-$name.json" "$stage" "$user" 2>&1) || {
    tail -n 1 <<<"$said" | sed 's/^install-home-tools: //'
    return 1
  }
  rm -f "$file"
}

old_links_of() {
  local name=$1 link
  for link in "$bindir"/*; do
    [ -L "$link" ] || continue
    case "$(readlink "$link")" in "$prefix/$name"-[0-9]*) echo "$link" ;; esac
  done
}

count=$(jq -er --arg arch "$arch" '[.tools[] | select(.arch == $arch and .home != null)] | length' "$pins")
for index in $(seq 0 $((count - 1))); do
  entry=$(jq -c --arg arch "$arch" "[.tools[] | select(.arch == \$arch and .home != null)][$index]" "$pins")
  name=$(jq -er .name <<<"$entry")
  version=$(jq -er .version <<<"$entry")
  layout=$(jq -er .home <<<"$entry")
  url=$(jq -er .url <<<"$entry")
  [[ "$name" =~ ^[a-z][a-z0-9-]{0,31}$ ]] || die "invalid tool name in entry $index"
  command=$(command_of "$layout" "$name")
  layout_dir=$(layout_dir_of "$layout" "$url") || die "$name has a home layout this script does not know: $layout"

  if have=$(home_copy_of "$command"); then
    printf 'tool\t%s\tkept\t%s\t%s\n' "$name" "$(version_of "$have")" "$have"
  elif by=$(user_of "$layout_dir"); then
    printf 'tool\t%s\tbusy\t\t%s\t%s\n' "$name" "$layout_dir" "$by"
    continue
  elif [ "$mode" = check ]; then
    printf 'tool\t%s\twould-install\t%s\t%s\n' "$name" "$version" "$layout_dir"
  elif why=$(install_one "$entry"); then
    have=$(home_copy_of "$command") || { printf 'tool\t%s\tfailed\t%s\t%s\n' "$name" "$version" "$command was not in ~/.local/bin after its install"; continue; }
    printf 'tool\t%s\tinstalled\t%s\t%s\n' "$name" "$version" "$have"
  else
    printf 'tool\t%s\tfailed\t%s\t%s\n' "$name" "$version" "$why"
    continue
  fi

  while IFS= read -r link; do
    [ -n "$link" ] || continue
    if [ "$mode" = check ]; then
      printf 'shadow\t%s\twould-remove\t%s\n' "$name" "$link"
    else
      rm -f "$link"
      printf 'shadow\t%s\tremoved\t%s\n' "$name" "$link"
    fi
  done < <(old_links_of "$name")
  for old in "$prefix/$name"-[0-9]*; do
    [ -d "$old" ] || continue
    if by=$(user_of "$old"); then
      printf 'old\t%s\tin-use\t%s\t%s\n' "$name" "$old" "$by"
    elif [ "$mode" = check ]; then
      printf 'old\t%s\twould-remove\t%s\n' "$name" "$old"
    else
      rm -rf "$old"
      printf 'old\t%s\tremoved\t%s\n' "$name" "$old"
    fi
  done
done
echo 'moved tools read'
