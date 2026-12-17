import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";
import { workflowInput } from "../src/workspace.js";
import { createAuditLog } from "../src/audit-chain.js";
import { createStoredKillSwitch } from "../src/permissions.js";
import { createStayAwakeSetting } from "../src/away.js";

const host = "127.0.0.1:4101";

async function app(t, dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-safety-")))) {
  const store = createStore(join(dataDir, "tasks.sqlite"), Date.now, { validateWorkflow: workflowInput });
  const audit = createAuditLog(new DatabaseSync(":memory:"));
  const safety = { kill: createStoredKillSwitch(store), audit };
  const draft = async () => ({ text: "ok" });
  const worker = createWorker(store, draft, { dataDir, safety });
  const stayAwake = createStayAwakeSetting({ file: join(dataDir, "power.conf"), audit, helperInstalled: () => false, run: async () => ({ code: 1, output: "" }) });
  const server = createAgentServer({ store, worker, token: "fixture-only", dataDir, safety, stayAwake });
  server.address = () => ({ port: 4101 });
  const [handler] = server.listeners("request");
  t.after(() => { store.close(); rmSync(dataDir, { force: true, recursive: true }); });
  async function send(method, url, body, headers = {}) {
    const content = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const request = Object.assign(Readable.from(content), { method, url, headers: { host, ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) } });
    const response = { writeHead(status, headers) { Object.assign(this, { status, headers }); }, end(raw) { this.raw = String(raw); } };
    await handler(request, response);
    return { ...response, get data() { return JSON.parse(response.raw); } };
  }
  const cookie = (await send("GET", "/")).headers["Set-Cookie"].split(";")[0];
  return { dataDir, store, worker, safety, audit, browser: (method, url, body) => send(method, url, body, { cookie, origin: "http://" + host }), send };
}

test("the stop switch needs a session, holds queued work, and resume lets it run", async t => {
  const a = await app(t);
  assert.equal((await a.send("POST", "/api/safety/stop", {})).status, 401);
  assert.equal((await a.browser("GET", "/api/safety")).data.stopped, null);
  assert.equal((await a.browser("POST", "/api/safety/stop", {})).status, 200);
  assert.equal(a.safety.kill.state().reason, "Stopped by the owner");
  const made = await a.browser("POST", "/api/tasks", { mode: "chat", runner: "ollama", prompt: "Say hello in five words" });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  await a.worker.tick();
  assert.equal((await a.browser("GET", "/api/tasks/" + made.data.taskId)).data.state, "queued", "A stopped agent must not start anything.");
  assert.equal((await a.browser("POST", "/api/safety/resume", {})).status, 200);
  assert.equal((await a.browser("GET", "/api/safety")).data.stopped, null);
  await a.worker.tick();
  assert.notEqual((await a.browser("GET", "/api/tasks/" + made.data.taskId)).data.state, "queued");
});

test("stopping, resuming and starting work are in the audit log without any prompt text", async t => {
  const a = await app(t);
  await a.browser("POST", "/api/safety/stop", {});
  await a.browser("POST", "/api/safety/resume", {});
  await a.browser("POST", "/api/tasks", { mode: "chat", runner: "ollama", prompt: "remember hunter2 for me" });
  await a.worker.tick();
  const rows = a.audit.recent(50).reverse();
  const actions = rows.map(row => row.action);
  assert.deepEqual(actions.slice(0, 2), ["stop_all", "resume"]);
  assert.ok(actions.includes("task_start"));
  assert.equal(JSON.stringify(rows).includes("hunter2"), false);
  assert.equal(a.audit.verify().ok, true);
});

test("the stored stop switch holds queued work in a fresh worker until the owner resumes", async t => {
  const before = await app(t);
  const stopped = (await before.browser("POST", "/api/safety/stop", {})).data.stopped;
  const made = await before.browser("POST", "/api/tasks", { mode: "chat", runner: "ollama", prompt: "Say hello" });
  assert.equal(made.status, 201);
  const restarted = await app(t, before.dataDir);
  assert.deepEqual((await restarted.browser("GET", "/api/safety")).data.stopped, stopped);
  await restarted.worker.tick();
  assert.equal(restarted.store.detail(made.data.taskId).state, "queued");
  await restarted.browser("POST", "/api/safety/resume", {});
  assert.equal(createStoredKillSwitch(restarted.store).state(), null);
  await restarted.worker.tick();
  assert.equal(restarted.store.detail(made.data.taskId).state, "completed");
});

const idle = { helperLoaded: false, sleepDisabled: false, warning: null, offerRestore: false };

test("the lid-closed setting needs a session, rejects bad values and is remembered", async t => {
  const a = await app(t);
  assert.equal((await a.send("GET", "/api/power")).status, 401);
  assert.equal((await a.send("POST", "/api/power", { enabled: true, threshold: 20 })).status, 401);
  assert.deepEqual((await a.browser("GET", "/api/power")).data, { enabled: false, threshold: 10, helperInstalled: false, ...idle });
  assert.equal((await a.send("POST", "/api/power/restore", {})).status, 401);
  assert.equal((await a.browser("POST", "/api/power/restore", {})).status, 400, "nothing to restore, so no password prompt");
  assert.equal((await a.browser("POST", "/api/power", { enabled: "yes", threshold: 20 })).status, 400);
  assert.equal((await a.browser("POST", "/api/power", { enabled: true, threshold: "20" })).status, 400);
  assert.equal((await a.browser("POST", "/api/power", { enabled: true, threshold: 95 })).data.threshold, 90);
  assert.deepEqual((await a.browser("GET", "/api/power")).data, { enabled: true, threshold: 90, helperInstalled: false, ...idle });
});

test("settings export and import need a session and a refused file changes nothing", async t => {
  const a = await app(t);
  assert.equal((await a.send("GET", "/api/settings/export")).status, 401);
  assert.equal((await a.send("POST", "/api/settings/import", {})).status, 401);
  await a.browser("POST", "/api/commands/settings", { businessUnderstanding: false });
  const file = (await a.browser("GET", "/api/settings/export")).data;
  assert.deepEqual(file.settings.commandUnderstanding, { business: false });
  await a.browser("POST", "/api/commands/settings", { businessUnderstanding: true });
  assert.equal((await a.browser("POST", "/api/settings/import", file)).status, 200);
  assert.equal((await a.browser("GET", "/api/commands/settings")).data.businessUnderstanding, false);
  assert.equal((await a.browser("POST", "/api/settings/import", { ...file, settings: { modelRuntime: {} } })).status, 400);
});

test("the Mac plugin notification switches need a session, are remembered and reject unknown plugins", async t => {
  const a = await app(t);
  assert.equal((await a.send("GET", "/api/plugins")).status, 401);
  const first = (await a.browser("GET", "/api/plugins")).data.plugins;
  assert.ok(first.every(item => item.notify === true));
  assert.equal((await a.browser("POST", "/api/plugins/notifications", { id: "github", notify: false })).status, 200);
  assert.deepEqual((await a.browser("GET", "/api/plugins")).data.plugins.filter(item => !item.notify).map(item => item.id), ["github"]);
  assert.equal((await a.browser("POST", "/api/plugins/notifications", { id: "tiktok", notify: false })).status, 400);
});
