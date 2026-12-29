# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.289 (job W1-12): the two settings
# the driver app reads are read by the server too when it picks drivers (contract.json#bookLater.driver.towardPickup).
_TP = S["DriverReservations"]["properties"]
_TP["towardPickup"]["description"] = (_TP["towardPickup"].get("description", "") + " " + C["bookLater"]["driver"]["towardPickup"]).strip()
_TP["towardPickupBeforeMin"]["description"] = (_TP["towardPickupBeforeMin"].get("description", "") + " v0.18.289: see towardPickup; read by the server too.").strip()
