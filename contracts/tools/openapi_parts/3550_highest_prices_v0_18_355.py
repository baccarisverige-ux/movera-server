# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.355 (job TEN OF TEN,
# contract.json#pricing.priceMax): the highest prices, said where the admin's prices are described. Words only.
S["CategoryPricing"]["description"] += " " + C["pricing"]["priceMax"]["note"] + " The numbers: contract.json#pricing.priceMax."
for _n in ("PricingFees", "FixedRoute"):
    S[_n]["description"] = (S[_n].get("description", "") + " v0.18.355: the highest prices, and when a higher one is refused: contract.json#pricing.priceMax.").strip()
