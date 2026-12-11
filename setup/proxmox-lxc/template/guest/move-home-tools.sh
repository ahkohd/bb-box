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
for tool in jq realpath runuser getent flock setsid; do
  command -v "$tool" >/dev/null || die "missing $tool"
done
[ "$user" != root ] || die "commands in this box run as root, so it has no box user to install the tools for"
home=$(getent passwd "$user" | cut -d: -f6)
[ -n "$home" ] && [ -d "$home" ] || die "$user has no home directory"
home=$(realpath -e "$home")
npm_prefix=$home/.npm-global
shared_prefix=$home/.local
environment=$root/etc/environment
login_path=$root/etc/profile.d/bb-box-npm-global.sh
case "$(uname -m)" in
  x86_64) arch=x86_64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) die "no tools are pinned for $(uname -m)" ;;
esac

cache=$root/var/cache/bb-box
stage=$cache/move-tools
user_stage=$stage/user
child=

stop() {
  [ -z "$child" ] || kill -TERM -- "-$child" 2>/dev/null || :
  exit "$1"
}

in_own_group() {
  setsid "$@" 9>&- &
  child=$!
  local code=0
  wait "$child" || code=$?
  child=
  return "$code"
}

if [ "$mode" = move ]; then
  mkdir -p "$cache"
  exec 9>"$cache/move-home-tools.lock"
  flock -n 9 || die "another move of the tools is running in this box: run this again once it has ended"
  trap 'rm -rf "$stage"' EXIT
  trap 'stop 129' HUP
  trap 'stop 130' INT
  trap 'stop 143' TERM
fi

command_of() {
  case $1 in claude-native) echo claude ;; *) echo "$2" ;; esac
}

package_of() {
  sed -n 's|^https://registry\.npmjs\.org/\(.*\)/-/.*|\1|p' <<<"$1"
}

bin_of() {
  case $1 in npm-global) echo "$npm_prefix/bin" ;; *) echo "$home/.local/bin" ;; esac
}

layout_dir_of() {
  local layout=$1 url=$2
  case $layout in
    claude-native) echo "$home/.local/share/claude" ;;
    codex-standalone) echo "$home/.codex/packages/standalone" ;;
    npm-global) echo "$npm_prefix/lib/node_modules/$(package_of "$url")" ;;
    *) return 1 ;;
  esac
}

copy_in() {
  local real
  real=$(realpath -e "$1/$2" 2>/dev/null) || return 1
  case "$real" in "$3"/*) ;; *) return 1 ;; esac
  [ -f "$real" ] && [ -x "$real" ] || return 1
  echo "$real"
}

home_copy_of() {
  copy_in "$(bin_of "$1")" "$2" "$home"
}

user_of() {
  local dir=$1 command=${2:-} title=${3:-} p exe
  [ -e "$dir" ] || return 1
  for p in "$proc"/[0-9]*; do
    exe=$(readlink "$p/exe" 2>/dev/null) || exe=
    if case "$exe" in "$dir"/*) true ;; *) false ;; esac ||
      grep -qF " $dir/" "$p/maps" 2>/dev/null ||
      tr '\0' '\n' 2>/dev/null <"$p/cmdline" | grep -qF -- "$dir/" ||
      { [ -n "$command" ] && tr '\0' '\n' 2>/dev/null <"$p/cmdline" | grep -qxF -- "$command"; } ||
      { [ -n "$title" ] && [ "$(tr '\0' '\n' 2>/dev/null <"$p/cmdline" | head -n 1)" = "$title" ]; }; then
      printf '%s\t%s\n' "${p##*/}" "$(head -c 64 "$p/comm" 2>/dev/null | tr -d '\n\t' || echo '?')"
      return 0
    fi
  done
  return 1
}

