# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.210 (rider groups; Lane C job 1,
# Rules plan/LANE-C-JOB1-STEPS-S2.md): Admin > Riders > Promotions > Groups. A group = name + rules (all must match) +
# optional max riders with a wait list. No promotion, no dates. Built-ins (new, loyal, inactive) are server groups.
# (contract.json#riderGroups).
_RG = C["riderGroups"]
_V210 = "v0.18.210 (contract.json#riderGroups): "
assert "RiderGroup" not in S and "/admin/rider-groups" not in PATHS
_RGL = _RG["limits"]
_RKEYS = list(_RG["ruleKeys"].keys())
assert not set(_RKEYS) & set(_RG["forbiddenKeys"]), "a forbidden key in ruleKeys"
S["RiderGroupRuleKey"] = s(_V210 + "the allowed filters only (" + _RG["privacy"] + ")", enum=_RKEYS)
S["RiderGroupRule"] = obj(OrderedDict([
    ("key", ref("RiderGroupRuleKey")),
    ("op", s("; ".join(k + ": " + v for k, v in _RG["ops"].items()) + ". Each key lists its ops in contract.json#riderGroups.ruleKeys.", enum=list(_RG["ops"].keys()))),
    ("value", {"description": "By the key's valueType: " + "; ".join(k + ": " + v for k, v in _RG["valueTypes"].items()) + ".",
               "oneOf": [n(minimum=0), s(maxLength=20), b(), arr(s(maxLength=64), minItems=1, maxItems=50, uniqueItems=True)]}),
    ("periodDays", {"description": _RG["periodNote"], "oneOf": [i(enum=_RG["periodDays"]), {"type": "null"}]}),
    ("categoryIds", arr(ref("CategoryId"), minItems=1, maxItems=_RGL["categoryIdsMax"], uniqueItems=True, description="rides_category only (required there, refused elsewhere).")),
]), ["key", "op", "value"], _V210 + "one rule; a group's rules must all match.", addl=False)
_RULES = arr(ref("RiderGroupRule"), minItems=_RGL["rulesMin"], maxItems=_RGL["rulesMax"])
_NAME = s(minLength=_RGL["nameMin"], maxLength=_RGL["nameMax"])
_MAX = {"description": _RG["maxRiders"], "oneOf": [i(minimum=_RGL["maxRidersMin"], maximum=_RGL["maxRidersMax"]), {"type": "null"}]}
S["RiderGroupUse"] = obj(OrderedDict([("promotionId", ref("Id")), ("name", s()), ("active", b())]), ["promotionId", "name", "active"], _V210 + _RG["inUse"], addl=False)
S["RiderGroupRecount"] = obj(OrderedDict([
    ("state", s("idle = nothing to do; requested = waits for the next run; running; partial = stopped at runSeconds, goes on at the next run.", enum=["idle", "requested", "running", "partial"])),
    ("startedAt", ref("Timestamp")), ("ridersRead", i("Riders read so far in this run.", minimum=0)),
]), ["state"], _V210 + _RG["recount"], addl=False)
S["RiderGroup"] = obj(OrderedDict([
    ("groupId", ref("Id")), ("name", _NAME),
    ("country", {"description": "The group's country (money rules use its currency); null = a built-in for all countries. " + _RG["riderCountry"], "oneOf": [ref("CountryCode"), {"type": "null"}]}),
    ("builtIn", b(_RG["builtIns"]["note"])),
    ("builtInKey", s("Built-ins only.", enum=[k for k in _RG["builtIns"] if k != "note"])),
    ("hint", s("Built-ins only: the one-line hint.")),
    ("rules", arr(ref("RiderGroupRule"), maxItems=_RGL["rulesMax"])),
    ("maxRiders", _MAX), ("whenFull", s("wait_list: first in, first served (the only value).", enum=["wait_list"])),
    ("members", i("Members at the last recount.", minimum=0)), ("waiting", i("On the wait list at the last recount.", minimum=0)),
    ("lastCountedAt", {"oneOf": [ref("Timestamp"), {"type": "null"}], "description": "The last finished recount; null = never counted."}),
    ("recount", ref("RiderGroupRecount")),
    ("status", s(_RG["archive"], enum=["active", "archived"])),
    ("usedBy", arr(ref("RiderGroupUse"))),
    ("version", i(minimum=1)), ("createdAt", ref("Timestamp")), ("updatedAt", ref("Timestamp")),
]), ["groupId", "name", "country", "builtIn", "rules", "maxRiders", "whenFull", "members", "waiting", "lastCountedAt", "recount", "status", "usedBy", "version", "createdAt", "updatedAt"],
    _V210 + _RG["note"] + " " + _RG["permissions"], addl=False)
