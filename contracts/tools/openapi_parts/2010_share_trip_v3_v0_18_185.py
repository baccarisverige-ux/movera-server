# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.185 (owner 2026-11-29 "Yes, build
# v3", Share trip v3 + the Dela resestatus switches fix): Rider.safety / RiderProfileUpdate.safety gain tripShare and
# tripShareAuto; the update takes any of the three fields (contract.json#shareTripV3.preferences). No new route.
_ST3 = C["shareTripV3"]
_V185 = "v0.18.185 (contract.json#shareTripV3): "
_RS185 = S["RiderSafety"]
_RU185 = S["RiderSafetyUpdate"]
assert "tripShare" not in _RS185["properties"] and "tripShare" not in _RU185["properties"], "tripShare exists before v0.18.185"
_RS185["properties"]["tripShare"] = b(_V185 + "Dela resestatus 'Resedelning' (default false).")
_RS185["properties"]["tripShareAuto"] = b(_V185 + "Dela resestatus 'Dela varje resa automatiskt' (default false).")
_RS185["required"] = ["pinAlways", "tripShare", "tripShareAuto"]
_RS185["description"] = _RS185["description"] + " " + _V185 + _ST3["preferences"]
_RU185["properties"]["tripShare"] = b(_V185 + "turn Resedelning on or off.")
_RU185["properties"]["tripShareAuto"] = b(_V185 + "turn 'Dela varje resa automatiskt' on or off.")
_RU185.pop("required", None)
_RU185["minProperties"] = 1
_RU185["description"] = _RU185["description"] + " " + _V185 + _ST3["preferences"]
_EC185 = S["EmergencyContact"]["properties"]["shareTrips"]
_EC185["description"] = _EC185["description"] + " " + _V185 + _ST3["addContact"]
_op185 = PATHS["/rider/emergency-contacts"]["put"]
_op185["description"] = (_op185.get("description", "") + " " + _V185 + _ST3["addContact"]).strip()
