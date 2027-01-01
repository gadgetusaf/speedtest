#!/bin/sh
# Starts the problem finder's Docker image the way the README does, and fails if it doesn't
# watch or stops again. Whether the internet works here doesn't matter. Takes about a minute:
#   scripts/finder-image.sh IMAGE
set -eu
name=${NAME:-finder-check}
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; docker volume rm "$name" >/dev/null 2>&1 || true' EXIT
docker run -d --name "$name" --restart unless-stopped --network host \
  --cap-drop ALL --cap-add NET_RAW -e TZ=America/New_York -v "$name:/data" "$1" >/dev/null
# It saves at the start and then once a minute, so minutes show that it goes on watching.
for _ in $(seq 18); do
  sleep "${WAIT:-10}"
  if docker exec "$name" /finder report 2>&1 | grep 'Watched for .* min '; then
    # A finder that keeps crashing is started again by Docker, and could look fine for a moment.
    again=$(docker inspect -f '{{.RestartCount}}' "$name")
    [ "$again" = 0 ] && exit 0
    echo "it was started again $again times" >&2
    break
  fi
done
docker logs --tail 30 "$name" >&2
exit 1
