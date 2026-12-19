# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.230 B4 (owner 2026-12-19,
# Fable GO): Receipt.payment { brand, last4 } is also sent for apple_pay / google_pay when the card was stored at hold
# time (contract.json#finish.receipt.fields230). Additive, descriptions only: no new field; fields226 (part 2345) stays.
_F230 = C["finish"]["receipt"]["fields230"]
assert "payment" in S["Receipt"]["properties"] and "fields226" in C["finish"]["receipt"]
_R230 = " v0.18.230 (contract.json#finish.receipt.fields230): "
S["Receipt"]["properties"]["payment"]["description"] += _R230 + "also for apple_pay / google_pay when the card was stored at hold time; the app builds the prefix from paymentMethod."
S["Receipt"]["description"] += _R230 + _F230
