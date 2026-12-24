# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.271 (row L-PAYOUT-NO-SWITCH): the
# per-zone switch in front of the card job's driver transfers, default off (contract.json#bankPayouts).
_BP = C["bankPayouts"]
_V271 = "v0.18.271 (contract.json#bankPayouts): "
assert "bankPayouts" not in S["DriverAppConfig"]["properties"]
S["DriverAppConfig"]["properties"]["bankPayouts"] = obj(OrderedDict([
    ("on", {**b("Driver payouts by Connect transfer are sent for this zone. Default OFF."), "default": C["configDefaults"]["bankPayouts"]["on"]}),
]), (), _V271 + _BP["zoneSwitch"] + " " + _BP["off"] + " " + _BP["inFlight"] + " " + _BP["on"] + " " + _BP["press"], addl=False)
_PA = PATHS["/driver/payout-account"]["get"]
_PA["description"] = _PA["description"] + " " + _V271 + _BP["driverView"]
