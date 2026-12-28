# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). The language the app shows
# (contract.json#noticeLanguage.appLanguage): one field on the profile save and its answer, and the setup a saved card belongs to.
_AL = C["noticeLanguage"]["appLanguage"]
for _n in ("Rider", "Driver"):
    assert "appLanguage" not in S[_n]["properties"]
    S[_n]["properties"]["appLanguage"] = {"type": ["string", "null"], "enum": [*_AL["values"], None],
        "description": "contract.json#noticeLanguage.appLanguage: the language the person's app shows, as it last reported it. " + _AL["answer"]}
    _u = S[_n + "ProfileUpdate"]
    assert _u["required"] == ["expectedVersion"] and "anyOf" not in _u
    _u["properties"]["appLanguage"] = {"type": "string",
        "description": "contract.json#noticeLanguage.appLanguage: the language the app shows, sv, fr or en. " + _AL["otherValue"] + " " + _AL["report"]}
    del _u["required"]
    _u["anyOf"] = [{"required": ["expectedVersion"]}, {"required": ["appLanguage"], "maxProperties": 1}]
assert "setupIntentId" not in S["SaveCardRequest"]["properties"]
S["SaveCardRequest"]["properties"]["setupIntentId"] = {"type": "string", "maxLength": 200,
    "description": "Optional (contract.json#cardPayments.consentStored): the setup this card was added with. " + C["cardPayments"]["consentStored"]}
