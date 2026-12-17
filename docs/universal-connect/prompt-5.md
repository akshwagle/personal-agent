# Prompt 5: Android native adapter for every installed phone app

Status: done for the gate as stated (a fixture app on the emulator is connected from the phone path, shows on the Mac, one read tool and one act tool with approval run: live on an emulator). Not done: the real channel from the Mac to the paired physical phone, and the physical-phone check (owner-only, listed below).

## Built
Phone (Kotlin):
- `AppDiscovery.kt`: tools for one app. Every app gets `read_screen`, `scroll`, `go_back` (read), `tap`, `type_text` (act) and `open_app` (read, needs the app in front). Exported https VIEW links become `open_<scheme>_link`; shortcuts become `shortcut_<name>` act tools with money and irreversible flags from their words. Capped at 25 tools, safe names only, every tool carries the money flag in a money app.
- `Recipes.kt`: `Recipe` and `RecipeBook`. A step is stored by visible text and role; a step with only coordinates is rejected and coordinates beside a label are dropped; a recipe is kept only after every step worked; what was typed is never kept.
- `LaunchGuard.kt`: `LaunchGuard.allow(commandId)` (no id, no launch), `AppLauncher` (the only place that starts another app, through `contextStarter`), `ForegroundGuard` and `TargetedDriver` (a step does not run when another app is in front).
- `PhoneJobExecutor.kt`, `AndroidPhoneEnv.kt`: answers the Mac's `status`, `attach`, `detach`, `tools` and `call` requests. Changing steps run only when the Mac says this exact call was approved, the phone's `ScreenActionPolicy` still applies, and opening an app needs a command id.
- `AgentAccessibilityService.kt`: `ActionLoop` is now wired into the real executor (`runFor`, `newLoop`); click steps honor a role; the tree is refreshed before every read and step (found on the emulator: the service only listens for window changes, so a cached tree showed an old cart count).
- Debug-only `DebugJobReceiver` (held by the adb shell via the DUMP permission) hands one job to the executor on an emulator. The manifest gained one package-visibility entry for https VIEW handlers.
- `mobile/android/fixture`: a one-screen Fixture Shop app (menu line, cart counter, Add to cart, Place order) used only for tests.

Mac (JavaScript):
- `src/adapters/android-native.js`: home phone, driven by the Mac. Category check first; connect asks the phone for status, reports `permission-missing` with the on-phone Accessibility step when the switch is off, then attaches the app; tools come from the phone and are cleaned (safe names, unknown kinds become act, max 25); act tools need a matching approval; any tool that opens the app needs the id of the owner's command; results are marked untrusted; a failed step reports the phone's reason.
- Broker: `call(appKey, tool, args, approval, ctx)` passes the command id through; `settle` also moves forward connections that an adapter drives for the phone; new failure code `no-command` ("I only open <app> for a command you give me.").
- Doctor: new `no-stray-launch` check (`src/doctor.js`, `scripts/doctor-files.mjs`). It scans our sources, scripts, runner scripts and the phone app's Kotlin for `am start`, `cmd activity start`, `monkey -p` and `getLaunchIntentForPackage`. Allowed: lines about our own app (the runner's install check), searches that only grep for the words, `$pkg` in a script that sets it to our app, and `LaunchGuard.kt`. Real run: `ok no-stray-launch: Nothing of ours opens a phone app without a command.`
- `scripts/emulator-fixture.mjs`: the Mac broker and adapter against a real emulator over adb.

## Commands run and results (read this session)
- Gradle `testDebugUnitTest`: tests 154, failures 0, errors 0 (new: AppDiscoveryTest 7, RecipesTest 7, LaunchGuardTest 7, PhoneJobExecutorTest 10; each file first ran red because the classes did not exist or a test expected the missing behavior).
- Node: `tests/android-native.test.js` 12 pass, `tests/launch-guard.test.js` 4 pass (red first), `tests/connection-broker.test.js` pass. Full local `node --test`: tests 1244, pass 1244, fail 0.
- `node scripts/doctor.mjs`: `ok no-stray-launch: Nothing of ours opens a phone app without a command.`
- Emulator (live, AVD Medium_Phone_API_37.0, arm64, debug build, fixture shop): `node scripts/emulator-fixture.mjs` printed `ALL PASS emulator fixture` twice (full output in `prompt-5-emulator-run.txt`): connect, record shown on the Mac as `fixture-shop@phone` with adapter android-native and no token, six tools discovered, open without a command id refused, open with the id works, read tool returns "Fixture shop / Biryani 349 / Cart: 0 / Add to cart / Place order", act without approval refused, act with approval changes the cart to 1, an approval for different arguments refused, a tap refused when another app is in front, read refused when the app is not in front, revoke stops access and the phone drops the attachment.
- Runner request 152: see the block at the end.

## Fixture vs live
- Live on an emulator: everything listed under Emulator above. Accessibility was switched on through `adb shell settings put secure` on the emulator, not through the owner's phone.
- Fixture only: unit tests.
- Not run at all: anything on the owner's physical phone. The emulator's installed release copy of the phone app (a leftover from an earlier session) was uninstalled to install the debug build; the emulator is a test device. Rollback: reinstall `mobile/android/app/build/outputs/apk/release/personal-agent.apk`.
- Found and not caused by this work: the ReelMind project had an AVD named ReelMind; it was not started or touched. The runner's `phone-check.sh` `launch` step starts our own app only; the grep text in its ReelMind lines is a search, not a launch (the doctor check allows both and says so in code).

## Open problems / left over
1. The Mac-to-phone job channel is not built. `src/main.js` wires android-native with a `send` that fails, so a phone app shows "I cannot reach your phone right now". The design to finish it: the phone page polls a Mac queue (`/api/phone-jobs`) and hands each job to `PhoneJobExecutor` through the existing device bridge, then posts the answer. Until then only the emulator path (adb) exercises the executor end to end.
2. Recipes are not yet replayed by the executor (the `RecipeBook` and parser are tested, but nothing calls `find`/`learn` from a command yet; prompt 9's planner is the natural caller).
3. Shortcuts are listed by the discovery logic but the real Android scan only fills exported https VIEW handlers; reading another app's launcher shortcuts needs the default-launcher role, which this app does not have. `shortcut_*` tools return `no-route` on the phone until then.
4. Process-list scan: the doctor checks files, not running processes (a ReelMind process is in another project, outside this scope). The ReelMind adb opener from earlier is not ours.

## Owner-only (added to STATE.md)
- Physical phone, once: install the new build (`quick` does it when the phone is on USB), open Settings, Accessibility, turn on Personal Agent. Then, when item 1 is done, connect an app from the phone page and run one read command.

## Runner result (request 152, `quick connection-core-tests,agent-tests,universal-agent-tests`)
`PASS connection-core-tests [command]`, `PASS agent-tests [command]`, `PASS universal-agent-tests [command]`; summary `FAIL mac app` (pre-existing open problem), `PASS android build`, `SKIP android install (no phone on USB)`, `PASS worker restart`, `checks {'passed': 8, 'pending': 91} partial failed: none`.
