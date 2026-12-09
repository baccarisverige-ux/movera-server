# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.206 (CATEGORY-RULES-ANY, owner
# 2026-12-09 "Yes must have rules of course"): optional per-category rule fields maxAgeYears, minDoors, bodyTypes,
# requiredFeatures; the per-country switch vehicles.moreRulesOn (missing = false, ships OFF); car doors / bodyType /
# features; DriverPreferences.petsOptIn. No gender field (contract.json#categoryRulesAny.moreRules).
_MR = C["categoryRulesAny"]["moreRules"]
_LIMS = C["driverOnboarding"]["settings"]["limits"]
_V = "v0.18.206 (contract.json#categoryRulesAny.moreRules): "
assert "VehicleBodyType" not in S and "VehicleFeature" not in S
S["VehicleBodyType"] = s(_V + "body type of a car.", enum=list(_MR["bodyTypes"]))
S["VehicleFeature"] = s(_V + "equipment a category may require. " + " ".join(k + ": " + v + "." for k, v in _MR["featureNotes"].items()), enum=list(_MR["features"]))
_CAR_FEATURES = [f for f in _MR["features"] if f != "pets_opt_in"]
_RP = S["VehicleCategoryRule"]["properties"]
for _k in ("maxAgeYears", "minDoors", "bodyTypes", "requiredFeatures"):
    assert _k not in _RP, "VehicleCategoryRule." + _k + " exists before v0.18.206"
_RP["maxAgeYears"] = i(_V + _MR["fields"]["maxAgeYears"], minimum=_LIMS["maxAgeYears"][0], maximum=_LIMS["maxAgeYears"][1])
_RP["minDoors"] = i(_V + _MR["fields"]["minDoors"], minimum=_LIMS["minDoors"][0], maximum=_LIMS["minDoors"][1])
_RP["bodyTypes"] = arr(ref("VehicleBodyType"), uniqueItems=True, description=_V + _MR["fields"]["bodyTypes"])
_RP["requiredFeatures"] = arr(ref("VehicleFeature"), uniqueItems=True, description=_V + _MR["fields"]["requiredFeatures"])
_VP = S["OnboardingSettings"]["properties"]["vehicles"]["properties"]
assert "moreRulesOn" not in _VP
_VP["moreRulesOn"] = {**b(_V + _MR["switch"]["rule"] + " " + _MR["checks"]["approval"] + " " + _MR["checks"]["dispatch"] + " " + _MR["checks"]["noAutoChange"]), "default": False}
for _n in ("Vehicle", "VehicleRequest", "AdminVehicleUpdate"):
    _P = S[_n]["properties"]
    for _k in ("doors", "bodyType", "features"):
        assert _k not in _P, _n + "." + _k + " exists before v0.18.206"
    _P["doors"] = i(_V + "number of doors (optional). " + _MR["vehicle"], minimum=_LIMS["minDoors"][0], maximum=_LIMS["minDoors"][1])
    _P["bodyType"] = {"allOf": [ref("VehicleBodyType")], "description": _V + "body type (optional)."}
    _P["features"] = arr(s(enum=_CAR_FEATURES), uniqueItems=True, description=_V + "car equipment (optional; pets_opt_in is a driver preference, not listed here).")
for _n in ("DriverPreferences", "DriverPreferencesUpdate"):
    _P = S[_n]["properties"]
    assert "petsOptIn" not in _P
    _P["petsOptIn"] = {**b(_V + _MR["featureNotes"]["pets_opt_in"] + ". Optional in an update (missing = unchanged); read missing = false."), "default": False}
