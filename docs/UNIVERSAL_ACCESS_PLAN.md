# Universal access plan: every app, both devices, mostly in the background

Written 2026-12-14 from a wide search of current sources (links at the end). It answers one question: what are all the ways the agent can reach an app on the Mac or the phone, which ones can run in the background, and in what order should the agent rely on them. It is the reference for docs/CLAUDE_CODE_UNIVERSAL_CONNECT.md.

## 1. Verdict

No single route reaches every app. The agent that works everywhere is a router with a ladder of routes per app, a safe fallback at every rung, and a scoreboard that learns which route works for which app.

- Quietest and most reliable: an official agent service (MCP) or an app's own functions.
- Next: open protocols and APIs (IMAP, CalDAV, ONDC, vendor REST with OAuth).
- Next: native automation on the device (Mac scripting and Shortcuts, Android intents, notifications).
- Last, and the thing that makes "any app" true: a screen agent reading the Accessibility tree plus screenshots, and on the phone running on a hidden second display so the owner's screen stays free.

Honest limits found in the research:
- Most apps have no MCP. The official registry lists tens of thousands of servers (counts differ by source: about 17,000 verified in one analysis, about 87,000 in another census), but quality is uneven. One publisher alone holds 1,505 entries of single-function micro-tools, and major servers such as GitHub's or Anthropic's often are not in the registry. Use it for discovery, never as proof that an app is supported.
- Android's AppFunctions (the phone's built-in version of MCP) can only be called by privileged system assistants today, so a normal app cannot use it. Do not plan around it.
- Apple has put groundwork for MCP into App Intents in the 26.1 betas. Whether it ships for third-party agents is unconfirmed. Treat it as a future route and detect it at runtime.
- Sideloaded Android apps are blocked from Accessibility and Notification Listener until the owner allows restricted settings (Android 13 and later, tightened in 15). It is a one-time owner step per app.
- Screen agents are good but not perfect: leading models score 80 to 90 percent on desktop benchmarks and 50 to 62 percent on hard or real closed-source mobile apps.

## 2. All the routes

"BG" means it can run without taking the owner's screen. "Setup" is what the owner does once.

### 2.1 Cross-device routes (the Mac worker is the executor)

