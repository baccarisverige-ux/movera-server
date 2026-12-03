# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.199 (owner 2026-12-03 "Keep Face ID after
# logout"): CountryRules.biometricSignIn.keepAfterSignOut (default true), BiometricStatus.keepAfterSignOut, the sign-out text.
_BS = C["biometricSignIn"]
_V199 = "v0.18.199 (contract.json#biometricSignIn.keepAfterSignOut): "
_cr = S["CountryRules"]["properties"]["biometricSignIn"]["properties"]
assert "keepAfterSignOut" not in _cr, "keepAfterSignOut exists before v0.18.199"
_cr["keepAfterSignOut"] = {**b("A plain sign-out keeps the phone's Face ID (false: a sign-out revokes it, the v0.18.195 rule)."),
                           "default": C["configDefaults"]["biometricSignIn"]["keepAfterSignOut"]}
S["CountryRules"]["properties"]["biometricSignIn"]["description"] += " " + _V199 + _BS["keepAfterSignOut"]
S["BiometricStatus"]["properties"]["keepAfterSignOut"] = b("Keep the token after \"Logga ut\" (apps.signedOut); absent from an older server = true.")
S["BiometricStatus"]["description"] += " " + _V199 + _BS["apps"]["signedOut"]
_so = PATHS["/auth/sign-out"]["post"]
_so["description"] = _so["description"] + " " + _V199 + "with keepAfterSignOut on (the default) the person's own sign-out ends the session but keeps the biometric device; off: it revokes it. " + _BS["keepAfterSignOut"]
PATHS["/auth/biometric/refresh"]["post"]["description"] += " " + _V199 + _BS["apps"]["signedOut"]
