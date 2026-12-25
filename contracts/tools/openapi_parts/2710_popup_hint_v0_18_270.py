# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.270 (N2's booked-ride pop-up): the
# pop-up timer also sends driver_reservations_changed (contract.json#driverReservationsLive.popupMarked).
_PM = C["driverReservationsLive"]["popupMarked"]
_DS = PATHS["/driver/config/stream"]["get"]
_DS["description"] = _DS["description"] + " " + _PM
