import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createBroker, mergeRecords, canMove, argsHash } from "../src/connection-broker.js";
import { createConnectionStore } from "../src/connection-store.js";
import { makeRecord } from "../src/connection-record.js";
import { failure } from "../src/connection-messages.js";

const T = n => `2026-12-14T00:00:${String(n).padStart(2, "0")}.000Z`;
const rec = (appKey, device, extra = {}) => ({ ...makeRecord({ appKey, device, now: () => T(0) }), ...extra });
const tools = [
  { name: "search_places", description: "find", kind: "read", money: false, irreversible: false },
  { name: "place_order", description: "buy", kind: "act", money: true, irreversible: false },
  { name: "rename_list", description: "edit", kind: "act", money: false, irreversible: false },
];
function adapter(id, behaviour = {}) {
  const calls = { connect: 0, call: 0, args: [] };
  return { id, home: behaviour.home ?? "mac", calls, available: () => true,
    async connect() { calls.connect += 1; return behaviour.connect ?? { status: "connected", tokenRef: "mcp-test-host" }; },
    async listTools() { return tools; },
    async call(app, tool, args) { calls.call += 1; calls.args.push([tool, args]); return { ok: true, text: "done" }; } };
}
function make({ adapters, allowed = [], device = "mac", audit = { lines: [], append(entry) { this.lines.push(entry); } } } = {}) {
  let tick = 1;
  const store = createConnectionStore(new DatabaseSync(":memory:"));
  return { audit, store, broker: createBroker({ store, device, adapters, allowed: () => allowed, now: () => T(tick++), audit }) };
}

test("a tie in time goes to the Mac", () => {
  const a = rec("swiggy", "mac", { status: "connected", updatedAt: T(5), updatedBy: "phone" });
  const b = rec("swiggy", "mac", { status: "failed", updatedAt: T(5), updatedBy: "mac" });
  assert.equal(mergeRecords(a, b).updatedBy, "mac");
  assert.equal(mergeRecords(b, a).updatedBy, "mac");
});

test("a revoke beats a later connected record of the same generation, a new generation beats the revoke", () => {
  const revoked = rec("swiggy", "mac", { revoked: true, generation: 1, updatedAt: T(1), updatedBy: "mac" });
  const stale = rec("swiggy", "mac", { status: "connected", generation: 1, updatedAt: T(9), updatedBy: "phone" });
  assert.equal(mergeRecords(revoked, stale).revoked, true);
  assert.equal(mergeRecords(stale, revoked).revoked, true);
  const again = rec("swiggy", "mac", { status: "connected", generation: 2, updatedAt: T(2), updatedBy: "mac" });
  assert.equal(mergeRecords(revoked, again).status, "connected");
});

test("apply is idempotent and does not depend on the order of arrival", () => {
  const one = rec("swiggy", "mac", { status: "connecting", updatedAt: T(3), updatedBy: "phone" });
  const two = rec("swiggy", "mac", { status: "connected", updatedAt: T(4), updatedBy: "mac" });
  const x = make(); const y = make();
  x.broker.apply([one]); x.broker.apply([two]); x.broker.apply([two]);
  y.broker.apply([two]); y.broker.apply([one]);
  assert.deepEqual(x.store.list(), y.store.list());
  assert.deepEqual(x.broker.apply([two]), []);
});

test("apply drops a record that carries a secret field", () => {
  const x = make();
  assert.deepEqual(x.broker.apply([{ ...rec("swiggy", "mac"), token: "abc" }]), []);
  assert.deepEqual(x.store.list(), []);
});

test("a state cannot jump from none to connected", () => {
  assert.equal(canMove("none", "connected"), false);
  assert.equal(canMove("none", "connecting"), true);
  assert.equal(canMove("connecting", "connected"), true);
  assert.equal(canMove("connected", "none"), true);
});

