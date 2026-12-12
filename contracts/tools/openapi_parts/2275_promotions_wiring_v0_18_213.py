# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.213 wiring (server PR #388,
# 2026-12-11): the admin promotion list / read / edit, the card library and its public picture, GET /rider/promotions/active,
# Promotion and PromotionResults as the server serves them, and the switch / booking refusals (contract.json#promotions.wiring).
_PW = C["promotions"]["wiring"]
_VW = "v0.18.213 (contract.json#promotions.wiring): "
assert "/admin/promotions/{promotionId}" not in PATHS and "/rider/promotions/active" not in PATHS and "PromotionCard" not in S
_NULLID = {"oneOf": [ref("Id"), {"type": "null"}]}
_ST = s(enum=["draft", "running", "paused", "ended"])
_PRSN = {"oneOf": [s(enum=["admin", "budget"]), {"type": "null"}]}

# Setting, quote, fare line, booking.
S["PromotionsSetting"]["description"] += " " + _VW + _PW["setting"]
S["AppliedDiscount"]["description"] += " " + _VW + _PW["quote"]
S["FareLine"]["properties"]["source"]["description"] += " " + _VW + _PW["fareLine"]
_TP = PATHS["/trips"]["post"]
_TP["description"] = (_TP.get("description", "") + " " + _VW + _PW["booking"]).strip()

# PromotionInput: the create / edit body (= PromotionCreate) gains cardId.
_PC = S["PromotionCreate"]
_PC["properties"]["cardId"] = {"description": _VW + "the card library picture shown with the promotion (GET /admin/promotions/cards); null = none. A started promotion must keep one (400 card_required).", **_NULLID}
_PC["description"] += " " + _VW + "PromotionInput in the server write-up is this schema."
S["PromotionInput"] = {"allOf": [ref("PromotionCreate")], "description": _VW + "the body of POST /admin/promotions and of PUT /admin/promotions/{promotionId} (promotion)."}
PATHS["/admin/promotions"]["post"]["requestBody"]["content"]["application/json"]["schema"] = ref("PromotionInput")

# Card library.
_ALT3 = obj(OrderedDict([(l, s(minLength=1, maxLength=200)) for l in ("sv", "en", "fr")]), ["sv", "en", "fr"], addl=False)
S["PromotionCard"] = obj(OrderedDict([
    ("cardId", ref("Id")), ("name", s(minLength=1, maxLength=60)), ("alt", _ALT3),
    ("image", obj(OrderedDict([
        ("urls", obj({"3x": s("Path relative to the API origin (GET /promotions/cards/{cardId}/{file}).", minLength=1)}, ["3x"], addl=False)),
        ("width", i(enum=[360])), ("height", i(enum=[300])), ("mediaType", s(enum=["image/png", "image/webp"])), ("byteSize", i(minimum=1, maximum=409600)),
    ]), ["urls", "width", "height", "mediaType", "byteSize"], addl=False)),
    ("builtIn", b("true for the ready-made card pcd_placeholder.")), ("archived", b()), ("createdAt", ref("Timestamp")),
]), ["cardId", "name", "alt", "image", "builtIn", "archived", "createdAt"], _VW + _PW["cards"], addl=False)
S["PromotionCardList"] = obj({"cards": arr(ref("PromotionCard"))}, ["cards"], addl=False)
S["PromotionCardUpload"] = obj(OrderedDict([
    ("file", s("PNG or WebP (decided from the bytes), exactly 360x300 px, at most 400 KB.", format="binary")),
    ("name", s(minLength=1, maxLength=60)), ("altSv", s(minLength=1, maxLength=200)), ("altEn", s(minLength=1, maxLength=200)), ("altFr", s(minLength=1, maxLength=200)),
]), ["file", "name", "altSv", "altEn", "altFr"], _VW + _PW["cards"], addl=False)
S["PromotionCardEditCommand"] = obj(OrderedDict([("name", s(minLength=1, maxLength=60)), ("alt", _ALT3), ("archived", b())]), (), _VW + "cards are never deleted, only archived.", addl=False)

