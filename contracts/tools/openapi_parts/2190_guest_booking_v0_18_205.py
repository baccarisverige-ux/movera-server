# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.205 (guest booking): guestName on
# CreateTripRequest, TripProjection, DriverReservation and Receipt; DispatchDocument.guestBooking and
# RiderAppConfig.features.guestBooking (contract.json#guestBooking).
_GB = C["guestBooking"]
_GR = _GB["nameRules"]
_V205 = "v0.18.205 (contract.json#guestBooking): "
for _n in ("CreateTripRequest", "TripProjection", "DriverReservation", "Receipt"):
    assert "guestName" not in S[_n]["properties"], _n
assert "guestBooking" not in S["DispatchDocument"]["properties"]
def _gname(desc):
    return s(_V205 + desc + " " + _GR["rule"], minLength=_GR["minLength"], maxLength=_GR["maxLength"])
S["CreateTripRequest"]["properties"]["guestName"] = {
    "description": _V205 + _GB["requests"] + " " + _GR["rule"] + " " + _GB["stored"] + " " + _GB["price"] + " " + _GB["idempotency"] + " " + _GB["flag"],
    "oneOf": [s(minLength=_GR["minLength"], maxLength=_GR["maxLength"]), {"type": "null"}]}
S["TripProjection"]["properties"]["guestName"] = _gname("the guest the account holder booked for; absent = a ride for the account holder. Rider, driver (from accept) and admin views. " + _GB["immutable"] + " " + _GB["driver"])
S["DriverReservation"]["properties"]["guestName"] = _gname("scope accepted only, beside riderFirstName. " + _GB["offer"] + " " + _GB["reservationGate"])
S["Receipt"]["properties"]["guestName"] = _gname(_GB["receipt"])
_RS = S["RiderSummary"]["properties"]["firstName"]
_RS["description"] = (_RS.get("description", "") + " " + _V205 + "always the account holder: the person calls and chat reach, also on a guest trip.").strip()
_RFN = S["DriverReservation"]["properties"]["riderFirstName"]
_RFN["description"] += " " + _V205 + "always the account holder: the person calls and chat reach, also on a guest trip."
S["DispatchDocument"]["properties"]["guestBooking"] = obj(OrderedDict([
    ("on", {**b(_V205 + "true: the rider app shows the Guest pill on Plan your ride."), "default": C["configDefaults"]["guestBooking"]["on"]}),
]), ["on"], _V205 + _GB["admin"] + " " + _GB["flag"], addl=False)
_RF = S["RiderAppConfig"]["properties"]["features"]["properties"]
assert "guestBooking" not in _RF
_RF["guestBooking"] = b(_V205 + _GB["flag"] + " " + _GB["privacy"])
# Fable review of #373: admin ride search by name, and which part matched.
assert "searchMatch" not in S["TripProjection"]["properties"]
S["TripProjection"]["properties"]["searchMatch"] = s(_V205 + "admin GET /admin/trips with q only. " + _GB["search"], enum=["trip_id", "phone", "holder_name", "guest_name"])
# Fable admin step: the chat list marks a guest ride; a rating shows the guest beside the holder.
assert "guestRide" not in S["AdminChatRow"]["properties"] and "guestName" not in S["AdminRating"]["properties"]
S["AdminChatRow"]["properties"]["guestRide"] = b(_V205 + _GB["adminChatsRatings"])
S["AdminRating"]["properties"]["guestName"] = _gname(_GB["adminChatsRatings"])
