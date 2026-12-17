import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createAuditLog } from "../src/audit-chain.js";
import { createKillSwitch } from "../src/permissions.js";
import { createCloudRuntime } from "../src/cloud-runtime.js";
import { createMobileServer } from "../src/mobile-server.js";
import { createStore } from "../src/store.js";
import { createSuggestionService } from "../src/suggestion-service.js";
import { createWebPush } from "../src/web-push.js";
import { createWorker } from "../src/worker.js";

const origin = "https://agent.example.ts.net";
const host = new URL(origin).host;

function fixture(t, safety, relayOrigin, extra = {}) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-phone-apps-")));
  const now = () => Date.parse("2026-12-06T12:00:00Z");
  const store = createStore(join(dataDir, "tasks.sqlite"), now);
  const keys = new Map(); const calls = [];
  const secrets = { get: async name => keys.get(name) ?? null, set: async (name, value) => keys.set(name, value), remove: async name => keys.delete(name) };
  const fetchFn = async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "phone cloud answer" } }] }) }; };
  const cloud = createCloudRuntime({ store, secrets, fetchFn, audit: { append() {} }, machine: () => ({ ramGb: 8, freeGb: 4, cores: 8, arch: "arm64", platform: "darwin" }) });
  const worker = createWorker(store, null, { dataDir, cloud, safety });
  const push = createWebPush({ keyPath: join(dataDir, "push.json"), origin, now });
  const [handler] = createMobileServer({ store, worker, origin, port: 4212, push, now, cloud, relayOrigin, ...extra }).listeners("request");
  t.after(() => { store.close(); rmSync(dataDir, { force: true, recursive: true }); });
  async function request(method, url, data, token) {
    const body = data === undefined ? [] : [Buffer.from(JSON.stringify(data))];
    const input = Object.assign(Readable.from(body), { method, url, headers: { host, origin, ...(body.length ? { "content-type": "application/json" } : {}), ...(token ? { authorization: "Bearer " + token } : {}) } });
    const output = { writeHead(status, headers) { Object.assign(this, { status, headers }); }, end(raw) { this.raw = String(raw); this.buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw)); }, get data() { return JSON.parse(this.raw); } };
    await handler(input, output);
    return output;
  }
  async function pair() {
    const { code } = store.mobile.createPairing();
    const response = await request("POST", "/api/pair", { code, name: "Fixture phone" });
    assert.equal(response.status, 201);
    return response.data;
  }
  return { cloud, worker, store, request, pair, calls };
}

test("a paired phone shares only app names, and the Mac keeps the latest list per phone", async t => {
  const a = fixture(t);
  const { deviceId, token } = await a.pair();
  const sent = await a.request("POST", "/api/phone-apps", { apps: ["Maps", "Maps", "WhatsApp"] }, token);
  assert.equal(sent.status, 200);
  assert.equal(sent.data.count, 2);
  assert.deepEqual(Object.values(a.store.setting("phoneApps", {}))[0].names, ["Maps", "WhatsApp"]);
  assert.equal((await a.request("POST", "/api/phone-apps", { apps: ["x".repeat(61)] }, token)).status, 400);
  assert.equal((await a.request("POST", "/api/phone-apps", { apps: ["Maps"], extra: 1 }, token)).status, 400);
  assert.equal((await a.request("POST", "/api/phone-apps", { apps: ["Maps"] })).status, 401);
  assert.equal(a.store.mobile.revoke(deviceId), true);
  assert.deepEqual(a.store.setting("phoneApps", {}), {});
  assert.equal((await a.request("POST", "/api/phone-apps", { apps: ["Maps"] }, token)).status, 401);
});

test("a phone attaches and detaches only apps it shared, and sees which are attached", async t => {
  const a = fixture(t);
  const { token } = await a.pair();
  await a.request("POST", "/api/phone-apps", { apps: ["Swiggy", "Zomato"] }, token);
  assert.deepEqual((await a.request("GET", "/api/phone-apps", undefined, token)).data.apps, [{ name: "Swiggy", attached: false, route: "service" }, { name: "Zomato", attached: false, route: "service" }]);
  const attached = await a.request("POST", "/api/phone-apps/attach", { op: "attach", name: "Zomato" }, token);
  assert.equal(attached.status, 200);
  assert.deepEqual(attached.data.apps.map(app => app.attached), [false, true]);
  assert.deepEqual(a.store.setting("appPlugins", []), [{ device: "phone", name: "Zomato" }]);
  assert.equal((await a.request("POST", "/api/phone-apps/attach", { op: "attach", name: "NotShared" }, token)).status, 400);
  assert.equal((await a.request("POST", "/api/phone-apps/attach", { op: "attach", name: "Zomato", extra: 1 }, token)).status, 400);
  assert.equal((await a.request("POST", "/api/phone-apps/attach", { op: "attach", name: "Zomato" })).status, 401);
  assert.deepEqual((await a.request("POST", "/api/phone-apps/attach", { op: "detach", name: "Zomato" }, token)).data.apps.map(app => app.attached), [false, false]);
  assert.deepEqual(a.store.setting("appPlugins", []), []);
});

test("a paired phone lists the apps it shared as plugins, is asked what the agent needs, and a rejected answer is not saved", async t => {
  const a = fixture(t);
  const { token } = await a.pair();
  assert.equal((await a.request("GET", "/api/plugin-catalog")).status, 401);
  await a.request("POST", "/api/phone-apps", { apps: ["Swiggy", "YONO SBI"] }, token);
  const list = await a.request("GET", "/api/plugin-catalog", undefined, token);
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.plugins.map(plugin => [plugin.name, plugin.device, plugin.added]), [["Swiggy", "phone", false], ["YONO SBI", "phone", false]]);
  assert.deepEqual((await a.request("POST", "/api/plugin-catalog", { op: "start", id: "phone:swiggy" }, token)).data.questions.map(question => question.key), ["use", "mode"]);
  const rejected = await a.request("POST", "/api/plugin-catalog", { op: "add", id: "phone:swiggy", answers: { use: "my password is hunter2", mode: "Read only" } }, token);
  assert.equal(rejected.status, 400);
  assert.deepEqual(a.store.setting("plugins:added", []), []);
  assert.equal((await a.request("POST", "/api/plugin-catalog", { op: "add", id: "phone:yono-sbi", answers: { use: "Balance", mode: "Read only" } }, token)).status, 400);
  const added = await a.request("POST", "/api/plugin-catalog", { op: "add", id: "phone:swiggy", answers: { use: "Compare biryani", mode: "Read only" } }, token);
  assert.equal(added.status, 200);
  assert.deepEqual(a.store.setting("appPlugins", []), [{ device: "phone", name: "Swiggy" }]);
});
