# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.245 (Fable 1): texts, one new
# reason value on two existing 409 answers and one optional field (contract.json#textsBefore0_18_245 keeps every old text).
_V245 = "v0.18.245: "
# A raised offer on a card ride (contract.json#dispatch.raisePrice.note): the two 402 answers.
_rp245 = PATHS["/trips/{tripId}/raise-price"]["post"]
_rp245["description"] += " " + C["dispatch"]["raisePrice"]["note"].split("booked fare = Trip fare minus its rider_raise lines). The same in SE and FR. ")[1]
_rp245["responses"]["402"] = {"description": _V245 + "a raised offer on a card ride: payment_declined | payment_action_required (code conflict; decide by reason); there is no raise.",
                              **{k: v for k, v in PATHS["/trips/{tripId}"]["patch"]["responses"]["402"].items() if k != "description"}}
# The app proof (contract.json#driverOnboarding.identityCheck.attestation).
_AT245 = C["driverOnboarding"]["identityCheck"]["attestation"]
S["IdentityFinishUpload"]["properties"]["attestation"]["description"] += " " + _V245 + " ".join(list(_AT245["shapes"].values()) + [_AT245["signed"], _AT245["sessionId"]] + _AT245["appRules"] + [_AT245["server"]])
# A company's money (contract.json#cardPayments.errors.payout_goes_to_company): one new reason on two existing 409 answers.
for _p245 in ("/admin/payouts/{payoutId}/paid", "/driver/payout-account/onboarding-link"):
    PATHS[_p245]["post"]["description"] += " " + _V245 + "reason payout_goes_to_company = " + _CP["errors"]["payout_goes_to_company"] + "."
# What happened to a card refund at Stripe (contract.json#cardPayments.refundDestinationCardRow.cardRefund).
S["RiderCardRefund"] = {"type": "object", "description": _CP["refundDestinationCardRow"]["cardRefund"], "required": ["state"],
                        "properties": {"state": {"type": "string", "enum": ["on_its_way", "sent", "failed", "not_charged"]},
                                       "sentAt": {"allOf": [{"$ref": "#/components/schemas/Timestamp"}], "description": "When Stripe confirmed the refund."}}}
S["RiderRefund"]["properties"]["cardRefund"] = {"allOf": [{"$ref": "#/components/schemas/RiderCardRefund"}], "description": _V245 + "only on a row with destination card; no field = not known: the app does not say 'refunded'."}
S["RideInvoice"]["properties"]["refundedBeforeMinor"]["description"] += " " + _V245 + "not sent = unknown, never 0."
# The highest cleaning fee (contract.json#pricing.cleaningFeeMax).
S["PricingFees"]["properties"]["cleaningFee"]["description"] += " " + C["pricing"]["cleaningFeeMax"]["note"]
S["CardDebt"]["properties"]["nextRetryAt"]["description"] += " " + _V245 + "null today; filled from a later server version. Which text a debt shows: contract.json#debtWallet.stateTexts."
# A card refund (contract.json#cardPayments.refundDestinationCardRow.cardRefund, cardRefundFailed): its real amount, on the admin's Refund too, and a failed one.
S["RiderCardRefund"]["properties"]["amount"] = {"allOf": [{"$ref": "#/components/schemas/Money"}], "description": "What really goes back to the card; left out = the whole row. The other part lowered what was owed for this ride."}
S["RiderRefund"]["properties"]["cardRefund"]["description"] = _V245 + "only on a row that was sent to the card; a failed one waits for the rider's choice again. No field = not known: the app does not say 'refunded'."
S["RiderRefund"]["properties"]["destination"]["description"] += " " + _V245 + "also null while a failed card refund waits for the rider's choice."
S["Refund"]["properties"]["cardRefund"] = {"allOf": [{"$ref": "#/components/schemas/RiderCardRefund"}], "description": _V245 + "as on RiderRefund; no field = not known."}
PATHS["/rider/refunds/{refundId}/destination"]["post"]["description"] += " " + _CP["cardRefundFailed"]
# Why a driver's payouts are paused (contract.json#cardPayments.payoutPause).
S["DriverPayoutPause"] = {"type": "object", "description": _CP["payoutPause"], "required": ["reason"],
                          "properties": {"reason": {"type": "string", "enum": ["left_company", "admin"], "description": "Read an unknown reason as paused."}}}
