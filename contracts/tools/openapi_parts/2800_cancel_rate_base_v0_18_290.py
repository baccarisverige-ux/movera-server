# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.290 (W1-15): the base of the
# cancellation rate (contract.json#driverHome.performance). Additive, optional.
S["DriverPerformance"]["properties"]["ridesConfirmed"] = i(minimum=0, description="v0.18.290 (W1-15): every ride the driver confirmed in the window, however he got it: the base of cancellationPct.")
S["DriverPerformance"]["properties"]["cancellationPct"]["description"] += " v0.18.290: null while ridesConfirmed < 10 (the base is ridesConfirmed)."
