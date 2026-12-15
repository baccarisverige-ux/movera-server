## Change

What changes and why (one paragraph; name the owner decision or plan step it comes from).

## Proof (Rule 36 / 45)

- Failing test before → passing after (file and test name):
- Counts (tests run / passed; files and line counts for split work):
- Screenshots for every visible change:

## NOT checked

What this PR does not prove (platforms, flows, data) and why.

## Rule 0

Which of the five parts change: contract / server / admin (incl. setting) / driver / rider.
For each part not changed: "no change needed" and the reason.

Fill every row of the table (the check "Rule 0: all 5 parts" fails otherwise). Status = a PR (`#123` or `owner/repo#123`), `this PR`, or `not affected` plus a `file:line` proof (for example `src/app.ts:42`). An empty cell, TBD or a question mark fails. Docs-only changes fill it too.

| Part | Status | Notes |
|---|---|---|
| Contract |  |  |
| Server |  |  |
| Admin (incl. setting) |  |  |
| Driver |  |  |
| Rider |  |  |

## Checklist

- [ ] Base is main, and this branch sits on today's main (no unexpected commits).
- [ ] Contract first: the contract is merged, or the contract copy check is green. `contracts/` is never edited by hand, never merged red, never re-synced to make it green (Rule 43(4)).
- [ ] Owner's typed yes for this merge, Fable GO, and CI green on the commit ids named in the GO (a new commit needs a new GO and a new yes).
- [ ] Supervisor check before and after the merge (Rule 45).
- [ ] Every touched hand-written file is under 1,500 lines (Rule 25).
- [ ] No secrets, codes, phone numbers or e-mail addresses in the text.
