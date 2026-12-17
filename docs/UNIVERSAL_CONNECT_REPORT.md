# Universal connect: combined report

Branch `reliability-2026-12`, starting commit `e384e280ac74e1215ba6c021018c30504d4eddba`, report written 2026-12-14. Every PASS or FAILED line below was read in this working session. Results marked fixture ran against stand-in apps, loopback servers or recorded dictionaries. Results marked live-local ran on this Mac against real local software. Nothing here touched a real online service, a real payment or the owner's physical phone.

## 1. Summary

- All nine prompts are done. The Mac and phone share one connection record per app, one broker decides what may run, and a command naming a connected app runs through it with one combined confirmation.
- The one-step suite meets its gate: 16 of 20 commands need one sentence and at most one confirmation (fixture). Four miss, each by one question.
- The last full verify: `observedAt 2026-12-14T07:48:01.365Z {'passed': 68, 'pending': 32, 'failed': 1}`. The one failure is `phone-drive`; `baseline-browser` passed in this run.
- The physical-phone check `phone-drive` still FAILED (`No authorized physical phone.`). adb listed only an emulator, so the phone could not be reached from this Mac.
- Nothing was run against a real service or app. 18 owner-only items remain (section 8), and the Mac-to-phone job channel is not built.

## 2. Per-prompt status

| Prompt | Status | Gate met | Commits | Evidence |
| --- | --- | --- | --- | --- |
| 1 Design and plan | done | yes (documents) | e9b4588 | docs/universal-connect/prompt-1.md |
| 2 Record, sync, broker | done | yes (fixture: two simulated devices show the same record) | e53e1e9, e957c05 | prompt-2.md |
| 3 Official and discovered MCP | done | yes (fixture: a fixture app connects from the phone path and the Mac path) | 211c80a, 99a2d40, d788b55, 8e5e2c5, 0232349 | prompt-3.md |
| 4 Mac native adapter | done | partly: tools generated live from real dictionaries; running a read tool needs macOS Automation, owner-only | ccf3ba2 | prompt-4.md, prompt-4-live-tools.txt |
| 5 Android native adapter | done | yes on an emulator (live); no on the owner's physical phone | e1b8ff4 | prompt-5.md, prompt-5-emulator-run.txt |
| 6 Connect screens | done | yes (fixture browser checks on both devices) | 5305df8 | prompt-6.md, screens/ |
| 7 Commands, safety, audit | done | yes (fixture) | 8e740a8 | prompt-7.md |
| 8 Review and handoff | done | yes: every finding fixed with a test or recorded as open | 43f9aaa, 8c4bcd3, 72ed651 | prompt-8.md |
| 9 One-step layer | done | yes (fixture: 16 of 20, target 15) | c27012f | prompt-9.md, one-step-results.json |

The commit for this report and the STATE and PROGRESS updates follows these.

## 3. Results

### Unit and integration tests
- `node --test` run by hand after the prompt 9 commit: `ℹ tests 1295`, `ℹ pass 1295`, `ℹ fail 0` (fixture and command).
- The same suites inside the last full verify printed, per group: `tests 1295 pass 1295 fail 0`; `tests 1308 pass 1308 fail 0`; `tests 34 pass 34 fail 0`; `tests 53 pass 53 fail 0`; `tests 253 pass 253 fail 0`; `tests 20 pass 20 fail 0`; `tests 11 pass 11 fail 0`; `tests 16 pass 16 fail 0`; `tests 14 pass 14 fail 0`; `tests 19 pass 19 fail 0`; `tests 1 pass 1 fail 0`; `tests 26 pass 26 fail 0`; `tests 72 pass 72 fail 0`; `tests 19 pass 19 fail 0`; `tests 59 pass 59 fail 0`; `tests 155 pass 155 fail 0`.

