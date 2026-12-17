import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createConnections } from "../src/connections.js";
import { createMobileServer } from "../src/mobile-server.js";
import { SlackError } from "../src/slack-connection.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const origin = "https://agent.example.test";
const room = { id: "G123456", name: "private-fixture", visibility: "private" };
const first = { status: "connected", teamId: "T123456", bindingId: "1".repeat(48), workspaceLabel: "first.slack.com", allChannels: true };
const second = { status: "connected", teamId: "T654321", bindingId: "2".repeat(48), workspaceLabel: "second.slack.com", allChannels: true };
const privateText = "Phone-only synthetic Slack message";
const scope = { bindingId: first.bindingId, workspaceLabel: first.workspaceLabel, channelId: room.id,
  timeMin: "2026-12-05T10:00:00.000Z", timeMax: "2026-12-05T11:00:00.000Z" };
const previewBody = () => ({ requestId: randomUUID(), mode: "slack-read", runner: "local", bindingId: first.bindingId,
  query: `https://${first.workspaceLabel}/archives/${room.id}`, timeMin: "2026-12-05T15:30:00+05:30", timeMax: scope.timeMax });
const requestApproval = ({ requestId, digest }) => ({ requestId, digest });

function fixture(t, { cloud, directory, filename = ":memory:", read } = {}) {
  let time = Date.parse("2026-12-05T12:00:00.000Z");
  const now = () => time;
  const linked = new Map([first, second].map(account => [account.bindingId, account]));
  const calls = { directory: [], history: [] };
  const connections = createConnections({ slack: {
    list: () => [...linked.values()],
    status: bindingId => linked.get(bindingId),
    async listChannels(input) {
      calls.directory.push(input);
      return directory ? directory(input) : { bindingId: input.bindingId, channels: [{ ...room, topic: "private fixture topic" }], cursor: "next-page" };
    },
    async read(input) {
      input.authorize();
      calls.history.push(input);
      return read ? read(input) : { messages: [{ ts: String(Date.parse("2026-12-05T10:30:00.000Z") / 1000), text: privateText }] };
    },
  } });
  const store = createStore(filename, now, { slackReadBindingCurrent: connections.slackReadBindingCurrent });
  t.after(() => store.close());
  const worker = createWorker(store, () => assert.fail("Slack history must not use a model"), { connections });
  const [handler] = createMobileServer({ store, worker, connections, cloud, port: 4211, origin, now }).listeners("request");
  async function request(token, method, url, body) {
    const input = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers: {
      host: new URL(origin).host, origin, ...(token ? { authorization: "Bearer " + token } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    } });
    const output = { writeHead(status, headers) { Object.assign(this, { status, headers }); }, end(raw) { this.raw = raw; },
      get data() { return JSON.parse(this.raw); } };
    await handler(input, output);
    return output;
  }
  const pair = name => {
    const { code } = store.mobile.createPairing();
    const { token, deviceId } = store.mobile.pair(code, name);
    return { deviceId, get: url => request(token, "GET", url), post: (url, body) => request(token, "POST", url, body) };
  };
  const set = (phone, allowed) => assert.equal(store.mobile.setSlackReadAccess(phone.deviceId, first.bindingId, allowed), true);
  return { store, worker, linked, calls, pair, set, request, nextDay() { time += 86_400_000; } };
}

