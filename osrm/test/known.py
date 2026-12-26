#!/usr/bin/env python3
"""A table to compare by hand: ten routes per area between well-known public places, our kilometres and minutes.

usage: known.py <small map file with the places> <route server>
Each place is written by name; its exact spot is taken from the map data. The minutes are without traffic.
"""
import json
import re
import sys
import urllib.request

import osmium

from roads import PLACES, metres

# name to type: (about where, kind in the map, a word of its name there)
SPOTS = {
    "Paris Gare du Nord": ((2.3553, 48.8809), "station", "Gare du Nord|Paris.*Nord"), "Paris Gare de Lyon": ((2.3735, 48.8443), "station", "Gare de Lyon"),
    "Paris Gare Montparnasse": ((2.3205, 48.8412), "station", "Montparnasse"), "Paris Gare Saint-Lazare": ((2.3253, 48.8763), "station", "Saint-Lazare"),
    "Paris Gare d'Austerlitz": ((2.3650, 48.8425), "station", "Austerlitz"), "Aeroport Charles de Gaulle Terminal 2 TGV": ((2.5711, 49.0040), "station", "Charles|CDG|Terminal 2|Roissy"),
    "Aeroport de Paris-Orly": ((2.3597, 48.7286), "terminal", "Orly|Terminal"), "Versailles Chateau Rive Gauche": ((2.1290, 48.8000), "station", "Versailles"),
    "Marne-la-Vallee Chessy (Disneyland)": ((2.7827, 48.8705), "station", "Chessy"), "Gare de La Defense": ((2.2380, 48.8918), "station", "D.fense"),
    "Place de la Republique, Paris": ((2.3638, 48.8675), "square", "R.publique"), "Charles de Gaulle-Etoile station, Paris": ((2.2950, 48.8738), "station", "Charles"),
    "Gare de Melun": ((2.6552, 48.5275), "station", "Melun"), "Gare de Fontainebleau-Avon": ((2.7265, 48.4161), "station", "Fontainebleau"),
    "Gare de Pontoise": ((2.0957, 49.0467), "station", "Pontoise"), "Place d'Italie station, Paris": ((2.3560, 48.8315), "station", "Italie"),
    "Bastille station, Paris": ((2.3691, 48.8532), "station", "Bastille"),
    "Stockholms Centralstation": ((18.0586, 59.3303), "station", "Central|T-Centralen|Stockholm"), "Arlanda Terminal 5": ((17.9297, 59.6498), "terminal", "5|Arlanda"),
    "Brommaplan station": ((17.9390, 59.3384), "station", "Brommaplan"), "Sodertalje centrum station": ((17.6272, 59.1925), "station", "Centrum"),
    "Norrtalje sjukhus": ((18.6870, 59.7530), "hospital", "Norrt"), "Danderyds sjukhus": ((18.0396, 59.3925), "hospital", "Danderyd"),
    "Nynashamn station": ((17.9507, 58.9012), "station", "Nyn"), "Sodersjukhuset": ((18.0556, 59.3097), "hospital", "S.dersjukhus|SÖS"),
    "Karolinska universitetssjukhuset Solna": ((18.0310, 59.3490), "hospital", "Karolinska"), "T-Centralen station": ((18.0610, 59.3313), "station", "T-Centralen"),
    "Odenplan": ((18.0497, 59.3429), "square|station", "Odenplan"), "Ostermalmstorg station": ((18.0777, 59.3355), "station", "stermalmstorg"),
    "Kista station": ((17.9424, 59.4030), "station", "Kista"), "Solna station": ((18.0100, 59.3650), "station", "Solna"),
    "Marsta station": ((17.8610, 59.6280), "station", "M.rsta"), "Roslags Nasby station": ((18.0560, 59.4350), "station", "Roslags"),
    "Karolinska universitetssjukhuset Huddinge": ((17.9385, 59.2215), "hospital", "Karolinska|Huddinge"),
    "Aeroport de Tunis-Carthage": ((10.2177, 36.8447), "terminal|airport", ""), "Gare de Tunis": ((10.1805, 36.7953), "station", ""),
    "Gare La Marsa Plage": ((10.3247, 36.8785), "station", "Marsa|المرسى"), "Gare Sidi Bou Said": ((10.3410, 36.8700), "station", "Sidi|سيدي"),
    "Gare de Hammam-Lif": ((10.3370, 36.7297), "station", "Hammam|حمام"), "Gare de Rades": ((10.2720, 36.7680), "station", "Rad|رادس"),
    "Gouvernorat de l'Ariana": ((10.1934, 36.8601), "town hall", ""), "Municipalite de Ben Arous Ouest": ((10.2189, 36.7531), "town hall", ""),
    "Gare La Goulette": ((10.3050, 36.8181), "station", "Goulette|حلق"), "Hopital Charles Nicolle, Tunis": ((10.1610, 36.8030), "hospital", "Nicolle|نيكول"),
}
PAIRS = {
    "Ile-de-France": [("Paris Gare du Nord", "Aeroport Charles de Gaulle Terminal 2 TGV"), ("Paris Gare de Lyon", "Aeroport de Paris-Orly"),
                      ("Versailles Chateau Rive Gauche", "Paris Gare Montparnasse"), ("Marne-la-Vallee Chessy (Disneyland)", "Aeroport Charles de Gaulle Terminal 2 TGV"),
                      ("Gare de La Defense", "Paris Gare de Lyon"), ("Place de la Republique, Paris", "Charles de Gaulle-Etoile station, Paris"),
                      ("Paris Gare Saint-Lazare", "Paris Gare d'Austerlitz"), ("Gare de Melun", "Gare de Fontainebleau-Avon"),
                      ("Gare de Pontoise", "Gare de La Defense"), ("Place d'Italie station, Paris", "Bastille station, Paris")],
    "Stockholm county": [("Stockholms Centralstation", "Arlanda Terminal 5"), ("Stockholms Centralstation", "Brommaplan station"), ("Sodertalje centrum station", "Stockholms Centralstation"),
                         ("Norrtalje sjukhus", "Danderyds sjukhus"), ("Nynashamn station", "Sodersjukhuset"), ("Karolinska universitetssjukhuset Solna", "T-Centralen station"),
                         ("Odenplan", "Ostermalmstorg station"), ("Kista station", "Solna station"), ("Marsta station", "Roslags Nasby station"),
                         ("Karolinska universitetssjukhuset Huddinge", "Stockholms Centralstation")],
    "Tunis, Ariana, Ben Arous": [("Gare de Tunis", "Aeroport de Tunis-Carthage"), ("Gare La Marsa Plage", "Aeroport de Tunis-Carthage"), ("Gare Sidi Bou Said", "Gare de Tunis"),
                                 ("Gare de Hammam-Lif", "Gare de Tunis"), ("Gare de Rades", "Aeroport de Tunis-Carthage"), ("Gouvernorat de l'Ariana", "Gare de Tunis"),
                                 ("Municipalite de Ben Arous Ouest", "Gare de Tunis"), ("Gare La Goulette", "Gare de Tunis"), ("Hopital Charles Nicolle, Tunis", "Gare La Marsa Plage"),
                                 ("Gouvernorat de l'Ariana", "Municipalite de Ben Arous Ouest")],
}


