# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.357 (job TEN OF TEN,
# contract.json#configDocs.oneCurrency): one document, one currency, said where the three documents are described. Words only.
for _n in ("CountryRules", "RiderAppConfig", "DriverAppConfig"):
    S[_n]["description"] = (S[_n].get("description", "") + " v0.18.357: every amount is in the document's own currency, and when an admin's save is refused: contract.json#configDocs.oneCurrency.").strip()
