import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";
import { createExternalActions } from "../src/external-actions.js";
import { createMobileServer } from "../src/mobile-server.js";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const macOrigin = "http://127.0.0.1:4200";
const mobileOrigin = "https://phone.example.test";
const macRoute = "/api/mobile/slack-reply-handoffs";
const phoneRoute = "/api/slack-reply-handoffs";
const binding = { bindingId: "a".repeat(48), workspaceLabel: "fixture.slack.com", teamId: "T123456", userId: "U123456" };
const threadLink = "https://fixture.slack.com/archives/C123456/p1733300000123456";
const privateText = "Exact synthetic Slack reply <&>\nKeep this private.";
const sent = { channelId: "C123456", timestamp: "1733300010.123456" };
const receiptBody = ({ requestId, digest }) => ({ requestId, digest });

function listener(server, origin) {
  const [onRequest] = server.listeners("request");
  return async (method, url, body, extra = {}) => {
    const input = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method, url, headers: { host: new URL(origin).host, origin, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
    });
    const output = { writeHead(status, headers) { Object.assign(this, { status, headers }); }, end(raw) { this.raw = raw; },
      get data() { return JSON.parse(this.raw); } };
    await onRequest(input, output);
    return output;
  };
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "personal-agent-slack-handoff-"));
  const path = join(root, "tasks.sqlite");
  let time = 1_800_000_000_000;
  let linked = true;
  let sends = 0;
  let mac, phone, worker, store;
  const now = () => time;
  let post = async ({ text, authorize, begin, recordPosted }) => {
    assert.equal(text, privateText);
    assert.equal(authorize(), true);
    assert.equal(begin(), true);
    sends++;
    assert.equal(recordPosted(sent), true);
    return sent;
  };
  const actions = createExternalActions({ slackWriter: { list: () => linked ? [binding] : [], reply: input => post(input) } });
  async function open() {
    store?.close();
    store = createStore(path, now, { slackReplyHandoffWriterCurrent: (bindingId, action) => linked && bindingId === binding.bindingId && action?.userId === binding.userId });
    worker = createWorker(store, () => assert.fail("Typed Slack writes must not use a model"), { actions, dataDir: root });
    const server = createAgentServer({ store, worker, token: "fixture", actions, dataDir: root });
    server.address = () => ({ port: 4200 });
    const rawMac = listener(server, macOrigin);
    const cookie = (await rawMac("GET", "/")).headers["Set-Cookie"].split(";")[0];
    mac = (method, url, body, headers) => rawMac(method, url, body, { cookie, ...headers });
    phone = listener(createMobileServer({ store, worker, actions, origin: mobileOrigin, port: 4201, now }), mobileOrigin);
  }
  await open();
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const pair = () => {
    const { deviceId, token } = store.mobile.pair(store.mobile.createPairing().code, "Android fixture");
    return { deviceId, call: (method, url, body) => phone(method, url, body, { authorization: "Bearer " + token }) };
  };
  return { path, open, pair, get store() { return store; }, get worker() { return worker; }, get sends() { return sends; },
    mac: (...parameters) => mac(...parameters), phone: (...parameters) => phone(...parameters),
    setAccess: (device, allowed) => store.mobile.setActionAccess(device.deviceId, binding.bindingId, allowed),
    link(value) { linked = value; }, advance(ms) { time += ms; }, reply(fn) { post = fn; } };
}

function command(deviceId, text = privateText) {
  return { deviceId, requestId: randomUUID(), action: { operation: "slack.reply", bindingId: binding.bindingId,
    userId: binding.userId, threadLink, text } };
}

