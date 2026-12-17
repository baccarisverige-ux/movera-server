# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.226 (payment builder P1, Fable
# fix plan 2026-12-15 + owner answers Q1-Q8 of 2026-12-16): one part for every P1 step; each step adds its own block.
# Additive only; 2310 is v0.18.223, 2330 is v0.18.225.
_CP226 = C["cardPayments"]
_V226 = "v0.18.226 (contract.json#cardPayments): "

# Step 1 (fix plan 4, Fable security H2, owner Q1): card-testing limits per rider + the wallet binding.
_CTL = _CP226["cardTestingLimits"]
_WB = _CP226["walletBinding"]
for _p in ("/admin/payments/card-limits", "/admin/riders/{riderId}/card-block", "/admin/riders/{riderId}/card-block/clear"):
    assert _p not in PATHS, _p + " exists before v0.18.226"
_B = _CTL["bounds"]
S["AdminCardTestingLimits"] = obj(OrderedDict([
    ("perHour", i("Refused card attempts inside the last hour that block the rider.", minimum=_B["perHour"][0], maximum=_B["perHour"][1])),
    ("perDay", i("Refused card attempts inside the last 24 hours that block the rider.", minimum=_B["perDay"][0], maximum=_B["perDay"][1])),
    ("blockHours", i("How long card methods stay blocked.", minimum=_B["blockHours"][0], maximum=_B["blockHours"][1])),
    ("updatedAt", ref("Timestamp")),
    ("updatedBy", s("Admin id of the last change; absent while the defaults stand.", maxLength=128)),
]), ["perHour", "perDay", "blockHours", "updatedAt"], _V226 + _CTL["note"] + " " + _CTL["adminSetting"], addl=False)
S["AdminCardTestingLimitsCommand"] = obj(OrderedDict([
    ("perHour", i(minimum=_B["perHour"][0], maximum=_B["perHour"][1])),
    ("perDay", i(minimum=_B["perDay"][0], maximum=_B["perDay"][1])),
    ("blockHours", i(minimum=_B["blockHours"][0], maximum=_B["blockHours"][1])),
    ("reason", s("3..300 characters (trimmed).", minLength=3, maxLength=300)),
]), ["perHour", "perDay", "blockHours", "reason"], _V226 + _CTL["adminSetting"], addl=False)
S["AdminRiderCardBlock"] = obj(OrderedDict([
    ("blocked", b("true while card methods are blocked for this rider.")),
    ("until", {"allOf": [ref("Timestamp")], "description": "End of the running block; only while blocked."}),
    ("blockedAt", {"allOf": [ref("Timestamp")], "description": "Start of the running block; only while blocked."}),
    ("failuresLastHour", i("Refused attempts counted inside the last hour (after the last unblock).", minimum=0)),
    ("failuresLastDay", i("Refused attempts counted inside the last 24 hours (after the last unblock).", minimum=0)),
    ("lastSources", arr(s(enum=["setup_failed", "card_save", "hold", "switch", "route_change", "reconfirm", "adopt", "wallet_check"]),
                        description="Sources of the newest refused attempts (at most 10, newest first); never a card number or a Stripe message.")),
]), ["blocked", "failuresLastHour", "failuresLastDay", "lastSources"], _V226 + _CTL["adminRider"] + " " + _CTL["storage"], addl=False)
S["AdminRiderCardBlockClear"] = obj(OrderedDict([("reason", s("3..300 characters (trimmed).", minLength=3, maxLength=300))]), ["reason"],
                                    _V226 + _CTL["adminRider"], addl=False)
op("get", "/admin/payments/card-limits", "adminGetCardTestingLimits", "Card attempt limits (card testing)", ["admin"], "Admin · Money",
   ok=(200, "AdminCardTestingLimits"), read_only=True, permission="finance.read", desc=_V226 + _CTL["adminSetting"])
