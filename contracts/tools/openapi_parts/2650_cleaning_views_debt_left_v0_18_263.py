# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.263: cleaning money on its own lines
# (contract.json#cleaningClaims.payoutViews). Only added.
_PB = S["PayoutBreakdown"]["properties"]
assert "cleaningFee" not in _PB
_PB["cleaningFee"] = {"allOf": [ref("Money")], "description": "v0.18.263, optional, only when not 0: the payout's cleaning_fee earnings entries (= PayoutLine cleaning_fee); they are not in rides nor in ridesAndTips."}
_PB["rides"]["description"] += " v0.18.263: without the cleaning_fee entries (PayoutBreakdown.cleaningFee)."
_DI = S["DriverIncomeTotals"]["properties"]
assert "cleaningFees" not in _DI
_DI["cleaningFees"] = {"allOf": [ref("Money")], "description": "v0.18.263, optional, only when not 0: the row's cleaning_fee entries; part of netEarnings; not a CSV column."}
_DI["netEarnings"]["description"] += " v0.18.263: the cleaning_fee entries are part of it (DriverIncomeTotals.cleaningFees)."
# v0.18.263 (Q81): what is still owed after a debt payment (contract.json#debtModel.debtLeft).
assert "debtLeft" not in S["WalletEntry"]["properties"]
S["WalletEntry"]["properties"]["debtLeft"] = {"allOf": [ref("Money")], "description": "v0.18.263, optional, only on kinds debt_paid and card_debt_paid: " + C["debtModel"]["debtLeft"]}
