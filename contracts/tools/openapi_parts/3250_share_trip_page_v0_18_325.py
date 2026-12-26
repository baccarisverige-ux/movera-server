# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.325: the shared trip page in the look of the
# app's ride page (contract.json#shareTrip.ridePage; owner 2026-12-26 "Approved", "No only stopped and finished"; Rules
# decisions/session-2026-12-22-release-rule.md). Additive: PublicTripShare (every link made before) keeps its shape.
_RP = C["shareTrip"]["ridePage"]
_VSP = "v0.18.325 (contract.json#shareTrip.ridePage): "
for _n in ("TripShareCreate", "PublicTripShareRoute", "PublicTripShareStopped"):
    assert _n not in S, _n + " exists before"
S["TripShareCreate"] = obj({"showsRoute": b(_VSP + _RP["showsRoute"])}, [], _VSP + "the optional body of POST /rider/trips/{tripId}/share.")
PATHS["/rider/trips/{tripId}/share"]["post"]["requestBody"] = {"required": False, "content": {"application/json": {"schema": ref("TripShareCreate")}}}

_LL = lambda d: obj(OrderedDict([("lat", n(minimum=-90, maximum=90)), ("lng", n(minimum=-180, maximum=180))]), ["lat", "lng"], d, addl=False)
_ORNULL = lambda x: {"oneOf": [x, {"type": "null"}]}
_OLD = S["PublicTripShare"]["properties"]
_PLACES = OrderedDict([
    ("route", {"type": ["string", "null"], "description": "The booked route as an encoded polyline (precision 5), cut at both ends. " + _RP["pins"]["rule"]}),
    ("pickup", _ORNULL(_LL("The pickup pin. " + _RP["pins"]["rule"]))), ("dropoff", _ORNULL(_LL("The drop-off pin. " + _RP["pins"]["rule"])))])
_TAIL = [("updatedAt", _OLD["updatedAt"]), ("refreshSeconds", _OLD["refreshSeconds"])]
_NEVER = [x for x in C["shareTrip"]["public"]["never"] if "drop-off addresses" not in x and "destination" not in x]
assert len(_NEVER) == len(C["shareTrip"]["public"]["never"]) - 2, "only the two place lines leave the never list"
S["PublicTripShareRoute"] = obj(OrderedDict([
    ("state", s(enum=["live"])), ("phase", _OLD["phase"]), ("step", s(enum=list(_RP["steps"].keys()), **{"x-steps": _RP["steps"]})),
    ("car", _OLD["car"]), ("eta", _OLD["eta"]), ("position", _OLD["position"])] + list(_PLACES.items()) + _TAIL),
    _RP["liveFields"], _VSP + "a live link made with showsRoute. " + _RP["showsRoute"] + " Never: " + "; ".join(_NEVER) + "; an address.", addl=False, **{"x-never": _NEVER})
S["PublicTripShareStopped"] = obj(OrderedDict([
    ("state", s(enum=["stopped"])), ("stoppedAt", ref("Timestamp")),
    ("address", {"type": ["string", "null"], "maxLength": 300, "description": _RP["stopAddress"]}),
    ("car", _OLD["car"]), ("position", _OLD["position"])] + list(_PLACES.items()) + _TAIL),
    _RP["stoppedFields"], _VSP + _RP["stopped"] + " Never: " + "; ".join(_NEVER) + ".", addl=False, **{"x-never": _NEVER})
for _n, _f in (("PublicTripShareRoute", "liveFields"), ("PublicTripShareStopped", "stoppedFields")):
    assert list(S[_n]["properties"].keys()) == _RP[_f], _n + " = shareTrip.ridePage." + _f
PATHS["/share/{token}"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]["oneOf"] += [ref("PublicTripShareRoute"), ref("PublicTripShareStopped")]
PATHS["/s/{token}"]["get"]["responses"]["200"]["content"]["text/html"]["schema"] = {"type": "string", "description": "The share page. Complete without script; no preview tags with trip data."}

_m = op("get", "/share-map", "publicTripShareMap", "The map frame of the shared trip page (HTML, no sign-in)", [], "Public · Share trip",
        content={"text/html": {"schema": {"type": "string", "description": "The map's own frame. No trip data, no link."}}},
        desc=_VSP + C["shareTrip"]["routes"]["shareMap"] + " " + _RP["map"])
_m["security"] = []
_m["x-public"] = True
_m["parameters"] = []
_m["responses"] = OrderedDict((k, v) for k, v in _m["responses"].items() if k in ("200", "404", "429", "503"))
_m["servers"] = PATHS["/s/{token}"]["get"]["servers"]

_SW = S["RiderAppConfig"]["properties"]["shareTrip"]["properties"]
_SW["stopAddress"] = {**b(_VSP + _RP["stopAddress"]), "default": _RP["open"]["stopAddress"]}
_SW["lastViewMinutes"] = {**i(minimum=0, maximum=360), "default": _RP["open"]["lastViewMinutes"], "description": _VSP + "how long an early end is shown; 0 = never. " + _RP["setting"]}
