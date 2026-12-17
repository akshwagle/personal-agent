# Reliability, Direct Encrypted Link and Lid-Closed Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Personal Agent phone app open instantly and work from any network over a direct, end-to-end encrypted phone ↔ Mac link (no Tailscale), let the Mac work with the lid closed above a battery level, fix every open bug found on 2026-12-07, and move both apps to a Claude-style layout (side drawer, separate Plugins section with cross-device connect) plus everyday-ease features, hands-free Hey Baby on phone and Mac with the apps closed, and your own agents as plugins.

**Architecture:** The phone page ships inside the APK and keeps its data and an outbox on the phone. It reaches the Mac through a WebRTC data channel; the existing HTTP API is tunnelled through that channel to the Mac's local mobile server, so all current auth and validation stays. Connection details are sealed with the pairing key and swapped through a tiny owner-owned Cloudflare Worker that never sees task data; Cloudflare STUN/TURN handle address discovery and the blocked-network fallback. A root LaunchDaemon, installed once with the owner's approval, follows the charger and battery level to keep the Mac awake with the lid closed.

**Tech Stack:** Node 22 ESM (`node --test`), SQLite store, `node-datachannel` (libdatachannel) on the Mac, browser `RTCPeerConnection` in Android WebView, Kotlin + `androidx.webkit` (`WebViewAssetLoader`), Cloudflare Workers + Durable Objects (SQLite), Playwright fixtures (`scripts/verify-mobile.mjs`, `scripts/verify-dashboard.mjs`), launchd.

**Spec:** `docs/RELIABILITY_PLAN.md` (read it first) for Tasks 0–13 and 22; the owner's requests of 2026-12-07 (recorded in `docs/PROGRESS.md`, Requests 35–37) for Tasks 14–21. Also read `CLAUDE.md`, `docs/CLAUDE_CODE_HANDOFF.md`, `docs/PROGRESS.md` (Requests 31–33).

## Global Constraints

- Zero cost to run: only free tiers (Cloudflare Workers Free 100,000 requests/day; Durable Objects SQLite on Free; Cloudflare TURN free up to 1,000 GB/month; `stun.cloudflare.com` free and unlimited). No paid service, no domain purchase.
- No middleware may read or carry task data. Only sealed connection details (offer/answer/ICE, each a few hundred bytes) pass through the Worker. TURN only ever forwards DTLS-encrypted bytes.
- Every connection detail is sealed with the pairing key using the existing `src/e2e.js` (`seal(key, payload, { pairId, direction, counter })`, `open(...)`) and `public/mobile/relay.js` (async browser twins). A detail that fails to open is dropped silently.
- No size limit for commands, results or files: bodies are streamed in 16 KiB chunks over one ordered, reliable data channel.
- Keep ChatGPT Business as the agent runtime. Keep exact-action approvals.
- Keep credentials, Keychain contents and private app data out of logs, prompts, Git and uploads. Phone evidence = `PA-OPEN` timing lines and `dumpsys` summaries only, never screenshots of other apps.
- Lid-closed setting: default 10 %, minimum 10 %, maximum 90 %; charger in = always awake; uninstall restores `pmset -a disablesleep 0`.
- UI copy follows the current Claude-style theme (`docs/UI_THEME_PLAN.md`): sentence case, verb-first buttons, no error banner for ordinary offline. Offline line text exactly: `Your Mac is offline. Commands will send when it is back.` Battery line exactly: `Mac battery low, tasks will wait.`
- Commits: on branch `reliability-2026-12`, plain messages, no co-author or tool attribution lines (owner preference).
- Mac runner: when the session cannot run Mac commands directly, use `.goal-evidence/claude-handoff/runner/request` (`<seq> quick [ids]|verify|android|restart`); `verify` re-reads the working tree, so make no source edits while it runs.

## Review Focus

1. **Phone switches networks mid-task (Wi-Fi → cellular).** Expect the link to reconnect by itself (ICE restart or new peer) and the outbox to resend once; the Mac must not run the command twice. Test in Task 8 (`reconnects after the channel closes and resends the outbox once`).
2. **Mac asleep or off when the phone sends.** Expect the command to stay in the outbox with `Your Mac is offline. Commands will send when it is back.` and to send when the Mac appears, even after the app was closed and reopened. Test in Task 4 (`outbox survives reload`) and Task 8.
3. **Signaling Worker forged, replayed or reordered messages.** Expect them to be ignored, never to change the peer's DTLS fingerprint. Test in Task 6 (`rejects a detail sealed for the wrong direction or with a reused counter`).
4. **Very large result or file (50 MB) or a slow phone.** Expect streaming with back-pressure (`bufferedAmount` ≤ 1 MiB) and no memory spike. Test in Task 5 (`streams 50 MB in order without holding it all`) and Task 7.
5. **Battery crosses the level during a long task while the lid is closed.** Expect the running task to pause at a safe point, nothing new to start, the phone to show the battery line, and work to resume after charging. Test in Task 11 (`pauses at threshold and resumes on charge`).

---

## File Structure

| File | Responsibility |
|---|---|
| `src/sync.js` | Section hashing for `/api/sync` (pure). |
| `src/mobile-server.js` | Adds `GET /api/sync`; accepts tunnelled requests from the Mac link. |
| `public/mobile/local-store.js` | Phone section cache + outbox (pure, storage injected). |
| `public/mobile/link-frames.js` | Frame format and chunking shared by phone and Mac (pure ESM, no Node imports; imported by `src/` too). |
| `relay/worker/src/room.js` | Signaling room logic (pure, used by the Worker and by the local test server). |
| `relay/worker/src/index.js` | Cloudflare Worker + Durable Object adapter; TURN credential minting. |
| `relay/worker/wrangler.toml` | Worker config. |
| `scripts/signal-dev.mjs` | Local Node signaling server built on `room.js` for tests and offline development. |
| `src/direct-link.js` | Mac side: `node-datachannel` peer, sealed signaling, tunnel to the local mobile server. |
| `public/mobile/direct-link.js` | Phone side: `RTCPeerConnection`, sealed signaling, `request()` over the channel, reconnect. |
| `src/link-pairing.js` | QR offer v2 (signal URL, pairId, token, Mac public key) and phone join. |
| `src/stay-awake-policy.js` | Pure decision: stay awake or sleep, accept work or hold. |
| `native/power-helper/personal-agent-power.sh` | Root helper loop (reads config, calls `pmset`). |
| `native/power-helper/local.personal-agent.power.plist` | LaunchDaemon. |
| `scripts/power-helper.mjs` | Install/uninstall/status of the helper (one admin prompt). |
| `src/mac-notify.js` | Mac banners filtered by per-plugin switches. |
| `mobile/android/.../MainActivity.kt` | WebViewAssetLoader origin, QR join, removes Tailscale origin. |
| `mobile/android/.../AgentOrigin.kt` | Replaced by fixed asset origin; tailnet parsing removed. |
| `public/shared/drawer.js`, `public/shared/drawer.css` | Side drawer used by both the phone page and the Mac dashboard. |
| `public/shared/plugins-view.js`, `public/shared/plugins.css` | Plugins grid (logo, name, Connect/Manage) shared by phone and Mac. |
| `public/assets/plugins/*.svg`, `public/assets/plugins/NOTICE.md` | Official brand marks of each connectable app and their usage terms. |
| `src/plugins.js` | Extended: catalog with `logo`, per-device connection state, cross-device offers. |
| `src/connect-offers.js` | Cross-device "use this account on your other device too?" offers (pure state machine + store). |
| `mobile/android/.../ShareReceiver.kt` | Android share sheet target ("Send to Personal Agent"). |
| `mobile/android/.../AskTileService.kt`, `AskWidget.kt` | Quick Settings tile and home-screen widget that open the composer. |
| `mobile/android/.../NativeLink.kt`, `LinkFrames.kt`, `LinkSeal.kt` | Kotlin twin of the direct link (Tasks 5–8) so the phone reaches the Mac with the app closed. |
| `mobile/android/.../VoiceFlow.kt` | Pure state machine for a hands-free command: heard → listening → sent → waiting for approval → done. |
| `mobile/android/.../PairingVault.kt` | Pairing secrets in Android Keystore-encrypted storage, shared by the service and the page. |
| `native/Listener/ListenerApp.swift`, `native/Listener/Info.plist`, `native/VoiceFlow.swift` | Mac background listener (no window, no Dock icon) that hears Hey Baby while the desktop app is closed. |
| `src/voice-route.js` | Loopback route for Mac voice commands and cross-device de-duplication of one spoken command. |
| `src/agents/manifest.js`, `src/agents/a2a-client.js`, `src/agents/mcp-client.js`, `src/agents/registry.js`, `src/agents/router.js` | Bring-your-own agents: formats, clients, registry and delegation by the main agent. |

---

### Task 0: Branch, checkpoint and baseline

**Files:** none changed.

