#!/usr/bin/env python3
"""Checks the turns of every kept answer against the line and against the map itself, never against the route server's own word.

usage: check.py <routes.json> <dir with the area files> <out dir> <label>=<answers.json> [<label>=<answers.json>]
"""
import json
import math
import os
import re
import sys
from collections import Counter, defaultdict

from draw import picture
from roads import Roads, heading, is_circle, may_enter, metres, turn, ways_open

AREAS = {"IDF": "ile-de-france", "STO": "stockholm-county", "TUN": "tunis-three"}
GRADES = {"uturn": 4, "sharp left": -3, "left": -2, "slight left": -1, "straight": 0, "slight right": 1, "right": 2, "sharp right": 3}
ENTER = ("roundabout", "rotary", "roundabout turn")
LEAVE = ("exit roundabout", "exit rotary")
BRANCH = ("fork", "off ramp")  # the word names the branch, not a bend
WIDE = 60  # metres: a turn over a wide road is said at its first lane and driven a little later
ARABIC = re.compile("[\u0600-\u06ff\u0750-\u077f\ufb50-\ufdff\ufe70-\ufeff]")
OTHER_SCRIPT = re.compile("[\u0370-\u1cff\u2e80-\ud7ff\uf900-\ufaff]")
REACH = 20  # metres of line looked at before and after a turn


def grade(angle):
    size = abs(angle)
    g = 0 if size <= 20 else 1 if size <= 45 else 2 if size <= 120 else 3 if size <= 165 else 4
    return g if angle >= 0 or g == 4 else -g


def grade_word(g):
    return next(w for w, v in GRADES.items() if v == g)


def apart(word, mine):
    """agree / one grade / more grades / opposite side"""
    if word * mine < 0 and 4 not in (word, mine):
        return "opposite side"
    steps = min(abs(word - mine), 8 - abs(word - mine))
    return "agree" if steps == 0 else "one grade" if steps == 1 else "more than one grade"


def along(line, index, direction, reach=REACH):
    """The place `reach` metres along the line from point `index`, forward (1) or back (-1)."""
    left, here = reach, line[index]
    while 0 <= index + direction < len(line):
        there = line[index + direction]
        d = metres(here, there)
        if d >= left > 0:
            k = left / d
            return here[0] + (there[0] - here[0]) * k, here[1] + (there[1] - here[1]) * k
        left -= d
        here, index = there, index + direction
    return here


def off_line(line, p):
    best = 1e9
    for a, b in zip(line, line[1:]):
        length = metres(a, b)
        k = 0
        if length:
            x, y = in_metres(a, b), in_metres(a, p)
            k = max(0, min(1, (x[0] * y[0] + x[1] * y[1]) / length ** 2))
        best = min(best, metres((a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k), p))
    return best


def in_metres(a, b):
    return (b[0] - a[0]) * math.cos(math.radians((a[1] + b[1]) / 2)) * 111_195, (b[1] - a[1]) * 111_195


def words(step):
    """One step in plain words."""
    m = step["maneuver"]
    kind, side = m["type"], m.get("modifier", "")
    road = step.get("name") or step.get("ref") or "a road without name"
    if step.get("name") and step.get("ref"):
        road += f" ({step['ref']})"
    text = {"depart": "Start on", "arrive": "Arrive", "new name": f"Go on {side}, the road is now", "continue": f"Go on {side} on",
            "merge": f"Merge {side} onto", "on ramp": f"Take the ramp {side} to", "off ramp": f"Leave by the exit {side} to",
            "fork": f"At the fork keep {side} to", "end of road": f"At the end of the road {side} into",
            "roundabout turn": f"At the small roundabout {side} into"}.get(kind, f"Turn {side} into" if kind == "turn" else f"{kind} {side}:")
    if kind in ("roundabout", "rotary"):
        text = f"Into the roundabout, exit {m.get('exit', 'NOT SAID')}:"
    if kind in LEAVE:
        text = f"Out of the roundabout (exit {m.get('exit', 'NOT SAID')}) into"
    lanes = (step.get("intersections") or [{}])[0].get("lanes")
    use = " [lanes: " + " ".join(("*" if lane["valid"] else "") + "/".join(lane["indications"]) for lane in lanes) + "]" if lanes else ""
    return "Arrive" if kind == "arrive" else f"{text} {road}, {step['distance']:.0f} m{use}"


