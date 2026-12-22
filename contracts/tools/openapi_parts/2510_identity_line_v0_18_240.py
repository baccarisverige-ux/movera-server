# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.240 (plan job 33, Fable 1): the reminder
# info_session_checking (the enum comes from contract.json; the order through part 2480).
assert "info_session_checking" in S["DriverReminder"]["properties"]["kind"]["enum"]
PATHS["/driver/reminders"]["get"]["description"] += " v0.18.240 (contract.json#driverOnboarding.identityCheck.line): info_session_checking: " + C["driverOnboarding"]["reminders"]["kinds"]["info_session_checking"] + " " + C["driverOnboarding"]["identityCheck"]["line"]["checking"]
