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
# Owner decisions (promotions batch 0): D4 wallet first, D6 weekly cap per driver + the rider-driver pairs report, D3/D7 noted
# for v0.18.214 (vouchers = fixed wallet credit only, after launch; not built here).
_V209D = "v0.18.209 (contract.json#moveraCredit, owner D4 / D6): "
_WC = _MC["weeklyCap"]
_PR = _MC["pairs"]
assert "/admin/finance/credit-pairs" not in PATHS and "CreditPairPage" not in S
S["CompletePreview"]["properties"]["moveraCredit"]["description"] += " " + _V209D + _MC["order"] + " " + _WC["apply"]
_CRM = S["CountryRules"]["properties"]["moveraCredit"]
_CRM["description"] += " " + _V209D + _WC["setting"] + " " + _PR["setting"]
_CRM["properties"]["weeklyCapPerDriver"] = {
    "description": _V209D + _WC["setting"] + " " + _WC["week"] + " " + _WC["counts"] + " " + _WC["apply"] + " Defaults " + ", ".join(
        f"{k} {v['amountMinor']} {v['currency']} minor" for k, v in _WC["defaults"].items()) + "; ranges " + ", ".join(
        f"{k} {v['minMinor']}-{v['maxMinor']}" for k, v in _WC["ranges"].items()) + " (minor units). " + _WC["defaultsNote"] + " " + _WC["error"],
    "oneOf": [ref("Money"), {"type": "null"}]}
_CRM["properties"]["pairTripsPerWeek"] = {**i(_V209D + _PR["setting"], minimum=_PR["min"], maximum=_PR["max"]), "default": _PR["default"]}
S["CreditPairRow"] = obj(OrderedDict([
    ("riderId", ref("Id")), ("driverId", ref("Id")),
    ("trips", i("Completed trips of the pair in the period.", minimum=0)),
    ("creditTrips", i("Of them, trips with a Movera credit.", minimum=0)),
    ("credit", money("Σ movera_credit entries of those trips (signed; reversals included).")),
    ("weeksOver", i("Payout weeks of the period with at least threshold trips together.", minimum=1)),
    ("firstAt", ref("Timestamp")), ("lastAt", ref("Timestamp")),
]), ["riderId", "driverId", "trips", "creditTrips", "credit", "weeksOver", "firstAt", "lastAt"], _V209D + "one rider-driver pair; ids, counts and Money only.", addl=False)
S["CreditPairPage"] = obj(OrderedDict([
    ("country", ref("CountryCode")), ("from", ref("Timestamp")), ("to", ref("Timestamp")),
    ("threshold", i(minimum=_PR["min"], maximum=_PR["max"])),
    ("items", arr(ref("CreditPairRow"))), ("nextCursor", s(maxLength=512)),
]), ["country", "from", "to", "threshold", "items"], _V209D + _PR["report"], addl=False)
op("get", "/admin/finance/credit-pairs", "adminGetCreditPairs", "Rider-driver pairs that ride together too often", ["admin"], "Admin · Finance",
   params=[{**q("country", ref("CountryCode"), "The country (in the admin's scope)."), "required": True}, pref("From"), pref("To"),
           q("minTrips", i("Threshold; default CountryRules.moveraCredit.pairTripsPerWeek.", minimum=_PR["min"], maximum=_PR["max"])),
           pref("Cursor"), pref("Limit")],
   ok=(200, "CreditPairPage"), permission="finance.read", read_only=True, desc=_V209D + _PR["report"])
# Owner 2026-12-11 (taximeter + receipt number; Fable build order A): the full fare keyed as a fixed price in the taximeter,
# split rider-in-car + "faktura/kredit Movera" (TripProjection / CompletePreview.taximeter, CountryRules.moveraCredit
# .taximeterLine); a running receipt number per country and year (Receipt / TripFinish / PayoutMoveraPart.receiptNumber);
# the Movera parts of a payout (Payout.moveraParts).
_TX = _MC["taximeter"]
_RN = _MC["receiptNumber"]
_PP = _MC["payoutParts"]
_V209T = "v0.18.209 (contract.json#moveraCredit.taximeter, owner 2026-12-11): "
_V209R = "v0.18.209 (contract.json#moveraCredit.receiptNumber, owner 2026-12-11): "
assert "Taximeter" not in S and "PayoutMoveraPart" not in S and "taximeterLine" not in _CRM["properties"]
for _n in ("TripProjection", "CompletePreview"):
    assert "taximeter" not in S[_n]["properties"], _n
for _n in ("Receipt", "TripFinish"):
    assert "receiptNumber" not in S[_n]["properties"], _n
assert "moveraParts" not in S["Payout"]["properties"]
_CRM["properties"]["taximeterLine"] = obj(OrderedDict([
    ("enabled", {**b(_V209T + _TX["setting"]["off"]), "default": C["configDefaults"]["moveraCredit"]["taximeterLine"]["enabled"]}),
]), ["enabled"], _V209T + "settings key " + _TX["setting"]["key"] + ". " + _TX["setting"]["where"] + " " + _TX["setting"]["needsCredit"] + " " + _TX["setting"]["fixedAtAccept"], addl=False)
S["Taximeter"] = obj(OrderedDict([
    ("fixedPrice", money("The full fare keyed in the taximeter as a fixed price (the trip's total).")),
    ("collectFromRider", money("What the rider pays in the car.")),
    ("moveraPart", money("The Movera part: \"faktura/kredit Movera\" (the Movera credit).")),
    ("final", b("false before boarding (the expected split, may still change), true from boarding.")),
    ("keyedPrice", money("From boarding: the fixed price the driver keyed before the trip (this ride's fare as shown just before boarding, stored on the trip); fixedPrice other than this = re-key (texts.rekey).")),
    ("earlierFee", money("An earlier trip's unpaid fee collected in cash OUTSIDE the taximeter (= CompletePreview.cashDueOutstandingFee); absent when 0.")),
]), ["fixedPrice", "collectFromRider", "moveraPart", "final"], _V209T + _TX["rule"] + " " + _TX["invariant"] + " " + _TX["earlierFee"] + " " + _TX["final"] + " " + _TX["routeChange"], addl=False)
S["TripProjection"]["properties"]["taximeter"] = {"allOf": [ref("Taximeter")], "description": _V209T + _TX["field"] + " " + _TX["setting"]["off"]}
S["CompletePreview"]["properties"]["taximeter"] = {"allOf": [ref("Taximeter")], "description": _V209T + _TX["completePreview"]}
_RNS = s(_V209R + _RN["format"] + " " + _RN["when"] + " " + _RN["gapFree"] + " " + _RN["older"], pattern=_RN["pattern"], maxLength=32)
S["Receipt"]["properties"]["receiptNumber"] = dict(_RNS)
S["TripFinish"]["properties"]["receiptNumber"] = dict(_RNS)
S["PayoutMoveraPart"] = obj(OrderedDict([
    ("tripId", ref("Id")),
    ("endedAt", ref("Timestamp")),
    ("receiptNumber", dict(_RNS)),
    ("amount", money("Signed: the credit (+) or its reversal (−).")),
]), ["tripId", "endedAt", "amount"], "v0.18.209 (contract.json#moveraCredit.payoutParts): one movera_credit entry of the payout.", addl=False)
S["Payout"]["properties"]["moveraParts"] = {**arr(ref("PayoutMoveraPart")), "description": "v0.18.209 (contract.json#moveraCredit.payoutParts): " + _PP["rule"] + " " + _PP["frozen"] + " " + _PP["csv"]}
