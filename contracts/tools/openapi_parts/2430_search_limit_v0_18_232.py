# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.232 (owner 2026-12-22): a live search
# with no driver ends by itself (contract.json#dispatch.searchStop). Additive: one optional setting, per zone.
_SS232 = C["dispatch"]["searchStop"]
_V232 = "v0.18.232 (contract.json#dispatch.searchStop): "
_DD232 = S["DispatchDocument"]["properties"]
assert "searchStopAfterMin" not in _DD232, "DispatchDocument.searchStopAfterMin exists before v0.18.232"
_DD232["searchStopAfterMin"] = i(_V232 + _SS232["rule"] + " " + _SS232["clock"] + " " + _SS232["noRules"] + " " + _SS232["nearbyStep"] + " " + _SS232["setting"], minimum=_SS232["min"], maximum=_SS232["max"], default=_SS232["default"])
_TS232 = S["TripProjection"]["properties"]["searchStep"]
_TS232["description"] += " " + _V232 + _SS232["end"] + " " + _SS232["texts"]
