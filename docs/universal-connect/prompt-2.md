# Prompt 2: connection model, sync and broker

Status: done. Gate (both devices show the same record after a change on either one, two simulated devices): met, fixture.

## Built
- `src/connection-record.js`, `src/connection-store.js` (SQLite table `connections`), `src/connection-broker.js` (status machine, merge, adapter fallback, exact-approval check in `call`, revoke), `src/connection-messages.js` (failure table), `src/connection-sync.js`.
- `src/relay-client.js`: new sealed message type `connections`; the Mac's sealed reply to it carries its records (cap 100). `createPhoneEnd.sendConnections` added. `src/plugin-catalog.js` now exports `secretLike`.
- Android: `ConnectionStore.kt` (parse, merge, label) with `ConnectionStoreTest.kt`.
- `docs/DOD.json` gate `G18-universal-connect` (check `connection-core-tests`). `docs/PROGRESS.md` entry added.
- The skills named in the prompt were invoked. Tasks were done inline in this session, not through per-task subagents (the session rules say not to spawn agents unless asked); the fresh-reviewer step happens in prompt 8.

## Commands run and results (read in this session)
- `node --test tests/connection-record.test.js` 5 pass, `tests/connection-store.test.js` 5 pass, `tests/connection-broker.test.js` 14 pass, `tests/connection-sync.test.js` plus `tests/relay-client.test.js` plus `tests/phone-relay.test.js` 20 pass. Each test was first run red (module missing; one test-side status code fixed).
- Gradle: `./gradlew --offline testDebugUnitTest --tests '*ConnectionStoreTest'` BUILD SUCCESSFUL, XML: tests=6 failures=0 errors=0.
- Runner bridge, request 149 `quick connection-core-tests,agent-tests,universal-agent-tests` (cold-launch-run.log): `PASS connection-core-tests [command]`, `PASS agent-tests [command]`, `PASS universal-agent-tests [command]`; summary `PASS android build`, `PASS android install` (phone on USB), `PASS worker restart`, `FAIL mac app` (see open problem), `checks {'passed': 8, 'pending': 91} partial failed: none`.
- All results above are fixture except the Android build and install on the USB phone and the worker restart, which are live observations of the build chain only. No live connection record has been created.

## Left over
- Open problem (not caused by this prompt, `native/` is untouched): the runner's `quick` Mac app step prints `FAIL mac app` on every run, last line `Personal Agent Listener.app: No such file or directory` from `native/build-desktop.sh`. It happened in earlier runs too (6 times in the log). The installed app was not swapped. Next step: owner or a later session runs `sh native/build-desktop.sh <empty dir>` by hand and reads the error.
- The relay sync is pull-style (the phone asks, the Mac answers in the reply). A Mac-side change shows on the phone at its next sync; there is no push yet.
- Nothing calls the broker from a route or a screen yet (prompts 3 and 6).
