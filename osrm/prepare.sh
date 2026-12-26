#!/bin/bash
# Map file -> OSRM files (car profile, MLD), with the time and the peak memory of every step.
# The peak is the process's own high-water mark (VmHWM), read from the host every half second, and OSRM's own line.
set -euo pipefail
IMAGE="${1:?usage: prepare.sh <osrm image> <region.osm.pbf> <out dir>}"; PBF="${2:?}"; OUT="${3:?}"
mkdir -p "$OUT"; chmod 777 "$OUT"; cp "$PBF" "$OUT/region.osm.pbf"
PROFILE="$(docker run --rm --entrypoint sh "$IMAGE" -c 'find /opt /usr/local/share /usr/share -name car.lua 2>/dev/null | head -n 1')"
[ -n "$PROFILE" ] || { echo "car.lua not found in $IMAGE" >&2; exit 1; }
echo "image $IMAGE   profile $PROFILE"
step() {
  local name="$1"; shift
  local started id pid peak=0 now
  started=$(date +%s)
  id="$(docker run -d -v "$(realpath "$OUT"):/data" --entrypoint "$name" "$IMAGE" "$@")"
  pid="$(docker inspect -f '{{.State.Pid}}' "$id")"
  while now="$(awk '/^VmHWM/{print $2}' "/proc/$pid/status" 2>/dev/null)" && [ -n "$now" ]; do peak="$now"; sleep 0.5; done
  local code; code="$(docker wait "$id")"
  docker logs "$id" > "$OUT/../$name.log" 2>&1; docker rm "$id" > /dev/null
  [ "$code" = 0 ] || { tail -n 30 "$OUT/../$name.log"; echo "$name failed ($code)" >&2; exit 1; }
  printf '%-15s %5d s   peak memory %6d MB   (OSRM says: %s)\n' "$name" "$(( $(date +%s) - started ))" "$((peak / 1024))" \
    "$(grep -oiE 'peak bytes used: [0-9]+' "$OUT/../$name.log" | tail -n 1 || true)"
}
step osrm-extract -p "$PROFILE" /data/region.osm.pbf
step osrm-partition /data/region.osrm
step osrm-customize /data/region.osrm
sudo rm -f "$OUT/region.osm.pbf"
# OSRM writes one file (fileIndex) that only its owner may read: a docker build by another user would copy it EMPTY.
sudo chmod -R a+rX "$OUT"
echo "prepared data: $(du -sm "$OUT" | cut -f1) MB in $(ls "$OUT" | wc -l) files"