version_of() {
  runuser -u "$user" -- env HOME="$home" PATH="$home/.local/bin:$npm_prefix/bin:/usr/local/bin:/usr/bin:/bin" timeout 20 "$1" --version 2>/dev/null </dev/null |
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
  in_own_group curl -fsSL "${download_limits[@]}" -o "$file" "$url" || { why="could not download $url"; return 1; }
  jq -n --argjson entry "$entry" '{tools: [$entry]}' >"$stage/pins-$name.json"
  in_own_group env TMPDIR="$user_stage" bash "$here/install-home-tools.sh" "$stage/pins-$name.json" "$stage" "$user" >"$stage/said-$name" 2>&1 || {
    why=$(tail -n 1 "$stage/said-$name" | sed 's/^install-home-tools: //')
    return 1
  }
  rm -f "$file"
}

move_shared_copy() {
  local from=$1 to=$2 package=$3
  runuser -u "$user" -- env HOME="$home" PATH=/usr/bin:/bin bash -euc '
    from=$1 to=$2 bin=$3 package=$4
    moving=$(dirname "$to")/.$(basename "$to").moving
    mkdir -p "$(dirname "$to")" "$bin"
    rm -rf "$moving"
    cp -a "$from" "$moving"
    rm -rf "$to"
    mv "$moving" "$to"
    jq -r "if (.bin | type) == \"string\" then \"\(.name | split(\"/\") | last) \(.bin)\" else (.bin | to_entries[] | \"\(.key) \(.value)\") end" "$to/package.json" |
      while read -r command file; do ln -sfn "../lib/node_modules/$package/${file#./}" "$bin/$command"; done
  ' sh "$from" "$to" "$npm_prefix/bin" "$package"
}

shared_links_of() {
  local package=$1 link
  for link in "$shared_prefix"/bin/*; do
    [ -L "$link" ] || continue
    case "$(readlink "$link")" in ../lib/node_modules/"$package"/* | "$shared_prefix/lib/node_modules/$package"/*) echo "$link" ;; esac
  done
}

npmrcs_with_shared_prefix() {
  local npmrc
  for npmrc in "$prefix"/node-*/etc/npmrc; do
    grep -qxF "prefix=$shared_prefix" "$npmrc" 2>/dev/null && echo "$npmrc"
  done
  return 0
}

lacks_npm_path() {
  [ -f "$environment" ] && grep -q '^PATH=' "$environment" && ! grep -q "^PATH=\"[^\"]*$npm_prefix/bin[:\"]" "$environment"
}

