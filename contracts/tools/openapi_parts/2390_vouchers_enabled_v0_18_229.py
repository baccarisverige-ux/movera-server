# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.229 (P2b D-V voucher code sheet,
# owner 2026-12-17): RiderAppConfig.vouchersEnabled, written by GET /rider/config from the country's promotions switch
# (contract.json#promotions.vouchers.riderConfig). Additive and optional. 2380 is P2's v0.18.229 (#265).
_VEN = C["promotions"]["vouchers"]
assert "vouchersEnabled" not in S["RiderAppConfig"]["properties"]
S["RiderAppConfig"]["properties"]["vouchersEnabled"] = {
    "type": "boolean",
    "description": "v0.18.229 (contract.json#promotions.vouchers.riderConfig): " + _VEN["riderConfig"],
}
