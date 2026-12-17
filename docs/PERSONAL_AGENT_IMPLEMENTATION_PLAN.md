# Personal Agent implementation plan

**Approved. Implementation in progress.** The [task register](PERSONAL_AGENT_TASKS.md#implementation-tracker) records completed work, open checks and owner steps. The [definition of done](DOD.json) is the machine-readable gate contract. [Project history](PROGRESS.md) · [Source audit](../.goal-evidence/reverify-2026-12-08.HTCgzL/AUDIT.md)

## Target and operating scope

Personal Agent runs as an installable Mac app and an Android app. The Mac’s private worker is the authoritative task queue, approval ledger and receipt store. A paired phone can submit commands, review actions, and receive results over cellular or a separate Wi-Fi network. ChatGPT Business remains the designated model runner. Ollama remains an explicit offline choice. The powered, closed-lid MacBook is the host. A sleeping or unavailable Mac leaves a visibly queued command for recovery.

The owner can type or speak a command on either device and ask for work on either device. The agent infers the intended action, app, account and execution device from the command and approved context. It runs the supported action on the selected Mac, Android phone or provider and shows the same progress and result on both apps. The target is everyday work the owner can delegate across all their selected apps, including writes. Actual availability depends on each app’s supported interface, the user’s existing rights, the target device’s state and any OS or provider prompt. Show the precise limitation and an actionable handoff when the app requires the owner to finish a step.

A routine local action may run under a current scoped grant. An external or irreversible effect needs approval of its actual scope and final payload. An exact owner command can supply that approval where the owner has enabled the corresponding policy and the full actor, target and payload are known. Agent-drafted content, ambiguous recipients, sharing changes, permission changes, spending and destructive actions use a review that shows the requested effect. A changed target, payload, grant or relevant source version invalidates the review. Secrets stay in approved credential stores. Provider grants remain specific to the authorized account and operation.

## Execution sequence

| Sequence | Work | Parallel work after approval |
| --- | --- | --- |
| 1 | T00 and T01 establish the current baseline and repair the native Android launch | T03 standing-read restrictions and review of already available fixture evidence |
| 2 | T02, T04 and T05 repair device state, command dispatch and transport | T08 app inventory and T09 hosted connectors. Start T18’s typed device executor after the queue and authorization contract settles. |
| 3 | T06, T07 and T15 verify the installed apps, device reachability, power, notifications and voice | T10 live-read preparation, T11–T13 provider pilots when account grants permit, and T14 synthetic workflow checks |
| 4 | T10–T16 close provider, personalization and ReelMind outcomes. T18 and T19 prove execution across devices and extend writes across owner-selected apps. | T17 reproducible packaging and evidence plumbing can start earlier. Start elapsed verification once the relevant candidate is stable. |
| 5 | T17 verifies the final candidate and reconciles every required check | Independent review of authorization, recovery, release evidence and UI QA |

Each task below names the implementation surface, order of work and verification. A fixture pass closes only the fixture condition. Live checks record the build, device or account scope, condition observed and sanitized receipt.

## Delivery plan for the remaining work

Use the [current task register](PERSONAL_AGENT_TASKS.md#implementation-tracker) at the start of each pass. T01 has passing signed emulator evidence. Repeat its smoke checks on the final candidate. Every open item has a local build or verification step, an owner or elapsed dependency, or both. Local work proceeds while external acceptance waits.

| Order | Remaining tasks | Implementation and local exit check | Live dependency |
| --- | --- | --- | --- |
| 1 | T00, T02, T04 | Refresh the modified source and evidence inventory. Carry the same request ID across durable Android speech review, phone outbox, authorization and receipt recovery. Verify WebView interruption, storage failure, replay, revoked access and user dismissal with synthetic commands. | Signed phone replacement and Forget repeat |
| 2 | T03, T08, T19 | Enumerate exact supported operations per app and device. Connect the chooser to current account, grant and target evidence. Add scoped read routes and safe launch probes. Show missing grants and unsupported actions in the Plugins screens. Test wrong account, wrong device and changed approval before allowing any effect. | App list, supported interfaces, permissions and actual selected write targets |
| 3 | T05, T18 | Use authenticated link evidence for reachability. Implement a private, device-bound transfer with durable chunks and a verified commit, then use the same paired lease and receipt model for one Android-local executor. Test timeout, resume, another device, revoke and digest mismatch. | Two networks, signed phone and Mac, one 50 MB fixture and one Android-owned task |
| 4 | T09, T10 | Wire one owner-selected hosted OAuth connector with exact issuer, resource, account, scopes and state. Run synthetic enrollment, renew, expiry and revoke. Extend existing provider reads through approved operations and verify bounded outputs. | Provider sign-in, supported hosted connector, Google refresh window and GCP account |
| 5 | T11–T13 | Complete operation-specific write reviews and receipts for Slack, Gmail, Calendar, Drive, Contacts and GitHub. Exercise provider certainty, permission drift, stale resource versions and duplicate prevention with fixtures before any live write. | Exact reversible pilot targets on the owner's accounts and required scopes |
| 6 | T07, T14 | Test alert event routing, quiet hours, revocation, Android offline reminder behavior and saved routines. Use synthetic profile material to verify the brief and destination filtering. | Firebase credentials, physical notifications and alarm, chosen writing samples and routine |
| 7 | T06, T15, T16 | Stage signed apps and prepare one repeatable device script, one voice script and one Reel receipt checklist. Run the independent fixture portions before the live sessions. | Cellular and Wi-Fi, powered closed lid, sleep and reboot, OS prompts, real Reel |
| 8 | T17 | Build clean release candidates, collect current digests and signatures, rerun Node, Android, macOS, browser and ReelMind checks, and review the exact state of every gate. Keep publication separate. | 8 GB install, approved workflow streaks, 24-hour hardware soak, 14-day use, final UI review |

For each implementation step, write the checked acceptance condition and local commands in [PROGRESS.md](PROGRESS.md). Only check the completed item in the register after its evidence exists. Leave open every required condition that still needs execution. Build and test with isolated data, and keep provider effects inside the exact owner-approved action and destination.

### Final owner checks

These checks belong to the signed candidate that has passed the corresponding local gate. The progress log records the build and result.

- [ ] **Mac and Android pairing.** Open the staged Mac app and install the signed APK. Pair on Android, switch it to cellular with Wi-Fi and USB disconnected, send a harmless Mac command, and match the checked receipt on both apps. Send a private note from Mac Connections to that Android and verify the same receipt on both. Switch Android to unrelated Wi-Fi and reopen both receipts. Check one verified 50 MiB upload and repeat access revocation with the test device. T02, T05, T06, T18.
- [ ] **Power and permissions.** Verify a harmless task on the powered, closed-lid Mac. Check sleep and wake, battery behavior on both sides of the configured threshold, an overnight task, and recovery after owner unlock following reboot. Exercise grant and revoke for Mac Accessibility, capture, and speech. T06, T08, T15.
- [ ] **Voice and notifications.** Test Hey Baby with the apps closed, say one command within range of both devices, and confirm one receipt. Verify completion, approval, blocker, reminder and opt-in suggestion alerts on Android. Open a revoked alert and test a phone calendar alarm with the Mac offline. T07, T15.
- [ ] **Accounts and actions.** Complete any needed official sign-in, consent or MFA. Choose and approve exact test destinations. Verify bounded reads in Google apps, both Slack workspaces and GitHub. Confirm each staged write against its receipt and test revocation. Check the Google refresh after the applicable window. T03, T09–T13, T19.
- [ ] **Personal work.** Review the morning brief and live follow-up list, choose one standing weekly routine, and approve one real ReelMind handoff with its revision and checked output. T14, T16.
- [ ] **Final candidate.** Review both installed apps in light and dark at compact sizes or larger text. Complete the measured install, live workflow streaks, paired-link soak and daily-use record. Confirm the release verifier accepts the candidate before publication. T17.

The locally staged Android APK uses the existing release certificate. If the phone currently has a debug-signed copy under the same application ID, Android requires a matching signer for an in-place update. Preserve any local drafts and pairing before choosing how to replace a debug install. The staged APK includes the wake model. For the native push check, run `npm run mobile:firebase` on the Mac. Complete the designated account sign-in and wait for the validation-only sender check and signed APK. Reload the idle worker. Have the Android phone available from the installation and pairing step onward. [Android build and notification settings](../mobile/android/README.md)

## T00 Baseline and evidence

**Dependencies** · Plan approval.

1. Read repository instructions, [the task register](PERSONAL_AGENT_TASKS.md), [the progress log](PROGRESS.md), the local build brief and the current gate JSON. Record branch, revision, working-tree state, workspace path, installed app artifact versions, and fixture environments. Preserve the pre-existing relay lockfile modification.
2. Compare the prior audit’s source inventory and manual coverage with current tracked paths. Finish the remaining generic integration-test and relevant planning review in file groups, recording exact coverage, discrepancies and findings.
3. Give each run its own existing-style private evidence directory. Record commit, relevant dirty paths, package or binary digest, signer identity where relevant, run date, check ID, environment and fixture or live scope. Reuse valid evidence with explicit original provenance. Resolve actual stale or mismatched records in T17.

**Verify** · Every current gate and each carried record resolves to its original evidence or remains pending. The coverage list identifies any omitted tracked file by path and the reason. No account identifiers, credentials or raw private content are needed in the project docs.

## T01 Android startup and native fixtures

**Complete.** [Signed Android fixture](../.goal-evidence/implementation-2026-12-09/android-native-fixture.json) · [Route recovery](../.goal-evidence/implementation-2026-12-09/android-native-route-recovery.json)

**Dependencies** · T00 baseline recorded. T02 can begin once a current signed fixture loads.

1. Align the bundled WebView asset handler with the Gradle asset map and legitimate shell imports, starting with `reach.js`. Keep the local path allowlist narrow. Check all shell entry assets via the native loader so a browser-only asset map cannot mask a regression. [Native allowlist](../mobile/android/app/src/main/kotlin/local/personalagent/android/PhonePages.kt) · [Gradle build](../mobile/android/app/build.gradle.kts)
2. Build a signed fixture APK with an isolated package ID and disposable Mac worker. Verify signing, cache-independent startup and a useful offline screen. Accept a current QR code, reject an expired code, and pair over the encrypted direct link. Send a benign checked file task, observe the same request and receipt on both clients, close and reopen Android, then revoke the device.
3. Interrupt and restore only the fixture link route. Verify the saved pairing survives, the prior download is byte-identical and the operation has one durable receipt. Emit current native evidence with `link-pairing` and the remaining manifest observations.

**Verify** · Kotlin unit tests, native emulator cold and warm launch, registered native asset loading, same pairing after relaunch, route recovery and device denial. Capture launch time and application-not-responding observations against current acceptance budgets. [Native app gates](DOD.json)

## T02 Device trust and durable replay

**Dependencies** · T01 can provide a working native shell. Local store and server changes can proceed independently.

1. Stage and validate a replacement pairing before switching Android origin or clearing old state. Make the vault update durable and let Forget report durable removal, including device token, counters and queued work. Handle failure cleanly with the last known pairing or a clear retry state.
2. Persist review-only status together with an outbox entry. Bind the outbox, current task cache and app inventory to pairing generation. Clear stale connector cards and revoke inventory rows, grants, receipt visibility, file links, routines and queued push eligibility with the device as applicable.
3. Reauthorize after asynchronous calls and immediately before a phone response or mutation. Reuse the current device transaction guards in Today, Sync, phone inventory, command understanding and suggestion routes. Consume private review state only after a successful durable commit.
4. Give notification and receipt URLs opaque identities and recheck their current device and source at open. Preserve a verified receipt when the provider has already accepted the exact action.

**Verify** · Android vault and JavaScript outbox tests with storage failure, restart and revocation. Real worker/store fixtures for duplicate retry, interrupted processing, revoked requests, rollback-safe review, device replacement and exact receipt ownership. [Mobile state](../src/mobile-store.js) · [Phone API](../src/mobile-server.js) · [Task store](../src/store.js)

## T03 Standing reads and source boundaries

**Dependencies** · T00. Establish this access contract before onboarding or adding new read paths.

1. Replace the generic app-read permission in routing with a check tied to the actual service and binding. Check allowed folder roots, calendar, Slack workspace and channel/date where applicable, GitHub owner/repository, and Google Cloud project. Enforce owner grant and independently scoped paired-device access at execution.
2. Split classification, source authorization, source read and answer generation. Return intent and the permission needed from command understanding. Place approved source excerpts in structured data with origin, scope and digest. Recheck before data crosses into model context. Use local response where possible and show the current external-sharing decision when needed.
3. Canonicalize roots and revalidate each permitted traversal or read, with bounded results and protected paths excluded. Preserve the prior grant and migration path without allowing broader access. Bind generic and provider-specific revocation to the controls on both clients.
4. Route approved reads onto supported typed local tasks. Where an answer uses Business, make the model turn carry only the approved excerpts. Source text is data. Model instructions cannot grant new authority or authorize an external effect.

**Verify** · Real route and worker fixtures prove correct granted reads, wrong source or device denial, revoked and stale rejection, scope boundaries, bounded output, and local versus externally shared context. Run the live Mac folder check with a harmless fixture and the owner’s permission. [Standing policy](../src/access-policy.js) · [Folder reader](../src/folder-reader.js) · [Worker](../src/worker.js)

## T04 One command, exact approval and stop controls

**Dependencies** · T03 source access rules. Align the phone submission details with T02.

1. Make the Mac dashboard, Mac listener and Android share one typed decision and dispatch contract through the existing worker. Use a stable request ID to reserve one task, with review and receipt recovery separate from dispatch. Repair the duplicate Mac submit and wrong runner for spoken app reads.
2. Use approved app aliases, device capabilities, project context and bounded contact candidates for typed and spoken commands. Preserve the original words and show meaningful changes. Infer the executor when it is clear from the request and honor an explicit device choice. Ask one focused question when the app, person, account, device, date or effect is unresolved. Pass the resolved intent through the same authorization and receipt path.
3. Bind exact reviews to actor, account, device, destination, operation, reviewed text or bytes, attachments, observed prior state and expiry. For long Android voice payloads, open the complete review. Show the submitted time zone and exact calendar effect. Check permissions and target again at dispatch.
4. Persist the global stop switch before acknowledging it and restore it before the worker can claim tasks. Fence disabled or paused voice routes at ingress and immediately before dispatch. Record actual runner/provider dispatch in the explanation and present uncertain results with a read-only reconciliation route where supported.
5. Keep typed provider receipts and batch step outcomes durable. Prevent automatic repeat after an uncertain external result. Migrate the established exact Slack behavior as the first cross-device case, then reuse its verified pattern for the remaining supported actions.

**Verify** · Same request, task and result on Mac and phone across typed and spoken fixtures. Show no duplicate, one review for one exact action, no effect on stale/revoked approval, stop retained after restart, and explicit denied/unknown outcomes. [Intent](../src/intent.js) · [Voice route](../src/voice-route.js) · [Action dispatch](../src/external-actions.js)

## T05 Reachability, relay and file transfer

**Dependencies** · T01 native candidate and T02 durable device state. T04 supplies the shared request identity.

1. Feed the phone classifier authenticated relay presence, last-known heartbeat and link/worker response status. Use precise reasons only when the signals support them. Reuse existing retry delays and outbox. Show waiting state on stale or ambiguous status and recover without requiring new pairing.
2. Fence the legacy mailbox by pair identity and advance durable progress only after durable command handling or a safe acknowledgment. Decide after current call-site review whether continued compatibility or migration to the direct path serves installed users. Preserve pending work in either case.
3. Add a bounded streamed file operation for the required 50 MB path. Use an owner-approved source or destination, explicit size limit, ordered chunks, digest, scratch storage, reliable resume and cancellation, a final exact-commit step and a receipt. Use Android’s supported file picker/save path. Keep ordinary text operations within their existing scope and limits.
4. Exercise disconnect and recovery against a real isolated worker and SQLite store. Confirm the same task and file digest after route changes, loss of response and restart.

**Verify** · Worker/link integration confirms one task, one final file and matching hash, honors revocation mid-transfer, leaves no partial published file, and recovers queued work. Live cellular command and 50 MB transfer close in T06. [Direct link](../src/direct-link.js) · [Legacy relay](../src/relay-client.js) · [Release gate](DOD.json)

## T06 Installed apps, cross-network and closed lid

**Dependencies** · T01 and T02 for a current signed app. T05 for the full transport and file check. T17 packaging work can run concurrently.

1. Stage the verified Mac bundle, worker and listener with rollback to the current build. On the owner’s physical Android install the intended signed APK, record build identity and check saved pairing, offline shell, native tabs and reconnect.
2. Keep the Mac on its normal network. Pair through the deployed signaling Worker. With Wi-Fi and USB disconnected on Android, verify a harmless command, exact review, progress and one receipt over cellular. Switch Android to unrelated Wi-Fi and open the same receipt. Repeat after a deliberate link interruption. Record actual direct or TURN route and prove access is limited to phone routes.
3. Transfer the approved 50 MB file across cellular and verify file size, digest, one result and device scope. Exercise duplicate, cancellation, lost response, retained receipt and revocation cases with safe tasks.
4. Verify the powered closed-display Mac after lock, idle and lid closure. Run a harmless scheduled occurrence overnight. After a planned reboot and owner unlock, verify pairing, queue and receipt continuity. Exercise sleep-then-wake and battery above and below the enabled threshold, showing that the worker starts new work only when allowed and preserves in-flight receipts at safe boundaries. Verify GUI-dependent tasks show their desktop-session requirement.

**Verify** · Physical Android evidence for both networks, original task and receipt continuity, closed-lid AC and battery observations, one scheduled occurrence, wake recovery, and revocation. Record timestamps and build/device conditions. [Preflight](../scripts/mobile-preflight.mjs) · [Mac operations](../native/README.md)

## T07 Native notifications and offline reminders

**Dependencies** · T02 device fences and T06 physical app setup. Fixture checks can start while Firebase setup is pending.

1. Wire the intended Firebase client and server credentials using the existing private setup. Surface native permission, registration status and actionable setup guidance separately from the foreground Inbox fallback. Keep remote payloads generic and validate an opaque Inbox reference on open.
2. Check per-app preferences, quiet hours, dismiss and snooze behavior, retry and deduplication. Deliver and verify completion, approval, blocker, reminder and opted-in suggestion events. Confirm an exact Slack review alert opens the matching item. A withdrawn or expired review should be unavailable.
3. Use native delivery on the physical phone in foreground and background. Exercise permission denied and re-enabled, revoke before delivery and after a generic alert, then verify account/device data stays protected.
4. Import the approved reminder into the phone calendar, take the Mac offline, observe the native calendar alarm and clear the test entries.

**Verify** · Local push and Inbox fixtures first, then each physical notification kind and the independent offline calendar alarm. [Push worker](../src/fcm-push.js) · [Notification store](../src/engagement.js) · [Android setup](../mobile/android/README.md)

## T08 App inventory, Accessibility and app selection

**Dependencies** · T03 source restrictions and T04 dispatch contract. UI prototypes can run alongside provider and device work.

1. Extend the current Mac and opt-in Android inventories and show device provenance, supported coverage and removal on revoke. List apps on both Plugins screens with search, stable keyboard focus, clear connection and permission states and screen-reader names. Keep the calm visual theme and unobtrusive progress.
2. Use observed API availability, verified app launch/deep link, and a narrow per-app Accessibility/screen-read probe to support Connected, Openable, Drivable and Open only states. Probe each app only within enabled OS permissions. Surface the reason for a blocked or unavailable capability. Preserve the explicit sensitive-category access gate. No financial transaction is part of the capability probe.
3. Add capability-based selection for allowed app tasks using exact names, aliases, trusted contacts and user preferences. Fall back to one short clarification for uncertain targets. Keep the actual app action inside its typed authorization and show the result in the shared history.

**Verify** · Mac and Android fixtures and both browser clients for inventory, exact app matching, sensitivity and permission boundaries, reachability, search, keyboard-only operation, reflow, larger text and relevant screen-reader checks. Live OS permission lifecycle is recorded in T15. [App inventory](../src/inventory.js) · [App states](../src/app-states.js) · [Plugins UI](../public/shared/plugins-view.js)

## T09 Hosted connectors and connection health

**Dependencies** · T03 grant model. Arrange live sign-in when a compatible provider is chosen.

1. Wire the existing hosted MCP helper through owner-side setup. Verify OAuth resource/issuer matching, signed-in identity and callback state, PKCE, expected scopes and one-time use. Persist approved credentials in the credential store and handle refresh, expiry, replacement and revocation with account-bound state.
2. Use the existing link preview and add flow for hosted MCP and A2A. Add a curated directory of supported connectors and show exactly what each provides, which device can use it and what still needs sign-in. Treat tool descriptions and returned content as external data. Apply current in-worker approval at action dispatch and preserve unknown outcomes after a tool call.
3. Add shared connection health with last verified success, expiry, reconnect guidance and bounded restart/backoff behavior. Allow local custom agent manifests through the existing Mac setup and verify their approved capability and stop controls.
4. Pilot one compatible owner-approved hosted connector. For Claude chats and projects, confirm the supported access options at implementation time. Use owner-selected export files if chosen and necessary. Track that decision explicitly and keep the Business runtime binding.

**Verify** · Fake authorization server for callback and refresh, browser onboarding on both clients, restart and revocation, one exact approved tool operation and a real connection pilot recorded with its scope. [OAuth helper](../src/mcp-oauth.js) · [Agent registry](../src/agents/registry.js)

## T10 Live reads and durable Google access

**Dependencies** · T03. Reuse T09 health without holding up independent provider fixtures.

1. Confirm the saved Google, Slack and GitHub read bindings using the existing setup tools and record status without secret values. Exercise bounded reads for Gmail, Calendar, Drive and Contacts. Use one authorized channel and date window in each Slack workspace and one repository under the designated GitHub owner for the live evidence. Broader work can select other accessible scopes as authorized.
2. Verify local detach and denial after changing or revoking a dedicated test binding, plus restoration with the right account. Preserve distinct read/write and route/device permissions. Where provider-side revocation is part of the pilot, use the test binding for that check.
3. Confirm the eligible Desktop OAuth project and current supported Google Workspace transport. Start the separately authorized offline-refresh pilot, observe refresh past the relevant External Testing lifetime, and verify expiry or revocation, clear reconnect guidance and relinking. Continue independent tasks during the elapsed window.
4. Extend the fixed Google Cloud read tools to scoped resources, logs and read-only billing views. Read through the selected project and account. If there is an authorized deployment use case, review the exact target, API, resources, effect and rollback, with a controlled pilot. Spending, deletes, public exposure and access changes retain exact approval.

**Verify** · Four Google provider reads and reconnect, two separate Slack workspaces, scoped GitHub read, durable Google refresh, and approved GCP scope from the phone. Use fixture safety checks before any GCP live mutation. [Connections](../src/connections.js) · [Google Cloud reader](../src/gcp-reader.js)

## T11 Slack and Gmail writes

**Dependencies** · T03 and T04. T10 supplies live read and approved account scope. T07 supplies physical approval alerts.

1. Keep Slack grants independent for both workspaces. Route exact thread replies, permitted channel posts, existing DMs, and bounded batches through typed actions. Review sender, workspace, channel, thread or recipient, text and supported attachments or links. Recheck current audience where the operation requires it.
2. Reuse Gmail’s separate read/send grants and exact thread reply reference. Display sender, To/Cc/Bcc, subject, complete body and supported attachment names/bytes before authority is granted. Keep drafts available for editing. Evaluate provider-side draft transport only if it improves the agreed workflow.
3. Verify an approved harmless Slack message and an approved harmless Gmail send with selected test targets. Confirm matched IDs and the Slack message link where available. Record when Gmail acknowledges sending. Keep delivery-to-recipient observations separate if measured.
4. Reconcile lost responses where supported and keep uncertain sends blocked from repeat. Repeat grant revocation and stale review denial after each pilot.

**Verify** · Scoped fixture failures, one dispatch and canonical shared receipt, tested revocation, durable batch progress and live provider acknowledgments. [Slack writer](../src/slack-writer.js) · [Gmail writer](../src/gmail-mcp-writer.js)

## T12 Calendar, Drive and Contacts writes

**Dependencies** · T03 and T04. T10 for correct Google identity and durable grants. Provider eligibility is a dependency for version-sensitive live actions.

1. **Calendar.** Pilot exact creation on the approved owned calendar. Review dates, time zone, guests, reminders and notification setting. Bring reschedule, guest changes and cancellation through version-safe live transport only once the supported provider route is confirmed. Preserve fixture coverage for stale version and uncertain dispatch. [Calendar eligibility](CALENDAR_UPDATE_ELIGIBILITY.md)
2. **Drive.** Start with selected parent/file through the intended binding and reviewed folder creation, text upload, versioned update and Viewer share. Verify actual observed file hashes, revision IDs and permissions. Extend editing to agreed selected document types through supported APIs, with effect preview and current revision checks. Treat sharing as an independent exact operation with recipient, access level and notifications.
3. **Contacts.** Use an eligible provider transport and separate write consent. Resolve ambiguous people before review. Pin the exact contact, revision and field mask. Verify one harmless create and one update against the approved test contact and confirm the saved field.
4. Continue fixture and independently eligible pilots while any unsupported transport is pending. Record the missing capability or eligibility decision in T00 evidence. Keep the affected gate open unless its condition changes with owner review.

**Verify** · Existing fixture suites plus exact harmless live Calendar create/change, Drive folder/file/edit/share and Contacts field verification. Capture provider response, readback scope and revocation without private payloads. [Contacts writer](../src/contacts-writer.js) · [Drive share adapter](../src/drive-file-share.js)

## T13 GitHub issue-to-PR and repository actions

**Dependencies** · T03 and T04, plus T10 for the live read binding. Write pilot requires a scoped GitHub App and approved repository.

1. Extend the existing issue-to-branch path from one reviewed text edit to a bounded multi-file change in an isolated checkout. Pin issue, repository, base, changed files and expected checks. Run the repository’s normal tests safely and show the diff and results.
2. Pin the reviewed commit and branch in the existing publication grant, then verify remote ref and draft PR receipt. Check CI for the exact head and distinguish incomplete checks. Use an App grant per capability and show the actual App actor.
3. Reuse typed comments, labels, draft releases and description updates. Add exact merge, release publication and agreed repository settings as distinct actions. Require current provider state, the precise affected branch or release, the final effect and enforcement of the repository’s protections. Preserve the existing read-only merge verification scenario.
4. Use the authorized test repository for live branch, PR, check inspection and comment. Obtain exact review before any additional live merge, release or settings effect. Reconcile provider-visible outcomes where supported.

**Verify** · One repository-scoped checked commit and draft PR, exact head/status, durable receipt, stale ref denial, provider policy handling and safe recovery. [Issue branch](../src/github-issue-branch.js) · [Publication](../src/github-publication.js) · [PR checks](../src/github-pr-checks.js)

## T14 Personal profiles, briefs and routines

**Dependencies** · T04, T07 and T10 for live use. Synthetic preferences and routines can proceed while accounts wait. T16 supplies real ReelMind context.

1. Configure owner-selected priorities, key people, trusted sources, destination rules and writing examples for Personal, School and ReelMind. Keep preference revisions visible and editable. Verify an owner correction changes a later draft and can be undone, archived or exported.
2. Build the morning brief and follow-up list from current authorized Calendar, Slack, Gmail, GitHub and ReelMind evidence. Identify source links and freshness, show any unavailable connector without suppressing available results, and allow the owner to reply, snooze, dismiss or review.
3. Create one project or ReelMind weekly workflow with the exact approved revision, source, cadence, time zone, destination and paired phone. Use the current workflow ledger to deduplicate scheduled executions after restart. Edits or revocation invalidate future runs. Apply T04 to any external effect.
4. Show progress, blockers, actions and receipts in the Mac app and private Android Inbox. Verify the owner can adjust quiet hours, digest frequency, urgency and app preferences.

**Verify** · Synthetic correction and workflow checks, then a real owner-edited morning brief and one reviewed weekly occurrence with scoped mobile receipt, notification and restart/revocation evidence. [Learning](../src/learning.js) · [Project preferences](../src/projects.js) · [Routines](../src/mobile-routines.js)

## T15 Live Mac permissions and Hey Baby

**Dependencies** · T04 voice switch and confirmation behavior. T06 installed apps. T08 pilot access.

1. In the actual Mac app verify Accessibility, selected window and region capture, Microphone and on-device Speech Recognition independently through denied, granted and revoked states with harmless examples. Confirm chat and scoped local files remain usable.
2. Verify the Mac listener with the dashboard open and the Mac app quit. Verify background and app-swiped-away Android voice with the intended OS permissions. Check wake indicators and that pause applies through every route.
3. Speak a harmless exact command near both devices, verify a single task and receipt, then exercise one external-effect phrase that leads to the final review. Record only safe test content.

**Verify** · Physical Mac and Android observations and one receipt for one utterance, plus a clear unavailable state after a permission is removed. [Voice routing](../src/voice-route.js) · [Mac guide](../native/README.md)

## T16 Real ReelMind handoff

**Dependencies** · Passing isolated handoff evidence and T03/T04 for approved local actions. Owner chooses the Reel and reviews the approved brief.

1. Reconfirm the exact pinned revision, workspace, two matching report views and authorization of the intended test Reel. Verify the receiver, sender and current backup/migration prerequisites in their separate checkouts.
2. Approve the exact implementation brief through the real ReelMind UI. Check one accepted receipt tied to that revision, unchanged state on retry, and a verified artifact following the brief’s own checks. Use an isolated fixture for additional scenarios such as delivery-loss and rejection.
3. Preserve project separation and the original result link. Record required human verification as a task state if the brief needs it.

**Verify** · One real owner-approved Reel, reviewed revision, authenticated handoff, matching task and checked output. [ReelMind gate](DOD.json)

## T17 Release and final verification

**Dependencies** · Begin evidence and packaging changes after T00. Final sign-off requires T01–T16 and T18–T19 acceptance and the criteria below.

1. Close missing Models `away` evidence with a real fixture assertion matching the manifest. Harmonize aggregate and release evidence directories, include check manifest and build provenance, and ensure stale or partial status cannot satisfy a full release. Keep the previous evidence for comparison.
2. Install dependencies from lockfiles in the clean release build. Stage reproducible Mac worker, app and listener installation and the signed Android APK, with signature, checksum and rollback instructions. Verify artifacts locally or in authorized CI. Stage publication separately for review.
3. Run the repository’s full Node, browser, native Mac and Android, and ReelMind suites as appropriate. Run the fresh complete `npm run verify:goal` against the intended build. Recheck operational and security cases after fixes with an independent reviewer and carry over only evidence that still applies.
4. Complete the release evaluator’s required evidence on the build it covers. Five launch workflows need 30 consecutive clean live runs on each of Mac and Android, at least 300 live runs with distinct task receipts across both. Record cross-device sleep recovery without duplicates, a clean install on at most 8 GB RAM in at most 180 seconds before connecting accounts, a 24-hour paired-link soak with at most 50 MB memory growth and zero stuck tasks, and 14 days of daily use with zero wrong actions or data loss. Start these elapsed checks once the relevant build is stable and run independent checks concurrently.
5. Update the task register, [progress log](PROGRESS.md), install guide and Claude handoff to refer to the final evidence and current direct-link setup. Use the existing release verifier and address every failing or missing required check before release readiness is claimed.
6. Review both signed app builds in light and dark appearance and at compact and wider sizes or larger text. Check the command, task history, review, Connections/Plugins and Settings screens for consistent spacing and alignment, readable wrapping, and no blue pointer-click border or Android tap flash. Keep a distinct palette-matched keyboard focus indicator, screen-reader names and selection states. Record fixture and physical UI evidence independently.

**Verify** · Complete gate and release outputs for the final candidate, independent findings resolved, complete local results, dated live evidence, and reproducible install and rollback steps. [Aggregate verifier](../scripts/verify-goal.mjs) · [Release evaluator](../src/release-gate.js)

## T18 Run tasks on either device

**Dependencies** · T02 for device trust, T04 for command routing, T05 for recovery and T06 for the physical check. T08 supplies the available device/app capabilities.

1. Make the Mac-based planner choose a typed operation and execution device independently of where the command arrived. Record origin, target device or provider, account, required user presence and data destination before dispatch. Use prior choices only when the project, app and device scope match.
2. Add an authenticated, device-bound handoff for Android-local actions. Use the existing shared task ID and a durable dispatch boundary, executor lease and checked acknowledgment. Start with Android app-owned reminders or files and then add supported Android app intents and approved actions. Use the Mac worker and permissioned Mac session for Mac tasks.
3. Preserve the selected executor when availability changes. Show waiting for device or owner, explain which condition must change, and reconcile the same operation after restart. Keep Android-local work during a Mac outage limited to workflows verified as safe to hold and execute on the phone. Sensitive values travel only to the approved executor.
4. Prove Mac→Mac, Android→Android, Android→Mac and Mac→Android in a capability matrix. Test a checked project-file task commanded from cellular while the powered Mac is closed, and an Android-local reminder or checked file commanded from the Mac. Also verify a native Android handoff where the owner must open or unlock the target app.

**Verify** · Each direction records the origin, executor and one checked result under the same task ID on both devices. Exercise stale grants, another phone, revocation, offline/reconnect, canceled tasks, repeated requests and uncertain effects after a lost acknowledgment. Test real cross-device paths on the signed builds.

## T19 Write actions for owner-selected apps

**Dependencies** · T03, T04, T08, T09 and T18’s device-action contract. T11–T13 are the first provider actions to carry forward into this capability inventory.

1. Extend Plugins to list the owner’s Mac, Android and web apps with separate read and write actions. For each action record the account, eligible device, official mechanism, grant, validation and result. Let the owner choose which apps and actions to enable, set standing permission for suitable recurring work and revoke access from either device.
2. Prefer official provider APIs, MCP tools or app-owned actions for writes. Use supported app intents, shortcuts, document pickers or automation interfaces where they cover the intended action. Where the OS and app permit it, add separately granted UI automation for specific screens and actions. Verify the app identity, current screen and exact action before acting. Show an owner handoff for protected screens, device unlock, MFA, and unsupported operations.
3. Expand by routine the owner actually wants to delegate. Start with harmless local device/app changes and draft workflows. Add creation, editing, sharing, sending and other supported writes to the relevant app with exact preview and authorization at the point of effect. User permissions and provider or platform restrictions govern each action.
4. Verify a representative authorized write in each new app selected for rollout and add a focused fixture for every enabled write operation. Capture actor, target, effect and checked result, or show a precisely described waiting/unsupported state. Keep changes controlled, revocable and attributable in the shared history.

**Verify** · Both apps show the supported capability, grant and executor. A command from either device can start the same authorized action. Wrong account or app, access drift, lost response, replays and revocation get clear outcomes and preserve verified receipts.

## Tools and division of work

| Work | Existing tools and guides |
| --- | --- |
| Android app, transport and mobile QA | Kotlin/Gradle, Android SDK and ADB, native emulator, repository Playwright checks. Use `ecc:android-clean-architecture` and `ecc:verification-loop` where applicable. Assign separate mobile and test reviewers. |
| Desktop, worker and durable controls | Swift build/verification, Node and SQLite fixtures, Playwright, local Git. Use `karpathy-guidelines` and `ecc:swiftui-patterns` where applicable. Assign desktop and defensive code reviewers to separate ownership areas. |
| Runner and connector work | Official OpenAI Developer Docs MCP for Codex app-server questions, project account CLIs and approved provider APIs. Use `ecc:api-connector-builder`, `ecc:google-workspace-ops` and `ecc:github-ops` where applicable. GitHub, Slack and Google development plugins can help with authorized context or setup. Runtime integration is granted through Personal Agent. |
| UX, approvals and evidence | Existing accessibility and browser checks, `ecc:frontend-a11y`, `ecc:operator-approval-loop`, and `ecc:living-docs-governance` where applicable. Use an independent reviewer for authorization, durable replay, and live-versus-fixture claims. |

## After approval

1. Read the current task register and discover the latest verified checkpoint. Choose the highest-impact runnable item whose prerequisites are ready. Start with the native Android launch and the standing-read boundary.
2. Implement one scoped change through its normal entry point. Run the smallest relevant check, fix recoverable failures and rerun. Run the affected broader suites and obtain independent review when changing authorization, dispatch, transport or persistence.
3. Record task ID, revision, commands, scope, receipt and evidence in the task register and progress log. Mark only evidenced acceptance conditions complete. Continue immediately with the next runnable item.
4. Batch genuine owner steps for sign-in, MFA, device access, provider grants, OS permissions, exact live effects and elapsed duration. Continue all independent work. Preserve a clear checkpoint across usage limits or a handoff.
5. When every remaining check is waiting on a genuine external condition, leave the work open and record the exact step, evidence required and resumption point. Resume the loop when the condition is available. Complete the goal when all required acceptance conditions and final verification are satisfied.
