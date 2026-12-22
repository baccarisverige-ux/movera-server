# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.223 (CARD-APPLEPAY, owner
# 2026-12-14): per-zone card + Apple Pay switch with the hold extra % (contract.json#cardPayments), the driver's payout
# account (Stripe Connect Express) and the hold / capture / debt rules on Trip. Additive; 2300 is v0.18.222 (PICKUP-CIRCLE-300).
_CP = C["cardPayments"]
_V223 = "v0.18.223 (contract.json#cardPayments): "
for _n in ("RiderAppConfig", "DriverAppConfig"):
    assert "cardPayments" not in S[_n]["properties"], _n + ".cardPayments exists before v0.18.223"
S["CardPaymentsSettings"] = obj(OrderedDict([
    ("on", {**b("Card + Apple Pay offered in this zone. Default OFF."), "default": _CP["defaults"]["on"]}),
    ("holdPercent", i("Extra % held on the card at booking above the price (hold = ceil(price x (100 + holdPercent) / 100)).",
                      minimum=_CP["defaults"]["holdPercentMin"], maximum=_CP["defaults"]["holdPercentMax"], default=_CP["defaults"]["holdPercent"])),
]), (), _V223 + _CP["zoneSwitch"] + " " + _CP["served"], addl=False)
S["RiderAppConfig"]["properties"]["cardPayments"] = {"allOf": [ref("CardPaymentsSettings")], "description": _V223 + _CP["riderApp"]}
S["DriverAppConfig"]["properties"]["cardPayments"] = {"allOf": [ref("CardPaymentsSettings")], "description": _V223 + _CP["driverApp"]}
S["DriverPayoutAccount"] = obj(OrderedDict([
    ("status", s("none = no bank added; pending = Stripe onboarding not finished; active = payouts are sent.", enum=["none", "pending", "active"])),
    ("heldBalance", money("Card-ride money kept for the driver until his account is active (paid in full in the first weekly payout after).")),
    ("nextPayoutAt", {"oneOf": [ref("Timestamp"), {"type": "null"}], "description": "Next weekly payout; null while status is not active."}),
]), ["status", "heldBalance", "nextPayoutAt"], _V223 + _CP["payout"], addl=False)
S["DriverPayoutOnboardingLink"] = obj(OrderedDict([
    ("url", s("Stripe Connect Express onboarding link; open in the browser. Short-lived, ask again when expired.", format="uri")),
    ("expiresAt", ref("Timestamp")),
]), ["url", "expiresAt"], _V223 + "the driver adds his bank on Stripe's own pages.", addl=False)
op("get", "/driver/payout-account", "getDriverPayoutAccount", "The driver's bank for card rides (Stripe Connect Express) and the money kept for him", ["driver"], "Driver · Money",
   ok=(200, "DriverPayoutAccount"), desc=_V223 + _CP["driverApp"], read_only=True)
op("post", "/driver/payout-account/onboarding-link", "createDriverPayoutOnboardingLink", "Start or continue adding the bank (Stripe Connect Express onboarding link)", ["driver"], "Driver · Money",
   ok=(200, "DriverPayoutOnboardingLink"), mutation=True, desc=_V223 + "503 payout_onboarding_unavailable when Stripe is not configured on this server.")
_TP = PATHS["/trips"]["post"]
_TP["description"] = (_TP.get("description", "") + " " + _V223 + _CP["hold"] + " " + _CP["replaces"] + " " + _CP["debtNoBlock"]).strip()
_PS = S["TripProjection"]["properties"]["paymentStatus"]
_PS["description"] = (_PS.get("description", "") + " " + _V223 + _CP["capture"] + " " + _CP["debt"]).strip()

# Fable review (rebased on v0.18.222): 3-D Secure, 402 reasons, status, saved cards, card debts.
_TP["description"] += " " + _V223 + _CP["errorsHttp"] + " " + _CP["status"] + " " + _CP["savedCards"]
_TP["responses"]["402"] = {"description": _V223 + "payment_declined | payment_action_required (code conflict; decide by reason). " + _CP["errorsHttp"],
                           "headers": HDR_REQ, "content": {"application/json": {"schema": ref("Error")}}}
