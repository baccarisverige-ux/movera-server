# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.268 (support chat SC-3): the
# person's ticket list carries each ticket's newest message (contract.json#supportDesk.lastWords).
_LW = C["supportDesk"]["lastWords"]
_V268 = "v0.18.268 (contract.json#supportDesk.lastWords): "
assert "lastMessage" not in S["SupportTicket"]["properties"]
S["SupportTicket"]["properties"]["lastMessage"] = {"allOf": [ref("TicketMessage")], "description": _V268 + _LW["rule"] + " " + _LW["readsNothing"] + " " + _LW["notAdmin"]}
_GL = PATHS["/support/tickets"]["get"]
_GL["description"] = (_GL.get("description", "") + " " + _V268 + _LW["readsNothing"]).strip()
