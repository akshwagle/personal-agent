# Convenience release: one command box, "Hey Baby", and a cleaner dashboard

Owner request (2026-12-06): make the agent as convenient as possible on the Mac and the Android phone.

1. No task-type picker. The agent works out what a command means.
2. A wake phrase, **"Hey Baby"**, on both the Mac app and the Android app. It listens to the command after the phrase and runs it.
3. A friendlier dashboard on both devices.

Owner decisions:

- **Understanding:** local rules first. Commands the rules cannot place confidently go to the ChatGPT Business workspace, but only while the standing setting **Let ChatGPT Business understand unclear commands** is on. Only the command text is sent, with no profile, memory or attachments.
- **Auto-run:** safe commands run right away. These are chats and drafts, reminders, local files in an isolated workspace, reads of linked apps, and public research. Anything that sends, posts, shares, deletes, merges or changes an account shows one confirmation card with the exact content. The existing exact-approval executor, grants and receipts stay in force.
- **Phone microphone:** "Hey Baby" listens in the background, with Android's persistent "listening" notification.

The existing gates in [DOD.json](DOD.json) stay as they are. This release adds gate `G12-convenience`.

## Shared contract

### Understand endpoint

Both servers expose the same route:

- `POST /api/commands/understand` on the Mac dashboard (owner session) and on the mobile server (paired bearer token).
- Request: `{ "text": string 1–3000, "source": "typed" | "voice", "utteranceId"?: uuid, "heardAt"?: epoch ms }`
- Response: `{ "intent": Intent, "duplicateOf"?: { "device": "mac" | "phone", "at": epoch ms } }`

```text
Intent = {
  kind: "chat" | "file" | "reminder" | "research" | "calendar-read" | "app-read" |
        "slack-post" | "slack-reply" | "slack-dm" | "gmail-send" | "calendar-create" |
        "drive-folder" | "drive-text-upload" | "unknown",
  fields: object,        // kind-specific, see below; only values found in the text
  missing: string[],     // required fields the text did not supply
  safe: boolean,         // auto-run allowed (safe kind AND missing is empty)
  summary: string,       // one plain sentence: what the agent will do
  confidence: number,    // 0..1
  understoodBy: "rules" | "business"
}
```

Fields for each kind:

| Kind | Fields |
|---|---|
| chat | prompt |
| file | name, content, check (`text` / `json` / `javascript`) |
| reminder | title, at (ISO 8601 with offset) |
| research | prompt, urls[] |
| calendar-read | timeMin, timeMax |
| app-read | service (`gmail` / `contacts` / `drive` / `github` / `slack`), query |
| slack-post | channel, text |
| slack-reply | threadLink, text |
| slack-dm | to, text |
| gmail-send | to[], subject, body |
| calendar-create | title, start, end, timeZone |
| drive-folder | name |
| drive-text-upload | name, content |

Rules handle about 80% of everyday phrasing ("remind me to call mom at 6pm", "email ravi@x.com subject … saying …", "post in #general …", "what's on my calendar tomorrow", "make a file notes.txt with …"). Everything else becomes `chat` with lower confidence. When confidence is below 0.6 and the Business setting is on, the worker asks Business for strict JSON matching `Intent`, validates it, and falls back to `chat` on any error.

### Voice de-duplication

The worker remembers voice commands for 20 seconds, keyed by their normalized text. If the same text arrives from the other device inside that window, the second device receives `duplicateOf` and does not run it. Its UI shows "Already handled on your Mac" (or "on your phone").

### Web hooks used by the native apps

The Mac dashboard (`public/index.html`) and the phone page (`public/mobile/index.html`) both define these hooks:

- `window.personalAgentVoice(text, { source: "mac-wake" | "android-wake", utteranceId })`. It focuses the command box, fills in the text and runs the same flow as pressing Send. It returns a Promise that resolves to `{ status: "started" | "confirm" | "duplicate" | "error", summary }`.
- `window.personalAgentWake(state)`, where `state` is `"off" | "listening" | "heard" | "working"`. It updates the small listening indicator in the page header.

### Client flow (both UIs)