op("put", "/admin/payments/card-limits", "adminPutCardTestingLimits", "Change the card attempt limits", ["admin"], "Admin · Money",
   body="AdminCardTestingLimitsCommand", ok=(200, "AdminCardTestingLimits"), mutation=True, permission="settings.publish", desc=_V226 + _CTL["adminSetting"])
op("get", "/admin/riders/{riderId}/card-block", "adminGetRiderCardBlock", "Is this rider blocked from card methods", ["admin"], "Admin · People",
   params=[pref("RiderId")], ok=(200, "AdminRiderCardBlock"), read_only=True, permission="finance.read", desc=_V226 + _CTL["adminRider"])
op("post", "/admin/riders/{riderId}/card-block/clear", "adminClearRiderCardBlock", "Unblock card methods for this rider", ["admin"], "Admin · People",
   params=[pref("RiderId")], body="AdminRiderCardBlockClear", ok=(200, "AdminRiderCardBlock"), mutation=True, permission="finance.edit", desc=_V226 + _CTL["adminRider"])
_BLK = " " + _V226 + _CTL["blocked"] + " " + _CTL["counts"] + " " + _CTL["cashStillWorks"]
for _path, _m in (("/rider/cards/setup-intent", "post"), ("/rider/cards", "post"), ("/trips", "post"), ("/trips/{tripId}", "patch")):
    PATHS[_path][_m]["description"] = (PATHS[_path][_m].get("description", "") + _BLK).strip()
for _path, _m in (("/trips", "post"), ("/trips/{tripId}", "patch")):
    PATHS[_path][_m]["description"] += " " + _V226 + _WB["rule"]
# Step 1 add (asked for P2): SavedCard.brand may be "link" (Stripe Link has no card object).
S["SavedCard"]["properties"]["brand"] = dict(S["SavedCard"]["properties"]["brand"])
S["SavedCard"]["properties"]["brand"]["description"] = (S["SavedCard"]["properties"]["brand"].get("description", "") + " " + _V226 + _CP226["savedCardBrandLink"]["rule"]).strip()
# Fable step 1 fix round: attempts in flight count (reservation before Stripe); perDay >= perHour.
for _path, _m in (("/rider/cards/setup-intent", "post"), ("/rider/cards", "post"), ("/trips", "post"), ("/trips/{tripId}", "patch")):
    PATHS[_path][_m]["description"] += " " + _V226 + _CTL["inFlight"]
PATHS["/admin/payments/card-limits"]["put"]["description"] += " " + _V226 + "perDay below perHour = 400 card_limits_invalid."

# Step 2 (fix plan 12, owner Q4): a driver's bank change pauses his payouts (payoutHold.bankChange).
_BC = C["payoutHold"]["bankChange"]
_VBC = "v0.18.226 (contract.json#payoutHold.bankChange): "
for _p in ("/admin/drivers/{driverId}/bank-hold/release", "/admin/payments/bank-change-hold"):
    assert _p not in PATHS, _p + " exists before v0.18.226"
