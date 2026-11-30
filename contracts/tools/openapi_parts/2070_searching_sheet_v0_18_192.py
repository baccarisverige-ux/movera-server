# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.192 (owner 2026-11-30 "Ok so
# now build"): the rider searching sheet v2 settings, RiderAppConfig.searchingSheet (contract.json#searchingSheet).
_SS = C["searchingSheet"]
_SD = C["configDefaults"]["searchingSheet"]
_V192 = "v0.18.192 (contract.json#searchingSheet): "
assert "SearchingSheetSettings" not in S and "searchingSheet" not in S["RiderAppConfig"]["properties"]
_IMG = {"oneOf": [{"type": "string", "maxLength": 400000, "pattern": "^(https://|data:image/(jpeg|png|webp);base64,)"}, {"type": "null"}],
        "description": _SS["image"]}
def _lang(mx, d):
    return obj(OrderedDict([(k, s(maxLength=mx, minLength=1)) for k in ("sv", "fr", "en")]), (), d, addl=False)
S["SearchingSheetCard"] = obj(OrderedDict([
    ("id", s(enum=["safety", "payment", "places", "game"])),
    ("on", b()),
    ("image", _IMG),
    ("title", _lang(80, "Card title per language.")),
    ("text", _lang(160, "Card text per language.")),
    ("button", _lang(30, "Button label per language.")),
]), ["id"], _V192 + _SS["stack"], addl=False)
S["SearchingSheetSettings"] = obj(OrderedDict([
    ("autoAdvanceSeconds", i("0 = no auto-advance; else 3-60 (one round, then it stops on the first card).", minimum=0, maximum=60, default=_SD["autoAdvanceSeconds"])),
    ("gameOn", {**b("Movera Park game card shown."), "default": _SD["gameOn"]}),
    ("popupImage", _IMG),
    ("cards", arr(ref("SearchingSheetCard"), maxItems=4)),
]), (), _V192 + _SS["setting"] + " " + _SS["server"], addl=False)
S["RiderAppConfig"]["properties"]["searchingSheet"] = ref("SearchingSheetSettings")