1. Send calls `understand`.
2. If `safe` is true, the client fills the existing typed form for that kind and submits it with the existing request path. On the phone it calls `preview` and then `approve` with the returned digest, because the user's command is the approval for safe kinds. Then it shows the task.
3. Otherwise it shows a confirmation card with the summary. **Run** fills and opens the matching existing form, which keeps its exact review. **Edit** reveals the form, and **Cancel** clears it.
4. **More options** (collapsed) holds the old manual type picker, the runner and the context controls for power use. Fixtures open it before choosing a type.

## Work packages and file ownership

| Package | Owner | Files | Done when |
|---|---|---|---|
| A. Command brain | lead | `src/intent.js` (new), `src/server.js`, `src/mobile-server.js`, `src/store.js` (setting), `tests/intent.test.js` (new) | Rules, Business fallback behind the setting, de-duplication and both routes are covered by Node tests |
| B. Mac dashboard UX | lead | `public/index.html`, `public/dashboard.js`, `public/dashboard.css`, `scripts/verify-dashboard.mjs` | Ask box with mic and auto-understanding, confirmation card, More options, redesigned shell, voice hooks; existing fixtures pass |
| C. Phone web UX | sub-agent | `public/mobile/*`, `scripts/verify-mobile.mjs` | The same flow and hooks on the phone page with a redesigned mobile layout; mobile fixtures pass |
| D. Mac "Hey Baby" | sub-agent | `native/DesktopApp.swift`, `native/WakeListener.swift` (new), `native/DesktopInfo.plist`, `native/build-desktop.sh`, `native/DesktopAppFixture.swift`, `native/verify-desktop.mjs` | On-device continuous listening, wake detection, command capture, chime, toolbar toggle, `personalAgentVoice` call, permission handling; the signed fixture still passes |
| E. Android "Hey Baby" | sub-agent | `mobile/android/**` | Foreground microphone service with offline Vosk keyword spotting, system speech recognition for the command, handoff to `MainActivity` and `personalAgentVoice`, Settings toggle, refreshed native tab bar; unit tests and `assembleRelease` pass |
| F. Verification and docs | lead | `docs/*`, `.goal-evidence/claude-handoff/cold-launch.sh` | One Mac script builds and checks everything; one owner checklist |

## Safety boundaries kept

- The executor, grants, request IDs, digests and receipts are unchanged. Auto-run only fills and submits the same validated requests.
- External effects such as sends, posts, shares, deletes, merges and access changes always show the confirmation card first.
- Wake listening runs on device on both platforms (Apple on-device Speech, Vosk offline model). Audio is never stored or uploaded. The phone's system recognizer may use Google's service for the command after the wake phrase; Settings says so.
- The Business fallback sends only the command text, only while its setting is on, and never sends profile, memory, attachments or app data.
- Provider content keeps being treated as data.

## Gate G12-convenience (to add to DOD.json once implemented)

- `intent-tests` (command): `node --test tests/intent.test.js`
- `convenience-browser` (fixture): `npm run test:browser -- convenience`, covering the ask box, auto-run safe file, confirmation for a send, More options and the voice hook.
- `mobile-convenience-browser` (fixture): `npm run test:mobile -- convenience`
- `mac-wake-word` (manual): Hey Baby on the installed Mac app, from listening to a command to a checked task
- `android-wake-word` (manual): Hey Baby on the paired phone with the app in the background, then the same task and receipt on the Mac, and the duplicate suppressed when both devices hear it

## Owner checks (one session after the build)

1. Run `bash .goal-evidence/claude-handoff/cold-launch.sh convenience`. It builds and installs the Mac app and APK, then runs all suites.
2. Mac: allow Microphone and Speech Recognition, say "Hey Baby, make a file test.txt saying hello", and check the receipt.
3. Phone: enable Hey Baby in Settings and allow Microphone, Notifications and "Display over other apps". Lock the screen, say "Hey Baby, remind me to drink water in 10 minutes", unlock, and check the task on both devices.
4. Say a send command, such as an email to yourself, and check that it waits for confirmation.
5. Finish the remaining Android checks (different Wi-Fi, offline and revoke) and the earlier owner list.
