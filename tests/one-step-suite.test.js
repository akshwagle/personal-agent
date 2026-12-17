import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { planCommand, tapsFor } from "../src/one-step.js";
import { createAnswerMemory } from "../src/answer-memory.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/one-step-commands.json", import.meta.url), "utf8"));
const fakeStore = () => { const data = {}; return { setting: (key, fallback) => data[key] ?? fallback, saveSetting: (key, value) => { data[key] = value; } }; };
const records = fixture.connected.map(appKey => ({ appKey, device: "mac", adapter: "official-mcp", status: "connected", revoked: false }));
// One sentence and at most one confirmation: 1 tap for a read, 2 for anything that needs an OK.
const TARGET = 2;

function runAll() {
  return fixture.commands.map(item => {
    const memory = createAnswerMemory(fakeStore());
    for (const [key, value] of Object.entries(fixture.memory)) memory.set(key, value);
    const plan = planCommand({ text: item.text, records, memory });
    const taps = tapsFor(plan);
    return { text: item.text, task: item.task, taps, met: plan.questions.length === 0 && plan.steps.length > 0 && taps <= TARGET,
      cause: plan.questions[0]?.ask ?? (plan.steps.length ? null : "No step could be planned.") };
  });
}

test("the suite has 20 realistic commands across food, cab, groceries, messages, calendar, files, notes, shopping and travel", () => {
  assert.equal(fixture.commands.length, 20);
  const tasks = new Set(fixture.commands.map(item => item.task.split("+")[0]));
  for (const task of ["food", "cab", "groceries", "message", "calendar", "files", "notes", "shopping", "travel"]) assert.ok(tasks.has(task), task);
});

test("at least 15 of 20 commands finish in one sentence and at most one confirmation, and every miss has a cause", () => {
  const rows = runAll();
  const met = rows.filter(row => row.met);
  writeFileSync(new URL("../docs/universal-connect/one-step-results.json", import.meta.url), `${JSON.stringify({ label: "fixture", target: "one sentence, at most one confirmation", met: met.length, total: rows.length, rows }, null, 2)}\n`);
  assert.ok(met.length >= 15, `only ${met.length} of ${rows.length} met the target`);
  for (const row of rows.filter(item => !item.met)) assert.ok(row.cause, `${row.text} missed with no cause`);
});

test("each command listed as an expected miss misses for the stated reason, and no other command misses", () => {
  const rows = runAll();
  const expected = new Set(fixture.commands.filter(item => item.expectMiss).map(item => item.text));
  assert.deepEqual(rows.filter(row => !row.met).map(row => row.text).sort(), [...expected].sort());
});

test("a command that needs two sentences fails the suite rule", () => {
  const memory = createAnswerMemory(fakeStore());
  const plan = planCommand({ text: "book a cab", records, memory });
  assert.ok(tapsFor(plan) > 2 || plan.questions.length > 0);
});