S["DriverBankHold"] = obj(OrderedDict([
    ("until", ref("Timestamp")),
    ("newLast4", s("Last 4 of the new bank account (or card).", pattern="^[0-9]{4}$")),
]), ["until", "newLast4"], _VBC + _BC["driverApp"], addl=False)
S["DriverPayoutAccount"]["properties"]["bankHold"] = {"allOf": [ref("DriverBankHold")], "description": _VBC + "only while a bank hold runs; an older app ignores it."}
S["AdminBankHoldNotice"] = obj(OrderedDict([
    ("channel", s(enum=["sms", "email", "app"])),
    ("status", s("none = no verified e-mail on file (e-mail only).", enum=["sent", "failed", "pending", "none"])),
]), ["channel", "status"], _VBC + _BC["notices"], addl=False)
S["AdminBankHold"] = obj(OrderedDict([
    ("since", ref("Timestamp")),
    ("until", ref("Timestamp")),
    ("newLast4", s(pattern="^[0-9]{4}$")),
    ("oldLast4", s("Absent when there was no stored bank (first bank on an active account).", pattern="^[0-9]{4}$")),
    ("bankName", s(maxLength=120)),
    ("notices", arr(ref("AdminBankHoldNotice"))),
]), ["since", "until", "newLast4", "notices"], _VBC + _BC["admin"], addl=False)
S["Driver"]["properties"]["bankHold"] = {"allOf": [ref("AdminBankHold")], "description": _VBC + "admin view only; absent = no bank hold runs. Separate from payoutHold."}
S["AdminStripePayouts"] = obj(OrderedDict([("state", s(enum=["pausing", "manual", "restoring"]))]), ["state"], _VBC + _BC["stripePayouts"], addl=False)
S["Driver"]["properties"]["stripePayouts"] = {"allOf": [ref("AdminStripePayouts")], "description": _VBC + "admin view only; absent = Stripe pays out on the account's usual schedule."}
S["PayoutPaidCommand"]["properties"]["confirmBankHold"] = b(_VBC + _BC["markPaidByHand"])
S["AdminBankHoldRelease"] = obj(OrderedDict([("reason", s("3..300 characters (trimmed).", minLength=3, maxLength=300))]), ["reason"], _VBC + _BC["admin"], addl=False)
op("post", "/admin/drivers/{driverId}/bank-hold/release", "adminReleaseDriverBankHold", "Release a bank change pause early", ["admin"], "Admin · Money",
   params=[pref("DriverId")], body="AdminBankHoldRelease", ok=(204, None), mutation=True, permission="finance.edit", desc=_VBC + _BC["admin"])
S["AdminBankChangeHoldSetting"] = obj(OrderedDict([
    ("hours", i("0 = off.", minimum=_BC["defaults"]["hoursMin"], maximum=_BC["defaults"]["hoursMax"])),
    ("updatedAt", ref("Timestamp")),
    ("updatedBy", s(maxLength=128)),
]), ["hours", "updatedAt"], _VBC + _BC["setting"], addl=False)
S["AdminBankChangeHoldSettingCommand"] = obj(OrderedDict([
    ("hours", i(minimum=_BC["defaults"]["hoursMin"], maximum=_BC["defaults"]["hoursMax"])),
    ("reason", s(minLength=3, maxLength=300)),
]), ["hours", "reason"], _VBC + _BC["setting"], addl=False)
op("get", "/admin/payments/bank-change-hold", "adminGetBankChangeHoldSetting", "Payout pause after a bank change (hours)", ["admin"], "Admin · Money",
   ok=(200, "AdminBankChangeHoldSetting"), read_only=True, permission="finance.read", desc=_VBC + _BC["setting"])
op("put", "/admin/payments/bank-change-hold", "adminPutBankChangeHoldSetting", "Change the payout pause after a bank change", ["admin"], "Admin · Money",
   body="AdminBankChangeHoldSettingCommand", ok=(200, "AdminBankChangeHoldSetting"), mutation=True, permission="settings.publish", desc=_VBC + _BC["setting"])
PATHS["/admin/payouts/{payoutId}/paid"]["post"]["description"] = (PATHS["/admin/payouts/{payoutId}/paid"]["post"].get("description", "") + " " + _VBC + _BC["markPaidByHand"]).strip()
PATHS["/admin/drivers/{driverId}/payout-hold"]["post"]["description"] = (PATHS["/admin/drivers/{driverId}/payout-hold"]["post"].get("description", "") + " " + _VBC + _BC["payable"]).strip()
PATHS["/driver/payout-account"]["get"]["description"] = (PATHS["/driver/payout-account"]["get"].get("description", "") + " " + _VBC + _BC["driverApp"]).strip()

# v0.18.226 part (payment builder P1, step 3: fix plan 13a, owner Q6): admin two-step sign-in (contract.json#adminTwoFactor).
_TF = C["adminTwoFactor"]
_VTF = "v0.18.226 (contract.json#adminTwoFactor): "
for _p in ("/admin/auth/totp", "/admin/auth/totp/enrol", "/admin/auth/totp/enrol/confirm", "/admin/security/two-factor", "/admin/agents/{adminId}/totp/reset"):
    assert _p not in PATHS, _p + " exists before v0.18.226"
