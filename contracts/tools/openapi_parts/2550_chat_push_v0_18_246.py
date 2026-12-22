# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.246: one optional setting, one optional field for admins.
# A push for a new chat message while the reader's app is away (contract.json#chat.awayPush).
S["ChatSettings"]["properties"]["awayPush"] = {"type": "object", "description": C["chat"]["settings"]["fields"]["awayPush"], "default": C["configDefaults"]["chat"]["awayPush"],
                                               "properties": {k: {"type": "boolean", "default": False, "description": "Push to the " + k + "."} for k in ("driver", "rider")}}
# The same later ride booked again (contract.json#bookLater.sameAgain).
PATHS["/trips"]["post"]["description"] += " " + C["bookLater"]["sameAgain"]
# An invited number tells the fleet owner nothing (contract.json#driverOnboarding.fleetInvitations.privacyInvite).
_fi246 = C["driverOnboarding"]["fleetInvitations"]
_inv246 = PATHS["/driver/fleet/invite"]["post"]
_old246 = "A number already in a fleet → 409 invalid_transition (already_in_fleet); the owner's own number → 400. An open invite to the same number → 200 with it."
assert _inv246["description"].count(_old246) == 1
_inv246["description"] = _inv246["description"].replace(_old246, "A member of the caller's own fleet → 409 conflict (already_in_fleet); the owner's own number → 400 (own_phone). An open invite to the same number → 409 conflict (invite_pending).") + " " + _fi246["privacyInvite"]
S["FleetInvitation"]["properties"]["cannotAccept"] = {"type": "string", "enum": ["fleet_account", "other_fleet", "other_country"], "description": "v0.18.246: why this invitation can never be accepted. In admin views only, never sent to the owner or the driver."}
# An admin of the support team takes a ticket alert (contract.json#alertDesk.permissions.ticketOpen).
PATHS["/admin/alerts/{alertId}/take"]["post"]["description"] = (PATHS["/admin/alerts/{alertId}/take"]["post"].get("description", "") + " " + C["alertDesk"]["permissions"]["ticketOpen"]).strip()
# A blocked rider reads and cancels an own booked ride (contract.json#riderModeration.limitedSession.bookedRide).
for _r246 in C["riderModeration"]["limitedSession"]["bookedRide"]["open"]:
    _m246, _u246 = _r246.split(" ")
    PATHS[_u246][_m246.lower()]["description"] = (PATHS[_u246][_m246.lower()].get("description", "") + " v0.18.246: also open for a blocked rider's own booked ride that has not started (contract.json#riderModeration.limitedSession.bookedRide).").strip()
# The list of a blocked rider (contract.json#riderModeration.limitedSession.bookedRide.list).
PATHS["/rider/trips"]["get"]["description"] += " " + C["riderModeration"]["limitedSession"]["bookedRide"]["list"]["rule"]
# The limit of fleet invitations and what the owner sees (contract.json#driverOnboarding.fleetInvitations.dailyLimit, ownerList).
_inv246["description"] += " " + _fi246["dailyLimit"]["rule"] + " " + _fi246["ownerList"]
# The admin's card box on a ride without a hold (contract.json#cardPayments.cardBox).
_cs246 = S["CardPaymentState"]["properties"]
_cs246["state"] = {**_cs246["state"], "enum": _cs246["state"]["enum"] + ["no_hold", "never_charged"], "description": "The ride's card state. " + C["cardPayments"]["cardBox"]}
_cs246["hold"] = {**_cs246["hold"], "description": "v0.18.246: all holds of the ride together (an older server: only the main hold)."}
# An invitation closed because the driver joined another fleet (contract.json#driverOnboarding.fleetInvitations.joinedOtherFleetSince).
S["FleetInvitation"]["properties"]["cannotAccept"]["enum"].append("joined_other_fleet_since")
S["FleetInvitation"]["properties"]["cannotAccept"]["description"] += " " + _fi246["joinedOtherFleetSince"]["rule"]
