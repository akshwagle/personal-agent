import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createLearning } from "./learning.js";
import { createConnectionStore } from "./connection-store.js";
import { createEngagement } from "./engagement.js";
import { createMobileStore, requiresMobileSlackRead } from "./mobile-store.js";
import { slackScope } from "./slack-connection.js";
import { createMobileMacFiles } from "./mobile-mac-files.js";
import { createPhoneFileTransfer } from "./phone-file-transfer.js";
import { createGmailReplyAccess } from "./gmail-reply-access.js";
import { createProjects } from "./projects.js";
import { createMobileRoutines } from "./mobile-routines.js";
import { actionOutcomeUnknown, externalActionEffect, externalActionScope, providerReviewOperations, providerDenialCodes, slackReplyResult } from "./external-actions.js";
import { githubIssueCommentOperation } from "./github-issue-comment.js";
import { githubPrCommentOperation } from "./github-pr-comment.js";
import { githubDraftPrOperation } from "./github-pr-writer.js";
import { githubPrMergeOperation } from "./github-pr-merge.js";
import { githubDraftReleaseOperation } from "./github-draft-release.js";
import { githubRepositoryDescriptionOperation } from "./github-repository-description.js";
import { driveFileShareOperation } from "./drive-file-share.js";
import { githubPrChecksMode, githubPrChecksView } from "./github-pr-checks.js";
import { githubIssueBranchMode, githubIssueBranchScope, githubIssueBranchUnknown } from "./github-issue-branch-approval.js";
import { androidNoteMode, createAndroidNoteDispatch } from "./android-note-dispatch.js";
import { driveBlobRevisionOperation } from "./drive-blob-revision.js";
import { driveTextUploadOperation } from "./drive-text-upload.js";
import { githubPublicationOperation } from "./github-publication.js";
import { batchReceiptFor, batchStepUnknown as batchUnknown, externalActionBatchMode as batchMode, externalActionBatchResult, externalActionBatchScope } from "./action-batch.js";
import { createActionBatchStore } from "./action-batch-store.js";
import { googleMcpLocalResult, googleMcpRead, googleMcpReceiptLifetime } from "./google-mcp-receipt.js";
import { phoneFileImportMode, phoneFileImportScope } from "./workspace.js";

const notificationStates = new Set(["completed", "blocked", "failed", "cancelled", "paused", "decision"]);
const providerApprovalId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const providerChoices = ["ALLOW_ONCE", "DENY_ONCE"];
const batchOperations = new Set(["slack.reply", "slack.post", "slack.dm"]);

const fileWriteUnknown = "A file change was under way when this task stopped, and its outcome is unknown. Check the files before starting a new task.";