test("the phone selects an exact Slack history scope and only the approved task receives private messages", async t => {
  const app = fixture(t);
  const phone = app.pair("Android");
  const other = app.pair("Other phone");
  const command = previewBody();
  const directory = "/api/slack-reads/channels";
  const settings = { enabled: true, kinds: ["completed", "digest"], sources: ["slack", "system"], quietStart: "00:00", quietEnd: "00:00", timeZone: "UTC" };
  assert.ok(app.store.engagement.settings(phone.deviceId, settings));
  assert.ok(app.store.engagement.subscription(phone.deviceId, { kind: "fcm", token: "fixture-android-token:" + "A".repeat(96) }));
  assert.equal((await phone.post("/api/digest/settings", { daily: true, weekly: false, time: "09:00", timeZone: "UTC" })).status, 200);
  assert.equal((await app.request(undefined, "GET", "/api/slack-reads")).status, 401);
  assert.deepEqual((await phone.get("/api/slack-reads")).data, { workspaces: [] });
  assert.equal((await phone.post(directory, { bindingId: first.bindingId, cursor: null })).status, 403);
  assert.equal((await phone.post("/api/commands/preview", command)).status, 403);
  assert.equal(app.calls.directory.length, 0);
  app.set(phone, true);
  assert.deepEqual((await phone.get("/api/slack-reads")).data, { workspaces: [{ bindingId: first.bindingId, workspaceLabel: first.workspaceLabel }] });
  assert.deepEqual((await other.get("/api/slack-reads")).data, { workspaces: [] });
  assert.equal((await phone.post(directory, { bindingId: second.bindingId, cursor: null })).status, 403);
  assert.equal((await phone.post(directory, { bindingId: first.bindingId })).status, 400);
  assert.equal((await phone.post(directory, { bindingId: first.bindingId, cursor: "xoxp-test-secret" })).status, 400);
  const { status, data } = await phone.post(directory, { bindingId: first.bindingId, cursor: null });
  assert.equal(status, 200);
  assert.deepEqual(data, { bindingId: first.bindingId, channels: [room], cursor: "next-page" });
  const malformed = [ { prompt: "unexpected field" }, { runner: "business" }, { query: `https://${second.workspaceLabel}/archives/${room.id}` },
    { query: "D123456" }, { timeMax: "2026-12-15T12:00:00.000Z" } ];
  for (const fields of malformed) assert.equal((await phone.post("/api/commands/preview", { ...command, ...fields })).status, 400);
  const preview = await phone.post("/api/commands/preview", command);
  assert.equal(preview.status, 200, preview.data.error);
  assert.equal(preview.data.approvalRequired, true);
  assert.deepEqual(preview.data.slackRead, scope);
  assert.doesNotMatch(String(preview.raw), /private-fixture|Phone-only synthetic Slack message/);
  assert.equal(app.calls.history.length, 0);
  const approval = requestApproval(preview.data);
  assert.equal((await other.post("/api/commands/approve", approval)).status, 409);
  assert.deepEqual((await phone.post("/api/commands/receipt", approval)).data, { taskId: null, created: false });
  const accepted = await phone.post("/api/commands/approve", approval);
  assert.equal(accepted.status, 201, accepted.data.error);
  const { taskId } = accepted.data;
  const task = "/api/tasks/" + taskId;
  assert.equal(app.calls.history.length, 0);
  await app.worker.tick();
  const [read] = app.calls.history;
  assert.equal(app.calls.history.length, 1);
  assert.deepEqual(Object.fromEntries(["bindingId", "channelId", "timeMin", "timeMax"].map(key => [key, read[key]])),
    Object.fromEntries(["bindingId", "channelId", "timeMin", "timeMax"].map(key => [key, scope[key]])));
  const receipt = await phone.get(task);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.headers["Cache-Control"], "no-store");
  assert.deepEqual(receipt.data.slackRead, scope);
  assert.equal(receipt.data.result.verified, true);
  assert.ok(receipt.data.result.text.includes(privateText));
  assert.deepEqual((await phone.post("/api/commands/approve", approval)).data, { taskId, created: false });
  assert.equal((await other.get(task)).status, 404);
  for (const path of ["/api/today", "/api/inbox", "/api/suggestions", "/api/digest/settings"]) {
    const overview = await phone.get(path);
    assert.equal(overview.status, 200);
    assert.doesNotMatch(String(overview.raw), /private-fixture|first\.slack\.com|G123456|Phone-only synthetic Slack message/);
  }
  assert.ok((await phone.get("/api/inbox")).data.items.some(item => item.taskId === taskId && item.kind === "completed"));
  app.nextDay();
  app.store.engagement.tick();
  const inbox = await phone.get("/api/inbox");
  assert.equal(inbox.data.items.find(item => item.digest?.start === "2026-12-05").digest.counts.completed, 1);
  const notifications = app.store.engagement.dueDeliveries();
  const completedNotice = notifications.find(item => item.notification.body === "A task completed.");
  assert.ok(completedNotice);
  assert.ok(notifications.some(item => item.notification.body === "Your activity digest is ready."));
  assert.ok(notifications.every(item => item.deviceId === phone.deviceId));
  assert.doesNotMatch(JSON.stringify(notifications.map(item => item.notification)), /private-fixture|first\.slack\.com|G123456|Phone-only synthetic Slack message/);
  assert.equal((await phone.get(task + "/file?name=fixture")).status, 404);
  assert.equal((await phone.post(task + "/provider-approval", {})).status, 404);
  assert.ok(app.store.revoke(taskId));
  assert.equal(app.store.engagement.deliveryCurrent(completedNotice), false);
  assert.equal(app.store.engagement.settleDelivery({ ...completedNotice, success: true }), false);
  assert.equal((await phone.get(task)).status, 404);
  assert.equal((await phone.post("/api/commands/receipt", approval)).status, 403);
  assert.equal((await phone.post("/api/commands/preview", command)).status, 403);
  assert.ok(!(await phone.get("/api/today")).data.tasks.some(item => item.id === taskId));
  assert.ok(!(await phone.get("/api/inbox")).data.items.some(item => item.taskId === taskId));
});

