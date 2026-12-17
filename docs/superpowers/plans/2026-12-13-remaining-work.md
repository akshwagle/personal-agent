# Remaining Work Implementation Plan (13 Dec 2026)

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (inline, one task after another, no waiting on a clock). Steps use checkbox syntax. Mac-only checks go through the runner: write `"<seq> quick <ids>"` to `.goal-evidence/claude-handoff/runner/request`; read each check's own PASS or FAILED line in `cold-launch-run.log`, never the runner exit code. Next runner seq: 123. Keep each shell call under 120 s. Commit with `git -c user.name=akshwagle -c user.email=231000154+akshwagle@users.noreply.github.com`, no co-author lines.

**Goal:** Finish the universal agent (any app, any device, background first, voice back on the asking device) and the open personalisation and reliability items, leaving only owner-only checks.

**Architecture:** Small pure Node modules with fake-driven tests (TDD), joined to the existing router, relay and worker paths. Background routes first (official agent service, then website on the Mac, then phone intent, then phone screen). Nothing weakens `decide()` in `src/permissions.js`, exact-approval cards or the terms tick.

**Tech Stack:** Node 22 ESM, SQLite, `node --test`, Playwright (existing), Kotlin Android app, MCP client over HTTP.

**Spec:** `docs/superpowers/specs/2026-12-12-universal-agent-design.md`, `docs/superpowers/plans/2026-12-12-universal-agent.md`, and the owner's messages of 13 Dec (background first, act inside apps, terms tick, official services instead of traffic capture).

## Global Constraints

- Owner pays for nothing; free services only.
- Credentials, tokens, Keychain contents and private app data never reach prompts, logs, Git or chat.
- Owner-only (sign-in, OTP, provider grants, Accessibility switch, physical checks, payments) is batched to the end; payments always confirm.
- Distinguish live observations from fixture evidence in `docs/PROGRESS.md`.
- Telegram stays removed; only the Mac app and the Android app.

## Review Focus

- A service sign-in that expires mid-task: expect a plain "sign in again" prompt and no silent retry loop.
- An agent-service reply that is huge, malformed or hostile: expect truncation and no instruction from it being followed.
- A food command with no location or a closed restaurant: expect a clear question or empty result, not a made-up list.
- Two phones or two Macs attached at once: expect the origin device rule and one run only.
- Stop pressed mid-run: expect nothing further sent and the state saved.

## Skills and plugins used

superpowers:test-driven-development, superpowers:systematic-debugging, superpowers:verification-before-completion, mcp-server-dev:build-mcp-server (fixture MCP server), claude-android-qa-plugin:android-emulator-qa (phone checks), design:accessibility-review and vectorlab-ux-skills (UI wording and surfaces), engineering:testing-strategy (flake).

---

### Task R1: MCP client for official agent services (read-only)

**Files:** Create `src/mcp-client.js`, `tests/fixtures/mcp-fixture-server.js`, `tests/mcp-client.test.js`.

**Interfaces:**
- Produces: `createMcpClient({ fetch, getToken }) -> { listTools(endpoint) -> Promise<Array<{name, description}>>, call(endpoint, tool, args) -> Promise<{ ok: true, text } | { ok: false, needsSignIn: true } | { ok: false, error }> }`. Results are cut to 20 000 characters; only whitelisted read tools (names starting `search`, `get`, `list`, `track`) can be called by `callReadOnly`.

- [ ] Test (fixture server on localhost): lists tools; a read tool returns text; a 401 returns `needsSignIn`; an oversized reply is truncated; a write tool (`place_order`, `checkout`) is refused by `callReadOnly` without any request.
- [ ] Run, expect FAIL. Implement with plain `fetch` JSON-RPC (`initialize`, `tools/list`, `tools/call`). Run, expect PASS. Commit.

### Task R2: Read-only compare across services

**Files:** Create `src/compare-run.js`, `tests/compare-run.test.js`. Modify `src/execution-ladder.js` (add Zomato endpoint only if its official URL is verified).

**Interfaces:** `compareRun({ rewritten, endpoints, client }) -> { options: Array<{ place, item, rating, price, source }>, notes: string[] }`, keeping only rating at or above the filter, sorted best first, with `notes` naming any service that needed sign-in.

- [ ] Tests with the fixture: filters `rating > 4.5`; sorts; a service that needs sign-in is named in `notes` and does not fail the run; no tool outside the read whitelist is called; empty results give an empty list plus a note.
- [ ] Implement; run; commit.

### Task R3: Run wiring and spoken result

