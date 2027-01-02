# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.359 (job TEN OF TEN,
# contract.json#priceDisplay.cancelPreview.shownFee): the rider's cancel may say which fee he was shown. Optional,
# additive; X-Api-Version 0.5.
_SF359 = C["priceDisplay"]["cancelPreview"]["shownFee"]
assert "shownFee" not in S["CancelCommand"]["properties"], "CancelCommand has shownFee already"
S["CancelCommand"]["properties"]["shownFee"] = {"allOf": [ref("Money"), {"type": "object", "properties": {"amountMinor": {"type": "integer", "minimum": 0}}}], "description": "Rider only. " + _SF359}
for _path in ("/trips/{tripId}/cancel", "/rides/{rideId}/cancel"):
    _post = PATHS[_path]["post"]
    _post["description"] = (_post.get("description", "") + " v0.18.359 (priceDisplay.cancelPreview.shownFee): with shownFee a rider's cancel whose fee of now is higher is refused with 409 conflict, reason cancel_fee_changed; nothing is cancelled or charged.").strip()
