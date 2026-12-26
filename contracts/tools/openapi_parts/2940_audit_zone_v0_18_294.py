# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.294 (W1-18): an audit row says its
# zone (contract.json#auditZone).
assert "zoneId" not in S["AuditEntry"]["properties"]
S["AuditEntry"]["properties"]["zoneId"] = {"allOf": [ref("Id")], "description": "v0.18.294 (contract.json#auditZone): " + C["auditZone"]["rule"]}
