# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.308: who opens a support
# conversation, an answer takes a free one, who had it (contract.json#supportDesk.access, history).
_AC = C["supportDesk"]["access"]
_HI = C["supportDesk"]["history"]
_V308 = "v0.18.308 (contract.json#supportDesk.access): "
_H308 = "v0.18.308 (contract.json#supportDesk.history): "
_ST308 = S["SupportTicket"]["properties"]
assert not {"canOpen", "history", "endedBy"} & set(_ST308)
_ST308["canOpen"] = {"type": "boolean", "description": "Staff views only. " + _V308 + _AC["row"]}
_ST308["history"] = {
    "type": "array",
    "description": "GET /admin/tickets/{ticketId} and the command answers only. " + _H308 + _HI["rule"] + " " + _HI["gaps"],
    "items": {
        "type": "object",
        "properties": {
            "adminFirstName": {"type": "string"},
            "from": {"type": "string", "format": "date-time"},
            "until": {"type": "string", "format": "date-time"},
            "ended": {"type": "string", "enum": list(_HI["ended"])},
        },
    },
}
_ST308["endedBy"] = {
    "type": "object",
    "description": "Staff views only. " + _H308 + _HI["endedBy"],
    "properties": {"adminFirstName": {"type": "string"}, "at": {"type": "string", "format": "date-time"}},
}
_ST308["subject"]["description"] = (_ST308["subject"].get("description", "") + " " + _V308 + "an empty string on a staff row with canOpen false.").strip()
for _p308, _m308, _t308 in (
    ("/admin/tickets", "get", _AC["rule"] + " " + _AC["row"] + " " + _AC["search"]),
    ("/admin/tickets/{ticketId}", "get", _AC["rule"] + " " + _AC["refused"] + " " + _AC["readingTakesNothing"]),
    ("/admin/tickets/{ticketId}/claim", "post", _AC["commandRefused"]),
    ("/admin/tickets/{ticketId}/reply", "post", _AC["answerTakes"] + " " + _AC["commandRefused"]),
    ("/admin/tickets/{ticketId}/finish", "post", _AC["answerTakes"] + " " + _AC["commandRefused"]),
    ("/admin/tickets/{ticketId}/assign", "post", _AC["handOver"]),
    ("/admin/tickets/{ticketId}/reopen", "post", _AC["reopen"]),
    ("/admin/tickets/{ticketId}/close", "post", _AC["movera"]),
    ("/admin/drivers/{driverId}/message", "post", _AC["movera"]),
):
    _o308 = PATHS[_p308][_m308]
    _o308["description"] = (_o308.get("description", "") + " " + _V308 + _t308).strip()