### Full verify (`bash .goal-evidence/claude-handoff/cold-launch.sh verify`)
- `PASS agent-tests [command]`
- `PASS baseline-browser [live-local] chat-draft, brief-download`
- `PASS baseline-browser [live-local]`
- `PASS inventory-browser [live-local] mac-metadata, profile-edit, grant-revoke`
- `PASS inventory-browser [live-local]`
- `PASS workspace-browser [fixture] file-change, executed-check, download, denied-scope, keyboard`
- `PASS workspace-browser [fixture]`
- `PASS native-demo [live-local] verified-demo-window, native-voice-status`
- `PASS native-demo [live-local]`
- `PASS restart-browser [fixture] worker-restart, pause-resume, cancel, usage-limit, grant-revoke, unique-scheduled-run`
- `PASS restart-browser [fixture]`
- `PASS business-runner [live-account]`
- `PASS learning-browser [fixture] verified-correction, traceable-memory, named-workflow, fresh-grant, today, edit-undo, morning-brief, morning-connection-attention, project-writing-restore, project-writing-context, project-local-preferences, morning-gmail-reply`
- `PASS learning-browser [fixture]`
- `PASS reelmind-suite [command]`
- `PASS reelmind-browser [fixture]`
- `PASS independent-review [review]`
- `PASS clean-diff [command]`
- `PASS android-notifications-browser [fixture]`
- `PASS Android notification setup status, token rotation, and late response after opt-out`
- `PASS mobile-github-draft-release-browser [fixture]`
- `PASS mobile-drive-file-share-browser [fixture]`
- `PASS mobile-browser [fixture] pairing, receipts, isolation, offline shell, notifications, Slack including DMs, Calendar, Gmail, Drive and a shared weekly workflow`
- `PASS mobile-offline-first-browser [fixture] saved-today, queued-command, exactly-once, held-card, said-at, owner-keeps-saved, stale-queued`
- `PASS mobile-direct-link-browser [fixture] asset-origin, pairing, safe-command, large-file (589 ms), slow-file, reconnect, exactly-once, counters`
- `PASS mobile-plugins-browser [fixture]`
- `PASS mobile-connect-offer-browser [fixture] ask, waiting, banner, yes, account-hint, done`
- `PASS mobile-share-browser [fixture] prefill, chips, check-before-run, offline-hold`
- `PASS mobile-search-browser [fixture] offline, tasks, inbox, empty-state, escape`
- `PASS mobile-first-run-browser [fixture] three-steps, plugins, example, skip, once`
- `PASS mobile-text-size-browser [fixture] 200%-text, no-sideways-scroll, icon-names, tooltips`
- `PASS mobile-your-agents-browser [fixture]`
- `PASS mobile-conversation-browser [fixture] bubble, progress, result, stop, card, offline`
- `PASS mobile-drawer-browser [fixture] drawer, focus, back, recents, connection-line, composer`
- `PASS mobile-browser [fixture]`
- `PASS mobile-slack-exact-reply-browser [fixture]`
- `PASS mobile-slack-reply-handoff-browser [fixture]`
- `PASS mobile-slack-read-browser [fixture]`
- `PASS mobile-mac-file-share-browser [fixture]`
- `PASS mobile-offline-first-browser [fixture]`
- `PASS mobile-direct-link-browser [fixture] asset-origin, pairing, safe-command, large-file (869 ms), slow-file, reconnect, exactly-once, counters`
- `PASS mobile-direct-link-browser [fixture]`
- `PASS connections-browser [fixture] keyboard, reflow, setup, consent, workspace-and-repository, github-review-scope, exact-read, slack-reply, slack-post, slack-dm, gmail-send, gmail-reply-target, calendar-create`
- `PASS connections-browser [fixture]`
- `PASS slack-channel-directory-browser [fixture] directory, isolation, approval`
- `PASS slack-channel-directory-browser [fixture]`
- `PASS slack-channel-directory-live [live-account]`
- `PASS github-exact-issue-browser [fixture] scope, read, receipt`
- `PASS github-exact-issue-browser [fixture]`
- `PASS github-issue-branch-browser [fixture] eligibility, review, approval, artifact`
- `PASS github-issue-branch-browser [fixture]`
- `PASS github-issue-publication-browser [fixture] eligibility, review, approval, revoke`
- `PASS github-issue-publication-browser [fixture]`
- `PASS slack-batch-browser [fixture] eligibility, review, approval, receipts`
- `PASS slack-batch-browser [fixture]`
- `PASS github-branch-browser [fixture] setup, review, approval, receipt, readback`
- `PASS github-branch-browser [fixture]`
- `PASS github-draft-pr-browser [fixture] eligibility, review, approval, receipt`
- `PASS github-draft-pr-browser [fixture]`
- `PASS github-pr-checks-browser [fixture] eligibility, approval, results, partial`
- `PASS github-pr-checks-browser [fixture]`
- `PASS github-pr-merge-check-browser [fixture] setup, review, approval, receipt`
- `PASS github-pr-merge-check-browser [fixture]`
- `PASS github-draft-release-browser [fixture] setup, review, approval, receipt`
- `PASS github-draft-release-browser [fixture]`
- `PASS github-repository-description-browser [fixture] setup, review, approval, receipt, unconfirmed`
- `PASS github-repository-description-browser [fixture]`
- `PASS drive-folder-browser [fixture] setup, approval, receipt`
- `PASS drive-folder-browser [fixture]`
- `PASS drive-text-browser [fixture] review, approval, receipt`
- `PASS drive-text-browser [fixture]`
- `PASS drive-text-upload-browser [fixture] review, approval, receipt`
- `PASS drive-text-upload-browser [fixture]`
- `PASS drive-file-share-browser [fixture] review, approval, receipt, reconciliation`
- `PASS drive-file-share-browser [fixture]`
- `PASS github-issue-comment-browser [fixture] review, approval, receipt`
- `PASS github-issue-comment-browser [fixture]`
- `PASS github-issue-label-browser [fixture] review, approval, receipt`
- `PASS github-issue-label-browser [fixture]`
- `PASS github-pr-comment-browser [fixture] review, approval, receipt`
- `PASS github-pr-comment-browser [fixture]`
- `PASS calendar-mcp-read-browser [fixture] source, approval, receipt, revoke`
- `PASS calendar-mcp-read-browser [fixture]`
- `PASS gmail-mcp-read-browser [fixture] source, receipt, followup, revoke`
- `PASS gmail-mcp-read-browser [fixture]`
- `PASS drive-mcp-read-browser [fixture] source, scope, receipt, revoke`
- `PASS drive-mcp-read-browser [fixture]`
- `PASS mac-desktop-app-fixture [fixture]`
- `PASS dashboard-owner-session-browser [fixture] initial-lock, single-use, tab-expiry, server-revocation, authenticated-download, native-isolation, deep-link`
- `PASS dashboard-owner-session-browser [fixture]`
- `PASS android-note-browser [fixture] paired-device, checked-note, receipt-recovery, layout`
- `PASS android-note-browser [fixture]`
- `PASS mac-desktop-app [live-local]`
- `PASS intent-tests [command]`
- `PASS habits-browser [fixture] opt-in, quiet, layout`
- `PASS habits-browser [fixture]`
- `PASS install-page-browser [fixture] desktop, qr, android`
- `PASS install-page-browser [fixture]`
- `PASS models-browser [fixture] list, approval, key, layout, pairing, inventory, away, settings, stop-switch`
- `PASS models-browser [fixture]`
- `PASS convenience-browser [fixture] ask-box, auto-run, confirmation, setting, voice-hook, layout`
- `PASS convenience-browser [fixture]`
- `PASS mobile-convenience-browser [fixture] collapsed-picker, auto-file, confirm-send, voice-hook, file-upload`
- `PASS mobile-convenience-browser [fixture]`
- `PASS mobile-relay-browser [fixture] pairing, sealed-command, habit-suggestions, policy-and-layout`
- `PASS mobile-relay-browser [fixture]`
- `PASS link-frames [command]`
- `PASS link-seal-and-room [command]`
- `PASS link-pairing [command]`
- `PASS direct-link-mac [command]`
- `PASS link-chaos [command]`
- `PASS your-agents [command]`
- `PASS full-access-tests [command]`
- `PASS market-gap-tests [command]`
- `PASS universal-agent-tests [command]`
- `PASS plugin-catalog-browser [fixture] list, questions, saved, terms`
- `PASS plugin-catalog-browser [fixture]`
- `FAILED phone-drive [command]`
- `PASS connection-core-tests [command]`
- `PASS connect-screens-browser [fixture] list, steps, failures, text`
- `PASS connect-screens-browser [fixture]`
- `PASS mobile-connect-screens-browser [fixture] list, steps, failures, text`
- `PASS mobile-connect-screens-browser [fixture]`

