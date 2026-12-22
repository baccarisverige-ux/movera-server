# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.247: optional fields, two admin calls, a 200 answer.
_CP247 = C["cardPayments"]
# The promotion discount with every payment method (contract.json#promotions.everyMethod).
PATHS["/quotes"]["post"]["description"] = (PATHS["/quotes"]["post"].get("description", "") + " v0.18.247: " + C["promotions"]["everyMethod"]["versionGate"]).strip()
# What the card paid (contract.json#finish.receipt.fields247).
_RF247 = C["finish"]["receipt"]["fields247"]
for _f247, _d247 in (("cardPart", "What the card has to pay of the price."), ("cardPaid", "What was really taken from the card for this ride's price until now."), ("cardOpen", "The ride's open card debt; absent while the card is only being charged.")):
    assert _f247 not in S["Receipt"]["properties"]
    S["Receipt"]["properties"][_f247] = {"allOf": [ref("Money")], "description": "v0.18.247: " + _d247 + " Rider and admin copy only. " + _RF247}
# The invoice's payment block (contract.json#sellerDetails.invoice.pdf.payment247).
_pay247 = S["RideInvoice"]["properties"]["payment"]
_pay247["description"] += " " + C["sellerDetails"]["invoice"]["pdf"]["payment247"]
_pay247["properties"]["asOf"] = s("v0.18.247: when the payment lines were written (the invoice's making); absent = an invoice made before.", format="date-time")
for _f247, _d247 in (("balanceMinor", "paid with Movera credit"), ("inCarMinor", "paid in the car"), ("cardPaidMinor", "paid by the card (card, apple_pay, google_pay only)"), ("cardOpenMinor", "not paid yet by the card (card, apple_pay, google_pay only)")):
    _pay247["properties"][_f247] = i("v0.18.247: " + _d247 + ", at asOf.", minimum=0)
# The hold of a change of method (contract.json#cardPayments.switchCardHold, switchCardHoldShown).
assert "switchCardHold" not in S["TripProjection"]["properties"]
S["TripProjection"]["properties"]["switchCardHold"] = {"allOf": [ref("CardHold")], "description": "v0.18.247: " + _CP247["switchCardHold"]}
assert "cardHoldShown" not in S["UpdateTripRequest"]["properties"]
S["UpdateTripRequest"]["properties"]["cardHoldShown"] = {"allOf": [ref("Money")], "description": "v0.18.247: " + _CP247["switchCardHoldShown"]}
# A later ride already booked (contract.json#bookLater.sameBooked).
_post247 = PATHS["/trips"]["post"]
assert "anotherCar" not in S["CreateTripRequest"]["properties"]
S["CreateTripRequest"]["properties"]["anotherCar"] = {"type": "boolean", "description": "v0.18.247: true = one more car is really wanted for the same later ride. " + C["bookLater"]["sameBooked"]["rule"]}
_post247["description"] += " " + C["bookLater"]["sameBooked"]["rule"]
_r247 = OrderedDict([("200", {**_post247["responses"]["201"], "description": "v0.18.247: the same later ride booked in the last 2 minutes (contract.json#bookLater.sameBooked); nothing new is booked."})])
_r247.update(_post247["responses"])
_post247["responses"] = _r247
# Failed card refunds, the admin's list and its button (contract.json#cardPayments.cardRefundFailedAdmin).
_cf247 = _CP247["cardRefundFailedAdmin"]
S["CardRefundFailure"] = obj(OrderedDict([("failureId", s()), ("tripId", ref("Id")), ("riderId", ref("Id")), ("riderName", s("First name, when known.")), ("amount", ref("Money")), ("createdAt", s(format="date-time")), ("canLetChoose", {"type": "boolean"})]),
                             ["failureId", "tripId", "riderId", "amount", "createdAt", "canLetChoose"], "v0.18.247: one failed card refund. " + _cf247["list"])
op("get", "/admin/refunds/card-failed", "adminCardRefundFailures", "Card refunds that failed", ["admin"], "Admin · Money",
   ok=(200, obj({"items": arr(ref("CardRefundFailure"))}, ["items"])), permission="finance.read", desc="v0.18.247: " + _cf247["list"])
S["LetRiderChooseRequest"] = obj({"reason": s(minLength=1, maxLength=1000)}, ["reason"], "v0.18.247: why the admin lets the rider choose.")
op("post", "/admin/refunds/card-failed/{failureId}/let-rider-choose", "adminCardRefundLetRiderChoose", "Let the rider choose where a failed card refund goes", ["admin"], "Admin · Money",
   params=[{"name": "failureId", "in": "path", "required": True, "schema": s(pattern=r"^[A-Za-z0-9_:-]{1,300}$")}], body="LetRiderChooseRequest", mutation=True, permission="payments.refund",
   ok=(200, obj(OrderedDict([("failureId", s()), ("tripId", ref("Id")), ("amount", ref("Money")), ("letChooseAt", s(format="date-time"))]), ["failureId", "tripId", "amount", "letChooseAt"])), desc="v0.18.247: " + _cf247["letRiderChoose"])