- [x] **Step 1:** `git switch -c reliability-2026-12` then `git add -A` and `git status --short | grep -E "credentials|token|\.env|push-key|service-account"` → Expected: no output (all such files are gitignored). If anything prints, unstage it.
- [x] **Step 2:** `git commit -m "Checkpoint before reliability work"`
- [x] **Step 3:** Run `npm test` → Expected: all pass except tests that need live Mac services (record the exact failing names in `docs/PROGRESS.md` as the baseline; on 2026-12-07 these were the 12 LaunchAgent/HTTPS/memory tests that only pass on the Mac).
- [x] **Step 4:** Run the Mac aggregate (`bash .goal-evidence/claude-handoff/cold-launch.sh verify` or runner `verify`) → Expected: `passed 55, pending 20, failed 0`.

### Task 1: Runner and evidence fixes

**Files:**
- Modify: `.goal-evidence/claude-handoff/cold-launch.sh` (untracked, keep it untracked)

- [x] **Step 1:** In the `quick` Android block, split one result into two: `PASS android build` / `FAIL android build` (gradle tests + assemble + sign) and `PASS android install` / `SKIP android install (no phone on USB)` / `FAIL android install`. A missing phone must never print `FAIL`.
- [x] **Step 2:** Confirm the `android` action launches with `am start -W -n local.personalagent.android/.MainActivity` (not `monkey`, which fails with "Shell does not have permission to access user 150" on this Samsung) and that every diagnostic line ends in `|| true` under `set -euo pipefail`.
- [x] **Step 3:** Run `bash -n .goal-evidence/claude-handoff/cold-launch.sh` → Expected: no output. Run runner `quick` with the phone unplugged → Expected summary contains `SKIP android install (no phone on USB)` and no `FAIL android`.

### Task 2: Flaky browser fixtures (use superpowers:systematic-debugging)

**Files:** determined by the root cause; likely `scripts/verify-dashboard.mjs`, `scripts/verify-mac-desktop*.mjs`, `reelmind` dashboard e2e.

Known intermittent failures (each passed on rerun): `drive-mcp-read-browser` (30 s timeout, verify 25), `github-issue-label-browser` (`#github-issue-label-grant` check timed out while "scrolling into view", verify 34), `mac-desktop-app-fixture` ("Timed out waiting for rejected fixture launch", verify 34), `reelmind-suite` (dialog `[data-pdf-page="1"][data-rendered="true"]` not visible in 90 s, verify 34).

