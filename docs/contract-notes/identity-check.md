# "Verify your identity": the words the contract needs (job 33, last in the contract line)

The server part is built in `src/identity/`, switched off. The names live in one file, `src/identity/words.ts`.
The words are in the contract since 0.18.237 (the line for a waiting scan since 0.18.240). Additive only; the API number stays.

## Calls

| Call | Who | Answer |
| --- | --- | --- |
| `POST /driver/identity/sessions` | driver | 201 `IdentitySessionStarted` |
| `POST /driver/identity/sessions/{sessionId}/finish` | driver | 200 `IdentitySessionFinished` |
| `GET /admin/identity/settings` | admin, `settings.read` | `{ items: IdentitySetting[] }` |
| `PUT /admin/identity/settings/{country}` | admin, `settings.publish` | body `{ enabled }`, answer `IdentitySetting` |
| `GET /admin/identity/reviews?cursor&limit` | admin, `documents.approve` | `{ items: IdentityReview[], nextCursor }` |

Every POST and PUT takes an `Idempotency-Key`. Staff answer a waiting scan with the call that exists today,
`POST /admin/drivers/{driverId}/documents/info_session/check` (approved, or rejected with a note = three new tries).

## The finish request (multipart/form-data)

- 4 to 6 file parts, JPEG, at most 200 KB each, in the order taken. The part's NAME says what it shows:
  `front`, `right`, `left`, `up` or `down` (`IdentityFrameLabel`). `front` may be sent anywhere; the turns must be the asked ones.
- the text field `attestation`: the app attestation token, made for this `sessionId`, at most 16 KB.

## Schemas

- `IdentityStep`: `right` | `left` | `up` | `down`
- `IdentityResult`: `ready` | `retry` | `sent_to_support`. **`ready` = the scan is ready and waits for a person; it is NOT approved.**
- `IdentitySessionStarted`: `sessionId`, `provider`, `providerSessionId`, `steps` (`IdentityStep[4]`, random order), `expiresAt` (60 seconds), `triesLeft`
- `IdentitySessionFinished`: `sessionId`, `result`, `triesLeft`, `profilePhoto?` (only value: `in_review`)
- `IdentitySetting`: `country`, `enabled`, `providerConnected`, `updatedAt` (or null), `updatedBy` (or null)
- `IdentityReview`: `sessionId`, `driverId`, `country`, `reason` (`scan_ready` | `three_failures` | `no_attestation`), `at`

## Error reasons

