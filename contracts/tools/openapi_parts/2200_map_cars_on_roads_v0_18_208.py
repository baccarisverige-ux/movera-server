# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.208 (map cars on roads):
# NearbyVehicle.trail and the road heading, NearbyVehicleList.road, CountryRules.mapCars, the 429 and empty-list rules of
# GET /rider/nearby-vehicles and GET/PUT /admin/maps/cars-on-roads?country=XX (contract.json#mapCars).
_MC = C["mapCars"]
_MR = _MC["settingRanges"]
_RR = C["riderNearby"]["road"]
_V208 = "v0.18.208 (contract.json#mapCars): "
assert "trail" not in S["NearbyVehicle"]["properties"] and "road" not in S["NearbyVehicleList"]["properties"]
assert "mapCars" not in S["CountryRules"]["properties"] and "/admin/maps/cars-on-roads" not in PATHS
assert "mapCars" in C["configDocs"]["keptKeys"]["country_rules"], "mapCars is a kept key"

# The item: exactly { key, lat, lng, heading?, trail? }.
_NV = S["NearbyVehicle"]
_NV["description"] = _NV["description"] + " " + _V208 + _MC["item"]
_NVP = _NV["properties"]
for _k in ("lat", "lng"):
    _NVP[_k]["description"] = _NVP[_k]["description"] + " " + _V208 + _MC["fields"]["latLng"]
_NVP["heading"]["description"] = _NVP["heading"]["description"] + " " + _V208 + _MC["fields"]["heading"]
_NVP["trail"] = s(_V208 + _MC["fields"]["trail"], minLength=1, pattern="^[?-~]+$")
_NV["additionalProperties"] = False

# The list: road { hopFadeMeters, attribution }.
_NL = S["NearbyVehicleList"]
_NL["description"] = _NL["description"] + " " + _V208 + _MC["emptyList"]
_NL["properties"]["road"] = obj(OrderedDict([
    ("hopFadeMeters", i("A hop up to this glides in a straight line; a longer hop fades out and in (contract.json#mapCars.app.nearby).", minimum=0, default=_RR["hopFadeMeters"])),
    ("attribution", s("Shown on the rider app's legal / about screen (ODbL).", minLength=1, examples=[_RR["attribution"]])),
]), ["hopFadeMeters", "attribution"], _V208 + _MC["road"], addl=False)

# GET /rider/nearby-vehicles: limits, sweep budget, zone check, no-store.
_NO = PATHS["/rider/nearby-vehicles"]["get"]
_NO["description"] = _NO["description"] + " " + _V208 + " ".join(_MC[k] for k in ("limits", "sweep", "outsideZone", "emptyList", "badPoint", "headers", "noRoadFile"))
_NO["responses"]["200"]["headers"] = dict(_NO["responses"]["200"]["headers"], **{"Cache-Control": {"description": "private, no-store", "schema": {"type": "string", "enum": ["private, no-store"]}}})

# CountryRules.mapCars (and the PUT body): every field optional, ranges and defaults from settingRanges.
def _mfield(k):
    r = _MR[k]
    d = _V208 + _MC["settingMeaning"].get(k, "") if k in _MC["settingMeaning"] else _V208
    if r.get("type") == "boolean":
        return {**b(d), "default": r["default"]}
    if r.get("type") == "list":
        return {**arr(s(enum=r["of"]), uniqueItems=True, maxItems=len(r["of"]), description=d), "default": r["default"]}
    if "enum" in r:
        return {**s(d, enum=r["enum"]), "default": r["default"]}
    return {**i(d + f" {r['min']} to {r['max']}, default {r['default']}.", minimum=r["min"], maximum=r["max"]), "default": r["default"]}
