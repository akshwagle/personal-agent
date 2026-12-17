# Prompt 8: review and handoff

Status: done. Two fresh reviewers read the whole branch (`git diff e384e280..HEAD`), the full verify ran before and after the fixes, and every finding was either fixed with a test or written down below.

## How the review ran
- Reviewer A (security and correctness) read the broker, adapters, MCP files, router, executor, routes, Worker callback and doctor. 12 findings.
- Reviewer B (UI and phone) read the connect view, catalog, both `link` objects, the browser scenarios, the fixture adapter, the Kotlin phone files and `android-native.js`. 11 findings.
- Both were read-only. Neither ran code. The Swift side and the Worker's Durable Object routing were not reviewed by either.
- Full verify (`cold-launch.sh verify`) ran on the tree from before the fixes. It found two failures of its own that the reviewers could not see: the phone page's asset list had no `/connect-view.js` (check `mobile-browser`), and the direct-link scenario's own asset server did not serve it (the page never rendered). Both were my prompt 6 omissions. `phone-drive` also failed: no physical phone is attached (environmental).

## Fixed, each with a test that failed first
Security reviewer
1. A revoke made while a connect is in flight was overwritten when the connect returned. `begin` now re-reads the record, closes what the adapter opened, and stops.
2. An approval was reusable and had no age. An approval now works once, only for 10 minutes, and only if it carries its issue time. The executor stamps it.
3. The public registry adapter ran before the native ones, so an installed app could be offered a third-party server. Native adapters now run first, the registry last. A failed registry lookup is no longer remembered.
4. The other device could write any field of a record homed on this device. It can now only revoke it or ask to connect.
5. A revoke arriving by sync did not close the sign-in held here. It does now.
6. MCP results were not shown (the executor read `data`, MCP returns `text`). Both are shown, objects as JSON.
7. A phone tool counted as a read because the phone said so. Only `read_screen`, `scroll`, `go_back` and `open_app` are reads on the Mac side; any tool named from another app's own declarations needs an OK.
8. A dictionary command that takes input is now always an action.
10. A sign-in link over 1000 characters made the record fail its own check and crash the route. The limit is 2000, and a record that still fails ends as a failed result.
11. The router matched app names as substrings ("go" captured "google"). It now matches whole words.
12. Revoke built its own key and skipped the alias table. It uses `appKeyFor`.

UI and phone reviewer
1. Connect failures such as `category-off` showed nothing. The view now shows any failure that carries words.
2. On the phone, a request the Mac could not start stayed "connecting" forever. It now becomes "refused" with the reason.
3. A phone step could run in another app if the window changed between two reads. The step now checks the package it runs against.
4. The browser-check fixture switched on for any text, including "0". It now needs "1" or a JSON map, and logs a warning.
5. The connect view lost focus after every action and rebuilt its live status line. The status line is now one node that stays; each action button has a focus mark.
6. Polling never reset, kept running after the sheet closed, and could start twice. Fixed.
7. No feedback while connecting. The status now reads "Connecting …" at once.
8. Browser steps that could not fail (waiting for text that was already on screen). Reconnect and Try again now wait for the real connect call.
9. Closing the sheet was not checked. The scenario now waits for it to be hidden.
10. Tools of a money app on the phone were not flagged as money. They are now.
11. "Not installed" on the phone was reported as an unreachable phone. It now says the app is not installed.

Found by the verify run: the two asset lists named above.

## Not fixed (open problems, each with the next step)
- Worker callback spam (security 9): anyone who knows the pair id can leave junk codes at the Worker and block a remote sign-in for 60 seconds. Next step: the Mac registers the expected state hash first and the Worker accepts codes only for it. This changes the Worker protocol and needs a deploy, which is owner-only.
- Approvals are not bound to a command or record generation (security 2, remaining half). They are single use and expire, which closes replay. Binding needs the command id the run does not carry yet.
- `http://127.0.0.1` sign-in links are accepted in synced records (security 10, second half). They exist for the Mac's own loopback sign-in. Next step: allow them only behind a test flag.
- Saved typing steps (`Recipes.kt:61`) would erase a field when replayed. Nothing replays them yet. Next step: skip type steps when replaying.
- The Mac-to-phone job channel is still not built (prompt 5), so the phone-side fixes (3, 10, 11) are tested in unit tests and on the emulator only.

## Results (read this session)
- Full `node --test` after the fixes: `tests 1273`, `pass 1273`, `fail 0`.
- Gradle `testDebugUnitTest` after the Kotlin changes: `BUILD SUCCESSFUL`.
- Quick runner after the fixes, run through `cold-launch.sh quick`: `PASS mobile-browser`, `PASS mobile-direct-link-browser`, `PASS mobile-plugins-browser`, `PASS mobile-text-size-browser`, `PASS connect-screens-browser`, `PASS mobile-connect-screens-browser`, `PASS plugin-catalog-browser`, `PASS connection-core-tests`, `PASS agent-tests`, `PASS universal-agent-tests`, `PASS android build`, and the summary `checks {'passed': 13, 'pending': 88} partial failed: none`. `PASS mac-desktop-app` appeared this time. Correction written later the same day: the runner's `quick` step still printed `FAIL mac app` in a later run, so the open problem is not cleared (see docs/UNIVERSAL_CONNECT_REPORT.md, open problem 3).
- Before the fixes, full verify: `observedAt ... {'passed': 66, 'pending': 32, 'failed': 3}` with `FAILED mobile-browser`, `FAILED mobile-direct-link-browser`, `FAILED phone-drive` (see above).
- All browser results are fixture. Nothing here touched a real service, app or phone. Not run: the full `npm run verify` after the fixes (only the affected checks and the full unit suites), and axe-core.

## Files
Fix commits: "Fix review findings in the connection broker, adapters and connect view", "List the connect view in the phone page asset check", and this prompt's commit with the asset-server fix and the evidence.
