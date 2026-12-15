# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.224 (AIRPORT-TERMINAL, owner
# 2026-12-14): airports with terminal pickup points and airlines; GET /rider/airports[/{airportId}], admin read/PUT;
# Place.airportPointId / airportLabel (contract.json#airportPickup).
_AP = C["airportPickup"]
_V224 = "v0.18.224 (contract.json#airportPickup): "
assert "AirportPickup" not in S and "airportPointId" not in S["Place"]["properties"]
_PID = s(pattern="^[a-z0-9_]{1,40}$")
S["AirportPoint"] = obj(OrderedDict([
    ("pointId", _PID), ("label", s(minLength=1, maxLength=40)),
    ("lat", n(minimum=-90, maximum=90)), ("lng", n(minimum=-180, maximum=180)),
    ("walkNote", s(maxLength=120)), ("sortOrder", i(minimum=0)), ("confirmed", b("false until checked on site.")),
]), ["pointId", "label", "lat", "lng", "sortOrder", "confirmed"], _V224 + _AP["point"], addl=False)
S["AirportAirline"] = obj(OrderedDict([
    ("airlineId", _PID), ("name", s(minLength=1, maxLength=60)), ("initials", s(pattern="^[A-Z]{1,3}$")),
    ("tone", s(_AP["toneColours"], enum=_AP["tones"])), ("pointIds", arr(_PID, minItems=1, maxItems=9)),
    ("popular", b()), ("confirmed", b()),
]), ["airlineId", "name", "initials", "tone", "pointIds", "popular", "confirmed"], _V224 + _AP["airline"], addl=False)
_LL = obj(OrderedDict([("lat", n(minimum=-90, maximum=90)), ("lng", n(minimum=-180, maximum=180))]), ["lat", "lng"], addl=False)
_CORE = [("airportId", ref("Id")), ("code", s(pattern="^[A-Z]{3}$")), ("name", s(minLength=1, maxLength=80)),
         ("city", s(maxLength=80)), ("center", _LL), ("radiusMeters", i(minimum=100, maximum=10000))]
S["AirportSummary"] = obj(OrderedDict(_CORE + [("enabled", b("Admin list only."))]),
                          ["airportId", "code", "name", "center", "radiusMeters"], _V224 + _AP["rider"], addl=False)
S["AirportList"] = obj(OrderedDict([("items", arr(ref("AirportSummary")))]), ["items"], _V224 + _AP["rider"], addl=False)
S["AirportPickup"] = obj(OrderedDict(_CORE + [
    ("enabled", b()), ("points", arr(ref("AirportPoint"), minItems=1, maxItems=30)),
    ("airlines", arr(ref("AirportAirline"), maxItems=400)), ("version", i(minimum=1)), ("updatedAt", ref("Timestamp")),
]), ["airportId", "code", "name", "center", "radiusMeters", "enabled", "points", "airlines", "version"], _V224 + _AP["airport"] + " " + _AP["seed"], addl=False)
S["AirportPickupUpdate"] = obj(OrderedDict([("expectedVersion", i(minimum=0))] + _CORE[2:] + [
    ("enabled", b()), ("points", arr(ref("AirportPoint"), minItems=1, maxItems=30)), ("airlines", arr(ref("AirportAirline"), maxItems=400)),
]), ["expectedVersion", "name", "center", "radiusMeters", "enabled", "points", "airlines"], _V224 + _AP["admin"], addl=False)
S["Place"]["properties"]["airportPointId"] = {**_PID, "description": _V224 + _AP["trip"] + " " + _AP["validation"]}
S["Place"]["properties"]["airportLabel"] = s(_V224 + "server-written '<code> · <point label>'. " + _AP["driver"], maxLength=60)
PARAMS["AirportId"] = path_id("airportId")
op("get", "/rider/airports", "listRiderAirports", "Enabled airports (for the search airport tag)", ["rider"], "Rider · Booking",
   ok=(200, "AirportList"), read_only=True, desc=_V224 + _AP["rider"])
op("get", "/rider/airports/{airportId}", "getRiderAirport", "An airport's pickup points and airlines", ["rider"], "Rider · Booking",
   params=[pref("AirportId")], ok=(200, "AirportPickup"), read_only=True, desc=_V224 + _AP["rider"] + " " + _AP["riderApp"])
op("get", "/admin/airports", "adminListAirports", "Every airport with its enabled switch", ["admin"], "Admin · Zones",
   ok=(200, "AirportList"), permission="zones.read", desc=_V224 + _AP["admin"])
op("get", "/admin/airports/{airportId}", "adminGetAirport", "An airport's points and airlines", ["admin"], "Admin · Zones",
   params=[pref("AirportId")], ok=(200, "AirportPickup"), permission="zones.read", desc=_V224 + _AP["admin"])
op("put", "/admin/airports/{airportId}", "adminPutAirport", "Save an airport's points, airlines and enabled switch", ["admin"], "Admin · Zones",
   params=[pref("AirportId")], body="AirportPickupUpdate", ok=(200, "AirportPickup"), mutation=True, permission="zones.edit",
   desc=_V224 + _AP["admin"] + " " + _AP["migration"])
for _p in ("/quotes", "/trips"):
    _o = PATHS[_p]["post"]
    _o["description"] = (_o.get("description", "") + " " + _V224 + _AP["validation"]).strip()
