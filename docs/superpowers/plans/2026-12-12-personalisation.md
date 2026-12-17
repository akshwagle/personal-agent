# Personalisation and Everyday Ease Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (inline). Steps use checkbox syntax. Run Node tests one file at a time with `timeout`. Mac-only checks go through the runner: write `"<seq> quick <ids>"` to `.goal-evidence/claude-handoff/runner/request` (ids comma-separated, no spaces).

**Goal:** Make everyday commands shorter and more personal: say a project or person once and the agent picks the right repo, channel, voice and people; every approved action leaves a receipt that says honestly whether it can be taken back; the agent checks things quietly on its own. It runs on two apps only: the Mac desktop app and the Android app.

**Architecture:** Small pure modules in `src/` (resolver, undo table, brief builder) with fake-driven tests, joined to the existing intent, voice-route, permissions and receipt paths. Nothing here bypasses `decide()` in `src/permissions.js` or weakens an exact-approval card.

**Tech Stack:** Node 22, SQLite, `node --test`, existing dashboard and phone web code. No paid services.

**Spec:** the comparison and gap list in `docs/superpowers/plans/2026-12-12-market-gap-closing.md`, plus the owner's request of 12 Dec 2026 (more personal feel, tasks easier).

## Status (12 Dec 2026, evening)

- Task 1 done: `src/project-resolver.js`, 7 tests.
- Task 2 done: `src/voice-route.js` attaches the project to chat tasks when exactly one matches; an ambiguous word attaches none and does not block the question (changed from "ask one question", so ordinary chat is not interrupted). Writes still never take their destination from the resolver. `main.js` passes `store.projects.list()`.
- Task 3 done: `src/take-back.js`, 6 tests.
- Task 4 blocked: the Calendar MCP writer that creates events has no cancel operation (`calendar-writer.js` cancel belongs to the older OAuth path). Do not show a take-back button until a cancel operation exists on the MCP path and has a live check.
- Task 6 removed (no Telegram). Tasks 5, 7, 8 and 9 not started.

## What already exists (read before building)

- `src/projects.js`: per-project `emailVoice`, `slackVoice`, `projectUpdateVoice`, `relevantPeople`, `namingConventions`, `sharingPreferences`, `trustedSources`, `destinations`, and `context()`.
- `src/learning.js`: evidence-based memory, edit, undo, replay, schedule and `context(prompt)`.
- `src/calendar-writer.js`: Calendar create and cancel. Gmail send and Slack posts have no take-back.
- `src/suggestion-service.js`, `src/engagement.js`: suggestions and quiet hours.
- New this session: `src/doctor.js`, `src/heartbeat.js` (not wired).

## Global Constraints

- Exact approval cards for Slack, Gmail, GitHub, Drive and money stay as they are.
- A take-back button appears only when the provider operation really exists. Gmail send and Slack post show "cannot be taken back".
- No credentials, tokens or private data in logs, Git or prompts.
- Commits use `-c user.name=akshwagle -c user.email=231000154+akshwagle@users.noreply.github.com` with no co-author lines.
- Ask at most one focused question when a project, person or channel is ambiguous; never guess a destination for a write.

## Review Focus

- Two projects share a word ("report"): the agent asks one question, never picks silently.
- A project name inside a quoted message ("tell Sam about CabRoach") must not change the destination.
- Take-back on an action that already changed at the provider: refuses with the current state.
- Heartbeat during quiet hours or with the stop switch on: does nothing.

---

### Task 1: Project resolver

**Files:** Create `src/project-resolver.js`; Test `tests/project-resolver.test.js`.

**Interfaces:**
- Consumes: project rows shaped like `projects.list()` entries: `{ id, name, aliases?, relevantPeople, destinations }`.
- Produces: `resolveProject({ words: string, projects: Project[] }) -> { status: "one", project } | { status: "ask", options: Project[] } | { status: "none" }`.

- [ ] **Step 1:** Tests: "update CabRoach" returns `one`; a word matching two projects returns `ask` with both; no match returns `none`; a name inside quotation marks is ignored; matching is case and accent insensitive; a person in `relevantPeople` selects that project only when exactly one project lists them.
- [ ] **Step 2:** Run `timeout 60 node --test tests/project-resolver.test.js`; expect FAIL (module missing).
- [ ] **Step 3:** Implement with normalised whole-word matching on name, aliases and relevant people; quoted text stripped first.
- [ ] **Step 4:** Run; expect all pass. Commit.

### Task 2: Use the resolver in the command path

**Files:** Modify `src/voice-route.js`, `src/intent.js`; Test `tests/voice-route.test.js` (add cases).

