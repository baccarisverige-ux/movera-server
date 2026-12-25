# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.269 (L's two points on 0.18.267):
# the running clock keeps counting in sleep; accuracy 0 = unknown (contract.json#sendAge.clockInSleep / noWidth).
_SA9 = C["sendAge"]
_V269 = "v0.18.269 (contract.json#sendAge): "
_ag = S["GeoFix"]["properties"]["ageAtSendMs"]
_ag["description"] = _ag["description"] + " " + _V269 + _SA9["clockInSleep"]
_ac = S["GeoFix"]["properties"]["accuracy"]
_ac["description"] = _ac["description"] + " " + _V269 + _SA9["noWidth"]
