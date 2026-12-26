#!/usr/bin/env python3
"""Chooses the fixed test routes ONCE, from the map data. The result is kept in routes.json; no later run makes it again.

usage: choose.py <route server> <dir with the area files> <out.json>
Only public places with a name in the map: stations, airports, squares, hospitals, town halls. No address of a person.
"""
import json
import random
import re
import sys
import urllib.error
import urllib.request
from collections import defaultdict

from roads import Roads, is_circle, may_enter, metres

AREAS = {"IDF": "ile-de-france", "STO": "stockholm-county", "TUN": "tunis-three"}
BIG = {"motorway", "trunk", "primary", "secondary", "motorway_link", "trunk_link", "primary_link"}
STREETS = {"residential", "tertiary", "secondary", "primary", "unclassified"}
AIRPORTS = {"IDF": [("Charles de Gaulle", (2.5711, 49.0040)), ("Orly", (2.3650, 48.7290))],  # where the public terminals are, about
            "STO": [("Arlanda", (17.9297, 59.6498)), ("Bromma", (17.9465, 59.3549))], "TUN": [("Tunis-Carthage", (10.2177, 36.8447))]}
NOT_PUBLIC = re.compile("cargo|fret|frakt|technic|club|aéro-|tunisavia|البضائع|تونيزافيا", re.I)
HOW_MANY = {"roundabout": 7, "motorway junction": 5, "tunnel": 3, "one-way centre": 3}


def ask(base, a, b):
    url = (f"{base}/route/v1/driving/{a[0]:.6f},{a[1]:.6f};{b[0]:.6f},{b[1]:.6f}"
           "?overview=full&geometries=geojson&steps=true&radiuses=500;500")
    try:
        with urllib.request.urlopen(url, timeout=30) as r:
            return json.load(r)["routes"][0]
    except urllib.error.HTTPError:  # NoRoute or NoSegment: not a usable pair
        return None


def spread(items, gap, count):
    """The first `count` of a ranked list that lie at least `gap` metres from each other. The place is an item's last part."""
    out = []
    for item in items:
        if all(metres(item[-1], o[-1]) >= gap for o in out):
            out.append(item)
            if len(out) == count:
                break
    return out


def connected(groups):
    """Ways that share a node are one thing."""
    owner, parent = {}, {}

    def root(i):
        while parent[i] != i:
            i = parent[i]
        return i

    for i, nodes in groups.items():
        parent[i] = i
        for n in nodes:
            if n in owner:
                parent[root(i)] = root(owner[n])
            owner[n] = i
    out = defaultdict(list)
    for i in groups:
        out[root(i)].append(i)
    return list(out.values())


