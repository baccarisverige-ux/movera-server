# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.253: the voucher tries limit
# (contract.json#promotions.vouchers.triesLimit). Additive: one reason value.
_VT = C["promotions"]["vouchers"]["triesLimit"]
_VR = PATHS["/rider/vouchers/redeem"]["post"]
_VR["description"] = (_VR.get("description", "") + " " + _VT["rule"]).strip()
_VR["responses"]["429"] = {"description": "v0.18.253: rate_limited, reason voucher_tries_limit, with Retry-After: " + _VT["rule"],
                           "headers": dict(HDR_REQ, **{"Retry-After": {"schema": {"type": "integer", "minimum": 0}}}), "content": {"application/json": {"schema": ref("Error")}}}
