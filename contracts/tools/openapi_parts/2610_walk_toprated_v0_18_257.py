# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.257: the way to walk to the
# pickup (contract.json#walkToPickup) and the zone switch of the top-rated drivers row (contract.json#topRatedRow). Additive.
_W = C["walkToPickup"]
_T = C["topRatedRow"]
assert "walkToPickup" not in S["RiderAppConfig"]["properties"] and "topRatedRow" not in S["RiderAppConfig"]["properties"]
S["RiderAppConfig"]["properties"]["walkToPickup"] = obj(OrderedDict([
    ("on", {**b("The zone's switch."), "default": C["configDefaults"]["walkToPickupOn"]}),
    ("maxMeters", i("The longest straight distance to the pickup for which a way is shown.", minimum=100, maximum=5000, default=C["configDefaults"]["walkToPickupMaxMeters"]))]),
    desc="v0.18.257, optional: " + _W["setting"])
S["RiderAppConfig"]["properties"]["topRatedRow"] = obj({"on": {**b("The zone's switch."), "default": C["configDefaults"]["topRatedRowOn"]}}, desc="v0.18.257, optional: " + _T["rule"])
S["PickupWalk"] = obj(OrderedDict([
    ("polyline", s("Encoded polyline of the walking way from the given point to the pickup.")),
    ("distanceMeters", i(minimum=0)), ("durationSeconds", i(minimum=0))]),
    ["polyline", "distanceMeters", "durationSeconds"], "v0.18.257: " + _W["call"])
_wo = op("get", "/trips/{tripId}/pickup-walk", "getPickupWalk", "The way to walk to the pickup point", ["rider"], "Trips",
         params=TID + [{"name": "lat", "in": "query", "required": True, "schema": {"type": "number", "minimum": -90, "maximum": 90}},
                       {"name": "lng", "in": "query", "required": True, "schema": {"type": "number", "minimum": -180, "maximum": 180}}],
         ok=(200, "PickupWalk"), desc="v0.18.257: " + _W["call"] + " " + _W["refusals"] + " " + _W["privacy"])
_wo["responses"]["409"] = rref("Conflict")
_wo["responses"]["503"] = rref("Unavailable")
