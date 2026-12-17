import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createConnections } from "../src/connections.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const bindingId = "b".repeat(48);
const workspaceLabel = "fixture.slack.com";
const teamId = "T12345678";
const channelId = "C12345678";
const timeMin = "2026-12-05T08:00:00.000Z";
const timeMax = "2026-12-05T09:00:00.000Z";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "personal-agent-phone-read-"));
  const file = join(root, "tasks.sqlite");
  const store = createStore(file);
  const account = { status: "connected", bindingId, workspaceLabel, teamId, allChannels: true };
  const pair = name => store.mobile.pair(store.mobile.createPairing().code, name);
  let active = true;
  let reader = () => assert.fail("Unexpected Slack read");
  const connections = createConnections({ slack: {
    status: id => active && id === bindingId ? account : { status: "slack_setup" },
    list: () => active ? [account, { ...account, bindingId: "c".repeat(48), allChannels: false }] : [],
    read: args => reader(args),
  } });
  const worker = createWorker(store, () => assert.fail("Slack history should never reach a model"), { connections });
  const scoped = connections.approve({ service: "slack", bindingId, query: channelId, timeMin, timeMax });
  const entry = deviceId => ({
    source: "direct", title: "Reviewed Slack read", grant: scoped.grant,
    input: { mode: "connection", runner: "local", prompt: "Reviewed Slack read", mobileDeviceId: deviceId,
      slackReadPolicy: store.mobile.slackReadPolicy(deviceId, bindingId), connection: scoped.input },
  });
  const linked = ({ connection }) => connections.slackReadBindingCurrent(connection.bindingId);
  const preview = (target, requestId = randomUUID()) => store.mobile.preview(target.input.mobileDeviceId, requestId, target, { summary: target.title });
  const approve = (deviceId, reviewed, allow = linked) => store.mobile.approve(deviceId, reviewed.requestId, reviewed.digest, undefined, undefined, allow);
  const receipt = (deviceId, reviewed, allow = linked) => store.mobile.receipt(deviceId, reviewed.requestId, reviewed.digest, undefined, allow);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { file, store, connections, worker, pair, entry, preview, approve, receipt,
    reader(fn) { reader = fn; }, link(available) { active = available; } };
}

test("Slack read reviews pin a separate phone grant generation across approval and recovery", t => {
  const app = fixture(t);
  const first = app.pair("First phone");
  const second = app.pair("Second phone");
  const { mobile } = app.store;
  const toggle = allowed => mobile.setSlackReadAccess(first.deviceId, bindingId, allowed);
  assert.deepEqual(app.connections.slackReadWorkspaces(), [{ bindingId, workspaceLabel }]);
  assert.equal(app.connections.slackReadBindingCurrent("c".repeat(48)), false);
  assert.equal(mobile.slackReadPolicy(first.deviceId, bindingId), null);
  assert.throws(() => app.preview(app.entry(first.deviceId)), { status: 403 });
  assert.equal(app.store.enqueue(app.entry(first.deviceId)), null);
  assert.equal(toggle(true), true);
  const firstInput = app.entry(first.deviceId);
  assert.equal(toggle(true), true);
  assert.equal(mobile.slackReadPolicy(first.deviceId, bindingId), firstInput.input.slackReadPolicy);
  assert.deepEqual(mobile.slackReadAccess(), [{ deviceId: first.deviceId, bindingId }]);
  assert.equal(mobile.hasActionAccess(first.deviceId, bindingId, "slack.reply"), false);
  assert.equal(mobile.slackReadCurrent({ ...firstInput.input, mobileDeviceId: second.deviceId }), false);
  assert.equal(mobile.slackReadCurrent({ ...firstInput.input, connection: { ...firstInput.input.connection, service: "gmail" } }), false);
  assert.equal(app.store.enqueue({ ...firstInput, grant: { ...firstInput.grant, scope: "another channel" } }), null);
  const review = app.preview(firstInput);
  assert.doesNotMatch(JSON.stringify(review), new RegExp(firstInput.input.slackReadPolicy));
  assert.throws(() => app.receipt(second.deviceId, review), { status: 409 });
  assert.throws(() => app.approve(first.deviceId, review, () => false), { status: 403 });
  app.link(false);
  assert.throws(() => app.receipt(first.deviceId, review), { status: 403 });
  app.link(true);
  const accepted = app.approve(first.deviceId, review);
  assert.deepEqual(app.receipt(first.deviceId, review), { taskId: accepted.taskId, created: false });
  const pending = app.preview(firstInput);

  assert.equal(toggle(false), true);
  assert.equal(toggle(true), true);
  assert.notEqual(mobile.slackReadPolicy(first.deviceId, bindingId), firstInput.input.slackReadPolicy);
  for (const method of [app.approve, app.receipt]) {
    assert.throws(() => method(first.deviceId, pending), { status: 410 });
    assert.throws(() => method(first.deviceId, review), { status: 403 });
  }
  assert.equal(mobile.slackReadTask(second.deviceId, accepted.taskId), null);
  assert.deepEqual(mobile.slackReadTask(first.deviceId, accepted.taskId).connection, firstInput.input.connection);
  assert.equal(mobile.slackReadTask(first.deviceId, accepted.taskId).taskGrantActive, false);
  assert.equal(app.store.detail(accepted.taskId).reason, "grant_revoked");
  const db = new DatabaseSync(app.file);
  t.after(() => db.close());
  const stale = db.prepare("SELECT approved_input FROM mobile_commands WHERE device_id=? AND request_id=?").get(first.deviceId, pending.requestId);
  assert.equal(stale.approved_input, null);
});

