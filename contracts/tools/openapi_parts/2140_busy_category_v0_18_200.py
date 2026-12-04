# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.200 (owner 2026-12-03 "Busy but
# still can book", "V1 grey Busy pill"): Quote.availability and RiderAppConfig.busyLabel (contract.json#busyCategory).
_BC = C["busyCategory"]
_BD = C["configDefaults"]["busyLabel"]
_V200 = "v0.18.200 (contract.json#busyCategory): "
assert "availability" not in S["Quote"]["properties"] and "busyLabel" not in S["RiderAppConfig"]["properties"]
S["Quote"]["properties"]["availability"] = s(_V200 + _BC["field"] + " " + _BC["rider"], enum=list(_BC["enum"]))
S["BusyLabelSettings"] = obj(OrderedDict([
    ("on", {**b("Show Busy on Choose your ride."), "default": _BD["on"]}),
    ("text", obj(OrderedDict([(k, {**s(maxLength=24, minLength=1), "default": _BD["text"][k]}) for k in ("sv", "fr", "en")]), (),
                 "The busy text per language.", addl=False)),
]), (), _V200 + _BC["setting"] + " " + _BC["server"] + " " + _BC["admin"], addl=False)
S["RiderAppConfig"]["properties"]["busyLabel"] = ref("BusyLabelSettings")
