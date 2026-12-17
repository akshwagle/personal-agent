# Prompt 3: adapters for official and discovered MCP

Status: done. Gate (one fixture app connects from the phone path and the Mac path, and the other device shows it): met, fixture.

## Built
- `src/mcp-tools.js`: tool classes (read, act, money, irreversible). Only the tool name can make a tool read; descriptions and hints can only add flags.
- `src/mcp-client.js`: `call(endpoint, tool, args, { approved })`; `listTools` now returns the class. Old `callReadOnly` unchanged.
- `src/mcp-directory.json`: Swiggy Food, Instamart, Dineout, Zomato, GitHub, Slack, Gmail, Drive, Calendar, each with the vendor documentation URL that names the endpoint (fetched or searched this session). Correction found: Swiggy Instamart is `https://mcp.swiggy.com/im` (vendor docs), the old repo value `/instamart` was wrong; `src/execution-ladder.js` now reads the directory.
- `src/mcp-registry.js` (directory first, then `registry.modelcontextprotocol.io/v0.1/servers`), `src/adapters/official-mcp.js`, `src/adapters/discovered-mcp.js` (a registry hit shows publisher and address and nothing is sent until the owner accepts that exact address).
- `src/service-oauth.js`: failure codes (`needs-registration`, `refused-by-service`, `sign-in-expired`), `tokenRef`, keychain name now includes the endpoint path (Swiggy's three servers had shared one slot), `begin(endpoint, { remote })` for a phone-started sign-in.
- Worker: `GET /v1/o/<pair>/callback` and `GET /v1/o/<pair>/take` (code kept 60 s, single use, 5 at most, claimed rooms only), in `relay/worker/src/room.js`, `index.js` and `scripts/signal-dev.mjs`. `src/oauth-remote.js` builds the Mac side.
- Broker: `request` (phone asks), `settle` (Mac moves a waiting connection on). `src/connections-route.js` serves `/api/app-connections` on the Mac server and the phone server. `src/main.js` builds the broker with the official and discovered adapters and hands records to the relay link. Kotlin `ConnectionStore.kt` accepts the https sign-in link.
- Requirement steps may carry an https `url`; any other scheme makes the record invalid on both sides.

## Commands run and results (read in this session)
- Node, each first run red: `mcp-tools` 7, `mcp-adapter` 7, `mcp-adapters` 8, `mcp-directory` 4, `oauth-callback` 6, `connect-both-paths` 3, `connections-route` 3, plus broker, sync, record, store, service-oauth, signal-room; combined run of the last batch 60 pass 0 fail. Full local `node --test` 1206 pass 0 fail.
- Gradle `ConnectionStoreTest` BUILD SUCCESSFUL, XML tests=7 failures=0 errors=0.
- Runner request 150 `quick connection-core-tests,agent-tests,universal-agent-tests,link-seal-and-room,plugin-catalog-browser`: `PASS connection-core-tests [command]`, `PASS agent-tests [command]`, `PASS universal-agent-tests [command]`, `PASS link-seal-and-room [command]`, `PASS plugin-catalog-browser [fixture]`; summary `PASS android build`, `SKIP android install (no phone on USB)`, `PASS worker restart`, `FAIL mac app` (the open problem from prompt 2), `checks {'passed': 10, 'pending': 89} partial failed: none`.
- All fixture. No live service sign-in was done. Live observations: only the vendor documentation lookups.

## Left over
- Owner-only: deploy the Worker route (`cd relay/worker && npx wrangler deploy`); real Swiggy sign-in (Builders Club invitation needed for production); Zomato sign-in (return address may be refused); Slack and GitHub need an app registered by the owner (no open registration found).
- `TDD note`: `mcp-directory` tests and implementation were written in one step, so that file was not seen red; all other new tests were run red first.
- The phone page does not yet show the new routes (prompt 6).
