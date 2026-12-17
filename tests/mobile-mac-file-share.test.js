import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";
import { createMobileServer } from "../src/mobile-server.js";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const macOrigin = "http://127.0.0.1:4100";
const phoneOrigin = "https://agent.example.test";
const operation = { path: "Fixture café.json", check: "json", content: '{"note":"Mac file ✓"}\r\n' };
const expected = Buffer.from(operation.content);
const sha256 = createHash("sha256").update(expected).digest("hex");
const completedFiles = { enabled: true, kinds: ["completed"], sources: ["files"], quietStart: "00:00", quietEnd: "00:00", timeZone: "UTC" };

function requestsTo(server, origin) {
  const [listener] = server.listeners("request");
  return async (method, url, body, extra = {}) => {
    const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const request = Object.assign(Readable.from(payload), { method, url, headers: {
      host: new URL(origin).host, origin, ...(payload.length ? { "content-type": "application/json" } : {}), ...extra,
    } });
    const response = { writeHead(status, headers) { Object.assign(this, { status, headers }); },
      end(body) { this.raw = body; }, get data() { return JSON.parse(this.raw); } };
    await listener(request, response);
    return response;
  };
}

async function fixture(t) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-mac-share-")));
  const file = join(dataDir, "tasks.sqlite");
  let time = Date.parse("2026-12-05T12:00:00Z");
  const now = () => time;
  let store, worker, local, paired, cookie;
  async function connect() {
    store = createStore(file, now);
    worker = createWorker(store, () => assert.fail("A checked local file should not reach a model"), { dataDir });
    const desktop = createAgentServer({ store, worker, dataDir, token: "local-checked-file-fixture" });
    desktop.address = () => ({ port: 4100 });
    local = requestsTo(desktop, macOrigin);
    paired = requestsTo(createMobileServer({ store, worker, origin: phoneOrigin, port: 4211, now }), phoneOrigin);
    const page = await local("GET", "/");
    cookie = page.headers["Set-Cookie"].split(";", 1)[0];
  }
  await connect();
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); });

  const mac = (method, url, body, headers) => local(method, url, body, { cookie, ...headers });
  const phone = (token, method, url, body, headers) => paired(method, url, body, {
    ...(token ? { authorization: "Bearer " + token } : {}), ...headers,
  });
  async function pair(name) {
    time += 1000;
    const pairing = await mac("POST", "/api/mobile/pairing", {});
    assert.equal(pairing.status, 201);
    const result = await phone(null, "POST", "/api/pair", { code: pairing.data.code, name });
    assert.equal(result.status, 201);
    return result.data;
  }
  async function queueMacFile() {
    const result = await mac("POST", "/api/tasks", {
      prompt: "Private project conversation that must stay on the Mac", mode: "workspace", runner: "local", operation, grant: true,
    });
    assert.equal(result.status, 201);
    return result.data.taskId;
  }
  return { dataDir, file, mac, phone, pair, queueMacFile, tick: () => worker.tick(), now, get store() { return store; },
    async restart() { store.close(); await connect(); } };
}

