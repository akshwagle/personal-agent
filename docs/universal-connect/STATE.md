# Universal connect: resume state

Starting commit: e384e280ac74e1215ba6c021018c30504d4eddba (branch reliability-2026-12). Read this file first after a restart; continue from the first prompt not marked done. Never redo a done prompt.

| Prompt | Status | Commits | Evidence |
| --- | --- | --- | --- |
| 1 design and plan | done | e9b4588 | prompt-1.md, specs/2026-12-14-universal-connect-design.md, plans/2026-12-14-universal-connect.md |
| 2 model, sync, broker | done | e53e1e9 | prompt-2.md |
| 3 official and discovered MCP | done | 211c80a, 99a2d40, d788b55, 8e5e2c5 | prompt-3.md |
| 4 Mac native | done (gate half owner-only) | ccf3ba2 | prompt-4.md, prompt-4-live-tools.txt |
| 5 Android native | done (gate met on emulator; phone channel open) | see git log "Add the phone native adapter" | prompt-5.md, prompt-5-emulator-run.txt |
| 6 connect screens | done | 5305df8 | prompt-6.md |
| 7 commands, safety, audit | done | 8e740a8 | prompt-7.md |
| 8 review and handoff | done | 43f9aaa, 8c4bcd3, and the commit "Review fixes and evidence for universal connect" | prompt-8.md |
| 9 one-step layer | done (fixture; gate met 16 of 20) | the commit "Add the one-step layer" | prompt-9.md, one-step-results.json |

## Owner-only
The full 18-item list with exact steps is section 8 of docs/UNIVERSAL_CONNECT_REPORT.md. The bullets below are the original grouped form.
- Deploy the Cloudflare Worker with the new oauth routes: `cd relay/worker && npx wrangler deploy` (needs the owner's Cloudflare login).
- Real service sign-ins: Swiggy (Builders Club invitation, production access is invite-based), Zomato (may refuse this agent's return address), Slack and GitHub (no open registration: an app registered by the owner is needed).
- Allow macOS Automation once for Notes, Calendar and Finder (click Allow on each prompt), then run a read tool such as `list_notes` with limit 3. Allow Accessibility for the Personal Agent app for apps with no dictionary.
- Physical phone: install the build (the runner does it when the phone is on USB), turn on Settings, Accessibility, Personal Agent, then run one read command once the phone job channel exists (see Open problems).
- Restart the runner loop: `bash .goal-evidence/claude-handoff/runner.sh` in Terminal (it stopped answering about 01:59 IST on Dec 14; checks since then ran through cold-launch.sh directly).

## Owner decisions (made by Claude, safest default)
1. Adapter order official-mcp, mac-native, android-native, discovered-mcp, website (changed in prompt 8 from the design doc order: an installed app must never be offered to a third-party registry server first).
2. Unknown tools default to act; money or irreversible tools need an exact-action approval (appKey, tool, argsHash).
3. Secrets never sync; only a keychain name (tokenRef) is stored in a record.
4. Sync is pull style over the existing sealed relay mailbox, at most 100 records.
5. Merge: higher generation, then revoke, then later updatedAt, then Mac wins a tie.
6. Swiggy Instamart endpoint corrected to `https://mcp.swiggy.com/im` from the vendor docs.
7. Keychain secret names for MCP sign-ins now include the endpoint path.
8. A registry-found server is only a suggestion until the owner accepts its exact address.
9. Phone-started sign-ins return through the Worker address and the Mac collects the code (single use, 60 s).

## Open problems
- Not cleared: `PASS mac-desktop-app [live-local]` passes, but the runner `quick` step still printed `FAIL mac app` on the last run. Runner `quick` printed `FAIL mac app` on every run (native/build-desktop.sh: `Personal Agent Listener.app: No such file or directory`). Pre-existing, `native/` untouched. Evidence: cold-launch-run.log. Next: run `sh native/build-desktop.sh` into an empty dir by hand.
- Mac-to-phone job channel not built (prompt-5.md item 1). android-native works on an emulator over adb only. Next: phone page polls /api/phone-jobs and calls PhoneJobExecutor through the device bridge.
- Worker callback spam by anyone who knows the pair id (prompt-8.md). Needs a Worker protocol change and a deploy (owner-only).
- Approvals are single use and expire after 10 minutes but are not bound to a command id or record generation (prompt-8.md).
- `http://127.0.0.1` sign-in links are accepted in synced records (prompt-8.md).
- `phone-drive` fails with `No authorized physical phone.` (rerun after the owner said the phone was attached: adb listed only an emulator). Full verify 2026-12-14T07:48Z: 68 passed, 32 pending, 1 failed (phone-drive).
- `baseline-browser` failed once in an earlier full verify and passed on every rerun; cause not found.

## Final report
All nine prompts done. Combined report: docs/UNIVERSAL_CONNECT_REPORT.md.
