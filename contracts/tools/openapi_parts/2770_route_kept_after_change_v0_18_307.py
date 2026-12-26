# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.307: the road line is kept when
# the rider changes the route before boarding (contract.json#offerRouteLine.afterChange).
_V307 = "v0.18.307 (contract.json#offerRouteLine.afterChange): " + C["offerRouteLine"]["afterChange"]
for _n in ("Offer", "TripProjection", "DriverReservation"):
    _p307 = S[_n]["properties"]["routePolyline"]
    _p307["description"] = _p307["description"] + " " + _V307
