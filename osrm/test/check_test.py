#!/usr/bin/env python3
"""The checker must see a wrong word. A small map made by hand (one roundabout, one crossing); a right answer, then wrong ones."""
import copy
import math
import os
import tempfile

from check import Check, compare, grade, turns_of
from draw import picture
from roads import Roads

LAT, LON = 48.0, 2.0
K = math.cos(math.radians(LAT))
spot = lambda x, y: (round(LON + x / (111_195 * K), 7), round(LAT + y / 111_195, 7))  # metres east, metres north
P = {1: (0, -200), 2: (0, 200), 3: (0, 320), 4: (-150, 200), 5: (150, 200), 6: (200, 0), 7: (-200, 0), 8: (120, 60)}
P.update({100 + a: (25 * math.sin(math.radians(a)), 25 * math.cos(math.radians(a))) for a in range(0, 360, 30)})
AT = {n: spot(*p) for n, p in P.items()}
RING = [100 + a for a in range(330, -1, -30)] + [430]  # against the clock, as cars drive on the right
WAYS = [([1, 280], {"highway": "primary", "name": "South"}), ([100, 2], {"highway": "primary", "name": "North"}), ([2, 3], {"highway": "primary", "name": "North"}),
        ([4, 2, 5], {"highway": "residential", "name": "شارع", "name:fr": "Rue"}), ([190, 6], {"highway": "residential", "name": "East"}),
        ([370, 7], {"highway": "residential", "name": "West"}), ([160, 8], {"highway": "service"}), (RING, {"highway": "primary", "junction": "roundabout"})]


def load():
    xml = '<osm version="0.6">' + "".join(f'<node id="{n}" version="1" lat="{p[1]}" lon="{p[0]}"/>' for n, p in AT.items())
    for i, (nodes, tags) in enumerate(WAYS, 1):
        xml += f'<way id="{i}" version="1">' + "".join(f'<nd ref="{n}"/>' for n in nodes) + "".join(f'<tag k="{k}" v="{v}"/>' for k, v in tags.items()) + "</way>"
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "m.osm")
        with open(path, "w", encoding="utf-8") as f:
            f.write(xml + "</osm>")
        return Roads(path)


def step(kind, nodes, name, metres, **more):
    return {"distance": metres, "name": name, "geometry": {"coordinates": [list(AT[n]) for n in nodes]}, "intersections": [{}],
            "maneuver": {"type": kind, "location": list(AT[nodes[0]]), **more}}


# South to north round the circle (first the way out to the east, then a service road, then north), then left into the Arabic street.
STEPS = [step("depart", [1, 280], "South", 175), step("roundabout", [280, 250, 220, 190, 160, 130, 100], "", 78, modifier="right", exit=3),
         step("exit roundabout", [100, 2], "North", 175, modifier="right", exit=3), step("turn", [2, 4], "شارع", 150, modifier="left"), step("arrive", [4, 4], "شارع", 0)]


def answer(steps):
    line = [steps[0]["geometry"]["coordinates"][0]] + [p for s in steps for p in s["geometry"]["coordinates"][1:]]
    return {"code": "Ok", "routes": [{"distance": sum(s["distance"] for s in steps), "geometry": {"coordinates": line}, "legs": [{"steps": steps}]}]}


def run(change=None):
    steps = copy.deepcopy(STEPS)
    if change:
        change(steps)
    c = Check(ROADS, "test", "TEST")
    c.route("r", answer(steps))
    return c


def expect(what, yes):
    print(("ok    " if yes else "WRONG ") + what)
    global bad
    bad += not yes


def put(i, key, value):
    return lambda steps: steps[i]["maneuver"].update({key: value})


bad = 0
ROADS = load()
c = run()
expect("the right answer: no opposite side, exit agrees, nothing unsaid", c.n["opposite side"] == 0 and c.n["exit agrees"] == 1 and c.n["turns on the line that no step says"] == 0
       and c.n["roundabouts driven without a roundabout step"] == 0 and c.n["all turn points within 5 m of the line"] == 1 and c.n["depart first, arrive last"] == 1)
expect("the right answer: left turn agrees", c.by_type["turn"]["agree"] == 1)
expect("the Arabic name has its French one", c.n["Arabic name, the map has a French one"] == 1 and c.n["name is the map's name there"] == 3)
expect("left said as right is an opposite side", run(put(3, "modifier", "right")).n["opposite side"] == 1)
expect("left said as slight left is one grade", run(put(3, "modifier", "slight left")).by_type["turn"]["one grade"] == 1)
expect("a wrong exit number is seen", run(put(1, "exit", 1)).n["exit differs"] == 1)
expect("an exit number that leaves out the service road is told apart", run(put(1, "exit", 2)).n["exit agrees without service roads"] == 1)
expect("a missing exit number is seen", run(lambda s: s[1]["maneuver"].pop("exit")).n["roundabouts without exit number"] == 1)


