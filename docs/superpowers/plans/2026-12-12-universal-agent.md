# Universal agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** One command from either device runs on the right device, in the right app, with a spoken completion on the origin device.
**Architecture:** New small modules in `src/` sit in front of `understand()` and after task completion; they reuse `appStates`, `relay-commands`, `permissions`.
**Tech Stack:** Node 22 ESM, node:test, Kotlin (Android TextToSpeech, Accessibility), Swift/`say` on the Mac.
**Spec:** `docs/superpowers/specs/2026-12-12-universal-agent-design.md`

## Global Constraints
- Two entry points only: Mac app, Android app.
- No money moves; payments, banking, crypto never auto-run. No paid services.
- Credentials, Keychain and private app data never enter prompts, logs or Git.
- Commit with `git -c user.name=akshwagle -c user.email=231000154+akshwagle@users.noreply.github.com`; no co-author lines.

## Review Focus
- Command names an app that exists on neither device: ask, never guess.
- Command with money words ("order", "pay") and no card: compare only, say it did not order.
- Origin device offline at completion: queue the notice, speak on next connect.
- Same app on both devices: prefer the device that has it signed in; tie goes to the origin.
- Rewritten prompt must keep every number from the original (4.5 rating stays 4.5).

### Task 1: Prompt rewriter
**Files:** Create `src/prompt-rewriter.js`, `tests/prompt-rewriter.test.js`
**Interfaces:** Produces `rewritePrompt({text, answers?}) -> {goal, filters:[{field,op,value}], constraints:[string], output, readOnly:boolean, questions:[string]}` (`questions` has at most 3 entries; empty when nothing is unclear)
- [ ] Test `keeps_rating_threshold`: "chicken biryani above 4.5 rating" -> filters has `{field:"rating",op:">",value:4.5}`.
- [ ] Test `no_card_means_read_only`: "(i do not have any card)" -> `readOnly:true`, constraints includes "do not place an order".
- [ ] Test `compares_across_apps`: "all the food delivery apps" -> goal mentions comparing across apps.
- [ ] Test `asks_only_what_is_missing`: "order biryani" with no app or location -> questions about location; "above 4.5 rating on all apps" -> `questions` empty.
- [ ] Test `answers_remove_questions`: passing `answers` for every question yields `questions: []`.
- [ ] Test `never_more_than_three_questions`.
- [ ] Run, see fail; implement rule-based extraction (regex for thresholds and money words); run, see pass.
- [ ] Commit "Rewrite vague commands into precise prompts".

### Task 2: Command router
**Files:** Create `src/command-router.js`, `tests/command-router.test.js`
**Interfaces:** Consumes `rewritePrompt`, `appStates`. Produces `routeCommand({text, origin, devices, answers?, confirmed?, unattended?}) -> {status:"clarify",questions} | {status:"confirm",summary,rewritten} | {status:"run",device,via,rewritten} | {status:"ask",question}`. Runs only when `confirmed` is true; `unattended` skips clarify and confirm and records the reading it took.; `devices = {mac:{apps}, phone:{apps}}`.
- [ ] Tests: unclear command -> `clarify`; answered -> `confirm` with a one-line summary; `confirmed:true` -> `run`; never `run` without confirmation unless `unattended`; unattended run reports the reading it chose.
- [ ] Tests: food apps only on phone -> `device:"phone", via:"app"`; web-only task -> `device:"mac", via:"web"`; unknown app -> `status:"ask"`; money word without card -> `rewritten.readOnly`.
- [ ] Implement; wire `src/relay-commands.js` so a non-chat command from the phone routes instead of returning "open the Mac" (read-only routes only).
- [ ] Run `tests/relay-commands.test.js` and the new file; commit.

### Task 3: Attach any app as a plugin
**Files:** Create `src/app-plugins.js`, `tests/app-plugins.test.js`; modify `src/plugins.js` `pluginView`
**Interfaces:** Produces `attachApp({device,name,allowed}) -> {id,label,device,state}`; state from `appStates`; settings key `appPlugins`.
- [ ] Tests: attaching a messaging app while category not allowed -> `allow-first`; payments app -> `moneyAlwaysAsks`; duplicate attach is idempotent.
- [ ] Implement, expose list in Mac dashboard and Android `DevicePlugins.kt` list; commit.

### Task 4: Default skills per task type
**Files:** Create `src/default-skills.js`, `tests/default-skills.test.js`
**Interfaces:** Produces `pickSkills(rewritten) -> {skills:[string], plugins:[string]}`.
- [ ] Tests: comparison task -> includes research and table skills; code task -> includes TDD and verification; unknown -> empty, never throws.
- [ ] Implement table-driven; commit.

### Task 5: Spoken completion on the origin device
**Files:** Create `src/completion-notice.js`, `tests/completion-notice.test.js`; modify Mac notify and `VoiceRunner.kt`
**Interfaces:** Produces `noticeFor({origin,task}) -> {device,text,queueIfOffline:true}`; text like "Done on your phone: found 4 biryani options."
- [ ] Tests: origin phone -> device phone; offline origin -> queued; failed task -> says it failed and why, no raw errors.
- [ ] Implement Mac speech with `say` in an isolated call, Android with `TextToSpeech`; Kotlin unit test `CompletionNoticeTest.kt`; commit.

### Task 6: Phone app control while the owner works on the Mac
**Files:** Modify Android Accessibility service (task register T08); test through the Mac runner `android` action.
- [ ] Persistent "agent is working" notice, stop button, awake lock; read-only first.
- [ ] Owner-only: grant Accessibility, run the biryani task live; record evidence in `docs/PROGRESS.md`.

### Task 6b: Ask and confirm on the origin device
**Files:** Modify `src/voice-route.js`, Android `VoiceFlow.kt`, Mac dashboard; tests `tests/voice-route.test.js`, `VoiceFlowTest.kt`
- [ ] Questions and the confirmation line show (and are spoken) on the device that gave the command; "yes" or the Start button confirms, "change" reopens the questions.
- [ ] Test: a command spoken on the phone is confirmed on the phone, never on the Mac; an unanswered question expires after 10 minutes without starting anything.

### Task 7: Daily conversation mode
**Files:** Modify `src/voice-route.js`; test `tests/voice-route.test.js`
- [ ] Test: a plain chat turn returns a spoken reply flag and keeps the thread open; commit.