**Files:** Modify `src/relay-commands.js`, `src/main.js`, `public/shared/conversation.js` usage; Test `tests/run-wiring.test.js`.

**Interfaces:** a `run` route with `via: "mcp"` executes `compareRun`, stores a task result (list text plus the one-line spoken summary) and the origin device speaks it through the existing `speakFinished`. Anything not read-only still creates an exact-approval review.

- [ ] Tests: confirmed biryani command with a fixture endpoint finishes with a list; an order command creates a review and runs nothing; origin device recorded.
- [ ] Implement, run, commit. Run `quick universal-agent-tests,agent-tests` on the Mac.

### Task R4: Attach screen wording (account connection, not app permission)

**Files:** Modify `public/dashboard.js`, `public/mobile/index.html`, `public/mobile/app.js`; Test update in `tests/phone-apps.test.js`; browser check `mobile-browser`.

- [ ] For apps that have an agent service or website route, show "Connect account" and the sign-in state; show "Allow on this phone" only when no background route exists (vectorlab-ux-skills:verbs, labels).
- [ ] Run `quick mobile-browser,inventory-browser`; commit. Rebuild Android via `quick` (page files are packaged in the APK).

### Task R5: Mac background web runner (read-only)

**Files:** Create `src/web-compare.js`, `tests/web-compare.test.js`.

**Interfaces:** `webCompare({ sites, query, run }) -> { options, notes }` using a separate Playwright profile directory `~/.personal-agent/web-profile`, headless, read-only. A page that asks for sign-in or a human check returns a note and stops.

- [ ] Tests with a local fixture HTML site; sign-in wall returns a note; no form is ever submitted. Commit. Live check on real sites is owner-gated (R12).

### Task R6: Phone action loop

**Files:** Create `mobile/android/.../ActionLoop.kt`, `ActionLoopTest.kt`; modify `AgentAccessibilityService.kt`, `DevicePlugins.kt`.

**Interfaces:** `ActionLoop(service, plan, confirm)`: reads the screen, asks the Mac for the next step as `ScreenAction`, applies `ScreenActionPolicy`, shows a confirm card for `NeedsConfirm`, stops on a Stop button, caps at 40 steps. `AgentAccessibilityService.attach(...)` is called from the attached apps list.

- [ ] Pure-Kotlin unit tests for the loop with a fake service (step cap, stop, confirm required, deny on password). Build and install through `quick`; commit.

### Task R7: Daily conversation mode in the clients

**Files:** Modify `public/mobile/app.js`, `public/dashboard.js`; Test `tests/conversation.test.js`.

- [ ] A reply flagged `speak` is spoken on the asking device; `keepOpen` leaves the box focused for the next turn. Test, run `mobile-browser`, commit.

### Task R8: Heartbeat morning brief

**Files:** Create `src/heartbeat-brief.js`, `tests/heartbeat-brief.test.js`; modify `src/main.js` (setting `heartbeat:everyMinutes`, default 0).

- [ ] Tests: one brief per local day; skipped in quiet hours; skipped when the stop switch is on; an unavailable source is named and does not fail. Implement, run, commit.

### Task R9: Doctor busy-runner awareness

**Files:** Modify `src/doctor.js`; Test `tests/doctor.test.js`.

- [ ] A `runner/status` of `running` under 60 minutes passes with "busy with a check". Commit.

### Task R10: Per-item memory forget

**Files:** Modify `src/learning.js`, `src/server.js`, `public/dashboard.js`; Test `tests/learning-forget.test.js`.

- [ ] `learning.forget(id)` removes the entry and its history from `get()`, `exportData()` and `context()`; a second forget returns null. Run via runner (`quick learning-forget`). Commit.

### Task R11: Flake and housekeeping

**Files:** `tests/access-route.test.js` or the store's device ordering; `relay/worker/package-lock.json`.

- [ ] Make "phone inventory identifies the active device" order deterministic (sort by pairing time then id) with a test that pairs two phones in the same millisecond (superpowers:systematic-debugging: find the cause first).
- [ ] Review `relay/worker/package-lock.json` diff against its package.json; record the finding.

### Task R12: Evidence and the owner-only list

- [ ] Add gate checks to `docs/DOD.json` for the new test files; append `docs/PROGRESS.md`; write the updated plan to the Project doc.
- [ ] Owner-only, batched: sign in to Swiggy and Zomato agent services once; allow the Accessibility service on the phone; one live biryani read-only run; one live Calendar event for take-back (blocked until a cancel operation exists on the MCP path); tick terms for any sensitive category; the older manual checks listed in `docs/DOD.json`.
