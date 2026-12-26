# Route server proof (OSRM, three areas)

A measurement, not a service. Nothing here is used by the server in `src/`, nothing is deployed, no secret is used.

It builds ONE map package from OpenStreetMap data (Geofabrik extracts) and measures the memory it really needs:

- Paris and the whole Ile-de-France
- the whole Stockholm county (Stockholms lan)
- Tunisia: the governorates Tunis, Ben Arous and Ariana

Each area is cut along its real border, read from the map data itself, with 5 km more on every side.

| File | What it does |
|---|---|
| `fetch.sh` | downloads the extracts (HTTPS) |
| `borders.py` | border relation + 5 km = the cutting line |
| `cut.sh` | cuts the areas and merges them into one file |
| `prepare.sh` | extract, partition, customize (car profile, MLD), with the peak memory of each step |
| `Dockerfile`, `start.sh`, `healthcheck.sh` | the small runtime image with the prepared data inside |
| `test/measure.mjs` | asks 300 routes and 300 matches, 8 at a time |
| `test/run.sh` | starts the image, reads the memory of `osrm-routed`, runs the asks |

It runs in `.github/workflows/osrm-proof.yml`, on a push to the branch `claude/osrm-turns-proof` or by hand.
Map data: (c) OpenStreetMap contributors, ODbL.
