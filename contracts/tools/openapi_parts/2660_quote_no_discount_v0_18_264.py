# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.264: a quote says when its payment
# method takes no discount (contract.json#promotions.everyMethod.quoteNoDiscount). Only added.
assert "noDiscountReason" not in S["Quote"]["properties"]
S["Quote"]["properties"]["noDiscountReason"] = s("v0.18.264: " + C["promotions"]["everyMethod"]["quoteNoDiscount"], enum=["discount_not_with_method"])
