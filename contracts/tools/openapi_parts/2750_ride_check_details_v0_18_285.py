# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.285 (job W1-1): what the person
# answered on the ride check card (contract.json#safety.rideCheck.details, silentCaseReasons, incidentAnswers reported).
_RD = C["safety"]["rideCheck"]["details"]
_RL = _RD["limits"]
_V285 = "v0.18.285 (contract.json#safety.rideCheck.details): "
S["RideCheckAnswer"] = obj(OrderedDict([
    ("questionId", s("The app's own id of the follow-up question.", minLength=1, maxLength=_RL["id"], pattern="^[a-z0-9_]+$")),
    ("optionId", s("The app's own id of the option the person chose.", minLength=1, maxLength=_RL["id"], pattern="^[a-z0-9_]+$")),
]), ["questionId", "optionId"], _V285 + _RD["answers"])


def _rd_fields():
    return OrderedDict([
        ("reasonCode", s(_V285 + "the row the person tapped. Rider: " + ", ".join(_RD["reasonCodes"]["rider"]) + ". Driver: " + ", ".join(_RD["reasonCodes"]["driver"]) + ". " + _RD["unknownReason"], minLength=1, maxLength=_RL["reasonCode"], pattern="^[a-z0-9_]+$")),
        ("answers", {"type": "array", "maxItems": _RL["answers"], "items": ref("RideCheckAnswer"), "description": _V285 + "the follow-up answers."}),
        ("note", s(_V285 + "the person's own words. " + _RD["privacy"], maxLength=_RL["note"])),
    ])


S["RideCheckDetails"] = obj(_rd_fields(), ["reasonCode"], _RD["note"] + " " + _RD["neverRefused"] + " " + _RD["stored"])
S["RideCheckReport"]["properties"]["details"] = {"allOf": [ref("RideCheckDetails")], "description": _V285 + "optional; absent = nothing more was answered."}
for _n in ("IncidentRideCheck", "RideCheckRow"):
    for _k, _f in _rd_fields().items():
        assert _k not in S[_n]["properties"], (_n, _k)
        S[_n]["properties"][_k] = _f
S["RideCheckReceipt"]["properties"]["detailsStored"] = {"type": "boolean", "description": _V285 + _RD["receipt"]}
_IA = S["IncidentRideCheck"]["properties"]["answer"]
_IA["description"] = _IA["description"] + " v0.18.285: reported = a silent case for a reason in contract.json#safety.rideCheck.silentCaseReasons."
for _p in ("/rider/trips/{tripId}/ride-check", "/driver/trips/{tripId}/ride-check"):
    _o = PATHS[_p]["post"]
    _o["description"] = _o["description"] + " " + _V285 + "the body can carry details. " + C["safety"]["rideCheck"]["silentCase"]
_AL = PATHS["/admin/ride-checks"]["get"]
_AL["description"] = _AL["description"] + " " + C["onTrip"]["rideCheck"]["adminList"]["details"]