S["DriverPayoutAccount"]["properties"]["payoutPause"] = {"allOf": [{"$ref": "#/components/schemas/DriverPayoutPause"}], "description": _V245 + "only while the payouts are paused; an older app ignores it."}
S["DriverPayoutAccount"]["properties"]["nextPayoutAt"]["description"] += " " + _V245 + "null while payouts are paused, and for a company's driver who is not its owner; never a made-up date."
S["DriverPayoutAccount"]["properties"]["heldBalance"]["description"] += " " + _V245 + "also the waiting sum while payouts are paused with an active account (0 before)."
# The categories a longer ride never asks (contract.json#longRide.settings.neverCategories).
S["LongRideSettings"]["properties"]["neverCategories"] = {"type": "array", "uniqueItems": True, "items": {"type": "string"}, "description": C["longRide"]["settings"]["neverCategories"]}
S["LongRideSettings"]["description"] += " " + C["longRide"]["settings"]["save"][C["longRide"]["settings"]["save"].index("v0.18.245: "):]
# More calls of a going ride stay open for a blocked rider (contract.json#riderModeration.limitedSession.runningRide.openSince0_18_245).
for _r245 in C["riderModeration"]["limitedSession"]["runningRide"]["open"][13:]:
    _m245, _u245 = _r245.split(" ")
    PATHS[_u245][_m245.lower()]["x-limited-session"] = "running-ride"
    PATHS[_u245][_m245.lower()]["description"] = (PATHS[_u245][_m245.lower()].get("description", "") + " " + _V245 + "stays open for a blocked rider's own going ride (contract.json#riderModeration.limitedSession.runningRide).").strip()
# An Apple Pay or Google Pay ride that cannot take a higher price (contract.json#cardPayments.errors.wallet_no_higher_price).
for _o245 in (_rp245, PATHS["/trips/{tripId}"]["patch"]):
    _o245["description"] += " " + _CP["errors"]["wallet_no_higher_price"]
    _o245["responses"]["402"]["description"] += " " + _V245 + "also reason wallet_no_higher_price."
# A terminal on a route change (contract.json#airportPickup.validation).
PATHS["/trips/{tripId}/route-quote"]["post"]["description"] += " " + C["airportPickup"]["validation"][C["airportPickup"]["validation"].index("v0.18.245: "):] + " Not a real point: 400 invalid_request reason airport_point_invalid."
# A company paid outside (contract.json#cardPayments.companyPaidByHand).
PATHS["/admin/payouts/{payoutId}/paid"]["post"]["description"] += " " + _CP["companyPaidByHand"]
# What a failed card refund looks like (contract.json#cardPayments.cardRefundFailed); written again whole, the text grew.
_d245 = PATHS["/rider/refunds/{refundId}/destination"]["post"]
_d245["description"] = _d245["description"].split("v0.18.245 (job 13, Fable 1): a card refund that Stripe")[0] + _CP["cardRefundFailed"]
S["RiderCardRefund"]["properties"]["amount"]["description"] += " Never on a failed row."
# Create payout for a driver who left a company (contract.json#cardPayments.companyPaidByHand).
PATHS["/admin/payouts"]["post"]["description"] += " " + _V245 + "for a driver paused for left_company the payout ends at the moment the driver left and starts no earlier than the moment the driver joined that company (when that time is known): 409 " + _CP["errors"]["nothing_for_company"].split("409 ", 1)[1]