test("Slack read revocation only clears previews and deliveries after a successful commit", async t => {
  const directory = mkdtempSync(join(tmpdir(), "mobile-slack-revoke-"));
  const filename = join(directory, "fixture.sqlite");
  const app = fixture(t, { filename });
  const fault = new DatabaseSync(filename);
  t.after(() => { fault.close(); rmSync(directory, { recursive: true, force: true }); });
  const phone = app.pair("Android");
  app.set(phone, true);
  const policy = app.store.mobile.slackReadPolicy(phone.deviceId, first.bindingId);
  app.store.engagement.settings(phone.deviceId, { enabled: true, kinds: ["completed"], sources: ["slack"],
    quietStart: "00:00", quietEnd: "00:00", timeZone: "UTC" });
  app.store.engagement.subscription(phone.deviceId, { kind: "fcm", token: "fixture-android-token:" + "B".repeat(96) });
  const pending = async () => requestApproval((await phone.post("/api/commands/preview", previewBody())).data);
  const completed = (await phone.post("/api/commands/approve", await pending())).data.taskId;
  await app.worker.tick();
  const [delivery] = app.store.engagement.dueDeliveries();
  assert.ok(delivery);
  const persistedDelivery = () => fault.prepare("SELECT lease,aborted_at FROM engagement_deliveries WHERE id=?").get(delivery.id);
  const saved = await pending();

  fault.exec(`CREATE TABLE fixture_parent(id INTEGER PRIMARY KEY);
    CREATE TABLE fixture_bad(key INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fixture_rollback_slack_revoke AFTER DELETE ON mobile_slack_read_access
      BEGIN INSERT INTO fixture_bad VALUES (42); END;`);
  assert.throws(() => app.store.mobile.setSlackReadAccess(phone.deviceId, first.bindingId, false), /FOREIGN KEY/);
  assert.equal(app.store.mobile.slackReadPolicy(phone.deviceId, first.bindingId), policy);
  assert.deepEqual((await phone.post("/api/commands/receipt", saved)).data, { taskId: null, created: false });
  assert.deepEqual({ ...persistedDelivery() }, { lease: delivery.lease, aborted_at: null });
  assert.equal(app.store.engagement.deliveryCurrent(delivery), true);
  app.linked.delete(first.bindingId);
  assert.equal(app.store.engagement.deliveryCurrent(delivery), false);
  app.linked.set(first.bindingId, first);
  assert.equal(app.store.engagement.deliveryCurrent(delivery), true);
  assert.equal((await phone.post("/api/commands/approve", saved)).status, 201);

  fault.exec("DROP TRIGGER fixture_rollback_slack_revoke");
  app.set(phone, false);
  app.set(phone, true);
  assert.notEqual(app.store.mobile.slackReadPolicy(phone.deviceId, first.bindingId), policy);
  assert.equal(persistedDelivery().lease, null);
  assert.ok(persistedDelivery().aborted_at > 0);
  assert.equal(app.store.engagement.deliveryCurrent(delivery), false);
  assert.equal(app.store.engagement.settleDelivery({ ...delivery, success: true }), false);
  assert.equal((await phone.get("/api/tasks/" + completed)).status, 404);
  assert.equal(app.store.detail(completed).state, "completed");
  assert.match(app.store.detail(completed).result.text, /Phone-only synthetic Slack message/);
});