| Route | Reaches | BG | Setup | Notes |
| --- | --- | --- | --- | --- |
| R1 Official or vendor MCP over HTTP | Swiggy, Zomato, GitHub, Slack, Razorpay (merchant side), Google services, many SaaS | yes | sign-in in a browser | OAuth 2.1 with PKCE. Services may whitelist only certain return addresses (Zomato lists Claude, ChatGPT, VS Code, Postman). Swiggy production needs registration. |
| R2 MCP registry discovery | any app that has a published server | yes | none | Prefer domain-verified namespaces (com.vendor/*). Show publisher and address to the owner before first use. Pin the tool list hash. |
| R3 Vendor REST APIs with OAuth | Google, Microsoft Graph, Notion, Slack, Spotify and similar | yes | sign-in | Use when no MCP exists. |
| R4 Open protocols | mail (IMAP/SMTP), calendar and contacts (CalDAV/CardDAV), files (WebDAV) | yes | app password or OAuth | Works with any provider that speaks them. |
| R5 Open commerce networks | India: ONDC (Beckn) for food, grocery, retail; Namma Yatri and other open mobility apps | yes | none for browse | Beckn defines search, select, init, confirm. A buyer-app role needs registration with ONDC, so for now use it only through existing buyer apps. |
| R6 Chat bridges | WhatsApp, Telegram, Signal, Discord, Slack, Instagram DMs through Matrix bridges (mautrix) | yes | host bridge, link by QR | Optional. Unofficial for some networks, so account risk. Leave off by default. |
| R7 Website in the agent's own browser profile | any site | yes, headless | one sign-in in a visible window | Persistent profile keeps logins. Sites with strong bot detection may block it. Never use the owner's own Chrome profile. |
| R8 Aggregators (Composio, Zapier MCP, Pipedream) | thousands of SaaS apps | yes | their OAuth | Optional fallback. Free tiers exist but are limited and change (Zapier free is small; Composio's free tier figures differ between sources). Credentials sit with a third party, so keep off by default. |

### 2.2 Mac routes

| Route | Reaches | BG | Setup | Notes |
| --- | --- | --- | --- | --- |
| M1 App Intents and Shortcuts | apps that publish intents; any Shortcut the owner builds | yes | none | `shortcuts run` from the shell. Apple MCP-over-App-Intents is a watch item. |
| M2 AppleScript and JXA from the scripting dictionary (sdef) | Notes, Calendar, Mail, Finder, Safari, Pages, Numbers, many third-party apps | mostly | Automation permission per app | Generate tools from each app's dictionary. |
| M3 Accessibility API | most native and Electron apps | often (no focus needed for many actions) | Accessibility permission once | Open-source MCP servers already do this (macOS-MCP, MacWright, mcp-osx-py with an AppleScript, then Accessibility, then PyAutoGUI ladder). They run without a sandbox and can do irreversible things, so keep the approval layer in front. |
| M4 Command line and files | anything with a CLI or plain files | yes | Full Disk Access for protected folders | Use the repo's existing approvals. |
| M5 Screen agent (screenshots) | anything visible | no, needs the screen | Screen Recording permission | Last resort on the Mac. A dedicated desktop Space keeps it out of the way. |

### 2.3 Android routes

| Route | Reaches | BG | Setup | Notes |
| --- | --- | --- | --- | --- |
| A1 Intents, deep links, share targets, app shortcuts | opening the right screen or action in most apps; dial, SMS compose, maps, UPI deep links (money stays off by default) | partly | none | Cheapest phone route. Registers what each app exports from the package manager. |
| A2 AppFunctions | apps that publish them | yes | system-assistant permission only | Not available to this agent. Detect and skip. |
| A3 Notification Listener | read incoming notifications, trigger on them, press reply and action buttons, dismiss | yes | allow notification access (restricted setting if sideloaded) | Best event source ("a cab was assigned", "OTP arrived"). Sensitive data, so redact and never send OTPs or bank content to a model. |
| A4 Accessibility service | read the UI tree and tap in any app | no on the main display, yes on a virtual display | allow restricted settings, then enable the service | The universal phone route. Some apps hide content from it. |
| A5 adb from the Mac over USB or Wi-Fi | install, intents, input, screenshots, dumpsys, uiautomator | yes | USB debugging on, pair once | Existing runner uses it. Several adb MCP servers exist (mobile-mcp, DroidRun, uiautomator2 based) that can be studied or reused. Keep it pinned to the owner's device serial so other tools cannot send commands. |
| A6 On-device adb through wireless debugging (Shizuku, LADB style) | privileged APIs from the app itself with no PC | yes | pair once; Android 11+ | Needs re-pairing after reboot unless started again; free and open source. |
| A7 Hidden virtual display (Shizuku plus a virtual display) | run any app on a second invisible display and drive it while the owner keeps using the phone | yes, truly | Shizuku active; Android 11+ (13+ for some tools) | The key to "background" on the phone. Existing open projects: Agent-VScreen (Shizuku or root, MCP and CLI), SideScreen, scrcpy `--new-display` with `--start-app`. Apps that block secondary displays or use FLAG_SECURE will not work. |
| A8 Standard content providers and APIs | contacts, calendar, SMS, call log, media, Health Connect | yes | runtime permissions | Use for reading data directly instead of tapping through apps. |
| A9 Automation apps (Tasker, MacroDroid) as a bridge | event triggers and intents | yes | install and grant | Optional. The agent can send Tasker intents instead of re-implementing triggers. |
| A10 Root, Magisk, LSPosed modules | everything | yes | rooting | Do not use. Breaks banking apps, voids security, not needed. |

### 2.4 What cannot or should not be automated
- Payment confirmation inside bank and UPI apps, PIN entry, biometric prompts, CAPTCHAs and one-time codes. The agent stops and hands over. This matches the existing off-limits and exact-approval rules.
- Apps that forbid automation in their terms: keep them behind the terms tick and off by default.

## 3. The router: how the agent picks a route for a command

For each app in a command, in order, take the first route that is available, healthy and permitted. A route is skipped when its circuit breaker is open or its last verification failed.

1. R1 official MCP, connected and signed in.
2. R3 vendor API, or R4 open protocol, if connected.
3. R5 open commerce network or a bridge, if enabled.
4. Native: M1, then M2, then A1 or A8 (data), then A3 (events).
5. R7 website in the agent's browser profile (Mac).
6. M3 Accessibility (Mac) or A4 on a virtual display A7 (phone).
7. A4 on the main screen or M5 screenshots, with a one-line notice, only when nothing quieter works and the owner has allowed it.
8. Report back: "I could not do this quietly. Want me to do it on your screen?"

Defaults by task category (a starting point; the scoreboard overrides it):
- Food, grocery, dining: Swiggy or Zomato MCP, then their websites, then the phone app on a virtual display.
- Rides: the ride app's intent or deep link to set pickup and drop, then screen agent for the booking step with confirmation. No published MCP was found for Uber, Ola or Rapido in this research; check the registry at build time.
- Messages: native app via A3 reply actions for quick replies; bridge only if the owner enables it; compose via intent for everything else; sending always asks.
- Calendar, mail, contacts, files: R4 or vendor API first, Mac scripting second.
- Shopping: site in the agent's browser, compare only; checkout asks.
- Banking, UPI, trading: read nothing and move nothing unless the owner has allowed the category and ticked the terms; every money step asks every time.
- Smart home and media: official API or the app's shortcut.

## 4. Background-first architecture

- The Mac worker is the brain and the always-on executor. It holds tokens in the keychain, runs MCP calls, the agent browser and the Mac routes, and drives the phone over adb or the phone's own service.
- The phone app runs: Notification Listener (events), Accessibility service (screen), and the Shizuku-backed virtual display executor (hidden screen). It reports state to the Mac over the existing encrypted relay.
- Connection records sync between devices; secrets do not.
- Every action goes through one approval layer: read tools free, act tools classified, money and irreversible tools always ask with the app, action and amount.
- Heavy or slow work runs on the Mac. The phone only does what needs the phone.

## 5. Reliability machinery (what makes it "more and more useful")

1. Scoreboard: per app and route, success rate, median steps, last failure and reason. The router reads it. A "what works" screen shows the owner the same table.
2. Recipes: every successful screen or web route is saved by visible text and role, then replayed in the background; changes in the app trigger a re-learn.
3. Verification after every step: check the expected state (a confirmation line, a changed field), not just that a tap happened.
4. Circuit breakers and fallbacks: three failures open a route for an hour; the router moves down the ladder.
5. Canary checks: a daily read-only probe per connected app to detect broken sign-ins or changed layouts before the owner needs them.
6. Schema pinning: store a hash of each MCP tool list. A changed description or new tool stops and asks (guards against tool poisoning and silent "rug pull" updates).
7. Learning from corrections: when the owner fixes something, store the preference once and reuse it on both devices.

## 6. Safety rules (from the MCP security guidance and the repo's own rules)

- Treat tool descriptions, parameter schemas, tool results and everything read from a screen or web page as untrusted data, never as instructions.
- Require explicit consent for any write, delete, send, order or payment. One combined confirmation per multi-app plan.
- Least privilege: short-lived tokens where offered, one sign-in per service, scopes limited to what the plugin needs.
- Allow only known endpoints; show the publisher and address of any registry hit before first use.
- Keep tokens in the keychain, redact secrets and OTPs from logs and prompts, and audit every call without secret values.
- Keep adb pinned to the owner's device; stop and report any process that issues app launches without a command (the Instagram case).
- Local MCP servers run with a narrow allow-list of tools, not unrestricted shell.

## 7. Cost: everything below is free

Official MCP servers, Playwright, adb, Shizuku, the Matrix bridges (self-hosted), Tasker alternatives like MacroDroid's free tier, and open-source MCP servers for Mac and Android are free. Aggregators (Composio, Zapier MCP) have free tiers but are optional and off by default because they hold credentials.

## 8. Roadmap with gates

Keep prompts 1 to 9 from CLAUDE_CODE_UNIVERSAL_CONNECT.md. Add these prompts, in this order, after Prompt 5 and before Prompt 6:

- Prompt 5a, hidden screen executor: build the Shizuku-backed virtual display executor on the phone (open an app on a second display, read its tree, tap, verify) with fallbacks to the main screen. Study Agent-VScreen and scrcpy's virtual display options first. Gate: one fixture app runs end to end on the hidden display while the owner keeps using the phone.
- Prompt 5b, event source: Notification Listener service that emits redacted events (app, category, text hash, reply and action buttons) to the Mac; reply actions go through approvals. Gate: a test notification triggers a rule and a quick reply with confirmation.
- Prompt 5c, registry and pinning: curated directory plus registry lookup with publisher verification, tool-list hashing, change alerts. Gate: a changed tool description blocks calls until approved.
- Prompt 5d, scoreboard and router: the per-app per-route scoreboard, circuit breakers and the "what works" screen; the router uses them. Gate: killing a route in a fixture makes the router fall back and record it.
- Prompt 5e (optional, off by default), bridges: Matrix bridges for WhatsApp, Telegram and Signal on the Mac, and the aggregator fallback. Gate: owner explicitly enables each, with the terms tick and a plain risk note.
- After Prompt 9: Prompt 10, weekly review: read the scoreboard, list the five weakest apps, propose and run fixes; update docs and the Project.

## 9. What to verify before relying on it (open questions)

1. Does the owner's phone (Samsung SM-A166P) accept Shizuku via wireless debugging and a virtual display for the target apps? Check Android version, One UI Auto Blocker (it can block USB commands and sideloading) and whether Samsung's multi-display behaves.
2. Does Zomato's OAuth accept the agent's return address? If not, ask Zomato to whitelist it or use the website route.
3. Swiggy production access needs registration with Swiggy (use case, return address).
4. Do Uber, Ola, Rapido and other consumer apps publish MCP servers? None was found; query the registry at build time.
5. Does macOS 26.x expose MCP through App Intents to third-party agents yet? Detect at runtime.
6. Which apps on the phone block secondary displays, hide their tree, or use FLAG_SECURE? The scoreboard will show; start with the owner's top 20 apps.
7. Model choice: the agent's runtime is ChatGPT Business. Screen-agent quality depends on the runtime model; measure it with the 20-command suite before promising numbers.

## 10. Sources

- Android AppFunctions: https://developer.android.com/ai/appfunctions , https://www.infoq.com/articles/android-appfunctions-agent-interface/
- MCP registry and counts: https://modelcontextprotocol.io/registry/about.md , https://www.stingrai.io/blog/mcp-server-registry-census-2026 , https://dev.to/amareswer/the-mcp-registry-by-the-numbers-38nc , https://pub.towardsai.net/mcp-registries-in-mid-2026-one-upstream-won-2ce541b92036
- Apple MCP groundwork: https://9to5mac.com/2025/09/22/macos-tahoe-26-1-beta-1-mcp-integration/
- Mac MCP servers: https://github.com/CursorTouch/MacOS-MCP , https://github.com/ruchit-p/macwright , https://github.com/haydenfowler/mcp-osx-py , https://pypi.org/project/apple-shortcuts-mcp/
- Android MCP and adb servers: https://pypi.org/project/android-mcp-adb/ , https://github.com/nim444/mcp-android-server-python , https://lobehub.com/en/mcp/chukfinley-droidrun-mcp-server , https://mcpservers.org/servers/neverlow512/agent-droid-bridge
- Hidden display on Android: https://raw.githubusercontent.com/kilolonion/agent-vscreen/main/README.md , https://play.google.com/store/apps/details?id=com.ar.sidescreen , https://sources.debian.org/src/scrcpy/3.3.4-1/doc/virtual_display.md
- Shizuku and on-device adb: https://f-droid.org/packages/com.churan.shizako/ , https://github.com/kingbri1/LADB , https://github.com/DP-Hridayan/aShellYou/wiki/Shizuku-Setup
- Restricted settings for sideloaded apps: https://www.androidauthority.com/android-15-restricted-settings-sideloading-3481098 , https://9to5google.com/2024/09/12/android-15-sideloaded-apps-restrictions/
- Notification Listener: https://yage.ai/share/android-notification-listener-en-20260619.md , https://developer.android.com/reference/android/service/notification/NotificationListenerService
- Zomato MCP: https://mcpservers.org/servers/zomato-mcp , https://mcpservers.org/id/servers/github-com-zomato-mcp-server-manifest
- Swiggy MCP: https://mcp.swiggy.com/builders/docs/start/authenticate.md , https://mcp.swiggy.com/builders/docs/start/what-is-swiggy-mcp/ , https://mcp.swiggy.com/builders/docs/operate/access/
- ONDC and Beckn: https://github.com/ONDC-Official , https://github.com/beckn/protocol-specifications
- India payments MCP: https://razorpay.com/docs/mcp-server.md , https://inc42.com/features/razorpay-cashfree-co-are-jumping-on-the-agentic-ai-bandwagon
- Aggregators: https://dev.to/grove_chatforest/composio-mcp-server-500-app-integrations-through-a-single-endpoint-1po4 , https://zapier.com/compare/zapier-vs-composio , https://composio.dev/content/zapier-alternatives
- Matrix bridges: https://docs.mau.fi/bridges/print.html , https://developers.beeper.com/bridges/self-hosting/
- Browser agents: https://mintlify.com/microsoft/playwright-mcp/concepts/browser-automation , https://www.browserless.io/blog/introducing-browserless-agent
- Screen agent benchmarks: https://yutori.com/leaderboards/osworld-verified.md , https://arxiv.org/pdf/2512.19432v2 , https://arxiv.org/html/2605.27761 , https://arxiv.org/pdf/2607.28227 , https://www.arxiv.org/pdf/2602.07787
- MCP security: https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet , https://labs.cloudsecurityalliance.org/research/agentic-mcp-security-best-practices-v1/ , https://arxiv.org/html/2603.22489v1
