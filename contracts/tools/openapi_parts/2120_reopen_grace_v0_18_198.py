# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.198 (owner 2026-12-03 "Stay
# online if quick", decision 3 amended): the reopen grace, DriverAppConfig.offers.autoOffline.reopenGraceSeconds and
# Driver.resumeOnline (contract.json#reopenGrace).
_RG = C["reopenGrace"]
_V198 = "v0.18.198 (contract.json#reopenGrace): "
_AO = S["DriverAppConfig"]["properties"]["offers"]["properties"]["autoOffline"]["properties"]
assert "reopenGraceSeconds" not in _AO and "resumeOnline" not in S["Driver"]["properties"]
_AO["reopenGraceSeconds"] = i(_V198 + _RG["note"] + " " + _RG["off"] + " " + _RG["admin"], minimum=_RG["range"][0], maximum=_RG["range"][1], default=C["configDefaults"]["reopenGraceSeconds"])
S["Driver"]["properties"]["resumeOnline"] = b(_V198 + _RG["server"] + " " + _RG["driver"])