_TOTP = s("The 6-digit code of the authenticator app.", pattern="^[0-9]{6}$", writeOnly=True)
S["AdminSignInRequest"]["properties"]["totpCode"] = dict(_TOTP, description=_VTF + _TF["signIn"])
S["AdminSignInRequest"]["properties"]["recoveryCode"] = s(_VTF + _TF["recovery"], minLength=10, maxLength=20, writeOnly=True)
PATHS["/admin/auth/sign-in"]["post"]["description"] = (PATHS["/admin/auth/sign-in"]["post"].get("description", "") + " " + _VTF + _TF["signIn"] + " " + _TF["lockout"] + " The answer has recoveryCodesLeft (integer) after a sign-in with a recovery code.").strip()
PATHS["/admin/auth/setup-password"]["post"]["description"] = (PATHS["/admin/auth/setup-password"]["post"].get("description", "") + " " + _VTF + _TF["newAdmin"]).strip()
S["AdminTotpEnrolStart"] = obj(OrderedDict([
    ("secret", s("Base32, shown once (to type into the app when the QR code cannot be scanned).", pattern="^[A-Z2-7]+$")),
    ("otpauthUrl", s("For the QR code.", pattern="^otpauth://totp/")),
    ("expiresAt", ref("Timestamp")),
]), ["secret", "otpauthUrl", "expiresAt"], _VTF + _TF["enrol"], addl=False)
S["AdminTotpEnrolConfirm"] = obj(OrderedDict([("code", _TOTP)]), ["code"], _VTF + _TF["enrol"], addl=False)
S["AdminTotpEnrolConfirmed"] = obj(OrderedDict([
    ("recoveryCodes", arr(s(pattern="^[a-z0-9]{5}-[a-z0-9]{5}$"), minItems=10, maxItems=10)),
    ("enrolledAt", ref("Timestamp")),
    ("accessToken", s()), ("refreshToken", s()), ("expiresIn", i(minimum=1)), ("actor", s(enum=["admin"])), ("admin", {"type": "object"}),
]), ["recoveryCodes"], _VTF + _TF["enrol"] + " " + _TF["recovery"] + " With the enrol token the answer is the admin session (accessToken, refreshToken, expiresIn, actor, admin) plus recoveryCodes; with a session it is { enrolledAt, recoveryCodes }.")
S["AdminTotpState"] = obj(OrderedDict([
    ("enrolled", b()), ("enrolledAt", ref("Timestamp")), ("recoveryCodesLeft", i(minimum=0, maximum=10)), ("required", b()),
]), ["enrolled", "recoveryCodesLeft", "required"], _VTF + _TF["enrol"], addl=False)
S["AdminTwoFactorSetting"] = obj(OrderedDict([("required", b()), ("updatedAt", ref("Timestamp")), ("updatedBy", s(maxLength=128))]), ["required"], _VTF + _TF["switch"], addl=False)
S["AdminTwoFactorSettingCommand"] = obj(OrderedDict([("required", b()), ("totpCode", dict(_TOTP, description="The caller's fresh code (required to turn it ON).")), ("recoveryCode", s("Instead of totpCode, only to turn it OFF.", minLength=10, maxLength=20, writeOnly=True)), ("reason", s("Required when turning it off.", minLength=3, maxLength=300))]), ["required"], _VTF + _TF["switch"] + " Exactly one of totpCode / recoveryCode.", addl=False)
S["AdminTotpEnrolStartCommand"] = obj(OrderedDict([("password", s("Required with a session (not with the enrol token).", minLength=1, maxLength=256, writeOnly=True))]), [], _VTF + _TF["enrol"], addl=False)
S["AdminTotpResetCommand"] = obj(OrderedDict([("totpCode", dict(_TOTP, description="The super admin's OWN fresh code.")), ("reason", s(minLength=3, maxLength=300))]), ["totpCode", "reason"], _VTF + _TF["reset"], addl=False)
op("post", "/admin/auth/totp/enrol", "adminTotpEnrolStart", "Start setting up two-step sign-in", ["admin"], "Admin · Auth",
   body="AdminTotpEnrolStartCommand", ok=(200, "AdminTotpEnrolStart"), desc=_VTF + _TF["enrol"] + " " + _TF["enrolToken"] + " " + _TF["sessions"])
