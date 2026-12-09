# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.208 (choose-ride badge, job 1 C-1):
# CategoryDef.badge, CategoryBadgeInput + PUT /admin/categories/{categoryId}/badge, CategoryCatalog.categories[].badge,
# PricingDocument.categoryBadge.serve (contract.json#categoryBadge); Rider.rideProfile + RiderProfileUpdate.rideProfile
# (contract.json#rideProfile).
_CB = C["categoryBadge"]
_RPF = C["rideProfile"]
_V208 = "v0.18.208 (contract.json#categoryBadge): "
assert "badge" not in S["CategoryDef"]["properties"] and "badge" not in S["CategoryDefInput"]["properties"]
assert "badge" not in S["CategoryCatalog"]["properties"]["categories"]["items"]["properties"]
assert "categoryBadge" not in S["PricingDocument"]["properties"]
assert "rideProfile" not in S["Rider"]["properties"] and "rideProfile" not in S["RiderProfileUpdate"]["properties"]
assert "HexColour" not in S and "CategoryBadge" not in S
S["HexColour"] = s(_V208 + _CB["hex"]["rule"], pattern=_CB["hex"]["pattern"])
S["CategoryBadgeText"] = obj(OrderedDict(
    (lg, s(minLength=_CB["minChars"], maxLength=_CB["maxChars"])) for lg in _CB["languages"]),
    _CB["languages"], _V208 + _CB["textRule"], addl=False)
_PRESET = list(_CB["readyList"])
def _badge_props(text_desc):
    return OrderedDict([
        ("on", b(_V208 + "false = no badge drawn; text and colour are kept.")),
        ("always", b(_V208 + "true = the edge style while the ride is selected; false = the 1.6 s pill before the description.")),
        ("preset", s(_V208 + _CB["preset"], enum=_PRESET)),
        ("text", {"allOf": [ref("CategoryBadgeText")], "description": text_desc}),
        ("colour", {"allOf": [ref("HexColour")], "description": _V208 + "the badge colour; the text colour is automatic. " + _CB["ink"]["rule"] + " " + _CB["outlineRule"]["rule"]}),
    ])
S["CategoryBadge"] = obj(_badge_props(_V208 + "the word in each app language (filled from readyList when a preset was saved without text)."),
                         ["on", "always", "text", "colour"], _V208 + _CB["shape"] + " " + _CB["shownOn"] + " " + _CB["priorityRule"] + " " + _CB["fallback"], addl=False)
S["CategoryBadgeInput"] = obj(_badge_props(_V208 + "required unless preset is set; " + _CB["textRule"]),
                              ["on", "always", "colour"], _V208 + "body of PUT /admin/categories/{categoryId}/badge. " + _CB["route"]["errors"], addl=False)
S["CategoryDef"]["properties"]["badge"] = {"allOf": [ref("CategoryBadge")], "description": _V208 + "absent = no badge set. Not part of CategoryDefInput: " + _CB["route"]["separate"]}
S["CategoryCatalog"]["properties"]["categories"]["items"]["properties"]["badge"] = ref("CategoryBadge")
S["PricingDocument"]["properties"]["categoryBadge"] = obj(OrderedDict([
    ("serve", {**b(_V208 + "admin setting " + _CB["serveSwitch"]["key"] + ". " + _CB["serveSwitch"]["rule"]), "default": _CB["serveSwitch"]["default"]}),
]), ["serve"], _V208 + _CB["serveSwitch"]["where"], addl=False)
op("put", "/admin/categories/{categoryId}/badge", "adminUpdateCategoryBadge", "Set a car type's badge (word, colour, on/off)", ["admin"], "Admin · Config",
   params=[pref("CategoryIdPath")], body="CategoryBadgeInput", ok=(200, "CategoryDef"), mutation=True, permission=_CB["route"]["permission"],
   desc=_V208 + _CB["route"]["errors"] + " " + _CB["route"]["separate"] + " Audit " + _CB["route"]["audit"]["action"] + ": " + _CB["route"]["audit"]["rule"] + " " + _CB["preset"])
_V208R = "v0.18.208 (contract.json#rideProfile): "
S["Rider"]["properties"]["rideProfile"] = {**s(_V208R + _RPF["get"] + " " + _RPF["noFields"], enum=_RPF["values"]), "default": _RPF["default"]}
S["RiderProfileUpdate"]["properties"]["rideProfile"] = s(_V208R + _RPF["patch"] + " Another value: 400 invalid_request, reason " + _RPF["error"]["reason"] + ".", enum=_RPF["values"])
