#!/usr/bin/env python3
"""Asks every route of the fixed list, as the server will ask, and keeps the answers.   ask.py <route server> <routes.json> <out.json>"""
import json
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

base, listed, target = sys.argv[1:4]


def ask(r):
    url = (f"{base}/route/v1/driving/{r['a'][0]},{r['a'][1]};{r['b'][0]},{r['b'][1]}"
           "?steps=true&overview=full&geometries=geojson&radiuses=500;500")
    try:
        with urllib.request.urlopen(url, timeout=60) as answer:
            return r["id"], json.load(answer)
    except urllib.error.HTTPError as e:
        return r["id"], json.load(e)


with open(listed, encoding="utf-8") as f:
    data = json.load(f)
with ThreadPoolExecutor(8) as pool:
    answers = dict(pool.map(ask, data["routes"] + data["hard"]))
with open(target, "w", encoding="utf-8") as f:
    json.dump(answers, f, ensure_ascii=False)
codes = [a["code"] for a in answers.values()]
print(f"{len(codes)} routes asked: " + ", ".join(f"{c} {codes.count(c)}" for c in sorted(set(codes))))