# Promotion and PromotionResults exactly as the server serves them (replaces the earlier draft shape).
_N3 = obj(OrderedDict([(l, s(maxLength=200)) for l in ("sv", "en", "fr")]), (), addl=False)
S["Promotion"] = obj(OrderedDict([
    ("promotionId", ref("Id")), ("country", ref("CountryCode")), ("zoneIds", arr(ref("Id"))), ("currency", ref("CurrencyCode")), ("timeZone", s()),
    ("names", _N3), ("texts", _N3), ("audience", s(enum=["everyone", "group", "picked"])), ("groupId", _NULLID), ("pickedRiderIds", arr(ref("Id"), maxItems=10000)),
    ("percentOff", i(minimum=1, maximum=100)), ("cap", ref("Money")), ("minFare", ref("Money")), ("categoryIds", arr(ref("CategoryId"))),
    ("ridesPerRider", i(minimum=1)), ("budget", ref("Money")), ("budgetUsed", {"allOf": [ref("Money")], "description": "paid + held."}),
    ("paid", ref("Money")), ("held", ref("Money")), ("maxRiders", {"oneOf": [i(minimum=1), {"type": "null"}]}), ("minDistanceMeters", i(minimum=0)),
    ("startsLocal", s(pattern="^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$")), ("endsLocal", s(pattern="^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$")),
    ("startsAt", ref("Timestamp")), ("endsAt", ref("Timestamp")),
    ("look", obj({"bandColour": s(pattern="^#[0-9A-Fa-f]{6}$"), "tagColour": s(pattern="^#[0-9A-Fa-f]{6}$")}, ["bandColour", "tagColour"], addl=False)),
    ("showOnHome", b()), ("cardId", _NULLID), ("card", {"oneOf": [ref("PromotionCard"), {"type": "null"}]}),
    ("designs", arr(obj(OrderedDict([("designId", ref("Id")), ("mediaId", s()), ("enabled", b()), ("descriptions", _N3)]), ["designId", "mediaId", "enabled"], addl=False), maxItems=10)),
    ("status", _ST), ("pausedReason", _PRSN), ("version", i(minimum=1)), ("createdBy", ref("Id")), ("createdAt", ref("Timestamp")), ("updatedAt", ref("Timestamp")),
]), ["promotionId", "country", "zoneIds", "currency", "timeZone", "names", "audience", "percentOff", "cap", "minFare", "categoryIds", "ridesPerRider",
     "budget", "budgetUsed", "paid", "held", "startsLocal", "endsLocal", "startsAt", "endsAt", "look", "showOnHome", "cardId", "card", "designs",
     "status", "pausedReason", "version", "createdAt", "updatedAt"], _VW + _PW["counting"] + " " + _PW["edit"], addl=False)
_PRP = S["PromotionResults"]["properties"]
for _k, _v in (("riders", i("Riders who rode with the promotion.", minimum=0)), ("discountGiven", {"allOf": [ref("Money")], "description": "The same number as discountPaid."}),
               ("creditPaid", {"allOf": [ref("Money")], "description": "movera_credit entries of those rides, reversals taken off."}), ("budget", ref("Money"))):
    assert _k not in _PRP
    _PRP[_k] = _v
S["PromotionResults"]["required"] += ["riders", "discountGiven", "creditPaid", "budget"]
S["PromotionResults"]["description"] += " " + _VW + _PW["results"]
S["PromotionPage"] = obj({"promotions": arr(ref("Promotion")), "nextCursor": {"oneOf": [s(maxLength=512), {"type": "null"}]}}, ["promotions", "nextCursor"], _VW + _PW["list"], addl=False)
S["PromotionEditCommand"] = obj({"expectedVersion": i(minimum=1), "promotion": ref("PromotionInput")}, ["expectedVersion", "promotion"], _VW + _PW["edit"], addl=False)
S["ActivePromotion"] = obj(OrderedDict([
    ("id", ref("Id")), ("title", s(minLength=1)), ("text", s()), ("percentOff", i(minimum=1, maximum=100)),
    ("ridesLeft", i(minimum=0)), ("ridesTotal", i(minimum=1)), ("endsAt", ref("Timestamp")),
    ("maxDiscountMinor", i(minimum=1)), ("minFareMinor", i(minimum=0)), ("currency", ref("CurrencyCode")),
    ("rideTypes", arr(ref("CategoryId"), description="[] = all.")), ("rules", arr(s(), description="[] for now.")),
    ("look", obj({"bandColour": s(pattern="^#[0-9A-Fa-f]{6}$"), "tagColour": s(pattern="^#[0-9A-Fa-f]{6}$")}, ["bandColour", "tagColour"], addl=False)),
    ("card", {"oneOf": [obj(OrderedDict([
        ("id", ref("Id")), ("urls", obj({"3x": s(minLength=1)}, ["3x"], addl=False)), ("alt", s(minLength=1)), ("width", i(enum=[360])), ("height", i(enum=[300])),
    ]), ["id", "urls", "alt", "width", "height"], addl=False), {"type": "null"}]}),
]), ["id", "title", "percentOff", "ridesLeft", "ridesTotal", "endsAt", "maxDiscountMinor", "minFareMinor", "currency", "rideTypes", "rules", "look", "card"], _VW + _PW["active"], addl=False)
S["ActivePromotionAnswer"] = obj({"promotion": {"oneOf": [ref("ActivePromotion"), {"type": "null"}]}}, ["promotion"], _VW + _PW["active"], addl=False)

