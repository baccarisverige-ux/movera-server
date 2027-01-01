# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.348 (job TEN OF TEN,
# contract.json#configDocs.liveDocument): what is published, beside the draft, on GET /admin/config/{doc}. Read only,
# additive; X-Api-Version 0.5.
S["ConfigDraft"]["properties"]["liveDocument"] = {
    "oneOf": [dict(d) for d in S["ConfigDraft"]["properties"]["document"]["oneOf"]],
    "description": "v0.18.348 GET answer only, read only (configDocs.liveDocument): the published document behind liveVersion, next to the draft in document. Absent when nothing of its own is published for the scope: a zone that uses its country's Standard, or liveVersion 0.",
}
PATHS["/admin/config/{doc}"]["get"]["description"] += " v0.18.348 (configDocs.liveDocument): the answer also carries liveDocument, the published document itself, so the admin can show and compare what is live and not only the last draft."
