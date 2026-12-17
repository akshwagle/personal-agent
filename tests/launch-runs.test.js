import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendRun, readRuns } from "../src/launch-runs.js";
import { evaluateRelease, launchPlatforms, launchTasks, requiredStreak } from "../src/release-gate.js";

const dir = t => { const d = mkdtempSync(join(tmpdir(), "launch-runs-")); t.after(() => rmSync(d, { recursive: true, force: true })); return join(d, "task-runs.jsonl"); };

test("a run is recorded with its source, and unknown tasks, platforms or sources are refused", t => {
  const file = dir(t);
  const saved = appendRun(file, { task: "answer", platform: "mac", ok: true, source: "live" }, () => 1000);
  assert.deepEqual(saved, { task: "answer", platform: "mac", ok: true, source: "live", at: 1000 });
  for (const bad of [{ task: "other" }, { platform: "windows" }, { source: "guess" }, { ok: "yes" }]) {
    assert.throws(() => appendRun(file, { task: "answer", platform: "mac", ok: true, source: "live", ...bad }), /task|platform|source|ok/);
  }
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1);
  assert.deepEqual(readRuns(file).map(run => run.task), ["answer"]);
});

test("fixture runs never count toward the 1.0 launch-task streak, live runs do", t => {
  const file = dir(t);
  let clock = 0;
  for (const task of launchTasks) for (const platform of launchPlatforms) {
    for (let i = 0; i < requiredStreak; i += 1) appendRun(file, { task, platform, ok: true, source: "fixture" }, () => (clock += 1));
  }
  const gate = runs => evaluateRelease({ runs }).items.find(item => item.id === "launch-tasks");
  assert.equal(gate(readRuns(file)).ok, false, "Thirty fixture runs are not evidence.");
  for (const task of launchTasks) for (const platform of launchPlatforms) {
    for (let i = 0; i < requiredStreak; i += 1) appendRun(file, { task, platform, ok: true, source: "live" }, () => (clock += 1));
  }
  assert.equal(gate(readRuns(file)).ok, true);
  appendRun(file, { task: "answer", platform: "mac", ok: true, source: "live", wrongSend: true }, () => (clock += 1));
  assert.equal(gate(readRuns(file)).ok, false, "One wrong send resets that streak.");
});
