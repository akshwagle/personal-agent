import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadFolder, parseManifest } from "../src/agents/manifest.js";

const fixture = fileURLToPath(new URL("fixtures/agents/folder", import.meta.url));
const good = { schema: 1, name: "Invoice helper", description: "Reads invoices", kind: "mcp", command: ["node", "server.js"],
  permissions: { network: ["api.example.com"], folders: ["~/Documents/Invoices"], sendsOutside: false } };

test("a manifest with unknown keys or folders outside home is refused", () => {
  const home = "/Users/fixture";
  assert.equal(parseManifest(good, { home }).ok, true);
  assert.equal(parseManifest(JSON.stringify(good), { home }).ok, true);
  const refused = change => parseManifest({ ...good, ...change }, { home });
  assert.match(refused({ extra: 1 }).reason, /unknown key: extra/);
  assert.equal(refused({ permissions: { ...good.permissions, extra: [] } }).ok, false);
  for (const folder of ["/etc", "~", "~/../x", "/Users/fixture", "/Users/fixture/../other", "/Users/fixtureX/a", "relative"]) {
    assert.equal(refused({ permissions: { ...good.permissions, folders: [folder] } }).ok, false, folder);
  }
  assert.equal(refused({ kind: "a2a" }).ok, false);
  assert.equal(refused({ command: "node server.js" }).ok, false);
  assert.equal(refused({ icon: "../icon.png" }).ok, false);
  assert.equal(refused({ icon: "icon.svg" }).ok, false);
  assert.equal(refused({ name: "a\u202eb" }).ok, false);
  assert.equal(parseManifest("{", { home }).ok, false);
});

test("a folder is read with its bounded PNG icon and without links", t => {
  const loaded = loadFolder(fixture);
  assert.equal(loaded.manifest.name, "Fixture helper");
  assert.ok(loaded.icon.startsWith("iVBOR"));
  const copy = mkdtempSync(join(tmpdir(), "agent-folder-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(fixture, copy, { recursive: true });
  writeFileSync(join(copy, "icon.png"), "<svg onload=alert(1)>");
  assert.throws(() => loadFolder(copy), /PNG/);
  cpSync(join(fixture, "icon.png"), join(copy, "icon.png"));
  symlinkSync("/etc/hosts", join(copy, "link"));
  assert.throws(() => loadFolder(copy), /not links/);
  rmSync(join(copy, "link"));
  assert.throws(() => loadFolder(copy, { maxBytes: 10 }), /too large/);
});
