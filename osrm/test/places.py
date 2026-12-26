#!/usr/bin/env python3
"""Cuts the small piece of map around every doubtful place out of the area files, with the route driven there, so that a person can look at it.

usage: places.py <routes.json> <dir with the area files> <answers.json> <out.json>
"""
import json
import re
import sys

import osmium

from check import AREAS, Check
from roads import Roads

REACH = 300  # metres of map kept around a place
TITLES = ("opposite side", "merge to the other side", "turns on the line that no step says", "more than one grade")


def slim(answer):
    route = answer["routes"][0]
    steps = [{k: s[k] for k in ("name", "ref", "distance", "geometry", "maneuver") if k in s} for leg in route["legs"] for s in leg["steps"]]
    return {"code": "Ok", "routes": [{"distance": route["distance"], "geometry": route["geometry"], "legs": [{"steps": steps}]}]}


def main():
    listed, folder, answered, target = sys.argv[1:5]
    with open(listed, encoding="utf-8") as f:
        data = json.load(f)
    with open(answered, encoding="utf-8") as f:
        answers = json.load(f)
    out = {"places": [], "answers": {}, "maps": {}}
    for area, file in AREAS.items():
        path = f"{folder}/{file}.osm.pbf"
        roads = Roads(path)
        c = Check(roads, "newer", area)
        for r in data["routes"]:
            if r["area"] == area:
                c.route(r["id"], answers[r["id"]])
        found = []
        for row in c.lists["roundabout exits that differ"]:
            rid, said, a, b, p, why, lat, lon = re.match(
                r"(\S+): said (\d+), on the map (\d+) \(without service roads (\d+), with private ones (\d+)\): ([^,]+), ([\d.]+),([\d.]+)", row).groups()
            found.append({"area": area, "title": "exit: " + why, "route": rid, "said": int(said), "counts": [int(a), int(b), int(p)], "at": [float(lon), float(lat)], "row": row})
        for (title, *_), (rid, spot) in sorted(c.cases.items()):
            if title in TITLES:
                rows = [x for x in c.lists[title] if f"{spot[1]:.6f},{spot[0]:.6f}" in x]
                found.append({"area": area, "title": title, "route": rid, "at": list(spot), "rows": rows})
        keep = {w for f in found for n in roads.near(f["at"], REACH) for _, w, _ in roads.arms[n]}
        ids = {roads.ways[w][0] for w in keep}
        nodes = {n for w in keep for n in roads.ways[w][1]}
        full, signs = {}, []
        for o in osmium.FileProcessor(path).with_filter(osmium.filter.EmptyTagFilter()):
            if o.is_way() and o.id in ids:
                full[o.id] = {t.k: t.v for t in o.tags}
            elif o.is_relation() and "restriction" in (o.tags.get("type") or ""):
                members = [(m.type, m.ref, m.role) for m in o.members]
                if any(ref in (nodes if kind == "n" else ids) for kind, ref, role in members if role == "via"):
                    signs.append({"tags": {t.k: t.v for t in o.tags}, "members": members})
        out["maps"][area] = {"nodes": {str(n): roads.at[n] for n in nodes}, "ways": [[roads.ways[w][0], roads.ways[w][1], full.get(roads.ways[w][0], roads.tags(w))] for w in sorted(keep)], "signs": signs}
        out["places"] += found
        out["answers"].update({f["route"]: slim(answers[f["route"]]) for f in found})
        print(f"{area}: {len(found)} places kept, {len(keep)} roads, {len(signs)} turn signs in the map there")
        del roads
    with open(target, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
