import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";
import { workflowInput } from "../src/workspace.js";
import { createCloudRuntime } from "../src/cloud-runtime.js";

const host = "127.0.0.1:4100";
const origin = "http://" + host;

async function app(t) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-cloud-")));
  const store = createStore(join(dataDir, "tasks.sqlite"), Date.now, { validateWorkflow: workflowInput });
  const keys = new Map(); const calls = []; const audit = [];
  const secrets = { get: async name => keys.get(name) ?? null, set: async (name, value) => keys.set(name, value), remove: async name => keys.delete(name) };
  const fetchFn = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "cloud answer" } }] }) }; };
  const cloud = createCloudRuntime({ store, secrets, fetchFn, audit: { append: entry => audit.push(entry) }, machine: () => ({ ramGb: 8, freeGb: 4, cores: 8, arch: "arm64", platform: "darwin" }) });
  const worker = createWorker(store, null, { dataDir, cloud });
  const server = createAgentServer({ store, worker, token: "fixture-only", dataDir, cloud });
  server.address = () => ({ port: 4100 });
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
  const browser = (method, url, body) => send(method, url, body, { cookie, origin });
  return { store, worker, send, browser, calls, audit, keys };
}

const setup = async (a, model = "fixture-model") => {
  assert.equal((await a.browser("POST", "/api/models/configure", { id: "gemini", model, key: "AIzaSECRETSECRETSECRET1234" })).status, 200);
  assert.equal((await a.browser("POST", "/api/models/approve", { id: "gemini" })).status, 200);
};
const chat = (extra = {}) => ({ mode: "chat", runner: "cloud", cloudProvider: "gemini", prompt: "Say hello in five words", ...extra });

test("a cloud task is refused until the provider is set up and approved, and the models routes need a session", async t => {
  const a = await app(t);
  assert.equal((await a.send("GET", "/api/models")).status, 401);
  assert.equal((await a.browser("POST", "/api/tasks", chat())).status, 400);
  assert.equal((await a.browser("POST", "/api/models/approve", { id: "gemini" })).status, 400);
  assert.equal((await a.browser("POST", "/api/models/unknown-action", {})).status, 404);
  assert.equal((await a.browser("POST", "/api/models/configure", { id: "gemini", model: "m" })).status, 400);
  assert.equal(a.calls.length, 0);
});

test("an approved provider answers plain chat, the result names who answered, and no key is exposed", async t => {
  const a = await app(t);
  await setup(a);
  const { status, data } = await a.browser("POST", "/api/tasks", chat());
  assert.equal(status, 201);
  assert.equal(a.store.grant(data.taskId).kind, "cloud");
  assert.match(a.store.grant(data.taskId).scope, /^cloud:gemini:fixture-model:generativelanguage\.googleapis\.com$/);
  await a.worker.tick();
  const done = (await a.browser("GET", "/api/tasks/" + data.taskId)).data;
  assert.equal(done.state, "completed");
  assert.equal(done.result.text, "cloud answer");
  assert.deepEqual(done.result.via, { provider: "gemini", label: "Google Gemini (free tier)", model: "fixture-model", leavesDevice: true });
  assert.equal(a.calls.length, 1);
  assert.match(a.calls[0].body.messages[0].content, /Say hello in five words/);
  const models = await a.browser("GET", "/api/models");
  assert.ok(!models.raw.includes("SECRET"));
  assert.equal(models.data.providers[0].ready, true);
  assert.equal(models.data.localModel.tier, "small");
  assert.ok(!JSON.stringify(a.audit).includes("Say hello"));
});

test("cloud answers cover plain chat only: files, saved context, other modes and unapproved providers are refused", async t => {
  const a = await app(t);
  await setup(a);
  for (const extra of [{ attachments: [{ name: "a.txt", text: "private" }] }, { memoryContext: true }, { profileContext: true }, { projectProfileId: "x" },
    { mode: "research", urls: ["https://example.com/page"] }, { mode: "workspace" }, { cloudProvider: "other" }, { cloudProvider: undefined }, { workspacePath: "/tmp" }]) {
    assert.equal((await a.browser("POST", "/api/tasks", chat(extra))).status, 400, JSON.stringify(extra));
  }
  assert.equal(a.calls.length, 0);
});

test("revoking the approval or changing the model before a queued task runs stops it before anything is sent", async t => {
  const a = await app(t);
  await setup(a);
  const queued = (await a.browser("POST", "/api/tasks", chat())).data.taskId;
  assert.equal((await a.browser("POST", "/api/models/revoke", { id: "gemini" })).status, 200);
  await a.worker.tick();
  assert.equal((await a.browser("GET", "/api/tasks/" + queued)).data.reason, "cloud_unavailable");
  await setup(a, "model-one");
  const second = (await a.browser("POST", "/api/tasks", chat())).data.taskId;
  await a.browser("POST", "/api/models/configure", { id: "gemini", model: "model-two" });
  await a.browser("POST", "/api/models/approve", { id: "gemini" });
  await a.worker.tick();
  const stopped = (await a.browser("GET", "/api/tasks/" + second)).data;
  assert.notEqual(stopped.state, "completed");
  assert.equal(a.calls.length, 0, "nothing reached the provider after the approval changed");
});
