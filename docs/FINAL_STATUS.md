# Final status, release v1.0.0 (2026-12-17)

Labels: **live** = real software on the developer's Mac or an emulator. **fixture** = stand-in app, loopback server or recorded data. **command** = unit or integration test. **live-account** = the developer's own ChatGPT Business account from earlier work.

Repository: <https://github.com/akshwagle/personal-agent>
Releases: <https://github.com/akshwagle/personal-agent/releases>
Release v1.0.0: <https://github.com/akshwagle/personal-agent/releases/tag/v1.0.0>

Direct downloads:
- Mac: <https://github.com/akshwagle/personal-agent/releases/download/v1.0.0/PersonalAgent-macOS.zip> (also `PersonalAgent-macOS.dmg`)
- Android: <https://github.com/akshwagle/personal-agent/releases/download/v1.0.0/PersonalAgent-android.apk>

## 1. What was fixed

| Item | Result | Evidence |
| --- | --- | --- |
| `FAIL mac app` in the check script | Cause: `native/build-desktop.sh` prints two paths (app, listener) and the check took both as one. Fixed in the check scripts (first line only). | `PASS mac app` in `cold-launch.sh quick` [live-local] |
| Approvals bound to command id and record generation | Fixed in `src/connection-broker.js`, `src/run-executor.js` | `an approval is bound to its command id and the record generation` [command] |
| `http://127.0.0.1` sign-in links in synced records | Refused unless `AGENT_ALLOW_LOOPBACK_SIGNIN=1` | `a loopback http sign-in link is refused unless the test flag is set` [command] |
| `Recipes.kt:61` erased a typed field on replay | `actions()` needs fresh text per typed step and returns null otherwise | `replaying a typed step needs fresh text and never types an empty string`; Gradle `testDebugUnitTest` BUILD SUCCESSFUL [command] |
| Recipe use counted plans, not runs | Counts only completed runs | `a recipe use counts only when the run completed` [command] |
| Worker callback spam | The Mac announces each sign-in state first (`/v1/o/<pair>/expect`); the Worker takes a return only for an announced state | `spam: a code for a state the Mac never announced is refused and fills no slot` [command]. **Not deployed** (needs the owner's Cloudflare login). |
| Runner stall | Foreground Terminal loop with no supervisor; heartbeat stopped 2026-12-13T20:29Z, no process exists. Exact trigger left no trace (not confirmed). A stop now writes `stopped ...` to its status. | `.goal-evidence/claude-handoff/runner.sh` (untracked) |
| Release signing | Gradle signs the release from an ignored `keystore.properties`; `sign-apk.sh` accepts that output | `PASS android build` [live-local] |
| One-step suite misses | Not changed: the four misses are correct clarifying questions | see Known limits |

## 2. What was built

| Artifact | Result | Label |
| --- | --- | --- |
| `PersonalAgent-macOS.zip`, `.dmg` | Built with `swiftc -O`, ad-hoc signed (unsigned for Gatekeeper). `codesign --verify --strict` passes. | live |
| Mac app launch | The release zip was unzipped, launched against an isolated worker, and held 6 established HTTPS connections to the worker's desktop port. A window screenshot was not possible (no screen-recording permission for this session). | live |
| `PersonalAgent-android.apk` | `./gradlew assembleRelease`, signed with a new local keystore (kept out of Git). `apksigner verify` passes (v2). | live |
| Android on the emulator | Installed on `emulator-5582` and `MainActivity` came to the front showing "Connect to your Mac" (`docs/universal-connect/screens/android-release-first-run.png`). | live (emulator) |
| Android on the physical phone (SM-A166P) | **Emulator only, phone pending.** `adb devices -l` listed only the emulator. | not run |

- GitHub Actions `Release` run on tag `v1.0.0`: the `android`, `mac` and `release` jobs all concluded `success` on free runners (live, CI). It kept the hand-signed assets already on the release ("keeping the existing PersonalAgent-android.apk") instead of overwriting them.

## 3. Test and verify results

- `node --test`: tests 1299, pass 1299, fail 0 [command]. `tests/direct-link.test.js` timed out once under full-suite load and passed alone and on rerun.
- `sh native/build-desktop.sh test`: `PASS VoiceFlowTests: 8 cases` [command].
- Gradle `testDebugUnitTest`: BUILD SUCCESSFUL [command].
- `node native/verify-desktop.mjs`: `PASS mac-desktop-app-fixture [fixture]`.
- Full verify (`cold-launch.sh verify`, 2026-12-17T15:09:55Z): `{'passed': 68, 'pending': 32, 'failed': 1}`. The one failure is `phone-drive`: `No authorized physical phone.` The same count as the last run before this release pass.
  - Live-local in that run: `PASS baseline-browser`, `PASS inventory-browser`, `PASS native-demo`, `PASS mac-desktop-app`.
  - Live-account: `PASS business-runner`, `PASS slack-channel-directory-live`.
  - Everything else that passed is fixture or command, as tagged in the log.
- gitleaks on the full history found 12 hits, all made-up test values (`ghp_000...`, `xoxp-fixture`, `AIzaSyA1234567890`). The public repository is a fresh single commit and `gitleaks dir` reports no leaks.

## 4. Known limits

- No real phone, no real online service sign-in, and no macOS permission prompt (Notes, Calendar, Finder) was exercised for this release.
- The Mac app needs the Node worker from the repo. It is unsigned and Apple silicon only.
- The Mac-to-phone job channel is not built.
- Four of 20 one-step commands ask one extra question on purpose: "book a cab" (where to?), an unconnected app (Rebel Foods), an unknown contact ("manager"), and flights with no flight app connected.
- The Worker change for callback spam is not deployed.
- axe-core was not run (its MCP server did not connect).
- CI builds the Android APK debug-signed. The release assets of v1.0.0 were built and signed locally.

## 5. Roadmap (not built)

Mac-to-phone job channel, website adapter, hidden phone-screen executor, phone notification events, registry pinning, route scoreboard, optional chat bridges (prompts 5a to 5e in `docs/UNIVERSAL_ACCESS_PLAN.md`), notarised builds with a bundled worker.

## 6. Owner-only steps still pending

1. Authorize the physical phone: USB debugging on, tap Allow on "Allow USB debugging?". `adb devices -l` must list it as `device`. Then install `PersonalAgent-android.apk` and run `QUICK_ONLY=phone-drive bash .goal-evidence/claude-handoff/cold-launch.sh quick`.
2. Turn on the phone Accessibility switch for Personal Agent (and "Allow restricted settings" if greyed out).
3. Deploy the Worker: `cd relay/worker && npx wrangler login && npx wrangler deploy` (needs the Cloudflare login).
4. macOS prompts the first time an Apple event is sent: Automation for Notes, Calendar, Finder; Accessibility and Microphone for the Mac app.
5. First live sign-ins (Swiggy invitation, Zomato, Slack app, GitHub OAuth app, others), each in the Mac app under Connections.
6. Approve the first live write yourself when the confirmation line appears.
7. Back up `mobile/android/keystore/personal-agent-release.jks` and `mobile/android/keystore.properties` (ignored by Git). Without them, later APKs cannot update this one.
8. Optional: add a signing key to GitHub secrets if CI should sign the APK.
