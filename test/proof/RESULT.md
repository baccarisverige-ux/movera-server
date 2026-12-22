# Support routes: real messages, proof only (never merge)

Server main b2b9b24, contract 0.18.230. Local server and local PostgreSQL, real HTTP, the real server's own job list, Google push replaced by a stand-in. No test or real server was called.

Run: `sh test/proof/run.sh postgres://<user>:<password>@127.0.0.1:<port>/<database> <output folder>` (refuses a database that is not local). Run it once at a time: two runs share the template database.

OK = every step worked. BUG = a step failed (named under "What failed"). GAP = the step is missing, and the contract says so or names no notice for it: the owner decides.

"owner" = Super admin, all zones. "se" = support agent with zone Z001 (Stockholm). "fr" = support agent with zone FR-PC (Paris). "no alert" after 35 s or 65 s means the 30-second alert check had run.

Two limits. An alert here means the alert is in the admin's alert book; that it makes no sound (level "info") is the admin page's part. "push 1" means the push job was handed to the stand-in; that a phone shows it is not proven here.

Routes 79: OK 42, BUG 31, GAP 6

| # | Route | Sent | Alert to staff | Seen in admin | Answer back | Result |
|---|---|---|---|---|---|---|
| 1 | rider, with ride, ride_dispute | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 2->3->2, push 1 "Svar från Movera Support" | OK |
| 2 | rider, with ride, help | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 2->3->2, push 1 "Svar från Movera Support" | OK |
| 3 | rider, with ride, lost_item | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 2->3->2, push 1 "Svar från Movera Support" | OK |
| 4 | rider, with ride, payment | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 2->3->2, push 1 "Svar från Movera Support" | OK |
| 5 | rider, with ride, account | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 2->3->2, push 1 "Svar från Movera Support" | OK |
| 6 | rider, with ride, safety | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 2->3->2, push 1 "Svar från Movera Support" | OK |
| 7 | rider, with ride, other | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 2->3->2, push 1 "Svar från Movera Support" | OK |
| 8 | rider, no ride, never travelled, ride_dispute | 201 | owner yes, se NO; 2nd message NO | list: owner yes, se yes; live: owner yes, se NO | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | BUG |
| 9 | rider, no ride, never travelled, help | 201 | owner yes, se NO; 2nd message NO | list: owner yes, se yes; live: owner yes, se NO | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | BUG |
| 10 | rider, no ride, never travelled, lost_item | 201 | owner yes, se NO; 2nd message NO | list: owner yes, se yes; live: owner yes, se NO | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | BUG |
| 11 | rider, no ride, never travelled, payment | 201 | owner yes, se NO; 2nd message NO | list: owner yes, se yes; live: owner yes, se NO | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | BUG |
| 12 | rider, no ride, never travelled, account | 201 | owner yes, se NO; 2nd message NO | list: owner yes, se yes; live: owner yes, se NO | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | BUG |
| 13 | rider, no ride, never travelled, safety | 201 | owner yes, se NO; 2nd message NO | list: owner yes, se yes; live: owner yes, se NO | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | BUG |
| 14 | rider, no ride, never travelled, other | 201 | owner yes, se NO; 2nd message NO | list: owner yes, se yes; live: owner yes, se NO | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | BUG |
| 15 | rider, no ride named, has travelled, help | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 2->3->2, push 1 "Svar från Movera Support" | OK |
| 16 | driver, with ride, ride_dispute | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 17 | driver, with ride, help | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 18 | driver, with ride, lost_item | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 19 | driver, with ride, payment | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 20 | driver, with ride, account | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 21 | driver, with ride, safety | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 22 | driver, with ride, other | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 23 | driver, no ride, ride_dispute | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 24 | driver, no ride, help | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 25 | driver, no ride, lost_item | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 26 | driver, no ride, payment | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 27 | driver, no ride, account | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 28 | driver, no ride, safety | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 29 | driver, no ride, other | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 30 | rider +33, never travelled, help | 201 | owner yes, fr NO; 2nd message NO | list: owner yes, fr yes; live: owner yes, fr NO | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | BUG |
| 31 | rider +44, no zone and no country, help | 201 | owner yes, owner yes; again within 30 s | list: owner yes, owner yes; live: owner yes, owner yes; zone null, country null, seen only by: owner | stored, unread 0->1->0, push 1 "Reply from Movera Support" | OK |
| 32 | NEW driver +46, no zone yet, account | 201 | owner yes, se NO; 2nd message NO | list: owner yes, se yes; live: owner yes, se NO | stored, unread 0->1->0, push 1 "Svar från Movera Support" | BUG |
| 33 | NEW driver +44, no zone and no country, account | 201 | owner yes, owner yes; again within 30 s | list: owner yes, owner yes; live: owner yes, owner yes | stored, unread 0->1->0, push 1 "Reply from Movera Support" | OK |
| 34 | driver SUSPENDED, account | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 0->1->0, push 1 "Svar från Movera Support" | OK |
| 35 | driver SUSPENDED, signed in again, help | 201 | owner yes, se yes; again within 30 s | list: owner yes, se yes; live: owner yes, se yes | stored, unread 1->2->1, push 1 "Svar från Movera Support" | OK |
| 36 | rider SUSPENDED, account | 201 | - | - | new sign-in: otp verify 403; profile read: 200 | GAP |
| 37 | topic switched off (lost_item) | new ticket 400 topic_off; on an old ticket 201 | - | - | topic in the app's list: false | OK |
| 38 | rider, follow-up on a SOLVED ticket | 409 ticket_solved; new ticket 201 | - | - | Solve tells the person: unread 2->2, push 0 | GAP |
| 39 | rider, follow-up on a CLOSED ticket | 409 ticket_closed | - | staff reply 409 ticket_closed, reopen 200 | closing answer pushed 1; after reopen 201 | OK |
| 40 | driver, follow-up on a SOLVED ticket | 409 ticket_solved; new ticket 201 | - | - | Solve tells the person: unread 0->0, push 0 | GAP |
| 41 | driver, follow-up on a CLOSED ticket | 409 ticket_closed | - | staff reply 409 ticket_closed, reopen 200 | closing answer pushed 1; after reopen 201 | OK |
| 42 | rider, double send | same key: 201 / 201 / 201 -> 1 ticket; messages 201 / 201 -> 1 | - | staff double reply 200 / 200 -> 1 | pushes 1; same text with a NEW key -> 2 tickets | OK |
| 43 | driver, double send | same key: 201 / 201 / 201 -> 1 ticket; messages 201 / 201 -> 1 | - | staff double reply 200 / 200 -> 1 | pushes 1; same text with a NEW key -> 2 tickets | OK |
| 44 | rider, writes again on a CLAIMED ticket | 201 | NO (also not after 65 s) | live yes, unreadForAdmin true | - | BUG |
| 45 | driver, writes again on a CLAIMED ticket | 201 | NO (also not after 65 s) | live yes, unreadForAdmin true | - | BUG |
| 46 | NEW ticket, topic auto-sorted to one admin | 201 | NO (also not after 65 s) | list true | - | BUG |
| 47 | support -> rider, first message (admin Message) | 201; rider answers 201 | rider's answer: NO (also not after 65 s) | in the rider's list true | first message: unread 2->2, push 0; next answer: stored, unread 2->3->2, push 1 "Svar från Movera Support" | BUG |
| 48 | support -> driver, Movera message to one driver | sent; driver answers 201 | driver's answer: NO (also not after 65 s) | live yes | first: unread 0->1, push 1 "Message de Movera"; next: stored, unread 0->1->0, push 1 "Message de Movera" | BUG |
| 49 | support -> driver, Movera message to all drivers (bulk) | sent; bulk queued 2, sent 2, skipped 1; driver answers 201 | driver's answer: NO (also not after 65 s) | live yes | first: unread 0->1, push 1 "Proof title"; next: stored, unread 0->1->0, push 1 "Message de Movera" | BUG |
| 50 | support -> rider, case on a ride (visible) | 201; person answers 201 | person's answer: NO (also not after 65 s) | list true | unread 2->3, push 1 "Svar från Movera Support" | BUG |
| 51 | support -> driver, case on a ride (visible) | 201; person answers 201 | person's answer: NO (also not after 65 s) | list true | unread 0->1, push 1 "Réponse de Movera Support" | BUG |
| 52 | support in the ride chat (running ride) | 201 | - | - | live: rider true, driver true; order rider,support; push 0 | GAP |
| 53 | rider with ride updates off | 201 | - | - | stored, unread 3->4->3, push 1 "Svar från Movera Support" | OK |
| 54 | rider, no language chosen, SE | 201 | - | - | stored, unread 3->4->3, push 1 "Svar från Movera Support" | OK |
| 55 | driver, no language chosen, SE | 201 | - | - | stored, unread 0->1->0, push 1 "Svar från Movera Support" | OK |
| 56 | driver, language en | 201 | - | - | stored, unread 0->1->0, push 1 "Reply from Movera Support" | OK |
| 57 | driver, language sv | 201 | - | - | stored, unread 0->1->0, push 1 "Svar från Movera Support" | OK |
| 58 | driver, language fr | 201 | - | - | stored, unread 0->1->0, push 1 "Réponse de Movera Support" | OK |
| 59 | other person's ticket; comment after Solve | other 404 ticket_not_found; comment 201 | - | comment seen: Good help | - | OK |
| 60 | rider: A claims, answers, leaves; B goes on | B before leave 409 ticket_not_yours; leave 200; B claim 200, answer 200 | B after leave + new message: yes | B's history: rider:Q1 > support:A1(Anna) > rider:Q2 | rider sees: status pending, 4 messages (rider, support:Anna, rider, support:Bo), pushes 2 | OK |
| 61 | rider: B hands it to A | hand 200; from a stranger 409 ticket_not_yours; to another country's agent 400 assignee_not_allowed | A told: NO (live list refresh yes) | A answers 200; B now 409 ticket_not_yours | rider sees: status pending, 5 messages (rider, support:Anna, rider, support:Bo, support:Anna), pushes 1 | BUG |
| 62 | rider: A away without leaving, new message | 201 | after 65 s: A NO, B NO, owner NO; after 2 h: A NO, B NO, owner NO | B answer 409 ticket_not_yours, claim 409 ticket_claimed, hand over 409 ticket_not_yours; still assigned to Anna, waiting true | rider sees: status open, 6 messages (rider, support:Anna, rider, support:Bo, support:Anna, rider), pushes 0 | BUG |
| 63 | rider: Super admin takes over from A | take over 200 | - | Super admin answers 200; A now 409 ticket_not_yours | rider sees: status pending, 7 messages (rider, support:Anna, rider, support:Bo, support:Anna, rider, support:Olle), pushes 1 | OK |
| 64 | rider: solve, then writes; reopen, then writes | solve 200; writes 409 ticket_solved; reopen by colleague B 200; writes 201 | after reopen + message: yes (still held by nobody) | private note leaked: false | rider sees: after solve: status resolved, 7 messages (rider, support:Anna, rider, support:Bo, support:Anna, rider, support:Olle), pushes 0; after reopen: status open, 7 messages (rider, support:Anna, rider, support:Bo, support:Anna, rider, support:Olle), pushes 0 | GAP |
| 65 | rider: close, then writes; reopen, then writes | close 200; writes 409 ticket_closed; reopen by colleague B 409 ticket_not_yours, by the holder 200; writes 201 | after reopen + message: NO (still held by Olle) | private note leaked: false | rider sees: after close: status closed, 9 messages (rider, support:Anna, rider, support:Bo, support:Anna, rider, support:Olle, rider, support:Olle), pushes 1; after reopen: status open, 9 messages (rider, support:Anna, rider, support:Bo, support:Anna, rider, support:Olle, rider, support:Olle), pushes 0 | BUG |
| 66 | rider: NEW 5, claimer: account off | 201 | B NO, owner NO | still his: true; he answers 401 session_ended; B answers 409 ticket_not_yours | rider sees: nothing | BUG |
| 67 | rider: NEW 5, claimer: zones changed | 201 | B NO, owner NO | still his: true; he answers 200; B answers 409 ticket_not_yours | rider sees: nothing | BUG |
| 68 | driver: A claims, answers, leaves; B goes on | B before leave 409 ticket_not_yours; leave 200; B claim 200, answer 200 | B after leave + new message: yes | B's history: driver:Q1 > support:A1(Anna) > driver:Q2 | driver sees: status pending, 4 messages (driver, support:Anna, driver, support:Bo), pushes 2 | OK |
| 69 | driver: B hands it to A | hand 200; from a stranger 409 ticket_not_yours; to another country's agent 400 assignee_not_allowed | A told: NO (live list refresh yes) | A answers 200; B now 409 ticket_not_yours | driver sees: status pending, 5 messages (driver, support:Anna, driver, support:Bo, support:Anna), pushes 1 | BUG |
| 70 | driver: A away without leaving, new message | 201 | after 65 s: A NO, B NO, owner NO; after 2 h: A NO, B NO, owner NO | B answer 409 ticket_not_yours, claim 409 ticket_claimed, hand over 409 ticket_not_yours; still assigned to Anna, waiting true | driver sees: status open, 6 messages (driver, support:Anna, driver, support:Bo, support:Anna, driver), pushes 0 | BUG |
| 71 | driver: Super admin takes over from A | take over 200 | - | Super admin answers 200; A now 409 ticket_not_yours | driver sees: status pending, 7 messages (driver, support:Anna, driver, support:Bo, support:Anna, driver, support:Olle), pushes 1 | OK |
| 72 | driver: solve, then writes; reopen, then writes | solve 200; writes 409 ticket_solved; reopen by colleague B 200; writes 201 | after reopen + message: yes (still held by nobody) | private note leaked: false | driver sees: after solve: status resolved, 7 messages (driver, support:Anna, driver, support:Bo, support:Anna, driver, support:Olle), pushes 0; after reopen: status open, 7 messages (driver, support:Anna, driver, support:Bo, support:Anna, driver, support:Olle), pushes 0 | GAP |
| 73 | driver: close, then writes; reopen, then writes | close 200; writes 409 ticket_closed; reopen by colleague B 409 ticket_not_yours, by the holder 200; writes 201 | after reopen + message: NO (still held by Olle) | private note leaked: false | driver sees: after close: status closed, 9 messages (driver, support:Anna, driver, support:Bo, support:Anna, driver, support:Olle, driver, support:Olle), pushes 1; after reopen: status open, 9 messages (driver, support:Anna, driver, support:Bo, support:Anna, driver, support:Olle, driver, support:Olle), pushes 0 | BUG |
| 74 | driver: NEW 5, claimer: account off | 201 | B NO, owner NO | still his: true; he answers 401 session_ended; B answers 409 ticket_not_yours | driver sees: nothing | BUG |
| 75 | driver: NEW 5, claimer: zones changed | 201 | B NO, owner NO | still his: true; he answers 200; B answers 409 ticket_not_yours | driver sees: nothing | BUG |
| 76 | NEW 4: ticket without zone and country, Super admin's country filter | - | in the SE alerts | found with: no filter; not with country SE, FR or TN | - | BUG |
| 77 | NEW 6: support in the chat of a FINISHED ride | 201 | - | accepted, no warning | rider reads 0, driver reads 0, notices and pushes 0 | BUG |
| 78 | only spaces as a message | new ticket 201; follow-up 201 | - | - | - | BUG |
| 79 | French ticket without zone: first-answer limit | - | - | France set to 7 min, the ticket shows 120 min | - | BUG |

