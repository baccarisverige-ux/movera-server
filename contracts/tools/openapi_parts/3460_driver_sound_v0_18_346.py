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
# The driver's own choice: the offer sound is stored on the server (DriverPreferences.offerSoundId), the rest on the phone.
_CHOICE = _DS["driverChoiceWins"].replace("The server never stores the driver's choice.", "The server stores only the driver's offer sound (DriverPreferences.offerSoundId); his other sound choices stay on the phone.")
_props = OrderedDict()
for _k in _DSF:
    if _k.startswith("batteryWarn"):
        _props[_k] = {**i(_DSF[_k], minimum=_DSR[_k][0], maximum=_DSR[_k][1]), "default": _DSD[_k]}
    elif _k == "offerSoundStart":
        _props[_k] = {**s(_DSF[_k], enum=_DS["settings"]["offerSoundIds"]), "default": _DSD[_k]}
    elif _k == "volume":
        _props[_k] = {**n(_DSF[_k], minimum=_DSR["volume"][0], maximum=_DSR["volume"][1]), "default": _DSD[_k]}
    else:
        _props[_k] = {**b(_DSF[_k]), "default": _DSD[_k]}
S["DriverSoundSettings"] = obj(_props, [], _V346 + _DS["settings"]["where"] + " " + _DS["settings"]["check"] + " Order: " + _DS["settings"]["order"] + " " + _CHOICE, addl=False)
S["CountryRules"]["properties"]["driverSound"] = ref("DriverSoundSettings")
S["DriverAppConfig"]["properties"]["driverSound"] = {"allOf": [ref("DriverSoundSettings")], "description": _V346 + _DS["apps"] + " " + _DS["olderServer"]}
_g = PATHS["/driver/config"]["get"]
_g["description"] = (_g.get("description", "") + " " + _V346 + _DS["apps"] + " " + _DS["noPush"] + " " + _DS["olderServer"]).strip()

# Offer sounds (owner ~19:20 UTC 30 Dec): the driver's own choice on the preferences path, shown read only to the admin.
_OS = _DS["offerSounds"]
S["OfferSoundId"] = s(_V346 + _OS["note"] + " " + _OS["namesRule"], enum=_OS["ids"])
assert "offerSoundId" not in S["DriverPreferences"]["properties"] and "offerSoundId" not in S["DriverPreferencesUpdate"]["properties"]
S["DriverPreferences"]["properties"]["offerSoundId"] = {"allOf": [ref("OfferSoundId")], "description": _V346 + _OS["driverChoice"]}
S["DriverPreferencesUpdate"]["properties"]["offerSoundId"] = {"oneOf": [ref("OfferSoundId"), {"type": "null"}], "description": _V346 + _OS["driverChoice"] + " " + _OS["olderServer"]}
S["AdminDriverPreferences"]["properties"]["offerSoundId"] = {"oneOf": [ref("OfferSoundId"), {"type": "null"}], "description": _V346 + "The driver's own new-offer sound, read only; null = none saved (the zone's start sound plays)."}
for _m in ("get", "put"):
    _o = PATHS["/driver/preferences"][_m]
    _o["description"] = (_o.get("description", "") + " " + _V346 + _OS["driverChoice"]).strip()
_o = PATHS["/driver/preferences"]["put"]
_o["description"] += " " + _OS["olderServer"]
_o = PATHS["/admin/drivers/{driverId}/preferences"]["get"]
_o["description"] = (_o.get("description", "") + " " + _V346 + "AdminDriverPreferences.offerSoundId: the driver's own new-offer sound (read only).").strip()
