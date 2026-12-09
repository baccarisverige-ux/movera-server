# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.209 (Lane B job 1, pay-in-car
# Movera credit ledger): FareLine.paidBy on the discount line, CountryRules.moveraCredit { enabled } (per country, default
# false), earnings kind movera_credit (PayoutLine, EarningsEntryKind), CompletePreview / TripProjection.moveraCredit,
# EarningsPeriod.moveraCredit, DriverIncomeTotals.moveraCredit and KpiDay.promotionCost (contract.json#moveraCredit).
_MC = C["moveraCredit"]
_V209 = "v0.18.209 (contract.json#moveraCredit): "
assert "paidBy" not in S["FareLine"]["properties"] and "moveraCredit" not in S["CountryRules"]["properties"]
for _n in ("CompletePreview", "TripProjection", "EarningsPeriod", "DriverIncomeTotals"):
    assert "moveraCredit" not in S[_n]["properties"], _n
assert "promotionCost" not in S["KpiDay"]["properties"] and "EarningsEntryKind" not in S
S["FareLine"]["properties"]["paidBy"] = s(_V209 + "discount line only; absent = rider (today's meaning). " + _MC["source"], enum=["movera", "rider"])
S["CountryRules"]["properties"]["moveraCredit"] = obj(OrderedDict([
    ("enabled", {**b(_V209 + _MC["switch"]["gates"]), "default": C["configDefaults"]["moveraCredit"]["enabled"]}),
]), ["enabled"], _V209 + "settings key " + _MC["switch"]["key"] + ". " + _MC["switch"]["where"] + " " + _MC["switch"]["accountant"], addl=False)
S["EarningsEntryKind"] = s(_V209 + "the kinds of a driver's earnings entries (the single money base). " + _MC["write"], enum=_MC["earningsKinds"])
_PLC = S["PayoutLine"]["properties"]["code"]
assert _PLC["enum"] == C["payouts"]["lines"] and "movera_credit" in _PLC["enum"]
_PLC["description"] += " " + _V209 + _MC["payoutLine"]
S["CompletePreview"]["properties"]["moveraCredit"] = money(_V209 + "pay-in-car only, absent when 0. " + _MC["cashDue"] + " " + _MC["fixedAtStart"])
S["TripProjection"]["properties"]["moveraCredit"] = money(_V209 + "driver, rider and admin views; absent = no credit. " + _MC["views"])
S["TripProjection"]["properties"]["moveraCreditReversed"] = b(_V209 + "true once the credit was reversed (one opposite entry). " + _MC["reversal"])
S["EarningsPeriod"]["properties"]["moveraCredit"] = money(_V209 + _MC["earnings"])
S["DriverIncomeTotals"]["properties"]["moveraCredit"] = money(_V209 + _MC["dac7"])
S["KpiDay"]["properties"]["promotionCost"] = i(_V209 + C["kpis"]["money"]["promotionCost"])