# Routes.
_ADM = "Admin · Promotions"
_PIDP = {"name": "promotionId", "in": "path", "required": True, "schema": ref("Id")}
_CIDP = {"name": "cardId", "in": "path", "required": True, "schema": ref("Id")}
op("get", "/admin/promotions", "adminListPromotions", "List promotions", ["admin"], _ADM,
   params=[q("country", ref("CountryCode")), q("status", _ST), q("cursor", s(maxLength=512)), q("limit", {**i(minimum=1, maximum=200), "default": 50})],
   ok=(200, "PromotionPage"), permission="riders.read", read_only=True, desc=_VW + _PW["list"])
op("get", "/admin/promotions/{promotionId}", "adminGetPromotion", "Read a promotion", ["admin"], _ADM, params=[_PIDP], ok=(200, "Promotion"),
   permission="riders.read", read_only=True, desc=_VW + _PW["list"])
op("put", "/admin/promotions/{promotionId}", "adminEditPromotion", "Edit a promotion", ["admin"], _ADM, params=[_PIDP], body="PromotionEditCommand",
   ok=(200, "Promotion"), mutation=True, permission="riders.promotions", desc=_VW + _PW["edit"])
for _cmd in ("start", "pause", "end"):
    _o = PATHS["/admin/promotions/{promotionId}/" + _cmd]["post"]
    _o.pop("x-permission", None)
    _o["description"] += " " + _VW + _PW["actions"]
_o = PATHS["/admin/promotions/{promotionId}/budget"]["put"]
_o.pop("x-permission", None)
_o["description"] += " " + _VW + _PW["actions"]
for _p, _m in (("/admin/vouchers", "post"), ("/rider/vouchers/redeem", "post"), ("/promotions/mine", "get")):
    PATHS[_p][_m]["description"] += " " + _VW + _PW["setting"] + " " + C["promotions"]["wiring"]["vouchersLaunch"]
op("get", "/admin/promotions/cards", "adminListPromotionCards", "The promotion card library", ["admin"], _ADM,
   params=[q("includeArchived", {**b(), "default": False})], ok=(200, "PromotionCardList"), permission="riders.read", read_only=True, desc=_VW + _PW["cards"])
op("post", "/admin/promotions/cards", "adminUploadPromotionCard", "Upload a card picture", ["admin"], _ADM, body="PromotionCardUpload", body_type="multipart/form-data",
   ok=(201, "PromotionCard"), mutation=True, permission="riders.promotions", desc=_VW + _PW["cards"])
op("put", "/admin/promotions/cards/{cardId}", "adminEditPromotionCard", "Rename, re-describe or archive a card", ["admin"], _ADM, params=[_CIDP],
   body="PromotionCardEditCommand", ok=(200, "PromotionCard"), mutation=True, permission="riders.promotions", desc=_VW + _PW["cards"])
_cf = op("get", "/promotions/cards/{cardId}/{file}", "getPromotionCardFile", "A promotion card picture (no sign-in)", [], "Public · Promotions",
         params=[_CIDP, {"name": "file", "in": "path", "required": True, "schema": s(pattern="^[0-9a-f]{16}\\.(png|webp)$")}],
         content={"image/png": {"schema": s(format="binary")}, "image/webp": {"schema": s(format="binary")}}, read_only=True, desc=_VW + _PW["cardFile"])
