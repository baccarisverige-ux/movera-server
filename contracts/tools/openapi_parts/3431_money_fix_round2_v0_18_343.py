# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.343 round 2 (owner 2026-12-29):
# voucher money rules (promotions.vouchers.moneyRules), plus and minus payouts set against each other
# (debtModel.driverOwesNetting: Payout.settledAgainstDebt), the bank Stripe confirmed in a Stripe-form zone
# (driverBankDetails.approvedBank.stripeZone). Additive; X-Api-Version 0.5.
_R2 = "v0.18.343 round 2: "
_MR = C["promotions"]["vouchers"]["moneyRules"]
assert "settledAgainstDebt" not in S["Payout"]["properties"]
S["Payout"]["properties"]["settledAgainstDebt"] = {"allOf": [ref("Money")], "description": _R2 + "admin view only, on a paid payout: the part of it that settled the driver's minus payouts (\"of which settled against debt\"). " + C["debtModel"]["driverOwesNetting"]["view"]}
_vp = PATHS["/admin/vouchers"]["post"]
_vp["x-permission"] = "finance.edit"
_vp["description"] += " " + _R2 + " ".join((_MR["note"], _MR["permission"], _MR["scope"], _MR["maxPerRiderNote"], _MR["secondAdminNote"], _MR["riderCountry"]))
for _verb in ("pause", "resume", "end"):
    _o = PATHS["/admin/vouchers/{voucherId}/" + _verb]["post"]
    _o["x-permission"] = "finance.edit"
    _o["description"] += " " + _R2 + _MR["permission"] + " " + _MR["status"]
_rp = PATHS["/rider/vouchers/redeem"]["post"]
_rp["description"] += " " + _R2 + _MR["riderCountry"]
_pp = PATHS["/admin/payouts/{payoutId}/paid"]["post"]
_pp["description"] += " " + _R2 + C["debtModel"]["driverOwesNetting"]["markPaid"]
