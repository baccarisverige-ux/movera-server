# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.312: one payout by its id for the
# admin (contract.json#payoutById), read only, with the rights and zones of GET /admin/payouts.
_PB = C["payoutById"]
op("get", "/admin/payouts/{payoutId}", "adminGetPayout", "One payout by its id", ["admin"], "Admin · Money",
   params=[pref("PayoutId")], ok=(200, "Payout"), read_only=True, permission=_PB["permission"],
   desc="v0.18.312 (contract.json#payoutById): " + _PB["answer"] + " " + _PB["zones"] + " " + _PB["notFound"])
