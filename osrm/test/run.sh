#!/bin/bash
# Starts the image, reads the memory of osrm-routed itself, asks 300 routes and 300 matches.
#   run.sh <image> <work dir> <title> [more docker run words, e.g. --memory 2g --memory-swap 2g]
set -euo pipefail
IMAGE="$1"; WORK="$2"; TITLE="$3"; shift 3
HERE="$(cd "$(dirname "$0")" && pwd)"; URL=http://127.0.0.1:5055
echo "=== $TITLE"
ID="$(docker run -d -p 127.0.0.1:5055:5000 "$@" "$IMAGE")"
trap 'docker rm -f "$ID" > /dev/null' EXIT
started=$(date +%s)
until curl -sf -o /dev/null "$URL/nearest/v1/driving/18.0586,59.3303"; do
  [ "$(docker inspect -f '{{.State.Running}}' "$ID")" = true ] || { docker logs "$ID" | tail -n 20; docker inspect -f 'stopped: code {{.State.ExitCode}}, out of memory {{.State.OOMKilled}}' "$ID"; exit 1; }
  [ $(( $(date +%s) - started )) -lt 300 ] || { echo "not ready after 300 s"; docker logs "$ID" | tail -n 20; exit 1; }
  sleep 0.5
done
echo "ready after $(( $(date +%s) - started )) s"
PID="$(docker inspect -f '{{.State.Pid}}' "$ID")"
CG="/sys/fs/cgroup$(cut -d: -f3 "/proc/$PID/cgroup")"
memory() {
  printf 'memory %-14s %s  ' "$1:" "$(cat "/proc/$PID/comm")"
  awk '/^VmRSS|^VmHWM|^RssAnon|^RssFile/{printf "%s %d MB  ", $1, $2 / 1024}' "/proc/$PID/status"
  echo "| whole container now $(( $(cat "$CG/memory.current") / 1048576 )) MB, highest $(( $(cat "$CG/memory.peak") / 1048576 )) MB (file cache counted)"
}
memory "after load"
node "$HERE/measure.mjs" "$URL" routes "$WORK"; memory "after routes"
node "$HERE/measure.mjs" "$URL" matches "$WORK"; memory "after matches"
if [ "${SHOW:-}" = 1 ]; then node "$HERE/measure.mjs" "$URL" show "$WORK"; memory "at the end"; fi
docker inspect -f 'still running: {{.State.Running}}, out of memory: {{.State.OOMKilled}}, starts again: {{.RestartCount}}' "$ID"
