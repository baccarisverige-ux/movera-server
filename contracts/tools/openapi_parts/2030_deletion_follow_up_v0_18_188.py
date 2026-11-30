# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.188 (owner 2026-11-29 "safe way",
# "add a section in admin for drivers' and riders' deleted account history"): the driver's direct delete opens one
# account_deletion follow-up ticket; the admin deleted accounts history (contract.json#deletionFollowUp).
_DF = C["deletionFollowUp"]
_V188 = "v0.18.188 (contract.json#deletionFollowUp): "
_dd = PATHS["/driver/account/deletion"]["post"]
_dd["description"] = (_dd.get("description", "") + " " + _V188 + _DF["ticket"] + " " + _DF["followUpOnly"]).strip()
_tk = PATHS["/support/tickets"]["post"]
_tk["description"] = (_tk.get("description", "") + " " + _V188 + _DF["serverOnly"]).strip()
for _n in ("DeletedAccount", "DeletedAccountPage"):
    assert _n not in S, _n + " exists before v0.18.188"
for _p in ("/admin/deleted-accounts", "/admin/deleted-accounts.csv"):
    assert _p not in PATHS, _p + " exists before v0.18.188"
_N0 = i(minimum=0)
S["DeletedAccount"] = obj(OrderedDict([
    ("accountKind", s(enum=["driver", "rider"])),
    ("accountId", ref("Id")),
    ("requestedAt", ref("Timestamp")),
    ("startedBy", s("person = the user in the app; admin is reserved (no admin deletion action exists).", enum=["person", "admin"])),
    ("status", s(enum=["closed", "erased"])),
    ("eraseDueAt", ref("Timestamp")),
    ("daysLeft", i("Only while closed: whole days until eraseDueAt (0 when due).", minimum=0)),
    ("erasedAt", ref("Timestamp")),
    ("country", s(pattern="^[A-Z]{2}$")),
    ("firstName", s("Only before the erase.", maxLength=100)),
    ("ticketId", ref("Id")),
    ("kept", obj(OrderedDict([("trips", _N0), ("earningsEntries", _N0), ("walletEntries", _N0), ("debts", _N0)]),
              ["trips", "earningsEntries", "walletEntries", "debts"], "Kept by law, counts only.", addl=False)),
]), ["accountKind", "accountId", "requestedAt", "startedBy", "status", "eraseDueAt", "kept"], _V188 + _DF["privacy"], addl=False)
S["DeletedAccountPage"] = obj(OrderedDict([("items", {"type": "array", "items": ref("DeletedAccount"), "maxItems": 200}), ("nextCursor", s())]),
                              ["items"], _V188 + "newest request first.", addl=False)
_DQ = [{"name": "kind", "in": "query", "required": True, "schema": s(enum=["driver", "rider"])},
       {"name": "from", "in": "query", "required": False, "schema": s(format="date")},
       {"name": "to", "in": "query", "required": False, "schema": s(format="date")},
       {"name": "country", "in": "query", "required": False, "schema": s(pattern="^[A-Z]{2}$")},
       {"name": "zoneId", "in": "query", "required": False, "schema": ref("Id")}]
op("get", "/admin/deleted-accounts", "adminDeletedAccounts", "Deleted accounts history (drivers or riders)", ["admin"], "Admin · Riders",
   params=_DQ + [{"name": "cursor", "in": "query", "required": False, "schema": s()},
                 {"name": "limit", "in": "query", "required": False, "schema": i(minimum=1, maximum=200, default=50)}],
   ok=(200, "DeletedAccountPage"), permission="drivers.read", read_only=True, desc=_V188 + _DF["history"] + " " + _DF["privacy"])
op("get", "/admin/deleted-accounts.csv", "adminDeletedAccountsCsv", "The same history as a CSV file", ["admin"], "Admin · Riders",
   params=_DQ, permission="drivers.read", content={"text/csv": {"schema": {"type": "string"}}}, ok_desc="CSV file", desc=_V188 + _DF["csv"])
# Owner 2026-11-29 "Yes, 30 days alert": the follow-up deadline setting and the overdue mark (contract.json#deletionFollowUp.deadline).
_DL = _V188 + _DF["deadline"]
_ST = S["SupportTicket"]["properties"]
assert "followUpDueAt" not in _ST, "SupportTicket.followUpDueAt exists before v0.18.188"
_ST["followUpDueAt"] = {"allOf": [ref("Timestamp")], "description": "Admin views, account_deletion tickets only: createdAt + deletionFollowUpDays. " + _DL}
_ST["late"]["properties"]["followUp"] = b("v0.18.188: an account_deletion ticket still open or pending after followUpDueAt (absent on other tickets).")
_SS = S["SupportSettings"]["properties"]
assert "deletionFollowUpDays" not in _SS, "SupportSettings.deletionFollowUpDays exists before v0.18.188"
_SS["deletionFollowUpDays"] = dflt(i("Days before an open account_deletion follow-up ticket raises the deletion_follow_up alert. PUT without it keeps the stored value.", minimum=1, maximum=365), C["supportDesk"]["settings"]["defaults"]["deletionFollowUpDays"])
# Owner 2026-11-29: a driver reactivates within the erase window by signing in (contract.json#deletionFollowUp.reactivation).
_RA = _V188 + _DF["reactivation"]
_AT = S["AuthTokens"]["properties"]
assert "reactivated" not in _AT, "AuthTokens.reactivated exists before v0.18.188"
_AT["reactivated"] = b("Driver only, true once: this sign-in restored a deleted account within the window (show the welcome-back text). " + _RA)
_DA = S["DeletedAccount"]["properties"]
_DA["status"] = s(enum=["closed", "erased", "reactivated"])
_DA["reactivatedAt"] = {"allOf": [ref("Timestamp")], "description": _V188 + _DF["historyReactivated"]}
_dd["description"] = _dd["description"] + " " + _RA
