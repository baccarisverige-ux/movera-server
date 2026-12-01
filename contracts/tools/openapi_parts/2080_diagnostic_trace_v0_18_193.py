# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.193 (job 0.18.187, owner 2026-11-29, the bug log):
# the apps' diagnostic trace (POST /telemetry/traces, GET /telemetry/trace-switch) and the admin Bug traces
# (list, timeline, global switch, per-person switch, settings) (contract.json#diagnosticTrace).
_DT = C["diagnosticTrace"]
_V193 = "v0.18.193 (contract.json#diagnosticTrace): "
for _n in ("TraceEvent", "TelemetryTrace", "TraceSwitch", "AdminTraceSummary", "AdminTracePage", "AdminTrace", "AdminTraceSettings",
           "AdminTraceSettingsCommand", "AdminTracePersonSwitch", "AdminTracePersonSwitchCommand"):
    assert _n not in S, _n + " exists before v0.18.193"
_AREA = s(enum=list(_DT["areas"].keys()))
_REASON = s(enum=list(_DT["triggers"].keys()))
_TOK = s(pattern=_DT["tokenPattern"])
_FIELD = {"oneOf": [_TOK, {"type": "integer"}, {"type": "boolean"}]}
S["TraceEvent"] = obj(OrderedDict([
    ("t", ref("Timestamp")), ("m", i("Monotonic ms since the app process started.", minimum=0)), ("a", _AREA),
    ("n", s(pattern="^[a-z][a-z0-9_]{0,39}$")),
    ("f", {"type": "object", "maxProperties": _DT["maxFieldsPerEvent"], "additionalProperties": _FIELD, "description": _DT["fields"]}),
]), ["t", "m", "a", "n"], _V193 + _DT["buffer"] + " " + _DT["privacy"], addl=False)
S["TelemetryTrace"] = obj(OrderedDict([
    ("app", s(enum=["driver", "rider", "admin"])), ("platform", s(enum=["android", "ios", "web"])), ("appVersion", s(maxLength=40)),
    ("reason", _REASON), ("detail", _TOK), ("events", arr(ref("TraceEvent"), maxItems=_DT["bufferSize"])),
]), ["app", "reason", "events"], _V193 + _DT["send"] + " " + _DT["limits"], addl=False)
S["TraceSwitch"] = obj(OrderedDict([
    ("enabled", b("The global switch (Admin › Bug traces). false = no trace is sent.")),
    ("on", b("The per-person switch is on now.")), ("until", {"oneOf": [ref("Timestamp"), {"type": "null"}]}),
    ("everyMinutes", i(minimum=1, maximum=60)),
]), ["enabled", "on", "everyMinutes"], _V193 + _DT["switchRead"], addl=False)
_PERSON = obj(OrderedDict([("actor", s(enum=["driver", "rider"])), ("subjectId", ref("Id"))]), ["actor", "subjectId"], addl=False)
S["AdminTraceSummary"] = obj(OrderedDict([
    ("traceId", ref("Id")), ("app", s(enum=["driver", "rider", "admin"])), ("actor", s(enum=["driver", "rider", "admin"])), ("subjectId", ref("Id")),
    ("person", s("h: + 8 hex (the trace_summary person id).")), ("reason", _REASON), ("detail", s()), ("platform", s()),
    ("appVersion", s()), ("eventCount", i(minimum=0)), ("receivedAt", ref("Timestamp")), ("errorId", s("The crash group this error trace belongs to.")),
]), ["traceId", "app", "actor", "subjectId", "person", "reason", "eventCount", "receivedAt"], _V193 + _DT["admin"], addl=False)
S["AdminTracePage"] = obj(OrderedDict([("items", arr(ref("AdminTraceSummary"))), ("nextCursor", {"oneOf": [s(), {"type": "null"}]})]),
                          ["items", "nextCursor"], _V193 + _DT["admin"], addl=False)
S["AdminTrace"] = obj(OrderedDict([("summary", ref("AdminTraceSummary")), ("events", arr(ref("TraceEvent")))]), ["summary", "events"], _V193 + _DT["admin"], addl=False)
_APPS = obj(OrderedDict([("driver", b()), ("rider", b()), ("admin", b())]), (), "One switch per app (default on).", addl=False)
S["AdminTraceSettings"] = obj(OrderedDict([
    ("enabled", b("The master switch.")), ("apps", _APPS), ("keepDays", i(minimum=1, maximum=30)), ("everyMinutes", i(minimum=1, maximum=60)), ("defaultHours", i(minimum=1, maximum=168)),
]), ["enabled", "apps", "keepDays", "everyMinutes", "defaultHours"], _V193 + _DT["server"] + " " + _DT["separation"], addl=False)
S["AdminTraceSettingsCommand"] = obj(OrderedDict([
    ("enabled", b()), ("apps", _APPS), ("keepDays", i(minimum=1, maximum=30)), ("everyMinutes", i(minimum=1, maximum=60)), ("defaultHours", i(minimum=1, maximum=168)),
]), (), _V193 + _DT["server"], addl=False)
S["AdminTracePersonSwitch"] = obj(OrderedDict([("actor", s(enum=["driver", "rider", "admin"])), ("subjectId", ref("Id")), ("on", b()),
                                               ("until", {"oneOf": [ref("Timestamp"), {"type": "null"}]})]), ["actor", "subjectId", "on", "until"], _V193 + _DT["admin"], addl=False)
