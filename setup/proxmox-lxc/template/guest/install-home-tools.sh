#!/bin/bash
set -euo pipefail
umask 022

[ $# -eq 3 ] || { echo "usage: install-home-tools.sh <pins.json> <artifact-dir> <user>" >&2; exit 2; }
pins=$1
artifacts=$2
user=$3

die() {
  echo "install-home-tools: $*" >&2
  exit 1
}

for tool in jq sha256sum tar runuser getent; do
  command -v "$tool" >/dev/null || die "missing $tool"
done
home=$(getent passwd "$user" | cut -d: -f6)
[ -n "$home" ] && [ -d "$home" ] || die "$user has no home directory"
case "$(uname -m)" in
  x86_64) arch=x86_64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) die "no tools are pinned for $(uname -m)" ;;
esac

stage=$(runuser -u "$user" -- env PATH=/usr/bin:/bin mktemp -d)
trap 'rm -rf "$stage"' EXIT

as_user() {
  runuser -u "$user" -- env HOME="$home" PATH="$home/.local/bin:$home/.npm-global/bin:/usr/local/bin:/usr/bin:/bin" "$@"
}

install_claude_native() {
  as_user bash -euc '
    version=$1 file=$2
    versions=$HOME/.local/share/claude/versions
    mkdir -p "$versions" "$HOME/.local/bin"
    install -m 0755 "$file" "$versions/$version.partial"
    mv -f "$versions/$version.partial" "$versions/$version"
    ln -sfn "../share/claude/versions/$version" "$HOME/.local/bin/claude"
    for old in "$versions"/*; do [ "$old" = "$versions/$version" ] || rm -rf "$old"; done
    echo "$versions/$version"
  ' sh "$1" "$2"
}

install_codex_standalone() {
  as_user bash -euc '
    version=$1 file=$2
    root=$HOME/.codex/packages/standalone
    mkdir -p "$root/releases" "$HOME/.local/bin"
    rm -rf "$root/releases"/.staging.*
    staging=$(mktemp -d "$root/releases/.staging.XXXXXX")
    chmod 0755 "$staging"
    tar -xzf "$file" -C "$staging" --no-same-owner
    [ "$(jq -r .version "$staging/codex-package.json")" = "$version" ] || { echo "the package is not codex $version" >&2; exit 1; }
    target=$(jq -er .target "$staging/codex-package.json")
    for program in bin/codex bin/codex-code-mode-host; do
      [ -f "$staging/$program" ] && [ -x "$staging/$program" ] || { echo "codex $version has no executable $program" >&2; exit 1; }
    done
    ln -s bin/codex "$staging/codex"
    release=$version-$target
    rm -rf "${root:?}/releases/$release"
    mv "$staging" "$root/releases/$release"
    ln -sfn "releases/$release" "$root/current"
    ln -sfn ../../.codex/packages/standalone/current/bin/codex "$HOME/.local/bin/codex"
    for old in "$root/releases"/*; do [ "$old" = "$root/releases/$release" ] || rm -rf "$old"; done
    echo "$root/releases/$release"
  ' sh "$1" "$2"
}

install_npm_global() {
  as_user bash -euc '
    version=$1 file=$2
    package=$(tar -xzOf "$file" package/package.json)
    name=$(jq -er .name <<<"$package")
    [ "$(jq -r .version <<<"$package")" = "$version" ] || { echo "the package is not $name $version" >&2; exit 1; }
    npm install -g --prefix "$HOME/.npm-global" --cache "$(dirname "$file")/npm-cache" --ignore-scripts --no-fund --no-audit --no-update-notifier --loglevel=error "$file" >&2
    while IFS= read -r command; do
      [ -x "$HOME/.npm-global/bin/$command" ] || { echo "npm did not install $command for $name" >&2; exit 1; }
    done < <(jq -r "if (.bin | type) == \"string\" then (.name | split(\"/\") | last) else (.bin | keys[]) end" <<<"$package")
    echo "$HOME/.npm-global/lib/node_modules/$name"
  ' sh "$1" "$2"
}

count=$(jq -er --arg arch "$arch" '[.tools[] | select(.arch == $arch and .home != null)] | length' "$pins")
for index in $(seq 0 $((count - 1))); do
  entry=$(jq -c --arg arch "$arch" "[.tools[] | select(.arch == \$arch and .home != null)][$index]" "$pins")
  name=$(jq -er .name <<<"$entry")
  version=$(jq -er .version <<<"$entry")
  url=$(jq -er .url <<<"$entry")
  sha=$(jq -er .sha256 <<<"$entry")
  layout=$(jq -er .home <<<"$entry")
  [[ "$version" =~ ^[0-9][0-9A-Za-z.+~-]*$ ]] || die "$name has an invalid version"
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || die "$name has no SHA-256"
  file=$artifacts/${url##*/}
  [ -f "$file" ] || die "$name artifact ${url##*/} is missing"
  echo "$sha  $file" | sha256sum -c --quiet - || die "$name artifact does not match its pinned SHA-256"
  staged=$stage/${url##*/}
  install -m 0644 -o "$user" "$file" "$staged"
  case $layout in
    claude-native) where=$(install_claude_native "$version" "$staged") ;;
    codex-standalone) where=$(install_codex_standalone "$version" "$staged") ;;
    npm-global) where=$(install_npm_global "$version" "$staged") ;;
    *) die "$name has a home layout this script does not know: $layout" ;;
  esac || die "could not install $name $version for $user"
  rm -f "$staged"
  echo "installed $name $version for $user in $where"
done
