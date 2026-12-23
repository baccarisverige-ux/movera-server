# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.258 (critical H4):
# the method a card refund goes back to, on the rider's refund row (contract.json#cardPayments.refundDestinationCardRow.method).
assert "paymentMethod" not in S["RiderRefund"]["properties"]
S["RiderRefund"]["properties"]["paymentMethod"] = {"allOf": [ref("PaymentMethod")],
    "description": "v0.18.258, optional: " + C["cardPayments"]["refundDestinationCardRow"]["method"]["rule"]}
