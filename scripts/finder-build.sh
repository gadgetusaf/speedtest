#!/bin/sh
# Builds the problem finder for every system into a folder, with checksums. Needs Node
# and `npm ci` first, for the page that it shows at home.
set -eu
mkdir -p "$1"
out=$(cd "$1" && pwd)
cd "$(dirname "$0")/.."
# Which version it is, unless it has changes that no commit has. Then it is a development build.
COMMIT='' COMMIT_DATE=''
if changes=$(git status --porcelain -- engine server web scripts package.json package-lock.json tsconfig.json 2>/dev/null) && [ -z "$changes" ]; then
  COMMIT=$(git rev-parse HEAD)
  COMMIT_DATE=$(git log -1 --format=%cs)
fi
npm run build:home
cd server
build() { # system processor name
  CGO_ENABLED=0 GOOS=$1 GOARCH=$2 GOARM=6 go build -trimpath -buildvcs=false -ldflags="-s -w -X speedtest/version.Commit=$COMMIT -X speedtest/version.Date=$COMMIT_DATE" -o "$out/finder-$3" ./cmd/finder
  grep -aq '<title>Test at home</title>' "$out/finder-$3" || { echo "finder-$3 has no page for tests at home" >&2; exit 1; }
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