S["MapCarsSettings"] = obj(OrderedDict((k, _mfield(k)) for k in _MR), (), _V208 + _MC["settings"] + " Also: " + "; ".join(_MC["crossField"]) + ". " + " ".join(
    _MC["settingMeaning"][k] for k in ("sparseWalkMeters", "midnightGap", "cells", "newAccountCells")) + " " + _MC["validation"] + " " + _MC["kept"], addl=False)
S["CountryRules"]["properties"]["mapCars"] = ref("MapCarsSettings")

# Admin: GET/PUT /admin/maps/cars-on-roads?country=XX.
_CNT = lambda: i(minimum=0)
S["MapCarsRoadFile"] = obj(OrderedDict([
    ("file", s(minLength=1)), ("zones", arr(ref("Id"))), ("sourceDate", s(format="date")),
    ("nodes", _CNT()), ("segments", _CNT()), ("bytes", _CNT()),
]), ["file", "zones", "sourceDate", "nodes", "segments", "bytes"], addl=False)
S["MapCarsStatus"] = obj(OrderedDict([
    ("country", ref("CountryCode")),
    ("settings", ref("MapCarsSettings")),
    ("defaults", ref("MapCarsSettings")),
    ("ranges", {"type": "object", "description": "contract.json#mapCars.settingRanges as the server reads it.", "additionalProperties": {"type": "object"}}),
    ("roads", obj(OrderedDict([
        ("on", b()), ("attribution", s()), ("files", arr(ref("MapCarsRoadFile"))), ("problems", arr(s())),
    ]), ["on", "attribution", "files", "problems"], addl=False)),
    ("google", obj(OrderedDict([
        ("keySet", b("The server has GOOGLE_ROADS_API_KEY; never the key itself.")), ("on", b()),
        ("dailyCap", _CNT()), ("monthlyCap", _CNT()), ("day", s("America/Los_Angeles day.", format="date")),
        ("requestsToday", _CNT()), ("requestsThisMonth", _CNT()), ("errorsToday", _CNT()), ("estimatedUsdThisMonth", n(minimum=0)),
    ]), ["keySet", "on", "dailyCap", "monthlyCap", "day", "requestsToday", "requestsThisMonth", "errorsToday", "estimatedUsdThisMonth"], addl=False)),
    ("placedLastHour", obj(OrderedDict((k, _CNT()) for k in ("osm", "osmNearby", "google", "blur", "hidden")),
                           ["osm", "osmNearby", "google", "blur", "hidden"], addl=False)),
    ("sweepFlags", arr(obj(OrderedDict([
        ("riderId", ref("Id")), ("at", ref("Timestamp")), ("cellsMinute", _CNT()), ("cellsHour", _CNT()), ("newAccount", b()),
    ]), ["riderId", "at", "cellsMinute", "cellsHour", "newAccount"], addl=False))),
]), ["country", "settings", "defaults", "ranges", "roads", "google", "placedLastHour", "sweepFlags"], _V208 + _MC["admin"]["get"], addl=False)
_CQ = {**q("country", ref("CountryCode"), "The country whose CountryRules.mapCars is read or written (in the admin's scope)."), "required": True}
op("get", "/admin/maps/cars-on-roads", "adminGetMapCarsOnRoads", "Cars on roads: the country's settings, road files, Google use and sweep flags", ["admin"], "Admin · Config",
   params=[_CQ], ok=(200, "MapCarsStatus"), permission="settings.read", read_only=True, desc=_V208 + _MC["admin"]["get"])
op("put", "/admin/maps/cars-on-roads", "adminPutMapCarsOnRoads", "Cars on roads: replace the country's mapCars settings", ["admin"], "Admin · Config",
   params=[_CQ], body="MapCarsSettings", ok=(200, "MapCarsStatus"), mutation=True, permission="settings.publish",
   desc=_V208 + _MC["admin"]["put"] + " " + _MC["validation"] + " " + _MC["kept"])
PATHS["/admin/config/{doc}/restore"]["post"]["description"] += " " + _V208 + "Restore keeps mapCars (pricingHistory.restoreKeeps)."
