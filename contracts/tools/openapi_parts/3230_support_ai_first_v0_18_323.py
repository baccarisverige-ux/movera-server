# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.323 (owner 2026-12-25): in the
# support chat an AI answers first, a person after. Additive; nothing removed; off until a Super admin switches it on.
_AI = C["supportDesk"]["aiFirst"]
_V323 = "v0.18.323 (contract.json#supportDesk.aiFirst): "
_T = S["SupportTicket"]["properties"]
assert "aiState" not in _T, "SupportTicket.aiState exists before v0.18.323"
_T["aiState"] = s(_V323 + _AI["state"], enum=["thinking", "talking", "asked", "offered", "handed", "solved"])
_T["handedAt"] = {"allOf": [ref("Timestamp")], "description": _V323 + "staff views only: when a person got it from the AI."}
_T["handedReason"] = s(_V323 + "staff views only: why a person got it.", enum=_AI["handedReasons"])
_count = lambda top, d: i(_V323 + d, minimum=1, maximum=top)
_usd = lambda top, d: {"type": "number", "exclusiveMinimum": 0, "maximum": top, "description": _V323 + d}
S["SupportAiLimits"] = obj(OrderedDict([
    ("answersPerTicket", _count(50, "answers of the AI in one conversation.")),
    ("answersPerPersonDay", _count(1000, "answers to one person in 24 hours.")),
    ("usdPerDay", _usd(1000, "the most one day costs, US dollars, UTC; not more than usdPerMonth.")),
    ("usdPerMonth", _usd(10000, "the most one month costs, US dollars, UTC.")),
    ("maxMessageChars", _count(5000, "a longer message of the person goes to a person.")),
    ("answerSeconds", _count(60, "after so long a person takes over.")),
    ("pauseAfterErrors", _count(100, "so many failed calls in a row pause the AI.")),
    ("pauseMinutes", _count(1440, "for so long.")),
]), ["answersPerTicket", "answersPerPersonDay", "usdPerDay", "usdPerMonth", "maxMessageChars", "answerSeconds", "pauseAfterErrors", "pauseMinutes"], _V323 + _AI["limits"])
_COUNTRIES = {**obj(OrderedDict([(_c, b()) for _c in ("SE", "FR", "TN")]), ["SE", "FR", "TN"], _V323 + "the switch of each country."), "additionalProperties": False}
_MODEL = {"type": ["string", "null"], "maxLength": 80, "description": _V323 + "one of models; null = not chosen."}
_LIMITS = nullable("SupportAiLimits")
_PERSON = [("person", s(enum=["rider", "driver"])), ("personId", s(_V323 + "the account's own id, never a phone number.", minLength=1, maxLength=64))]
S["SupportAiSettingsUpdate"] = obj(OrderedDict([("expectedRev", i(minimum=0)), ("countries", _COUNTRIES), ("model", _MODEL), ("limits", _LIMITS)]), ["expectedRev", "countries", "model", "limits"], _V323 + _AI["settings"])
S["SupportAiTester"] = obj(OrderedDict(_PERSON), ["person", "personId"], _V323 + "a person the AI answers also while his country is off.")
S["SupportAiSettings"] = obj(OrderedDict([
    ("rev", i(minimum=0)), ("countries", _COUNTRIES), ("model", _MODEL), ("limits", _LIMITS),
    ("ready", b(_V323 + "nothing is missing: a country can be switched on.")),
    ("missing", arr(s(enum=["key", "danger_words", "model", "limits"]))),
    ("models", arr(s(), description=_V323 + "the models that can be chosen.")),
    ("testers", arr(obj(OrderedDict([*_PERSON, ("addedBy", s()), ("addedAt", ref("Timestamp"))]), ["person", "personId", "addedBy", "addedAt"]))),
]), ["rev", "countries", "model", "limits", "ready", "missing", "models", "testers"], _V323 + _AI["settings"])
_ST = dict(actors=["admin"], tag="Admin \u00b7 Support", ok=(200, "SupportAiSettings"), permission="settings.edit", desc=_V323 + _AI["settings"])
op("get", "/admin/support/ai", "adminGetSupportAi", "The AI of the support chat", **_ST)
op("put", "/admin/support/ai", "adminPutSupportAi", "Save the AI of the support chat", body="SupportAiSettingsUpdate", mutation=True, **_ST)
op("post", "/admin/support/ai/testers", "adminAddSupportAiTester", "Put a person on the AI's test list", body="SupportAiTester", mutation=True, **_ST)
op("post", "/admin/support/ai/testers/remove", "adminRemoveSupportAiTester", "Take a person off the AI's test list", body="SupportAiTester", mutation=True, **_ST)
_AU323 = S["TicketMessage"]["properties"]["auto"]
_AU323["enum"] = list(_AU323["enum"]) + ["ai", "ai_handed", "emergency"]
_AU323["description"] += " " + _V323 + _AI["messages"]
assert "supportAi" not in S["SupportTopics"]["properties"]
S["SupportTopics"]["properties"]["supportAi"] = obj(OrderedDict([("answersFirst", {"type": "boolean", "enum": [True]}), ("name", s("The name to show: Orbit (v0.18.345; before: Movera AI assistant)."))]), ["answersFirst", "name"], _V323 + _AI["beforeWriting"])
