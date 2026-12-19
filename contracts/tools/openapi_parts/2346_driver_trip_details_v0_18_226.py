# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.226 P1c (DRIVER-TRIP-DETAILS,
# owner 2026-12-16, mockups Rules mockups/receipts-2026-12-16/driver-trip-details-sv-v5-*): GET /driver/trips/{tripId}/details,
# the driver app's Trip details page and the waybill of that one past trip (contract.json#driverTripDetails). Additive.
_DTD = C["driverTripDetails"]
_V226D = "v0.18.226 (contract.json#driverTripDetails): "
assert "/driver/trips/{tripId}/details" not in PATHS, "/driver/trips/{tripId}/details exists before v0.18.226"
assert "DriverTripDetails" not in S, "DriverTripDetails exists before v0.18.226"
_GROUPS = [g for g in _DTD["lineGroups"] if g != "unknown"]
S["DriverTripDetailsLine"] = obj(OrderedDict([
    ("code", ref("FareLineCode")),
    ("group", s("lineGroups; a code this list does not name is extras.", enum=_GROUPS)),
    ("amount", ref("Money")),
]), ["code", "group", "amount"], _V226D + "One fare line of the driver view with its page group.", addl=False)
S["DriverTripDetailsSummary"] = obj(OrderedDict([
    ("currency", s(pattern="^[A-Z]{3}$")),
    ("earnings", money("Owner Q6: your earnings, the tip excluded (earned - tip).")),
    ("earned", money("His earnings entries of the trip, tip included (GET /driver/trips earned).")),
    ("driverTotal", money("TripProjection.driverTotal.")),
    ("lines", arr(ref("DriverTripDetailsLine"))),
    ("fare", money("TripProjection.fare.")),
    ("base", money("Sum of the base group.")),
    ("extras", money("Sum of the extras group.")),
    ("discount", money("Sum of the discount group (negative).")),
    ("passengerPaid", money("Paid ends only: " + _DTD["passengerPaid"])),
    ("moveraCommission", {"allOf": [ref("Money")], "description": "Owner 2026-12-16: Movera's real commission, always >= 0 (the app prints the minus). " + _DTD["moveraCommission"]}),
    ("cancelFee", money("A cancel / no-show fee charged to the rider (not a paid ride).")),
    ("moveraKeepsNow", money("Paid ends only: TripProjection.moveraKeepsNow of the driver view.")),
    ("moveraCredit", money("Movera's credit paid on a pay-in-car trip.")),
    ("refunded", money("Refunded to the rider.")),
    ("tip", money("His tip entries (its own row, counted once).")),
    ("pickupPay", money("Inside earnings (data only).")),
    ("driverBonus", money("Inside earnings (data only).")),
    ("waiting", money("waiting + stop_waiting lines, inside extras.")),
    ("debtCollected", money("The rider's earlier fee collected on this trip (to Movera).")),
    ("driverAdjustments", obj(OrderedDict([("amount", ref("Money")), ("reasons", arr(s(maxLength=1000)))]), ["amount", "reasons"], "TripProjection.driverAdjustments and the reasons of the refunds taken from him.", addl=False)),
    ("cashCollected", money("Cash of his trip and tip entries.")),
    ("owedToMovera", money("TripProjection.finish.owedToMovera (above 0 he owes Movera).")),
]), ["currency", "earnings", "earned", "lines"], _V226D + _DTD["summary"] + " " + _DTD["addsUp"], addl=False)
S["DriverTripWaybillPlace"] = obj({"address": s(maxLength=512)}, (), _V226D + "The full address text only (owner Q1); the waybill sheet draws no map, so no point.", addl=False)
S["DriverTripWaybill"] = obj(OrderedDict([
    ("issuedAt", ref("Timestamp")),
    ("pickup", ref("DriverTripWaybillPlace")),
    ("dropoff", ref("DriverTripWaybillPlace")),
    ("stops", arr(ref("DriverTripWaybillPlace"))),
    ("driverFirstName", s(maxLength=100)),
    ("vehicle", obj(OrderedDict([("make", s()), ("model", s()), ("color", s()), ("plate", s())]), (), "As set at accept.")),
    ("seats", i(minimum=1)),
    ("matchedVia", s(enum=["radar", "exclusive", "assigned", "reservation", "next_trip"])),
    ("receiptNumber", s()),
]), ["pickup", "dropoff", "stops"], _V226D + _DTD["waybill"], addl=False)
S["DriverTripDetails"] = obj(OrderedDict([
    ("tripId", ref("Id")),
    ("status", ref("TripStatus")),
    ("kind", ref("TripKind")),
    ("booked", b("kind scheduled.")),
    ("categoryId", ref("CategoryId")),
    ("createdAt", ref("Timestamp")),
    ("acceptedAt", ref("Timestamp")),
    ("pickedUp", b("The pickup happened (boarded, else started): a ride; false = the cancelled layout, no waybill.")),
    ("pickedUpAt", {"allOf": [ref("Timestamp")], "description": "Boarded, else started."}),
    ("endedAt", ref("Timestamp")),
    ("durationSeconds", i("endedAt - pickedUpAt.", minimum=0)),
    ("distanceMeters", i(minimum=0)),
    ("end", obj(OrderedDict([("endedEarly", b()), ("endedBy", s(enum=["rider", "driver"])), ("reasonCode", s())]), ["endedEarly"], "TripProjection.finish (a trip ended with a fare).")),
    ("cancellation", ref("Cancellation")),
    ("callOpenUntil", {"allOf": [ref("Timestamp")], "description": "inAppCalls.callOpenUntil (completed trips, calls on)."}),
    ("rideCheck", {"allOf": [ref("TripRideCheck")], "description": "TripProjection.rideCheck; only when pickedUp."}),
    ("pickup", ref("Place")),
    ("dropoff", ref("Place")),
    ("stops", arr(ref("Place"))),
    ("riderFirstName", s(maxLength=100)),
    ("guestName", s(maxLength=100)),
    ("paymentMethod", s()),
    ("cardNoCollect", b("card, apple_pay or google_pay: nothing was to be collected in the car.")),
    ("summary", ref("DriverTripDetailsSummary")),
    ("waybill", ref("DriverTripWaybill")),
]), ["tripId", "status", "kind", "booked", "categoryId", "createdAt", "pickedUp", "pickup", "dropoff", "stops", "paymentMethod", "cardNoCollect", "summary"],
    _V226D + _DTD["fields"] + " " + _DTD["places"] + " " + _DTD["fleet"])
op("get", "/driver/trips/{tripId}/details", "driverTripDetails", "One past trip's details page and waybill", ["driver"], "Driver · Trip",
   params=TID, ok=(200, "DriverTripDetails"), read_only=True,
   desc=_V226D + " ".join(_DTD[k] for k in ("note", "endpoint", "compat")))

# Step 2c (owner 2026-12-16 "one Movera fee everywhere"): the same commission on the trip itself (driver and admin views).
assert "moveraCommission" not in S["TripProjection"]["properties"], "TripProjection.moveraCommission exists before v0.18.226"
S["TripProjection"]["properties"]["moveraCommission"] = {"allOf": [ref("Money")], "description": _V226D + "Driver and admin views, paid ends only: Movera's real commission, >= 0. " + _DTD["moveraCommission"]}