test("connecting an app in a category that is off returns the plain failure", async () => {
  const { broker } = make({ adapters: [adapter("official-mcp")] });
  const out = await broker.begin({ name: "Chase bank" });
  assert.equal(out.ok, false);
  assert.equal(out.code, "category-off");
  assert.equal(out.message, failure("category-off", { category: "Banking" }).message);
  assert.deepEqual(broker.records(), []);
});

test("begin connects through the first adapter and stores the keychain name, not a token", async () => {
  const mcp = adapter("official-mcp");
  const { broker, store } = make({ adapters: [mcp] });
  const out = await broker.begin({ name: "Swiggy", answers: { use: "Compare biryani" } });
  assert.equal(out.status, "connected");
  const saved = store.get("swiggy@mac");
  assert.equal(saved.adapter, "official-mcp");
  assert.equal(saved.tokenRef, "mcp-test-host");
  assert.equal(saved.answers.use, "Compare biryani");
});

test("a refusal by the first adapter is remembered and the next adapter takes over", async () => {
  const refusing = adapter("official-mcp", { connect: { status: "refused", code: "refused-by-service" } });
  const website = adapter("website", { connect: { status: "connected" } });
  const { broker, store } = make({ adapters: [refusing, website] });
  const out = await broker.begin({ name: "Zomato" });
  assert.equal(out.status, "connected");
  const saved = store.get("zomato@mac");
  assert.equal(saved.adapter, "website");
  assert.ok(saved.requirements.some(item => item.key === "refused:official-mcp" && item.done === false && item.code === "refused-by-service"));
  await broker.begin({ name: "Zomato" });
  assert.equal(refusing.calls.connect, 1, "a refused adapter is not tried again until the owner asks");
});

test("when every adapter refuses the result is refused with the plain message", async () => {
  const { broker } = make({ adapters: [adapter("official-mcp", { connect: { status: "refused", code: "needs-registration" } })] });
  const out = await broker.begin({ name: "Swiggy" });
  assert.equal(out.status, "refused");
  assert.equal(out.code, "needs-registration");
  assert.match(out.message, /registered/);
});

test("an act tool without the exact approval never reaches the adapter", async () => {
  const mcp = adapter("official-mcp");
  const { broker } = make({ adapters: [mcp] });
  await broker.begin({ name: "Swiggy" });
  const refused = await broker.call("swiggy", "rename_list", { name: "x" }, null);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "approval-needed");
  const wrong = await broker.call("swiggy", "rename_list", { name: "x" }, { id: "a1", appKey: "swiggy", tool: "rename_list", argsHash: argsHash({ name: "other" }) });
  assert.equal(wrong.code, "approval-needed");
  assert.equal(mcp.calls.call, 0);
  const ok = await broker.call("swiggy", "rename_list", { name: "x" }, { id: "a1", appKey: "swiggy", tool: "rename_list", argsHash: argsHash({ name: "x" }), issuedAt: T(0), generation: 0 });
  assert.equal(ok.ok, true);
  assert.equal(mcp.calls.call, 1);
});

test("an unknown tool counts as an act and a read tool runs freely", async () => {
  const mcp = adapter("official-mcp");
  const { broker } = make({ adapters: [mcp] });
  await broker.begin({ name: "Swiggy" });
  assert.equal((await broker.call("swiggy", "search_places", { q: "biryani" }, null)).ok, true);
  assert.equal((await broker.call("swiggy", "mystery_tool", {}, null)).code, "approval-needed");
});

test("an app in a money category asks every time, even for a read tool, once the owner has allowed it", async () => {
  const mcp = adapter("official-mcp");
  const { broker } = make({ adapters: [mcp], allowed: ["payments"] });
  await broker.begin({ name: "PhonePe" });
  const out = await broker.call("phonepe", "search_places", {}, null);
  assert.equal(out.code, "approval-needed");
  assert.equal(mcp.calls.call, 0);
});

test("after a revoke a call stops at once and the adapter is not reached", async () => {
  const mcp = adapter("official-mcp");
  const { broker } = make({ adapters: [mcp] });
  await broker.begin({ name: "Swiggy" });
  await broker.revoke("swiggy");
  const out = await broker.call("swiggy", "search_places", {}, null);
  assert.equal(out.code, "not-connected");
  assert.equal(mcp.calls.call, 0);
  const again = await broker.begin({ name: "Swiggy" });
  assert.equal(again.status, "connected");
  assert.equal(broker.records()[0].generation, 1);
});

