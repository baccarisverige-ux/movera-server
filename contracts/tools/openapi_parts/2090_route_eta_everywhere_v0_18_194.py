# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.194 (owner 2026-12-01 "the route
# must ALWAYS be a real road route, never a straight line", "More Google calls", "the ADMIN panel too"): POST /routes asks
# Google, the wrong-way re-route, roadLines.reroutesPerTrip and the admin trip read's road lines (contract.json#routeEtaEverywhere).
_RE194 = C["routeEtaEverywhere"]
_V194 = "v0.18.194 (contract.json#routeEtaEverywhere): "
_RL = S["DispatchDocument"]["properties"]["liveTraffic"]["properties"]["roadLines"]["properties"]
assert "reroutesPerTrip" not in _RL, "roadLines.reroutesPerTrip exists before v0.18.194"
_RL["reroutesPerTrip"] = {**i(_V194 + _RE194["reroutes"], minimum=0, maximum=20), "default": 8}
PATHS["/routes"]["post"]["description"] = PATHS["/routes"]["post"].get("description", "") + " " + _V194 + _RE194["postRoutes"] + " " + _RE194["neverStraight"]
PATHS["/admin/trips/{tripId}"]["get"]["description"] = PATHS["/admin/trips/{tripId}"]["get"].get("description", "") + " " + _V194 + _RE194["adminRead"]
for _f in ("routePolyline", "legRoute"):
    S["TripProjection"]["properties"][_f]["description"] += " " + _V194 + _RE194["adminRead"]
S["GoogleRoutesBudget"]["properties"]["quotesPerDay"]["description"] += " " + _V194 + "default 1000."
S["GoogleRoutesBudget"]["properties"]["roadLinesPerDay"]["description"] += " " + _V194 + "default 1000."
# The leg object, the leg version on every location event, the next-stop ETA and the quote's pickup ETA.
assert "TripLeg" not in S, "TripLeg exists before v0.18.194"
S["TripLeg"] = obj(OrderedDict([
    ("legId", s("tripId:target:version.")),
    ("target", s("pickup or dropoff.", enum=["pickup", "dropoff"])),
    ("polyline", s("Google encoded polyline (precision 5).", minLength=1)),
    ("meters", i(minimum=0)),
    ("seconds", i(minimum=0)),
    ("source", s("google.", enum=["google"])),
    ("version", i("computedAt in whole seconds; a new route = a higher version.", minimum=1)),
    ("computedAt", s(format="date-time")),
]), ["legId", "target", "polyline", "meters", "seconds", "source", "version", "computedAt"], _V194 + _RE194["legObject"], addl=False)
S["TripProjection"]["properties"]["leg"] = ref("TripLeg")
S["TripEta"]["properties"]["legVersion"] = i(_V194 + _RE194["legVersion"], minimum=0)
S["TripEta"]["properties"]["nextStop"] = obj(OrderedDict([
    ("index", i(minimum=0)), ("etaSeconds", i(minimum=0)), ("distanceMeters", i(minimum=0)),
]), ["index", "etaSeconds", "distanceMeters"], _V194 + _RE194["nextStop"], addl=False)
S["Quote"]["properties"]["pickupEtaSeconds"] = {**i(_V194 + _RE194["pickupEta"], minimum=0), "type": ["integer", "null"]}
# Not required: additive (X-Api-Version 0.5); recorded answers of older servers stay valid. Every v0.18.194 server sends it (null when none).
S["TripProjection"]["properties"]["tripSeconds"] = i(_V194 + _RE194["tripSeconds"], minimum=1)
PATHS["/routes/driving/{coordinates}"]["get"]["description"] = PATHS["/routes/driving/{coordinates}"]["get"].get("description", "") + " " + _V194 + _RE194["navigationMatch"] + " " + _RE194["neverStraight"]
PATHS["/trips/{tripId}/path"]["get"]["description"] = PATHS["/trips/{tripId}/path"]["get"].get("description", "") + " " + _V194 + _RE194["neverStraight"]
# neverStraight: no road line = no geometry (an empty list), never a straight join.
_NS = " " + _V194 + _RE194["neverStraight"]
S["RoadRoute"]["properties"]["points"]["minItems"] = 0
S["RoadRoute"]["properties"]["points"]["description"] += _NS
S["TripPath"]["properties"]["points"]["minItems"] = 0
S["TripPath"]["properties"]["points"]["description"] += _NS
S["TripPath"]["properties"]["source"]["enum"] = ["driven", "planned", "estimate"]
S["TripPath"]["properties"]["source"]["description"] += " estimate (v0.18.194): no road line known, points [] (never the stops joined straight)."
S["OsrmRoute"]["properties"]["geometry"]["properties"]["coordinates"]["minItems"] = 0
S["OsrmRoute"]["properties"]["geometry"]["properties"]["coordinates"]["description"] += _NS
