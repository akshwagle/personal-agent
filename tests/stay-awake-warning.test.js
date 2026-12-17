import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStayAwakeSetting, writePowerConfig } from "../src/away.js";

// launchctl and pmset are fakes: nothing here reads or changes this Mac.
function fixture(t, { loaded = false, disabled = false, left = null, source = "ac", percent = 80 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-warning-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "power.conf");
  writePowerConfig(file, { enabled: true, threshold: 30 });
  const mac = { loaded, disabled, left, source, percent, restores: 0, refuse: false, commands: [] };
  const setting = createStayAwakeSetting({
    file, helperInstalled: () => true,
    power: () => ({ source: mac.source, percent: mac.percent }),
    away: { get: () => mac.left, set: value => { mac.left = value; } },
    run: async (command, args) => {
      mac.commands.push([command, ...args].join(" "));
      return command === "/bin/launchctl" ? { code: mac.loaded ? 0 : 113, output: "" }
        : { code: 0, output: ` SleepDisabled\t\t${mac.disabled ? 1 : 0}\n` };
    },
    restore: async () => {
      if (mac.refuse) throw new Error("The Mac did not allow the change.");
      mac.restores += 1; mac.disabled = false; mac.loaded = false;
    },
  });
  const pick = async () => {
    const { helperLoaded, sleepDisabled, warning, offerRestore } = await setting.refresh();
    return { helperLoaded, sleepDisabled, warning, offerRestore };
  };
  return { mac, setting, pick };
}

test("an installed helper file that is not loaded is reported as not loaded", async t => {
  const f = fixture(t);
  assert.deepEqual(await f.pick(), { helperLoaded: false, sleepDisabled: false, warning: null, offerRestore: false });
  assert.deepEqual(f.mac.commands.sort(), ["/bin/launchctl print system/local.personal-agent.power", "/usr/bin/pmset -g"]);
});

test("sleep left disabled without the helper warns and offers to restore, but never restores by itself", async t => {
  const f = fixture(t, { disabled: true });
  assert.deepEqual(await f.pick(), { helperLoaded: false, sleepDisabled: true, warning: "helper-off", offerRestore: true });
  await f.pick();
  assert.equal(f.mac.restores, 0);
});

test("the old Away mode left on offers to restore until the owner does", async t => {
  const f = fixture(t, { left: { on: true, until: 1 } });
  assert.equal((await f.pick()).warning, "away-left-on");
  f.mac.refuse = true;
  await assert.rejects(f.setting.restore(), /did not allow/);
  assert.equal(f.mac.left.on, true);
  f.mac.refuse = false;
  const after = await f.setting.restore();
  assert.deepEqual([f.mac.restores, f.mac.left.on, after.warning, after.offerRestore], [1, false, null, false]);
  await assert.rejects(f.setting.restore(), /already sleep/);
  assert.equal(f.mac.restores, 1);
});

test("a loaded helper owns the setting, so an old Away flag is dropped", async t => {
  const f = fixture(t, { loaded: true, disabled: true, left: { on: true } });
  assert.deepEqual(await f.pick(), { helperLoaded: true, sleepDisabled: true, warning: null, offerRestore: false });
  assert.equal(f.mac.left.on, false);
});

test("sleep still disabled on a low or unreadable battery warns", async t => {
  const f = fixture(t, { loaded: true, disabled: true, source: "battery", percent: 30 });
  assert.deepEqual(await f.pick(), { helperLoaded: true, sleepDisabled: true, warning: "battery-low", offerRestore: false });
  f.mac.percent = 31;
  assert.equal((await f.pick()).warning, null);
});
