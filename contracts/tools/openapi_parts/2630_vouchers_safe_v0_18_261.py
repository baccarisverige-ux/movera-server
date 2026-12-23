# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.261: voucher codes over the
# second-approval maximum wait for a second admin; pause, resume and end a code (contract.json#promotions.vouchers.secondApproval,
# .stop); the pairs report shows the wallet part and a same-person sign (contract.json#moveraCredit.pairsSamePerson). Only added.
_VV = C["promotions"]["vouchers"]
_PS = C["moveraCredit"]["pairsSamePerson"]
_V = "v0.18.261: "
assert "approvalAware" not in S["VoucherCreate"]["properties"] and "VoucherStepCommand" not in S
S["VoucherCreate"]["properties"]["approvalAware"] = b(_V + C["adminApproval"]["partB"]["aware"])
S["VoucherCreate"]["properties"]["secondFactor"] = {"allOf": [ref("AdminSecondFactor")], "description": _V + "only for a single admin's own approval of a code over the maximum (adminApproval.selfApproval)."}
_vp = PATHS["/admin/vouchers"]["post"]
_vp["description"] += " " + _V + _VV["secondApproval"]
_vp["responses"]["202"] = {"description": _V + C["adminApproval"]["held"], "content": {"application/json": {"schema": ref("PendingApproval")}}}
S["VoucherStepCommand"] = obj({"expectedVersion": i(minimum=1)}, ["expectedVersion"], _V + _VV["stop"], addl=False)
S["VoucherEndCommand"] = obj(OrderedDict([("expectedVersion", i(minimum=1)), ("reason", s("Why the code ends.", minLength=3, maxLength=300))]),
                             ["expectedVersion", "reason"], _V + _VV["stop"], addl=False)
_VID = [{"name": "voucherId", "in": "path", "required": True, "schema": ref("Id")}]
for _verb, _body, _sum in (("pause", "VoucherStepCommand", "Pause a voucher code"), ("resume", "VoucherStepCommand", "Start a paused voucher code again"),
                           ("end", "VoucherEndCommand", "End a voucher code for good")):
    _o = op("post", "/admin/vouchers/{voucherId}/" + _verb, "adminVoucher" + _verb.title(), _sum, ["admin"], "Admin promotions", params=_VID,
            body=_body, ok=(200, "Voucher"), mutation=True, permission="riders.promotions.start", desc=_V + _VV["stop"])
    _o["responses"]["409"] = rref("Conflict")
_PR = S["CreditPairRow"]["properties"]
assert "walletPaid" not in _PR
_PR["walletPaid"] = {"allOf": [ref("Money")], "description": _V + "the whole wallet part of the pair's completed trips in the period."}
_PR["walletTrips"] = i(_V + "trips of the pair with a wallet part.", minimum=0)
_PR["samePerson"] = s(_V + "a sign that the rider and the driver are one person.", enum=["same_phone", "same_account", "same_device", "none"])
S["CreditPairRow"]["description"] += " " + _V + _PS
_cp = PATHS["/admin/finance/credit-pairs"]["get"]
_cp["parameters"].insert(1, {"name": "samePerson", "in": "query", "schema": {"type": "boolean"}, "description": _V + "true: every pair with a wallet-paid trip and a same-person sign, whatever the threshold."})
_cp["description"] += " " + _V + _PS
