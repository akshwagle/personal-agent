import assert from "node:assert/strict";
import { createECDH, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createConnections } from "../src/connections.js";
import { createEngagement } from "../src/engagement.js";
import { createStore } from "../src/store.js";

const epoch = Date.UTC(2026, 11, 4, 8);
const minute = 60_000;
const fixtureKey = createECDH("prime256v1");
fixtureKey.setPrivateKey(Buffer.alloc(32, 3));
const subscription = name => ({ endpoint: `https://web.push.apple.com/${name}`, keys: {
  p256dh: fixtureKey.getPublicKey().toString("base64url"),
  auth: Buffer.alloc(16, 7).toString("base64url"),
} });
const defaults = { enabled: true, kinds: ["completed", "blocked", "decision", "reminder"], quietStart: "22:00", quietEnd: "08:00", timeZone: "UTC" };
const allSources = ["slack", "chat", "files", "system", "calendar", "gmail", "drive", "github"];

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-notifications-"));
  const file = join(dir, "tasks.sqlite");
  createStore(file).close();
  let time = epoch;
  const connections = new Set();
  function open(options = {}) {
    const db = new DatabaseSync(file, { timeout: 5000 });
    connections.add(db);
    function atomic(action) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = action();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    return { db, atomic, engagement: createEngagement(db, { now: () => time, atomic, ...options }),
      close() { if (connections.delete(db)) db.close(); } };
  }
  function seed(db, { state = "completed", source = "direct", deviceId, projectId, result = { verified: true }, input = {}, reason } = {}) {
    const id = randomUUID();
    const data = { prompt: "Private synthetic material", mobileDeviceId: deviceId, projectProfileId: projectId, ...input };
    db.prepare("INSERT INTO tasks(id,source,title,input,state,created_at,updated_at,result) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, source, "Fixture private title", JSON.stringify(data), state, time - 1, time, JSON.stringify(result));
    db.prepare("INSERT INTO task_events(task_id,at,kind,data) VALUES (?,?,?,?)").run(id, time, reason ?? state, '{"fixture":"private evidence"}');
    if (reason) db.prepare("INSERT INTO task_control(task_id,reason) VALUES (?,?)").run(id, reason);
    return id;
  }
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { open, seed, setTime(next) { time = next; } };
}

test("an event and its outbox row share a transaction and exact device audience", t => {
  const f = setup(t);
  let { db, engagement, atomic, close } = f.open();
  const target = "phone-a";
  assert.equal(engagement.settings(target).enabled, false);
  assert.deepEqual(engagement.subscription(target, subscription("sample-device-a")), { subscribed: true });
  assert.equal(engagement.subscription("phone-b", subscription("sample-device-a")), null);
  assert.equal(engagement.subscription("phone-b", { ...subscription("sample-device-b"), endpoint: "http://127.0.0.1/private" }), null);
  assert.equal(engagement.subscription("phone-b", { ...subscription("sample-device-b"), endpoint: "https://web.push.apple.com.example.invalid/fixture" }), null);
  const earlier = f.seed(db, { deviceId: target });
  engagement.record({ kind: "completed", taskId: earlier, key: "task:earlier" });
  assert.deepEqual(engagement.dueDeliveries(), []);
  assert.deepEqual(engagement.settings(target, defaults), { ...defaults, sources: allSources });
  assert.deepEqual(engagement.dueDeliveries(), []);

  let taskId;
  let id;
  atomic(() => {
    taskId = f.seed(db, { deviceId: target });
    id = engagement.record({ kind: "completed", taskId, key: "task:one" });
    assert.equal(engagement.record({ kind: "completed", taskId, key: "task:one" }), id);
    assert.equal(engagement.record({ kind: "blocked", taskId, key: "task:one" }), null);
    assert.equal(engagement.record({ kind: "completed", taskId, deviceId: "phone-b", key: "task:wrong-owner" }), null);
  });
  assert.throws(() => atomic(() => {
    engagement.record({ kind: "completed", taskId, key: "task:abort" });
    throw new Error("rollback fixture");
  }), /rollback fixture/);
  close();

  ({ engagement, close } = f.open());
  assert.deepEqual(engagement.inbox({ deviceId: "phone-b" }), []);
  assert.deepEqual(engagement.inbox({ deviceId: null }), []);
  assert.equal(engagement.inbox({ deviceId: target }).length, 2);
  const [activity] = engagement.inbox();
  assert.equal(activity.id, id);
  assert.equal(activity.taskPath, `/?task=${taskId}#task-detail`);
  assert.equal(JSON.stringify(activity).includes("Fixture private title"), false);
  const [delivery] = engagement.dueDeliveries();
  assert.equal(delivery.id, id);
  assert.equal(delivery.deviceId, target);
  assert.deepEqual(delivery.notification, { id, title: "Personal Agent", body: "A task completed.", tag: "personal-agent-" + id });
  assert.equal(JSON.stringify(delivery.notification).includes(taskId), false);
  assert.equal(engagement.deliveryCurrent(delivery), true);
  assert.equal(engagement.settleDelivery({ ...delivery, success: true }), true);
  close();
  ({ engagement } = f.open());
  assert.deepEqual(engagement.dueDeliveries(), []);
});

test("Slack invitation alerts persist under one opaque event with Slack decision and quiet-hour settings", t => {
  const f = setup(t);
  const [selected, noSlack, noDecisions] = Array.from({ length: 3 }, () => randomUUID());
  const active = new Map();
  const expiresAt = epoch + 15 * minute;
  const options = { slackReplyReviewCurrent: (deviceId, requestId) => active.get(requestId) === deviceId ? expiresAt : null };
  let worker = f.open(options);
  const stage = deviceId => {
    const requestId = randomUUID();
    active.set(requestId, deviceId);
    return { requestId, deviceId, at: epoch };
  };
  for (const [i, deviceId] of [selected, noSlack, noDecisions].entries()) {
    assert.ok(worker.engagement.subscription(deviceId, subscription(`slack-review-${i}`)));
    assert.ok(worker.engagement.settings(deviceId, { ...defaults, quietStart: "08:00", quietEnd: "08:02",
      sources: i === 1 ? ["system"] : ["slack"], kinds: i === 2 ? ["completed"] : ["decision"] }));
  }
  const invitation = stage(selected);
  assert.throws(() => worker.engagement.recordSlackReplyReview(invitation), /scoped transaction/);
  assert.equal(worker.engagement.record({ kind: "decision", deviceId: selected, key: "slack-reply-review:" + invitation.requestId }), null);
  assert.equal(worker.engagement.record({ kind: "slack-reply-review", deviceId: selected, key: "generic-alert" }), null);
  const id = worker.atomic(() => worker.engagement.recordSlackReplyReview(invitation));
  assert.notEqual(id, invitation.requestId);
  assert.equal(worker.atomic(() => worker.engagement.recordSlackReplyReview(invitation)), id);
  assert.throws(() => worker.atomic(() => worker.engagement.recordSlackReplyReview({ ...invitation, deviceId: noSlack })), /conflicts/);
  const rollback = stage(selected);
  assert.throws(() => worker.atomic(() => {
    worker.engagement.recordSlackReplyReview(rollback);
    throw new Error("rollback fixture");
  }), /rollback fixture/);
  for (const deviceId of [noSlack, noDecisions]) worker.atomic(() => worker.engagement.recordSlackReplyReview(stage(deviceId)));
  assert.equal(worker.db.prepare("SELECT count(*) AS count FROM engagement_events").get().count, 3);
  assert.equal(worker.db.prepare("SELECT count(*) AS count FROM engagement_deliveries").get().count, 1);
  assert.equal(worker.db.prepare("SELECT kind FROM engagement_events WHERE id=?").get(id).kind, "slack-reply-review");
  const legacyEligible = worker.db.prepare(`SELECT d.id FROM engagement_deliveries d JOIN engagement_events e ON e.id=d.id
    JOIN engagement_preferences p ON p.device_id=d.device_id
    WHERE e.kind IN (SELECT value FROM json_each(p.value,'$.kinds'))`).all();
  assert.deepEqual(legacyEligible, [], "A prior worker's notification kind check excludes the persisted review alert");
  worker.close();
  worker = f.open(options);
  assert.deepEqual(worker.engagement.inbox(), []);
  assert.deepEqual(worker.engagement.inbox({ deviceId: selected }), [{ id, kind: "decision", at: epoch, title: "Personal Agent",
    source: "slack", body: "A task is ready for your review.", taskId: null, taskPath: null, reminderId: null, slackReplyHandoffId: invitation.requestId }]);
  assert.notEqual(worker.engagement.inbox({ deviceId: noSlack })[0].id, id);
  assert.deepEqual(worker.engagement.dueDeliveries(), []);
  f.setTime(epoch + 2 * minute);
  const deliveries = worker.engagement.dueDeliveries();
  assert.equal(deliveries.length, 1);
  const [delivery] = deliveries;
  assert.equal(delivery.deviceId, selected);
  assert.deepEqual(delivery.notification, { id, title: "Personal Agent", body: "A task is ready for your review.", tag: "personal-agent-" + id, expiresAt });
  assert.equal(JSON.stringify(delivery.notification).includes(invitation.requestId), false);
  assert.equal(worker.engagement.deliveryCurrent(delivery), true);
  assert.equal(worker.engagement.settleDelivery({ ...delivery, success: true }), true);
  assert.deepEqual(worker.engagement.dueDeliveries(), []);
});

