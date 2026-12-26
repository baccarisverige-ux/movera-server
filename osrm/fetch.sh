#!/bin/bash
# Downloads the OpenStreetMap extracts from Geofabrik (HTTPS). The five neighbours of Ile-de-France are needed for the
# 5 km outside its border: the Ile-de-France extract itself stops at the border.
set -euo pipefail
OUT="${1:?usage: fetch.sh <dir>}"; mkdir -p "$OUT"
for path in africa/tunisia europe/france/ile-de-france europe/france/picardie europe/france/haute-normandie \
            europe/france/centre europe/france/bourgogne europe/france/champagne-ardenne europe/sweden; do
  curl --fail --silent --show-error --location --retry 4 --retry-connrefused --retry-delay 60 \
    -o "$OUT/$(basename "$path").osm.pbf" "https://download.geofabrik.de/$path-latest.osm.pbf"
  printf '%-18s %12d bytes  map of %s\n' "$(basename "$path")" "$(stat -c %s "$OUT/$(basename "$path").osm.pbf")" \
    "$(osmium fileinfo -g header.option.osmosis_replication_timestamp "$OUT/$(basename "$path").osm.pbf")"
done
