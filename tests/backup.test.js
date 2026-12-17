import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../src/store.js";
import { exportSettings, importSettings } from "../src/backup.js";

function fresh(t) {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-backup-"));
  const store = createStore(join(dir, "tasks.sqlite"), () => Date.parse("2026-12-07T10:00:00Z"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

test("export carries only the portable settings and never provider approvals or keys", t => {
  const a = fresh(t);
  a.saveSetting("powerMode", "saver");
  a.saveSetting("commandUnderstanding", { business: false });
  a.saveSetting("modelRuntime", { providers: { gemini: { approved: true, model: "m" } } });
  const file = exportSettings(a);
  assert.equal(file.format, "personal-agent-settings");
  assert.equal(file.version, 1);
  assert.deepEqual(Object.keys(file.settings).sort(), ["commandUnderstanding"]);
  assert.doesNotMatch(JSON.stringify(file), /gemini|approved|modelRuntime/);
});

test("import restores the same settings on another machine", t => {
  const a = fresh(t); const b = fresh(t);
  a.saveSetting("commandUnderstanding", { business: false });
  const result = importSettings(b, JSON.parse(JSON.stringify(exportSettings(a))));
  assert.deepEqual(result.applied, ["commandUnderstanding"]);
  assert.deepEqual(b.setting("commandUnderstanding"), { business: false });
});

test("import refuses wrong files, unknown keys and bad values without changing anything", t => {
  const b = fresh(t);
  assert.throws(() => importSettings(b, { format: "other", version: 1, settings: {} }), /not a Personal Agent settings file/i);
  assert.throws(() => importSettings(b, { format: "personal-agent-settings", version: 9, settings: {} }), /version/i);
  assert.throws(() => importSettings(b, { format: "personal-agent-settings", version: 1, settings: { modelRuntime: { providers: {} } } }), /not allowed/i);
  assert.throws(() => importSettings(b, { format: "personal-agent-settings", version: 1, settings: { commandUnderstanding: { business: "no" } } }), /commandUnderstanding/);
  assert.equal(b.setting("commandUnderstanding"), null, "A bad file changes nothing, not even its valid parts.");
});

test("a file saved with the old battery mode still imports, without it", t => {
  const b = fresh(t);
  const result = importSettings(b, { format: "personal-agent-settings", version: 1, settings: { powerMode: "saver", commandUnderstanding: { business: false } } });
  assert.deepEqual(result.applied, ["commandUnderstanding"]);
  assert.equal(b.setting("powerMode"), null);
});
