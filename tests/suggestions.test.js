import test from "node:test";
import assert from "node:assert/strict";
import { createSuggestionEngine } from "../src/suggestions.js";

const at = (month, day, hour = 16) => new Date(2026, month - 1, day, hour).getTime();

// Mondays 2, 9 and 16 November 2026; the engine has been watching since 20 October.
function weeklyEngine(options = {}) {
  const clock = { now: at(11, 23, 9) };
  const engine = createSuggestionEngine({ now: () => clock.now, ...options });
  clock.now = at(10, 20); engine.startObserving();
  for (const day of [2, 9, 16]) engine.record({ key: "weekly-update", label: "Send the weekly update", app: "mail", at: at(11, day) });
  clock.now = at(11, 23, 9);
  return { engine, clock };
}

test("a task done on the same weekday three weeks running is suggested with its evidence", () => {
  const { engine } = weeklyEngine();
  const [suggestion] = engine.suggest();
  assert.match(suggestion.reason, /last three Mondays \(2026-11-02, 2026-11-09, 2026-11-16\)/);
  assert.equal(engine.suggest().length, 0, "not suggested twice in a day");
  assert.equal(engine.patterns()[0].evidence.length, 3);
});

test("nothing is suggested unless observation is on, after the first week, off other weekdays, or while busy", () => {
  const off = createSuggestionEngine(); assert.equal(off.record({ key: "a" }), false); assert.deepEqual(off.suggest(), []);
  const early = weeklyEngine(); early.clock.now = at(10, 22); assert.deepEqual(early.engine.suggest(), []);
  const tuesday = weeklyEngine(); tuesday.clock.now = at(11, 24, 9); assert.deepEqual(tuesday.engine.suggest(), []);
  for (const context of [{ focus: true }, { sharing: true }, { inCall: true }]) assert.deepEqual(weeklyEngine().engine.suggest(context), []);
  const stopped = weeklyEngine(); stopped.engine.stopObserving(); assert.deepEqual(stopped.engine.suggest(), []);
});

test("off-limits apps are never suggested", () => {
  assert.deepEqual(weeklyEngine({ offLimits: ["mail"] }).engine.suggest(), []);
});

test("two dismissals retire a pattern, accepting resets the count, and never is final", () => {
  const { engine, clock } = weeklyEngine();
  const first = engine.suggest()[0];
  assert.deepEqual(engine.respond(first.id, "dismiss"), { kept: true });
  assert.deepEqual(engine.respond(first.id, "accept"), { kept: true });
  engine.respond(first.id, "dismiss");
  assert.deepEqual(engine.respond(first.id, "dismiss"), { kept: false });
  clock.now = at(11, 30, 9);
  assert.deepEqual(engine.suggest(), []);
  const other = weeklyEngine(); const suggestion = other.engine.suggest()[0];
  other.engine.respond(suggestion.id, "never"); other.clock.now = at(11, 30, 9);
  assert.deepEqual(other.engine.suggest(), []);
  assert.throws(() => engine.respond("x@1", "maybe"), TypeError);
});

test("the daily limit holds, three days in a row is a daily pattern, and forgetting removes the pattern and its events", () => {
  const clock = { now: at(10, 20) };
  const engine = createSuggestionEngine({ now: () => clock.now, dailyLimit: 2 });
  engine.startObserving();
  for (const key of ["a", "b", "c"]) for (const day of [18, 19, 20]) engine.record({ key, label: key, at: at(11, day) });
  clock.now = at(11, 21);
  assert.equal(engine.suggest().length, 2);
  assert.equal(engine.suggest().length, 0);
  assert.equal(engine.patterns().length, 3);
  engine.forget("a"); assert.equal(engine.patterns().length, 2);
  engine.forgetAll(); assert.deepEqual(engine.patterns(), []);
});

test("saved state restores the same patterns", () => {
  const { engine, clock } = weeklyEngine();
  const copy = createSuggestionEngine({ now: () => clock.now });
  copy.importState(engine.exportState());
  assert.equal(copy.patterns().length, 1);
  assert.equal(copy.suggest().length, 1);
});