test("Mac owners can expose only the exact checked file to the selected phone", async t => {
  const app = await fixture(t);
  const first = await app.pair("First phone");
  const second = await app.pair("Second phone");
  const taskId = await app.queueMacFile();
  const task = "/api/tasks/" + taskId;
  const share = task + "/mobile-file-share";
  const path = task + "/file?name=" + encodeURIComponent(operation.path);
  const approve = { deviceId: first.deviceId, sha256, allowed: true };

  assert.equal((await app.mac("GET", task)).data.mobileFileShare, undefined);
  assert.equal((await app.mac("POST", share, approve)).status, 409);
  await app.tick();
  const desktop = (await app.mac("GET", task)).data;
  assert.equal(desktop.state, "completed");
  assert.deepEqual(desktop.mobileFileShare, { file: { name: operation.path, bytes: expected.length, sha256 }, shares: [] });
  assert.deepEqual((await app.phone(first.token, "GET", "/api/inbox")).data.items, []);
  assert.deepEqual((await app.phone(first.token, "GET", "/api/today")).data.tasks, []);
  assert.equal((await app.phone(first.token, "GET", task)).status, 404);
  assert.equal((await app.mac("POST", share, approve, { cookie: undefined, authorization: "Bearer " + first.token })).status, 401);
  assert.equal((await app.mac("POST", share, approve, { origin: phoneOrigin })).status, 403);
  assert.equal((await app.phone(first.token, "POST", share, approve)).status, 404);
  assert.equal((await app.mac("POST", share, { ...approve, name: operation.path })).status, 400);
  assert.equal((await app.mac("POST", share, { ...approve, allowed: "true" })).status, 400);
  assert.equal((await app.mac("POST", share, { ...approve, deviceId: randomUUID() })).status, 409);
  assert.equal((await app.mac("POST", share, { ...approve, sha256: "0".repeat(64) })).status, 409);

  const accepted = await app.mac("POST", share, approve);
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.data, { changed: true });
  assert.equal((await app.mac("POST", share, approve)).status, 409);
  assert.deepEqual((await app.mac("GET", task)).data.mobileFileShare.shares, [{ deviceId: first.deviceId, deviceName: "First phone" }]);
  assert.deepEqual((await app.phone(first.token, "GET", "/api/today")).data.tasks, [{
    id: taskId, title: "File shared from Mac", state: "completed", reason: null, created_at: app.now(), sharedFromMac: true, sharedFileName: operation.path,
  }]);
  assert.deepEqual((await app.phone(second.token, "GET", "/api/today")).data.tasks, []);
  assert.equal((await app.phone(second.token, "GET", task)).status, 404);
  assert.equal((await app.phone(second.token, "GET", path)).status, 404);
  assert.equal((await app.phone(null, "GET", path)).status, 401);
  const view = (await app.phone(first.token, "GET", task)).data;
  assert.deepEqual(Object.keys(view).sort(), ["created_at", "id", "mode", "reason", "result", "runner", "sharedFile", "sharedFileName",
    "sharedFromMac", "state", "title", "updated_at"]);
  assert.deepEqual(view.sharedFile, desktop.mobileFileShare.file);
  assert.deepEqual(view.result, { text: "A checked file was shared from your Mac.", verified: true,
    checks: [{ name: "Saved file matches the approved content", passed: true }], files: [operation.path] });
  assert.equal(view.title, "File shared from Mac");

  for (const action of ["pause", "resume", "cancel", "provider-approval", "retry", "revoke"]) {
    assert.equal((await app.phone(first.token, "POST", task + "/" + action, {})).status, 404);
  }
  assert.deepEqual(app.store.mobile.tasks(first.deviceId), []);
  assert.equal(app.store.mobile.ownsTask(first.deviceId, taskId), false);
  const [event, duplicate] = (await app.phone(first.token, "GET", "/api/inbox")).data.items;
  assert.ok(event);
  assert.notEqual(event.id, taskId);
  assert.deepEqual(event, { id: event.id, kind: "completed", title: "Personal Agent", body: "A task completed.",
    createdAt: app.now(), source: "files", taskId: event.id });
  assert.equal(duplicate, undefined);
  assert.deepEqual((await app.phone(second.token, "GET", "/api/inbox")).data.items, []);
  assert.deepEqual(app.store.engagement.dueDeliveries(), [], "Inbox does not require or opt the recipient into push");
  assert.equal(app.store.engagement.record({ kind: "completed", taskId, deviceId: second.deviceId, key: "unapproved-cross-device-event" }), null);
  const alias = "/api/tasks/" + event.taskId;
  const aliasFile = alias + "/file?name=" + encodeURIComponent(operation.path);
  assert.equal((await app.phone(second.token, "GET", alias)).status, 404);
  assert.equal((await app.phone(second.token, "GET", aliasFile)).status, 404);
  assert.equal((await app.phone(first.token, "POST", alias + "/cancel", {})).status, 404);
  assert.deepEqual((await app.phone(first.token, "GET", alias)).data, { ...view, id: event.taskId });
  assert.deepEqual((await app.phone(first.token, "GET", aliasFile)).raw, expected);
  assert.deepEqual((await app.phone(first.token, "GET", "/api/routines")).data.items, []);
  assert.equal((await app.phone(first.token, "GET", task + "/file?name=Other.json")).status, 404);
  const download = await app.phone(first.token, "GET", path);
  assert.equal(download.status, 200);
  assert.equal(download.headers["Cache-Control"], "no-store");
  assert.equal(download.headers["Content-Type"], "application/octet-stream");
  assert.equal(download.headers["Content-Disposition"], "attachment; filename*=UTF-8''" + encodeURIComponent(operation.path));
  assert.deepEqual(download.raw, expected);

  writeFileSync(join(app.dataDir, "workspaces", taskId, operation.path), '{"note":"replacement on disk"}\n');
  await app.restart();
  assert.deepEqual((await app.phone(first.token, "GET", path)).raw, expected);
  assert.deepEqual((await app.phone(first.token, "GET", aliasFile)).raw, expected);
  assert.deepEqual((await app.phone(first.token, "GET", "/api/inbox")).data.items, [event]);
  assert.equal((await app.mac("POST", share, { ...approve, sha256: "0".repeat(64), allowed: false })).status, 409);
  assert.equal((await app.mac("POST", share, { ...approve, allowed: false })).status, 200);
  assert.equal((await app.phone(first.token, "GET", task)).status, 404);
  assert.equal((await app.phone(first.token, "GET", path)).status, 404);
  assert.deepEqual((await app.phone(first.token, "GET", "/api/inbox")).data.items, []);
  assert.equal((await app.mac("POST", share, approve)).status, 200);
  const [current] = (await app.phone(first.token, "GET", "/api/inbox")).data.items;
  assert.notEqual(current.taskId, event.taskId);
  assert.equal((await app.phone(first.token, "GET", alias)).status, 404);
  assert.equal((await app.phone(first.token, "GET", aliasFile)).status, 404);
  assert.equal((await app.phone(first.token, "GET", task)).status, 200);
  assert.equal((await app.phone(first.token, "GET", "/api/tasks/" + current.taskId)).status, 200);
});

