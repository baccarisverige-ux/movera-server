# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.361 (job TEN OF TEN,
# contract.json#cancelFreeAnyTime.keepWaitingStop): Cancel free is refused when a cancel fee would apply. Words only: the
# description of keep-waiting and of the search step take their text from contract.json.
_KW361 = PATHS["/trips/{tripId}/keep-waiting"]["post"]
assert "409" in _KW361["responses"] and _KW361["description"].count("v0.18.361: when a cancel fee would apply") == 2, "keep-waiting says the refusal"
