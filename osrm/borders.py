#!/usr/bin/env python3
"""Border relations of a map file -> one cutting line (GeoJSON) with a margin round it.

usage: borders.py <borders.geojsonseq> <out.geojson> <margin km> <ISO3166-2> [<ISO3166-2> ...]
The input is `osmium export` of the relations with these ISO3166-2 codes. Stops when a border is missing or not closed.
"""
import json
import math
import sys

from shapely.affinity import scale
from shapely.geometry import mapping, shape
from shapely.ops import unary_union

source, target, margin_km, codes = sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4:]
# "?TN-14" = not cut, only say how much of it lies inside the cut.
asked = [c[1:] for c in codes if c.startswith("?")]
codes = [c for c in codes if not c.startswith("?")]
found = {}
with open(source, encoding="utf-8") as lines:
    for line in lines:
        line = line.strip("\x1e\n ")
        if not line:
            continue
        feature = json.loads(line)
        code = feature["properties"].get("ISO3166-2")
        if code in codes + asked and feature["geometry"]["type"] in ("Polygon", "MultiPolygon"):
            found.setdefault(code, []).append(shape(feature["geometry"]))
            print(f"border {code}{'' if code in codes else ' (not cut, only asked about)'}: {feature['properties'].get('name')}")
missing = [c for c in codes if c not in found]
if missing:
    sys.exit(f"no closed border in the map file for: {', '.join(missing)}")

area = unary_union([g.buffer(0) for c in codes for g in found[c]])
# Kilometres east-west are made as long as north-south ones, so the margin is the same on every side.
lat = area.centroid.y
squeeze = math.cos(math.radians(lat))
flat = scale(area, xfact=squeeze, yfact=1, origin=(0, 0))
wide = flat.buffer((margin_km + 0.2) / 111.32).simplify(0.2 / 111.32)
out = scale(wide, xfact=1 / squeeze, yfact=1, origin=(0, 0))
km2 = lambda g: g.area * 111.32 ** 2
print(f"area {km2(flat):.0f} km2, with {margin_km:g} km margin {km2(wide):.0f} km2, box "
      + ",".join(f"{v:.3f}" for v in out.bounds) + " (west,south,east,north)")
print("border box without margin " + ",".join(f"{v:.3f}" for v in area.bounds))
for c in asked:
    other = unary_union([g.buffer(0) for g in found.get(c, [])])
    print(f"{c}: " + (f"{100 * other.intersection(out).area / other.area:.0f} of 100 parts of its area lie inside the cut with margin" if other.area else "no border in the map file"))
polygons = list(out.geoms) if out.geom_type == "MultiPolygon" else [out]
print(f"cutting line, [lng,lat], {len(polygons)} ring(s), {sum(len(g.exterior.coords) for g in polygons)} points, holes {sum(len(g.interiors) for g in polygons)}:")
for g in polygons:
    print("LINE " + json.dumps([[round(x, 4), round(y, 4)] for x, y in g.exterior.coords], separators=(",", ":")))
with open(target, "w", encoding="utf-8") as f:
    json.dump({"type": "Feature", "properties": {}, "geometry": mapping(out)}, f)
