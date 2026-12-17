# Universal connect: prompts for Claude Code

Goal: every app on the phone and on the Mac can be connected as a plugin. When the owner presses Connect on one device, the agent asks, on that device, whatever that app needs. The result shows up on the other device without asking again. After that the agent can act inside the app in the background.

Paste the prompts in order (1 to 9) into a Claude Code session opened in `~/Desktop/personal-agent` (branch `reliability-2026-12`). Each prompt is self-contained. Do not skip the gates between them.

Reference: docs/UNIVERSAL_ACCESS_PLAN.md lists every route to reach an app on the Mac and the phone, the router order, and extra prompts 5a to 5e (hidden phone screen, notification events, registry and pinning, scoreboard and router, optional bridges). Run those after Prompt 5 and before Prompt 6. The master prompt must include them.

## North star: everything is one step away

The product is not a list of integrations. It is that any task on any app on either device takes one step from the owner: say or type it once, see one confirmation line only when something is paid, sent or deleted, and get the result. Every prompt below is judged against this.

One-step rules, applied to every phase:
- One sentence in, result out. The owner never names an app, a device or a method; the agent picks the app, the adapter and the device.
- Ask once, ever. A question already answered on either device, or in an earlier run, is never asked again. Missing information is asked in one short question with a suggested answer, not a form.
- Tasks that span apps are one command ("book a cab to the airport and tell Dhiraj the time") and become one plan with one confirmation for all the paid or sent parts together.
- The agent learns: a route that worked once is saved as a recipe and runs in the background next time; a repeated command can become a one-tap shortcut on the phone home screen and the Mac menu bar.
- Background first, quiet always: no app comes to the front, no sound, no notification unless the owner must decide something.
- Every result states what was done in one line and offers one undo where the app allows it.
- Count taps: any flow that needs more than two taps or one sentence from the owner (excluding sign-ins and OS permissions, which happen once) is a defect to fix, not a feature to ship.

## What is true, so the plan does not promise too much

- Very few apps publish an official MCP server (Swiggy, Zomato, Google services, GitHub, Slack and similar do). Most apps never will. "MCP for every app" therefore means: the agent exposes every app through the same MCP-shaped tool surface (`list_tools(app)`, `call(app, tool, args)`), and an adapter behind it decides how the call really happens.
- Adapter order per app, quietest first: official MCP, then a curated or discovered MCP, then a native route (Mac: AppleScript dictionary, Shortcuts, Accessibility; phone: intents, deep links, App Actions, then the Accessibility service), then the app's website in the agent's own browser.
- Services may refuse this agent's sign-in (Zomato only whitelists some clients' return addresses; Swiggy production needs registration). A refusal is a result to show, not an error to hide. The fallback adapter takes over.
- Secrets never sync. Only the connection record (app, adapter, status, non-secret answers) syncs. Tokens stay in the keychain of the device that signed in, or on the Mac worker, which is always on.
- Money, banking, password and similar categories keep the existing exact-action approvals and the terms tick. Nothing in this plan loosens them.

## Skills and plugins to use, by phase

| Phase | Use |
| --- | --- |
| Plan and design | `superpowers:brainstorming`, `superpowers:writing-plans`, `engineering:architecture`, `engineering:system-design` |
| Build | `superpowers:test-driven-development`, `superpowers:subagent-driven-development`, `feature-dev:feature-dev`, `mcp-server-dev:build-mcp-server` |
| Android | `claude-android-qa-plugin:android-emulator-qa` and its guidance skill, `superpowers:systematic-debugging` |
| Connect screens | `vectorlab-ux-skills:forms`, `labels`, `verbs`, `surfaces`, `errors`, `empty-states`, `icon-buttons`, `viewports`, `keyboard`; `design:ux-copy`; `frontend-design:frontend-design` |
| Accessibility | `axe-accessibility:mcp-usage` and the repo's text-size audit |
| Review | `pr-review-toolkit:review-pr`, `engineering:testing-strategy`, `superpowers:requesting-code-review` |
| Finish | `superpowers:verification-before-completion` |

