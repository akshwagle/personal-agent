import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createAndroidNative } from "../src/adapters/android-native.js";
import { createBroker, argsHash } from "../src/connection-broker.js";
import { createConnectionStore } from "../src/connection-store.js";

const app = { appKey: "swiggy", name: "Swiggy" };
const tools = [
  { name: "read_screen", kind: "read", money: false, irreversible: false, needsFront: false },
  { name: "tap", kind: "act", money: false, irreversible: false, needsFront: false },
  { name: "open_https_link", kind: "read", money: false, irreversible: false, needsFront: true },
  { name: "open_app", kind: "read", money: false, irreversible: false, needsFront: true },
];
function phone({ accessibility = true, reachable = true } = {}) {
  const sent = [];
  const state = { accessibility };
  return { sent, state, send: async message => {
    sent.push(message);
    if (!reachable) throw new Error("offline");
    if (message.op === "status") return { ok: true, accessibility: state.accessibility, package: "in.swiggy.android" };
    if (message.op === "attach") return { ok: true };
    if (message.op === "tools") return { ok: true, tools };
    if (message.op === "call") return { ok: true, data: "Biryani 349" };
    return { ok: false };
  } };
}
const adapterWith = (device, extra = {}) => createAndroidNative({ send: device.send, phoneApps: () => ["Swiggy", "HDFC Bank"], allowed: () => [], ...extra });

test("an app the phone shares can be connected; others are not offered", async () => {
  const adapter = adapterWith(phone());
  assert.equal(await adapter.available("swiggy"), true);
  assert.equal(await adapter.available("Notes"), false);
  assert.equal(adapter.home, "phone");
  assert.equal(adapter.driver, "mac");
});

test("without the Accessibility switch the connection waits on the phone and says exactly what is missing", async () => {
  const device = phone({ accessibility: false });
  const result = await adapterWith(device).connect(app, {}, {});
  assert.equal(result.status, "needs-you");
  assert.equal(result.code, "permission-missing");
  assert.deepEqual(result.requirements.map(item => [item.key, item.kind, item.done]), [["accessibility", "os-permission", false]]);
  assert.match(result.requirements[0].label, /phone/i);
  assert.equal(device.sent.some(item => item.op === "attach"), false, "nothing is attached until the switch is on");
});

test("with the switch on, connect attaches the app and reports connected with no secret", async () => {
  const device = phone();
  const result = await adapterWith(device).connect(app, {}, {});
  assert.equal(result.status, "connected");
  assert.deepEqual(result.requirements, []);
  assert.deepEqual(device.sent.map(item => item.op), ["status", "attach"]);
  assert.equal(JSON.stringify(device.sent).includes("token"), false);
});

test("an unreachable phone is reported, not thrown", async () => {
  const result = await adapterWith(phone({ reachable: false })).connect(app, {}, {});
  assert.equal(result.status, "failed");
  assert.equal(result.code, "unreachable");
});

test("a banking app on the phone gets nothing until the category is allowed", async () => {
  const device = phone();
  const result = await adapterWith(device).connect({ appKey: "hdfc-bank", name: "HDFC Bank" }, {}, {});
  assert.equal(result.code, "category-off");
  assert.equal(device.sent.length, 0);
  assert.deepEqual(await adapterWith(device).listTools({ appKey: "hdfc-bank", name: "HDFC Bank" }), []);
});

test("tool lists from the phone are cleaned: unsafe names dropped, unknown kinds become act, the list is capped", async () => {
  const device = phone();
  device.send = async message => message.op === "tools" ? { ok: true, tools: [{ name: "read_screen", kind: "read" }, { name: "evil name; rm", kind: "read" }, { name: "weird", kind: "banana" }, ...Array.from({ length: 60 }, (_, i) => ({ name: `t${i}`, kind: "read" }))] } : { ok: true };
  const list = await createAndroidNative({ send: device.send, phoneApps: () => ["Swiggy"], allowed: () => [] }).listTools(app);
  assert.equal(list.some(item => item.name === "evil name; rm"), false);
  assert.equal(list.find(item => item.name === "weird").kind, "act");
  assert.ok(list.length <= 25);
});

