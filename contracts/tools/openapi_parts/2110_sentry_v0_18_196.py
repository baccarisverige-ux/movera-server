# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.196 (Sentry crash reporting, owner 2026-12-02,
# EU region, next to the crash catcher and the bug log): the apps' per-app switch (GET /telemetry/sentry-switch) and the admin
# Crashes & errors › Sentry tab, read through the server only (contract.json#sentry).
_SN = C["sentry"]
_V196 = "v0.18.196 (contract.json#sentry): "
for _n in ("SentrySwitch", "AdminSentrySettings", "AdminSentrySettingsCommand", "AdminSentryIssue", "AdminSentryIssuePage", "AdminSentryEvent",
           "AdminSentryPerson", "AdminSentryIssueDetail", "AdminSentryView", "AdminSentryViewPage"):
    assert _n not in S, _n + " exists before v0.18.196"
_SAPP = s(enum=["rider", "driver", "admin"])
S["SentrySwitch"] = obj({"on": b("Start Sentry (only when the app's DSN is also set).")}, ["on"], _V196 + _SN["init"] + " " + _SN["setting"], addl=False)
_SAPPS = obj(OrderedDict([("rider", b()), ("driver", b()), ("admin", b())]), (), "One switch per app (default off until the owner turns it on).", addl=False)
S["AdminSentrySettings"] = obj(OrderedDict([("configured", b("SENTRY_API_TOKEN and SENTRY_ORG are set on the server.")), ("apps", _SAPPS),
                                            ("keepDays", i("How long the view log is kept (default 90).", minimum=1, maximum=365))]),
                               ["configured", "apps", "keepDays"], _V196 + _SN["setting"] + " " + _SN["server"], addl=False)
S["AdminSentrySettingsCommand"] = obj(OrderedDict([("apps", _SAPPS), ("keepDays", i(minimum=1, maximum=365))]), (), _V196 + _SN["setting"], addl=False)
S["AdminSentryIssue"] = obj(OrderedDict([
    ("issueId", s()), ("shortId", s()), ("title", s()), ("culprit", s()), ("level", s()), ("status", s()),
    ("count", i(minimum=0)), ("userCount", i(minimum=0)), ("firstSeen", ref("Timestamp")), ("lastSeen", ref("Timestamp")),
]), ["issueId", "title", "count", "userCount", "lastSeen"], _V196 + _SN["admin"], addl=False)
S["AdminSentryIssuePage"] = obj(OrderedDict([("items", arr(ref("AdminSentryIssue"))), ("nextCursor", {"oneOf": [s(), {"type": "null"}]})]),
                                ["items", "nextCursor"], _V196 + _SN["admin"], addl=False)
S["AdminSentryPerson"] = obj(OrderedDict([
    ("role", s(enum=["rider", "driver", "admin"])), ("subjectId", s()), ("label", s("e.g. Rider #1234 (every admin).")),
    ("firstName", s("Only for the roles super and support.")), ("phone", s("Only for the roles super and support.")),
]), ["role", "subjectId", "label"], _V196 + _SN["person"], addl=False)
S["AdminSentryEvent"] = obj(OrderedDict([
    ("eventId", s()), ("at", ref("Timestamp")), ("message", s()), ("release", s()), ("platform", s()), ("os", s()), ("device", s()),
    ("frames", arr(s(), maxItems=20)), ("breadcrumbs", arr(s(), maxItems=30)), ("person", ref("AdminSentryPerson")),
]), ["eventId", "at"], _V196 + _SN["admin"] + " " + _SN["person"], addl=False)
S["AdminSentryIssueDetail"] = obj(OrderedDict([("issue", ref("AdminSentryIssue")), ("events", arr(ref("AdminSentryEvent"), maxItems=10))]),
                                  ["issue", "events"], _V196 + _SN["admin"], addl=False)
S["AdminSentryView"] = obj(OrderedDict([
    ("viewId", ref("Id")), ("adminId", s()), ("adminRole", s()), ("app", _SAPP), ("issueId", s("An issue id, or list for an issue-list read.")),
    ("persons", arr(s("role:subjectId"))), ("revealed", b("The first name and phone were shown.")), ("viewedAt", ref("Timestamp")),
]), ["viewId", "adminId", "adminRole", "app", "issueId", "persons", "revealed", "viewedAt"], _V196 + _SN["person"], addl=False)
S["AdminSentryViewPage"] = obj(OrderedDict([("items", arr(ref("AdminSentryView"))), ("nextCursor", {"oneOf": [s(), {"type": "null"}]})]),
                               ["items", "nextCursor"], _V196 + _SN["person"], addl=False)
for _p in ("/admin/sentry/views", "/telemetry/sentry-switch", "/admin/sentry/settings", "/admin/sentry/{app}/issues", "/admin/sentry/{app}/issues/{issueId}"):
    assert _p not in PATHS, _p + " exists before v0.18.196"
_o = op("get", "/telemetry/sentry-switch", "getSentrySwitch", "Is Sentry on for this app", ["rider", "driver", "admin"], "Telemetry",
        params=[{"name": "app", "in": "query", "required": False, "schema": _SAPP, "description": "Before sign-in the app names itself; signed in, the caller's own app is used when it is left out; neither = { on: false }."}], ok=(200, "SentrySwitch"), desc=_V196 + _SN["init"] + " " + _SN["sent"] + " " + _SN["neverSent"])
_o["security"] = [{}, {"bearerAuth": []}]
_SA = {"name": "app", "in": "path", "required": True, "schema": _SAPP}
_SI = {"name": "issueId", "in": "path", "required": True, "schema": s(pattern="^[0-9]{1,20}$")}
op("get", "/admin/sentry/settings", "adminGetSentrySettings", "Sentry: configured + one switch per app", ["admin"], "Admin · System", ok=(200, "AdminSentrySettings"), desc=_V196 + _SN["setting"] + " " + _SN["server"])
op("put", "/admin/sentry/settings", "adminPutSentrySettings", "Turn Sentry on or off per app", ["admin"], "Admin · System", body="AdminSentrySettingsCommand",
   ok=(200, "AdminSentrySettings"), mutation=True, permission="settings.publish", desc=_V196 + _SN["setting"])
op("get", "/admin/sentry/{app}/issues", "adminListSentryIssues", "Sentry issues of one app, last seen first", ["admin"], "Admin · System",
   params=[_SA, {"name": "cursor", "in": "query", "required": False, "schema": s(maxLength=200)},
           {"name": "view", "in": "query", "required": False, "schema": s("open = an admin opened the list (logged in sentry_views); the automatic refresh sends none.", enum=["open"])}], ok=(200, "AdminSentryIssuePage"), desc=_V196 + _SN["admin"] + " " + _SN["server"])
op("get", "/admin/sentry/views", "adminListSentryViews", "Sentry view log, newest first", ["admin"], "Admin · System",
   params=[{"name": "cursor", "in": "query", "required": False, "schema": s(maxLength=200)}, {"name": "limit", "in": "query", "required": False, "schema": i(minimum=1, maximum=200)}],
   ok=(200, "AdminSentryViewPage"), permission="audit.read", desc=_V196 + _SN["person"])
op("get", "/admin/sentry/{app}/issues/{issueId}", "adminGetSentryIssue", "One Sentry issue with its latest events and the person", ["admin"], "Admin · System",
   params=[_SA, _SI], ok=(200, "AdminSentryIssueDetail"), desc=_V196 + _SN["admin"] + " " + _SN["person"])
