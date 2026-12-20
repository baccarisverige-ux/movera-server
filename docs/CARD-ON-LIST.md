# Card-on list — before card payments are switched ON in any zone

Contract: `contract.json#cardPayments.cardOnList` points here (v0.18.226, payment builder P1 step 8 (c)).

Card, Apple Pay and Google Pay stay **OFF in every zone** until every row below is done and checked. Pay in car is
never affected. Release order (Rules `RELEASE-ORDER.md`) step 6: the feature is switched on in admin only after the
driver and rider builds are out, and only with the owner's typed yes.

This file holds **no secrets, no key values and no e-mail addresses**. Every key lives only in the host's environment
settings and in the owner's password store.

**Who:** owner = the owner personally · dashboard = a step in an external console (Stripe, Apple, Google) ·
env = an environment variable on the host (Render) · admin = a setting in the Movera admin panel · build = an app build.

Tick a row only after its check passed.

## 1. Stripe

| # | Item | Who | Where | How to check it is done |
|---|---|---|---|---|
| 1.1 | Live keys on the production server: `STRIPE_SECRET_KEY` (a restricted `rk_live_` key is recommended), `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET` | owner + env | Render › production service › Environment | Admin › Payments shows the Stripe status card "Live". Any other answer (Off: no keys / mixed keys / webhook secret not valid …) = not done. |
| 1.2 | Test keys on the TEST server only (test mode) | owner + env | Render › TEST service › Environment | The TEST admin's Stripe status card says "Test". Production never has test keys (it would say Off: test keys in production). |
| 1.3 | Platform webhook endpoint `POST /api/v1/webhooks/stripe` with the platform events of `cardPayments.webhooks.events.platform` | owner + dashboard | Stripe › Developers › Webhooks | Stripe's "Send test event" gets 200; the endpoint lists exactly those events. |
| 1.4 | Connect webhook endpoint `POST /api/v1/webhooks/stripe-connect` ("events on connected accounts") with the events of `cardPayments.webhooks.events.connect` | owner + dashboard | Stripe › Developers › Webhooks | "Send test event" gets 200; no startup warning about `STRIPE_CONNECT_WEBHOOK_SECRET`; no card alert `connect_webhook_secret_missing`. |
| 1.5 | `STRIPE_CONNECT_WEBHOOK_SECRET` set (the Connect endpoint's signing secret) | owner + env | Render › production service › Environment | As 1.4. A value that is not one or two `whsec_` secrets counts as missing. |
| 1.6 | Confirm three event names when enabling them: `refund.failed`, `setup_intent.setup_failed`, `transfer.reversed` (read from a shortened copy of Stripe's list on 2026-12-17) | owner + dashboard | Stripe › Webhooks › endpoint › events | Each one can be selected in the dashboard. If one cannot, tell the builder (do not guess another name). |
| 1.7 | Secret rotation procedure known: roll with an overlap → `new,old` + redeploy → `new` + redeploy (`cardPayments.webhooks.rotation`) | owner | Stripe dashboard + Render | One drill on the TEST server: both secrets accepted during the overlap, the old one refused after. |
| 1.8 | Stripe Connect: each driver who takes card rides has an active connected account; payout schedule manual where the bank-change pause needs it | owner + dashboard | Stripe › Connect › Accounts; admin driver page | The driver page shows the payout account active; the bank-change pause (3.4) can switch his schedule. |

## 2. Admin security

| # | Item | Who | Where | How to check it is done |
|---|---|---|---|---|
| 2.1 | `ADMIN_TOTP_KEY` set on **TEST and PROD** (32 random bytes). The key is kept in the owner's password store. Losing it = every enrolment is dead; then each admin is reset with the CLI `npm run admin -- totp-reset` and enrols again | owner + env | Render › both services › Environment; owner's password store | Admin › Team › Two-step sign-in lets an admin set it up (no "not available"). |
| 2.2 | `ADMIN_TEST_TOTP_SECRET` is **not** set on production (staging / test robot only) | owner + env | Render › production service › Environment | The production env list has no such variable; the server refuses to start in production when it is set (env check "for staging and development only"). |
| 2.3 | The owner (and every admin) has enrolled two-step sign-in | owner + each admin | Admin › Team › Two-step sign-in | Each admin's own state shows "enrolled"; recovery codes stored offline. |
| 2.4 | "Require two-step sign-in for every admin" is ON | owner (super admin) | Admin › Team › Two-step sign-in | The switch shows "Required for every admin." The card switch in Dispatch shows no warning note. |
| 2.5 | New guard known: card cannot be published ON while 2.4 is OFF (400 `card_needs_two_factor`), and 2.4 cannot be switched OFF while any zone or standard has card ON (409 `two_factor_needed_for_card`) | owner | `contract.json#cardPayments.cardNeedsTwoFactor` | On TEST: publishing card ON with 2.4 OFF is refused with the plain text; switching 2.4 OFF with a card zone is refused. |
| 2.6 | Second approver setting reviewed (default ON; 2 000 kr / 180 EUR / 600 TND) | owner | Admin › Payments › Rules › Second approver for money actions | The card shows ON and the agreed maximum per currency. |

## 3. Money rules (admin settings)

| # | Item | Who | Where | How to check it is done |
|---|---|---|---|---|
| 3.1 | Card attempt limits reviewed (refused attempts per hour / day, block hours) | owner | Admin › Payments › Rules › Card attempt limits | The values are the agreed ones (contract `cardPayments.cardTestingLimits`). |
| 3.2 | Hold extra % per zone reviewed (default 20) | owner | Admin › Dispatch › Rides & stops › Card & Apple Pay | The zone shows the agreed %. |
| 3.3 | Refund reasons known by support (driver fault / Movera fault / goodwill) | owner | Admin trip page › Give money back | One TEST refund of each reason shows the right driver line. |
| 3.4 | Bank-change payout pause reviewed (72 h) | owner | Admin › Payouts settings | The pause length is the agreed one. |
| 3.5 | Invoice / receipt VAT settings per country (seller details, VAT numbers) — builder P1b's items; checked there | owner | Admin (P1b's seller details) | See P1b's rows in section 6. |
| 3.6 | Erased-rider card debt write-off (v0.18.230, contract `debtWallet.erasedRider`, N = 14 days) works on staging | owner + builder | staging server, Admin › Payments › Card money | A TEST erased rider's unpaid debt shows "Written off" (by system, date), no notice reached the rider, the card was detached and the Stripe TEST customer deleted; a disputed one shows one card alert and is kept. |

## 4. Apple Pay / Google Pay

| # | Item | Who | Where | How to check it is done |
|---|---|---|---|---|
| 4.1 | Wallet agreement wording approved (texts, sheet title, button; `cardPayments.walletAgreement`, version stays 1 until then) | owner | contract `walletAgreement.texts` / `sheet` | The owner's written OK is in Rules `decisions/`; the "wording pending owner OK" notes are removed. |
| 4.2 | Apple Pay: Apple Pay capability + merchant id, the payment-processing certificate through Stripe, domain verification for the web | owner + dashboard | Apple Developer; Stripe › Settings › Payment methods › Apple Pay | Stripe shows the domain verified and the certificate active; a TEST-mode Apple Pay payment works on a real iPhone (5.4). |
| 4.3 | Apple merchant token: request type chosen (Apple / Stripe confirmation, `walletAgreement.appleMerchantToken`) and the management page URL (managementURL) live | owner + builder | Apple / Stripe docs; rider app | The token type is written in `decisions/`; the management page opens. |
| 4.4 | Google Pay: merchant id and production access | owner + dashboard | Google Pay & Wallet console | The console shows production access; a TEST-mode Google Pay payment works on a real Android phone (5.5). |
| 4.5 | `on_behalf_of` / seller of record: lawyer item | owner | lawyer | Written answer in Rules `decisions/`; nothing is built before it. |

## 5. Builds, servers and real-Stripe test runs

| # | Item | Who | Where | How to check it is done |
|---|---|---|---|---|
| 5.1 | Rule T: `main` is never deployed to the TEST server; real-Stripe test runs use a branch on TEST (auto-deploy stays OFF) | owner + builder | Render TEST service | The TEST service shows a branch, never `main`. |
| 5.2 | Migrations of this job ran on production: 0178 card_testing_limits, 0179 bank_change_hold, 0180 phone_change_tries, 0181 admin_totp, 0182 second_approval, 0183 admin_audit_append_only, 0184 refund_reason, 0212 wallet_agreements; the step-8 migration (brand / last 4 of a ride's card) is NOT in this release (row 6.0) | owner | production deploy log | Each listed file is in the migrations table of production. |
| 5.3 | Rider and driver builds with the card screens are out (TestFlight / Play) before any zone is switched on | owner + build | App Store Connect / Play Console | The builds are installed by the test riders and drivers. |
| 5.4 | Real-Stripe test run on TEST (test mode): card booking → hold → capture; 3-D Secure; refund (each reason); dispute with a Stripe test card; webhook delivery; Apple Pay on a real iPhone | owner + builder | TEST server on a branch | Each case's result written in the test log; no card alert left open. |
| 5.5 | Real-Stripe test run: Google Pay on a real Android phone; the wallet agreement sheet shows only the first time | owner + builder | TEST server on a branch | Result written in the test log. |
| 5.6 | Rotation drill (1.7) done once on TEST | owner + builder | TEST server | Result written in the test log. |
| 5.7 | Then, only with the owner's typed yes: card ON per zone (Dispatch › Rides & stops › Card & Apple Pay › publish) | owner | Admin production | The zone's rider app shows card and Apple Pay; Pay in car still shown. |

## 6. Open owner decisions (not built)

| # | Item | Who | Where | How to check it is done |
|---|---|---|---|---|
| 6.1 | An erased rider with an unpaid card debt keeps her Stripe customer, saved cards (no details) and agreement language until the debt is paid or written off — keep, or write off after N days? **Answered** (owner answer A; owner 2026-12-19 "14 days (Recommended)", "Build now (Recommended)"): finish the remaining daily tries with no notice, then the server writes the debt off (`written_off`, by `system:erased_rider`; at once with no card, else at most 14 days after the erase / last try), then the card data is deleted. A disputed debt is never written off (one card alert). Built in server v0.18.230 (migration 0214, `src/payments/cardDebtWriteOff.ts`, contract `debtWallet.erasedRider`); not shipped yet; check row 3.6. Lawyer question open (spec section 6), not blocking. | owner | Rules `decisions/`, ledger L-ERASED-DEBT-WRITEOFF | Written answer (given); shipped in its release. |
| 6.0 | Wallet rides show brand + last 4 on the receipt and invoice (e.g. "Apple Pay · VISA •••• 4242") — **not built; later version** (design and Fable rules B1-B8 in the P1 step 10 ledger rows). Until then a wallet ride's receipt / invoice names only the wallet | owner + builder | later version | Built, tested and shipped in its own release. |
| 6.2 | Database link: production accepts `sslmode=require` (encrypted, server certificate not checked); `verify-full` only if the host gives a CA | owner (hosting question) | Render database settings | Written answer; nothing changed before it. |

## 7. Items of other builders (filled at merge by the orchestrator)

| # | Item | Who | Where | How to check it is done |
|---|---|---|---|---|
| | | | | |
