# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.234 (small rest, owner 2026-12-22):
# a card debt under Stripe's smallest charge is written off by 'system:under_minimum'; sums of written off debts. Additive.
_ER234 = C["debtWallet"]["erasedRider"]
_V234 = "v0.18.234 (contract.json#debtWallet.erasedRider.writtenOffSums): "
_CO234 = S["CardMoneyOverview"]["properties"]
_CO234["debts"]["items"]["properties"]["writtenOffBy"]["description"] = _V230E + "who wrote it off: 'system:erased_rider' or 'system:under_minimum' (v0.18.234: under Stripe's smallest charge, dropped by Movera); null for every other status."
assert "writtenOff" not in _CO234, "CardMoneyOverview.writtenOff exists before v0.18.234"
_CO234["writtenOff"] = arr(obj(OrderedDict([
    ("currency", s("The currency of the debts and of amount.")),
    ("reason", s("Why they were written off.", enum=["erased_rider", "under_minimum"])),
    ("count", i("How many debts.", minimum=1)),
    ("amount", ref("Money")),
]), ["currency", "reason", "count", "amount"]))
_CO234["writtenOff"]["description"] = _V234 + _ER234["writtenOffSums"]
