# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.332: money leaves only while the
# bank of the one who is paid is approved, and staff approve it in two steps (contract.json#driverBankDetails.approvedBank, .review).
_BA = C["driverBankDetails"]["approvedBank"]
_BR = C["driverBankDetails"]["review"]
_V332 = "v0.18.332 (contract.json#driverBankDetails"
_STATE = s(_BR["state"], enum=["none", "statement_missing", "in_review", "refused", "approved"])
_STMT = s("The newest statement file: none = not sent; clear = step 1 done, not approved; approved = approved together with the bank.", enum=["none", "in_review", "clear", "rejected", "approved"])
_LAST4 = s("Last 4 characters of the account number or IBAN; absent = no details typed.", pattern="^[0-9A-Z]{4}$")
_o = PATHS["/admin/payouts/{payoutId}/paid"]["post"]
_o["description"] = _o.get("description", "") + " " + _V332 + ".approvedBank): " + _BA["markPaidByHand"]
for _p in ("/driver/payouts", "/driver/payouts/week", "/driver/payout-account"):
    _o = PATHS[_p]["get"]
    _o["description"] = _o.get("description", "") + " " + _V332 + ".approvedBank): " + _BA["payoutDay"]
# The driver's own read: the state and the top number.
S["DriverBankDetails"]["properties"]["state"] = dict(_STATE)
S["DriverBankDetails"]["properties"]["waitingPayouts"] = {**arr(ref("Money")), "minItems": 1, "description": _V332 + ".review.waitingPayouts): " + _BR["waitingPayouts"]}
S["DriverBankDetailsAdmin"]["properties"]["state"] = dict(_STATE)
S["BankDetailsReveal"]["properties"]["state"] = dict(_STATE)
# Staff views.
S["AdminBankReview"] = obj(OrderedDict([("state", _STATE), ("statement", _STMT), ("last4", _LAST4)]), ["state", "statement"], _V332 + ".review.adminViews): " + _BR["adminViews"], addl=False)
for _n in ("Driver", "Payout", "Document"):
    assert "bankReview" not in S[_n]["properties"], _n
    S[_n]["properties"]["bankReview"] = {"allOf": [ref("AdminBankReview")], "description": "Admin view only. " + _V332 + ".review.adminViews)."}
S["BankReviewWindow"] = obj(OrderedDict([
    ("state", _STATE),
    ("statement", {"oneOf": [obj(OrderedDict([("documentId", ref("Id")), ("status", s(enum=["in_review", "clear", "rejected", "approved"])), ("version", i(minimum=1)), ("uploadedAt", ref("Timestamp"))]), ["documentId", "status", "version"], addl=False), {"type": "null"}]}),
    ("bank", {"oneOf": [obj(OrderedDict([
        ("bankId", ref("Id")), ("kind", s(enum=["se", "iban"])), ("holderName", s(maxLength=120)),
        ("se", obj(OrderedDict([("clearingNumber", s()), ("accountNumber", s())]), ["clearingNumber", "accountNumber"], addl=False)),
        ("iban", obj(OrderedDict([("iban", s()), ("bic", s())]), ["iban"], addl=False)),
        ("bankName", s(maxLength=120)), ("changedAt", ref("Timestamp"))]), ["bankId", "kind", "holderName", "changedAt"], addl=False), {"type": "null"}]}),
    ("decision", obj(OrderedDict([("decision", s(enum=["approved", "rejected"])), ("at", ref("Timestamp")), ("by", s("The staff member's name.")), ("note", s("For staff only.", maxLength=1000))]), ["decision", "at"], "The last decision on exactly this bank and this statement; absent = none.", addl=False)),
]), ["state", "statement", "bank"], _V332 + ".review.window): " + _BR["window"], addl=False)
_c = S["AdminBankReviewCommand"]
_c["description"] += " " + _V332 + ".review.step2): " + _BR["step2"]
_c["properties"]["documentId"] = {"allOf": [ref("Id")], "description": "BankReviewWindow.statement.documentId as it was seen."}
_c["properties"]["documentVersion"] = i("BankReviewWindow.statement.version as it was seen.", minimum=1)
_c["properties"]["bankId"] = {"allOf": [ref("Id")], "description": "BankReviewWindow.bank.bankId as it was seen."}
_o = PATHS["/admin/drivers/{driverId}/bank/review"]["post"]
_o["description"] = _o.get("description", "") + " " + _V332 + ".review.step2): " + _BR["step2"]
_d = S["DocumentReviewCommand"]["properties"]["decision"]
assert _d["enum"] == ["approved", "rejected"], _d["enum"]
_d["enum"] = ["approved", "rejected", "clear"]
_d["description"] = (_d.get("description", "") + " v0.18.332: clear only for the type bank_statement (contract.json#driverBankDetails.review.step1).").strip()
_o = PATHS["/admin/documents/{documentId}/review"]["post"]
_o["description"] = _o.get("description", "") + " " + _V332 + ".review.step1): " + _BR["step1"]
op("get", "/admin/drivers/{driverId}/bank-details/review", "adminGetBankReview", "The bank statement and the typed bank details, to compare", ["admin"], "Admin · People",
   params=[pref("DriverId")], ok=(200, "BankReviewWindow"), permission="documents.approve", desc=_V332 + ".review.window): " + _BR["window"])
S["BankReviewPage"] = obj(OrderedDict([
    ("items", arr(obj(OrderedDict([("driverId", ref("Id")), ("name", s()), ("country", s(pattern="^[A-Z]{2}$")), ("state", _STATE), ("statement", _STMT), ("waitingSince", ref("Timestamp")), ("last4", _LAST4)]), ["driverId", "name", "state", "statement"], addl=False))),
    ("counts", obj(OrderedDict([(k, i(minimum=0)) for k in ("waiting", "approved", "notApproved", "rejected", "all")]), ["waiting", "approved", "notApproved", "rejected", "all"], "The same on every page, whatever the filter.", addl=False)),
    ("nextCursor", {"type": ["string", "null"]}),
]), ["items", "counts", "nextCursor"], _V332 + ".review.list): " + _BR["list"], addl=False)
op("get", "/admin/bank-reviews", "adminListBankReviews", "Banks to check: the list and its counts", ["admin"], "Admin · People",
   params=[pref("Cursor"), pref("Limit"), {"name": "filter", "in": "query", "schema": {"type": "string", "enum": ["waiting", "approved", "not_approved", "rejected", "all"], "default": "waiting"}},
           pref("ListZoneId")],
   ok=(200, "BankReviewPage"), permission="documents.approve", desc=_V332 + ".review.list): " + _BR["list"])
