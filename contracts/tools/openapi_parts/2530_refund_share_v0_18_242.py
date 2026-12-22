# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.242 (Fable 1, refund share with a
# discount): texts only (contract.json#finish.refund.driverShare, #moveraCredit.reversal).
_rf242 = PATHS["/admin/trips/{tripId}/refund"]["post"]
_rf242["description"] = (_rf242.get("description", "") + " " + C["finish"]["refund"]["driverShare"] + " " + C["moveraCredit"]["reversal"]).strip()
