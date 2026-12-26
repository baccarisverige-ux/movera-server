# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.281 (row L-DRIVER-BANK-IN-APP):
# the driver types his bank details in the app; masked back; one audited reveal (contract.json#driverBankDetails).
_DB = C["driverBankDetails"]
_BT = _DB["beforeTyped"]
_V281 = "v0.18.281 (contract.json#driverBankDetails): "
for _p in ("/driver/bank-details", "/admin/drivers/{driverId}/bank-details", "/admin/drivers/{driverId}/bank-details/reveal"):
    assert _p not in PATHS, _p + " exists before v0.18.281"
_SE, _IB = S["SwedishBankAccount"]["properties"], S["IbanBankAccount"]["properties"]
S["SwedishBankAccountNumbers"] = obj(OrderedDict([("clearingNumber", dict(_SE["clearingNumber"], writeOnly=True)), ("accountNumber", dict(_SE["accountNumber"], writeOnly=True))]),
                                     ["clearingNumber", "accountNumber"], _V281 + "The shapes of SwedishBankAccount without the holder. " + _DB["checks"], addl=False)
S["IbanBankAccountNumbers"] = obj(OrderedDict([("iban", dict(_IB["iban"], writeOnly=True)), ("bic", _IB["bic"])]),
                                  ["iban"], _V281 + "The shapes of IbanBankAccount without the holder. " + _DB["checks"], addl=False)
_KIND = s("se = Swedish clearing + account; iban = IBAN (+ BIC).", enum=["se", "iban"])
_MASK = OrderedDict([
    ("status", s("none = nothing saved; saved = details stored.", enum=["none", "saved"])),
    ("kind", _KIND),
    ("country", s("ISO country of the account (SE for kind se).", pattern="^[A-Z]{2}$")),
    ("last4", s("Last 4 digits of the account number or IBAN.", pattern="^[0-9A-Z]{4}$")),
    ("bankName", s("The bank's name, from the clearing number or the IBAN's bank code.", maxLength=120)),
    ("changedAt", ref("Timestamp")),
    ("holdUntil", ref("Timestamp")),
])
S["DriverBankDetails"] = obj(_MASK, ["status"], _V281 + _DB["driverRead"], addl=False)
S["DriverBankDetailsUpdate"] = obj(OrderedDict([
    ("holderName", s("The account holder's name.", minLength=2, maxLength=120)),
    ("kind", _KIND),
    ("se", ref("SwedishBankAccountNumbers")),
    ("iban", ref("IbanBankAccountNumbers")),
]), ["holderName", "kind"], _V281 + "Exactly one of se (kind se) or iban (kind iban). " + _DB["driverSave"] + " " + _DB["noDigits"], addl=False)
S["DriverBankDetailsAdmin"] = obj(OrderedDict(list(_MASK.items()) + [
    ("nameDiffers", b(_DB["holderName"])),
    ("history", arr(obj(OrderedDict([("changedAt", ref("Timestamp")), ("kind", _KIND), ("last4", s(pattern="^[0-9A-Z]{4}$")), ("bankName", s(maxLength=120))]), ["changedAt", "kind", "last4"], addl=False))),
    ("notices", arr(obj(OrderedDict([("channel", s(enum=["sms", "email", "app", "sms_old", "email_old"])), ("status", s(enum=["sent", "failed", "pending", "none"]))]), ["channel", "status"], addl=False))),
]), ["status"], _V281 + _DB["adminRead"], addl=False)
S["BankDetailsRevealCommand"] = obj(OrderedDict([
    ("reason", s(minLength=3, maxLength=300)),
    ("totpCode", s("The caller's fresh authenticator code.", pattern="^[0-9]{6}$", writeOnly=True)),
    ("recoveryCode", s("Instead of totpCode: one of the caller's recovery codes.", minLength=10, maxLength=20, writeOnly=True)),
]), ["reason"], _V281 + _DB["reveal"], addl=False)
S["BankDetailsReveal"] = obj(OrderedDict([
    ("kind", _KIND),
    ("holderName", s(maxLength=120)),
    ("se", obj(OrderedDict([("clearingNumber", s()), ("accountNumber", s())]), ["clearingNumber", "accountNumber"], addl=False)),
    ("iban", obj(OrderedDict([("iban", s()), ("bic", s())]), ["iban"], addl=False)),
    ("revealedAt", ref("Timestamp")),
    ("changedAt", ref("Timestamp")),
    ("holdUntil", ref("Timestamp")),
    ("manualHold", b("The admin's manual payout hold is set.")),
    ("nameDiffers", b("The holder's name differs from the driver's verified name.")),
]), ["kind", "holderName", "revealedAt", "nameDiffers"], _V281 + "The full number, once, Cache-Control: no-store. " + _DB["reveal"] + " " + _BT["revealShowsHold"], addl=False)
op("get", "/driver/bank-details", "getDriverBankDetails", "Own bank details, masked", ["driver"], "Driver · Money",
   ok=(200, "DriverBankDetails"), desc=_V281 + _DB["driverRead"] + " " + _DB["mode"])
op("put", "/driver/bank-details", "putDriverBankDetails", "Add or change own bank details", ["driver"], "Driver · Money",
   body="DriverBankDetailsUpdate", ok=(200, "DriverBankDetails"), mutation=True,
   desc=_V281 + " ".join(_DB[k] for k in ("driverSave", "reauth", "recentContactChange", "companyDriver", "countries", "checks", "holderName", "hold", "notices", "paysNothing", "refusals")) + " " + _BT["keyedHash"] + " " + _BT["recentChangeAlert"])
op("get", "/admin/drivers/{driverId}/bank-details", "adminGetDriverBankDetails", "A driver's bank details, masked, with history", ["admin"], "Admin · Money",
   params=[pref("DriverId")], ok=(200, "DriverBankDetailsAdmin"), permission="finance.read", desc=_V281 + _DB["adminRead"])
op("post", "/admin/drivers/{driverId}/bank-details/reveal", "adminRevealDriverBankDetails", "Reveal a driver's full bank number once (Super admin, fresh code)", ["admin"], "Admin · Money",
   params=[pref("DriverId")], body="BankDetailsRevealCommand", ok=(200, "BankDetailsReveal"), mutation=True, permission="finance.edit",
   desc=_V281 + _DB["reveal"] + " " + _DB["revealLimit"] + " " + _BT["revealShowsHold"])
assert "bankDetails" not in S["DriverAppConfig"]["properties"]
S["DriverAppConfig"]["properties"]["bankDetails"] = obj(OrderedDict([
    ("mode", {**s("stripe = the Stripe Connect button (today); typed = the driver types his bank in the app.", enum=["stripe", "typed"]), "default": C["configDefaults"]["bankDetails"]["mode"]}),
]), (), _V281 + _DB["mode"] + " " + _DB["modeSwitch"] + " " + _BT["oneWayOnly"], addl=False)
for _m, _p in (("put", "/admin/config/{doc}"), ("post", "/admin/config/{doc}/publish"), ("post", "/admin/config/{doc}/restore"), ("post", "/admin/config/{doc}/use-standard")):
    _o = PATHS[_p][_m]
    _o["description"] = _o.get("description", "") + " " + _V281 + _DB["modeSwitch"]
