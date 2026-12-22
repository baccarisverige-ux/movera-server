# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.239 (Fable 3, support safety): texts only.
# The sign-in words reach the descriptions through part 2420.
_V239 = "v0.18.239 (contract.json#riderModeration.limitedSession.runningRide.afterEnd): "
for _p239 in ("/rider/trips/{tripId}/sos", "/rider/trips/{tripId}/ride-check"):
    _add231(_p239, "post", _V239 + _LS["runningRide"]["afterEnd"])
