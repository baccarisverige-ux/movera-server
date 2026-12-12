# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.219 (offers to a driver with an
# old position): DispatchDocument.exclusive.oldPositionSeconds and the ranking rule (contract.json#oldPositionOffers).
_OP = C["oldPositionOffers"]
_V219 = "v0.18.219 (contract.json#oldPositionOffers): "
assert "oldPositionSeconds" not in S["DispatchModeRules"]["properties"]
assert C["configDefaults"]["oldPositionSeconds"] == _OP["defaultSeconds"]
S["DispatchModeRules"]["properties"]["oldPositionSeconds"] = {
    **i(_V219 + "exclusive only. " + _OP["setting"] + " " + _OP["oldPosition"] + " " + _OP["timeout"], minimum=_OP["rangeSeconds"][0], maximum=_OP["rangeSeconds"][1]),
    "default": _OP["defaultSeconds"]}
_DD = S["DispatchDocument"]
_DD["description"] = (_DD.get("description", "") + " " + _V219 + _OP["ranking"] + " " + _OP["oldPosition"]).strip()
_OE = S["Offer"]["properties"]["expiresAt"]
if "$ref" in _OE:
    S["Offer"]["properties"]["expiresAt"] = {"allOf": [_OE], "description": _V219 + _OP["timeout"]}
else:
    _OE["description"] = (_OE.get("description", "") + " " + _V219 + _OP["timeout"]).strip()
