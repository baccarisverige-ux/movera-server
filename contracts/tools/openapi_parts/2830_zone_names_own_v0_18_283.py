# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.283: every signed-in admin reads the
# id, the names and the country of their own zones (contract.json#zones.ownNames); the zone itself keeps zones.read.
_ZO = C["zones"]["ownNames"]
_V283 = "v0.18.283 (contract.json#zones.ownNames): "
S["ZoneNameEntry"] = obj({"zoneId": ref("Id"), "names": ref("ZoneNames"), "country": ref("CountryCode")}, _ZO["fields"], _V283 + _ZO["answer"], addl=False)
S["ZoneNameList"] = obj({"zones": arr(ref("ZoneNameEntry"))}, ["zones"])
op("get", "/admin/zones/names", "adminListZoneNames", "The names of the admin's own zones", ["admin"], "Admin · Zones",
   ok=(200, "ZoneNameList"), read_only=True, desc=_V283 + _ZO["who"] + " " + _ZO["which"] + " " + _ZO["answer"])
