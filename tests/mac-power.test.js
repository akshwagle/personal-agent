import assert from "node:assert/strict";
import test from "node:test";
import { createMacPower, parsePmsetBattery } from "../src/mac-power.js";
import { holdReason } from "../src/power-policy.js";

const ac = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234)\t87%; charging; 0:40 remaining present: true\n";
const battery = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234)\t41%; discharging; 3:10 remaining present: true\n";

test("pmset output is read into a source and a percentage", () => {
  assert.deepEqual(parsePmsetBattery(ac), { source: "ac", percent: 87 });
  assert.deepEqual(parsePmsetBattery(battery), { source: "battery", percent: 41 });
  assert.deepEqual(parsePmsetBattery("Now drawing from 'AC Power'\n"), { source: "ac", percent: 100 }, "A desktop Mac has no battery line.");
});

test("an unreadable level on battery holds work, as the helper lets the Mac sleep", () => {
  const read = parsePmsetBattery("Now drawing from 'Battery Power'\n");
  assert.deepEqual(read, { source: "battery", percent: 0 });
  assert.equal(holdReason(read, { enabled: true, threshold: 10 }), "battery_low");
});

test("a failed reading keeps the last one", async () => {
  let code = 0;
  const power = createMacPower({ run: async () => ({ code, output: code ? "" : battery }) });
  await power.refresh();
  code = 1;
  await power.refresh();
  assert.deepEqual([power.source(), power.batteryPercent()], ["battery", 41]);
});
