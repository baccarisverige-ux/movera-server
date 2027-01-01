# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.358 (job TEN OF TEN,
# contract.json#legal.publishExpected): the terms publish may say which version it was made from. Optional, additive;
# X-Api-Version 0.5.
S["LegalPublishCommand"]["properties"]["expectedVersion"] = {
    "type": "integer",
    "minimum": 0,
    "description": LG["publishExpected"],
}
PATHS["/admin/legal/{country}/publish"]["post"]["description"] += " v0.18.358 (legal.publishExpected): with expectedVersion the publish is refused with 409 version_mismatch when that version is no longer the newest."
