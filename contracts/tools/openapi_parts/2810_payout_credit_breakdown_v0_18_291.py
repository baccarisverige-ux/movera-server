# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.291: Movera's part of a cash fare is
# in neither rides nor cashReceived (contract.json#driverPayoutDetails.breakdown). Only descriptions.
for _k291, _t291 in (("rides", " v0.18.291: without the Movera credits (above 0)."), ("cashReceived", " v0.18.291: less the Movera credits: what he really took in the car.")):
    S["PayoutBreakdown"]["properties"][_k291]["description"] += _t291
