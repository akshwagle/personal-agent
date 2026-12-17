import assert from "node:assert/strict";
import test from "node:test";
import { lastWakeTime, parseWakeTime } from "../scripts/system-sleep.mjs";

test("parses the macOS kern.waketime value to milliseconds", () => {
  assert.equal(parseWakeTime("{ sec = 1796655762, usec = 323718 } Mon Dec  7 20:32:42 2026\n"), 1796655762323);
});

test("an unreadable wake time is null", () => {
  for (const value of ["", "{ sec = , usec = 1 }", "unknown"]) assert.equal(parseWakeTime(value), null);
});

test("a later wake is reported as a different wake time", () => {
  const readings = ["{ sec = 10, usec = 0 }", "{ sec = 20, usec = 500000 }"];
  const read = () => readings.shift();
  assert.equal(lastWakeTime({ platform: "darwin", read }), 10_000);
  assert.equal(lastWakeTime({ platform: "darwin", read }), 20_500);
  assert.equal(lastWakeTime({ platform: "linux", read: () => assert.fail("only macOS reports wake times") }), null);
});
