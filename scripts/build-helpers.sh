#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
root=$PWD
out=${1:-"$root/dist/helpers"}
mkdir -p "$out"
out=$(cd "$out" && pwd)
export CGO_ENABLED=0
(cd container && go build -p 6 -trimpath -o "$out/zipimport" .)
(cd thumb && go build -p 6 -trimpath -o "$out/thumb" .)
(cd analyze && go build -p 6 -trimpath -o "$out/analyze" .)
