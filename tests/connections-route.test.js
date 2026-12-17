import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { connectionsRoute } from "../src/connections-route.js";
import { createBroker } from "../src/connection-broker.js";
import { createConnectionStore } from "../src/connection-store.js";

const adapter = { id: "official-mcp", home: "mac", available: name => name.toLowerCase() === "fixture", async connect() { return { status: "connected", tokenRef: "mcp-x" }; }, async listTools() { return []; }, async call() { return { ok: true }; } };
const make = () => createBroker({ store: createConnectionStore(new DatabaseSync(":memory:")), device: "mac", adapters: [adapter] });

test("the Mac connects an app and lists it with the line the Mac shows", async () => {
  const broker = make();
  const [status, body] = await connectionsRoute({ method: "POST", input: { op: "connect", name: "Fixture" }, broker, viewer: "mac" });
  assert.equal(status, 200);
  assert.equal(body.result.status, "connected");
  const [, list] = await connectionsRoute({ method: "GET", broker, viewer: "mac" });
  assert.deepEqual(list.connections.map(item => [item.appKey, item.status, item.label]), [["fixture", "connected", "Connected on this Mac"]]);
});

test("the phone asks and the Mac settles it, the label reads through the Mac", async () => {
  const broker = make();
  const [status, body] = await connectionsRoute({ method: "POST", input: { op: "connect", name: "Fixture" }, broker, viewer: "phone", remote: () => null });
  assert.equal(status, 200);
  assert.equal(body.connections[0].status, "connected");
  assert.equal(body.connections[0].label, "Connected through your Mac");
});

test("revoke and bad input", async () => {
  const broker = make();
  await connectionsRoute({ method: "POST", input: { op: "connect", name: "Fixture" }, broker, viewer: "mac" });
  const [status, body] = await connectionsRoute({ method: "POST", input: { op: "revoke", name: "Fixture" }, broker, viewer: "mac" });
  assert.equal(status, 200);
  assert.equal(body.connections[0].label, "Not connected");
  assert.equal((await connectionsRoute({ method: "POST", input: { op: "nope" }, broker, viewer: "mac" }))[0], 400);
  assert.equal((await connectionsRoute({ method: "POST", input: { op: "connect", name: "x".repeat(200) }, broker, viewer: "mac" }))[0], 400);
  assert.equal((await connectionsRoute({ method: "POST", input: { op: "connect", name: "Fixture" }, broker: null, viewer: "mac" }))[0], 503);
});

test("a refused or failed record carries the plain failure for either screen", async () => {
  const refuse = { id: "official-mcp", home: "mac", available: () => true, async connect() { return { status: "refused", code: "refused-by-service" }; }, async listTools() { return []; }, async call() { return { ok: true }; } };
  const broken = { id: "official-mcp", home: "mac", available: () => true, async connect() { throw new Error("down"); }, async listTools() { return []; }, async call() { return { ok: true }; } };
  const a = createBroker({ store: createConnectionStore(new DatabaseSync(":memory:")), device: "mac", adapters: [refuse] });
  await connectionsRoute({ method: "POST", input: { op: "connect", name: "Fixture Refused" }, broker: a, viewer: "mac" });
  const [, refused] = await connectionsRoute({ method: "GET", broker: a, viewer: "phone" });
  assert.deepEqual(refused.connections[0].failure, { code: "refused-by-service", message: "{app} only lets apps it has approved connect. This agent is not approved.", next: "Use website sign-in" });
  const b = createBroker({ store: createConnectionStore(new DatabaseSync(":memory:")), device: "mac", adapters: [broken] });
  await connectionsRoute({ method: "POST", input: { op: "connect", name: "Fixture Failed" }, broker: b, viewer: "mac" });
  const [, failed] = await connectionsRoute({ method: "GET", broker: b, viewer: "mac" });
  assert.equal(failed.connections[0].failure.code, "unreachable");
  assert.equal(failed.connections[0].failure.next, "Try again");
  const [, ok] = await connectionsRoute({ method: "POST", input: { op: "connect", name: "Fixture" }, broker: make(), viewer: "mac" });
  assert.equal(ok.connections[0].failure, null);
});

test("open-setting opens only the two fixed panes, and only on the Mac", async () => {
  const opened = [];
  const broker = make();
  const openPane = async url => { opened.push(url); };
  assert.equal((await connectionsRoute({ method: "POST", input: { op: "open-setting", pane: "automation" }, broker, viewer: "mac", openPane }))[0], 200);
  assert.equal((await connectionsRoute({ method: "POST", input: { op: "open-setting", pane: "accessibility" }, broker, viewer: "mac", openPane }))[0], 200);
  assert.deepEqual(opened, ["x-apple.systempreferences:com.apple.preference.security?Privacy_Automation", "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]);
  assert.equal((await connectionsRoute({ method: "POST", input: { op: "open-setting", pane: "file:///etc/passwd" }, broker, viewer: "mac", openPane }))[0], 400);
  assert.equal((await connectionsRoute({ method: "POST", input: { op: "open-setting", pane: "automation" }, broker, viewer: "phone", openPane }))[0], 400);
  assert.equal(opened.length, 2);
});

test("revoke finds the app by the same key connect used, so a bundle id still works", async () => {
  const any = { ...adapter, available: () => true };
  const broker = createBroker({ store: createConnectionStore(new DatabaseSync(":memory:")), device: "mac", adapters: [any], allowed: () => [] });
  await broker.begin({ name: "Notes" });
  await connectionsRoute({ method: "POST", input: { op: "revoke", name: "com.apple.notes" }, broker, viewer: "mac" });
  assert.equal(broker.records().find(item => item.appKey === "notes").revoked, true);
});