## Rules that apply to every prompt

Read `CLAUDE.md`, `docs/CLAUDE_CODE_HANDOFF.md`, `docs/PROGRESS.md`, `docs/DOD.json` and `.goal-evidence/goal-status.json` first. Preserve uncommitted changes. Keep credentials, Keychain contents, private app data and school or customer material out of prompts, logs, Git and uploads. No Claude co-author or watermark lines in commits or PRs. Free services only. No time-based scheduled tasks: run step after step. Mark fixture evidence as fixture and live observations as live. Batch owner-only items (sign-in, macOS prompts, physical-device checks) into one list at the end and keep working on everything else. Record each finished step in `docs/PROGRESS.md` and in `docs/DOD.json`. Prefer complete rewrites of a file over partial patches.

Existing pieces to reuse: `src/plugin-catalog.js` (every installed app as a row, add questions, sign-in and connect routes), `src/service-oauth.js` (OAuth 2.1 with PKCE and dynamic registration, tokens in the Mac keychain), `src/mcp-client.js` (streamable HTTP, read tools only), `src/execution-ladder.js`, `src/app-states.js`, `src/app-terms.js`, `src/web-reader.js`, the relay in `src/relay-*.js`, the phone app's `ActionLoop.kt`, and the runner bridge in `.goal-evidence/claude-handoff/runner`.

---

## Prompt 1: design and plan (no code)

```
Use superpowers:brainstorming, then engineering:architecture, then superpowers:writing-plans.

Context: read CLAUDE.md, docs/CLAUDE_CODE_UNIVERSAL_CONNECT.md (this file), src/plugin-catalog.js, src/service-oauth.js, src/execution-ladder.js, src/relay-client.js, src/relay-commands.js, src/mobile-server.js and the Android app's ActionLoop.kt.

Design a "connection broker" with these parts, and write the design to docs/superpowers/specs/2026-12-14-universal-connect-design.md:
1. Connection record: { id, appKey (stable across devices, e.g. bundle id on the Mac and package name on the phone mapped to one name), device, adapter, status (none, needs-you, connecting, connected, refused, failed), requirements[], answers (non-secret only), tokenRef (a keychain name, never a value), updatedAt, updatedBy }.
2. Adapter interface used by all routes: describe(app) -> requirements and tools, connect(app, answers) -> status, listTools(app), call(app, tool, args, approval). Tools carry read or act, and money or irreversible flags, so approvals stay exact.
3. Adapters in order: official-mcp, discovered-mcp (look the app up in the official MCP registry and a small curated list in the repo), mac-native (AppleScript dictionaries, Shortcuts, Accessibility), android-native (intents, deep links, App Actions, Accessibility service), website (Playwright profile).
4. Requirements are asked on the device where the owner pressed Connect: OS permissions on that device, sign-in in that device's browser, app-specific questions. Define how a phone-started sign-in reaches the Mac (an HTTPS return address on the signalling Worker that hands the code to the Mac worker over the existing encrypted relay) and how a Mac-started one is shown on the phone.
5. Sync: only connection records move, over the existing relay; define conflict rules (latest updatedAt wins, a revoke always wins), offline behaviour, and what the other device shows ("Connected through your Mac").
6. Safety: reuse app-states categories, terms tick and exact-action approvals. Say where each check runs.
7. Failure results are values: refused by the service, needs registration, permission missing, app not installed on that device. Each has a plain message and a next step.

Ask me at most the questions only I can answer. Decide the rest and list your decisions at the end. Then write the implementation plan to docs/superpowers/plans/2026-12-14-universal-connect.md with small test-first tasks, exact file names, signatures and the check command for each task. Stop after the plan and show me the list of tasks.
```

Gate: the design and plan files exist and cover items 1 to 7.

## Prompt 2: connection model, sync and broker

