import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createMobileServer } from "../src/mobile-server.js";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";
import { workflowInput } from "../src/workspace.js";

const operations = [
  { path: "checklist.md", content: "# Fixture checklist\n", check: "text" },
  { path: "status.json", content: '{"ready":true}\n', check: "json" },
];
const files = operations.map(({ path, check }) => ({ path, check }));
const plan = { version: 2, operations };

function requestsTo(server, origin) {
  const [handle] = server.listeners("request");
  return async (method, url, body, extraHeaders = {}) => {
    const content = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const headers = { host: new URL(origin).host, origin,
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...extraHeaders };
    const request = Object.assign(Readable.from(content), { method, url, headers });
    const response = {
      writeHead(status, headers) { Object.assign(this, { status, headers }); },
      end(raw) { this.raw = String(raw); },
      get data() { return JSON.parse(this.raw); },
    };
    await handle(request, response);
    return response;
  };
}

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-routines-")));
  const stores = new Set();
  let clock = Date.now();
  function open() {
    const store = createStore(join(root, "tasks.sqlite"), () => clock, { validateWorkflow: workflowInput });
    stores.add(store);
    return store;
  }
  function close(store) {
    if (stores.delete(store)) store.close();
  }
  t.after(() => {
    for (const store of stores) close(store);
    rmSync(root, { force: true, recursive: true });
  });

  const store = open();
  const worker = createWorker(store, null, { dataDir: root });
  const approved = workflowInput(plan, true);
  const { taskId } = store.enqueue({ source: "direct", title: "Checked fixture", grant: approved.grant,
    input: { ...approved.input, prompt: "Create the checked fixtures" } });
  await worker.tick();
  assert.equal(store.detail(taskId).state, "completed");
  assert.ok(store.learning.feedback(taskId, { workflowName: "Readiness routine" }));
  assert.equal(store.learning.review().entriesCreated, 1);
  const [workflow] = store.learning.get().workflows;
  const first = store.mobile.pair(store.mobile.createPairing().code, "First fixture phone");
  const second = store.mobile.pair(store.mobile.createPairing().code, "Second fixture phone");
  const grantRequest = { deviceId: first.deviceId, workflowId: workflow.id, workflowVersion: workflow.version, approved: true };

  return { root, store, worker, open, close, workflow, taskId, first, second, grantRequest, step() { clock++; } };
}

test("a Mac approval exposes one exact routine to its device and returns one durable receipt per request", async t => {
  const { root, store, open, close, workflow, first, second, grantRequest } = await fixture(t);
  assert.deepEqual(store.mobileRoutines.list(first.deviceId), []);
  assert.equal(store.mobileRoutines.grant({ ...grantRequest, approved: false }), null);
  assert.equal(store.mobileRoutines.grant({ ...grantRequest, workflowVersion: workflow.version + 1 }), null);
  assert.equal(store.mobileRoutines.grant({ ...grantRequest, prompt: "change the approved outputs" }), null);

  const grant = store.mobileRoutines.grant(grantRequest);
  assert.equal(grant.available, true);
  assert.deepEqual(grant.files, files);
  assert.deepEqual(store.mobileRoutines.grant(grantRequest), grant);
  assert.deepEqual(store.mobileRoutines.list(first.deviceId), [{ id: grant.id, workflowVersion: workflow.version, title: workflow.title, files }]);
  assert.deepEqual(store.mobileRoutines.list(second.deviceId), []);
  assert.throws(() => store.mobileRoutines.run(second.deviceId, grant.id, randomUUID()), { status: 404 });
  assert.deepEqual(store.mobile.tasks(first.deviceId), []);

  const requestId = randomUUID();
  const receipt = store.mobileRoutines.run(first.deviceId, grant.id, requestId);
  assert.equal(receipt.created, true);
  assert.equal(store.mobile.ownsTask(first.deviceId, receipt.taskId), true);
  assert.equal(store.mobile.ownsTask(second.deviceId, receipt.taskId), false);
  assert.equal(store.mobile.tasks(first.deviceId).length, 1);
  assert.deepEqual(store.mobileRoutines.run(first.deviceId, grant.id, requestId), { taskId: receipt.taskId, created: false });
  close(store);

  const restarted = open();
  assert.deepEqual(restarted.mobileRoutines.run(first.deviceId, grant.id, requestId), { taskId: receipt.taskId, created: false });
  await createWorker(restarted, null, { dataDir: root }).tick();
  const task = restarted.detail(receipt.taskId);
  assert.equal(task.state, "completed");
  assert.equal(task.result.verified, true);
  assert.deepEqual(task.result.artifacts, operations.map(({ path, content }) => ({ name: path, text: content })));
  for (const { path, content } of operations) assert.equal(readFileSync(join(task.result.workspace, path), "utf8"), content);

  const again = restarted.mobileRoutines.run(first.deviceId, grant.id, randomUUID());
  assert.notEqual(again.taskId, receipt.taskId);
  assert.equal(restarted.mobile.tasks(first.deviceId).length, 2);
});

