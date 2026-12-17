import test from "node:test";
import assert from "node:assert/strict";
import { createAnswerMemory } from "../src/answer-memory.js";

const fakeStore = () => { const data = {}; return { setting: (key, fallback) => data[key] ?? fallback, saveSetting: (key, value) => { data[key] = value; } }; };

test("set then get, and one row per key in list", () => {
  const memory = createAnswerMemory(fakeStore());
  assert.equal(memory.get("city"), null);
  assert.equal(memory.set("city", "Pune").ok, true);
  memory.set("contact.dhiraj", "Dhiraj");
  memory.set("city", "Mumbai");
  assert.equal(memory.get("city"), "Mumbai");
  assert.deepEqual(memory.list().map(item => item.key).sort(), ["city", "contact.dhiraj"]);
  assert.equal(memory.list().find(item => item.key === "city").label, "Your city");
});

test("a value that looks like a secret, a bad key or a long value is refused and nothing is stored", () => {
  const memory = createAnswerMemory(fakeStore());
  assert.equal(memory.set("pay", "my password is hunter2").ok, false);
  assert.equal(memory.set("home", "sk-abcdefghijklmnopqrstuvwx").ok, false);
  assert.equal(memory.set("Bad Key!", "x").ok, false);
  assert.equal(memory.set("city", "x".repeat(300)).ok, false);
  assert.deepEqual(memory.list(), []);
});

test("forget removes one item and leaves the rest", () => {
  const memory = createAnswerMemory(fakeStore());
  memory.set("city", "Pune");
  memory.set("home", "12 Park Road");
  assert.equal(memory.forget("city"), true);
  assert.equal(memory.get("city"), null);
  assert.equal(memory.get("home"), "12 Park Road");
  assert.equal(memory.forget("city"), false);
});
