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
_FP["vatUnknown"] = b(_V226 + "true while the VAT question is not answered (Fleet.vatRegistered absent; admin and owner views); absent otherwise. " + _SD["vatReminder"])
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
_FL["parameters"].insert(1, q("vatUnknown", b(), _V226 + _SD["adminList"]))
_FL["description"] = (_FL.get("description", "") + " " + _V226 + _SD["adminList"]).strip()
PATHS["/admin/fleets/{fleetId}/review"]["post"]["description"] += " " + _V226 + _SD["approval"]
S["DriverReminder"]["description"] = (S["DriverReminder"].get("description", "") + " " + _V226 + _SD["reminder"] + " " + _SD["vatReminder"]).strip()

# v0.18.226 P1b step 2B: the receipt additions (finish.receipt.fields226) and the ride invoice as data
# (contract.json#sellerDetails.invoice), its settings and credit notes.
_IV = _SD["invoice"]
_RP = S["Receipt"]["properties"]
for _f in ("startedAt", "endedAt", "durationSeconds", "categoryLabel", "vehicle", "driver", "payment", "pickedUp", "invoiceAvailable"):
    assert _f not in _RP, "Receipt." + _f + " exists before v0.18.226"
_R226 = "v0.18.226 (contract.json#finish.receipt.fields226): "
_RP["startedAt"] = {"allOf": [ref("Timestamp")], "description": _R226 + "boarded, else started; absent when unknown."}
_RP["endedAt"] = {"allOf": [ref("Timestamp")], "description": _R226 + "the trip's end."}
_RP["durationSeconds"] = i(_R226 + "endedAt - startedAt.", minimum=0)
_RP["categoryLabel"] = s(_R226 + "the category's name.")
_RP["vehicle"] = obj(OrderedDict([("plate", s()), ("make", s()), ("model", s())]), (), _R226 + "the accept snapshot.", addl=False)
_RP["driver"] = obj(OrderedDict([("firstName", s()), ("rating", n("Average to one decimal, only with at least 5 ratings.", minimum=1, maximum=5))]), ["firstName"], _R226 + "the public rule riders already see.", addl=False)
_RP["pickedUp"] = b(_R226 + "rider view: the pickup happened (the rider was in the car); the lost-items row only then.")
_RP["invoiceAvailable"] = b(_R226 + "rider view: this trip can have an invoice (contract.json#sellerDetails.invoice.seller); the download only then.")
_RP["payment"] = obj(OrderedDict([("brand", s()), ("last4", s(pattern="^[0-9]{4}$"))]), ["brand", "last4"], _R226 + "a card ride with a saved card only.", addl=False)
S["Receipt"]["description"] = (S["Receipt"].get("description", "") + " " + C["finish"]["receipt"]["fields226"]).strip()

# v0.18.226 P1b step 2D (contract.json#finish.receipt.rating226): the rider's own stars and whether the pickup happened.
_RT = C["finish"]["receipt"]["rating226"]
assert "myRating" not in _RP and "pickedUp" not in S["TripProjection"]["properties"]
_RP["myRating"] = obj(OrderedDict([("stars", i(minimum=1, maximum=5))]), ["stars"], "v0.18.226: rider view only; " + _RT, addl=False)
S["TripProjection"]["properties"]["pickedUp"] = b("v0.18.226: rider view only, ended trips only; " + _RT)

_V2B = "v0.18.226 (contract.json#sellerDetails.invoice): "
_LT = _IV["lineTypes"]
S["InvoiceLineRule"] = obj(OrderedDict([
    ("rule", s(enum=["country_rate", "other_rate", "no_vat", "not_on_invoice"])),
    ("pct", n("Only with other_rate: the rate in percent (0 < pct < 100).", exclusiveMinimum=0, exclusiveMaximum=100)),
]), ["rule"], _V2B + _IV["settings"], addl=False)
_TX = obj(OrderedDict([("sv", s(maxLength=500)), ("fr", s(maxLength=500)), ("en", s(maxLength=500))]), ["sv", "fr", "en"], addl=False)
_SETP = OrderedDict([
    ("vatRatePct", {"oneOf": [n(exclusiveMinimum=0, exclusiveMaximum=100), {"type": "null"}]}),
    ("lineRules", obj(OrderedDict((k, ref("InvoiceLineRule")) for k in _LT), (), "Unset line types are absent.", addl=False)),
    ("exemptText", {"oneOf": [_TX, {"type": "null"}]}),
    ("onBehalfOn", b("Default false: the invoice prints onBehalfText only when true.")),
    ("onBehalfText", {"oneOf": [_TX, {"type": "null"}]}),
    ("invoiceRetentionYears", {"oneOf": [i(minimum=1, maximum=30), {"type": "null"}]}),
    ("platformRetentionYears", {"oneOf": [i(minimum=1, maximum=30), {"type": "null"}]}),
])
S["InvoiceSettings"] = obj(OrderedDict([("country", s(enum=["SE", "FR"])), ("version", i(minimum=0)), *_SETP.items(), ("updatedAt", ref("Timestamp"))]),
    ["country", "version", "vatRatePct", "lineRules", "exemptText", "onBehalfOn", "onBehalfText", "invoiceRetentionYears", "platformRetentionYears"], _V2B + _IV["settings"], addl=False)
