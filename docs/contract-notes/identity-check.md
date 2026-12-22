# "Verify your identity": the words the contract needs (job 33, last in the contract line)

The server part is built in `src/identity/`, switched off. The names live in one file, `src/identity/words.ts`.
Nothing in `contracts/` was changed. Additive only; the API number stays.

## Calls

| Call | Who | Answer |
| --- | --- | --- |
| `POST /driver/identity/sessions` | driver | 201 `IdentitySessionStarted` |
| `POST /driver/identity/sessions/{sessionId}/finish` | driver | 200 `IdentitySessionFinished` |
| `GET /admin/identity/settings` | admin, `settings.read` | `{ items: IdentitySetting[] }` |
| `PUT /admin/identity/settings/{country}` | admin, `settings.publish` | body `{ enabled }`, answer `IdentitySetting` |
| `GET /admin/identity/reviews?cursor&limit` | admin, `documents.approve` | `{ items: IdentityReview[], nextCursor }` |

Every POST and PUT takes an `Idempotency-Key`. Support answers a review with the call that exists today,
`POST /admin/drivers/{driverId}/documents/info_session/check`; no new call is needed for it.

## Schemas

- `IdentityResult`: `passed` | `retry` | `sent_to_support`
- `IdentitySessionStarted`: `sessionId`, `provider`, `providerSessionId`, `triesLeft`
- `IdentitySessionFinished`: `sessionId`, `result`, `triesLeft`, `profilePhoto?` (only value: `in_review`)
- `IdentitySetting`: `country`, `enabled`, `providerConnected`, `updatedAt` (or null), `updatedBy` (or null)
- `IdentityReview`: `sessionId`, `driverId`, `country`, `sentAt`

## Error reasons

| Reason | Code | When |
| --- | --- | --- |
| `identity_check_off` | forbidden | the switch is off (the app shows today's page) |
| `identity_already_approved` | conflict | info_session is already approved |
| `identity_sent_to_support` | conflict | three failures, support has not answered |
| `identity_session_closed` | conflict | an admin answered after this check was started |
| `identity_session_not_found` | not_found | no such check of this driver |
| `identity_too_many_checks` | rate_limited | more than 10 starts in 24 hours |
| `identity_no_answer` | unavailable (retryable) | the provider gave no answer; not counted as a failure |
| `identity_provider_missing` | conflict | an admin turns it on while no provider is connected |

## Rules and values

- `driverOnboarding.identityCheck`: `enabled` (per country, default false), `maxFailures` 3, `maxStartsPerDay` 10.
- `info_session` stays kind `admin_check`. A passed check approves it as `system`.
- Audit actions: `identity.setting`, `identity.photo_to_review` (and today's `document.check`, by the system).
- Id prefix `idv_`.

## Not here yet

Score thresholds per country, consent, keeping a reference face, and how a real provider gets the ID photo and the
profile photo: they wait for the provider's account and the lawyer. The stand-in is never given to production.
