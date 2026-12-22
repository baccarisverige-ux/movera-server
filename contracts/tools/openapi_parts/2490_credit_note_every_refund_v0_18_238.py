# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.238 (job 4, owner 2026-12-21 and
# 2026-12-22): a credit note for every refund (contract.json#sellerDetails.invoice.creditNotes, #finish.receipt.fields238).
# Additive, optional: Receipt.creditNotes, CreditNote.refundedAt, the rider's credit note PDF. Nothing removed.
_IV238 = C["sellerDetails"]["invoice"]
_V238 = "v0.18.238 (contract.json#sellerDetails.invoice.creditNotes): "
assert "creditNotes" not in S["Receipt"]["properties"] and "refundedAt" not in S["CreditNote"]["properties"]
S["CreditNote"]["properties"]["refundedAt"] = {"allOf": [ref("Timestamp")], "description": _V238 + "when the refund was made (issuedAt = the day the note was made)."}
S["RideInvoice"]["properties"]["refundedBeforeMinor"]["description"] = _V238 + "not sent any more (a refund is never on the invoice); kept in the schema for older answers."
S["ReceiptCreditNote"] = obj(OrderedDict([
    ("creditNoteId", ref("Id")), ("number", s()), ("refundId", ref("Id")), ("amount", ref("Money")), ("refundedAt", ref("Timestamp")), ("issuedAt", ref("Timestamp")),
]), ["creditNoteId", "number", "refundId", "amount", "refundedAt", "issuedAt"], "v0.18.238 (contract.json#finish.receipt.fields238): one credit note of the ride; amount = its total incl. VAT, positive.", addl=False)
S["Receipt"]["properties"]["creditNotes"] = arr(ref("ReceiptCreditNote"), description=C["finish"]["receipt"]["fields238"])
S["Receipt"]["description"] += " " + C["finish"]["receipt"]["fields238"]
_CNR = op("get", "/trips/{tripId}/credit-notes/{creditNoteId}.pdf", "getRiderTripCreditNotePdf", "A credit note of his own ride as a PDF", ["rider"], "Rider · Booking",
   params=[pref("TripId"), {"name": "creditNoteId", "in": "path", "required": True, "schema": ref("Id")}, _LANG], content=_PDFC, ok_desc="The credit note PDF",
   desc=_V238 + _IV238["creditNotes"] + " " + _IV238["pdf"]["routes"] + " " + _IV238["pdf"]["headers"])
_CNR["responses"]["409"] = rref("Conflict")
