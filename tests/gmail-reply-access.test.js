import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createGmailReplyAccess } from "../src/gmail-reply-access.js";
import { googleReadScope } from "../src/google-connections.js";

const pilotBinding = "a".repeat(48);
const standardBinding = "b".repeat(48);
const sendBinding = "c".repeat(48);
const threadId = "approved-thread";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE mobile_devices(id TEXT PRIMARY KEY);
    CREATE TABLE tasks(id TEXT PRIMARY KEY, input TEXT, updated_at INTEGER, source TEXT, state TEXT, result TEXT);
    CREATE TABLE grants(task_id TEXT PRIMARY KEY, kind TEXT, scope TEXT, revoked_at INTEGER);
  `);
  const deviceId = randomUUID();
  const otherDevice = randomUUID();
  const devices = new Set([deviceId, otherDevice]);
  for (const id of devices) db.prepare("INSERT INTO mobile_devices(id) VALUES (?)").run(id);
  let clock = 1_800_000_000_000;
  const permitted = new Map();
  const checks = [];
  const stopped = [];
  let receiptUnavailable = false;
  const settings = {
    now: () => clock,
    atomic(work) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    isDeviceActive: id => devices.has(id),
    gmailMcpReplySourceCurrent(target) {
      checks.push(target);
      if (receiptUnavailable) throw new Error("private provider issue");
      assert.deepEqual(Object.keys(target).sort(), ["readAt", "readBindingId", "sourceTaskId", "threadId"]);
      const grant = permitted.get(target.sourceTaskId);
      return !!grant && target.readBindingId === grant.readBindingId && target.readAt === grant.readAt && target.threadId === grant.threadId;
    },
    stopTask(id) { stopped.push(id); db.prepare("UPDATE grants SET revoked_at=? WHERE task_id=?").run(clock, id); },
  };
  const access = createGmailReplyAccess(db, settings);

  function source({ mcp = true, includeRefs = true, mobileDeviceId, savedRefs = !mcp } = {}) {
    const id = randomUUID();
    const readBindingId = mcp ? pilotBinding : standardBinding;
    const connection = { service: "gmail", bindingId: readBindingId, ...(mcp ? { source: "mcp" } : {}), includeThreadRefs: includeRefs };
    const result = { verified: false, ...(savedRefs ? { gmailThreads: [{ threadId }] } : {}) };
    db.prepare("INSERT INTO tasks VALUES (?,?,?,'direct','completed',?)")
      .run(id, JSON.stringify({ mode: "connection", mobileDeviceId, connection }), clock, JSON.stringify(result));
    db.prepare("INSERT INTO grants VALUES (?,'connection-read',?,NULL)").run(id, googleReadScope(connection));
    return { deviceId, sourceTaskId: id, readBindingId, readAt: clock, threadId, bindingId: sendBinding, actor: "owner@example.test",
      to: "reviewed-recipient@example.test", subject: "Re: private approved subject", expiresAt: clock + 60_000 };
  }

  function pending(target, state = "queued") {
    const id = randomUUID();
    db.prepare("INSERT INTO tasks VALUES (?,?,?,'direct',?,NULL)").run(id, JSON.stringify({ mode: "external-action",
      mobileDeviceId: target.deviceId, gmailReplyAccessId: target.id, action: { operation: "gmail.send" } }), clock, state);
    db.prepare("INSERT INTO grants VALUES (?,'external-action','Reviewed effect',NULL)").run(id);
    return id;
  }

  return { access, source, pending, deviceId, otherDevice, permitted, checks, stopped, db,
    advance(ms) { clock += ms; }, forgetDevice(id) { devices.delete(id); }, unavailable() { receiptUnavailable = true; },
    restart(options) { return createGmailReplyAccess(db, { ...settings, ...options }); },
    stored() { return db.prepare("SELECT * FROM gmail_reply_access ORDER BY id").all(); } };
}

function send(target, changes) {
  return { mode: "external-action", mobileDeviceId: target.deviceId, gmailReplyAccessId: target.id, action: {
    operation: "gmail.send", bindingId: target.bindingId, actor: target.actor, replyThreadId: target.threadId,
    subject: target.subject, to: [target.to], cc: [], bcc: [], ...changes,
  } };
}

test("MCP Gmail reply targets use an exact current in-memory receipt and remain transient", t => {
  const f = fixture(t);
  const mcp = f.source();
  const sameThreadDifferentSource = f.source();
  assert.equal(f.access.grant(mcp), null);
  f.permitted.set(mcp.sourceTaskId, mcp);
  assert.equal(f.access.grant(sameThreadDifferentSource), null);
  assert.equal(f.access.grant({ ...mcp, threadId: "wrong-thread" }), null);
  assert.equal(f.access.grant({ ...mcp, readBindingId: standardBinding }), null);
  assert.equal(f.access.grant({ ...mcp, readAt: mcp.readAt - 1 }), null);
  const target = f.access.grant(mcp);
  assert.ok(target);
  assert.ok(Object.isFrozen(target));
  assert.deepEqual(f.access.grant(mcp), target);
  assert.deepEqual(f.access.get(target.id, f.deviceId), target);
  assert.equal(f.access.get(target.id, f.otherDevice), null);
  assert.deepEqual(f.access.listForDevice(f.otherDevice), []);
  assert.deepEqual(f.access.listForDevice(f.deviceId), [target]);
  assert.deepEqual(f.access.listForSource(mcp.sourceTaskId), [target]);
  assert.equal(f.access.guard(send(target)), true);
  assert.equal(f.access.guard(send(target, { to: ["other@example.test"] })), false);
  assert.equal(f.access.guard(send(target, { replyThreadId: "other-thread" })), false);
  assert.deepEqual(f.stored(), []);
  assert.equal(f.restart().get(target.id, f.deviceId), null);
  assert.deepEqual(f.restart().listForSource(mcp.sourceTaskId), []);
});

test("current MCP reply authority fails closed after source replacement, read revocation, device revoke and expiry", t => {
  const f = fixture(t);
  const mcp = f.source();
  f.permitted.set(mcp.sourceTaskId, mcp);
  const target = f.access.grant(mcp);
  const queued = f.pending(target);
  const sent = f.pending(target, "completed");
  f.permitted.set(mcp.sourceTaskId, { ...mcp, readBindingId: standardBinding });
  assert.equal(f.access.guard(send(target)), false);
  assert.deepEqual(f.access.listForDevice(f.deviceId), []);
  assert.equal(f.access.grant(mcp), null);
  f.permitted.set(mcp.sourceTaskId, mcp);
  f.db.prepare("UPDATE grants SET revoked_at=? WHERE task_id=?").run(mcp.readAt, mcp.sourceTaskId);
  assert.equal(f.access.get(target.id, f.deviceId), null);
  assert.equal(f.access.revokeSource(mcp.sourceTaskId), 1);
  assert.equal(f.access.revokeSource(mcp.sourceTaskId), 0);
  assert.deepEqual(f.stopped, [queued]);
  assert.equal(f.db.prepare("SELECT revoked_at FROM grants WHERE task_id=?").get(sent).revoked_at, null);

  const expiring = f.source();
  f.permitted.set(expiring.sourceTaskId, expiring);
  const expiringTarget = f.access.grant(expiring);
  const expiryPending = f.pending(expiringTarget, "running");
  f.advance(60_000);
  assert.equal(f.access.guard(send(expiringTarget)), false);
  assert.equal(f.access.expire(), 1);
  assert.deepEqual(f.stopped, [queued, expiryPending]);

  const deviceSource = f.source();
  f.permitted.set(deviceSource.sourceTaskId, deviceSource);
  const deviceTarget = f.access.grant(deviceSource);
  const secondDeviceTarget = f.access.grant({ ...deviceSource, deviceId: f.otherDevice });
  const devicePending = f.pending(deviceTarget, "blocked");
  f.forgetDevice(f.deviceId);
  assert.equal(f.access.guard(send(deviceTarget)), false);
  assert.equal(f.access.revokeDevice(f.deviceId), 1);
  assert.deepEqual(f.stopped, [queued, expiryPending, devicePending]);
  assert.equal(f.access.guard(send(secondDeviceTarget)), true);
  assert.equal(f.access.revoke(expiring.sourceTaskId, secondDeviceTarget.id), false);
  assert.equal(f.access.revoke(deviceSource.sourceTaskId, secondDeviceTarget.id), true);
  assert.equal(f.access.guard(send(secondDeviceTarget)), false);
});

test("standard Gmail retains durable exact reply targets while historical MCP copies cannot authorize delivery", t => {
  const f = fixture(t);
  const good = f.source({ mcp: false });
  const target = f.access.grant(good);
  assert.deepEqual(f.checks, []);
  assert.deepEqual(f.restart().get(target.id, f.deviceId), target);
  assert.equal(f.restart().guard(send(target)), true);

  const historical = f.source({ savedRefs: true });
  const oldId = randomUUID();
  f.db.prepare(`INSERT INTO gmail_reply_access(id,deviceId,sourceTaskId,readBindingId,readAt,threadId,bindingId,actor,"to",subject,expiresAt)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(oldId, historical.deviceId, historical.sourceTaskId, historical.readBindingId,
    historical.readAt, historical.threadId, historical.bindingId, historical.actor, historical.to, historical.subject, historical.expiresAt);
  assert.equal(f.access.grant(historical), null);
  f.permitted.set(historical.sourceTaskId, historical);
  assert.equal(f.access.get(oldId, f.deviceId), null);
  assert.deepEqual(f.access.listForDevice(f.deviceId), [target]);
  assert.equal(f.stored().length, 2);
  assert.equal(f.access.revokeSource(historical.sourceTaskId), 1);
  assert.equal(f.stored().length, 1);
  assert.deepEqual(f.access.get(target.id, f.deviceId), target);
});

test("unavailable sealed Gmail receipt, mismatched grant scope and unapproved thread references cannot make a target", t => {
  const f = fixture(t);
  const off = f.source({ includeRefs: false });
  const mobile = f.source({ mobileDeviceId: f.deviceId });
  const wrongScope = f.source();
  for (const source of [off, mobile, wrongScope]) f.permitted.set(source.sourceTaskId, source);
  f.db.prepare("UPDATE grants SET scope=? WHERE task_id=?").run("Wrong scope", wrongScope.sourceTaskId);
  for (const source of [off, mobile, wrongScope]) assert.equal(f.access.grant(source), null);
  assert.deepEqual(f.checks, []);

  const mcp = f.source();
  f.permitted.set(mcp.sourceTaskId, mcp);
  const access = f.access.grant(mcp);
  assert.equal(f.restart({ gmailMcpReplySourceCurrent: undefined }).grant(mcp), null);
  f.unavailable();
  assert.equal(f.access.guard(send(access)), false);
  assert.equal(f.access.grant(mcp), null);
  assert.deepEqual(f.stored(), []);
});
