#!/bin/sh
# Builds the problem finder for every system into a folder, with checksums.
set -eu
mkdir -p "$1"
out=$(cd "$1" && pwd)
cd "$(dirname "$0")/../server"
build() { # system processor name
  CGO_ENABLED=0 GOOS=$1 GOARCH=$2 GOARM=6 go build -trimpath -buildvcs=false -ldflags="-s -w" -o "$out/finder-$3" ./cmd/finder
}
build darwin arm64 macos-arm64
build darwin amd64 macos-intel
build linux amd64 linux-amd64
build linux arm64 linux-arm64
build linux arm linux-arm
build windows amd64 windows-amd64.exe
build windows arm64 windows-arm64.exe
cd "$out"
if command -v sha256sum >/dev/null; then sha256sum finder-*; else shasum -a 256 finder-*; fi >SHA256SUMS
