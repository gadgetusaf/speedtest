#!/bin/sh
# Opens the page of a running server in Chrome, and fails if its scripts don't start:
#   scripts/page-starts.sh http://127.0.0.1:8080/
# web/main.ts takes the note "old" away once the page is there, so this depends on no timing.
# A few tries, as Chrome itself can fail to start on a busy computer.
set -eu
dir=$(mktemp -d)
trap 'rm -rf "$dir" 2>/dev/null || true' EXIT
for try in 1 2 3; do
  timeout -k 5 60 "${CHROME:-google-chrome}" --headless=new --no-sandbox --disable-gpu --no-first-run --disable-background-networking \
    --user-data-dir="$dir/$try" --dump-dom "$1" >"$dir/page" 2>"$dir/said" || true
  if grep -q '<button' "$dir/page" && ! grep -q 'id="old"' "$dir/page"; then
    echo "the page starts"
    exit 0
  fi
  echo "try $try: the page didn't start" >&2
done
tail -n 20 "$dir/said" >&2
head -c 3000 "$dir/page" >&2
exit 1
