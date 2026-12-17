import assert from "node:assert/strict";
import test from "node:test";
import { createSuggestionService, keyFor } from "../src/suggestion-service.js";

const at = (month, day, hour = 16) => new Date(2026, month - 1, day, hour).getTime();
const memory = () => { const map = new Map(); return { get: name => map.get(name) ?? null, set: (name, value) => map.set(name, JSON.parse(JSON.stringify(value))) }; };
const task = (prompt, extra = {}) => ({ source: "direct", input: { mode: "chat", prompt }, ...extra });

function weekly(settings = memory()) {
  const clock = { now: at(10, 20) };
  const service = createSuggestionService({ settings, now: () => clock.now });
  service.setObserving(true);
  for (const day of [2, 9, 16]) { clock.now = at(11, day); service.record(task("Send the weekly update to the team")); }
  clock.now = at(11, 23, 9);
  return { service, clock, settings };
}

test("a request repeated on the same weekday becomes one suggestion with its reason, and responding clears it", () => {
  const { service } = weekly();
  const first = service.status();
  assert.equal(first.suggestions.length, 1);
  assert.match(first.suggestions[0].reason, /last three Mondays/);
  assert.equal(service.status().suggestions.length, 1, "Asking again does not lose or duplicate it.");
  service.respond(first.suggestions[0].id, "accept");
  assert.equal(service.status().suggestions.length, 0);
});

test("nothing is recorded until observation is on, and only plain typed requests count", () => {
  const off = createSuggestionService({ settings: memory() });
  assert.equal(off.record(task("Send the weekly update to the team")), false);
  const on = createSuggestionService({ settings: memory() }); on.setObserving(true);
  assert.equal(on.record(task("Send the weekly update to the team")), true);
  assert.equal(on.record({ source: "reelmind", input: { mode: "chat", prompt: "Send the weekly update to the team" } }), false);
  assert.equal(on.record(task("hi")), false, "One word is too vague to learn from.");
  assert.equal(on.record({ source: "direct", input: { mode: "external-action", prompt: "Send the weekly update to the team" } }), false);
});

test("what it noticed survives a restart and can be forgotten", () => {
  const { service, settings, clock } = weekly();
  assert.equal(service.status().patterns.length, 1);
  const restarted = createSuggestionService({ settings, now: () => clock.now });
  assert.equal(restarted.status().patterns.length, 1);
  restarted.forget(keyFor("Send the weekly update to the team"));
  assert.equal(restarted.status().patterns.length, 0);
  restarted.forgetAll();
  assert.equal(restarted.status().suggestions.length, 0);
});

test("keys ignore case and punctuation, and are limited to eight words", () => {
  assert.equal(keyFor("Send the Weekly update, please!"), "send the weekly update please");
  assert.equal(keyFor("one two three four five six seven eight nine ten"), "one two three four five six seven eight");
  assert.equal(keyFor("hi"), null);
});

test("a phone answer sent again with the same request ID counts once, even after a restart", () => {
  const { service, settings, clock } = weekly();
  const [suggestion] = service.status().suggestions;
  const once = "11111111-1111-4111-8111-111111111111";
  assert.deepEqual(service.respond(suggestion.id, "dismiss", once), { kept: true });
  const restarted = createSuggestionService({ settings, now: () => clock.now });
  assert.deepEqual(restarted.respond(suggestion.id, "dismiss", once), { kept: true }, "the repeat returns the first answer");
  assert.equal(restarted.status().patterns.length, 1, "one dismissal, not two");
  assert.deepEqual(restarted.respond(suggestion.id, "dismiss", "22222222-2222-4222-8222-222222222222"), { kept: false });
  assert.equal(restarted.status().patterns.length, 0);
});

test("reading today's suggestions never shows new ones or saves, and status saves only when something new appears", () => {
  const saved = memory();
  let writes = 0;
  const { service } = weekly({ get: saved.get, set: (name, value) => { writes++; saved.set(name, value); } });
  writes = 0;
  assert.deepEqual(service.today(), { observing: true, suggestions: [] });
  assert.equal(writes, 0);
  assert.equal(service.status().suggestions.length, 1);
  assert.equal(writes, 1);
  assert.deepEqual(service.today().suggestions, service.status().suggestions);
  assert.equal(writes, 1, "asking again with nothing new does not rewrite the saved state");
});
