# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.251: one optional field, one refusal named.
# The old position at an early end (contract.json#finish.earlyEnd.positionOld).
assert "positionOld" not in S["TripFinish"]["properties"]
S["TripFinish"]["properties"]["positionOld"] = obj(
    OrderedDict([("ageSeconds", i("Age of the driver's last position when the trip ended, whole seconds (above 120).", minimum=0)),
                 ("distanceMeters", i("Straight distance from that position to the drop-off, whole metres.", minimum=0))]),
    ["ageSeconds", "distanceMeters"], C["finish"]["earlyEnd"]["positionOld"])
# The refusal card_refund_sent (contract.json#cardPayments.cardRefundFailedAdmin.sentAfterAll).
for _p251 in ("/admin/refunds/card-failed/{failureId}/let-rider-choose", "/admin/refunds/{refundId}/paid"):
    PATHS[_p251]["post"]["description"] = (PATHS[_p251]["post"].get("description", "") + " " + C["cardPayments"]["cardRefundFailedAdmin"]["sentAfterAll"]).strip()