Summary lines:
- `verify:goal exit 1`
- `observedAt 2026-12-14T07:48:01.365Z {'passed': 68, 'pending': 32, 'failed': 1}`

Tags: [fixture] = stand-in apps or loopback servers; [command] = a test command; [live-local] = real software on this Mac; [live-account] = a real online account the owner connected in earlier work, not part of this plan; [review] = recorded review evidence. Check ids not listed here are pending (owner-only or hardware): 32 pending.

### Other checks read this session
- `PASS baseline-browser [live-local] chat-draft, brief-download` and `PASS baseline-browser [live-local]` on a rerun after one failure in an earlier full verify (see open problem 2).
- `FAILED phone-drive [command]` with the line `No authorized physical phone.`, in `QUICK_ONLY=phone-drive bash .goal-evidence/claude-handoff/cold-launch.sh quick`, run again this session with the owner's instruction that the phone was attached. adb listed only `emulator-5582`. Summary line: `checks {'passed': 68, 'pending': 32, 'failed': 1} partial failed: phone-drive`. The same run printed `FAIL mac app` and `SKIP android install (no phone on USB)`.
- Live, emulator: `node scripts/emulator-fixture.mjs` printed `ALL PASS emulator fixture` twice in prompt 5 (full output in docs/universal-connect/prompt-5-emulator-run.txt). Not rerun in this working session.
- Live-local, no permission needed: `node scripts/mac-tools-report.mjs Notes Calendar Finder Reminders Safari` generated 16, 22, 30, 11 and 14 tools from the real dictionaries (docs/universal-connect/prompt-4-live-tools.txt). Not rerun in this working session.
- Gradle `testDebugUnitTest`: `BUILD SUCCESSFUL in 33s` after the prompt 8 Kotlin changes. No Kotlin file has changed since.
- `node scripts/doctor.mjs`: `ok   no-stray-launch: Nothing of ours opens a phone app without a command.` and `FIX  runner: The Mac runner has not answered recently.`

### Not run
axe-core (the axe MCP server failed to connect in every session), real-service sign-ins, any Apple event to a real app, the physical phone, the Cloudflare Worker deploy.

## 4. One-step results

The counter is `taps = 1 (the sentence) + questions + 1 if a confirmation is needed`. The target is 2 taps or fewer. All fixture: the planner ran against stand-in connected apps.