| Reason | Code | When |
| --- | --- | --- |
| `identity_check_off` | forbidden | the switch is off (the app shows today's page) |
| `identity_already_approved` | conflict | info_session is already approved |
| `identity_waiting_for_review` | conflict | a scan is ready, staff have not answered |
| `identity_sent_to_support` | conflict | sent to support, staff have not answered |
| `identity_session_closed` | conflict | an admin answered after this check was started |
| `identity_session_used` | conflict | the check was already used, or its first upload is still being judged |
| `identity_session_expired` | conflict | more than 60 seconds; not counted as a failure |
| `identity_session_not_found` | not_found | no such check of this driver |
| `identity_frames_invalid` | invalid_request | not 4 to 6 small JPEGs with known names; not counted as a failure |
| `identity_too_many_checks` | rate_limited | more than 10 starts in 24 hours |
| `identity_no_answer` | unavailable (retryable) | the judge gave no answer; not counted as a failure |
| `identity_provider_missing` | conflict | an admin turns it on while no provider is connected |

For the driver app: `identity_session_used` can also come while the FIRST upload of the same check is still being judged
(the phone sent it again too early). It then means "ask again", not a failure: send the same request with the same
`Idempotency-Key` again after a moment, and the real answer comes. It never costs a try.

## Rules and values

- `driverOnboarding.identityCheck`: `enabled` (per country, default false), `maxFailures` 3, `challengeSeconds` 60,
  `frames` { min 4, max 6, maxBytes 204800 }, `maxStartsPerDay` 10.
- `info_session` stays kind `admin_check`: only a person approves it.
- Counted as a failed try: wrong order or a missing turn, not live, different faces, not the face on the ID.
- No attestation, or a bad one: straight to support, at the first try.
- Audit actions: `identity.setting`, `identity.photo_to_review`. Id prefix `idv_`.

## The sign-up row of info_session: needed → waiting for Movera → approved or rejected

Built in `src/drivers/reminders.ts` with contract 0.18.243 (`driverOnboarding.identityCheck.line`).
Same pattern as `fleet_no_car` (`fleetNeedsCar.since`): an app that does not know the new line never gets it.

New words:

- `DriverReminder.kind`: add `info_session_needed`. Level `blocks_online`, `status` `needed` (this shown state exists
  already in `documentStatus`), `scope` `driver`, `documentType` `info_session`, `fix.target` `info_session` (exists; the app
  opens the scan).
- `driverOnboarding.identityCheck.since`: the contract version that brings these words. The line is sent only when
  `X-Contract-Version` is at least this.
- `driverOnboarding.reminders.texts.info_session_needed`: the app's words in sv / fr / en (wait for the approved design).

Which line `GET /driver/reminders` sends, first match:

| Situation | Line |
| --- | --- |
| info_session approved | no line (as today) |
| info_session rejected | `document_rejected` with the note (as today); for info_session its `fix.target` becomes `info_session` instead of `document`, only for apps from `since` with the switch on. A newer scan that waits for a person wins over it (the two waiting lines below) |
| the switch is off, or the app is older than `since` | `info_session_waiting`, `waiting_for_movera` (as today, from the start) |
| a scan waits for a person (`scan_ready`, `three_failures`, `no_attestation`) | `info_session_checking`, no fix, for apps from 0.18.240; `info_session_waiting` for older apps (as today) |
| otherwise: no scan yet, or a failed try with tries left | `info_session_needed`, `needed` (NEW) |

`account_not_active` ("everything is sent") is not sent while `info_session_needed` or `info_session_checking` is. No stored document status changes.

## Prepared, OFF, no code: one frame for staff to hold beside the ID

Today no frame is kept, so staff see only that a scan is ready. Wanted: one frame, kept until staff has decided, then
deleted. Nothing of this is built, and it is not switched on before the lawyer has answered.

- `driverOnboarding.identityCheck.reviewFrame`: `enabled` (per country, default false). Off = no frame is kept, as today.
- `IdentitySetting.reviewFrame` (boolean) in the settings answer, and `reviewFrame?` in the PUT body.
- `IdentityReview.frameUrl?`: only while a frame is kept. The file: `GET /admin/identity/reviews/{sessionId}/frame`
  (`documents.approve`, the driver's zone; every look is written in the audit, as for documents).
- Proposal: one `front` frame, encrypted like the document files, deleted in the same step as staff's approval or
  rejection, and also when the account is erased or the switch is turned off.

Questions for the lawyer: may we keep one frame until the decision? Who may see it? When exactly is it deleted, and what is
the longest time if staff never answer? Does the driver's consent text have to name it?

## Not here yet

- The real judge: the stand-in never looks at a frame.
- The app proof with a real phone, Apple or Google: tested with made-up certificates and a made-up Google answer.
  It is never given to production.
- Score thresholds, consent, how the judge gets the ID photo and the profile photo.

## The app proof (field `attestation`): words the contract still needs

The field is JSON text, at most 16 KB, one of:

| Phone | When | Text |
|---|---|---|
| iPhone | first scan of an installation | `{"platform":"ios","keyId":"...","attestation":"..."}` |
| iPhone | every later scan | `{"platform":"ios","keyId":"...","assertion":"..."}` |
| Android | every scan | `{"platform":"android","token":"..."}` |

`keyId`, `attestation` and `assertion` are standard base64 (`+` and `/`, with `=`), not base64url; `keyId` is always 44 characters. `token` is Google's text as it is.

**What is signed** (32 bytes): SHA-256 of this UTF-8 text:
`movera-identity-scan|<sessionId>|<hash 1>|<hash 2>|...`, where hash n is the SHA-256 of picture n in lower-case hex.
Picture n is the n-th PICTURE part of the upload (the field `attestation` does not count, wherever it stands), and the server
hashes the bytes exactly as sent, so the app hashes the final JPEG bytes and does not change them after that. iPhone: these 32 bytes are `clientDataHash`. Android (classic request): their base64url text, without `=`, is the `nonce`.

**One example for both sides** (made-up pictures and session; computed with python and openssl, not with our own code):

| What | Value |
|---|---|
| session id (62 characters) | `idv_01KD2N6J00ABCDEFGHJKMNPQRS00112233445566778899aabbccddeeff` |
| picture 1, bytes as hex | `ffd8ffe000ffd9` |
| picture 2, bytes as hex | `ffd8ffe0aabbccffd9` |
| hash 1 | `a009ae1806fb71d8ef39b6c1ad131621d99698e79830a485af70eda83882ad00` |
| hash 2 | `f1872f893e618322e161ac9840993bc7d66724db5dc9d3de69c137bdc2b0fa42` |

The text that is hashed (one line, no line end):

```
movera-identity-scan|idv_01KD2N6J00ABCDEFGHJKMNPQRS00112233445566778899aabbccddeeff|a009ae1806fb71d8ef39b6c1ad131621d99698e79830a485af70eda83882ad00|f1872f893e618322e161ac9840993bc7d66724db5dc9d3de69c137bdc2b0fa42
```

| The 32 bytes | Value |
|---|---|
| hex | `993825314c909e4852ba79f9291603fdf938ca784894f562dfd265fa2beac991` |
| standard base64 | `mTglMUyQnkhSunn5KRYD/fk4ynhIlPVi39Jl+ivqyZE=` |
| base64url without `=` (Android `nonce`) | `mTglMUyQnkhSunn5KRYD_fk4ynhIlPVi39Jl-ivqyZE` |

The same values stand in `test/identity/scan_binding_example.test.ts`.

**Rules for the app**
- The iPhone key is made once per installation and Apple vouches for it once. After `ready` or `retry` the server knows the
  key: the next scan sends an `assertion`. After `sent_to_support`: make a new key next time (at most 5 in 30 days).
- After `identity_no_answer`, send the same text again.
- A phone that cannot make a proof (web, no support) leaves the field out: a person decides.

**What the server does**: checks the proof before the judge. Not good = `sent_to_support`, reason `no_attestation`, the judge is not
asked. Google does not answer = `identity_no_answer`, not a failed try. The session id is 62 characters (32 of them extra random).
