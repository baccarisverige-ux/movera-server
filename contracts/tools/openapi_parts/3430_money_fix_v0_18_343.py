# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.343 (money check of 2026-12-29):
# FixedRoute.fromPlace / toPlace (pricing.fixedRoutePlaces), KpiDay.cardLosses (kpis.money.cardLosses), and the new refusals
# on the calls they change (completePreview.cashCount, priceDisplay.payoutSummary.markPaidBelowZero,
# promotions.vouchers.createStopped, onTrip.routeChange.acceptAfterFareMoved, bookLater.rider.changeInsideFee,
# debtModel.feeRoom). Additive; X-Api-Version 0.5.
_V343 = "v0.18.343: "
for _k in ("fromPlace", "toPlace"):
    assert _k not in S["FixedRoute"]["properties"], _k
    S["FixedRoute"]["properties"][_k] = obj(OrderedDict([
        ("lat", n(minimum=-90, maximum=90)),
        ("lng", n(minimum=-180, maximum=180)),
        ("radiusMeters", i(minimum=50, maximum=5000)),
    ]), ["lat", "lng", "radiusMeters"], _V343 + ("Where the ride starts. " if _k == "fromPlace" else "Where the ride ends. ") + C["pricing"]["fixedRoutePlaces"], addl=False)
assert "cardLosses" not in S["KpiDay"]["properties"]
S["KpiDay"]["properties"]["cardLosses"] = i(_V343 + C["kpis"]["money"]["cardLosses"])
S["FeeRule"]["description"] = S["FeeRule"].get("description", "") + " " + _V343 + C["debtModel"]["feeRoom"]
for _m, _p, _t in (
    ("post", "/trips/{tripId}/complete", C["completePreview"]["cashCount"]),
    ("post", "/admin/payouts/{payoutId}/paid", C["priceDisplay"]["payoutSummary"]["markPaidBelowZero"]),
    ("post", "/admin/vouchers", C["promotions"]["vouchers"]["createStopped"]),
    ("post", "/trips/{tripId}/route-change/accept", C["onTrip"]["routeChange"]["acceptAfterFareMoved"]),
    ("post", "/trips/{tripId}/reschedule", C["bookLater"]["rider"]["changeInsideFee"]),
    ("post", "/admin/trips/{tripId}/refund", C["cardPayments"]["refundRealMoneyCap"] + " " + C["finish"]["refund"]["carriedFee"]),
):
    _o = PATHS[_p][_m]
    _o["description"] = (_o.get("description", "") + " " + _t).strip()