class Check:
    def __init__(self, roads, label, area):
        self.r, self.label, self.area = roads, label, area
        self.n = Counter()
        self.by_type = defaultdict(Counter)
        self.lists = defaultdict(list)
        self.cases, self.circles_told = {}, set()
        self.longest, self.worst_sum, self.worst_off = [], (0, ""), (0, "")
        self.streets, self.french = set(), set()

    def place(self, p, step=None):
        return f"{p[1]:.6f},{p[0]:.6f}" + (f" {step.get('name') or step.get('ref') or '(no name)'}" if step else "")

    def ways_on(self, nodes, i, private=False):
        """Roads a car may take from the turn point, without the one it came by: (angle, road, node)."""
        n, back = nodes[i], nodes[i - 1] if i else None
        out = []
        for m, w, open_ in self.r.arms.get(n, ()):
            tags = self.r.tags(w)
            may = open_ or (private and not may_enter(tags) and tags.get("access") in ("private", "customers", "delivery")
                            and ways_open({k: v for k, v in tags.items() if k != "access"})[0])
            if m != back and may:
                out.append((m, w))
        return out

    def route(self, rid, answer):
        n = self.n
        n["routes"] += 1
        if answer["code"] != "Ok":
            n["no answer"] += 1
            self.lists["routes without an answer"].append(f"{rid}: {answer['code']}")
            return
        route = answer["routes"][0]
        line = [tuple(p) for p in route["geometry"]["coordinates"]]
        steps = [s for leg in route["legs"] for s in leg["steps"]]
        good = len(steps) >= 2 and steps[0]["maneuver"]["type"] == "depart" and steps[-1]["maneuver"]["type"] == "arrive"
        n["depart first, arrive last"] += good
        if not good:
            self.lists["steps missing or wrong ends"].append(rid)
            return
        at, off = 0, 0
        index = []
        for s in steps:  # where each step begins on the whole line
            p = tuple(s["maneuver"]["location"])
            d = off_line(line, p)
            off = max(off, d)
            if d > 5:
                self.lists["turn points more than 5 m from the line"].append(f"{rid}: {d:.0f} m, {self.place(p, s)}")
            if at >= len(line) or metres(line[at], p) > 1:
                ahead = [i for i in range(min(at, len(line) - 1), len(line)) if metres(line[i], p) <= 1]
                at = ahead[0] if ahead else min(range(len(line)), key=lambda i: metres(line[i], p))
                n["turn points found by searching"] += 1
            index.append(at)
            at += max(0, len(s["geometry"]["coordinates"]) - 1)
        n["all turn points within 5 m of the line"] += off <= 5
        self.worst_off = max(self.worst_off, (off, rid))
        total = sum(s["distance"] for s in steps)
        self.worst_sum = max(self.worst_sum, (abs(total - route["distance"]), rid))
        mine = sum(metres(a, b) for a, b in zip(line, line[1:]))
        n["line length differs more than 1 of 100 from the distance said"] += abs(mine - route["distance"]) > max(5, route["distance"] / 100)
        nodes = self.r.nodes_of_line(line)
        n["line points"] += len(line)
        n["line points found on the map"] += sum(1 for x in nodes if x)
        said = set(index)
        told_circles, finished = set(), set()  # finished: line points that belong to a turn already said
        for k, s in enumerate(steps):
            n["steps"] += 1
            upto = k + 2 if s["maneuver"]["type"] in ("roundabout", "rotary") else k + 1  # a circle is named after the road behind it
            self.name(rid, s, nodes[index[k]:(index[upto] if upto < len(steps) else len(line)) + 1])
            if k + 1 < len(steps):
                self.longest.append((s["distance"], rid, words(s), words(steps[k + 1])))
            kind = s["maneuver"]["type"]
            if kind in ENTER:
                self.circle(rid, s, line, nodes, index[k], told_circles)
            if kind not in ("depart", "arrive"):
                last = self.direction(rid, s, line, nodes, index[k], index[k + 1] if k + 1 < len(index) else len(line) - 1)
                finished.update(range(index[k], last + 1))
        self.silent(rid, line, nodes, said, told_circles, steps, index, finished)

    def direction(self, rid, s, line, nodes, i, following):
        """Compares the word with the line. Returns the last line point that belongs to this turn."""
        kind, word = s["maneuver"]["type"], s["maneuver"].get("modifier")
        self.n["turns"] += 1

        def count(verdict):
            self.by_type[kind][verdict] += 1
            self.n[verdict] += 1

        if word not in GRADES:
            count("no direction word")
            return i
        said = GRADES[word]
        end = i
        if kind == "roundabout turn":  # the word is about the whole passage
            while end + 1 < len(line) and nodes[end] and nodes[end + 1] and is_circle(self.edge_tags(nodes[end], nodes[end + 1])):
                end += 1
        reach = 4 if kind in ("roundabout", "rotary") + LEAVE else REACH  # a small circle: the way in or out itself
        before, after = along(line, i, -1, reach if kind in LEAVE else REACH), along(line, end, 1, reach if kind in ("roundabout", "rotary") else REACH)
        if metres(before, line[i]) < 1 or metres(after, line[end]) < 1:
            count("too little line")
            return i
        came = heading(before, line[i])
        angle = turn(came, heading(line[end], after))
        others = []
        if nodes[i] and 0 < i < len(line) - 1:
            others = [turn(came, heading(self.r.at[nodes[i]], self.r.at[m])) for m, _ in self.ways_on(nodes, i) if m != nodes[i + 1]]
        taken = turn(came, heading(line[i], line[i + 1])) if i + 1 < len(line) else 0
        if kind in BRANCH and others and said:
            ok = all((taken > o) if said > 0 else (taken < o) for o in others)
            between = min(others) < taken < max(others)
            count("the branch on that side" if ok else "a branch in the middle" if between else "THE OTHER BRANCH")
            if not ok and not between:
                self.case("the other branch", rid, s, line, i, f"said {word}, taken {taken:+.0f}, other ways {', '.join(f'{o:+.0f}' for o in others)}")
            return i
        if kind == "merge" and said and nodes[i] and i:
            joined = [turn(came, heading(self.r.at[m], self.r.at[nodes[i]])) for m, arms in ((m, self.r.arms[m]) for m, _, _ in self.r.arms[nodes[i]] if m not in (nodes[i - 1], nodes[i + 1]))
                      if any(x == nodes[i] and open_ for x, _, open_ in arms)]
            if joined:  # the traffic joined drives more to the right than I do: it comes from my left
                side = 1 if all(j < 0 for j in joined) else -1 if all(j > 0 for j in joined) else 0
                count("moves over to the right side" if side * said > 0 else "roads join from both sides" if not side else "MOVES OVER TO THE OTHER SIDE")
                if side * said < 0:
                    self.case("merge to the other side", rid, s, line, i, f"said {word}, the road joined turns {', '.join(f'{j:+.0f}' for j in joined)} from me")
                return i
        verdict = apart(said, grade(angle))
        last = i
        if verdict not in ("agree", "one grade") and kind not in ("roundabout", "rotary", "roundabout turn") + LEAVE:
            far, j = 0, i  # the whole crossing as one turn, up to the next word
            while j + 1 < len(line) and j < following and far + metres(line[j], line[j + 1]) <= WIDE:
                far += metres(line[j], line[j + 1])
                j += 1
            whole = [(k, turn(came, heading(line[k], along(line, k, 1)))) for k in range(i + 1, j + 1) if metres(line[k], along(line, k, 1)) >= 1]
            fits = [(k, x) for k, x in whole if apart(said, grade(x)) in ("agree", "one grade")]
            if fits:
                last, x = fits[0]
                count("agree" if apart(said, grade(x)) == "agree" else "one grade")
                self.n["of these, the bend comes a little after the word (wide road)"] += 1
                return last
        count(verdict)
        if verdict in ("opposite side", "more than one grade"):
            self.case(verdict, rid, s, line, i, f"said {word}, the line goes {grade_word(grade(angle))} ({angle:+.0f}), other ways on at {', '.join(f'{o:+.0f}' for o in others) or 'none'}")
        return last

    def case(self, title, rid, s, line, i, text):
        """One doubtful place: a row in the lists, and once per place a picture."""
        self.lists[title].append(f"{rid}: {s['maneuver']['type'] if s else ''}, {text}, {self.place(line[i], s)}")
        self.cases.setdefault((title, round(line[i][0], 4), round(line[i][1], 4)), (rid, line[i]))

    def edge_tags(self, a, b):
        w = self.r.edge(a, b)
        return self.r.tags(w) if w is not None else {}

    def circle(self, rid, s, line, nodes, i, told):
        n, m = self.n, s["maneuver"]
        n["roundabouts"] += 1
        said = m.get("exit")
        if said is None:
            n["roundabouts without exit number"] += 1
            self.lists["roundabouts without exit number"].append(f"{rid}: {m['type']}, {self.place(line[i], s)}")
        start = i
        while start + 1 < len(line) and start < i + 4 and not (nodes[start] and nodes[start + 1] and is_circle(self.edge_tags(nodes[start], nodes[start + 1]))):
            start += 1
        end = start
        while end + 1 < len(line) and nodes[end] and nodes[end + 1] and is_circle(self.edge_tags(nodes[end], nodes[end + 1])):
            end += 1
        told.update(range(start, end + 1))
        if end == start:
            n["roundabouts: no circle on the map there"] += 1
            self.lists["roundabouts not checked"].append(f"{rid}: no circle on the map, {self.place(line[i], s)}")
            return
        if end + 1 >= len(line) or not nodes[end + 1]:
            n["roundabouts: the route ends in or right after it"] += 1
            return
        counts = []
        for service, private in ((True, False), (False, False), (True, True)):
            count = 0
            for j in range(start + 1, end + 1):
                out = [(turn(heading(line[j - 1], line[j]), heading(self.r.at[nodes[j]], self.r.at[x])), x, w)
                       for x, w in self.ways_on(nodes, j, private) if not is_circle(self.r.tags(w)) and (service or self.r.tags(w).get("highway") != "service" or x == nodes[j + 1])]
                if j == end:  # the one taken, and those that come before it (further right)
                    mine = turn(heading(line[j - 1], line[j]), heading(line[j], line[j + 1]))
                    out = [o for o in out if o[1] == nodes[j + 1] or o[0] > mine]
                count += len(out)
            counts.append(count)
        if said is None:
            return
        n["roundabouts counted"] += 1
        if said == counts[0]:
            n["exit agrees"] += 1
        else:
            why = "agrees without service roads" if said == counts[1] else "agrees when closed (private) roads count too" if said == counts[2] else "differs"
            n["exit " + why] += 1
            self.lists["roundabout exits that differ"].append(
                f"{rid}: said {said}, on the map {counts[0]} (without service roads {counts[1]}, with private ones {counts[2]}): {why}, {self.place(line[i], s)}")
            if why == "differs":
                here = (round(line[i][0], 4), round(line[i][1], 4))
                if here not in self.circles_told:
                    self.circles_told.add(here)
                    roads = []
                    for j in range(i, end + 1):
                        for m, w, open_ in self.r.arms.get(nodes[j], ()):
                            if not is_circle(self.r.tags(w)):
                                t = self.r.tags(w)
                                roads.append(f"point {j - i}: {'way out' if open_ else 'no way out'} {t.get('highway')} {t.get('name') or t.get('ref') or ''} access={t.get('access') or t.get('motor_vehicle') or '-'}{' (taken)' if j == end and m == nodes[end + 1] else ''}")
                    self.lists["the roads at a circle whose exit differs"].append(f"{rid}: said {said}, counted {counts[0]}, {self.place(line[i], s)}\n    " + "\n    ".join(roads))
                self.cases.setdefault(("exit differs",) + here, (rid, line[i]))
        if said != counts[1]:
            n["exit differs from the count without service roads"] += 1

    def silent(self, rid, line, nodes, said, told, steps, index, finished):
        """Places where the line leaves the straighter road at a crossing, or drives a roundabout, and no step says so."""
        i = 1
        while i < len(line) - 1:
            here, nxt = nodes[i], nodes[i + 1]
            if here and nxt and nodes[i - 1] and i not in told:
                if is_circle(self.edge_tags(here, nxt)) and not is_circle(self.edge_tags(nodes[i - 1], here)):
                    end = i
                    while end + 1 < len(line) and nodes[end + 1] and is_circle(self.edge_tags(nodes[end], nodes[end + 1])):
                        end += 1
                    self.n["roundabouts driven without a roundabout step"] += 1
                    near = [words(s) for s, x in zip(steps, index) if i - 1 <= x <= end + 1]
                    whole = turn(heading(along(line, i, -1), line[i]), heading(line[end], along(line, end, 1)))
                    self.n["of these circles, the line goes on within 45 degrees"] += abs(whole) <= 45
                    self.case("roundabouts driven without a roundabout step", rid, None, line, i, f"{end - i} points of the circle, all in all {whole:+.0f}; said there: {' | '.join(near) or 'nothing'}")
                    i = end + 1
                    continue
                if i not in said and i not in finished and not any(metres(line[i], line[j]) <= 15 for j in said if abs(j - i) <= 5):
                    came = heading(along(line, i, -1), line[i])
                    mine = turn(came, heading(line[i], along(line, i, 1)))
                    others = [(abs(turn(came, heading(self.r.at[here], self.r.at[m]))), self.r.tags(w)) for m, w in self.ways_on(nodes, i) if m != nxt]
                    if abs(mine) > 45 and any(a < abs(mine) - 20 and t.get("highway") != "service" for a, t in others):
                        self.n["turns on the line that no step says"] += 1
                        k = max(k for k, x in enumerate(index) if x < i)
                        self.case("turns on the line that no step says", rid, None, line, i, f"the line goes {mine:+.0f}, a straighter road is there; {metres(line[index[k]], line[i]):.0f} m after \"{words(steps[k])}\"")
            i += 1

    def name(self, rid, s, nodes):
        if s["maneuver"]["type"] == "arrive":
            return
        n, name = self.n, (s.get("name") or "").strip()
        n["steps with a road"] += 1
        tags = [self.edge_tags(a, b) for a, b in zip(nodes, nodes[1:]) if a and b]
        tags = [t for t in tags if t]
        if not name:
            n["no name, only a number" if s.get("ref") else "no name and no number"] += 1
            on_map = {t["name"] for t in tags if t.get("name")}
            n["no name said, but the map has one there"] += bool(on_map)
            return
        n["with name"] += 1
        if tags:
            n["name looked up"] += 1
            if any(t.get("name") == name for t in tags):
                n["name is the map's name there"] += 1
            else:
                self.lists["names the map does not have there"].append(f"{rid}: said {name}, map {sorted({t.get('name', '-') for t in tags})[:3]}")
        if ARABIC.search(name):
            n["name with Arabic letters"] += 1
            n["name with Arabic and Latin letters"] += bool(re.search("[A-Za-z]", name))
            self.streets.add(name)
            french = {t["name:fr"] for t in tags if t.get("name") == name and t.get("name:fr")}
            if french:
                n["Arabic name, the map has a French one"] += 1
                self.french.add(name)
        elif OTHER_SCRIPT.search(name):
            n["name in another script"] += 1
            self.lists["names in another script"].append(f"{rid}: {name}")

    def print(self, out):
        n = self.n
        p = lambda text="": print(text, file=out)
        p(f"\n=== {self.area}, {self.label}: {n['routes']} routes, {n['steps']} steps, {n['turns']} turns (without depart and arrive)")
        for key in ("no answer", "depart first, arrive last", "all turn points within 5 m of the line", "turn points found by searching", "line points", "line points found on the map",
                    "line length differs more than 1 of 100 from the distance said"):
            p(f"  {key}: {n[key]}")
        p(f"  turn point farthest from the line: {self.worst_off[0]:.1f} m ({self.worst_off[1]}); sum of steps against route: at most {self.worst_sum[0]:.1f} m apart ({self.worst_sum[1]})")
        p("  DIRECTION " + ", ".join(f"{k} {n[k]}" for k in ("agree", "one grade", "more than one grade", "opposite side", "no direction word", "too little line")))
        p("    " + ", ".join(f"{k} {n[k]}" for k in ("of these, the bend comes a little after the word (wide road)", "the branch on that side", "a branch in the middle", "THE OTHER BRANCH",
                                                    "moves over to the right side", "roads join from both sides", "MOVES OVER TO THE OTHER SIDE")))
        for kind, c in sorted(self.by_type.items(), key=lambda x: -sum(x[1].values())):
            p(f"    {kind}: " + ", ".join(f"{k} {v}" for k, v in c.most_common()))
        p("  ROUNDABOUTS " + ", ".join(f"{k} {v}" for k, v in n.items() if k.startswith(("roundabouts", "exit ", "of these circles"))))
        p(f"  NOT SAID turns on the line that no step says: {n['turns on the line that no step says']}")
        p("  NAMES " + ", ".join(f"{k} {n[k]}" for k in ("steps with a road", "with name", "no name, only a number", "no name and no number", "no name said, but the map has one there", "name looked up",
                                                         "name is the map's name there", "name with Arabic letters", "name with Arabic and Latin letters", "Arabic name, the map has a French one", "name in another script")))
        p(f"    different Arabic street names {len(self.streets)}, with a French one in the map {len(self.french)}")
        p("  LONGEST steps:")
        for d, rid, text, then in sorted(self.longest, reverse=True)[:5]:
            p(f"    {d / 1000:.1f} km {rid}: {text}  ->  {then}")


