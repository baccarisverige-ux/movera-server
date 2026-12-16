# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.225 (DRIVER-WALLET-PAYOUT-DETAILS,
# owner 2026-12-14): each payout's breakdown and adjustments (Payout.breakdown / Payout.adjustments / Payout.payoutDueLocal),
# the driver's week read and the admin's payout adjustment (contract.json#driverPayoutDetails). Additive; 2310 is v0.18.223.
_DPD = C["driverPayoutDetails"]
_V225 = "v0.18.225 (contract.json#driverPayoutDetails): "
for _f in ("breakdown", "adjustments", "payoutDueLocal"):
    assert _f not in S["Payout"]["properties"], "Payout." + _f + " exists before v0.18.225"
assert "PayoutBreakdown" not in S and "PayoutAdjustment" not in S and "/driver/payouts/week" not in PATHS
S["PayoutDebt"] = obj(OrderedDict([
    ("amount", money("Signed: carried and fromLastWeek are negative (owed), settled is positive (the money that settled it).")),
    ("state", s("carried | fromLastWeek | settled (contract.json#driverPayoutDetails.debt).", enum=["settled", "carried", "fromLastWeek"])),
]), ["amount", "state"], _V225 + _DPD["debt"], addl=False)
S["PayoutBreakdown"] = obj(OrderedDict([
    ("rides", money("Trips, waiting, pickup pay, bonuses, fee shares, Movera credit and pay changes of the payout (adjustments[] items excluded).")),
    ("tips", money("The payout's tips (cash tips included).")),
    ("ridesAndTips", money("rides + tips.")),
    ("other", money("Sum of adjustments[].amount (signed); absent when there are none.")),
    ("cashReceived", money("Cash he collected in the car on its trips and tips; 0 or above (shown with a minus).")),
    ("debt", {"allOf": [ref("PayoutDebt")], "description": "Absent when there is nothing to say."}),
    ("moveraGets", money("Payout.summary.moveraGets of the same viewer.")),
]), ["rides", "tips", "ridesAndTips", "cashReceived", "moveraGets"], _V225 + _DPD["breakdown"] + " " + _DPD["sum"], addl=False)
S["PayoutAdjustment"] = obj(OrderedDict([
    ("adjustmentId", s("The admin adjustment's id, or dsp_<disputeId> / dsp_<disputeId>_held for a lost dispute.", minLength=1, maxLength=128)),
    ("type", s(enum=["dispute", "bonus", "correction"])),
    ("label", s("The reason as written; a lost dispute: the server's text in the driver's language (Kortbetalning bestriden / Card payment disputed / Paiement par carte contesté).", maxLength=300)),
    ("tripId", ref("Id")),
    ("tripDate", {"allOf": [ref("Timestamp")], "description": "The trip's end, else its booking time; only with tripId."}),
    ("amount", money("Signed: + added to his money, - taken.")),
    ("createdAt", ref("Timestamp")),
    ("payoutId", {"oneOf": [ref("Id"), {"type": "null"}], "description": "Admin view only: the payout it is in; null while in none yet."}),
]), ["adjustmentId", "type", "label", "amount", "createdAt"], _V225 + _DPD["adjustments"] + " " + _DPD["disputes"], addl=False)
_PP225 = S["Payout"]["properties"]
_PP225["breakdown"] = {"allOf": [ref("PayoutBreakdown")], "description": _V225 + _DPD["fields"]}
_PP225["adjustments"] = arr(ref("PayoutAdjustment"), description=_V225 + "oldest first; may be empty. " + _DPD["disputes"])
_PP225["payoutDueLocal"] = s(_V225 + _DPD["payoutDueLocal"], pattern="^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$")
_PP225["paidAt"] = {"allOf": [ref("Timestamp")], "description": _V225 + "unchanged since v0.9.0: when the payout was paid (Stripe transfer or Mark as paid); absent while unpaid."}
op("get", "/driver/payouts/week", "getDriverPayoutWeek", "One week of his payouts with its lines", ["driver"], "Driver · Money",
   params=[{"name": "periodStart", "in": "query", "required": True, "schema": ref("Timestamp"), "description": "Payout.periodStart of the week (compared as an instant)."},
           {"name": "currency", "in": "query", "required": False, "schema": s(enum=["SEK", "EUR", "TND"]), "description": "Only when that week has payouts in two currencies; else the newest one."}],
   ok=(200, "Payout"), read_only=True, desc=_V225 + _DPD["weekRead"])
_PL225 = PATHS["/admin/payouts"]["get"]
_PL225["description"] = (_PL225.get("description", "") + " " + _V225 + _DPD["adminList"]).strip()
S["PayoutAdjustmentCommand"] = obj(OrderedDict([
    ("type", s(enum=["dispute", "bonus", "correction"])),
    ("amount", money("Signed minor units, not 0: + adds to his money, - takes; SEK, EUR or TND.")),
    ("reason", s("3..300 characters (trimmed).", minLength=3, maxLength=300)),
    ("tripId", {"allOf": [ref("Id")], "description": "Optional: one of this driver's trips."}),
]), ["type", "amount", "reason"], _V225 + "Add or take money (admin driver page).", addl=False)
op("post", "/admin/drivers/{driverId}/payout-adjustments", "adminDriverPayoutAdjustment", "Add or take money on the driver's next payout", ["admin"], "Admin · Money",
   params=[pref("DriverId")], body="PayoutAdjustmentCommand", ok=(201, "PayoutAdjustment"), mutation=True, permission="finance.edit",
   desc=_V225 + _DPD["adminAdjust"] + " " + _DPD["adminAdjustCurrency"] + " " + _DPD["reasons"])

# Fable re-review (2026-12-15): the adjustments not yet in a payout; a waiting twin is refused.
S["PayoutAdjustmentList"] = obj({"items": arr(ref("PayoutAdjustment"))}, ["items"], _V225 + _DPD["adminAdjustPending"], addl=False)
op("get", "/admin/drivers/{driverId}/payout-adjustments", "adminDriverPendingPayoutAdjustments", "The driver's adjustments not yet in a payout", ["admin"], "Admin · Money",
   params=[pref("DriverId")], ok=(200, "PayoutAdjustmentList"), read_only=True, permission="finance.read", desc=_V225 + _DPD["adminAdjustPending"])
PATHS["/admin/drivers/{driverId}/payout-adjustments"]["post"]["description"] += " " + _DPD["adminAdjustDuplicate"]

# Fable round 3 (2026-12-15): the amount shown as paid / to be paid (driver app and admin).
S["PayoutBreakdown"]["description"] += " " + _DPD["shownAmount"]

# Fable round 4 (2026-12-15): the part of a paid payout held out of its card transfer and sent later.
S["PayoutBreakdown"]["properties"]["held"] = obj(OrderedDict([
    ("amount", money("What is still held (state held) or what was sent later (state sent).")),
    ("state", s(enum=["held", "sent"])),
]), ["amount", "state"], _V225 + _DPD["held"], addl=False)
S["PayoutBreakdown"]["description"] += " " + _DPD["shownAmountHeld"]
