# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.259: the cleaning fee claim
# (contract.json#cleaningClaims). Only added; both zone switches off by default.
_CC = C["cleaningClaims"]
_V = "v0.18.259 (contract.json#cleaningClaims): "
assert "cleaningClaims" not in S["PricingFees"]["properties"] and "CleaningClaim" not in S
S["PricingFees"]["properties"]["cleaningClaims"] = obj(OrderedDict([
    ("on", {**b("Drivers may ask for a cleaning fee in this zone."), "default": C["configDefaults"]["cleaningClaimsOn"]}),
    ("chargeOn", {**b("Customers may pay an approved claim in the app."), "default": C["configDefaults"]["cleaningClaimsChargeOn"]}),
    ("askWithinHours", i("Hours after the ride's end the driver may ask.", minimum=1, maximum=72, default=C["configDefaults"]["cleaningClaimAskHours"]))]),
    desc=_V + "optional. " + _CC["setting"])
S["CleaningClaimState"] = s(_V + _CC["states"], enum=["asked", "refused", "approved", "paid", "disagreed", "no_answer", "upheld"])
S["CleaningClaimPhoto"] = obj(OrderedDict([("photoId", ref("Id")), ("url", s("Signed-in path /api/v1/{driver|admin|rider}/cleaning-claims/{claimId}/photos/{photoId}.", format="uri-reference"))]),
                              ["photoId", "url"], _V + _CC["photos"])
S["CleaningClaim"] = obj(OrderedDict([
    ("claimId", ref("Id")), ("tripId", ref("Id")), ("state", ref("CleaningClaimState")),
    ("amountAsked", ref("Money")),
    ("amountApproved", {"allOf": [ref("Money")], "description": "Set by support's approve (approved or upheld)."}),
    ("words", s("The driver's words.", minLength=1, maxLength=500)),
    ("photos", arr(ref("CleaningClaimPhoto"), minItems=1, maxItems=4)),
    ("askedAt", ref("Timestamp")),
    ("decidedAt", {"allOf": [ref("Timestamp")], "description": "Support's last decision."}),
    ("answerBy", {"allOf": [ref("Timestamp")], "description": "The approval + 7 days: the customer's answer-by time."}),
    ("paidAt", ref("Timestamp")),
    ("canPay", b("Rider view: the Pay button is shown (chargeOn and state approved or upheld).")),
    ("canDisagree", b("Rider view: the I don't agree button is shown (state approved).")),
    ("rideEndedAt", {"allOf": [ref("Timestamp")], "description": "Rider view: when the ride ended (the page says 'after your ride today at 13:52 with <first name>')."}),
    ("driverFirstName", s("The driver's first name, rider view only (the same name the trip showed the customer).", maxLength=60)),
    ("maxAmount", {"allOf": [ref("Money")], "description": "Admin view (list and detail): the cap for the trip's currency, pricing.cleaningFeeMax."}),
    ("zoneId", {"allOf": [ref("Id")], "description": "Admin view (list and detail): the trip's zone."}),
    ("driverId", {"allOf": [ref("Id")], "description": "Admin view (list and detail): the trip's driver (link to the driver page)."}),
    ("riderWords", s("Admin view only: the customer's words with I don't agree.", maxLength=500)),
    ("adminNote", s("Admin view only: support's note.", maxLength=500))]),
    ["claimId", "tripId", "state", "amountAsked", "words", "photos", "askedAt"], _V + _CC["note"] + " " + _CC["money"] + " " + _CC["neverCharged"])
S["CleaningClaimList"] = obj(OrderedDict([("items", arr(ref("CleaningClaim"))), ("nextCursor", s())]), ["items"])
S["DriverCleaningClaimView"] = obj(OrderedDict([
    ("canAsk", b()), ("askUntil", ref("Timestamp")), ("maxAmount", ref("Money")), ("claim", ref("CleaningClaim"))]),
    ["canAsk", "maxAmount"], _V + _CC["driver"])
S["CleaningClaimUpload"] = obj(OrderedDict([
    ("amountMinor", i("In the trip's currency, at most pricing.cleaningFeeMax.", minimum=1)),
    ("words", s(minLength=1, maxLength=500)),
    ("photos", arr({"type": "string", "contentMediaType": "application/octet-stream"}, minItems=1, maxItems=4))]),
    ["amountMinor", "words", "photos"], _V + _CC["photos"])
