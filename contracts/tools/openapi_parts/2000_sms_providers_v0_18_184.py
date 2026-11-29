# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.184 (owner 2026-11-26 "Am going to
# change company sms to infobip", "Infobip + 46elks en secours (Recommande)", 2026-11-29 "Switch to Infobip now"): Infobip first, 46elks as backup; one optional
# providerOrder on both SMS sign-in settings (contract.json#smsProviders). No new route.
_SP = C["smsProviders"]
_V184 = "v0.18.184 (contract.json#smsProviders): "
for _n184 in ("smsSignIn", "smsSignInOtherCountries"):
    _p184 = S["CountryRules"]["properties"][_n184]["properties"]
    assert "providerOrder" not in _p184, _n184 + ".providerOrder exists before v0.18.184"
    _p184["providerOrder"] = arr(s(enum=list(_SP["providers"])), minItems=1, maxItems=len(_SP["providers"]), uniqueItems=True,
                                 default=list(_SP["defaultOrder"]), description=_V184 + _SP["setting"] + " " + _SP["fallback"])
_op184 = PATHS["/auth/otp/request"]["post"]
_op184["description"] = (_op184.get("description", "") + " " + _V184 + _SP["fallback"]).strip()
