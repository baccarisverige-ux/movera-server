# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.265 (Q108, technical): on a
# ?samePerson=true row (v0.18.261) the pair may never have reached the threshold in one payout week, so weeksOver is 0.
_wo = S["CreditPairRow"]["properties"]["weeksOver"]
_wo["minimum"] = 0
_wo["description"] = _wo["description"] + " v0.18.265 (Q108): may be 0 on a ?samePerson=true row (a pair that never reached the threshold in one payout week); never assume 1 or more."
