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
