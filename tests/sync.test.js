import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { syncSections } from "../src/sync.js";

test("only changed sections are returned and hashes are stable", () => {
  const first = syncSections({ today: [1], inbox: [] }, {});
  assert.deepEqual(Object.keys(first.changed).sort(), ["inbox", "today"]);
  const second = syncSections({ today: [1], inbox: [] }, first.hashes);
  assert.deepEqual(second.changed, {});
  assert.equal(second.hashes.today, first.hashes.today);
  assert.match(first.hashes.today, /^[0-9a-f]{16}$/);
  assert.equal(first.hashes.today, createHash("sha256").update("[1]").digest("hex").slice(0, 16));
});

test("unknown or malformed have entries are ignored", () => {
  assert.deepEqual(Object.keys(syncSections({ today: [] }, { nope: "x", today: "zz" }).changed), ["today"]);
});