## What failed

- 8 rider, no ride, never travelled, ride_dispute (BUG): alert for the se agent -> no alert; live event for the se agent -> false; 2nd message: live event for the se agent -> false; 2nd message: alert within 35 s for the se agent -> no alert
- 9 rider, no ride, never travelled, help (BUG): alert for the se agent -> no alert; live event for the se agent -> false; 2nd message: live event for the se agent -> false; 2nd message: alert within 35 s for the se agent -> no alert
- 10 rider, no ride, never travelled, lost_item (BUG): alert for the se agent -> no alert; live event for the se agent -> false; 2nd message: live event for the se agent -> false; 2nd message: alert within 35 s for the se agent -> no alert
- 11 rider, no ride, never travelled, payment (BUG): alert for the se agent -> no alert; live event for the se agent -> false; 2nd message: live event for the se agent -> false; 2nd message: alert within 35 s for the se agent -> no alert
- 12 rider, no ride, never travelled, account (BUG): alert for the se agent -> no alert; live event for the se agent -> false; 2nd message: live event for the se agent -> false; 2nd message: alert within 35 s for the se agent -> no alert
- 13 rider, no ride, never travelled, safety (BUG): alert for the se agent -> no alert; live event for the se agent -> false; 2nd message: live event for the se agent -> false; 2nd message: alert within 35 s for the se agent -> no alert
- 14 rider, no ride, never travelled, other (BUG): alert for the se agent -> no alert; live event for the se agent -> false; 2nd message: live event for the se agent -> false; 2nd message: alert within 35 s for the se agent -> no alert
- 30 rider +33, never travelled, help (BUG): alert for the fr agent -> no alert; live event for the fr agent -> false; 2nd message: live event for the fr agent -> false; 2nd message: alert within 35 s for the fr agent -> no alert
- 32 NEW driver +46, no zone yet, account (BUG): alert for the se agent -> no alert; live event for the se agent -> false; 2nd message: live event for the se agent -> false; 2nd message: alert within 35 s for the se agent -> no alert
- 36 rider SUSPENDED, account (GAP): also after signing out (new phone, session ended) -> otp verify 403 [contract: riderModeration: sign-in answers 403 account_suspended]
- 38 rider, follow-up on a SOLVED ticket (GAP): person told that it is solved -> unread 2->2, push 0 [contract: supportDesk.adminCommands.solve and support.answerPush name no notice]
- 40 driver, follow-up on a SOLVED ticket (GAP): person told that it is solved -> unread 0->0, push 0 [contract: supportDesk.adminCommands.solve and support.answerPush name no notice]
- 44 rider, writes again on a CLAIMED ticket (BUG): alert to the admin who works on it -> no alert
- 45 driver, writes again on a CLAIMED ticket (BUG): alert to the admin who works on it -> no alert
- 46 NEW ticket, topic auto-sorted to one admin (BUG): alert to the chosen admin -> no alert
- 47 support -> rider, first message (admin Message) (BUG): rider told of the first message -> unread 2->2, push 0 [contract: chat.adminMessage.push: 'No push in this version']; staff alerted of the rider's answer -> no alert
- 48 support -> driver, Movera message to one driver (BUG): staff alerted of the driver's answer -> no alert
- 49 support -> driver, Movera message to all drivers (bulk) (BUG): staff alerted of the driver's answer -> no alert
- 50 support -> rider, case on a ride (visible) (BUG): staff alerted of the answer -> no alert
- 51 support -> driver, case on a ride (visible) (BUG): staff alerted of the answer -> no alert
- 52 support in the ride chat (running ride) (GAP): push when the app is closed -> 0 [contract: chat.appStorage: no stored notice, only the trip's live stream]
- 61 rider: B hands it to A (BUG): A is alerted that he got it -> no alert
- 62 rider: A away without leaving, new message (BUG): somebody is alerted (also not after 2 h) -> nobody; a colleague of the same zone can answer -> answer 409 ticket_not_yours, claim 409 ticket_claimed, hand 409 ticket_not_yours [contract: supportDesk.adminCommands.claim: 'a claim never runs out by itself' (owner 2026-11-02)]
- 64 rider: solve, then writes; reopen, then writes (GAP): person told of the solve -> pushes 0 [contract: no notice for solve in the contract]; person told of the reopen -> pushes 0 [contract: no notice for reopen in the contract]
- 65 rider: close, then writes; reopen, then writes (BUG): a colleague can reopen it -> 409 ticket_not_yours, still held by the one who closed it; staff alerted after reopen + new message -> no alert, held by Olle; person told of the reopen -> pushes 0 [contract: no notice for reopen in the contract]
- 66 rider: NEW 5, claimer: account off (BUG): ticket free again, or somebody alerted -> still his true, no alert, B 409 ticket_not_yours
- 67 rider: NEW 5, claimer: zones changed (BUG): ticket free again, or somebody alerted -> still his true, no alert, B 409 ticket_not_yours
- 69 driver: B hands it to A (BUG): A is alerted that he got it -> no alert
- 70 driver: A away without leaving, new message (BUG): somebody is alerted (also not after 2 h) -> nobody; a colleague of the same zone can answer -> answer 409 ticket_not_yours, claim 409 ticket_claimed, hand 409 ticket_not_yours [contract: supportDesk.adminCommands.claim: 'a claim never runs out by itself' (owner 2026-11-02)]
- 72 driver: solve, then writes; reopen, then writes (GAP): person told of the solve -> pushes 0 [contract: no notice for solve in the contract]; person told of the reopen -> pushes 0 [contract: no notice for reopen in the contract]
- 73 driver: close, then writes; reopen, then writes (BUG): a colleague can reopen it -> 409 ticket_not_yours, still held by the one who closed it; staff alerted after reopen + new message -> no alert, held by Olle; person told of the reopen -> pushes 0 [contract: no notice for reopen in the contract]
- 74 driver: NEW 5, claimer: account off (BUG): ticket free again, or somebody alerted -> still his true, no alert, B 409 ticket_not_yours
- 75 driver: NEW 5, claimer: zones changed (BUG): ticket free again, or somebody alerted -> still his true, no alert, B 409 ticket_not_yours
- 76 NEW 4: ticket without zone and country, Super admin's country filter (BUG): found under some country -> only with no filter
- 77 NEW 6: support in the chat of a FINISHED ride (BUG): refused, or somebody can read it -> 201, nobody can read it
- 78 only spaces as a message (BUG): refused -> 201 / 201
- 79 French ticket without zone: first-answer limit (BUG): the French limit -> 120 min
