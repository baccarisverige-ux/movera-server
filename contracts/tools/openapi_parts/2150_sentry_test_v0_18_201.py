# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.201 (owner 2026-12-04, Rules
# plan/sentry-check-2026-12-04.md): the Sentry test event (POST /admin/sentry/{app}/test, super only), the switch answer's
# testId and netErrors, and the per-app "Send network errors" setting (contract.json#sentryTest).
_ST = C["sentryTest"]
_V201 = "v0.18.201 (contract.json#sentryTest): "
assert "AdminSentryTest" not in S and "/admin/sentry/{app}/test" not in PATHS
for _k in ("netErrors", "testId"):
    assert _k not in S["SentrySwitch"]["properties"], _k
S["SentrySwitch"]["properties"]["netErrors"] = b(_V201 + _ST["switch"] + " " + _ST["netErrors"]["sendsOnly"])
S["SentrySwitch"]["properties"]["testId"] = s(_V201 + _ST["switch"] + " " + _ST["appSends"], pattern="^[0-9a-f]{16}$")
_SAPP201 = s(enum=["rider", "driver", "admin"])
S["AdminSentryTest"] = obj(OrderedDict([
    ("app", _SAPP201), ("testId", s(pattern="^[0-9a-f]{16}$")), ("requestedAt", ref("Timestamp")), ("expiresAt", ref("Timestamp")),
]), ["app", "testId", "requestedAt", "expiresAt"], _V201 + _ST["test"] + " " + _ST["adminShows"], addl=False)
_NE = obj(OrderedDict([("rider", b()), ("driver", b()), ("admin", b())]), (), _V201 + _ST["netErrors"]["setting"], addl=False)
for _n in ("AdminSentrySettings", "AdminSentrySettingsCommand"):
    assert "netErrors" not in S[_n]["properties"], _n
    S[_n]["properties"]["netErrors"] = _NE
S["AdminSentrySettings"]["properties"]["tests"] = obj(OrderedDict([(a, ref("AdminSentryTest")) for a in ("rider", "driver", "admin")]), (),
                                                      "The newest test request per app (only while it has not expired).", addl=False)
op("post", "/admin/sentry/{app}/test", "adminRequestSentryTest", "Ask one app to send one Sentry test event", ["admin"], "Admin · System",
   params=[{"name": "app", "in": "path", "required": True, "schema": _SAPP201}], ok=(202, "AdminSentryTest"), mutation=True,
   desc=_V201 + _ST["test"] + " " + _ST["appSends"] + " " + _ST["adminShows"] + " Role super only (403 forbidden otherwise).")
