# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.301 (R10): only a Super admin with
# a fresh second factor makes the bank change pause shorter or ends it early (contract.json#payoutHold.bankChange).
_BC301 = C["payoutHold"]["bankChange"]
_V301 = "v0.18.301 (contract.json#payoutHold.bankChange): "
for _n in ("AdminBankHoldRelease", "AdminBankChangeHoldSettingCommand"):
    assert "totpCode" not in S[_n]["properties"], _n
    S[_n]["properties"]["totpCode"] = s(_V301 + "The Super admin's fresh authenticator code. " + _BC301["freshCode"], pattern="^[0-9]{6}$", writeOnly=True)
    S[_n]["properties"]["recoveryCode"] = s(_V301 + "Instead of totpCode: one of the Super admin's recovery codes.", minLength=10, maxLength=20, writeOnly=True)
for _m, _p in (("put", "/admin/payments/bank-change-hold"), ("post", "/admin/drivers/{driverId}/bank-hold/release")):
    _o = PATHS[_p][_m]
    _o["description"] = _o.get("description", "") + " " + _V301 + _BC301["whoMayShorten"] + " " + _BC301["audit"]
