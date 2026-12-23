# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.252 (JOBS-2026-12-23, session D):
# additive, optional. TripProjection.callsOn (contract.json#inAppCalls.callsOn).
assert "callsOn" not in S["TripProjection"]["properties"], "TripProjection.callsOn exists before v0.18.252"
S["TripProjection"]["properties"]["callsOn"] = b(C["inAppCalls"]["callsOn"])
# DriverReminder.documentTypes on a vehicle_photos_needed line (contract.json#driverOnboarding.reminders.photosList).
assert "documentTypes" not in S["DriverReminder"]["properties"], "DriverReminder.documentTypes exists before v0.18.252"
S["DriverReminder"]["properties"]["documentTypes"] = {"type": "array", "items": ref("DocumentType"), "description": C["driverOnboarding"]["reminders"]["photosList"]}
# A booked card ride changed to a dearer ride: 402 as a booking (contract.json#bookLater.rider.changeCardHold).
_RS252 = PATHS["/trips/{tripId}/reschedule"]["post"]
assert "402" not in _RS252["responses"], "reschedule 402 exists before v0.18.252"
_RS252["description"] = (_RS252.get("description", "") + " " + C["bookLater"]["rider"]["changeCardHold"]).strip()
_RS252["responses"]["402"] = {"description": "v0.18.252: a change to a dearer ride on a card ride: payment_declined | payment_action_required | wallet_no_higher_price (code conflict; decide by reason); nothing changes.",
                              "headers": HDR_REQ, "content": {"application/json": {"schema": ref("Error")}}}
_RS252["responses"] = dict(sorted(_RS252["responses"].items()))
# Owner decision 122: TripProjection.cardRenewal (contract.json#cardPayments.renewalRefused).
_RR = C["cardPayments"]["renewalRefused"]
assert "cardRenewal" not in S["TripProjection"]["properties"], "TripProjection.cardRenewal exists before v0.18.252"
S["TripProjection"]["properties"]["cardRenewal"] = obj(
    OrderedDict([("state", s(_RR["state"], enum=["refused", "confirm_needed", "moved_to_pay_in_car"])),
                 ("payInCarAt", s("The pickup time less 2 hours: without a hold by then the ride becomes pay in the car.", format="date-time"))]),
    ["state", "payInCarAt"], _RR["rule"] + " " + _RR["payInCar"])