op("post", "/admin/auth/totp/enrol/confirm", "adminTotpEnrolConfirm", "Confirm two-step sign-in with a first code", ["admin"], "Admin · Auth",
   body="AdminTotpEnrolConfirm", ok=(200, "AdminTotpEnrolConfirmed"), desc=_VTF + _TF["enrol"] + " " + _TF["enrolToken"] + " " + _TF["lockout"])
op("get", "/admin/auth/totp", "adminTotpState", "My two-step sign-in", ["admin"], "Admin · Auth",
   ok=(200, "AdminTotpState"), read_only=True, desc=_VTF + _TF["enrol"])
op("get", "/admin/security/two-factor", "adminGetTwoFactorSetting", "Is two-step sign-in required for every admin", ["admin"], "Admin · Auth",
   ok=(200, "AdminTwoFactorSetting"), read_only=True, desc=_VTF + _TF["switch"])
op("put", "/admin/security/two-factor", "adminPutTwoFactorSetting", "Require two-step sign-in for every admin (super admin)", ["admin"], "Admin · Auth",
   body="AdminTwoFactorSettingCommand", ok=(200, "AdminTwoFactorSetting"), mutation=True, desc=_VTF + _TF["switch"] + " " + _TF["replay"])
op("post", "/admin/agents/{adminId}/totp/reset", "adminTotpReset", "Reset another admin's two-step sign-in (super admin)", ["admin"], "Admin · Auth",
   params=[pref("AdminId")], body="AdminTotpResetCommand", ok=(204, None), mutation=True, desc=_VTF + _TF["reset"])

# v0.18.226 part (payment builder P1, step 4 part A: fix plan 13b, owner Q5 + P1 4a): second approver for admin refunds (contract.json#adminApproval).
_AP = C["adminApproval"]
_VAP = "v0.18.226 (contract.json#adminApproval): "
assert "/admin/payments/second-approval" not in PATHS
S["AdminSecondFactor"] = obj(OrderedDict([("totpCode", _TOTP), ("recoveryCode", s(minLength=10, maxLength=20, writeOnly=True))]), [], _VAP + _AP["selfApproval"], addl=False)
for _schema in ("AdminRefundCommand", "RefundPaidCommand", "StripeRefundBody"):
    if _schema in S:
        S[_schema].setdefault("properties", {})["secondFactor"] = {"allOf": [ref("AdminSecondFactor")], "description": _VAP + "only for a single admin's own approval of an amount over the maximum."}
S["Approval"].setdefault("properties", {})["amount"] = {"allOf": [ref("Money")], "description": _VAP + "the money asked for (absent on approvals that are not money)."}
_PENDING = {"description": _VAP + _AP["held"], "content": {"application/json": {"schema": {"type": "object", "properties": {"status": s(enum=["pending_approval"]), "approvalId": ref("Id"), "action": s(), "targetId": ref("Id"), "requestedAt": ref("Timestamp")}, "required": ["status", "approvalId"]}}}}
for _p in ("/admin/trips/{tripId}/refund", "/admin/refunds/{refundId}/paid", "/admin/riders/{riderId}/fees/{tripId}/stripe-refund"):
    _o = PATHS[_p]["post"]
    _o["responses"]["202"] = _PENDING
    _o["description"] = (_o.get("description", "") + " " + _VAP + _AP["scope"] + " " + _AP["compare"] + " " + _AP["selfApproval"]).strip()
