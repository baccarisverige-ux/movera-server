# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.202 (owner 2026-12-04 driver
# Meddelanden tab; Fable decisions): Notification.group / important / data.deviceName, GET /notifications group and
# excludeGroup, GET /notifications/unread-counts, SupportTicket.origin (contract.json#driverNoticeGroups).
_NG = C["driverNoticeGroups"]
_G = list(_NG["groups"])
_V202 = "v0.18.202 (contract.json#driverNoticeGroups): "
_NP = S["Notification"]["properties"]
assert not {"group", "important", "data"} & set(_NP) and "origin" not in S["SupportTicket"]["properties"]
_NP["group"] = s(_V202 + "set by the server from the one table " + _NG["table"] + "; absent = no group (rider notices, kinds not in the table, older rows). " + _NG["note"], enum=_G)
_NP["important"] = b(_V202 + _NG["important"])
_NP["data"] = obj(OrderedDict([
    ("ticketId", {**ref("Id"), "description": "support_reply / movera_message: the ticket to open."}),
    ("deviceName", s(_V202 + _NG["deviceName"], maxLength=60)),
]), (), _V202 + "the notice's extra data (open; data.texts is never sent). Known keys listed.")
S["NotificationUnreadCounts"] = obj(OrderedDict([
    ("total", i("Every unread bell row.", minimum=0)),
    ("important", i("Unread rows with important true.", minimum=0)),
    ("byGroup", obj(OrderedDict([(g, i(minimum=0)) for g in _G]), _G, "Unread rows per group (0 when none).", addl=False)),
    ("ungrouped", i("Unread rows without a group.", minimum=0)),
]), ("total", "important", "byGroup", "ungrouped"), _V202 + _NG["unreadCounts"], addl=False)
_LP = PATHS["/notifications"]["get"]["parameters"]
_at = next(k for k, p in enumerate(_LP) if p.get("name") == "unreadOnly") + 1
_LP[_at:_at] = [q("group", {"type": "string", "enum": _G}, _V202 + _NG["filters"], multi=True),
                q("excludeGroup", {"type": "string", "enum": _G}, _V202 + "every row except these groups (see group).", multi=True)]
op("get", "/notifications/unread-counts", "getNotificationUnreadCounts", "Unread notices: total, important, per group", ["rider", "driver"],
   "Notifications & messages", ok=(200, "NotificationUnreadCounts"), desc=_V202 + _NG["unreadCounts"])
S["SupportTicket"]["properties"]["origin"] = s(_V202 + _NG["moveraMessage"], enum=["person", "movera"], default="person")
S["Notification"]["if"] = {"properties": {"kind": {"const": "movera_message"}}, "required": ["kind"]}
S["Notification"]["then"] = {"required": ["important"], "properties": {"important": {"const": True}}}
