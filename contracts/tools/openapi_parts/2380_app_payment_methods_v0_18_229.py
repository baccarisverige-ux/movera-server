# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.229 (P2 step K, owner order
# 2026-12-16): Klarna, Revolut Pay and Link as payment methods behind a country switch (default OFF) and the server's
# readiness (all false), contract.json#appPaymentMethods. Additive. 2350 / 2360 / 2370 are v0.18.227.
_APM = C["appPaymentMethods"]
_V229 = "v0.18.229 (contract.json#appPaymentMethods): "
_APPS = _APM["methods"]
# PaymentMethod / ZonePaymentMethod read contract.json (now with the three); a tip is never paid with them.
S["TipMethod"]["enum"] = [m for m in S["TipMethod"]["enum"] if m not in _APPS]
S["TipMethod"]["description"] = S["TipMethod"].get("description", "") + " " + _V229 + _APM["tips"]
S["PaymentMethod"]["description"] = S["PaymentMethod"].get("description", "") + " " + _V229 + _APM["served"]
for _n229 in ("TripProjection", "Offer"):
    assert "appPaymentMethod" not in S[_n229]["properties"], _n229 + ".appPaymentMethod exists before v0.18.229"
    S[_n229]["properties"]["appPaymentMethod"] = s(_V229 + "the real method when paymentMethod says \"card\" for a trip paid with klarna, revolut_pay or link (driver and rider views; the admin gets the real id in paymentMethod). " + _APM["viewers"]["driver"], enum=list(_APPS))
assert "appPaymentMethods" not in S["CountryRules"]["properties"]
_AW229 = _APM["approveWait"]
S["CountryRules"]["properties"]["appPaymentMethods"] = obj(OrderedDict([(m, obj(OrderedDict([("enabled", {**b("Default OFF."), "default": False})]), (), addl=False)) for m in _APPS] + [("approveWaitSeconds", i(_V229 + _AW229["rule"], minimum=_AW229["min"], maximum=_AW229["max"], default=_AW229["default"]))]), (), _V229 + _APM["switch"]["rule"] + " " + _APM["publish"] + " " + _APM["readiness"] + " " + _APM["adminRead"], addl=False)
_TP229 = PATHS["/trips"]["post"]
_TP229["description"] += " " + _V229 + _APM["booking"] + " " + _APM["business"]
_TP229["responses"]["400"]["description"] += " " + _V229 + "payment_method_not_for_business (a business ride with klarna); payment_method_not_available for an app method that is not served."
_TP229["responses"]["402"]["description"] += " " + _V229 + _APM["redirect"]
assert "maxAheadDays" not in S["PaymentOption"]["properties"]
S["PaymentOption"]["properties"]["maxAheadDays"] = i(_V229 + _APM["servedItem"] + " " + _APM["rideRules"]["bookedRevolutPay"]["rule"], minimum=1, maximum=365)
# The admin read of country_rules (adminRead): { klarna|revolut_pay|link: { supported, ready } }, read only, never saved.
assert "appPaymentMethodsStatus" not in S["ConfigDraft"]["properties"]
S["ConfigDraft"]["properties"]["appPaymentMethodsStatus"] = obj(OrderedDict([(m, obj(OrderedDict([("supported", b("The payment company offers it in this country.")), ("ready", b("The payment test of the method is done (set by a server release)."))]), ("supported", "ready"), addl=False)) for m in _APPS]), tuple(_APPS), _V229 + _APM["adminRead"] + " Only on GET /admin/config/country_rules; never part of a saved document.", addl=False)