S["RiderGroupList"] = obj({"items": arr(ref("RiderGroup"))}, ["items"], _V210 + "built-ins first (new, loyal, inactive), then the country's groups by name. Not paged (a country has few groups).")
S["RiderGroupCreate"] = obj(OrderedDict([("name", _NAME), ("country", ref("CountryCode")), ("rules", _RULES), ("maxRiders", _MAX)]),
                            ["name", "country", "rules"], _V210 + "Errors: 400 " + ", ".join(_RG["errors"]["400"]) + ".", addl=False)
S["RiderGroupUpdate"] = obj(OrderedDict([*EV.items(), ("name", _NAME), ("rules", _RULES), ("maxRiders", _MAX)]), ["expectedVersion"],
                            _V210 + "Built-in: 409 built_in_group. Archived: 409 group_archived. New rules or maxRiders while an active promotion uses it: 409 group_in_use. New rules ask for a recount.", addl=False)
S["RiderGroupPreviewRequest"] = obj(OrderedDict([("country", ref("CountryCode")), ("rules", arr(ref("RiderGroupRule"), maxItems=_RGL["rulesMax"])), ("maxRiders", _MAX)]),
                                    ["country", "rules"], _V210 + _RG["preview"], addl=False)
S["RiderGroupExample"] = obj(OrderedDict([("riderId", ref("Id")), ("name", s("First name and the initial of the last word, e.g. Anna K.")), ("rides30", i(minimum=0)),
                                          ("rating", {"oneOf": [n(minimum=1, maximum=5), {"type": "null"}]})]), ["riderId", "name", "rides30", "rating"], addl=False)
S["RiderGroupPreview"] = obj(OrderedDict([
    ("matches", i("Riders who match now.", minimum=0)),
    ("placesLeft", {"oneOf": [i(minimum=0), {"type": "null"}], "description": "maxRiders - matches when maxRiders is set and not reached; 0 when full; null without maxRiders."}),
    ("waiting", i("matches over maxRiders (they would wait); 0 without maxRiders.", minimum=0)),
    ("avgRidesPerMonth", {"oneOf": [n(minimum=0), {"type": "null"}], "description": "Over the matching riders, rides in the last 30 days; null when nobody matches."}),
    ("avgSpentPerMonth", {"oneOf": [ref("Money"), {"type": "null"}], "description": "Over the matching riders, money spent in the last 30 days in the country currency."}),
    ("avgRating", {"oneOf": [n(minimum=1, maximum=5), {"type": "null"}]}),
    ("examples", arr(ref("RiderGroupExample"), maxItems=3, description="Only for admins with riders.viewSensitive; absent otherwise.")),
    ("countedAt", ref("Timestamp")),
]), ["matches", "placesLeft", "waiting", "avgRidesPerMonth", "avgSpentPerMonth", "avgRating", "countedAt"], _V210 + _RG["preview"], addl=False)
S["RiderGroupMember"] = obj(OrderedDict([
    ("riderId", ref("Id")), ("state", s(enum=["member", "waiting"])), ("position", i("1-based place in the first-matched order.", minimum=1)),
    ("firstMatchedAt", ref("Timestamp")), ("name", s("Only with riders.viewSensitive.")),
]), ["riderId", "state", "position", "firstMatchedAt"], _V210 + _RG["maxRiders"], addl=False)
S["RiderGroupMemberPage"] = {"allOf": [ref("Page"), {"type": "object", "properties": {"items": arr(ref("RiderGroupMember"))}}], "description": _V210 + "Page<RiderGroupMember>, by position."}
_RGD = C["configDefaults"]["riderGroups"]
S["RiderGroupSettings"] = obj(OrderedDict([
    ("nightlyRecountOn", {**b("The nightly recount (ships OFF)."), "default": _RGD["nightlyRecountOn"]}),
    ("recountHourLocal", {**i("Hour (Europe/Stockholm) the nightly run starts.", minimum=0, maximum=23), "default": _RGD["recountHourLocal"]}),
    ("runSeconds", {**i("A run stops after this and goes on at the next run.", minimum=5, maximum=600), "default": _RGD["runSeconds"]}),
    ("version", i(minimum=1)),
]), ["nightlyRecountOn", "recountHourLocal", "runSeconds", "version"], _V210 + _RG["recount"], addl=False)
S["RiderGroupSettingsUpdate"] = obj(OrderedDict([*EV.items(), ("nightlyRecountOn", b()), ("recountHourLocal", i(minimum=0, maximum=23)), ("runSeconds", i(minimum=5, maximum=600))]),
                                    ["expectedVersion"], _V210 + "riders.promotions.", addl=False)