test("Slack history revoked while Today and Sync wait is absent from both responses", { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let awaiting = 0;
  const app = fixture(t, { cloud: {
    async status() {
      if (++awaiting === 2) entered.resolve();
      await release.promise;
      return { providers: [] };
    },
  } });
  const phone = app.pair("Android");
  app.set(phone, true);
  const preview = (await phone.post("/api/commands/preview", previewBody())).data;
  const { taskId } = (await phone.post("/api/commands/approve", requestApproval(preview))).data;
  await app.worker.tick();
  const pending = [phone.get("/api/today"), phone.get("/api/sync")];
  try {
    await entered.promise;
    app.set(phone, false);
    app.set(phone, true);
  } finally { release.resolve(); }
  for (const response of await Promise.all(pending)) {
    assert.equal(response.status, 200);
    assert.ok(!String(response.raw).includes(taskId));
  }
});

test("a failed Slack writer revoke preserves a pending one-tap reply on the original generation", async t => {
  const directory = mkdtempSync(join(tmpdir(), "mobile-slack-write-revoke-"));
  const filename = join(directory, "fixture.sqlite");
  const app = fixture(t, { filename });
  const fault = new DatabaseSync(filename);
  t.after(() => { fault.close(); rmSync(directory, { recursive: true, force: true }); });
  const { deviceId } = app.pair("Android");
  const { bindingId } = first;
  const mobile = app.store.mobile;
  assert.ok(mobile.setActionAccess(deviceId, bindingId, true));
  assert.ok(mobile.setExactSlackReply(deviceId, bindingId, true));
  const generation = mobile.exactSlackReplyPolicy(deviceId, bindingId);
  const requestId = randomUUID();
  const title = "Exact fixture Slack reply";
  const input = { mode: "external-action", runner: "local", prompt: title, mobileDeviceId: deviceId,
    exactSlackReplyPolicy: generation, action: { operation: "slack.reply", bindingId, text: "Unapproved fixture reply" } };
  const { digest } = mobile.preview(deviceId, requestId, { source: "direct", title, input }, { summary: title });
  fault.exec(`CREATE TABLE fixture_parent(id INTEGER PRIMARY KEY);
    CREATE TABLE fixture_bad(key INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fixture_rollback_writer_revoke AFTER DELETE ON mobile_action_access
      BEGIN INSERT INTO fixture_bad VALUES (42); END;`);
  assert.throws(() => mobile.setActionAccess(deviceId, bindingId, false), /FOREIGN KEY/);
  assert.equal(mobile.exactSlackReplyPolicy(deviceId, bindingId), generation);
  assert.deepEqual(mobile.receipt(deviceId, requestId, digest, () => true), { taskId: null, created: false });

  fault.exec("DROP TRIGGER fixture_rollback_writer_revoke");
  assert.ok(mobile.setActionAccess(deviceId, bindingId, false));
  assert.ok(mobile.setActionAccess(deviceId, bindingId, true));
  assert.ok(mobile.setExactSlackReply(deviceId, bindingId, true));
  assert.notEqual(mobile.exactSlackReplyPolicy(deviceId, bindingId), generation);
  assert.throws(() => mobile.receipt(deviceId, requestId, digest, () => true), { status: 410 });
});

