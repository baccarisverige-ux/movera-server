# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.317 (owner 2026-12-25): a private
# note on a support conversation that stays open. Additive; nothing removed.
_PN = C["supportDesk"]["privateNote"]
_V317 = "v0.18.317 (contract.json#supportDesk.privateNote): "
S["TicketNoteCommand"] = obj(OrderedDict([("note", s("The private note.", minLength=1, maxLength=2000))]), ["note"], _V317 + _PN["rule"])
assert "notes" not in S["SupportTicket"]["properties"], "SupportTicket.notes exists before v0.18.317"
S["SupportTicket"]["properties"]["notes"] = arr(obj(OrderedDict([("adminFirstName", s()), ("at", ref("Timestamp")), ("text", s(maxLength=2000))]), ["at", "text"]), description=_V317 + _PN["read"] + " " + _PN["person"])
op("post", "/admin/tickets/{ticketId}/note", "adminTicketNote", "Save a private note on a conversation", ["admin"], "Admin \u00b7 Support",
   params=[pref("TicketId")], body="TicketNoteCommand", ok=(200, "SupportTicket"), mutation=True, permission="support.reply",
   desc=_V317 + " ".join(_PN[_k] for _k in ("rule", "changesNothing", "who", "person", "log")))
# The clock beside the zone, for staff who may not read the zones.
_TZ317 = C["supportDesk"]["timeZone"] + " (contract.json#supportDesk.timeZone)"
_ST317 = S["SupportTicket"]["properties"]
assert "timeZone" not in _ST317 and "timeZone" not in _ST317["trip"]["properties"]
_ST317["timeZone"] = s(_TZ317)
_ST317["trip"]["properties"]["timeZone"] = s("The clock of the ride's zone (contract.json#supportDesk.timeZone).")
