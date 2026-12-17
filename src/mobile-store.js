import { createHash, randomBytes, randomUUID } from "node:crypto";
import { driveLimitedFolderOperation } from "./drive-limited-folder.js";
import { DriveBlobRevisionError, driveBlobRevisionOperation } from "./drive-blob-revision.js";
import { driveTextUploadOperation } from "./drive-text-upload.js";
import { driveFileShareOperation } from "./drive-file-share.js";
import { githubDraftReleaseOperation } from "./github-draft-release.js";
import { externalActionBatchMode } from "./action-batch.js";
import { externalActionScope } from "./external-actions.js";
import { slackScope } from "./slack-connection.js";

const digest = value => createHash("sha256").update(value).digest("hex");
const pairWindow = 10 * 60_000;
const approvalWindow = 15 * 60_000;
const devicePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const bindingPattern = /^[a-f0-9]{48}$/;
const replyOperation = "slack.reply";
const postOperation = "slack.post";
const dmOperation = "slack.dm";
const calendarOperation = "calendar.create";
const gmailOperation = "gmail.send";
const privateActionReviews = new Set([driveTextUploadOperation, githubDraftReleaseOperation, driveFileShareOperation]);
const grantedOperations = [postOperation, dmOperation, calendarOperation, gmailOperation, driveLimitedFolderOperation, driveBlobRevisionOperation, ...privateActionReviews];
const operationChecks = grantedOperations.map(operation => `'${operation}'`);
const operationAccessSchema = table => `CREATE TABLE IF NOT EXISTS ${table} (
  device_id TEXT NOT NULL REFERENCES mobile_devices(id), binding_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN (${operationChecks.join(",")})), PRIMARY KEY(device_id,binding_id,operation)
) STRICT`;
const inputActions = input => input.mode === externalActionBatchMode ? input.batch : input.mode === "external-action" ? [input.action] : [];
const privateReview = input => input.mode === externalActionBatchMode || input.gmailReplyAccessId !== undefined || input.exactSlackReplyPolicy !== undefined ||
  requiresMobileSlackRead(input) || privateActionReviews.has(input.action?.operation);
const actionMatch = input => `EXISTS (SELECT 1 FROM json_each(CASE json_extract(${input},'$.mode')
  WHEN 'external-action' THEN json_array(json_extract(${input},'$.action'))
  WHEN '${externalActionBatchMode}' THEN json_extract(${input},'$.batch') ELSE '[]' END) AS item
  WHERE json_extract(item.value,'$.bindingId')=? AND json_extract(item.value,'$.operation')=?)`;
const unfinishedTask = `(t.state IN ('queued','running','blocked') OR
  (t.state='failed' AND (json_extract(t.input,'$.mode')='${externalActionBatchMode}' OR
    json_extract(t.input,'$.action.operation') IN ('${githubDraftReleaseOperation}','${driveFileShareOperation}') OR
    json_type(t.input,'$.exactSlackReplyPolicy')='text' OR json_type(t.input,'$.slackReplyHandoffId')='text' OR
    json_type(t.input,'$.slackReadPolicy')='text')))`;

export function requiresMobileSlackRead(input) {
  return input?.slackReadPolicy !== undefined || (input?.mobileDeviceId !== undefined && input.mode === "connection");
}

