# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.277: a booked card ride to pay in the
# car until 2 hours before pickup (contract.json#cardPayments.bookedToPayInCar) and a new wallet sheet for a dearer booked
# ride (cardPayments.bookedDearerWallet). Only added.
_CP277 = C["cardPayments"]
_BP277, _BW277 = _CP277["bookedToPayInCar"], _CP277["bookedDearerWallet"]
_V277 = "v0.18.277 (contract.json#cardPayments.bookedToPayInCar): "
_W277 = "v0.18.277 (contract.json#cardPayments.bookedDearerWallet): "
assert "payInCarUntil" not in S["TripProjection"]["properties"]
S["TripProjection"]["properties"]["payInCarUntil"] = s(_V277 + _BP277["field"], format="date-time")
_PM277 = _W277 + "the one-time pm_ of a new Apple Pay / Google Pay sheet, for a dearer change of a ride booked for later. " + _BW277["withSheet"]
for _n in ("RescheduleCommand", "RaisePriceCommand"):
    assert "paymentMethodId" not in S[_n]["properties"], _n
    S[_n]["properties"]["paymentMethodId"] = {"allOf": [ref("Id")], "description": _PM277}
_UP277 = S["UpdateTripRequest"]["properties"]["paymentMethodId"]
_UP277["description"] = _UP277["description"] + " With routeQuoteId: " + _PM277
_PT277 = PATHS["/trips/{tripId}"]["patch"]
_PT277["description"] = _PT277["description"] + " " + _V277 + _BP277["rule"] + " " + _BP277["answers"]
_PT277["responses"]["409"]["description"] = _PT277["responses"]["409"].get("description", "") + " " + _V277 + "also conflict, reason rider_debt_above_max (paymentMethod cash)."
for _p in ("/trips/{tripId}/reschedule", "/trips/{tripId}/raise-price"):
    _o277 = PATHS[_p]["post"]
    _o277["description"] = _o277.get("description", "") + " " + _W277 + _BW277["withoutSheet"]
