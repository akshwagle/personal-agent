# Universal connect: connection broker design

Date: 2026-12-14. Branch `reliability-2026-12`. Implements `docs/CLAUDE_CODE_UNIVERSAL_CONNECT.md`, prompts 2 to 9.

## Intent

Any app on the phone or the Mac can be connected as a plugin. The owner presses Connect on one device. The agent asks, on that device, what that app needs. The other device shows the result without asking again. After that the agent acts in the app in the background. Everything is judged against the north star: one sentence in, one result out, ask once ever.

## Goals, non-goals, anti-goals

- Goal: one tool surface for every app: `describe`, `connect`, `listTools`, `call`. An adapter behind it decides how the call really happens.
- Goal: connection records sync between devices; secrets never do.
- Goal: a refusal by a service is shown as a value, and the next adapter takes over.
- Non-goal: replaying private app traffic, bypassing certificate pinning, working around a service's refusal. Rejected in `PROGRESS.md` (13 Dec).
- Non-goal: loosening money, banking, password or settings rules. Exact-action approvals and the terms tick stay as they are.
- Non-goal: a new relay. The existing sealed mailbox carries the records.
- Anti-goal: a design that works only on fixtures. Every adapter reports what is live and what is fixture.
- Anti-goal: any code path that opens an app on the phone without a command from the owner.

## Constraints

- Free services only. No time-based scheduled tasks.
- Secrets (tokens, keys, passwords) live only in the Mac keychain (`src/secrets.js`, name rule `^[a-z0-9][a-z0-9._-]{0,63}$`) or the phone's own store. A record holds a `tokenRef` (the keychain name), never a value.
- The relay sees ciphertext only (`src/e2e.js`: seal with pair id, direction and counter).
- Node 26, `node:sqlite`, ES modules. Kotlin for Android, unit tests with Gradle. Browser checks run through the runner bridge.

## Approaches considered

1. **A new connection layer beside the existing code (chosen).** `src/connection-broker.js` owns status and routing. Thin adapters wrap what exists (`service-oauth.js`, `mcp-client.js`, `web-reader.js`, `execution-ladder.js`). Trade-off: one more module, but old routes keep working during the move and tests can target the broker alone.
2. **Rewrite `plugin-catalog.js` into the broker.** Fewer files, but the catalog also holds the questions, terms and attach logic that two servers and existing browser checks depend on. High break risk.
3. **One hand-written adapter per app (as today for Swiggy and Zomato).** No new design, but it does not scale to "every app". Rejected.

Choice: approach 1. `catalogRoute` stays and gains a `connection` field per row from the broker. This was my call, not the owner's.

## 1. Connection record

```
{ id, appKey, device, adapter, status, requirements[], answers, tokenRef, updatedAt, updatedBy, generation, revoked }
```

- `id`: `"<appKey>@<device>"`. The owner may connect the same app through the phone and the Mac, so the id is per app and device.
- `appKey`: stable name across devices, lower case, from `slug(name)` in `plugin-catalog.js`. A small alias table maps a Mac bundle id and an Android package to one key (`com.swiggy.android` and "Swiggy" both become `swiggy`). `com.apple.Notes` and `com.google.android.keep` do not merge: they are different apps. Unknown ids use the slug of the display name.
- `device`: `mac` or `phone`. The home of the connection: where the token lives or where the native route runs.
- `adapter`: `official-mcp`, `discovered-mcp`, `mac-native`, `android-native`, `website`.
- `status`: `none`, `needs-you`, `connecting`, `connected`, `refused`, `failed`.
- `requirements[]`: `{ key, kind, label, done }`. Kinds: `os-permission` (Accessibility, Automation, notification access), `sign-in`, `question`, `terms`. This is the list of steps the owner sees.
- `answers`: non-secret strings, each at most 300 characters, checked with the same `secretLike` filter as `plugin-catalog.js`. Keys and passwords are refused before they reach a record.
- `tokenRef`: a keychain name such as `mcp-mcp-swiggy-com`, or `null`. Never a value.
- `updatedAt`: ISO time from the writing device. `updatedBy`: `mac` or `phone`.
- `generation`: integer, +1 each time the owner connects again after a revoke. `revoked`: true for a revoke record (`status: "none"`).

