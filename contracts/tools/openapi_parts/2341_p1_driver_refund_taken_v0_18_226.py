# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.226 (payment builder P1 step 5,
# Fable R3, owner Q8 "driver sees it"): TripProjection.driverRefundTaken (contract.json#finish.refund.reasons.driverView).
# Additive only; after 2340 (the P1 part).
_RRV = C["finish"]["refund"]["reasons"]
assert "driverRefundTaken" not in S["TripProjection"].get("properties", {}), "driverRefundTaken exists before v0.18.226"
S["TripProjection"].setdefault("properties", {})["driverRefundTaken"] = {"allOf": [ref("Money")], "description": "v0.18.226 (contract.json#finish.refund.reasons.driverView): " + _RRV["driverView"]}
