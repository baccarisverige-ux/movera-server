# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.222 (PICKUP-LOCK): a pin moved on
# the confirm sheet within PricingDocument.pickupLock.meters of the first quoted pickup, in the same price area, never costs
# more than the first price and costs less when the fresh price is lower: QuoteRequest.lockFromQuoteId, Quote.priceLock
# { result kept | lowered }, PricingDocument.pickupLock; the quote rules of POST /trips written down (contract.json#pickupLock).
_PL = C["pickupLock"]
_QR = _PL["quoteRules"]
_RG = _PL["meterRange"]
_V222 = "v0.18.222 (contract.json#pickupLock): "
assert "lockFromQuoteId" not in S["QuoteRequest"]["properties"] and "priceLock" not in S["Quote"]["properties"]
assert "pickupLock" not in S["PricingDocument"]["properties"] and "PriceLock" not in S
S["QuoteRequest"]["properties"]["lockFromQuoteId"] = {"allOf": [ref("Id")], "description": _V222 + _PL["request"] + " " + _PL["root"] + " " + _PL["notLocked"]}
S["PriceLock"] = obj(OrderedDict([
    ("rootQuoteId", ref("Id")),
    ("meters", i("Straight-line distance from the root quote's pickup, whole metres.", minimum=0, maximum=_RG["max"])),
    ("maxMeters", i("The radius that applied (the root's pricing document).", minimum=1, maximum=_RG["max"])),
    ("result", s("kept: " + _PL["kept"] + " lowered: " + _PL["lowered"], enum=["kept", "lowered"])),
]), ["rootQuoteId", "meters", "maxMeters", "result"], _V222 + _PL["priceLockShape"] + " " + _PL["compare"] + " " + _PL["lowerPrice"], addl=False)
S["Quote"]["properties"]["priceLock"] = {"allOf": [ref("PriceLock")], "description": _V222 + "present only on a category where the lock conditions held. " + " ".join(_PL["conditions"]) + " " + _PL["priceArea"] + " " + _PL["promotion"]}
S["PricingDocument"]["properties"]["pickupLock"] = obj(OrderedDict([
    ("meters", {**i(_V222 + f"{_RG['min']} to {_RG['max']}, default {_RG['default']}; 0 = off (today exactly).", minimum=_RG["min"], maximum=_RG["max"]), "default": _RG["default"]}),
    ("source", {**s(_V222 + "served on GET /admin/config/pricing only: own | standard | default (pickupLock.adminRead); never stored, dropped from a PUT.", enum=_PL["radius"]["order"]), "readOnly": True}),
]), ["meters"], _V222 + _PL["setting"] + " " + _PL["radius"]["rule"] + " " + _PL["radius"]["useStandard"] + " " + _PL["admin"] + " " + _PL["adminRead"], addl=False)
_QO = PATHS["/quotes"]["post"]
_QO["description"] = (_QO.get("description", "") + " " + _V222 + _PL["request"] + " " + _PL["routing"] + " " + _PL["notLocked"] + " " + _QR["lifetime"]).strip()
_TO = PATHS["/trips"]["post"]
_TO["description"] = (_TO.get("description", "") + " " + _V222 + _QR["exactMatch"] + " " + _QR["order"] + " Reasons: " + "; ".join(k + " = " + v for k, v in _QR["reasons"].items()) + " " + _PL["booking"]).strip()
# Amended 2026-12-14 (owner order: a 300 m circle on Set pickup, no new price and no Google call inside it):
# Quote.pickupLockMeters (the quote's circle) and POST /trips books the same quote at a pin moved within it.
_CI = _PL["circle"]
assert "pickupLockMeters" not in S["Quote"]["properties"]
S["Quote"]["properties"]["pickupLockMeters"] = i(_V222 + _CI["quoteField"] + " " + _CI["riderApp"], minimum=_RG["min"], maximum=_RG["max"])
_TO["description"] = (_TO["description"] + " v0.18.222 (contract.json#pickupLock.circle, owner 2026-12-14): " + _CI["booking"]).strip()
