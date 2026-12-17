import test from "node:test";
import assert from "node:assert/strict";
import { createServiceOAuth } from "../src/service-oauth.js";
import { createMcpClient } from "../src/mcp-client.js";
import { createOfficialMcp } from "../src/adapters/official-mcp.js";
import { createDiscoveredMcp } from "../src/adapters/discovered-mcp.js";
import { createBroker, argsHash } from "../src/connection-broker.js";
import { createConnectionStore } from "../src/connection-store.js";
import { DatabaseSync } from "node:sqlite";
import { startFixtureMcp } from "./fixtures/mcp-server.js";

const memorySecrets = () => { const map = new Map(); return { map, get: async name => map.get(name) ?? null, set: async (name, value) => { map.set(name, value); }, remove: async name => { map.delete(name); } }; };
// The owner's browser: follows the authorize page and lands on the agent's loopback return address.
const browser = async url => { const step = await fetch(url, { redirect: "manual" }); await fetch(step.headers.get("location")); };

function parts(fixture, { now = Date.now, waitMs } = {}) {
  const secrets = memorySecrets();
  const oauth = createServiceOAuth({ fetch, secrets, openUrl: browser, now, loopbackHttp: true, ...(waitMs ? { waitMs } : {}) });
  const client = createMcpClient({ fetch, getToken: endpoint => oauth.token(endpoint) });
  const directory = { entries: [{ key: "fixture", names: ["fixture"], title: "Fixture", publisher: "Fixture Inc", endpoint: fixture.url, sourceUrl: "https://example.test/docs" }] };
  return { secrets, oauth, client, directory };
}
const waitFor = async (check, tries = 50) => { for (let i = 0; i < tries; i += 1) { if (await check()) return true; await new Promise(r => setTimeout(r, 20)); } return false; };

test("official-mcp signs in through the service, keeps the token in the keychain, and returns only its name", async t => {
  const fixture = await startFixtureMcp(); t.after(() => fixture.close());
  const { secrets, oauth, client, directory } = parts(fixture);
  const adapter = createOfficialMcp({ oauth, client, directory });
  assert.equal(adapter.available("Fixture"), true);
  assert.equal(adapter.available("Unlisted"), false);
  const first = await adapter.connect({ name: "Fixture", appKey: "fixture" }, {}, {});
  assert.ok(["connecting", "connected"].includes(first.status));
  assert.equal(await waitFor(async () => (await oauth.status(fixture.url)).state === "connected"), true);
  const second = await adapter.connect({ name: "Fixture", appKey: "fixture" }, {}, {});
  assert.equal(second.status, "connected");
  assert.match(second.tokenRef, /^mcp-127-0-0-1-\d+-mcp$/);
  assert.equal(JSON.stringify(second).includes("good"), false);
  assert.ok(secrets.map.has(second.tokenRef));
  const tools = await adapter.listTools({ name: "Fixture", appKey: "fixture" });
  assert.equal(tools.find(tool => tool.name === "place_order").money, true);
  const read = await adapter.call({ name: "Fixture", appKey: "fixture" }, "search_restaurants", { query: "x" }, null);
  assert.equal(read.ok, true);
  const blocked = await adapter.call({ name: "Fixture", appKey: "fixture" }, "place_order", {}, null);
  assert.equal(blocked.ok, false);
  assert.deepEqual(fixture.calls.map(call => call.name), ["search_restaurants"]);
});

test("a service that refuses this agent's return address is a plain refusal", async t => {
  const fixture = await startFixtureMcp({ mode: "refuse" }); t.after(() => fixture.close());
  const { oauth, client, directory } = parts(fixture);
  const out = await createOfficialMcp({ oauth, client, directory }).connect({ name: "Fixture", appKey: "fixture" }, {}, {});
  assert.equal(out.status, "refused");
  assert.equal(out.code, "refused-by-service");
});

test("a service with no open registration says it needs this agent registered", async t => {
  const fixture = await startFixtureMcp({ registration: false }); t.after(() => fixture.close());
  const { oauth, client, directory } = parts(fixture);
  const out = await createOfficialMcp({ oauth, client, directory }).connect({ name: "Fixture", appKey: "fixture" }, {}, {});
  assert.equal(out.status, "refused");
  assert.equal(out.code, "needs-registration");
});

test("an expired access token is refreshed and the call still works", async t => {
  const fixture = await startFixtureMcp({ mode: "expired" }); t.after(() => fixture.close());
  let clock = Date.now();
  const { oauth, client, directory } = parts(fixture, { now: () => clock });
  const adapter = createOfficialMcp({ oauth, client, directory });
  await adapter.connect({ name: "Fixture", appKey: "fixture" }, {}, {});
  await waitFor(async () => (await oauth.status(fixture.url)).state === "connected");
  clock += 120_000;
  const out = await adapter.call({ name: "Fixture", appKey: "fixture" }, "get_menu", {}, null);
  assert.equal(out.ok, true);
  assert.ok(fixture.seen.token.includes("refresh_token"));
});