S["PaymentStatus"]["description"] = (S["PaymentStatus"].get("description", "") + " " + _V223 + _CP["status"]).strip()
S["SavedCard"] = obj(OrderedDict([
    ("paymentMethodId", s("Stripe PaymentMethod id (pm_...).", minLength=1, maxLength=255)),
    ("brand", s("visa, mastercard, amex, ...")),
    ("last4", s(pattern="^[0-9]{4}$")),
    ("expMonth", i(minimum=1, maximum=12)), ("expYear", i(minimum=2000)),
    ("createdAt", ref("Timestamp")),
]), ["paymentMethodId", "brand", "last4", "expMonth", "expYear", "createdAt"], _V223 + _CP["savedCards"], addl=False)
S["SavedCardList"] = obj({"cards": arr(ref("SavedCard"))}, ["cards"], _V223 + "active cards only; a deleted card is kept on the server but not listed.", addl=False)
S["CardSetupIntent"] = obj(OrderedDict([
    ("setupIntentId", s(minLength=1)), ("clientSecret", s(minLength=1)), ("customerId", s(minLength=1)),
    ("customerSessionClientSecret", s(minLength=1)), ("publishableKey", s("pk_test_... (test mode).", minLength=1)),
    ("consentText", s("Shown above the save button: " + _CP["consentText"], minLength=1)),
]), ["setupIntentId", "clientSecret", "customerId", "customerSessionClientSecret", "publishableKey", "consentText"], _V223 + "for Stripe's PaymentSheet in setup mode (Link ON).", addl=False)
S["SaveCardRequest"] = obj(OrderedDict([
    ("paymentMethodId", s("The confirmed pm_ from the PaymentSheet.", minLength=1, maxLength=255)),
    ("consent", {"type": "boolean", "enum": [True], "description": "Must be true: the rider accepted consentText."}),
]), ["paymentMethodId", "consent"], _V223 + "save a confirmed card.", addl=False)
S["CardPaymentIntentSecret"] = obj(OrderedDict([
    ("paymentIntentId", s(minLength=1)), ("clientSecret", s(minLength=1)), ("status", s("Stripe PaymentIntent status, e.g. requires_action."))]),
    ["paymentIntentId", "clientSecret", "status"], _V223 + "3-D Secure: the rider's own ride hold only.", addl=False)
S["CardDebt"] = obj(OrderedDict([
    ("amount", money("What is owed (minor units, > 0).")),
    ("tripId", ref("Id")),
    ("status", s("open = automatic retries (1 h, 24 h, 72 h) running; next_payment = taken with the next card ride.", enum=["open", "next_payment"])),
    ("createdAt", ref("Timestamp")),
    ("nextRetryAt", {"oneOf": [ref("Timestamp"), {"type": "null"}], "description": "null when next_payment."}),
]), ["amount", "tripId", "status", "createdAt", "nextRetryAt"], _V223 + _CP["debt"] + " " + _CP["debtNoBlock"], addl=False)
S["CardDebtList"] = obj({"debts": arr(ref("CardDebt"))}, ["debts"], _V223 + _CP["cardDebts"], addl=False)
op("post", "/rider/cards/setup-intent", "createRiderCardSetupIntent", "Start adding a card (Stripe PaymentSheet, setup mode)", ["rider"], "Rider · Payments",
   ok=(200, "CardSetupIntent"), mutation=True, desc=_V223 + _CP["savedCards"])
op("post", "/rider/cards", "saveRiderCard", "Save a confirmed card", ["rider"], "Rider · Payments",
   body="SaveCardRequest", ok=(201, "SavedCard"), mutation=True, desc=_V223 + _CP["savedCards"])
op("get", "/rider/cards", "listRiderCards", "The rider's saved cards", ["rider"], "Rider · Payments",
   ok=(200, "SavedCardList"), read_only=True, desc=_V223 + _CP["savedCards"])
op("delete", "/rider/cards/{paymentMethodId}", "removeRiderCard", "Remove a saved card (the row is kept)", ["rider"], "Rider · Payments",
   params=[{"name": "paymentMethodId", "in": "path", "required": True, "schema": s(minLength=1, maxLength=255), "description": "Stripe PaymentMethod id (pm_...)."}], ok=(204, None), mutation=True, desc=_V223 + _CP["savedCards"])
_ri = op("get", "/rider/cards/intents/{paymentIntentId}", "getRiderCardIntent", "The client secret of the rider's own ride hold (3-D Secure)", ["rider"], "Rider · Payments",
   params=[{"name": "paymentIntentId", "in": "path", "required": True, "schema": s(minLength=1, maxLength=255), "description": "pi_... from the 402 payment_action_required details."}],
   ok=(200, "CardPaymentIntentSecret"), read_only=True, desc=_V223 + _CP["hold"])
