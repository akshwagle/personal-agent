import { randomUUID } from "node:crypto";
import { googleReadScope } from "./google-connections.js";
import { gmailEnvelope } from "./gmail-writer.js";
import { safeText } from "./workspace.js";

const maximumAge = 24 * 60 * 60_000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const binding = /^[a-f0-9]{48}$/;
const thread = /^[A-Za-z0-9_-]{1,100}$/;
const fields = ["deviceId", "sourceTaskId", "readBindingId", "readAt", "threadId", "bindingId", "actor", "to", "subject", "expiresAt"];
const sourceScope = googleReadScope({ service: "gmail", includeThreadRefs: true });
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

export function createGmailReplyAccess(db, { now = Date.now, atomic, afterCommit = change => change(),
  isDeviceActive, stopTask, removePreviews = () => {}, gmailMcpReplySourceCurrent = () => false }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gmail_reply_access (
      id TEXT PRIMARY KEY, deviceId TEXT NOT NULL REFERENCES mobile_devices(id), sourceTaskId TEXT NOT NULL REFERENCES tasks(id),
      readBindingId TEXT NOT NULL, readAt INTEGER NOT NULL, threadId TEXT NOT NULL, bindingId TEXT NOT NULL,
      actor TEXT NOT NULL, "to" TEXT NOT NULL, subject TEXT NOT NULL, expiresAt INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gmail_reply_access_source ON gmail_reply_access(sourceTaskId,expiresAt);
    CREATE INDEX IF NOT EXISTS gmail_reply_access_device ON gmail_reply_access(deviceId,expiresAt);
    CREATE INDEX IF NOT EXISTS gmail_reply_access_expiry ON gmail_reply_access(expiresAt);
  `);
  const transact = work => db.isTransaction ? work() : atomic(work);
  const source = db.prepare(`SELECT json_extract(t.input,'$.connection.source') AS read_source FROM tasks t JOIN grants g ON g.task_id=t.id
    WHERE t.id=? AND t.updated_at=? AND t.source='direct' AND t.state='completed'
    AND g.kind='connection-read' AND g.revoked_at IS NULL
    AND json_extract(t.input,'$.mobileDeviceId') IS NULL AND json_extract(t.input,'$.mode')='connection'
    AND json_extract(t.input,'$.connection.service')='gmail' AND json_type(t.input,'$.connection.includeThreadRefs')='true'
    AND json_extract(t.input,'$.connection.bindingId')=? AND json_type(t.result,'$.verified') IN ('true','false')
    AND ((json_extract(t.input,'$.connection.source')='mcp' AND g.scope=?) OR
      (json_extract(t.input,'$.connection.source') IS NULL AND g.scope=?
        AND json_type(t.result,'$.gmailThreads')='array' AND EXISTS (
          SELECT 1 FROM json_each(t.result,'$.gmailThreads') row
          WHERE json_extract(CASE WHEN row.type='object' THEN row.value END,'$.threadId')=?
        )))`);
  const read = db.prepare("SELECT * FROM gmail_reply_access WHERE id=? AND deviceId=? AND expiresAt>?");
  const byDevice = db.prepare("SELECT * FROM gmail_reply_access WHERE deviceId=? AND expiresAt>? ORDER BY expiresAt,id");
  const bySource = db.prepare("SELECT * FROM gmail_reply_access WHERE sourceTaskId=? AND expiresAt>? ORDER BY expiresAt,id");
  const matching = db.prepare(`SELECT * FROM gmail_reply_access WHERE sourceTaskId=? AND deviceId=? AND readBindingId=? AND readAt=?
    AND threadId=? AND bindingId=? AND actor=? AND "to"=? AND subject=? AND expiresAt>? LIMIT 1`);
  const insert = db.prepare(`INSERT INTO gmail_reply_access(id,deviceId,sourceTaskId,readBindingId,readAt,threadId,bindingId,actor,"to",subject,expiresAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  const remove = db.prepare("DELETE FROM gmail_reply_access WHERE sourceTaskId=? AND id=? RETURNING id,deviceId");
  const removeDevice = db.prepare("DELETE FROM gmail_reply_access WHERE deviceId=? RETURNING id,deviceId");
  const removeSource = db.prepare("DELETE FROM gmail_reply_access WHERE sourceTaskId=? RETURNING id,deviceId");
  const removeExpired = db.prepare("DELETE FROM gmail_reply_access WHERE expiresAt<=? RETURNING id,deviceId");
  const pending = db.prepare(`SELECT t.id FROM tasks t JOIN grants g ON g.task_id=t.id AND g.revoked_at IS NULL
    WHERE t.state IN ('queued','running','blocked') AND json_extract(t.input,'$.mode')='external-action'
    AND json_extract(t.input,'$.action.operation')='gmail.send' AND json_extract(t.input,'$.mobileDeviceId')=?
    AND json_extract(t.input,'$.gmailReplyAccessId')=?`);
  const mcpTargets = new Map();

  function sourceKind({ sourceTaskId, readBindingId, readAt, threadId }, expected) {
    const mcpScope = googleReadScope({ service: "gmail", source: "mcp", bindingId: readBindingId, includeThreadRefs: true });
    const receipt = source.get(sourceTaskId, readAt, readBindingId, mcpScope, sourceScope, threadId);
    if (!receipt) return null;
    if (receipt.read_source === null) return expected === "mcp" ? null : "standard";
    if (expected === "standard") return null;
    try {
      return gmailMcpReplySourceCurrent({ sourceTaskId, readBindingId, readAt, threadId }) === true ? "mcp" : null;
    } catch {
      return null;
    }
  }
  const active = (row, kind) => !!row && row.expiresAt > now() && isDeviceActive(row.deviceId) === true && sourceKind(row, kind) === kind;
  const project = row => Object.freeze({ ...row });

  function grant(target) {
    if (!target || typeof target !== "object" || Object.keys(target).length !== fields.length || !fields.every(key => Object.hasOwn(target, key)) ||
        !matches(uuid, target.deviceId) || !matches(uuid, target.sourceTaskId) || !matches(binding, target.readBindingId) ||
        !matches(binding, target.bindingId) || !matches(thread, target.threadId) || !Number.isSafeInteger(target.readAt) ||
        !Number.isSafeInteger(target.expiresAt) || !gmailEnvelope({ actor: target.actor, to: [target.to], subject: target.subject, body: "Reply" }) ||
        target.actor !== target.actor.toLowerCase() || !safeText(target.subject, 240)) return null;
    let transient;
    const granted = transact(() => {
      const time = now();
      const expiresAt = Math.min(target.expiresAt, target.readAt + maximumAge, time + maximumAge);
      if (target.readAt <= 0 || target.readAt > time || expiresAt <= time || isDeviceActive(target.deviceId) !== true) return null;
      const kind = sourceKind(target);
      if (!kind) return null;
      const existing = kind === "mcp" ? [...mcpTargets.values()].find(row => row.expiresAt > time &&
        fields.every(key => key === "expiresAt" || row[key] === target[key]))
        : matching.get(target.sourceTaskId, target.deviceId, target.readBindingId, target.readAt, target.threadId,
          target.bindingId, target.actor, target.to, target.subject, time);
      if (existing) return project(existing);
      const id = randomUUID();
      const row = { id, ...target, expiresAt };
      if (kind === "mcp") transient = row;
      else insert.run(id, ...fields.map(key => row[key]));
      return project(row);
    });
    if (transient) afterCommit(() => mcpTargets.set(transient.id, transient));
    return granted;
  }

  function get(id, deviceId) {
    if (!matches(uuid, id) || !matches(uuid, deviceId)) return null;
    const target = mcpTargets.get(id);
    if (target) return target.deviceId === deviceId && active(target, "mcp") ? project(target) : null;
    const row = read.get(id, deviceId, now());
    return active(row, "standard") ? project(row) : null;
  }

  function visibleTargets(rows, select) {
    const standard = rows.filter(row => active(row, "standard"));
    const transient = [...mcpTargets.values()].filter(row => select(row) && active(row, "mcp"));
    return standard.concat(transient)
      .sort((left, right) => left.expiresAt - right.expiresAt || left.id.localeCompare(right.id)).map(project);
  }

  function listForDevice(deviceId) {
    if (!matches(uuid, deviceId) || isDeviceActive(deviceId) !== true) return [];
    return visibleTargets(byDevice.all(deviceId, now()), row => row.deviceId === deviceId);
  }

  function listForSource(sourceTaskId) {
    if (!matches(uuid, sourceTaskId)) return [];
    return visibleTargets(bySource.all(sourceTaskId, now()), row => row.sourceTaskId === sourceTaskId);
  }

  function guard(input) {
    const { mobileDeviceId, gmailReplyAccessId, action } = input ?? {};
    const row = get(gmailReplyAccessId, mobileDeviceId);
    return !!row && input.mode === "external-action" && action?.operation === "gmail.send" && action.bindingId === row.bindingId &&
      action.actor === row.actor && action.replyThreadId === row.threadId && action.subject === row.subject &&
      Array.isArray(action.to) && action.to.length === 1 && action.to[0] === row.to && Array.isArray(action.cc) && !action.cc.length &&
      Array.isArray(action.bcc) && !action.bcc.length && !["attachments", "draftId", "replyToMessageId", "htmlBody", "includeSignature"].some(key => Object.hasOwn(action, key));
  }

  function stop(row) {
    for (const { id } of pending.all(row.deviceId, row.id)) stopTask(id);
  }

  function removeTargets(removeStored, select) {
    const targets = [...mcpTargets.values()].filter(select);
    const removed = transact(() => {
      const rows = removeStored();
      for (const target of targets) removePreviews(target.deviceId, target.id);
      [...rows, ...targets].forEach(stop);
      return rows.length + targets.length;
    });
    afterCommit(() => { for (const target of targets) mcpTargets.delete(target.id); });
    return removed;
  }

  function revoke(sourceTaskId, id) {
    if (!matches(uuid, sourceTaskId) || !matches(uuid, id)) return false;
    return removeTargets(() => remove.all(sourceTaskId, id), row => row.sourceTaskId === sourceTaskId && row.id === id) === 1;
  }

  function revokeDevice(deviceId) {
    if (!matches(uuid, deviceId)) return 0;
    return removeTargets(() => removeDevice.all(deviceId), row => row.deviceId === deviceId);
  }

  // Source tasks and device revocations can remove their dependent grants in the enclosing store transaction.
  function revokeSource(sourceTaskId) {
    if (!matches(uuid, sourceTaskId)) return 0;
    return removeTargets(() => removeSource.all(sourceTaskId), row => row.sourceTaskId === sourceTaskId);
  }

  function expire() {
    const time = now();
    return removeTargets(() => removeExpired.all(time), row => row.expiresAt <= time);
  }

  return Object.freeze({ grant, revoke, get, listForDevice, listForSource, guard, revokeDevice, revokeSource, expire });
}
