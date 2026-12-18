# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.228 (DEBT-NEGATIVE-WALLET +
# DEBT-RETRY-DAILY, owner 2026-12-15 / 2026-12-16 Q14, Q15, W1-W3): a card debt is shown as a negative Movera wallet
# balance with its ride, paid down by Movera credit, retried once a day (max 8 tries, hard stop), taken by the next ride
# paid in the app, paid with Pay now; admin tries, disputes, negative balances and settings (contract.json#debtWallet).
# Additive; 2330 is v0.18.225.
_DW = C["debtWallet"]
_V228 = "v0.18.228 (contract.json#debtWallet): "
_ST228 = list(_DW["statuses"])
def _ts228(): return ref("Timestamp")
def _tsn228(): return {"oneOf": [ref("Timestamp"), {"type": "null"}]}
def _sn228(): return {"type": ["string", "null"]}
for _n, _f in (("Wallet", "cardDebt"), ("Quote", "cardDebt"), ("RiderAppConfig", "cardDebtRetry"), ("CardDebt", "tries")):
    assert _f not in S[_n]["properties"], _n + "." + _f + " exists before v0.18.228"
assert "/rider/card-debts/{tripId}/pay" not in PATHS and "CardDebtTry" not in S

# The card debt itself: more statuses and the tries (additive; required list unchanged for older apps).
S["CardDebtTry"] = obj(OrderedDict([
    ("n", i("The try number (1 = first counted try).", minimum=1)),
    ("kind", s("daily = the server's daily try; next_ride = taken with the next ride paid in the app; pay_now = the rider's Pay now.", enum=["daily", "next_ride", "pay_now"])),
    ("result", s(enum=["paid", "declined", "action_required"])),
    ("declineCode", {**_sn228(), "description": "Stripe decline_code of a declined try; null otherwise."}),
    ("adviceCode", {**_sn228(), "description": "Stripe advice_code of a declined try; null otherwise."}),
    ("paymentMethodLast4", {"type": ["string", "null"], "pattern": "^[0-9]{4}$"}),
    ("at", _ts228()),
]), ["n", "kind", "result", "declineCode", "adviceCode", "paymentMethodLast4", "at"], _V228 + _DW["tries"] + " " + _DW["hardStop"] + " " + _DW["networkGuard"], addl=False)
_CD = S["CardDebt"]
_CD["properties"]["status"] = s("open = daily tries running; next_payment = daily tries ended (taken by the next ride paid in the app or Pay now); disputed = paused by support (no try of any kind); paid; waived (paid and waived are not listed to the rider). " + _V228 + _DW["disputed"], enum=_ST228)
_CD["properties"]["nextRetryAt"]["description"] = _V228 + "the next daily try; null when none is planned (next_payment, disputed, switch off)."
_CD["properties"]["tries"] = i(_V228 + "counted tries so far (daily + next ride + Pay now). " + _DW["tries"], minimum=0)
_CD["properties"]["maxTries"] = i(_V228 + "cardDebtRetry.maxTries of the zone of the ride.", minimum=1, maximum=8)
_CD["properties"]["lastTryAt"] = _tsn228()
_CD["properties"]["lastResult"] = {"type": ["string", "null"], "enum": ["paid", "declined", "action_required", None]}
_CD["properties"]["stopReason"] = {"type": ["string", "null"], "description": _V228 + "max_tries, authentication_required / authentication_not_handled (off-session tries stopped; Pay now with the same card allowed), or the Stripe decline / advice code of a hard stop (debtWallet.hardStop); null while daily tries run."}
_CD["properties"]["paymentMethodLast4"] = {"type": ["string", "null"], "pattern": "^[0-9]{4}$", "description": "The card the server tries (last 4)."}
_CD["description"] = _CD.get("description", "") + " " + _V228 + _DW["nextRide"] + " " + _DW["dailyRetry"]
PATHS["/rider/card-debts"]["get"]["description"] += " " + _V228 + _CP["cardDebts"]

# Wallet: the shown balance with the card debt (apps whose X-Contract-Version is 0.18.228 or later).
S["WalletCardDebt"] = obj(OrderedDict([
    ("total", money("The card debts of this currency counted in Wallet.balance (open + next_payment; a disputed debt is listed in debts but not counted).")),
    ("debts", arr(ref("CardDebt"), description="Oldest first; one per ride.")),
]), ["total", "debts"], _V228 + _DW["shownBalance"], addl=False)
_WP = S["Wallet"]["properties"]
_WP["cardDebt"] = {"allOf": [ref("WalletCardDebt")], "description": _V228 + "absent when there is no card debt in the asked currency, and always for apps whose X-Contract-Version is below 0.18.228 or missing. " + _DW["olderApps"]}
_WP["balance"]["description"] += " " + _V228 + _DW["shownBalance"] + " " + _DW["olderApps"]
_WP["balances"]["description"] += " " + _V228 + "the same rule per currency (shown balance = real − card debts)."
_WK = S["WalletEntry"]["properties"]["kind"]
_WK["enum"].append("card_debt_paid")
_WK["description"] += " " + _V228 + "card_debt_paid = Movera credit paid a card debt (negative, tripId = the debt's ride). " + _DW["creditPaysDebt"] + " " + _DW["olderApps"]
PATHS["/wallet"]["get"]["description"] = (PATHS["/wallet"]["get"].get("description", "") + " " + _V228 + _DW["shownBalance"] + " " + _DW["olderApps"]).strip()

