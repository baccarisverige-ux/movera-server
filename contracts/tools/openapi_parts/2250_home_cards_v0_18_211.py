# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.211 (Home cards, Lane C job 2:
# default cards, pictures first): admin /admin/home-cards* per country, the rider picture route and the optional
# RiderAppConfig.homeCards (contract.json#homeCards).
_HC = C["homeCards"]
_HL = _HC["limits"]
_HI = _HC["image"]
_V211 = "v0.18.211 (contract.json#homeCards): "
for _n in ("HomeCard", "HomeCardInput", "AdminHomeCard", "AdminHomeCards", "RiderHomeCards", "Localized40", "Localized80", "Localized20", "Localized120"):
    assert _n not in S, _n
assert "/admin/home-cards" not in PATHS and "homeCards" not in S["RiderAppConfig"]["properties"]

def _loc(limit):
    return obj(OrderedDict([(l, s(minLength=1, maxLength=limit)) for l in _HC["languages"]]), list(_HC["languages"]),
               _V211 + f"one text per app language, each 1-{limit} characters.", addl=False)
for _lim in sorted(set(_HL.values())):
    S[f"Localized{_lim}"] = _loc(_lim)
_LT, _LB, _LBT, _LA = (ref(f"Localized{_HL[k]}") for k in ("title", "body", "button", "alt"))
_ACT = s(_V211 + _HC["actionRule"], enum=_HC["actions"])
_KIND = s(_V211 + _HC["planAhead"], enum=_HC["kinds"])
_COL = s(_V211 + _HC["colour"]["rule"], pattern=_HC["colour"]["pattern"])
_CID = s(pattern="^hc_[0-9a-z]{8,32}$")
_IV = i("Raised by each picture upload; 0 = no picture.", minimum=0)

S["HomeCard"] = obj(OrderedDict([
    ("id", _CID), ("kind", _KIND), ("order", i(minimum=0)),
    ("title", _LT), ("body", _LB), ("button", _LBT), ("alt", _LA),
    ("action", _ACT), ("colour", _COL), ("ink", s(_V211 + _HC["ink"]["rule"], enum=[_HC["ink"]["black"], _HC["ink"]["white"]])),
    ("imageUrl", s(_V211 + _HI["serve"] + " " + _HI["draw"])), ("imageVersion", _IV),
]), ["id", "kind", "order", "action", "colour", "ink"], _V211 + "one ON card as the rider app gets it. A plan_ahead card has no texts or picture (today's card). " + _HC["textsRule"], addl=False)
S["RiderHomeCards"] = obj(OrderedDict([
    ("storySeconds", {**i("Seconds per card in the story.", minimum=1, maximum=30), "default": _HC["story"]["storySeconds"]}),
    ("switchMs", {**i("Milliseconds of the switch between cards.", minimum=0, maximum=5000), "default": _HC["story"]["switchMs"]}),
    ("cards", arr(ref("HomeCard"), minItems=1, description="Only ON cards, sorted by order.")),
]), ["storySeconds", "switchMs", "cards"], _V211 + _HC["riderConfig"] + " " + _HC["story"]["rule"] + " " + _HC["bookLater"], addl=False)
S["RiderAppConfig"]["properties"]["homeCards"] = {"allOf": [ref("RiderHomeCards")], "description": _V211 + _HC["switch"]["note"] + " " + _HC["compat"]}

S["HomeCardInput"] = obj(OrderedDict([
    ("on", b("true: the card is in the story. " + _HC["lastCardOn"])),
    ("title", _LT), ("body", _LB), ("button", _LBT), ("alt", _LA),
    ("action", _ACT), ("colour", _COL),
]), ["on", "action", "colour"], _V211 + "POST creates a default card (texts required); PUT replaces a card's fields (a plan_ahead card takes only on, action and colour). " + _HC["textsRule"] + " " + _HC["altRule"], addl=False)
S["AdminHomeCard"] = obj(OrderedDict([
    ("id", _CID), ("country", ref("CountryCode")), ("kind", _KIND), ("on", b()), ("order", i(minimum=0)),
    ("title", _LT), ("body", _LB), ("button", _LBT), ("alt", _LA),
    ("action", _ACT), ("colour", _COL), ("ink", s(enum=[_HC["ink"]["black"], _HC["ink"]["white"]])),
    ("imageUrl", s("The admin preview of the stored picture (same webp the rider gets).")), ("imageVersion", _IV),
    ("imageBytes", i("Size of the stored webp copy.", minimum=0)),
    ("updatedAt", ref("Timestamp")), ("updatedBy", s()),
]), ["id", "country", "kind", "on", "order", "action", "colour", "ink", "imageVersion", "updatedAt"], _V211 + _HC["admin"], addl=False)
S["AdminHomeCards"] = obj(OrderedDict([
    ("country", ref("CountryCode")),
    ("serve", {**b(_V211 + _HC["switch"]["note"]), "default": _HC["switch"]["default"]}),
    ("storySeconds", i(minimum=1)), ("switchMs", i(minimum=0)),
    ("cards", arr(ref("AdminHomeCard"), description="Every card of the country (on and off), sorted by order; the plan_ahead card always present.")),
]), ["country", "serve", "storySeconds", "switchMs", "cards"], _V211 + _HC["admin"], addl=False)
S["AdminHomeCardsSettings"] = obj(OrderedDict([("serve", b(_V211 + _HC["switch"]["note"]))]), ["serve"], addl=False)
S["AdminHomeCardsOrder"] = obj(OrderedDict([
    ("cards", arr(obj(OrderedDict([("id", _CID), ("on", b())]), ["id", "on"], addl=False), minItems=1,
                  description="Every card of the country exactly once, in the new order, each with its on value. " + _HC["lastCardOn"])),
]), ["cards"], addl=False)
S["HomeCardImageUpload"] = obj(OrderedDict([("file", s(contentMediaType="application/octet-stream"))]), ["file"],
                               _V211 + _HI["strip"] + " " + _HI["crop"], addl=False)

