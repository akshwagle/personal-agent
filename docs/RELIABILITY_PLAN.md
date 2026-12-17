# Reliability plan: phone ↔ Mac

Goal: the phone app opens instantly and stays smooth on any network, and every command reaches the Mac exactly once, even when the Mac sleeps or the phone loses its VPN. Zero cost to run.

## What is wrong today (evidence, 2026-12-07)

0. **Measured on the phone after Phase 0 (21:15 IST):** page visible 1.0 s, finished 1.4 s after a cold start; app memory 117 MB; no app-not-responding records; Hey Baby service not running. Tailscale reaches the phone only through the Mumbai relay (DERP) at 140 ms–1.3 s; a direct connection is not established on this mobile network. Expect the WebRTC link to use the TURN fallback on cellular too.

1. **Tailscale is a single point of failure.** A Mac-side `tailscale ping` to the phone got no reply at all while the phone showed "Your Mac did not respond", even though `tailscale status` listed the phone as online. Android stops background VPNs (battery saving, Always-on quirks, one VPN at a time). When that VPN is down, the app has no other way to reach the Mac.
2. **The page waits on the network to show anything.** Fixed on 2026-12-07 (page files bundled in the app, old service worker bypassed): first paint 2.2 s on a cold start. Still missing: data (tasks, inbox, settings) is not saved on the phone, so every screen is empty until the Mac answers.
3. **Request pile-up.** The Command screen fires 4+ requests every 8 s (routines, habits, external actions, today) with a 15 s timeout and no backoff. When the link is slow, requests overlap, the WebView and the Mac both slow down, and the error banner flips on and off.
4. **Native busy-loop.** The Android shell runs JavaScript in the page every 1.5 s to read the connection state.
5. **Wake word in the app process.** Since 2026-12-07 Hey Baby turns on by itself at pairing. The offline speech model (Vosk) then loads and listens continuously inside the same process as the WebView, on a budget phone.
6. **Mac event loop can block.** Every `/api/today` (every 8 s per phone) spawns one `security` process per cloud provider to read the Keychain. A locked Keychain can stall that answer. Several git and file helpers use `spawnSync` in the process that also serves the phone.

## Target design

- **Local-first phone app.** The UI ships inside the APK. The last-known tasks, inbox and settings are saved on the phone and shown at once. Network work happens in the background and never blocks a screen.
- **Outbox with exactly-once delivery.** A command is saved on the phone with an idempotency key, shown as "Sent" or "Waiting for your Mac", and retried until the Mac confirms. The Mac de-duplicates by key (it already does for most actions).
- **Direct, end-to-end encrypted link (decided 2026-12-07, replaces Tailscale and the mailbox relay as the data path).** The phone and Mac talk over a WebRTC data channel inside the app, the way a WhatsApp call connects two phones:
  - *Data path:* direct phone ↔ Mac whenever the networks allow it (most cases). Encrypted with DTLS, and the connection is only accepted when it proves the keys exchanged at pairing (QR on the Mac), so no server can join or read it. No message or file size limit: data is streamed in chunks.
  - *Introduction only:* the two devices swap a few hundred bytes of sealed connection details to find each other (like a call ringing). A tiny owner-controlled Cloudflare Worker carries them; it never sees content and never carries task data.
  - *Address discovery:* Cloudflare's free, unlimited STUN service.
  - *Fallback when a mobile network blocks direct links (roughly 10–20 % of connections):* Cloudflare TURN forwards the already-encrypted bytes; it cannot read them. Free up to 1,000 GB a month.
  - *Mac:* `node-datachannel` (libdatachannel). *Phone:* a native Android WebRTC link shared by the app and the Hey Baby service, so commands work with the app closed; the same protocol in JavaScript for browser clients and tests.
  - The user never chooses or sees any of this. Settings shows one quiet line ("Connected directly" / "Your Mac is offline, commands will send when it is back").
- **One sync loop, not many timers.** A single delta endpoint (`/api/sync?have=<section>:<hash>,…`) returns only the sections whose content hash changed. Backoff 2 s → 60 s on failure, paused while the app is hidden, never more than one request in flight, 5 s timeout.
- **Light phone.** No JavaScript polling from native code (the page posts its state to the app through the existing bridge). The WebView stays alive between screens. Hey Baby starts only after the user turns it on and pauses in battery saver or below 15 % battery. (Moving it to its own process is deferred: the voice hand-off relies on an in-process token.)
- **Lid-closed work on battery (decided 2026-12-07).** One Yes and one Mac password during install puts a small root helper in place. It keeps the Mac awake with the lid closed while the charger is in, or while the battery is above the owner's level (setting "Keep working with the lid closed until battery is ___%", default 10 %, minimum 10 %). At or below that level on battery, the worker takes no new tasks, pauses the running one safely, the phone shows "Mac battery low, tasks will wait", and the helper lets the Mac sleep. Turned off from Settings or by uninstalling the helper.
- **Mac never blocks.** Keychain lookups cached (refreshed on change, never per request). All `spawnSync` calls in request paths become async. Timeouts on every outside call.

## Phases

| Phase | What | Who |
|---|---|---|
| 0. Stop the bleeding (done 2026-12-07, fixture-tested) | Single refresh loop with backoff and pause-when-hidden; page reports its state to the app (native poll 1.5 s → 15 s fallback); Hey Baby opt-in again; Keychain status cached on the Mac | Claude |
| 1. Local-first (done 2026-12-07, fixture-tested) | Saved data on the phone for every screen; Hey Baby battery-saver pause; outbox with idempotency keys; `/api/sync` delta endpoint; no error banners for normal offline | Claude |
| 2. Direct encrypted link (code done 2026-12-08, fixture and loopback tested; live link needs the owner's Cloudflare steps) | WebRTC data channel phone ↔ Mac with pairing-key authentication; sealed introductions via a tiny Worker; STUN + TURN fallback; chunked streaming for large tasks and files; Tailscale removed | Claude writes and tests; **owner** creates one free Cloudflare account and runs one deploy command |
| 3. Mac hardening (done 2026-12-08, fixture-tested) | Async replacements for `spawnSync` in request paths; event-loop lag monitor (fail a test above 100 ms) | Claude |
| 4. Proof (chaos test done 2026-12-08; 24 h soak and phone run wait for the owner) | Chaos tests (drop, delay, duplicate, reorder messages); 24 h soak over the direct link; phone budgets: first paint < 1 s warm, no app-not-responding, CPU idle < 2 % with Hey Baby off | Claude; 24 h soak and phone run need the owner's phone |

## Budgets checked by tests

- Phone: first paint < 1 s (warm) / < 2.5 s (cold); a command shows "Sent" in < 200 ms with no network.
- Delivery: every command delivered once across 1,000 randomized drop/duplicate/delay runs.
- Mac: event-loop lag < 100 ms at p99 during a task run.
