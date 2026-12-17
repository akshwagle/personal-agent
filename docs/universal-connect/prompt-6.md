# Prompt 6: connect screens on both devices

Status: done. Gate met with fixture evidence: the browser checks pass on both screens and one screenshot per state is saved in `docs/universal-connect/screens/` (light and dark; 36 files). Nothing here touched a real app or account.

## Built
- `public/shared/connect-view.js`: one shared view for the Mac dashboard and the phone page. `connectModel(record, name)` is pure (tested in node); `renderConnect(root, {name}, link)` draws the section in the plugin sheet: a live status line (`role=status`), one short questions form (asked once: answers live in the synced record, so the other device sees them as done), steps for sign-in and macOS permission with Waiting/Done and their own button, a plain failure with one next button, Disconnect, Reconnect and Cancel. It polls `settle` every 2 s while a step is open (150 polls at most) and does not redraw when nothing changed, so focus stays put.
- Forms follow the rules: nothing is marked wrong before the first try, a mistake clears on focus or the first keystroke, the submit button is never disabled and focuses the first wrong field. Every button starts with a verb and names the app. Errors never blame the person.
- `public/shared/plugins-view.js`: each catalog row now shows tile, name, verified mark (only where the catalog says an official service exists), one line of what the agent can do, a status line ("Connected through your Mac", "Not connected", the next step) and the + button with `aria-label` and `data-tip`. The sheet shows the connect section above the add form for apps that do not use the older service sign-in. The row's "kinds · source" line was replaced by the status line.
- `src/connections-route.js`: each record in the list now carries a plain `failure {code, message, next}` for refused and failed records (so the phone shows the same words as the Mac; `{app}` is filled in by the screen), and a new `open-setting` op that opens only the Automation or Accessibility pane, only for the Mac viewer.
- `src/connection-broker.js`: a re-check now names the app as written ("Photo Booth", not "photo booth"); found by the browser check (sign-in step label turned lowercase after the first re-check).
- `src/adapters/fixture-connect.js` and `AGENT_CONNECT_FIXTURE` in `src/main.js`: a stand-in adapter for browser checks only. When the variable is set it is the only adapter, so no real app or service is reached. Behaviours: ready, ask, permission, refused, failed.
- Wiring: `/connect-view.js` served on both servers, added to the phone service worker shell (cache v27), `link` calls added to `catalogApi` in `public/dashboard.js` and `public/mobile/app.js`, styles in `public/shared/plugins.css`.
- New checks: dashboard scenario `connect-screens` (DOD `connect-screens-browser`) and phone scenario `connect-screens` in `scripts/verify-mobile.mjs` (DOD `mobile-connect-screens-browser`). Both open every state, check double text size and the unnamed-icon rule through `checkView`, and save screenshots.

## Results (each PASS line read in this session)
- `node --test` full: tests 1252, pass 1252, fail 0 (new: tests/connect-view.test.js 5, connections-route 5, a broker naming test).
- Runner request 158 (`quick connect-screens-browser`): `PASS connect-screens-browser [fixture] list, steps, failures, text`.
- `quick mobile-connect-screens-browser` (run directly with cold-launch.sh, see below): `PASS mobile-connect-screens-browser [fixture] list, steps, failures, text`.
- Regression: `PASS plugin-catalog-browser [fixture] list, questions, saved, terms`, `PASS connection-core-tests [command]`, `PASS mobile-plugins-browser [fixture]`, `PASS mobile-text-size-browser [fixture] 200%-text, no-sideways-scroll, icon-names, tooltips`.
- All of the above are fixture evidence.

## Honest notes
- The unit tests for `connect-view.js` were written after the module, so they were not watched failing first. The route and broker tests were written first and failed first.
- The axe MCP server did not connect in this session. The built-in check (`checkView`: names, tooltips, double text, no clipping) ran; the optional axe-core run (`AGENT_AXE`) was not run.
- The runner loop stopped answering at about 01:59 IST (Terminal closed or Mac slept). After request 158 I ran the same script it runs, `QUICK_ONLY=<ids> bash .goal-evidence/claude-handoff/cold-launch.sh quick`, from my shell. Owner: restart `bash .goal-evidence/claude-handoff/runner.sh` in Terminal.
- The full `mobile-browser` suite (`npm run test:mobile`, all scenarios) was not re-run; only the plugins, text-size and connect-screens scenarios were.

## Left over
- "Open the setting" is a real button on the Mac only. Other next steps in the design's list (Pick another device, Open Allowed apps, Approve or cancel, Give a command) show as a plain "Next: ..." line, because this page has no action behind them yet. "Use website sign-in" is a button only for apps that have a sign-in window.
- Real apps: the screens were driven by the stand-in adapter. A real Mac permission prompt, a real sign-in and a real phone-side step are owner-only (see STATE.md).