S["InvoiceSettingsCommand"] = obj(OrderedDict([("expectedVersion", i(minimum=0)), *_SETP.items(), ("reason", s(maxLength=500))]),
    ["expectedVersion", "vatRatePct", "lineRules", "exemptText", "onBehalfOn", "onBehalfText", "invoiceRetentionYears", "platformRetentionYears", "reason"], _V2B + _IV["settings"], addl=False)
S["RideInvoiceLine"] = obj(OrderedDict([
    ("lineType", s(enum=_LT)), ("amountMinor", i("Including VAT.")), ("ratePct", n(minimum=0)), ("exMinor", i()), ("vatMinor", i()),
]), ["lineType", "amountMinor", "ratePct", "exMinor", "vatMinor"], _V2B + _IV["vat"], addl=False)
_SELLER = obj(OrderedDict([("fleetId", ref("Id")), ("name", s()), ("orgNumber", s()), ("address", s()), ("vatRegistered", b()), ("vatNumber", s()), ("licenceNumber", s("Slot; absent today (owner question)."))]),
    ["fleetId", "name", "orgNumber", "address", "vatRegistered"], addl=False)
S["RideInvoice"] = obj(OrderedDict([
    ("invoiceId", ref("Id")), ("number", s()), ("issuedAt", ref("Timestamp")), ("tripId", ref("Id")), ("rideDay", s(format="date")),
    ("seller", _SELLER),
    ("vehicle", obj(OrderedDict([("plate", s()), ("make", s()), ("model", s())]), (), addl=False)),
    ("categoryLabel", s()),
    ("route", obj(OrderedDict([("pickup", s()), ("dropoff", s()), ("startedAt", ref("Timestamp")), ("endedAt", ref("Timestamp"))]), ["endedAt"], addl=False)),
    ("distanceMeters", i(minimum=0)), ("durationSeconds", i(minimum=0)),
    ("recipient", obj(OrderedDict([("name", s()), ("guestName", s())]), (), addl=False)),
    ("currency", s()), ("country", s()),
    ("lines", arr(ref("RideInvoiceLine"))),
    ("totals", obj(OrderedDict([("exMinor", i()), ("vatMinor", i()), ("amountMinor", i()),
                                ("byRate", arr(obj(OrderedDict([("ratePct", n()), ("exMinor", i()), ("vatMinor", i())]), ["ratePct", "exMinor", "vatMinor"], addl=False)))]),
                   ["exMinor", "vatMinor", "amountMinor", "byRate"], addl=False)),
    ("payment", obj(OrderedDict([("method", s()), ("brand", s()), ("last4", s()), ("paidByPromotionMinor", i(minimum=0)), ("chargedMinor", i())]), ["method", "paidByPromotionMinor", "chargedMinor"], _IV["promotion"], addl=False)),
    ("refundedBeforeMinor", i(minimum=0)),
    ("exemptText", _TX), ("onBehalfText", _TX),
]), ["invoiceId", "number", "issuedAt", "tripId", "rideDay", "seller", "route", "currency", "country", "lines", "totals", "payment"], _V2B + _IV["snapshot"] + " " + _IV["number"] + " " + _IV["vat"] + " " + _IV["export"], addl=False)
S["CreditNote"] = obj(OrderedDict([
    ("creditNoteId", ref("Id")), ("number", s()), ("issuedAt", ref("Timestamp")), ("invoiceNumber", s()), ("invoiceIssuedAt", ref("Timestamp")),
    ("refundId", ref("Id")), ("lines", arr(ref("RideInvoiceLine"))),
    ("totals", obj(OrderedDict([("exMinor", i()), ("vatMinor", i()), ("amountMinor", i())]), ["exMinor", "vatMinor", "amountMinor"], addl=False)),
]), ["creditNoteId", "number", "issuedAt", "invoiceNumber", "invoiceIssuedAt", "refundId", "lines", "totals"], _V2B + _IV["creditNotes"], addl=False)
S["RideInvoiceView"] = obj(OrderedDict([("invoice", ref("RideInvoice")), ("creditNotes", arr(ref("CreditNote")))]), ["invoice", "creditNotes"], _V2B + _IV["routes"], addl=False)
_IR = " " + _IV["seller"] + " Reasons: " + ", ".join(_IV["reasons"]) + "."
op("get", "/trips/{tripId}/invoice", "getRiderTripInvoice", "The invoice of his own ride (made on the first read)", ["rider"], "Rider · Booking",
   params=[pref("TripId")], ok=(200, "RideInvoiceView"), desc=_V2B + _IV["routes"] + _IR)
