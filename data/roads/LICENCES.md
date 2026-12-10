# Road data (map cars on roads)

The road files (`*.bin`) are built by `npm run roads:build` (the "Road files" workflow, on a GitHub runner) from
OpenStreetMap extracts published by Geofabrik (download.geofabrik.de). They are kept in this directory, one per
service zone, so the image needs no download at build time and costs nothing to store: `se-stockholm.bin` (Z001),
`fr-paris.bin` (FR-PC), `tn-tunis.bin` (TN-TC), extracts of 2026-12-10. `manifest.json` names each file with its sha256;
the server uses a file only when its bytes match. `areas.json` lists the areas to build.

They are a database derived from OpenStreetMap and are open under the same licence (ODbL 1.0): anyone may copy and
reuse them with the credit below.

| Data | Source | Licence | Credit |
|---|---|---|---|
| Road geometry (drivable roads only) | OpenStreetMap, via Geofabrik extracts | ODbL 1.0 | "© OpenStreetMap contributors" |

The credit must be shown wherever the cars placed on these roads are shown (the rider app's legal / about screen).
Owner decision 2026-12-10: OpenStreetMap is used for road geometry (the area outlines in `data/areas` stay without
OpenStreetMap data, owner 2026-11-25).
