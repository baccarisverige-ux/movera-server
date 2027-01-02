# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.360 (job TEN OF TEN,
# contract.json#cancelFreeAnyTime.keepWaitingStop): Cancel free is refused when a cancel fee would apply. Words only: the
# description of keep-waiting and of the search step take their text from contract.json.
_KW360 = PATHS["/trips/{tripId}/keep-waiting"]["post"]
assert "409" in _KW360["responses"] and _KW360["description"].count("v0.18.360: when a cancel fee would apply") == 2, "keep-waiting says the refusal"
# What settle speaks for (contract.json#settleRequestKey.onlyFor, answerNull): words only, on the call of part 3590.
_SK360 = PATHS["/admin/request-keys/settle"]["post"]
_SK360["description"] += " " + C["settleRequestKey"]["onlyFor"] + " " + C["settleRequestKey"]["answerNull"]
