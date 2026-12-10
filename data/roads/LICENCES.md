# Road data (map cars on roads)

The road files are built offline by `npm run roads:build` from OpenStreetMap extracts published by Geofabrik
(download.geofabrik.de) and are **not** in this repository: only `manifest.json` (file names and sha256) and
`areas.json` (the areas to build) are. The server loads the files from `ROADS_DIR`.

| Data | Source | Licence | Credit |
|---|---|---|---|
| Road geometry (drivable roads only) | OpenStreetMap, via Geofabrik extracts | ODbL 1.0 | "© OpenStreetMap contributors" |

The credit must be shown wherever the cars placed on these roads are shown (the rider app's legal / about screen).
Owner decision 2026-12-10: OpenStreetMap is used for road geometry (the area outlines in `data/areas` stay without
OpenStreetMap data, owner 2026-11-25).
