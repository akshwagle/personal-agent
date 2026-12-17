# Personal Agent task register

**Approved. Implementation in progress.** This is the status register for the [detailed implementation plan](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md). It reconciles the [original execution checklist](PERSONAL_AGENT_EXECUTION_PLAN.md), [progress log](PROGRESS.md), [definition of done](DOD.json), [Full Access plan](superpowers/plans/2026-12-08-full-access.md), and [December 8 audit](../.goal-evidence/reverify-2026-12-08.HTCgzL/AUDIT.md).

**Baseline** · `reliability-2026-12` at `8ea62e5`. The December 8 aggregate recorded **60 passed, 31 pending, zero failed, and 1 of 14 gates fully verified**. Some passes use earlier live or review records. The December 8 Android emulator probe exposed the startup fault resolved in T01. [Original aggregate](../.goal-evidence/reverify-2026-12-08.HTCgzL/goal-status.json) · [Original Android diagnostic](../.goal-evidence/reverify-2026-12-08.HTCgzL/android-native-emulator-reverify.json)

## Done at the stated scope

A checked item records what was delivered or observed. The scope label governs what the result proves.

| Area | Completed work and evidence scope |
| --- | --- |
| Local worker and dashboard | SQLite queue and receipts, scoped file creation and updates, checked downloads, task controls, inventory, editable profile, and task-grant revocation. Fresh local and browser evidence. |
| Models | Designated ChatGPT Business binding and previously observed live start, progress, interruption and resumption. Explicit local Ollama and controlled cloud model selection. Local fixtures for usage limits and restart. |
| Mac and Android apps | Installable Mac app, signed Android build, earlier Android HTTPS emulator results, signed Mac fixture with cold launch and restart, Mac owner-ticket authentication, app and service readiness probes. Earlier installed Mac live receipt and Android debug QR pairing are retained with their own build identity. |
| Mobile transport and approvals | Deployed signaling Worker and owner key recorded. Direct link, reconnect, offline shell and queue, exact approval, scoped device grants, durable receipts, checked Mac-file delivery, and repeat protection in local fixtures. |
| Mac availability and voice | AC idle sleep setting observed, power helper installed and enabled at 10% at audit time, Mac listener installed, and Mac and Android background voice code exists. Local or emulator evidence covers the UI and selected voice paths. |
| Gmail and Google | Historical bounded OAuth reads for Gmail, Calendar, Drive and Contacts. Scoped Google Workspace read fixtures, Gmail exact send and reply, Calendar exact create, and selected Drive folder, text upload, replacement and Viewer-share fixtures. Calendar reschedule and cancellation and Contacts write adapters have isolated fixture coverage. |
| Slack | Reader links recorded for both approved workspaces. Channel directory observed live. Narrow reads, thread replies, public posts, existing one-to-one DMs, ordered batches, one-tap exact reply and Mac-to-phone draft handoff covered by fixtures. |
| GitHub | Account-owner reader and an earlier scoped live ReelMind read. Exact issue read, local single-file branch, publication, draft PR, check inspection, issue and PR comments, labels, draft release, description update and read-only merge verification covered by fixtures. |
| Personalization | ReelMind, School and Personal profiles, editable preferences and examples, evidence-based learning, quiet hours, suggestions, morning-brief source selection and recurring workflow revision checks. Fixture evidence includes scoped follow-ups, undo, export and replay. |
| ReelMind | Isolated real sender and receiver across both dashboards. Two reports at one pinned revision, reject-zero, approve-one, duplicate-safe delivery, stale rejection and checked output. Twelve focused database checks plus the full ReelMind test suite passed. |
| Full Access groundwork | Standing-grant store and panel, bounded file lookup, initial Google Cloud listing tools, bounded installed-app discovery, shared reachability classifier, transcript repair, custom agents by URL or local manifest, and hosted MCP OAuth helper tests. Integration gaps are listed below. |
| UI spacing and focus | Mac dashboard card rhythm, alignment and pointer outlines cleaned up. Android task, review, Inbox and Settings spacing normalized and blue tap flash removed. Warm keyboard focus retained. Signed Mac fixture and Android touch-browser checks passed. Final physical UI acceptance remains in T17. [Mac UI checks](../.goal-evidence/ui-polish-2026-12-09/desktop-after.json) · [Mac app fixture](../.goal-evidence/ui-polish-2026-12-09/mac-desktop-app-fixture.json) · [Android fixture](../.goal-evidence/ui-polish-2026-12-09/mobile-drawer-browser.json) |

