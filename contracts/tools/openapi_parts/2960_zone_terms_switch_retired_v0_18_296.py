# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.296 (W1-20): reaccept on the zone
# content item legal is retired (contract.json#content.reacceptRetired). The field stays in the body and in the answer.
_RR = C["content"]["reacceptRetired"]
S["ContentPublishCommand"]["properties"]["reaccept"]["description"] = _RR
for _p in ("publish", "rollback"):
    _o = PATHS["/admin/content/{slot}/" + _p]["post"]
    _o["description"] = (_o.get("description", "") + " " + _RR).strip()
