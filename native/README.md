# Personal Agent Bridge

## Use the Mac desktop app

Run `npm run app:build` to build and sign **Personal Agent.app** in your Applications folder. Open it from Finder. The app verifies the installed worker’s certificate on a dedicated loopback HTTPS port. Its task history is shared with the regular browser dashboard, and it can reopen the selected task after a worker restart. **Command–R** reconnects, approved downloads use the Mac save dialog, and external links ask before opening in your browser.

For a separate build, pass an empty destination with `npm run app:build -- /path/to/directory`. For an alternate worker also pass its browser port and private data directory with `open -n -a '/path/to/Personal Agent.app' --args --port 4100 --data-dir /path/to/worker-data`. The worker writes its current desktop port and public certificate fingerprint to its owner-only `desktop-endpoint.json`. The app checks that identity for page loads, file selection, and downloads. Run `node native/verify-desktop.mjs` to verify an isolated native launch, certificate rejection, receipt, downloads, and reconnection. No system certificate installation is needed.

## Say “Hey Baby” on the Mac

Turn on **Hey Baby** in the Personal Agent toolbar. The first time, macOS asks for **Microphone** and **Speech Recognition** access. Listening uses Apple's on-device recognizer only. Audio is never saved or uploaded. If on-device speech is unavailable, turn on Dictation for English in System Settings › Keyboard so the language model downloads. The toolbar shows the current state: Listening, Listening…, Working on it…, or a short reason when it can't listen.

Say “Hey Baby” followed by your command, for example “Hey Baby, remind me to call Ravi at 6 pm”. A Tink sound confirms the wake phrase. The app treats a 1.4-second pause, or 12 seconds in total, as the end of the command, then plays a Pop sound. It then brings the window forward and hands the text to the dashboard, which runs it like a typed command. Commands that send, post, share or change something still show a confirmation. The microphone is released while a file panel or other sheet is open. Your on or off choice is remembered between launches. `node native/verify-desktop.mjs` checks the command hand-off with a synthetic utterance and does not use the microphone.

## Run the native tools bridge

Build the signed, local app bundle from the Personal Agent directory. The command prints the native executable path. Use the currently logged-in Mac desktop for the menu, hotkey and window tests.

```sh
bridge=$(sh native/build.sh)
node native/verify.mjs "$bridge"
node native/verify.mjs "$bridge" --pasteboard
node native/verify.mjs "$bridge" --window
AGENT_NATIVE_EXECUTABLE="$bridge" npm start
```

Launch the menu bar app from a second terminal with `"$bridge" menu-bar` or pass the running dashboard’s port, such as `"$bridge" menu-bar 4100`. **Control–Option–P** opens **Personal Agent.app** for the default dashboard when it is installed. A custom port or unavailable app opens the local browser dashboard. Use `npm run dashboard:ticket` on this Mac to unlock that browser session. `"$bridge" menu-bar-check` reports whether the menu appeared and the hotkey registered, then exits.

- **Choose Window** uses the macOS picker and captures one selected window. **Select Screen Region** takes one crop after you draw a rectangle. Both show a local preview. Choose **Save PNG** to keep it or **Discard** to close the preview. To use a saved screenshot, explicitly attach the PNG to a Business task in Chat and approve sharing it.
- **Push to Talk** has a separate audio and speech permission flow. Start recording by holding the button or using the keyboard-accessible toggle. Recording stops after 20 seconds, and the transcript is previewed locally. Choose **Copy transcript** to paste into Chat. The speech request requires on-device recognition and is unavailable when macOS lacks local support for the selected locale.
- **Screen Recording Access** and **Accessibility Access** present independent permission requests only when you choose them from the menu. The demo window and isolated AppKit pasteboard fixture have no TCC dependency. Real grant and revocation checks use **System Settings → Privacy & Security**. Chat and file tasks remain accessible while these permissions are off.

For a manual verification run, exercise the shortcut and demos using a harmless fixture window. Verify that window and region selection show only the chosen content, a short spoken fixture produces an on-device preview, and each revoked grant stops its corresponding operation. Verify the denied state as well as the allowed state. Keep screenshots, transcripts and personal client content in private test data.

Use `status` on the bridge to record the separate Microphone and Speech Recognition states. The dashboard shows both in its Mac capability panels. A status read does not open a permission dialog or start recording. Reopen the bridge after macOS asks to restart it for a changed permission.

## Run the worker after login

The worker can run under a user LaunchAgent. It starts with an Aqua login and restarts if the Node process exits. Run these from the checkout on the Mac that will do the work. Stop any foreground instance on the same port before installation.

```sh
node scripts/agent-service.mjs plan | plutil -lint -- -
node scripts/agent-service.mjs diagnose
node scripts/agent-service.mjs install
node scripts/agent-service.mjs status
```

Set the same `AGENT_DATA_DIR`, `AGENT_PORT`, `AGENT_OLLAMA_MODEL` and optional native or Codex executable paths that you would for `npm start`. The plan saves only supported configuration values and pins an absolute Node executable and checkout. The existing private data directory remains the home of the queue, integration token, and local credentials. The worker uses loopback. If you separately set both `AGENT_MOBILE_PORT` and `AGENT_MOBILE_ORIGIN`, use a different loopback port and the exact HTTPS origin of your private proxy. This service helper never configures or opens a proxy.