def on_map(path):
    out = []
    for o in osmium.FileProcessor(path).with_locations().with_filter(osmium.filter.EmptyTagFilter()):
        if not (o.is_node() or o.is_way()):
            continue
        kind = next((kind for (k, v), kind in PLACES.items() if o.tags.get(k) == v), None)
        spots = [(o.location.lon, o.location.lat)] if o.is_node() else [(n.lon, n.lat) for n in o.nodes if n.location.valid()]
        if kind and spots:
            names = " | ".join(o.tags[k] for k in ("name", "name:fr") if k in o.tags)
            out.append((kind, names, (sum(s[0] for s in spots) / len(spots), sum(s[1] for s in spots) / len(spots))))
    return out


def main(path, base):
    places = on_map(path)
    found = {}
    print("WHERE EACH PLACE IS (from the map data)")
    for name, (about, kinds, word) in SPOTS.items():
        fit = sorted((metres(about, spot), names, kind, spot) for kind, names, spot in places
                     if kind in kinds.split("|") and names and re.search(word, names, re.I) and metres(about, spot) < 1500)
        if fit:
            away, names, kind, found[name] = fit[0]
            print(f"  {name}: {names} ({kind}), {found[name][1]:.5f},{found[name][0]:.5f}, {away:.0f} m from where expected")
        else:
            near = sorted((metres(about, spot), names, kind) for kind, names, spot in places if metres(about, spot) < 1500)[:4]
            print(f"  {name}: NOT FOUND; near it: {near}")
    for area, pairs in PAIRS.items():
        print(f"\n| {area}: from | to | our km | our minutes | turns |\n|---|---|---|---|---|")
        for a, b in pairs:
            if a not in found or b not in found:
                print(f"| {a} | {b} | place not found | | |")
                continue
            url = (f"{base}/route/v1/driving/{found[a][0]:.6f},{found[a][1]:.6f};{found[b][0]:.6f},{found[b][1]:.6f}"
                   "?steps=true&overview=full&geometries=geojson&radiuses=500;500")
            with urllib.request.urlopen(url, timeout=60) as r:
                route = json.load(r)["routes"][0]
            # A turn: what the driver must do. Not the start, the end, a new street name, or the way out of a circle already counted.
            turns = sum(1 for leg in route["legs"] for s in leg["steps"]
                        if s["maneuver"]["type"] not in ("depart", "arrive", "new name", "exit roundabout", "exit rotary"))
            print(f"| {a} | {b} | {route['distance'] / 1000:.1f} | {route['duration'] / 60:.0f} | {turns} |")


if __name__ == "__main__":
    main(*sys.argv[1:3])