Storage: on the Mac a SQLite table `connections` (one table, migration in `src/connection-store.js`). On the phone a JSON file in app storage, read and written by `ConnectionStore.kt`.

## 2. Adapter interface

```
describe(app)                   -> { appKey, requirements[], tools[], source }
connect(app, answers, ctx)      -> { status, code?, message, next? }
listTools(app)                  -> tools[]
call(app, tool, args, approval) -> { ok, text?, code?, message?, needsApproval?, needsSignIn? }
```

A tool: `{ name, description, kind: "read"|"act", money: boolean, irreversible: boolean }`.

- `read` tools run freely. Every other tool is `act`. Unknown tools default to `act`.
- Tools that pay, order, send, post, delete or transfer set `money` or `irreversible`. These always need the exact-action approval card, even in an allowed category. Classification is by name and description patterns. A curated override may make a tool safer, never less safe.
- The broker refuses an `act` tool unless `approval` names the app, the tool and a hash of the arguments. The approval is produced by the existing exact-action flow. The broker only checks it.
- Text returned by a tool is data. It is capped at 20 000 characters and is never treated as instructions.

## 3. Adapters, in order

1. **official-mcp**: the vendor's own endpoint from `src/mcp-directory.json`, each entry with its source URL. Uses `service-oauth.js` and `mcp-client.js`, extended so non-read tools can be called with approval.
2. **discovered-mcp**: the official MCP registry looked up by name. A hit is shown with publisher and address, and nothing is sent until the owner accepts.
3. **mac-native**: AppleScript dictionaries (read with `sdef`), Shortcuts and App Intents, then Accessibility. Runs on the Mac.
4. **android-native**: exported intents and deep links from the package manager, App Actions and shortcuts, then the Accessibility service. Runs on the phone, driven from the Mac.
5. **website**: the app's site in the Playwright profile (`web-reader.js`).

`chooseAdapter(appKey, availability, refused)` walks this order and picks the first adapter that is available for the app and has not refused it. A refusal is stored on the record as a `sign-in` requirement with `done: false` and the reason code, so the broker does not retry it until the owner presses "Try again".

## 4. Where requirements are asked

Always on the device where Connect was pressed.

- **OS permissions**: that device's own prompts. Mac: Automation per app, Accessibility. The agent opens the right System Settings pane and polls until granted. It never types a password. Phone: the Accessibility switch (opens the system screen) and notification access.
- **Sign-in**: in that device's browser.
  - Mac: the existing loopback return address `http://127.0.0.1:<port>/callback`.
  - Phone: the phone's browser opens the service sign-in. The return address is `https://<signalling Worker>/oauth/callback`. The Worker stores `{ state, code }` for 60 seconds in the pair's Durable Object. The code is single use and bound to `state`, deleted on first read or at expiry, and never logged. The Mac worker holds the PKCE verifier and the client registration. It receives the code from the Worker over the room's existing WebSocket as an `oauth-code` message, checks `state` against its pending session, and does the token exchange itself. The token goes to the Mac keychain. The phone shows `connecting`, then `Connected through your Mac`.
  - A sign-in started on the Mac shows on the phone as a `connecting` record with the line "Finish signing in on your Mac".
- **App questions**: the existing `questionsFor` form (use, mode, terms). Asked once. The answers travel in the record, so the other device never asks them again.

## 5. Sync