test("a read tool runs and its result is marked untrusted; an act tool needs a matching approval", async () => {
  const device = phone();
  const adapter = adapterWith(device);
  const read = await adapter.call(app, "read_screen", {}, null, {}, {});
  assert.equal(read.ok, true);
  assert.equal(read.untrusted, true);
  const args = { label: "Add to cart" };
  assert.equal((await adapter.call(app, "tap", args, null, {}, {})).code, "approval-needed");
  const approval = { id: "a1", appKey: "swiggy", tool: "tap", argsHash: argsHash(args) };
  assert.equal((await adapter.call(app, "tap", args, approval, {}, {})).ok, true);
  assert.equal(device.sent.at(-1).approved, true, "the phone is told the Mac checked the approval");
  assert.equal(device.sent.filter(item => item.op === "call" && item.tool === "read_screen")[0].approved, false);
});

test("a tool that opens the app needs the id of the owner's command, and the id travels with the call", async () => {
  const device = phone();
  const adapter = adapterWith(device);
  assert.equal((await adapter.call(app, "open_app", {}, null, {}, {})).code, "no-command");
  assert.equal(device.sent.some(item => item.op === "call"), false);
  const out = await adapter.call(app, "open_app", {}, null, {}, { commandId: "cmd-8f2a1c9e" });
  assert.equal(out.ok, true);
  assert.equal(device.sent.at(-1).commandId, "cmd-8f2a1c9e");
});

test("a failed step on the phone says why instead of pretending the phone is unreachable", async () => {
  const device = phone();
  const base = device.send;
  device.send = async message => message.op === "call" ? { ok: false, code: "failed", data: "Another app is in front, so nothing was tapped." } : base(message);
  const out = await adapterWith(device).call(app, "read_screen", {}, null, {}, {});
  assert.equal(out.ok, false);
  assert.equal(out.code, "failed");
  assert.match(out.message, /another app is in front/i);
});

test("args outside the tool's own fields or too long are refused before the phone is asked", async () => {
  const device = phone();
  const adapter = adapterWith(device);
  assert.equal((await adapter.call(app, "tap", { label: "x".repeat(3000) }, { id: "a", appKey: "swiggy", tool: "tap", argsHash: argsHash({ label: "x".repeat(3000) }) }, {}, {})).code, "bad-answer");
  assert.equal((await adapter.call(app, "no_such_tool", {}, null, {}, {})).code, "no-route");
});

test("through the broker: connect waits for the switch, settle notices it, and the phone path has no secret in the record", async () => {
  const device = phone({ accessibility: false });
  const store = createConnectionStore(new DatabaseSync(":memory:"));
  let tick = 1;
  const broker = createBroker({ store, device: "mac", adapters: [adapterWith(device)], now: () => `2026-12-14T00:00:${String(tick++).padStart(2, "0")}.000Z` });
  assert.equal((await broker.begin({ name: "Swiggy" })).status, "needs-you");
  assert.equal(broker.records()[0].device, "phone");
  await broker.settle({});
  assert.equal(broker.records()[0].status, "needs-you");
  device.state.accessibility = true;
  await broker.settle({});
  assert.equal(broker.records()[0].status, "connected");
  assert.equal(broker.records()[0].tokenRef, null);
});

test("through the broker: an open-the-app tool without a command id is refused with the plain message", async () => {
  const device = phone();
  const store = createConnectionStore(new DatabaseSync(":memory:"));
  const broker = createBroker({ store, device: "mac", adapters: [adapterWith(device)] });
  await broker.begin({ name: "Swiggy" });
  const refused = await broker.call("swiggy", "open_app", {}, null);
  assert.equal(refused.code, "no-command");
  assert.match(refused.message, /command/i);
  const ok = await broker.call("swiggy", "open_app", {}, null, { commandId: "cmd-8f2a1c9e" });
  assert.equal(ok.ok, true);
});

test("only the two known phone reads count as reads, whatever the phone calls its other tools", async () => {
  const device = phone();
  const list = await adapterWith(device).listTools(app);
  assert.equal(list.find(item => item.name === "read_screen").kind, "read");
  assert.equal(list.find(item => item.name === "open_app").kind, "read");
  assert.equal(list.find(item => item.name === "open_https_link").kind, "act", "an intent from another app's declarations needs an OK");
});

test("an app that is not installed on the phone is said so, not reported as an unreachable phone", async () => {
  const device = phone();
  device.send = async message => message.op === "status" ? { ok: false, code: "not-installed" } : message.op === "call" ? { ok: false, code: "not-installed" } : { ok: true, tools };
  const adapter = adapterWith(device);
  assert.match((await adapter.connect(app, {}, {})).message, /not installed on your phone/);
  assert.match((await adapter.call(app, "read_screen", {}, null, {}, {})).message, /not installed on your phone/);
});
