# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). THE TURNS, shape A
# (v0.18.336): DispatchDocument.ownTurns { on }, OsrmRouteResponse.routedBy, the steps of
# OsrmRoute.legs and the text of GET /routes/driving (contract.json#ownTurns).
_OT = C["ownTurns"]
_VOT = "v0.18.336 (contract.json#ownTurns): "
_D = S["DispatchDocument"]["properties"]
assert "ownTurns" not in _D, "DispatchDocument.ownTurns exists before v0.18.336"
_D["ownTurns"] = obj({"on": b(_VOT + "true: in the three areas the driver's line and turn steps in GET /routes/driving may come from Movera's own route server; false = off; missing = on.")},
                     required=("on",), desc=_VOT + _OT["setting"] + " " + _OT["adminSwitch"], addl=False)
_O = S["OsrmRouteResponse"]["properties"]
assert "routedBy" not in _O, "OsrmRouteResponse.routedBy exists before v0.18.336"
_O["routedBy"] = s(_VOT + _OT["routedBy"], enum=list(_OT["routedByValues"]))
_R = S["OsrmRoute"]["properties"]
_R["legs"]["description"] = _VOT + _OT["steps"] + " " + _OT["numbers"]
_ST = S["OsrmStep"]["properties"]
assert "geometry" not in _ST, "OsrmStep.geometry exists before v0.18.336"
_ST["geometry"] = obj({"type": s(const="LineString"), "coordinates": arr(arr(n(), minItems=2, maxItems=2), description="[lng, lat] pairs")}, ["coordinates"],
                      desc=_VOT + "the piece of the line this step stands for.")
S["OsrmStep"]["description"] = _VOT + _OT["latinNames"]
_N = PATHS["/routes/driving/{coordinates}"]["get"]
_N["description"] = (_N.get("description", "") + " " + _VOT + " ".join(_OT[k] for k in ("where", "areas", "numbers", "googleAsks", "oneMaker", "guard", "headingCheck", "neverSlower"))).strip()