test("the audit line names app, tool, kind and approval id but holds no arguments", async () => {
  const mcp = adapter("official-mcp");
  const { broker, audit } = make({ adapters: [mcp] });
  await broker.begin({ name: "Swiggy" });
  await broker.call("swiggy", "rename_list", { name: "SECRET-LIST-NAME" }, { id: "a9", issuedAt: T(0), generation: 0, appKey: "swiggy", tool: "rename_list", argsHash: argsHash({ name: "SECRET-LIST-NAME" }) });
  const line = audit.lines.find(item => item.action === "connection_call");
  assert.deepEqual(line.detail, { app: "swiggy", tool: "rename_list", kind: "act", approvalId: "a9", state: "ok" });
  assert.equal(JSON.stringify(audit.lines).includes("SECRET-LIST-NAME"), false);
});

test("settle re-checks a connection that is waiting for a macOS permission, and moves it on once it is granted", async () => {
  let granted = false;
  const waiting = { id: "mac-native", home: "mac", available: () => true,
    async connect() { return granted ? { status: "connected", requirements: [] } : { status: "needs-you", code: "permission-missing", requirements: [{ key: "automation:notes", kind: "os-permission", label: "Allow Automation for Notes", done: false }] }; },
    async listTools() { return []; }, async call() { return { ok: true }; } };
  const { broker } = make({ adapters: [waiting] });
  assert.equal((await broker.begin({ name: "Notes" })).status, "needs-you");
  await broker.settle({});
  assert.equal(broker.records()[0].status, "needs-you", "still waiting while the permission is missing");
  granted = true;
  await broker.settle({});
  assert.equal(broker.records()[0].status, "connected");
  assert.deepEqual(broker.records()[0].requirements, []);
});

test("settle leaves a needs-you record that waits on the owner's answer alone", async () => {
  const asking = adapter("official-mcp", { connect: { status: "needs-you", requirements: [{ key: "q", kind: "question", label: "Which city?", done: false }] } });
  const { broker } = make({ adapters: [asking] });
  await broker.begin({ name: "Swiggy" });
  await broker.settle({});
  assert.equal(asking.calls.connect, 1);
});

test("a re-check names the app the way a person wrote it, not as a lowercase key", async () => {
  const seen = [];
  const adapter = { id: "official-mcp", home: "mac", available: () => true, async connect(app) { seen.push(app.name); return seen.length > 1 ? { status: "connected" } : { status: "connecting" }; }, async listTools() { return []; }, async call() { return { ok: true }; } };
  const broker = createBroker({ store: createConnectionStore(new DatabaseSync(":memory:")), device: "mac", adapters: [adapter] });
  await broker.begin({ name: "Photo Booth" });
  await broker.settle({});
  assert.deepEqual(seen, ["Photo Booth", "Photo Booth"]);
});

// Review fixes (prompt 8).
test("a revoke made while a connect is in flight is not undone when the connect returns", async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const mcp = adapter("official-mcp"); mcp.connect = async () => { await gate; return { status: "connected", tokenRef: "mcp-test-host" }; };
  let disconnected = 0; mcp.disconnect = async () => { disconnected += 1; };
  const { broker } = make({ adapters: [mcp] });
  const pending = broker.begin({ name: "Swiggy" });
  await new Promise(resolve => setImmediate(resolve));
  await broker.revoke("swiggy");
  release();
  const out = await pending;
  assert.equal(out.ok, false);
  const record = broker.records().find(item => item.appKey === "swiggy");
  assert.equal(record.revoked, true);
  assert.equal(record.status, "none");
  assert.ok(disconnected >= 1, "the late sign-in is closed again");
});

