"""The roads of a map file, read straight from OpenStreetMap: nodes, one-ways, circles, names. Knows nothing of OSRM."""
import math
from collections import defaultdict

import osmium

CLASSES = ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street", "service"]
DRIVABLE = set(CLASSES) | {c + "_link" for c in CLASSES[:5]} | {"road"}
KEEP = ("highway", "name", "name:fr", "name:ar", "ref", "oneway", "junction", "tunnel", "access", "vehicle", "motor_vehicle",
        "motorcar", "service", "route")
SHUT = {"no", "private", "agricultural", "forestry", "delivery", "emergency", "psv", "bus", "customers"}
PLACES = {("railway", "station"): "station", ("aeroway", "aerodrome"): "airport", ("aeroway", "terminal"): "terminal",
          ("amenity", "hospital"): "hospital", ("amenity", "townhall"): "town hall", ("place", "square"): "square"}


def metres(a, b):
    k = math.cos(math.radians((a[1] + b[1]) / 2))
    return math.hypot((b[0] - a[0]) * k, b[1] - a[1]) * 111_195


def heading(a, b):
    """0 = north, 90 = east."""
    k = math.cos(math.radians((a[1] + b[1]) / 2))
    return math.degrees(math.atan2((b[0] - a[0]) * k, b[1] - a[1])) % 360


def turn(before, after):
    """-180..180, right is positive."""
    return (after - before + 540) % 360 - 180


def may_enter(tags):
    for key in ("motorcar", "motor_vehicle", "vehicle", "access"):
        if key in tags:
            return tags[key] not in SHUT
    return True


def is_circle(tags):
    return tags.get("junction") in ("roundabout", "circular")


def ways_open(tags):
    """(along the drawn direction, against it)"""
    one = tags.get("oneway")
    enter = may_enter(tags)
    if one == "-1":
        return False, enter
    single = one in ("yes", "1", "true") or (one is None and (is_circle(tags) or tags.get("highway") == "motorway"))
    return enter, enter and not single


class Roads:
    def __init__(self, path):
        self.at, self.ways, self.arms = {}, [], defaultdict(list)
        self.junction_nodes, self.places = {}, []
        for o in osmium.FileProcessor(path).with_locations().with_filter(osmium.filter.EmptyTagFilter()):
            if (o.is_node() or o.is_way()) and len(o.tags):
                self._place(o)
                if o.is_way():
                    self._road(o)
        self.by_spot, self.cells = defaultdict(list), defaultdict(list)
        for n in self.arms:
            lon, lat = self.at[n]
            self.by_spot[(round(lon * 1e6), round(lat * 1e6))].append(n)
            self.cells[(int(lon * 200), int(lat * 200))].append(n)

    def _place(self, o):
        tags = o.tags
        if o.is_node() and tags.get("highway") == "motorway_junction":
            self.junction_nodes[o.id] = tags.get("name") or tags.get("ref") or ""
            self.at[o.id] = (o.location.lon, o.location.lat)
        name = tags.get("name")
        kind = next((kind for (k, v), kind in PLACES.items() if tags.get(k) == v), None)
        if not name or not kind:
            return
        spots = [(o.location.lon, o.location.lat)] if o.is_node() else [(n.lon, n.lat) for n in o.nodes if n.location.valid()]
        if spots:
            self.places.append((kind, name, (sum(s[0] for s in spots) / len(spots), sum(s[1] for s in spots) / len(spots))))

    def _road(self, o):
        if o.tags.get("highway") not in DRIVABLE and o.tags.get("route") != "ferry":
            return
        spots = [(n.ref, n.lon, n.lat) for n in o.nodes if n.location.valid()]
        if len(spots) < 2:
            return
        self.at.update({ref: (lon, lat) for ref, lon, lat in spots})
        nodes = [s[0] for s in spots]
        tags = {k: o.tags[k] for k in KEEP if k in o.tags}
        index = len(self.ways)
        self.ways.append((o.id, nodes, tags))
        along, against = ways_open(tags)
        for a, b in zip(nodes, nodes[1:]):
            if a != b:
                self.arms[a].append((b, index, along))
                self.arms[b].append((a, index, against))

    def tags(self, index):
        return self.ways[index][2]

    def near(self, spot, reach):
        """Road nodes within `reach` metres."""
        k = math.cos(math.radians(spot[1]))
        dx, dy = int(reach / (111_195 * k) * 200) + 1, int(reach / 111_195 * 200) + 1
        cx, cy = int(spot[0] * 200), int(spot[1] * 200)
        for x in range(cx - dx, cx + dx + 1):
            for y in range(cy - dy, cy + dy + 1):
                for n in self.cells.get((x, y), ()):
                    if metres(spot, self.at[n]) <= reach:
                        yield n

    def edge(self, a, b):
        """The road (index) between two neighbour nodes; a circle wins when two roads share them."""
        roads = [w for m, w, _ in self.arms.get(a, ()) if m == b]
        return next((w for w in roads if is_circle(self.tags(w))), roads[0] if roads else None)

    def nodes_of_line(self, line):
        """The map node under every point of a line (None where the line starts or ends inside a road)."""
        found = []
        for lon, lat in line:
            x, y = round(lon * 1e6), round(lat * 1e6)
            found.append([n for dx in (0, -1, 1) for dy in (0, -1, 1) for n in self.by_spot.get((x + dx, y + dy), ())])
        out = [None] * len(line)
        for i, here in enumerate(found):
            linked = [n for n in here if i and out[i - 1] and self.edge(out[i - 1], n) is not None]
            if not linked and i + 1 < len(line):
                linked = [n for n in here if any(self.edge(n, m) is not None for m in found[i + 1])]
            out[i] = (linked or here or [None])[0]
        return out
