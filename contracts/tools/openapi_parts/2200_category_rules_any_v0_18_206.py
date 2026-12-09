# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.206 (CATEGORY-RULES-ANY job 1):
# a car rule for any catalog category, compute-on-read, publish guards, rulesImpact, unknown_category on the three admin
# paths, archive refused while On (category_rules_on) and the read-only category audit (contract.json#categoryRulesAny).
_CR = C["categoryRulesAny"]
_V206 = "v0.18.206 (contract.json#categoryRulesAny): "
assert "/admin/category-audit" not in PATHS and "/admin/config/onboarding/rules-impact" not in PATHS
assert "CategoryAudit" not in S and "RulesImpact" not in S
_COR = _CR["computeOnRead"]
_VR = S["VehicleCategoryRule"]
_VR["description"] = (_VR.get("description", "") + " " + _V206 + _CR["ruleIds"] + " " + _COR["rule"] + " " + _COR["missingSeed"] + " " + _COR["missingCustom"] + " " + _COR["extras"] + " " + _COR["oldDocuments"] + " " + _CR["publishRules"]["baseYear"] + " Problem: " + _CR["publishRules"]["baseYearProblem"] + ".").strip()
S["RulesImpactEntry"] = obj(OrderedDict([
    ("categoryId", ref("CategoryId")),
    ("carsNoLongerFit", i(minimum=0)), ("driversNoLongerFit", i(minimum=0)), ("tripsInUse", i(minimum=0)),
]), ["categoryId", "carsNoLongerFit", "driversNoLongerFit", "tripsInUse"], _V206 + "one category whose rule differs from the live document.", addl=False)
S["RulesImpact"] = obj(OrderedDict([
    ("country", ref("CountryCode")), ("categories", arr(ref("RulesImpactEntry"))),
]), ["country", "categories"], _V206 + _CR["rulesImpact"]["route"] + " " + _CR["rulesImpact"]["admin"], addl=False)
op("get", "/admin/config/onboarding/rules-impact", "adminOnboardingRulesImpact", "What publishing the onboarding draft does to cars and drivers", ["admin"], "Admin · Config",
   params=[{**q("country", ref("CountryCode")), "required": True}], ok=(200, "RulesImpact"), permission="settings.read", read_only=True,
   desc=_V206 + _CR["rulesImpact"]["route"] + " " + _CR["publishRules"]["inUse"] + " " + _CR["publishRules"]["noAutoChange"])
S["CategoryAuditUnknownId"] = obj(OrderedDict([
    ("categoryId", s(minLength=1)), ("cars", i(minimum=0)), ("drivers", i(minimum=0)),
]), ["categoryId", "cars", "drivers"], _V206 + "an id held by cars or drivers that is not in the catalog or is archived (any text, as stored).", addl=False)
S["CategoryAuditZone"] = obj(OrderedDict([("zoneId", ref("Id")), ("categoryId", ref("CategoryId"))]), ["zoneId", "categoryId"],
    _V206 + "a zone whose live pricing has the category enabled with a zero price.", addl=False)
S["CategoryAuditCountry"] = obj(OrderedDict([
    ("country", ref("CountryCode")), ("missingSeedRows", arr(ref("CategoryId"))),
    ("unknownIds", arr(ref("CategoryAuditUnknownId"))), ("zonesOnWithoutPrice", arr(ref("CategoryAuditZone"))),
]), ["country", "missingSeedRows", "unknownIds", "zonesOnWithoutPrice"], None, addl=False)
S["CategoryAudit"] = obj(OrderedDict([
    ("generatedAt", ref("Timestamp")), ("countries", arr(ref("CategoryAuditCountry"))),
]), ["generatedAt", "countries"], _V206 + _CR["audit"]["route"] + " " + _CR["audit"]["use"], addl=False)
op("get", "/admin/category-audit", "adminCategoryAudit", "Read-only category audit per country", ["admin"], "Admin · Config",
   ok=(200, "CategoryAudit"), permission="settings.read", read_only=True, desc=_V206 + _CR["audit"]["route"] + " " + _CR["audit"]["use"])
_UK = _CR["unknownCategory"]
for _p, _m, _k in (("/admin/vehicles/{vehicleId}/review", "post", "review"), ("/admin/vehicles/{vehicleId}", "patch", "patch"), ("/admin/drivers/{driverId}/categories", "put", "put")):
    _o = PATHS[_p][_m]
    _o["description"] = (_o.get("description", "") + " " + _V206 + _UK["rule"] + " " + _UK["paths"][_k] + " " + _UK["stored"]).strip()
_AR = PATHS["/admin/categories/{categoryId}/archive"]["post"]
_AR["description"] += " " + _V206 + _CR["archive"]["rule"] + " " + _CR["archive"]["keeps"]
_RE = PATHS["/admin/categories/{categoryId}/restore"]["post"]
_RE["description"] += " " + _V206 + _CR["archive"]["restore"]
_RP = S["Vehicle"]["properties"]["ruleProblems"]
_RP["description"] += " " + _V206 + _UK["stored"]
_PUB = PATHS["/admin/config/{doc}/publish"]["post"]
_PUB["description"] = (_PUB.get("description", "") + " " + _V206 + "onboarding: " + _CR["publishRules"]["baseYear"] + " Problem: " + _CR["publishRules"]["baseYearProblem"] + ". " + _CR["publishRules"]["inUse"]).strip()
