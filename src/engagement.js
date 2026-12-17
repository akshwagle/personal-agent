import { createHash, randomUUID } from "node:crypto";
import { validateSubscription } from "./web-push.js";
import { validateFcmSubscription } from "./fcm-push.js";
import { activeMacFileShareForEvent } from "./mobile-mac-files.js";

const copy = {
  completed: "A task completed.",
  blocked: "A task needs your attention.",
  paused: "A task is paused.",
  decision: "A task is ready for your review.",
  failed: "A task encountered a problem.",
  cancelled: "A task was cancelled.",
  reminder: "A reminder is due.",
  digest: "Your activity digest is ready.",
  suggestion: "A suggestion is ready to review.",
};
const kinds = Object.keys(copy);
const notificationSources = ["slack", "chat", "files", "system", "calendar", "gmail", "drive", "github"];
const notificationSourcesVersion = 4;
const defaultSettings = { enabled: false, kinds: ["blocked", "decision", "reminder"], quietStart: "22:00", quietEnd: "08:00", timeZone: null };
const defaultDigest = { daily: false, weekly: false, time: "09:00", timeZone: null };
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const refPattern = /^[A-Za-z0-9_-]{1,120}$/;
const taskPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const slackReplyReviewKind = "slack-reply-review";
const slackReplyReviewPrefix = slackReplyReviewKind + ":";
const dayMs = 86_400_000;
const morningFreshness = { calendar: dayMs, gmail: 7 * dayMs, slack: 7 * dayMs, github: dayMs, reelmind: 7 * dayMs };
const googleConnectionNames = { calendar: "Google Calendar", gmail: "Gmail", "gmail:mcp": "Gmail MCP pilot", contacts: "Google Contacts",
  drive: "Google Drive", "drive:mcp": "Drive MCP pilot" };
const googleBindingPattern = /^[a-f0-9]{48}$/;
const morningLimit = 8;
const morningMcpCandidateLimit = 32;
const maxDeliveries = 50;
const maxAttempts = 6;
const leaseMs = 60_000;

export function reminderTitle(value) {
  return typeof value === "string" && value.length <= 160 && !/[\u0000-\u001f\u007f]/u.test(value) ? value.trim() || null : null;
}

function pagination(limit, fallback = 30) {
  return Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 100) : fallback;
}

function validRef(value) {
  return typeof value === "string" && refPattern.test(value);
}

function timeZoneName(value) {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 100) return undefined;
  try { return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone; }
  catch { return undefined; }
}

function inQuietHours(at, { quietStart, quietEnd, timeZone }) {
  if (quietStart === quietEnd) return false;
  const local = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    ...(timeZone ? { timeZone } : {}) }).format(at);
  return quietStart < quietEnd ? local >= quietStart && local < quietEnd : local >= quietStart || local < quietEnd;
}

function notificationKind(event) {
  return `CASE WHEN ${event}.kind='${slackReplyReviewKind}' THEN 'decision' ELSE ${event}.kind END`;
}

function isSlackReplyReview(row) {
  return row.storedKind === slackReplyReviewKind || row.eventKey.startsWith(slackReplyReviewPrefix);
}

function notificationSource(event, task) {
  const mode = `json_extract(${task}.input,'$.mode')`;
  const operation = `json_extract(${task}.input,'$.action.operation')`;
  const service = `json_extract(${task}.input,'$.connection.service')`;
  return `CASE
    WHEN ${event}.file_share_id IS NOT NULL THEN 'files'
    WHEN ${event}.kind='${slackReplyReviewKind}' THEN 'slack'
    WHEN ${event}.kind IN ('reminder','digest') THEN 'system'
    WHEN ${mode}='external-action-batch' OR (${mode}='external-action' AND ${operation} IN ('slack.reply','slack.post','slack.dm'))
      OR (${mode}='connection' AND ${service}='slack') THEN 'slack'
    WHEN ${mode}='calendar' OR (${mode}='external-action' AND ${operation}='calendar.create') THEN 'calendar'
    WHEN (${mode}='external-action' AND ${operation}='gmail.send') OR (${mode}='connection' AND ${service}='gmail') THEN 'gmail'
    WHEN (${mode}='external-action' AND ${operation} IN ('drive.folder.createLimited','drive.blob.replaceText','drive.blob.createText','drive.file.shareReader'))
      OR (${mode}='connection' AND ${service}='drive') THEN 'drive'
    WHEN (${mode}='external-action' AND ${operation}='github.createDraftRelease') OR (${mode}='connection' AND ${service}='github') THEN 'github'
    WHEN ${mode} IN ('chat','draft') OR (${mode} IS NULL AND ${task}.source='direct') THEN 'chat'
    WHEN ${mode} IN ('workspace','organize') THEN 'files'
    ELSE 'system' END`;
}

function taskPath(id) {
  return "/?task=" + id + "#task-detail";
}

function localClock(timeZone) {
  const format = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", hourCycle: "h23", calendar: "iso8601", numberingSystem: "latn", ...(timeZone ? { timeZone } : {}) });
  return at => {
    const { year, month, day, hour, minute } = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
    return { day: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
  };
}

const dateAtUTC = day => Date.parse(day + "T00:00:00Z");
const offsetDate = (day, days) => new Date(dateAtUTC(day) + days * dayMs).toISOString().slice(0, 10);

function mondayOf(day) {
  const weekday = new Date(dateAtUTC(day)).getUTCDay();
  return offsetDate(day, -((weekday + 6) % 7));
}

function evidenceLink({ id, at }) {
  return { taskId: id, taskPath: taskPath(id), at };
}

function evidenceStatus(source, row, time, notes = []) {
  if (!row) return { source, status: "missing", lastEvidenceAt: null, notes };
  const stale = time - row.at >= morningFreshness[source];
  return { source, status: stale ? "stale" : notes.length ? "partial" : "ready", lastEvidenceAt: row.at,
    evidence: evidenceLink(row), notes };
}

function calendarToday(receipt, time, clock, day) {
  if (!receipt) return { events: [], notes: ["no_saved_calendar_read"] };
  if (!receipt.events) return { events: [], notes: ["calendar_receipt_has_no_event_details"] };
  const { events, truncated, recurrence } = receipt.events;
  if (!Array.isArray(events) || events.length > 40) return { events: [], notes: ["calendar_receipt_has_no_event_details"] };
  const from = Date.parse(receipt.time_min);
  const to = Date.parse(receipt.time_max);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return { events: [], notes: ["calendar_receipt_has_no_event_details"] };
  const usable = events.filter(event => event && typeof event.title === "string" && event.title.length <= 240 &&
    typeof event.allDay === "boolean" && typeof event.start === "string" && typeof event.end === "string" && event.start < event.end &&
    [event.start, event.end].every(value => Number.isFinite(Date.parse(value)) && (event.allDay ? value.length === 10 : value.endsWith("Z"))) &&
    (event.allDay || (Date.parse(event.start) < to && Date.parse(event.end) > from)));
  const notes = [];
  if (usable.length !== events.length) notes.push("calendar_event_details_incomplete");
  if (truncated) notes.push("calendar_read_was_limited");
  if (recurrence === "not-expanded") notes.push("calendar_recurrence_not_expanded");
  if (from > time || clock(to).day <= day) notes.push("calendar_read_covers_part_of_day");
  if (usable.some(event => event.allDay)) notes.push("all_day_dates_use_calendar_zone");
  const today = usable.filter(({ allDay, start, end }) => allDay ? start <= day && day < end
    : Date.parse(end) > time && clock(Math.max(time, Date.parse(start))).day === day);
  const ordered = today.sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start));
  if (ordered.length > morningLimit) notes.push("brief_event_limit");
  return { events: ordered.slice(0, morningLimit).map(({ title, start, end, allDay }) => ({
    title, start, end, allDay, evidence: evidenceLink(receipt),
  })), notes };
}