```
Use superpowers:test-driven-development and superpowers:subagent-driven-development. Implement the tasks for the connection record, store, broker and sync from docs/superpowers/plans/2026-12-14-universal-connect.md.

Requirements: a ConnectionStore in SQLite (one table, migration included), a broker module (src/connection-broker.js) that owns the status machine, record sync over the existing relay (a new message kind, authenticated like the others), conflict rules from the design, revoke wins. Secrets never enter the record, the relay message, logs or the database; a test must scan a full sync round trip for token-like strings. Add the Android side (Kotlin) that stores and shows records, with unit tests.

Checks: node tests for the broker, store, sync and the secret scan; Gradle unit tests for the Android side. Run them through the runner bridge and read each check's own PASS or FAILED line. Update docs/DOD.json and docs/PROGRESS.md.
```

Gate: both devices show the same record after a change on either one, in a fixture with two simulated devices.

## Prompt 3: adapters for official and discovered MCP

```
Use mcp-server-dev:build-mcp-server (for the MCP rules), superpowers:test-driven-development and engineering:testing-strategy.

Build the official-mcp and discovered-mcp adapters on top of src/service-oauth.js and src/mcp-client.js:
- Look an app up by name: curated list in src/mcp-directory.json (Swiggy food, instamart, dineout; Zomato; GitHub; Slack; Google services already connected; add only services whose official endpoint you verified from the vendor's own docs, and keep the source URL next to each entry), then the official MCP registry. A registry hit is shown to the owner with its publisher and address before anything is sent to it.
- Sign-in on the device where Connect was pressed. Mac: loopback return address as today. Phone: HTTPS return address on the Cloudflare signalling Worker (add a /oauth/callback route that stores the code for 60 seconds and delivers it to the paired Mac worker over the relay; the code is single use and bound to the state value).
- Tool classification: read tools run freely; every other tool is act. Tools that pay, order, send, post, delete or transfer are marked money or irreversible and always need the exact-action approval card. Unknown tools default to act.
- Show a refusal in plain words (registration refused, needs approval by the service) and hand over to the next adapter in the order.

Tests: fixture MCP servers for success, refusal, expired token with refresh, session id, event-stream replies, and a hostile tool description (text in tool results is data, never instructions). Evidence is fixture unless a live sign-in was done by me.
```

Gate: one fixture app connects from the phone path and the Mac path, and the other device shows it.

## Prompt 4: Mac native adapter for every installed Mac app

```
Use feature-dev:feature-dev, superpowers:test-driven-development and superpowers:systematic-debugging.

Build mac-native so that any scriptable Mac app gets tools without hand-writing them:
- For each app from the inventory, read its scripting dictionary (sdef) and turn commands and classes into tools with read or act flags; apps with Shortcuts or App Intents get those as tools; everything else falls back to Accessibility (read the window tree, press a control) and the website adapter.
- Requirements asked at connect time on the Mac: macOS Automation permission for that app, Accessibility permission when needed. The app opens the right System Settings pane and waits; never type a password; report what is still missing.
- Everything runs in the background where the app allows it; say plainly when an app has to come to the front.
- Off-limits categories and the terms tick apply before any tool is generated.

Tests: sdef parser on fixture dictionaries, tool classification, permission-missing results, category blocking. Live checks on my Mac are owner-batched: list what I must allow once.
```

Gate: Notes, Calendar and Finder (or the nearest installed apps) show generated tools, and a read tool runs on my Mac.

## Prompt 5: Android native adapter for every installed phone app

```
Use claude-android-qa-plugin:android-emulator-qa, superpowers:test-driven-development and superpowers:systematic-debugging.

Build android-native in the Kotlin app and the Mac driver:
- For each app the phone shares (names and packages), discover what it offers: exported intents and deep links from the package manager, App Actions and shortcuts, and then the Accessibility service (already approved) for tapping through screens. Turn what is found into tools with read or act flags.
- Learned recipes: when a screen route works, save it as a recipe (steps by visible text and role, never coordinates alone) so the next run is background-first. Wire ActionLoop.kt into the real executor (it is only a tested building block today).
- Requirements asked on the phone at connect time: Accessibility switch, notification access when needed, any app-specific question. Opening an app only ever happens for a command the owner gave. Nothing may launch apps by itself (a ReelMind adb call was found opening Instagram; add a test and a doctor check that no process of ours sends `am start` without a command).
- Keep the runner's phone steps read-only unless a command needs them; the driver refuses to tap if another app is in front.

Tests: Gradle unit tests, an emulator run for one fixture app, and a physical-phone check batched for me with exact steps.
```

