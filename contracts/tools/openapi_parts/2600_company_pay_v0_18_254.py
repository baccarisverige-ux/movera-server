# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.254: who a payout is paid to
# (contract.json#companyPay). Additive, optional.
_CP = C["companyPay"]
assert "PayoutPayee" not in S and "payee" not in S["Payout"]["properties"], "Payout.payee exists before v0.18.254"
S["PayoutPayee"] = obj(OrderedDict([
    ("kind", s("driver: the driver's own money; company: a company's payout.", enum=["driver", "company"])),
    ("fleetId", dict(ref("Id"), description="kind company only: the company (Fleet.fleetId).")),
    ("name", s("The driver's name, or the company's name (Fleet.name)."))]),
    ["kind", "name"], "v0.18.254: " + _CP["payee"])
S["PayoutMemberLine"] = obj(OrderedDict([
    ("driverId", ref("Id")), ("driverName", s()), ("amount", ref("Money")), ("tripCount", i(minimum=0))]),
    ["driverId", "driverName", "amount", "tripCount"], "v0.18.254: one member's part of a company payout. " + _CP["companyPayout"])
S["Payout"]["properties"]["payee"] = {"allOf": [ref("PayoutPayee")], "description": "v0.18.254, optional: whom the payout is paid to. " + _CP["memberView"]}
S["Payout"]["properties"]["memberLines"] = arr(ref("PayoutMemberLine"), description="v0.18.254, optional, company payouts only, owner and admin views: " + _CP["ownerView"])
# L-REFUND-GIVEN-BY-HAND (contract.json#cardPayments.cardRefundFailedAdmin.givenBack).
_GB = C["cardPayments"]["cardRefundFailedAdmin"]["givenBack"]
S["GivenBackRequest"] = obj({"note": s(minLength=1, maxLength=1000)}, ["note"], "v0.18.254: how and when the money reached the rider outside Movera.")
_gbo = op("post", "/admin/refunds/card-failed/{failureId}/given-back", "adminCardRefundGivenBack", "Close a failed card refund that the rider already got outside Movera", ["admin"], "Admin · Money",
          params=[{"name": "failureId", "in": "path", "required": True, "schema": s(pattern=r"^[A-Za-z0-9_:-]{1,300}$")}], body="GivenBackRequest", mutation=True, permission="finance.edit",
          ok=(200, obj(OrderedDict([("failureId", s()), ("tripId", ref("Id")), ("amount", ref("Money")), ("givenBackAt", s(format="date-time"))]), ["failureId", "tripId", "amount", "givenBackAt"])), desc=_GB)
_gbo["responses"]["202"] = PATHS["/admin/refunds/{refundId}/paid"]["post"]["responses"]["202"]
# Leading 05:33 (decision 122): the driver's booked ride card (contract.json#cardPayments.renewalRefused.driverBookedRide).
_DBR = C["cardPayments"]["renewalRefused"]["driverBookedRide"]
assert "paymentMethod" not in S["DriverReservation"]["properties"]
S["DriverReservation"]["properties"]["paymentMethod"] = {"allOf": [ref("PaymentMethod")], "description": "v0.18.254, optional: " + _DBR}
S["DriverReservation"]["properties"]["payInCarAmount"] = {"allOf": [ref("Money")], "description": "v0.18.254, optional, only while paymentMethod is cash: what the rider pays in the car (fare less the wallet part less Movera's discount, the same number as TripProjection.cashToCollect, finish.cashToCollect once the ride has ended)."}
