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
