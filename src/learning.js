import { createHash, randomUUID } from "node:crypto";
import { googleMcpRead } from "./google-mcp-receipt.js";

const dailyDefaults = { enabled: true, time: "18:00", autoApply: false };
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function localDay(when) {
  const date = new Date(when);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(part => String(part).padStart(2, "0")).join("-");
}

function localTime(when) {
  const date = new Date(when);
  return [date.getHours(), date.getMinutes()].map(part => String(part).padStart(2, "0")).join(":");
}

function dayOffset(day, offset) {
  const [year, month, date] = day.split("-").map(Number);
  return localDay(new Date(year, month - 1, date + offset, 12).getTime());
}

function localMidnight(when) {
  const day = new Date(when);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

function startOfDay(day) {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date).getTime();
}

function cleanText(value, limit) {
  return typeof value === "string" && value.length <= limit && !value.includes("\0") ? value.trim() : null;
}

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function steeredSource(taskId) {
  return `EXISTS(
    WITH RECURSIVE sources(id) AS (
      SELECT ${taskId}
      UNION
      SELECT f.task_id FROM sources s
      JOIN tasks t ON t.id=s.id
      JOIN learning_entries e ON e.id=json_extract(t.input,'$.workflow.id') AND e.kind='workflow'
      JOIN learning_feedback f ON f.id=e.feedback_id
    )
    SELECT 1 FROM sources s JOIN task_events ev ON ev.task_id=s.id
    WHERE ev.kind IN ('steering-requested','steered')
  )`;
}

function workflowSnapshot(task) {
  if (task.state !== "completed" || task.source !== "direct" || task.steered) return null;
  const result = JSON.parse(task.result ?? "null");
  const input = JSON.parse(task.input);
  if (input.mode !== "workspace" || input.attachments?.length || input.context || input.profile || input.memory?.length ||
      task.grant_kind !== "workspace" || task.grant_scope !== "Isolated task workspace" ||
      result?.verified !== true || !result.plan) return null;
  return result.plan;
}

function evidenceOf(task) {
  const result = JSON.parse(task.result ?? "null");
  const providerRead = googleMcpRead(JSON.parse(task.input));
  return {
    taskId: task.id,
    outcome: task.state,
    verified: task.state === "completed" && result?.verified === true,
    taskUpdatedAt: task.updated_at,
    resultDigest: task.result && !providerRead ? createHash("sha256").update(task.result).digest("hex") : null,
  };
}