export function createEngagement(db, { now = Date.now, atomic, macFileShares = false, taskDeliveryCurrent = () => true,
  slackReplyReviewCurrent = () => false, googleMcpReceipt = () => null }) {
  const transact = work => db.isTransaction ? work() : atomic(work);
  const shareActive = macFileShares ? activeMacFileShareForEvent : "0";
  db.exec(`
    CREATE TABLE IF NOT EXISTS engagement_preferences (
      device_id TEXT PRIMARY KEY, value TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_subscriptions (
      device_id TEXT PRIMARY KEY, value TEXT NOT NULL, endpoint_hash TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_expired_fcm (
      device_id TEXT PRIMARY KEY, endpoint_hash TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_reminders (
      id TEXT PRIMARY KEY, task_id TEXT UNIQUE REFERENCES tasks(id), device_id TEXT, title TEXT NOT NULL,
      due_at INTEGER NOT NULL, created_at INTEGER NOT NULL, fired_at INTEGER, cancelled_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS engagement_reminders_due ON engagement_reminders(due_at) WHERE fired_at IS NULL AND cancelled_at IS NULL;
    CREATE TABLE IF NOT EXISTS engagement_events (
      id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, task_id TEXT REFERENCES tasks(id), device_id TEXT,
      reminder_id TEXT REFERENCES engagement_reminders(id), at INTEGER NOT NULL, file_share_id TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS engagement_events_device ON engagement_events(device_id,at DESC);
    CREATE TABLE IF NOT EXISTS engagement_digest_schedules (
      device_id TEXT PRIMARY KEY, value TEXT NOT NULL, daily_since INTEGER, weekly_since INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_digests (
      event_id TEXT PRIMARY KEY REFERENCES engagement_events(id), payload TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_deliveries (
      id TEXT PRIMARY KEY REFERENCES engagement_events(id), device_id TEXT NOT NULL, next_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, lease TEXT, lease_until INTEGER, delivered_at INTEGER, aborted_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS engagement_deliveries_due ON engagement_deliveries(next_at) WHERE delivered_at IS NULL AND aborted_at IS NULL;
    CREATE TABLE IF NOT EXISTS engagement_suggestions (
      id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('dismissed','accepted','snoozed')),
      updated_at INTEGER NOT NULL, snoozed_until INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_connection_attention (
      service TEXT PRIMARY KEY, binding_digest TEXT NOT NULL, id TEXT NOT NULL UNIQUE, first_seen_at INTEGER NOT NULL
    ) STRICT;
  `);
  transact(() => {
    if (!db.prepare("PRAGMA table_info(engagement_events)").all().some(row => row.name === "file_share_id")) {
      db.exec("ALTER TABLE engagement_events ADD COLUMN file_share_id TEXT");
    }
  });
  // These providers followed System before they had their own filters.
  // Apply each migration once so an explicit provider choice survives restart.
  transact(() => db.exec(`
    UPDATE engagement_preferences AS p SET value=json_set(
      CASE WHEN EXISTS (SELECT 1 FROM json_each(p.value,'$.sources') s WHERE s.value='system')
        AND NOT EXISTS (SELECT 1 FROM json_each(p.value,'$.sources') s WHERE s.value='calendar')
        THEN json_insert(value,'$.sources[#]','calendar') ELSE value END,
      '$.sourcesVersion',1)
      WHERE json_type(value,'$.sources')='array' AND json_type(value,'$.sourcesVersion') IS NULL;
    UPDATE engagement_preferences AS p SET value=json_set(
      CASE WHEN EXISTS (SELECT 1 FROM json_each(p.value,'$.sources') s WHERE s.value='system')
        AND NOT EXISTS (SELECT 1 FROM json_each(p.value,'$.sources') s WHERE s.value='gmail')
        THEN json_insert(value,'$.sources[#]','gmail') ELSE value END,
      '$.sourcesVersion',2)
      WHERE json_type(value,'$.sources')='array' AND json_extract(value,'$.sourcesVersion')=1;
    UPDATE engagement_preferences AS p SET value=json_set(
      CASE WHEN EXISTS (SELECT 1 FROM json_each(p.value,'$.sources') s WHERE s.value='system')
        AND NOT EXISTS (SELECT 1 FROM json_each(p.value,'$.sources') s WHERE s.value='drive')
        THEN json_insert(value,'$.sources[#]','drive') ELSE value END,
      '$.sourcesVersion',3)
      WHERE json_type(value,'$.sources')='array' AND json_extract(value,'$.sourcesVersion')=2;
    UPDATE engagement_preferences AS p SET value=json_set(
      CASE WHEN EXISTS (SELECT 1 FROM json_each(p.value,'$.sources') s WHERE s.value='system')
        AND NOT EXISTS (SELECT 1 FROM json_each(p.value,'$.sources') s WHERE s.value='github')
        THEN json_insert(value,'$.sources[#]','github') ELSE value END,
      '$.sourcesVersion',${notificationSourcesVersion})
      WHERE json_type(value,'$.sources')='array' AND json_extract(value,'$.sourcesVersion')=3;
    DROP TRIGGER IF EXISTS engagement_enqueue_delivery;
    DROP TRIGGER IF EXISTS engagement_enqueue_filtered_delivery;
    CREATE TRIGGER engagement_enqueue_filtered_delivery AFTER INSERT ON engagement_events
    WHEN NEW.device_id IS NOT NULL
    BEGIN
      INSERT INTO engagement_deliveries(id,device_id,next_at)
      SELECT NEW.id, NEW.device_id, NEW.at
      FROM engagement_preferences p JOIN engagement_subscriptions s ON s.device_id=p.device_id
      LEFT JOIN tasks t ON t.id=NEW.task_id
      WHERE p.device_id=NEW.device_id AND json_extract(p.value,'$.enabled')=1
        AND ${notificationKind("NEW")} IN (SELECT value FROM json_each(p.value,'$.kinds'))
        AND (json_type(p.value,'$.sources') IS NULL OR ${notificationSource("NEW", "t")} IN (SELECT value FROM json_each(p.value,'$.sources')));
    END;
  `));

  const task = db.prepare(`SELECT id, state, updated_at, json_extract(input,'$.mobileDeviceId') AS device_id FROM tasks WHERE id=?`);
  const reminderById = db.prepare("SELECT * FROM engagement_reminders WHERE id=?");
  const reminderByTask = db.prepare("SELECT * FROM engagement_reminders WHERE task_id=?");
  const preference = db.prepare("SELECT value FROM engagement_preferences WHERE device_id=?");
  const deviceSubscription = db.prepare("SELECT value FROM engagement_subscriptions WHERE device_id=?");
  const deviceDigest = db.prepare("SELECT * FROM engagement_digest_schedules WHERE device_id=?");
  const eventByKey = db.prepare("SELECT id,kind,task_id,device_id,reminder_id,at FROM engagement_events WHERE dedupe_key=?");

  function owner(taskId) {
    return typeof taskId === "string" && taskPattern.test(taskId) ? task.get(taskId) : null;
  }

  function audience(taskId, deviceId) {
    if (deviceId !== undefined && deviceId !== null && !validRef(deviceId)) return null;
    const origin = taskId == null ? null : owner(taskId);
    if (taskId != null && (!origin || (deviceId != null && origin.device_id !== deviceId))) return null;
    return { task: origin, deviceId: origin?.device_id ?? deviceId ?? null };
  }

  function recordEvent({ kind, taskId = null, deviceId, key, at = now(), reminderId = null }) {
    const scoped = audience(taskId, deviceId);
    if (!scoped || (kind !== slackReplyReviewKind && !Object.hasOwn(copy, kind))) return null;
    const eventKey = key ?? (scoped.task ? `state:${scoped.task.id}:${kind}:${scoped.task.updated_at}` : null);
    if (typeof eventKey !== "string" || !eventKey || eventKey.length > 200) return null;
    const id = randomUUID();
    db.prepare(`INSERT INTO engagement_events(id,dedupe_key,kind,task_id,device_id,reminder_id,at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(dedupe_key) DO NOTHING`).run(id, eventKey, kind, taskId, scoped.deviceId, reminderId, at);
    const saved = eventByKey.get(eventKey);
    return saved?.kind === kind && saved.task_id === taskId && saved.device_id === scoped.deviceId && saved.reminder_id === reminderId ? saved.id : null;
  }

  function record(value) {
    if (!value || ["reminder", "digest", "suggestion", slackReplyReviewKind].includes(value.kind)) return null;
    const { kind, taskId, deviceId, key } = value;
    if (typeof key === "string" && key.startsWith(slackReplyReviewPrefix)) return null;
    return recordEvent({ kind, taskId, deviceId, key });
  }

  function recordSlackReplyReview({ requestId, deviceId, at = now() }) {
    if (!db.isTransaction || typeof requestId !== "string" || !taskPattern.test(requestId) ||
        typeof deviceId !== "string" || !taskPattern.test(deviceId) || !Number.isSafeInteger(at)) {
      throw new Error("Slack review notifications require a scoped transaction.");
    }
    // Older workers cannot send this alert under their public decision preference.
    const id = recordEvent({ kind: slackReplyReviewKind, deviceId, key: slackReplyReviewPrefix + requestId, at });
    if (!id) throw new Error("Slack review notification conflicts with an existing event.");
    return id;
  }

  function cancelSlackReplyReview(requestId) {
    if (!db.isTransaction || typeof requestId !== "string" || !taskPattern.test(requestId)) return false;
    return db.prepare(`UPDATE engagement_deliveries SET aborted_at=?,lease=NULL,lease_until=NULL
      WHERE delivered_at IS NULL AND aborted_at IS NULL
        AND id=(SELECT id FROM engagement_events WHERE dedupe_key=? AND kind=? AND task_id IS NULL AND file_share_id IS NULL)`)
      .run(now(), slackReplyReviewPrefix + requestId, slackReplyReviewKind).changes === 1;
  }

  function activeSlackReplyReview(row, deviceId, time) {
    if (!deviceId || row.eventDevice !== deviceId || row.storedKind !== slackReplyReviewKind || !row.eventKey.startsWith(slackReplyReviewPrefix) ||
        row.task_id || row.file_share_id || row.reminder_id) return null;
    const requestId = row.eventKey.slice(slackReplyReviewPrefix.length);
    if (!taskPattern.test(requestId)) return null;
    const expiresAt = slackReplyReviewCurrent(deviceId, requestId);
    return Number.isSafeInteger(expiresAt) && expiresAt > time ? { requestId, expiresAt } : null;
  }

  function recordMacFileShare({ shareId, taskId, deviceId, at }) {
    if (!db.isTransaction || !macFileShares || ![shareId, taskId, deviceId].every(id => typeof id === "string" && taskPattern.test(id))) {
      throw new Error("File share notifications require an active share transaction.");
    }
    const saved = db.prepare(`INSERT INTO engagement_events(id,dedupe_key,kind,task_id,device_id,at,file_share_id)
      SELECT e.file_share_id, 'mac-file-share:' || e.file_share_id, 'completed', e.task_id, e.device_id, ?, e.file_share_id
      FROM (SELECT ? AS file_share_id, ? AS task_id, ? AS device_id) e WHERE ${shareActive}`).run(at, shareId, taskId, deviceId);
    if (saved.changes !== 1) throw new Error("File share notification has no matching active share.");
  }

  function cancelMacFileShare(shareId) {
    if (!db.isTransaction || !macFileShares || typeof shareId !== "string" || !taskPattern.test(shareId)) return false;
    return db.prepare(`UPDATE engagement_deliveries SET aborted_at=?,lease=NULL,lease_until=NULL
      WHERE id=? AND delivered_at IS NULL AND aborted_at IS NULL`).run(now(), shareId).changes === 1;
  }

  function cancelTaskDeliveries(taskId) {
    return db.prepare(`UPDATE engagement_deliveries SET aborted_at=?,lease=NULL,lease_until=NULL
      WHERE delivered_at IS NULL AND aborted_at IS NULL AND id IN (SELECT id FROM engagement_events WHERE task_id=?)`)
      .run(now(), taskId).changes;
  }

  function recordWorkflowSuggestion(taskId) {
    const origin = task.get(taskId);
    if (!origin || origin.state !== "completed") return null;
    const deviceId = origin.device_id ?? undefined;
    const suggestion = suggestions({ deviceId, limit: 100 }).find(card => card.kind === "workflow" &&
      card.evidence.some(item => item.taskId === taskId));
    if (!suggestion) return null;
    return recordEvent({ kind: "suggestion", taskId, deviceId, key: "suggestion:" + suggestion.id });
  }

  function reminderView(row) {
    return { id: row.id, title: row.title, taskId: row.task_id, deviceId: row.device_id, at: row.due_at,
      createdAt: row.created_at, firedAt: row.fired_at, cancelledAt: row.cancelled_at };
  }

  function scheduleReminder({ title, at, taskId = null, deviceId } = {}) {
    title = reminderTitle(title);
    if (!title || !Number.isSafeInteger(at) || at < 0 || at > 8.64e15) return null;
    const schedule = () => {
      const scoped = audience(taskId, deviceId);
      if (!scoped) return null;
      const previous = taskId ? reminderByTask.get(taskId) : null;
      if (previous) return previous.title === title && previous.due_at === at && previous.device_id === scoped.deviceId ? reminderView(previous) : null;
      const id = randomUUID();
      const time = now();
      if (at > time + 366 * dayMs) return null;
      db.prepare("INSERT INTO engagement_reminders(id,task_id,device_id,title,due_at,created_at) VALUES (?,?,?,?,?,?)")
        .run(id, taskId, scoped.deviceId, title, at, time);
      return reminderView(reminderById.get(id));
    };
    return transact(schedule);
  }

  function cancelReminder(id, { deviceId } = {}) {
    if (!validRef(id) || (deviceId !== undefined && !validRef(deviceId))) return false;
    return db.prepare(`UPDATE engagement_reminders SET cancelled_at=?
      WHERE id=? AND fired_at IS NULL AND cancelled_at IS NULL AND (? IS NULL OR device_id=?)`)
      .run(now(), id, deviceId ?? null, deviceId ?? null).changes === 1;
  }

  function reminders({ deviceId, limit } = {}) {
    if (deviceId !== undefined && !validRef(deviceId)) return [];
    return db.prepare(`SELECT * FROM engagement_reminders WHERE fired_at IS NULL AND cancelled_at IS NULL AND (? IS NULL OR device_id=?)
      ORDER BY due_at,id LIMIT ?`).all(deviceId ?? null, deviceId ?? null, pagination(limit)).map(reminderView);
  }

  function digestSchedule(deviceId, value) {
    if (!validRef(deviceId)) return null;
    if (value === undefined) {
      const current = deviceDigest.get(deviceId);
      return current ? JSON.parse(current.value) : { ...defaultDigest };
    }
    if (!value || typeof value.daily !== "boolean" || typeof value.weekly !== "boolean" ||
        typeof value.time !== "string" || !timePattern.test(value.time)) return null;
    const timeZone = timeZoneName(value.timeZone ?? null);
    if (timeZone === undefined) return null;
    const next = { daily: value.daily, weekly: value.weekly, time: value.time, timeZone };
    return transact(() => {
      const previous = deviceDigest.get(deviceId);
      const time = now();
      db.prepare(`INSERT INTO engagement_digest_schedules(device_id,value,daily_since,weekly_since) VALUES (?,?,?,?)
        ON CONFLICT(device_id) DO UPDATE SET value=excluded.value,daily_since=excluded.daily_since,weekly_since=excluded.weekly_since`)
        .run(deviceId, JSON.stringify(next), value.daily ? previous?.daily_since ?? time : null, value.weekly ? previous?.weekly_since ?? time : null);
      return next;
    });
  }

  function digestCounts(deviceId, start, end, clock) {
    const activity = db.prepare(`SELECT e.kind,e.at,e.task_id FROM engagement_events e
      LEFT JOIN tasks t ON t.id=e.task_id
      WHERE e.device_id=? AND e.at>=? AND e.at<? AND e.kind NOT IN ('digest','suggestion')
        AND (e.task_id IS NULL OR json_extract(t.input,'$.mobileDeviceId')=?)
      ORDER BY e.at DESC,e.rowid DESC`).iterate(deviceId, dateAtUTC(start) - dayMs, dateAtUTC(end) + 2 * dayMs, deviceId);
    const counts = { completed: 0, attention: 0, cancelled: 0, reminders: 0 };
    const seen = new Set();
    for (const row of activity) {
      const { day } = clock(row.at);
      if (day < start || day > end) continue;
      if (row.kind === "reminder") { counts.reminders++; continue; }
      if (!row.task_id || seen.has(row.task_id)) continue;
      seen.add(row.task_id);
      if (row.kind === "completed") counts.completed++;
      else if (row.kind === "cancelled") counts.cancelled++;
      else counts.attention++;
    }
    return counts;
  }

  function dueDigests(time) {
    const schedules = db.prepare("SELECT * FROM engagement_digest_schedules WHERE daily_since IS NOT NULL OR weekly_since IS NOT NULL").all();
    const fired = [];
    for (const schedule of schedules) {
      const { time: scheduled, timeZone } = JSON.parse(schedule.value);
      const clock = localClock(timeZone);
      const nowLocal = clock(time);
      const due = nowLocal.time >= scheduled ? nowLocal.day : offsetDate(nowLocal.day, -1);
      for (const [frequency, when, since, span] of [
        ["daily", due, schedule.daily_since, 1], ["weekly", mondayOf(due), schedule.weekly_since, 7],
      ]) {
        if (since === null || when < clock(since).day) continue;
        const start = offsetDate(when, -span);
        const end = offsetDate(when, -1);
        const key = `digest:${schedule.device_id}:${frequency}:${start}`;
        if (eventByKey.get(key)) continue;
        const payload = { frequency, start, end, counts: digestCounts(schedule.device_id, start, end, clock),
          suggestionCount: suggestions({ deviceId: schedule.device_id }).length };
        const id = recordEvent({ kind: "digest", deviceId: schedule.device_id, key, at: time });
        if (!id) continue;
        db.prepare("INSERT INTO engagement_digests(event_id,payload) VALUES (?,?)").run(id, JSON.stringify(payload));
        fired.push(id);
      }
    }
    return fired;
  }

  function tick() {
    return atomic(() => {
      const time = now();
      const ready = db.prepare(`SELECT * FROM engagement_reminders WHERE fired_at IS NULL AND cancelled_at IS NULL AND due_at<=?
        ORDER BY due_at,id LIMIT 100`).all(time);
      const fired = [];
      for (const row of ready) {
        const id = recordEvent({ kind: "reminder", taskId: row.task_id, deviceId: row.device_id,
          reminderId: row.id, key: "reminder:" + row.id, at: time });
        if (id) fired.push(id);
        db.prepare("UPDATE engagement_reminders SET fired_at=? WHERE id=?").run(time, row.id);
      }
      return fired.concat(dueDigests(time));
    });
  }

  function inbox({ deviceId, limit } = {}) {
    if (deviceId !== undefined && !validRef(deviceId)) return [];
    const rows = db.prepare(`SELECT e.id,e.kind AS storedKind,${notificationKind("e")} AS kind,e.at,e.task_id,e.file_share_id,e.reminder_id,
      e.dedupe_key AS eventKey,e.device_id AS eventDevice,r.title AS reminder_title,d.payload AS digest,
      ${notificationSource("e", "t")} AS source,
      json_extract(t.input,'$.mobileDeviceId') AS task_device_id
      FROM engagement_events e LEFT JOIN engagement_reminders r ON r.id=e.reminder_id LEFT JOIN tasks t ON t.id=e.task_id
      LEFT JOIN engagement_digests d ON d.event_id=e.id
      WHERE ((e.file_share_id IS NULL AND (:device IS NULL OR (e.device_id=:device AND (e.task_id IS NULL OR task_device_id=:device))))
        OR (e.file_share_id IS NOT NULL AND (:device IS NULL OR e.device_id=:device) AND ${shareActive}))
        AND (:device IS NOT NULL OR e.kind!='${slackReplyReviewKind}')
      ORDER BY e.at DESC,e.rowid DESC`).iterate({ device: deviceId ?? null });
    const items = [];
    const maxItems = pagination(limit);
    const time = now();
    for (const row of rows) {
      const slackReview = isSlackReplyReview(row);
      const review = slackReview ? activeSlackReplyReview(row, deviceId, time) : null;
      if (slackReview && !review) continue;
      const id = deviceId && row.file_share_id ? row.file_share_id : row.task_id;
      items.push({ id: row.id, kind: row.kind, at: row.at, title: row.reminder_title ?? "Personal Agent",
        body: copy[row.kind], source: row.source, taskId: id, taskPath: id ? taskPath(id) : null, reminderId: row.reminder_id,
        ...(review ? { slackReplyHandoffId: review.requestId } : {}), ...(row.digest ? { digest: JSON.parse(row.digest) } : {}) });
      if (items.length === maxItems) break;
    }
    return items;
  }

  // What the Mac has not announced yet: rows added after the given position, oldest first. A null position only reads it.
  // Every paired device gets its own digest rows with the same title, so the Mac announces only the first for a digest day.
  function alerts(after) {
    const cursor = db.prepare("SELECT coalesce(max(rowid),0) AS cursor FROM engagement_events").get().cursor;
    if (!Number.isSafeInteger(after)) return { cursor, items: [] };
    const rows = db.prepare(`SELECT e.kind AS storedKind,${notificationKind("e")} AS kind,
      ${notificationSource("e", "t")} AS source,r.title AS reminder_title
      FROM engagement_events e LEFT JOIN engagement_reminders r ON r.id=e.reminder_id LEFT JOIN tasks t ON t.id=e.task_id
      LEFT JOIN engagement_digests d ON d.event_id=e.id
      WHERE e.rowid>? AND e.file_share_id IS NULL AND e.kind!='${slackReplyReviewKind}'
        AND (d.event_id IS NULL OR NOT EXISTS (SELECT 1 FROM engagement_digests pd JOIN engagement_events p ON p.id=pd.event_id
          WHERE p.rowid<e.rowid AND json_extract(pd.payload,'$.end')=json_extract(d.payload,'$.end')))
      ORDER BY e.rowid DESC LIMIT 100`).all(after).reverse();
    return { cursor, items: rows.map(row => ({ source: row.source, title: row.reminder_title ?? copy[row.kind],
      ...(["blocked", "decision"].includes(row.kind) ? { review: true } : {}) })) };
  }

  function configuration(deviceId) {
    const row = preference.get(deviceId);
    const config = row ? JSON.parse(row.value) : { ...defaultSettings, kinds: [...defaultSettings.kinds] };
    delete config.sourcesVersion;
    return { ...config, sources: config.sources ?? [...notificationSources] };
  }

  function abortDeliveries(deviceId, config) {
    db.prepare(`UPDATE engagement_deliveries SET aborted_at=?,lease=NULL,lease_until=NULL
      WHERE device_id=? AND delivered_at IS NULL AND aborted_at IS NULL
        AND EXISTS (SELECT 1 FROM engagement_events e LEFT JOIN tasks t ON t.id=e.task_id
          WHERE e.id=engagement_deliveries.id AND (${notificationKind("e")} NOT IN (SELECT value FROM json_each(?))
            OR ${notificationSource("e", "t")} NOT IN (SELECT value FROM json_each(?))))`)
      .run(now(), deviceId, JSON.stringify(config?.enabled ? config.kinds : []), JSON.stringify(config?.enabled ? config.sources : []));
  }

  function settings(deviceId, value) {
    if (!validRef(deviceId)) return null;
    if (value === undefined) return configuration(deviceId);
    if (!value || typeof value.enabled !== "boolean" || !Array.isArray(value.kinds) || value.kinds.length > kinds.length ||
        value.kinds.some(kind => !kinds.includes(kind)) || typeof value.quietStart !== "string" || typeof value.quietEnd !== "string" ||
        !timePattern.test(value.quietStart) || !timePattern.test(value.quietEnd)) return null;
    if (value.sources !== undefined && (!Array.isArray(value.sources) || value.sources.length > notificationSources.length ||
        value.sources.some(source => !notificationSources.includes(source)))) return null;
    const timeZone = timeZoneName(value.timeZone ?? null);
    if (timeZone === undefined) return null;
    return transact(() => {
      const next = { enabled: value.enabled, kinds: kinds.filter(kind => value.kinds.includes(kind)), quietStart: value.quietStart, quietEnd: value.quietEnd,
        timeZone, sources: value.sources === undefined ? configuration(deviceId).sources : notificationSources.filter(source => value.sources.includes(source)) };
      db.prepare(`INSERT INTO engagement_preferences(device_id,value) VALUES (?,?) ON CONFLICT(device_id) DO UPDATE SET value=excluded.value`)
        .run(deviceId, JSON.stringify({ ...next, sourcesVersion: notificationSourcesVersion }));
      if (!next.enabled) db.prepare("DELETE FROM engagement_expired_fcm WHERE device_id=?").run(deviceId);
      abortDeliveries(deviceId, next);
      return next;
    });
  }

  // Only the trusted local delivery adapter should read stored transport credentials.
  function subscription(deviceId, value, { refreshFcm = false } = {}) {
    if (!validRef(deviceId)) return null;
    const lookup = () => {
      const row = deviceSubscription.get(deviceId);
      return row ? JSON.parse(row.value) : null;
    };
    if (value === undefined) return lookup();
    const next = value === null ? null : value?.kind === "fcm" ? validateFcmSubscription(value) : validateSubscription(value);
    if (value !== null && !next) return null;
    return transact(() => {
      if (refreshFcm && (!configuration(deviceId).enabled || next?.kind !== "fcm")) return null;
      if (!next) {
        db.prepare("DELETE FROM engagement_subscriptions WHERE device_id=?").run(deviceId);
        db.prepare("DELETE FROM engagement_expired_fcm WHERE device_id=?").run(deviceId);
        abortDeliveries(deviceId);
        return { subscribed: false };
      }
      const endpointHash = createHash("sha256").update(next.kind === "fcm" ? "fcm:" + next.token : next.endpoint).digest("hex");
      const previous = lookup();
      if (refreshFcm && previous?.kind !== "fcm") {
        const expired = db.prepare("SELECT endpoint_hash FROM engagement_expired_fcm WHERE device_id=?").get(deviceId);
        if (previous || !expired || expired.endpoint_hash === endpointHash) return null;
      }
      if (db.prepare("SELECT device_id FROM engagement_subscriptions WHERE endpoint_hash=? AND device_id!=?").get(endpointHash, deviceId)) return null;
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        if (refreshFcm) {
          // Keep queued events for the same paired installation and fence any send using the old token.
          db.prepare("UPDATE engagement_deliveries SET lease=NULL,lease_until=NULL WHERE device_id=? AND lease IS NOT NULL").run(deviceId);
        } else abortDeliveries(deviceId);
      }
      db.prepare(`INSERT INTO engagement_subscriptions(device_id,value,endpoint_hash) VALUES (?,?,?) ON CONFLICT(device_id)
        DO UPDATE SET value=excluded.value,endpoint_hash=excluded.endpoint_hash`).run(deviceId, JSON.stringify(next), endpointHash);
      db.prepare("DELETE FROM engagement_expired_fcm WHERE device_id=?").run(deviceId);
      return { subscribed: true };
    });
  }

  function cancelDevice(deviceId) {
    if (!validRef(deviceId)) return false;
    const cancel = () => {
      subscription(deviceId, null);
      db.prepare("UPDATE engagement_preferences SET value=json_set(value,'$.enabled',json('false')) WHERE device_id=?").run(deviceId);
      db.prepare(`UPDATE engagement_reminders SET cancelled_at=?
        WHERE device_id=? AND fired_at IS NULL AND cancelled_at IS NULL`).run(now(), deviceId);
      db.prepare("DELETE FROM engagement_digest_schedules WHERE device_id=?").run(deviceId);
      return true;
    };
    return transact(cancel);
  }

  function expireSubscription(deviceId, expected) {
    return transact(() => {
      const actual = subscription(deviceId);
      if (!actual || JSON.stringify(actual) !== JSON.stringify(expected)) return false;
      const expiredFcm = actual.kind === "fcm" && configuration(deviceId).enabled && db.prepare(
        "SELECT endpoint_hash FROM engagement_subscriptions WHERE device_id=?").get(deviceId);
      subscription(deviceId, null);
      if (expiredFcm) db.prepare("INSERT INTO engagement_expired_fcm VALUES (?,?)").run(deviceId, expiredFcm.endpoint_hash);
      return true;
    });
  }

  function readyDelivery(row, time) {
    if (!row || !row.settings || !row.subscription) return false;
    const config = JSON.parse(row.settings);
    if (!config.enabled || !config.kinds.includes(row.kind) || !(config.sources ?? notificationSources).includes(row.source) || inQuietHours(time, config)) return false;
    if (isSlackReplyReview(row)) return activeSlackReplyReview(row, row.device_id, time);
    if (row.file_share_id) return row.shareActive === 1 && row.eventDevice === row.device_id;
    const origin = row.task_id ? owner(row.task_id) : null;
    if (row.task_id && (origin?.device_id !== row.device_id || !taskDeliveryCurrent(row.task_id, row.device_id))) return false;
    if (row.eventKind === "provider-approval-required") {
      if (origin?.state !== "blocked" || row.reason !== "provider_approval_required" ||
          !Number.isSafeInteger(row.approvalExpiry) || row.approvalExpiry <= time) return false;
      return { expiresAt: row.approvalExpiry };
    }
    if (row.kind === "suggestion" && !suggestions({ deviceId: row.device_id, limit: 100 })
      .some(card => "suggestion:" + card.id === row.eventKey)) return false;
    // A resolved blocker is no longer an actionable alert.
    return !origin || !["blocked", "decision", "paused"].includes(row.kind) || origin.state === "blocked";
  }

  const deliveryRows = `SELECT d.*,e.kind AS storedKind,${notificationKind("e")} AS kind,e.task_id,e.file_share_id,e.reminder_id,e.device_id AS eventDevice,(${shareActive}) AS shareActive,
    e.dedupe_key AS eventKey,${notificationSource("e", "t")} AS source,p.value AS settings,s.value AS subscription,
    event.kind AS eventKind,control.reason,json_extract(plan.plan,'$.providerApproval.expiresAt') AS approvalExpiry
    FROM engagement_deliveries d JOIN engagement_events e ON e.id=d.id
    LEFT JOIN tasks t ON t.id=e.task_id
    LEFT JOIN task_events event ON e.kind='decision' AND event.seq=CAST(substr(e.dedupe_key,6) AS INTEGER)
      AND e.dedupe_key='task:' || event.seq AND event.task_id=e.task_id
    LEFT JOIN task_control control ON event.kind='provider-approval-required' AND control.task_id=e.task_id
    LEFT JOIN task_plans plan ON event.kind='provider-approval-required' AND plan.task_id=e.task_id
    LEFT JOIN engagement_preferences p ON p.device_id=d.device_id LEFT JOIN engagement_subscriptions s ON s.device_id=d.device_id
    WHERE d.delivered_at IS NULL AND d.aborted_at IS NULL`;

  function dueDeliveries({ limit, web = true, android = true } = {}) {
    return atomic(() => {
      const time = now();
      db.prepare(`UPDATE engagement_deliveries SET aborted_at=?,lease=NULL,lease_until=NULL
        WHERE delivered_at IS NULL AND aborted_at IS NULL AND attempts>=? AND (lease_until IS NULL OR lease_until<=?)`)
        .run(time, maxAttempts, time);
      const ready = db.prepare(deliveryRows + ` AND d.next_at<=? AND (d.lease_until IS NULL OR d.lease_until<=?)
        ORDER BY d.next_at,d.id`).iterate(time, time);
      const claimed = [];
      const batch = Math.min(pagination(limit, 10), maxDeliveries);
      for (const row of ready) {
        const eligible = readyDelivery(row, time);
        if (!eligible) continue;
        const subscription = JSON.parse(row.subscription);
        if (subscription.kind === "fcm" ? !android : !web) continue;
        const lease = randomUUID();
        db.prepare("UPDATE engagement_deliveries SET attempts=attempts+1,lease=?,lease_until=? WHERE id=?")
          .run(lease, time + leaseMs, row.id);
        claimed.push({ id: row.id, lease, deviceId: row.device_id, subscription, attempt: row.attempts + 1,
          notification: { id: row.id, title: "Personal Agent", body: copy[row.kind], tag: "personal-agent-" + row.id,
            ...(eligible === true ? {} : { expiresAt: eligible.expiresAt }) } });
        if (claimed.length >= batch) break;
      }
      return claimed;
    });
  }

  function deliveryCurrent({ id, lease } = {}) {
    if (!validRef(id) || !validRef(lease)) return false;
    const time = now();
    return !!readyDelivery(db.prepare(deliveryRows + " AND d.id=? AND d.lease=? AND d.lease_until>?").get(id, lease, time), time);
  }

  function settleDelivery({ id, lease, success, retryAt, permanent = false } = {}) {
    if (!validRef(id) || !validRef(lease) || typeof success !== "boolean" || typeof permanent !== "boolean") return false;
    const time = now();
    const recipient = db.prepare(`SELECT e.kind AS storedKind,e.task_id,e.file_share_id,e.reminder_id,e.dedupe_key AS eventKey,e.device_id AS eventDevice,d.device_id
      FROM engagement_deliveries d JOIN engagement_events e ON e.id=d.id
      WHERE d.id=? AND d.lease=? AND e.file_share_id IS NULL`).get(id, lease);
    if (recipient && isSlackReplyReview(recipient) && !activeSlackReplyReview(recipient, recipient.device_id, time)) return false;
    if (recipient?.task_id && !taskDeliveryCurrent(recipient.task_id, recipient.device_id)) return false;
    const next = Number.isSafeInteger(retryAt) && retryAt >= time + 1000 && retryAt <= time + dayMs ? retryAt : time + 60_000;
    return db.prepare(`UPDATE engagement_deliveries SET next_at=?, lease=NULL,lease_until=NULL,
      delivered_at=?,aborted_at=CASE WHEN ? OR (? IS NULL AND attempts>=?) THEN ? ELSE NULL END
      WHERE id=? AND lease=? AND lease_until>? AND delivered_at IS NULL AND aborted_at IS NULL
        AND EXISTS (SELECT 1 FROM engagement_events e WHERE e.id=engagement_deliveries.id
          AND (e.file_share_id IS NULL OR (e.device_id=engagement_deliveries.device_id AND ${shareActive})))`)
      .run(next, success ? time : null, Number(permanent && !success), success ? time : null, maxAttempts, time, id, lease, time).changes === 1;
  }

  function digest({ projectId, project, source, days = 1 } = {}) {
    projectId = projectId === undefined ? project : projectId;
    if ((projectId !== undefined && projectId !== null && !validRef(projectId)) || !Number.isSafeInteger(days) || days < 1 || days > 31 ||
        (source !== undefined && !["direct", "reelmind"].includes(source))) return null;
    const time = now();
    const since = new Date(time);
    since.setHours(0, 0, 0, 0);
    since.setDate(since.getDate() - days + 1);
    const start = since.getTime();
    const scope = `(?=1 OR json_extract(input,'$.projectProfileId') IS ?) AND (? IS NULL OR source=?)`;
    const bind = [Number(projectId === undefined), projectId ?? null, source ?? null, source ?? null, start, time];
    const grouped = db.prepare(`SELECT source,state,count(*) AS count, count(*) FILTER
      (WHERE state='completed' AND json_extract(result,'$.verified')=1) AS verified FROM tasks
      WHERE ${scope} AND updated_at BETWEEN ? AND ? GROUP BY source,state ORDER BY source,state`).all(...bind);
    const evidence = db.prepare(`SELECT id,source,state,updated_at AS at FROM tasks
      WHERE ${scope} AND updated_at BETWEEN ? AND ? AND state IN ('completed','failed','blocked','cancelled')
      ORDER BY updated_at DESC,id LIMIT 12`).all(...bind).map(row => ({ ...row, taskPath: taskPath(row.id) }));
    const counts = { queued: 0, running: 0, completed: 0, blocked: 0, failed: 0, cancelled: 0, verified: 0 };
    for (const row of grouped) { counts[row.state] += row.count; counts.verified += row.verified; }
    return { projectId: projectId ?? null, scope: projectId === undefined ? "all" : projectId === null ? "shared" : "project",
      source: source ?? null, days, periodStart: start, asOf: time, counts, bySource: grouped, evidence };
  }

  const currentAttention = db.prepare(`SELECT id,first_seen_at AS firstSeenAt,binding_digest AS bindingDigest
    FROM engagement_connection_attention WHERE service=?`);
  const recordAttention = db.prepare(`INSERT INTO engagement_connection_attention(service,binding_digest,id,first_seen_at)
    VALUES (?,?,?,?) ON CONFLICT(service) DO UPDATE SET binding_digest=excluded.binding_digest,
    id=excluded.id,first_seen_at=excluded.first_seen_at`);
  const clearAttention = db.prepare("DELETE FROM engagement_connection_attention WHERE service=?");

  function connectionAttention(connections, time) {
    if (!Array.isArray(connections)) return [];
    return transact(() => Object.entries(googleConnectionNames).flatMap(([service, name]) => {
      const rows = connections.filter(row => (row?.readSource === "mcp" ? `${row.id}:mcp` : row?.id) === service);
      if (rows.length !== 1) return [];
      const [row] = rows;
      const { reauthorizationBindingId } = row;
      if (row.state === "attention" && typeof reauthorizationBindingId === "string" && googleBindingPattern.test(reauthorizationBindingId)) {
        const bindingDigest = createHash("sha256").update(`${service}:${reauthorizationBindingId}`).digest("hex");
        const existing = currentAttention.get(service);
        const { id, firstSeenAt } = existing?.bindingDigest === bindingDigest ? existing : { id: randomUUID(), firstSeenAt: time };
        if (existing?.bindingDigest !== bindingDigest) recordAttention.run(service, bindingDigest, id, firstSeenAt);
        return [{ id, service, title: `Reconnect ${name}`, firstSeenAt }];
      }
      const reconnectSucceeded = row.state === "connected" && typeof row.bindingId === "string" && googleBindingPattern.test(row.bindingId);
      if ((row.reauthorizationRemoved === true || reconnectSucceeded) && currentAttention.get(service)) clearAttention.run(service);
      return [];
    }));
  }

  function morningBrief({ projectId, timeZone, connections, deviceId } = {}) {
    if (deviceId !== undefined || (projectId !== null && !validRef(projectId))) return null;
    timeZone = timeZoneName(timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone);
    if (!timeZone) return null;
    const time = now();
    const clock = localClock(timeZone);
    const { day } = clock(time);
    const attention = connectionAttention(connections, time);
    const sources = [];
    let calendar = [];
    let googleMcpExpiresAt;
    const followUps = [];
    const desktopScope = `json_extract(t.input,'$.projectProfileId') IS ? AND json_extract(t.input,'$.mobileDeviceId') IS NULL`;
    const eligibleTasks = `FROM tasks t JOIN grants g ON g.task_id=t.id AND g.revoked_at IS NULL AND g.kind=?
      WHERE ${desktopScope} AND t.source='direct' AND t.state='completed' AND t.updated_at<=?`;
    const eligibleReads = `${eligibleTasks} AND json_type(t.result,'$.verified') IN ('true','false')`;
    const receiptFields = `t.id,t.updated_at AS at,
      json_extract(t.input,'$.calendar.timeMin') AS time_min,json_extract(t.input,'$.calendar.timeMax') AS time_max,
      json_type(t.input,'$.connection.includeThreadRefs')='true' AS thread_refs`;
    const connector = `AND ((?='calendar' AND json_extract(t.input,'$.mode')='calendar')
      OR (json_extract(t.input,'$.mode')='connection' AND json_extract(t.input,'$.connection.service')=?))`;
    const connectorSource = `CASE WHEN json_extract(t.input,'$.mode')='calendar' THEN json_extract(t.input,'$.calendar.source')
      ELSE json_extract(t.input,'$.connection.source') END`;
    const connectorBinding = `CASE WHEN json_extract(t.input,'$.mode')='calendar' THEN json_extract(t.input,'$.calendar.bindingId')
      ELSE json_extract(t.input,'$.connection.bindingId') END`;
    const receiptBinding = `AND (${connectorBinding}) IN (SELECT value FROM json_each(?))`;
    const standardReceipt = db.prepare(`SELECT ${receiptFields},
      CASE WHEN json_type(t.result,'$.calendarEvidence')='object' THEN json_extract(t.result,'$.calendarEvidence') END AS events,
      CASE WHEN json_extract(t.input,'$.connection.service')='gmail' AND json_extract(t.input,'$.connection.includeThreadRefs')=1
        AND json_type(t.result,'$.gmailThreads')='array' THEN json_extract(t.result,'$.gmailThreads') END AS gmail_threads
      ${eligibleReads} ${connector} AND COALESCE((${connectorSource}),'rest')='rest' ${receiptBinding}
      ORDER BY t.updated_at DESC,t.id LIMIT 1`);
    const mcpCandidates = db.prepare(`SELECT ${receiptFields} ${eligibleTasks} ${connector}
      AND (${connectorSource})='mcp' ${receiptBinding} ORDER BY t.updated_at DESC,t.id LIMIT ?`);
    const slackReceipts = db.prepare(`WITH candidates AS (
      SELECT t.id,t.updated_at AS at,json_extract(t.input,'$.connection.channelId') AS channel_id,
        row_number() OVER (PARTITION BY json_extract(t.input,'$.connection.teamId'),json_extract(t.input,'$.connection.channelId')
          ORDER BY t.updated_at DESC,t.id) AS latest
      ${eligibleReads}
        AND json_extract(t.input,'$.mode')='connection' AND json_extract(t.input,'$.connection.service')='slack'
        AND json_extract(t.input,'$.connection.bindingId') IN (SELECT value FROM json_each(?))
      ) SELECT id,at,channel_id FROM candidates WHERE latest=1 ORDER BY at DESC,id LIMIT ?`);

    function currentReceipt(source, active) {
      const kind = source === "calendar" ? "calendar-read" : "connection-read";
      const bindingsFor = mcp => JSON.stringify(active.filter(row => (row.readSource === "mcp") === mcp).map(row => row.bindingId));
      const standard = standardReceipt.get(kind, projectId, time, source, source, bindingsFor(false));
      for (const candidate of mcpCandidates.all(kind, projectId, time, source, source, bindingsFor(true), morningMcpCandidateLimit)) {
        if (standard && (candidate.at < standard.at || (candidate.at === standard.at && candidate.id > standard.id))) break;
        const { result, expiresAt } = googleMcpReceipt(candidate.id) ?? {};
        if (!result || !Number.isSafeInteger(expiresAt) || expiresAt <= time) continue;
        googleMcpExpiresAt = Math.min(googleMcpExpiresAt ?? expiresAt, expiresAt);
        return { ...candidate, mcp: true, events: result.calendarEvidence, gmail_mcp_limited: result.gmailMcpLimited === true,
          gmail_threads: candidate.thread_refs ? result.gmailThreads : undefined };
      }
      return standard && { ...standard, events: standard.events ? JSON.parse(standard.events) : undefined,
        gmail_threads: standard.gmail_threads ? JSON.parse(standard.gmail_threads) : undefined };
    }

    function followUp(source, row, title, reference = "", threadId) {
      const id = `morning:${source}:${row.id}:${row.at}${reference}`;
      const saved = db.prepare("SELECT state,snoozed_until FROM engagement_suggestions WHERE id=?").get(id);
      if (!saved || (saved.state === "snoozed" && saved.snoozed_until <= time)) {
        followUps.push({ id, source, title, at: row.at, action: threadId ? "prepare_reply" : source === "reelmind" ? "review" : "open_receipt",
          ...(threadId ? { threadId } : {}),
          evidence: evidenceLink(row) });
      }
    }

    for (const source of ["calendar", "gmail", "slack"]) {
      const active = Array.isArray(connections) && connections.filter(row => row?.id === source && row.state === "connected" && validRef(row.bindingId));
      if (!active?.length) {
        const reconnect = attention.some(item => item.service === source || item.service === `${source}:mcp`);
        sources.push({ source, status: reconnect ? "connector_reauthorization" : "connector_unavailable", lastEvidenceAt: null,
          notes: [reconnect ? "reauthorization_required" : "no_linked_connector"] });
        continue;
      }
      if (source === "slack") {
        const bindings = JSON.stringify(active.map(row => row.bindingId));
        const receipts = slackReceipts.all("connection-read", projectId, time, bindings, morningLimit);
        sources.push(evidenceStatus(source, receipts[0], time, [receipts.length ? "reply_status_unavailable" : "no_saved_connector_read"]));
        for (const receipt of receipts) {
          const channel = validRef(receipt.channel_id) ? ` · ${receipt.channel_id}` : "";
          followUp(source, receipt, `Review the saved Slack channel receipt${channel}`);
        }
        continue;
      }
      const row = currentReceipt(source, active);
      if (source === "calendar") {
        const { events, notes } = calendarToday(row, time, clock, day);
        calendar = events;
        sources.push(evidenceStatus(source, row, time, notes));
      } else {
        sources.push(evidenceStatus(source, row, time, [row ? "reply_status_unavailable" : "no_saved_connector_read",
          ...(row?.gmail_mcp_limited ? ["gmail_mcp_read_was_limited"] : [])]));
        if (!row) continue;
        const threads = Array.isArray(row.gmail_threads) && time - row.at < morningFreshness.gmail ? row.gmail_threads : [];
        const seen = new Set();
        for (const [index, item] of threads.slice(0, morningLimit).entries()) {
          const { threadId, subject } = item ?? {};
          if (typeof threadId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(threadId) || seen.has(threadId)) continue;
          seen.add(threadId);
          const label = typeof subject === "string" ? subject.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 250) : "";
          followUp("gmail", row, label || "Saved Gmail thread", row.mcp ? `:mcp:${index}` : `:${threadId}`, threadId);
        }
        if (!seen.size) followUp(source, row, "Review the saved Gmail inbox receipt");
      }
    }

    const github = Array.isArray(connections) && connections.find(row => row?.id === "github" && row.state === "connected" && row.reviewsEnabled === true && validRef(row.bindingId));
    if (github) {
      const githubReceipts = db.prepare(`WITH candidates AS (
        SELECT t.id,t.updated_at AS at,json_extract(t.result,'$.githubReviewEvidence') AS review,
          row_number() OVER (PARTITION BY json_extract(t.input,'$.connection.owner'),json_extract(t.input,'$.connection.repo')
            ORDER BY t.updated_at DESC,t.id) as latest FROM tasks t JOIN grants g ON g.task_id=t.id AND g.revoked_at IS NULL AND g.kind='connection-read'
        WHERE ${desktopScope} AND t.source='direct' AND t.state='completed' AND t.updated_at<=?
          AND json_extract(t.input,'$.mode')='connection' AND json_extract(t.input,'$.connection.service')='github'
          AND json_extract(t.input,'$.connection.includeReviews')=1 AND json_extract(t.input,'$.connection.bindingId')=?
          AND json_type(t.result,'$.githubReviewEvidence')='object'
      ) SELECT id,at,review FROM candidates WHERE latest=1 ORDER BY at DESC,id LIMIT ?`).all(projectId, time, github.bindingId, morningLimit);
      const requests = [];
      let partial = false;
      for (const row of githubReceipts) {
        const { items, truncated } = JSON.parse(row.review);
        if (truncated) partial = true;
        if (!Array.isArray(items)) continue;
        for (const pull of items) {
          if (Number.isSafeInteger(pull?.number) && pull.number > 0 && typeof pull.title === "string" && pull.title.length <= 240) requests.push({ row, pull });
        }
      }
      const notes = !githubReceipts.length ? ["no_saved_github_review"] : partial ? ["github_review_limited"] :
        requests.length ? [] : ["no_direct_github_reviews"];
      sources.push(evidenceStatus("github", githubReceipts[0], time, notes));
      for (const { row, pull } of requests.slice(0, morningLimit)) followUp("github", row, `Review #${pull.number} · ${pull.title}`, `:${pull.number}`);
    } else sources.push({ source: "github", status: "connector_unavailable", lastEvidenceAt: null, notes: ["pull_request_reviews_unavailable"] });
    const decisions = db.prepare(`SELECT t.id,t.updated_at AS at FROM tasks t
      JOIN task_control c ON c.task_id=t.id AND c.reason='brief_review_required'
      JOIN grants g ON g.task_id=t.id AND g.revoked_at IS NULL AND g.kind='workspace' AND g.scope='Isolated ReelMind workspace'
      WHERE ${desktopScope} AND t.source='reelmind' AND t.state='blocked' AND t.updated_at<=?
      ORDER BY t.updated_at DESC,t.id LIMIT ?`).all(projectId, time, morningLimit + 1);
    const decisionNotes = decisions.length > morningLimit ? ["brief_decision_limit"] : decisions.length ? [] : ["no_pending_reelmind_review"];
    sources.push(evidenceStatus("reelmind", decisions[0], time, decisionNotes));
    for (const row of decisions.slice(0, morningLimit)) followUp("reelmind", row, "Review a pending ReelMind brief decision");

    return { projectId, timeZone, day, asOf: time, sources, calendar, connectionAttention: attention,
      ...(googleMcpExpiresAt === undefined ? {} : { googleMcpExpiresAt }),
      followUps: followUps.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)) };
  }

  function updateMorningFollowUp(id, { projectId, timeZone, connections, deviceId, action, until } = {}) {
    if (deviceId !== undefined || typeof id !== "string" || !["dismiss", "snooze"].includes(action)) return null;
    return transact(() => {
      if (!morningBrief({ projectId, timeZone, connections })?.followUps.some(card => card.id === id)) return null;
      return saveSuggestionState(id, action, until);
    });
  }

  function suggestions({ limit = 3, deviceId } = {}) {
    if (deviceId !== undefined && !validRef(deviceId)) return [];
    const time = now();
    const audience = deviceId ?? null;
    const state = db.prepare("SELECT state,snoozed_until FROM engagement_suggestions WHERE id=?");
    const scopeId = id => audience === null ? id : "device:" + createHash("sha256").update(audience).update("\0").update(id).digest("hex");
    const evidenceOf = row => ({ taskId: row.id, at: row.updated_at, ...(audience === null ? { taskPath: taskPath(row.id) } : {}) });
    const visible = id => {
      const flag = state.get(id);
      return !flag || (flag.state === "snoozed" && flag.snoozed_until <= time);
    };
    const blocked = db.prepare(`SELECT t.id,t.updated_at,c.reason,
      (SELECT max(seq) FROM task_events WHERE task_id=t.id) AS evidence_seq
      FROM tasks t LEFT JOIN task_control c ON c.task_id=t.id
      WHERE (? IS NULL OR json_extract(t.input,'$.mobileDeviceId')=?)
        AND t.state='blocked' AND t.updated_at>=? AND c.reason IN
        ('scope_required','account_setup','account_mismatch','usage_limit','usage_unverified','outcome_unverified','local_model_unavailable','native_unavailable')
      ORDER BY t.updated_at DESC,t.id LIMIT 40`).all(audience, audience, time - 14 * dayMs);
    const cards = blocked.map(row => ({ id: scopeId(`blocker:${row.id}:${row.evidence_seq ?? row.updated_at}`), kind: "blocker",
      title: "Review a blocked task", at: row.updated_at, reason: row.reason,
      evidence: [evidenceOf(row)] }));
    const repeated = db.prepare(`SELECT t.id,t.updated_at,json_extract(t.result,'$.plan') AS plan FROM tasks t
      JOIN grants g ON g.task_id=t.id AND g.kind='workspace' AND g.scope='Isolated task workspace' AND g.revoked_at IS NULL
      WHERE (? IS NULL OR json_extract(t.input,'$.mobileDeviceId')=?)
        AND t.source='direct' AND t.state='completed' AND t.updated_at>=? AND json_extract(t.result,'$.verified')=1
        AND json_extract(t.input,'$.mode')='workspace' AND json_type(t.result,'$.plan')='object'
        AND json_extract(t.input,'$.project') IS NULL AND json_extract(t.input,'$.profile') IS NULL
        AND json_extract(t.input,'$.workflow') IS NULL AND json_extract(t.input,'$.context') IS NULL
        AND coalesce(json_array_length(t.input,'$.attachments'),0)=0 AND coalesce(json_array_length(t.input,'$.memory'),0)=0
        AND NOT EXISTS (SELECT 1 FROM task_events ev WHERE ev.task_id=t.id AND ev.kind IN ('steering-requested','steered'))
        AND NOT EXISTS (SELECT 1 FROM learning_feedback f WHERE f.task_id=t.id AND f.workflow_name!='')
      ORDER BY t.updated_at DESC,t.id LIMIT 75`).all(audience, audience, time - 30 * dayMs);
    const groups = new Map();
    for (const row of repeated) {
      const id = scopeId("workflow:" + createHash("sha256").update(row.plan).digest("hex"));
      const group = groups.get(id) ?? [];
      group.push(evidenceOf(row));
      groups.set(id, group);
    }
    for (const [id, evidence] of groups) {
      if (evidence.length < 2) continue;
      cards.push({ id, kind: "workflow", title: "Review repeated verified work", at: evidence[0].at,
        reason: "Same checked file plan completed more than once in an isolated workspace.", evidence: evidence.slice(0, 3) });
    }
    return cards.filter(card => visible(card.id)).sort((left, right) => right.at - left.at || left.id.localeCompare(right.id))
      .slice(0, pagination(limit, 3));
  }

  function updateSuggestion(id, { action, until, deviceId } = {}) {
    if (typeof id !== "string" || !["dismiss", "accept", "snooze"].includes(action)) return null;
    return transact(() => {
      if (!suggestions({ limit: 100, deviceId }).some(card => card.id === id)) return null;
      const state = saveSuggestionState(id, action, until);
      if (state && action !== "snooze") {
        const event = eventByKey.get("suggestion:" + id);
        if (event) db.prepare(`UPDATE engagement_deliveries SET aborted_at=?,lease=NULL,lease_until=NULL
          WHERE id=? AND delivered_at IS NULL AND aborted_at IS NULL`).run(now(), event.id);
      }
      return state;
    });
  }

  function saveSuggestionState(id, action, until) {
    const time = now();
    if (action === "snooze" && (!Number.isSafeInteger(until) || until <= time || until > time + 30 * dayMs)) return null;
    const state = { dismiss: "dismissed", accept: "accepted", snooze: "snoozed" }[action];
    db.prepare(`INSERT INTO engagement_suggestions(id,state,updated_at,snoozed_until) VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at,snoozed_until=excluded.snoozed_until`)
      .run(id, state, time, action === "snooze" ? until : null);
    return { id, state, snoozedUntil: action === "snooze" ? until : null };
  }

  return { record, recordSlackReplyReview, cancelSlackReplyReview, recordMacFileShare, cancelMacFileShare, cancelTaskDeliveries,
    scheduleReminder, cancelReminder, reminders, tick, inbox, alerts, settings, subscription, cancelDevice, expireSubscription,
    dueDeliveries, deliveryCurrent, settleDelivery, digest, digestSchedule, suggestions, updateSuggestion, recordWorkflowSuggestion, morningBrief, updateMorningFollowUp };
}
