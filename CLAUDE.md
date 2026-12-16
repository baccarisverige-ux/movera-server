Read the Rules repo CLAUDE.md first. It is the owner's memory for Movera.

<!-- RELEASE-ORDER:START v1 -->
## RELEASE ORDER (full rule: Rules repo, RELEASE-ORDER.md)

ASK THE OWNER BEFORE EVERY STEP. Stop, ask him personally, wait for his typed yes. Fable GO and green CI are needed too. They never replace his yes.

1. Merge contracts.
2. Merge server. Backup. Deploy production by hand. Check: database steps ran, health green, one new call answers.
3. Merge admin. Its web page goes live at once.
4. Merge driver. Its web page goes live at once. Driver build.
5. Merge rider. Its web page goes live at once. One TestFlight from main.
6. Switch the feature on in admin, only after the driver and rider builds are out.

- Before step 1: the same contract checksum in all five repos. Every PR has base main and sits on today's main.
- Contract-copy red = STOP. Never merge red. Never re-sync to make it green: merge contracts first, then re-run the check.
- The server must be DEPLOYED and checked before admin, driver or rider are merged.
- Merge commit for stacked work, never squash it. A single small PR may be squashed.
- A new commit after a GO needs a new GO and a new owner yes.
- After a release: rebase every other open stack before it merges.
- Never remove or rename something on the server in one release. Never change the API number 0.5.
<!-- RELEASE-ORDER:END -->