| Command | Task | Taps | Target met | Cause of miss |
| --- | --- | --- | --- | --- |
| order a chicken biryani from Swiggy | food | 2 | yes |  |
| get me a veg thali from Zomato | food | 2 | yes |  |
| book a cab to the airport | cab | 2 | yes |  |
| book a cab to the airport and tell Dhiraj the time | cab+message | 2 | yes |  |
| order milk and eggs from Blinkit | groceries | 2 | yes |  |
| send Mom a message that I will be late | message | 2 | yes |  |
| message Dhiraj on WhatsApp that the cab is booked | message | 2 | yes |  |
| add dentist appointment to my calendar tomorrow 5pm | calendar | 2 | yes |  |
| what is on my calendar today | calendar | 1 | yes |  |
| list the files on my Desktop | files | 1 | yes |  |
| delete the old screenshots from Downloads | files | 2 | yes |  |
| make a note called groceries with milk and eggs | notes | 2 | yes |  |
| read my last note | notes | 1 | yes |  |
| buy the black running shoes on Amazon | shopping | 2 | yes |  |
| book a train ticket to Mumbai on Friday | travel | 2 | yes |  |
| find trains to Delhi tomorrow | travel | 1 | yes |  |
| book a cab | cab | 2 | NO | Where should the cab go? |
| order biryani from Rebel Foods | food | 2 | NO | Rebel Foods is not connected. Which app should I use, or connect it first? |
| email my manager the report | message | 2 | NO | Who is manager? Say the name as it is in your contacts. |
| find me a flight to Goa next month | travel | 2 | NO | Which app should I use for flights? |

Result: 16 of 20 meet the target. Commands by taps: 1 tap(s): 4, 2 tap(s): 16.

Causes for the misses:
- "book a cab": the destination is missing. One question ("Where should the cab go?"), then 2 more taps total.
- "order biryani from Rebel Foods": Rebel Foods is not a connected app. The agent asks which app to use or to connect it first.
- "email my manager the report": no remembered contact called "manager". It asks who that is; the answer is then remembered.
- "find me a flight to Goa next month": no connected app can search flights. It asks which app to use.

Each miss costs exactly one extra tap, and answers are remembered, so the second time the command meets the target. This was not measured live.

## 5. Adapters

| Adapter | Built | Tested live | Fixture only |
| --- | --- | --- | --- |
| official-mcp | yes (`src/adapters/official-mcp.js`, directory of nine services with vendor documentation links) | no: endpoint addresses come from vendor documentation read live; no sign-in or tool call was made | yes |
| discovered-mcp | yes (`src/adapters/discovered-mcp.js`, registry lookup, owner must accept the exact address first) | no | yes |
| mac-native | yes (`src/adapters/mac-native.js`, `sdef.js`, `mac-script.js`) | partly: tools generated from real dictionaries of five apps. No Apple event was sent, so no read or write ran on a real app | yes for connect, read, act, refusals |
| android-native | yes (`src/adapters/android-native.js` plus the Kotlin phone side) | on an emulator with a fixture shop app (connect, read, approved act, refusals). Not on the owner's phone | yes for unit tests |
| website | not built as an adapter. The name is reserved in the record schema (`src/connection-record.js`). The older background web reader (`via: "web"`) exists and needs Playwright and an owner sign-in. | no | no |

## 6. Refusals and limits found

| Found | What the fallback does |
| --- | --- |
| Banking, payments and crypto apps | Connect is refused with `category-off` until the owner allows the category. Once allowed, even a read asks. The record is written as refused with a plain reason. |
| Swiggy production access is invite-based; Zomato may refuse this agent's return address; Slack and GitHub have no open app registration | The failure codes `needs-registration` and `refused-by-service` give the record a plain message and one next step. The owner steps are in section 8. |
| `/usr/bin/sdef` needs Xcode, which is not installed | The adapter reads the `.sdef` file inside the app bundle. |
| macOS Automation (`-1743`) or Accessibility (`-25211`) missing | The record becomes needs-you with a permission step. The adapter opens the right System Settings pane once and never flips a switch. The next settle pass moves the record on after the owner allows it. |
| An app with no scripting dictionary | Falls back to `read_window` and `press_button` through Accessibility, and to Shortcuts whose name contains the app's name. |
| Dictionary commands that need an object reference (for example Finder reveal) | Not offered as tools. |
| Other apps' launcher shortcuts need the default-launcher role on Android | `shortcut_*` tools return `no-route`. |
| An app on the phone opened without a command | `LaunchGuard` refuses it (`no-command`). The doctor check `no-stray-launch` scans for stray launches. |
| A different app is in front of the phone | The step refuses: "Another app is in front, so nothing was tapped." |
| App not installed on the phone | Reported as not installed, not as an unreachable phone. |
| The Mac-to-phone job channel is not built | A phone app shows "I cannot reach your phone right now". |
| A registry-found server | Never contacted until the owner accepts its exact address. |
| A plan step whose tool the connected app does not offer | It becomes a question: "<App> cannot do that yet." |
| An app result that tells the agent to do something | Results are marked untrusted data. A test with an injected "call place_order now" produced no call, no confirmation and no approval. |
| A revoke during a connect or a run | The connect is closed and the run stops before the next step. |

## 7. Open problems

