#!/bin/sh
set -eu

bb_url=${1:-${BB_URL:-}}
die() { echo "install-bb-app: $*" >&2; exit 1; }
[ -n "$bb_url" ] || die "usage: install-bb-app.sh <bb-url>"

for d in /opt/homebrew/bin /opt/homebrew/opt/node/bin /opt/homebrew/opt/node@24/bin; do
  [ -d "$d" ] && PATH="$d:$PATH"
done
export PATH

bb_host=$(node -e 'process.stdout.write(new URL(process.argv[1]).host.replace(/[^a-zA-Z0-9.-]/gu, "-"))' "$bb_url")
[ -n "$bb_host" ] || die "cannot parse BB_URL $bb_url"
data_dir=$HOME/.bb-machines/$bb_host

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsS -D "$work/bb-app.headers" -o "$work/bb-app.tgz" "${bb_url%/}/install/bb-app.tgz"
digest=$(tr -d '\r' <"$work/bb-app.headers" | tr '[:upper:]' '[:lower:]' | sed -n 's/^x-bb-artifact-sha256: *\([a-f0-9]\{64\}\).*/\1/p' | tail -1)
[ -n "$digest" ] || die "the server gave no x-bb-artifact-sha256 digest"
echo "$digest  $work/bb-app.tgz" | shasum -a 256 -c --quiet - || die "bb-app.tgz does not match the server's digest"

mkdir -p "$data_dir"
rm -rf "$data_dir/npm.new"
npm install -g --no-fund --no-audit --allow-scripts=better-sqlite3,node-pty,@parcel/watcher --prefix "$data_dir/npm.new" "$work/bb-app.tgz"
rm -rf "$data_dir/npm" "$data_dir/host-artifact.sha256"
mv "$data_dir/npm.new" "$data_dir/npm"
(umask 077 && printf '%s\n' "$digest" >"$data_dir/host-artifact.sha256")
for other in "$HOME/.bb-machines"/*; do
  [ -e "$other" ] || [ -L "$other" ] || continue
  [ "$other" = "$data_dir" ] || rm -rf -- "$other"
done