test("an approval works once, and only while it is fresh", async () => {
  const mcp = adapter("official-mcp");
  const { broker } = make({ adapters: [mcp] });
  await broker.begin({ name: "Swiggy" });
  const args = { name: "x" };
  const approval = { id: "a1", appKey: "swiggy", tool: "rename_list", argsHash: argsHash(args), issuedAt: T(0), generation: 0 };
  assert.equal((await broker.call("swiggy", "rename_list", args, approval)).ok, true);
  assert.equal((await broker.call("swiggy", "rename_list", args, approval)).code, "approval-needed", "a second use of the same approval is refused");
  assert.equal(mcp.calls.call, 1);
  const stale = { ...approval, id: "a2", issuedAt: "2026-12-13T00:00:00.000Z" };
  assert.equal((await broker.call("swiggy", "rename_list", args, stale)).code, "approval-needed", "an old approval is refused");
  const undated = { ...approval, id: "a3", issuedAt: undefined };
  assert.equal((await broker.call("swiggy", "rename_list", args, undated)).code, "approval-needed", "an approval with no time is refused");
});

test("the other device cannot mark a record homed here as connected; it can ask to connect and it can revoke", async () => {
  const mcp = adapter("official-mcp"); let disconnected = 0; mcp.disconnect = async () => { disconnected += 1; };
  const { broker } = make({ adapters: [mcp] });
  await broker.begin({ name: "Swiggy" });
  const mine = broker.records().find(item => item.appKey === "swiggy");
  const forged = { ...rec("zomato", "mac"), status: "connected", adapter: "discovered-mcp", answers: { "accept-server": "yes" }, updatedAt: "2026-12-14T09:00:00.000Z", updatedBy: "phone", generation: 3 };
  assert.deepEqual(broker.apply([forged]), [], "a forged connected record is dropped");
  assert.equal(broker.records().find(item => item.appKey === "zomato"), undefined);
  const ask = { ...rec("zomato", "mac"), status: "connecting", updatedAt: "2026-12-14T09:00:00.000Z", updatedBy: "phone", generation: 0 };
  assert.deepEqual(broker.apply([ask]), ["zomato@mac"]);
  assert.equal(broker.records().find(item => item.appKey === "zomato").status, "connecting");
  assert.equal(broker.records().find(item => item.appKey === "zomato").adapter, null);
  const stop = { ...mine, revoked: true, status: "none", tokenRef: null, updatedAt: "2026-12-14T09:30:00.000Z", updatedBy: "phone" };
  assert.deepEqual(broker.apply([stop]), ["swiggy@mac"]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(disconnected, 1, "a revoke from the phone closes the sign-in on the Mac");
});

test("a request the Mac cannot start is shown as refused with its reason, not left connecting forever", async () => {
  const { broker } = make({ adapters: [adapter("official-mcp")] });
  broker.request({ name: "HDFC Bank" });
  await broker.settle({});
  const record = broker.records().find(item => item.appKey === "hdfc-bank");
  assert.equal(record.status, "refused");
  assert.equal(record.requirements.find(item => item.key.startsWith("refused:")).code, "category-off");
});

test("a very long sign-in link is kept, and a record that still fails its check makes a failed result instead of a crash", async () => {
  const long = `https://example.com/authorize?${"scope=a&".repeat(150)}`;
  const mcp = adapter("official-mcp"); mcp.connect = async () => ({ status: "needs-you", requirements: [{ key: "sign-in", kind: "sign-in", label: "Sign in", done: false, url: long }] });
  const ok = make({ adapters: [mcp] });
  assert.equal((await ok.broker.begin({ name: "Swiggy" })).status, "needs-you");
  const huge = adapter("official-mcp"); huge.connect = async () => ({ status: "needs-you", requirements: [{ key: "sign-in", kind: "sign-in", label: "Sign in", done: false, url: `https://example.com/${"x".repeat(5000)}` }] });
  const bad = make({ adapters: [huge] });
  const out = await bad.broker.begin({ name: "Swiggy" });
  assert.equal(out.ok, false);
  assert.equal(bad.broker.records().find(item => item.appKey === "swiggy").status, "failed");
});