def swallow_turn(steps):
    steps[2]["geometry"]["coordinates"] += steps[3]["geometry"]["coordinates"][1:]
    steps[2]["distance"] += steps[3]["distance"]
    del steps[3]


def swallow_circle(steps):
    steps[0]["geometry"]["coordinates"] += steps[1]["geometry"]["coordinates"][1:] + steps[2]["geometry"]["coordinates"][1:]
    del steps[1:3]


expect("a turn no step says is seen", run(swallow_turn).n["turns on the line that no step says"] == 1)
expect("a roundabout no step says is seen", run(swallow_circle).n["roundabouts driven without a roundabout step"] == 1)
expect("a turn point beside the line is seen", run(put(3, "location", list(spot(0, 150)))).n["all turn points within 5 m of the line"] == 1
       and run(put(3, "location", list(spot(40, 260)))).n["all turn points within 5 m of the line"] == 0)
expect("no arrive at the end is seen", run(lambda s: s.pop()).n["depart first, arrive last"] == 0)
expect("grades", [grade(a) for a in (0, 30, -90, 150, -179)] == [0, 1, -2, 3, 4])


# A fork and a ramp that joins, made by hand: the word names the branch, or the side to move over to.
def small(points, ways, steps):
    global AT, WAYS
    keep = AT, WAYS
    AT, WAYS = {n: spot(*p) for n, p in points.items()}, ways
    r, a = load(), answer([step(k, n, name, 100, **more) for k, n, name, more in steps])
    AT, WAYS = keep
    c = Check(r, "test", "TEST")
    c.route("r", a)
    return c


FORK = {1: (0, -150), 2: (0, 0), 3: (20, 150), 4: (-20, 150)}
FORK_WAYS = [([1, 2], {"highway": "motorway", "name": "A"}), ([2, 3], {"highway": "motorway", "name": "R"}), ([2, 4], {"highway": "motorway", "name": "L"})]
for word, good in (("slight right", "the branch on that side"), ("slight left", "THE OTHER BRANCH")):
    c = small(FORK, FORK_WAYS, [("depart", [1, 2], "A", {}), ("fork", [2, 3], "R", {"modifier": word}), ("arrive", [3, 3], "R", {})])
    expect(f"the right branch, said {word}: {good}", c.n[good] == 1)
JOIN = {1: (80, -150), 2: (0, 0), 3: (0, 150), 4: (0, -150)}  # the ramp comes from the right, the motorway from straight behind
JOIN_WAYS = [([1, 2], {"highway": "motorway_link"}), ([4, 2, 3], {"highway": "motorway", "name": "M"})]
for word, good in (("slight left", "moves over to the right side"), ("slight right", "MOVES OVER TO THE OTHER SIDE")):
    c = small(JOIN, JOIN_WAYS, [("depart", [1, 2], "", {}), ("merge", [2, 3], "M", {"modifier": word}), ("arrive", [3, 3], "M", {})])
    expect(f"a ramp from the right, said {word}: {good}", c.n[good] == 1)
WIDE = {1: (0, -150), 2: (0, 0), 3: (0, 25), 4: (-150, 25), 5: (0, 150), 6: (150, 0)}  # the first lane, the bend 25 m later
WIDE_WAYS = [([1, 2, 3, 5], {"highway": "primary", "name": "S"}), ([6, 2], {"highway": "primary", "name": "W"}), ([3, 4], {"highway": "primary", "name": "W"})]
c = small(WIDE, WIDE_WAYS, [("depart", [1, 2], "S", {}), ("turn", [2, 3, 4], "W", {"modifier": "left"}), ("arrive", [4, 4], "W", {})])
expect("a turn over a wide road is one turn", c.by_type["turn"]["agree"] == 1 and c.n["turns on the line that no step says"] == 0)
c = small(WIDE, WIDE_WAYS, [("depart", [1, 2], "S", {}), ("turn", [2, 3, 4], "W", {"modifier": "right"}), ("arrive", [4, 4], "W", {})])
expect("but not with the word for the other side", c.by_type["turn"]["agree"] + c.by_type["turn"]["one grade"] == 0 and c.n["turns on the line that no step says"] == 1)
other = copy.deepcopy(STEPS)
other[3]["maneuver"]["modifier"] = "right"
with open(os.devnull, "w") as nothing:
    expect("two versions with another word are told apart", len(compare([{"id": "r", "area": "T"}], {"r": answer(STEPS)}, {"r": answer(other)}, ("a", "b"), nothing)) == 1)
expect("a picture is made", picture({"id": "T", "kind": "roundabout", "name": "A & B", "at": list(spot(0, 0))}, answer(STEPS)["routes"][0], ROADS).count("<circle") == 20)
raise SystemExit(1 if bad else 0)
