# Prompt 4: Mac native adapter for every installed Mac app

Status: first half of the gate met live (tools generated on this Mac from the real dictionaries of Notes, Calendar and Finder); second half (a read tool runs on this Mac) is owner-batched, because the first Apple event to each app makes macOS ask for Automation permission.

## Built
- `src/adapters/sdef.js`: tolerant scanner for scripting dictionaries (`parseSdef`) and tool generation (`toolsFromSdef`). A class gives `list_<plural>` and `count_<plural>` (read), `make_<class>` (act) and `delete_<class>` (act, irreversible, only when the class has an `id`). A command becomes a tool only when everything it needs is text, a number or yes/no; commands that need an object reference are left out. Kind and money flags come from the same classifier the MCP tools use (`src/mcp-tools.js`), plus extra irreversible words (`empty`, `erase`, `restart`, `shut`, `quit`, `eject`, `format`, `log`). `needsFront` is set only for commands such as `open`, `show`, `activate`, so the answer to "does this bring the app to the front" is stated plainly. Hidden properties, names that are not plain words, the `application` class and anything past 12 classes or 20 properties are dropped.
- `src/adapters/mac-script.js`: one constant JavaScript-for-Automation script. The app path, operation and every value arrive as a single JSON argument, so nothing typed by the owner, the model or the app is ever spliced into script text.
- `src/adapters/mac-native.js`: `createMacNative({ run, resolveApp, readSdef, openUrl, allowed })`.
  - Category and terms check first: a banking, payments, password or other off-limits app returns `category-off` before any file is read or any program is run.
  - Connect probes with a harmless `name` read. Missing Automation (`-1743`) or Accessibility (`-25211`) returns `needs-you`, `permission-missing`, an `os-permission` requirement, and opens the right System Settings pane once. It never types a password or flips a switch.
  - Apps with no dictionary fall back to `read_window` and `press_button` through Accessibility. Shortcuts whose name contains the app's name become a `run_shortcut` tool.
  - Defence in depth: the adapter validates arguments against the generated schema (so a property outside the dictionary is refused before anything runs), refuses an act tool without an approval that names this app, this tool and the exact arguments, and marks every result `untrusted: true` (what an app returns is data, never instructions). Output is capped at 20,000 characters.
- Broker: `settle` now also re-checks a `needs-you` record that waits on an `os-permission` requirement, so the owner flips the switch and the next pass moves it to connected. A record waiting on an owner answer is left alone.
- `src/main.js`: mac-native is the third adapter, after official-mcp and discovered-mcp. `scripts/mac-tools-report.mjs` prints the tools for named apps without sending any Apple event.

## Commands run and results (read this session)
- `node --test tests/mac-sdef.test.js` 8 pass (first run red: module missing). `tests/mac-native.test.js` 12 pass (first run red: module missing; five failures after the first implementation were test harness mistakes and a wrong fixture word, fixed in the tests, not the code). `tests/connection-broker.test.js` 16 pass (new settle test went red first).
- Full local `node --test`: tests 1228, pass 1228, fail 0 (fixture).
- Runner request 151: see the result block at the end of this file.
- Live, no permission needed: `node scripts/mac-tools-report.mjs Notes Calendar Finder Reminders Safari`. Output saved in `prompt-4-live-tools.txt`: Notes 16 tools (dictionary 8575 characters), Calendar 22, Finder 30, Reminders 11, Safari 14. Includes `list_notes`, `count_notes`, `make_note`, `list_events`, `list_items`, `empty trash` flagged as act and irreversible, and `restart`, `shut_down`, `quit` flagged irreversible.
- Note: `/usr/bin/sdef` does not work here (it needs Xcode, only the command line tools are installed: `xcode-select: error: tool 'sdef' requires Xcode`). The adapter reads the `.sdef` file inside the app bundle instead (named by `OSAScriptingDefinition` in `Info.plist`), which needs neither Xcode nor a permission.

## Fixture vs live
- Fixture: all unit tests, the stand-in app that runs the real script text in a Node VM (list, count, make, delete, commands).
- Live: dictionary read and tool generation for five installed apps.
- Not run: any Apple event to a real app, `shortcuts run`, Accessibility reads. `make` and `delete` execution against a real app is untested live (the JavaScript-for-Automation `push` and `byId().delete()` calls follow the documented pattern but I have not seen them succeed).

## Owner-only (added to STATE.md)
1. Open the Mac app, connect Notes, Calendar and Finder. Click Allow on each macOS prompt "wants to control Notes / Calendar / Finder" (System Settings, Privacy and Security, Automation). Then `list_notes` with limit 3 should return note titles.
2. For apps without a dictionary: allow Accessibility for the Personal Agent app once.
3. Approve the category terms text before any sensitive-category app.

## Left over
- Commands that need an object reference (for example Finder `reveal`) are not offered yet; a later step could add them by id or path.
- Notes `make` on accounts with several folders may need a container choice; not handled.

## Runner result (request 151, `quick connection-core-tests,agent-tests,universal-agent-tests`)
`PASS connection-core-tests [command]`, `PASS agent-tests [command]`, `PASS universal-agent-tests [command]`; summary `FAIL mac app` (the pre-existing open problem), `PASS android build`, `SKIP android install (no phone on USB)`, `PASS worker restart`, `checks {'passed': 8, 'pending': 91} partial failed: none`.
