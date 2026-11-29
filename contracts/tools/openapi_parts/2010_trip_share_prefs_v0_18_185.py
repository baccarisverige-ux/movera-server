# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.185 (owner 2026-11-29 "Dela
# resestatus switches cannot stay on", "Only fix the bug now"): Rider.safety / RiderProfileUpdate.safety gain tripShare
# and tripShareAuto; the update takes any of the three fields (contract.json#tripSharePrefs). No new route.
_TP185 = C["tripSharePrefs"]
_V185 = "v0.18.185 (contract.json#tripSharePrefs): "
_RS185 = S["RiderSafety"]
_RU185 = S["RiderSafetyUpdate"]
assert "tripShare" not in _RS185["properties"] and "tripShare" not in _RU185["properties"], "tripShare exists before v0.18.185"
_RS185["properties"]["tripShare"] = b(_V185 + "Dela resestatus 'Resedelning' (default false).")
_RS185["properties"]["tripShareAuto"] = b(_V185 + "Dela resestatus 'Dela varje resa automatiskt' (default false).")
_RS185["required"] = ["pinAlways", "tripShare", "tripShareAuto"]
_RS185["description"] = _RS185["description"] + " " + _V185 + _TP185["fields"]
_RU185["properties"]["tripShare"] = b(_V185 + "turn Resedelning on or off.")
_RU185["properties"]["tripShareAuto"] = b(_V185 + "turn 'Dela varje resa automatiskt' on or off.")
_RU185.pop("required", None)
_RU185["minProperties"] = 1
_RU185["description"] = _RU185["description"] + " " + _V185 + _TP185["update"]
_EC185 = S["EmergencyContact"]["properties"]["shareTrips"]
_EC185["description"] = _EC185["description"] + " " + _V185 + _TP185["contacts"]
