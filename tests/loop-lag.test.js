import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLoopLagMonitor } from "../src/loop-lag.js";
import { executeFilePlan } from "../src/workspace.js";

test("the monitor reports a blocked event loop and stays low when idle", async () => {
  const monitor = createLoopLagMonitor({ intervalMs: 10 });
  await delay(100);
  assert.ok(monitor.p99() < 100);
  const until = Date.now() + 300;
  while (Date.now() < until) { /* Hold the loop. */ }
  await delay(50);
  assert.ok(monitor.p99() > 200);
  monitor.stop();
});

test("a file task does not hold the event loop over 100 ms", async t => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "agent-lag-")));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const operations = Array.from({ length: 8 }, (_, index) =>
    ({ path: `part-${index}.js`, content: `export const part = ${index};\n`, check: "javascript" }));
  const monitor = createLoopLagMonitor();
  t.after(() => monitor.stop());
  await delay(120);
  const outcomes = await executeFilePlan({ dataDir, taskId: "00000000-0000-4000-8000-000000000000", operations, authorize() {} });
  await delay(120);
  assert.equal(outcomes.length, 8);
  assert.ok(monitor.p99() < 100, `event loop delay was ${monitor.p99()} ms`);
});