_cw = op("post", "/webhooks/stripe-connect", "stripeConnectWebhook", "Stripe Connect events (own secret, no sign-in)", [], "System",
   ok=(200, None), desc=_V223 + _CP["connectWebhook"] + " " + _CP["disputes"])
_cw["security"] = []
_cw["x-public"] = True
_cw["parameters"] = [{"name": "Stripe-Signature", "in": "header", "required": True, "schema": {"type": "string", "maxLength": 2000}}]
op("get", "/rider/card-debts", "listRiderCardDebts", "The rider's open card debts", ["rider"], "Rider · Payments",
   ok=(200, "CardDebtList"), read_only=True, desc=_V223 + _CP["cardDebts"] + " " + _CP["debtNoBlock"])
S["DriverPayoutAccount"]["description"] += " " + _CP["refunds"] + " " + _CP["disputes"] + " " + _CP["settledFunds"] + " " + _CP["disputeHold"]

# Route change on a card ride (owner 2026-12-14): extra hold; never back to pay in car after booking.
_PT = PATHS["/trips/{tripId}"]["patch"]
_PT["description"] = (_PT.get("description", "") + " " + _V223 + _CP["routeChangeHold"] + " " + _CP["methodLocked"]).strip()
_PT["responses"]["402"] = {"description": _V223 + "route change on a card ride: payment_declined | payment_action_required (code conflict; decide by reason); the change is not made.",
                           "headers": HDR_REQ, "content": {"application/json": {"schema": ref("Error")}}}
assert "payExtraInCar" not in S["UpdateTripRequest"]["properties"]

# Google Pay back (owner 2026-12-14): Android only, treated exactly like apple_pay.
for _name in ("PaymentMethod", "ZonePaymentMethod", "TipMethod"):
    _enum = S[_name]["enum"]
    if "google_pay" not in _enum:
        _enum.insert(_enum.index("apple_pay") + 1, "google_pay")
    S[_name]["description"] = (S[_name].get("description", "") + " " + _V223 + _CP["googlePay"]).strip()

# Switch how the ride is paid (server #396 at 09524136): PATCH /trips/{tripId} { expectedVersion, paymentMethod, paymentMethodId? }.
_PT["description"] = _PT["description"] + " " + _V223 + _CP["switchMethod"]
_PT["responses"]["402"]["description"] += " Also a payment method switch to card / apple_pay / google_pay whose hold is refused (cardPayments.switchMethod); the ride keeps its old method."
_PT["responses"]["409"]["description"] = (_PT["responses"]["409"].get("description", "") + " " + _V223 + "an ended ride cannot switch its payment method (invalid_transition, reason trip_ended).").strip()
_PT["responses"]["400"]["description"] = (_PT["responses"]["400"].get("description", "") + " " + _V223 + "payment method switch: payment_method_locked (card / apple_pay / google_pay to cash), payment_method_off, payment_method_not_available, card_not_found.").strip()
for _f in ("paymentMethod", "paymentMethodId"):
    _prop = S["UpdateTripRequest"]["properties"][_f]
    _prop["description"] = (_prop.get("description", "") + " " + _V223 + "switch how the ride is paid (cardPayments.switchMethod); send without routeQuoteId or pickup.").strip()

# Fable 2 payment review (2026-12-14, same version, still in PR): business profile, error texts, refunds, switch limit.
_F2 = "v0.18.223 Fable 2 (contract.json#cardPayments): "
assert "rideProfile" not in S["CreateTripRequest"]["properties"]
S["CreateTripRequest"]["properties"]["rideProfile"] = s(_F2 + _CP["businessProfile"], enum=["personal", "business"], default="personal")
_TP["description"] += " " + _F2 + _CP["businessProfile"]
_TP["responses"]["400"]["description"] = (_TP["responses"]["400"].get("description", "") + " " + _F2 + "business_profile_card_only (a business ride with cash or the wallet).").strip()
_PT["responses"]["409"]["description"] += " " + _F2 + _CP["switchLimit"]
_PT["description"] += " " + _F2 + _CP["noCarOffer"]
S["CardSetupIntent"]["properties"]["consentText"]["description"] += " " + _F2 + _CP["consentTextLanguage"]
S["Error"]["description"] = (S["Error"].get("description", "") + " " + _F2 + _CP["errorTextsRule"]).strip()
PATHS["/driver/payout-account/onboarding-link"]["post"]["description"] += " " + _F2 + _CP["driverPayoutCountries"]

