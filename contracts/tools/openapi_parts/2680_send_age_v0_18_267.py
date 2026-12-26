# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.267 (the boss's location decision,
# 2026-12-24 11:42 UTC): GeoFix.ageAtSendMs, the position's age at sending by the phone's running clock (contract.json#sendAge).
_SA = C["sendAge"]
_V267 = "v0.18.267 (contract.json#sendAge): "
assert "ageAtSendMs" not in S["GeoFix"]["properties"]
S["GeoFix"]["properties"]["ageAtSendMs"] = i(_V267 + _SA["field"] + " " + _SA["server"] + " " + _SA["notOut"], minimum=0, examples=[1800])
S["GeoFix"]["properties"]["accuracy"]["description"] = (S["GeoFix"]["properties"]["accuracy"].get("description", "") + " " + _V267 + _SA["width"]).strip()
_PL = PATHS["/driver/location"]["post"]
_PL["description"] = _PL["description"] + " " + _V267 + _SA["where"] + " " + _SA["appHoldsNothingBack"] + " " + _SA["oldApps"] + " " + _SA["backwardCompatible"]