def hard_places(r):
    """Every candidate, the hardest first and far enough apart: (rank, kind, name, map nodes a route must touch, place)"""
    def length(nodes):
        return sum(metres(r.at[a], r.at[b]) for a, b in zip(nodes, nodes[1:]))

    def middle(nodes):
        return sum(r.at[n][0] for n in nodes) / len(nodes), sum(r.at[n][1] for n in nodes) / len(nodes)

    def street(i):
        return r.tags(i).get("name") or r.tags(i).get("ref") or ""

    def crossing(nodes):
        return " / ".join(sorted({street(w) for n in nodes for _, w, _ in r.arms[n]} - {""})[:2])

    places = []
    # 7 roundabouts: the longest circles with at least four ways out that are not service roads.
    circles = []
    for group in connected({i: w[1] for i, w in enumerate(r.ways) if is_circle(w[2]) and may_enter(w[2])}):
        nodes = {n for i in group for n in r.ways[i][1]}
        exits = sum(1 for n in nodes for _, w, open_ in r.arms[n] if open_ and w not in group and r.tags(w).get("highway") != "service")
        if exits >= 4:
            name = next((street(i) for i in group if street(i)), "") or crossing(nodes)
            circles.append((-sum(length(r.ways[i][1]) for i in group), "roundabout", name, nodes, middle(list(nodes))))
    places += spread(sorted(circles, key=lambda c: c[0]), 1500, 40)
    # 5 motorway junctions: where most motorway or trunk links lie within 700 m.
    links = [(middle(w[1]), w) for w in r.ways if w[2].get("highway") in ("motorway_link", "trunk_link")]
    grid = defaultdict(list)
    for spot, _ in links:
        grid[(int(spot[0] * 50), int(spot[1] * 100))].append(spot)

    def crowd(spot):
        x, y = int(spot[0] * 50), int(spot[1] * 100)
        return sum(1 for i in (-1, 0, 1) for j in (-1, 0, 1) for s in grid[(x + i, y + j)] if metres(s, spot) < 700)

    junctions = [(-crowd(r.at[n]), "motorway junction", name or crossing([n]), {n}, r.at[n]) for n, name in r.junction_nodes.items() if n in r.arms]
    if len(spread(sorted(junctions, key=lambda c: c[0]), 3000, 5)) < 5:  # junctions not marked in the map: where a link begins
        junctions += [(-crowd(r.at[w[1][0]]), "motorway junction", crossing([w[1][0]]), {w[1][0]}, r.at[w[1][0]]) for _, w in links]
    places += spread(sorted(junctions, key=lambda c: c[0]), 3000, 30)
    # 3 tunnels: the longest ones of a big road.
    tunnels = []
    for i, (_, nodes, tags) in enumerate(r.ways):
        if tags.get("tunnel") == "yes" and tags.get("highway") in BIG:
            n = nodes[len(nodes) // 2]
            tunnels.append((-length(nodes), "tunnel", street(i), {n}, r.at[n]))
    places += spread(sorted(tunnels, key=lambda c: c[0]), 1000, 20)
    # 3 one-way centres: the squares of about 600 m with most crossings of one-way streets.
    cells = defaultdict(list)
    for n, arms in r.arms.items():
        single = {w for _, w, _ in arms if r.tags(w).get("oneway") == "yes" and r.tags(w).get("highway") in STREETS}
        if len(arms) >= 3 and len(single) >= 2:
            cells[(int(r.at[n][0] * 120), int(r.at[n][1] * 180))].append(n)
    centres = []
    for nodes in cells.values():
        spot = middle(nodes)
        n = min(nodes, key=lambda x: metres(r.at[x], spot))
        centres.append((-len(nodes), "one-way centre", crossing([n]), {n}, r.at[n]))
    places += spread(sorted(centres, key=lambda c: c[0]), 1500, 30)
    return places


def through(base, r, place, rng):
    """Two road points whose route really passes the place, taken from a ring round it."""
    _, kind, _, nodes, spot = place
    marks = {(round(r.at[n][0], 5), round(r.at[n][1], 5)) for n in nodes}
    for reach in ((700, 1100, 2000) if kind in ("roundabout", "one-way centre") else (1800, 3000, 5000)):
        ring = sorted(n for n in r.near(spot, reach) if metres(spot, r.at[n]) > reach * .75
                      and any(r.tags(w).get("highway") in BIG | {"tertiary"} for _, w, _ in r.arms[n]))
        if len(ring) < 2:
            continue
        best = None
        for _ in range(80):
            a, b = rng.sample(ring, 2)
            route = ask(base, r.at[a], r.at[b])
            if not route or route["distance"] > reach * 6:
                continue
            on = sum(1 for x, y in route["geometry"]["coordinates"] if (round(x, 5), round(y, 5)) in marks)
            if on and (best is None or on > best[0]):
                best = (on, r.at[a], r.at[b])
        if best:
            return best[1], best[2]
    return None


def main(base, folder, target):
    routes, hard = [], []
    for area, file in AREAS.items():
        r = Roads(f"{folder}/{file}.osm.pbf")
        rng = random.Random(f"movera-{area}")
        by_kind = defaultdict(dict)
        for kind, name, spot in sorted(r.places):
            if any(True for _ in r.near(spot, 250)):
                by_kind[kind].setdefault(name, spot)
        print(f"{area}: {len(r.ways)} roads; public places near a road: " + ", ".join(f"{k} {len(v)}" for k, v in by_kind.items()), flush=True)
        places = []
        for kind, count, gap in (("station", 60, 600), ("hospital", 30, 600), ("town hall", 40, 600), ("square", 50, 300)):
            named = sorted(by_kind[kind].items())
            places += spread([(f"{name} ({kind})", spot) for name, spot in rng.sample(named, len(named))], gap, count)
        air = [(f"{n} ({k}, {airport})", s) for airport, about in AIRPORTS[area] for k in ("terminal", "airport") for n, s in sorted(by_kind[k].items())
               if metres(about, s) < 2500 and not NOT_PUBLIC.search(n)]
        if not air:
            raise SystemExit(f"{area}: no public airport terminal found in the map")
        print("  airports: " + "; ".join(n for n, _ in air), flush=True)
        seen = set()
        for group, count, low, high in (("airport", 30, 3, 200), ("short", 90, .8, 4), ("middle", 50, 5, 18), ("long", 30, 20, 200)):
            made = 0
            for _ in range(40000):
                if made == count:
                    break
                if group == "airport":
                    a, b = rng.choice(air), rng.choice(places)
                    if made % 2:
                        a, b = b, a
                else:
                    a, b = rng.sample(places, 2)
                if not low <= metres(a[1], b[1]) / 1000 <= high or (a[0], b[0]) in seen:
                    continue
                seen.add((a[0], b[0]))
                if not ask(base, a[1], b[1]):
                    print(f"  left out, no route: {a[0]} -> {b[0]}", flush=True)
                    continue
                made += 1
                routes.append({"id": f"{area}-{group}-{made:02d}", "area": area, "from": a[0], "to": b[0],
                               "a": [round(v, 6) for v in a[1]], "b": [round(v, 6) for v in b[1]]})
            print(f"  {group}: {made} of {count}", flush=True)
        hard_places_of = defaultdict(list)
        for place in hard_places(r):
            hard_places_of[place[1]].append(place)
        made = []
        for kind, count in HOW_MANY.items():
            got = 0
            for place in (p for p in hard_places_of[kind] if got < count):
                pair = through(base, r, place, rng)
                print(f"  {kind}, {place[2]}, {place[4][1]:.5f},{place[4][0]:.5f}: {'ok' if pair else 'no route through it, the next one is taken'}", flush=True)
                if pair:
                    got += 1
                    made.append((kind, place[2], place[4], *pair))
        ports = AIRPORTS[area] if len(AIRPORTS[area]) > 1 else AIRPORTS[area] * 2
        for turn_no, (airport, about) in enumerate(ports):  # the airports' own roads: one way in, one way out
            name, spot = min((p for p in air if airport in p[0]), key=lambda p: metres(p[1], about), default=(airport, about))
            ring = sorted(n for n in r.near(spot, 5000) if metres(spot, r.at[n]) > 3500 and any(r.tags(w).get("highway") in BIG for _, w, _ in r.arms[n]))
            far = next((r.at[n] for n in rng.sample(ring, len(ring)) if ask(base, r.at[n], spot) and ask(base, spot, r.at[n])), None)
            print(f"  airport road, {name}: {'ok' if far else 'NO ROUTE'}", flush=True)
            if far:
                made.append(("airport road", name + (": out" if turn_no else ": in"), spot, *((spot, far) if turn_no else (far, spot))))
        print(f"  hard places: {len(made)} of 20", flush=True)
        for number, (kind, name, spot, a, b) in enumerate(made, 1):
            hard.append({"id": f"{area}-hard-{number:02d}", "area": area, "kind": kind, "name": name,
                         "at": [round(v, 6) for v in spot], "a": [round(v, 6) for v in a], "b": [round(v, 6) for v in b]})
    note = "Fixed list, chosen once by choose.py. Public places only. Places and names: OpenStreetMap contributors, ODbL."
    rows = [",\n".join(json.dumps(x, ensure_ascii=False) for x in part) for part in (routes, hard)]
    with open(target, "w", encoding="utf-8") as f:
        f.write(f'{{"note":{json.dumps(note)},\n"routes":[\n{rows[0]}\n],\n"hard":[\n{rows[1]}\n]}}\n')


if __name__ == "__main__":
    main(*sys.argv[1:4])