# Quote: the card debt the next in-app ride takes, shown before confirm.
S["Quote"]["properties"]["cardDebt"] = {"allOf": [ref("Money")], "description": _V228 + "the open and next_payment card debts of the quote's currency (absent when none; apps whose X-Contract-Version is 0.18.228 or later). Shown only when the chosen method is card, apple_pay or google_pay (texts.quoteLine), never for pay in car. Not in Quote.total and not a fare line: charged as its own charge after the ride's capture. " + _DW["nextRide"] + " " + _DW["noCash"]}

# Settings (per zone, rider_app_config, Dispatch publish).
_DF = _DW["settingsDefaults"]
S["CardDebtRetrySettings"] = obj(OrderedDict([
    ("enabled", {**b("Daily card debt tries on in this zone (the next in-app ride and Pay now work either way)."), "default": _DF["enabled"]}),
    ("triesPerDay", i("Tries per day (24 h / triesPerDay between two daily tries).", minimum=1, maximum=_DF["triesPerDayMax"], default=_DF["triesPerDay"])),
    ("maxTries", i("Counted tries in all before the daily tries stop.", minimum=1, maximum=_DF["maxTriesMax"], default=_DF["maxTries"])),
]), (), _V228 + _DW["settings"] + " " + _DW["dailyRetry"], addl=False)
S["RiderAppConfig"]["properties"]["cardDebtRetry"] = {"allOf": [ref("CardDebtRetrySettings")], "description": _V228 + _DW["settings"]}

# Pay now.
S["PayCardDebtRequest"] = obj(OrderedDict([
    ("paymentMethodId", s("A saved card or Apple Pay / Google Pay payment method of the rider (pm_...).", minLength=1, maxLength=255)),
    ("paymentIntentId", s("After 402 payment_action_required: the PaymentIntent whose bank check the app finished.", pattern=r"^pi_[A-Za-z0-9_]{1,250}$")),
]), ["paymentMethodId"], _V228 + _DW["payNow"], addl=False)
_pn = op("post", "/rider/card-debts/{tripId}/pay", "payRiderCardDebt", "Pay a card debt now (full amount)", ["rider"], "Rider · Payments",
         params=[pref("TripId")], body="PayCardDebtRequest", ok=(200, "CardDebt"), mutation=True,
         desc=_V228 + _DW["payNow"] + " " + _DW["hardStop"] + " " + _DW["networkGuard"] + " " + _DW["disputed"])
_pn["responses"]["402"] = {"description": _V228 + "payment_declined | payment_action_required (code conflict; decide by reason; details paymentIntentId). Nothing is paid.",
                           "headers": HDR_REQ, "content": {"application/json": {"schema": ref("Error")}}}

# Admin: tries, dispute, negative balances.
_OV = S["CardMoneyOverview"]["properties"]
_DI = _OV["debts"]["items"]["properties"]
_DI["status"] = s(enum=_ST228)
_DI["tries"] = arr(ref("CardDebtTry"), description=_V228 + "every counted try, oldest first.")
_DI["maxTries"] = i(minimum=1, maximum=8)
_DI["stopReason"] = _sn228()
_DI["disputedReason"] = {"type": ["string", "null"], "description": "The admin's reason while disputed; null otherwise."}
_DI["shownBalance"] = money("The rider's shown wallet balance in this currency (real − card debts).")
_OV["negativeBalances"] = arr(obj(OrderedDict([
    ("riderId", ref("Id")),
    ("currency", s(enum=["SEK", "EUR", "TND"])),
    ("realBalance", money("rider_wallets balance (unpaid pay-in-car fees below 0).")),
    ("cardDebt", money("Open + next_payment card debts.")),
    ("disputed", money("Disputed card debts (listed, not counted in shownBalance).")),
    ("shownBalance", money("realBalance − cardDebt (below 0).")),
    ("oldestAt", _ts228()),
]), ["riderId", "currency", "realBalance", "cardDebt", "disputed", "shownBalance", "oldestAt"], addl=False), description=_V228 + "riders whose shown balance is below 0, within the admin's zones, lowest first, newest 200. " + _DW["admin"])
S["CardMoneyOverview"]["description"] += " " + _V228 + _DW["admin"]
PATHS["/admin/payments/card"]["get"]["description"] += " " + _V228 + _CP["adminViews"]
S["CardDebtDisputeCommand"] = obj(OrderedDict([
    ("disputed", b("true = pause every try (disputed); false = resume.")),
    ("reason", s("Why (audited).", minLength=3, maxLength=500)),
]), ["disputed", "reason"], _V228 + _DW["disputed"], addl=False)
op("post", "/admin/payments/card-debts/{tripId}/dispute", "adminCardDebtDispute", "Pause or resume a card debt (disputed)", ["admin"], "Admin · Money",
   params=[pref("TripId")], body="CardDebtDisputeCommand", ok=(200, "CardDebt"), mutation=True, permission="finance.edit",
   desc=_V228 + _DW["disputed"] + " 404 card_debt_not_found; 409 card_debt_not_open.")

# Fable step-8 G1: the 3-D Secure intent answer carries the PUBLIC Stripe key (optional, additive; older apps ignore it).
assert "publishableKey" not in S["CardPaymentIntentSecret"]["properties"]
S["CardPaymentIntentSecret"]["properties"]["publishableKey"] = s(_V228 + "The PUBLIC Stripe key of the server's mode (pk_test_ / pk_live_), the same value as the setup intent's; never a secret key. Absent on an older server.", pattern="^pk_(test|live)_")
