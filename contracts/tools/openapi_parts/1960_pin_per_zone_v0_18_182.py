# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.182 (owner 2026-11-28 "PIN per
# zone - Fix now", the rider's own PIN choice): RiderAppConfig.features.pin from the zone's pickupPin.required,
# Rider.safety / RiderProfileUpdate.safety { pinAlways }, TripProjection.pinSource (contract.json#pinPerZone).
_PZ = C["pinPerZone"]
_V182 = "v0.18.182 (contract.json#pinPerZone): "
_F182 = S["RiderAppConfig"]["properties"]["features"]["properties"]
_F182["pin"] = b(_V182 + _PZ["riderConfigFeature"])
S["RiderSafety"] = obj({"pinAlways": b(_V182 + "the rider asks for a PIN on all his own rides (default false).")}, ["pinAlways"], _V182 + _PZ["riderChoice"], addl=False)
S["RiderSafetyUpdate"] = obj({"pinAlways": b(_V182 + "turn the PIN on all my rides on or off.")}, ["pinAlways"], _V182 + _PZ["riderChoice"], addl=False)
assert "safety" not in S["Rider"]["properties"] and "safety" not in S["RiderProfileUpdate"]["properties"], "safety exists before v0.18.182"
S["Rider"]["properties"]["safety"] = ref("RiderSafety")
S["RiderProfileUpdate"]["properties"]["safety"] = ref("RiderSafetyUpdate")
_TP182 = S["TripProjection"]["properties"]
assert "pinSource" not in _TP182, "TripProjection.pinSource exists before v0.18.182"
_TP182["pinSource"] = s(_V182 + _PZ["pinSource"], enum=_PZ["sources"])
_TP182["pinRequired"]["description"] = _TP182["pinRequired"].get("description", "") + " " + _V182 + _PZ["bookingRule"]
