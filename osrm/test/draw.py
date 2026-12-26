"""One hard place as an SVG on white ground: left the whole route, right the place itself with the roads of the map data in grey."""
import math
from html import escape

from roads import is_circle, metres

SIZE = 620


def panel(x0, centre, half, line, marks, roads):
    k = math.cos(math.radians(centre[1]))
    scale = SIZE / (2 * half)

    def xy(p):
        return x0 + SIZE / 2 + (p[0] - centre[0]) * k * 111_195 * scale, 60 + SIZE / 2 - (p[1] - centre[1]) * 111_195 * scale

    def path(points):
        return "M" + "L".join(f"{x:.1f} {y:.1f}" for x, y in map(xy, points))

    clip = f"c{x0}"
    out = [f'<clipPath id="{clip}"><rect x="{x0}" y="60" width="{SIZE}" height="{SIZE}"/></clipPath><g clip-path="url(#{clip})">']
    if roads:
        ways = {w for n in roads.near(centre, half * 1.6) for _, w, _ in roads.arms[n]}
        for w in sorted(ways):
            tags = roads.tags(w)
            wide = 7 if is_circle(tags) or tags.get("highway") in ("motorway", "trunk", "primary", "secondary") else 2.5 if tags.get("highway") == "service" else 4.5
            out.append(f'<path d="{path([roads.at[n] for n in roads.ways[w][1]])}" fill="none" stroke="#d3d6da" stroke-width="{wide}"/>')
    out.append(f'<path d="{path(line)}" fill="none" stroke="#1565c0" stroke-width="4" stroke-linejoin="round"/>')
    gap, since = 2 * half / 9, 0  # small arrows show which way the line is driven
    for a, b in zip(line, line[1:]):
        since += metres(a, b)
        if since >= gap and metres(a, b) > 0:
            since = 0
            (xa, ya), (xb, yb) = xy(a), xy(b)
            angle = math.degrees(math.atan2(yb - ya, xb - xa))
            out.append(f'<path d="M-6 -6L7 0L-6 6Z" fill="#0b3c78" transform="translate({(xa + xb) / 2:.1f} {(ya + yb) / 2:.1f}) rotate({angle:.0f})"/>')
    used = []
    for number, p in marks:
        x, y = xy(p)
        dx, dy = 0, 0
        for dx, dy in ((0, 0), (24, 0), (-24, 0), (0, 24), (0, -24), (24, 24), (-24, -24), (48, 0), (0, 48), (-48, 0), (0, -48)):
            if all(math.hypot(x + dx - a, y + dy - b) > 21 for a, b in used):
                break
        used.append((x + dx, y + dy))
        out.append(f'<path d="M{x:.1f} {y:.1f}l{dx} {dy}" stroke="#b71c1c"/><circle cx="{x:.1f}" cy="{y:.1f}" r="3" fill="#b71c1c"/>'
                   f'<circle cx="{x + dx:.1f}" cy="{y + dy:.1f}" r="10.5" fill="#b71c1c"/><text x="{x + dx:.1f}" y="{y + dy + 4:.1f}" font-size="12" fill="#fff" text-anchor="middle">{number}</text>')
    out.append("</g>")
    out.append(f'<rect x="{x0}" y="60" width="{SIZE}" height="{SIZE}" fill="none" stroke="#9aa0a6"/>')
    metre = 10 ** math.floor(math.log10(half))
    out.append(f'<path d="M{x0 + 12} {60 + SIZE - 14}h{metre * scale:.1f}" stroke="#000" stroke-width="3"/><text x="{x0 + 12}" y="{60 + SIZE - 22}" font-size="12">{metre:g} m</text>')
    return "".join(out)


def picture(h, route, roads):
    line = [tuple(p) for p in route["geometry"]["coordinates"]]
    steps = [s for leg in route["legs"] for s in leg["steps"]]
    marks = [(i, tuple(s["maneuver"]["location"])) for i, s in enumerate(steps, 1)]
    xs, ys = [p[0] for p in line], [p[1] for p in line]
    centre = ((min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2)
    half = max(metres((min(xs), centre[1]), (max(xs), centre[1])), metres((centre[0], min(ys)), (centre[0], max(ys)))) / 2 * 1.12 + 20
    near = {"roundabout": 170, "one-way centre": 250, "motorway junction": 600, "tunnel": 700, "case": 90}.get(h["kind"], 500)
    title = escape(f"{h['id']}  {h['kind']}: {h['name']}")
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {2 * SIZE + 30} {SIZE + 90}" font-family="DejaVu Sans, Noto Sans Arabic, sans-serif"><rect width="100%" height="100%" fill="#fff"/>'
            f'<text x="5" y="24" font-size="18" font-weight="bold">{title}</text><text x="5" y="48" font-size="13">The whole route</text><text x="{SIZE + 25}" y="48" font-size="13">The place itself</text>'
            + panel(5, centre, half, line, marks, None) + panel(SIZE + 25, tuple(h["at"]), near, line, marks, roads)
            + f'<text x="5" y="{SIZE + 82}" font-size="12">© OpenStreetMap contributors (ODbL). Numbers: the steps in the list. Arrows: the way the car drives.</text></svg>')
