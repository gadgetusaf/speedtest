#!/bin/sh
# Gives a published image its commit's number as a tag, unless there is one: an existing tag is
# never moved, as owners go back to it. The weekly run does this for a push whose own run failed.
# Needs docker, signed in:
#   scripts/image-tag.sh NAME COMMIT DIGEST
set -eu
tag=$1:$2
for try in 1 2 3; do
  if said=$(docker buildx imagetools inspect "$tag" 2>&1); then
    echo "$tag is there already"
    exit 0
  fi
  case $said in
    *"$tag: not found"*) exec docker buildx imagetools create -t "$tag" "$1@$3" ;;
  esac
  # Anything else is trouble with the registry, and says nothing about the tag.
  echo "try $try to look for $tag failed: $said" >&2
  [ "$try" = 3 ] || sleep "${WAIT:-20}"
done
exit 1
