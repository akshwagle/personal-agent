import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide } from "../src/stay-awake-policy.js";
import { createStayAwakeSetting, readPowerConfig } from "../src/away.js";

const on = { enabled: true, threshold: 30 };

test("charging always stays awake", () => {
  for (const percent of [1, 30, 100]) assert.deepEqual(decide({ ...on, source: "ac", percent }), { stayAwake: true, acceptWork: true, reason: "charging" });
});

test("above threshold on battery stays awake", () => {
  assert.deepEqual(decide({ ...on, source: "battery", percent: 31 }), { stayAwake: true, acceptWork: true, reason: "above-threshold" });
});

test("at threshold on battery sleeps and holds work", () => {
  for (const percent of [30, 4, NaN]) assert.deepEqual(decide({ ...on, source: "battery", percent }), { stayAwake: false, acceptWork: false, reason: "battery-low" });
});

test("threshold is clamped to 10..90", () => {
  const at = (threshold, percent) => decide({ enabled: true, threshold, source: "battery", percent }).acceptWork;
  assert.equal(at(0, 10), false);
  assert.equal(at(0, 11), true);
  assert.equal(at(100, 90), false);
  assert.equal(at(100, 91), true);
  assert.equal(at(undefined, 10), false, "the default is 10");
  assert.equal(at(undefined, 11), true);
});

test("disabled leaves the Mac alone", () => {
  for (const source of ["ac", "battery"]) assert.deepEqual(decide({ enabled: false, threshold: 30, source, percent: 2 }), { stayAwake: false, acceptWork: true, reason: "off" });
});

test("the setting is saved as exactly two lines that others can read, and anything else reads as off", t => {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-conf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "Personal Agent", "power.conf");
  const audit = [];
  const setting = createStayAwakeSetting({ file, audit: { append: entry => audit.push(entry) }, helperInstalled: () => false });
  assert.deepEqual(setting.read(), { enabled: false, threshold: 10 });
  assert.deepEqual(setting.save({ enabled: true, threshold: 200 }), { enabled: true, threshold: 90, helperInstalled: false,
    helperLoaded: false, sleepDisabled: false, warning: null, offerRestore: false });
  assert.equal(readFileSync(file, "utf8"), "enabled=1\nthreshold=90\n");
  assert.equal(statSync(file).mode & 0o777, 0o644);
  assert.equal(audit[0].action, "stay_awake_set");
  for (const bad of ["enabled=1\nthreshold=95\n", "enabled=yes\nthreshold=20\n", "threshold=20\nenabled=1\n", "enabled=1\nthreshold=20\nx=1\n", "x".repeat(10_000)]) {
    writeFileSync(file, bad);
    assert.equal(readPowerConfig(file).enabled, false, JSON.stringify(bad.slice(0, 40)));
  }
  writeFileSync(join(dir, "real"), "enabled=1\nthreshold=20\n");
  rmSync(file);
  symlinkSync(join(dir, "real"), file);
  assert.equal(readPowerConfig(file).enabled, false, "a link is not followed");
});
