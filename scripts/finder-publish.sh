#!/bin/sh
# Replaces the problem finder's downloads with those in a folder. With "no-mac" as well, those
# for the Mac stay as they are, because this build wasn't tried on one. If one of them isn't
# there, it sets the step's output "missing", as only a run with a Mac can bring it back.
# Needs gh, signed in.
set -eu
cd "$1"
list() { there=$(gh release view finder --json assets --jq '.assets[] | "\(.name) \(.size) \(.state)"'); }
macs=''
if [ "${2:-}" = no-mac ]; then
  macs=$(ls | grep '^finder-macos-' || true)
  rm -f finder-macos-*
  old=$(mktemp -d)
  touch "$old/SHA256SUMS"
  list || { sleep "${WAIT:-20}"; list; }
  # An earlier run may have left it out, see below. Then there is nothing to keep.
  if echo "$there" | grep -q '^SHA256SUMS .* uploaded$'; then
    sums() { gh release download finder --pattern SHA256SUMS --dir "$old" --clobber; }
    sums || { sleep "${WAIT:-20}"; sums; }
  fi
  { grep -v ' [ *]*finder-macos-' SHA256SUMS; grep ' [ *]*finder-macos-' "$old/SHA256SUMS" || true; } >"$old/new"
  mv "$old/new" SHA256SUMS
fi

# gh deletes each old file before it sends the new one. If GitHub has trouble halfway,
# downloads are missing, so all of it is done again until everything is there.
complete() {
  list || return 1
  for f in *; do
    echo "$there" | grep -qxF "$f $(($(wc -c <"$f"))) uploaded" || { echo "$f isn't there" >&2; return 1; }
  done
}
for try in 1 2 3 4 5; do
  if gh release upload finder ./* --clobber && complete; then
    for f in $macs; do
      echo "$there" | grep -q "^$f .* uploaded$" && grep -q " [ *]*$f\$" SHA256SUMS && continue
      echo "$f or its checksum isn't there, and needs a run with a Mac" >&2
      echo missing=yes >>"${GITHUB_OUTPUT:-/dev/null}"
    done
    exit 0
  fi
  echo "try $try to replace the downloads failed" >&2
  [ "$try" = 5 ] || sleep $((try * ${WAIT:-20}))
done
exit 1
