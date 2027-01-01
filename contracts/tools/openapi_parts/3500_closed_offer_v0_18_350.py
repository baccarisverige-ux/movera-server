# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.350 (job TEN OF TEN,
# contract.json#driverOffers.closedOffer): on a closed offer the places and measures are left out, like routePolyline.
_O350 = S["Offer"]
_WHEN = "v0.18.350 (contract.json#driverOffers.closedOffer): sent while the offer is open and on the driver's own ride; not sent to a driver on a closed offer."
for _f in ("pickup", "dropoff", "stops", "pickupEtaSeconds", "pickupMeters", "tripSeconds", "tripMeters"):
    _O350["required"].remove(_f)
    _p = _O350["properties"][_f]
    _O350["properties"][_f] = {"allOf": [_p], "description": _WHEN} if "$ref" in _p else {**_p, "description": _WHEN}
for _path in ("/driver/offers", "/driver/offers/{offerId}", "/driver/offers/stream"):
    _get = PATHS[_path]["get"]
    _get["description"] = (_get.get("description", "") + " " + C["driverOffers"]["closedOffer"]).strip()