`status` succeeds when the LaunchAgent is running, the installed paths exist, the dashboard answers on loopback, and the worker owns the expected loopback listeners. When mobile is configured, it also checks that the mobile page is served and an anonymous task request is denied. `diagnose` adds the power profile, FileVault status, current lid state, and whether macOS detects an external display. It reports unknown when the OS withholds a check. Verify actual closed-lid operation with a phone command. Private worker startup logs are `worker.stdout.log` and `worker.stderr.log` inside the data directory.

Use `node scripts/agent-service.mjs stop` to stop the worker and disable its next login start. Use `start` to enable and load the same configuration. For a Node upgrade, a moved checkout, or a configuration change, `uninstall`, review the new `plan`, and `install` again. These operations keep task data and credentials in place. Keep the same data directory when you want the existing queue. The native menu bar is an optional separate process started in the active desktop as described above.

## Verify a docked or always-on Mac

- **Apple silicon laptop.** Connect sufficient AC power, an external display, and a keyboard and pointing device. Approve those accessories while logged in. In Battery options, enable the supported setting that prevents idle sleep on AC when the display switches off. A closed lid normally sleeps outside supported closed-display operation. Keep the dock and external display connection in the tested configuration. [Apple accessory setup](https://support.apple.com/en-us/102282) · [Mac power and sleep settings](https://support.apple.com/guide/mac-help/mchle41a6ccd/mac)
- **Always-on Mac desktop.** A Mac mini can run background tasks without a display. Use the Energy setting that prevents sleep when the display is off. Enable power-loss recovery only if the Mac supports it and you choose that behavior. A physically connected or verified Screen Sharing display is needed for GUI checks. [Mac mini server setup](https://support.apple.com/en-euro/guide/mac-mini/apd05a94454f/2026/mac/27) · [Mac desktop Energy settings](https://support.apple.com/guide/mac-help/mchlp1168/mac)
- **Recovery after reboot.** Leave the screen lock and FileVault enabled if in use. Automatic login is unavailable with FileVault. After a cold restart, complete the required OS unlock and a GUI login before expecting the user worker to return. Screen Sharing or a documented FileVault remote-unlock path requires separate configuration and validation. [macOS automatic login](https://support.apple.com/en-us/102316) · [FileVault management](https://support.apple.com/guide/security/sec8447f5049/web)

Verify with a harmless task and a scheduled occurrence in the actual setup. Run `status` at login, lock the Mac, and leave it past display idle. On the laptop repeat with the lid closed and the tested dock connected. Verify the worker and dashboard are reachable locally and the scheduled occurrence ran once. Then restart deliberately, unlock and log in, and confirm the same task and its verified output are still in the queue. Use a harmless fixture window and the native verifier after login to confirm GUI readiness in that session. Repeat this check if the display, dock, power behavior, or login method changes.

For the remote test, `npm run mobile:preflight` reports the current Mac power and display state, and the state of the direct phone link (not paired, waiting or connected, and whether the path is direct or relayed). It also distinguishes connected Android devices from emulators and checks the release APK and Firebase file metadata. The live closed-lid check is the Android command over cellular followed by the same checked receipt on the Mac.

### Keep the worker available while the laptop is away

An always-on Mac can host the same worker, SQLite queue and private Android endpoint. Choose a host with AC power, stable network access, enough private storage for tasks and backups, and a way to regain the console after a cold boot. Budget for the host, power, connectivity and any hosting or backup fees before provisioning. Use the existing private tailnet and expose only the mobile listener through its HTTPS route.

Before moving the live queue, verify an isolated task, schedule, and Android pairing on the new host. Stop the old worker and close its database before taking a checked backup. Keep a rollback copy on the old Mac. Restore the task database and required artifacts to an owner-only data directory after verifying which saved paths can still be used. Sign in to the selected Business workspace and link providers on the host. Review each project path grant and device pairing on the new host. Use one active scheduler and verify that it recovers one due occurrence and one existing receipt. Verify restart recovery and a real notification before retiring the old worker.

With the MacBook fully shut down, the host can access its own files, approved cloud connectors, and approved projects already available on it. A Git repository or selected synchronized folder lets the MacBook pick up a verified result after reconnecting. Verify the exact project and check for concurrent changes before applying the result. Keep credentials and the live SQLite database in the private host data directory.

Work that needs a MacBook app, its screen, or a file stored only on its disk requires the MacBook to be powered on. A supported docked setup can keep it available with the lid closed. An opt-in MacBook executor that waits for the device and rechecks the task on reconnect is a separate implementation task. The current mobile client can pair to an always-on host, and the current desktop app expects a local worker. Shared queue access from the MacBook after moving the worker needs an authenticated private route and its own verification. [Mac sleep and network wake](https://support.apple.com/guide/mac-help/mchle41a6ccd/mac)