test("revised, revoked and ineligible routines stop queued files and require fresh approval", async t => {
  const { store, worker, workflow, taskId, first, grantRequest, step } = await fixture(t);
  const grant = store.mobileRoutines.grant(grantRequest);
  const requestId = randomUUID();
  const receipt = store.mobileRoutines.run(first.deviceId, grant.id, requestId);
  step();
  const edited = store.learning.edit(workflow.id, { title: "Revised readiness routine" });
  assert.equal(edited.version, workflow.version + 1);
  assert.equal(store.mobileRoutines.grant(grantRequest), null);
  assert.deepEqual(store.mobileRoutines.list(first.deviceId), []);
  assert.throws(() => store.mobileRoutines.run(first.deviceId, grant.id, randomUUID()), { status: 409 });
  assert.deepEqual(store.mobileRoutines.run(first.deviceId, grant.id, requestId), { taskId: receipt.taskId, created: false });
  await worker.tick();
  assert.equal(store.detail(receipt.taskId).state, "blocked");
  assert.equal(store.detail(receipt.taskId).result.artifacts, undefined);

  const currentRequest = { ...grantRequest, workflowVersion: edited.version };
  const current = store.mobileRoutines.grant(currentRequest);
  assert.equal(store.mobileRoutines.list(first.deviceId)[0].title, edited.title);
  const revokedReceipt = store.mobileRoutines.run(first.deviceId, current.id, randomUUID());
  assert.equal(store.mobileRoutines.revoke(current.id), true);
  assert.equal(store.mobileRoutines.revoke(current.id), false);
  assert.throws(() => store.mobileRoutines.run(first.deviceId, current.id, randomUUID()), { status: 409 });
  const reapproved = store.mobileRoutines.grant(currentRequest);
  assert.notEqual(reapproved.id, current.id);
  await worker.tick();
  assert.equal(store.detail(revokedReceipt.taskId).state, "blocked");
  assert.equal(store.detail(revokedReceipt.taskId).result.artifacts, undefined);

  const sourceReceipt = store.mobileRoutines.run(first.deviceId, reapproved.id, randomUUID());
  store.event(taskId, "steering-requested");
  assert.equal(store.mobileRoutines.grant(currentRequest), null);
  assert.deepEqual(store.mobileRoutines.list(first.deviceId), []);
  assert.throws(() => store.mobileRoutines.run(first.deviceId, reapproved.id, randomUUID()), { status: 409 });
  await worker.tick();
  assert.equal(store.detail(sourceReceipt.taskId).state, "blocked");
  assert.equal(store.detail(sourceReceipt.taskId).result.artifacts, undefined);
});

test("a workflow run cannot reuse a command preview ID or regain access after device revocation", async t => {
  const { store, first, grantRequest } = await fixture(t);
  const grant = store.mobileRoutines.grant(grantRequest);
  const previewId = randomUUID();
  store.mobile.preview(first.deviceId, previewId, { input: { prompt: "Separate command" } }, { summary: "Separate command" });
  assert.throws(() => store.mobileRoutines.run(first.deviceId, grant.id, previewId), { status: 409 });

  const requestId = randomUUID();
  const { taskId } = store.mobileRoutines.run(first.deviceId, grant.id, requestId);
  assert.throws(() => store.mobile.preview(first.deviceId, requestId, { input: { prompt: "Separate command" } }, {}), { status: 409 });
  assert.equal(store.mobile.revoke(first.deviceId), true);
  assert.equal(store.detail(taskId).reason, "grant_revoked");
  assert.equal(store.mobile.ownsTask(first.deviceId, taskId), false);
  assert.equal(store.mobileRoutines.grants().find(item => item.id === grant.id).available, false);
  assert.deepEqual(store.mobileRoutines.list(first.deviceId), []);
  assert.throws(() => store.mobileRoutines.run(first.deviceId, grant.id, requestId), { status: 401 });
});

