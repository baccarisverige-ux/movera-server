# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.299: the staff ticket list carries
# each ticket's newest message; its order, sides, counts; the moment reopened (contract.json#supportDesk.staffLastWords, staffInbox, autoMessages.added).
_SW = C["supportDesk"]["staffLastWords"]
_IN = C["supportDesk"]["staffInbox"]
_AD = C["supportDesk"]["autoMessages"]["added"]
_V299 = "v0.18.299 (contract.json#supportDesk.staffLastWords): "
_LM = S["SupportTicket"]["properties"]["lastMessage"]
_LM["description"] += " " + _V299 + _SW["rule"] + " " + _SW["notesNever"]
_AL = PATHS["/admin/tickets"]["get"]
_AL["description"] = (_AL.get("description", "") + " " + _V299 + _SW["rule"] + " " + _SW["readsNothing"]).strip()
_I299 = "v0.18.299 (contract.json#supportDesk.staffInbox): "
_AL["description"] += " " + _I299 + _IN["note"]
_AL["parameters"] += [q("order", s(enum=["waiting", "newest"], default="waiting"), _I299 + _IN["order"] + " " + _IN["safetyFirst"]),
                      q("personKind", s(enum=["rider", "driver"]), _I299 + _IN["personKind"]),
                      q("stage", s(enum=["new", "ongoing", "closed"]), _I299 + _IN["stage"], multi=True),
                      q("counts", {"type": "boolean", "default": False}, _I299 + _IN["counts"])]
_ST299 = S["SupportTicket"]["properties"]
assert not {"unreadCountForAdmin", "trip", "stage", "personErased"} & set(_ST299)
_ST299["stage"] = s(_I299 + _IN["stage"] + " " + _IN["listOnly"], enum=["new", "ongoing", "closed"])
_ST299["personErased"] = {"type": "boolean", "description": _I299 + _IN["personErased"] + " " + _IN["listOnly"]}
_ST299["unreadCountForAdmin"] = i(_I299 + _IN["unreadCountForAdmin"] + " " + _IN["listOnly"], minimum=0)
_ST299["trip"] = {"type": "object", "required": ["tripId", "startsAt"], "description": _I299 + _IN["trip"] + " " + _IN["listOnly"],
                  "properties": {"tripId": ref("Id"), "startsAt": ref("Timestamp"), "zoneId": ref("Id")}}
_N299 = {"type": "integer", "minimum": 0}
S["TicketSideCounts"] = {"type": "object", "required": ["open", "pending", "resolved", "closed", "new", "ongoing", "unread"], "description": _I299 + _IN["counts"],
                         "properties": {k: dict(_N299) for k in ("open", "pending", "resolved", "closed", "new", "ongoing", "unread")}}
S["SupportTicketPage"]["allOf"][1]["properties"]["counts"] = {"type": "object", "required": ["rider", "driver"], "description": _I299 + _IN["counts"],
                         "properties": {"rider": ref("TicketSideCounts"), "driver": ref("TicketSideCounts")}}
_M299 = "v0.18.299 (contract.json#supportDesk.autoMessages.added): "
for _o, _k in ((S["SupportAutoMessage"]["properties"]["when"], _AD["rule"] + " reopened: " + _AD["whenRules"]["reopened"]), (S["TicketMessage"]["properties"]["auto"], _AD["message"])):
    _o["enum"] = list(_o["enum"]) + _AD["when"]
    _o["description"] += " " + _M299 + _k
_RO299 = PATHS["/admin/tickets/{ticketId}/reopen"]["post"]
_RO299["description"] = (_RO299.get("description", "") + " " + C["supportDesk"]["reopenNotice"]["rule"]).strip()
