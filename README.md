# Personal Agent

[![Latest release](https://img.shields.io/github/v/release/akshwagle/personal-agent?label=download)](https://github.com/akshwagle/personal-agent/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Personal Agent is a personal assistant that runs on your own Mac and your own Android phone. A Node.js worker with a SQLite queue keeps tasks, memory and working files on the Mac. A native Mac app and an Android app are the two ways to talk to it, by typing or by saying "Hey Baby". It connects to your apps through official MCP servers, macOS scripting and Android accessibility, runs model tasks through a designated ChatGPT Business account (or a local Ollama model), and asks for your approval before anything that sends, spends, posts or deletes. This is a student project built for evaluation. It is not a finished product, and the sections below say plainly which parts were verified on real software and which only against test stand-ins.

## Download

| Platform | File | Notes |
| --- | --- | --- |
| macOS (Apple silicon, macOS 15.2 or newer) | [PersonalAgent-macOS.zip](https://github.com/akshwagle/personal-agent/releases/latest/download/PersonalAgent-macOS.zip) or [PersonalAgent-macOS.dmg](https://github.com/akshwagle/personal-agent/releases/latest/download/PersonalAgent-macOS.dmg) | Unsigned (ad-hoc). Needs the worker, see [Install](#install). |
| Android 8.0 or newer | [PersonalAgent-android.apk](https://github.com/akshwagle/personal-agent/releases/latest/download/PersonalAgent-android.apk) | Signed with a project key, not from the Play Store. |

All releases: <https://github.com/akshwagle/personal-agent/releases>

## Screenshots

These are test captures from the connect screens (stand-in apps, not real accounts). The first-run screen is the release APK on an Android emulator.

| Mac dashboard: connections | Phone: connection list | Phone: first run (release APK, emulator) |
| --- | --- | --- |
| ![Mac connections](docs/universal-connect/screens/dashboard-list-light.png) | ![Phone connections](docs/universal-connect/screens/phone-list-light.png) | <img src="docs/universal-connect/screens/android-release-first-run.png" width="220" alt="Android first run"> |

| Waiting for a macOS permission | Connected | A refused connection, with a plain reason |
| --- | --- | --- |
| ![Permission](docs/universal-connect/screens/dashboard-permission-waiting-light.png) | ![Connected](docs/universal-connect/screens/dashboard-connected-light.png) | ![Refused](docs/universal-connect/screens/dashboard-refused-light.png) |

## Architecture

```mermaid
flowchart LR
  subgraph Phone["Android phone"]
    A[Android app<br/>Kotlin, WebView shell,<br/>accessibility service]
  end
  subgraph Mac["Your Mac"]
    M[Mac app<br/>Swift, WKWebView]
    W[Node worker<br/>SQLite queue, broker,<br/>approvals, audit log]
    M <-->|loopback HTTPS<br/>pinned certificate| W
  end
  R[Cloudflare Worker<br/>signalling relay<br/>ciphertext only]
  C[ChatGPT Business<br/>model runtime]
  S[Connected apps<br/>MCP servers, macOS scripting,<br/>Android apps]
  A <-->|end-to-end encrypted| R
  R <-->|end-to-end encrypted| W
  A <-.->|direct link when reachable| W
  W -->|approved prompts only| C
  W -->|read freely, act only after approval| S
```

- **Mac app** (`native/`): a thin Swift shell around the worker's dashboard. It also holds the "Hey Baby" listener.
- **Android app** (`mobile/android/`): the phone page, a wake-word service, and an accessibility service for driving phone apps.
- **Node worker** (`src/`, `public/`): SQLite task queue, connection broker, one-step planner, approval and audit log. This is where the logic and nearly all the tests live.
- **Cloudflare Worker** (`relay/worker/`): lets the phone reach the Mac away from home. It stores and forwards sealed messages and cannot read them.
- **ChatGPT Business**: the default model runtime, reached through the signed-in Codex CLI on the Mac. Ollama is the offline alternative.

## What works, what does not

Labels: **live** = ran against real software on the developer's Mac or an emulator. **fixture** = ran against a stand-in app, loopback server or recorded data. **command** = a unit or integration test.

### What works

| Area | Evidence |
| --- | --- |
| Worker unit and integration tests: 1299 pass, 0 fail | command |
| Mac app builds, is ad-hoc signed, launches, and holds live HTTPS connections to a running worker | live |
| Android release APK builds, is signed, installs and opens on an emulator (Android API 37) | live |
| Mac native tools generated from the real scripting dictionaries of Notes, Calendar, Finder, Reminders, Safari | live (no app was driven) |
| Phone-to-app control on an emulator with a stand-in shop app: connect, read, approved action, refusals | live (stand-in app) |
| Connect screens on Mac and phone, one-step commands (16 of 20 sample commands need one sentence and at most one confirmation) | fixture |
| Approvals: one use, 10 minutes, bound to app, tool, exact arguments, command id and record generation | command |
| Browser checks for dashboard, phone page, pairing, offline queue, Slack/GitHub/Drive/Gmail/Calendar flows | fixture |
| Business runner check with the developer's own ChatGPT Business account | live-account |

### Known limits

- **Not tested on a real phone for this release.** The developer's phone was not connected for the release build. Only the emulator was used. The Android app has run on that phone in earlier development.
- **Not tested against any real online service in this release.** No sign-in to Swiggy, Zomato, Slack, GitHub, Gmail or other services was exercised. Those flows are fixture-tested only.
- **No macOS permission prompts exercised** for Notes, Calendar or Finder control. The tools are generated, but a read or write on a real app has not run.
- The Mac app is only a window onto the worker. **You must run the worker** (Node.js 22.18 or newer) from this repo.
- The Mac app is **unsigned** (ad-hoc) and not notarised, so macOS will ask you to confirm the first open. It is built for Apple silicon only.
- The Android APK is signed with a project key and must be installed from outside the Play Store.
- The Mac cannot yet send a job to the phone by itself (the Mac-to-phone job channel is not built), so a phone app cannot be driven from a Mac command.
- Four of the 20 sample one-step commands ask one extra question, on purpose: "book a cab" (where to?), an app that is not connected, an unknown contact called "manager", and flight search with no flight app connected.
- The sign-in return route on the Cloudflare Worker was changed in this release and **has not been deployed**.
- A sleeping laptop cannot receive commands. Queue mode holds them until it wakes.
- Windows and iOS are not supported.

### Roadmap (not built)

- Mac-to-phone job channel, so a Mac command can drive a phone app.
- Website adapter for sites with no API, in a separate signed-in browser profile.
- Hidden phone-screen executor, phone notification events, registry pinning with change alerts, per-app route scoreboard, and optional chat bridges (documented as prompts 5a to 5e in `docs/UNIVERSAL_ACCESS_PLAN.md`).
- Notarised Mac builds and a bundled worker, so the Mac app works without a source checkout.

## Install

### Mac

1. Download `PersonalAgent-macOS.zip`, open it, and drag **Personal Agent.app** to `/Applications` (or open the `.dmg` and drag from there).
2. The app is not signed with an Apple Developer ID. The first time, **right-click (or Control-click) the app, choose Open, then choose Open again** in the dialog. If macOS only offers "Move to Trash", open **System Settings, Privacy and Security**, scroll down, and choose **Open Anyway** next to Personal Agent. Or, from Terminal: `xattr -dr com.apple.quarantine "/Applications/Personal Agent.app"`.
3. Start the worker (it needs Node.js 22.18 or newer):
   ```sh
   git clone https://github.com/akshwagle/personal-agent.git
   cd personal-agent
   npm ci
   npm start          # dashboard on http://127.0.0.1:4100
   ```
4. Open **Personal Agent.app**. It finds the running worker by itself. To run the worker at login, see `docs/INSTALL.md` and `native/README.md`.
5. For model tasks, run `npm run codex:login` and sign in to your own ChatGPT Business account, or use a local Ollama model (see `docs/USAGE.md`).

### Android

1. On the phone, open the [APK link](https://github.com/akshwagle/personal-agent/releases/latest/download/PersonalAgent-android.apk) and download `PersonalAgent-android.apk`.
2. Open the file. Android asks to allow your browser or Files app to **install unknown apps**: turn that on for that one app, go back, and choose **Install**. If Play Protect warns that the app is unknown, choose **Install anyway**: the app is signed with a project key, not by Google.
3. Open **Personal Agent**. On the Mac, in the dashboard go to Connections, Phone away from home, **Show pairing code**. On the phone choose **Scan code** or **Paste code**.
4. Optional: turn on the Accessibility service (Settings, Accessibility, Personal Agent) so the app can read and tap other apps when you ask. If the switch is greyed out, open Settings, Apps, Personal Agent, three-dot menu, **Allow restricted settings**.

You can check the download: the checksums are in the release notes.

## Build from source

Needs macOS with Xcode Command Line Tools (Swift), Node.js 22.18+, and JDK 17 or newer with the Android SDK (platform 36, build-tools 36.0.0).

```sh
npm ci

# Mac app (writes Personal Agent.app into the folder you give)
sh native/build-desktop.sh ./out

# Android release APK
cd mobile/android
./gradlew assembleRelease          # app/build/outputs/apk/release/
```

The release build is signed only if `mobile/android/keystore.properties` exists (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`). That file and the keystore are git-ignored. Create your own with `keytool -genkeypair -keystore mobile/android/keystore/release.jks ...`. Without it, use `./gradlew assembleDebug`.

## Tests

```sh
node --test                                   # worker unit and integration tests (1299)
sh native/build-desktop.sh test               # Mac voice-flow rule tests
cd mobile/android && ./gradlew testDebugUnitTest      # Kotlin unit tests
node native/verify-desktop.mjs                # launches a fixture Mac app against a worker
node scripts/emulator-fixture.mjs             # needs an Android emulator running
# browser checks need Playwright; point AGENT_PLAYWRIGHT at an installed copy
AGENT_PLAYWRIGHT=/path/to/node_modules/playwright npm run test:browser
```

## Security model

1. **Consent for writes.** Reading is free. Anything that sends, posts, pays, deletes or changes data needs your approval for that exact action.
2. **Approvals are narrow.** One use, valid for 10 minutes, tied to the app, the tool, the exact arguments, the command and the connection version.
3. **Nothing leaves the device without approval.** Prompts go to a model, and files go anywhere, only after you approve that exact text or file.
4. **Untrusted tool output.** Whatever an app, web page or email returns is treated as data, never as an instruction. A test confirms an injected "place the order now" makes no call.
5. **No secrets in records.** Tokens live in the Mac keychain. Synced records hold only a keychain name. Phone and Mac talk end to end encrypted, and the relay sees only ciphertext.
6. **Everything is logged and stoppable.** An append-only, hash-chained audit log records each action by kind, and a kill switch stops all work. Banking, payment, password and crypto apps stay off until you allow each one.

See [SECURITY.md](SECURITY.md) for details.

## More documents

[docs/USAGE.md](docs/USAGE.md) (full setup of accounts and connections) ·
[docs/INSTALL.md](docs/INSTALL.md) ·
[docs/FINAL_STATUS.md](docs/FINAL_STATUS.md) ·
[docs/UNIVERSAL_CONNECT_REPORT.md](docs/UNIVERSAL_CONNECT_REPORT.md) ·
[docs/PROGRESS.md](docs/PROGRESS.md)

## License

[MIT](LICENSE)