S["AdminTracePersonSwitchCommand"] = obj({"hours": i("Default trace_settings.defaultHours.", minimum=1, maximum=168)}, (), _V193 + _DT["admin"], addl=False)
for _p in ("/telemetry/traces", "/telemetry/trace-switch", "/admin/traces", "/admin/traces/{traceId}", "/admin/traces/settings",
           "/admin/traces/switches/{actor}/{subjectId}"):
    assert _p not in PATHS, _p + " exists before v0.18.193"
_o = op("post", "/telemetry/traces", "postTelemetryTrace", "App diagnostic trace (bug log)", ["rider", "driver", "admin"], "Telemetry", body="TelemetryTrace",
        ok=(202, None), read_only=True, ok_desc="Accepted (empty body)", desc=_V193 + _DT["send"] + " " + _DT["limits"] + " " + _DT["privacy"] + " " + _DT["admin_panel"])
_o["security"] = [{}, {"bearerAuth": []}]
op("get", "/telemetry/trace-switch", "getTraceSwitch", "Is the bug log on for me", ["rider", "driver", "admin"], "Telemetry", ok=(200, "TraceSwitch"), desc=_V193 + _DT["switchRead"])
_TR = {"name": "traceId", "in": "path", "required": True, "schema": ref("Id")}
_AC = {"name": "actor", "in": "path", "required": True, "schema": s(enum=["driver", "rider", "admin"])}
_SU = {"name": "subjectId", "in": "path", "required": True, "schema": ref("Id")}
_q = lambda nm, sch: {"name": nm, "in": "query", "required": False, "schema": sch}
op("get", "/admin/traces", "adminListTraces", "Bug traces, newest first", ["admin"], "Admin · System",
   params=[_q("app", s(enum=["driver", "rider", "admin"])), _q("reason", _REASON), _q("subjectId", ref("Id")), _q("errorId", ref("Id")), _q("other", s("true = only traces that are not app crashes.", enum=["true", "false"])), _q("cursor", s(maxLength=512)), _q("limit", i(minimum=1, maximum=200))],
   ok=(200, "AdminTracePage"), desc=_V193 + _DT["admin"] + " " + _DT["separation"])
op("get", "/admin/traces/{traceId}", "adminGetTrace", "One bug trace with its events", ["admin"], "Admin · System", params=[_TR], ok=(200, "AdminTrace"), desc=_V193 + _DT["admin"])
op("get", "/admin/traces/settings", "adminGetTraceSettings", "Bug trace settings", ["admin"], "Admin · System", ok=(200, "AdminTraceSettings"), desc=_V193 + _DT["server"])
op("put", "/admin/traces/settings", "adminPutTraceSettings", "Change the bug trace settings (global switch, keep days, every minutes, default hours)", ["admin"], "Admin · System",
   body="AdminTraceSettingsCommand", ok=(200, "AdminTraceSettings"), mutation=True, permission="settings.publish", desc=_V193 + _DT["server"])
op("get", "/admin/traces/switches/{actor}/{subjectId}", "adminGetTraceSwitch", "Is tracing on for this person", ["admin"], "Admin · System",
   params=[_AC, _SU], ok=(200, "AdminTracePersonSwitch"), desc=_V193 + _DT["admin"])
op("put", "/admin/traces/switches/{actor}/{subjectId}", "adminPutTraceSwitch", "Turn tracing on for this person for some hours", ["admin"], "Admin · System",
   params=[_AC, _SU], body="AdminTracePersonSwitchCommand", ok=(200, "AdminTracePersonSwitch"), mutation=True, permission="settings.publish", desc=_V193 + _DT["admin"])
op("delete", "/admin/traces/switches/{actor}/{subjectId}", "adminDeleteTraceSwitch", "Turn tracing off for this person", ["admin"], "Admin · System",
   params=[_AC, _SU], ok=(200, "AdminTracePersonSwitch"), mutation=True, permission="settings.publish", desc=_V193 + _DT["admin"])
