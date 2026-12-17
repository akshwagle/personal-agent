import assert from "node:assert/strict";
import test from "node:test";
import { runSoak } from "../src/soak.js";

function clock() { let ms = 0; return { now: () => ms, sleep: async step => { ms += step; } }; }

test("a 24 hour soak runs a task every interval, reports memory growth after warm-up, and finds nothing stuck", async () => {
  const time = clock();
  let rss = 100 * 1024 * 1024;
  const result = await runSoak({ hours: 24, taskEveryMs: 600_000, ...time, memory: () => { rss += 1024 * 1024; return rss; } });
  assert.equal(result.hours, 24);
  assert.equal(result.tasksRun, 144);
  assert.equal(result.stuckTasks, 0);
  assert.ok(result.memoryGrowthMb > 0 && result.memoryGrowthMb < 200, `growth ${result.memoryGrowthMb}`);
});

test("a task that never finishes is counted as stuck", async () => {
  const time = clock();
  const result = await runSoak({ hours: 1, taskEveryMs: 600_000, ...time, memory: () => 1, draft: () => new Promise(() => {}), taskTimeoutMs: 1000 });
  assert.equal(result.tasksRun, 6);
  assert.equal(result.stuckTasks, 6);
});
