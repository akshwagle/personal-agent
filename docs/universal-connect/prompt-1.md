# Prompt 1: design and plan (no code)

Status: done. Evidence type: documents only (no checks to run).

## Built
- Design: `docs/superpowers/specs/2026-12-14-universal-connect-design.md`, sections 1 to 7 as the prompt lists them (record, adapter interface, adapters in order, where requirements are asked incl. phone-started sign-in via Worker `/oauth/callback`, sync and conflict rules, safety, failure results).
- Plan: `docs/superpowers/plans/2026-12-14-universal-connect.md`, 22 test-first tasks across prompts 2 to 9, each with files, signatures and the check command.

## Commands run
- Read of the files named in the prompt (`plugin-catalog.js`, `service-oauth.js`, `execution-ladder.js`, `relay-client.js`, `relay-commands.js`, `mobile-server.js` route lines only, `ActionLoop.kt`). `grep -c "^## [1-7]\. "` on the design printed 7.

## Decisions (made by Claude; the owner was not asked)
The prompt says to ask at most the questions only the owner can answer. The session instruction says not to ask, so all decisions are in the design under "Decisions I made for the owner":
1. New broker layer beside existing code (not a catalog rewrite).
2. Sync over the existing sealed relay with a new `connections` message type.
3. A registry hit is never contacted before the owner accepts it.
4. Unknown tools are `act`; money or irreversible by pattern.
5. A revoke wins until a higher generation is written.
6. Tokens of a phone-started sign-in live on the Mac only.
7. Banking, payments, crypto stay off and always ask.
8. Worker deploy and live sign-ins are owner-only.
9. `mcp-directory.json` starts with endpoints already recorded in the repo.

## Task list
Tasks 1-5 prompt 2 (record, store, broker, relay sync, Android store); 6-10 prompt 3 (tool classes, MCP client act calls and fixture server, directory and adapters, Worker callback, both-path fixture); 11-13 prompt 4 (sdef, mac-native, live read); 14-15 prompt 5 (Android discovery and recipes, launch guard); 16 prompt 6; 17 prompt 7; 18 prompt 8; 19-22 prompt 9.

## Left over
Nothing for this prompt. New browser scenario names in the plan (for example `connect-screens-browser`) are created in later prompts.
