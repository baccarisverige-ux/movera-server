#!/usr/bin/env python3
"""Draws every doubtful place kept by places.py and, at a circle, numbers the ways out in the order a driver passes them.

usage: look.py <places.json> <out dir>
Two roads can meet the circle at one point. Which of them the driver passes is told by their angles: the outside of the circle is
walked from where the circle comes from to where it goes.
"""
import json
import math
import os
import sys
from collections import defaultdict
from html import escape

from check import Check
from roads import Roads, heading, is_circle, metres, turn, ways_open

SIZE = 640


class Piece(Roads):
    """The roads of one kept piece of map."""

    def __init__(self, kept):
        self.at = {int(n): tuple(p) for n, p in kept["nodes"].items()}
        self.ways, self.arms, self.by_spot, self.cells = [], defaultdict(list), defaultdict(list), defaultdict(list)
        self.signs = kept["signs"]
        for index, (ref, nodes, tags) in enumerate(kept["ways"]):
            self.ways.append((ref, nodes, tags))
            along, against = ways_open(tags)
            for a, b in zip(nodes, nodes[1:]):
                if a != b:
                    self.arms[a].append((b, index, along))
                    self.arms[b].append((a, index, against))
        for n in self.arms:
            lon, lat = self.at[n]
            self.by_spot[(round(lon * 1e6), round(lat * 1e6))].append(n)
            self.cells[(int(lon * 200), int(lat * 200))].append(n)


def far(roads, a, b, w, reach):
    """The place about `reach` metres along road w from node a through node b."""
    nodes = roads.ways[w][1]
    spots = [i for i, n in enumerate(nodes) if n == a and (nodes[i + 1:i + 2] == [b] or (i and nodes[i - 1] == b))]
    i = spots[0]
    step = 1 if nodes[i + 1:i + 2] == [b] else -1
    left, here = reach, roads.at[a]
    while 0 <= i + step < len(nodes):
        there = roads.at[nodes[i + step]]
        d = metres(here, there)
        if d >= left:
            return here[0] + (there[0] - here[0]) * left / d, here[1] + (there[1] - here[1]) * left / d
        left, here, i = left - d, there, i + step
    return here


def outside(roads, node, onward, other):
    """0..360 clockwise from where the circle goes: on the outer (right) side the small numbers are further along."""
    return (heading(roads.at[node], other) - heading(roads.at[node], roads.at[onward])) % 360


def circle(roads, line, nodes, start, end):
    """[(node index, neighbour, road, 'in' | 'out' | 'before', angle)] in driving order; the last 'out' is the one taken."""
    rows = []
    for j in range(start, end + 1):
        onward = nodes[j + 1] if j < end else next((m for m, w, o in roads.arms[nodes[j]] if o and is_circle(roads.tags(w)) and m != nodes[j - 1]), None)
        back = nodes[j - 1]
        here = []
        for m, w, open_ in roads.arms[nodes[j]]:
            if is_circle(roads.tags(w)):
                continue
            angle = outside(roads, nodes[j], onward, far(roads, nodes[j], m, w, 12)) if onward else 0
            here.append([j, m, w, "out" if open_ else "in", angle])
        here.sort(key=lambda x: -x[4])  # walked from upstream to downstream
        if j == start:
            mine = next((x[4] for x in here if x[1] == back), None)
            for x in here:
                if x[1] == back or (mine is not None and x[4] >= mine):
                    x[3] = "before" if x[3] == "out" or x[1] == back else "in"
        rows += here
        if j == end:
            while rows and rows[-1][1] != nodes[j + 1]:
                x = rows.pop()
                x[3] = "after" if x[3] == "out" else "in"
                rows.insert(0, x)
    return rows


def of_step(c, answer, at):
    """line, nodes, first and last circle point of the roundabout said at `at`"""
    route = answer["routes"][0]
    line = [tuple(p) for p in route["geometry"]["coordinates"]]
    nodes = c.r.nodes_of_line(line)
    out = []
    for i, p in enumerate(line):
        if metres(p, at) > 0.3:
            continue
        start = i
        while start + 1 < len(line) and start < i + 4 and not (nodes[start] and nodes[start + 1] and is_circle(c.edge_tags(nodes[start], nodes[start + 1]))):
            start += 1
        end = start
        while end + 1 < len(line) and nodes[end] and nodes[end + 1] and is_circle(c.edge_tags(nodes[end], nodes[end + 1])):
            end += 1
        if end > start and end + 1 < len(line) and nodes[end + 1]:
            out.append((line, nodes, start, end))
    return out


def text_of(tags):
    parts = [tags.get("highway", "?"), tags.get("name") or tags.get("ref") or "-"]
    parts += [f"{k}={tags[k]}" for k in ("service", "access", "motor_vehicle", "vehicle", "oneway", "lanes") if k in tags]
    return " ".join(parts)


