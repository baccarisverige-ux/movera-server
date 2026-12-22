# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.231 (job 19 package C, owner
# 2026-12-22): automatic messages, finish, stars, a chat that becomes free by itself, admin and person fields, alerts and live
# events of tickets without a zone, a blocked rider's limited session. Additive, optional; nothing removed.
_SD231 = C["supportDesk"]
_V231 = "v0.18.231 (contract.json#supportDesk."
_AM = _SD231["autoMessages"]
_ST231 = S["SupportTicket"]["properties"]
_name231 = obj(OrderedDict([("adminId", ref("Id")), ("name", s("First name; absent until set."))]), ["adminId"])
S["SupportAutoMessage"] = obj(OrderedDict([
    ("id", s(_AM["ids"], pattern="^[A-Za-z0-9_-]{1,40}$")),
    ("when", s(" ".join(k + ": " + v for k, v in _AM["whenRules"].items()), enum=_AM["when"])),
    ("on", {**b("Default false: off until an admin switches it on."), "default": False}),
    ("minutes", i("Needed for support_silent and person_silent; refused on the others.", minimum=1, maximum=10080)),
    ("text", obj(OrderedDict([(k, s(minLength=1, maxLength=1000)) for k in ("sv", "fr", "en")]), ["sv", "fr", "en"], _AM["name"], addl=False)),
]), ["id", "when", "on", "text"], _V231 + "autoMessages): " + _AM["limits"], addl=False)
_SS231 = S["SupportSettings"]["properties"]
for _f in ("autoMessages", "autoFreeMinutes"):
    assert _f not in _SS231, "SupportSettings." + _f + " exists before v0.18.231"
_SS231["autoMessages"] = arr(ref("SupportAutoMessage"), maxItems=30, description=_V231 + "autoMessages): " + _AM["note"] + " " + _AM["save"])
_AF = _SD231["autoFree"]
_SS231["autoFreeMinutes"] = i(_V231 + "autoFree): " + _AF["rule"] + " " + _AF["setting"], minimum=_AF["minutes"]["min"], maximum=_AF["minutes"]["max"], default=_AF["minutes"]["default"])
PATHS["/admin/support/settings"]["put"]["description"] += " " + _V231 + "autoFree.setting): " + _AF["setting"] + " " + _V231 + "autoMessages.save): " + _AM["save"] + " " + _AM["limits"]
S["TicketMessage"]["properties"]["auto"] = s(_V231 + "autoMessages.message): " + _AM["message"], enum=_AM["when"])
# Finish.
_FI = _SD231["finish"]
S["TicketFinishCommand"] = obj(OrderedDict([("text", s("Sent first, as an ordinary answer.", minLength=1, maxLength=5000))]), (), _V231 + "finish): " + _FI["route"], addl=False)
op("post", "/admin/tickets/{ticketId}/finish", "adminTicketFinish", "Finish a conversation", ["admin"], "Admin · Support",
   params=[pref("TicketId")], body="TicketFinishCommand", ok=(200, "SupportTicket"), mutation=True, permission="support.reply", desc=_V231 + "finish): " + _FI["route"] + " " + _FI["errors"])
# Stars.
_FB = _V231 + "feedback): "
S["TicketFeedback"]["properties"] = OrderedDict([("stars", i(_FB + "1-5.", minimum=1, maximum=5)), ("text", S["TicketFeedback"]["properties"]["text"])])
del S["TicketFeedback"]["required"]
S["TicketFeedback"]["anyOf"] = [{"required": ["stars"]}, {"required": ["text"]}]
_ST231["feedback"]["properties"]["stars"] = i(_FB + "absent when the person gave only a comment.", minimum=1, maximum=5)
_ST231["feedback"]["properties"]["text"]["description"] = _FB + "an empty string when the person gave only stars."
# The admin's and the person's views.
_AS = _SD231["adminState"]
for _f in ("person", "takenAt", "notFinished", "leftAt", "leftReason", "leftBy", "workedBefore", "unread"):
    assert _f not in _ST231, "SupportTicket." + _f + " exists before v0.18.231"
_A231 = _V231 + "adminState): "
_ST231["person"] = obj(OrderedDict([("firstName", s()), ("blocked", b())]), (), _A231 + _AS["person"])
_ST231["takenAt"] = {"allOf": [ref("Timestamp")], "description": _A231 + _AS["takenAt"]}
_ST231["notFinished"] = b(_A231 + _AS["notFinished"])
_ST231["leftAt"] = {"allOf": [ref("Timestamp")], "description": _A231 + _AS["left"]}
_ST231["leftReason"] = s(_A231 + _AS["left"], enum=["left", "auto", "staff_off"])
_ST231["leftBy"] = {**_name231, "description": _A231 + _AS["left"]}
_ST231["workedBefore"] = arr(s(), description=_A231 + _AS["workedBefore"])
_ST231["unread"] = b(_V231 + "personUnread): " + _SD231["personUnread"]["rule"])
def _add231(path, method, text):
    o = PATHS[path][method]
    o["description"] = (o.get("description", "") + " " + text).strip()
_add231("/admin/tickets/{ticketId}/leave", "post", _A231 + _AS["left"])
_add231("/admin/tickets", "get", _V231 + "fallbackCountry): " + _SD231["fallbackCountry"]["rule"])
_add231("/support/tickets/{ticketId}", "get", _V231 + "personUnread): " + _SD231["personUnread"]["rule"])
# Alerts and live events of a ticket without a zone.
_add231("/admin/alerts/book", "get", C["alertDesk"]["noZoneTickets"])
S["AdminLiveEvent"]["properties"]["country"] = s(C["adminLiveEvents"]["noZoneTickets"], pattern="^[A-Z]{2}$")
_add231("/admin/events", "get", C["adminLiveEvents"]["noZoneTickets"])
# Staff message to a rider; the chat of a finished ride.
_add231("/admin/riders/{riderId}/message", "post", "(contract.json#chat.adminMessage.push) " + C["chat"]["adminMessage"]["push"])
_add231("/trips/{tripId}/messages", "post", "v0.18.231 (contract.json#chat.window): support cannot write after the trip has ended either: 409 chat_closed.")
# A blocked rider's limited session.
_LS = C["riderModeration"]["limitedSession"]
_VLS = "v0.18.231 (contract.json#riderModeration.limitedSession): "
for _n in ("OtpVerifyRequest", "ProviderSignInRequest", "BiometricRefreshRequest"):
    assert "limitedSession" not in S[_n]["properties"]
    S[_n]["properties"]["limitedSession"] = {**b(_VLS + _LS["signIn"]), "default": False}
for _n in ("AuthTokens", "BiometricSignInTokens"):
    S[_n]["properties"]["limited"] = b(_VLS + "rider only, true = this session is limited now: support and account status only.")
for _list, _mark in ((_LS["open"], True), (_LS["runningRide"]["open"], "running-ride")):
    for _x in _list:
        _m, _p = _x.split(" ")
        PATHS[_p][_m.lower()]["x-limited-session"] = _mark
for _p231 in ("/support/tickets", "/support/tickets/{ticketId}/messages"):
    _add231(_p231, "post", _VLS + _LS["limits"]["rule"])