# Fable 2 M8 (Rule 0): the admin's card money views, closing a card alert, the trip's card state.
_ts = lambda: ref("Timestamp")
_tsn = lambda: {"oneOf": [ref("Timestamp"), {"type": "null"}]}
_sn = lambda d=None: {"type": ["string", "null"], **({"description": d} if d else {})}
S["CardPaymentState"] = obj(OrderedDict([
    ("state", s("The ride's card state.", enum=["held", "captured", "released", "debt"])),
    ("hold", {"oneOf": [ref("Money"), {"type": "null"}], "description": "The main hold."}),
    ("captured", {"oneOf": [ref("Money"), {"type": "null"}], "description": "What the card paid (captures and charges)."}),
    ("availableOn", _tsn()),
    ("refundQueued", money("Card refunds waiting to be sent (Stripe off or not yet run).")),
    ("refundSent", money("Card refunds sent to Stripe.")),
    ("refundRefused", money("Card refunds Stripe refused (an alert is raised).")),
    ("debt", {"oneOf": [obj(OrderedDict([("amount", money("Owed.")), ("status", s(enum=["open", "next_payment", "paid", "waived"]))]), ["amount", "status"], addl=False), {"type": "null"}]}),
    ("openDisputes", i(minimum=0)),
]), ["state", "hold", "captured", "availableOn", "refundQueued", "refundSent", "refundRefused", "debt", "openDisputes"], _F2 + _CP["adminViews"], addl=False)
S["TripProjection"]["properties"]["cardPayment"] = {"allOf": [ref("CardPaymentState")], "description": _F2 + "admin trip read only; a ride ever held on a card."}
S["Receipt"]["properties"]["cardPayment"] = {"allOf": [ref("CardPaymentState")], "description": _F2 + "admin receipt only; a ride ever held on a card."}
S["CardAlert"] = obj(OrderedDict([
    ("alertKey", s(minLength=1)), ("zoneId", _sn()), ("tripId", _sn()), ("driverId", _sn()),
    ("title", s()), ("detail", _sn()), ("createdAt", _ts()), ("closedAt", _tsn()),
]), ["alertKey", "zoneId", "tripId", "driverId", "title", "detail", "createdAt", "closedAt"], _F2 + "a card money problem for the admin.", addl=False)
S["CardMoneyOverview"] = obj(OrderedDict([
    ("debts", arr(obj(OrderedDict([("tripId", ref("Id")), ("riderId", ref("Id")), ("amount", money("Owed.")), ("status", s(enum=["open", "next_payment", "paid", "waived"])),
                                   ("retries", i(minimum=0)), ("nextRetryAt", _tsn()), ("createdAt", _ts()), ("paidAt", _tsn())]),
                      ["tripId", "riderId", "amount", "status", "retries", "nextRetryAt", "createdAt", "paidAt"], addl=False))),
    ("disputes", arr(obj(OrderedDict([("disputeId", s(minLength=1)), ("tripId", _sn()), ("amount", money("Disputed.")), ("reason", _sn()), ("status", s()),
                                      ("createdAt", _ts()), ("closedAt", _tsn()), ("driverShareTaken", money("The driver's share of a lost dispute (0 otherwise)."))]),
                         ["disputeId", "tripId", "amount", "reason", "status", "createdAt", "closedAt", "driverShareTaken"], addl=False))),
    ("heldShares", arr(obj(OrderedDict([("payoutId", ref("Id")), ("tripId", ref("Id")), ("driverId", ref("Id")), ("amount", money("The driver's share held out.")),
                                        ("kept", money("What Movera kept after a lost dispute.")), ("reason", {"type": ["string", "null"], "enum": ["dispute", "unsettled", None]}),
                                        ("outcome", {"type": ["string", "null"], "enum": ["released", "forfeited", None]}), ("releasedAt", _tsn()), ("createdAt", _ts())]),
                           ["payoutId", "tripId", "driverId", "amount", "kept", "reason", "outcome", "releasedAt", "createdAt"], addl=False))),
    ("transfers", arr(obj(OrderedDict([("payoutId", ref("Id")), ("driverId", ref("Id")), ("transferId", s(minLength=1)), ("amount", money("Sent.")),
                                       ("reversed", money("Taken back by Stripe.")), ("createdAt", _ts())]),
                          ["payoutId", "driverId", "transferId", "amount", "reversed", "createdAt"], addl=False))),
    ("accounts", arr(obj(OrderedDict([("driverId", ref("Id")), ("firstName", s()), ("status", s(enum=["pending", "active"])), ("createdAt", _ts()), ("updatedAt", _ts())]),
                         ["driverId", "firstName", "status", "createdAt", "updatedAt"], addl=False))),
    ("alerts", arr(ref("CardAlert"))),
]), ["debts", "disputes", "heldShares", "transfers", "accounts", "alerts"], _F2 + _CP["adminViews"], addl=False)
S["CloseCardAlertRequest"] = obj({"note": s("Why it is closed.", maxLength=1000)}, (), _F2 + "close a card alert.", addl=False)
op("get", "/admin/payments/card", "adminCardMoney", "Card money: debts, disputes, held shares, transfers, Connect accounts, open card alerts", ["admin"], "Admin · Money",
   ok=(200, "CardMoneyOverview"), read_only=True, permission="finance.read", desc=_F2 + _CP["adminViews"])
