# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.233 (job 32, owner 2026-12-22): ride
# check numbers, the five row switches and the new rules (contract.json#onTrip.rideCheck). Additive: optional fields only.
_RC233 = C["onTrip"]["rideCheck"]
_RS233, _RD233 = _RC233["settings"], C["configDefaults"]["rideCheck"]
_V233 = "v0.18.233: "
_RP233 = S["RideCheck"]["properties"]
for _k in ("farCheckOn", "stopCheckOn", "routeCheckOn", "longerCheckOn", "crashCheckOn"):
    assert _k not in _RP233, _k + " exists before v0.18.233"
    _RP233[_k] = {**b(_V233 + _RS233["fields"][_k]), "default": _RD233[_k]}
S["RideCheck"]["description"] += " " + _RS233["switches"] + " " + _RS233["save"] + " " + _RS233["savedZones"]
S["RideCheckTrigger"]["description"] += " " + _V233 + "when the server asks: contract.json#onTrip.rideCheck.detection. " + _RC233["textsRule"]
S["TripRideCheck"]["description"] += " " + _RC233["detection"]["once"]