def turns_of(answer):
    out = []
    for leg in answer["routes"][0]["legs"]:
        for s in leg["steps"]:
            m = s["maneuver"]
            out.append((m["type"], m.get("modifier", ""), m.get("exit", "")))
    return out


def compare(rows, first, second, names, out):
    p = lambda text: print(text, file=out)
    total = defaultdict(Counter)
    lines = []
    for r in rows:
        a, b = first[r["id"]], second[r["id"]]
        if a["code"] != "Ok" or b["code"] != "Ok":
            total[r["area"]]["one has no answer"] += 1
            continue
        same_road = [[round(v, 5) for v in x] for x in a["routes"][0]["geometry"]["coordinates"]] == [[round(v, 5) for v in x] for x in b["routes"][0]["geometry"]["coordinates"]]
        ta, tb = turns_of(a), turns_of(b)
        total[r["area"]][("same road" if same_road else "another road") + (", same turns" if ta == tb else ", other turns")] += 1
        if ta != tb:
            k = next((i for i, (x, y) in enumerate(zip(ta, tb)) if x != y), min(len(ta), len(tb)))
            show = lambda t: " ".join(str(v) for v in t[k] if v != "") if k < len(t) else "nothing more"
            lines.append(f"{r['id']}: {'same road' if same_road else 'another road'} ({a['routes'][0]['distance'] / 1000:.1f} / {b['routes'][0]['distance'] / 1000:.1f} km), {len(ta)} / {len(tb)} steps, first other step {k + 1}: {show(ta)} / {show(tb)}")
    p(f"\n=== THE TWO VERSIONS AGAINST EACH OTHER ({names[0]} / {names[1]})")
    for area, c in total.items():
        p(f"  {area}: " + ", ".join(f"{k} {v}" for k, v in sorted(c.items())))
    return lines


