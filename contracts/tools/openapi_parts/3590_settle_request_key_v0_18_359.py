# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.359: what became of an earlier
# request of the admin, by its Idempotency-Key (contract.json#settleRequestKey). Not x-read-only: it may take the key.
_SK = C["settleRequestKey"]
S["SettleRequestKeyRequest"] = {"type": "object", "additionalProperties": False, "required": ["key"],
    "description": "v0.18.359 (contract.json#settleRequestKey): " + _SK["body"],
    "properties": {"key": {"type": "string", "minLength": 16, "maxLength": 128, "description": "The Idempotency-Key of the earlier request."},
                   "sentAgoMs": {"type": "integer", "minimum": 0, "description": "How long ago the page sent it, by the page's own clock."}}}
S["SettledRequestKey"] = {"type": "object", "additionalProperties": False, "required": ["outcome"],
    "description": "v0.18.359 (contract.json#settleRequestKey). ran: " + _SK["ran"] + " never_ran: " + _SK["neverRan"] + " let_go: " + _SK["letGo"] + " too_old: " + _SK["tooOld"],
    "properties": {"outcome": {"type": "string", "enum": _SK["outcomes"]},
                   "status": {"type": "integer", "minimum": 200, "maximum": 299, "description": "Only with ran: the HTTP status of the first answer."},
                   "answer": {"description": "Only with ran: the body of the first answer as it was sent, null when it had none."}}}
op("post", "/admin/request-keys/settle", "adminSettleRequestKey", "What became of an earlier request, by its key", ["admin"], "Admin · Auth",
   body="SettleRequestKeyRequest", ok=(200, "SettledRequestKey"), ext={"x-idempotency": "none, asking again is safe"},
   desc="v0.18.359 (contract.json#settleRequestKey): " + " ".join(_SK[k] for k in ("note", "who", "waits", "repeat", "audit")))