S["CleaningClaimApprove"] = obj(OrderedDict([("amountMinor", i(minimum=1)), ("note", s(maxLength=500))]), ["amountMinor"], _V + _CC["admin"])
S["CleaningClaimRefuse"] = obj({"note": s(minLength=1, maxLength=500)}, ["note"], _V + _CC["admin"])
S["CleaningClaimDisagree"] = obj({"words": s(maxLength=500)}, desc=_V + _CC["rider"])
_CID = [{"name": "claimId", "in": "path", "required": True, "schema": ref("Id")}]
_ADM = "Admin cleaning claims"
_d = op("get", "/driver/trips/{tripId}/cleaning-claim", "getDriverCleaningClaim", "The cleaning claim of my ride", ["driver"], "Trips", params=TID,
        ok=(200, "DriverCleaningClaimView"), desc=_V + _CC["driver"])
_p = op("post", "/driver/trips/{tripId}/cleaning-claim", "askCleaningClaim", "Ask for a cleaning fee", ["driver"], "Trips", params=TID,
        body="CleaningClaimUpload", body_type="multipart/form-data", ok=(201, "CleaningClaim"), mutation=True, desc=_V + _CC["driver"] + " " + _CC["max"])
_p["responses"]["409"] = rref("Conflict")
op("get", "/admin/cleaning-claims", "adminListCleaningClaims", "List cleaning claims", ["admin"], _ADM,
   params=[{"name": "state", "in": "query", "schema": ref("CleaningClaimState")}, {"name": "zoneId", "in": "query", "schema": ref("Id")},
           {"name": "cursor", "in": "query", "schema": {"type": "string"}}, {"name": "limit", "in": "query", "schema": {"type": "integer", "minimum": 1, "maximum": 100}}],
   ok=(200, "CleaningClaimList"), permission="finance.read", desc=_V + _CC["admin"])
op("get", "/admin/cleaning-claims/{claimId}", "adminGetCleaningClaim", "One cleaning claim", ["admin"], _ADM, params=_CID,
   ok=(200, "CleaningClaim"), permission="finance.read", desc=_V + _CC["admin"])
for _verb, _body, _sum in (("approve", "CleaningClaimApprove", "Approve a cleaning claim with an amount"), ("refuse", "CleaningClaimRefuse", "Refuse a cleaning claim")):
    _o = op("post", "/admin/cleaning-claims/{claimId}/" + _verb, "adminCleaningClaim" + _verb.title(), _sum, ["admin"], _ADM, params=_CID,
            body=_body, ok=(200, "CleaningClaim"), mutation=True, permission="finance.edit", desc=_V + _CC["admin"] + " " + _CC["max"])
    _o["responses"]["409"] = rref("Conflict")
op("get", "/rider/cleaning-claims", "listRiderCleaningClaims", "My cleaning claims", ["rider"], "Trips",
   params=[{"name": "cursor", "in": "query", "schema": {"type": "string"}}, {"name": "limit", "in": "query", "schema": {"type": "integer", "minimum": 1, "maximum": 100}}], ok=(200, "CleaningClaimList"), desc=_V + _CC["rider"])
_y = op("post", "/rider/cleaning-claims/{claimId}/pay", "payCleaningClaim", "Pay a cleaning claim now", ["rider"], "Trips", params=_CID,
        ok=(200, "CleaningClaim"), mutation=True, desc=_V + _CC["rider"] + " " + _CC["neverCharged"])
_y["responses"]["409"] = rref("Conflict")
_y["responses"]["402"] = {"description": "payment_declined or payment_action_required, as booking; nothing changes.", "content": {"application/json": {"schema": ref("Error")}}}
_n = op("post", "/rider/cleaning-claims/{claimId}/disagree", "disagreeCleaningClaim", "I don't agree with a cleaning claim", ["rider"], "Trips", params=_CID,
        body="CleaningClaimDisagree", ok=(200, "CleaningClaim"), mutation=True, desc=_V + _CC["rider"] + " " + _CC["noAnswer"])
_n["responses"]["409"] = rref("Conflict")
for _a, _who, _perm in (("driver", "The photo of my ride's cleaning claim", None), ("admin", "A cleaning claim photo", "finance.read"), ("rider", "A cleaning claim photo", None)):
    op("get", "/" + _a + "/cleaning-claims/{claimId}/photos/{photoId}", _a + "CleaningClaimPhoto", _who, [_a], _ADM if _a == "admin" else "Trips",
       params=_CID + [{"name": "photoId", "in": "path", "required": True, "schema": ref("Id")}],
       content={mt: {"schema": {"type": "string", "format": "binary"}} for mt in ["image/jpeg", "image/png", "image/heic"]},
       **({"permission": _perm} if _perm else {}), desc=_V + _CC["photos"])
assert "cleaning_fee" not in S["EarningsEntryKind"]["enum"]
S["EarningsEntryKind"]["enum"] = S["EarningsEntryKind"]["enum"] + ["cleaning_fee"]
S["EarningsEntryKind"]["description"] += " " + _V + _CC["money"]
