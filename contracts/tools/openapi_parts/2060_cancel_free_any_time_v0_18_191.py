# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.191 (owner 2026-11-30 "Yes, fix
# both", "Also can show at any Time when try to cancel"): keep-waiting stop is always the free cancel while searching, and
# the optional { context: cancel_sheet } body of upgrade-quote (contract.json#cancelFreeAnyTime).
_CF = C["cancelFreeAnyTime"]
_V191 = "v0.18.191 (contract.json#cancelFreeAnyTime): "
assert "UpgradeQuoteRequest" not in S, "UpgradeQuoteRequest exists before v0.18.191"
S["UpgradeQuoteRequest"] = obj(OrderedDict([("context", s("cancel_sheet = asked from the cancel sheet: the offer at any time while searching.", enum=["cancel_sheet"]))]),
                               (), _V191 + _CF["upgradeAnyTime"], addl=False)
_UQ = PATHS["/trips/{tripId}/upgrade-quote"]["post"]
_UQ["requestBody"] = {"required": False, "content": {"application/json": {"schema": ref("UpgradeQuoteRequest")}}}
_UQ["description"] += " " + _V191 + _CF["upgradeAnyTime"]
PATHS["/trips/{tripId}/keep-waiting"]["post"]["description"] += " " + _V191 + _CF["keepWaitingStop"]
