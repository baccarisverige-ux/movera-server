# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.186 (owner 2026-11-29 "Everything
# now"): upgrade while searching (POST /trips/{tripId}/upgrade-quote, POST /trips/{tripId}/upgrade,
# DispatchDocument.upgradeOffer, TripProjection.upgrade) and the cancel screens redesign (contract.json#upgradeWhileSearching,
# contract.json#cancelScreens).
_UW = C["upgradeWhileSearching"]
_V186 = "v0.18.186 (contract.json#upgradeWhileSearching): "
_UD = C["configDefaults"]["dispatch"]["zone"]["upgradeOffer"]
for _n in ("UpgradeQuote", "UpgradeCommand", "UpgradeOfferSettings", "TripUpgrade"):
    assert _n not in S, _n + " exists before v0.18.186"
_CAT = s(pattern=C["categories"]["pattern"])
S["UpgradeOfferSettings"] = obj(OrderedDict([
    ("on", {**b("Off = no upgrade offer in this zone."), "default": _UD["on"]}),
    ("validitySeconds", {**i("How long an upgrade quote holds.", minimum=10, maximum=120), "default": _UD["validitySeconds"]}),
    ("ladder", {"type": "object", "additionalProperties": s("A category id, raise, none or next."), "default": _UD["ladder"],
                "description": _V186 + _UW["ladder"]}),
]), (), _V186 + _UW["setting"], addl=False)
assert "upgradeOffer" not in S["DispatchDocument"]["properties"]
S["DispatchDocument"]["properties"]["upgradeOffer"] = ref("UpgradeOfferSettings")
S["UpgradeQuote"] = obj(OrderedDict([
    ("kind", s(enum=["category", "raise"])),
    ("tripId", ref("Id")),
    ("fromCategoryId", _CAT),
    ("toCategoryId", _CAT),
    ("upgradeQuoteId", ref("Id")),
    ("fare", money("The trip's fare after the switch (pay in the car).")),
    ("difference", money("fare minus the current fare; always more than zero.")),
    ("etaMinutes", {"type": ["integer", "null"], "minimum": 1, "description": "The nearest free driver of the target category; null when none."}),
    ("expiresAt", ref("Timestamp")),
    ("validitySeconds", i(minimum=10, maximum=120)),
]), ["kind", "tripId", "fromCategoryId"], _V186 + _UW["quote"], addl=False)
S["UpgradeCommand"] = obj(OrderedDict([("expectedVersion", i(minimum=1)), ("upgradeQuoteId", ref("Id"))]), ["expectedVersion", "upgradeQuoteId"],
                          _V186 + _UW["confirm"], addl=False)
S["TripUpgrade"] = obj(OrderedDict([("fromCategoryId", _CAT), ("toCategoryId", _CAT), ("at", ref("Timestamp"))]), ["fromCategoryId", "toCategoryId", "at"],
                       _V186 + _UW["projection"], addl=False)
_TP186 = S["TripProjection"]["properties"]
assert "upgrade" not in _TP186
_TP186["upgrade"] = ref("TripUpgrade")
for _p in ("/trips/{tripId}/upgrade-quote", "/trips/{tripId}/upgrade"):
    assert _p not in PATHS, _p + " exists before v0.18.186"
op("post", "/trips/{tripId}/upgrade-quote", "upgradeQuote", "A short-lived price to switch the searching ride to a higher category", ["rider"], "Rider · Booking",
   params=[pref("TripId")], ok=(200, "UpgradeQuote"), mutation=True, desc=_V186 + _UW["quote"] + " " + _UW["payment"])
op("post", "/trips/{tripId}/upgrade", "upgradeTrip", "Switch the searching ride to the quoted category", ["rider"], "Rider · Booking",
   params=[pref("TripId")], body="UpgradeCommand", ok=(200, "TripProjection"), mutation=True, transition="upgrade_category",
   desc=_V186 + _UW["confirm"] + " " + _UW["races"])
