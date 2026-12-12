# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.218 (old position of a still
# phone): GeoFix.resentAt, CountryRules.staleFixMaxMinutes, LiveDriver.oldPosition / positionAgeSeconds
# (contract.json#staleFix).
_SF = C["staleFix"]
_V218 = "v0.18.218 (contract.json#staleFix): "
assert "resentAt" not in S["GeoFix"]["properties"] and "staleFixMaxMinutes" not in S["CountryRules"]["properties"]
assert "oldPosition" not in S["LiveDriver"]["properties"] and "positionAgeSeconds" not in S["LiveDriver"]["properties"]
assert C["configDefaults"]["staleFixMaxMinutes"] == _SF["defaultMinutes"]

S["GeoFix"]["properties"]["resentAt"] = s(_V218 + _SF["field"] + " " + _SF["driverApp"], format="date-time", pattern=TS_PATTERN, examples=["2026-12-11T10:15:00Z"])
S["CountryRules"]["properties"]["staleFixMaxMinutes"] = {
    **i(_V218 + _SF["setting"] + " " + _SF["rule"] + " " + _SF["moving"], minimum=_SF["rangeMinutes"][0], maximum=_SF["rangeMinutes"][1]),
    "default": _SF["defaultMinutes"]}
S["LiveDriver"]["properties"]["positionAgeSeconds"] = i(_V218 + "The server's time minus location.measuredAt, whole seconds; present with location.", minimum=0)
S["LiveDriver"]["properties"]["oldPosition"] = b(_V218 + f"true when positionAgeSeconds is more than {_SF['freshSeconds']}: the map shows 'Old position · measured X min ago'. " + _SF["admin"])

_PL = PATHS["/driver/location"]["post"]
_PL["description"] = _PL["description"] + " " + _V218 + _SF["server"] + " " + _SF["backwardCompatible"]
_NB = PATHS["/rider/nearby-vehicles"]["get"]
_NB["description"] = _NB["description"] + " " + _V218 + _SF["rule"] + " " + _SF["moving"]
_LV = PATHS["/admin/live/drivers"]["get"]
_LV["description"] = (_LV.get("description", "") + " " + _V218 + _SF["admin"]).strip()
