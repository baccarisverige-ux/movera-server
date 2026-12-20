# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.230 L-ERASED-DEBT-WRITEOFF (owner
# answer A; owner 2026-12-19 "14 days (Recommended)", "Build now (Recommended)"): a card debt of an erased rider finishes its
# daily tries, then the server writes it off (status written_off, contract.json#debtWallet.erasedRider). Additive: the status
# enums gain written_off through debtWallet.statuses (part 2360); the admin row gains two optional fields; nothing removed.
_ER = C["debtWallet"]["erasedRider"]
_V230E = "v0.18.230 (contract.json#debtWallet.erasedRider): "
assert "written_off" in C["debtWallet"]["statuses"] and "written_off" in S["CardDebt"]["properties"]["status"]["enum"]
_DI230 = S["CardMoneyOverview"]["properties"]["debts"]["items"]
for _f in ("writtenOffAt", "writtenOffBy"):
    assert _f not in _DI230["properties"], "CardMoneyOverview.debts[]." + _f + " exists before v0.18.230"
_DI230["properties"]["writtenOffAt"] = {"oneOf": [ref("Timestamp"), {"type": "null"}], "description": _V230E + "when the server wrote the debt off; null for every other status."}
_DI230["properties"]["writtenOffBy"] = {"type": ["string", "null"], "description": _V230E + "who wrote it off: 'system:erased_rider'; null for every other status."}
_DI230["properties"]["status"]["description"] = _V230E + "written_off = written off by the server for an erased rider (read only, no dispute button). " + _ER["adminView"]
S["CardDebt"]["properties"]["status"]["description"] += " " + _V230E + "written_off (debtWallet.erasedRider) is never sent to the rider: " + _ER["rider"]
S["WalletCardDebt"]["properties"]["total"]["description"] += " " + _V230E + "a written_off debt is neither counted nor listed."
S["CardMoneyOverview"]["description"] += " " + _V230E + _ER["when"] + " " + _ER["notWrittenOff"]
PATHS["/admin/payments/card"]["get"]["description"] += " " + _V230E + _ER["adminView"]
PATHS["/rider/card-debts"]["get"]["description"] += " " + _V230E + _ER["rider"]
PATHS["/admin/payments/card-debts/{tripId}/dispute"]["post"]["description"] += " " + _V230E + "a written_off debt answers 409 card_debt_not_open."
PATHS["/rider/card-debts/{tripId}/pay"]["post"]["description"] += " " + _V230E + "a written_off debt answers 409 card_debt_not_open."
# Fable F1 (review of daa6e01e): the admin trip read / admin receipt card box carries the RAW debt status, so its enum gains
# disputed (sent since v0.18.228, missing in the enum) and written_off. Additive: appended, nothing removed.
_CPD230 = S["CardPaymentState"]["properties"]["debt"]["oneOf"][0]["properties"]["status"]
assert _CPD230["enum"] == ["open", "next_payment", "paid", "waived"], "CardPaymentState.debt.status before v0.18.230"
_CPD230["enum"] = _CPD230["enum"] + ["disputed", "written_off"]
_CPD230["description"] = _V230E + "the raw debt status (debtWallet.statuses); disputed and written_off added in v0.18.230. " + _ER["adminView"]
