# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.195 (job 0.18.189, renumbered 2026-12-02; part 2040 -> 2100; owner 2026-11-29 "Build
# now", "SMS only the first time to sign in", "Yes, build"): biometric sign-in for existing accounts. Three auth routes,
# two admin routes per app, one optional CountryRules field (contract.json#biometricSignIn).
_BS = C["biometricSignIn"]
_V189 = "v0.18.195 (job 0.18.189, contract.json#biometricSignIn): "
for _n in ("BiometricEnrollRequest", "BiometricEnrollment", "BiometricRefreshRequest", "BiometricSignInTokens", "BiometricRevokeRequest",
           "AdminBiometricDevice", "AdminBiometricDeviceList", "AdminBiometricRevokeCommand", "AdminBiometricRevokeResult"):
    assert _n not in S, _n + " exists before v0.18.189"
for _p in ("/auth/biometric/enroll", "/auth/biometric/refresh", "/auth/biometric/revoke", "/auth/biometric/status", "/admin/biometric-invite/send"):
    assert _p not in PATHS, _p + " exists before v0.18.189"
_DID = s("A random id the app made once for this install (" + _BS["deviceIdPattern"] + ").", pattern=_BS["deviceIdPattern"])
_BT = s("Opaque; single use. " + _BS["token"], minLength=1, maxLength=128)
_KIND = s(enum=["face", "fingerprint", "iris", "unknown"])
S["BiometricEnrollRequest"] = obj(OrderedDict([("deviceId", _DID), ("platform", s(enum=["ios", "android"])), ("kind", _KIND)]),
                                  ["deviceId", "platform", "kind"], _V189 + _BS["enroll"], addl=False)
S["BiometricEnrollment"] = obj(OrderedDict([("deviceId", _DID), ("biometricToken", _BT), ("createdAt", ref("Timestamp"))]),
                               ["deviceId", "biometricToken", "createdAt"], _V189 + "Keep biometricToken behind biometrics only. " + _BS["apps"]["storage"], addl=False)
S["BiometricRefreshRequest"] = obj(OrderedDict([("deviceId", _DID), ("biometricToken", _BT)]), ["deviceId", "biometricToken"], _V189 + _BS["refresh"], addl=False)
_tok = dict(S["AuthTokens"]["properties"])
_tok["biometricToken"] = s("The next biometric token; the one sent is now used. " + _BS["lostAnswer"], minLength=1, maxLength=128)
S["BiometricSignInTokens"] = obj(_tok, list(S["AuthTokens"]["required"]) + ["biometricToken"], _V189 + "A new session, as after an SMS sign-in, and the next biometric token.")
S["BiometricRevokeRequest"] = obj({"deviceId": _DID}, ["deviceId"], _V189 + _BS["revoke"], addl=False)
for o in [
    op("post", "/auth/biometric/refresh", "biometricRefresh", "Sign in again with the phone's biometric token (no SMS)", ["rider", "driver"], "Auth",
       body="BiometricRefreshRequest", ok=(200, "BiometricSignInTokens"), desc=_V189 + _BS["refresh"] + " " + _BS["lostAnswer"] + " " + _BS["smsAskedWhen"] + " " + _BS["apps"]["endedByMovera"] + " " + _BS["apps"]["quickSignIn"]),
]:
    o["security"] = []
op("post", "/auth/biometric/enroll", "biometricEnroll", "Turn biometric sign-in on for this phone", ["rider", "driver"], "Auth",
   body="BiometricEnrollRequest", ok=(201, "BiometricEnrollment"), desc=_V189 + _BS["enroll"] + " " + _BS["adminRevokeHolds"] + " " + _BS["apps"]["offer"] + " " + _BS["apps"]["askSignedIn"])
op("post", "/auth/biometric/revoke", "biometricRevoke", "Turn biometric sign-in off for this phone", ["rider", "driver"], "Auth",
   body="BiometricRevokeRequest", ok=(204, None), desc=_V189 + _BS["revoke"])
_so = PATHS["/auth/sign-out"]["post"]
_so["description"] = (_so.get("description", "") + " " + _V189 + "also revokes the biometric device whose last session this is.").strip()
assert "biometricSignIn" not in S["CountryRules"]["properties"], "CountryRules.biometricSignIn exists before v0.18.189"
_d189 = C["configDefaults"]["biometricSignIn"]
S["CountryRules"]["properties"]["biometricSignIn"] = obj(OrderedDict([
    ("enabled", {**b("Biometric sign-in for this country's numbers."), "default": _d189["enabled"]}),
    ("maxAgeDays", {"oneOf": [i(minimum=_BS["maxAgeDaysRange"][0], maximum=_BS["maxAgeDaysRange"][1]), {"type": "null"}],
                    "description": "null = no limit (default): days since the last SMS sign-in on the phone.", "default": _d189["maxAgeDays"]}),
    ("askScreen", {**b("The Face ID choice screen (after the first SMS sign-in and once for people already signed in)."), "default": _d189["askScreen"]}),
    ("invitePush", {**b("The one-time Face ID push to existing accounts (owner 2026-12-02: off until the job ships)."), "default": _d189["invitePush"]}),
    ("askAgainDays", {**i(minimum=_BS["askAgainDaysRange"][0], maximum=_BS["askAgainDaysRange"][1]),
                      "description": "Days after \"Ställ in senare\" / Tillbaka before the choice screen is shown once more (apps.askAgain).", "default": _d189["askAgainDays"]}),
    ("autoScan", {**b("Start the system Face ID / BiometricPrompt by itself on the sign-in screen (apps.autoScan; owner 2026-12-02 \"Yes, automatic\")."), "default": _d189["autoScan"]}),
]), [], _V189 + _BS["setting"], addl=False)
S["BiometricStatusRequest"] = obj(OrderedDict([("deviceId", _DID), ("platform", s(enum=["ios", "android"])), ("capable", b("Biometrics enrolled on the phone.")),
                                               ("declined", b("The person chose not to use it."))]), ["deviceId", "platform", "capable", "declined"], _V189 + _BS["status"], addl=False)
