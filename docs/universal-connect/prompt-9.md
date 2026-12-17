# Prompt 9: the one-step layer

Status: done for the gate as written (fixture evidence): 16/20 commands meet the one-sentence, at-most-one-confirmation target; the four misses are listed with causes. Not done: a live run against real apps, voice and share-sheet entry points, and a screen for the one-tap shortcut.

## Short design (brainstorming, small change)
The existing command path (phone relay, router, executor, broker) is the single entry. It already takes a typed sentence; this prompt adds a planner between the router and the executor. Approaches considered: (a) ask a model to plan, (b) a rule-based planner over the connection records and a memory of answers, (c) extend the old router. Chose (b): it is deterministic, testable with fixtures, and never sends the sentence off the Mac. A model planner can replace `planCommand` later without changing the executor.

## Built
- `src/one-step.js`: `planCommand` splits one sentence into steps, finds each app from the connection records of both devices (or from the app the owner named, or the one remembered for that task), and folds every step that pays, sends, deletes or changes something into one confirmation line. `tapsFor` counts taps: 1 for the sentence, plus 1 per question, plus 1 for the confirmation. `planForRun` keeps a step only if the connected app really offers that tool; otherwise it becomes a plain question. It also records the route and offers a shortcut.
- `src/answer-memory.js`: non-secret answers (city, home and work address, payment app, contacts' names, preferred app per task). A value that looks like a key or password, a bad key name, or a long value is refused. A question is asked at most once: the answer is stored and reused.
- `src/memory-route.js`, `public/shared/memory-view.js`, a "What I remember" card in the dashboard (`/api/answer-memory`): lists each item with a plain label and a Forget button named for the item.
- `src/recipes.js`: a working route per app and task, saved as tool names and slot names only (never typed values, addresses or coordinates). `use` counts uses and `offerShortcut` is true from the third use until accepted.
- `src/run-executor.js`: one combined confirmation for the whole plan (`confirmation.line`, one approval per step in `approvals`), `taps` in the run record, `needs_input` when the plan has questions, and one `undo` on a result when the tool declares an undo tool (the undo is itself an exact approved call and asks once).
- `src/command-router.js`: passes the sentence and answers on to the planner. `src/main.js` wires the planner, memory and recipes into the phone command path.
- `tests/fixtures/one-step-commands.json` and `tests/one-step-suite.test.js`: the 20-command suite. It fails if fewer than 15 meet the target, if any miss has no cause, or if a command outside the expected-miss list misses.

## Counter results (fixture)
Target: one sentence and at most one confirmation (2 taps; a read is 1 tap).

| Command | Task | Taps | Result | Cause of miss |
| --- | --- | --- | --- | --- |
| order a chicken biryani from Swiggy | food | 2 | met |  |
| get me a veg thali from Zomato | food | 2 | met |  |
| book a cab to the airport | cab | 2 | met |  |
| book a cab to the airport and tell Dhiraj the time | cab+message | 2 | met |  |
| order milk and eggs from Blinkit | groceries | 2 | met |  |
| send Mom a message that I will be late | message | 2 | met |  |
| message Dhiraj on WhatsApp that the cab is booked | message | 2 | met |  |
| add dentist appointment to my calendar tomorrow 5pm | calendar | 2 | met |  |
| what is on my calendar today | calendar | 1 | met |  |
| list the files on my Desktop | files | 1 | met |  |
| delete the old screenshots from Downloads | files | 2 | met |  |
| make a note called groceries with milk and eggs | notes | 2 | met |  |
| read my last note | notes | 1 | met |  |
| buy the black running shoes on Amazon | shopping | 2 | met |  |
| book a train ticket to Mumbai on Friday | travel | 2 | met |  |
| find trains to Delhi tomorrow | travel | 1 | met |  |
| book a cab | cab | 2 | MISS | Where should the cab go? |
| order biryani from Rebel Foods | food | 2 | MISS | Rebel Foods is not connected. Which app should I use, or connect it first? |
| email my manager the report | message | 2 | MISS | Who is manager? Say the name as it is in your contacts. |
| find me a flight to Goa next month | travel | 2 | MISS | Which app should I use for flights? |

Causes in plain words: a cab with no destination needs the destination (one question); Rebel Foods is not a connected app so the app has to be chosen or connected; "manager" is not a remembered contact; no connected app can search flights. Each miss costs exactly one extra tap, which is the question, and the answer is remembered after that. Results are also written to `docs/universal-connect/one-step-results.json` by the suite.

## Results (read this session)
- Watched red first, then green: `one-step.test.js`, `one-step-run.test.js`, `answer-memory.test.js`, `recipes.test.js`. Written together with their code and not watched red: `memory-route.test.js` and the suite file `one-step-suite.test.js` (the suite's exact-set and 15-of-20 assertions pass on the first run; its fail path is covered by the check that a command needing a question counts more than 2 taps).
- `PASS connect-screens-browser [fixture] list, steps, failures, text`, now including the check that the "What I remember" card opens and says nothing is remembered yet.
- Full `node --test` with prompt 9: `tests 1295`, `pass 1295`, `fail 0`.
- All fixture. The counters describe the planner on fixture apps, not a live run.

## Left over
- Real apps: the planner uses generic tool names (`book_ride`, `place_order`, `send_message`, …). A step is kept only if the connected app offers a tool of that exact name, otherwise it becomes the question "<App> cannot do that yet." Matching a sentence to each real app's own tools is the next step and needs live apps.
- Entry points: only the typed phone command path is wired. Voice, the share sheet and the Mac menu bar reach the same relay handler where they already do, but no new entry was added or tested.
- The shortcut offer is computed (`shortcuts` in the plan) but no screen shows it yet, and the memory screen was checked empty in a browser; the Forget flow is covered by node tests only.
- Undo: no real adapter declares an undo tool yet; it is exercised on fixture tools.
- Recipes are saved when a plan is built, not when the run finishes, so the use count is plans started, not runs completed.
- The approve tap on the confirmation line has no screen yet (prompt 7 left over); the phone answer points to the Mac.
