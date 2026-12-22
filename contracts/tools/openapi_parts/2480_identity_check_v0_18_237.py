# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.237 (plan job 33, owner 2026-12-22):
# "Verify your identity" (contract.json#driverOnboarding.identityCheck), off per country. Additive: new routes and schemas.
_ID = C["driverOnboarding"]["identityCheck"]
_V237 = "v0.18.237 (contract.json#driverOnboarding.identityCheck): "
for _n237 in ("IdentityStep", "IdentityResult", "IdentitySessionStarted", "IdentitySessionFinished", "IdentityFinishUpload", "IdentitySetting", "IdentitySettingUpdate", "IdentitySettingList", "IdentityReview", "IdentityReviewPage"):
    assert _n237 not in S, _n237 + " exists before v0.18.237"
S["IdentityStep"] = s(_V237 + "one asked turn of the head.", enum=_ID["steps"])
S["IdentityResult"] = s(_V237 + _ID["resultRule"], enum=_ID["results"])
S["IdentitySessionStarted"] = obj(OrderedDict([
    ("sessionId", ref("Id")), ("provider", s()), ("providerSessionId", s()),
    ("steps", {**arr(ref("IdentityStep")), "minItems": 4, "maxItems": 4, "description": "All four turns, in a random order."}),
    ("expiresAt", ref("Timestamp")), ("triesLeft", i(minimum=0)),
]), ["sessionId", "provider", "providerSessionId", "steps", "expiresAt", "triesLeft"], _V237 + _ID["start"])
_frame237 = lambda what: {**arr(s(contentMediaType="image/jpeg")), "description": what}
S["IdentityFinishUpload"] = obj(OrderedDict(
    [(_f, _frame237("The frame that shows " + ("the face looking straight ahead; optional." if _f == "front" else "the turn " + _f + "."))) for _f in _ID["frameLabels"]]
    + [("attestation", s("The app proof made for this sessionId and these pictures (JSON text). Missing or bad: straight to support.", maxLength=_ID["defaults"]["attestationMaxBytes"]))]),
    _ID["steps"], _V237 + _ID["finish"])
S["IdentitySessionFinished"] = obj(OrderedDict([
    ("sessionId", ref("Id")), ("result", ref("IdentityResult")), ("triesLeft", i(minimum=0)),
    ("profilePhoto", s("Only when a photo went to review with this scan.", enum=["in_review"])),
]), ["sessionId", "result", "triesLeft"], _V237 + _ID["failures"])
S["IdentitySetting"] = obj(OrderedDict([
    ("country", ref("CountryCode")), ("enabled", {**b(), "default": False}), ("providerConnected", b("false = it cannot be turned on.")),
    ("updatedAt", {"oneOf": [ref("Timestamp"), {"type": "null"}]}), ("updatedBy", {"type": ["string", "null"]}),
]), ["country", "enabled", "providerConnected", "updatedAt", "updatedBy"], _V237 + _ID["setting"])
S["IdentitySettingUpdate"] = obj({"enabled": b()}, ["enabled"], _V237 + _ID["setting"])
S["IdentitySettingList"] = obj({"items": arr(ref("IdentitySetting"))}, ["items"])
S["IdentityReview"] = obj(OrderedDict([
    ("sessionId", ref("Id")), ("driverId", ref("Id")), ("country", {"oneOf": [ref("CountryCode"), {"type": "null"}]}),
    ("reason", s(enum=_ID["reviewReasons"])), ("at", ref("Timestamp")),
]), ["sessionId", "driverId", "country", "reason", "at"], _V237 + _ID["approval"])
S["IdentityReviewPage"] = obj({"items": arr(ref("IdentityReview")), "nextCursor": {"type": ["string", "null"]}}, ["items", "nextCursor"])
_err237 = " Errors: " + "; ".join(k + " (" + v + ")" for k, v in _ID["errors"].items() if k != "identity_provider_missing") + "."
op("post", "/driver/identity/sessions", "startIdentitySession", "Start an identity scan", ["driver"], "Driver · Account",
   ok=(201, "IdentitySessionStarted"), mutation=True, desc=_V237 + _ID["start"] + _err237)
op("post", "/driver/identity/sessions/{sessionId}/finish", "finishIdentitySession", "Send the frames of an identity scan", ["driver"], "Driver · Account",
   params=[{"name": "sessionId", "in": "path", "required": True, "schema": ref("Id")}], body="IdentityFinishUpload", body_type="multipart/form-data",
   ok=(200, "IdentitySessionFinished"), mutation=True, desc=_V237 + _ID["finish"] + " " + _ID["resultRule"] + " " + _ID["failures"] + _err237)
op("get", "/admin/identity/settings", "adminIdentitySettings", "The identity check per country", ["admin"], "Admin · Drivers",
   ok=(200, "IdentitySettingList"), permission="settings.read", desc=_V237 + _ID["setting"])
op("put", "/admin/identity/settings/{country}", "adminPutIdentitySetting", "Turn the identity check on or off in a country", ["admin"], "Admin · Drivers",
   params=[{"name": "country", "in": "path", "required": True, "schema": ref("CountryCode")}], body="IdentitySettingUpdate", ok=(200, "IdentitySetting"),
   mutation=True, permission="settings.publish", desc=_V237 + _ID["setting"])
op("get", "/admin/identity/reviews", "adminIdentityReviews", "Identity scans that wait for a person", ["admin"], "Admin · Drivers",
   params=[pref("Cursor"), pref("Limit")], ok=(200, "IdentityReviewPage"), permission="documents.approve", desc=_V237 + _ID["approval"])
_rem237 = PATHS["/driver/reminders"]["get"]
_rem237["description"] += " " + _V237 + "info_session_needed: " + _ID["line"]["rule"] + " " + " ".join(_ID["line"]["order"]) + " " + _ID["line"]["gate"] + " " + _ID["line"]["accountNotActive"]