### All recorded passing gate checks

<!-- completed-checks:start -->
| Gate | Passing check IDs |
| --- | --- |
| G1-baseline | `agent-tests`, `baseline-browser`, `inventory-browser` |
| G2-independent-work | `workspace-browser`, `native-demo` |
| G3-durability | `restart-browser`, `business-runner` |
| G4-learning | `learning-browser` |
| G5-reelmind | `reelmind-suite`, `reelmind-browser` |
| G6-final-review | `independent-review`, `clean-diff` |
| G7-mobile-release | `mobile-browser`, `mobile-github-draft-release-browser`, `mobile-drive-file-share-browser`, `mobile-slack-exact-reply-browser`, `mobile-slack-reply-handoff-browser`, `mobile-slack-read-browser`, `mobile-mac-file-share-browser`, `mobile-offline-first-browser`, `mobile-direct-link-browser` |
| G8-app-connections | `connections-browser`, `slack-channel-directory-browser`, `slack-channel-directory-live`, `github-exact-issue-browser`, `github-issue-branch-browser`, `github-issue-publication-browser`, `slack-batch-browser`, `github-branch-browser`, `github-draft-pr-browser`, `github-pr-checks-browser`, `github-pr-merge-check-browser`, `github-draft-release-browser`, `github-repository-description-browser`, `drive-folder-browser`, `drive-text-browser`, `drive-text-upload-browser`, `drive-file-share-browser`, `github-issue-comment-browser`, `github-issue-label-browser`, `github-pr-comment-browser`, `calendar-mcp-read-browser`, `gmail-mcp-read-browser`, `drive-mcp-read-browser` |
| G9-provider-writes | — |
| G10-personal-workflows | — |
| G11-installable-apps | `mac-desktop-app-fixture`, `dashboard-owner-session-browser`, `mac-desktop-app`, `android-native-fixture`, `android-native-route-recovery` |
| G12-convenience | `intent-tests`, `habits-browser`, `install-page-browser`, `models-browser`, `convenience-browser`, `mobile-convenience-browser`, `mobile-relay-browser` |
| G13-direct-link | `link-frames`, `link-seal-and-room`, `link-pairing`, `direct-link-mac`, `link-chaos`, `your-agents` |
| G14-full-access | `full-access-tests` |
<!-- completed-checks:end -->

## Remaining required work

The conditions in the plan are the acceptance criteria for these tasks. **Local** means a change or isolated check can proceed after plan approval. **Owner** means live verification also requires the listed account, device, permission or exact action. A task can advance locally while its owner check waits.

### Implementation tracker

Checked boxes refer to the specific result named on the line. A checked fixture closes that fixture condition. The [progress log](PROGRESS.md) records what ran and in which environment.