test("channel directory pages cannot cross a revoked or replaced policy, and failure messages are generic", { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const respond = Promise.withResolvers();
  const app = fixture(t, { directory: async ({ bindingId, cursor }) => {
    if (cursor === "rate-limited") throw new SlackError("slack_quota");
    if (cursor === "provider-failure") throw new Error(privateText);
    entered.resolve();
    await respond.promise;
    return { bindingId, channels: [room], cursor: null };
  } });
  const phone = app.pair("Android");
  app.set(phone, true);
  const path = "/api/slack-reads/channels";
  const pending = phone.post(path, { bindingId: first.bindingId, cursor: null });
  try {
    await entered.promise;
    app.set(phone, false);
    app.set(phone, true);
  } finally {
    respond.resolve();
  }
  const revoked = await pending;
  assert.equal(revoked.status, 403);
  assert.ok(!String(revoked.raw).includes(room.name));
  assert.equal((await phone.post(path, { bindingId: first.bindingId, cursor: "rate-limited" })).status, 429);
  const failure = await phone.post(path, { bindingId: first.bindingId, cursor: "provider-failure" });
  assert.equal(failure.status, 502);
  assert.ok(!String(failure.raw).includes(privateText));
});

test("removing Slack linkage and regenerating access invalidate pending approval, queued work and old receipts", async t => {
  const app = fixture(t);
  const phone = app.pair("Android");
  app.set(phone, true);
  const preview = async () => requestApproval((await phone.post("/api/commands/preview", previewBody())).data);
  const approve = pin => phone.post("/api/commands/approve", pin);
  const firstPin = await preview();
  app.linked.delete(first.bindingId);
  assert.equal((await approve(firstPin)).status, 403);
  assert.equal((await phone.post("/api/commands/receipt", firstPin)).status, 403);
  assert.deepEqual((await phone.get("/api/slack-reads")).data, { workspaces: [] });
  app.linked.set(first.bindingId, first);
  const completedPin = await preview();
  const completed = (await approve(completedPin)).data.taskId;
  await app.worker.tick();
  assert.equal(app.calls.history.length, 1);
  const queuedPin = await preview();
  const queued = (await approve(queuedPin)).data.taskId;
  const stale = await preview();
  app.set(phone, false);
  app.set(phone, true);
  assert.ok([403, 410].includes((await approve(stale)).status));
  for (const [taskId, pin] of [[completed, completedPin], [queued, queuedPin]]) {
    const task = "/api/tasks/" + taskId;
    assert.equal((await phone.get(task)).status, 404);
    assert.equal((await phone.post(task + "/resume", {})).status, 404);
    assert.equal((await phone.post("/api/commands/receipt", pin)).status, 403);
  }
  await app.worker.tick();
  assert.equal(app.calls.history.length, 1);
  assert.deepEqual((await phone.get("/api/today")).data.tasks, []);
  assert.deepEqual((await phone.get("/api/inbox")).data.items, []);
});

test("a revoked read cannot save Slack messages returned by an in-flight provider request", { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const respond = Promise.withResolvers();
  const app = fixture(t, { read: async () => {
    entered.resolve();
    await respond.promise;
    return { messages: [{ ts: String(Date.parse("2026-12-05T10:30:00.000Z") / 1000), text: privateText }] };
  } });
  const phone = app.pair("Android");
  app.set(phone, true);
  const preview = await phone.post("/api/commands/preview", previewBody());
  const accepted = await phone.post("/api/commands/approve", requestApproval(preview.data));
  assert.equal(accepted.status, 201, accepted.data.error);
  const { taskId } = accepted.data;
  const running = app.worker.tick();
  try {
    await entered.promise;
    app.set(phone, false);
    app.set(phone, true);
  } finally {
    respond.resolve();
    await running;
  }
  assert.equal(app.calls.history.length, 1);
  assert.doesNotMatch(JSON.stringify(app.store.detail(taskId)), /Phone-only synthetic Slack message/);
  assert.equal((await phone.get("/api/tasks/" + taskId)).status, 404);
});
