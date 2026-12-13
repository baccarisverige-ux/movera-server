# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.221 (NETERR-HELD): the driver app
# holds network failures without an answer while it is not on screen and sends one bucketed summary
# (contract.json#sentryTest.netErrors.held). Text only: no new field, path or schema.
_NH = C["sentryTest"]["netErrors"]["held"]
_V221 = "v0.18.221 (contract.json#sentryTest.netErrors.held): "
_SW = S["SentrySwitch"]["properties"]["netErrors"]
assert "netErrors.held" not in _SW.get("description", "")
_SW["description"] = (_SW.get("description", "") + " " + _V221 + _NH["scope"] + " " + _NH["rule"] + " " + _NH["summary"] + " " + _NH["rateLimit"]).strip()
