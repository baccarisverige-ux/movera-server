# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.295 (M16): a case says who drives,
# in which car (contract.json#caseDriver).
_CD = C["caseDriver"]
assert "driver" not in S["Incident"]["properties"] and "IncidentDriver" not in S
S["IncidentDriver"] = {"type": "object", "required": ["name"], "description": "v0.18.295 (contract.json#caseDriver): " + _CD["absent"] + " " + _CD["noPhone"],
    "properties": {"name": {"type": "string", "minLength": 1, "description": _CD["name"]},
                   "car": {"type": "string", "minLength": 1, "description": _CD["car"]},
                   "plate": {"type": "string", "minLength": 1, "description": _CD["plate"]}}}
S["Incident"]["properties"]["driver"] = {"allOf": [ref("IncidentDriver")], "description": "v0.18.295 (contract.json#caseDriver): " + _CD["rule"] + " " + _CD["feed"]}