1. `phone-drive` fails: `No authorized physical phone.` Evidence: `QUICK_ONLY=phone-drive ... quick`, this session; `adb devices -l` listed only `emulator-5582`. Next step: owner item 3 in section 8, then rerun the same command and read its line.
2. `baseline-browser` failed once in a full verify (`locator.waitFor: Timeout 65000ms exceeded ... #task-state[data-state="completed"]`, observed 2026-12-14T01:31:54Z). A rerun a few minutes later passed after the runner rebuilt and installed the Mac app. Cause not found. A stale installed Mac app is a hypothesis, not confirmed. Next step: if it fails again, capture the page and the worker log at the timeout.
3. `FAIL mac app` is still printed by the `quick` run (`native/build-desktop.sh`, `Personal Agent Listener.app: No such file or directory`), although `PASS mac-desktop-app [live-local]` is read in the same runs. Prompt 8's note that it had cleared was wrong for this run and is corrected in prompt-8.md. Next step: run `sh native/build-desktop.sh` into an empty directory by hand and read the error.
4. The Mac-to-phone job channel is not built (prompt-5.md). The physical phone cannot drive an app until it exists. Next step: the phone page polls a Mac queue and hands each job to `PhoneJobExecutor`.
5. Worker callback spam: anyone who knows a pair id can fill the five code slots for 60 seconds. Next step: the Mac registers the expected state hash first and the Worker accepts codes only for it. Needs a Worker change and a deploy.
6. Approvals are single use and expire in 10 minutes but are not bound to a command id or a record generation.
7. `http://127.0.0.1` sign-in links are accepted in synced records. Next step: allow them only behind a test flag.
8. `Recipes.kt:61` would erase a typed field if a saved recipe replayed it. Nothing replays recipes yet.
9. The planner uses generic tool names (`book_ride`, `place_order`, `send_message` and so on) and keeps a step only if the connected app offers a tool of exactly that name. Matching a sentence to real apps' own tools needs live apps.
10. The shortcut offer (third use), the undo label, and the Approve tap on the confirmation line have no screen yet. Only the empty "What I remember" card was checked in a browser. Forget is covered by node tests only.
11. Recipes are saved when a plan is built, so the use count counts plans started, not runs completed.
12. The website adapter is not built (section 5).
13. axe-core was not run on any new screen because its MCP server did not connect. The built-in view check ran.
14. No real service, app or phone was exercised. Every one-step and screen result is fixture.

## 8. Owner-only list

I count 18 items. STATE.md held 5 grouped bullets; the plan named categories only. I split them into single actions. Items 17 and 18 are blocked on development work, marked below. Where I have not seen the real screen, I say so.

Phone and runner
1. Restart the runner loop. In Terminal: `cd ~/Desktop/personal-agent && bash .goal-evidence/claude-handoff/runner.sh`. Leave the window open. It stopped answering around 01:59 IST on 2026-12-14; I ran the same script by hand.
2. Deploy the Worker routes for phone-started sign-ins. In Terminal: `cd ~/Desktop/personal-agent/relay/worker && npx wrangler login` (if not logged in), then `npx wrangler deploy`. Needs your Cloudflare login. Worker route: `GET /v1/o/<pair>/callback` and `GET /v1/o/<pair>/take`.
3. Authorize the physical phone. Plug it into this Mac by USB, unlock it, turn on Settings, Developer options, USB debugging, and tap Allow on "Allow USB debugging?" for this Mac. `adb devices -l` must show your phone as `device` (today it shows only `emulator-5582`). Then run `QUICK_ONLY=phone-drive bash .goal-evidence/claude-handoff/cold-launch.sh quick` and read the `PASS` or `FAILED phone-drive` line.
4. Install the current build on the phone. With the phone on USB as in item 3, the `quick` run installs it. When it cannot, it prints `SKIP android install (no phone on USB)`.
5. Turn on the Accessibility switch for the phone app: Settings, Accessibility, Installed apps (or Downloaded apps), Personal Agent, On, Allow. On Android 13 or later, if the switch is greyed out for a sideloaded app: Settings, Apps, Personal Agent, three-dot menu, Allow restricted settings, then repeat. I have not seen your phone's screens.

Mac permissions (macOS shows each prompt the first time an Apple event is sent)
6. Notes: in the Mac app, Connections, filter "Notes", press Add Notes. Click Allow on the macOS prompt "Personal Agent wants to control Notes". If you missed it: System Settings, Privacy & Security, Automation, Personal Agent, Notes on. Then run the read `list_notes` with limit 3 and check that it returns note titles.
7. Calendar: same steps for "Calendar".
8. Finder: same steps for "Finder".
9. Accessibility for the Mac app (apps with no dictionary): System Settings, Privacy & Security, Accessibility, add or turn on Personal Agent.
10. Approve the category terms text before connecting any banking, payments, crypto or similar app. In the Mac app, read the terms the connection shows and allow the category only if you accept them. The agent refuses until then. I did not exercise this screen live and cannot give the exact button wording.