export class MobileError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createMobileStore(db, { now, atomic, afterCommit, enqueueRecord, onRevoke, onDeviceRevoke, onSlackReplyHandoffRevoke,
  onSlackReadRevoke = () => {}, onSlackReplyReviewStage, onSlackReplyReviewClose, gmailReplyCurrent }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mobile_pairing (
      id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS mobile_devices (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT UNIQUE, created INTEGER NOT NULL, revoked INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS mobile_commands (
      device_id TEXT NOT NULL REFERENCES mobile_devices(id), request_id TEXT NOT NULL,
      hash TEXT NOT NULL, approved_input TEXT, expires INTEGER NOT NULL,
      task_id TEXT UNIQUE REFERENCES tasks(id), PRIMARY KEY(device_id, request_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS mobile_slack_reply_handoffs (
      request_id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES mobile_devices(id), binding_id TEXT NOT NULL,
      digest TEXT NOT NULL, expires INTEGER NOT NULL, revoked INTEGER, task_id TEXT UNIQUE REFERENCES tasks(id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mobile_slack_reply_handoffs_device ON mobile_slack_reply_handoffs(device_id, expires);
    CREATE TABLE IF NOT EXISTS mobile_action_access (
      device_id TEXT NOT NULL REFERENCES mobile_devices(id), binding_id TEXT NOT NULL,
      PRIMARY KEY(device_id, binding_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS mobile_exact_slack_replies (
      device_id TEXT NOT NULL REFERENCES mobile_devices(id), binding_id TEXT NOT NULL, policy_id TEXT NOT NULL,
      PRIMARY KEY(device_id, binding_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS mobile_slack_read_access (
      device_id TEXT NOT NULL REFERENCES mobile_devices(id), binding_id TEXT NOT NULL, policy_id TEXT NOT NULL,
      PRIMARY KEY(device_id, binding_id)
    ) STRICT;
    ${operationAccessSchema("mobile_operation_access")};
  `);
  const operationSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='mobile_operation_access'");
  const currentOperationSchema = () => {
    const { sql } = operationSchema.get();
    return operationChecks.every(check => sql.includes(check));
  };
  if (!currentOperationSchema()) atomic(() => {
    if (currentOperationSchema()) return;
    db.exec(`${operationAccessSchema("mobile_operation_access_next")};
      INSERT INTO mobile_operation_access_next SELECT device_id,binding_id,operation FROM mobile_operation_access;
      DROP TABLE mobile_operation_access;
      ALTER TABLE mobile_operation_access_next RENAME TO mobile_operation_access;`);
  });
  const getCommand = db.prepare("SELECT * FROM mobile_commands WHERE device_id=? AND request_id=?");
  const active = db.prepare("SELECT 1 FROM mobile_devices WHERE id=? AND revoked IS NULL");
  const clearExpiredRows = db.prepare("UPDATE mobile_commands SET approved_input=NULL WHERE expires<=? AND task_id IS NULL AND approved_input IS NOT NULL");
  const privatePreviews = new Map();
  const slackReplyDrafts = new Map();
  const activeReviews = new Map();
  const reviewKey = (deviceId, requestId) => `${deviceId}/${requestId}`;
  const accessKey = (deviceId, bindingId, operation) => `${deviceId}/${bindingId}/${operation}`;
  function clearExpired() {
    const time = now();
    const result = clearExpiredRows.run(time);
    afterCommit(() => {
      for (const [key, review] of privatePreviews) if (review.expires <= time) privatePreviews.delete(key);
      for (const [id, draft] of slackReplyDrafts) if (draft.expires <= time) slackReplyDrafts.delete(id);
    });
    return result;
  }
  const list = db.prepare(`SELECT t.id,t.title,t.state,t.created_at,c.reason FROM mobile_commands m
    JOIN tasks t ON t.id=m.task_id LEFT JOIN task_control c ON c.task_id=t.id
    WHERE m.device_id=? ORDER BY t.created_at DESC,t.id DESC LIMIT 50`);

  function requireActive(deviceId) {
    if (!active.get(deviceId)) throw new MobileError(401, "Pair this device again.");
  }

  const activeAction = db.prepare(`SELECT 1 FROM mobile_action_access a JOIN mobile_devices d ON d.id=a.device_id
    WHERE a.device_id=? AND a.binding_id=? AND d.revoked IS NULL`);
  const activeOperation = db.prepare(`SELECT 1 FROM mobile_operation_access a JOIN mobile_devices d ON d.id=a.device_id
    WHERE a.device_id=? AND a.binding_id=? AND a.operation=? AND d.revoked IS NULL`);
  const activeSlackRead = db.prepare(`SELECT a.policy_id FROM mobile_slack_read_access a JOIN mobile_devices d ON d.id=a.device_id
    WHERE a.device_id=? AND a.binding_id=? AND d.revoked IS NULL`);
  const validSlackReadBinding = (deviceId, bindingId) => typeof deviceId === "string" && devicePattern.test(deviceId) &&
    typeof bindingId === "string" && bindingPattern.test(bindingId);
  const validActionAccess = (deviceId, bindingId, operation) => typeof deviceId === "string" && devicePattern.test(deviceId) &&
    typeof bindingId === "string" && bindingPattern.test(bindingId) && (operation === replyOperation || grantedOperations.includes(operation));
  // Existing reply grants stay replies only, even if an older worker opens this database.
  const hasActionAccess = (deviceId, bindingId, operation = replyOperation) => validActionAccess(deviceId, bindingId, operation) &&
    !!(operation === replyOperation ? activeAction.get(deviceId, bindingId) : activeOperation.get(deviceId, bindingId, operation));
  const exactSlackReplyPolicy = (deviceId, bindingId) => hasActionAccess(deviceId, bindingId, replyOperation)
    ? db.prepare("SELECT policy_id AS id FROM mobile_exact_slack_replies WHERE device_id=? AND binding_id=?").get(deviceId, bindingId)?.id : undefined;

  function exactSlackReplyCurrent(input) {
    return input.exactSlackReplyPolicy === undefined || (input.mode === "external-action" && input.action?.operation === replyOperation &&
      exactSlackReplyPolicy(input.mobileDeviceId, input.action.bindingId) === input.exactSlackReplyPolicy);
  }

  const getSlackReplyHandoff = db.prepare("SELECT * FROM mobile_slack_reply_handoffs WHERE request_id=?");
  const getSlackReplyHandoffTask = db.prepare("SELECT * FROM mobile_slack_reply_handoffs WHERE task_id=?");
  const getApprovedAction = db.prepare("SELECT json_extract(input,'$.action') AS action FROM tasks WHERE id=?");
  const slackReplyHandoffUnavailable = () => new MobileError(404, "This Slack reply review is unavailable.");
  const slackReplyHandoffExpired = () => new MobileError(410, "This Slack reply review expired. Stage a new reply on your Mac.");
  const handoffActive = row => !!row && row.revoked === null && hasActionAccess(row.device_id, row.binding_id, replyOperation);
  const handoffSummary = row => ({ requestId: row.request_id, deviceId: row.device_id, expiresAt: row.expires,
    state: row.task_id ? "approved" : "pending", taskId: row.task_id });

  function handoffWriterActive(row, writerCurrent) {
    if (!handoffActive(row)) return false;
    const savedAction = row.task_id && getApprovedAction.get(row.task_id)?.action;
    const action = savedAction ? JSON.parse(savedAction) : slackReplyDrafts.get(row.request_id)?.action;
    return writerCurrent(row.binding_id, action);
  }

  function matchingSlackReplyHandoff(input) {
    if (typeof input.slackReplyHandoffId !== "string" || input.mode !== "external-action" || input.action?.operation !== replyOperation) return null;
    const row = getSlackReplyHandoff.get(input.slackReplyHandoffId);
    return row?.device_id === input.mobileDeviceId && row?.binding_id === input.action.bindingId && handoffActive(row) ? row : null;
  }

  function handoffReview(row) {
    const draft = slackReplyDrafts.get(row.request_id);
    if (!row.task_id && (row.expires <= now() || !draft)) throw slackReplyHandoffExpired();
    return { ...handoffSummary(row), digest: row.digest, ...(row.task_id ? { review: null } : { reviewNonce: draft.reviewNonce, review: draft.review }) };
  }

  function readSlackReplyHandoff(deviceId, requestId, writerCurrent) {
    const row = getSlackReplyHandoff.get(requestId);
    if ((deviceId !== undefined && row?.device_id !== deviceId) || !handoffWriterActive(row, writerCurrent)) throw slackReplyHandoffUnavailable();
    return row;
  }

  function stageSlackReplyHandoff(deviceId, requestId, { action, grant, review }, writerCurrent) {
    const result = atomic(() => {
      if (!hasActionAccess(deviceId, action.bindingId, replyOperation) || !writerCurrent(action.bindingId, action)) {
        throw new MobileError(403, "Allow Slack replies for this phone and account on your Mac first.");
      }
      const previous = getSlackReplyHandoff.get(requestId);
      if (previous) {
        if (previous.device_id !== deviceId || previous.binding_id !== action.bindingId || previous.revoked !== null) {
          throw new MobileError(409, "Stage a new review for this Slack reply or phone.");
        }
        const view = handoffReview(previous);
        const priorScope = view.taskId ? db.prepare("SELECT scope FROM grants WHERE task_id=?").get(view.taskId)?.scope : slackReplyDrafts.get(requestId).grant.scope;
        if (grant.scope !== priorScope) throw new MobileError(409, "Stage a new review when the exact Slack reply changes.");
        return { created: false, view };
      }
      const at = now();
      clearExpired();
      if (getCommand.get(deviceId, requestId) ||
          [...slackReplyDrafts.values()].filter(item => item.deviceId === deviceId && item.expires > at).length >= 25) {
        throw new MobileError(409, "Choose a fresh request or cancel an existing Slack reply review.");
      }
      const expires = at + approvalWindow;
      const reviewNonce = randomBytes(32).toString("hex");
      const { threadLink, workspaceLabel, userId, channelId, threadTs } = review.slackThread;
      const hash = digest(JSON.stringify([requestId, deviceId, reviewNonce, threadLink, workspaceLabel, userId, channelId, threadTs, review.text]));
      const row = db.prepare(`INSERT INTO mobile_slack_reply_handoffs(request_id,device_id,binding_id,digest,expires) VALUES (?,?,?,?,?) RETURNING *`)
        .get(requestId, deviceId, action.bindingId, hash, expires);
      onSlackReplyReviewStage({ requestId, deviceId, at });
      return { created: true, row, draft: { action, grant, review, reviewNonce, deviceId, expires } };
    });
    if (!result.created) return result;
    slackReplyDrafts.set(requestId, result.draft);
    return { created: true, view: handoffReview(result.row) };
  }

  function slackReplyHandoffReceipt(deviceId, requestId, hash, writerCurrent, approve) {
    const decide = () => {
      const row = readSlackReplyHandoff(deviceId, requestId, writerCurrent);
      if (row.digest !== hash) throw new MobileError(409, "Approval does not match the saved Slack reply review.");
      const { taskId } = handoffReview(row);
      if (taskId || !approve) return { taskId, created: false };
      const { action, grant, review } = slackReplyDrafts.get(requestId);
      const input = { mode: "external-action", runner: "local", prompt: review.summary, action,
        mobileDeviceId: row.device_id, slackReplyHandoffId: requestId };
      const result = enqueueRecord({ source: "direct", title: review.summary, input, grant, key: `slack-reply-handoff:${requestId}` });
      if (!result?.created) throw new MobileError(409, "A matching Slack reply already has an approved task.");
      db.prepare(`INSERT INTO mobile_commands(device_id,request_id,hash,expires,task_id) VALUES (?,?,?,?,?)`)
        .run(row.device_id, requestId, hash, row.expires, result.taskId);
      db.prepare("UPDATE mobile_slack_reply_handoffs SET task_id=? WHERE request_id=?").run(result.taskId, requestId);
      onSlackReplyReviewClose(requestId);
      return result;
    };
    const result = approve ? atomic(decide) : decide();
    if (result.created) slackReplyDrafts.delete(requestId);
    return result;
  }

  function revokeSlackReplyHandoffs(deviceId, bindingId = null) {
    const rows = db.prepare(`UPDATE mobile_slack_reply_handoffs SET revoked=? WHERE device_id=? AND revoked IS NULL
      AND (? IS NULL OR binding_id=?) RETURNING request_id,task_id`).all(now(), deviceId, bindingId, bindingId);
    for (const { request_id, task_id } of rows) {
      if (task_id) onSlackReplyHandoffRevoke(task_id);
      else onSlackReplyReviewClose(request_id);
    }
  }

  function removeSlackReplyDrafts(deviceId, bindingId) {
    for (const [requestId, draft] of slackReplyDrafts) {
      if (draft.deviceId === deviceId && (bindingId === undefined || draft.action.bindingId === bindingId)) slackReplyDrafts.delete(requestId);
    }
  }

  function slackReplyHandoffs(deviceId, writerCurrent) {
    return db.prepare(`SELECT * FROM mobile_slack_reply_handoffs WHERE revoked IS NULL AND (task_id IS NOT NULL OR expires>?)
      AND (? IS NULL OR device_id=?) ORDER BY task_id IS NULL DESC,expires DESC,request_id DESC LIMIT 100`)
      .all(now(), deviceId ?? null, deviceId ?? null)
      .filter(row => (row.task_id || slackReplyDrafts.has(row.request_id)) && handoffWriterActive(row, writerCurrent)).slice(0, 50).map(handoffSummary);
  }

  function slackReadPolicy(deviceId, bindingId) {
    return validSlackReadBinding(deviceId, bindingId) ? activeSlackRead.get(deviceId, bindingId)?.policy_id ?? null : null;
  }

  function slackReadCurrent(input) {
    return input?.mode === "connection" && input.connection?.service === "slack" && input.connection.allChannels === true &&
      typeof input.slackReadPolicy === "string" && devicePattern.test(input.slackReadPolicy) &&
      slackReadPolicy(input.mobileDeviceId, input.connection.bindingId) === input.slackReadPolicy;
  }

  function slackReadTask(deviceId, taskId) {
    if (typeof deviceId !== "string" || !devicePattern.test(deviceId) || typeof taskId !== "string" || !devicePattern.test(taskId)) return null;
    const row = db.prepare(`SELECT t.input,g.kind,g.scope,g.revoked_at FROM mobile_commands m JOIN tasks t ON t.id=m.task_id
      LEFT JOIN grants g ON g.task_id=t.id WHERE m.device_id=? AND m.task_id=?`).get(deviceId, taskId);
    if (!row) return null;
    const input = JSON.parse(row.input);
    // A malformed older phone connection must not fall through to ordinary
    // task visibility merely because its recorded device field is missing.
    if (input.mode !== "connection" && !requiresMobileSlackRead(input)) return null;
    const { mobileDeviceId, mode, slackReadPolicy, connection } = input;
    const { service, bindingId, allChannels, teamId, channelId, timeMin, timeMax } = connection ?? {};
    return { mobileDeviceId, mode, slackReadPolicy, connection: { service, bindingId, allChannels, teamId, channelId, timeMin, timeMax },
      taskGrantActive: row.kind === "connection-read" && row.revoked_at === null &&
        !!connection && row.scope === slackScope(connection) };
  }

  function slackReadTaskVisible(deviceId, taskId, bindingCurrent) {
    const input = slackReadTask(deviceId, taskId);
    if (!input) return true;
    if (!input.taskGrantActive || !slackReadCurrent(input)) return false;
    try { return bindingCurrent(input.connection.bindingId) === true; }
    catch { return false; }
  }

  function requireSlackReadAccess(deviceId, input, linked) {
    if (!requiresMobileSlackRead(input)) return;
    if (input.mobileDeviceId !== deviceId || !slackReadCurrent(input) || (linked && linked(input) !== true)) {
      throw new MobileError(403, "Allow this Slack workspace read for the selected phone on your Mac first.");
    }
  }

  function setSlackReadAccess(deviceId, bindingId, allowed) {
    if (!validSlackReadBinding(deviceId, bindingId) || typeof allowed !== "boolean") return false;
    return atomic(() => {
      if (!active.get(deviceId)) return false;
      if (allowed) {
        db.prepare("INSERT INTO mobile_slack_read_access VALUES (?,?,?) ON CONFLICT DO NOTHING").run(deviceId, bindingId, randomUUID());
        return true;
      }
      const removed = db.prepare("DELETE FROM mobile_slack_read_access WHERE device_id=? AND binding_id=? RETURNING policy_id").get(deviceId, bindingId);
      if (!removed) return true;
      db.prepare(`UPDATE mobile_commands SET approved_input=NULL,expires=? WHERE device_id=? AND task_id IS NULL
        AND json_extract(approved_input,'$.input.slackReadPolicy')=?`).run(now(), deviceId, removed.policy_id);
      afterCommit(() => {
        for (const [key, preview] of privatePreviews) {
          if (preview.entry.input.mobileDeviceId === deviceId && preview.entry.input.slackReadPolicy === removed.policy_id) privatePreviews.delete(key);
        }
      });
      const tasks = db.prepare(`SELECT m.task_id, g.task_id IS NOT NULL AND g.revoked_at IS NULL AND ${unfinishedTask} AS unfinished FROM mobile_commands m
        JOIN tasks t ON t.id=m.task_id LEFT JOIN grants g ON g.task_id=t.id
        WHERE m.device_id=? AND json_extract(t.input,'$.slackReadPolicy')=?`).all(deviceId, removed.policy_id);
      for (const { task_id, unfinished } of tasks) {
        if (unfinished) onRevoke(task_id);
        onSlackReadRevoke(task_id);
      }
      return true;
    });
  }

  function requireActionAccess(deviceId, input) {
    if (input.gmailReplyAccessId !== undefined) {
      if (gmailReplyCurrent(input) !== true) throw new MobileError(403, "Allow this exact Gmail reply for this phone on the Mac first.");
      return;
    }
    if (inputActions(input).some(action => !action?.operation || !hasActionAccess(deviceId, action.bindingId, action.operation))) {
      throw new MobileError(403, "Allow this provider action for the selected phone and account on your Mac first.");
    }
    if (input.exactSlackReplyPolicy !== undefined && (input.mobileDeviceId !== deviceId || !exactSlackReplyCurrent(input))) {
      throw new MobileError(403, "One-tap Slack reply access changed. Review the current reply access on your Mac.");
    }
  }

  function readApproval(deviceId, requestId, hash, writerAvailable, slackReadLinked) {
    requireActive(deviceId);
    const row = getCommand.get(deviceId, requestId);
    if (!row || row.hash !== hash) throw new MobileError(409, "Approval does not match the saved preview.");
    if (row.task_id) {
      const read = slackReadTask(deviceId, row.task_id);
      if (read) {
        if (!read.taskGrantActive) throw new MobileError(403, "This Slack read approval is no longer active.");
        requireSlackReadAccess(deviceId, read, slackReadLinked ?? (() => false));
      }
      return { taskId: row.task_id };
    }
    if (row.expires <= now() || !row.approved_input) throw new MobileError(410, "Approval preview expired. Create a new preview.");
    const saved = JSON.parse(row.approved_input);
    const ephemeral = privateReview(saved.input) ? privatePreviews.get(reviewKey(deviceId, requestId)) : null;
    if (privateReview(saved.input) && ephemeral?.hash !== hash) {
      throw new MobileError(410, "Approval preview expired. Create a new preview.");
    }
    const entry = ephemeral?.entry ?? saved;
    requireActionAccess(deviceId, entry.input);
    requireSlackReadAccess(deviceId, entry.input, slackReadLinked ?? (() => false));
    if (inputActions(entry.input).some(action => writerAvailable?.(action.bindingId, action.operation,
      entry.input.mode === externalActionBatchMode ? action : undefined) !== true)) {
      throw new MobileError(409, "The linked account changed. Create a new preview with a current connection.");
    }
    if (entry.input.reminder?.at <= now()) throw new MobileError(410, "The reminder time has passed. Create a new preview.");
    return { entry };
  }

  function setActionAccess(deviceId, bindingId, allowed, operation = replyOperation) {
    if (!validActionAccess(deviceId, bindingId, operation) || typeof allowed !== "boolean") return false;
    const saved = atomic(() => {
      if (!active.get(deviceId)) return false;
      let changed;
      if (operation === replyOperation) {
        changed = allowed ? db.prepare(`INSERT INTO mobile_action_access(device_id,binding_id) VALUES(?,?)
          ON CONFLICT DO NOTHING`).run(deviceId, bindingId).changes :
          db.prepare("DELETE FROM mobile_action_access WHERE device_id=? AND binding_id=?").run(deviceId, bindingId).changes;
      } else {
        changed = allowed ? db.prepare(`INSERT INTO mobile_operation_access(device_id,binding_id,operation) VALUES(?,?,?)
          ON CONFLICT DO NOTHING`).run(deviceId, bindingId, operation).changes :
          db.prepare("DELETE FROM mobile_operation_access WHERE device_id=? AND binding_id=? AND operation=?").run(deviceId, bindingId, operation).changes;
      }
      if (!changed) return true;
      if (!allowed && operation === replyOperation) {
        db.prepare("DELETE FROM mobile_exact_slack_replies WHERE device_id=? AND binding_id=?").run(deviceId, bindingId);
        revokeSlackReplyHandoffs(deviceId, bindingId);
      }

      // Every scope change invalidates outstanding approvals, including approvals saved before device access existed.
      db.prepare(`UPDATE mobile_commands SET approved_input=NULL,expires=? WHERE device_id=? AND task_id IS NULL
        AND ${actionMatch("json_extract(approved_input,'$.input')")}`).run(now(), deviceId, bindingId, operation);
      afterCommit(() => {
        activeReviews.delete(accessKey(deviceId, bindingId, operation));
        for (const [key, preview] of privatePreviews) {
          if (preview.entry.input.mobileDeviceId === deviceId && inputActions(preview.entry.input).some(action =>
            action.bindingId === bindingId && action.operation === operation)) privatePreviews.delete(key);
        }
      });
      const tasks = db.prepare(`SELECT m.task_id FROM mobile_commands m JOIN tasks t ON t.id=m.task_id
        JOIN grants g ON g.task_id=t.id AND g.revoked_at IS NULL
        WHERE m.device_id=? AND ${unfinishedTask}
        AND ${actionMatch("t.input")}`).all(deviceId, bindingId, operation);
      for (const { task_id } of tasks) onRevoke(task_id);
      return true;
    });
    if (saved && !allowed && operation === replyOperation) removeSlackReplyDrafts(deviceId, bindingId);
    return saved;
  }

  function setExactSlackReply(deviceId, bindingId, allowed) {
    if (!validActionAccess(deviceId, bindingId, replyOperation) || typeof allowed !== "boolean") return false;
    return atomic(() => {
      if (!active.get(deviceId)) return false;
      if (allowed) {
        if (!hasActionAccess(deviceId, bindingId, replyOperation)) return false;
        db.prepare(`INSERT INTO mobile_exact_slack_replies VALUES (?,?,?) ON CONFLICT DO NOTHING`).run(deviceId, bindingId, randomUUID());
        return true;
      }
      const policy = db.prepare("DELETE FROM mobile_exact_slack_replies WHERE device_id=? AND binding_id=? RETURNING policy_id")
        .get(deviceId, bindingId);
      if (!policy) return true;
      db.prepare(`UPDATE mobile_commands SET approved_input=NULL,expires=? WHERE device_id=? AND task_id IS NULL
        AND json_extract(approved_input,'$.input.exactSlackReplyPolicy')=?`).run(now(), deviceId, policy.policy_id);
      afterCommit(() => {
        for (const [key, preview] of privatePreviews) {
          if (preview.entry.input.mobileDeviceId === deviceId && preview.entry.input.exactSlackReplyPolicy === policy.policy_id) privatePreviews.delete(key);
        }
      });
      const tasks = db.prepare(`SELECT m.task_id FROM mobile_commands m JOIN tasks t ON t.id=m.task_id JOIN grants g ON g.task_id=t.id
        WHERE m.device_id=? AND g.revoked_at IS NULL AND ${unfinishedTask} AND json_extract(t.input,'$.exactSlackReplyPolicy')=?`)
        .all(deviceId, policy.policy_id);
      for (const { task_id } of tasks) onRevoke(task_id);
      return true;
    });
  }

  return {
    createPairing() {
      const code = randomBytes(12).toString("hex").toUpperCase().match(/.{4}/g).join("-");
      const expiresAt = now() + pairWindow;
      db.prepare("INSERT OR REPLACE INTO mobile_pairing VALUES (1,?,?)").run(digest(code.replaceAll("-", "")), expiresAt);
      return { code, expiresAt };
    },
    pair(code, name) {
      if (typeof code !== "string" || !/^[a-f0-9-]{24,29}$/i.test(code)) return null;
      const compact = code.toUpperCase().replaceAll("-", "");
      if (compact.length !== 24) return null;
      return atomic(() => {
        const pairing = db.prepare("DELETE FROM mobile_pairing WHERE id=1 AND hash=? AND expires>? RETURNING id")
          .get(digest(compact), now());
        if (!pairing) return null;
        const { count } = db.prepare("SELECT count(*) AS count FROM mobile_devices WHERE revoked IS NULL").get();
        if (count >= 10) throw new MobileError(409, "Revoke an unused device on the Mac before pairing another.");
        const deviceId = randomUUID();
        const token = randomBytes(32).toString("hex");
        db.prepare("INSERT INTO mobile_devices(id,name,hash,created) VALUES(?,?,?,?)")
          .run(deviceId, name, digest(token), now());
        return { deviceId, token };
      });
    },
    authenticate(token) {
      if (!/^[a-f0-9]{64}$/.test(token ?? "")) return null;
      return db.prepare("SELECT id FROM mobile_devices WHERE hash=? AND revoked IS NULL").get(digest(token))?.id ?? null;
    },
    devices() {
      return db.prepare("SELECT id,name,created,revoked FROM mobile_devices ORDER BY created DESC, rowid DESC LIMIT 50").all();
    },
    revoke(deviceId) {
      const revoked = atomic(() => {
        const changed = db.prepare("UPDATE mobile_devices SET revoked=?,hash=NULL WHERE id=? AND revoked IS NULL")
          .run(now(), deviceId).changes === 1;
        if (!changed) return false;
        db.prepare("DELETE FROM mobile_action_access WHERE device_id=?").run(deviceId);
        db.prepare("DELETE FROM mobile_operation_access WHERE device_id=?").run(deviceId);
        db.prepare("DELETE FROM mobile_exact_slack_replies WHERE device_id=?").run(deviceId);
        db.prepare("DELETE FROM mobile_slack_read_access WHERE device_id=?").run(deviceId);
        revokeSlackReplyHandoffs(deviceId);
        const tasks = db.prepare(`SELECT m.task_id FROM mobile_commands m JOIN tasks t ON t.id=m.task_id
          WHERE m.device_id=? AND ${unfinishedTask}`).all(deviceId);
        for (const { task_id } of tasks) onRevoke(task_id);
        onDeviceRevoke(deviceId);
        db.prepare("DELETE FROM mobile_commands WHERE device_id=? AND task_id IS NULL").run(deviceId);
        afterCommit(() => {
          for (const [key, preview] of privatePreviews) if (preview.entry.input.mobileDeviceId === deviceId) privatePreviews.delete(key);
          for (const key of activeReviews.keys()) if (key.startsWith(deviceId + "/")) activeReviews.delete(key);
        });
        return true;
      });
      if (revoked) removeSlackReplyDrafts(deviceId);
      return revoked;
    },
    isActive: deviceId => !!active.get(deviceId),
    setActionAccess, hasActionAccess,
    setExactSlackReply, exactSlackReplyPolicy, exactSlackReplyCurrent,
    stageSlackReplyHandoff,
    slackReplyHandoffs,
    slackReplyReviewCurrent(deviceId, requestId, writerCurrent) {
      if (typeof deviceId !== "string" || !devicePattern.test(deviceId) || typeof requestId !== "string" || !devicePattern.test(requestId)) return false;
      const row = getSlackReplyHandoff.get(requestId);
      if (row?.device_id !== deviceId || row.task_id !== null || row.expires <= now()) return false;
      const draft = slackReplyDrafts.get(requestId);
      if (draft?.deviceId !== deviceId || draft.expires !== row.expires || draft.action.bindingId !== row.binding_id ||
          !handoffActive(row) || writerCurrent(row.binding_id, draft.action) !== true) return false;
      return row.expires;
    },
    slackReplyHandoff: (deviceId, requestId, writerCurrent) => handoffReview(readSlackReplyHandoff(deviceId, requestId, writerCurrent)),
    slackReplyHandoffReceipt,
    hasSlackReplyHandoff(deviceId, requestId) { return getSlackReplyHandoff.get(requestId)?.device_id === deviceId; },
    isSlackReplyHandoffTask(deviceId, taskId) { return getSlackReplyHandoffTask.get(taskId)?.device_id === deviceId; },
    slackReplyHandoffTaskVisible(deviceId, taskId, writerCurrent) {
      const row = getSlackReplyHandoffTask.get(taskId);
      return !row || ((deviceId === undefined || row.device_id === deviceId) && handoffWriterActive(row, writerCurrent));
    },
    revokeSlackReplyHandoffTask(taskId) {
      db.prepare("UPDATE mobile_slack_reply_handoffs SET revoked=? WHERE task_id=? AND revoked IS NULL").run(now(), taskId);
    },
    slackReplyHandoffReady(input) {
      const row = matchingSlackReplyHandoff(input);
      return row?.task_id === null && row.expires > now() && slackReplyDrafts.get(row.request_id)?.grant.scope === externalActionScope(input.action);
    },
    slackReplyHandoffCurrent(input, taskId) {
      return input.slackReplyHandoffId === undefined || (typeof taskId === "string" && matchingSlackReplyHandoff(input)?.task_id === taskId);
    },
    cancelSlackReplyHandoff(requestId) {
      const canceled = atomic(() => {
        const row = getSlackReplyHandoff.get(requestId);
        if (!row) throw slackReplyHandoffUnavailable();
        if (row.task_id) throw new MobileError(409, "This Slack reply already has an approved task.");
        db.prepare("UPDATE mobile_slack_reply_handoffs SET revoked=? WHERE request_id=? AND revoked IS NULL").run(now(), requestId);
        onSlackReplyReviewClose(requestId);
        return { changed: true };
      });
      slackReplyDrafts.delete(requestId);
      return canceled;
    },
    setSlackReadAccess, slackReadPolicy, slackReadCurrent, slackReadTask, slackReadTaskVisible,
    slackReadAccess: () => db.prepare(`SELECT a.device_id AS deviceId,a.binding_id AS bindingId
      FROM mobile_slack_read_access a JOIN mobile_devices d ON d.id=a.device_id WHERE d.revoked IS NULL ORDER BY a.device_id,a.binding_id`)
      .all().map(({ deviceId, bindingId }) => ({ deviceId, bindingId })),
    exactSlackReplies: () => db.prepare(`SELECT p.device_id AS deviceId,p.binding_id AS bindingId
      FROM mobile_exact_slack_replies p JOIN mobile_action_access a USING(device_id,binding_id)
      JOIN mobile_devices d ON d.id=p.device_id WHERE d.revoked IS NULL ORDER BY p.device_id,p.binding_id`).all(),
    actionAccess: () => db.prepare(`SELECT a.device_id AS deviceId,a.binding_id AS bindingId,'slack.reply' AS operation
      FROM mobile_action_access a JOIN mobile_devices d ON d.id=a.device_id WHERE d.revoked IS NULL
      UNION ALL SELECT a.device_id,a.binding_id,a.operation FROM mobile_operation_access a
      JOIN mobile_devices d ON d.id=a.device_id WHERE d.revoked IS NULL ORDER BY deviceId,bindingId,operation`).all()
      .map(({ deviceId, bindingId, operation }) => ({ deviceId, bindingId, operation })),
    clearExpired,
    withDevice(deviceId, work) {
      return atomic(() => { requireActive(deviceId); return work(); });
    },
    revokeGmailReplyPreviews(deviceId, replyAccessId) {
      db.prepare(`UPDATE mobile_commands SET approved_input=NULL,expires=? WHERE device_id=? AND task_id IS NULL
        AND json_extract(approved_input,'$.input.gmailReplyAccessId')=?`).run(now(), deviceId, replyAccessId);
      return () => {
        for (const [key, review] of privatePreviews) {
          const input = review.entry.input;
          if (input.mobileDeviceId === deviceId && input.gmailReplyAccessId === replyAccessId) privatePreviews.delete(key);
        }
      };
    },
    ownsTask: (deviceId, taskId) => !!db.prepare(`SELECT 1 FROM mobile_commands m JOIN mobile_devices d ON d.id=m.device_id
      WHERE m.device_id=? AND m.task_id=? AND d.revoked IS NULL`).get(deviceId, taskId),
    tasks: deviceId => list.all(deviceId),
    async withActionReviewAccess(deviceId, bindingId, operation, review) {
      const deny = () => operation === driveBlobRevisionOperation ? new DriveBlobRevisionError("drive_revision_scope") :
        new MobileError(403, "Allow this provider action for the selected phone and account on your Mac first.");
      if ((!privateActionReviews.has(operation) && operation !== driveBlobRevisionOperation) || !hasActionAccess(deviceId, bindingId, operation)) throw deny();
      const key = accessKey(deviceId, bindingId, operation);
      const active = activeReviews.get(key) ?? { count: 0 };
      activeReviews.set(key, active);
      active.count++;
      const current = () => activeReviews.get(key) === active && hasActionAccess(deviceId, bindingId, operation);
      try { return await review(current); }
      catch (error) {
        if (!current()) throw deny();
        throw error;
      }
      finally {
        active.count--;
        if (!active.count && activeReviews.get(key) === active) activeReviews.delete(key);
      }
    },
    preview(deviceId, requestId, prepared, preview) {
      return atomic(() => {
        requireActive(deviceId);
        if (typeof requestId !== "string" || requestId.startsWith("scheduled-")) throw new MobileError(400, "Create a new command review.");
        if (getSlackReplyHandoff.get(requestId)?.device_id === deviceId) throw new MobileError(409, "Create a new command review.");
        requireActionAccess(deviceId, prepared.input);
        requireSlackReadAccess(deviceId, prepared.input);
        const encoded = JSON.stringify(prepared);
        const hash = digest(JSON.stringify([deviceId, requestId, encoded, preview]));
        const existing = getCommand.get(deviceId, requestId);
        const ephemeral = privateReview(prepared.input);
        const key = reviewKey(deviceId, requestId);
        if (existing) {
          if (existing.hash !== hash) throw new MobileError(409, "Create a new preview for changed instructions.");
          if (!existing.task_id && (existing.expires <= now() || (ephemeral && privatePreviews.get(key)?.hash !== hash))) {
            throw new MobileError(410, "Approval preview expired. Create a new preview.");
          }
          return { ...preview, requestId, digest: hash, approvalRequired: !existing.task_id, taskId: existing.task_id };
        }
        clearExpired();
        const pending = db.prepare("SELECT count(*) AS count FROM mobile_commands WHERE device_id=? AND expires>? AND task_id IS NULL").get(deviceId, now());
        if (pending.count >= 25) throw new MobileError(429, "Wait for pending previews to expire before creating another.");
        const expires = now() + approvalWindow;
        // Persist only enough scope to invalidate an outstanding private review.
        // Message text enters the task database after approval.
        const { mode, action, batch, gmailReplyAccessId, exactSlackReplyPolicy, slackReadPolicy } = prepared.input;
        const retainActionScope = exactSlackReplyPolicy !== undefined || privateActionReviews.has(action?.operation);
        const stored = ephemeral ? JSON.stringify({ input: { mode, gmailReplyAccessId, exactSlackReplyPolicy, slackReadPolicy,
          ...(retainActionScope ? { action: { operation: action.operation, bindingId: action.bindingId } } : {}),
          batch: batch?.map(({ bindingId, operation }) => ({ bindingId, operation })) } }) : encoded;
        db.prepare("INSERT INTO mobile_commands(device_id, request_id, hash, approved_input, expires) VALUES(?,?,?,?,?)")
          .run(deviceId, requestId, hash, stored, expires);
        if (ephemeral) afterCommit(() => privatePreviews.set(key, { entry: prepared, hash, expires }));
        return { ...preview, requestId, digest: hash, approvalRequired: true };
      });
    },
    receipt(deviceId, requestId, hash, writerAvailable, slackReadLinked) {
      const { taskId } = readApproval(deviceId, requestId, hash, writerAvailable, slackReadLinked);
      return { taskId: taskId ?? null, created: false };
    },
    approve(deviceId, requestId, hash, writerAvailable, resolveDriveReview, slackReadLinked) {
      return atomic(() => {
        const { taskId, entry } = readApproval(deviceId, requestId, hash, writerAvailable, slackReadLinked);
        if (taskId) return { taskId, created: false };
        const operation = entry.input.action?.operation;
        const approved = operation === driveBlobRevisionOperation || operation === driveTextUploadOperation
          ? { ...entry, input: { ...entry.input, action: resolveDriveReview(entry.input.action, entry.grant.scope) } } : entry;
        const task = enqueueRecord(approved);
        if (!task) throw new MobileError(409, "A matching action already has a task. Check its receipt before approving another action.");
        db.prepare("UPDATE mobile_commands SET task_id=?,approved_input=NULL WHERE device_id=? AND request_id=?")
          .run(task.taskId, deviceId, requestId);
        if (privateReview(entry.input)) afterCommit(() => privatePreviews.delete(reviewKey(deviceId, requestId)));
        return task;
      });
    },
  };
}
