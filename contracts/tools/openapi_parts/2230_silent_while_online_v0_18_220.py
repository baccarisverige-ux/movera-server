# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.220 (silent while online):
# DriverAppConfig.offers.autoOffline.silentExcludeSeconds / silentPushSeconds (contract.json#silentWhileOnline).
_SW = C["silentWhileOnline"]
_SR = _SW["settingRanges"]
_V220 = "v0.18.220 (contract.json#silentWhileOnline): "
_AO220 = S["DriverAppConfig"]["properties"]["offers"]["properties"]["autoOffline"]["properties"]
assert "silentExcludeSeconds" not in _AO220 and "silentPushSeconds" not in _AO220
for _k in ("silentExcludeSeconds", "silentPushSeconds"):
    assert C["configDefaults"][_k] == _SR[_k]["default"]
    assert "offers.autoOffline." + _k in C["configDocs"]["keptKeys"]["driver_app_config"], _k
_AO220["silentExcludeSeconds"] = {**i(_V220 + _SW["silent"] + " " + _SW["exclude"] + " " + _SW["settings"], minimum=_SR["silentExcludeSeconds"]["min"], maximum=_SR["silentExcludeSeconds"]["max"]), "default": _SR["silentExcludeSeconds"]["default"]}
_AO220["silentPushSeconds"] = {**i(_V220 + _SW["push"] + " " + _SW["settings"], minimum=_SR["silentPushSeconds"]["min"], maximum=_SR["silentPushSeconds"]["max"]), "default": _SR["silentPushSeconds"]["default"]}
_LS = S["LiveDriver"]["properties"]["stale"]
_LS["description"] = (_LS.get("description", "") + " " + _V220 + _SW["liveMap"]).strip()
for _p in ("/rider/nearby-vehicles",):
    PATHS[_p]["get"]["description"] += " " + _V220 + _SW["silent"] + " " + _SW["exclude"]
