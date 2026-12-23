# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.263: a moved pickup names its terminal
# as a booking does (contract.json#pickupWaiting.pickupMove.terminal). Words only.
_pp = PATHS["/trips/{tripId}"]["patch"]
assert "v0.18.263" not in _pp.get("description", "")
_pp["description"] = (_pp.get("description", "") + " v0.18.263: " + C["pickupWaiting"]["pickupMove"]["terminal"]).strip()
# v0.18.263 (Q82 b): the reason goes with the cancel call (contract.json#riderModeration.limitedSession.bookedRide.cancelReason).
_cr = PATHS["/trips/{tripId}/cancel-reason"]["post"]
_cr["description"] = (_cr.get("description", "") + " v0.18.263: " + C["riderModeration"]["limitedSession"]["bookedRide"]["cancelReason"]).strip()
# v0.18.263 (H's Q1): payee on the week call (contract.json#driverPayoutDetails.weekReadPayee).
_wk = PATHS["/driver/payouts/week"]["get"]
assert not any(p.get("name") == "payee" for p in _wk["parameters"])
_wk["parameters"].insert(2, {"name": "payee", "in": "query", "required": False, "schema": {"type": "string", "enum": ["driver", "company"]},
                             "description": "v0.18.263: " + C["driverPayoutDetails"]["weekReadPayee"]})