**Plan progress · 1 of 20 tasks complete, 16 in progress, 3 planned.** Three of the 31 checks open in the December 8 baseline have passing evidence. The current [owner checklist](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#final-owner-checks) tracks the work that needs your accounts or devices.

| Status | Tasks |
| --- | --- |
| **Complete** | **T01** |
| **In progress** | T00, T02–T05, T07–T14, T17–T19 |
| **Planned with local work or owner evidence remaining** | T06, T15–T16 |

- [x] **T01 · Android startup and native fixture complete.** The signed app loaded every required shell asset, accepted a current pairing code, refused an expired one, recovered a command after a route outage and kept the same checked receipt after relaunch. Android downloaded the same bytes the Mac wrote. Revocation returned the phone to pairing. First visible paint was 1.50 seconds on a fresh emulator launch and 0.52 seconds on relaunch. [Native app](../.goal-evidence/implementation-2026-12-09/android-native-fixture.json) · [Route recovery](../.goal-evidence/implementation-2026-12-09/android-native-route-recovery.json)
- [x] **T02 · Durable review and revocation fixtures.** Review-only outbox entries survive reload. Paired-device routes recheck access after asynchronous work. Failed SQLite commits preserve pending Slack reviews, completed revocation cancels eligible phone delivery, and revoked phone inventory is removed.
- [x] **T02 · Android vault fixtures.** One storage edit commits a replacement or Forget. Simulated failures preserve the current pairing. Successful replacement and Forget fence old credentials, pending voice work and counters. Relaunch and revocation also passed in the native fixture. The physical phone repeat remains open.
- [x] **T02 · Direct-link browser fixture.** A saved legacy browser pairing migrates the device credential and counters in one vault request. The phone reconnects after a dropped response and receives the existing task receipt. [Fixture](../.goal-evidence/implementation-2026-12-09/mobile-direct-link-browser.json)
- [x] **T02/T04 · Durable Android voice review.** Native and phone shell storage preserve the full review across the handoff. The browser fixture denied a different device, kept the original time and zone, recovered after reload and prevented a late retry from reopening a dismissed draft. [Fixture](../.goal-evidence/pending-implementation/mobile-convenience-browser.json)
- [x] **T03 · Local standing-read boundary.** Exact source grants, folder root identity, Google Cloud account and project selectors, a local worker receipt, and a stable request ID passed local checks. Phone permissions and live source checks remain open.
- [x] **T03 · Exact Slack and GitHub standing reads on the Mac.** The owner adds an authorized Slack channel or GitHub repository, and the worker pins workspace/channel or repository ID. The route exercised one read for each, rejected other targets, and denied a queued task when access changed. The broader phone scope and real access checks remain open. [Route tests](../.goal-evidence/pending-implementation/device-and-standing-routes.log)
- [x] **T04 · Stop across worker restarts.** The worker starts paused from its saved stop setting and releases held work after Resume.
- [x] **T04 · Android voice review.** Native tests cover exact short approvals and full review for long or ambiguous speech. The phone browser fixture preserves the full oversized transcript for editing, keeps the original capture time and displays both Calendar times in the selected zone.
- [x] **T04 · Runner evidence.** Task explanations distinguish a recorded Business turn, an attempted cloud request, a connected app action and a selected runner still waiting to dispatch. Revoking a cloud grant during the credential read prevented the request in the fixture. [Model and explanation tests](../.goal-evidence/implementation-2026-12-09/model-provenance.log)
- [x] **T04 · Live ChatGPT Business check.** The configured workspace accepted a harmless task, reported progress, interrupted on request, and resumed the same thread. [Live runner evidence](../.goal-evidence/pending-implementation/business-runner.json)
- [x] **T05 · Legacy mailbox recovery fixture.** Pair-scoped journal, replay after a lost response or ACK and persisted task identity passed isolated checks.
- [x] **T05 · Reachability and phone-to-Mac transfer fixtures.** Presence requires a response from the paired peer. A 50 MiB upload resumed across a store restart and produced one private Mac file verified against the exact SHA-256. The browser recovered a lost chunk response after reload. The physical cross-network transfer remains open. [Transfer tests](../.goal-evidence/pending-implementation/phone-transfer-tests.log) · [Browser fixture](../.goal-evidence/pending-implementation/mobile-convenience-browser.json) · [Direct-link fixture](../.goal-evidence/pending-implementation/mobile-direct-link-browser.json)
- [x] **T05 · Signed emulator picker.** Android’s own document picker selected a 230,000-byte file and the encrypted paired link transferred it into one checked Mac task. Its bytes matched the fixture input exactly. [Native proof](../.goal-evidence/pending-implementation/native-android-file-picker.json)
- [x] **T05 · Legacy mailbox persistence and interrupted transfer in Chromium.** The isolated self-hosted relay passes its persistence tests and the 50 MiB upload resumed over a real paired data channel after the first committed chunk. Both ends showed one checked receipt. The legacy deployment migration and physical cellular repeat remain open. [Relay tests](../.goal-evidence/pending-implementation/relay-persistence.log) · [Transfer evidence](../.goal-evidence/pending-implementation/mobile-direct-link-browser.json)
- [x] **T07 · Android notification routing fixture.** The browser emulator covers preferences, quiet hours, private event references, approval routing and revocation. Firebase delivery and the offline native Calendar alarm require the physical Android phone. [Fixture](../.goal-evidence/pending-implementation/android-notifications-browser.json)
- [x] **T07 · Native foreground alert routing.** A tap opens the exact opaque Inbox item even when Firebase is disabled. The native tests verify invalid routes and reject taps without an active pairing. [Android test totals](../.goal-evidence/pending-implementation/android-current-unit.json)
- [x] **T07 · Firebase setup command and local verification.** The project-bound Mac setup checks the Android package and sender identity, reuses existing resources, and supports a validation-only FCM request before signing. The provisioning and sender fixtures passed 14 checks. The isolated Android build passed 103 JVM checks, APK signature verification, and inspection of all four Firebase client resources using synthetic configuration. [Provisioning checks](../.goal-evidence/firebase-notifications/provisioning.log) · [Android build checks](../.goal-evidence/firebase-notifications/android-unit.json)
- [x] **T07 · Notification renewal and exact alert handling.** The browser exercised explicit opt-in, registration-token rotation, denied OS permission, incomplete Mac or Android setup, and a late response after opt-out. Worker fixtures covered revoke, token expiry and the actual approval deadline passed to FCM. [Browser](../.goal-evidence/firebase-notifications/phone-settings.log) · [Worker](../.goal-evidence/firebase-notifications/worker-notifications.log)
- [ ] **T07 · Live Firebase and phone checks.** Complete cloud administrator sign-in on the Mac, pass the FCM validation-only request, build the project-configured signed APK and load the sender on the idle worker. Then use the physical Android for cellular alert delivery and the independent calendar alarm. The current staged release lacks Firebase resources and the installed worker lacks its sender key. [Preflight](../.goal-evidence/firebase-notifications/mobile-preflight.json) · [Setup command](../mobile/android/README.md#native-notifications)
- [x] **T08 · App inventory on both interfaces.** The Mac lists shared apps by active device and filters by app or device name. Category toggles keep keyboard focus. Android Plugins lists launchable apps locally on request, with a filter. Opening the list sends no inventory to the Mac. Revoking a phone removes its shared list from the Mac. Physical and app-specific capability checks remain open. [Mac fixture](../.goal-evidence/implementation-2026-12-09/models-browser.json) · [Phone browser log](../.goal-evidence/implementation-2026-12-09/phone-plugins.log)
- [x] **T09 · Mac hosted connector enrollment fixture.** Review the resource, issuer, tools and scopes before sign-in. A local OAuth server verified one exact tool request, renewal, restart, stale access denial and local unlink. The browser verified review, status, unlink and layout at 200% text. [Browser fixture](../.goal-evidence/pending-implementation/hosted-mcp-dashboard-browser.json)
- [x] **T10 · Google Cloud log and billing read fixtures.** The reader checks the exact project and account. The logs result includes warning timestamps and severities. Billing returns the project’s enabled state. Actual Google Cloud access remains open. [Focused checks](../.goal-evidence/pending-implementation/scope-tests.log)
- [x] **T11 · Exact Slack and Gmail write regression.** Provider tests exercise exact reply, post and DM, Gmail send/reply, duplicate fencing, revoked grants and lost responses without automatic resend. Android’s exact Slack reply and Mac-to-phone review both passed browser fixtures. [Provider tests](../.goal-evidence/pending-implementation/provider-write-fixtures.log) · [Exact reply](../.goal-evidence/pending-implementation/mobile-slack-exact-reply-browser.json) · [Review handoff](../.goal-evidence/pending-implementation/mobile-slack-reply-handoff-browser.json)
- [x] **T12 · Contacts receipt verification.** The isolated writer verifies the current source ID and revision and independently reads back the exact saved fields after a create or update. A changed or unavailable response keeps the effect unconfirmed. Live Contacts writes still need an eligible transport and grant. [Contacts fixtures](../.goal-evidence/pending-implementation/contacts-write.log) · [Google’s Contacts tools](https://developers.google.com/people/api/mcp)
- [x] **T13 · Multi-file GitHub branch and publication review fixtures.** Review up to eight exact files and their checks before producing one isolated commit. The publication review pins the complete patch, each file digest and ordered checks. Browser fixtures denied altered previews and recovered the original approval after a lost response. Live publication and repository test execution remain open. [Branch fixture](../.goal-evidence/pending-implementation/github-issue-branch-browser.json) · [Publication fixture](../.goal-evidence/pending-implementation/github-issue-publication-browser.json)
- [x] **T14 · Personalization regression fixture.** The Mac browser passed saved preferences, writing example restoration, correction and undo, one approved workflow revision, a morning brief with unavailable connection handling and an exact Gmail follow-up. The real brief and routine remain open. [Fixture](../.goal-evidence/pending-implementation/learning-browser.json)
- [x] **T17 · Models browser check.** All eight required observations passed in the normal layout, including both Away warnings and deliberate restore behavior. [Fixture](../.goal-evidence/implementation-2026-12-09/models-browser.json)
- [x] **T17 · Release evidence validation.** Tests cover full-versus-filtered runs, source revision and checklist provenance, changed evidence files, and separate fixture and physical soak records. Final release and elapsed evidence remain open.
- [x] **T17 · Local release staging.** The Mac app and listener built into a private directory and passed signature verification. The staged worker installed from its lockfile and started an isolated dashboard. Tag workflow changes stage a draft and include checksums. Live CI, production signing and publication remain open. [Mac build log](../.goal-evidence/implementation-2026-12-09/mac-stage-build.log)
- [x] **T17 · Current Mac native fixture.** The staged app passed Launch Services, owner session, dashboard, wake command, file chooser, checked task and download, and reconnect checks in a disposable workspace. [Mac app evidence](../.goal-evidence/pending-implementation/mac-desktop-app-fixture.json)
- [x] **T17 · Current signed Android build.** The release APK includes the pinned wake model and passed APK signature verification using the existing private release identity. The installed app and Firebase delivery remain to be verified. [Release signature](../.goal-evidence/pending-implementation/android-release-signature.log) · [Checksum](../.goal-evidence/pending-implementation/android-release-sha256.txt)
- [x] **T18 · Private note on a selected Android.** The Mac creates one durable task for the exact approved note. The selected unlocked Android saved and read it back in private encrypted storage on a signed emulator build. The route denies another device and expired leases. The browser fixture recovered one shared receipt after a lost acknowledgement. The broader planner and installed-device matrix remain open. [Paired endpoint tests](../.goal-evidence/pending-implementation/device-and-standing-routes.log) · [Phone browser fixture](../.goal-evidence/pending-implementation/android-note-browser.json) · [Native proof](../.goal-evidence/pending-implementation/native-android-note-fixture.json)
- [x] **T19 · Plugin capability review.** Plugins shows read and write availability separately for the five catalog apps. Android shows only what is available under the device grants and points to Mac setup for other operations. Opening the capability list does not change a grant or start an action. The catalog still needs to cover the rest of the owner-selected apps. [Phone fixture](../.goal-evidence/pending-implementation/phone-plugins.log) · [Projection tests](../.goal-evidence/pending-implementation/hosted-and-plugins.log)
- [x] **Test suites at the preceding checkpoint.** 1,001 Node tests, 100 Android JVM tests, and the complete default mobile browser suite passed. The filtered candidate check recorded nine passes and zero failures with other criteria open. [Node log](../.goal-evidence/pending-implementation/node-current.log) · [Android results](../.goal-evidence/pending-implementation/android-current-unit.json) · [Mobile suite](../.goal-evidence/pending-implementation/phone-all-final.log) · [Candidate checks](../.goal-evidence/pending-implementation/goal-status.json)

- [ ] **Current full-suite regression.** Two full Node runs during notification verification each reported a failure in the direct-link test process. All 19 tests in that file passed when run separately. The cause remains open for T17. [Full rerun](../.goal-evidence/firebase-notifications/node-suite-repeat.log) · [Isolated recheck](../.goal-evidence/firebase-notifications/direct-link-recheck.log)

### Remaining outcomes by task

| Task | Remaining outcome | Execution |
| --- | --- | --- |
| [T00](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t00-baseline-and-evidence) | Reconcile current source, artifacts and private evidence. Finish the outstanding manual source-review coverage, including the large generic integration suites that were only partly read. Bind later evidence to the build being evaluated. | Local |
| [T02](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t02-device-trust-and-durable-replay) | Complete replacement and Forget tests across the signed app and current access stores. Verify durable voice handoff acknowledgment, generic notification and download revocation, and retry behavior on the physical phone. | Local, then physical repeat in T06–T07 |
| [T03](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t03-standing-reads-and-source-boundaries) | Add device-scoped source selection where supported. Verify separate model sharing with approved excerpts and run the live harmless folder, Slack and GitHub read checks. | Local, plus owner checks |
| [T04](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t04-one-command-exact-approval-and-stop-controls) | Complete a shared command and request-ID path across all entry points. Resolve app, account, person, destination and executor from precise context. Cover interrupted native review delivery and reconciliation of uncertain writes. | Local |
| [T05](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t05-reachability-relay-and-file-transfer) | Repeat the verified 50 MiB transfer across real networks on the physical phone. Verify legacy hosted restart and migrate applicable deployments. | Deployment and physical repeat in T06 |
| [T06](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t06-installed-apps-cross-network-and-closed-lid) | Verify current signed apps on the owner’s Mac and Android, cellular and separate Wi-Fi, power helper behavior, lid closed, overnight work, sleep recovery and reboot after unlock. | Physical devices and live network |
| [T07](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t07-native-notifications-and-offline-reminders) | Complete FCM configuration and real notification delivery, exact approval routing, preferences and revocation. Verify a phone Calendar alarm with the Mac offline. | Local, plus Firebase and physical Android |
| [T08](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t08-app-inventory-accessibility-and-app-selection) | Add observed launch and control capabilities, limited authorized Accessibility and screen probes, exact app selection and physical accessibility checks for Plugins. | Local, plus OS permissions and device |
| [T09](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t09-hosted-connectors-and-connection-health) | Verify a real compatible hosted connector with fresh sign-in, reconnect and provider-side revocation. Choose the Claude history access path. | Provider grant and Claude decision |
| [T10](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t10-live-reads-and-durable-google-access) | Verify Google apps, both Slack workspaces, and the GitHub resource owner with scoped reads, revoke/relink, and durable Google refresh. Verify the scoped Google Cloud read with `gcloud`. Any deployment needs a chosen exact use case. | Provider sessions, CLI and elapsed refresh window |
| [T11](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t11-slack-and-gmail-writes) | Complete scoped workspace/thread/DM and Gmail exact operations across Mac and Android and record approved live writes, uncertain-result recovery, receipts and revocation. | Local, plus exact live test writes |
| [T12](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t12-calendar-drive-and-contacts-writes) | Finish selected Calendar, Drive and Contacts actions. Confirm supported version-safe transports and verify exact live write receipts and authorization. | Local, plus provider eligibility, grants and exact live tests |
| [T13](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t13-github-issue-to-pr-and-repository-actions) | Extend commit checks to the repository’s approved test commands and complete the real multi-file issue-to-PR path. Add actual merge, release publication and additional selected repository settings with distinct permissions and live verification. | Local, plus repository grants and exact live tests |
| [T14](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t14-personal-profiles-briefs-and-routines) | Tune real project profiles and writing preferences, deliver a source-linked morning brief and follow-up queue, and verify an approved real recurring workflow and private phone receipt. | Local, plus owner examples and pilot |
| [T15](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t15-live-mac-permissions-and-hey-baby) | Verify actual macOS permission lifecycle, Android and Mac background wake, and one cross-device receipt for one shared utterance. | Installed Mac, physical Android and OS prompts |
| [T16](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t16-real-reelmind-handoff) | Verify one real owner-reviewed Reel and one exact implementation receipt, including revision, retry, result and separation of project data. | Owner-reviewed Reel |
| [T17](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t17-release-and-final-verification) | Complete release packaging and CI wiring, the final full run, install proof, live success streaks, soak, dogfood and independent review. Check both signed apps for consistent card spacing and focus behavior on the final candidate. | Local, staged real-world checks and elapsed time |
| [T18](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t18-run-tasks-on-either-device) | Expand the private-note pilot into the shared command planner and add selected app-owned Android actions and permissioned Mac actions. Repeat Android→Mac and Mac→Android on real separate networks with signed candidates and shared receipts. | Local, plus physical devices and OS permissions |
| [T19](PERSONAL_AGENT_IMPLEMENTATION_PLAN.md#t19-write-actions-for-owner-selected-apps) | Build write capabilities for every owner-selected app with a supported route. Record which operations can run through an API, supported app action or permitted UI automation, with a verified result, current grant and clear status for each action. | Local, plus per-app grants and approved live writes |

### Follow-up on the 31 checks open in the December 8 aggregate

Three newly verified fixtures are marked below. The other 28 remain open from that run. This count tracks those baseline entries and is independent of the full release acceptance criteria.

<!-- pending-checks:start -->
| Gate | Pending check ID | Task |
| --- | --- | --- |
| G2-independent-work | `mac-permissions` | T15 |
| G5-reelmind | `real-reel` | T16 |
| G7-mobile-release | `mobile-link-live-local` | T06 |
| G7-mobile-release | `closed-lid-phone` | T06 |
| G7-mobile-release | `physical-phone-notifications` | T07 |
| G8-app-connections | `google-account-connections` | T10 |
| G8-app-connections | `slack-workspace-connection` | T10 |
| G8-app-connections | `github-repository-connection` | T10 |
| G8-app-connections | `google-durable-oauth` | T10 |
| G9-provider-writes | `slack-write-pilot` | T11 |
| G9-provider-writes | `gmail-write-pilot` | T11 |
| G9-provider-writes | `calendar-write-pilot` | T12 |
| G9-provider-writes | `drive-write-pilot` | T12 |
| G9-provider-writes | `contacts-write-pilot` | T12 |
| G9-provider-writes | `github-write-pilot` | T13 |
| G10-personal-workflows | `personalized-brief-pilot` | T14 |
| G10-personal-workflows | `personalized-weekly-pilot` | T14 |
| G11-installable-apps | **Verified** · `android-native-fixture` [evidence](../.goal-evidence/implementation-2026-12-09/android-native-fixture.json) | T01 |
| G11-installable-apps | **Verified** · `android-native-route-recovery` [evidence](../.goal-evidence/implementation-2026-12-09/android-native-route-recovery.json) | T01 |
| G11-installable-apps | `android-native-app` | T06 |
| G11-installable-apps | `android-native-notifications` | T07 |
| G12-convenience | **Verified** · `models-browser` [fixture](../.goal-evidence/implementation-2026-12-09/models-browser.json) | T17 |
| G12-convenience | `mac-wake-word` | T15 |
| G12-convenience | `android-wake-word` | T15 |
| G13-direct-link | `direct-link-cellular` | T05, T06 |
| G13-direct-link | `lid-closed-battery` | T06 |
| G13-direct-link | `hey-baby-app-closed` | T15 |
| G14-full-access | `mac-folder-prompt` | T03 |
| G14-full-access | `gcp-sign-in` | T10 |
| G14-full-access | `phone-apps` | T08 |
| G14-full-access | `mac-unreachable-line` | T05, T06 |
<!-- pending-checks:end -->

## Conditions that need owner participation

- **Device window.** Physical Android, the MacBook on its normal connection, the intended powered dock or closed-lid configuration, OS permission prompts, and a planned restart with owner unlock. Include a controlled battery-threshold window and the offline phone calendar alarm.
- **Accounts and destinations.** Official provider sign-in or MFA and new grants as required. Use harmless pilot targets the owner has authorized, including both Slack workspaces, selected GitHub repository, exact recipients, Calendar event, Drive file and Contacts record.
- **App write scope.** The app inventory supplies initial candidates. The owner can enable each app and its available operations from either device, with device prompts and provider consent collected only where the chosen action requires them.
- **Personal context.** Owner-selected writing samples, trusted people and sources, review of one real Reel, and the exact recurring routine and destination.
- **Optional Claude history.** Choose owner-supplied export files if direct history access is unavailable through an authorized supported interface. The runtime remains the designated ChatGPT Business workspace.
- **Elapsed evidence.** Observe durable Google refresh after the applicable test-token window, one overnight schedule, the 24-hour soak and the 14-day daily-use record. Other runnable work can proceed during those windows.

## Status and change control

Keep the original gate IDs in [DOD.json](DOD.json). During implementation, record the task ID, commands, tested revision, result scope, approvals or device conditions, and evidence path in [PROGRESS.md](PROGRESS.md). A task stays open until all its required acceptance criteria are evidenced. Record optional or unsupported capabilities with the exact decision or dependency and keep any required gate open until it is satisfied or the owner approves a scope change.