export function createLearning(db, { now, enqueueRecord, atomic, event, validateWorkflow = () => null, scheduledMobile, revokeScheduled }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS learning_settings (
      id INTEGER PRIMARY KEY CHECK (id=1), value TEXT NOT NULL, effective_day TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS learning_reviews (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, trigger TEXT NOT NULL, day TEXT NOT NULL,
      daily_slot TEXT UNIQUE, stats TEXT NOT NULL, entries_created INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS learning_feedback (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), at INTEGER NOT NULL,
      rating TEXT, correction TEXT NOT NULL, correction_kind TEXT NOT NULL CHECK (correction_kind IN ('preference','fact')),
      workflow_name TEXT NOT NULL, evidence TEXT NOT NULL,
      review_id TEXT REFERENCES learning_reviews(id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS learning_feedback_pending ON learning_feedback(review_id, at);
    CREATE TABLE IF NOT EXISTS learning_entries (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('fact','preference','workflow')),
      feedback_id TEXT NOT NULL REFERENCES learning_feedback(id), version INTEGER NOT NULL,
      UNIQUE(kind, feedback_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS learning_versions (
      entry_id TEXT NOT NULL REFERENCES learning_entries(id), version INTEGER NOT NULL,
      title TEXT NOT NULL, text TEXT NOT NULL, active INTEGER NOT NULL CHECK (active IN (0,1)),
      plan TEXT, updated_at INTEGER NOT NULL, restored_from INTEGER,
      PRIMARY KEY(entry_id, version)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS learning_schedules (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES learning_entries(id), workflow_version INTEGER NOT NULL,
      time TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0,1)), next_day TEXT NOT NULL,
      approved_at INTEGER NOT NULL, weekday INTEGER CHECK(weekday BETWEEN 0 AND 6), mobile_routine_grant_id TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS learning_schedules_due ON learning_schedules(enabled, next_day);
    CREATE UNIQUE INDEX IF NOT EXISTS learning_schedule_workflow_time ON learning_schedules(workflow_id, time);
    CREATE TABLE IF NOT EXISTS learning_occurrences (
      schedule_id TEXT NOT NULL REFERENCES learning_schedules(id), day TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES tasks(id), workflow_version INTEGER NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(schedule_id, day)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS learning_occurrence_task ON learning_occurrences(task_id);
  `);
  atomic(() => {
    const columns = db.prepare("PRAGMA table_info(learning_schedules)").all().map(row => row.name);
    if (!columns.includes("weekday")) db.exec("ALTER TABLE learning_schedules ADD COLUMN weekday INTEGER CHECK(weekday BETWEEN 0 AND 6)");
    if (!columns.includes("mobile_routine_grant_id")) db.exec("ALTER TABLE learning_schedules ADD COLUMN mobile_routine_grant_id TEXT");
  });
  db.prepare("INSERT OR IGNORE INTO learning_settings(id,value,effective_day) VALUES (1,?,?)")
    .run(JSON.stringify(dailyDefaults), localDay(now()));

  const taskById = db.prepare(`SELECT t.id, t.source, t.title, t.state, t.input, t.result, t.updated_at,
    ${steeredSource("t.id")} AS steered,
    g.kind AS grant_kind, g.scope AS grant_scope FROM tasks t LEFT JOIN grants g ON g.task_id=t.id WHERE t.id=?`);
  const getConfig = db.prepare("SELECT value, effective_day FROM learning_settings WHERE id=1");
  const learningRows = `SELECT e.id, e.kind, e.feedback_id, v.version, v.title, v.text, v.active,
      v.plan, v.updated_at, v.restored_from, f.evidence, f.review_id, ${steeredSource("f.task_id")} AS steered
    FROM learning_entries e JOIN learning_versions v ON v.entry_id=e.id
    JOIN learning_feedback f ON f.id=e.feedback_id`;
  const entryHead = db.prepare(learningRows + " WHERE e.id=? AND v.version=e.version");
  const writeVersion = db.prepare(`INSERT INTO learning_versions
    (entry_id,version,title,text,active,plan,updated_at,restored_from) VALUES (?,?,?,?,?,?,?,?)`);

  function feedbackEvidence(value) {
    const evidence = JSON.parse(value);
    if (evidence.resultDigest && googleMcpRead(JSON.parse(taskById.get(evidence.taskId)?.input ?? "null"))) evidence.resultDigest = null;
    return evidence;
  }

  function entryView(row, includePlan = false) {
    const plan = row.plan ? JSON.parse(row.plan) : null;
    const files = plan?.operations ?? (plan?.operation ? [plan.operation] : []);
    return {
      id: row.id, kind: row.kind, version: row.version, title: row.title, text: row.text, active: !!row.active,
      updatedAt: row.updated_at, restoredFrom: row.restored_from,
      evidence: { ...feedbackEvidence(row.evidence), feedbackId: row.feedback_id, reviewId: row.review_id },
      ...(plan?.version === 1 ? { path: plan.operation.path, check: plan.operation.check } : {}),
      ...(plan ? { replayable: !row.steered, files: files.map(({ path, check }) => ({ path, check })) } : {}),
      ...(includePlan && plan ? { plan } : {}),
    };
  }

  function reviewView(row) {
    return { id: row.id, at: row.at, trigger: row.trigger, day: row.day, stats: JSON.parse(row.stats), entriesCreated: row.entries_created };
  }

  function scheduleView(row, workflow = entryHead.get(row.workflow_id)) {
    return {
      id: row.id, workflowId: row.workflow_id, workflowVersion: row.workflow_version, title: workflow?.title ?? "Workflow",
      time: row.time, enabled: !!row.enabled, nextDay: row.next_day,
      weekday: row.weekday, mobileRoutineGrantId: row.mobile_routine_grant_id,
      needsApproval: !workflow?.active || !!workflow.steered || workflow.version !== row.workflow_version ||
        (!!row.mobile_routine_grant_id && !scheduledMobile?.current(row.mobile_routine_grant_id, row.workflow_id, row.workflow_version)),
    };
  }

  function metrics(since, until) {
    const row = db.prepare(`SELECT
      count(*) FILTER (WHERE state='completed') AS completed,
      count(*) FILTER (WHERE state='completed' AND json_extract(result,'$.verified')=1) AS verified,
      count(*) FILTER (WHERE state='failed') AS failed,
      count(*) FILTER (WHERE state='blocked') AS blocked,
      count(*) FILTER (WHERE state='cancelled') AS cancelled,
      round(avg(updated_at - created_at) FILTER (WHERE state='completed')) AS averageElapsedMs,
      sum(json_extract(result,'$.usage.inputTokens')+json_extract(result,'$.usage.outputTokens'))
        FILTER (WHERE state='completed' AND json_type(result,'$.usage.inputTokens')='integer'
          AND json_type(result,'$.usage.outputTokens')='integer') AS totalTokens
      FROM tasks WHERE updated_at>=? AND updated_at<=?`).get(since, until);
    const retries = db.prepare("SELECT count(*) AS total FROM task_events WHERE kind IN ('retry','recovered') AND at>=? AND at<=?")
      .get(since, until).total;
    const feedback = db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE rating='helpful') AS helpful,
      count(*) FILTER (WHERE rating='needs-work') AS needsWork, count(*) FILTER (WHERE length(correction)>0) AS corrections
      FROM learning_feedback WHERE at>=? AND at<=?`).get(since, until);
    const { totalTokens, ...counts } = row;
    return { ...counts, retries, feedback, verificationRate: counts.completed ? counts.verified / counts.completed : null,
      usage: totalTokens === null ? null : { totalTokens, estimated: true } };
  }

  function get() {
    const entries = db.prepare(learningRows + " WHERE v.version=e.version AND v.text<>'' ORDER BY v.updated_at DESC,e.id LIMIT 200")
      .all().map(row => entryView(row));
    const history = db.prepare("SELECT * FROM learning_reviews ORDER BY at DESC,rowid DESC LIMIT 30").all().map(reviewView);
    const schedules = db.prepare("SELECT * FROM learning_schedules ORDER BY time,id LIMIT 100").all().map(row => scheduleView(row));
    const at = now();
    return { config: JSON.parse(getConfig.get().value), entries: entries.filter(entry => entry.kind !== "workflow"),
      workflows: entries.filter(entry => entry.kind === "workflow"), schedules, history, metrics: metrics(localMidnight(at), at) };
  }

  function settings(value) {
    if (!record(value) || typeof value.enabled !== "boolean" || typeof value.autoApply !== "boolean" ||
        typeof value.time !== "string" || !timePattern.test(value.time)) return null;
    const next = { enabled: value.enabled, time: value.time, autoApply: value.autoApply };
    db.prepare("UPDATE learning_settings SET value=?, effective_day=? WHERE id=1")
      .run(JSON.stringify(next), localDay(now()));
    return next;
  }

  function feedback(taskId, value) {
    if (typeof taskId !== "string" || !record(value)) return null;
    const rating = value.rating ?? null;
    const correction = cleanText(value.correction ?? "", 2000);
    const correctionKind = value.correctionKind ?? "preference";
    const workflowName = cleanText(value.workflowName ?? "", 100);
    if (![null, "helpful", "needs-work"].includes(rating) || !["preference", "fact"].includes(correctionKind) ||
        correction === null || workflowName === null ||
        (!rating && !correction && !workflowName)) return null;
    return atomic(() => {
      const task = taskById.get(taskId);
      if (!task || !["completed", "failed", "blocked", "cancelled"].includes(task.state)) return null;
      const candidate = workflowSnapshot(task);
      if (workflowName && (!candidate || !validateWorkflow(candidate, true))) return null;
      const id = randomUUID();
      const at = now();
      const evidence = evidenceOf(task);
      db.prepare(`INSERT INTO learning_feedback(id,task_id,at,rating,correction,correction_kind,workflow_name,evidence) VALUES (?,?,?,?,?,?,?,?)`)
        .run(id, taskId, at, rating, correction, correctionKind, workflowName, JSON.stringify(evidence));
      event(taskId, "feedback-recorded", { feedbackId: id, rating, corrected: !!correction });
      return { id, at, evidence };
    });
  }

  function addEntry(feedbackId, kind, title, text, active, plan, at) {
    const id = randomUUID();
    db.prepare("INSERT INTO learning_entries(id,kind,feedback_id,version) VALUES (?,?,?,1)").run(id, kind, feedbackId);
    writeVersion.run(id, 1, title, text, Number(active), plan ? JSON.stringify(plan) : null, at, null);
  }

  // Reviews organize locally observed outcomes and explicit user corrections.
  // The review path does not enqueue workflow work or call a model.
  function reviewRecord(at, trigger, dailySlot = null) {
    const config = JSON.parse(getConfig.get().value);
    const last = db.prepare("SELECT max(at) AS at FROM learning_reviews").get().at;
    const id = randomUUID();
    const day = dailySlot ?? localDay(at);
    const stats = metrics(last === null ? startOfDay(day) : Math.min(last + 1, at), at);
    db.prepare(`INSERT INTO learning_reviews(id,at,trigger,day,daily_slot,stats,entries_created) VALUES (?,?,?,?,?,?,0)`)
      .run(id, at, trigger, day, dailySlot, JSON.stringify(stats));
    const pending = db.prepare("SELECT * FROM learning_feedback WHERE review_id IS NULL ORDER BY at,id LIMIT 200").all();
    let entriesCreated = 0;
    const markReviewed = db.prepare("UPDATE learning_feedback SET review_id=? WHERE id=?");
    for (const comment of pending) {
      const prior = JSON.parse(comment.evidence);
      const task = taskById.get(comment.task_id);
      const current = evidenceOf(task);
      const matched = prior.verified && current.verified && prior.resultDigest === current.resultDigest &&
        prior.taskUpdatedAt === current.taskUpdatedAt;
      if (comment.correction) {
        addEntry(comment.id, comment.correction_kind, "Task correction", comment.correction, config.autoApply && matched, null, at);
        entriesCreated++;
      }
      if (comment.workflow_name && matched) {
        const candidate = workflowSnapshot(task);
        const validated = candidate && validateWorkflow(candidate, true);
        if (validated) {
          const multi = validated.input.operations;
          const plan = multi ? { version: 2, operations: multi } : { version: 1, operation: validated.input.operation };
          const text = multi ? `Creates and checks ${multi.length} files in a fresh task workspace.` : "Creates and checks a file in a fresh task workspace.";
          addEntry(comment.id, "workflow", comment.workflow_name, text, true, plan, at);
          entriesCreated++;
        }
      }
      markReviewed.run(id, comment.id);
    }
    db.prepare("UPDATE learning_reviews SET entries_created=? WHERE id=?").run(entriesCreated, id);
    return { id, at, trigger, day, stats, entriesCreated };
  }

  function review() {
    return atomic(() => reviewRecord(now(), "manual"));
  }

  function revise(current, fields, restoredFrom = null) {
    const nextVersion = current.version + 1;
    writeVersion.run(current.id, nextVersion, fields.title, fields.text, Number(fields.active), fields.plan, now(), restoredFrom);
    db.prepare("UPDATE learning_entries SET version=? WHERE id=?").run(nextVersion, current.id);
    return entryView(entryHead.get(current.id));
  }

  function edit(id, value) {
    if (typeof id !== "string" || !record(value)) return null;
    return atomic(() => {
      const current = entryHead.get(id);
      if (!current) return null;
      const title = cleanText(value.title ?? current.title, 100);
      const text = cleanText(value.text ?? current.text, 2000);
      const active = value.active ?? !!current.active;
      if (!title || !text || typeof active !== "boolean") return null;
      if (title === current.title && text === current.text && active === !!current.active) return entryView(current);
      return revise(current, { title, text, active, plan: current.plan });
    });
  }

  function undo(id) {
    if (typeof id !== "string") return null;
    return atomic(() => {
      const current = entryHead.get(id);
      if (!current) return null;
      if (current.version === 1) return current.active ? revise(current, { ...current, active: 0 }, 1) : null;
      const previous = db.prepare("SELECT * FROM learning_versions WHERE entry_id=? AND version=?").get(id, current.version - 1);
      return revise(current, previous, previous.version);
    });
  }

  /** Removes one remembered item for good: every version of its text and plan is blanked, its schedules are switched off, and it no longer appears. */
  function forget(id) {
    if (typeof id !== "string") return null;
    return atomic(() => {
      const current = entryHead.get(id);
      if (!current) return null;
      db.prepare("UPDATE learning_versions SET title='Removed',text='',plan=NULL,active=0 WHERE entry_id=?").run(id);
      db.prepare("UPDATE learning_feedback SET correction='',workflow_name='' WHERE id=?").run(current.feedback_id);
      const schedules = db.prepare("SELECT id FROM learning_schedules WHERE workflow_id=? AND enabled=1").all(id);
      db.prepare("UPDATE learning_schedules SET enabled=0 WHERE workflow_id=?").run(id);
      for (const schedule of schedules) revokeScheduled?.(schedule.id);
      return { id, forgotten: true };
    });
  }

  function workflowEntry(workflow, grant) {
    if (!workflow?.active || workflow.steered || workflow.kind !== "workflow" || !workflow.plan || grant !== true) return null;
    const validated = validateWorkflow(JSON.parse(workflow.plan), grant);
    if (!validated?.grant || !validated.input) return null;
    return {
      ...validated, title: workflow.title, source: "direct",
      input: { ...validated.input, prompt: "Run workflow " + workflow.title, workflow: { id: workflow.id, version: workflow.version } },
    };
  }

  function workflowTask(workflow, grant, key = null) {
    const entry = workflowEntry(workflow, grant);
    if (!entry) return null;
    const result = enqueueRecord({ ...entry, key });
    if (result?.created) event(result.taskId, "workflow-replay", { workflowId: workflow.id, version: workflow.version });
    return result;
  }

  function replay(id, value) {
    if (typeof id !== "string" || !record(value) || value.approved !== true || value.grant !== true) return null;
    return atomic(() => {
      const workflow = entryHead.get(id);
      if (!workflow || value.workflowVersion !== workflow.version) return null;
      return workflowTask(workflow, value.grant);
    });
  }

  function workflowSourceAvailable(id) {
    const workflow = entryHead.get(id);
    return workflow?.kind === "workflow" && !workflow.steered;
  }

  function workflowReplayEntry(id, version) {
    if (typeof id !== "string" || !Number.isSafeInteger(version) || version < 1) return null;
    const workflow = entryHead.get(id);
    return workflow?.version === version ? workflowEntry(workflow, true) : null;
  }

  function scheduledRunCurrent(taskId) {
    const occurrence = db.prepare(`SELECT o.workflow_version,s.workflow_id,s.enabled FROM learning_occurrences o
      JOIN learning_schedules s ON s.id=o.schedule_id WHERE o.task_id=?`).get(taskId);
    if (!occurrence) return true;
    const workflow = entryHead.get(occurrence.workflow_id);
    return !!occurrence.enabled && !!workflow?.active && !workflow.steered && workflow.version === occurrence.workflow_version;
  }

  function schedule(value) {
    if (!record(value) || typeof value.enabled !== "boolean" ||
        (value.id !== undefined && typeof value.id !== "string")) return null;
    return atomic(() => {
      const byId = db.prepare("SELECT * FROM learning_schedules WHERE id=?");
      const prior = value.id ? byId.get(value.id) : null;
      if (value.id && !prior) return null;
      if (!value.enabled) {
        if (!prior) return null;
        db.prepare("UPDATE learning_schedules SET enabled=0 WHERE id=?").run(prior.id);
        revokeScheduled?.(prior.id);
        return scheduleView(byId.get(prior.id));
      }
      const time = value.time ?? prior?.time;
      const workflowId = value.workflowId ?? prior?.workflow_id;
      const weekday = value.weekday === undefined ? prior?.weekday ?? null : value.weekday;
      const mobileGrant = value.mobileRoutineGrantId === undefined ? prior?.mobile_routine_grant_id ?? null : value.mobileRoutineGrantId;
      if (typeof time !== "string" || !timePattern.test(time) || typeof workflowId !== "string" || value.approved !== true ||
          (weekday !== null && (!Number.isInteger(weekday) || weekday < 0 || weekday > 6)) ||
          (mobileGrant !== null && (typeof mobileGrant !== "string" || !scheduledMobile?.current(mobileGrant, workflowId, value.workflowVersion)))) return null;
      if (prior && prior.workflow_id !== workflowId) return null;
      const workflow = entryHead.get(workflowId);
      if (!workflow?.active || workflow.steered || workflow.kind !== "workflow" || value.workflowVersion !== workflow.version ||
          !validateWorkflow(JSON.parse(workflow.plan), true)) return null;

      const existing = db.prepare("SELECT * FROM learning_schedules WHERE workflow_id=? AND time=?").get(workflowId, time);
      if (existing && prior && existing.id !== prior.id) return null;
      if (existing?.enabled && existing.workflow_version === workflow.version && existing.weekday === weekday &&
          existing.mobile_routine_grant_id === mobileGrant) return scheduleView(existing, workflow);
      const id = prior?.id ?? existing?.id ?? randomUUID();
      const at = now();
      const today = localDay(at);
      const first = localTime(at) <= time ? today : dayOffset(today, 1);
      const firstDue = weekday === null ? first : dayOffset(first, (weekday - new Date(startOfDay(first)).getDay() + 7) % 7);
      const recorded = db.prepare("SELECT 1 FROM learning_occurrences WHERE schedule_id=? AND day=?").get(id, firstDue);
      const nextDay = recorded ? dayOffset(firstDue, weekday === null ? 1 : 7) : firstDue;
      if (prior?.enabled || existing?.enabled) revokeScheduled?.(id);
      db.prepare(`INSERT INTO learning_schedules(id,workflow_id,workflow_version,time,enabled,next_day,approved_at,weekday,mobile_routine_grant_id) VALUES (?,?,?,?,1,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET workflow_id=excluded.workflow_id,workflow_version=excluded.workflow_version,
        time=excluded.time,enabled=1,next_day=excluded.next_day,approved_at=excluded.approved_at,
        weekday=excluded.weekday,mobile_routine_grant_id=excluded.mobile_routine_grant_id`)
        .run(id, workflowId, workflow.version, time, nextDay, at, weekday, mobileGrant);
      return scheduleView(byId.get(id), workflow);
    });
  }

  function tick() {
    return atomic(() => {
      const at = now();
      const today = localDay(at);
      const currentTime = localTime(at);
      const { value, effective_day: effectiveDay } = getConfig.get();
      const config = JSON.parse(value);
      const dueReview = currentTime >= config.time ? today : dayOffset(today, -1);
      const existingReview = db.prepare("SELECT 1 FROM learning_reviews WHERE daily_slot>=? LIMIT 1");
      const reviewed = config.enabled && dueReview >= effectiveDay && !existingReview.get(dueReview)
        ? reviewRecord(at, "daily", dueReview) : null;
      const scheduled = [];
      const dueSchedules = db.prepare(`SELECT * FROM learning_schedules
        WHERE enabled=1 AND (next_day<? OR (next_day=? AND time<=?)) ORDER BY next_day, id LIMIT 32`).all(today, today, currentTime);
      const hasOccurrence = db.prepare("SELECT 1 FROM learning_occurrences WHERE schedule_id=? AND day=?");
      const insertOccurrence = db.prepare(`INSERT INTO learning_occurrences(schedule_id,day,task_id,workflow_version,created_at)
        VALUES (?,?,?,?,?)`);
      const advance = db.prepare("UPDATE learning_schedules SET next_day=? WHERE id=?");
      for (const item of dueSchedules) {
        const workflow = entryHead.get(item.workflow_id);
        const mobileGrant = item.mobile_routine_grant_id;
        if (!workflow?.active || workflow.version !== item.workflow_version ||
            (mobileGrant && !scheduledMobile?.current(mobileGrant, item.workflow_id, item.workflow_version))) {
          db.prepare("UPDATE learning_schedules SET enabled=0 WHERE id=?").run(item.id);
          continue;
        }
        if (!hasOccurrence.get(item.id, item.next_day)) {
          const run = mobileGrant ? scheduledMobile.run(mobileGrant, `scheduled-${item.id}-${item.next_day}`)
            : workflowTask(workflow, true, `workflow:${item.id}:${item.next_day}`);
          if (!run) {
            db.prepare("UPDATE learning_schedules SET enabled=0 WHERE id=?").run(item.id);
            continue;
          }
          insertOccurrence.run(item.id, item.next_day, run.taskId, workflow.version, at);
          event(run.taskId, "scheduled-occurrence", { scheduleId: item.id, day: item.next_day });
          scheduled.push({ id: item.id, day: item.next_day, taskId: run.taskId });
        }
        advance.run(dayOffset(item.next_day, item.weekday === null ? 1 : 7), item.id);
      }
      return { review: reviewed, scheduled };
    });
  }

  function exportData() {
    const allEntries = db.prepare(learningRows + " WHERE e.version>0 AND NOT EXISTS (SELECT 1 FROM learning_versions h WHERE h.entry_id=e.id AND h.version=e.version AND h.text='') ORDER BY e.id,v.version").all().map(row => entryView(row, true));
    return {
      ...get(), version: 1, exportedAt: now(), revisions: allEntries,
      history: db.prepare("SELECT * FROM learning_reviews ORDER BY at,rowid").all().map(reviewView),
      feedback: db.prepare("SELECT * FROM learning_feedback ORDER BY at,id").all().map(row => ({ ...row, evidence: feedbackEvidence(row.evidence) })),
    };
  }

  function context(prompt) {
    const words = text => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu));
    const selected = cleanText(prompt, 12_000);
    if (!selected) return [];
    const terms = words(selected);
    const candidates = db.prepare(learningRows + ` WHERE v.version=e.version AND v.active=1 AND e.kind!='workflow'
      ORDER BY v.updated_at DESC,e.id LIMIT 100`).all();
    return candidates.map(({ kind, text }) => ({ kind, text, matches: [...words(text)].filter(word => terms.has(word)).length }))
      .filter(memory => memory.matches > 0).sort((left, right) => right.matches - left.matches).slice(0, 4)
      .map(({ kind, text }) => ({ kind, text: text.slice(0, 750) }));
  }

  return { get, settings, feedback, review, edit, undo, forget, replay, schedule, tick, exportData, context, workflowSourceAvailable, workflowReplayEntry,
    scheduledRunCurrent };
}