_cf["security"] = []
_cf["x-public"] = True
for _code in ("401", "403"):
    _cf["responses"].pop(_code)
_cf["responses"]["200"]["headers"] = dict(_cf["responses"]["200"]["headers"], **{"Cache-Control": {"schema": s(enum=["public, max-age=31536000, immutable"])}})
op("get", "/rider/promotions/active", "getRiderActivePromotion", "The rider's active promotion for Home and Choose your ride", ["rider"], "Rider · Booking",
   ok=(200, "ActivePromotionAnswer"), read_only=True, desc=_VW + _PW["active"])
# Owner money rule 2026-12-11: never above Movera's commission (contract.json#promotions.engine.neverOwnPocket).
_NOP = C["promotions"]["engine"]["neverOwnPocket"]
S["AppliedDiscount"]["description"] += " " + _VW + _NOP
S["AppliedDiscount"]["properties"]["amount"]["description"] += " Never above Movera's commission on the ride (engine.neverOwnPocket)."
_CAP = S["PromotionCreate"]["properties"]["capMinor"]
_CAP["description"] += " " + _VW + C["promotions"]["engine"]["adminFormText"] + " " + _NOP
# Owner 2026-12-11 FINAL form: one promotion per rider per country, nothing refused, handover at the end, held-riders warning
# (contract.json#promotions.onePerRider).
_OPR = C["promotions"]["onePerRider"]
_OPRD = _VW + " ".join(_OPR[k] for k in ("rule", "noRefusal", "handover", "timing"))
for _p, _m in (("/admin/promotions", "post"), ("/admin/promotions/{promotionId}", "put"), ("/admin/promotions/{promotionId}/start", "post"), ("/admin/promotions/{promotionId}/end", "post")):
    PATHS[_p][_m]["description"] += " " + _OPRD
S["AppliedDiscount"]["description"] += " " + _VW + _OPR["quote"]
S["ActivePromotionAnswer"]["description"] += " " + _VW + _OPR["quote"]
S["HeldRiders"] = obj(OrderedDict([
    ("promotionId", ref("Id")),
    ("heldBy", arr(obj(OrderedDict([
        ("promotionId", ref("Id")), ("name", s()),
        ("riders", {"oneOf": [i(minimum=1), s(enum=["all"])], "description": "Shared riders now; \"all\" when both promotions are everyone."}),
        ("riderIds", arr(ref("Id"), maxItems=_OPR["maxRidersListed"])),
    ]), ["promotionId", "name", "riders", "riderIds"], addl=False), description="[] for an ended promotion.")),
]), ["promotionId", "heldBy"], _VW + _OPR["heldRiders"], addl=False)
op("get", "/admin/promotions/{promotionId}/held-riders", "adminPromotionHeldRiders", "Riders this promotion shares with another not-ended promotion (warning)", ["admin"], "Admin · Promotions",
   params=[_PIDP], ok=(200, "HeldRiders"), permission="riders.read", read_only=True, desc=_VW + _OPR["heldRiders"])
# Rider groups (0.18.210) read: which other promotions hold this group's members (contract.json#promotions.onePerRider.groupHeldByPromotions).
import copy as _copy
_GHP = C["promotions"]["onePerRider"]["groupHeldByPromotions"]
assert "RiderGroup" in S and "RiderGroupDetail" not in S
S["RiderGroupDetail"] = _copy.deepcopy(S["RiderGroup"])
S["RiderGroupDetail"]["properties"]["heldByPromotions"] = arr(obj(OrderedDict([
    ("promotionId", ref("Id")), ("name", s()), ("riders", i(minimum=1)),
]), ["promotionId", "name", "riders"], addl=False), description=_VW + _GHP["note"] + " " + _GHP["read"])
S["RiderGroupDetail"]["required"] = list(S["RiderGroupDetail"].get("required", [])) + ["heldByPromotions"]
S["RiderGroupDetail"]["description"] = (S["RiderGroup"].get("description", "") + " " + _VW + "the single-group read: RiderGroup plus heldByPromotions.").strip()
PATHS["/admin/rider-groups/{groupId}"]["get"]["responses"]["200"]["content"]["application/json"]["schema"] = ref("RiderGroupDetail")
