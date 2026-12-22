# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.235 (Fable 3, safety): a blocked rider
# finds his going ride again. The mark x-limited-session comes from runningRide.open through part 2420.
_add231("/rider/trips/active", "get", "v0.18.235 (contract.json#riderModeration.limitedSession.runningRide): " + _LS["runningRide"]["active"])
_SD235 = C["supportDesk"]
S["SupportSettings"]["properties"]["autoFreeMinutes"]["description"] += " " + _SD235["autoFree"]["clock"]
_add231("/admin/support/settings", "put", _SD235["autoMessages"]["silenceStart"])
assert PATHS["/rider/trips/active"]["get"]["x-limited-session"] == "running-ride"
