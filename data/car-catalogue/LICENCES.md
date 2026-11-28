# Car catalogue data (v0.18.178 car make/model picker)

Built offline from the Rules repo's `plan/car-catalogue/car-catalogue-seed-v1.json` (2026-11-28); ids added at build time
(`makeId = slug(make)`, `modelId = makeId + "." + slug(model)`, GM condition 4). The server inserts these rows at boot
(`src/carCatalogue/seed.ts`, INSERT ... ON CONFLICT (id) DO NOTHING: an admin rename or hide is never undone).

| File | Source | Licence | Credit | Checked | Years |
|---|---|---|---|---|---|
| seed-v1.json | European Environment Agency (EEA), "Monitoring of CO2 emissions from passenger cars" (makes and commercial names of new cars registered in the EU, Iceland and Norway, incl. Sweden and France), https://www.eea.europa.eu/en/datahub/datahubitem-view/fa8b1229-3db6-495d-b18e-9c9b3267c02b ; read as data via npm `@meterapp/vehicle-db` 2.88.0 (ISC, sourceId `eea-co2-monitoring`, no package code run) | **CC BY 4.0** | "Contains data from the European Environment Agency (EEA), CO2 monitoring of new passenger cars, CC BY 4.0." (shown in the admin catalogue card and in the driver app's make picker) | 2026-11-28 | 2010-2025 |

Licence as stated on the EEA page itself (fetched 2026-11-28, GM condition 2), use limitation:
"License CC-BY 4.0 (https://creativecommons.org/licenses/by/4.0/). Copyright holder: Directorate-General for Climate Action (DG-CLIMA)."

Selection: a Movera editorial short list of common SE/FR taxi and VTC makes/models (40 makes, 317 models); each kept
model is present in the EEA data since 2010 (`eeaYears` = first/last year seen). Changes made: names normalised to the
common spelling (e.g. "Škoda", "Citroën"), ids added. No OSM data.