test("Mac and the selected phone approve one exact Slack reply and share its checked receipt across restart", async t => {
  const app = await fixture(t);
  const selected = app.pair(), other = app.pair();
  const input = command(selected.deviceId);
  assert.equal((await app.mac("POST", macRoute, input, { origin: mobileOrigin })).status, 403);
  assert.equal((await app.mac("POST", macRoute, input)).status, 403);
  assert.ok(app.setAccess(selected, true));
  assert.ok(app.setAccess(other, true));
  assert.equal((await app.mac("POST", macRoute, { ...input, action: { ...input.action, userId: "UOTHER1" } })).status, 409);
  const staged = await app.mac("POST", macRoute, input);
  assert.equal(staged.status, 201);
  const { requestId, digest, reviewNonce, review } = staged.data;
  assert.equal(review.text, privateText);
  assert.deepEqual(review.slackThread, { threadLink, workspaceLabel: binding.workspaceLabel, userId: binding.userId,
    channelId: "C123456", threadTs: "1733300000.123456" });
  assert.match(reviewNonce, /^[a-f0-9]{64}$/);
  assert.equal(digest, createHash("sha256").update(JSON.stringify([requestId, selected.deviceId, reviewNonce, threadLink,
    binding.workspaceLabel, binding.userId, "C123456", "1733300000.123456", privateText])).digest("hex"));
  const pending = await app.mac("POST", macRoute, input);
  assert.equal(pending.status, 200);
  assert.deepEqual(pending.data, staged.data);
  assert.equal((await app.mac("POST", macRoute, { ...input, action: { ...input.action, text: "changed" } })).status, 409);
  assert.equal(app.store.list().tasks.length, 0);
  assert.equal(app.sends, 0);
  assert.equal((await app.phone("GET", phoneRoute)).status, 401);
  assert.deepEqual((await other.call("GET", phoneRoute)).data, { items: [] });
  assert.equal((await other.call("GET", `${phoneRoute}/${requestId}`)).status, 404);
  assert.ok((await other.call("POST", "/api/commands/approve", { requestId, digest })).status >= 400);
  assert.deepEqual((await selected.call("GET", `${phoneRoute}/${requestId}`)).data, staged.data);
  const inbox = (await selected.call("GET", "/api/inbox")).data.items;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].slackReplyHandoffId, requestId);
  assert.notEqual(inbox[0].id, requestId);
  assert.equal(inbox[0].kind, "decision");
  assert.doesNotMatch(JSON.stringify(inbox), /fixture\.slack|U123456|Keep this private/);
  assert.deepEqual((await other.call("GET", "/api/inbox")).data.items, []);
  assert.equal((await selected.call("POST", "/api/commands/approve", { requestId, digest: "9".repeat(64) })).status, 409);
  assert.deepEqual((await selected.call("POST", "/api/commands/receipt", { requestId, digest })).data, { taskId: null, created: false });

  const [mac, phone] = await Promise.all([
    app.mac("POST", `${macRoute}/${requestId}/approve`, { digest }),
    selected.call("POST", "/api/commands/approve", { requestId, digest }),
  ]);
  assert.deepEqual([mac.status, phone.status].sort(), [200, 201]);
  const { taskId } = mac.data;
  assert.equal(taskId, phone.data.taskId);
  assert.equal(app.store.list().tasks.length, 1);
  assert.equal((await selected.call("GET", "/api/inbox")).data.items.some(item => item.slackReplyHandoffId === requestId), false);
  assert.equal((await other.call("GET", `/api/tasks/${taskId}`)).status, 404);
  assert.equal((await app.mac("POST", `${macRoute}/${requestId}/cancel`, {})).status, 409);
  await app.worker.tick();
  assert.equal(app.sends, 1);
  await app.open();
  const saved = (await selected.call("GET", `${phoneRoute}/${requestId}`)).data;
  assert.deepEqual(saved, { requestId, deviceId: selected.deviceId, digest, expiresAt: staged.data.expiresAt, state: "approved", taskId, review: null });
  assert.deepEqual((await selected.call("POST", "/api/commands/receipt", { requestId, digest })).data, { taskId, created: false });
  assert.deepEqual((await selected.call("POST", "/api/commands/approve", { requestId, digest })).data, { taskId, created: false });
  const receipt = (await selected.call("GET", `/api/tasks/${taskId}`)).data;
  assert.equal(receipt.id, taskId);
  assert.equal(receipt.actionThread, threadLink);
  assert.equal(receipt.approvedSlackReply.text, privateText);
  assert.deepEqual(receipt.result.receipt, { provider: "slack", ...sent });
  const macReceipt = (await app.mac("GET", `/api/tasks/${taskId}`)).data;
  assert.equal(macReceipt.id, taskId);
  assert.deepEqual(macReceipt.result.receipt, receipt.result.receipt);
  await app.worker.tick();
  assert.equal(app.sends, 1);
});

