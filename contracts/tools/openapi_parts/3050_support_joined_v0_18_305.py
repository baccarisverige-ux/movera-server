# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.305: the line that says a staff
# member joined the conversation (contract.json#supportDesk.joinedLine).
_JL = C["supportDesk"]["joinedLine"]
_V305 = "v0.18.305 (contract.json#supportDesk.joinedLine): "
_AU305 = S["TicketMessage"]["properties"]["auto"]
assert "support_joined" not in _AU305["enum"]
_AU305["enum"] = list(_AU305["enum"]) + ["support_joined"]
_AU305["description"] += " " + _V305 + _JL["rule"] + " " + _JL["message"] + " " + _JL["apps"]
S["SupportTicket"]["properties"]["lastMessage"]["description"] += " " + _V305 + "a support_joined line is never the last message of a list."
