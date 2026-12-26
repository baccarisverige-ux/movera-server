# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.323: Yes or No under the AI's
# answer; before part 2420, which marks the routes a paused rider keeps. The rest of it: part 3230.
_AI = C["supportDesk"]["aiFirst"]
_V323 = "v0.18.323 (contract.json#supportDesk.aiFirst): "
S["TicketSolvedAnswer"] = {"oneOf": [obj(OrderedDict([(_k, b(_d))]), [_k]) for _k, _d in (
    ("solved", "The answer to Is your problem solved?: Yes = true, No = false."), ("person", "The answer to Do you want to talk to an agent?: Yes = true, No = false."))],
    "description": _V323 + _AI["solvedCall"]}
op("post", "/support/tickets/{ticketId}/solved", "answerTicketSolved", "Answer the open question under the AI's answer", ["rider", "driver"], "Support",
   params=[pref("TicketId")], body="TicketSolvedAnswer", ok=(200, "SupportTicket"), mutation=True, desc=_V323 + _AI["solvedCall"])