test("expired, withdrawn and restarted Slack invitation alerts cannot crowd out live Inbox items or reuse leases", t => {
  const f = setup(t);
  const selected = randomUUID();
  const active = new Map();
  let worker = f.open({ slackReplyReviewCurrent: (deviceId, requestId) => deviceId === selected ? active.get(requestId) : null });
  assert.ok(worker.engagement.subscription(selected, subscription("slack-reviews-eligibility")));
  assert.ok(worker.engagement.settings(selected, { ...defaults, sources: ["slack"], kinds: ["decision"] }));
  const stage = (at, expiresAt) => {
    const requestId = randomUUID();
    if (expiresAt !== undefined) active.set(requestId, expiresAt);
    const id = worker.atomic(() => worker.engagement.recordSlackReplyReview({ requestId, deviceId: selected, at }));
    return { requestId, id };
  };
  const approved = stage(epoch, epoch + 15 * minute);
  const nearlyExpired = stage(epoch + 1, epoch + 500);
  stage(epoch + 2);
  stage(epoch + 3);
  f.setTime(epoch + 10);
  assert.deepEqual(worker.engagement.inbox({ deviceId: selected, limit: 1 }).map(item => item.id), [nearlyExpired.id]);
  const leased = worker.engagement.dueDeliveries();
  assert.deepEqual(leased.map(delivery => delivery.id), [approved.id, nearlyExpired.id]);
  const [approvedDelivery, expiringDelivery] = leased;
  assert.equal(worker.atomic(() => worker.engagement.cancelSlackReplyReview(approved.requestId)), true);
  assert.equal(worker.engagement.deliveryCurrent(approvedDelivery), false);
  assert.equal(worker.engagement.settleDelivery({ ...approvedDelivery, success: true }), false);
  active.delete(approved.requestId);
  f.setTime(epoch + 500);
  assert.deepEqual(worker.engagement.inbox({ deviceId: selected }), []);
  assert.equal(worker.engagement.deliveryCurrent(expiringDelivery), false);
  assert.equal(worker.engagement.settleDelivery({ ...expiringDelivery, success: false }), false);
  stage(epoch + 500, epoch + 15 * minute);
  worker.close();
  worker = f.open();
  assert.deepEqual(worker.engagement.inbox({ deviceId: selected }), []);
  assert.deepEqual(worker.engagement.dueDeliveries(), []);
});

test("persistent delivery leases honor quiet hours, retry and revocation", t => {
  const f = setup(t);
  const night = Date.UTC(2026, 11, 4, 23);
  f.setTime(night);
  const a = f.open();
  const b = f.open();
  const target = "paired-phone";
  const taskId = f.seed(a.db, { deviceId: target, state: "blocked", reason: "scope_required" });
  a.engagement.settings(target, defaults);
  a.engagement.subscription(target, subscription("paired-device"));
  const id = a.engagement.record({ kind: "blocked", taskId, key: "blocked:night" });
  assert.ok(id);
  assert.equal(a.engagement.inbox({ deviceId: target }).length, 1);
  assert.deepEqual(b.engagement.dueDeliveries(), []);

  const morning = Date.UTC(2026, 11, 5, 8);
  f.setTime(morning);
  const [first] = b.engagement.dueDeliveries();
  assert.equal(first.id, id);
  assert.deepEqual(a.engagement.dueDeliveries(), []);
  b.close();
  assert.deepEqual(a.engagement.dueDeliveries(), []);
  f.setTime(morning + minute);
  const [recovered] = a.engagement.dueDeliveries();
  assert.notEqual(recovered.lease, first.lease);
  assert.deepEqual(recovered.notification, first.notification);
  assert.equal(a.engagement.settleDelivery({ ...first, success: true }), false);
  assert.equal(a.engagement.settleDelivery({ ...recovered, success: false, retryAt: morning + 5 * minute }), true);
  assert.deepEqual(a.engagement.dueDeliveries(), []);

  f.setTime(morning + 5 * minute);
  const [retried] = a.engagement.dueDeliveries();
  assert.equal(a.engagement.deliveryCurrent(retried), true);
  a.atomic(() => assert.equal(a.engagement.cancelDevice(target), true));
  assert.equal(a.engagement.deliveryCurrent(retried), false);
  assert.equal(a.engagement.settleDelivery({ ...retried, success: true }), false);
  assert.deepEqual(a.engagement.dueDeliveries(), []);
  assert.equal(a.engagement.subscription(target), null);
  assert.equal(a.engagement.settings(target).enabled, false);
  assert.equal(a.engagement.inbox().length, 1);
});

