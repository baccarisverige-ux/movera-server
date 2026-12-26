# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.306: the ride and the persons
# beside a support ticket, for the admin panel only (contract.json#ticketContext).
_TC = C["ticketContext"]
_V306 = "v0.18.306 (contract.json#ticketContext): "
_WHY = s("Only with state not_readable.", enum=["failed", "no_right", "not_kept"])
_AT = ref("Timestamp")


def _part(props=(), required=(), desc=None):
    """A part of the answer: state always, why only when it is not readable, the facts only when present."""
    head = [("state", s(enum=["present", "none", "not_readable"])), ("why", _WHY)]
    return obj(OrderedDict(head + list(props)), ["state"], desc, addl=False)


def _items(row, required, desc=None):
    return _part([("items", arr(obj(OrderedDict(row), required, addl=False)))], desc=desc)


def _who(id_field):
    return [(id_field, ref("Id")), ("firstName", s("Absent when erased.", maxLength=100)), ("erased", b("Only when true: the account is erased."))]


S["TicketContextRide"] = _part([
    ("tripId", ref("Id")), ("status", ref("TripStatus")),
    ("safetyCases", _items([("incidentId", ref("Id")), ("kind", s()), ("status", s(enum=C["safety"]["statuses"])), ("at", _AT), ("pressedAt", _AT),
                            ("raisedBy", s(enum=C["safety"]["raisedBy"]))],
                           ["incidentId", "kind", "status", "at", "raisedBy"], "SOS and other safety cases. " + _TC["safety"])),
    ("rideChecks", _items([("checkId", s(maxLength=64)), ("trigger", ref("RideCheckTrigger")), ("at", _AT), ("answer", s(enum=["ok", "need_help", "no_answer", "waiting"])),
                           ("side", s(enum=["rider", "driver"])), ("incidentId", ref("Id"))],
                          ["checkId", "trigger", "at", "answer", "side"])),
    ("refunds", _items([("refundId", ref("Id")), ("amount", ref("Money")), ("status", ref("RefundStatus")), ("reasonCode", ref("RefundReasonCode")), ("at", _AT)],
                       ["refundId", "amount", "status", "at"])),
    ("cleaningClaim", _part([("claimId", ref("Id")), ("claimState", ref("CleaningClaimState")), ("askedAmount", ref("Money")), ("approvedAmount", ref("Money")), ("at", _AT)])),
    ("reviews", _items([("from", s(enum=["rider", "driver"])), ("stars", i(minimum=1, maximum=5)), ("comment", s()), ("tags", arr(s())), ("hidden", b("An admin hid it.")), ("at", _AT)],
                       ["from", "stars", "hidden", "at"])),
    ("flag", _part([("reason", s()), ("at", _AT), ("byName", s("The staff member's first name."))])),
    ("notes", _items([("noteId", ref("Id")), ("text", s()), ("at", _AT), ("byName", s("The staff member's first name."))], ["noteId", "text", "at"])),
    ("earlierDrivers", _items(_who("driverId") + [("tookAt", _AT), ("leftAt", _AT), ("leftReason", s("The driver's own cancel reason code; absent when the driver did not cancel."))],
                              ["driverId"], "The drivers who had the ride before the present one, oldest first.")),
    ("routeChanges", _items([("changeId", ref("Id")), ("status", s(enum=["pending", "accepted", "refused", "expired", "withdrawn"])), ("askedAt", _AT), ("answeredAt", _AT),
                             ("answeredBy", s(enum=["driver", "rider", "system"])), ("pickup", ref("Place")), ("dropoff", ref("Place")), ("stops", arr(ref("Place"))),
                             ("total", ref("Money")), ("difference", ref("Money"))],
                            ["changeId", "status", "askedAt", "dropoff", "stops"], "Every route change, oldest first.")),
    ("driven", _part([("km", n(minimum=0)), ("minutes", n(minimum=0))], desc=_TC["driven"])),
], desc=_V306 + _TC["scope"])

