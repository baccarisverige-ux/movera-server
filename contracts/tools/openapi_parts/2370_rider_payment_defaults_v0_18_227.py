# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.227 (P2b payment screens D-1
# foundations, Fable P2 ruling 2026-12-16): the rider's default payment method per ride profile, and the admin's read
# (contract.json#riderPaymentDefaults). Additive: two rider operations on one path and one admin read. 2360 is P2b's D-5.
_RPD = C["riderPaymentDefaults"]
_V227D = "v0.18.227 (contract.json#riderPaymentDefaults): "
for _p227d in ("/rider/payment-defaults", "/admin/riders/{riderId}/payment-defaults"):
    assert _p227d not in PATHS, _p227d + " exists before v0.18.227"
assert "PaymentDefault" not in S and "RiderPaymentDefaults" not in S
S["PaymentDefault"] = obj(OrderedDict([
    ("method", s("A contract payment method (cash, card, apple_pay, google_pay).")),
    ("paymentMethodId", {"oneOf": [s("The saved card (GET /rider/cards) for method card."), {"type": "null"}]}),
    ("updatedAt", ref("Timestamp")),
]), ["method", "paymentMethodId", "updatedAt"], _V227D + "one profile's default.", addl=False)
S["RiderPaymentDefaults"] = obj(OrderedDict([
    ("personal", {"oneOf": [ref("PaymentDefault"), {"type": "null"}]}),
    ("business", {"oneOf": [ref("PaymentDefault"), {"type": "null"}]}),
]), ["personal", "business"], _V227D + _RPD["read"], addl=False)
S["PaymentDefaultCommand"] = obj(OrderedDict([
    ("profile", s(enum=["personal", "business"])),
    ("method", s("A method the zone offers the rider now.", minLength=1, maxLength=40)),
    ("paymentMethodId", s("Required for method card (an active saved card of this rider); refused for every other method.", minLength=1, maxLength=255)),
]), ["profile", "method"], _V227D + _RPD["write"], addl=False)
S["AdminRiderPaymentDefaults"] = obj(OrderedDict([
    ("riderId", ref("Id")),
    ("personal", {"oneOf": [s(), {"type": "null"}]}),
    ("business", {"oneOf": [s(), {"type": "null"}]}),
]), ["riderId", "personal", "business"], _V227D + _RPD["admin"], addl=False)
op("get", "/rider/payment-defaults", "getRiderPaymentDefaults", "The rider's default payment method per profile", ["rider"], "Rider · Payments",
   ok=(200, "RiderPaymentDefaults"), read_only=True, desc=_V227D + _RPD["note"] + " " + _RPD["read"] + " " + _RPD["fallback"])
op("put", "/rider/payment-defaults", "putRiderPaymentDefault", "Set one profile's default payment method", ["rider"], "Rider · Payments",
   params=[{"name": "zoneId", "in": "query", "required": False, "schema": ref("Id"), "description": "The zone whose offer is checked (as GET /rider/config); else the server's default zone."}],
   body="PaymentDefaultCommand", ok=(200, "RiderPaymentDefaults"), desc=_V227D + _RPD["write"] + " " + _RPD["fallback"])
op("get", "/admin/riders/{riderId}/payment-defaults", "adminRiderPaymentDefaults", "A rider's default payment methods (read only)", ["admin"], "Admin · Riders",
   params=[pref("RiderId")], ok=(200, "AdminRiderPaymentDefaults"), read_only=True, permission="riders.read", desc=_V227D + _RPD["admin"])