test("revoking a phone or the source grant purges existing shares without reusing device trust", async t => {
  const app = await fixture(t);
  const first = await app.pair("A named phone");
  const second = await app.pair("Temporary phone");
  const taskId = await app.queueMacFile();
  await app.tick();
  const task = "/api/tasks/" + taskId;
  const share = task + "/mobile-file-share";
  const change = deviceId => app.mac("POST", share, { deviceId, sha256, allowed: true });
  const path = task + "/file?name=" + encodeURIComponent(operation.path);
  for (const { deviceId } of [first, second]) {
    assert.ok(app.store.engagement.settings(deviceId, completedFiles));
    assert.ok(app.store.engagement.subscription(deviceId, { kind: "fcm", token: "synthetic-token:" + deviceId }));
  }
  assert.equal((await change(first.deviceId)).status, 200);
  assert.equal((await change(second.deviceId)).status, 200);
  const deliveries = app.store.engagement.dueDeliveries();
  for (const { deviceId, token } of [first, second]) {
    const [notice] = (await app.phone(token, "GET", "/api/inbox")).data.items;
    const delivery = deliveries.find(item => item.deviceId === deviceId);
    assert.deepEqual(delivery.notification, { id: notice.id, title: "Personal Agent", body: "A task completed.", tag: "personal-agent-" + notice.id });
    assert.equal(app.store.engagement.deliveryCurrent(delivery), true);
  }
  const [firstLease, secondLease] = [first, second].map(phone => deliveries.find(delivery => delivery.deviceId === phone.deviceId));
  assert.equal((await app.mac("POST", "/api/mobile/devices/" + first.deviceId + "/revoke", {})).status, 200);
  assert.equal(app.store.engagement.deliveryCurrent(firstLease), false);
  assert.equal(app.store.engagement.settleDelivery({ ...firstLease, success: true }), false);
  assert.equal(app.store.engagement.deliveryCurrent(secondLease), true);
  assert.equal((await app.phone(first.token, "GET", path)).status, 401);
  assert.equal((await change(first.deviceId)).status, 409);
  const repaired = await app.pair("A named phone");
  assert.notEqual(repaired.deviceId, first.deviceId);
  assert.equal((await app.phone(repaired.token, "GET", path)).status, 404);
  assert.deepEqual((await app.mac("GET", task)).data.mobileFileShare.shares, [{ deviceId: second.deviceId, deviceName: "Temporary phone" }]);
  assert.equal((await app.phone(second.token, "GET", path)).status, 200);

  const db = new DatabaseSync(app.file);
  t.after(() => db.close());
  const saved = db.prepare("SELECT device_id FROM mobile_mac_file_shares").all().map(row => row.device_id);
  assert.deepEqual(saved, [second.deviceId]);
  assert.equal((await app.mac("POST", task + "/revoke", {})).status, 200);
  assert.equal(app.store.engagement.deliveryCurrent(secondLease), false);
  assert.equal(app.store.engagement.settleDelivery({ ...secondLease, success: true }), false);
  assert.deepEqual((await app.phone(second.token, "GET", "/api/inbox")).data.items, []);
  assert.equal((await app.phone(second.token, "GET", path)).status, 404);
  assert.deepEqual((await app.phone(second.token, "GET", "/api/today")).data.tasks, []);
  assert.equal((await app.mac("GET", task)).data.mobileFileShare, undefined);
  assert.equal((await change(repaired.deviceId)).status, 409);
  assert.deepEqual(db.prepare("SELECT device_id FROM mobile_mac_file_shares").all(), []);
});

