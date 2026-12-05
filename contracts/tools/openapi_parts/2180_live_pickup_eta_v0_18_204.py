# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.204 (live pickup ETA on Choose
# your ride): GET /rider/pickup-eta, PickupEtaAnswer and DispatchDocument.livePickupEta (contract.json#livePickupEta).
_LP = C["livePickupEta"]
_LR = _LP["settingRanges"]
_V204 = "v0.18.204 (contract.json#livePickupEta): "
assert "/rider/pickup-eta" not in PATHS and "PickupEtaAnswer" not in S and "livePickupEta" not in S["DispatchDocument"]["properties"]
_ETA = {"description": "Seconds for the nearest free car of the category to reach the pickup; null = no figure.",
        "oneOf": [{"type": "integer", "minimum": 0}, {"type": "null"}]}
S["PickupEtaLive"] = obj(OrderedDict([
    ("categoryId", ref("Id")), ("etaSeconds", _ETA), ("source", s(enum=["live"])), ("measuredAt", ref("Timestamp")),
]), ["categoryId", "etaSeconds", "source", "measuredAt"], _V204 + _LP["live"] + " " + _LP["freshFix"], addl=False)
S["PickupEtaEstimate"] = obj(OrderedDict([
    ("categoryId", ref("Id")), ("etaSeconds", _ETA), ("source", s(enum=["estimate"])), ("measuredAt", ref("Timestamp")),
]), ["categoryId", "etaSeconds", "source"], _V204 + _LP["estimate"], addl=False)
S["PickupEtaAnswer"] = obj(OrderedDict([
    ("serverTime", ref("Timestamp")),
    ("pollAfterSeconds", i("Ask again after this many seconds.", minimum=_LP["pollFloorSeconds"], maximum=_LR["pollAfterSeconds"]["max"])),
    ("staleAfterSeconds", i(_LP["stale"], minimum=_LR["staleAfterSeconds"]["min"], maximum=_LR["staleAfterSeconds"]["max"])),
    ("categories", arr({"oneOf": [ref("PickupEtaLive"), ref("PickupEtaEstimate")]}, description="One entry per category of the zone.")),
]), ["serverTime", "pollAfterSeconds", "staleAfterSeconds", "categories"], _V204 + _LP["privacy"] + " " + _LP["fallback"], addl=False)
def _lrng(k, what):
    r = _LR[k]
    return {**i(_V204 + what + f" {r['min']} to {r['max']}, default {r['default']}.", minimum=r["min"], maximum=r["max"]), "default": r["default"]}
S["DispatchDocument"]["properties"]["livePickupEta"] = obj(OrderedDict([
    ("on", {**b(_V204 + "true: categories are measured live; false: every entry is source estimate (the static pill)."), "default": False}),
    ("pollAfterSeconds", _lrng("pollAfterSeconds", "seconds the rider app waits before asking again,")),
    ("staleAfterSeconds", _lrng("staleAfterSeconds", "seconds after which a live reading no longer pulses,")),
    ("freshFixSeconds", _lrng("freshFixSeconds", "the oldest driver fix (at the computation) that still gives source live,")),
]), ["on"], _V204 + _LP["setting"] + " " + _LP["admin"], addl=False)
_RF = S["RiderAppConfig"]["properties"]["features"]["properties"]
assert "livePickupEta" not in _RF
_RF["livePickupEta"] = b(_V204 + _LP["riderConfig"])
op("get", "/rider/pickup-eta", "getRiderPickupEta", "Live pickup ETA per category, for Choose your ride", ["rider"], "Rider · Booking",
   params=[{**q("lat", n(minimum=-90, maximum=90)), "required": True}, {**q("lng", n(minimum=-180, maximum=180)), "required": True},
           pref("ZoneIdQuery")],
   ok=(200, "PickupEtaAnswer"), read_only=True,
   desc=_V204 + _LP["note"] + " " + _LP["estimator"] + " " + _LP["cost"] + " " + _LP["cache"] + " " + _LP["rateLimit"] + " " + _LP["app"] + " " + _LP["outsideZone"])