test("pending text is memory-only and stale, canceled, unlinked and revoked reviews fail closed", async t => {
  const app = await fixture(t);
  const phone = app.pair();
  assert.ok(app.setAccess(phone, true));
  assert.ok(app.store.engagement.settings(phone.deviceId, { enabled: true, kinds: ["decision"], sources: ["slack"],
    quietStart: "00:00", quietEnd: "00:00", timeZone: "UTC" }));
  assert.ok(app.store.engagement.subscription(phone.deviceId, { kind: "fcm", token: "synthetic-token:" + phone.deviceId }));
  const input = command(phone.deviceId);
  const staged = (await app.mac("POST", macRoute, input)).data;
  const database = new DatabaseSync(app.path, { readOnly: true });
  const row = database.prepare("SELECT * FROM mobile_slack_reply_handoffs").get();
  assert.doesNotMatch(JSON.stringify(row), /Keep this private|fixture\.slack|U123456|C123456/);
  assert.equal(JSON.stringify(row).includes(staged.reviewNonce), false);
  assert.deepEqual(database.prepare("SELECT count(*) AS count FROM mobile_commands").get().count, 0);
  database.close();
  await app.open();
  assert.deepEqual(app.store.engagement.dueDeliveries(), []);
  assert.deepEqual((await phone.call("GET", "/api/inbox")).data.items, []);
  assert.deepEqual((await phone.call("GET", phoneRoute)).data.items, []);
  assert.equal((await phone.call("POST", "/api/commands/approve", receiptBody(staged))).status, 410);
  assert.equal((await app.mac("POST", macRoute, input)).status, 410);

  const expired = (await app.mac("POST", macRoute, command(phone.deviceId))).data;
  const [expiredNotice] = app.store.engagement.dueDeliveries();
  assert.equal(expiredNotice.notification.expiresAt, expired.expiresAt);
  app.advance(15 * 60_000);
  assert.equal((await phone.call("GET", `${phoneRoute}/${expired.requestId}`)).status, 410);
  assert.equal((await phone.call("POST", "/api/commands/receipt", receiptBody(expired))).status, 410);
  assert.equal(app.store.engagement.deliveryCurrent(expiredNotice), false);
  assert.deepEqual((await phone.call("GET", "/api/inbox")).data.items, []);

  const canceled = (await app.mac("POST", macRoute, command(phone.deviceId))).data;
  const [canceledNotice] = app.store.engagement.dueDeliveries();
  assert.deepEqual((await app.mac("POST", `${macRoute}/${canceled.requestId}/cancel`, {})).data, { changed: true });
  assert.equal((await phone.call("POST", "/api/commands/approve", receiptBody(canceled))).status, 404);
  assert.equal(app.store.engagement.deliveryCurrent(canceledNotice), false);
  assert.deepEqual((await phone.call("GET", "/api/inbox")).data.items, []);

  const pending = (await app.mac("POST", macRoute, command(phone.deviceId))).data;
  const [unlinkedNotice] = app.store.engagement.dueDeliveries();
  app.link(false);
  assert.deepEqual((await phone.call("GET", "/api/inbox")).data.items, []);
  assert.equal(app.store.engagement.deliveryCurrent(unlinkedNotice), false);
  assert.equal((await phone.call("POST", "/api/commands/approve", receiptBody(pending))).status, 404);
  app.link(true);
  assert.ok(app.setAccess(phone, false));
  assert.ok(app.setAccess(phone, true));
  assert.equal((await phone.call("POST", "/api/commands/approve", receiptBody(pending))).status, 404);
  assert.equal(app.store.engagement.deliveryCurrent(unlinkedNotice), false);
  assert.deepEqual((await phone.call("GET", phoneRoute)).data.items, []);
  assert.equal(app.store.list().tasks.length, 0);
});

test("a failed approval commit preserves the exact draft for a deliberate retry", async t => {
  const app = await fixture(t);
  const phone = app.pair();
  assert.ok(app.setAccess(phone, true));
  const staged = (await app.mac("POST", macRoute, command(phone.deviceId))).data;
  const database = new DatabaseSync(app.path);
  t.after(() => database.close());
  database.exec(`CREATE TABLE fixture_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE fixture_pending (id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fixture_fail_approval AFTER INSERT ON mobile_commands BEGIN INSERT INTO fixture_pending VALUES (1); END;`);
  assert.equal((await phone.call("POST", "/api/commands/approve", receiptBody(staged))).status, 500);
  assert.equal(app.store.list().tasks.length, 0);
  assert.deepEqual((await phone.call("GET", `${phoneRoute}/${staged.requestId}`)).data, staged);
  assert.equal((await phone.call("GET", "/api/inbox")).data.items[0]?.slackReplyHandoffId, staged.requestId);
  database.exec("DROP TRIGGER fixture_fail_approval");
  assert.equal((await phone.call("POST", "/api/commands/approve", receiptBody(staged))).status, 201);
  assert.equal(app.store.list().tasks.length, 1);
});