test("pending Slack channel and time windows stay in memory until approval", t => {
  const app = fixture(t);
  const { deviceId } = app.pair("Review phone");
  assert.equal(app.store.mobile.setSlackReadAccess(deviceId, bindingId, true), true);
  const target = app.entry(deviceId);
  const review = app.preview(target);
  const unapproved = app.preview(target);
  const db = new DatabaseSync(app.file);
  t.after(() => db.close());
  const row = db.prepare("SELECT approved_input FROM mobile_commands WHERE device_id=? AND request_id=?");
  assert.deepEqual(JSON.parse(row.get(deviceId, review.requestId).approved_input), {
    input: { mode: "connection", slackReadPolicy: target.input.slackReadPolicy },
  });
  assert.equal(app.store.list().tasks.length, 0);
  const approved = app.approve(deviceId, review);
  assert.equal(row.get(deviceId, review.requestId).approved_input, null);
  const freshWorkerStore = createStore(app.file);
  t.after(() => freshWorkerStore.close());
  const linked = () => true;
  assert.deepEqual(freshWorkerStore.mobile.receipt(deviceId, review.requestId, review.digest, undefined, linked),
    { taskId: approved.taskId, created: false });
  assert.throws(() => freshWorkerStore.mobile.receipt(deviceId, unapproved.requestId, unapproved.digest, undefined, linked), { status: 410 });
  assert.throws(() => freshWorkerStore.mobile.approve(deviceId, unapproved.requestId, unapproved.digest, undefined, undefined, linked), { status: 410 });
  assert.equal(freshWorkerStore.list().tasks.length, 1);
});

test("Slack read execution checks the exact scope and discards late results after revoke and regrant", async t => {
  const app = fixture(t);
  const { deviceId } = app.pair("Revocation phone");
  const change = allowed => app.store.mobile.setSlackReadAccess(deviceId, bindingId, allowed);
  change(true);
  const queue = () => app.approve(deviceId, app.preview(app.entry(deviceId))).taskId;
  const first = queue();
  let reads = 0;
  app.reader(async ({ signal, authorize, ...input }) => {
    reads++;
    assert.deepEqual(input, app.entry(deviceId).input.connection);
    assert.equal(signal.aborted, false);
    authorize();
    change(false);
    change(true);
    return { truncated: false, messages: [{ ts: (Date.parse(timeMin) / 1000) + ".000000", text: "Late private fixture text" }] };
  });
  await app.worker.tick();
  assert.equal(reads, 1);
  const blocked = app.store.detail(first);
  assert.equal(blocked.reason, "grant_revoked");
  assert.doesNotMatch(JSON.stringify(blocked), /Late private fixture text/);

  const second = queue();
  app.reader(async ({ authorize }) => {
    authorize();
    return { truncated: false, messages: [{ ts: (Date.parse(timeMin) / 1000) + ".000000", text: "Verified fixture text" }] };
  });
  await app.worker.tick();
  const done = app.store.detail(second);
  assert.equal(done.state, "completed");
  assert.equal(done.result.verified, true);
  assert.match(done.result.text, /Verified fixture text/);
  const same = app.store.mobile.slackReadTask(deviceId, second);
  assert.equal(app.store.mobile.slackReadCurrent(same), true);
  assert.equal(app.store.revoke(second), true);
  assert.equal(app.store.mobile.slackReadTask(deviceId, second).taskGrantActive, false);
  assert.match(app.store.detail(second).result.text, /Verified fixture text/, "Mac retains the completed receipt");

  const unlinked = queue();
  app.reader(async ({ authorize }) => {
    authorize();
    app.link(false);
    return { truncated: false, messages: [{ ts: (Date.parse(timeMin) / 1000) + ".000000", text: "Contains withdrawn workspace data" }] };
  });
  await app.worker.tick();
  assert.equal(app.store.detail(unlinked).reason, "connection_changed");
  assert.doesNotMatch(JSON.stringify(app.store.detail(unlinked)), /Contains withdrawn workspace data/);
  app.link(true);

  const beforeDeviceRevoke = queue();
  assert.equal(app.store.mobile.revoke(deviceId), true);
  assert.equal(app.store.mobile.slackReadPolicy(deviceId, bindingId), null);
  assert.deepEqual(app.store.mobile.slackReadAccess(), []);
  await app.worker.tick();
  assert.equal(app.store.detail(beforeDeviceRevoke).reason, "grant_revoked");
  assert.equal(app.store.detail(beforeDeviceRevoke).timeline.some(event => event.kind === "started"), false);
});
