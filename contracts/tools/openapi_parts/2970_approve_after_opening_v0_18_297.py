# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.297 (A 2): an admin approves a paper
# only after opening its file (contract.json#driverOnboarding.documents.approveAfterOpening). Words and one reason value.
for _p in ("/admin/documents/{documentId}/review", "/admin/drivers/{driverId}/bank/review"):
    _o = PATHS[_p]["post"]
    _o["description"] = (_o.get("description", "") + " " + C["driverOnboarding"]["documents"]["approveAfterOpening"]).strip()
