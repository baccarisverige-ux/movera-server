# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.298 (M24, R14): a driver bonus inside
# assign, radar group, cancel and reassign meets the money gate (contract.json#adminApproval.partB.bonusInside).
_BI = C["adminApproval"]["partB"]["bonusInside"]
_VBI = "v0.18.298 (contract.json#adminApproval.partB.bonusInside): "
for _r, _name in (("assign", "AdminAssignCommand"), ("radar-group", "AdminRadarGroupCommand"), ("cancel", "AdminCancelCommand"), ("reassign", "AdminReassignCommand")):
    _o = PATHS["/admin/trips/{tripId}/" + _r]["post"]
    _o["description"] = (_o.get("description", "") + " " + _BI).strip()
    _props = S[_name]["properties"]
    # cancel / reassign take driverBonus since v0.6 (adminDispatch); only their schema did not name it.
    _props.setdefault("driverBonus", {"allOf": [ref("Money")], "description": "Movera-paid money for the driver who loses the trip, in the trip's currency (contract.json#moneyBase.lostDriverPaid)."})
    assert "approvalAware" not in _props, _name
    _props["approvalAware"] = b(_VBI + "the panel shows a bonus that waits (bonusApproval). Without it a bonus over the maximum = 409 admin_update_required and nothing moves.")
    _props["secondFactor"] = {"allOf": [ref("AdminSecondFactor")], "description": _VBI + "only for a single admin's own approval of a bonus over the maximum."}
for _name in ("TripProjection", "AdminRadarGroup"):
    S[_name]["properties"]["bonusApproval"] = {"allOf": [ref("PendingApproval")], "description": _VBI + "only in the answer of these admin actions, when the action ran without the bonus and the bonus waits for a second admin."}
