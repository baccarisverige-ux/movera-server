#!/bin/bash
# Starts the route server. Only for a PRIVATE network (never publish this port).
set -euo pipefail
exec osrm-routed --algorithm mld --ip 0.0.0.0 --port "${PORT:-5000}" --max-viaroute-size 100 --max-matching-size 100 ${OSRM_EXTRA:-} /data/region.osrm
