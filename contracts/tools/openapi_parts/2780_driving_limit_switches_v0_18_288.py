# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.288 (jobs A 4 and A 5): the four
# settings the admin already sends in DriverAppConfig.drivingLimits (contract.json#drivingLimits.switches).
_DS, _DSD = C["drivingLimits"]["switches"], C["configDefaults"]["drivingLimits"]
_DSP = S["DriverAppConfig"]["properties"]["drivingLimits"]["properties"]
_DSP["on"] = {"type": "boolean", "default": _DSD["on"], "description": "v0.18.288: " + _DS["on"]}
_DSP["warnFirstMin"] = {"type": "integer", "minimum": 1, "maximum": 120, "default": _DSD["warnFirstMin"], "description": "v0.18.288: " + _DS["warnings"]}
_DSP["warnLastMin"] = {"type": "integer", "minimum": 1, "maximum": 120, "default": _DSD["warnLastMin"], "description": "v0.18.288: see warnFirstMin."}
_DSP["blockOnline"] = {"type": "boolean", "default": _DSD["blockOnline"], "description": "v0.18.288: " + _DS["blockOnline"]}
S["DrivingTime"]["description"] += " v0.18.288 (contract.json#drivingLimits.switches): maxMinutes 0 and reached false also when drivingLimits.on is false; reached true without canDriveAt when blockOnline is false (warn only)."