_CQ = {**q("country", ref("CountryCode"), "The country (the admin's top country selector)."), "required": True}
_CARD = {"name": "cardId", "in": "path", "required": True, "schema": _CID}
_TAG = "Admin · Home cards"
op("get", "/admin/home-cards", "adminListHomeCards", "The country's Home cards and its serve switch", ["admin"], _TAG,
   params=[_CQ], ok=(200, "AdminHomeCards"), permission="settings.read", read_only=True, desc=_V211 + _HC["note"] + " " + _HC["planAhead"])
op("post", "/admin/home-cards", "adminCreateHomeCard", "Add a default card (last in the order)", ["admin"], _TAG,
   params=[_CQ], body="HomeCardInput", ok=(201, "AdminHomeCard"), mutation=True, permission="settings.publish", desc=_V211 + _HC["textsRule"] + " " + _HC["actionRule"])
op("put", "/admin/home-cards/settings", "adminPutHomeCardsSettings", "Turn serving Home cards on or off in the country", ["admin"], _TAG,
   params=[_CQ], body="AdminHomeCardsSettings", ok=(200, "AdminHomeCards"), mutation=True, permission="settings.publish", desc=_V211 + _HC["switch"]["note"])
op("put", "/admin/home-cards/order", "adminPutHomeCardsOrder", "Set the order and on/off of every card of the country", ["admin"], _TAG,
   params=[_CQ], body="AdminHomeCardsOrder", ok=(200, "AdminHomeCards"), mutation=True, permission="settings.publish",
   desc=_V211 + _HC["lastCardOn"] + " A list that does not hold every card of the country exactly once is 400 invalid_request.")
op("put", "/admin/home-cards/{cardId}", "adminPutHomeCard", "Change a card", ["admin"], _TAG,
   params=[_CARD], body="HomeCardInput", ok=(200, "AdminHomeCard"), mutation=True, permission="settings.publish", desc=_V211 + _HC["lastCardOn"] + " " + _HC["altRule"])
op("delete", "/admin/home-cards/{cardId}", "adminDeleteHomeCard", "Delete a default card and its picture", ["admin"], _TAG,
   params=[_CARD], ok=(204, None), mutation=True, permission="settings.publish", desc=_V211 + _HC["planAhead"] + " " + _HC["lastCardOn"])
op("post", "/admin/home-cards/{cardId}/image", "adminUploadHomeCardImage", "Upload the card's picture (stored as a small webp)", ["admin"], _TAG,
   params=[_CARD], body="HomeCardImageUpload", body_type="multipart/form-data", ok=(200, "AdminHomeCard"), mutation=True,
   permission="settings.publish", desc=_V211 + _HI["strip"] + " " + _HC["altRule"] + " " + _HI["pipeline"])
op("get", "/rider/home-cards/{cardId}/image", "getRiderHomeCardImage", "A Home card picture", ["rider"], "Rider · Home",
   params=[_CARD, {**q("v", i(minimum=1), "The card's imageVersion."), "required": True}],
   content={_HI["out"]["mediaType"]: {"schema": {"type": "string", "format": "binary"}}}, ok_desc="The webp picture", read_only=True, desc=_V211 + _HI["serve"])
op("get", "/admin/home-cards/{cardId}/image", "adminGetHomeCardImage", "The stored picture of a card (admin preview)", ["admin"], _TAG,
   params=[_CARD], content={_HI["out"]["mediaType"]: {"schema": {"type": "string", "format": "binary"}}}, ok_desc="The webp picture",
   permission="settings.read", read_only=True, desc=_V211 + "AdminHomeCard.imageUrl; the same stored webp the rider gets.")
