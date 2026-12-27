# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.337: Movera's part of a cash fare is
# in neither rides nor cashReceived (contract.json#driverPayoutDetails.breakdown). Only descriptions.
for _k337, _t337 in (("rides", " v0.18.337: without the Movera credits (above 0)."), ("cashReceived", " v0.18.337: less the Movera credits: what he really took in the car.")):
    S["PayoutBreakdown"]["properties"][_k337]["description"] += _t337
