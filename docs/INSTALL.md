# Install and first run (free)

Nothing here needs a paid account, an app store or a card. Personal Agent is distributed from GitHub.

## 1. Mac

1. Open the install page on the Mac and choose **Download for Mac**, or run the installer from Terminal:
   `curl -fsSL https://raw.githubusercontent.com/akshwagle/personal-agent/main/scripts/install.sh | PA_REPO=akshwagle/personal-agent sh`
   The installer checks the download against the release checksum before it clears the download flag.
2. The app is not notarised (that costs money), so the first time macOS may ask you to confirm opening it. Read `scripts/install.sh` first if you want to see exactly what it does.
3. Set up the local worker from the matching worker archive or source checkout. From that directory, use Node.js 22.18 or newer, then run `npm ci` and `npm run service -- plan`. For a first install, run `npm run service -- install`. To try it in a terminal first, run `npm start`.
4. Open **Personal Agent.app** while the worker is running. Follow the Mac service guide for the optional **Personal Agent Listener.app** and startup at login. [Mac service guide](../native/README.md)

Build and verify an update in a fresh directory before replacing either installed app. The release includes separate checksums for the app, listener and worker packages. Keep the previous versions together. If an update fails, stop the worker, restore the previous app and listener bundles and point the worker back to the previous source checkout. Keep your private data directory and credentials separate from these packages. Back up the private task database before changing worker versions.

## 2. Pick a model (Models card)

- **Free or your own key.** In Connections, Models, choose a provider, paste a free-tier or your own key (kept only in the Mac keychain), then press Approve once for that provider. Every answer from it says who answered and that your message left the Mac. Nothing is sent before you approve.
- **Local model.** The same card shows a model sized to this Mac's memory (an 8 GB Mac gets a small one) with a **Download local model** button and progress. It runs through Ollama, answers offline and is released from memory after a minute idle or when memory is short.
- **ChatGPT Business** stays the default runner for tasks that need it. See the README for sign-in.

## 3. Phone

1. Install the signed Android APK from your approved build. Verify its checksum and signer against your build record. [Android build guide](../mobile/android/README.md)
2. Enable the worker’s Android listener and enter the agent’s HTTPS signaling address on the Mac. In **Phone away from home**, press **Show pairing code**.
3. Open the Android app, scan the code and confirm the Mac connection. The pairing persists as your phone switches between Wi-Fi and cellular. [Pairing guide](USAGE.md#run-from-your-phone)
4. Commands that need the Mac wait while it is unreachable and resume when it reconnects and work is enabled.

### Windows

Windows is not supported yet. It is planned for a later version, because the Mac service relies on macOS features (keychain, launchd, power settings) that need a Windows equivalent built and tested on a Windows PC.

## 4. Far away with the lid closed

Answer `y` to the installer's question, or run `node scripts/power-helper.mjs install`. macOS asks for your password once; the agent never sees it. In Connections, then Battery and settings backup, choose the battery level (10 to 90, default 10). With the charger in, the Mac stays awake. On battery it stays awake above that level; at or below it the Mac sleeps normally and tasks wait. While installed, the helper owns the Mac's `disablesleep` setting. `node scripts/power-helper.mjs uninstall` removes it and lets the Mac sleep again. Removing the worker leaves the helper installed. If the helper is switched off in Login Items, or the old Away mode was left on, the dashboard says so and offers Let the Mac sleep again. A weak charger counts as charging, so the Mac stays awake while the battery may still drain. Whether a Mac with its lid already closed sleeps at once when the helper allows sleep again is unverified.

## 5. Safety controls

- **Stop all work** (top of Today) holds every queued task and refuses the next action of any running one. **Resume work** lifts it.
- The audit log records each authorized action by kind, never by prompt text, scope or key, and is hash-chained so edits show.
- Banking, payments, password managers, system and security settings, health and crypto wallets are off limits until you allow each one.

## 6. Hey Baby

Turn on Hey Baby on the Mac or the phone and allow Microphone and Speech Recognition. On Android the phrase must be heard as a finished "hey baby" before it wakes the phone.

## Before calling it 1.0

`node scripts/verify-release.mjs` prints Not ready until every item has evidence. Record launch-task runs with
`node scripts/launch-runs.mjs record <task> <mac|android> <pass|fail> --live` and see progress with `node scripts/launch-runs.mjs summary`. Fixture runs are recorded as `--fixture` and never count.
