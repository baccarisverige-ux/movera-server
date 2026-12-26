# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.272 (L on 0.18.271): only a Super
# admin with a fresh second factor changes bankPayouts.on, on every write path; audited (contract.json#bankPayouts).
_BP2 = C["bankPayouts"]
_V272 = "v0.18.272 (contract.json#bankPayouts): "
for _n in ("ConfigPublishCommand", "ConfigDraftUpdate"):
    if _n not in S:
        continue
    assert "totpCode" not in S[_n]["properties"], _n
    S[_n]["properties"]["totpCode"] = s(_V272 + "Only when the call changes a zone's DriverAppConfig.bankPayouts.on: the Super admin's fresh authenticator code. " + _BP2["freshCode"], pattern="^[0-9]{6}$", writeOnly=True)
    S[_n]["properties"]["recoveryCode"] = s(_V272 + "Instead of totpCode: one of the Super admin's recovery codes.", minLength=10, maxLength=20, writeOnly=True)
for _m, _p in (("put", "/admin/config/{doc}"), ("post", "/admin/config/{doc}/publish"), ("post", "/admin/config/{doc}/restore"), ("post", "/admin/config/{doc}/use-standard")):
    _o = PATHS[_p][_m]
    _o["description"] = _o.get("description", "") + " " + _V272 + _BP2["whoMayChange"] + " " + _BP2["audit"]
_BPS = S["DriverAppConfig"]["properties"]["bankPayouts"]
_BPS["description"] = _BPS["description"] + " " + _V272 + _BP2["whoMayChange"]
