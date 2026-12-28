# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.293: a refund given back by hand has
# its own state, never "sent" (contract.json#cardPayments.refundDestinationCardRow.givenBack).
_V293 = "v0.18.293: "
_cr293 = S["RiderCardRefund"]
_cr293["description"] = C["cardPayments"]["refundDestinationCardRow"]["cardRefund"]
_cr293["properties"]["state"]["enum"].append("given_back")
_cr293["properties"]["givenBackAt"] = {"allOf": [{"$ref": "#/components/schemas/Timestamp"}], "description": _V293 + "only with state given_back: when an admin marked the money as given back outside Movera."}