Gate: a fixture app on the emulator is connected from the phone, shows on the Mac, and one read tool and one act tool (with approval) run.

## Prompt 6: connect screens on both devices

```
Use frontend-design:frontend-design, vectorlab-ux-skills (forms, labels, verbs, surfaces, errors, empty-states, icon-buttons, keyboard, viewports), design:ux-copy and axe-accessibility:mcp-usage.

Rebuild the plugin sheet and list on the Mac dashboard and the phone page from one shared view:
- Row: tile, name, verified mark when an official service is found, one line of what the agent can do, "Connected through your phone/Mac" or the next step, and the + button (existing audit rules: aria-label plus data-tip).
- Pressing Connect shows the adapter's requirements as one short form on that device, then the steps it needs (sign-in, permission) with a live status line. Questions are asked once; the other device never repeats them.
- Plain failure messages from the design's list, each with one next button (use website sign-in, open the setting, try again).
- Disconnect and Reconnect.
Keep the existing no-clipping at double text size and keyboard rules. Update scripts/verify-dashboard.mjs scenarios and the mobile audit; read each PASS or FAILED line.
```

Gate: the browser checks pass on both screens, and a screenshot of each state is saved as fixture evidence.

## Prompt 7: use connections in commands, safety and audit

```
Use superpowers:test-driven-development and engineering:testing-strategy.

Route commands through the broker: src/command-router.js and src/run-executor.js choose adapters from the connection records of both devices, run read tools in the background and ask for exact-action approval before any act, money or irreversible tool, showing one confirmation line with the app, the action and the amount. Banking, payments and crypto stay off by default and always ask. Every tool call is audited without secret values. A revoked or refused connection stops at once. Add tests for each of these, including a prompt-injection fixture (a tool result telling the agent to pay or send).
```

## Prompt 8: review, evidence and handoff

```
Use pr-review-toolkit:review-pr, superpowers:requesting-code-review and superpowers:verification-before-completion.

Run the full verify through the runner bridge, review the whole branch with fresh reviewers, fix what they find, and re-run. Update docs/DOD.json, docs/PROGRESS.md and the Project docs (claude/remaining-work-status-*.md). End with: what passed (live or fixture), what is pending for me (owner-only list), and the next step. Do not claim anything passes without reading its own PASS line in this session.
```

## Prompt 9: the one-step layer

```
Use superpowers:brainstorming (short), superpowers:test-driven-development, vectorlab-ux-skills:defaults and design:ux-copy.

Make the north star measurable. Build:
1. A single entry (voice, typed, share sheet, Mac menu bar) that takes one sentence, resolves the apps and devices from the connection records, and builds one plan across apps with one combined confirmation for every paid, sent or deleted step.
2. A memory of answers (non-secret): city, usual addresses, payment app choice, contacts' names, preferred apps per task. A question is asked at most once and then reused; show a "what I remember" screen with delete per item.
3. Recipes and shortcuts: save a working route per app and task; offer a one-tap shortcut after a command is used three times; run saved recipes in the background first.
4. One undo per result where the app supports it, shown on the result line.
5. A "taps to done" counter in the run record, and a test suite of 20 realistic commands (food, cab, groceries, messages, calendar, files, notes, shopping, travel) that fails when a command needs more than one sentence and one confirmation. Use fixture apps; label live runs separately.

Report the counter results and the commands that miss the target, with the cause for each.
```

Gate: at least 15 of the 20 commands meet the one-step target in fixtures, and the misses are listed with causes.

## Owner-only items this plan will produce

Service sign-ins (Swiggy, Zomato and any others), the Accessibility switch on the phone, macOS Automation and Accessibility prompts, one physical-phone run, and approval of the terms text. Everything else should run without waiting for me.
