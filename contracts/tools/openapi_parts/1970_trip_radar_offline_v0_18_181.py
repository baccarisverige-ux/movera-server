# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.181 (job 0.18.177, owner 2026-11-28 "Hold
# radar again"): the trip radar hold OFF also schedules offline after the trip, hold ON / Undo cancels it
# (contract.json#nextTripsSwitch.tripRadarHold). Text only: the 200 Driver already carries nextTripsOff and offlineAfterTrip.
_TRH = C["nextTripsSwitch"]["tripRadarHold"]
_V177 = "v0.18.181 (contract.json#nextTripsSwitch.tripRadarHold, reverses the 2026-11-11 behaviour): "
_OP177 = PATHS["/driver/next-trips"]["post"]
_OP177["description"] += " " + _V177 + " ".join(_TRH[k] for k in ("off", "on", "answer"))
assert "offlineAfterTrip" in S["Driver"]["properties"], "Driver.offlineAfterTrip exists (v0.18.37)"
S["Driver"]["properties"]["offlineAfterTrip"]["description"] = S["Driver"]["properties"]["offlineAfterTrip"].get("description", "") + " " + _V177 + "also set by POST /driver/next-trips on=false on a trip; cleared by on=true or by POST /driver/availability online (Ångra), which on a trip also clears nextTripsOff."
S["NextTripsRequest"]["properties"]["on"]["description"] += " " + _V177 + "on a trip false also schedules offline after the trip; true also cancels it."
