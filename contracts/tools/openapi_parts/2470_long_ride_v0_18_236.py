# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.236 (plan job 21, owner 2026-12-22): a
# ride much longer than booked (contract.json#longRide), off by default. Additive: optional fields, two new routes.
_LR = C["longRide"]
_LF, _LG, _LD = _LR["settings"]["fields"], _LR["settings"]["ranges"], C["configDefaults"]["longRide"]
_V236 = "v0.18.236 (contract.json#longRide): "
_lp = OrderedDict([("mode", s(_LF["mode"], enum=_LR["settings"]["values"]["mode"], default=_LD["mode"]))])
for _k in ("extraMinutes", "extraKm", "extraPercent", "minDelayMinutes", "maxRaisePercent", "reminderMinutes"):
    _lp[_k] = {"type": ["number", "null"] if _k in _LR["settings"]["nullable"] else "number", "minimum": _LG[_k][0], "maximum": _LG[_k][1], "default": _LD[_k], "description": _LF[_k]}
S["LongRideSettings"] = obj(_lp, desc=_V236 + _LR["settings"]["where"] + " " + _LR["settings"]["save"])
S["DriverAppConfig"]["properties"]["longRide"] = ref("LongRideSettings")
_reasons236 = arr(s(enum=["minutes", "percent", "km"]))
S["TripLongRide"] = obj(OrderedDict([
    ("askId", ref("Id")), ("state", s("open, accepted, continued, declined, ended or closed; ignore a state you do not know.")),
    ("agreedPrice", ref("Money")), ("maxPrice", ref("Money")), ("askedAt", ref("Timestamp")), ("answeredAt", ref("Timestamp")),
    ("reasons", {**_reasons236, "description": "Rider and admin view: every limit that was passed. " + _LR["textRule"]}),
    ("driverLeftRoute", b("Admin view only: " + _LR["rule"]["driverLeftRoute"])),
]), ["askId", "state", "agreedPrice", "maxPrice", "askedAt"], _V236 + _LR["projection"])
S["TripProjection"]["properties"]["longRide"] = ref("TripLongRide")
S["LongRideAnswer"] = obj(OrderedDict([("askId", ref("Id")), ("answer", s(enum=["accept", "continue"]))]), ["askId", "answer"], _V236 + "the rider's answer. Ending the ride is POST /trips/{tripId}/end-early.")
op("post", "/trips/{tripId}/long-ride/answer", "answerLongRide", "The rider accepts a higher price limit or continues at the agreed price", ["rider"], "Trips",
   params=TID, body="LongRideAnswer", ok=(200, TP), mutation=True, desc=_V236 + _LR["answer"] + " " + _LR["price"]["final"] + " " + _LR["payment"]["card"])
S["LongRideRow"] = obj(OrderedDict([
    ("tripId", ref("Id")), ("zoneId", ref("Id")), ("mode", s(enum=["measure", "on"])), ("dueAt", ref("Timestamp")), ("reasons", _reasons236),
    ("extraMinutes", n()), ("extraKm", n()), ("driverLeftRoute", b()), ("agreedPrice", ref("Money")), ("maxPrice", ref("Money")),
    ("state", s()), ("answeredAt", ref("Timestamp")), ("finalPrice", ref("Money")),
]), ["tripId", "zoneId", "mode", "dueAt", "reasons", "driverLeftRoute", "agreedPrice", "maxPrice"], _V236 + _LR["admin"]["list"])
S["LongRideList"] = obj({"items": arr(ref("LongRideRow")), "nextCursor": {"type": ["string", "null"]}, "total": i(minimum=0)}, ["items", "nextCursor", "total"])
op("get", "/admin/long-rides", "adminListLongRides", "Rides that got much longer than booked (measured or asked), newest first", ["admin"], "Admin · Dispatch",
   params=[q("zoneId", ref("Id")), q("from", ref("Timestamp")), q("to", ref("Timestamp")), q("mode", s(enum=["measure", "on"])), q("cursor", s()), q("limit", i(minimum=1, maximum=200))],
   ok=(200, "LongRideList"), permission="trips.read", desc=_V236 + _LR["admin"]["list"])
