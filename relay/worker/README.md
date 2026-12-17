# Signaling Worker

A Cloudflare Worker that helps the phone and the Mac find each other for the direct encrypted link.
It passes sealed connection details (offer, answer, ICE candidates) between the two sides and hands out
short-lived TURN credentials. It never sees commands, results or files, and it cannot read what it passes on.

It runs on the Cloudflare **Workers Free** plan only:

- Workers Free: 100,000 requests a day. Opening a WebSocket counts as one request. Incoming WebSocket messages count 20 to 1.
- Durable Objects with SQLite storage are included in the Free plan. The room uses the WebSocket Hibernation API, so a quiet room uses no billed duration.
- Cloudflare TURN is free up to 1,000 GB a month. `stun.cloudflare.com` is free.

There is no paid service and no domain to buy. The Worker runs at `https://personal-agent-signal.<your-subdomain>.workers.dev`.

## Owner steps

These need your Cloudflare account and your Mac. Claude Code does not run them.

1. Create a free Cloudflare account at <https://dash.cloudflare.com/sign-up>.
2. Deploy:
   ```sh
   cd relay/worker
   npm install
   npx wrangler login
   npx wrangler deploy
   ```
   Wrangler prints the `workers.dev` address. Enter it once on the Mac dashboard under **Connections → Phone away from home → Connection server address**.
3. Give your Mac the owner key. Only a Mac holding this key can open (claim) a new room. Without it, nobody can pair,
   including you. From the repository root, on the Mac that runs Personal Agent:
   ```sh
   node scripts/relay-owner-key.mjs
   ```
   This makes a random key, saves it in the macOS Keychain (entry `relay-owner-key`, service `personal-agent`) and
   sends it to Cloudflare with `npx wrangler secret put OWNER_KEY`. The key is never shown. Running it again reuses
   the saved key. `--new` makes a fresh one, and rooms that are already paired keep working.
4. Optional, for networks that block direct connections: in the Cloudflare dashboard open **Realtime → TURN Server**,
   create a TURN key, then store its id and API token as Worker secrets. Wrangler asks you to paste each value:
   ```sh
   npx wrangler secret put TURN_KEY_ID
   npx wrangler secret put TURN_KEY_API_TOKEN
   ```
   Without these secrets the TURN route only returns the free STUN server, and the link works on most networks.

Never put the owner key, the TURN key, its API token or a pairing token in `wrangler.toml`, in Git or in a log.

## Wire protocol

### Identifiers
- `pairId`: `^[A-Za-z0-9_-]{22,64}$`, made from at least 16 random bytes (base64url).
- `token`: `^[A-Za-z0-9_-]{22,128}$`, at least 16 random bytes. It is the bearer for both routes, for the life of the pairing.
  The server keeps only its SHA-256 and compares in constant time.
- `side`: `mac` or `phone`.

### Claiming a room
- A room is claimed the first time a **Mac** joins it with the owner key: header `x-pa-owner: <OWNER_KEY>`, compared in constant time.
  The claim binds the room to that join's token, for good.
- A phone join, a TURN call, or a Mac join without the owner key never claims. Against an unclaimed room they get 401.
- Once claimed, the room needs only the token, from either side. The Mac sends `x-pa-owner` on every join, which is harmless once the room is claimed.
  A wrong `x-pa-owner` is always refused (401) by the Worker entry, before any Durable Object is touched.
- If `OWNER_KEY` is not configured, no room can be claimed (fail closed). Rooms that are already claimed keep working.
- The Mac joins right after it makes a pairing code, before showing the QR, so the room is claimed when the phone arrives.

### Room: `GET /v1/room/{pairId}?side=mac|phone` (WebSocket upgrade)
- Auth: `Authorization: Bearer <token>`. A browser cannot set headers on a WebSocket, so it may instead offer
  the subprotocols `pa.v1` and `bearer.<token>` (both are required), and the server answers `pa.v1`. Never put the token in the URL.
- These refusals come before the upgrade, as plain HTTP:
  - 404: bad path or pairId
  - 400: bad side
  - 401: missing, malformed or wrong token; unclaimed room; wrong owner key
  - 405: wrong method
  - 426: no `Upgrade: websocket`
- Frames are text only. Each one is exactly `JSON.stringify({ c: counter, s: sealed })`. It must match
  `^\{"c":(0|[1-9][0-9]{0,15}),"s":"[A-Za-z0-9_-]{39,}"\}$` and be at most 8192 bytes. The pairing hello `{ c: 0, s: phonePublicKey }` fits.
- The server forwards each frame unchanged to the other side and sends nothing of its own: no presence, no acks, no errors.
  If the other side is away, the frame is queued for up to 10 minutes, at most 64 per side (the oldest is dropped when full).
  The queue is flushed in order when that side connects, and each frame is delivered once. A Durable Object alarm deletes expired entries
  of rooms nobody visits. A paired room's claim is never deleted.
- Because of the queue, a reconnecting side can receive stale details from an earlier attempt. Tag each attempt (for example a
  random `session` inside the sealed detail) and ignore the others.
- Close codes:
  - 4000: replaced by a newer connection for the same side (one connection per side)
  - 1003: a binary frame was sent
  - 1008: a frame was refused for its shape or size
- Keepalive: use WebSocket protocol pings only. A text ping is refused with 1008.

### Sealing (inside `s`)
- `s = seal(key, detail, { pairId, direction, counter: c })` from `src/e2e.js` (Mac) or `public/mobile/relay.js` (phone).
  Phone to Mac is `"to-laptop"`. Mac to phone is `"to-phone"`.
- Counters: per direction, strictly increasing integers of at least 1 (0 is the hello). The receiver drops any `c` at or below the last one
  it accepted. It advances only after a successful open. The Mac uses `createReceiver` and the phone keeps the last counter in `localStorage`.
  Each sender must persist its own counter across restarts.
- A detail that fails to open is dropped silently.

### TURN: `POST /v1/turn/{pairId}`
- Header `Authorization: Bearer <token>` only. CORS allows any origin, and `OPTIONS` answers 204.
- 200 `{ "iceServers": [ { "urls": [...] }, { "urls": [...], "username": "...", "credential": "..." } ] }`:
  credentials for 24 hours from Cloudflare `generate-ice-servers`. Port-53 URLs are removed, and `urls` is always an array.
- Without TURN secrets: 200 `{ "iceServers": [ { "urls": ["stun:stun.cloudflare.com:3478"] } ] }`.
- Other answers:
  - 401: unclaimed room or wrong token (TURN never claims)
  - 429: more than 30 an hour per room
  - 502 `{ "error": "turn_unavailable" }`: Cloudflare failed or took more than 10 s

## Checks

```sh
npm install
npm run check   # wrangler deploy --dry-run: bundles the Worker without uploading anything
```

The room logic is tested from the repository root with
`node --test tests/signal-room.test.js tests/link-seal.test.js tests/relay-owner-key.test.js`.
For local development without Cloudflare, `node scripts/signal-dev.mjs --port 8788` serves the same routes on loopback
(`startSignalDev({ ownerKey })` applies the owner-key rule; without it any first join claims, for tests).