test("the Mac dashboard authorizes a paired phone to execute one routine and protects its checked download", async t => {
  const { root, store, worker, second, grantRequest } = await fixture(t);
  const desktopOrigin = "http://127.0.0.1:4100";
  const mobileOrigin = "https://agent.example.test";
  const desktop = createAgentServer({ store, worker, token: "isolated-routine-fixture", dataDir: root });
  desktop.address = () => ({ port: 4100 });
  const mac = requestsTo(desktop, desktopOrigin);
  const phone = requestsTo(createMobileServer({ store, worker, origin: mobileOrigin, port: 4211 }), mobileOrigin);
  const page = await mac("GET", "/");
  const macSession = { cookie: page.headers["Set-Cookie"].split(";")[0] };

  assert.equal((await mac("POST", "/api/mobile/pairing", {})).status, 401);
  assert.equal((await mac("POST", "/api/mobile/pairing", {}, { ...macSession, origin: mobileOrigin })).status, 403);
  const pairing = await mac("POST", "/api/mobile/pairing", {}, macSession);
  assert.equal(pairing.status, 201);
  const paired = await phone("POST", "/api/pair", { code: pairing.data.code, name: "Routine relay fixture" });
  assert.equal(paired.status, 201);
  const phoneSession = { authorization: "Bearer " + paired.data.token };
  const otherSession = { authorization: "Bearer " + second.token };
  const approval = { ...grantRequest, deviceId: paired.data.deviceId };
  const grantPath = "/api/mobile/routines";

  assert.equal((await phone("POST", grantPath, approval, phoneSession)).status, 404);
  assert.equal((await mac("POST", grantPath, approval, phoneSession)).status, 401);
  assert.deepEqual((await phone("GET", "/api/routines", undefined, phoneSession)).data.items, []);
  const approved = await mac("POST", grantPath, approval, macSession);
  assert.equal(approved.status, 201);
  assert.deepEqual((await phone("GET", "/api/routines", undefined, otherSession)).data.items, []);
  assert.deepEqual((await phone("GET", "/api/routines", undefined, phoneSession)).data.items[0].files, files);

  const runPath = `/api/routines/${approved.data.id}/run`;
  const invocation = { requestId: randomUUID() };
  const lookup = (body, session = phoneSession) => phone("POST", "/api/commands/receipt", { routineId: approved.data.id, ...body }, session);
  assert.equal((await phone("POST", runPath, invocation, otherSession)).status, 404);
  assert.equal((await lookup(invocation, otherSession)).status, 404);
  assert.equal((await lookup({ ...invocation, digest: "a".repeat(64) })).status, 400);
  assert.deepEqual((await lookup(invocation)).data, { taskId: null, created: false });
  assert.equal(store.mobile.tasks(paired.data.deviceId).length, 0);
  const submissions = await Promise.all([phone("POST", runPath, invocation, phoneSession), phone("POST", runPath, invocation, phoneSession)]);
  assert.deepEqual(submissions.map(item => item.status).sort(), [200, 201]);
  const [first, repeated] = submissions.map(item => item.data);
  assert.equal(first.taskId, repeated.taskId);
  assert.deepEqual((await lookup(invocation)).data, { taskId: first.taskId, created: false });
  assert.equal(store.mobile.tasks(paired.data.deviceId).length, 1);
  await worker.tick();

  const download = `/api/tasks/${first.taskId}/file?name=${operations[0].path}`;
  assert.equal((await phone("GET", download, undefined, phoneSession)).raw, operations[0].content);
  assert.equal((await phone("GET", download, undefined, otherSession)).status, 404);
  assert.equal((await mac("POST", `${grantPath}/${approved.data.id}/revoke`, {}, macSession)).status, 200);
  assert.deepEqual((await lookup(invocation)).data, { taskId: first.taskId, created: false });
  assert.equal((await lookup({ requestId: randomUUID() })).status, 409);
  assert.equal((await phone("POST", runPath, { requestId: randomUUID() }, phoneSession)).status, 409);
  assert.equal((await mac("POST", `/api/mobile/devices/${paired.data.deviceId}/revoke`, {}, macSession)).status, 200);
  assert.equal((await lookup(invocation)).status, 401);
  assert.equal((await phone("GET", download, undefined, phoneSession)).status, 401);
});