test("an app from Google reports connected only when the existing Google connection is", async () => {
  const directory = { entries: [{ key: "gmail", names: ["gmail"], title: "Gmail", publisher: "Google", endpoint: "https://gmailmcp.googleapis.com/mcp/v1", via: "existing-connection", connection: "google" }] };
  const off = createOfficialMcp({ directory, existing: () => false });
  const needs = await off.connect({ name: "Gmail", appKey: "gmail" }, {}, {});
  assert.equal(needs.status, "needs-you");
  assert.equal(needs.requirements[0].kind, "sign-in");
  const on = createOfficialMcp({ directory, existing: connection => connection === "google" });
  assert.equal((await on.connect({ name: "Gmail", appKey: "gmail" }, {}, {})).status, "connected");
});

test("discovered-mcp shows the registry's publisher and address and sends nothing to it until the owner accepts", async t => {
  const fixture = await startFixtureMcp(); t.after(() => fixture.close());
  const { oauth, client } = parts(fixture);
  const lookup = async () => ({ source: "registry", endpoint: fixture.url, publisher: "com.example/newapp", title: "NewApp", sourceUrl: "https://newapp.example" });
  const adapter = createDiscoveredMcp({ oauth, client, lookup });
  assert.equal(await adapter.available("NewApp"), true);
  const ask = await adapter.connect({ name: "NewApp", appKey: "newapp" }, {}, {});
  assert.equal(ask.status, "needs-you");
  assert.match(ask.message, /com\.example\/newapp/);
  assert.match(ask.message, new RegExp(fixture.url.replace(/[/.]/g, "\\$&")));
  assert.equal(ask.requirements[0].key, "accept-server");
  assert.deepEqual(fixture.seen.mcp, []);
  assert.equal(fixture.seen.register, 0);
  const wrong = await adapter.connect({ name: "NewApp", appKey: "newapp" }, { "accept-server": "https://other.example/mcp" }, {});
  assert.equal(wrong.status, "needs-you", "an acceptance for a different address does not count");
  const accepted = await adapter.connect({ name: "NewApp", appKey: "newapp" }, { "accept-server": fixture.url }, {});
  assert.ok(["connecting", "connected"].includes(accepted.status));
  assert.equal(fixture.seen.register, 1);
});

test("through the broker a refusal by the official service hands over to the next adapter", async t => {
  const fixture = await startFixtureMcp({ mode: "refuse" }); t.after(() => fixture.close());
  const { oauth, client, directory } = parts(fixture);
  const website = { id: "website", home: "mac", available: () => true, async connect() { return { status: "connected" }; }, async listTools() { return []; }, async call() { return { ok: true }; } };
  const broker = createBroker({ store: createConnectionStore(new DatabaseSync(":memory:")), device: "mac", adapters: [createOfficialMcp({ oauth, client, directory }), website] });
  const out = await broker.begin({ name: "Fixture" });
  assert.equal(out.status, "connected");
  assert.equal(broker.records()[0].adapter, "website");
  assert.ok(broker.records()[0].requirements.some(item => item.code === "refused-by-service"));
});

test("through the broker an approved act call reaches the service and an unapproved one does not", async t => {
  const fixture = await startFixtureMcp(); t.after(() => fixture.close());
  const { oauth, client, directory } = parts(fixture);
  const broker = createBroker({ store: createConnectionStore(new DatabaseSync(":memory:")), device: "mac", adapters: [createOfficialMcp({ oauth, client, directory })] });
  await broker.begin({ name: "Fixture" });
  await waitFor(async () => (await oauth.status(fixture.url)).state === "connected");
  assert.equal((await broker.begin({ name: "Fixture" })).status, "connected");
  assert.equal((await broker.call("fixture", "place_order", { item: "a" }, null)).code, "approval-needed");
  assert.deepEqual(fixture.calls, []);
  const approval = { id: "ap-1", appKey: "fixture", tool: "place_order", argsHash: argsHash({ item: "a" }), generation: broker.generationOf("fixture"), issuedAt: new Date().toISOString() };
  assert.equal((await broker.call("fixture", "place_order", { item: "a" }, approval)).ok, true);
  assert.deepEqual(fixture.calls, [{ name: "place_order", args: { item: "a" } }]);
});

test("a failed registry lookup is asked again next time, not remembered as nothing", async () => {
  let calls = 0;
  const lookup = async () => (++calls === 1 ? null : { source: "registry", endpoint: "https://example.com/mcp", publisher: "com.example/x", title: "X", sourceUrl: null });
  const adapter = createDiscoveredMcp({ oauth: {}, client: {}, lookup });
  assert.equal(await adapter.available("Newapp"), false);
  assert.equal(await adapter.available("Newapp"), true);
  assert.equal(await adapter.available("Newapp"), true);
  assert.equal(calls, 2, "a found app is remembered");
});
