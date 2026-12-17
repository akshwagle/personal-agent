# Personal Agent for Android

The Kotlin app connects to the Personal Agent mobile listener on the Mac. Native tabs open Command, Tasks, Inbox, and Settings. The mobile dashboard verifies each approved action and saves its receipt in the existing Mac queue.

## Build and install

Use Java 17 or 21, Android SDK Platform 36, and Android Build Tools 36.0.0. Run these commands from this directory once the SDK path is available as `ANDROID_HOME`.

```sh
./gradlew testDebugUnitTest assembleRelease
./sign-apk.sh
adb install -r app/build/outputs/apk/release/personal-agent.apk
```

The release signing command creates a device-distribution key under `~/.personal-agent/android-signing` if needed. Keep those private files for future APK updates. Android requires the same signing key for upgrades. The app ID is `local.personalagent.android`.

## Connect to the Mac

1. Deploy the [signaling Worker](../../relay/worker/README.md) once, add its owner key to the Mac, and run the Mac worker with its phone gateway on ([phone setup](../../README.md#run-from-your-phone)).
2. In Personal Agent on the Mac, open **Connections → Phone away from home**, enter the connection server address and choose **Show pairing code**.
3. On Android choose **Scan code** (Google's code scanner, no camera permission) or **Paste code**. Opening a `pa2://` link also works after you confirm it. The phone pairs by itself.
4. **Settings → Change Mac connection** scans a new code. **Forget this phone** clears the app's pairing, private browser storage, and notification registration. Revoke the device from the Mac to end the server grant.

Run `npm run mobile:preflight` from the Personal Agent checkout on the Mac before the physical test. Keep the Mac on its usual internet connection, powered, locked, and docked with the lid closed. Turn off Android Wi-Fi and submit a harmless command on cellular. Compare the task ID and receipt on both devices. Switch Android to a different Wi-Fi network and reopen the same receipt. Retry an interrupted approval using its existing request, then check that the Mac queue contains one task. [Supported Mac setup](../../native/README.md#verify-a-docked-or-always-on-mac)

The app shows only the page files packaged inside it and reaches nothing else but the paired signaling server and the encrypted link. External HTTPS links require a deliberate handoff to the browser. Verified text files and reminder calendar files use the standard Android save picker. Import a saved `.ics` reminder in your phone’s calendar to use that calendar’s own alert.

To see a completed Mac file on Android, open the checked local task on the Mac. Choose the phone under **Share this file with Android**, confirm the file name and fingerprint, and select **Share file**. On Android, open the generic completion in **Inbox** or find the file by name in **Tasks**. The authenticated receipt shows the byte count and SHA-256 with the download. **Revoke sharing** removes phone access to that receipt and future downloads. A copy saved previously stays on the phone.

For Slack history, allow the workspace under **Connections → Paired devices → Slack history** on the Mac. On Android, open **Command → Read Slack channel history**, choose the workspace and channel, then enter the start and end dates. Review and approve the exact range before reading. The checked task shows its scope and available messages. Revoking the workspace grant removes those receipts and messages from the phone.

For a Mac-drafted Slack reply, allow the paired phone to reply from the linked Slack sender. In Mac Chat, enter the parent message link and final reply, select the phone, then choose **Send to phone for approval**. On Android, open the review in **Inbox** and approve the exact message once. Its task shows the approved text and delivery result. After an interrupted approval response, refresh the Inbox for the saved task. With **Decisions** and **Slack** notifications enabled, the generic alert opens the matching review card. The reply is visible after you open that card in the paired app.

## Hey Baby voice commands

Tap **Hey Baby** in the app header and choose **Turn on**. Allow the microphone and notifications when Android asks. Then allow **Display over other apps** from the same dialog so that a command opens Personal Agent directly. Without it, tap the "Heard: …" notification.

To use it, say "Hey Baby", wait for the beep, and then say the command. The app opens on the Command tab and passes the text to the phone page through `window.personalAgentVoice`. The page treats it like a typed command: safe commands run right away, and anything that sends, posts or shares asks first. Private content appears only after you unlock the phone.

- **Privacy.** A small offline Vosk model on the phone detects the wake phrase, and audio is never saved. The command after the beep uses Android's speech recognition service, which may process it online. Android shows a persistent "Listening for “Hey Baby”" notification with a **Stop** action.
- **Background limits.** Android does not let a microphone service start itself at boot. After restarting the phone, open Personal Agent once to resume listening.
- **Build.** The release build downloads `vosk-model-small-en-in-0.4.zip` once into `~/.gradle/caches/personal-agent/vosk` and pins its SHA-256 on first download. The pinned value is printed by Gradle. Pass `-PvoskModelSha256=<hex>` to require a specific archive, `-PvoskModelZip=/path/to/model.zip` to build offline, or `-PvoskModelSkip=true` to build without wake-word support. The model adds about 36 MB to the APK. Native libraries are limited to `arm64-v8a`, `armeabi-v7a` and `x86_64`.

## Native notifications

For the installed Mac worker, run this in Terminal from the repository root.

```sh
npm run mobile:firebase
```

Complete the Google Cloud CLI sign-in with the designated Personal Agent Google account. The command takes the project ID from the existing private Desktop OAuth setup, registers or reuses this Android package, enables Firebase Cloud Messaging, and configures a dedicated sender with the Firebase Cloud Messaging API Admin role. It keeps the Android configuration and worker key in the worker’s private data directory. An existing sender key without a local copy, an organization key policy, or a Google consent screen can require project-owner intervention. A setup retry reuses the app and sender. If IAM permission propagation delays verification, use `npm run mobile:firebase -- verify` and then `npm run mobile:firebase -- build` after it passes. The setup command runs a validation-only request and, on success, tests, builds and signs the release APK.

When the signed build is ready and the worker is idle, use `npm run service -- stop` followed by `npm run service -- start` to load the sender. Confirm `npm run mobile:preflight` reports the Mac ready, Firebase client resources present in the signed APK, and a private sender file present. This is the first point where the physical phone is needed. Install the matching-signer release update, enable notifications, put Android on cellular and background the app. A real alert must reach the phone and open the correct Inbox item. Keep unsaved work if Android reports a signing mismatch.

For a manually provisioned project, use the following steps.

Register `local.personalagent.android` as an Android app in the owner’s Firebase project. Download that app’s `google-services.json` into a private local location. Rebuild and sign the release with the Android app configuration and the same distribution key. Install it over the pairing build with `adb install -r app/build/outputs/apk/release/personal-agent.apk`.

```sh
./gradlew assembleRelease -PagentGoogleServices=/absolute/path/to/google-services.json
./sign-apk.sh
```

Enable the FCM HTTP v1 API in the same project. Give a dedicated service account permission to send messages for that project. Put its JSON key in the Mac's private agent data directory as `mobile-fcm-service-account.json`, owned by the Mac user with mode `0600`. Restart the idle worker to load it. Keep this key separate from the Android app configuration and outside the checkout.

Enable notifications in **Personal Agent → Settings**, then allow notifications when Android asks. The paired mobile page registers the app's device token with the Mac. FCM carries an opaque Inbox event ID. Android displays a generic preview and opens that event inside the app after a tap. Firebase registration and background delivery require compatible Google Play services and the configured project. [Firebase Android setup](https://firebase.google.com/docs/android/setup) · [FCM HTTP v1 authorization](https://firebase.google.com/docs/cloud-messaging/auth-server) · [Android notification permission](https://developer.android.com/develop/ui/compose/notifications/notification-permission)

To test a Slack approval alert, background the paired app on cellular outside quiet hours. Stage an approved test draft from the Mac and tap the generic alert. Check that the Inbox highlights the matching review, open it to verify the parent and reply, then cancel the pending review on the Mac. Opening its earlier link after cancellation should show that the review is unavailable. [FCM notification lifetime](https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-lifespan)

## Isolated emulator builds

A debug build made with `-PagentFixtureCa=/absolute/path/to/fixture-ca.pem` adds a separate `.fixture` app ID and trusts the supplied CA for `localhost` in that build only. The fixture script runs a synthetic Mac with the real link and a local signaling server behind that certificate. The fixture build keeps Google project configuration out of the test.

Use a dedicated emulator without personal accounts. Build and install the fixture with a temporary local certificate. Run these commands from `mobile/android`.

```sh
umask 077
fixture=$(mktemp -d)
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Personal Agent fixture CA' \
  -keyout "$fixture/ca.key" -out "$fixture/ca.pem"
openssl req -newkey rsa:2048 -nodes -subj '/CN=localhost' -keyout "$fixture/server.key" -out "$fixture/server.csr"
printf 'subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n' > "$fixture/server.ext"
openssl x509 -req -days 2 -in "$fixture/server.csr" -CA "$fixture/ca.pem" -CAkey "$fixture/ca.key" -CAcreateserial \
  -extfile "$fixture/server.ext" -out "$fixture/server.pem"
./gradlew testDebugUnitTest assembleDebug -PagentFixtureCa="$fixture/ca.pem"
NODE_EXTRA_CA_CERTS="$fixture/ca.pem" node verify-worker-fixture.mjs "$fixture" 19443 &
fixture_pid=$!
adb -s YOUR_FIXTURE_EMULATOR reverse tcp:19443 tcp:19443
adb -s YOUR_FIXTURE_EMULATOR install -r app/build/outputs/apk/debug/app-debug.apk
```

Open the synthetic code in the fixture app with `adb -s YOUR_FIXTURE_EMULATOR shell "am start -a android.intent.action.VIEW -d '$(cat "$fixture/pair-uri")' local.personalagent.android.fixture"` and choose **Connect**. Use each native tab. In Command, choose **Create a file**, enter a name and text, review, approve, and open the checked receipt. Open the desktop fixture on the port saved in `$fixture/desktop` to compare the task. Relaunch the phone app and confirm the pairing and receipt persist. Run `kill -USR1 "$fixture_pid"` to revoke fixture devices and refresh the phone. It should return to pairing. Stop the fixture with `kill "$fixture_pid"` and remove the reverse rule from the dedicated emulator.
