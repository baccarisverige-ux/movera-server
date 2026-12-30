# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.346 (SOUND-VOICE-ACCESSIBILITY,
# owner 2026-12-30, contract.json#driverSound): CountryRules.driverSound, the start values of the driver app's Sound & voice
# and Accessibility switches, per country, served as DriverAppConfig.driverSound. Additive; X-Api-Version 0.5.
_DS = C["driverSound"]
_DSD = C["configDefaults"]["driverSound"]
_DSF = _DS["settings"]["fields"]
_DSR = _DS["settings"]["ranges"]
_V346 = "v0.18.346: "
assert "DriverSoundSettings" not in S and "driverSound" not in S["CountryRules"]["properties"] and "driverSound" not in S["DriverAppConfig"]["properties"]
assert set(_DSF) == set(_DSD), "every field has a start value"
_props = OrderedDict()
for _k in _DSF:
    if _k == "voiceId":
        _props[_k] = {**s(_DSF[_k], enum=_DS["settings"]["voiceIds"]), "default": _DSD[_k]}
    elif _k.startswith("batteryWarn"):
        _props[_k] = {**i(_DSF[_k], minimum=_DSR[_k][0], maximum=_DSR[_k][1]), "default": _DSD[_k]}
    elif _k == "volume":
        _props[_k] = {**n(_DSF[_k], minimum=_DSR["volume"][0], maximum=_DSR["volume"][1]), "default": _DSD[_k]}
    else:
        _props[_k] = {**b(_DSF[_k]), "default": _DSD[_k]}
S["DriverSoundSettings"] = obj(_props, [], _V346 + _DS["settings"]["where"] + " " + _DS["settings"]["check"] + " Order: " + _DS["settings"]["order"] + " " + _DS["driverChoiceWins"], addl=False)
S["CountryRules"]["properties"]["driverSound"] = ref("DriverSoundSettings")
S["DriverAppConfig"]["properties"]["driverSound"] = {"allOf": [ref("DriverSoundSettings")], "description": _V346 + _DS["apps"] + " " + _DS["olderServer"]}
_g = PATHS["/driver/config"]["get"]
_g["description"] = (_g.get("description", "") + " " + _V346 + _DS["apps"] + " " + _DS["noPush"] + " " + _DS["olderServer"]).strip()