test("an explicit file share and its private Inbox event commit together and honor push filters", async t => {
  const app = await fixture(t);
  const selected = await app.pair("Files and Completed");
  const otherSource = await app.pair("System and Completed");
  const otherKind = await app.pair("Files and Blocked");
  for (const { deviceId } of [selected, otherSource, otherKind]) {
    assert.ok(app.store.engagement.subscription(deviceId, { kind: "fcm", token: "synthetic-token:" + deviceId }));
  }
  assert.ok(app.store.engagement.settings(selected.deviceId, completedFiles));
  assert.ok(app.store.engagement.settings(otherSource.deviceId, { ...completedFiles, sources: ["system"] }));
  assert.ok(app.store.engagement.settings(otherKind.deviceId, { ...completedFiles, kinds: ["blocked"] }));
  const taskId = await app.queueMacFile();
  await app.tick();
  const task = "/api/tasks/" + taskId;
  const change = (deviceId, allowed = true) => app.mac("POST", task + "/mobile-file-share", { deviceId, sha256, allowed });
  const db = new DatabaseSync(app.file);
  t.after(() => db.close());
  db.exec(`CREATE TRIGGER deny_fixture_file_share_event BEFORE INSERT ON engagement_events
    WHEN NEW.file_share_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture event failure'); END`);
  assert.equal((await change(selected.deviceId)).status, 500);
  assert.equal(db.prepare("SELECT count(*) AS count FROM mobile_mac_file_shares").get().count, 0);
  assert.deepEqual((await app.phone(selected.token, "GET", "/api/inbox")).data.items, []);
  db.exec("DROP TRIGGER deny_fixture_file_share_event");
  for (const phone of [selected, otherSource, otherKind]) {
    assert.equal((await change(phone.deviceId)).status, 200);
    assert.equal((await change(phone.deviceId)).status, 409);
    assert.equal((await app.phone(phone.token, "GET", "/api/inbox")).data.items.length, 1);
  }

  const [first, extra] = app.store.engagement.dueDeliveries();
  assert.equal(first.deviceId, selected.deviceId);
  assert.equal(extra, undefined);
  assert.deepEqual(app.store.engagement.dueDeliveries(), [], "a retry cannot claim the same active delivery");
  assert.equal((await change(selected.deviceId, false)).status, 200);
  assert.equal(app.store.engagement.deliveryCurrent(first), false);
  assert.equal(app.store.engagement.settleDelivery({ ...first, success: true }), false);
  assert.equal((await change(selected.deviceId)).status, 200);
  await app.restart();
  const [second, unexpected] = app.store.engagement.dueDeliveries();
  assert.equal(second.deviceId, selected.deviceId);
  assert.notEqual(second.id, first.id);
  assert.equal(unexpected, undefined);
  assert.equal(app.store.engagement.deliveryCurrent(second), true);
  assert.equal(app.store.engagement.settleDelivery({ ...second, success: true }), true);
  assert.deepEqual(app.store.engagement.dueDeliveries(), []);
});