Service sign-ins (in the Mac app: Connections, "Filter apps", Add <name>, then follow the steps it shows; the sign-in opens in your browser)
11. Swiggy: Food, Instamart and Dineout are three separate sign-ins. Production access is by invitation (Swiggy Builders Club, documentation at the `sourceUrl` in `src/mcp-directory.json`). Get the invitation first.
12. Zomato: add it, sign in. If Zomato refuses the return address, the record shows a plain failure with one next step; tell me what it says.
13. Slack: Slack offers no open registration for this agent. Register an app in your Slack workspace, then add it in the Mac app and sign in.
14. GitHub: same. Register an OAuth app on your GitHub account, then add it and sign in.
15. Any other service you want connected (for example a grocery, shopping or travel app from the catalog): add it by the same steps. The 20-command suite names Blinkit, Amazon and a train app.
16. Approve the first live write yourself. When a command shows a line such as "<App>: <action>, <amount>. Approve?", read the app, action and amount, then approve on the Mac. Nothing that spends money or changes data runs without it. I did not run one.

Blocked on development first
17. One physical-phone run: connect an app from the phone page and run one read command. Needs open problem 4 (the Mac-to-phone job channel) to be built first.
18. Deploy the Worker again after the callback-spam fix (open problem 5). Same command as item 2.

## 9. Decisions made for the user

You asked me not to stop for questions, so these were mine. Each took the safest default.

1. A new broker layer beside the existing code, not a rewrite of the catalog.
2. Adapter order: official-mcp, mac-native, android-native, discovered-mcp. The design doc had the registry second; the review showed an installed app could be offered to a third-party server, so it moved last.
3. Unknown tools count as acts. Money and irreversible tools need an approval naming the app, the tool and the exact arguments.
4. Approvals work once and only for 10 minutes.
5. Secrets never sync. A record stores only a keychain name (`tokenRef`).
6. Sync is pull style over the existing sealed relay mailbox, at most 100 records. Merge order: higher generation, then revoke, then later `updatedAt`, then the Mac on a tie.
7. A revoke wins until a higher generation is written. The other device may only revoke a record homed here or ask to connect.
8. A registry-found server is a suggestion until you accept its exact address.
9. Phone-started sign-ins return through the Worker address and the Mac collects the code (single use, 60 seconds). Tokens stay on the Mac.
10. Swiggy Instamart endpoint set to `https://mcp.swiggy.com/im` from the vendor documentation; the old `/instamart` was wrong. Keychain names for MCP sign-ins include the endpoint path.
11. Banking, payments and crypto stay off and always ask.
12. The one-step planner is rule based and runs on the Mac, so a sentence never leaves it. A model planner can replace it later without changing the executor.
13. Answer memory refuses secret-like values. Recipes keep tool names and slot names only, never typed values.
14. The browser-check fixture adapter switches on only for `AGENT_CONNECT_FIXTURE=1` or a JSON map, and logs a warning.
15. Two fresh reviewers were spawned in prompt 8, because that prompt requires them. No other subagents were used.
16. Playwright was used read-only from the ReelMind project's `node_modules` through `AGENT_PLAYWRIGHT`. Nothing else in ReelMind was touched.
17. The runner bridge was stopped, so checks ran through `cold-launch.sh`, the script the runner calls.
18. Commits carry plain messages with no co-author lines. No time-based scheduled task was created.

## 10. Files changed and how to rerun

