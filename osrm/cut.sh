#!/bin/bash
# Cuts the three areas (real border + margin) and merges them into one map file.
set -euo pipefail
IN="${1:?usage: cut.sh <extracts dir> <out dir>}"; OUT="${2:?}"; MARGIN_KM="${MARGIN_KM:-5}"
HERE="$(cd "$(dirname "$0")" && pwd)"; mkdir -p "$OUT"
size() { printf '%-26s %12d bytes\n' "$(basename "$1")" "$(stat -c %s "$1")"; }
single() { # one object must be in the file once only: OSRM and osmium both count on it
  [ "$(osmium fileinfo -e -g data.multiple_versions "$1")" = no ] || { echo "$1 holds two versions of one object" >&2; exit 1; }
}
cut_area() { # name, map file, border codes
  local name="$1" map="$2"; shift 2
  osmium tags-filter --overwrite -o "$OUT/$name-border.osm.pbf" "$map" "r/ISO3166-2=$(IFS=,; echo "${*#\?}")"
  osmium export --overwrite -f geojsonseq --geometry-types=polygon -o "$OUT/$name-border.geojsonseq" "$OUT/$name-border.osm.pbf"
  python3 "$HERE/borders.py" "$OUT/$name-border.geojsonseq" "$OUT/$name.geojson" "$MARGIN_KM" "$@"
  osmium extract --overwrite --polygon "$OUT/$name.geojson" --strategy smart -o "$OUT/$name.osm.pbf" "$map"
  size "$OUT/$name.osm.pbf"
}
osmium merge --overwrite -o "$OUT/france-part.osm.pbf" "$IN"/{ile-de-france,picardie,haute-normandie,centre,bourgogne,champagne-ardenne}.osm.pbf
single "$OUT/france-part.osm.pbf"
cut_area ile-de-france "$OUT/france-part.osm.pbf" FR-IDF
rm "$OUT/france-part.osm.pbf"
cut_area stockholm-county "$IN/sweden.osm.pbf" SE-AB
cut_area tunis-three "$IN/tunisia.osm.pbf" TN-11 TN-12 TN-13 "?TN-14" # TN-14 = Manouba, the neighbour
osmium merge --overwrite -o "$OUT/region.osm.pbf" "$OUT"/{ile-de-france,stockholm-county,tunis-three}.osm.pbf
single "$OUT/region.osm.pbf"
size "$OUT/region.osm.pbf"