test("changing notification sources fences queued leases and preserves per-device Inbox events", t => {
  const f = setup(t);
  const a = f.open();
  const b = f.open();
  const target = "filtered-phone";
  const other = "other-phone";
  assert.deepEqual(a.engagement.settings(target).sources, allSources);
  a.db.prepare("INSERT INTO engagement_preferences(device_id,value) VALUES (?,?)").run(target, JSON.stringify(defaults));
  assert.deepEqual(b.engagement.settings(target).sources, allSources);
  a.engagement.settings(other, defaults);
  a.engagement.subscription(target, subscription(target));
  a.engagement.subscription(other, subscription(other));

  const makeEvent = (key, input, deviceId = target, kind = "completed") => {
    const taskId = f.seed(a.db, { deviceId, input });
    return a.engagement.record({ kind, taskId, key });
  };
  const reply = { mode: "external-action", action: { operation: "slack.reply" } };
  const post = { mode: "external-action", action: { operation: "slack.post" } };
  const chat = { mode: "chat" };
  const routine = { mode: "workspace", mobileRoutineGrantId: randomUUID() };
  const system = { mode: "reminder" };
  const before = [makeEvent("reply-before", reply), makeEvent("post-before", post), makeEvent("chat-before", chat),
    makeEvent("routine-before", routine), makeEvent("system-before", system), makeEvent("other-before", chat, other)];
  const leases = new Map(a.engagement.dueDeliveries().map(delivery => [delivery.id, delivery]));
  assert.equal(leases.size, before.length);
  const queued = makeEvent("reply-queued", reply);

  assert.equal(b.engagement.settings(target, { ...defaults, sources: ["unrecognized"] }), null);
  assert.deepEqual(b.engagement.settings(target, { ...defaults, sources: ["files", "system"] }).sources, ["files", "system"]);
  assert.deepEqual(b.engagement.settings(target, defaults).sources, ["files", "system"], "a legacy client preserves the filter");
  assert.ok(a.db.prepare("SELECT aborted_at FROM engagement_deliveries WHERE id=?").get(queued).aborted_at);
  for (const id of before.slice(0, 3)) {
    assert.equal(a.engagement.deliveryCurrent(leases.get(id)), false);
    assert.equal(a.engagement.settleDelivery({ ...leases.get(id), success: true }), false);
  }
  for (const id of before.slice(3)) {
    assert.equal(a.engagement.deliveryCurrent(leases.get(id)), true);
    assert.equal(a.engagement.settleDelivery({ ...leases.get(id), success: true }), true);
  }
  const excluded = [makeEvent("post-after", post), makeEvent("chat-after", chat), makeEvent("kind-filtered", routine, target, "paused")];
  const allowed = makeEvent("routine-after", routine);
  f.setTime(epoch + minute);
  const [delivery] = a.engagement.dueDeliveries();
  assert.equal(delivery.id, allowed);
  assert.equal(a.engagement.dueDeliveries().length, 0);
  assert.deepEqual(delivery.notification, { id: allowed, tag: "personal-agent-" + allowed, title: "Personal Agent", body: "A task completed." });
  assert.deepEqual(a.db.prepare("SELECT id FROM engagement_deliveries WHERE id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(excluded)), []);
  assert.deepEqual(new Set(b.engagement.inbox({ deviceId: target }).map(event => event.id)), new Set([...before.slice(0, 5), queued, ...excluded, allowed]));
  assert.deepEqual(b.engagement.inbox({ deviceId: other }).map(event => event.id), [before[5]]);

  assert.deepEqual(b.engagement.settings(target, { ...defaults, sources: [] }).sources, []);
  assert.equal(a.engagement.deliveryCurrent(delivery), false);
  assert.deepEqual(b.engagement.settings(target, { ...defaults, sources: allSources }).sources, allSources);
  assert.deepEqual(a.engagement.dueDeliveries(), [], "re-enabling filters does not replay prior events");
});

test("a provider decision push expires with its exact approval while ordinary blockers remain available", t => {
  const f = setup(t);
  const { db, engagement } = f.open();
  const target = "phone-a";
  engagement.settings(target, defaults);
  engagement.subscription(target, subscription("approval-test"));
  function approval() {
    const task = f.seed(db, { state: "blocked", deviceId: target, reason: "provider_approval_required",
      input: { mode: "external-action", action: { operation: "calendar.create" } } });
    const { lastInsertRowid } = db.prepare("INSERT INTO task_events(task_id,at,kind,data) VALUES (?,?,?,?)")
      .run(task, epoch, "provider-approval-required", "{}");
    db.prepare("INSERT INTO task_plans VALUES (?,?)").run(task, JSON.stringify({ providerApproval: { expiresAt: epoch + minute } }));
    return { task, event: engagement.record({ kind: "decision", taskId: task, key: `task:${lastInsertRowid}` }) };
  }
  const revoked = approval();
  const expiring = approval();
  const inFlight = engagement.dueDeliveries();
  assert.equal(inFlight.length, 2);
  assert.ok(inFlight.every(delivery => delivery.notification.expiresAt === epoch + minute));
  assert.ok(engagement.deliveryCurrent(inFlight.find(delivery => delivery.id === revoked.event)));
  db.prepare("UPDATE task_control SET reason='grant_revoked' WHERE task_id=?").run(revoked.task);
  assert.equal(engagement.deliveryCurrent(inFlight.find(delivery => delivery.id === revoked.event)), false);
  f.setTime(epoch + minute);
  assert.equal(engagement.deliveryCurrent(inFlight.find(delivery => delivery.id === expiring.event)), false);
  const uncertain = f.seed(db, { state: "blocked", deviceId: target, reason: "action_outcome_unknown" });
  const ordinary = engagement.record({ kind: "decision", taskId: uncertain });
  assert.deepEqual(engagement.dueDeliveries().map(delivery => delivery.id), [ordinary]);
  assert.deepEqual(new Set(engagement.inbox({ deviceId: target }).map(row => row.id)), new Set([revoked.event, expiring.event, ordinary]));
});

test("Calendar push migrates the old System choice once and keeps Calendar and System independent", t => {
  const f = setup(t);
  const before = f.open();
  const target = "legacy-system-phone";
  const other = "legacy-chat-phone";
  const calendarCreate = { mode: "external-action", action: { operation: "calendar.create", summary: "Private Calendar event title" } };
  function taskEvent(connection, key, input, deviceId = target, kind = "completed") {
    const taskId = f.seed(connection.db, { deviceId, input, state: kind === "completed" ? "completed" : "blocked" });
    return connection.engagement.record({ kind, taskId, key });
  }
  function reminderEvent(connection) {
    const taskId = f.seed(connection.db, { deviceId: target, input: { mode: "calendar" } });
    assert.ok(connection.engagement.scheduleReminder({ taskId, title: "Private reminder", at: epoch }));
    const [id] = connection.engagement.tick();
    assert.ok(id);
    return id;
  }
  for (const [deviceId, sources] of [[target, ["system"]], [other, ["chat"]]]) {
    before.engagement.subscription(deviceId, subscription(deviceId));
    before.db.prepare("INSERT INTO engagement_preferences(device_id,value) VALUES (?,?)").run(deviceId, JSON.stringify({ ...defaults, sources }));
  }
  before.db.exec(`DROP TRIGGER engagement_enqueue_filtered_delivery;
    CREATE TRIGGER engagement_enqueue_filtered_delivery AFTER INSERT ON engagement_events WHEN NEW.device_id IS NOT NULL
    BEGIN
      INSERT INTO engagement_deliveries(id,device_id,next_at)
      SELECT NEW.id,NEW.device_id,NEW.at FROM engagement_preferences p
      WHERE p.device_id=NEW.device_id AND 'system' IN (SELECT value FROM json_each(p.value,'$.sources'));
    END;`);
  const prior = taskEvent(before, "calendar-before-upgrade", calendarCreate);
  const notQueued = taskEvent(before, "calendar-before-upgrade-elsewhere", calendarCreate, other);
  assert.equal(before.db.prepare("SELECT count(*) AS count FROM engagement_deliveries").get().count, 1);
  before.close();

  const migrated = f.open();
  assert.deepEqual(migrated.engagement.settings(target), { ...defaults, sources: ["system", "calendar", "gmail", "drive", "github"] });
  assert.deepEqual(migrated.engagement.settings(other), { ...defaults, sources: ["chat"] });
  const [lease] = migrated.engagement.dueDeliveries();
  assert.equal(lease.id, prior);
  assert.equal(lease.deviceId, target);
  assert.equal(migrated.engagement.deliveryCurrent(lease), true);
  assert.deepEqual(migrated.engagement.settings(target, { ...defaults, sources: ["system"] }).sources, ["system"]);
  assert.equal(migrated.engagement.deliveryCurrent(lease), false);
  assert.equal(migrated.engagement.settleDelivery({ ...lease, success: true }), false);
  assert.deepEqual(migrated.engagement.settings(target, defaults).sources, ["system"]);
  migrated.close();

  const current = f.open();
  assert.deepEqual(current.engagement.settings(target).sources, ["system"]);
  const disabled = taskEvent(current, "calendar-disabled", calendarCreate);
  const system = reminderEvent(current);
  assert.deepEqual(current.engagement.dueDeliveries().map(row => row.id), [system]);
  assert.deepEqual(current.engagement.settings(target, { ...defaults, sources: ["calendar"] }).sources, ["calendar"]);
  const create = taskEvent(current, "calendar-enabled", calendarCreate, target, "decision");
  const read = taskEvent(current, "calendar-read-enabled", { mode: "calendar" });
  const systemDisabled = reminderEvent(current);
  const due = current.engagement.dueDeliveries();
  assert.deepEqual(new Set(due.map(row => row.id)), new Set([create, read]));
  assert.deepEqual(due.find(row => row.id === create).notification, { id: create, title: "Personal Agent",
    body: "A task is ready for your review.", tag: "personal-agent-" + create });
  assert.equal(JSON.stringify(due).includes(calendarCreate.action.summary), false);
  assert.deepEqual(new Set(current.engagement.inbox({ deviceId: target }).map(event => event.id)),
    new Set([prior, disabled, system, create, read, systemDisabled]));
  assert.deepEqual(current.engagement.inbox({ deviceId: other }).map(event => event.id), [notQueued]);
});

test("Gmail, Drive and GitHub push migrate System and preserve independent choices", t => {
  const f = setup(t);
  const previous = f.open();
  const target = "version-one-system-phone";
  const calendarOnly = "version-one-calendar-phone";
  const empty = "version-one-empty-phone";
  const gmailOnly = "version-two-gmail-phone";
  const driveOnly = "new-drive-phone";
  const slackOnly = "slack-batch-phone";
  const githubOnly = "github-phone";
  for (const [device, sources, sourcesVersion] of [[target, ["system"], 1], [calendarOnly, ["calendar"], 1],
    [empty, [], 1], [gmailOnly, ["gmail"], 2]]) {
    previous.engagement.subscription(device, subscription(device));
    previous.db.prepare("INSERT INTO engagement_preferences(device_id,value) VALUES (?,?)")
      .run(device, JSON.stringify({ ...defaults, sources, sourcesVersion }));
  }

  previous.db.exec(`DROP TRIGGER engagement_enqueue_filtered_delivery;
    CREATE TRIGGER engagement_enqueue_filtered_delivery AFTER INSERT ON engagement_events WHEN NEW.device_id IS NOT NULL
    BEGIN
      INSERT INTO engagement_deliveries(id,device_id,next_at)
      SELECT NEW.id,NEW.device_id,NEW.at FROM engagement_preferences p
      WHERE p.device_id=NEW.device_id AND 'system' IN (SELECT value FROM json_each(p.value,'$.sources'));
    END;`);
  const sent = { mode: "external-action", action: { operation: "gmail.send", subject: "Private subject", body: "Private body" } };
  const read = { mode: "connection", connection: { service: "gmail" } };
  function event(connection, deviceId, input) {
    const taskId = f.seed(connection.db, { deviceId, input });
    return connection.engagement.record({ kind: "completed", taskId });
  }
  const prior = event(previous, target, sent);
  const stayedUnqueued = event(previous, calendarOnly, read);
  previous.close();

  const migrated = f.open();
  for (const [device, sources] of [[target, ["system", "gmail", "drive", "github"]], [calendarOnly, ["calendar"]], [empty, []], [gmailOnly, ["gmail"]]]) {
    assert.deepEqual(migrated.engagement.settings(device), { ...defaults, sources });
  }
  assert.deepEqual(migrated.db.prepare("SELECT DISTINCT json_extract(value,'$.sourcesVersion') AS version FROM engagement_preferences")
    .all().map(({ version }) => version), [4]);
  const [leased] = migrated.engagement.dueDeliveries();
  assert.equal(leased.id, prior);
  assert.equal(migrated.engagement.deliveryCurrent(leased), true);
  assert.deepEqual(migrated.engagement.settings(target, { ...defaults, sources: ["system"] }).sources, ["system"]);
  assert.equal(migrated.engagement.deliveryCurrent(leased), false);
  assert.equal(migrated.engagement.settleDelivery({ ...leased, success: true }), false);
  assert.deepEqual(migrated.engagement.settings(target, defaults).sources, ["system"]);
  migrated.engagement.subscription(driveOnly, subscription(driveOnly));
  assert.deepEqual(migrated.engagement.settings(driveOnly, { ...defaults, sources: ["drive"] }).sources, ["drive"]);
  migrated.engagement.subscription(slackOnly, subscription(slackOnly));
  assert.deepEqual(migrated.engagement.settings(slackOnly, { ...defaults, sources: ["slack"] }).sources, ["slack"]);
  migrated.engagement.subscription(githubOnly, subscription(githubOnly));
  assert.deepEqual(migrated.engagement.settings(githubOnly, { ...defaults, sources: ["github"] }).sources, ["github"]);
  migrated.close();

  const current = f.open();
  assert.deepEqual(current.engagement.settings(target).sources, ["system"]);
  const excluded = event(current, target, sent);
  const system = event(current, target, { mode: "reminder" });
  const send = event(current, gmailOnly, sent);
  const headers = event(current, gmailOnly, read);
  const notCalendar = event(current, gmailOnly, { mode: "calendar" });
  const driveName = "Private test folder";
  const driveCreate = { mode: "external-action", action: { operation: "drive.folder.createLimited", name: driveName } };
  const driveCreated = event(current, driveOnly, driveCreate);
  const driveRevision = { mode: "external-action", action: { operation: "drive.blob.replaceText", content: "Private Drive revision" } };
  const driveRevised = event(current, driveOnly, driveRevision);
  const driveShare = { mode: "external-action", action: { operation: "drive.file.shareReader", recipientEmail: "private-viewer@example.test" } };
  const driveShared = event(current, driveOnly, driveShare);
  const driveRead = event(current, driveOnly, { mode: "connection", connection: { service: "drive" } });
  const driveExcluded = event(current, target, driveCreate);
  const revisionExcluded = event(current, target, driveRevision);
  const shareExcluded = event(current, target, driveShare);
  const slackBatch = { mode: "external-action-batch", batch: [{ operation: "slack.dm", text: "Private Slack batch message" }] };
  const slackCompleted = event(current, slackOnly, slackBatch);
  const slackExcluded = event(current, target, slackBatch);
  const draftRelease = { mode: "external-action", action: { operation: "github.createDraftRelease", body: "Private release notes fixture" } };
  const githubCompleted = event(current, githubOnly, draftRelease);
  const githubExcluded = event(current, target, draftRelease);
  const gmailExcluded = event(current, driveOnly, read);
  const desktopOnly = event(current, undefined, sent);
  const due = current.engagement.dueDeliveries();
  assert.deepEqual(new Set(due.map(row => row.id)), new Set([system, send, headers, driveCreated, driveRevised, driveShared, driveRead, slackCompleted, githubCompleted]));
  assert.deepEqual(due.find(row => row.id === send).notification, { id: send, title: "Personal Agent",
    body: "A task completed.", tag: "personal-agent-" + send });
  assert.doesNotMatch(JSON.stringify(due), /Private subject|Private body|Private Drive revision|private-viewer@example\.test|Private Slack batch message|Private release notes fixture/);
  assert.ok(!JSON.stringify(due).includes(driveName));
  assert.deepEqual(new Set(current.engagement.inbox({ deviceId: target }).map(row => row.id)),
    new Set([prior, excluded, system, driveExcluded, revisionExcluded, shareExcluded, slackExcluded, githubExcluded]));
  assert.deepEqual(new Set(current.engagement.inbox({ deviceId: driveOnly }).map(row => row.id)),
    new Set([driveCreated, driveRevised, driveShared, driveRead, gmailExcluded]));
  assert.deepEqual(new Set(current.engagement.inbox({ deviceId: gmailOnly }).map(row => row.id)), new Set([send, headers, notCalendar]));
  assert.deepEqual(current.engagement.inbox({ deviceId: calendarOnly }).map(row => row.id), [stayedUnqueued]);
  assert.ok(current.engagement.inbox().some(row => row.id === desktopOnly));
});

test("reminder deadlines, device sync and once-only firing survive worker restart", t => {
  const f = setup(t);
  const a = f.open();
  const target = "phone-owner";
  a.engagement.settings(target, defaults);
  a.engagement.subscription(target, subscription("phone-owner"));
  const taskId = f.seed(a.db, { deviceId: target });
  const request = { title: "Review the private fixture", at: epoch + 10 * minute, taskId };
  const reminder = a.atomic(() => a.engagement.scheduleReminder(request));
  assert.equal(reminder.deviceId, target);
  assert.equal(a.engagement.scheduleReminder(request).id, reminder.id);
  assert.equal(a.engagement.scheduleReminder({ ...request, title: "Changed fixture" }), null);
  assert.equal(a.engagement.scheduleReminder({ ...request, deviceId: "phone-other" }), null);
  assert.equal(a.engagement.cancelReminder(reminder.id, { deviceId: "phone-other" }), false);
  assert.deepEqual(a.engagement.reminders({ deviceId: target }), [reminder]);
  assert.deepEqual(a.engagement.reminders({ deviceId: "phone-other" }), []);
  assert.deepEqual(a.engagement.tick(), []);
  a.close();

  f.setTime(request.at);
  const b = f.open();
  const c = f.open();
  const [id] = c.engagement.tick();
  assert.ok(id);
  assert.deepEqual(b.engagement.tick(), []);
  assert.deepEqual(b.engagement.reminders(), []);
  const [inbox] = c.engagement.inbox({ deviceId: target });
  assert.equal(inbox.title, request.title);
  assert.equal(inbox.reminderId, reminder.id);
  const [delivery] = b.engagement.dueDeliveries();
  assert.equal(delivery.id, id);
  assert.equal(delivery.notification.body, "A reminder is due.");
  assert.equal(JSON.stringify(delivery.notification).includes(request.title), false);
  assert.equal(c.engagement.settleDelivery({ ...delivery, success: true }), true);

  const later = b.engagement.scheduleReminder({ title: "Upcoming private fixture", at: epoch + 30 * minute, deviceId: target });
  assert.ok(later);
  assert.ok(c.engagement.cancelDevice(target));
  assert.deepEqual(b.engagement.reminders({ deviceId: target }), []);
  f.setTime(later.at);
  assert.deepEqual(c.engagement.tick(), []);
  assert.equal(c.engagement.inbox().length, 1);
});

test("an expiration report cannot discard a newer device subscription", t => {
  const f = setup(t);
  const { db, engagement } = f.open();
  const device = "replaced-phone";
  const old = subscription("old-endpoint");
  const current = subscription("current-endpoint");
  engagement.settings(device, defaults);
  engagement.subscription(device, old);
  const taskId = f.seed(db, { deviceId: device });
  engagement.record({ kind: "completed", taskId, key: "task:old-subscription" });
  const [previous] = engagement.dueDeliveries();
  assert.ok(previous);
  engagement.subscription(device, current);
  assert.equal(engagement.deliveryCurrent(previous), false);
  assert.equal(engagement.expireSubscription(device, old), false);
  assert.deepEqual(engagement.subscription(device), current);
  engagement.record({ kind: "completed", taskId, key: "task:new-subscription" });
  assert.equal(engagement.expireSubscription(device, current), true);
  assert.equal(engagement.subscription(device), null);
  assert.deepEqual(engagement.dueDeliveries(), []);
});

test("the local digest uses the exact selected project and keeps unrelated data out", t => {
  const f = setup(t);
  const { db, engagement } = f.open();
  const one = f.seed(db, { projectId: "project-one" });
  const two = f.seed(db, { projectId: "project-two", state: "blocked", reason: "scope_required" });
  const shared = f.seed(db, { source: "reelmind" });
  const snapshot = engagement.digest({ projectId: "project-one" });
  assert.equal(snapshot.counts.completed, 1);
  assert.equal(snapshot.counts.verified, 1);
  assert.deepEqual(snapshot.evidence.map(item => item.id), [one]);
  assert.equal(JSON.stringify(snapshot).includes(two), false);
  assert.equal(JSON.stringify(snapshot).includes("Private synthetic material"), false);
  assert.deepEqual(engagement.digest({ projectId: null }).evidence.map(item => item.id), [shared]);
  assert.deepEqual(engagement.digest({ source: "reelmind" }).evidence.map(item => item.id), [shared]);
  assert.equal(engagement.digest().counts.completed, 2);
  assert.equal(engagement.digest().counts.blocked, 1);
  assert.equal(engagement.digest({ days: 33 }), null);
});

function seedMorningReceipt(f, db, { source, bindingId = `binding-${source}`, projectId, deviceId, result, revokedAt, teamId, channelId,
  readSource, includeThreadRefs } = {}) {
  let input = { mode: "connection", connection: { service: source, source: readSource, bindingId, teamId, channelId, includeThreadRefs } };
  let kind = "connection-read";
  let scope = "Fixture source read";
  if (source === "calendar") {
    input = { mode: "calendar", calendar: { source: readSource, bindingId, timeMin: "2026-12-04T00:00:00.000Z", timeMax: "2026-12-06T00:00:00.000Z" } };
    kind = "calendar-read";
  } else if (source === "reelmind") {
    input = {};
    kind = "workspace";
    scope = "Isolated ReelMind workspace";
  }
  const decision = source === "reelmind";
  const id = f.seed(db, { source: decision ? "reelmind" : "direct", state: decision ? "blocked" : "completed", projectId, deviceId,
    input, result, reason: decision ? "brief_review_required" : undefined });
  db.prepare("INSERT INTO grants(task_id,kind,scope,granted_at,revoked_at) VALUES (?,?,?,?,?)").run(id, kind, scope, epoch, revokedAt ?? null);
  return id;
}

const morningConnections = ["calendar", "gmail", "slack", "github"].map(id => ({ id, state: "connected", bindingId: `binding-${id}` }));

test("the morning brief isolates project, unassigned and phone receipts and uses the selected local day", t => {
  const f = setup(t);
  const { db, engagement } = f.open();
  const projectId = "project-one";
  const legacy = seedMorningReceipt(f, db, { projectId, source: "calendar", result: { verified: true,
    text: "Read the approved calendar window.\n2026-12-04T13:00:00.000Z to 2026-12-04T14:00:00.000Z · Legacy text" } });
  const options = { projectId, connections: morningConnections, timeZone: "America/Los_Angeles" };
  const before = engagement.morningBrief(options);
  assert.equal(before.sources[0].status, "partial");
  assert.equal(before.sources[0].evidence.taskId, legacy);
  assert.deepEqual(before.calendar, []);

  const gmail = seedMorningReceipt(f, db, { projectId, source: "gmail", result: { verified: true, text: "Private sender and subject" } });
  const unassigned = seedMorningReceipt(f, db, { source: "reelmind" });
  const decision = seedMorningReceipt(f, db, { projectId, source: "reelmind" });
  const foreign = seedMorningReceipt(f, db, { projectId: "project-two", source: "reelmind" });
  const phone = seedMorningReceipt(f, db, { projectId, source: "slack", deviceId: "phone-a" });
  const revoked = seedMorningReceipt(f, db, { projectId, source: "slack", revokedAt: epoch });
  seedMorningReceipt(f, db, { projectId, source: "github" });
  f.setTime(epoch + minute);
  const current = seedMorningReceipt(f, db, { projectId, source: "calendar", result: { verified: false, calendarEvidence: { truncated: true, events: [
    { title: "Tomorrow in Los Angeles", start: "2026-12-05T08:30:00.000Z", end: "2026-12-05T09:00:00.000Z", allDay: false },
    { title: "Evening in Los Angeles", start: "2026-12-05T06:00:00.000Z", end: "2026-12-05T06:30:00.000Z", allDay: false },
    { title: "Earlier", start: "2026-12-04T00:00:00.000Z", end: "2026-12-04T01:00:00.000Z", allDay: false },
    { title: "Morning in Los Angeles", start: "2026-12-04T16:00:00.000Z", end: "2026-12-04T16:30:00.000Z", allDay: false },
    { title: "All day in the saved calendar", start: "2026-12-04", end: "2026-12-05", allDay: true },
  ] } } });

  const result = engagement.morningBrief(options);
  const sources = Object.fromEntries(result.sources.map(row => [row.source, row]));
  assert.equal(result.day, "2026-12-04");
  assert.equal(result.timeZone, "America/Los_Angeles");
  assert.deepEqual(result.calendar.map(event => event.title), ["All day in the saved calendar", "Morning in Los Angeles", "Evening in Los Angeles"]);
  assert.equal(result.calendar.every(event => event.evidence.taskId === current), true);
  assert.deepEqual(sources.calendar.notes, ["calendar_read_was_limited", "all_day_dates_use_calendar_zone"]);
  assert.equal(sources.calendar.lastEvidenceAt, epoch + minute);
  assert.equal(sources.gmail.status, "partial");
  assert.equal(sources.slack.status, "missing");
  assert.equal(sources.github.status, "connector_unavailable");
  assert.equal(sources.github.lastEvidenceAt, null);
  assert.deepEqual(result.followUps.map(card => [card.action, card.evidence.taskId]), [["open_receipt", gmail], ["review", decision]]);
  for (const value of [unassigned, foreign, phone, revoked, "Private sender and subject", "Private synthetic material"]) {
    assert.equal(JSON.stringify(result).includes(value), false);
  }
  assert.deepEqual(engagement.morningBrief({ ...options, projectId: null }).followUps.map(card => card.evidence.taskId), [unassigned]);
  assert.equal(engagement.morningBrief({ ...options, projectId: undefined }), null);
  assert.equal(engagement.morningBrief({ ...options, deviceId: "phone-a" }), null);
  assert.equal(engagement.morningBrief({ ...options, timeZone: "Unknown/Zone" }), null);
});

test("the morning brief uses only opted-in GitHub review evidence from the exact project and live binding", t => {
  const f = setup(t);
  const { db, engagement } = f.open();
  const projectId = randomUUID();
  const anotherId = randomUUID();
  const bindingId = "9".repeat(48);
  const connections = [{ id: "github", state: "connected", bindingId, reviewsEnabled: true }];
  function receipt({ summary, project = projectId, binding = bindingId, repo = "first", includeReviews = true }) {
    const id = f.seed(db, { projectId: project, input: { mode: "connection", connection: { service: "github", owner: "fixture", repo,
      bindingId: binding, includeReviews } }, result: { verified: true, githubReviewEvidence: { items: [{ number: 10, title: summary }] } } });
    db.prepare("INSERT INTO grants(task_id,kind,scope,granted_at) VALUES (?,'connection-read','Fixture review scope',?)").run(id, epoch);
    return id;
  }
  const first = receipt({ summary: "First reviewed change" });
  f.setTime(epoch + minute);
  const second = receipt({ summary: "Second repository", repo: "second" });
  receipt({ summary: "Other project", project: anotherId });
  receipt({ summary: "Previous binding", binding: "8".repeat(48) });
  receipt({ summary: "Legacy issues only", includeReviews: false });
  const brief = engagement.morningBrief({ projectId, connections, timeZone: "UTC" });
  assert.equal(brief.sources.find(row => row.source === "github").status, "ready");
  assert.deepEqual(new Set(brief.followUps.map(row => row.evidence.taskId)), new Set([first, second]));
  for (const snippet of ["Other project", "Previous binding", "Legacy issues only"]) assert.ok(!JSON.stringify(brief).includes(snippet));
  db.prepare("UPDATE grants SET revoked_at=? WHERE task_id=?").run(epoch + minute, second);
  assert.deepEqual(engagement.morningBrief({ projectId, connections }).followUps.map(row => row.evidence.taskId), [first]);
});

test("the morning brief offers exact Gmail reply targets only from the current, fresh, approved project receipt", t => {
  const f = setup(t);
  const { db, engagement } = f.open();
  const projectId = "project-one";
  function receipt({ project = projectId, binding = "binding-gmail", deviceId, includeThreadRefs = true, items, revokedAt = null }) {
    const id = f.seed(db, { projectId: project, deviceId, input: { mode: "connection", connection: { service: "gmail", bindingId: binding,
      includeThreadRefs } }, result: { verified: true, gmailThreads: items } });
    db.prepare("INSERT INTO grants(task_id,kind,scope,granted_at,revoked_at) VALUES (?,'connection-read','Approved inbox headers',?,?)")
      .run(id, epoch, revokedAt);
    return id;
  }
  const origin = receipt({ items: [{ threadId: "thread-one", subject: "Exact saved topic", from: "personal@example.invalid" },
    { threadId: "thread-one", subject: "Duplicate fixture" }, { threadId: "other/thread", subject: "Invalid target" },
    { threadId: "thread-two", subject: "" }] });
  f.setTime(epoch + minute);
  const hidden = [{ threadId: "unrelated-thread", subject: "Unrelated receipt" }];
  receipt({ project: "project-two", items: hidden });
  receipt({ binding: "obsolete-binding", items: hidden });
  receipt({ deviceId: "paired-device", items: hidden });
  receipt({ revokedAt: epoch + minute, items: hidden });
  const options = { projectId, connections: morningConnections, timeZone: "UTC" };
  const cards = engagement.morningBrief(options).followUps;
  assert.deepEqual(cards.map(({ action, title, threadId, evidence }) => [action, title, threadId, evidence.taskId]), [
    ["prepare_reply", "Exact saved topic", "thread-one", origin], ["prepare_reply", "Saved Gmail thread", "thread-two", origin],
  ]);
  assert.doesNotMatch(JSON.stringify(cards), /personal@example|Unrelated receipt|Duplicate fixture|Invalid target/);
  assert.equal(engagement.updateMorningFollowUp(cards[0].id, { ...options, action: "accept" }), null);
  assert.equal(engagement.updateMorningFollowUp(cards[0].id, { ...options, action: "dismiss" }).state, "dismissed");
  assert.deepEqual(engagement.morningBrief(options).followUps.map(row => row.threadId), ["thread-two"]);
  f.setTime(epoch + minute * 1440 * 8);
  assert.equal(engagement.morningBrief(options).followUps[0].action, "open_receipt");
  const newer = receipt({ includeThreadRefs: false, items: hidden });
  const [current] = engagement.morningBrief(options).followUps;
  assert.equal(current.action, "open_receipt");
  assert.equal(current.evidence.taskId, newer);
  assert.equal(current.threadId, undefined);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tasks").get().n, 6);
});

test("the morning brief uses current MCP projections, expires them, and keeps provider threads out of saved follow-up IDs", t => {
  const f = setup(t);
  const projections = new Map();
  const lookedUp = new Set();
  const { db, engagement } = f.open({ googleMcpReceipt(id) { lookedUp.add(id); return projections.get(id) ?? null; } });
  const projectId = "provider-brief";
  const calendarBinding = "a".repeat(48);
  const gmailBinding = "b".repeat(48);
  const connections = [...morningConnections, { id: "calendar", readSource: "mcp", state: "connected", bindingId: calendarBinding },
    { id: "gmail", readSource: "mcp", state: "connected", bindingId: gmailBinding }];
  const options = { projectId, connections, timeZone: "UTC" };
  function calendar(title) {
    return { verified: true, calendarEvidence: { events: [{ title, start: "2026-12-04T13:00:00.000Z", end: "2026-12-04T14:00:00.000Z", allDay: false }] } };
  }
  function gmail(title, threadId) { return { verified: true, gmailThreads: [{ subject: title, threadId }] }; }
  const standardCalendar = seedMorningReceipt(f, db, { source: "calendar", projectId, result: calendar("Standard appointment") });
  const standardGmail = seedMorningReceipt(f, db, { source: "gmail", projectId, includeThreadRefs: true, result: gmail("Standard topic", "standard-thread") });
  f.setTime(epoch + minute);
  const pilotCalendar = seedMorningReceipt(f, db, { source: "calendar", projectId, readSource: "mcp", bindingId: calendarBinding,
    result: calendar("Hidden SQLite appointment") });
  const pilotGmail = seedMorningReceipt(f, db, { source: "gmail", projectId, readSource: "mcp", bindingId: gmailBinding, includeThreadRefs: true,
    result: gmail("Hidden SQLite topic", "hidden-db-thread") });
  const swap = seedMorningReceipt(f, db, { source: "gmail", projectId, readSource: "mcp", bindingId: "binding-gmail", includeThreadRefs: true,
    result: gmail("Hidden cross-source topic", "wrong-source-thread") });
  const revoked = seedMorningReceipt(f, db, { source: "gmail", projectId, readSource: "mcp", bindingId: gmailBinding, includeThreadRefs: true, revokedAt: epoch });
  projections.set(pilotCalendar, { result: calendar("Current MCP appointment"), expiresAt: epoch + 5 * minute });
  projections.set(pilotGmail, { result: { ...gmail("Current MCP topic", "private-provider-thread"), gmailMcpLimited: true }, expiresAt: epoch + 4 * minute });
  const stale = seedMorningReceipt(f, db, { source: "calendar", projectId, readSource: "mcp", bindingId: calendarBinding,
    result: calendar("Hidden expired appointment") });
  projections.set(stale, { result: calendar("Hidden expired projection"), expiresAt: epoch + minute });
  f.setTime(epoch + 2 * minute);
  const emptyLegacy = seedMorningReceipt(f, db, { source: "gmail", projectId, readSource: "mcp", bindingId: gmailBinding, includeThreadRefs: true,
    result: gmail("Hidden newest SQLite topic", "newer-db-thread") });

  const current = engagement.morningBrief(options);
  assert.equal(current.googleMcpExpiresAt, epoch + 4 * minute);
  assert.deepEqual(current.calendar.map(item => [item.title, item.evidence.taskId]), [["Current MCP appointment", pilotCalendar]]);
  assert.ok(current.sources.find(item => item.source === "gmail").notes.includes("gmail_mcp_read_was_limited"));
  const [card] = current.followUps;
  assert.equal(card.title, "Current MCP topic");
  assert.equal(card.threadId, "private-provider-thread");
  assert.match(card.id, /:mcp:0$/);
  assert.doesNotMatch(JSON.stringify(current), /Hidden|hidden-db-thread|wrong-source-thread|newer-db-thread/);
  assert.ok(lookedUp.has(emptyLegacy));
  assert.equal(lookedUp.has(swap) || lookedUp.has(revoked), false);
  assert.equal(engagement.updateMorningFollowUp(card.id, { ...options, action: "dismiss" }).state, "dismissed");
  assert.equal(engagement.morningBrief(options).followUps.length, 0);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM engagement_suggestions").all()), /private-provider-thread|Current MCP topic/);

  f.setTime(epoch + 4 * minute);
  const gmailFallback = engagement.morningBrief(options);
  assert.equal(gmailFallback.googleMcpExpiresAt, epoch + 5 * minute);
  assert.equal(gmailFallback.followUps[0].evidence.taskId, standardGmail);
  assert.match(gmailFallback.followUps[0].id, /:standard-thread$/);
  assert.equal(engagement.updateMorningFollowUp(card.id, { ...options, action: "dismiss" }), null);
  f.setTime(epoch + 5 * minute);
  for (let index = 0; index < 40; index++) {
    seedMorningReceipt(f, db, { source: "calendar", projectId, readSource: "mcp", bindingId: calendarBinding, result: calendar("Hidden receipt") });
  }
  lookedUp.clear();
  const standard = engagement.morningBrief(options);
  assert.equal(standard.googleMcpExpiresAt, undefined);
  assert.deepEqual(standard.calendar.map(item => [item.title, item.evidence.taskId]), [["Standard appointment", standardCalendar]]);
  assert.ok(lookedUp.size <= 64);
  assert.doesNotMatch(JSON.stringify(standard), /Hidden|private-provider-thread/);
  const disconnected = engagement.morningBrief({ ...options, connections: morningConnections });
  assert.deepEqual(disconnected.calendar, standard.calendar);
  assert.deepEqual(disconnected.followUps, standard.followUps);
});

test("morning follow-up actions keep scope, report staleness, and persist without task authority", t => {
  const f = setup(t);
  const first = f.open();
  const projectId = "project-one";
  const id = seedMorningReceipt(f, first.db, { projectId, source: "slack" });
  const options = { projectId, connections: morningConnections };
  const card = first.engagement.morningBrief(options).followUps[0];
  assert.equal(card.evidence.taskId, id);
  assert.equal(first.engagement.updateMorningFollowUp(card.id, { ...options, projectId: null, action: "dismiss" }), null);
  assert.equal(first.engagement.updateMorningFollowUp(card.id, { ...options, deviceId: "phone-a", action: "dismiss" }), null);
  assert.equal(first.engagement.updateMorningFollowUp(card.id, { ...options, action: "accept" }), null);
  assert.equal(first.engagement.updateMorningFollowUp(card.id, { ...options, action: "snooze", until: epoch + minute }).state, "snoozed");
  first.close();

  const second = f.open();
  assert.deepEqual(second.engagement.morningBrief(options).followUps, []);
  f.setTime(epoch + 8 * 1440 * minute);
  const result = second.engagement.morningBrief(options);
  assert.equal(result.followUps[0].id, card.id);
  assert.deepEqual(result.sources.find(row => row.source === "slack"), { source: "slack", status: "stale", lastEvidenceAt: epoch,
    evidence: card.evidence, notes: ["reply_status_unavailable"] });
  const disconnected = { ...options, connections: [] };
  assert.equal(second.engagement.morningBrief(disconnected).sources.find(row => row.source === "slack").status, "connector_unavailable");
  const relinked = { ...options, connections: [{ id: "slack", state: "connected", bindingId: "changed-binding" }] };
  assert.equal(second.engagement.morningBrief(relinked).sources.find(row => row.source === "slack").status, "missing");
  assert.equal(second.engagement.updateMorningFollowUp(card.id, { ...relinked, action: "dismiss" }), null);
  assert.equal(second.engagement.updateMorningFollowUp(card.id, { ...options, action: "dismiss" }).state, "dismissed");
  assert.deepEqual(second.engagement.morningBrief(options).followUps, []);
  assert.equal(second.db.prepare("SELECT count(*) AS n FROM tasks").get().n, 1);
  assert.equal(second.db.prepare("SELECT count(*) AS n FROM grants").get().n, 1);
});

test("the morning brief keeps one eligible Slack receipt per exact channel and workspace", t => {
  const f = setup(t);
  const { db, engagement } = f.open();
  const projectId = "project-one";
  const firstBinding = "binding-slack";
  const secondBinding = "other-slack-binding";
  const seed = fields => seedMorningReceipt(f, db, { source: "slack", projectId, teamId: "TSPACE1", channelId: "CFIRST1", ...fields });
  const superseded = seed();
  f.setTime(epoch + minute);
  const otherChannel = seed({ channelId: "CSECOND" });
  f.setTime(epoch + 2 * minute);
  const otherWorkspace = seed({ teamId: "TSPACE2", bindingId: secondBinding });
  f.setTime(epoch + 3 * minute);
  const latest = seed();
  f.setTime(epoch + 4 * minute);
  const excluded = [seed({ projectId: "other-project" }), seed({ deviceId: "paired-phone" }),
    seed({ revokedAt: epoch + minute }), seed({ bindingId: "old-binding" })];

  const connections = [...morningConnections, { id: "slack", state: "connected", bindingId: secondBinding }];
  const options = { projectId, connections, timeZone: "Asia/Kolkata" };
  const brief = engagement.morningBrief(options);
  const cards = brief.followUps.filter(card => card.source === "slack");
  assert.deepEqual(cards.map(({ title, action, evidence }) => [title, action, evidence.taskId, evidence.taskPath]), [
    ["Review the saved Slack channel receipt · CFIRST1", "open_receipt", latest, `/?task=${latest}#task-detail`],
    ["Review the saved Slack channel receipt · CFIRST1", "open_receipt", otherWorkspace, `/?task=${otherWorkspace}#task-detail`],
    ["Review the saved Slack channel receipt · CSECOND", "open_receipt", otherChannel, `/?task=${otherChannel}#task-detail`],
  ]);
  for (const id of [superseded, ...excluded]) assert.ok(!JSON.stringify(brief).includes(id));
  assert.equal(brief.sources.find(source => source.source === "slack").evidence.taskId, latest);
  assert.equal(engagement.updateMorningFollowUp(cards[0].id, { ...options, timeZone: "Invalid/Zone", action: "dismiss" }), null);
  assert.equal(engagement.updateMorningFollowUp(cards[0].id, { ...options, projectId: "other-project", action: "dismiss" }), null);
  assert.equal(engagement.updateMorningFollowUp(cards[0].id, { ...options, action: "dismiss" }).state, "dismissed");
  assert.deepEqual(engagement.morningBrief(options).followUps.map(card => card.evidence.taskId), [otherWorkspace, otherChannel]);
  assert.equal(engagement.updateMorningFollowUp(cards[1].id, { ...options, action: "snooze", until: epoch + 10 * minute }).state, "snoozed");
  assert.deepEqual(engagement.morningBrief(options).followUps.map(card => card.evidence.taskId), [otherChannel]);
  f.setTime(epoch + 10 * minute);
  const rebound = { ...options, connections: connections.filter(row => row.bindingId !== firstBinding) };
  assert.deepEqual(engagement.morningBrief(rebound).followUps.map(card => card.evidence.taskId), [otherWorkspace]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tasks").get().n, 8);
  assert.equal(db.prepare("SELECT count(*) AS n FROM grants").get().n, 8);
});

test("one unavailable connection leaves other approved morning evidence and follow-ups usable", t => {
  const f = setup(t);
  const { db, engagement } = f.open();
  const projectId = "project-one";
  const gmail = seedMorningReceipt(f, db, { projectId, source: "gmail" });
  const slack = seedMorningReceipt(f, db, { projectId, source: "slack", teamId: "TSPACE1", channelId: "CFIRST1" });
  const decision = seedMorningReceipt(f, db, { projectId, source: "reelmind" });
  const unavailable = () => { throw new Error("Private connector status detail"); };
  let failed = "slack";
  const connections = createConnections({ google: {
    hasDesignation: unavailable,
    status(id) {
      if (id === failed) unavailable();
      return id === "gmail" ? { status: "connected", bindingId: "binding-gmail" } : { status: "google_setup" };
    },
  }, slack: { list() {
    if (failed === "slack") unavailable();
    return [{ status: "connected", bindingId: "binding-slack", teamId: "TSPACE1", channelId: "CFIRST1" }];
  } } });
  for (const [failedSource, healthy] of [["slack", gmail], ["gmail", slack]]) {
    failed = failedSource;
    const rows = connections.status();
    assert.equal(rows.find(row => row.id === failed).state, "attention");
    assert.ok(!JSON.stringify(rows).includes("Private connector status detail"));
    const options = { projectId, connections: rows };
    const brief = engagement.morningBrief(options);
    assert.equal(brief.sources.find(row => row.source === failed).status, "connector_unavailable");
    assert.deepEqual(new Set(brief.followUps.map(card => card.evidence.taskId)), new Set([healthy, decision]));
    const card = brief.followUps.find(row => row.evidence.taskId === healthy);
    assert.equal(engagement.updateMorningFollowUp(card.id, { ...options, action: "snooze", until: epoch + minute }).state, "snoozed");
  }
});

test("Today records one Google reauthorization alert per binding, preserves it across restarts, and clears only a confirmed recovery or removal", t => {
  const f = setup(t);
  const first = f.open();
  const projectId = "project-one";
  const slack = seedMorningReceipt(f, first.db, { projectId, source: "slack", teamId: "TSPACE1", channelId: "CFIRST1" });
  const gmailBinding = "a".repeat(48);
  const replacementBinding = "b".repeat(48);
  const contactsBinding = "c".repeat(48);
  const calendarBinding = "d".repeat(48);
  const rejected = (code, id) => Object.defineProperty({ status: code, email: "private-owner@example.invalid" }, "reauthorizationBindingId", { value: id });
  let gmail = rejected("google_reconnect", gmailBinding);
  let contacts = rejected("google_reconnect", contactsBinding);
  let calendar = rejected("calendar_reconnect", calendarBinding);
  const connections = createConnections({ google: { status(id) {
    if (id === "gmail") return gmail;
    if (id === "contacts") return contacts;
    return { status: "google_setup" };
  } }, calendar: { status: () => calendar }, slack: { list() {
    return [{ status: "connected", bindingId: "binding-slack", teamId: "TSPACE1", channelId: "CFIRST1" }];
  } } });
  const getBrief = ({ engagement }, options = {}) => engagement.morningBrief({ projectId, connections: connections.status(), timeZone: "UTC", ...options });
  const publicRows = JSON.parse(JSON.stringify(connections.status()));
  const publicGmail = publicRows.find(row => row.id === "gmail");
  assert.equal(publicGmail.stateLabel, "Reconnect required");
  assert.equal(Object.hasOwn(publicGmail, "reauthorizationBindingId"), false);
  assert.equal(Object.hasOwn(publicGmail, "bindingId"), false);
  assert.doesNotMatch(JSON.stringify(publicRows), /private-owner|aaaaaaa|ccccccc|ddddddd/);

  const original = getBrief(first);
  const alerts = Object.fromEntries(original.connectionAttention.map(item => [item.service, item]));
  assert.deepEqual(Object.keys(alerts), ["calendar", "gmail", "contacts"]);
  assert.deepEqual(alerts.gmail, { service: "gmail", id: alerts.gmail.id, title: "Reconnect Gmail", firstSeenAt: epoch });
  assert.equal(original.sources.find(row => row.source === "gmail").status, "connector_reauthorization");
  assert.deepEqual(original.sources.find(row => row.source === "calendar").notes, ["reauthorization_required"]);
  assert.deepEqual(original.followUps.map(card => card.evidence.taskId), [slack]);
  assert.equal(first.db.prepare("SELECT count(*) AS count FROM engagement_connection_attention").get().count, 3);
  assert.equal(first.db.prepare("SELECT count(*) AS count FROM engagement_events").get().count, 0);
  assert.equal(getBrief(first, { deviceId: "phone-a" }), null);
  assert.deepEqual(first.engagement.inbox({ deviceId: "phone-a" }), []);
  assert.ok(!JSON.stringify(original).includes(gmailBinding));

  f.setTime(epoch + minute);
  assert.deepEqual(getBrief(first, { projectId: "project-two" }).connectionAttention, original.connectionAttention);
  first.close();
  const second = f.open();
  assert.deepEqual(getBrief(second).connectionAttention, original.connectionAttention);

  gmail = { status: "google_unavailable" };
  calendar = undefined;
  const unavailable = getBrief(second);
  assert.deepEqual(unavailable.connectionAttention, [alerts.contacts]);
  assert.equal(unavailable.sources.find(row => row.source === "gmail").status, "connector_unavailable");
  assert.equal(second.db.prepare("SELECT count(*) AS count FROM engagement_connection_attention").get().count, 3);

  gmail = rejected("google_reconnect", gmailBinding);
  assert.deepEqual(getBrief(second).connectionAttention.find(item => item.service === "gmail"), alerts.gmail);
  gmail = { status: "connected", bindingId: replacementBinding };
  contacts = { status: "google_setup" };
  calendar = { status: "calendar_setup" };
  assert.deepEqual(getBrief(second).connectionAttention, []);
  assert.equal(second.db.prepare("SELECT count(*) AS count FROM engagement_connection_attention").get().count, 0);

  gmail = rejected("google_reconnect", replacementBinding);
  const [later] = getBrief(second).connectionAttention;
  assert.equal(later.firstSeenAt, epoch + minute);
  assert.notEqual(later.id, alerts.gmail.id);
  assert.deepEqual(getBrief(second).connectionAttention, [later]);
});

test("daily and weekly device digests use calendar periods, dedupe across restarts and keep previews generic", t => {
  const f = setup(t);
  const a = f.open();
  const primary = "digest-phone";
  const secondary = "separate-phone";
  const sundayMorning = Date.UTC(2026, 11, 6, 3, 30);
  const mondayMorning = Date.UTC(2026, 11, 7, 3, 30);
  f.setTime(sundayMorning - minute);
  assert.equal(a.engagement.digestSchedule(primary).daily, false);
  assert.equal(a.engagement.digestSchedule(primary, { daily: true, weekly: true, time: "25:00" }), null);
  assert.equal(a.engagement.digestSchedule(primary, { daily: true, weekly: true, time: "09:00", timeZone: "Neverland/example" }), null);
  const setting = { daily: true, weekly: true, time: "09:00", timeZone: "Asia/Kolkata" };
  assert.equal(a.engagement.digestSchedule(primary, setting).time, "09:00");
  assert.deepEqual(a.engagement.tick(), []);
  assert.equal(a.engagement.record({ kind: "digest", deviceId: primary, key: "not-authorized" }), null);

  f.setTime(sundayMorning);
  assert.equal(a.engagement.tick().length, 1);
  a.engagement.subscription(primary, subscription("activity-digests"));
  a.engagement.settings(primary, { ...defaults, kinds: ["digest"], quietStart: "00:00", quietEnd: "00:00" });

  // By the device clock these events are still on Sunday.
  f.setTime(Date.UTC(2026, 11, 6, 18, 25));
  const finished = f.seed(a.db, { deviceId: primary });
  const attention = f.seed(a.db, { deviceId: primary, state: "blocked", reason: "scope_required" });
  a.engagement.record({ kind: "paused", taskId: finished, key: "fixture:paused" });
  a.engagement.record({ kind: "completed", taskId: finished, key: "fixture:completed" });
  a.engagement.record({ kind: "blocked", taskId: attention, key: "fixture:blocked" });
  a.engagement.record({ kind: "completed", taskId: f.seed(a.db, { deviceId: secondary }), key: "fixture:other-phone" });
  a.engagement.record({ kind: "completed", taskId: f.seed(a.db), key: "fixture:mac-only" });
  const reminder = a.engagement.scheduleReminder({ title: "Private fixture reminder", at: Date.UTC(2026, 11, 6, 18, 27), deviceId: primary });
  assert.ok(reminder);
  f.setTime(reminder.at);
  assert.equal(a.engagement.tick().length, 1);

  f.setTime(mondayMorning - minute);
  a.engagement.record({ kind: "completed", taskId: f.seed(a.db, { deviceId: primary }), key: "fixture:monday" });
  assert.deepEqual(a.engagement.tick(), []);
  a.close();

  f.setTime(mondayMorning);
  const b = f.open();
  const c = f.open();
  assert.equal(b.engagement.tick().length, 2);
  assert.deepEqual(c.engagement.tick(), []);
  const digests = c.engagement.inbox({ deviceId: primary }).filter(item => item.kind === "digest");
  const [week, day] = digests;
  const counts = { completed: 1, attention: 1, cancelled: 0, reminders: 1 };
  assert.deepEqual(week.digest, { frequency: "weekly", start: "2026-11-30", end: "2026-12-06", counts, suggestionCount: 1 });
  assert.deepEqual(day.digest, { frequency: "daily", start: "2026-12-06", end: "2026-12-06", counts, suggestionCount: 1 });
  assert.equal(day.taskPath, null);
  assert.equal(JSON.stringify(digests).includes("Private fixture reminder"), false);
  assert.equal(c.engagement.inbox({ deviceId: secondary }).some(item => item.kind === "digest"), false);
  const deliveries = b.engagement.dueDeliveries();
  assert.equal(deliveries.length, 2);
  for (const { notification } of deliveries) {
    assert.equal(notification.body, "Your activity digest is ready.");
    assert.equal(notification.digest, undefined);
    assert.equal(notification.taskId, undefined);
  }
  c.engagement.cancelDevice(primary);
  assert.equal(b.engagement.digestSchedule(primary).daily, false);
  assert.deepEqual(b.engagement.dueDeliveries(), []);
  f.setTime(mondayMorning + 24 * 60 * minute);
  assert.deepEqual(b.engagement.tick(), []);
});

test("evidence links, dismissal, snooze and acceptance do not enqueue work or grant access", t => {
  const f = setup(t);
  const a = f.open();
  const first = f.seed(a.db, { state: "blocked", reason: "account_setup" });
  const operations = { version: 1, operation: { path: "fixture.txt", content: "Checked fixture text", check: "text" } };
  const work = { input: { mode: "workspace" }, result: { verified: true, plan: operations } };
  const isolated = id => a.db.prepare("INSERT INTO grants(task_id,kind,scope,granted_at) VALUES (?,?,?,?)")
    .run(id, "workspace", "Isolated task workspace", epoch);
  const second = f.seed(a.db, work);
  isolated(second);
  f.setTime(epoch + minute);
  const third = f.seed(a.db, work);
  isolated(third);
  isolated(f.seed(a.db, { ...work, input: { ...work.input, attachments: [{ name: "private.md", text: "Private source" }] } }));

  const cards = a.engagement.suggestions();
  const blocker = cards.find(card => card.kind === "blocker");
  const repeated = cards.find(card => card.kind === "workflow");
  assert.deepEqual(blocker.evidence.map(row => row.taskId), [first]);
  assert.deepEqual(repeated.evidence.map(row => row.taskId), [third, second]);
  assert.equal(JSON.stringify(cards).includes(operations.operation.content), false);
  assert.equal(a.engagement.updateSuggestion(repeated.id, { action: "dismiss" }).state, "dismissed");
  assert.equal(a.engagement.updateSuggestion(blocker.id, { action: "snooze", until: epoch + 5 * minute }).state, "snoozed");
  assert.deepEqual(a.engagement.suggestions(), []);
  a.close();

  f.setTime(epoch + 6 * minute);
  const b = f.open();
  assert.deepEqual(b.engagement.suggestions().map(card => card.id), [blocker.id]);
  assert.equal(b.engagement.updateSuggestion(blocker.id, { action: "accept" }).state, "accepted");
  assert.deepEqual(b.engagement.suggestions(), []);
  assert.equal(b.db.prepare("SELECT count(*) AS n FROM tasks").get().n, 4);
  assert.equal(b.db.prepare("SELECT count(*) AS n FROM grants").get().n, 3);
});

test("device suggestions use only owned task evidence and independent dismissal and snooze keys", t => {
  const f = setup(t);
  const a = f.open();
  const first = "suggestion-phone-one";
  const second = "suggestion-phone-two";
  const blocker = phone => f.seed(a.db, { deviceId: phone, state: "blocked", reason: "scope_required" });
  const firstBlocker = blocker(first);
  const secondBlocker = blocker(second);
  const desktopBlocker = blocker();
  const plan = { version: 1, operation: { path: "fixture.txt", content: "Harmless checked output", check: "text" } };
  function repeated(deviceId) {
    const id = f.seed(a.db, { deviceId, input: { mode: "workspace" }, result: { verified: true, plan } });
    a.db.prepare("INSERT INTO grants(task_id,kind,scope,granted_at) VALUES (?,?,?,?)")
      .run(id, "workspace", "Isolated task workspace", epoch);
    return id;
  }
  const firstRecipe = repeated(first);
  const secondRecipe = repeated(second);
  assert.equal(a.engagement.suggestions({ deviceId: first }).some(item => item.kind === "workflow"), false);
  const firstDuplicate = repeated(first);
  const secondDuplicate = repeated(second);
  const firstCards = a.engagement.suggestions({ deviceId: first });
  const secondCards = a.engagement.suggestions({ deviceId: second });
  const global = a.engagement.suggestions({ limit: 100 });
  const recipe = (suggestions) => suggestions.find(item => item.kind === "workflow");
  assert.deepEqual(new Set(firstCards.flatMap(item => item.evidence.map(({ taskId }) => taskId))), new Set([firstBlocker, firstRecipe, firstDuplicate]));
  assert.deepEqual(new Set(secondCards.flatMap(item => item.evidence.map(({ taskId }) => taskId))), new Set([secondBlocker, secondRecipe, secondDuplicate]));
  assert.equal(global.some(item => item.evidence.some(row => row.taskId === desktopBlocker)), true);
  assert.equal(firstCards.some(item => item.evidence.some(row => "taskPath" in row)), false);
  assert.equal(JSON.stringify(firstCards).includes(plan.operation.content), false);
  assert.equal(new Set([recipe(firstCards).id, recipe(secondCards).id, recipe(global).id]).size, 3);
  assert.deepEqual(a.engagement.suggestions({ deviceId: null }), []);
  assert.equal(a.engagement.updateSuggestion(recipe(global).id, { deviceId: first, action: "dismiss" }), null);
  assert.equal(a.engagement.updateSuggestion(recipe(firstCards).id, { deviceId: second, action: "dismiss" }), null);
  assert.equal(a.engagement.updateSuggestion(recipe(firstCards).id, { action: "dismiss" }), null);
  assert.equal(a.atomic(() => a.engagement.updateSuggestion(recipe(firstCards).id, { deviceId: first, action: "dismiss" })).state, "dismissed");
  assert.equal(a.engagement.updateSuggestion(recipe(secondCards).id, { deviceId: second, action: "snooze", until: epoch + minute }).state, "snoozed");
  a.close();

  const b = f.open();
  assert.equal(recipe(b.engagement.suggestions({ deviceId: first })), undefined);
  assert.equal(recipe(b.engagement.suggestions({ deviceId: second })), undefined);
  assert.equal(recipe(b.engagement.suggestions({ limit: 100 })).id, recipe(global).id);
  f.setTime(epoch + minute);
  assert.equal(recipe(b.engagement.suggestions({ deviceId: second })).id, recipe(secondCards).id);
  assert.equal(b.db.prepare("SELECT count(*) AS n FROM tasks").get().n, 7);
  assert.equal(b.db.prepare("SELECT count(*) AS n FROM grants").get().n, 4);
});

test("a verified workflow suggestion adds one private Inbox event and a revocable opt-in push", t => {
  const f = setup(t);
  const db = f.open();
  const phone = "suggestions-target-phone";
  const other = "other-suggestions-phone";
  for (const device of [phone, other]) {
    db.engagement.subscription(device, subscription(device));
    db.engagement.settings(device, { ...defaults, kinds: ["suggestion"], sources: ["files"] });
  }
  assert.ok(db.engagement.digestSchedule(phone, { daily: true, weekly: false, time: "09:00", timeZone: "UTC" }));
  const plan = { version: 1, operation: { path: "repeat.md", content: "Private repeated plan", check: "text" } };
  function checked(target) {
    const id = f.seed(db.db, { deviceId: target, input: { mode: "workspace" }, result: { verified: true, plan } });
    db.db.prepare("INSERT INTO grants(task_id,kind,scope,granted_at) VALUES (?,?,?,?)")
      .run(id, "workspace", "Isolated task workspace", epoch);
    return id;
  }
  assert.equal(db.engagement.recordWorkflowSuggestion(checked(phone)), null);
  assert.equal(db.engagement.recordWorkflowSuggestion(checked(other)), null);
  f.setTime(epoch + minute);
  const repeated = checked(phone);
  assert.ok(db.engagement.record({ kind: "completed", taskId: repeated }));
  const eventId = db.engagement.recordWorkflowSuggestion(repeated);
  assert.ok(eventId);
  assert.equal(db.engagement.recordWorkflowSuggestion(repeated), eventId);
  f.setTime(epoch + 2 * minute);
  assert.equal(db.engagement.recordWorkflowSuggestion(checked(phone)), null);
  assert.equal(db.engagement.inbox({ deviceId: phone }).filter(item => item.kind === "suggestion").length, 1);
  assert.deepEqual(db.engagement.inbox({ deviceId: other }), []);
  const [delivery] = db.engagement.dueDeliveries();
  assert.equal(delivery.id, eventId);
  assert.equal(delivery.deviceId, phone);
  assert.deepEqual(delivery.notification, { id: eventId, title: "Personal Agent", body: "A suggestion is ready to review.",
    tag: "personal-agent-" + eventId });
  const [suggestion] = db.engagement.suggestions({ deviceId: phone });
  assert.equal(db.engagement.updateSuggestion(suggestion.id, { deviceId: phone, action: "dismiss" }).state, "dismissed");
  assert.equal(db.engagement.deliveryCurrent(delivery), false);
  assert.equal(db.db.prepare("SELECT aborted_at FROM engagement_deliveries WHERE id=?").get(eventId).aborted_at, epoch + 2 * minute);
  db.close();

  const restarted = f.open();
  assert.equal(restarted.engagement.recordWorkflowSuggestion(repeated), null);
  assert.equal(restarted.engagement.inbox({ deviceId: phone }).length, 2);
  assert.deepEqual(restarted.engagement.dueDeliveries(), []);
  f.setTime(epoch + 25 * 60 * minute);
  assert.equal(restarted.engagement.tick().length, 1);
  const digest = restarted.engagement.inbox({ deviceId: phone }).find(item => item.kind === "digest");
  assert.deepEqual(digest.digest.counts, { completed: 1, attention: 0, cancelled: 0, reminders: 0 });
});
