import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createAuditLog } from "../src/audit-chain.js";
import { driveBlobRevisionOperation } from "../src/drive-blob-revision.js";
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
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-mobile-cloud-")));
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
  async function request(method, url, data, token, { chunks } = {}) {
    const body = chunks ?? (data === undefined ? [] : [Buffer.from(JSON.stringify(data))]);
    const input = Object.assign(Readable.from(body), { method, url, headers: {
      host, origin, ...(chunks || body.length ? { "content-type": "application/json" } : {}), ...(token ? { authorization: "Bearer " + token } : {}),
    } });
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

const body = (id, extra = {}) => ({ requestId: "request-0100" + id, mode: "chat", runner: "cloud", cloudProvider: "gemini", prompt: "Say hello in five words", ...extra });

test("Today and Sync reject a revoked phone even when cloud readiness started with a current device", { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let awaiting = 0;
  const a = fixture(t, undefined, undefined, { cloud: {
    async status() {
      if (++awaiting === 2) entered.resolve();
      await release.promise;
      return { providers: [{ id: "fixture", label: "Private synthetic provider", model: "fixture", ready: true }] };
    },
  } });
  const phone = await a.pair();
  const pending = ["/api/today", "/api/sync"].map(path => a.request("GET", path, undefined, phone.token));
  try {
    await entered.promise;
    assert.equal(a.store.mobile.revoke(phone.deviceId), true);
  } finally { release.resolve(); }
  for (const outcome of await Promise.all(pending)) {
    assert.equal(outcome.status, 401);
    assert.doesNotMatch(outcome.raw, /Private synthetic provider|tasks|inbox/);
  }
});

test("revocation while receiving a body stops inventory, suggestion updates, and agent discovery", { timeout: 5000 }, async t => {
  let calls = 0;
  const a = fixture(t, undefined, undefined, {
    suggestions: { respond() { calls++; } },
    agents: { async preview() { calls++; } },
  });
  const { deviceId, token } = await a.pair();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const cases = [
    ["/api/phone-apps", { apps: ["Fixture app"] }],
    ["/api/habits/respond", { id: "fixture-habit", answer: "accept", requestId: "fixture-habit-request" }],
    ["/api/agents/preview", { url: "https://example.invalid/agent" }],
  ];
  let reading = 0;
  async function* held(value) {
    if (++reading === cases.length) entered.resolve();
    await release.promise;
    yield Buffer.from(JSON.stringify(value));
  }
  const pending = cases.map(([path, value]) => a.request("POST", path, undefined, token, { chunks: held(value) }));
  try {
    await entered.promise;
    assert.equal(a.store.mobile.revoke(deviceId), true);
  } finally { release.resolve(); }
  assert.deepEqual((await Promise.all(pending)).map(item => item.status), [401, 401, 401]);
  assert.equal(calls, 0);
  assert.deepEqual(a.store.setting("phoneApps", {}), {});
});

test("a remote agent preview loses its response when the phone is revoked while its returned metadata is pending", { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const a = fixture(t, undefined, undefined, { agents: {
    async preview() {
      entered.resolve();
      await release.promise;
      return { name: "Private synthetic discovery", skills: [] };
    },
  } });
  const { deviceId, token } = await a.pair();
  const pending = a.request("POST", "/api/agents/preview", { url: "https://example.invalid/agent" }, token);
  try {
    await entered.promise;
    assert.equal(a.store.mobile.revoke(deviceId), true);
  } finally { release.resolve(); }
  const outcome = await pending;
  assert.equal(outcome.status, 401);
  assert.doesNotMatch(outcome.raw, /Private synthetic discovery/);
});

test("an in-flight Drive text preview cannot cross revoke and regrant of the same device binding", { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const a = fixture(t, undefined, undefined, { actions: {
    async reviewDriveRevision(_proposal, _signal, { authorize }) {
      assert.equal(authorize(), true);
      entered.resolve(authorize);
      await release.promise;
      return { action: { operation: driveBlobRevisionOperation }, review: { previousText: "Private synthetic Drive text" } };
    },
    prepareMobileDriveRevision() { assert.fail("A stale inspection opened a private revision pin"); },
  } });
  const { deviceId, token } = await a.pair();
  const bindingId = "a".repeat(48);
  const allow = allowed => a.store.mobile.setActionAccess(deviceId, bindingId, allowed, driveBlobRevisionOperation);
  assert.ok(allow(true));
  const pending = a.request("POST", "/api/commands/preview", {
    requestId: "fixture-drive-text-race", mode: "external-action", runner: "local",
    action: { operation: driveBlobRevisionOperation, bindingId, fileId: "fixture-file",
      content: "Replacement text", acceptConcurrentSharingRisk: true },
  }, token);
  try {
    const authorize = await entered.promise;
    assert.ok(allow(false));
    assert.ok(allow(true));
    assert.equal(authorize(), false);
  } finally { release.resolve(); }
  const outcome = await pending;
  assert.equal(outcome.status, 400);
  assert.doesNotMatch(outcome.raw, /Private synthetic Drive text/);
});

test("the phone cannot use a provider the Mac has not approved, and the page is told once one is", async t => {
  const a = fixture(t);
  const { token } = await a.pair();
  assert.equal((await a.request("GET", "/api/today", undefined, token)).data.cloud, undefined);
  assert.equal((await a.request("POST", "/api/commands/preview", body(1), token)).status, 400);
  await a.cloud.configure({ id: "gemini", model: "fixture-model", key: "AIzaSECRETSECRETSECRET1234" });
  await a.cloud.approve("gemini");
  assert.deepEqual((await a.request("GET", "/api/today", undefined, token)).data.cloud, { id: "gemini", label: "Google Gemini (free tier)", model: "fixture-model" });
  assert.equal((await a.request("POST", "/api/commands/preview", body(2, { cloudProvider: "other" }), token)).status, 400);
  assert.equal((await a.request("POST", "/api/commands/preview", body(3, { mode: "file" }), token)).status === 200, false);
  assert.equal(a.calls.length, 0);
});

test("an approved phone command says the message leaves the Mac, runs once, and the answer names its provider", async t => {
  const a = fixture(t);
  const { token } = await a.pair();
  await a.cloud.configure({ id: "gemini", model: "fixture-model", key: "AIzaSECRETSECRETSECRET1234" });
  await a.cloud.approve("gemini");
  const preview = await a.request("POST", "/api/commands/preview", body(4), token);
  assert.equal(preview.status, 200);
  assert.match(preview.data.destination, /Google Gemini.*leaves the Mac/);
  assert.equal(a.store.list().tasks.length, 0, "Nothing is queued before the phone approves.");
  const approved = await a.request("POST", "/api/commands/approve", { requestId: preview.data.requestId, digest: preview.data.digest }, token);
  assert.ok([200, 201].includes(approved.status), JSON.stringify(approved.data));
  await a.worker.tick();
  const today = (await a.request("GET", "/api/tasks/" + approved.data.taskId, undefined, token)).data;
  assert.equal(today.state, "completed", JSON.stringify(today));
  assert.equal(today.result.text, "phone cloud answer");
  assert.deepEqual(today.result.via, { provider: "gemini", label: "Google Gemini (free tier)", model: "fixture-model", leavesDevice: true });
  assert.equal(a.calls.length, 1);
  assert.ok(!JSON.stringify(today).includes("SECRET"));
});

test("revoking the provider on the Mac after the phone approved stops the task before anything is sent", async t => {
  const a = fixture(t);
  const { token } = await a.pair();
  await a.cloud.configure({ id: "gemini", model: "fixture-model", key: "AIzaSECRETSECRETSECRET1234" });
  await a.cloud.approve("gemini");
  const preview = (await a.request("POST", "/api/commands/preview", body(5), token)).data;
  const approved = (await a.request("POST", "/api/commands/approve", { requestId: preview.requestId, digest: preview.digest }, token)).data;
  await a.cloud.revoke("gemini");
  await a.worker.tick();
  assert.notEqual(a.store.detail(approved.taskId).state, "completed");
  assert.equal(a.calls.length, 0);
});

async function approvedTask(a, token, id) {
  await a.cloud.configure({ id: "gemini", model: "fixture-model", key: "AIzaSECRETSECRETSECRET1234" });
  await a.cloud.approve("gemini");
  const preview = (await a.request("POST", "/api/commands/preview", body(id), token)).data;
  return (await a.request("POST", "/api/commands/approve", { requestId: preview.requestId, digest: preview.digest }, token)).data;
}

test("every authorized action leaves an audit entry naming its kind but never its scope, prompt or key", async t => {
  const audit = createAuditLog(new DatabaseSync(":memory:"));
  const a = fixture(t, { kill: createKillSwitch(), audit });
  const { token } = await a.pair();
  const task = await approvedTask(a, token, 6);
  await a.worker.tick();
  assert.equal(a.store.detail(task.taskId).state, "completed");
  const rows = audit.recent(50);
  const entry = rows.find(row => row.action === "authorize");
  assert.ok(entry, "The cloud action must be audited.");
  assert.match(JSON.stringify(entry.detail ?? entry), /cloud/);
  const text = JSON.stringify(rows);
  assert.ok(!text.includes("generativelanguage") && !text.includes("fixture-model") && !text.includes("five words") && !text.includes("SECRET"));
  assert.equal(audit.verify().ok, true);
});

test("stopping all work mid-task refuses the next action before anything leaves the Mac", async t => {
  const kill = createKillSwitch();
  const audit = createAuditLog(new DatabaseSync(":memory:"));
  const a = fixture(t, { kill, audit, onStart: () => kill.engage("Stopped by the owner") });
  const { token } = await a.pair();
  const task = await approvedTask(a, token, 7);
  await a.worker.tick();
  assert.notEqual(a.store.detail(task.taskId).state, "completed");
  assert.equal(a.calls.length, 0);
  assert.ok(audit.recent(50).some(row => row.action === "authorize_denied"));
});

test("the phone page may talk only to its own Mac and, once paired, to that one relay", async t => {
  const csp = async a => (await a.request("GET", "/")).headers["Content-Security-Policy"];
  assert.match(await csp(fixture(t)), /connect-src 'self'; /);
  const paired = fixture(t, undefined, () => "https://relay.example.net");
  assert.match(await csp(paired), /connect-src 'self' https:\/\/relay\.example\.net; /);
  const hostile = fixture(t, undefined, () => "https://x.example; script-src *");
  assert.match(await csp(hostile), /connect-src 'self'; /, "A malformed relay address must never widen the policy.");
  const file = await paired.request("GET", "/relay.js");
  assert.equal(file.status, 200);
  assert.match(file.headers["Content-Type"], /javascript/);
});

function habitStub(observing = true) {
  const answered = [];
  return { answered, status: () => ({ observing, suggestions: [{ id: "weekly report@1", label: "Draft the weekly report", reason: "You asked this on 3 Mondays" }], patterns: [{ id: "secret-pattern" }] }),
    respond: (id, answer) => { answered.push([id, answer]); return { kept: answer !== "never" }; } };
}

test("a paired phone sees today's habit suggestions only while the Mac is learning, and can answer them", async t => {
  const stub = habitStub();
  const a = fixture(t, undefined, undefined, { suggestions: stub });
  assert.equal((await a.request("GET", "/api/habits")).status, 401);
  const { token } = await a.pair();
  const list = (await a.request("GET", "/api/habits", undefined, token)).data;
  assert.deepEqual(list, { suggestions: [{ id: "weekly report@1", label: "Draft the weekly report", reason: "You asked this on 3 Mondays" }] }, "No pattern evidence goes to the phone.");
  assert.equal((await a.request("POST", "/api/habits/respond", { id: "weekly report@1", answer: "dismiss" }, token)).status, 200);
  assert.equal((await a.request("POST", "/api/habits/respond", { id: "weekly report@1", answer: "delete-everything" }, token)).status, 400);
  assert.equal((await a.request("POST", "/api/habits/respond", { id: 5, answer: "accept" }, token)).status, 400);
  assert.deepEqual(stub.answered, [["weekly report@1", "dismiss"]]);
  const off = fixture(t, undefined, undefined, { suggestions: habitStub(false) });
  const other = await off.pair();
  assert.deepEqual((await off.request("GET", "/api/habits", undefined, other.token)).data, { suggestions: [] });
  const none = fixture(t);
  const third = await none.pair();
  assert.deepEqual((await none.request("GET", "/api/habits", undefined, third.token)).data, { suggestions: [] });
});

test("the phone page installs cleanly on an iPhone Home Screen: a real PNG touch icon and standalone settings", async t => {
  const a = fixture(t);
  const page = await a.request("GET", "/");
  assert.match(page.raw, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png">/);
  assert.match(page.raw, /<meta name="apple-mobile-web-app-capable" content="yes">/);
  assert.match(page.raw, /<meta name="apple-mobile-web-app-title" content="Agent">/);
  const icon = await a.request("GET", "/apple-touch-icon.png");
  assert.equal(icon.status, 200);
  assert.equal(icon.headers["Content-Type"], "image/png");
  const bytes = icon.buffer;
  assert.equal(bytes.subarray(1, 4).toString(), "PNG");
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [180, 180]);
});

test("the why endpoint explains a cloud task from its own record and leaks no key or other tasks", async t => {
  const records = [];
  const a = fixture(t, undefined, undefined, { audit: { recent: () => records } });
  const { token } = await a.pair();
  await a.cloud.configure({ id: "gemini", model: "fixture-model", key: "AIzaSECRETSECRETSECRET1234" });
  await a.cloud.approve("gemini");
  const preview = await a.request("POST", "/api/commands/preview", body(9), token);
  const approved = await a.request("POST", "/api/commands/approve", { requestId: preview.data.requestId, digest: preview.data.digest }, token);
  records.push({ seq: 1, at: "t", actor: "worker", action: "authorize", detail: JSON.stringify({ taskId: approved.data.taskId, kind: "cloud" }) },
    { seq: 2, at: "t", actor: "worker", action: "authorize", detail: JSON.stringify({ taskId: "other-task", kind: "write" }) });
  await a.worker.tick();
  const why = await a.request("GET", `/api/tasks/${approved.data.taskId}/why`, undefined, token);
  assert.equal(why.status, 200);
  assert.equal(why.data.leftDevice, true);
  const text = why.data.lines.join("\n");
  assert.match(text, /Google Gemini/);
  assert.match(text, /cloud/);
  assert.doesNotMatch(text, /write|SECRET/);
  assert.equal((await a.request("GET", `/api/tasks/${approved.data.taskId}/why`)).status, 401);
});

test("the phone lists plugins and one notification switch changes only that plugin for this device", async t => {
  const a = fixture(t);
  const { token } = await a.pair();
  const list = (await a.request("GET", "/api/plugins", undefined, token)).data.plugins;
  assert.deepEqual(list.map(item => item.id), ["gmail", "calendar", "drive", "slack", "github"]);
  assert.ok(list.every(item => item.notify === true && item.connected === false));
  assert.equal((await a.request("POST", "/api/plugins/notifications", { id: "slack", notify: false }, token)).status, 200);
  const after = (await a.request("GET", "/api/plugins", undefined, token)).data.plugins;
  assert.deepEqual(after.filter(item => !item.notify).map(item => item.id), ["slack"]);
  assert.equal((await a.request("POST", "/api/plugins/notifications", { id: "instagram", notify: false }, token)).status, 400);
  assert.equal((await a.request("POST", "/api/plugins/notifications", { id: "gmail", notify: "no" }, token)).status, 400);
  assert.equal((await a.request("GET", "/api/plugins")).status, 401);
  const settings = (await a.request("GET", "/api/notifications/settings", undefined, token)).data;
  assert.equal(settings.sources.includes("slack"), false);
  assert.equal(settings.sources.includes("chat"), true, "Other alert sources are untouched.");
});

const sectionNames = ["habits", "inbox", "notifications", "plugins", "routines", "today"];
const haveQuery = hashes => "/api/sync?have=" + Object.entries(hashes).map(([name, hash]) => `${name}:${hash}`).join(",");

test("sync returns every section first, then nothing until a task changes", async t => {
  const a = fixture(t, undefined, undefined, { suggestions: habitStub() });
  const { token } = await a.pair();
  const get = async url => (await a.request("GET", url, undefined, token)).data;
  const first = await get("/api/sync");
  assert.equal(first.online, true);
  assert.equal(first.cloud, undefined);
  assert.deepEqual(Object.keys(first.changed).sort(), sectionNames);
  assert.deepEqual(Object.keys(first.hashes).sort(), sectionNames);

  const second = await get(haveQuery(first.hashes));
  assert.deepEqual(second.changed, {});
  assert.deepEqual(second.hashes, first.hashes);

  await approvedTask(a, token, 10);
  const third = await get(haveQuery(first.hashes));
  assert.deepEqual(Object.keys(third.changed), ["today"]);
  assert.equal(third.changed.today.length, 1);
  assert.deepEqual(third.cloud, { id: "gemini", label: "Google Gemini (free tier)", model: "fixture-model" });

  assert.equal((await a.request("GET", "/api/sync")).status, 401);
  assert.equal((await a.request("GET", "/api/sync?have=" + "a".repeat(513), undefined, token)).status, 400);
  assert.equal((await a.request("GET", "/api/sync?have=" + "a".repeat(512), undefined, token)).status, 200);
});

test("each sync section matches its own GET route and holds only this phone's tasks", async t => {
  const a = fixture(t, undefined, undefined, { suggestions: habitStub() });
  const { token } = await a.pair();
  await approvedTask(a, token, 11);
  await a.worker.tick();
  const get = async (url, as = token) => (await a.request("GET", url, undefined, as)).data;
  const { changed } = await get("/api/sync");
  assert.deepEqual(changed.today, (await get("/api/today")).tasks);
  assert.deepEqual(changed.inbox, await get("/api/inbox"));
  assert.deepEqual(changed.routines, await get("/api/routines"));
  assert.deepEqual(changed.habits, await get("/api/habits"));
  assert.deepEqual(changed.plugins, await get("/api/plugins"));
  assert.deepEqual(changed.notifications, await get("/api/notifications/settings"));
  assert.equal(changed.today.length, 1);
  assert.ok(changed.inbox.items.length > 0);

  // Pairing attempts are rate limited on a fixed clock, so the second phone is paired through the store.
  const other = a.store.mobile.pair(a.store.mobile.createPairing().code, "Second phone");
  const theirs = (await get("/api/sync", other.token)).changed;
  assert.deepEqual(theirs.today, []);
  assert.deepEqual(theirs.inbox, { items: [] });
});

test("a sync neither shows new habit suggestions nor saves them, and a repeated phone answer counts once", async t => {
  const saved = new Map();
  let writes = 0;
  const settings = { get: name => saved.get(name) ?? null, set: (name, value) => { writes++; saved.set(name, JSON.parse(JSON.stringify(value))); } };
  const at = (month, day, hour = 16) => new Date(2026, month - 1, day, hour).getTime();
  const clock = { now: at(10, 20) };
  const suggestions = createSuggestionService({ settings, now: () => clock.now });
  suggestions.setObserving(true);
  for (const day of [2, 9, 16]) {
    clock.now = at(11, day);
    suggestions.record({ source: "direct", input: { mode: "chat", prompt: "Send the weekly update to the team" } });
  }
  clock.now = at(11, 23, 9);
  const a = fixture(t, undefined, undefined, { suggestions });
  const { token } = await a.pair();
  const get = async url => (await a.request("GET", url, undefined, token)).data;
  writes = 0;
  assert.deepEqual((await get("/api/sync")).changed.habits, { suggestions: [] });
  assert.deepEqual((await get("/api/sync")).changed.habits, { suggestions: [] });
  assert.equal(writes, 0, "polling never rewrites the suggestion state");
  const { suggestions: shown } = await get("/api/habits");
  assert.equal(shown.length, 1, "the suggestion was still waiting for the command screen");
  assert.equal(writes, 1);
  assert.deepEqual((await get("/api/sync")).changed.habits, { suggestions: shown });
  assert.equal(writes, 1);

  const answer = { requestId: "33333333-3333-4333-8333-333333333333", id: shown[0].id, answer: "dismiss" };
  assert.equal((await a.request("POST", "/api/habits/respond", answer, token)).status, 200);
  assert.equal((await a.request("POST", "/api/habits/respond", answer, token)).status, 200);
  assert.equal(suggestions.status().patterns.length, 1, "the resent answer is one dismissal, so the pattern is kept");
  assert.equal((await a.request("POST", "/api/habits/respond", { ...answer, requestId: "bad id" }, token)).status, 400);
});