export function createStore(filename, now = Date.now, { validateWorkflow, gmailReplyBindings = () => [],
  slackReplyHandoffWriterCurrent = () => false, slackReadBindingCurrent = () => false, googleMcpReadStatus = () => null } = {}) {
  const db = new DatabaseSync(filename, { timeout: 5000 });
  // Provider rows stay process-local. The task history stores only the local completion record.
  const googleMcpResults = new Map();
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL CHECK (source IN ('direct','reelmind')),
      title TEXT NOT NULL,
      input TEXT NOT NULL,
      handoff_key TEXT UNIQUE,
      handoff_digest TEXT,
      state TEXT NOT NULL CHECK (state IN ('queued','running','completed','blocked','failed','cancelled')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      lease TEXT,
      lease_until INTEGER,
      result TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS tasks_state_created ON tasks(state, created_at);
    CREATE INDEX IF NOT EXISTS tasks_recent ON tasks(created_at DESC);
    CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS grants (
      task_id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL,
      granted_at INTEGER NOT NULL, revoked_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS task_events (
      seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL, at INTEGER NOT NULL,
      kind TEXT NOT NULL, data TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS events_task ON task_events(task_id, seq);
    CREATE TABLE IF NOT EXISTS task_control (
      task_id TEXT PRIMARY KEY, reason TEXT, thread_id TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS task_plans (task_id TEXT PRIMARY KEY, plan TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS agent_runs (task_id TEXT PRIMARY KEY, run TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS task_writes (task_id TEXT PRIMARY KEY, lease TEXT NOT NULL, more INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS external_action_effects (effect TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE) STRICT;
  `);
  const batches = createActionBatchStore(db);
  let committedCallbacks;
  const existingEffect = db.prepare("SELECT task_id FROM external_action_effects WHERE effect=?");
  const sameSlackReply = action => `json_extract(${action},'$.operation')='slack.reply' AND
    json_extract(${action},'$.teamId')=?1 AND json_extract(${action},'$.userId')=?2 AND
    json_extract(${action},'$.channelId')=?3 AND json_extract(${action},'$.threadTs')=?4 AND json_extract(${action},'$.text')=?5`;
  // Older reservations include the display hostname in their hash. Keep those
  // reservations effective without rewriting the saved tasks or their receipts.
  const priorSlackReply = db.prepare(`SELECT reserved.task_id,0 AS batch FROM external_action_effects reserved
    JOIN tasks ON tasks.id=reserved.task_id WHERE ${sameSlackReply("json_extract(tasks.input,'$.action')")}
    UNION ALL SELECT step.task_id,1 AS batch FROM action_batch_steps step JOIN tasks ON tasks.id=step.task_id
    WHERE step.state!='released' AND ${sameSlackReply("json_extract(tasks.input,'$.batch[' || step.step_index || ']')")}
    LIMIT 1`);
  const priorReply = action => action.operation === "slack.reply"
    ? priorSlackReply.get({ 1: action.teamId, 2: action.userId, 3: action.channelId, 4: action.threadTs, 5: action.text }) : null;

  function atomic(work) {
    db.exec("BEGIN IMMEDIATE");
    committedCallbacks = [];
    let result;
    let callbacks;
    try {
      result = work();
      db.exec("COMMIT");
      callbacks = committedCallbacks;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      committedCallbacks = undefined;
    }
    for (const callback of callbacks) callback();
    return result;
  }

  function afterCommit(callback) {
    if (committedCallbacks) committedCallbacks.push(callback);
    else callback();
  }

  function event(id, kind, data = {}, notification = kind) {
    const { lastInsertRowid } = db.prepare("INSERT INTO task_events(task_id, at, kind, data) VALUES (?, ?, ?, ?)")
      .run(id, now(), kind, JSON.stringify(data));
    if (notificationStates.has(notification) && mobile.slackReplyHandoffTaskVisible(undefined, id, () => true)) {
      engagement.record({ kind: notification, taskId: id, key: `task:${lastInsertRowid}` });
    }
  }

  function enqueueRecord({ source, title, input, key = null, grant = null, plan = null }) {
    const payload = JSON.stringify(input);
    const digest = key ? createHash("sha256").update(payload).digest("hex") : null;
    const existing = key && db.prepare("SELECT id, handoff_digest FROM tasks WHERE handoff_key = ?").get(key);
    if (existing) return existing.handoff_digest === digest ? { taskId: existing.id, created: false } : null;
    if (input.gmailReplyAccessId !== undefined && !gmailReplyCurrent(input)) return null;
    if (!gmailMcpReplyActionCurrent(input)) return null;
    if (requiresMobileSlackRead(input) && (source !== "direct" || input.runner !== "local" ||
        grant?.kind !== "connection-read" || !mobile.slackReadCurrent(input) || grant.scope !== slackScope(input.connection))) return null;
    if (input.slackReplyHandoffId !== undefined && (source !== "direct" || input.runner !== "local" ||
        key !== `slack-reply-handoff:${input.slackReplyHandoffId}` || grant?.kind !== "external-action" ||
        !mobile.slackReplyHandoffReady(input) || grant.scope !== externalActionScope(input.action))) return null;
    if (input.mode === githubIssueBranchMode) {
      const target = input.githubIssueBranch;
      if (source !== "direct" || input.runner !== "local" || !key || plan || grant?.kind !== githubIssueBranchMode ||
          !target || grant.scope !== githubIssueBranchScope(target) ||
          db.prepare(`SELECT 1 FROM tasks WHERE json_extract(input,'$.mode')=? AND json_extract(input,'$.githubIssueBranch.approvalId')=?`)
            .get(githubIssueBranchMode, target.approvalId)) return null;
    }
    let batchEffects;
    if (input.mode === batchMode) {
      if (source !== "direct" || ![undefined, "local"].includes(input.runner) || !activeBatchGrant(input, grant) || plan) return null;
      batchEffects = input.batch.map(externalActionEffect);
      if (new Set(batchEffects).size !== batchEffects.length || batchEffects.some((effect, index) =>
        existingEffect.get(effect) || batches.occupies(effect) || priorReply(input.batch[index]))) return null;
    }
    if (input.mode === "external-action" && input.action.approvalId) {
      // An exact review can create one task, even after an undispatched task stops
      // reserving its provider effect. The task itself retains the consumed review.
      const priorReview = db.prepare(`SELECT id, handoff_digest FROM tasks WHERE json_extract(input,'$.mode')='external-action'
        AND json_extract(input,'$.action.operation')=? AND json_extract(input,'$.action.approvalId')=? ORDER BY created_at,id LIMIT 1`)
        .get(input.action.operation, input.action.approvalId);
      if (priorReview) return priorReview.handoff_digest === digest ? { taskId: priorReview.id, created: false } : null;
    }
    const effect = input.mode === "external-action" ? externalActionEffect(input.action) : null;
    if (effect) {
      if (batches.occupies(effect)) return null;
      const duplicate = existingEffect.get(effect) ?? priorReply(input.action);
      if (duplicate) {
        if (duplicate.batch || input.mobileDeviceId || [githubPublicationOperation, githubDraftReleaseOperation, githubRepositoryDescriptionOperation,
          driveTextUploadOperation, driveFileShareOperation].includes(input.action.operation)) return null;
        if ([githubIssueCommentOperation, githubPrCommentOperation, githubDraftPrOperation, driveBlobRevisionOperation].includes(input.action.operation)) {
          const prior = db.prepare("SELECT json_extract(input,'$.action') AS action FROM tasks WHERE id=?").get(duplicate.task_id);
          const { approvalId: previousReview, ...previousAction } = JSON.parse(prior?.action ?? "{}");
          const { approvalId: currentReview, ...currentAction } = input.action;
          if (externalActionScope(previousAction) !== externalActionScope(currentAction)) return null;
        }
        return { taskId: duplicate.task_id, created: false };
      }
    }
    const inserted = db.prepare(`
      INSERT INTO tasks (id, source, title, input, handoff_key, handoff_digest, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)
      ON CONFLICT(handoff_key) DO NOTHING
      RETURNING id
    `).get(randomUUID(), source, title, payload, key, digest, now(), now());
    if (inserted) {
      if (effect) db.prepare("INSERT INTO external_action_effects(effect,task_id) VALUES (?,?)").run(effect, inserted.id);
      if (batchEffects) batches.reserve(inserted.id, batchEffects);
      event(inserted.id, "queued");
      if (grant) {
        db.prepare("INSERT INTO grants(task_id, kind, scope, granted_at) VALUES (?, ?, ?, ?)")
          .run(inserted.id, grant.kind, grant.scope, now());
        event(inserted.id, "granted", { grantKind: grant.kind });
      }
      if (plan) recordPlan(inserted.id, plan);
      return { taskId: inserted.id, created: true };
    }
    return null;
  }
  const enqueue = entry => atomic(() => enqueueRecord(entry));

  function claim(leaseMs) {
    return atomic(() => claimRecord(leaseMs));
  }

  function claimRecord(leaseMs) {
    const time = now();
    const lease = randomUUID();
    const candidate = db.prepare(`
      SELECT id, state, input FROM tasks
      WHERE (state = 'queued' OR (state = 'running' AND lease_until <= ?))
      AND NOT EXISTS (SELECT 1 FROM tasks WHERE lease IS NOT NULL AND lease_until > ?)
      ORDER BY created_at, id LIMIT 1
    `).get(time, time);
    if (!candidate) return null;
    const input = JSON.parse(candidate.input);
    if (requiresMobileSlackRead(input) && !mobile.slackReadCurrent(input)) {
      revokeRecord(candidate.id, true);
      db.prepare("UPDATE tasks SET lease=NULL,lease_until=NULL WHERE id=?").run(candidate.id);
      return null;
    }
    const plan = storedPlan(candidate.id);
    if (input.mode === githubIssueBranchMode && plan?.issueBranchDispatched === true) {
      db.prepare("UPDATE tasks SET state='blocked',lease=NULL,lease_until=NULL,updated_at=?,result=? WHERE id=?")
        .run(time, JSON.stringify(githubIssueBranchUnknown(input.githubIssueBranch)), candidate.id);
      setReason(candidate.id, "outcome_unknown");
      event(candidate.id, "outcome-unknown", {}, "decision");
      return null;
    }
    if (input.mode === batchMode) {
      const steps = batches.steps(candidate.id);
      if (steps.some(step => step.state === "dispatched")) {
        db.prepare("UPDATE tasks SET state='blocked',lease=NULL,lease_until=NULL,updated_at=?,result=? WHERE id=?")
          .run(time, JSON.stringify({ text: batchUnknown }), candidate.id);
        setReason(candidate.id, "action_outcome_unknown");
        event(candidate.id, "outcome-unknown", {}, "decision");
        return null;
      }
      if (batchComplete(input, steps)) {
        db.prepare("UPDATE tasks SET state='completed',lease=NULL,lease_until=NULL,updated_at=?,result=? WHERE id=?")
          .run(time, JSON.stringify(externalActionBatchResult(steps.length)), candidate.id);
        setReason(candidate.id, null);
        event(candidate.id, "completed", { verified: true });
        return null;
      }
      if (!activeBatchGrant(input, grant(candidate.id))) {
        revokeRecord(candidate.id, true);
        db.prepare("UPDATE tasks SET lease=NULL,lease_until=NULL WHERE id=?").run(candidate.id);
        return null;
      }
    }
    const dispatched = input.mode === "external-action" && plan?.dispatched === true;
    if (candidate.state === "running" && plan?.providerApproval) {
      expireProviderApproval(candidate.id, plan.providerApproval.id);
      return null;
    }
    if (candidate.state === "running" && dispatched && plan.receipt) {
      db.prepare("UPDATE tasks SET state='completed', lease=NULL, lease_until=NULL, updated_at=?, result=? WHERE id=?")
        .run(time, JSON.stringify(plan.receipt), candidate.id);
      setReason(candidate.id, null);
      event(candidate.id, "completed", { verified: true });
      return null;
    }
    if (candidate.state === "running" && (dispatched || input.mode === "native" || (input.runner === "business" && !plan))) {
      const native = input.mode === "native";
      db.prepare(`UPDATE tasks SET state='blocked', lease=NULL, lease_until=NULL, updated_at=?, result=? WHERE id=?`)
        .run(time, JSON.stringify({ text: dispatched ? actionOutcomeUnknown : native ? "The prior Mac action lost its worker. Confirm its outcome before retrying." :
          "The worker stopped during a Business turn. Resume the saved task when you are ready." }), candidate.id);
      setReason(candidate.id, dispatched ? "action_outcome_unknown" : native ? "outcome_unknown" : "paused");
      event(candidate.id, "outcome-unknown", {}, native || dispatched ? "decision" : "paused");
      return null;
    }
    const row = db.prepare(`
      UPDATE tasks
      SET state = 'running', lease = ?, lease_until = ?, updated_at = ?
      WHERE id = ?
      RETURNING id, source, input, lease
    `).get(lease, time + leaseMs, time, candidate.id);
    event(row.id, candidate.state === "running" ? "recovered" : "started");
    return { ...row, input, plan, threadId: control(row.id)?.thread_id ?? null };
  }

  function finish(task, state, result, reason = null) {
    let transient;
    const changed = atomic(() => {
      if (requiresMobileSlackRead(task.input) && !mobile.slackReadCurrent(task.input)) {
        if (isCurrent(task)) revokeRecord(task.id, true);
        return false;
      }
      if (task.input.mode === batchMode) {
        const steps = batches.steps(task.id);
        if (batchComplete(task.input, steps)) {
          state = "completed";
          reason = null;
          result = externalActionBatchResult(steps.length);
        } else if (steps.some(step => step.state === "dispatched")) {
          state = "blocked";
          reason = "action_outcome_unknown";
          result = { text: batchUnknown };
        } else if (state === "completed") return false;
      }
      if (task.input.mode === githubPrChecksMode && state === "completed" && grant(task.input.githubChecks.sourceTaskId)?.revoked_at !== null) {
        state = "blocked";
        reason = "github_checks_changed";
        result = { text: "The source pull request approval was revoked before the check could be saved." };
      }
      if (task.input.mode === githubIssueBranchMode && state === "completed" && grant(task.input.githubIssueBranch.basis.sourceTaskId)?.revoked_at !== null) {
        state = "blocked";
        reason = "outcome_unknown";
        result = githubIssueBranchUnknown(task.input.githubIssueBranch);
      }
      const at = now();
      const pilot = state === "completed" ? googleMcpRead(task.input) : null;
      if (pilot) {
        if (!googleMcpGrantCurrent(task.id, pilot) || !googleMcpBindingCurrent(pilot)) {
          state = "blocked";
          reason = "connection_changed";
          result = { text: "The Google read approval or connection changed. Approve a new read from Connections." };
        } else {
          transient = { ...pilot, at, expiresAt: at + googleMcpReceiptLifetime, result };
          result = googleMcpLocalResult(result);
        }
      }
      const changed = db.prepare(`
      UPDATE tasks SET state = ?, result = ?, lease = NULL, lease_until = NULL, updated_at = ?
      WHERE id = ? AND state = 'running' AND lease = ? AND lease_until > ?
      `).run(state, JSON.stringify(result), at, task.id, task.lease, at).changes === 1;
      if (changed) {
        setReason(task.id, reason);
        const notification = reason === "paused" ? "paused" : ["brief_review_required", "outcome_unknown", "action_outcome_unknown", "agent_approval"].includes(reason) ? "decision" : state;
        event(task.id, reason ?? state, { verified: result?.verified === true }, notification);
        if (state === "completed" && task.input.mode === "workspace" && result?.verified === true && result.plan) {
          engagement.recordWorkflowSuggestion(task.id);
        }
      }
      return changed;
    });
    if (changed && transient) {
      googleMcpResults.set(task.id, transient);
      if (googleMcpResults.size > 128) discardGoogleMcpResult(googleMcpResults.keys().next().value);
    }
    return changed;
  }

  function control(id) {
    return db.prepare("SELECT reason, thread_id FROM task_control WHERE task_id = ?").get(id);
  }

  function externalReconciliationCurrent(id, scope, operation = githubPublicationOperation) {
    if (![githubPublicationOperation, githubRepositoryDescriptionOperation, driveFileShareOperation].includes(operation)) return false;
    const access = grant(id);
    const plan = storedPlan(id);
    return access?.kind === "external-action" && access.scope === scope && access.revoked_at === null &&
      plan?.dispatched === true && !plan.receipt && !plan.providerApproval && control(id)?.reason === "action_outcome_unknown" &&
      !!db.prepare("SELECT 1 FROM tasks WHERE id=? AND state='blocked' AND lease IS NULL AND json_extract(input,'$.action.operation')=?")
        .get(id, operation);
  }

  function unconfirmedActionPending(id, operation) {
    const plan = storedPlan(id);
    const reason = control(id)?.reason;
    return plan?.dispatched === true && !plan.receipt && !plan.providerApproval && ["action_outcome_unknown", "grant_revoked"].includes(reason) &&
      !!db.prepare(`SELECT 1 FROM tasks JOIN external_action_effects ON external_action_effects.task_id=tasks.id
        WHERE tasks.id=? AND source='direct' AND state='blocked' AND (lease IS NULL OR lease_until<=?)
        AND json_extract(input,'$.action.operation')=?`).get(id, now(), operation);
  }

  function setReason(id, reason) {
    db.prepare(`INSERT INTO task_control (task_id, reason) VALUES (?, ?)
      ON CONFLICT(task_id) DO UPDATE SET reason = excluded.reason`).run(id, reason);
  }

  // A file write that started under the task's lease and has not reported back.
  function openWrite(id) {
    return db.prepare(`SELECT w.more, t.lease_until FROM task_writes w JOIN tasks t ON t.id=w.task_id AND t.lease=w.lease
      WHERE w.task_id=?`).get(id);
  }

  function transition(id, action, deviceId) {
    return atomic(() => {
      if (deviceId && !mobile.ownsTask(deviceId, id)) return false;
      const row = db.prepare("SELECT id, source, state, input FROM tasks WHERE id = ?").get(id);
      if (!row) return false;
      const input = JSON.parse(row.input);
      if (input.mode === androidNoteMode && action !== "cancel") return false;
      if (input.mode === phoneFileImportMode && ["retry", "resume"].includes(action) && !phoneTransfers.current(id)) return false;
      if (requiresMobileSlackRead(input) && (deviceId || action !== "cancel") &&
          (!mobile.slackReadCurrent(input) || grant(id)?.revoked_at !== null)) return false;
      if (input.mode === "external-action" && storedPlan(id)?.dispatched === true) return false;
      if (input.mode === githubIssueBranchMode && storedPlan(id)?.issueBranchDispatched === true) return false;
      // Like a dispatched action, the last write cannot be called off. With writes still to come, stopping them stays possible.
      const write = openWrite(id);
      if (write && !write.more && write.lease_until > now()) return false;
      if (input.mode === batchMode && action !== "cancel" && batches.steps(id).some(step => ["dispatched", "released"].includes(step.state))) return false;
      const reason = control(id)?.reason;
      if (action === "retry" && input.action?.operation === githubPrMergeOperation && ["github_merge_drift", "github_merge_scope"].includes(reason)) return false;
      if (action === "retry" && input.action?.operation === githubDraftReleaseOperation && ["github_release_drift", "github_release_scope"].includes(reason)) return false;
      if (action === "retry" && input.action?.operation === githubRepositoryDescriptionOperation && ["github_description_drift", "github_description_scope"].includes(reason)) return false;
      const cancellable = ["queued", "running", "blocked"].includes(row.state);
      const allowed = {
        cancel: input.mode === batchMode ? (cancellable || row.state === "failed") && batches.steps(id).some(step => step.state === "reserved") : cancellable,
        pause: ["queued", "running"].includes(row.state),
        resume: row.state === "blocked" && grant(id)?.revoked_at == null && ["paused", "usage_limit", "account_setup", "account_mismatch", "usage_unverified", "outcome_unverified"].includes(reason),
        retry: row.source === "direct" && grant(id)?.revoked_at == null && ["failed", "blocked"].includes(row.state) &&
          !providerDenialCodes.has(reason) && !["paused", "usage_limit", "grant_revoked", "move_outcome_unknown", "workflow_unavailable", "model_output_invalid",
            "provider_approval_expired", "agent_approval", "agent_failed", "agent_step_unknown"].includes(reason),
      };
      if (!allowed[action]) return false;
      if (input.mode === batchMode && action === "cancel") {
        const next = stopBatch(id, input, true);
        event(id, action, {}, next === "blocked" ? "decision" : next);
        return true;
      }
      if (action === "cancel" && input.mode === "external-action") db.prepare("DELETE FROM external_action_effects WHERE task_id=?").run(id);
      const states = { cancel: "cancelled", pause: "blocked", resume: "queued", retry: "queued" };
      const next = states[action];
      const uncertain = action === "pause" && row.state === "running" && input.mode === "native";
      const androidUnknown = input.mode === androidNoteMode && androidNotes.dispatched(id);
      const pauseText = uncertain ? "The Mac action may already have started. Review its outcome before retrying." : "Paused. Resume this task when you are ready.";
      db.prepare(`UPDATE tasks SET state = ?, updated_at = ?, result = ? WHERE id = ?`)
        .run(next, now(), action === "pause" ? JSON.stringify({ text: pauseText })
          : androidUnknown ? JSON.stringify({ text: "Future delivery was stopped. The selected phone may already have saved this note." })
          : action === "cancel" && write ? JSON.stringify({ text: fileWriteUnknown }) : null, id);
      setReason(id, action === "pause" ? uncertain ? "outcome_unknown" : "paused" : null);
      event(id, action, {}, action === "pause" ? "paused" : next);
      return true;
    });
  }

  function list() {
    const day = new Date(now());
    day.setHours(0, 0, 0, 0);
    const stats = db.prepare(`
      SELECT
        count(*) FILTER (WHERE state IN ('queued','running')) AS active,
        count(*) FILTER (WHERE state = 'completed' AND updated_at >= ?) AS completed,
        count(*) FILTER (WHERE state IN ('blocked','failed')) AS attention
      FROM tasks
    `).get(day.getTime());
    const metrics = db.prepare(`SELECT
        count(*) FILTER (WHERE kind='completed') AS finished,
        count(*) FILTER (WHERE kind='completed' AND json_extract(data, '$.verified')=1) AS verified,
        count(*) FILTER (WHERE kind='retry') AS retries
        FROM task_events WHERE at >= ?`).get(day.getTime());
    const duration = db.prepare(`SELECT avg(last.at - first.at) AS durationMs FROM task_events last
      JOIN task_events first ON first.seq=(SELECT max(e.seq) FROM task_events e WHERE e.task_id=last.task_id
        AND e.kind IN ('started','recovered') AND e.seq<last.seq)
      WHERE last.kind='completed' AND last.at>=?`).get(day.getTime());
    const tasks = db.prepare(`
      SELECT t.id, t.source, t.title, t.state, t.created_at, c.reason
      FROM tasks t LEFT JOIN task_control c ON c.task_id=t.id ORDER BY t.created_at DESC, t.id DESC LIMIT 100
    `).all();
    return { stats: { ...stats, ...metrics, ...duration }, tasks };
  }

  function grant(id) {
    return db.prepare("SELECT kind, scope, granted_at, revoked_at FROM grants WHERE task_id = ?").get(id) ?? null;
  }

  function activeBatchGrant(input, access) {
    if (access?.kind !== batchMode || access.revoked_at != null || !Array.isArray(input.batch) || input.batch.length < 2 || input.batch.length > 5 ||
        !input.batch.every(action => batchOperations.has(action?.operation)) || access.scope !== externalActionBatchScope(input.batch)) return false;
    return input.mobileDeviceId === undefined || input.batch.every(action => mobile.hasActionAccess(input.mobileDeviceId, action.bindingId, action.operation));
  }

  function batchComplete(input, steps) {
    return steps.length > 0 && steps.length === input.batch?.length && steps.every(step => step.state === "verified");
  }

  function stopBatch(id, input, cancel) {
    const steps = batches.steps(id);
    const complete = batchComplete(input, steps);
    const uncertain = steps.some(step => step.state === "dispatched");
    batches.release(id);
    const state = complete ? "completed" : uncertain || !cancel ? "blocked" : "cancelled";
    const result = complete ? externalActionBatchResult(steps.length) : { text: uncertain ? batchUnknown : cancel ? "Cancelled the remaining unsent actions." : "Batch access was revoked. Remaining unsent actions were released." };
    db.prepare("UPDATE tasks SET state=?,updated_at=?,result=? WHERE id=?").run(state, now(), JSON.stringify(result), id);
    setReason(id, state === "completed" ? null : uncertain ? "action_outcome_unknown" : cancel ? null : "grant_revoked");
    return state;
  }

  function revokeRecord(id, device = false) {
    const changed = db.prepare("UPDATE grants SET revoked_at=? WHERE task_id=? AND revoked_at IS NULL").run(now(), id).changes === 1;
    if (!changed && !device) return false;
    if (changed) mobileFiles.revokeTask(id);
    const task = db.prepare("SELECT state,input,result FROM tasks WHERE id=?").get(id);
    if (!task) return false;
    const input = JSON.parse(task.input);
    if (changed && requiresMobileSlackRead(input)) engagement.cancelTaskDeliveries(id);
    if (input.slackReplyHandoffId !== undefined) {
      mobile.revokeSlackReplyHandoffTask(id);
      engagement.cancelTaskDeliveries(id);
    }
    if (input.mode === "connection" && input.connection?.service === "gmail") gmailReplies.revokeSource(id);
    if (changed && googleMcpRead(input)) {
      stopGoogleMcpReplies(id);
      afterCommit(() => googleMcpResults.delete(id));
    }
    const unfinished = ["queued", "running", "blocked"].includes(task.state) || (task.state === "failed" && input.mobileDeviceId !== undefined &&
      ([githubDraftReleaseOperation, driveFileShareOperation].includes(input.action?.operation) || input.exactSlackReplyPolicy !== undefined || input.slackReplyHandoffId !== undefined ||
        requiresMobileSlackRead(input)));
    if (input.mode === batchMode && (unfinished || task.state === "failed")) {
      stopBatch(id, input, false);
      event(id, "revoked", {}, "blocked");
      return true;
    }
    if (unfinished && !["github_description_unconfirmed", "drive_share_unconfirmed"].includes(control(id)?.reason)) {
      const prior = JSON.parse(task.result ?? "null") ?? {};
      delete prior.reviewable;
      delete prior.agentApproval;
      const checkpoint = storedPlan(id);
      const dispatched = checkpoint?.dispatched === true && !checkpoint.providerApproval;
      const androidUnknown = input.mode === androidNoteMode && androidNotes.dispatched(id);
      if (!dispatched) db.prepare("DELETE FROM external_action_effects WHERE task_id=?").run(id);
      if (checkpoint?.providerApproval) db.prepare("DELETE FROM task_plans WHERE task_id=?").run(id);
      const result = checkpoint?.receipt ?? (checkpoint?.issueBranchDispatched === true ? githubIssueBranchUnknown(input.githubIssueBranch)
        : { ...prior, text: dispatched ? actionOutcomeUnknown : androidUnknown ? "Task access was revoked. The selected phone may already have saved this note."
          : openWrite(id) ? fileWriteUnknown : "Task access was revoked. Start a new task to explicitly grant access again." });
      db.prepare("UPDATE tasks SET state=?, updated_at=?, result=? WHERE id=?")
        .run(checkpoint?.receipt ? "completed" : "blocked", now(), JSON.stringify(result), id);
      setReason(id, checkpoint?.receipt ? null : "grant_revoked");
    }
    event(id, "revoked", {}, requiresMobileSlackRead(input) ? null : "blocked");
    return true;
  }
  const revoke = id => atomic(() => revokeRecord(id));

  function expireProviderApproval(id, reference) {
    const plan = storedPlan(id);
    if (!plan?.providerApproval || plan.providerApproval.id !== reference || grant(id)?.revoked_at !== null) return false;
    const changed = db.prepare(`UPDATE tasks SET state='blocked',lease=NULL,lease_until=NULL,updated_at=?,result=?
      WHERE id=? AND state IN ('blocked','queued','running')`).run(now(), JSON.stringify({
      text: "The provider confirmation expired before submission. Start a new task to review and approve the action again.",
    }), id).changes === 1;
    if (!changed) return false;
    db.prepare("DELETE FROM task_plans WHERE task_id=?").run(id);
    db.prepare("DELETE FROM external_action_effects WHERE task_id=?").run(id);
    setReason(id, "provider_approval_expired");
    event(id, "provider-approval-expired", {}, "blocked");
    return true;
  }

  function timeline(id) {
    return db.prepare("SELECT at,kind,data FROM (SELECT seq,at,kind,data FROM task_events WHERE task_id=? ORDER BY seq DESC LIMIT 80) ORDER BY seq")
      .all(id).map(({ at, kind, data }) => ({ ...JSON.parse(data), at, kind }));
  }

  function briefChecks(id) {
    return new Set(db.prepare(`SELECT json_extract(data,'$.check') AS check_id FROM task_events
      WHERE task_id=? AND kind='brief-check-confirmed'`).all(id).map(row => row.check_id));
  }

  function confirmBriefCheck(id, check) {
    return atomic(() => {
      const task = db.prepare("SELECT result FROM tasks WHERE id=? AND source='reelmind' AND state='blocked'").get(id);
      const scope = grant(id);
      if (!task || control(id)?.reason !== "brief_review_required" || scope?.kind !== "workspace" ||
          scope.scope !== "Isolated ReelMind workspace" || scope.revoked_at !== null ||
          !JSON.parse(task.result ?? "null")?.reviewable?.includes(check)) return false;
      event(id, "brief-check-confirmed", { check });
      db.prepare("UPDATE tasks SET state='queued', updated_at=? WHERE id=?").run(now(), id);
      setReason(id, null);
      return true;
    });
  }

  function detail(id) {
    const row = db.prepare(`
      SELECT id, source, title, state, created_at, updated_at, input, result FROM tasks WHERE id = ?
    `).get(id);
    if (!row) return null;
    const { input, result, ...task } = row;
    const data = JSON.parse(input);
    const readGrant = grant(id);
    const stored = result ? JSON.parse(result) : null;
    const pilot = row.state === "completed" && googleMcpRead(data);
    const live = pilot && googleMcpReceipt(id, row.updated_at);
    return {
      ...task,
      prompt: row.source === "direct" ? data.prompt : null,
      mode: data.mode ?? (row.source === "direct" ? "draft" : "implementation"),
      ...(data.mode === "connection" && data.connection?.service === "gmail" && data.connection.includeThreadRefs === true
        ? { gmailReadBinding: data.connection.bindingId } : {}),
      ...(pilot ? { googleMcpReceipt: live ? { state: "available", expiresAt: live.expiresAt } : { state: "unavailable" } } : {}),
      ...(data.mode === "external-action" ? { action: data.action, actionDispatched: storedPlan(id)?.dispatched === true } : {}),
      ...(data.mode === batchMode ? { batch: data.batch, batchSteps: batches.steps(id) } : {}),
      ...(data.mode === githubPrChecksMode ? { githubChecks: githubPrChecksView(data.githubChecks) } : {}),
      ...(data.mode === githubIssueBranchMode ? { issueBranchDispatched: storedPlan(id)?.issueBranchDispatched === true } : {}),
      ...(data.mode === "organize" ? { move: data.move } : {}),
      ...(data.update ? { updatePath: data.update.path } : {}),
      runner: data.runner ?? (row.source === "direct" ? "ollama" : "local"),
      attachments: data.attachments?.map(item => item.name) ?? [],
      report: row.source === "reelmind" ? { version: data.reel.reportVersion, steps: data.steps.length } : null,
      grant: readGrant,
      reason: control(id)?.reason ?? null,
      queuePosition: row.state === "queued" ? db.prepare(`SELECT count(*) AS count FROM tasks WHERE state='queued'
        AND (created_at < ? OR (created_at=? AND id<=?))`).get(row.created_at, row.created_at, id).count : null,
      timeline: timeline(id),
      result: pilot ? live?.result ?? googleMcpLocalResult(stored) : stored,
    };
  }

  function googleMcpGrantCurrent(id, { kind, scope }) {
    const access = grant(id);
    return Boolean(scope && access?.kind === kind && access.scope === scope && access.revoked_at === null);
  }

  function googleMcpBindingCurrent({ service, bindingId, calendarId }) {
    if (typeof bindingId !== "string" || !/^[a-f0-9]{48}$/.test(bindingId)) return false;
    try {
      const link = googleMcpReadStatus(service);
      return link?.status === "connected" && link.bindingId === bindingId && (service !== "calendar" || link.calendarId === calendarId);
    } catch { return false; }
  }

  function googleMcpReceipt(id, at) {
    const saved = googleMcpResults.get(id);
    const time = now();
    if (!saved?.result) return null;
    const completedAt = at ?? db.prepare("SELECT updated_at FROM tasks WHERE id=? AND state='completed'").get(id)?.updated_at;
    if (saved.at === completedAt && saved.at <= time && saved.expiresAt > time && googleMcpGrantCurrent(id, saved) && googleMcpBindingCurrent(saved)) return saved;
    // A reply target must never reappear after the receipt was observed to lose access.
    delete saved.result;
    return null;
  }

  function stopGoogleMcpReplies(id) {
    const activeReplies = db.prepare(`SELECT t.id FROM tasks t JOIN grants g ON g.task_id=t.id AND g.revoked_at IS NULL
      WHERE t.state IN ('queued','running','blocked') AND json_extract(t.input,'$.gmailReplySourceTaskId')=?`).all(id);
    for (const reply of activeReplies) revokeRecord(reply.id);
  }

  function discardGoogleMcpResult(id) {
    atomic(() => {
      gmailReplies.revokeSource(id);
      stopGoogleMcpReplies(id);
      afterCommit(() => googleMcpResults.delete(id));
    });
  }

  function expireGoogleMcpResults() {
    for (const id of googleMcpResults.keys()) {
      if (!googleMcpReceipt(id)) discardGoogleMcpResult(id);
    }
  }

  const isCurrent = task => !!db.prepare("SELECT 1 FROM tasks WHERE id=? AND state='running' AND lease=? AND lease_until>?")
    .get(task.id, task.lease, now());

  function activeBatchTask(task, scope) {
    const row = db.prepare("SELECT input FROM tasks WHERE id=? AND state='running' AND lease=? AND lease_until>?")
      .get(task.id, task.lease, now());
    if (!row) return null;
    const input = JSON.parse(row.input);
    const access = grant(task.id);
    return input.mode === batchMode && (scope === undefined || scope === access?.scope) && activeBatchGrant(input, access) ? input : null;
  }

  function mobileActionCurrent(input, taskId) {
    if (!gmailMcpReplyActionCurrent(input)) return false;
    if (input.gmailReplyAccessId !== undefined) return gmailReplyCurrent(input);
    return mobile.exactSlackReplyCurrent(input) && mobile.slackReplyHandoffCurrent(input, taskId) && (!input.mobileDeviceId || (input.action?.operation && mobile.hasActionAccess(input.mobileDeviceId,
      input.action.bindingId, input.action.operation)));
  }

  function gmailWriterForRead(bindingId) {
    if (typeof bindingId !== "string" || !bindingId) return null;
    const [standard, send, mcp] = gmailReplyBindings();
    const read = [standard, mcp].find(link => link?.bindingId === bindingId);
    return read?.actor && read.subject && read.actor === send?.actor && read.subject === send.subject ? send : null;
  }

  function matchedGmailBindings(target) {
    const send = target && gmailWriterForRead(target.readBindingId);
    return !!send && send.bindingId === target.bindingId && send.actor === target.actor;
  }

  function gmailMcpReplyActionCurrent(input) {
    const { gmailReplySourceTaskId: sourceId, action } = input;
    if (sourceId === undefined) return true;
    if (input.mode !== "external-action" || input.mobileDeviceId !== undefined || action?.operation !== "gmail.send" || !action.replyThreadId) return false;
    const receipt = googleMcpReceipt(sourceId);
    if (receipt?.service !== "gmail" || !receipt.result.gmailThreads?.some(item => item.threadId === action.replyThreadId)) return false;
    const send = gmailWriterForRead(receipt.bindingId);
    return send?.bindingId === action.bindingId && send.actor === action.actor;
  }

  function gmailReplyCurrent(input) {
    return gmailReplies.guard(input) && matchedGmailBindings(gmailReplies.get(input.gmailReplyAccessId, input.mobileDeviceId)) === true;
  }

  function gmailReplySource(taskId) {
    const task = detail(taskId);
    const send = gmailWriterForRead(task?.gmailReadBinding);
    if (!send ||
        task.state !== "completed" || task.grant?.kind !== "connection-read" || task.grant.revoked_at !== null ||
        !Array.isArray(task.result?.gmailThreads) || !task.result.gmailThreads.length ||
        task.updated_at > now() || task.updated_at + 86_400_000 <= now()) return null;
    return { readBindingId: task.gmailReadBinding, bindingId: send.bindingId, actor: send.actor, readAt: task.updated_at,
      expiresAt: task.googleMcpReceipt?.expiresAt ?? task.updated_at + 86_400_000 };
  }

  function storedPlan(id) {
    const row = db.prepare("SELECT plan FROM task_plans WHERE task_id=?").get(id);
    return row ? JSON.parse(row.plan) : null;
  }

  function recordPlan(id, plan) {
    const inserted = db.prepare("INSERT OR IGNORE INTO task_plans(task_id,plan) VALUES (?,?)").run(id, JSON.stringify(plan));
    if (inserted.changes === 1) event(id, "plan-validated");
    return inserted.changes === 1;
  }

  function recordRevokedSlackReplyReceipt(task, plan, result) {
    const { exactSlackReplyPolicy: policy, slackReplyHandoffId: handoffId } = task.input;
    if ((typeof policy !== "string" && typeof handoffId !== "string") || plan.receipt || control(task.id)?.reason !== "grant_revoked") return false;
    const time = now();
    const row = db.prepare("SELECT input FROM tasks WHERE id=? AND state='blocked' AND lease=? AND lease_until>?")
      .get(task.id, task.lease, time);
    if (!row) return false;
    const { action, exactSlackReplyPolicy, slackReplyHandoffId, mobileDeviceId, mode } = JSON.parse(row.input);
    const access = grant(task.id);
    if (!mobileDeviceId || mode !== "external-action" || action?.operation !== "slack.reply" ||
        exactSlackReplyPolicy !== policy || slackReplyHandoffId !== handoffId || access?.kind !== "external-action" ||
        access.revoked_at === null || access.scope !== externalActionScope(action)) return false;
    const receipt = batchReceiptFor(action, result);
    if (!receipt || receipt.timestamp <= action.threadTs || (result.receipt.permalink !== undefined && !receipt.permalink)) return false;

    // Revocation can stop future work after Slack has already accepted the reply.
    const verified = slackReplyResult(receipt);
    db.prepare("UPDATE tasks SET state='completed',result=?,lease=NULL,lease_until=NULL,updated_at=? WHERE id=?")
      .run(JSON.stringify(verified), time, task.id);
    db.prepare("UPDATE task_plans SET plan=? WHERE task_id=?").run(JSON.stringify({ dispatched: true, receipt: verified }), task.id);
    setReason(task.id, null);
    event(task.id, "completed", { verified: true });
    return true;
  }

  const mobile = createMobileStore(db, { now, atomic, afterCommit, enqueueRecord, onRevoke: id => revokeRecord(id, true), gmailReplyCurrent,
    onSlackReplyHandoffRevoke: id => engagement.cancelTaskDeliveries(id),
    onSlackReadRevoke: id => engagement.cancelTaskDeliveries(id),
    onSlackReplyReviewStage: review => engagement.recordSlackReplyReview(review),
    onSlackReplyReviewClose: requestId => engagement.cancelSlackReplyReview(requestId),
    onDeviceRevoke(id) {
      engagement.cancelDevice(id);
      gmailReplies.revokeDevice(id);
      mobileFiles.revokeDevice(id);
      phoneTransfers.revokeDevice(id);
      const apps = db.prepare("SELECT value FROM settings WHERE name='phoneApps'").get();
      if (apps) {
        const all = JSON.parse(apps.value);
        if (Object.hasOwn(all, id)) {
          delete all[id];
          db.prepare("UPDATE settings SET value=? WHERE name='phoneApps'").run(JSON.stringify(all));
        }
      }
    } });
  const mobileFiles = createMobileMacFiles(db, { now, atomic, onShare(share) { engagement.recordMacFileShare(share); },
    onRevoke(shareId) { engagement.cancelMacFileShare(shareId); } });
  const phoneTransfers = createPhoneFileTransfer(db, { now, atomic, deviceCurrent: mobile.isActive,
    enqueue({ deviceId, transferId, name, bytes, sha256 }) {
      if (db.prepare("SELECT 1 FROM mobile_commands WHERE device_id=? AND request_id=?").get(deviceId, transferId)) return null;
      const scope = phoneFileImportScope({ deviceId, transferId, name, bytes, sha256 });
      const task = enqueueRecord({ source: "direct", title: `Import ${name} from Android`, key: `phone-file:${deviceId}:${transferId}`,
        input: { mode: phoneFileImportMode, runner: "local", prompt: "Import the approved file from this phone.", mobileDeviceId: deviceId,
          fileTransfer: { transferId, name, bytes, sha256 } },
        grant: { kind: phoneFileImportMode, scope } });
      if (!task) return null;
      db.prepare(`INSERT INTO mobile_commands(device_id,request_id,hash,approved_input,expires,task_id) VALUES(?,?,?,NULL,?,?)`)
        .run(deviceId, transferId, sha256, now(), task.taskId);
      return task.taskId;
    } });
  const engagement = createEngagement(db, { now, atomic, macFileShares: true,
    googleMcpReceipt,
    taskDeliveryCurrent: (taskId, deviceId) => mobile.slackReplyHandoffTaskVisible(deviceId, taskId, slackReplyHandoffWriterCurrent) &&
      mobile.slackReadTaskVisible(deviceId, taskId, slackReadBindingCurrent),
    slackReplyReviewCurrent: (deviceId, requestId) => mobile.slackReplyReviewCurrent(deviceId, requestId, slackReplyHandoffWriterCurrent) });
  const gmailReplies = createGmailReplyAccess(db, { now, atomic, afterCommit,
    isDeviceActive: id => mobile.isActive(id), stopTask: id => revokeRecord(id, true),
    removePreviews: (deviceId, accessId) => afterCommit(mobile.revokeGmailReplyPreviews(deviceId, accessId)),
    gmailMcpReplySourceCurrent({ sourceTaskId, readBindingId, readAt, threadId }) {
      const receipt = googleMcpReceipt(sourceTaskId);
      return receipt?.service === "gmail" && receipt.bindingId === readBindingId && receipt.at === readAt &&
        receipt.result.gmailThreads?.some(item => item.threadId === threadId) === true;
    } });
  const projects = createProjects(db, { now, atomic });
  const learning = createLearning(db, { now, enqueueRecord, atomic, event, validateWorkflow,
    scheduledMobile: { current: (...args) => mobileRoutines.schedule.current(...args), run: (...args) => mobileRoutines.schedule.run(...args) },
    revokeScheduled(scheduleId) {
      const pending = db.prepare(`SELECT o.task_id FROM learning_occurrences o JOIN tasks t ON t.id=o.task_id
        WHERE o.schedule_id=? AND t.state IN ('queued','running','blocked')`).all(scheduleId);
      for (const { task_id } of pending) revokeRecord(task_id);
    } });
  const mobileRoutines = createMobileRoutines(db, { now, atomic, enqueueRecord, event, learning });
  const noteStopSetting = db.prepare("SELECT value FROM settings WHERE name='safety:stopped'");
  const androidNotes = createAndroidNoteDispatch(db, { now, atomic, mobile, enqueue: enqueueRecord, setReason, event,
    stopped: () => Boolean(JSON.parse(noteStopSetting.get()?.value ?? "null")) });

  return {
    enqueue, claim, finish, list, detail, grant, revoke, transition, briefChecks, confirmBriefCheck,
    connectionRecords: createConnectionStore(db),
    event, isCurrent, engagement, mobile, mobileFiles, phoneTransfers, androidNotes, projects, learning, mobileRoutines,
    gmailReplyCurrent, gmailReplySource,
    expireGoogleMcpResults,
    githubIssueReadInput(id) {
      const row = db.prepare("SELECT input FROM tasks WHERE id=? AND source='direct'").get(id);
      if (!row) return null;
      const { mode, connection } = JSON.parse(row.input);
      return mode === "connection" && connection?.service === "github" && Number.isSafeInteger(connection.issueNumber) ? connection : null;
    },
    githubIssueBranchInput(id) {
      const row = db.prepare("SELECT json_extract(input,'$.githubIssueBranch') AS target FROM tasks WHERE id=? AND source='direct' AND json_extract(input,'$.mode')=?")
        .get(id, githubIssueBranchMode);
      return row?.target ? JSON.parse(row.target) : null;
    },
    githubIssueBranchReceipt(requestId, { sourceTaskId, approvalId, reviewSha256 }) {
      const row = db.prepare(`SELECT id FROM tasks WHERE handoff_key=? AND json_extract(input,'$.mode')=?
        AND json_extract(input,'$.githubIssueBranch.basis.sourceTaskId')=? AND json_extract(input,'$.githubIssueBranch.approvalId')=?
        AND json_extract(input,'$.githubIssueBranch.reviewSha256')=?`)
        .get(`${githubIssueBranchMode}:${requestId}`, githubIssueBranchMode, sourceTaskId, approvalId, reviewSha256);
      return row ? { taskId: row.id, created: false } : null;
    },
    standingReadReceipt(requestId) {
      const row = db.prepare("SELECT id, json_extract(input,'$.standingRequest') AS digest FROM tasks WHERE handoff_key=? AND source='direct'")
        .get(`standing-read:${requestId}`);
      return row ? { taskId: row.id, digest: row.digest } : null;
    },
    relayTaskId(requestKey) {
      if (typeof requestKey !== "string" || !/^relay-v2:[a-f0-9]{64}$/.test(requestKey)) return null;
      return db.prepare("SELECT id FROM tasks WHERE handoff_key=? AND source='direct'").get(requestKey)?.id ?? null;
    },
    beginGitHubIssueBranch(task, scope) {
      return atomic(() => {
        const access = grant(task.id);
        const source = task.input.githubIssueBranch?.basis.sourceTaskId;
        if (task.input.mode !== githubIssueBranchMode || !source || !isCurrent(task) || access?.kind !== githubIssueBranchMode ||
            access.scope !== scope || access.revoked_at !== null || grant(source)?.revoked_at !== null) return false;
        return recordPlan(task.id, { issueBranchDispatched: true });
      });
    },
    githubIssueBranchDispatched: id => storedPlan(id)?.issueBranchDispatched === true,
    gmailReplyGrant(taskId, { deviceId, threadId, to, subject }) {
      const source = gmailReplySource(taskId);
      return source && gmailReplies.grant({ ...source, deviceId, threadId, to, subject, sourceTaskId: taskId });
    },
    gmailReplyRevoke: (...args) => gmailReplies.revoke(...args),
    expireGmailReplyAccess: gmailReplies.expire,
    gmailReplyTargets: deviceId => gmailReplies.listForDevice(deviceId).filter(matchedGmailBindings),
    gmailReplyAccess: id => gmailReplies.listForSource(id).filter(matchedGmailBindings),
    gmailReplyTarget(id, deviceId) {
      const target = gmailReplies.get(id, deviceId);
      return target && matchedGmailBindings(target) ? target : null;
    },
    agentRun(id) {
      const row = db.prepare("SELECT run FROM agent_runs WHERE task_id=?").get(id);
      return row ? JSON.parse(row.run) : null;
    },
    saveAgentRun(task, run) {
      return atomic(() => {
        if (!isCurrent(task)) return false;
        db.prepare("INSERT OR REPLACE INTO agent_runs(task_id,run) VALUES (?,?)").run(task.id, JSON.stringify(run));
        return true;
      });
    },
    // The owner's answer to one proposed agent step. Only this can mark a step approved: nothing an agent or model writes can.
    decideAgentStep(id, digest, approve, deviceId) {
      return atomic(() => {
        if (deviceId && !mobile.ownsTask(deviceId, id)) return false;
        const row = db.prepare("SELECT result FROM tasks WHERE id=? AND state='blocked' AND lease IS NULL").get(id);
        const saved = db.prepare("SELECT run FROM agent_runs WHERE task_id=?").get(id);
        const run = saved && JSON.parse(saved.run);
        if (!row || control(id)?.reason !== "agent_approval" || grant(id)?.revoked_at !== null || run?.pending?.digest !== digest) return false;
        const { agentApproval, ...result } = JSON.parse(row.result);
        const expired = run.pending.expiresAt <= now();
        const approved = approve === true && !expired;
        if (approved) run.pending.approved = true;
        else delete run.pending;
        db.prepare("UPDATE agent_runs SET run=? WHERE task_id=?").run(JSON.stringify(run), id);
        db.prepare("UPDATE tasks SET state=?, updated_at=?, result=? WHERE id=?").run(approved ? "queued" : "cancelled", now(), JSON.stringify({ ...result,
          text: approved ? "Approved. The step will run next." : expired ? "This approval expired. Send the command again." : "You declined the step. Nothing was sent." }), id);
        setReason(id, null);
        event(id, approved ? "agent-step-approved" : "agent-step-declined", {}, approved ? null : "cancelled");
        return !expired;
      });
    },
    beginFileWrite(task, more) {
      return atomic(() => {
        if (!isCurrent(task)) return false;
        db.prepare("INSERT OR REPLACE INTO task_writes(task_id,lease,more) VALUES (?,?,?)").run(task.id, task.lease, more ? 1 : 0);
        return true;
      });
    },
    endFileWrite(task) {
      db.prepare("DELETE FROM task_writes WHERE task_id=? AND lease=?").run(task.id, task.lease);
    },
    // Adds the receipts to a record that was cancelled, paused or revoked while this run still held the task.
    recordStoppedWrites(task, result, failed) {
      return atomic(() => {
        const row = db.prepare("SELECT result FROM tasks WHERE id=? AND lease=? AND state IN ('cancelled','blocked')").get(task.id, task.lease);
        if (!row) return false;
        const prior = JSON.parse(row.result ?? "null")?.text;
        const text = prior && (failed || prior !== fileWriteUnknown) ? prior : result.text;
        db.prepare("UPDATE tasks SET result=?,updated_at=? WHERE id=?").run(JSON.stringify({ ...result, text }), now(), task.id);
        return true;
      });
    },
    withActive(task, operation) {
      return atomic(() => isCurrent(task) ? operation() : null);
    },
    beginExternalAction(task, scope) {
      return atomic(() => {
        const access = grant(task.id);
        if (!isCurrent(task) || access?.kind !== "external-action" || access.scope !== scope || access.revoked_at !== null ||
            !mobileActionCurrent(task.input, task.id)) return false;
        if (task.input.action.operation === githubPublicationOperation && task.input.action.scope.provenance) {
          const { localTaskId, issueTaskId } = task.input.action.scope.provenance;
          const local = grant(localTaskId), issue = grant(issueTaskId);
          if (local?.kind !== githubIssueBranchMode || local.revoked_at !== null || issue?.kind !== "connection-read" || issue.revoked_at !== null) return false;
        }
        return recordPlan(task.id, { dispatched: true });
      });
    },
    batchSteps: id => batches.steps(id),
    beginBatchStep(task, scope, index) {
      if (typeof scope !== "string" || !Number.isSafeInteger(index) || index < 0) return false;
      return atomic(() => {
        if (!activeBatchTask(task, scope) || !batches.begin(task.id, index)) return false;
        event(task.id, "batch-step-dispatched", { index });
        return true;
      });
    },
    recordBatchStep(task, index, result) {
      if (!Number.isSafeInteger(index) || index < 0 || result?.verified !== true) return false;
      return atomic(() => {
        const input = activeBatchTask(task);
        const receipt = input && batchReceiptFor(input.batch[index], result);
        if (!receipt) return false;
        const checkpoint = batches.record(task.id, index, { verified: true, receipt });
        if (!checkpoint) return false;
        if (checkpoint === "verified") event(task.id, "batch-step-verified", { index, verified: true });
        return true;
      });
    },
    batchReceipt(requestId, digest) {
      if (typeof requestId !== "string" || typeof digest !== "string") return null;
      const row = db.prepare(`SELECT t.id FROM tasks t JOIN grants g ON g.task_id=t.id AND g.kind=?
        WHERE t.handoff_key=? AND json_extract(t.input,'$.mode')=? AND json_extract(t.input,'$.reviewDigest')=?
        AND json_extract(t.input,'$.mobileDeviceId') IS NULL`)
        .get(batchMode, `${batchMode}:${requestId}`, batchMode, digest);
      return row ? { taskId: row.id, created: false } : null;
    },
    githubChecksReceipt(requestId, sourceTaskId) {
      const row = db.prepare(`SELECT id FROM tasks WHERE handoff_key=? AND json_extract(input,'$.mode')=?
        AND json_extract(input,'$.githubChecks.sourceTaskId')=?`).get(`${githubPrChecksMode}:${requestId}`, githubPrChecksMode, sourceTaskId);
      return row ? { taskId: row.id, created: false } : null;
    },
    externalActionDispatched: id => storedPlan(id)?.dispatched === true,
    externalActionReceipt: id => storedPlan(id)?.receipt,
    githubPublicationReceipt(requestId, pin) {
      const row = db.prepare(`SELECT id FROM tasks WHERE handoff_key=? AND json_extract(input,'$.action.operation')=?
        AND json_extract(input,'$.action.scope.approvalId')=? AND json_extract(input,'$.action.scope.reviewSha256')=?`)
        .get("external-action:" + requestId, githubPublicationOperation, pin.approvalId, pin.reviewSha256);
      return row ? { taskId: row.id, created: false } : null;
    },
    reviewedActionReceipt(requestId, pin) {
      const row = db.prepare(`SELECT id FROM tasks WHERE handoff_key=? AND json_extract(input,'$.action.operation')=?
        AND json_extract(input,'$.action.approvalId')=?
        AND coalesce(json_extract(input,'$.action.reviewSha256'),json_extract(input,'$.action.bodySha256'),json_extract(input,'$.action.labelSha256'),
          json_extract(input,'$.action.contentSha256'))=?`)
        .get("external-action:" + requestId, pin.operation, pin.approvalId, pin.bodySha256 ?? pin.labelSha256 ?? pin.contentSha256 ?? pin.reviewSha256);
      return row ? { taskId: row.id, created: false } : null;
    },
    externalReconciliationCurrent, mobileActionCurrent,
    finishExternalReconciliation(id, scope, result, operation = githubPublicationOperation) {
      return atomic(() => {
        if (!externalReconciliationCurrent(id, scope, operation)) return false;
        db.prepare("UPDATE task_plans SET plan=? WHERE task_id=?").run(JSON.stringify({ dispatched: true, receipt: result }), id);
        db.prepare("UPDATE tasks SET state='completed',result=?,updated_at=? WHERE id=?").run(JSON.stringify(result), now(), id);
        setReason(id, null);
        const description = operation === githubRepositoryDescriptionOperation;
        const driveShare = operation === driveFileShareOperation;
        if (description || driveShare) db.prepare("DELETE FROM external_action_effects WHERE task_id=?").run(id);
        const eventName = driveShare ? "drive-share-verified" : description ? "github-description-verified" : "github-branch-verified";
        event(id, eventName, { verified: true }, "completed");
        return true;
      });
    },
    unconfirmedDriveShare: id => unconfirmedActionPending(id, driveFileShareOperation),
    acknowledgeUnconfirmedAction(id, operation) {
      if (![githubRepositoryDescriptionOperation, driveFileShareOperation].includes(operation)) return false;
      const driveShare = operation === driveFileShareOperation;
      const message = driveShare ? "The earlier share remains unconfirmed. You released its reservation after checking Drive. A new share needs a fresh review."
        : "The earlier update remains unconfirmed. You released its reservation after checking GitHub. A new change needs a fresh review.";
      return atomic(() => {
        if (!unconfirmedActionPending(id, operation)) return false;
        if (db.prepare("DELETE FROM external_action_effects WHERE task_id=?").run(id).changes !== 1) return false;
        db.prepare("UPDATE tasks SET lease=NULL,lease_until=NULL,updated_at=?,result=? WHERE id=?")
          .run(now(), JSON.stringify({ text: message }), id);
        setReason(id, driveShare ? "drive_share_unconfirmed" : "github_description_unconfirmed");
        event(id, driveShare ? "drive-share-unconfirmed" : "github-description-unconfirmed", {}, "blocked");
        return true;
      });
    },
    stageProviderApproval(task, { id, expiresAt }) {
      if (typeof id !== "string" || !providerApprovalId.test(id) || !Number.isSafeInteger(expiresAt) || expiresAt <= now() || expiresAt > now() + 180_000) return false;
      return atomic(() => {
        const access = grant(task.id);
        const plan = storedPlan(task.id);
        if (!providerReviewOperations.has(task.input.action?.operation) || !isCurrent(task) || access?.kind !== "external-action" ||
            access.scope !== externalActionScope(task.input.action) || access.revoked_at !== null ||
            !mobileActionCurrent(task.input, task.id) || plan?.dispatched !== true || plan.receipt || plan.providerApproval) return false;
        db.prepare("UPDATE task_plans SET plan=? WHERE task_id=?").run(JSON.stringify({ dispatched: true, providerApproval: { id, expiresAt } }), task.id);
        db.prepare("UPDATE tasks SET state='blocked',lease=NULL,lease_until=NULL,updated_at=?,result=? WHERE id=?")
          .run(now(), JSON.stringify({ text: "The provider is waiting for your decision on this exact action." }), task.id);
        setReason(task.id, "provider_approval_required");
        event(task.id, "provider-approval-required", {}, "decision");
        return true;
      });
    },
    providerApproval(id) {
      const query = db.prepare("SELECT state,input FROM tasks WHERE id=?").get(id);
      const saved = storedPlan(id)?.providerApproval;
      if (query?.state !== "blocked" || control(id)?.reason !== "provider_approval_required" || grant(id)?.revoked_at !== null ||
          !(saved?.expiresAt > now())) return null;
      const input = JSON.parse(query.input);
      return gmailMcpReplyActionCurrent(input) && (input.gmailReplyAccessId === undefined || gmailReplyCurrent(input)) ? saved : null;
    },
    chooseProviderApproval(id, reference, decision, deviceId) {
      if (typeof reference !== "string" || !providerApprovalId.test(reference) || !providerChoices.includes(decision)) return false;
      return atomic(() => {
        const saved = storedPlan(id)?.providerApproval;
        if (saved?.id !== reference || saved.decision || saved.expiresAt <= now() || control(id)?.reason !== "provider_approval_required" ||
            grant(id)?.revoked_at !== null) return false;
        const current = db.prepare("SELECT input FROM tasks WHERE id=? AND state='blocked'").get(id);
        if (!current) return false;
        const input = JSON.parse(current.input);
        if (!mobileActionCurrent(input, id) || (deviceId && (input.mobileDeviceId !== deviceId || !mobile.ownsTask(deviceId, id)))) return false;
        const changed = db.prepare("UPDATE tasks SET state='queued',result=NULL,updated_at=? WHERE id=? AND state='blocked'").run(now(), id).changes === 1;
        if (!changed) return false;
        db.prepare("UPDATE task_plans SET plan=? WHERE task_id=?").run(JSON.stringify({ dispatched: true, providerApproval: { ...saved, decision } }), id);
        setReason(id, null);
        event(id, "provider-approval-selected");
        return true;
      });
    },
    beginProviderContinuation(task, scope, reference) {
      if (typeof reference !== "string" || !providerApprovalId.test(reference)) return false;
      return atomic(() => {
        const access = grant(task.id);
        const pending = storedPlan(task.id)?.providerApproval;
        if (!isCurrent(task) || access?.kind !== "external-action" || access.scope !== scope || access.revoked_at !== null ||
            !mobileActionCurrent(task.input, task.id) || pending?.id !== reference || pending.expiresAt <= now() || !providerChoices.includes(pending.decision)) return false;
        return db.prepare("UPDATE task_plans SET plan=? WHERE task_id=?").run(JSON.stringify({ dispatched: true }), task.id).changes === 1;
      });
    },
    finishProviderDenial(task, code, message) {
      if (!providerDenialCodes.has(code)) return false;
      return atomic(() => {
        const saved = storedPlan(task.id);
        const operation = task.input.action?.operation;
        const supported = code === "github_release_denied" ? operation === githubDraftReleaseOperation :
          code === "github_description_denied" ? operation === githubRepositoryDescriptionOperation : providerReviewOperations.has(operation);
        if (!isCurrent(task) || !supported || saved?.dispatched !== true || saved.receipt || saved.providerApproval) return false;
        db.prepare("UPDATE tasks SET state='blocked',lease=NULL,lease_until=NULL,updated_at=?,result=? WHERE id=?")
          .run(now(), JSON.stringify({ text: message }), task.id);
        db.prepare("DELETE FROM task_plans WHERE task_id=?").run(task.id);
        db.prepare("DELETE FROM external_action_effects WHERE task_id=?").run(task.id);
        setReason(task.id, code);
        event(task.id, "provider-denied", {}, "blocked");
        return true;
      });
    },
    expireProviderApproval: (id, reference) => atomic(() => expireProviderApproval(id, reference)),
    pendingProviderApprovals: () => db.prepare(`SELECT task_id AS taskId,json_extract(plan,'$.providerApproval.id') AS id,
      json_extract(plan,'$.providerApproval.expiresAt') AS expiresAt FROM task_plans WHERE json_type(plan,'$.providerApproval')='object'`).all(),
    recordExternalReceipt(task, receipt) {
      return atomic(() => {
        const plan = storedPlan(task.id);
        if (!plan?.dispatched || plan.providerApproval) return false;
        if (!isCurrent(task)) return recordRevokedSlackReplyReceipt(task, plan, receipt);
        db.prepare("UPDATE task_plans SET plan=? WHERE task_id=?").run(JSON.stringify({ dispatched: true, receipt }), task.id);
        if ([githubRepositoryDescriptionOperation, driveFileShareOperation].includes(task.input.action.operation)) {
          db.prepare("DELETE FROM external_action_effects WHERE task_id=?").run(task.id);
        }
        return true;
      });
    },
    renew(task, ms) {
      return db.prepare("UPDATE tasks SET lease_until=? WHERE id=? AND state='running' AND lease=? AND lease_until>?")
        .run(now() + ms, task.id, task.lease, now()).changes === 1;
    },
    release(task) {
      db.prepare("UPDATE tasks SET lease=NULL, lease_until=NULL WHERE id=? AND lease=? AND state != 'running'")
        .run(task.id, task.lease);
    },
    savePlan(task, plan) {
      return atomic(() => {
        if (!isCurrent(task)) return false;
        return recordPlan(task.id, plan);
      });
    },
    runnerEvent(task, message) {
      return atomic(() => {
        if (!isCurrent(task)) return;
        if (message.type === "thread" && typeof message.threadId === "string" && /^[a-zA-Z0-9_-]{1,104}$/.test(message.threadId)) {
          db.prepare(`INSERT INTO task_control (task_id, thread_id) VALUES (?, ?)
            ON CONFLICT(task_id) DO UPDATE SET thread_id=COALESCE(task_control.thread_id,excluded.thread_id)`).run(task.id, message.threadId);
        } else if (message.type === "progress" && typeof message.status === "string" && /^[a-zA-Z0-9 ._-]{1,80}$/.test(message.status)) {
          event(task.id, "runner-progress", { status: message.status });
        }
      });
    },
    setting(name, fallback = null) {
      const row = db.prepare("SELECT value FROM settings WHERE name=?").get(name);
      return row ? JSON.parse(row.value) : fallback;
    },
    saveSetting(name, value) {
      db.prepare(`INSERT INTO settings(name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value`)
        .run(name, JSON.stringify(value));
      return value;
    },
    grants() {
      return db.prepare(`SELECT g.task_id,g.kind,g.scope,g.granted_at,g.revoked_at,t.title
        FROM grants g JOIN tasks t ON t.id=g.task_id ORDER BY g.granted_at DESC LIMIT 100`).all();
    },
    brief(id) {
      const task = db.prepare("SELECT input FROM tasks WHERE id = ? AND source = 'reelmind' AND state != 'cancelled'").get(id);
      return task ? JSON.parse(task.input) : null;
    },
    cancel: id => transition(id, "cancel"),
    retry: id => transition(id, "retry"),
    close() { googleMcpResults.clear(); db.close(); },
  };
}