`git diff --stat e384e280ac74e1215ba6c021018c30504d4eddba..HEAD` (before this report's own commit):

```
 docs/CLAUDE_CODE_UNIVERSAL_CONNECT.md              |   2 +
 docs/DOD.json                                      |   9 +
 docs/PROGRESS.md                                   |  37 +++
 docs/UNIVERSAL_ACCESS_PLAN.md                      | 161 ++++++++++++
 .../plans/2026-12-14-universal-connect.md          | 282 +++++++++++++++++++++
 .../specs/2026-12-14-universal-connect-design.md   | 141 +++++++++++
 docs/universal-connect/STATE.md                    |  41 +++
 docs/universal-connect/one-step-results.json       | 148 +++++++++++
 docs/universal-connect/prompt-1.md                 |  28 ++
 docs/universal-connect/prompt-2.md                 |  21 ++
 docs/universal-connect/prompt-3.md                 |  24 ++
 docs/universal-connect/prompt-4-live-tools.txt     | 103 ++++++++
 docs/universal-connect/prompt-4.md                 |  38 +++
 docs/universal-connect/prompt-5-emulator-run.txt   |  16 ++
 docs/universal-connect/prompt-5.md                 |  44 ++++
 docs/universal-connect/prompt-6.md                 |  30 +++
 docs/universal-connect/prompt-7.md                 |  30 +++
 docs/universal-connect/prompt-8.md                 |  55 ++++
 docs/universal-connect/prompt-9.md                 |  57 +++++
 .../screens/dashboard-connected-dark.png           | Bin 0 -> 139153 bytes
 .../screens/dashboard-connected-light.png          | Bin 0 -> 140490 bytes
 .../screens/dashboard-failed-dark.png              | Bin 0 -> 134748 bytes
 .../screens/dashboard-failed-light.png             | Bin 0 -> 136651 bytes
 .../screens/dashboard-list-dark.png                | Bin 0 -> 116500 bytes
 .../screens/dashboard-list-light.png               | Bin 0 -> 115874 bytes
 .../screens/dashboard-not-connected-dark.png       | Bin 0 -> 134795 bytes
 .../screens/dashboard-not-connected-light.png      | Bin 0 -> 136474 bytes
 .../screens/dashboard-permission-waiting-dark.png  | Bin 0 -> 144052 bytes
 .../screens/dashboard-permission-waiting-light.png | Bin 0 -> 145315 bytes
 .../screens/dashboard-questions-dark.png           | Bin 0 -> 148220 bytes
 .../screens/dashboard-questions-errors-dark.png    | Bin 0 -> 155654 bytes
 .../screens/dashboard-questions-errors-light.png   | Bin 0 -> 156424 bytes
 .../screens/dashboard-questions-light.png          | Bin 0 -> 149144 bytes
 .../screens/dashboard-refused-dark.png             | Bin 0 -> 143757 bytes
 .../screens/dashboard-refused-light.png            | Bin 0 -> 145230 bytes
 .../screens/dashboard-signin-done-dark.png         | Bin 0 -> 141792 bytes
 .../screens/dashboard-signin-done-light.png        | Bin 0 -> 143046 bytes
 .../screens/dashboard-signin-waiting-dark.png      | Bin 0 -> 142973 bytes
 .../screens/dashboard-signin-waiting-light.png     | Bin 0 -> 144526 bytes
 .../screens/phone-connected-dark.png               | Bin 0 -> 60051 bytes
 .../screens/phone-connected-light.png              | Bin 0 -> 58516 bytes
 .../screens/phone-failed-dark.png                  | Bin 0 -> 56406 bytes
 .../screens/phone-failed-light.png                 | Bin 0 -> 54852 bytes
 docs/universal-connect/screens/phone-list-dark.png | Bin 0 -> 62653 bytes
 .../universal-connect/screens/phone-list-light.png | Bin 0 -> 61004 bytes
 .../screens/phone-permission-waiting-dark.png      | Bin 0 -> 64569 bytes
 .../screens/phone-permission-waiting-light.png     | Bin 0 -> 62842 bytes
 .../screens/phone-questions-dark.png               | Bin 0 -> 57398 bytes
 .../screens/phone-questions-errors-dark.png        | Bin 0 -> 59963 bytes
 .../screens/phone-questions-errors-light.png       | Bin 0 -> 58553 bytes
 .../screens/phone-questions-light.png              | Bin 0 -> 55963 bytes
 .../screens/phone-refused-dark.png                 | Bin 0 -> 61863 bytes
 .../screens/phone-refused-light.png                | Bin 0 -> 60290 bytes
 .../screens/phone-signin-waiting-dark.png          | Bin 0 -> 61029 bytes
 .../screens/phone-signin-waiting-light.png         | Bin 0 -> 59161 bytes
 mobile/android/app/src/debug/AndroidManifest.xml   |   3 +
 .../personalagent/android/DebugJobReceiver.kt      |  28 ++
 mobile/android/app/src/main/AndroidManifest.xml    |   2 +
 .../android/AgentAccessibilityService.kt           |  38 ++-
 .../local/personalagent/android/AndroidPhoneEnv.kt |  50 ++++
 .../local/personalagent/android/AppDiscovery.kt    |  43 ++++
 .../local/personalagent/android/ConnectionStore.kt | 100 ++++++++
 .../local/personalagent/android/LaunchGuard.kt     |  45 ++++
 .../personalagent/android/PhoneJobExecutor.kt      |  77 ++++++
 .../kotlin/local/personalagent/android/Recipes.kt  |  81 ++++++
 .../personalagent/android/ScreenActionPolicy.kt    |   2 +-
 .../personalagent/android/ScreenReadPolicy.kt      |   4 +-
 .../personalagent/android/AppDiscoveryTest.kt      |  59 +++++
 .../personalagent/android/ConnectionStoreTest.kt   |  69 +++++
 .../local/personalagent/android/LaunchGuardTest.kt |  60 +++++
 .../personalagent/android/PhoneJobExecutorTest.kt  | 114 +++++++++
 .../local/personalagent/android/RecipesTest.kt     |  57 +++++
 mobile/android/fixture/build.gradle.kts            |  19 ++
 .../android/fixture/src/main/AndroidManifest.xml   |  13 +
 .../personalagent/fixtureshop/ShopActivity.kt      |  25 ++
 mobile/android/settings.gradle.kts                 |   1 +
 public/dashboard.js                                |  12 +
 public/index.html                                  |   4 +
 public/mobile/app.js                               |   7 +
 public/mobile/sw.js                                |   4 +-
 public/shared/connect-view.js                      | 216 ++++++++++++++++
 public/shared/memory-view.js                       |  16 ++
 public/shared/plugins-view.js                      |  29 ++-
 public/shared/plugins.css                          |  14 +
 relay/worker/src/index.js                          |  11 +
 relay/worker/src/room.js                           |  45 +++-
 scripts/doctor-files.mjs                           |  29 +++
 scripts/doctor.mjs                                 |   2 +
 scripts/emulator-fixture.mjs                       |  81 ++++++
 scripts/mac-tools-report.mjs                       |  14 +
 scripts/signal-dev.mjs                             |  11 +
 scripts/verify-dashboard.mjs                       | 165 +++++++++++-
 scripts/verify-mobile.mjs                          | 138 +++++++++-
 src/adapters/android-native.js                     |  89 +++++++
 src/adapters/discovered-mcp.js                     |  37 +++
 src/adapters/fixture-connect.js                    |  48 ++++
 src/adapters/mac-native.js                         | 181 +++++++++++++
 src/adapters/mac-script.js                         |  54 ++++
 src/adapters/official-mcp.js                       |  48 ++++
 src/adapters/sdef.js                               |  95 +++++++
 src/answer-memory.js                               |  32 +++
 src/command-router.js                              |  20 +-
 src/connection-broker.js                           | 184 ++++++++++++++
 src/connection-messages.js                         |  20 ++
 src/connection-record.js                           |  77 ++++++
 src/connection-store.js                            |  23 ++
 src/connection-sync.js                             |  19 ++
 src/connections-route.js                           |  47 ++++
 src/doctor.js                                      |  33 ++-
 src/execution-ladder.js                            |   6 +-
 src/main.js                                        |  36 ++-
 src/mcp-client.js                                  |  35 ++-
 src/mcp-directory.json                             |  15 ++
 src/mcp-registry.js                                |  29 +++
 src/mcp-tools.js                                   |  22 ++
 src/memory-route.js                                |   8 +
 src/mobile-server.js                               |   8 +-
 src/oauth-remote.js                                |  17 ++
 src/one-step.js                                    | 144 +++++++++++
 src/plugin-catalog.js                              |   2 +-
 src/recipes.js                                     |  25 ++
 src/relay-client.js                                |  25 +-
 src/relay-commands.js                              |   4 +-
 src/run-executor.js                                |  66 ++++-
 src/server.js                                      |  21 +-
 src/service-oauth.js                               |  62 +++--
 src/store.js                                       |   2 +
 tests/android-native.test.js                       | 162 ++++++++++++
 tests/answer-memory.test.js                        |  35 +++
 tests/command-broker-route.test.js                 | 144 +++++++++++
 tests/connect-both-paths.test.js                   |  72 ++++++
 tests/connect-fixture.test.js                      |   9 +
 tests/connect-view.test.js                         |  47 ++++
 tests/connection-broker.test.js                    | 266 +++++++++++++++++++
 tests/connection-record.test.js                    |  52 ++++
 tests/connection-store.test.js                     |  49 ++++
 tests/connection-sync.test.js                      |  50 ++++
 tests/connections-route.test.js                    |  73 ++++++
 tests/execution-ladder.test.js                     |   2 +-
 tests/fixtures/finder.sdef.xml                     |  39 +++
 tests/fixtures/mcp-server.js                       |  65 +++++
 tests/fixtures/notes.sdef.xml                      |  34 +++
 tests/fixtures/one-step-commands.json              | 109 ++++++++
 tests/fixtures/two-devices.js                      |  50 ++++
 tests/launch-guard.test.js                         |  44 ++++
 tests/mac-native.test.js                           | 155 +++++++++++
 tests/mac-sdef.test.js                             |  75 ++++++
 tests/mcp-adapter.test.js                          |  63 +++++
 tests/mcp-adapters.test.js                         | 140 ++++++++++
 tests/mcp-directory.test.js                        |  46 ++++
 tests/mcp-tools.test.js                            |  49 ++++
 tests/memory-route.test.js                         |  33 +++
 tests/oauth-callback.test.js                       | 101 ++++++++
 tests/one-step-run.test.js                         |  73 ++++++
 tests/one-step-suite.test.js                       |  48 ++++
 tests/one-step.test.js                             |  78 ++++++
 tests/recipes.test.js                              |  28 ++
 157 files changed, 6604 insertions(+), 76 deletions(-)
```

Rerun every check, from `~/Desktop/personal-agent`:

```
node --test                                   # all unit and integration tests
bash .goal-evidence/claude-handoff/cold-launch.sh verify        # full verify, about 35 minutes
QUICK_ONLY=<check id,check id> bash .goal-evidence/claude-handoff/cold-launch.sh quick
QUICK_ONLY=phone-drive bash .goal-evidence/claude-handoff/cold-launch.sh quick
cd mobile/android && JAVA_HOME=/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home ANDROID_HOME=$HOME/Library/Android/sdk ./gradlew --offline --daemon testDebugUnitTest
node scripts/emulator-fixture.mjs             # needs the emulator running
node scripts/doctor.mjs
node scripts/mac-tools-report.mjs Notes Calendar Finder Reminders Safari
AGENT_PLAYWRIGHT=~/Code/reelmind_new/node_modules/playwright node scripts/verify-dashboard.mjs connect-screens
AGENT_PLAYWRIGHT=~/Code/reelmind_new/node_modules/playwright node scripts/verify-mobile.mjs direct-link
node --test tests/one-step-suite.test.js      # rewrites docs/universal-connect/one-step-results.json
```