npm_settings() {
  local npmrc
  if [ "$mode" = check ]; then
    if [ ! -f "$login_path" ] || ! cmp -s "$here/npm-global-path.sh" "$login_path"; then printf 'setting\t%s\twould-change\tpath\t%s\n' "$1" "$login_path"; fi
    if lacks_npm_path; then printf 'setting\t%s\twould-change\tpath\t%s\n' "$1" "$environment"; fi
    while IFS= read -r npmrc; do [ -z "$npmrc" ] || printf 'setting\t%s\twould-change\tprefix\t%s\n' "$1" "$npmrc"; done < <(npmrcs_with_shared_prefix)
    return 0
  fi
  runuser -u "$user" -- env PATH=/usr/bin:/bin mkdir -p "$npm_prefix/bin" "$npm_prefix/lib"
  if [ ! -f "$login_path" ] || ! cmp -s "$here/npm-global-path.sh" "$login_path"; then
    mkdir -p "$(dirname "$login_path")"
    install -m 0644 "$here/npm-global-path.sh" "$login_path.new" && mv -f "$login_path.new" "$login_path" || die "could not write $login_path"
    printf 'setting\t%s\tchanged\tpath\t%s\n' "$1" "$login_path"
  fi
  if lacks_npm_path; then
    if grep -q "^PATH=\"\([^\"]*:\)\{0,1\}$shared_prefix/bin:" "$environment"; then
      sed -i "/^PATH=/s|$shared_prefix/bin:|$shared_prefix/bin:$npm_prefix/bin:|" "$environment"
    else
      sed -i "/^PATH=/s|^PATH=\"|PATH=\"$npm_prefix/bin:|" "$environment"
    fi
    printf 'setting\t%s\tchanged\tpath\t%s\n' "$1" "$environment"
  fi
  while IFS= read -r npmrc; do
    [ -n "$npmrc" ] || continue
    sed "s|^prefix=$shared_prefix\$|prefix=$npm_prefix|" "$npmrc" >"$npmrc.new" && chmod 0644 "$npmrc.new" && mv -f "$npmrc.new" "$npmrc" || die "could not change npm's prefix in $npmrc"
    printf 'setting\t%s\tchanged\tprefix\t%s\n' "$1" "$npmrc"
  done < <(npmrcs_with_shared_prefix)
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
  shared_dir=
  shared=
  if [ "$layout" = npm-global ]; then
    shared_dir=$shared_prefix/lib/node_modules/$(package_of "$url")
    shared=$(copy_in "$shared_prefix/bin" "$command" "$shared_dir") || shared=
  fi

  if have=$(home_copy_of "$layout" "$command"); then
    printf 'tool\t%s\tkept\t%s\t%s\n' "$name" "$(version_of "$have")" "$have"
  elif by=$(user_of "$layout_dir"); then
    printf 'tool\t%s\tbusy\t\t%s\t%s\n' "$name" "$layout_dir" "$by"
    continue
  elif [ -n "$shared" ] && [ "$mode" = check ]; then
    printf 'tool\t%s\twould-move\t%s\t%s\n' "$name" "$(version_of "$shared")" "$layout_dir"
  elif [ -n "$shared" ]; then
    move_shared_copy "$shared_dir" "$layout_dir" "$(package_of "$url")" &&
      have=$(home_copy_of "$layout" "$command") || { printf 'tool\t%s\tfailed\t\t%s\n' "$name" "could not copy it from $shared_dir to $layout_dir"; continue; }
    printf 'tool\t%s\tmoved\t%s\t%s\n' "$name" "$(version_of "$have")" "$have"
  elif [ "$mode" = check ]; then
    printf 'tool\t%s\twould-install\t%s\t%s\n' "$name" "$version" "$layout_dir"
  elif install_one "$entry"; then
    have=$(home_copy_of "$layout" "$command") || { printf 'tool\t%s\tfailed\t%s\t%s\n' "$name" "$version" "$command was not in $(bin_of "$layout") after its install"; continue; }
    printf 'tool\t%s\tinstalled\t%s\t%s\n' "$name" "$version" "$have"
  else
    printf 'tool\t%s\tfailed\t%s\t%s\n' "$name" "$version" "$why"
    continue
  fi

  [ "$layout" != npm-global ] || npm_settings "$name"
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
  [ -n "$shared_dir" ] || continue
  while IFS= read -r link; do
    [ -n "$link" ] || continue
    if [ "$mode" = check ]; then
      printf 'shared-shadow\t%s\twould-remove\t%s\n' "$name" "$link"
    else
      rm -f "$link"
      printf 'shared-shadow\t%s\tremoved\t%s\n' "$name" "$link"
    fi
  done < <(shared_links_of "$(package_of "$url")")
  [ -d "$shared_dir" ] || continue
  if by=$(user_of "$shared_dir" "$shared_prefix/bin/$command" "$command"); then
    printf 'shared-old\t%s\tin-use\t%s\t%s\n' "$name" "$shared_dir" "$by"
  elif [ "$mode" = check ]; then
    printf 'shared-old\t%s\twould-remove\t%s\n' "$name" "$shared_dir"
  else
    rm -rf "$shared_dir"
    rmdir "$(dirname "$shared_dir")" 2>/dev/null || :
    printf 'shared-old\t%s\tremoved\t%s\n' "$name" "$shared_dir"
  fi
done
echo 'moved tools read'