_COMMON = [
    ("rating", _part([("average", n(minimum=1, maximum=5)), ("count", i(minimum=0))])),
    ("memberSince", _AT), ("rides", i("Completed rides.", minimum=0)),
    ("cancellations", _part([("cancelled", i(minimum=0)), ("noShows", i(minimum=0)), ("cancelPct", i(minimum=0, maximum=100))], desc=_TC["counts"])),
    ("earlierTickets", _part([("count", i("The person's other tickets, in the admin's zones.", minimum=0)), ("lastAt", _AT)])),
    ("blockedPairs", _part([("count", i("Active pairs.", minimum=0)), ("withThisRide", b("The ride's rider and driver are never matched again."))])),
    ("rideNotes", _part([("count", i("Staff notes on the person's rides (the server keeps no note on a person).", minimum=0)), ("lastAt", _AT)])),
    ("deletion", _part([("requestedAt", _AT), ("eraseDueAt", _AT), ("erasedAt", _AT)])),
]
S["TicketContextRider"] = _part(_who("riderId") + [
    ("account", _part([("level", s(enum=["active", "warning", "paused", "banned", "blocked"])), ("reason", s()), ("until", _AT), ("since", _AT)], desc=_TC["accountReason"])),
    ("language", s()), ("lastRideAt", _AT),
    ("unpaid", _part([("amounts", arr(ref("Money")))])), ("credit", _part([("amounts", arr(ref("Money")))])),
    ("payment", _part([("savedCard", b("A saved card; no number, no brand.")), ("lastUsed", ref("PaymentMethod"))])),
] + _COMMON, desc=_V306 + _TC["never"])
S["TicketContextDriver"] = _part(_who("driverId") + [
    ("account", _part([("status", ref("DriverAccountStatus")), ("since", _AT), ("note", s("The staff's note of the last change, when one was written."))], desc=_TC["accountReason"])),
    ("online", b()), ("lastSeenAt", _AT), ("zoneIds", arr(ref("Id"))),
    ("acceptancePct", n(minimum=0, maximum=100)), ("cancellationPct", n(minimum=0, maximum=100)),
    ("car", _part([("plate", s()), ("make", s()), ("model", s()), ("color", s()), ("year", i()), ("categoryIds", arr(ref("CategoryId")))])),
    ("company", _part([("name", s()), ("role", s())])),
    ("papers", _part([("summary", s("all_valid, ends_soon (endsOn = the nearest), or missing (one is missing, refused or has ended).", enum=["all_valid", "ends_soon", "missing", "in_review"])), ("endsOn", s(format="date")),
                      ("items", arr(obj(OrderedDict([("type", ref("DocumentType")), ("status", ref("DocumentStatus")), ("expiresOn", s(format="date"))]), ["type", "status"], addl=False)))],
                     desc="State and end date only.")),
    ("balance", _part([("moveraOwes", ref("Money")), ("owesMovera", ref("Money"))], desc=_TC["money"])),
] + _COMMON, desc=_V306 + _TC["never"])
S["TicketContext"] = obj(OrderedDict([("ticketId", ref("Id")), ("at", _AT), ("ride", ref("TicketContextRide")), ("rider", ref("TicketContextRider")), ("driver", ref("TicketContextDriver"))]),
                         ["ticketId", "at", "ride", "rider", "driver"], _V306 + _TC["parts"], addl=False)

_REPORT = OrderedDict([
    ("kind", s(enum=["ride_dispute", "safety_ticket", "safety_case", "need_help", "low_rating", "block", "cleaning_claim"])), ("at", _AT),
    ("from", s("Which side of the same ride said it.", enum=["rider", "driver"])), ("fromFirstName", s(maxLength=100)), ("fromErased", b("Only when true.")),
    ("tripId", ref("Id")), ("stars", i("Only on low_rating.", minimum=1, maximum=5)), ("hidden", b("Only when true, on low_rating: staff hid this rating; it is in no spread and no written review.")),
    ("words", s("The reporter's own first message, or the words of the rating or claim. Absent when there are none.")),
    ("outcome", s(_TC["outcome"], enum=["open", "ended", "not_kept"])),
    ("ref", obj(OrderedDict([("type", s(enum=["ticket", "incident", "trip", "cleaning_claim"])), ("id", ref("Id"))]), ["type", "id"], "Where the details are; opening it has its own rule.", addl=False)),
])
S["TicketPersonReports"] = _part([
    ("reports", _part([("count", i(minimum=0)), ("items", arr(obj(_REPORT, ["kind", "at", "from", "tripId", "outcome", "ref"], addl=False), maxItems=_TC["reportsLimit"])), ("outsideZones", b(_TC["reportsZones"])), ("safetyHidden", b("Only when true: this admin is not shown the safety kinds (ticketContext.safety). It does not say that there is one."))], desc=_TC["reports"])),
    ("warnings", _part([("count", i(minimum=0)), ("items", arr(obj(OrderedDict([("kind", s(_TC["warnings"], enum=["warning", "pause", "ban", "blocked", "low_rating"])), ("at", _AT), ("until", _AT), ("reason", s("The staff's words at that step."))]), ["kind", "at"], addl=False)))],
                       desc="Newest first.")),
    ("rating", _part([("average", n(minimum=1, maximum=5)), ("count", i(minimum=0)),
                      ("spread", obj(OrderedDict([(str(_k), i(minimum=0)) for _k in (5, 4, 3, 2, 1)]), ["5", "4", "3", "2", "1"], addl=False)),
                      ("reviews", arr(obj(OrderedDict([("stars", i(minimum=1, maximum=5)), ("words", s()), ("at", _AT), ("tripId", ref("Id")), ("firstName", s(maxLength=100)), ("erased", b("Only when true."))]), ["stars", "words", "at", "tripId"], addl=False), maxItems=_TC["reportsLimit"]))],
                     desc=_TC["rating"])),
], desc=_V306 + _TC["reports"])
S["TicketReports"] = obj(OrderedDict([("ticketId", ref("Id")), ("at", _AT), ("rider", ref("TicketPersonReports")), ("driver", ref("TicketPersonReports"))]),
                         ["ticketId", "at", "rider", "driver"], _V306 + _TC["parts"], addl=False)
for _p, _id, _sum, _sch in (("/admin/tickets/{ticketId}/context", "adminTicketContext", "The ride, the rider and the driver beside a ticket", "TicketContext"),
                            ("/admin/tickets/{ticketId}/context/reports", "adminTicketReports", "What others reported about the ticket's rider and driver, and their reviews", "TicketReports")):
    assert _p not in PATHS, _p + " exists before v0.18.306"
    op("get", _p, _id, _sum, ["admin"], "Admin · Support", params=[pref("TicketId")], ok=(200, _sch), permission="support.reply", read_only=True,
       desc=_V306 + " ".join(_TC[_k] for _k in ("who", "scope", "parts", "never", "log")))