PARAMS["GroupId"] = path_id("groupId")
_GID = [pref("GroupId")]
_TAG210 = "Admin · People"
op("get", "/admin/rider-groups", "adminListRiderGroups", "Rider groups", ["admin"], _TAG210,
   params=[q("country", ref("CountryCode")), q("includeArchived", b())], ok=(200, "RiderGroupList"), permission="riders.read", desc=_V210 + _RG["builtIns"]["note"])
op("post", "/admin/rider-groups", "adminCreateRiderGroup", "Create a rider group", ["admin"], _TAG210,
   body="RiderGroupCreate", ok=(201, "RiderGroup"), mutation=True, permission="riders.promotions", desc=_V210 + _RG["privacy"] + " " + _RG["audit"])
op("post", "/admin/rider-groups/preview", "adminPreviewRiderGroup", "Live preview: how many riders match", ["admin"], _TAG210,
   body="RiderGroupPreviewRequest", ok=(200, "RiderGroupPreview"), permission="riders.promotions", desc=_V210 + _RG["preview"])
op("get", "/admin/rider-groups/settings", "adminGetRiderGroupSettings", "Rider group recount settings", ["admin"], _TAG210,
   ok=(200, "RiderGroupSettings"), permission="riders.read", desc=_V210 + _RG["recount"])
op("put", "/admin/rider-groups/settings", "adminUpdateRiderGroupSettings", "Change the rider group recount settings", ["admin"], _TAG210,
   body="RiderGroupSettingsUpdate", ok=(200, "RiderGroupSettings"), mutation=True, permission="riders.promotions", desc=_V210 + _RG["recount"] + " " + _RG["audit"])
op("get", "/admin/rider-groups/{groupId}", "adminGetRiderGroup", "One rider group", ["admin"], _TAG210,
   params=_GID, ok=(200, "RiderGroup"), permission="riders.read", desc=_V210 + "404 not_found reason group_not_found.")
op("put", "/admin/rider-groups/{groupId}", "adminUpdateRiderGroup", "Edit a rider group", ["admin"], _TAG210,
   params=_GID, body="RiderGroupUpdate", ok=(200, "RiderGroup"), mutation=True, permission="riders.promotions", desc=_V210 + _RG["inUse"] + " " + _RG["audit"])
op("delete", "/admin/rider-groups/{groupId}", "adminArchiveRiderGroup", "Archive a rider group", ["admin"], _TAG210,
   params=_GID + [q("expectedVersion", i(minimum=1))], ok=(200, "RiderGroup"), mutation=True, permission="riders.promotions",
   desc=_V210 + _RG["archive"] + " " + _RG["inUse"] + " expectedVersion is required (409 version_mismatch).")
op("post", "/admin/rider-groups/{groupId}/recount", "adminRecountRiderGroup", "Recount now", ["admin"], _TAG210,
   params=_GID, ok=(202, "RiderGroup"), mutation=True, permission="riders.promotions", desc=_V210 + _RG["recount"])
op("get", "/admin/rider-groups/{groupId}/riders", "adminListRiderGroupRiders", "Members or wait list of a rider group", ["admin"], _TAG210,
   params=_GID + [q("state", s(enum=["member", "waiting"])), pref("Cursor"), pref("Limit")], ok=(200, "RiderGroupMemberPage"), permission="riders.read",
   desc=_V210 + _RG["permissions"])
