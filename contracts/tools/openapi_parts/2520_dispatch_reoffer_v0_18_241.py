# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.241 (owner 2026-11-29 "Coming
# back to a driver", 2026-11-30 "Yes, build"): optional DispatchDocument.reoffer (contract.json#dispatchReoffer). No new route.
_RO = C["dispatchReoffer"]
_ROD = _RO["defaults"]
_ROR = _RO["ranges"]
_V241 = "v0.18.241 (contract.json#dispatchReoffer): "
_p241 = S["DispatchDocument"]["properties"]
assert "reoffer" not in _p241, "DispatchDocument.reoffer exists before v0.18.241"
_p241["reoffer"] = obj({
    "afterExclusive": {**b("After an Exclusive he declined or let run out, may the trip come back to him in this search."), "default": _ROD["afterExclusive"]},
    "afterRadar": {**b("After a Radar offer he declined or let run out, may the trip come back to him in this search."), "default": _ROD["afterRadar"]},
    "as": {**s("How it comes back: either = as before v0.18.241; exclusive; radar.", enum=list(_RO["asValues"])), "default": _ROD["as"]},
    "othersFirst": obj({
        "on": {**b(), "default": _ROD["othersFirst"]["on"]},
        "drivers": {**i("Other drivers sent an offer of this trip after his last no (or after his offer ran out), before it may come back.", minimum=_ROR["othersFirstDrivers"][0], maximum=_ROR["othersFirstDrivers"][1]), "default": _ROD["othersFirst"]["drivers"]},
    }, ["on", "drivers"]),
    "waitSeconds": {**i("Seconds since his last pass before it may come back; 0 = no wait.", minimum=_ROR["waitSeconds"][0], maximum=_ROR["waitSeconds"][1]), "default": _ROD["waitSeconds"]},
}, [], _V241 + _RO["rule"] + " " + _RO["legacy"] + " " + _RO["save"])
