import assert from "node:assert/strict";
import test from "node:test";
import { createHeartbeat } from "../src/heartbeat.js";

function setup(overrides = {}) {
  const calls = [];
  const timers = [];
  const beat = createHeartbeat({
    everyMs: 60_000,
    quiet: () => false,
    killed: () => false,
    run: async () => { calls.push("run"); },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
    ...overrides,
  });
  return { beat, calls, timers };
}

test("a tick runs the check once", async () => {
  const { beat, calls } = setup();
  assert.equal(await beat.tick(), "ran");
  assert.deepEqual(calls, ["run"]);
});

test("a tick does nothing during quiet hours or while stopped", async () => {
  const quiet = setup({ quiet: () => true });
  assert.equal(await quiet.beat.tick(), "quiet");
  const stopped = setup({ killed: () => true });
  assert.equal(await stopped.beat.tick(), "stopped");
  assert.deepEqual([...quiet.calls, ...stopped.calls], []);
});

test("a failing check does not stop later ticks", async () => {
  let fail = true;
  const calls = [];
  const { beat } = setup({ run: async () => { calls.push(1); if (fail) throw new Error("private detail"); } });
  assert.equal(await beat.tick(), "failed");
  fail = false;
  assert.equal(await beat.tick(), "ran");
  assert.equal(calls.length, 2);
});

test("an overlapping tick is skipped while one is running", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { beat } = setup({ run: () => gate });
  const first = beat.tick();
  assert.equal(await beat.tick(), "busy");
  release();
  assert.equal(await first, "ran");
});

test("an interval of zero never schedules anything", () => {
  const { beat, timers } = setup({ everyMs: 0 });
  beat.start();
  assert.equal(timers.length, 0);
});

test("start schedules the next tick and stop cancels it", () => {
  const cleared = [];
  const { beat, timers } = setup({ clearTimer: id => cleared.push(id) });
  beat.start();
  assert.equal(timers[0].ms, 60_000);
  beat.stop();
  assert.deepEqual(cleared, [1]);
});
