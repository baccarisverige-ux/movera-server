# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.226 (P1d, owner 2026-12-16):
# the licence number typed and the "matches the document" tick at document approval, the admin's number checks and
# to-do list, the licence number edit (contract.json#documentNumbers). Additive; 2330 is v0.18.225.
_DN = C["documentNumbers"]
_V226N = "v0.18.226 (contract.json#documentNumbers): "
assert "licenceNumber" not in S["DocumentReviewCommand"]["properties"] and "licenceNumber" not in S["Fleet"]["properties"]
assert "/admin/document-numbers" not in PATHS and "/admin/fleets/{fleetId}/licence-number" not in PATHS
_DRC = S["DocumentReviewCommand"]
_DRC["properties"]["licenceNumber"] = s(_V226N + "required to approve " + " / ".join(_DN["types"]["licenceNumber"]) + ". " + _DN["licenceNumber"], maxLength=100)
_DRC["properties"]["confirm"] = obj(OrderedDict([
    ("orgNumber", s("The org number the admin saw and ticked (company_registration).", maxLength=40)),
]), (), _V226N + _DN["confirm"], addl=False)
_DRC["properties"]["plate"] = s(_V226N + "typed by the admin (vehicle_registration). " + _DN["plate"], maxLength=20)
_DRC["properties"]["vat"] = obj(OrderedDict([
    ("registered", b("The admin's yes / no from the document.")),
    ("number", s("The VAT number when registered (never prefilled).", maxLength=40)),
]), ["registered"], _V226N + _DN["vat"], addl=False)
_DRC["properties"]["address"] = s(_V226N + "company_registration. " + _DN["address"], maxLength=200)
_DRC["description"] += " " + _V226N + _DN["renewal"] + " " + _DN["versionGate"] + " " + _DN["oldAdmin"]
PATHS["/admin/documents/{documentId}/review"]["post"]["description"] += " " + _V226N + _DN["licenceNumber"] + " " + _DN["confirm"] + " " + _DN["plate"] + " " + _DN["vat"] + " " + _DN["address"] + " " + _DN["versionGate"] + " " + _DN["privacy"]
S["Fleet"]["properties"]["licenceNumber"] = s(_V226N + "owner and admin views only; absent while no number. " + _DN["read"].split(" GET /admin/document-numbers")[0], maxLength=30)
S["DocumentNumberCheck"] = obj(OrderedDict([
    ("documentId", ref("Id")),
    ("documentType", ref("DocumentType")),
    ("documentStatus", ref("DocumentStatus")),
    ("field", s(enum=["licenceNumber", "orgNumber", "plate", "vat", "address"])),
    ("state", s(enum=["confirmed", "not_confirmed", "approved_before", "missing", "recorded"])),
    ("value", s("The current value (absent while missing).")),
    ("confirmedAt", {"allOf": [ref("Timestamp")], "description": "Only when confirmed."}),
    ("fleetId", ref("Id")),
    ("vehicleId", ref("Id")),
]), ["documentId", "documentType", "documentStatus", "field", "state"], _V226N + _DN["read"] + " " + _DN["notConfirmedAgain"], addl=False)
S["DocumentNumberChecks"] = obj({"items": arr(ref("DocumentNumberCheck"))}, ["items"], _V226N + "the checks of one account or one car.", addl=False)
op("get", "/admin/document-numbers", "adminDocumentNumberChecks", "The number checks of an account's company documents or of a car", ["admin"], "Admin · People",
   params=[q("driverId", ref("Id"), "Exactly one of driverId and vehicleId."), q("vehicleId", ref("Id"))],
   ok=(200, "DocumentNumberChecks"), read_only=True, permission="drivers.read", desc=_V226N + _DN["read"])
S["DocumentNumberTodo"] = obj(OrderedDict([
    ("kind", s(enum=["licence_number_missing", "org_number_not_confirmed", "plate_not_confirmed"])),
    ("documentId", ref("Id")),
    ("documentType", ref("DocumentType")),
    ("driverId", {"allOf": [ref("Id")], "description": "The account the document is on."}),
    ("fleetId", ref("Id")),
    ("fleetName", s()),
    ("vehicleId", ref("Id")),
    ("country", ref("DriverCountry")),
]), ["kind", "documentId", "documentType", "driverId"], _V226N + "no number in it. " + _DN["todo"], addl=False)
S["DocumentNumberTodoPage"] = obj(OrderedDict([("items", arr(ref("DocumentNumberTodo"))), ("total", i(minimum=0))]), ["items", "total"], _V226N + "at most 500 items; total counts them all.", addl=False)
op("get", "/admin/document-numbers/todo", "adminDocumentNumberTodo", "Approved documents whose number is still to check", ["admin"], "Admin · People",
   params=[q("kind", s(enum=["licence_number_missing", "org_number_not_confirmed", "plate_not_confirmed"])), q("country", ref("DriverCountry"))],
   ok=(200, "DocumentNumberTodoPage"), read_only=True, permission="drivers.read", desc=_V226N + _DN["todo"])
S["FleetLicenceNumberCommand"] = obj(OrderedDict([
    ("expectedVersion", i(minimum=1)),
    ("licenceNumber", s("Normalised by the server: trim, one space, upper case; then 1-30 letters, digits, spaces or hyphens.", maxLength=100)),
    ("reason", s("3..300 characters (trimmed).", minLength=3, maxLength=300)),
]), ["expectedVersion", "licenceNumber", "reason"], _V226N + _DN["adminEdit"], addl=False)
S["FleetLicenceNumber"] = obj(OrderedDict([
    ("fleetId", ref("Id")), ("licenceNumber", s(maxLength=30)), ("version", i(minimum=1)), ("updatedAt", ref("Timestamp")),
]), ["fleetId", "licenceNumber", "version"], _V226N + "the answer of the licence number edit.", addl=False)
op("patch", "/admin/fleets/{fleetId}/licence-number", "adminSetFleetLicenceNumber", "Correct a company's licence number (with a reason)", ["admin"], "Admin · People",
   params=[pref("FleetId")], body="FleetLicenceNumberCommand", ok=(200, "FleetLicenceNumber"), mutation=True, permission="drivers.activate",
   desc=_V226N + _DN["adminEdit"] + " " + _DN["history"] + " " + _DN["privacy"])
