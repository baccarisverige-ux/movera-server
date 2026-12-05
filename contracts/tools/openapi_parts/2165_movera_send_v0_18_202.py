# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.202 job 4 step 3 (Fable
# 2026-12-05): Movera messages to drivers: single send origin movera, bulk send, reopen no-op, reply kind, read on open
# (contract.json#driverNoticeGroups.moveraSend).
_MS = C["driverNoticeGroups"]["moveraSend"]
_V202S = "v0.18.202 (contract.json#driverNoticeGroups.moveraSend): "
S["AdminPersonMessageCommand"]["properties"]["title"] = s(_V202S + "drivers only: the notice title (default: 'Message from Movera' in his language).", minLength=1, maxLength=80)
_dm = PATHS["/admin/drivers/{driverId}/message"]["post"]
_dm["description"] += " " + _V202S + _MS["single"]
S["AdminDriverBulkMessageCommand"] = obj(OrderedDict([
    ("driverIds", arr(ref("Id"), minItems=1, maxItems=_MS["bulkMaxIds"], uniqueItems=True)),
    ("all", {"type": "boolean", "const": True}),
    ("title", s(minLength=1, maxLength=80)),
    ("body", s(minLength=1, maxLength=2000)),
]), ("title", "body"), _V202S + _MS["bulk"] + " Exactly one of driverIds or all.", addl=False,
    oneOf=[{"required": ["driverIds"]}, {"required": ["all"]}])
S["AdminDriverBulkMessageResult"] = obj(OrderedDict([
    ("sendId", ref("Id")), ("queued", i("Drivers the send will reach.", minimum=0)), ("sentBy", ref("Id")), ("sentAt", ref("Timestamp")),
]), ("sendId", "queued", "sentBy", "sentAt"), _V202S + _MS["bulk"], addl=False)
S["AdminDriverBulkMessageStatus"] = obj(OrderedDict([
    ("sendId", ref("Id")), ("all", b()), ("queued", i(minimum=0)), ("sent", i(minimum=0)), ("skipped", i("Blocked or deleted by the time his batch ran.", minimum=0)),
    ("done", b()), ("sentBy", ref("Id")), ("sentAt", ref("Timestamp")),
]), ("sendId", "all", "queued", "sent", "skipped", "done", "sentBy", "sentAt"), _V202S + _MS["all"], addl=False)
op("post", "/admin/drivers/messages", "adminBulkMessageDrivers", "Send a Movera message to several or all drivers", ["admin"], "Admin · Support",
   body="AdminDriverBulkMessageCommand", ok=(202, "AdminDriverBulkMessageResult"), mutation=True, permission=_MS["bulkPermission"], desc=_V202S + _MS["bulk"] + " " + _MS["all"])
op("get", "/admin/drivers/messages/{sendId}", "adminBulkMessageStatus", "Progress of a bulk Movera message", ["admin"], "Admin · Support",
   params=[{"name": "sendId", "in": "path", "required": True, "schema": ref("Id")}], ok=(200, "AdminDriverBulkMessageStatus"), permission=_MS["bulkPermission"], desc=_V202S + _MS["all"])
PATHS["/admin/tickets/{ticketId}/reopen"]["post"]["description"] += " " + _V202S + _MS["reopen"]
PATHS["/admin/tickets/{ticketId}/reply"]["post"]["description"] = (PATHS["/admin/tickets/{ticketId}/reply"]["post"].get("description", "") + " " + _V202S + _MS["reply"]).strip()
PATHS["/support/tickets/{ticketId}"]["get"]["description"] = (PATHS["/support/tickets/{ticketId}"]["get"].get("description", "") + " " + _V202S + _MS["readOnOpen"] + " " + _MS["driverInbox"]).strip()
_tl = PATHS["/admin/tickets"]["get"]["parameters"]
_tl.insert(next(k for k, p in enumerate(_tl) if p.get("name") == "assignedTo") + 1, q("origin", s(enum=["person", "movera"]), _V202S + "only tickets of this origin."))
S["SupportTicket"]["properties"]["unreadForAdmin"] = b(_V202S + _MS["unreadForAdmin"])
# Step 3 fixes (Fable 2026-12-05): dry-run count, close without text on movera tickets.
S["AdminDriverBulkMessageCommand"]["properties"]["dryRun"] = b(_V202S + _MS["dryRun"])
S["AdminDriverBulkMessageCount"] = obj(OrderedDict([("queued", i("Drivers a real send would reach now.", minimum=0))]), ("queued",), _V202S + _MS["dryRun"], addl=False)
_bk = PATHS["/admin/drivers/messages"]["post"]
_bk["responses"]["200"] = {"description": "dryRun: the count only", "headers": HDR_REQ, "content": {"application/json": {"schema": ref("AdminDriverBulkMessageCount")}}}
op("post", "/admin/tickets/{ticketId}/close", "adminTicketClose", "Close a Movera ticket without a message", ["admin"], "Admin · Support",
   params=[pref("TicketId")], body="EmptyCommand", ok=(200, "SupportTicket"), mutation=True, permission=_MS["permission"], desc=_V202S + _MS["close"])
# Step 4d (Fable 2026-12-05): X-Movera-Client on sign-in and token refresh.
_CH = C["driverNoticeGroups"]["clientHeader"]
PARAMS["MoveraClient"] = {"name": "X-Movera-Client", "in": "header", "required": False, "description": _V202S + _CH["note"] + " " + _CH["invalid"] + " " + _CH["web"],
                          "schema": {"type": "string", "maxLength": _CH["maxLength"], "pattern": _CH["pattern"]}}
for _p in ("/auth/otp/verify", "/auth/provider", "/auth/refresh"):
    _ps = PATHS[_p]["post"]["parameters"]
    _ps.insert(len(_ps) - 2, pref("MoveraClient"))
# Fable 2026-12-05: the no-areas rule as a zone setting (default = notify, the old behaviour).
_PAN = C["driverNoticeGroups"]["preferredAreaNotice"]
S["DriverReservations"]["properties"]["noticeWithoutPreferredAreas"] = dflt(b(_V202S + _PAN["rule"] + " " + _PAN["settingNote"]), C["configDefaults"]["reservations"]["noticeWithoutPreferredAreas"])
