import test from "node:test";
import assert from "node:assert/strict";
import { buildReadBody } from "../src/read-request.js";

const binding = "a".repeat(48);
const rows = [
  { id: "gmail", state: "connected", bindingId: binding, requiresQuery: false, requiresRange: true },
  { id: "gmail", state: "connected", bindingId: "b".repeat(48), readSource: "mcp" },
  { id: "drive", state: "connected", bindingId: binding, requiresQuery: true },
  { id: "contacts", state: "setup" },
  { id: "github", state: "connected", bindingId: binding, requiresQuery: true },
];
const now = Date.parse("2026-12-08T10:00:00Z");

test("a linked Gmail read gets the basic binding and the last seven days", () => {
  const body = buildReadBody({ service: "gmail", prompt: "check my gmail", rows, now });
  assert.equal(body.mode, "connection");
  assert.equal(body.runner, "local");
  assert.equal(body.grant, true);
  assert.equal(body.connection.bindingId, binding, "the MCP pilot row is not used");
  assert.equal(body.connection.timeMax, "2026-12-08T10:00:00.000Z");
  assert.equal(body.connection.timeMin, "2026-12-01T10:00:00.000Z");
});

test("a read that needs a search word is built with it, and without one returns null", () => {
  assert.equal(buildReadBody({ service: "drive", query: "  budget  ", prompt: "find budget in drive", rows, now }).connection.query, "budget");
  assert.equal(buildReadBody({ service: "drive", query: "", prompt: "drive", rows, now }), null);
});

test("an app that is not linked, or needs a choice, returns null so the owner gets the card", () => {
  assert.equal(buildReadBody({ service: "contacts", query: "ravi", rows, now }), null);
  assert.equal(buildReadBody({ service: "github", query: "a/b", rows, now }), null);
  assert.equal(buildReadBody({ service: "slack", query: "x", rows, now }), null);
  assert.equal(buildReadBody({ service: "gmail", rows: [...rows, { ...rows[0], bindingId: "c".repeat(48) }], now }), null);
});