test("only the selected phone can receive a generic completion and revocation fences a leased alert", async t => {
  const app = await fixture(t);
  const selected = app.pair(), other = app.pair();
  assert.ok(app.setAccess(selected, true));
  for (const { deviceId } of [selected, other]) {
    assert.ok(app.store.engagement.settings(deviceId, { enabled: true, kinds: ["completed", "decision", "blocked"], sources: ["slack"],
      quietStart: "00:00", quietEnd: "00:00", timeZone: "UTC" }));
    assert.ok(app.store.engagement.subscription(deviceId, { kind: "fcm", token: "synthetic-token:" + deviceId }));
  }
  const staged = (await app.mac("POST", macRoute, command(selected.deviceId))).data;
  const pending = app.store.engagement.dueDeliveries();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].deviceId, selected.deviceId);
  assert.equal(pending[0].notification.body, "A task is ready for your review.");
  const { taskId } = (await selected.call("POST", "/api/commands/approve", receiptBody(staged))).data;
  assert.equal(app.store.engagement.deliveryCurrent(pending[0]), false);
  assert.equal(app.store.engagement.settleDelivery({ ...pending[0], success: true }), false);
  await app.worker.tick();
  const lease = app.store.engagement.dueDeliveries();
  assert.equal(lease.length, 1);
  const [delivery] = lease;
  assert.equal(delivery.deviceId, selected.deviceId);
  assert.equal(delivery.notification.body, "A task completed.");
  assert.doesNotMatch(JSON.stringify(delivery.notification), /Keep this private|fixture\.slack|C123456|U123456/);
  assert.equal(app.store.engagement.deliveryCurrent(delivery), true);
  app.link(false);
  assert.equal(app.store.engagement.deliveryCurrent(delivery), false);
  assert.equal(app.store.engagement.settleDelivery({ ...delivery, success: true }), false);
  app.link(true);
  assert.ok(app.setAccess(selected, false));
  assert.ok(app.setAccess(selected, true));
  assert.equal(app.store.engagement.deliveryCurrent(delivery), false);
  assert.equal(app.store.engagement.settleDelivery({ ...delivery, success: true }), false);
  assert.deepEqual(app.store.engagement.dueDeliveries(), []);
  assert.deepEqual((await selected.call("GET", "/api/inbox")).data.items, []);
  assert.equal((await selected.call("GET", `/api/tasks/${taskId}`)).status, 404);
  assert.ok((await app.mac("GET", `/api/tasks/${taskId}`)).data.result.verified);
});

test("reply grant revocation fences the leased write and keeps a valid late acknowledgement on the Mac", { timeout: 5000 }, async t => {
  const app = await fixture(t);
  const phone = app.pair();
  assert.ok(app.setAccess(phone, true));
  const stage = async () => (await app.mac("POST", macRoute, command(phone.deviceId))).data;
  const first = await stage();
  const queued = (await phone.call("POST", "/api/commands/approve", receiptBody(first))).data;
  assert.ok(app.setAccess(phone, false));
  assert.ok(app.setAccess(phone, true));
  await app.worker.tick();
  assert.equal(app.sends, 0);
  assert.equal(app.store.detail(queued.taskId).reason, "grant_revoked");
  assert.equal((await phone.call("GET", `/api/tasks/${queued.taskId}`)).status, 404);
  assert.equal((await phone.call("POST", "/api/commands/receipt", receiptBody(first))).status, 404);

  const second = await stage();
  const { taskId } = (await phone.call("POST", "/api/commands/approve", receiptBody(second))).data;
  const dispatched = Promise.withResolvers();
  const release = Promise.withResolvers();
  app.reply(async ({ authorize, begin, recordPosted }) => {
    dispatched.resolve(begin());
    await release.promise;
    assert.throws(authorize);
    assert.equal(recordPosted({ ...sent, channelId: "COTHER1" }), false);
    assert.equal(recordPosted(sent), true);
    throw new Error("Reply accepted before the grant was revoked");
  });
  const running = app.worker.tick();
  try {
    assert.equal(await dispatched.promise, true);
    assert.ok(app.setAccess(phone, false));
  } finally {
    release.resolve();
    await running;
  }
  assert.equal(app.store.detail(taskId).state, "completed");
  assert.deepEqual(app.store.detail(taskId).result.receipt, { provider: "slack", ...sent });
  assert.equal((await phone.call("GET", `/api/tasks/${taskId}`)).status, 404);
});