S["BiometricStatus"] = obj(OrderedDict([("enabled", b("Biometric sign-in on in the person's country.")), ("askScreen", b("The choice screen may be shown.")),
                                        ("askAgainDays", i(minimum=_BS["askAgainDaysRange"][0], maximum=_BS["askAgainDaysRange"][1])),
                                        ("autoScan", b("Start the scan by itself on the sign-in screen; the app keeps the last value for when it is signed out."))]),
                           ["enabled", "askScreen", "askAgainDays", "autoScan"], _V189 + _BS["status"])
op("put", "/auth/biometric/status", "biometricStatus", "Report this phone's biometrics and read the country's Face ID settings", ["rider", "driver"], "Auth",
   body="BiometricStatusRequest", ok=(200, "BiometricStatus"), desc=_V189 + _BS["status"])
S["AdminBiometricInviteSend"] = obj({"country": s(pattern="^[A-Z]{2}$")}, ["country"], _V189 + _BS["invitePush"], addl=False)
S["AdminBiometricInviteResult"] = obj(OrderedDict([("sent", i(minimum=0)), ("quietHours", i(minimum=0)), ("already", i(minimum=0))]), ["sent", "quietHours", "already"], _V189 + _BS["invitePush"])
op("post", "/admin/biometric-invite/send", "adminSendBiometricInvite", "Send the one-time Face ID push now (one country)", ["admin"], "Admin · Settings",
   body="AdminBiometricInviteSend", ok=(200, "AdminBiometricInviteResult"), mutation=True, permission="settings.publish", desc=_V189 + _BS["invitePush"])
S["AdminBiometricDevice"] = obj(OrderedDict([
    ("deviceId", _DID), ("platform", s(enum=["ios", "android"])), ("kind", _KIND),
    ("createdAt", ref("Timestamp")), ("lastUsedAt", {"oneOf": [ref("Timestamp"), {"type": "null"}]}), ("lastSmsAt", ref("Timestamp")),
]), ["deviceId", "platform", "kind", "createdAt", "lastUsedAt", "lastSmsAt"], _V189 + _BS["adminList"], addl=False)
S["AdminBiometricDeviceList"] = obj({"items": arr(ref("AdminBiometricDevice"), maxItems=20)}, ["items"], _V189 + _BS["adminList"])
S["AdminBiometricRevokeCommand"] = obj(OrderedDict([("deviceId", _DID), ("all", {"type": "boolean", "const": True}), ("reason", s(minLength=1, maxLength=500))]),
                                       ["reason"], _V189 + _BS["adminRevoke"], addl=False)
S["AdminBiometricRevokeResult"] = obj(OrderedDict([("revoked", i(minimum=0)), ("items", arr(ref("AdminBiometricDevice"), maxItems=20))]), ["revoked", "items"], _V189 + _BS["adminRevoke"])
for _who, _P, _par in (("rider", "riders", "RiderId"), ("driver", "drivers", "DriverId")):
    _W = _who[0].upper() + _who[1:]
    op("get", "/admin/" + _P + "/{" + _who + "Id}/biometric-devices", "adminList" + _W + "BiometricDevices", "A " + _who + "'s biometric sign-in devices", ["admin"], "Admin · People",
       params=[pref(_par)], ok=(200, "AdminBiometricDeviceList"), permission=_BS["permissions"]["list" + _W], desc=_V189 + _BS["admin"] + " " + C["adminSessions"]["scope"])
    op("post", "/admin/" + _P + "/{" + _who + "Id}/biometric-devices/revoke", "adminRevoke" + _W + "BiometricDevices", "Revoke one or all of a " + _who + "'s biometric devices (reason, audited)", ["admin"], "Admin · People",
       params=[pref(_par)], body="AdminBiometricRevokeCommand", ok=(200, "AdminBiometricRevokeResult"), mutation=True, permission=_BS["permissions"]["revoke" + _W],
       desc=_V189 + _BS["adminRevoke"] + " " + _BS["adminRevokeHolds"] + " " + C["adminSessions"]["scope"])