op("get", "/admin/trips/{tripId}/invoice", "adminGetTripInvoice", "A trip's invoice (audited)", ["admin"], "Admin · Trips",
   params=[pref("TripId")], ok=(200, "RideInvoiceView"), permission="trips.read", desc=_V2B + _IV["routes"] + _IR)
# v0.18.226 P1b step 2C (contract.json#sellerDetails.invoice.pdf): the PDF siblings; JSON error bodies with the same 409 reasons.
_PDF = _IV["pdf"]
_PDFC = {"application/pdf": {"schema": s(format="binary")}}
_LANG = q("lang", s(enum=["sv", "fr", "en"]), "The PDF's language (sellerDetails.invoice.pdf.note).")
_PD = _V2B + _PDF["note"] + " " + _PDF["routes"] + " " + _PDF["headers"] + _IR
for _o in (
    op("get", "/trips/{tripId}/invoice.pdf", "getRiderTripInvoicePdf", "The invoice of his own ride as a PDF", ["rider"], "Rider · Booking",
       params=[pref("TripId"), _LANG], content=_PDFC, ok_desc="The invoice PDF", desc=_PD),
    op("get", "/admin/trips/{tripId}/invoice.pdf", "adminGetTripInvoicePdf", "A trip's invoice as a PDF (audited)", ["admin"], "Admin · Trips",
       params=[pref("TripId"), _LANG], content=_PDFC, ok_desc="The invoice PDF", permission="trips.read", desc=_PD),
    op("get", "/admin/trips/{tripId}/credit-notes/{creditNoteId}.pdf", "adminGetTripCreditNotePdf", "A trip's credit note as a PDF (audited)", ["admin"], "Admin · Trips",
       params=[pref("TripId"), {"name": "creditNoteId", "in": "path", "required": True, "schema": ref("Id")}, _LANG], content=_PDFC, ok_desc="The credit note PDF", permission="trips.read", desc=_PD),
):
    _o["responses"]["409"] = rref("Conflict")
# Fable admin plan C: the read-only invoice status of a trip (sellerDetails.invoice.status).
S["InvoiceStatus"] = obj(OrderedDict([
    ("exists", b()), ("number", s()), ("issuedAt", ref("Timestamp")), ("creditNotes", i(minimum=0)), ("invoiceable", b()),
    ("reason", s(enum=["no_invoice_for_trip", "invoice_vat_rules_missing", "invoice_seller_vat_unknown", "invoice_seller_details_missing"])),
    ("details", arr(s())),
]), ["exists", "creditNotes", "invoiceable"], _V2B + _IV["status"], addl=False)
op("get", "/admin/trips/{tripId}/invoice/status", "adminGetTripInvoiceStatus", "Whether a trip has, or can get, an invoice (read-only)", ["admin"], "Admin · Trips",
   params=[pref("TripId")], ok=(200, "InvoiceStatus"), read_only=True, permission="trips.read", desc=_V2B + _IV["status"])
_CTRY = {"name": "country", "in": "path", "required": True, "schema": s(enum=["SE", "FR"])}
op("get", "/admin/invoice-settings/{country}", "adminGetInvoiceSettings", "A country's invoice VAT settings", ["admin"], "Admin · Config",
   params=[_CTRY], ok=(200, "InvoiceSettings"), read_only=True, permission="settings.read", desc=_V2B + _IV["settings"])
op("put", "/admin/invoice-settings/{country}", "adminPutInvoiceSettings", "Save a country's invoice VAT settings (reason, audit)", ["admin"], "Admin · Config",
   params=[_CTRY], body="InvoiceSettingsCommand", ok=(200, "InvoiceSettings"), mutation=True, permission="settings.publish", desc=_V2B + _IV["settings"])

# Step 2E (contract.json#finish.receipt.driverPlaces226): the driver's ended-trip places, on the two driver reads.
_DP = C["finish"]["receipt"]["driverPlaces226"]
for _p in ("/driver/trips", "/driver/trips/{tripId}/receipt"):
    _o = PATHS[_p]["get"]
    _o["description"] = (_o.get("description", "") + " " + _DP).strip()
S["DriverTripHistoryItem"]["description"] = (S["DriverTripHistoryItem"].get("description", "") + " " + _DP).strip()