def draw(title, under, centre, half, line, steps, roads, signs=()):
    k = math.cos(math.radians(centre[1]))
    scale = SIZE / (2 * half)

    def xy(p):
        return SIZE / 2 + (p[0] - centre[0]) * k * 111_195 * scale, 50 + SIZE / 2 - (p[1] - centre[1]) * 111_195 * scale

    def path(points):
        return "M" + "L".join(f"{x:.1f} {y:.1f}" for x, y in map(xy, points))

    out = [f'<clipPath id="c"><rect x="0" y="50" width="{SIZE}" height="{SIZE}"/></clipPath><g clip-path="url(#c)">']
    ways = {w for n in roads.near(centre, half * 2) for _, w, _ in roads.arms[n]}
    for w in sorted(ways):
        tags, points = roads.tags(w), [roads.at[n] for n in roads.ways[w][1]]
        service = tags.get("highway") == "service"
        wide = 11 if is_circle(tags) or tags.get("highway", "").split("_")[0] in ("motorway", "trunk", "primary", "secondary") else 5 if service else 8
        out.append(f'<path d="{path(points)}" fill="none" stroke="#cfd3d8" stroke-width="{wide}"{" stroke-dasharray=\"8 4\"" if service else ""}/>')
        along, against = ways_open(tags)
        if along != against:  # white arrows: one way only
            since = 0
            for a, b in zip(points, points[1:]) if along else zip(points[::-1], points[-2::-1]):
                since += metres(a, b)
                if since > half / 6:
                    since = 0
                    (xa, ya), (xb, yb) = xy(a), xy(b)
                    out.append(f'<path d="M-4 -4L5 0L-4 4Z" fill="#6b7280" transform="translate({(xa + xb) / 2:.1f} {(ya + yb) / 2:.1f}) rotate({math.degrees(math.atan2(yb - ya, xb - xa)):.0f})"/>')
    out.append(f'<path d="{path(line)}" fill="none" stroke="#1565c0" stroke-width="4" stroke-linejoin="round"/>')
    since = 0
    for a, b in zip(line, line[1:]):
        since += metres(a, b)
        if since > half / 4:
            since = 0
            (xa, ya), (xb, yb) = xy(a), xy(b)
            out.append(f'<path d="M-7 -7L8 0L-7 7Z" fill="#0b3c78" transform="translate({(xa + xb) / 2:.1f} {(ya + yb) / 2:.1f}) rotate({math.degrees(math.atan2(yb - ya, xb - xa)):.0f})"/>')
    for n, p in steps:
        x, y = xy(p)
        out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="3.5" fill="#b71c1c"/><text x="{x + 6:.1f}" y="{y - 6:.1f}" font-size="12" fill="#b71c1c" font-weight="bold">step {n}</text>')
    for mark, colour, p, name in signs:
        x, y = xy(p)
        out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="12" fill="{colour}"/><text x="{x:.1f}" y="{y + 4:.1f}" font-size="12" fill="#fff" text-anchor="middle" font-weight="bold">{mark}</text>'
                   f'<text x="{x + 15:.1f}" y="{y + 4:.1f}" font-size="11">{escape(name)}</text>')
    metre = 10 ** math.floor(math.log10(half))
    out.append(f'</g><rect x="0" y="50" width="{SIZE}" height="{SIZE}" fill="none" stroke="#9aa0a6"/><path d="M12 {36 + SIZE}h{metre * scale:.1f}" stroke="#000" stroke-width="3"/><text x="12" y="{28 + SIZE}" font-size="12">{metre} m</text>')
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {SIZE} {SIZE + 70}" font-family="DejaVu Sans, Noto Sans Arabic, sans-serif"><rect width="100%" height="100%" fill="#fff"/>'
            f'<text x="4" y="18" font-size="14" font-weight="bold">{escape(title)}</text><text x="4" y="40" font-size="12">{escape(under)}</text>' + "".join(out)
            + f'<text x="4" y="{SIZE + 65}" font-size="11">© OpenStreetMap contributors (ODbL). Blue: the way driven. Grey arrows: one way. Dashed: service road.</text></svg>')


