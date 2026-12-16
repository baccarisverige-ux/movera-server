# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.226 P1b (SELLER-DETAILS, fix-plan
# step 10, owner 2026-12-16: the seller of a ride is the driver's fleet): the fleet's VAT number and VAT answer, the owner's
# and admin's company-details writes, their history, the address needed for a new approval and the reminder
# fleet_address_missing (its kind and fix target come from contract.json keys). Additive; 2330 is v0.18.225.
_SD = C["sellerDetails"]
_V226 = "v0.18.226 (contract.json#sellerDetails): "
assert "FleetSellerCommand" not in S and "/driver/fleet/seller-details" not in PATHS
for _n in ("Fleet", "FleetCompany"):
    assert "vatNumber" not in S[_n]["properties"], _n + ".vatNumber exists before v0.18.226"
_FP = S["Fleet"]["properties"]
_FP["vatNumber"] = s(_V226 + "the fleet's VAT number, canonical; absent = none. " + _SD["fields"], minLength=2, maxLength=40)
_FP["vatRegistered"] = b(_V226 + "true = VAT registered (with vatNumber), false = said not VAT registered, absent = not answered (never read as false). " + _SD["vatAnswer"])
_FP["vatRegisteredFrom"] = s(_V226 + _SD["vatFrom"], format="date")
_FP["addressMissing"] = b(_V226 + "true while Fleet.address is empty (admin and owner views); absent otherwise. " + _SD["approval"])
S["FleetCompany"]["properties"]["vatNumber"] = s(_V226 + "optional. " + _SD["startCompany"], maxLength=40)
_VATIN = {"oneOf": [s(maxLength=40), {"type": "null"}], "description": "null or \"\" removes it (" + _SD["vatAnswer"] + ")"}
S["FleetSellerCommand"] = obj(OrderedDict([
    ("expectedVersion", i("Fleet.version he last saw; stale -> 409 version_mismatch.", minimum=1)),
    ("address", s("Only while the fleet's address is empty (else 409 fleet_address_set); empty after trimming -> 400 fleet_address_required.", maxLength=200)),
    ("vatRegistered", b()),
    ("vatNumber", _VATIN),
]), ["expectedVersion"], _V226 + _SD["ownerWrite"], addl=False, minProperties=2)
S["AdminFleetSellerCommand"] = obj(OrderedDict([
    ("expectedVersion", i(minimum=1)),
    ("address", s("Empty after trimming -> 400 fleet_address_required.", maxLength=200)),
    ("vatRegistered", b()),
    ("vatNumber", _VATIN),
    ("vatRegisteredFrom", s("Admin only: the day the VAT answer is valid from (not after today). " + _SD["vatFrom"], format="date")),
    ("reason", s("3..500 characters (trimmed); kept in the history and the audit.", maxLength=500)),
]), ["expectedVersion", "reason"], _V226 + _SD["adminWrite"], addl=False, minProperties=3)
_SNAP = {"oneOf": [obj(OrderedDict([("address", s()), ("vatRegistered", {"oneOf": [b(), {"type": "null"}]}), ("vatRegisteredFrom", {"oneOf": [s(format="date"), {"type": "null"}]}), ("vatNumber", {"oneOf": [s(), {"type": "null"}]})]), (), addl=False), {"type": "null"}]}
S["SellerDetailsChange"] = obj(OrderedDict([
    ("at", ref("Timestamp")),
    ("by", s(enum=["driver", "admin"])),
    ("adminId", ref("Id")),
    ("reason", s(maxLength=500)),
    ("before", _SNAP),
    ("after", _SNAP),
    ("erased", b("The one-person fleet's owner was erased; address and vatNumber are blanked.")),
]), ["at", "by", "before", "after"], _V226 + _SD["history"], addl=False)
S["SellerDetailsHistory"] = obj({"items": arr(ref("SellerDetailsChange"), maxItems=200)}, ["items"], _V226 + "newest first, at most 200.", addl=False)
_RS = " Errors: " + ", ".join(_SD["reasons"]) + " (texts: contract.json#sellerDetails.texts.reasons). " + _SD["privacy"]
op("put", "/driver/fleet/seller-details", "putDriverFleetSellerDetails", "The fleet owner fills the address and sets the VAT answer / number", ["driver"], "Driver · Fleet",
   body="FleetSellerCommand", ok=(200, "Fleet"), mutation=True, desc=_V226 + _SD["ownerWrite"] + " " + _SD["vatAnswer"] + _RS)
op("put", "/admin/fleets/{fleetId}/seller-details", "adminPutFleetSellerDetails", "Set a fleet's address, VAT answer and VAT number (reason, audit)", ["admin"], "Admin · People",
   params=[pref("FleetId")], body="AdminFleetSellerCommand", ok=(200, "Fleet"), mutation=True, permission="drivers.activate",
   desc=_V226 + _SD["adminWrite"] + " " + _SD["audit"] + _RS)
op("get", "/admin/fleets/{fleetId}/seller-details/history", "adminFleetSellerDetailsHistory", "Every change of a fleet's address and VAT details", ["admin"], "Admin · People",
   params=[pref("FleetId")], ok=(200, "SellerDetailsHistory"), read_only=True, permission="drivers.viewSensitive", desc=_V226 + _SD["history"])
_FL = PATHS["/admin/fleets"]["get"]
_FL["parameters"].insert(0, q("addressMissing", b(), _V226 + _SD["adminList"]))
_FL["description"] = (_FL.get("description", "") + " " + _V226 + _SD["adminList"]).strip()
PATHS["/admin/fleets/{fleetId}/review"]["post"]["description"] += " " + _V226 + _SD["approval"]
S["DriverReminder"]["description"] = (S["DriverReminder"].get("description", "") + " " + _V226 + _SD["reminder"]).strip()
