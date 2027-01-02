#!/bin/sh
# For a run on main that is started again: it still has its old commit, and publishing that would
# put "latest" and the downloads back to it. Needs gh, signed in.
set -eu
newest=$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)
[ "$newest" = "$GITHUB_SHA" ] && exit 0
echo "main has moved on to ${newest:-an unknown commit}, so this older commit isn't published any more. Run the checks of that one again instead, if they failed." >&2
exit 1
