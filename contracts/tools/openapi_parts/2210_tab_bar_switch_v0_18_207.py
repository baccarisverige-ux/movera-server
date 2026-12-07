# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.207 (owner 2026-12-07 "Add switch",
# APPLEBAR off-switch): RiderAppConfig.tabBar { nativeIos } (contract.json#tabBarSwitch). Additive; 2200 is reserved for
# v0.18.206 (CATEGORY-RULES-ANY, contracts PR #241, unmerged).
_TB = C["tabBarSwitch"]
_V207 = "v0.18.207 (contract.json#tabBarSwitch): "
assert "tabBar" not in S["RiderAppConfig"]["properties"], "RiderAppConfig.tabBar exists before v0.18.207"
S["RiderAppConfig"]["properties"]["tabBar"] = obj(
    {"nativeIos": {**b("Native iOS tab bar (iOS 26 and later). Off = the app's own bar at the next cold start."),
                   "default": C["configDefaults"]["tabBarNativeIosOn"]}},
    desc=_V207 + _TB["setting"] + " " + _TB["server"] + " " + _TB["rider"], addl=False)