S["AdminApprovalSetting"] = obj(OrderedDict([
    ("on", b()), ("maxMinor", {"type": "object", "additionalProperties": i(minimum=1), "description": "Per currency (ISO 4217), minor units."}),
    ("defaults", {"type": "object"}), ("updatedAt", ref("Timestamp")), ("updatedBy", s(maxLength=128)),
]), ["on", "maxMinor", "defaults"], _VAP + _AP["setting"] + " " + _AP["failClosed"], addl=False)
S["AdminApprovalSettingCommand"] = obj(OrderedDict([
    ("on", b()), ("maxMinor", {"type": "object", "additionalProperties": i(minimum=1)}), ("reason", s(minLength=3, maxLength=300)),
    ("totpCode", _TOTP), ("recoveryCode", s(minLength=10, maxLength=20, writeOnly=True)),
]), ["on", "maxMinor", "reason"], _VAP + _AP["setting"], addl=False)
op("get", "/admin/payments/second-approval", "adminGetSecondApproval", "Second approver for refunds (setting)", ["admin"], "Admin · Money",
   ok=(200, "AdminApprovalSetting"), read_only=True, permission="finance.read", desc=_VAP + _AP["setting"])
op("put", "/admin/payments/second-approval", "adminPutSecondApproval", "Change the second approver for refunds (super admin)", ["admin"], "Admin · Money",
   body="AdminApprovalSettingCommand", ok=(200, "AdminApprovalSetting"), mutation=True, desc=_VAP + _AP["setting"] + " " + _AP["failClosed"])

# v0.18.226 part (payment builder P1, step 5: owner Q8): refund by reason (contract.json#finish.refund.reasons).
_RR = C["finish"]["refund"]["reasons"]
_VRR = "v0.18.226 (contract.json#finish.refund.reasons): "
S["RefundReasonCode"] = s(_VRR + _RR["rule"], enum=list(_RR["codes"]))
S["AdminRefundCommand"].setdefault("properties", {})["reasonCode"] = {"allOf": [ref("RefundReasonCode")], "description": _VRR + "who carries the money; the new admin panel always sends it. " + _RR["oldPanel"]}
S["AdminRefundCommand"]["properties"].setdefault("fromDriver", b(_VRR + "older panels; derived from reasonCode when both are sent (not matching = 400 reason_conflict)."))
S["Refund"].setdefault("properties", {})["reasonCode"] = {"allOf": [ref("RefundReasonCode")], "description": _VRR + "absent on older refunds."}
S["Refund"]["properties"]["driverShare"] = {"allOf": [ref("Money")], "description": _VRR + "the share taken from the driver (0 when none). " + _RR["noShareLeft"]}
_o = PATHS["/admin/trips/{tripId}/refund"]["post"]
_o["description"] = (_o.get("description", "") + " " + _VRR + _RR["rule"] + " " + _RR["late"] + " " + _RR["disputes"] + " " + _RR["approval"]).strip()
S["Approval"]["properties"]["reasonCode"] = {"allOf": [ref("RefundReasonCode")], "description": _VRR + _RR["approval"]}

# v0.18.226 part (payment builder P1, step 6: owner Q2): the wallet agreement (contract.json#cardPayments.walletAgreement).
_WA = C["cardPayments"]["walletAgreement"]
_VWA = "v0.18.226 (contract.json#cardPayments.walletAgreement): "
assert "WalletAgreementAccept" not in S and "/rider/wallet-agreement" not in PATHS
S["WalletAgreementAccept"] = obj(OrderedDict([("version", i(minimum=1)), ("accepted", b("true: the rider has agreed to this version: the app shows the agreement sheet the first time she pays a ride with that wallet and again after every version change (GET /rider/wallet-agreement accepted false), not on every booking."))]), ["version", "accepted"], _VWA + _WA["rule"], addl=False)
S["WalletAgreementText"] = obj(OrderedDict([("version", i(minimum=1)), ("text", s("The agreement in the rider's language, {wallet} filled in.")), ("accepted", b("Owner 2026-12-17: true = this rider already agreed to this wallet type at the CURRENT version (no sheet); false = show the agreement sheet."))]), ["version", "text", "accepted"], _VWA + _WA["served"], addl=False)
op("get", "/rider/wallet-agreement", "riderWalletAgreement", "The wallet agreement to show before Apple Pay / Google Pay", ["rider"], "Rider · Payments",
   params=[{"name": "method", "in": "query", "required": True, "schema": s(enum=["apple_pay", "google_pay"])}, {"name": "zoneId", "in": "query", "required": True, "schema": ref("Id")}],
   ok=(200, "WalletAgreementText"), read_only=True, desc=_VWA + _WA["served"])