**Interfaces:** Consumes Task 1. Produces a plan field `project: { id, name }` or a single clarifying question when status is `ask`.

- [ ] **Step 1:** Add tests: a spoken "write the CabRoach update" yields a plan carrying that project's `projectUpdateVoice` context; an ambiguous word yields exactly one question and no task.
- [ ] **Step 2:** Run the file; expect the new cases FAIL.
- [ ] **Step 3:** Pass `projects` into `plan()` through its existing `reads` object; attach the resolved project to the plan; never change a write destination from the resolver alone (the review card still shows it).
- [ ] **Step 4:** Run `voice-route`, `intent`, `fuzzy-intent`; expect pass. Commit.

### Task 3: Take-back table

**Files:** Create `src/take-back.js`; Test `tests/take-back.test.js`.

**Interfaces:**
- Produces: `takeBackFor(receipt: { operation: string, state: string }) -> { available: true, operation: string, label: string } | { available: false, reason: string }`.
- Table: `calendar.create` -> `calendar.cancel` ("Cancel this event"); every other operation, including `gmail.send` and Slack posts, -> unavailable with a plain reason.

- [ ] **Step 1:** Table-driven tests for each known operation, an unknown operation (unavailable), and a receipt whose state is not `done` (unavailable: "This action did not finish.").
- [ ] **Step 2:** Run; expect FAIL. Implement; run; expect pass. Commit.
- [ ] **Step 3:** Add one test proving the table has no entry whose operation is missing from `providerReviewOperations`.

### Task 4: Take-back on receipts

**Files:** Modify `src/server.js`, `public/dashboard.js`, `public/index.html`; Test `tests/take-back-route.test.js` (owner cookie pattern from `tests/access-route.test.js`).

**Interfaces:** `GET` receipt view includes `takeBack`; `POST /api/tasks/:id/take-back` creates a new exact review through the existing Calendar cancel path. Button label: "Cancel this event".

- [ ] **Step 1:** Route tests: unavailable operation returns 409 with the reason; an available one returns a review, not an effect; a stale receipt returns 409.
- [ ] **Step 2:** Run; expect FAIL. Implement; run; expect pass. Commit.

### Task 5: Heartbeat builds the morning brief

**Files:** Modify `src/main.js`, `src/heartbeat.js` (none), `src/brief.js` usage; Test `tests/heartbeat-brief.test.js`.

**Interfaces:** `createHeartbeat({ run })` where `run` builds the existing source-linked brief once per local day, read-only, then records it as a suggestion. Setting `heartbeat:everyMinutes` (default 0).

- [ ] **Step 1:** Tests with fakes: one brief per day; skipped in quiet hours; skipped when the stop switch is on; an unavailable source is named in the brief and does not fail the run.
- [ ] **Step 2:** Run; expect FAIL. Implement the `run` factory in a new `src/heartbeat-brief.js`; wire in `main.js`; run; expect pass. Commit.

### Task 6: removed

Telegram was dropped at the owner's request. Nothing replaces it; the Mac desktop app and the Android app are the only entry points.

### Task 7: Runner keeps its heartbeat during long jobs

**Files:** Modify `.goal-evidence/claude-handoff/runner.sh` is evidence-side and gitignored, so change `src/doctor.js` instead.

- [ ] **Step 1:** Test: when `runner/status` says `running` and was written under 60 minutes ago, the runner check passes with "busy with a check".
- [ ] **Step 2:** Run; expect FAIL. Add a `runnerStatus()` input to `defaultChecks`; run; expect pass. Commit.

### Task 8: Per-item memory forget (verified on the Mac)

**Files:** Modify `src/learning.js`, `src/server.js`, `public/dashboard.js`; Test `tests/learning-forget.test.js`.

**Interfaces:** `learning.forget(id) -> { forgotten: true } | null` removes the entry and its version history; `POST /api/learning/forget`.

- [ ] **Step 1:** Test: after forget the entry is absent from `get()`, `exportData()` and `context(prompt)`; a second forget returns null.
- [ ] **Step 2:** Run through the runner (`quick learning-forget`); expect FAIL, implement, rerun, expect pass. Commit.

### Task 9: Evidence

- [ ] Add gate `G16-personal-feel` to `docs/DOD.json` (one command check listing the new test files; manual checks `project-command-live`, `take-back-calendar-live`). Append a `docs/PROGRESS.md` entry. Commit.
- [ ] Save this plan to the Project.

## Owner-only items

- One live harmless Calendar event, then "Cancel this event".
- Say one project command from the phone ("update CabRoach") and confirm the right voice and people are used.
