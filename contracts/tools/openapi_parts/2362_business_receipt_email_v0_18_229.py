# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.229 (P2b payment screens D-5,
# owner 2026-12-15 pictures 9a-9g; 9g change rule owner 2026-12-16 option a): a Business rider's work e-mail for the
# receipts of business rides (contract.json#businessReceiptEmail). Additive: three rider routes and one admin read.
# 2350 is P2's part of v0.18.227; 2360 is P3's part of v0.18.228; released with v0.18.229.
_BRE = C["businessReceiptEmail"]
_N227B = _BRE["numbers"]
_V227B = "v0.18.229 (contract.json#businessReceiptEmail): "
for _p227b in ("/rider/business-receipt-email", "/rider/business-receipt-email/start", "/rider/business-receipt-email/verify", "/admin/riders/{riderId}/business-receipt-email"):
    assert _p227b not in PATHS, _p227b + " exists before v0.18.229"
assert "WorkEmailState" not in S and "WorkEmailStart" not in S
_EMAIL227B = s("Trimmed and lower-cased by the server; at most " + str(_N227B["maxLength"]) + " characters.", maxLength=_N227B["maxLength"])
S["VerifiedWorkEmail"] = obj(OrderedDict([("email", _EMAIL227B), ("verifiedAt", ref("Timestamp"))]), ["email", "verifiedAt"],
                             _V227B + "the address the business receipts go to now.", addl=False)
S["PendingWorkEmail"] = obj(OrderedDict([
    ("challengeId", ref("Id")),
    ("email", _EMAIL227B),
    ("expiresAt", ref("Timestamp")),
    ("resendAt", {"allOf": [ref("Timestamp")], "description": "From this moment Resend works (" + str(_N227B["resendAfterSeconds"]) + " s after the code was asked)."}),
]), ["challengeId", "email", "expiresAt", "resendAt"], _V227B + "the newest code still open.", addl=False)
S["WorkEmailState"] = obj(OrderedDict([
    ("verified", {"oneOf": [ref("VerifiedWorkEmail"), {"type": "null"}]}),
    ("pending", {"oneOf": [ref("PendingWorkEmail"), {"type": "null"}]}),
]), ["verified", "pending"], _V227B + _BRE["read"], addl=False)
S["WorkEmailStartCommand"] = obj({"email": s("The typed address (trimmed and lower-cased by the server).", maxLength=_N227B["maxLength"] + 50)}, ["email"],
                                 _V227B + "also Resend and a new address.", addl=False)
S["WorkEmailStart"] = obj(OrderedDict([
    ("challengeId", ref("Id")),
    ("expiresAt", {"allOf": [ref("Timestamp")], "description": str(_N227B["expiresSeconds"]) + " s after the start."}),
    ("resendAt", {"allOf": [ref("Timestamp")], "description": str(_N227B["resendAfterSeconds"]) + " s after the start."}),
    ("delivery", s("Never 'sent' unless the e-mail provider accepted it (contract.json#emailVerified.delivery).", enum=["sent", "pending_provider"])),
]), ["challengeId", "expiresAt", "resendAt", "delivery"], _V227B + _BRE["start"], addl=False)
S["WorkEmailVerifyCommand"] = obj(OrderedDict([
    ("challengeId", ref("Id")),
    ("code", s("The " + str(_N227B["codeLength"]) + " digits from the e-mail; anything else is a wrong try.", maxLength=12)),
]), ["challengeId", "code"], _V227B + _BRE["verify"], addl=False)
S["AdminWorkEmail"] = obj(OrderedDict([
    ("riderId", ref("Id")),
    ("status", s(enum=["none", "verified"])),
    ("email", {"oneOf": [s("Masked like the rider's own e-mail unless the admin may see sensitive rider data."), {"type": "null"}]}),
    ("verifiedAt", {"oneOf": [ref("Timestamp"), {"type": "null"}]}),
    ("sensitiveMasked", {"type": "boolean", "enum": [True], "description": "Present (true) when email is masked."}),
]), ["riderId", "status", "email", "verifiedAt"], _V227B + _BRE["admin"], addl=False)
_DESC227B = " " + _BRE["numbers"]["note"] + " " + _BRE["change"] + " " + _BRE["privacy"]
op("get", "/rider/business-receipt-email", "getRiderWorkEmail", "The rider's work e-mail for business receipts", ["rider"], "Rider · Payments",
   ok=(200, "WorkEmailState"), read_only=True, desc=_V227B + _BRE["note"] + " " + _BRE["read"])
op("post", "/rider/business-receipt-email/start", "startRiderWorkEmail", "Send a code to the work e-mail (also Resend and a new address)", ["rider"], "Rider · Payments",
   body="WorkEmailStartCommand", ok=(202, "WorkEmailStart"), desc=_V227B + _BRE["start"] + _DESC227B)
op("post", "/rider/business-receipt-email/verify", "verifyRiderWorkEmail", "Make the work e-mail the verified one with its code", ["rider"], "Rider · Payments",
   body="WorkEmailVerifyCommand", ok=(200, "VerifiedWorkEmail"), desc=_V227B + _BRE["verify"] + " " + _BRE["change"])
op("get", "/admin/riders/{riderId}/business-receipt-email", "adminRiderWorkEmail", "A rider's work e-mail (read only)", ["admin"], "Admin · Riders",
   params=[pref("RiderId")], ok=(200, "AdminWorkEmail"), read_only=True, permission="riders.read", desc=_V227B + _BRE["admin"])