for _schema in ("CreateTripRequest", "UpdateTripRequest"):
    S[_schema].setdefault("properties", {})["walletAgreement"] = {"allOf": [ref("WalletAgreementAccept")], "description": _VWA + "only with paymentMethod apple_pay / google_pay. " + _WA["rule"]}

# v0.18.226 part (payment builder P1, step 4 part B: owner 2026-12-17): the other money actions + approvalAware (contract.json#adminApproval.partB).
_PB = C["adminApproval"]["partB"]
_VPB = "v0.18.226 (contract.json#adminApproval.partB): "
_PB_ROUTES = [("/admin/riders/{riderId}/wallet-credit", "walletCredit"), ("/admin/payouts", "payoutByHand"), ("/admin/payouts/runs/approve", "payoutRun"), ("/admin/drivers/{driverId}/payout-adjustments", "payoutAdjustment"),
              ("/admin/trips/{tripId}/adjust", "driverPay"), ("/admin/trips/{tripId}/driver-pay", "driverPay"), ("/admin/trips/{tripId}/driver-bonus", "driverBonus"), ("/admin/trips/{tripId}/reverse-no-show", "reverseNoShow")]
for _p, _k in _PB_ROUTES + [("/admin/trips/{tripId}/refund", None), ("/admin/refunds/{refundId}/paid", None), ("/admin/riders/{riderId}/fees/{tripId}/stripe-refund", None)]:
    _o = PATHS[_p]["post"]
    _name = _o["requestBody"]["content"]["application/json"]["schema"]["$ref"].split("/")[-1]
    assert "approvalAware" not in S[_name].get("properties", {}), _name
    S[_name].setdefault("properties", {})["approvalAware"] = b(_VPB + _PB["aware"])
    if _k:
        S[_name]["properties"].setdefault("secondFactor", {"allOf": [ref("AdminSecondFactor")], "description": _VAP + "only for a single admin's own approval of an amount over the maximum."})
        _o["responses"]["202"] = _PENDING
        _o["description"] = (_o.get("description", "") + " " + _VPB + _PB["actions"][_k] + " " + _PB["aware"]).strip()
S["Approval"]["properties"]["run"] = {"type": "object", "additionalProperties": False, "required": ["count", "total"], "description": _VPB + _PB["queueRun"],
                                      "properties": {"count": {"type": "integer", "minimum": 0}, "total": {"type": "array", "items": ref("Money")}}}
# v0.18.226 part (payment builder P1, step 8 (a)): card ON needs two-step sign-in required (contract.json#cardPayments.cardNeedsTwoFactor).
_CN = C["cardPayments"]["cardNeedsTwoFactor"]
_VCN = "v0.18.226 (contract.json#cardPayments.cardNeedsTwoFactor): "
for _p in ("/admin/config/{doc}/publish", "/admin/config/{doc}/restore"):
    PATHS[_p]["post"]["description"] = (PATHS[_p]["post"].get("description", "") + " " + _VCN + _CN["publish"]).strip()
PATHS["/admin/security/two-factor"]["put"]["description"] = (PATHS["/admin/security/two-factor"]["put"].get("description", "") + " " + _VCN + _CN["switchOff"]).strip()