- [x] **Step 1:** For each id, run it 10 times in a row (`QUICK_ONLY=<id> bash .goal-evidence/claude-handoff/cold-launch.sh quick` or runner `quick <id>`) and record pass count.
- [x] **Step 2:** For any id below 10/10, follow systematic-debugging Phase 1–3: capture the Playwright trace (`trace: "retain-on-failure"`), find what the page was doing (overlay, sticky header covering the target, animation, slow PDF render, CPU load from a parallel suite). Write the root cause into `docs/PROGRESS.md`.
- [x] **Step 3:** Fix the root cause (e.g. scroll the sticky header out of the way, wait on the app's own ready signal instead of a fixed timeout, serialize the heavy suite). Never only raise a timeout.
- [x] **Step 4:** Re-run each fixed id 10 times → Expected: 10/10.
- [x] **Step 5:** Commit `Fix intermittent browser fixtures`.

### Task 3: `/api/sync` endpoint

**Files:**
- Create: `src/sync.js`
- Modify: `src/mobile-server.js` (new route next to `/api/today`)
- Test: `tests/sync.test.js`, `tests/mobile-cloud.test.js` (append)

**Interfaces:**
- Produces: `syncSections(sections: Record<string, unknown>, have: Record<string, string>) -> { hashes: Record<string,string>, changed: Record<string, unknown> }` where each hash is the first 16 hex chars of SHA-256 of `JSON.stringify(value)`.
- Produces: `GET /api/sync?have=<section>:<hash>,<section>:<hash>` → `200 { online: boolean, hashes: {...}, changed: {...}, cloud?: {id,label,model} }`. Sections: `today` (same list as `/api/today`), `inbox`, `routines`, `habits`, `plugins`, `notifications` (same shapes as their existing GET routes for this device).

- [x] **Step 1: Write failing tests**

```js
test("only changed sections are returned and hashes are stable", () => {
  const first = syncSections({ today: [1], inbox: [] }, {});
  assert.deepEqual(Object.keys(first.changed).sort(), ["inbox", "today"]);
  const second = syncSections({ today: [1], inbox: [] }, first.hashes);
  assert.deepEqual(second.changed, {});
  assert.equal(second.hashes.today, first.hashes.today);
  assert.match(first.hashes.today, /^[0-9a-f]{16}$/);
});
test("unknown or malformed have entries are ignored", () => {
  assert.deepEqual(Object.keys(syncSections({ today: [] }, { nope: "x", today: "zz" }).changed), ["today"]);
});
```

Append to `tests/mobile-cloud.test.js`: `"sync returns every section first, then nothing until a task changes"` (pair, `GET /api/sync` → six sections; repeat with returned hashes → `changed` is `{}`; create a task; repeat → only `today` changed; unpaired request → 401; a `have` string over 512 chars → 400).

- [x] **Step 2:** `node --test tests/sync.test.js` → Expected: FAIL (module missing).
- [x] **Step 3:** Implement `syncSections` and the route; parse `have` with `/^([a-z]{1,16}):([0-9a-f]{16})$/` per comma item.
- [x] **Step 4:** `node --test tests/sync.test.js tests/mobile-cloud.test.js` → Expected: PASS.
- [x] **Step 5:** Commit `Add /api/sync delta endpoint`.

### Task 4: Phone local store, outbox and one sync loop

**Files:**
- Create: `public/mobile/local-store.js`
- Modify: `public/mobile/app.js` (replace the per-screen loaders in `refreshVisible()` with one `/api/sync` call; render from the store first)
- Modify: `src/mobile-server.js` assets map + `public/mobile/sw.js` shell list (add `/local-store.js`); `mobile/android/app/build.gradle.kts` `preparePhoneShell` include list
- Test: `tests/local-store.test.js`, `scripts/verify-mobile.mjs` (new scenario `offline-first`)

**Interfaces:**
- Produces: `createLocalStore({ storage, deviceId }) -> { get(section), put(section, value, hash), hashes(): Record<string,string>, clear() }` — keys prefixed `pa.<deviceId>.`; a corrupt JSON entry reads as `undefined`.
- Produces: `createOutbox({ storage, deviceId, now = Date.now }) -> { add({ path, body }) -> { key, createdAt }, pending(): Array<{key,path,body,createdAt,attempts}>, attempt(key), done(key), clear() }`. Only `/api/commands/understand`, `/api/commands/approve`, `/api/commands/receipt`, `/api/habits/respond` may be queued; others throw `TypeError`. Every queued body must already contain its `requestId` (the Mac de-duplicates on it).
- Consumes: Task 3 `/api/sync`.

- [x] **Step 1: Write failing tests** (`tests/local-store.test.js`, with a `Map`-backed fake `storage`):
  - `"sections round-trip and corrupt entries read as undefined"`
  - `"outbox survives reload"` (new store on the same storage sees the pending item)
  - `"outbox refuses paths that are not commands"` (`/api/pair` throws `TypeError`)
  - `"done removes exactly one item"`
- [x] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [x] **Step 5:** In `app.js`: on start, render Today, Inbox and Settings from the store before any network call; `refreshNow()` (added 2026-12-07) calls `api("/api/sync?have=" + ...)` once, writes changed sections to the store, re-renders only changed sections; remove the separate `loadRoutines`/`loadHabits`/`/api/today` calls from the refresh path (keep them for explicit user actions). When a command is submitted and the Mac is unreachable, put it in the outbox and show the exact offline line; flush the outbox in order after each successful sync; never show the red error banner for status 0.
- [x] **Step 6:** Add `offline-first` to `scripts/verify-mobile.mjs`: pair, load data, stop the fixture server, reload → Today still lists the task; submit a safe command → text `Your Mac is offline. Commands will send when it is back.` visible and no `[role=alert]` visible; restart the server → the command runs exactly once (`store.list().tasks` grows by 1).
- [x] **Step 7:** Run `node --test tests/local-store.test.js` and `node scripts/verify-mobile.mjs offline-first` and the full `node scripts/verify-mobile.mjs` → Expected: PASS. Bump `sw.js` cache to `v15`.
- [x] **Step 8:** Commit `Phone shows saved data at once and queues commands offline`.

### Task 5: Link frames (shared by phone and Mac)

**Files:**
- Create: `public/mobile/link-frames.js`
- Test: `tests/link-frames.test.js`

**Interfaces:**
- Produces: `const CHUNK = 16384;`
- Produces: `encodeRequest({ id, method, path, headers, body }) -> Generator<string|Uint8Array>` and `encodeResponse({ id, status, headers, body }) -> Generator<...>`: first a JSON text frame `{ t: "req"|"res", id, method?, path?, status?, headers, size }`, then binary chunks of at most `CHUNK` bytes, each prefixed with the 16-byte id (UUID bytes), then a text frame `{ t: "end", id }`.
- Produces: `createAssembler({ maxBytes = 512 * 1024 * 1024 }) -> { push(frame) -> null | { kind: "req"|"res", id, method?, path?, status?, headers, body: Uint8Array } }`; throws `RangeError` when `size` exceeds `maxBytes` or a chunk overruns `size`.
- Body helpers: `textBody(string) -> Uint8Array`, `bodyText(Uint8Array) -> string`.

- [x] **Step 1: Failing tests:** `"a small request round-trips"`, `"streams 50 MB in order without holding it all"` (generator yields lazily: assert the generator has not produced frame 3 before it is pulled; reassembled SHA-256 equals the input's), `"interleaved ids reassemble independently"`, `"oversize and overrun are rejected"`.
- [x] **Step 2:** Run → FAIL. **Step 3:** Implement with `TextEncoder`/`TextDecoder` only (no Node imports, so the same file runs in the WebView). **Step 4:** Run → PASS.
- [x] **Step 5:** Commit `Add chunked link frames`.

### Task 6: Signaling room, Worker and TURN credentials

**Files:**
- Create: `relay/worker/src/room.js`, `relay/worker/src/index.js`, `relay/worker/wrangler.toml`, `relay/worker/package.json`, `relay/worker/README.md`, `scripts/signal-dev.mjs`
- Test: `tests/signal-room.test.js`, `tests/link-seal.test.js`

**Interfaces:**
- Produces (pure): `createRoom({ now = Date.now, ttlMs = 600_000, maxQueued = 64, maxBytes = 8192 }) -> { join(side: "mac"|"phone", token: string, send: (msg: string) => void) -> () => void, deliver(from: side, token, msg: string) -> "sent"|"queued"|"rejected" }`. The first `join` stores SHA-256(token); later joins and deliveries must match it (constant-time compare). Messages over `maxBytes` are rejected. Queued messages expire after `ttlMs`.
- Produces (Worker): route `GET /v1/room/:pairId?side=mac|phone` with `Authorization: Bearer <token>` upgrades to a WebSocket held by Durable Object `Room` (SQLite class, hibernation API `ctx.acceptWebSocket`); every text message from one side is forwarded to the other side or queued. Route `POST /v1/turn/:pairId` (same bearer) returns `{ iceServers }` from `POST https://rtc.live.cloudflare.com/v1/turn/keys/$TURN_KEY_ID/credentials/generate-ice-servers` with `Authorization: Bearer $TURN_KEY_API_TOKEN`, body `{"ttl": 86400}` (Cloudflare answers 201 with an `iceServers` array). Secrets: `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` via `wrangler secret put`.
- Produces (sealing, in `src/direct-link.js` and `public/mobile/direct-link.js` from Tasks 7–8): every room message is `JSON.stringify({ c: counter, s: seal(key, detail, { pairId, direction: "to-laptop"|"to-phone", counter }) })`. The Mac checks counters with `createReceiver` from `src/e2e.js`; the phone applies the same rule in `public/mobile/direct-link.js` (keep the last accepted counter per direction in `localStorage`, drop any counter ≤ it).
- `scripts/signal-dev.mjs --port 8788` serves the same two routes on loopback (WebSocket server from the `ws` npm package as a dev dependency; tests connect with Node 22's built-in `WebSocket`). Its TURN route returns `{ iceServers: [] }`: loopback host candidates are enough for tests.

- [x] **Step 1: Failing tests:** `signal-room.test.js`: `"forwards between sides and queues while the other side is away"`, `"a wrong token is rejected after the first join"`, `"oversize messages are rejected"`, `"queued messages expire"`. `link-seal.test.js`: `"rejects a detail sealed for the wrong direction or with a reused counter"` (Node `seal` → browser-style `open` from `public/mobile/relay.js` and back, as `tests/phone-relay.test.js` already does).
- [x] **Step 2:** Run → FAIL. **Step 3:** Implement `room.js`, the Worker adapter, `signal-dev.mjs`. Add `relay/worker/README.md` with the owner steps (Task 22). **Step 4:** Run → PASS; also `cd relay/worker && npx wrangler deploy --dry-run` → Expected: build succeeds.
- [x] **Step 5:** Commit `Add signaling room, Worker and TURN credential route`.

### Task 7: Mac side of the direct link

**Files:**
- Create: `src/direct-link.js`
- Modify: `src/main.js` (start the link after pairing), `package.json` (dependency `node-datachannel`, pin exact version)
- Test: `tests/direct-link.test.js`

**Interfaces:**
- Consumes: Task 5 frames, Task 6 room protocol and sealing, `src/e2e.js`.
- Produces: `createDirectLink({ signalUrl, pairId, token, key, mobilePort, origin, fetchFn = fetch, rtc = nodeDatachannel, iceServers = async () => [], log }) -> { start(), stop(), state(): "idle"|"waiting"|"connected", stats(): { path: "direct"|"relay"|null, rttMs: number|null } }`.
  - Joins the room as `mac`, answers sealed offers, adds sealed ICE candidates, opens one ordered reliable channel `pa`.
  - Each assembled request becomes `fetchFn("http://127.0.0.1:" + mobilePort + path, { method, headers: { ...headers, Origin: origin, Host: "127.0.0.1:" + mobilePort }, body })`; only paths starting with `/api/` are forwarded; the response is streamed back with `encodeResponse`, honoring `channel.bufferedAmount` ≤ 1 MiB (wait for `bufferedAmountLow`).
  - Reconnects the room WebSocket with backoff 1 s → 60 s; closes the peer after 10 min without traffic.
- [x] **Step 1: Failing tests** (two `node-datachannel` peers on loopback with `scripts/signal-dev.mjs` started in-process; the phone side uses a thin Node test peer built from the same frames): `"a tunnelled GET reaches the mobile server with the configured origin"`, `"a 50 MB response streams with back-pressure"`, `"paths outside /api/ are refused with 404"`, `"a forged offer from the room is ignored"`.
- [x] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [x] **Step 5:** Commit `Mac answers the direct encrypted link`.

### Task 8: Phone side of the direct link

**Files:**
- Create: `public/mobile/direct-link.js`
- Modify: `public/mobile/app.js` (`api()` uses the link when the page runs from the asset origin), `src/mobile-server.js` assets, `sw.js`, gradle include list
- Test: `scripts/verify-mobile.mjs` new scenario `direct-link`

**Interfaces:**
- Consumes: Tasks 5–7.
- Produces: `createPhoneLink({ signalUrl, pairId, token, key, turnUrl }) -> { request(method, path, body?) -> Promise<{ status, headers, body: Uint8Array }>, state(): "offline"|"connecting"|"connected", onState(fn), close() }`. `request` rejects with `ApiError(..., 0)` when not connected within 5 s.
- `app.js`: `api()` keeps its signature; when `location.origin === "https://appassets.androidplatform.net"` it calls `phoneLink.request` and parses JSON exactly as today.
- [x] **Step 1:** Add scenario `direct-link` (Chromium page served from a local origin acting as the phone, `scripts/signal-dev.mjs`, the real Mac `createDirectLink` against the fixture mobile server): pair, run a safe command end to end, fetch a 20 MB file share result, then close the channel (`pc.close()` on the Mac side) and submit another command → `"reconnects after the channel closes and resends the outbox once"` (exactly one new task).
- [x] **Step 2:** Run `node scripts/verify-mobile.mjs direct-link` → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS, then the full `node scripts/verify-mobile.mjs` → PASS.
- [x] **Step 5:** Commit `Phone talks to the Mac over the direct encrypted link`.

### Task 9: Pairing v2 and removal of Tailscale

**Files:**
- Create: `src/link-pairing.js`
- Modify: `src/main.js`, `public/index.html` + `public/dashboard.js` (pairing card shows the new QR), `mobile/android/.../MainActivity.kt` (setup screen: scan or paste code; `WebViewAssetLoader` for `https://appassets.androidplatform.net/` serving `assets/phone-shell/`), `AgentOrigin.kt` (delete tailnet parsing; keep task/event id checks), `ShellCache.kt` (delete; pages now come from the APK), `scripts/mobile-preflight.mjs` (drop Tailscale checks; report link state), `docs/DOD.json` (rename Tailscale proofs to link proofs)
- Test: `tests/link-pairing.test.js`, `AgentOriginTest.kt` (update), `scripts/verify-mobile.mjs` pairing scenarios

**Interfaces:**
- Produces: `createLinkOffer({ signalUrl, now }) -> { uri, pairId, token, privateKey, expiresAt }` with `uri = "pa2://pair?s=<signalUrl>&p=<pairId>&t=<token>&k=<macPublicKey>&e=<expiresAt>"`; expires in 10 min.
- Produces: `phoneJoinV2(uri, now) -> { pairId, token, key, signalUrl, hello }` (phone derives `key` with `deriveKey`; `hello` is its public key sent as the first room message, counter 0).
- Mac stores `{ signalUrl, pairId, token, key }` in the Keychain entry `direct-link` via `createKeychainSecrets`; never in settings or logs.
- The mobile server's configured origin becomes `https://appassets.androidplatform.net` (the WebView asset origin); `createMobileServer` keeps rejecting any other `Origin` on POST, and the Mac link (Task 7) sends exactly this origin with `Host: 127.0.0.1:<port>`.
- [x] **Step 1: Failing tests:** `"an expired code is refused"`, `"both sides derive the same key"`, `"the URI never contains the private key"`, Kotlin `"only asset-origin pages and known task or event ids are allowed"`.
- [x] **Step 2–4:** FAIL → implement → PASS (`node --test`, `./gradlew testDebugUnitTest`).
- [x] **Step 5:** `grep -rln "ts\.net\|tailscale\|Tailscale" src public mobile/android/app/src scripts --include=*.js --include=*.mjs --include=*.kt --include=*.html` → Expected: no output (Tailscale remains only in `docs/`).
- [x] **Step 6:** Commit `Pair by QR over the direct link and remove Tailscale`.

### Task 10: Mac hardening

**Files:**
- Modify: `src/workspace.js:175-190`, `src/github-issue-branch.js:94`, `src/github-pr-review.js:74`, `src/github-isolated-transfer.js:56` (replace `spawnSync` in code reachable from an HTTP request with an async `spawn` wrapper `runAsync(cmd, args, { input, timeoutMs }) -> Promise<{ code, stdout, stderr }>` placed in `src/run-async.js`)
- Create: `src/loop-lag.js` (`createLoopLagMonitor({ intervalMs = 50 }) -> { p99(): number, stop() }` using `perf_hooks.monitorEventLoopDelay`)
- Test: `tests/run-async.test.js`, `tests/loop-lag.test.js`

- [x] **Step 1: Failing tests:** `"runAsync times out and kills the child"`, `"a file task does not hold the event loop over 100 ms"` (start the monitor, run the workspace file helper on a fixture task, assert `p99() < 100`).
- [x] **Step 2–4:** FAIL → implement → PASS; run the existing `tests/workspace*.test.js` and GitHub tests → PASS.
- [x] **Step 5:** Commit `Keep the Mac responsive while tasks run`.

### Task 11: Lid-closed work above a battery level

**Files:**
- Create: `src/stay-awake-policy.js`, `native/power-helper/personal-agent-power.sh`, `native/power-helper/local.personal-agent.power.plist`, `scripts/power-helper.mjs`
- Modify: `src/power-policy.js` (`holdReason` uses the policy), `src/worker.js` (pause running task at the next safe checkpoint when held), `src/server.js` + `public/index.html`/`public/dashboard.js` (Settings field), `public/mobile/index.html`/`app.js` (battery line), `scripts/install.sh` (one question), `src/away.js` (Away mode becomes this setting; remove the 12-hour and plugged-in-only rules)
- Test: `tests/stay-awake-policy.test.js`, `tests/power-helper.test.js`, `tests/power-policy.test.js` (update)

**Interfaces:**
- Produces: `decide({ source: "ac"|"battery", percent: number, enabled: boolean, threshold: number }) -> { stayAwake: boolean, acceptWork: boolean, reason: "charging"|"above-threshold"|"battery-low"|"off" }`. Rules: `!enabled` → `{false, true, "off"}` (normal Mac behavior); `ac` → `{true, true, "charging"}`; `percent > threshold` → `{true, true, "above-threshold"}`; else `{false, false, "battery-low"}`. `threshold` is clamped to 10–90.
- Config file `~/Library/Application Support/Personal Agent/power.conf`, exactly two lines `enabled=1|0` and `threshold=<10-90>`; written by the app with mode 0644.
- Helper (root, every 30 s): reads `pmset -g batt`, reads the config with strict line regexes (anything else = disabled), applies `pmset -a disablesleep 1|0` only when it changes, logs one line per change to `/var/log/personal-agent-power.log`. No other command is ever run.
- `scripts/power-helper.mjs install|uninstall|status`: install copies the script to `/Library/PrivilegedHelperTools/personal-agent-power.sh` (root:wheel 0755) and the plist to `/Library/LaunchDaemons/` (root:wheel 0644) and loads it, all inside one `osascript ... with administrator privileges` call whose command text is fixed; uninstall unloads, deletes both, and runs `pmset -a disablesleep 0`.
- `install.sh` asks once: `Let Personal Agent keep this Mac working with the lid closed while it is charging or above a battery level you choose? macOS will ask for your password once. [y/N]`.
- [x] **Step 1: Failing tests:** `stay-awake-policy.test.js`: `"charging always stays awake"`, `"above threshold on battery stays awake"`, `"at threshold on battery sleeps and holds work"`, `"threshold is clamped to 10..90"`, `"disabled leaves the Mac alone"`. `power-helper.test.js` (run the shell script with `PMSET` and `CONF` overridden to fakes): `"malformed config means disabled"`, `"applies pmset only on change"`. `worker` test: `"pauses at threshold and resumes on charge"`.
- [x] **Step 2–4:** FAIL → implement → PASS (`node --test`).
- [~] (owner: install the helper and check the lid-closed behaviour live) **Step 5:** Owner-gated live check is listed in Task 22, not run here.
- [x] **Step 6:** Commit `Work with the lid closed above a chosen battery level`.

### Task 12: Notifications that actually arrive

**Files:**
- Create: `src/mac-notify.js`
- Modify: `src/main.js` (call it where inbox items are created), `src/server.js` (already stores `macPluginNotifications`)
- Modify: `public/mobile/app.js` (when a sync brings a new inbox item whose source switch is on, post `{ id, action: "notify", source, title }` to the `PersonalAgentAndroidDevice` bridge)
- Modify: `AgentDevice.kt`, `DevicePlugins.kt` (accept `notify` with exactly 4 keys, `source` in the plugin/general source list, `title` ≤ 120 chars; post a local notification on channel `updates` if notification permission is granted)
- Test: `DevicePluginsTest.kt` (`"notify accepts only known sources and short titles"`)
- Test: `tests/mac-notify.test.js`

**Interfaces:**
- Produces: `createMacNotifier({ run, settings }) -> { notify({ source: string, title: string }) -> Promise<boolean> }`; uses `run("osascript", ["-e", 'display notification "<title>" with title "Personal Agent"'])` with the title escaped (`"` and `\` removed, max 120 chars); returns `false` without running anything when `settings.setting("macPluginNotifications", {})[source] === false`.
- [x] **Step 1: Failing tests:** `"a muted plugin sends nothing"`, `"titles cannot break out of the AppleScript string"`, `"unmuted sources notify once"`.
- [x] **Step 2–4:** FAIL → implement → PASS.
- [x] **Step 5:** Commit `Deliver Mac notifications per plugin`.

### Task 13: Phone light mode

**Files:**
- Modify: `mobile/android/.../WakeWordService.kt` (do not start, and stop listening, while `PowerManager.isPowerSaveMode` or battery < 15 %; resume on `ACTION_POWER_SAVE_MODE_CHANGED`/battery changes), `MainActivity.kt` (register `ServiceWorkerController` client once, not on every `connect`; keep `PA-OPEN` traces only when `BuildConfig.DEBUG` or the `paTrace` preference is on)
- Test: `mobile/android/app/src/test/.../WakePolicyTest.kt` for a pure `WakePolicy.shouldListen(powerSave: Boolean, batteryPercent: Int, enabled: Boolean): Boolean`

- [x] **Step 1:** Failing tests `"battery saver stops listening"`, `"below 15 percent stops listening"`, `"enabled and healthy listens"`.
- [x] **Step 2–4:** FAIL → implement → `./gradlew testDebugUnitTest` PASS.
- [x] **Step 5:** Use claude-android-qa-plugin:android-emulator-qa on the emulator: launch, toggle battery saver (`adb shell settings put global low_power 1`), confirm in logcat that listening stopped; restore.
- [x] **Step 6:** Commit `Hey Baby rests in battery saver and on low battery`.

### Task 14: Claude-style navigation (side drawer, no bottom bar) on phone and Mac

Reference look: the owner's screenshot of the Claude Android app — top-left menu icon, centered greeting with the mark, one rounded composer at the bottom ("Type or hold to talk", plus button on the left, microphone and voice buttons on the right). Follow it in spirit with Personal Agent's own mark and wording; do not copy Claude's logo or assets.

**Files:**
- Create: `public/shared/drawer.js`, `public/shared/drawer.css` (served to both pages; add to `src/server.js` and `src/mobile-server.js` asset maps, `sw.js`, gradle include list)
- Modify: `public/mobile/index.html`, `public/mobile/app.js`, `public/mobile/app.css` (remove `#navigation` bottom bar; top bar = menu button left, new-command button right; Command screen = greeting + composer pinned to the bottom)
- Modify: `public/index.html`, `public/dashboard.js`, `public/dashboard.css` (replace the top `.nav` links with the same drawer; on widths ≥ 64rem the drawer stays open as a left sidebar)
- Modify: `mobile/android/.../MainActivity.kt` (delete the native `navigation` tab bar, `tabButton`, `updateTabs`, `switchTab`; the Android back key closes the drawer first via `window.personalAgentBack()` returning `true` when it handled the press)
- Test: `tests/drawer.test.js` (pure parts), `scripts/verify-mobile.mjs` scenario `drawer`, `scripts/verify-dashboard.mjs` scenario `drawer`

**Interfaces:**
- Produces: `drawerModel(state: { open: boolean, current: string, focus: string|null }, action: { type: "open"|"close"|"escape"|"select", id?: string }) -> state` (pure; on `close`/`escape`/`select` sets `focus: "menu-button"`, on `open` sets `focus` to the first item id).
- Produces: `createDrawer({ root: HTMLElement, items: Array<{ id, label, icon, href }>, onNavigate(id) }) -> { open(), close(), isOpen(): boolean, setCurrent(id), setRecents(Array<{ id, title, href }>) }`.
- Drawer items, in order: `New command`, `Tasks`, `Inbox`, `Plugins`, `Settings`; below them a `Recent` list (last 20 tasks from the local store, Task 4) and, at the bottom, the connection line from Task 8 (`Connected directly` / `Your Mac is offline. Commands will send when it is back.`).
- Drawer is a modal sheet on narrow screens: focus moves into it, `Escape` and a scrim tap close it, focus returns to the menu button (vectorlab-ux-skills:keyboard, vectorlab-ux-skills:surfaces). Opening animates transform only, 200 ms, none under `prefers-reduced-motion`.
- `window.personalAgentBack(): boolean` (phone) — closes drawer, else navigates back inside the page, else returns `false` so the native app handles it.

- [x] **Step 1: Failing tests:** `tests/drawer.test.js` (jsdom-free: test the pure `drawerModel` reducer that `createDrawer` uses) — `"opening moves focus target to the first item"`, `"escape closes and returns focus to the menu button"`, `"current item is marked with aria-current=page"`. Browser scenarios `drawer`: phone at 390 px — no element with id `navigation` exists; menu button opens the drawer; choosing `Inbox` shows Inbox and closes the drawer; Android back (`personalAgentBack()`) closes an open drawer and returns `true`; Mac at 1280 px — sidebar visible without clicking; at 375 px it behaves like the phone.
- [x] **Step 2–4:** FAIL → implement → PASS; run full `node scripts/verify-mobile.mjs` and `node scripts/verify-dashboard.mjs` and update every existing step that clicked a bottom-bar or top-nav link to use the drawer (search `getByRole("link", { name: "Today"` etc.).
- [x] **Step 5:** Use vectorlab-ux-skills:ux-audit and design:accessibility-review on both pages; fix findings.
- [x] **Step 6:** Commit `Side drawer navigation on phone and Mac`.

### Task 15: Plugins section with logos and Connect buttons (phone and Mac)

**Files:**
- Create: `public/shared/plugins-view.js`, `public/shared/plugins.css`, `public/assets/plugins/{gmail,calendar,drive,slack,github}.svg`, `public/assets/plugins/NOTICE.md`
- Modify: `src/plugins.js` (catalog entries gain `logo: "/assets/plugins/<id>.svg"`), `public/mobile/index.html`/`app.js` (new screen `?view=plugins`; remove the Plugins block from Settings, Settings keeps only notifications, voice, digests, battery level, pairing), `public/index.html`/`dashboard.js` (new `#plugins` page; the old Connections page becomes the per-plugin Manage view), `AgentOrigin.kt` (`plugins` is a known route)
- Test: `tests/plugins.test.js` (extend), browser scenarios `plugins` in both verify scripts

**Interfaces:**
- Consumes: Task 14 drawer (`Plugins` item), `GET /api/plugins` (phone and Mac, existing), `POST /api/plugins/notifications` (existing).
- Produces: `renderPlugins(root, plugins, { onConnect(id), onManage(id), onToggleNotify(id, on) })`. Each card: 40 px logo (rounded square), name, one-line description, then one button: `Connect` when not connected, `Manage` when connected, `Connecting…` (disabled) while a flow runs. Manage opens a sheet with: account shown (e.g. the email), `Notifications from <name>` switch, `Disconnect <name>` (destructive, confirmation names the account — vectorlab-ux-skills:surfaces).
- Logos: download each vendor's official mark from its published brand resources (Google Workspace brand page for Gmail/Calendar/Drive, Slack brand center, GitHub logos page), keep the file unmodified, and record source URL and usage terms in `NOTICE.md`. If a vendor's terms do not allow use in an app's integration list, use a neutral monogram tile for that app instead. Never draw a look-alike.
- [x] **Step 1: Failing tests:** `"every catalog entry has a logo path that exists on disk"`; browser: Plugins screen lists five cards in catalog order, each with an `img` whose `alt` is the app name, a disconnected card shows `Connect`, a connected fixture shows `Manage`; Settings no longer contains any element inside `.plugins`.
- [x] **Step 2–4:** FAIL → implement → PASS.
- [x] **Step 5:** Use frontend-design and vectorlab-ux-skills (page-patterns: list, empty-states, icon-buttons, verbs, colour-palette) for the layout; screenshots at 390 px and 1280 px, light and dark, saved under `.goal-evidence/ui/plugins-*.png` and reviewed.
- [x] **Step 6:** Commit `Plugins section with logos on phone and Mac`.

### Task 16: Connect from either device, offer the other one

Decision recorded with the owner on 2026-12-07: connecting an app on one device asks, right after it succeeds, `Use this <App> account on your <Mac|phone> too?` with `Yes` / `Not now`.

**Design rule:** provider tokens are never copied between devices. `Yes` starts the other device's own sign-in for the same account (pre-filled with the account email via the provider's account hint, e.g. Google `login_hint`), so it is usually one tap there. Agent tasks run on the Mac, so a phone-started connection must end with a Mac grant before tasks can use it; until then the plugin shows `Waiting for your Mac`.

**Files:**
- Create: `src/connect-offers.js`, `docs/decisions/2026-12-cross-device-connect.md`
- Modify: `src/connections.js` (start/finish a connection by id from a phone request), `src/mobile-server.js` (`POST /api/plugins/:id/connect`, `GET /api/connect-offers`, `POST /api/connect-offers/:id/answer`), `src/server.js` (same offer routes for the Mac page), `public/shared/plugins-view.js` (offer banner), `src/mac-notify.js` (Mac banner for an offer), Android (`AgentDevice.kt` local notification for an offer)
- Test: `tests/connect-offers.test.js`, browser scenarios `connect-offer` in both verify scripts

**Interfaces:**
- Produces: `createConnectOffers({ store, now = Date.now, ttlMs = 7 * 86_400_000 }) -> { create({ pluginId, account, from: "mac"|"phone" }) -> Offer, list(forDevice) -> Offer[], answer(id, "yes"|"no") -> Offer, complete(id) -> Offer }` with `Offer = { id, pluginId, account, from, to, state: "asked"|"accepted"|"declined"|"done"|"expired", createdAt }`. One open offer per plugin and target device; a new one replaces the old.
- `account` holds only the display identity (email or workspace name), never a token.
- [x] **Step 1: Spike (no product code):** for each provider (Google apps, Slack, GitHub) read its current OAuth docs and decide how the phone starts a sign-in whose grant lands on the Mac (options: the Mac creates the PKCE authorization URL and the phone opens it in a Custom Tab with a redirect the app can return to the Mac over the link; or the Mac finishes the sign-in itself after `Yes`). Write the chosen flow, its redirect URI and any provider console change in `docs/decisions/2026-12-cross-device-connect.md`. Provider console changes are owner steps: list them; do not ask for credentials in chat.
- [x] **Step 2: Failing tests:** `"connecting on the phone creates one offer for the Mac"`, `"yes starts the Mac sign-in with the same account hint"`, `"no closes the offer and nothing is connected on the other device"`, `"a second connect replaces the open offer"`, `"offers expire after 7 days"`, `"no token ever appears in an offer or an API response"` (scan JSON for `token|secret|refresh`). Browser: connect Gmail fixture on the phone → banner `Use this Gmail account on your Mac too?` appears on the Mac page with `Yes` / `Not now`; `Yes` → Mac fixture sign-in starts with the email hint.
- [x] **Step 3–4:** FAIL → implement → PASS.
- [~] **Mac to phone offer and its Android notification** (owner: the phone has no provider sign-in; see the owner steps in `docs/decisions/2026-12-cross-device-connect.md`).
- [x] **Step 5:** Commit `Offer the same account on the other device after connecting`.

### Task 17: Command screen like a conversation

**Files:** `public/mobile/index.html`, `app.js`, `app.css`; `public/index.html`, `dashboard.js`, `dashboard.css`
- Command screen shows the greeting (existing `#greeting` logic: `Morning|Afternoon|Evening, <name>` with the owner's name from settings), and below it the task conversation: the command bubble, live progress steps as they arrive (from `/api/sync` `today` changes), the result, and the existing approval card inline. Composer pinned to the bottom with placeholder `Type or hold to talk`, `+` (attach file / choose plugin), microphone (hold to talk) and send.
- `Stop` button on a running task calls the existing cancel route; `Why?` stays on the task.
- Up to 3 suggestion chips above the composer when it is empty, from `/api/suggestions` (existing).
- [x] **Step 1: Failing browser test** `conversation`: send a safe command → the command bubble appears at once (< 200 ms, from the outbox), progress lines appear, the result shows in the same thread, `Stop` on a long fixture task cancels it.
- [x] **Step 2–4:** FAIL → implement → PASS. Use frontend-design, vectorlab-ux-skills:loaders and :motion.
- [x] **Step 5:** Commit `Command screen as a conversation`.
- [~] Microphone (hold to talk) and the placeholder `Type or hold to talk`: neither page has a voice input it can start. The Android bridge offers only wake on/off, so no control was added and the old placeholders stay. Hey Baby works as before.
- [~] `+` attach file on the phone: the phone page has no file input (the Android WebView opens no file chooser). Its `+` opens More options with `Choose a plugin`. The Mac `+` attaches through the existing composer.
- [~] Greeting with the owner's name: no owner name is stored in settings, so the greeting stays `Good morning|afternoon|evening`.

### Task 18: Everyday-ease features

Each is small and independent; one commit each.

- [x] **18a Share to Personal Agent (Android):** `ShareReceiver.kt` accepts `ACTION_SEND` for `text/plain`, URLs and single files ≤ 50 MB; opens the composer pre-filled (`Summarize this`, `Save this to Drive`, `Reply to this` as chips). Test: Kotlin unit test for the intent parser; emulator check with `adb shell am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT hello` using claude-android-qa-plugin:android-emulator-qa.
- [~] 18a files: not accepted. The phone has no upload path to the Mac (see Task 17, `+` attach), so only `text/plain` text and links are offered in the share sheet.
- [x] **18b Quick Settings tile and home-screen widget:** `AskTileService.kt`, `AskWidget.kt`: both open the composer with the microphone ready. Test: emulator check that tapping the tile opens the app on Command with the mic active.
- [~] 18b microphone: it starts only while Hey Baby is already listening (the one voice input the app has). With Hey Baby off the tile and widget open the composer with the keyboard. The widget was registered on the emulator but not placed and tapped.
- [x] **18c Actionable notifications:** phone and Mac notifications for approvals carry `Review` (opens the approval card) and, for safe local tasks only, `Approve`; external sends always open the review screen (exact-action approval is kept). Test: `tests/mac-notify.test.js` and `DevicePluginsTest.kt` additions.
- [~] 18c `Approve` button: not shipped, `Review` only. A command the existing classifier calls safe runs at once and never waits, so everything that waits is something it does not call safe, and a notification cannot show the exact preview.
- [~] 18c Mac buttons: `osascript` notifications cannot hold buttons. A waiting item says `Review it in Personal Agent`.
- [~] 18c push notices sent while the app is closed carry only an event id (no content, by design), so they stay tap-to-open the Inbox item.
- [x] **18d Search:** a search field at the top of the drawer filters recents, tasks and inbox from the local store (works offline). Test: browser `search` scenario.
- [x] **18e First-run setup in three steps:** `Pair your phone` → `Connect your apps` (Plugins) → `Try a command` (pre-filled safe example). Skippable, never shown again after finish or skip. Test: browser `first-run` scenario on both pages.
- [x] **18f Desktop shortcuts:** `⌘K` opens the composer from anywhere on the Mac page, `⌘/` opens search, `Esc` closes sheets. Test: dashboard `shortcuts` scenario (vectorlab-ux-skills:keyboard).
- [x] **18g Text size and screen reader:** respect the phone's font scale up to 200 % without clipped text; every icon button has a label and tooltip (vectorlab-ux-skills:icon-buttons). Test: design:accessibility-review on both pages; browser test at 200 % zoom with no horizontal scroll at 390 px.
  - [~] Not checked with TalkBack or VoiceOver, or on the real phone.

### Task 19: Hey Baby with the app closed (hands-free, like Siri or Alexa)

Owner request (2026-12-07): with the phone unlocked and Personal Agent not open, saying "Hey Baby" wakes the agent, it listens, sends the command to the Mac, and finishes it; if the task needs approval it asks, the owner approves, and the agent completes it end to end.

Today `WakeWordService` already listens in a microphone foreground service, but after the wake word it opens the app (overlay trick, `WakeWordService.kt:271-304`) and delivers the command through the WebView. This task makes the whole flow work without opening the app.

**Android limits the implementer must respect (verify each on the owner's Samsung SM-A166P, Android 16):**
- A third-party app cannot use the system hotword chip; listening is the existing Vosk model inside a foreground service of type `microphone`, with its required ongoing notification and the green microphone indicator.
- Android 14+ does not let a `microphone` foreground service start from the background (including `BOOT_COMPLETED`). It must be started while the app is visible (when the owner turns Hey Baby on) and then kept alive: `START_STICKY`, `android:stopWithTask="false"`, restart in `onTaskRemoved`. After a reboot, `BootNotice` posts `Tap to turn Hey Baby back on` (one tap opens the app for a moment and restarts it). Spike first whether the "Display over other apps" exemption allows a direct restart on this phone; record the result in `docs/decisions/2026-12-hey-baby-background.md`.
- Samsung can stop background services: the app asks once to set its battery usage to `Unrestricted` (opens the app's battery settings page); this is an owner step.

**Files:**
- Create: `NativeLink.kt`, `LinkFrames.kt`, `LinkSeal.kt` (Kotlin twins of `public/mobile/link-frames.js`, `public/mobile/direct-link.js`, sealing from `public/mobile/relay.js`; WebRTC from `io.getstream:stream-webrtc-android`, Apache-2.0, pin the version), `VoiceFlow.kt`, `PairingVault.kt`, `docs/decisions/2026-12-hey-baby-background.md`
- Modify: `WakeWordService.kt` (after the command is captured, hand it to `VoiceFlow` instead of opening the app; `onTaskRemoved` restart; speak results with `TextToSpeech`, voice `en-IN`), `AndroidManifest.xml` (`stopWithTask="false"`), `MainActivity.kt` + `public/mobile/app.js` (the page's `api()` calls a new bridge `PersonalAgentAndroidLink` → `NativeLink.request`, so the app and the service share one link and one outbox; the JS link from Task 8 stays for browser clients and tests), `BootNotice.kt` (reboot notice), `DevicePlugins.kt` (bridge actions)
- Test: `VoiceFlowTest.kt`, `LinkFramesTest.kt`, `LinkSealTest.kt` (cross-checked against fixtures produced by the Node code: `tests/fixtures/link-vectors.json` written by a new `scripts/link-vectors.mjs`), browser/emulator checks

**Interfaces:**
- Produces: `NativeLink(context, vault: PairingVault)` with `suspend fun request(method: String, path: String, body: ByteArray?): LinkResponse`, `val state: StateFlow<LinkState>` (`Offline|Connecting|Connected`), `fun close()`. Same frames, sealing, counters and outbox rules as Tasks 4–8 (outbox persisted in app storage, keyed by `requestId`).
- Produces: `PairingVault.save(link: LinkSecrets)`, `PairingVault.load(): LinkSecrets?`, `PairingVault.clear()`; `LinkSecrets(signalUrl, pairId, token, key: ByteArray)` encrypted with an Android Keystore AES-GCM key. The page no longer keeps pairing secrets in `localStorage`.
- Produces: `VoiceFlow.next(state: VoiceState, event: VoiceEvent): Pair<VoiceState, List<VoiceEffect>>` (pure). States: `Idle, Listening, Confirming(text, until), Sending(text), Running(taskId), NeedsApproval(taskId, summary, kind), Done(taskId, spoken), Failed(reason)`. Effects: `Chime, Vibrate, StartCapture, ShowHeard(text) /* 4 s with Cancel */, Send(text), Speak(text), Notify(title, actions), OpenReview(taskId)`.
- Approval rules (keep exact-action approvals): the notification shows the exact action (recipient and the first 120 characters of the text for sends; file name for files). `Approve` is a notification action with `setAuthenticationRequired(true)` so it only works on an unlocked phone; external sends (Slack, Gmail, Calendar invites, GitHub, Drive sharing) need that tap. Voice `yes` approves only safe local tasks (files, reminders, chat) and is accepted within 15 s of the question. `Review` opens the approval card in the app.
- Spoken lines (exact): after wake `Yes?`; after sending `On it.`; Mac offline `Your Mac is offline. I'll send it when it's back.`; approval `This needs your OK. Check the notification.` (safe local: `Should I go ahead? Say yes or no.`); done: the task's own one-line result, else `Done.`; failure `That didn't work. I've put the details in Personal Agent.`

- [~] (owner: repeat the spike on the Samsung; the note is from Android documentation and an emulator) **Step 1: Spike** the background-start rule on the owner's phone (debug build, `adb`), write `docs/decisions/2026-12-hey-baby-background.md`.
- [x] **Step 2: Failing tests:** `VoiceFlowTest`: `"wake then speech sends exactly once after the 4 second cancel window"`, `"cancel during the window sends nothing"`, `"an external send needs the unlocked Approve action and never voice yes"`, `"voice yes within 15 seconds approves a safe local task"`, `"Mac offline queues the command and speaks the offline line"`. `LinkFramesTest`/`LinkSealTest`: decode and open every vector in `tests/fixtures/link-vectors.json`; reject the tampered and replayed vectors.
- [x] **Step 3:** `./gradlew testDebugUnitTest` → FAIL. **Step 4:** Implement. **Step 5:** → PASS; `node --test` still PASS.
- [x] **Step 6: Emulator check** (claude-android-qa-plugin:android-emulator-qa): debug-only broadcast `adb shell am broadcast -a local.personalagent.android.DEBUG_VOICE --es text "make a file hello.txt saying hi" -p local.personalagent.android` with the app swiped away and the fixture Mac + `scripts/signal-dev.mjs` running → logcat shows `Sending`, `Running`, `Done`; the fixture Mac has exactly one new task; no activity was launched (`dumpsys activity activities` has no Personal Agent task). Repeat with a fixture Slack send → an `Approve` notification appears; approving with the emulator unlocked finishes it. The debug broadcast must not exist in release builds (test: `"release manifest has no DEBUG_VOICE receiver"`).
- [x] **Step 7:** Commit `Hey Baby works with the app closed`.
- [~] (owner: needs the physical phone) **Owner live check (listed in Task 22):** phone unlocked, app swiped away, say `Hey Baby`, then `make a file called test saying hello` → hear `On it.` then the result; then a Gmail send → approve from the notification; reboot the phone → one tap on the notice restores listening.

### Task 20: Hey Baby on the Mac with the desktop app closed

Owner request (2026-12-07): like "Hey Siri" on a MacBook, saying "Hey Baby" should work even when the Personal Agent desktop app is closed, then take the command, ask for approval when needed, and finish the task.

Today `native/WakeListener.swift` (on-device `SFSpeechRecognizer`) runs only inside the desktop app. The worker already runs on its own as the LaunchAgent `local.personal-agent.worker`.

**Mac limits to respect:**
- On every Apple-silicon MacBook (and Intel ones with the T2 chip) the built-in microphone is cut off in hardware while the lid is closed. Hey Baby on the Mac therefore works only with the lid open; with the lid closed, the phone's Hey Baby (Task 19) is the way in. The Settings copy must say this.
- macOS asks for Microphone and Speech Recognition permission once for the listener (owner step); the orange microphone dot shows while it listens.

**Files:**
- Create: `native/Listener/ListenerApp.swift` (an `LSUIElement` app: no window, no Dock icon; reuses `WakeListener.swift` and `VoiceCapture.swift`), `native/Listener/Info.plist` (`NSMicrophoneUsageDescription`, `NSSpeechRecognitionUsageDescription`), `native/VoiceFlow.swift` (Swift port of Task 19's `VoiceFlow` rules), `native/tests/VoiceFlowTests.swift` (small executable test compiled by `native/build-desktop.sh test`), `src/voice-route.js`
- Modify: `native/build-desktop.sh` (build and sign `Personal Agent Listener.app` next to the desktop app), `scripts/agent-service.mjs` (install/remove LaunchAgent `local.personal-agent.listener` with `RunAtLoad` and `KeepAlive`), `src/server.js` (mount `src/voice-route.js`), Settings on both pages (`Listen for "Hey Baby" on this Mac` switch with the lid note)
- Test: `tests/voice-route.test.js`, `native/tests/VoiceFlowTests.swift`

**Interfaces:**
- Produces: `POST http://127.0.0.1:<port>/api/voice/command` accepting `{ utteranceId, text, heardAt, device: "mac"|"phone" }` with header `Authorization: Bearer <listener token>`; the token is created at install, stored in the Keychain entry `voice-listener`, and accepted only on loopback. Returns the same shape as the phone's understand route.
- Produces: `createVoiceDeduper({ windowMs = 5000, now = Date.now }) -> { accept({ text, heardAt, device }) -> boolean }`: when the phone and the Mac both hear the same command (same normalized text within 5 s), only the first is accepted, so one spoken command never runs twice.
- Listener flow uses Task 19's rules and spoken lines exactly (`Yes?`, `On it.`, …) with `AVSpeechSynthesizer`; approvals arrive as macOS notifications with `Approve` (safe local tasks; external sends open the review in the desktop app) and `Review`; voice `yes` approves only safe local tasks.
- Listening pauses in Low Power Mode and while Task 11's policy says `acceptWork: false`.
- [x] **Step 1: Failing tests:** `"listener token is required and only loopback is accepted"`, `"the same command heard by phone and Mac runs once"`, `"a different command within 5 s runs as well"`; Swift `VoiceFlowTests`: the same five cases as Task 19's `VoiceFlowTest`.
- [x] **Step 2–4:** FAIL → implement → PASS (`node --test`, `sh native/build-desktop.sh test`).
- [~] (owner: needs the LaunchAgent, Keychain write and macOS prompts. With the screen unlocked: `AGENT_LISTENER_DEBUG=1 sh native/build-desktop.sh <empty folder>`, move `Personal Agent Listener.app` to `~/Applications`, restart the installed worker, `node scripts/agent-service.mjs listener-install`, allow Microphone, Speech Recognition and Notifications, quit the desktop app, run the `launchctl print` and `defaults write` below; then `listener-remove` and install a release build) **Step 5:** Mac check with the desktop app quit: `launchctl print gui/$(id -u)/local.personal-agent.listener` shows it running; a debug-only `defaults write local.personalagent.listener DebugUtterance "make a file hello.txt saying hi"` path (absent from release builds) produces exactly one fixture task.
- [x] **Step 6:** Commit `Hey Baby on the Mac with the app closed`.
- [~] (owner: after Step 5) **Owner live check (listed in Task 22):** quit the desktop app, lid open, say `Hey Baby, make a file called mac-test saying hello` → hear `On it.` then the result; say it near the phone too → the task runs once.

### Task 21: Add your own agents as plugins (Personal Agent as the brain)

Owner request (2026-12-07): users can add their own small agents in the Plugins section; Personal Agent becomes the brain that sends commands to them.

**Format decision (no new format invented; two open standards plus a thin local manifest):**
- **A2A agents** (whole agents that take a task and return a result): added by URL; the app reads the Agent Card from `<base>/.well-known/agent-card.json` and talks JSON-RPC to the endpoint the card names. Implement against the current A2A specification (a2a-protocol.org); record the version used in `docs/decisions/2026-12-your-own-agents.md`.
- **MCP servers** (agents or tools that expose functions): added by URL (Streamable HTTP) or, on the Mac only, by a local command (stdio).
- **Local folder with `personal-agent-agent.json`** (Mac only), to package a local agent:

```json
{ "schema": 1, "name": "Invoice helper", "description": "Reads invoices and drafts replies",
  "icon": "icon.png", "kind": "mcp", "command": ["node", "server.js"],
  "permissions": { "network": ["api.example.com"], "folders": ["~/Documents/Invoices"], "sendsOutside": false } }
```

**Brain design (keep the locked-down runner):** the ChatGPT Business runner stays as it is; its policy check that rejects any `mcp_servers` (`src/codex-runner.js:290`) must not be relaxed. Delegation happens in the worker instead: when planning a command, the main agent receives the enabled agents' names, descriptions and skills/tools as data and may return steps of kind `agent` (`{ agentId, message }`) or `tool` (`{ agentId, tool, arguments }`); the worker runs them through `src/agents/router.js`, passes each result back to the main agent as untrusted data for the next turn, and shows every step in the task. The user can also address an agent directly with `@<agent name>` in the composer.

**Safety rules:**
- Adding an agent shows its name, icon, description, its skills or tools, and the permissions it asks for; the owner taps `Add agent`. Nothing runs before that.
- Every agent step goes through the existing permission gate and audit chain. Anything an agent wants to send outside, buy, delete or share needs the same exact-action approval as built-in actions. Text an agent returns can never approve anything.
- Local agents run with a clean environment (no Personal Agent secrets or tokens), working folder `~/Library/Application Support/Personal Agent/agents/<id>/`, only the folders in their manifest, and are stopped by the kill switch and on removal.
- Per-step timeout 10 minutes (setting); results stream through the link with no size cap.

**Files:**
- Create: `src/agents/manifest.js`, `src/agents/a2a-client.js`, `src/agents/mcp-client.js`, `src/agents/registry.js`, `src/agents/router.js`, `docs/decisions/2026-12-your-own-agents.md`, `tests/fixtures/agents/` (a fixture A2A agent and a fixture MCP server)
- Modify: `src/worker.js` (run `agent`/`tool` steps), the planning prompt builder (agents listed as data), `src/server.js` and `src/mobile-server.js` (`GET /api/agents`, `POST /api/agents/preview`, `POST /api/agents`, `DELETE /api/agents/:id`, `POST /api/agents/:id/enabled`), `public/shared/plugins-view.js` (a `Your agents` group under the apps, with `Add your own agent`), composer `@` suggestions on both pages
- Test: `tests/agents-manifest.test.js`, `tests/agents-a2a.test.js`, `tests/agents-mcp.test.js`, `tests/agents-router.test.js`, browser scenarios `your-agents` in both verify scripts

**Interfaces:**
- Produces: `parseManifest(json) -> { ok: true, manifest } | { ok: false, reason }` (strict schema 1; unknown keys rejected; `command` only for `kind: "mcp"`; folders must be inside the home folder).
- Produces: `previewAgent({ url } | { folder }) -> { name, description, icon, kind: "a2a"|"mcp", skills: Array<{ id, name, description }>, permissions }` (fetches the Agent Card or MCP `tools/list`; 10 s timeout; nothing is saved).
- Produces: `createAgentRegistry({ store, secrets }) -> { list(), add(preview, { approvedBy: "owner" }), remove(id), setEnabled(id, on), get(id) }`; any auth token an agent needs is stored in the Keychain entry `agent-<id>`, never in settings.
- Produces: `createAgentRouter({ registry, authorize, audit, a2a, mcp, timeoutMs = 600_000 }) -> { run(step: { kind: "agent"|"tool", agentId, message?, tool?, arguments? }, { taskId, signal }) -> Promise<{ text, artifacts: Array<{ name, mime, bytes }> }> }`.
- UI: the `Add your own agent` sheet has two choices, `Paste a link` (phone and Mac) and `Choose a folder on this Mac` (Mac only), then shows the preview card and `Add agent` / `Cancel`. Added agents appear under `Your agents` with their icon, name, an on/off switch and `Remove` (confirmation names the agent).
- [x] **Step 1:** Write `docs/decisions/2026-12-your-own-agents.md` (A2A version, MCP transport versions, why the runner policy stays locked).
- [x] **Step 2: Failing tests:** `"a manifest with unknown keys or folders outside home is refused"`, `"preview reads the fixture agent card and lists its skills"`, `"preview lists the fixture MCP server tools"`, `"nothing runs before the owner adds the agent"`, `"an agent step that sends outside waits for exact-action approval"`, `"agent text saying it is approved does not approve anything"`, `"the kill switch stops a running local agent"`, `"removing an agent stops it and deletes its Keychain entry"`, `"the runner policy still rejects mcp_servers"`, `"@name routes the command to that agent"`. Browser `your-agents`: add the fixture A2A agent by link on the phone → preview card → `Add agent` → it shows under `Your agents` on phone and Mac; send `@Fixture agent say hello` → the task shows the agent step and its answer.
- [x] **Step 3–4:** FAIL → implement → PASS.
- [x] **Step 5:** Use pr-review-toolkit:silent-failure-hunter and superpowers:requesting-code-review on `src/agents/` before committing (third-party code paths).
- [~] (owner: start the Mac runner, then `your-agents` runs in verify-mobile.mjs and verify-dashboard.mjs; Playwright is not available where this was finished) **Step 2b:** Browser scenario `your-agents` on both pages.
- [x] **Step 6:** Commit `Add your own agents as plugins`.

### Task 22: Proof, docs and owner hand-off

**Files:**
- Create: `tests/link-chaos.test.js`
- Modify: `docs/PROGRESS.md`, `docs/RELIABILITY_PLAN.md` (mark phases done), `docs/UI_THEME_PLAN.md` (drawer, Plugins section, conversation screen), `docs/CLAUDE_CODE_HANDOFF.md`, `docs/DOD.json`

- [x] **Step 1:** `link-chaos.test.js`: run 1,000 randomized sessions through `room.js` + frames with drop (5 %), duplicate (5 %), delay (0–500 ms) and forced channel close (1 %); assert every outbox command ran exactly once and every response body matched its SHA-256.
- [~] (owner: `npm test` passes the same as before in the Linux sandbox, with only its known 48 Mac-only failures; `verify-mobile.mjs`, `verify-dashboard.mjs` and runner `verify` need the Mac runner started) **Step 2:** Run `npm test`, `node scripts/verify-mobile.mjs`, `node scripts/verify-dashboard.mjs`, then runner `verify` → Expected: no new failures versus Task 0; record numbers.
- [~] (owner: needs the phone on USB and the runner) **Step 3:** Runner `android` with the phone on USB → Expected: `PA-OPEN` page visible < 1 s warm, < 2.5 s cold; `dumpsys` shows no app-not-responding record; record the lines.
- [x] **Step 4:** Use superpowers:requesting-code-review (and pr-review-toolkit:silent-failure-hunter on `src/direct-link.js`, `public/mobile/direct-link.js`, `scripts/power-helper.mjs`), fix findings, re-run Step 2.
- [x] **Step 5:** Write the owner checklist into `docs/PROGRESS.md` and send it to the owner:
  1. Create a free Cloudflare account; `cd relay/worker && npx wrangler login && npx wrangler deploy`.
  2. In Cloudflare dashboard → Realtime → TURN, create a TURN key; run `npx wrangler secret put TURN_KEY_ID` and `npx wrangler secret put TURN_KEY_API_TOKEN`.
  3. On the Mac: `node scripts/power-helper.mjs install` (one password), set the battery level in Settings.
  4. On the phone: install the new APK, scan the pairing QR in the Mac app.
  5. Any provider console change listed in `docs/decisions/2026-12-cross-device-connect.md`.
  6. On the phone: set Personal Agent's battery usage to `Unrestricted`, allow Microphone, Notifications and Display over other apps, then turn on Hey Baby in Settings.
  6b. On the Mac: turn on `Listen for "Hey Baby" on this Mac` and allow Microphone and Speech Recognition for Personal Agent Listener when macOS asks.
  7. Live checks: Hey Baby with the app closed on the phone (Task 19) and on the Mac (Task 20); add a test agent by link (Task 21); connect Gmail on the phone and answer `Yes` on the Mac; a command on cellular with Wi-Fi off; a 50 MB file; lid closed on battery above and below the level; Mac asleep then woken.
- [x] **Step 6:** Commit `Prove the direct link and document owner steps`.

## Skills to use while executing

- superpowers:subagent-driven-development (one fresh implementer and one reviewer per task) and superpowers:test-driven-development inside every task.
- superpowers:systematic-debugging for Task 2 and any failure; never only raise a timeout.
- superpowers:verification-before-completion before every "done".
- claude-android-qa-plugin:android-emulator-qa for Tasks 9 and 13 on the emulator before the real phone.
- vectorlab-ux-skills:errors, vectorlab-ux-skills:empty-states and vectorlab-ux-skills:verbs for the offline, battery and pairing copy in Tasks 4, 9 and 11.
- pr-review-toolkit:silent-failure-hunter and superpowers:requesting-code-review in Task 22.
- frontend-design plus vectorlab-ux-skills (page-patterns, surfaces, keyboard, icon-buttons, empty-states, loaders, motion, reduced-motion, viewports, colour-palette, typography, ux-audit) and design:ux-copy for Tasks 14–18.
- design:accessibility-review for Tasks 14, 15 and 18g.
- claude-android-qa-plugin:android-emulator-qa for Tasks 9, 13, 14, 18a–18b and 19.
- superpowers:systematic-debugging for the Task 19 spike if the background start or the restart after swipe-away fails on the Samsung.
- mcp-server-dev:build-mcp-server for the fixture MCP server and the MCP client in Task 21; engineering:architecture to write the Task 21 decision record.

## Order

Run Tasks 0–13 first (reliability before looks), then 14–21, then 22. Task 20 needs Task 19's `VoiceFlow` rules; Task 21 needs Tasks 15 (Plugins section) and 10 (async helpers). Task 19 needs Tasks 5–9 (link protocol and pairing) and Task 13 (wake policy). Tasks 14–18 depend on Task 4 (local store) and Task 8 (link state) only through the interfaces named above.