def samples(rows, answers, count=20):
    """Answers for the driver app's test: those that bring most step kinds, roundabouts and lanes."""
    left, seen, out = [r for r in rows if answers[r["id"]]["code"] == "Ok"], Counter(), []

    def worth(r):
        a = answers[r["id"]]
        lanes = any(i.get("lanes") for leg in a["routes"][0]["legs"] for s in leg["steps"] for i in s["intersections"][:1])
        return sum(1 / (1 + seen[t]) for t in set(turns_of(a))) + lanes, r["id"]

    while left and len(out) < count:
        best = max(left, key=worth)
        left.remove(best)
        out.append(best)
        seen.update(set(turns_of(answers[best["id"]])))
    return out


def main():
    listed, folder, target = sys.argv[1:4]
    with open(listed, encoding="utf-8") as f:
        data = json.load(f)
    kept = {}
    for part in sys.argv[4:]:
        label, path = part.split("=", 1)
        with open(path, encoding="utf-8") as f:
            kept[label] = json.load(f)
    for d in ("pictures", "answers", "cases"):
        os.makedirs(f"{target}/{d}", exist_ok=True)
    main_label = list(kept)[-1]
    with open(f"{target}/lists.txt", "w", encoding="utf-8") as lists, open(f"{target}/hard-places.md", "w", encoding="utf-8") as hard:
        for area, file in AREAS.items():
            roads = Roads(f"{folder}/{file}.osm.pbf")
            for label, answers in kept.items():
                c = Check(roads, label, area)
                for r in data["routes"]:
                    if r["area"] == area:
                        c.route(r["id"], answers[r["id"]])
                c.print(sys.stdout)
                if label == main_label:
                    for number, ((title, *_), (rid, spot)) in enumerate(sorted(c.cases.items()), 1):
                        if title != "more than one grade":
                            case = {"id": f"{area}-case-{number:03d}", "kind": "case", "name": f"{title} ({rid}, {spot[1]:.6f},{spot[0]:.6f})", "at": spot}
                            with open(f"{target}/cases/{case['id']}.svg", "w", encoding="utf-8") as f:
                                f.write(picture(case, answers[rid]["routes"][0], roads))
                for title, rows in c.lists.items():
                    print(f"\n## {area}, {label}: {title} ({len(rows)})\n" + "\n".join(rows), file=lists)
            for h in data["hard"]:
                if h["area"] != area:
                    continue
                print(f"\n### {h['id']}: {h['kind']}, {h['name']} ({h['at'][1]:.5f}, {h['at'][0]:.5f})", file=hard)
                for label, answers in kept.items():
                    a = answers[h["id"]]
                    if a["code"] != "Ok":
                        print(f"\n{label}: {a['code']}", file=hard)
                        continue
                    steps = [s for leg in a["routes"][0]["legs"] for s in leg["steps"]]
                    print(f"\n{label}, {a['routes'][0]['distance'] / 1000:.1f} km:", file=hard)
                    print("\n".join(f"{i}. {words(s)}" for i, s in enumerate(steps, 1)), file=hard)
                    if label == main_label:
                        with open(f"{target}/pictures/{h['id']}.svg", "w", encoding="utf-8") as f:
                            f.write(picture(h, a["routes"][0], roads))
            for label, answers in kept.items():
                c = Check(roads, label + ", the hard places", area)
                for h in data["hard"]:
                    if h["area"] == area:
                        c.route(h["id"], answers[h["id"]])
                c.print(sys.stdout)
                for title, rows in c.lists.items():
                    print(f"\n## {area}, {label}, hard places: {title} ({len(rows)})\n" + "\n".join(rows), file=lists)
            for r in samples([r for r in data["routes"] if r["area"] == area], kept[main_label]):
                with open(f"{target}/answers/{r['id']}.json", "w", encoding="utf-8") as f:
                    json.dump(kept[main_label][r["id"]], f, ensure_ascii=False, separators=(",", ":"))
            del roads
        if len(kept) == 2:
            (na, a), (nb, b) = kept.items()
            rows = compare(data["routes"], a, b, (na, nb), sys.stdout)
            print(f"\n## The two versions, routes with other turns ({len(rows)})\n" + "\n".join(rows), file=lists)


if __name__ == "__main__":
    main()
