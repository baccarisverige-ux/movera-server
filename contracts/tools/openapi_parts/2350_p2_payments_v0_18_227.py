# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.227 (P2 payment builder, owner
# 2026-12-15/16, amended step by step). Step A BUSINESS-ALL-METHODS: the Business profile pays with every zone method except
# Klarna, pay in car and the wallet included (contract.json#cardPayments.businessProfile; the v0.18.223 rule is kept as
# businessProfileBefore). rideProfile and its description come from part 2310 (it reads cardPayments.businessProfile).
# Additive, text only; 2330 is v0.18.225 (2340 is left for v0.18.226).
_CP227 = C["cardPayments"]
_V227 = "v0.18.227 (contract.json#cardPayments.businessProfile): "
assert "businessProfileBefore" in _CP227 and "rideProfile" in S["CreateTripRequest"]["properties"]
_TP227 = PATHS["/trips"]["post"]["responses"]["400"]
_TP227["description"] = _TP227["description"] + " " + _V227 + "business_profile_card_only is not sent from v0.18.227 (a business ride may be paid with every zone method except Klarna); kept for older servers and apps."
# Step B BOOK-MAX-6-DAYS (owner 2026-12-15/16): the default comes from configDefaults.reservations.maxAheadDays (6, via
# part 0600); the range 1-365 stays. The description says why 6 and what happens to stored values and older bookings.
_BL227 = C["bookLater"]
for _schema227 in (S["DriverReservations"]["properties"]["maxAheadDays"], S["RiderAppConfig"]["properties"]["booking"]["properties"]["maxAheadDays"]):
    _schema227["description"] = _schema227.get("description", "") + " v0.18.227 (contract.json#bookLater.maxAheadSix): default 6 (the card hold lasts to pickup); " + _BL227["maxAheadSix"] + " Admin warning above " + str(_BL227["maxAheadWarning"]["above"]) + ": '" + _BL227["maxAheadWarning"]["text"] + "'"
