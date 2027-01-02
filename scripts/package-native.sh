#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
version=${1:-$(node -p "require('./package.json').version")}
arch=${2:-$(uname -m)}
case "$arch" in
  x86_64|aarch64) ;;
  *) echo "Unsupported Linux architecture: $arch" >&2; exit 1 ;;
esac
case "$version" in
  ""|*[!0-9.rc-]*) echo "Invalid package version" >&2; exit 1 ;;
esac

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
name="memesave-bot-$version"
out="$stage/$name"
mkdir -p "$out/dist/helpers" "$out/app"
for helper in zipimport thumb analyze; do
  test -x "dist/helpers/$helper"
  cp "dist/helpers/$helper" "$out/dist/helpers/"
done
cp dist/native.mjs "$out/dist/"
cp -R app/dist "$out/app/"
cp -R migrations LICENSE "$out/"
find "$out" -type d -exec chmod 0755 {} +
find "$out" -type f -exec chmod 0644 {} +
chmod 0755 "$out/dist/helpers/zipimport" "$out/dist/helpers/thumb" "$out/dist/helpers/analyze"
tar -C "$stage" -czf "dist/$name-linux-$arch.tar.gz" "$name"