- Only connection records move. They go over the existing sealed relay as a new message type `connections` next to `command` and `result`, in both directions: `{ type: "connections", id, records: [...] }`. In `relay-client.js` the command check is widened to accept it. It is authenticated like every other message (seal with pair id, direction, counter). When the direct link is up the same records may ride it. The relay is the baseline.
- Merge per `id`: highest `generation` first, then a revoke wins over a non-revoke of the same generation regardless of time, then latest `updatedAt`, then `updatedBy` (`mac` wins a tie). A new connect after a revoke must carry a higher `generation`, so a stale device cannot undo a revoke.
- Offline: each device keeps its last known records and merges on the next contact. Sends queue in the mailbox. The other device shows "Offline: last seen <time>".
- Shown on the other device: `Connected through your Mac` or `Connected through your phone`. If the home device is unreachable: `Waiting for your Mac`.
- Secrets never enter a record, a relay message, a log or the database. A test builds a full round trip and scans every serialized byte for token-like strings (`sk-`, `gh*_`, `xox*-`, JWT shape, long base64url runs, and the fixture token itself).

## 6. Safety: where each check runs

| Check | Runs on | Code |
| --- | --- | --- |
| App category and `allow-first` | the Mac, before any connect or call (the phone shows it too) | `app-states.js`, broker `connect` |
| Terms tick (`acceptTerms`, version) | Mac server on `POST /api/apps`; broker refuses `connect` for a waiting category | `app-terms.js` |
| Money, banking, crypto ask every time | Mac broker `call`: a `money` flag or a `moneyAlwaysAsks` category forces `needsApproval` | `connection-broker.js` |
| Exact-action approval for `act` and irreversible tools | Mac, before the adapter is called | broker `call` |
| Phone steps are read-only unless a command needs them | phone `ScreenActionPolicy`; the Mac driver refuses to tap if another app is in front | `ScreenActionPolicy.kt` |
| No app opens without a command | phone and Mac: a launch needs a command id; a doctor check scans our own scripts and process list for `am start` without one | `scripts/doctor.mjs` |
| Revoked or refused connection stops at once | broker `call` re-reads the record on every call | `connection-broker.js` |
| Audit | Mac `audit-chain.js`: app, tool, kind, approval id, result state. No secret-like arguments, no tool output | broker `call` |

## 7. Failure results are values

`connect` and `call` return `{ status, code, message, next }`. One message and one next action per code, shared by screens and tests:

| Code | Message | Next button |
| --- | --- | --- |
| `refused-by-service` | "<App> only lets apps it has approved connect. This agent is not approved." | Use website sign-in |
| `needs-registration` | "<App> needs this agent to be registered with it first." | Use website sign-in |
| `permission-missing` | "Allow <permission> for <App> in System Settings." | Open the setting |
| `not-installed` | "<App> is not installed on your <device>." | Pick another device |
| `sign-in-expired` | "Your sign-in to <App> ended." | Sign in again |
| `unreachable` | "I cannot reach your <Mac or phone> right now." | Try again |
| `category-off` | "<Category> apps are off. Allow them first and accept the terms." | Open Allowed apps |
| `approval-needed` | "This needs your OK: <one line>." | Approve or Cancel |

## Decisions I made for the owner

1. Approach 1 (new layer beside existing code). Reason: existing browser checks depend on the catalog routes.
2. Sync over the existing relay message channel, not a new service. Reason: already end-to-end sealed and free.
3. A registry hit is never contacted before the owner accepts it. Reason: sending an unknown server a sign-in or a call is outward facing.
4. Unknown tools are `act`; money or irreversible by pattern. Reason: a wrong guess toward safety costs one tap.
5. A revoke wins until a higher generation is written. Reason: a stale device must never undo a revoke.
6. Tokens of a phone-started sign-in live on the Mac only. Reason: secrets never sync, and the Mac is always on.
7. Banking, payments and crypto stay off and always ask. No loosening.
8. The Cloudflare Worker deploy and every live sign-in are owner-only and batched.
9. `src/mcp-directory.json` starts with the endpoints already recorded in the repo (Swiggy food, Instamart, Dineout, Zomato). Others are added only if the vendor's own docs are fetched and verified in this session. Otherwise they go on the open list.

## Left to the builder

SQL column types, message size limits, the alias table contents (start with Swiggy, Zomato, Notes, Calendar, Finder, Gmail, Slack, GitHub, Maps) and the CSS of the screens (prompt 6). File names and signatures are in `docs/superpowers/plans/2026-12-14-universal-connect.md`.