test("the add-only migration preserves old file shares and leaves their prior notification choices alone", async t => {
  const app = await fixture(t);
  const phone = await app.pair("Phone with an existing share");
  assert.ok(app.store.engagement.settings(phone.deviceId, completedFiles));
  assert.ok(app.store.engagement.subscription(phone.deviceId, { kind: "fcm", token: "synthetic-token:" + phone.deviceId }));
  const taskId = await app.queueMacFile();
  await app.tick();
  const task = "/api/tasks/" + taskId;
  const data = { deviceId: phone.deviceId, sha256, allowed: true };
  const db = new DatabaseSync(app.file);
  db.exec(`DROP TRIGGER engagement_enqueue_filtered_delivery;
    DROP INDEX mobile_mac_files_generation;
    ALTER TABLE mobile_mac_file_shares DROP COLUMN share_id;
    ALTER TABLE engagement_events DROP COLUMN file_share_id`);
  db.prepare("INSERT INTO mobile_mac_file_shares VALUES (?,?,?,?,?,?)")
    .run(taskId, phone.deviceId, operation.path, expected, sha256, app.now());
  db.close();

  await app.restart();
  assert.deepEqual((await app.phone(phone.token, "GET", task)).data.sharedFile, { name: operation.path, bytes: expected.length, sha256 });
  assert.deepEqual((await app.phone(phone.token, "GET", task + "/file?name=" + encodeURIComponent(operation.path))).raw, expected);
  assert.deepEqual((await app.phone(phone.token, "GET", "/api/inbox")).data.items, []);
  assert.deepEqual(app.store.engagement.dueDeliveries(), []);
  assert.equal((await app.mac("POST", task + "/mobile-file-share", { ...data, allowed: false })).status, 200);
  assert.equal((await app.mac("POST", task + "/mobile-file-share", data)).status, 200);
  assert.equal((await app.phone(phone.token, "GET", "/api/inbox")).data.items.length, 1);
  assert.equal(app.store.engagement.dueDeliveries().length, 1);
});

test("a mismatched receipt and an ordinary phone-owned file cannot be exposed by Mac sharing", async t => {
  const app = await fixture(t);
  const first = await app.pair("File owner");
  const second = await app.pair("Unrelated phone");
  const request = { requestId: randomUUID(), prompt: "Original phone command", mode: "file", runner: "local", operation };
  const preview = await app.phone(first.token, "POST", "/api/commands/preview", request);
  assert.equal(preview.status, 200);
  const accepted = await app.phone(first.token, "POST", "/api/commands/approve", { requestId: request.requestId, digest: preview.data.digest });
  assert.equal(accepted.status, 201);
  const ownedId = accepted.data.taskId;
  await app.tick();
  const owned = "/api/tasks/" + ownedId;
  assert.equal((await app.mac("GET", owned)).data.mobileFileShare, undefined);
  for (const deviceId of [first.deviceId, second.deviceId]) {
    assert.equal((await app.mac("POST", owned + "/mobile-file-share", { deviceId, sha256, allowed: true })).status, 409);
  }
  const ownedTask = (await app.phone(first.token, "GET", "/api/today")).data.tasks;
  assert.equal(ownedTask.length, 1);
  assert.equal(ownedTask[0].id, ownedId);
  assert.equal(ownedTask[0].sharedFromMac, undefined);
  assert.equal((await app.phone(second.token, "GET", owned)).status, 404);

  const taskId = await app.queueMacFile();
  await app.tick();
  const task = "/api/tasks/" + taskId;
  assert.equal((await app.mac("GET", task)).data.mobileFileShare.file.sha256, sha256);
  const db = new DatabaseSync(app.file);
  t.after(() => db.close());
  const result = app.store.detail(taskId).result;
  result.artifacts[0].text = '{"note":"different receipt bytes"}\n';
  db.prepare("UPDATE tasks SET result=? WHERE id=?").run(JSON.stringify(result), taskId);
  assert.equal((await app.mac("GET", task)).data.mobileFileShare, undefined);
  assert.equal((await app.mac("POST", task + "/mobile-file-share", { deviceId: first.deviceId, sha256, allowed: true })).status, 409);
  assert.equal((await app.phone(first.token, "GET", task)).status, 404);
});
