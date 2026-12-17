import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createConnectionStore } from "../src/connection-store.js";
import { makeRecord } from "../src/connection-record.js";

const record = (appKey, device = "mac", extra = {}) => ({ ...makeRecord({ appKey, device, now: () => "2026-12-14T00:00:00.000Z" }), ...extra });

test("a stored record comes back the same", () => {
  const store = createConnectionStore(new DatabaseSync(":memory:"));
  const saved = record("swiggy", "mac", { status: "connected", adapter: "official-mcp", answers: { use: "Compare" } });
  assert.equal(store.put(saved), true);
  assert.deepEqual(store.get("swiggy@mac"), saved);
});

test("an invalid record is refused and nothing is stored", () => {
  const store = createConnectionStore(new DatabaseSync(":memory:"));
  assert.equal(store.put({ ...record("swiggy"), tokenRef: "has space" }), false);
  assert.equal(store.put({ ...record("swiggy"), token: "x" }), false);
  assert.deepEqual(store.list(), []);
});

test("records survive reopening the same database file", () => {
  const file = join(mkdtempSync(join(tmpdir(), "conn-store-")), "a.db");
  createConnectionStore(new DatabaseSync(file)).put(record("notes"));
  const again = createConnectionStore(new DatabaseSync(file));
  assert.equal(again.get("notes@mac").appKey, "notes");
});

test("list is sorted by app key and remove deletes one record", () => {
  const store = createConnectionStore(new DatabaseSync(":memory:"));
  for (const key of ["zomato", "calendar", "swiggy"]) store.put(record(key));
  assert.deepEqual(store.list().map(item => item.appKey), ["calendar", "swiggy", "zomato"]);
  store.remove("swiggy@mac");
  assert.equal(store.get("swiggy@mac"), null);
  assert.equal(store.list().length, 2);
});

test("a row altered on disk that no longer validates is not returned", () => {
  const db = new DatabaseSync(":memory:");
  const store = createConnectionStore(db);
  store.put(record("swiggy"));
  db.prepare("UPDATE connections SET body = ? WHERE id = ?").run(JSON.stringify({ ...record("swiggy"), tokenRef: "bad name" }), "swiggy@mac");
  assert.equal(store.get("swiggy@mac"), null);
  assert.deepEqual(store.list(), []);
});