op("post", "/admin/payments/card-alerts/{alertKey}/close", "adminCloseCardAlert", "Close a card alert", ["admin"], "Admin · Money",
   params=[{"name": "alertKey", "in": "path", "required": True, "schema": s(minLength=1, maxLength=300)}],
   body="CloseCardAlertRequest", ok=(200, "CardAlert"), mutation=True, permission="finance.edit", desc=_F2 + _CP["adminViews"])
_cw["description"] += " " + _F2 + _CP["moneyEvents"]
# Fable security C1 (2026-12-15, contract.json#cardPayments.refundDestinationCard): where a refund's money goes, for the
# admin label (card = back to the card, set by the server; never a rider choice).
S["Refund"]["properties"]["destination"] = {"oneOf": [ref("RiderRefundDestination"), {"type": "null"}],
                                           "description": "null until the rider chooses (only for what was paid in the car); card = the card part, back to the card; wallet without a choice = the part paid with Movera credit. " + _CP["refundDestinationCard"]}
# Fable security H1 (2026-12-15, contract.json#cardPayments.transferRefused): reason closes a transfer Stripe refused.
S["PayoutPaidCommand"]["properties"]["reason"] = s("Required only to close a Connect transfer Stripe refused: how the payout was paid. " + _CP["transferRefused"], minLength=5, maxLength=500)
_mp = PATHS["/admin/payouts/{payoutId}/paid"]["post"]
_mp["description"] = _mp.get("description", "") + " " + _CP["transferRefused"]
# Fable security H3 / M3 (2026-12-15, contract.json#cardPayments.routeChangeHold / holdRenewal): the route change's
# 3-D Secure check is finished in the app and the PATCH repeated with the PaymentIntent id.
assert "paymentIntentId" not in S["UpdateTripRequest"]["properties"]
S["UpdateTripRequest"]["properties"]["paymentIntentId"] = s("Fable security M3: with routeQuoteId, after 402 payment_action_required: the extra hold whose bank check the app finished (adopted only for this rider, trip and route quote; else 402 payment_declined). " + _CP["routeChangeHold"], pattern=r"^pi_[A-Za-z0-9_]{1,120}$")
_ri["description"] = _ri.get("description", "") + " Fable security M3: also the rider's own route-change hold (purpose ride_fare_extra). " + _CP["holdRenewal"]
# Fable research M1 (2026-12-15, plan step 5, contract.json#cardPayments.holdShown): the hold amount shown before confirm.
_HS = "Fable research M1: " + _CP["holdShown"]
S["CardHold"] = obj({"amount": ref("Money")}, ["amount"], "The amount held (or to be held) on the rider's card. " + _HS)
for _name in ("Quote", "RouteQuote", "TripProjection"):
    assert "cardHold" not in S[_name]["properties"]
    S[_name]["properties"]["cardHold"] = {"allOf": [ref("CardHold")], "description": _HS}
assert "cardHoldShown" not in S["CreateTripRequest"]["properties"]
S["CreateTripRequest"]["properties"]["cardHoldShown"] = {"allOf": [ref("Money")], "description": "The cardHold amount the rider saw on the quote; a higher real hold is 409 card_hold_changed. " + _HS}
