# Market Gap-Closing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (inline, this session). Steps use checkbox syntax.

**Goal:** Close the features that leading personal agents have and Personal Agent lacks, without weakening its exact-approval and local-first rules.

**Architecture:** Each task is a small standalone module in `src/` with a fake-driven test in `tests/`, wired into `src/main.js` and the dashboard through the existing worker, permissions and receipt paths. Nothing new bypasses `decide()` in `src/permissions.js`.

**Tech Stack:** Node 22, SQLite, `node --test`. No paid services (the owner will not pay for anything).

**Spec:** this document's comparison table (no separate spec; the owner asked for a plan from the market comparison).

## Market comparison (researched 12 Dec 2026)

| Product | What it does that Personal Agent does not yet | Decision |
| --- | --- | --- |
| OpenClaw (open source) | Answers in the chat apps people already use (Telegram, WhatsApp, Slack, Discord, iMessage). DM pairing and allowlists. A periodic heartbeat that checks things unprompted. `doctor` health check with auto-fix. Skills registry. | Chat-app channels: not adopted. The owner wants only the Mac desktop app and the Android app. Add a heartbeat (T2) and `doctor` (T1). Skills registry: skip, the custom-agent manifest already covers it. |
| ChatGPT Work and agent mode (OpenAI) | Recurring multi-source deliverables. Proactive read-only research. Passwords hidden from the model. | Recurring routines and proactive suggestions exist. Add a test that proves secrets never reach any model prompt (T4). |
| Manus My Computer | Local files, terminal and apps from one agent; reuses the owner's browser logins. | Files and apps exist. Browser logins stay with Chrome; no change. |
| Perplexity Comet | Agent inside a browser. | Out of scope; Personal Agent is not a browser. |
| Siri AI and Gemini Personal Intelligence | Personal context across mail, messages and photos; on-screen awareness; system-wide app actions. | On-screen awareness and app actions are T08 (needs macOS permission prompts, owner step). Personal context is the standing-read grants already built. |
| Microsoft Copilot | Memory with a privacy dashboard to view and delete what it remembers. | Add a memory viewer with per-item forget (T5). |
| Hermes Agent and Letta | Self-improving memory and skills. | `learning.js` already covers evidence-based learning. No change. |

## Global Constraints

- Preserve exact-action approvals; Slack, Gmail, GitHub, Drive writes keep one confirm card.
- Banking, payments and crypto stay off-limits by default.
- No provider credentials, tokens or private app data in logs, Git or prompts.
- Commits use `-c user.name=akshwagle -c user.email=231000154+akshwagle@users.noreply.github.com`, no co-author lines.
- Run test files one at a time with `timeout`; the sandbox dies on a full run.

## Review Focus

- Heartbeat during quiet hours or with the stop switch on: does nothing.
- `doctor` run with nothing configured: reports each gap, never throws.
- A secret inside a folder listing or Slack text: redacted before it reaches the model.
- Forgetting a memory item: gone from the store and from the next prompt.

---

### Task 1: `doctor` health report

**Files:** Create `src/doctor.js`, `scripts/doctor.mjs`; Test `tests/doctor.test.js`; Modify `package.json` (`"doctor"` script).

**Interfaces:**
- Produces: `runDoctor({ checks }) -> Promise<{ ok: boolean, results: { id, ok, message, fix }[] }>`; `defaultChecks({ env, exec, store })` returning checks for python3 present, Node version >= 22, data directory writable, stop switch state, runner heartbeat age under 5 minutes.

- [ ] **Step 1:** Test `runDoctor reports every failing check with a plain fix and never throws` using two fake checks, one that throws.
- [ ] **Step 2:** Run `timeout 60 node --test tests/doctor.test.js`; expect FAIL (module missing).
- [ ] **Step 3:** Implement `runDoctor`; a throwing check becomes `{ ok:false, message:"Check could not run", fix:"Run it again" }`.
- [ ] **Step 4:** Implement `defaultChecks` with injected `exec` so tests use fakes; add a test per check.
- [ ] **Step 5:** Run the test file; expect all pass. Commit.

### Task 2: Heartbeat (proactive read-only check)

**Files:** Create `src/heartbeat.js`; Test `tests/heartbeat.test.js`; Modify `src/main.js`.

**Interfaces:**
- Consumes: `suggestion-service.js`, quiet hours and the stored kill switch.
- Produces: `createHeartbeat({ everyMs, quiet, killed, run, now, setTimer }) -> { tick(), start(), stop() }`; `run` only produces suggestions, never external effects.

- [ ] **Step 1:** Tests: skips during quiet hours; skips while killed; runs once per interval; a throwing `run` does not stop later ticks.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement with injected clock and timer. Off by default; interval 0 disables.
- [ ] **Step 4:** Run; expect pass. Wire into `main.js` behind the `heartbeat:everyMinutes` setting (default 0). Commit.

### Task 3: removed

Telegram channel removed at the owner's request. Personal Agent stays on two apps: the Mac desktop app and the Android app.

### Task 4: Secrets never reach a model prompt

**Files:** Test `tests/prompt-secrets.test.js`; Modify the prompt builders only if a gap shows.

- [ ] **Step 1:** Test that folder reads, Slack text and GCP listings containing an AWS-style key, a bearer token and a PEM header are redacted in the final prompt body.
- [ ] **Step 2:** Run; fix any builder that fails; run again to pass. Commit.

### Task 5: Memory viewer with per-item forget

**Files:** Modify `src/server.js`, `public/dashboard.js`, `public/index.html`; Test `tests/memory-forget.test.js`.

**Interfaces:**
- Produces: `GET /api/memory-items` and `POST /api/memory-items/forget { id }` (owner cookie, same-origin), backed by the existing learning and profile stores.

- [ ] **Step 1:** Test that forgetting an item removes it from the store and from the next built prompt, and that a second forget is a safe no-op.
- [ ] **Step 2:** Run; expect FAIL. Implement. Run; expect pass. Commit.

### Task 6: Evidence

- [ ] Add a PROGRESS.md entry and a `G15-market-gap` gate in `docs/DOD.json` with `market-gap-tests` plus the manual check `doctor-on-mac`. Commit.

## Owner-only items this plan creates

- Keep the Mac runner running so `doctor` and the Mac checks run for real.