def main():
    with open(sys.argv[1], encoding="utf-8") as f:
        kept = json.load(f)
    target = sys.argv[2]
    os.makedirs(target, exist_ok=True)
    out = {"exits": [], "others": []}
    pieces = {area: Piece(m) for area, m in kept["maps"].items()}
    groups = {}
    for p in kept["places"]:
        c = Check(pieces[p["area"]], "look", p["area"])
        answer = kept["answers"][p["route"]]
        if not p["title"].startswith("exit: "):
            out["others"].append((p, None))
            continue
        for line, nodes, start, end in of_step(c, answer, p["at"])[:1]:
            key = (p["area"], p["title"], p["said"], nodes[start - 1], tuple(nodes[start:end + 2]))
            groups.setdefault(key, {"p": p, "at": (line, nodes, start, end), "routes": []})["routes"].append(p["route"])
    for number, (key, g) in enumerate(groups.items(), 1):
        p, (line, nodes, start, end) = g["p"], g["at"]
        roads = pieces[p["area"]]
        rows = circle(roads, line, nodes, start, end)
        n, bare, marks, told = 0, 0, [], []
        for j, m, w, kind, angle in rows:
            tags = roads.tags(w)
            place = far(roads, nodes[j], m, w, 22)
            mark, colour = {"in": ("in", "#9e9e9e"), "before": ("E", "#1565c0") if m == nodes[start - 1] and j == start else ("x", "#6d4c41"), "after": ("x", "#6d4c41"), "out": ("", "#2e7d32")}[kind]
            if kind == "out":
                n += 1
                bare += tags.get("highway") != "service" or m == nodes[end + 1]
                mark = str(n)
                if j == end and m == nodes[end + 1]:
                    colour = "#1565c0"
            marks.append((mark, colour, place, tags.get("name:fr") or tags.get("name") or tags.get("ref") or ""))
            told.append(f"point {j - start}, {mark}, {angle:.0f} degrees: {text_of(tags)}")
        ident = f"{p['area']}-exit-{number:03d}"
        ring = [line[x] for x in range(start, end + 1)]
        whole = [roads.at[x] for w in {w for x in nodes[start:end + 1] for _, w, _ in roads.arms[x] if is_circle(roads.tags(w))} for x in roads.ways[w][1]] or ring
        centre = ((min(q[0] for q in whole) + max(q[0] for q in whole)) / 2, (min(q[1] for q in whole) + max(q[1] for q in whole)) / 2)
        half = max(metres(centre, q) for q in whole) + 38
        row = {"id": ident, "area": p["area"], "title": p["title"], "said": p["said"], "ours": p["counts"], "driver": n, "driver_without_service": bare, "routes": g["routes"], "at": p["at"], "roads": told}
        out["exits"].append(row)
        with open(f"{target}/{ident}.svg", "w", encoding="utf-8") as f:
            f.write(draw(f"{ident}: said {p['said']}, a driver passes {n} ({bare} without service roads)", f"{p['at'][1]:.6f},{p['at'][0]:.6f}  {p['title']}  {len(g['routes'])} routes", centre, half, line, (), roads, marks))
    with open(f"{target}/exits.json", "w", encoding="utf-8") as f:
        json.dump(out["exits"], f, ensure_ascii=False, indent=1)
    places = []
    for number, (p, _) in enumerate(out["others"], 1):
        roads, answer = pieces[p["area"]], kept["answers"][p["route"]]
        line = [tuple(q) for q in answer["routes"][0]["geometry"]["coordinates"]]
        steps = [(i, tuple(s["maneuver"]["location"])) for i, s in enumerate((s for leg in answer["routes"][0]["legs"] for s in leg["steps"]), 1)]
        nodes = roads.nodes_of_line(line)
        i = next((i for i, q in enumerate(line) if metres(q, p["at"]) < 0.3), None)
        marks, told = [], []
        if i and nodes[i] and i + 1 < len(line):
            came = heading(far(roads, nodes[i], nodes[i - 1], roads.edge(nodes[i], nodes[i - 1]), 20) if nodes[i - 1] else line[i - 1], line[i])
            for m, w, open_ in roads.arms[nodes[i]]:
                place = far(roads, nodes[i], m, w, 24)
                driven = "came" if m == nodes[i - 1] else "taken" if m == nodes[i + 1] else "open" if open_ else "shut"
                signs = [f"{x['tags'].get('restriction', '?')} from {[r for t, r, o in x['members'] if o == 'from']} to {[r for t, r, o in x['members'] if o == 'to']}"
                         for x in roads.signs if any(o == "via" and r == nodes[i] for t, r, o in x["members"]) and any(o == "to" and r == roads.ways[w][0] for t, r, o in x["members"])]
                told.append(f"{driven}, {turn(came, heading(line[i], place)):+.0f}: road {roads.ways[w][0]} {text_of(roads.tags(w))} {'SIGN ' + '; '.join(signs) if signs else ''}")
                marks.append(({"came": "E", "taken": "T", "open": "o", "shut": "-"}[driven], {"came": "#1565c0", "taken": "#1565c0", "open": "#2e7d32", "shut": "#9e9e9e"}[driven], place,
                              roads.tags(w).get("name:fr") or roads.tags(w).get("name") or roads.tags(w).get("ref") or ""))
        places.append({"id": f"{p['area']}-place-{number:03d}", "title": p["title"], "at": p["at"], "rows": p["rows"], "roads": told})
        with open(f"{target}/{p['area']}-place-{number:03d}.svg", "w", encoding="utf-8") as f:
            f.write(draw(f"{p['area']}-place-{number:03d}: {p['title']}", f"{p['at'][1]:.6f},{p['at'][0]:.6f}  {p['route']}", tuple(p["at"]), 70, line, steps, roads, marks))
    with open(f"{target}/places.json", "w", encoding="utf-8") as f:
        json.dump(places, f, ensure_ascii=False, indent=1)
    print(len(out["exits"]), "circles,", len(out["others"]), "other places drawn")


if __name__ == "__main__":
    main()
