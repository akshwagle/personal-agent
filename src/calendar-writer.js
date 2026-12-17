import { googleJson, validateGoogleEmail } from "./calendar.js";

export const calendarWriteScope = "https://www.googleapis.com/auth/calendar.events.owned";
const identityUrl = "https://openidconnect.googleapis.com/v1/userinfo";
const eventsUrl = "https://www.googleapis.com/calendar/v3/calendars/";
const eventFields = "kind,id,etag,status,eventType,summary,start,end,organizer,creator,attendees,attendeesOmitted,reminders,htmlLink,locked,recurrence,recurringEventId";
const notificationOptions = ["all", "externalOnly", "none"];
const tokenPattern = /^[\x21-\x7e]{1,4096}$/;
const bindingPattern = /^[a-f0-9]{48}$/;
const subjectPattern = /^[A-Za-z0-9_-]{1,255}$/;
const etagPattern = /^"[\x21\x23-\x7e]{1,240}"$/;
const newEventIdPattern = /^[0-9a-v]{20,1024}$/;
const savedEventIdPattern = /^[A-Za-z0-9._@-]{1,1024}$/;
const timestampPattern = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const notFound = Symbol("Calendar returned HTTP 404");
const deleted = Symbol("Calendar accepted an empty conditional DELETE");

const messages = {
  calendar_write_scope: "Approve the exact Calendar write account, calendar, event details and notification choice.",
  calendar_write_identity: "Google Calendar could not verify the approved account and owned calendar.",
  calendar_write_stale: "The event changed or already exists. Review its current details before approving another change.",
  calendar_write_unavailable: "Google Calendar did not return usable verification. Check the connection before trying again.",
  calendar_write_cancelled: "The Calendar action stopped before dispatch.",
  calendar_write_unknown: "Google Calendar may have saved the change. Inspect the event before starting another task.",
  calendar_write_rest_unverified: "Verify that this Google deployment permits direct Calendar REST access before changing an existing event.",
};

export class CalendarWriteError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "CalendarWriteError";
    this.code = code;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const plainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

function email(value) {
  try { return validateGoogleEmail(value); } catch { return null; }
}

function parseDate(value) {
  if (!matches(/^\d{4}-\d{2}-\d{2}$/, value)) return null;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.valueOf()) && date.toISOString().startsWith(value) ? date.valueOf() : null;
}

function eventTime(value) {
  if (!plainObject(value)) return null;
  if (Object.keys(value).length === 1 && Object.hasOwn(value, "date")) {
    const instant = parseDate(value.date);
    return instant === null ? null : { input: { date: value.date }, instant, zone: null };
  }
  if (Object.keys(value).length !== 2 || !matches(/^[A-Za-z][A-Za-z0-9_+./-]{0,100}$/, value.timeZone) || typeof value.dateTime !== "string") return null;
  const parsed = timestampPattern.exec(value.dateTime);
  if (!parsed || parseDate(parsed[1]) === null || parsed[2] === "-00:00") return null;
  const instant = Date.parse(value.dateTime);
  if (!Number.isFinite(instant)) return null;
  try {
    const formatter = new Intl.DateTimeFormat("en", { timeZone: value.timeZone, timeZoneName: "longOffset" });
    const offset = formatter.formatToParts(instant).find(part => part.type === "timeZoneName")?.value;
    if (offset !== (parsed[2] === "Z" || parsed[2] === "+00:00" ? "GMT" : `GMT${parsed[2]}`)) return null;
    return { input: { dateTime: value.dateTime, timeZone: value.timeZone }, instant, zone: formatter.resolvedOptions().timeZone };
  } catch {
    return null;
  }
}

function interval(startInput, endInput) {
  const start = eventTime(startInput);
  const end = eventTime(endInput);
  return start && end && (start.zone === null) === (end.zone === null) && end.instant > start.instant ? { start, end } : null;
}

function approvedGuests(values) {
  if (!Array.isArray(values) || values.length > 40) return null;
  const normalized = Array.from(values, email);
  if (normalized.some((item, index) => !item || item !== values[index]) || new Set(normalized).size !== normalized.length) return null;
  return normalized.sort();
}

function approvedReminders(value) {
  if (!plainObject(value) || typeof value.useDefault !== "boolean" || Object.keys(value).some(key => !["useDefault", "overrides"].includes(key))) return null;
  const { useDefault, overrides } = value;
  if (useDefault) return overrides === undefined || (Array.isArray(overrides) && overrides.length === 0) ? { useDefault } : null;
  if (!Array.isArray(overrides) || overrides.length > 5 || overrides.some(item => !plainObject(item) || Object.keys(item).length !== 2 ||
      !["email", "popup"].includes(item.method) || !Number.isInteger(item.minutes) || item.minutes < 0 || item.minutes > 40320)) return null;
  const ordered = overrides.map(({ method, minutes }) => ({ method, minutes })).sort((a, b) => a.minutes - b.minutes || a.method.localeCompare(b.method));
  return new Set(ordered.map(item => `${item.method}:${item.minutes}`)).size === ordered.length ? { useDefault, overrides: ordered } : null;
}

function approvedAction(input, operation) {
  const existing = operation !== "create";
  const cancel = operation === "cancel";
  const actualEmail = email(input?.email);
  const previous = existing ? interval(input?.previousStart, input?.previousEnd) : null;
  const dateRange = cancel ? previous : interval(input?.start, input?.end);
  const guests = approvedGuests(input?.attendees);
  const reminders = approvedReminders(input?.reminders);
  if (!actualEmail || actualEmail !== input.email || !matches(bindingPattern, input.bindingId) || !matches(subjectPattern, input.subject) ||
      !matches(/^[a-z0-9._%+@-]{1,254}$/, input.calendarId) || email(input.calendarId) !== input.calendarId ||
      !matches(existing ? savedEventIdPattern : newEventIdPattern, input.eventId) || [".", ".."].includes(input.eventId) ||
      typeof input.summary !== "string" || !input.summary.trim() || input.summary.length > 500 || !input.summary.isWellFormed() || /[\x00-\x1f\x7f]/.test(input.summary) ||
      !dateRange || !guests || !reminders || !notificationOptions.includes(input.sendUpdates) ||
      (existing && (!previous || !matches(etagPattern, input.etag))) || (cancel && (input.start !== undefined || input.end !== undefined)) ||
      (operation === "reschedule" && sameTime(previous.start, dateRange.start) && sameTime(previous.end, dateRange.end))) {
    throw new CalendarWriteError("calendar_write_scope");
  }
  const { bindingId, calendarId, eventId, summary, subject, sendUpdates, etag } = input;
  return { bindingId, email: actualEmail, subject, calendarId, eventId, summary, sendUpdates, ...dateRange, previous, etag, guests, reminders };
}

function stop(signal) {
  if (signal?.aborted) throw new CalendarWriteError("calendar_write_cancelled");
}

function exactScope(value) {
  if (typeof value !== "string") return false;
  const scopes = value.split(/\s+/).map(scope => scope === "https://www.googleapis.com/auth/userinfo.email" ? "email" : scope).sort();
  return scopes.join(" ") === `email ${calendarWriteScope} openid`;
}

async function call(fetcher, url, token, { signal, method = "GET", payload, etag, beforeMutation, allowNotFound = false }) {
  stop(signal);
  const options = { method, headers: { Accept: "application/json", Authorization: `Bearer ${token}` } };
  if (payload) {
    options.body = JSON.stringify(payload);
    options.headers["Content-Type"] = "application/json";
  }
  if (etag) options.headers["If-Match"] = etag;
  let status;
  beforeMutation?.();
  try {
    const result = await googleJson(async (target, init) => {
      const response = await fetcher(target, init);
      const urlMatches = !response.redirected && (!response.url || response.url === target.href);
      const accepted = method === "DELETE" ? response.status === 204 && !response.body
        : response.status === 200 || (method === "POST" && response.status === 201);
      if (!urlMatches || (response.ok && !accepted)) {
        await response.body?.cancel().catch(() => {});
        throw new CalendarWriteError("calendar_write_unavailable");
      }
      status = response.status;
      // The shared Google response reader expects JSON on success.
      return status === 204 ? Response.json(null) : response;
    }, url, options, signal);
    stop(signal);
    return status === 204 ? deleted : result;
  } catch {
    stop(signal);
    if (allowNotFound && status === 404) return notFound;
    if ((["PATCH", "DELETE"].includes(method) && status === 412) || (method === "POST" && status === 409)) {
      throw new CalendarWriteError("calendar_write_stale");
    }
    if ([401, 403].includes(status)) throw new CalendarWriteError("calendar_write_identity");
    throw new CalendarWriteError("calendar_write_unavailable");
  }
}

function sameTime(first, second) {
  return first?.instant === second.instant && first.zone === second.zone;
}

function eventMatches(event, action, range, privatePrimary = false) {
  if (privatePrimary && (event?.visibility !== "private" || ![undefined, false].includes(event.attendeesOmitted))) return false;
  if (event?.kind !== "calendar#event" || event.id !== action.eventId || !matches(etagPattern, event.etag) || event.status !== "confirmed" ||
      event.eventType !== "default" || event.locked === true || event.recurringEventId != null || (event.recurrence != null && (!Array.isArray(event.recurrence) || event.recurrence.length)) ||
      event.summary !== action.summary || event.organizer?.self !== true || email(event.organizer.email) !== action.calendarId ||
      event.attendeesOmitted === true || !sameTime(eventTime(event.start), range.start) || !sameTime(eventTime(event.end), range.end)) return false;
  const guests = event.attendees === undefined ? [] : event.attendees;
  if (!Array.isArray(guests) || guests.length !== action.guests.length || guests.some(item => !email(item?.email))) return false;
  const reminders = event.reminders?.useDefault === false && event.reminders.overrides === undefined
    ? { useDefault: false, overrides: [] } : event.reminders;
  return JSON.stringify(guests.map(item => email(item.email)).sort()) === JSON.stringify(action.guests) &&
    JSON.stringify(approvedReminders(reminders)) === JSON.stringify(action.reminders);
}

function eventLink(value) {
  const url = typeof value === "string" && value.length <= 3000 ? URL.parse(value) : null;
  if (!url || value !== url.href || !["https://calendar.google.com", "https://www.google.com"].includes(url.origin) || url.username || url.password ||
      url.pathname !== "/calendar/event" || url.hash || [...url.searchParams].length !== 1 || !matches(/^[A-Za-z0-9_=-]{1,2800}$/, url.searchParams.get("eid"))) return null;
  return url.href;
}

function checkedReceipt(event, action, update, privatePrimary) {
  const url = eventLink(event?.htmlLink);
  if (!url || !eventMatches(event, action, action, privatePrimary) || (update ? event.etag === action.etag : email(event.creator?.email) !== action.email)) {
    throw new CalendarWriteError("calendar_write_unknown");
  }
  return { calendarId: action.calendarId, eventId: action.eventId, etag: event.etag, url, start: action.start.input, end: action.end.input,
    requestedNotifications: action.sendUpdates, ...(privatePrimary ? { previousEtag: action.etag, visibility: "private" } : {}) };
}

function patchTime(previous, next) {
  if ((previous.zone === null) === (next.zone === null)) return next.input;
  return previous.zone === null ? { date: null, ...next.input } : { dateTime: null, timeZone: null, ...next.input };
}

// The caller owns OAuth provisioning. Existing-event changes additionally need
// a trusted host eligibility decision outside the task or provider payload.
export function createCalendarWriter({ fetcher, readGrant, restEligible } = {}) {
  async function execute(input, operation, privatePrimary = false) {
    if (typeof fetcher !== "function" || typeof readGrant !== "function" || typeof input?.begin !== "function") {
      throw new CalendarWriteError("calendar_write_scope");
    }
    const action = approvedAction(input, operation);
    if (privatePrimary && (action.calendarId !== action.email || input.visibility !== "private" || action.guests.length || action.sendUpdates !== "none")) {
      throw new CalendarWriteError("calendar_write_scope");
    }
    const existing = operation !== "create";
    const cancel = operation === "cancel";
    const { signal, begin } = input;
    let token;
    function checkGrant() {
      stop(signal);
      let grant;
      try { grant = readGrant(action.bindingId); } catch { throw new CalendarWriteError("calendar_write_scope"); }
      if (grant?.kind !== "google-calendar-write" || !exactScope(grant.scope) || !matches(tokenPattern, grant.token) || (token && token !== grant.token) ||
          ["bindingId", "calendarId", "email", "subject"].some(key => !Object.hasOwn(grant, key) || grant[key] !== action[key])) {
        throw new CalendarWriteError("calendar_write_scope");
      }
      if (existing) checkRestEligibility(action.bindingId);
      token = grant.token;
    }

    const calendarPath = privatePrimary ? "primary" : encodeURIComponent(action.calendarId);
    const fields = privatePrimary ? `${eventFields},visibility` : eventFields;
    const events = `${eventsUrl}${calendarPath}/events`;
    const resource = `${events}/${encodeURIComponent(action.eventId)}`;
    const target = new URL(resource);
    target.searchParams.set("fields", fields);
    checkGrant();
    const user = await call(fetcher, new URL(identityUrl), token, { signal });
    if (user?.email_verified !== true || email(user.email) !== action.email || user.sub !== action.subject) {
      throw new CalendarWriteError("calendar_write_identity");
    }
    checkGrant();
    const collection = new URL(events);
    collection.searchParams.set("maxResults", "1");
    collection.searchParams.set("fields", "kind,accessRole");
    const ownership = await call(fetcher, collection, token, { signal });
    if (ownership?.kind !== "calendar#events" || ownership.accessRole !== "owner") throw new CalendarWriteError("calendar_write_identity");
    checkGrant();
    const current = await call(fetcher, target, token, { signal, allowNotFound: true });
    if (existing ? !eventMatches(current, action, action.previous, privatePrimary) || current.etag !== action.etag : current !== notFound) {
      throw new CalendarWriteError("calendar_write_stale");
    }

    const mutation = new URL(existing ? resource : events);
    mutation.searchParams.set("sendUpdates", action.sendUpdates);
    if (!cancel) mutation.searchParams.set("fields", fields);
    const payload = cancel ? undefined : existing ? {
      start: patchTime(action.previous.start, action.start), end: patchTime(action.previous.end, action.end),
    } : {
      id: action.eventId, summary: action.summary, start: action.start.input, end: action.end.input, attendees: action.guests.map(email => ({ email })),
      reminders: action.reminders, guestsCanInviteOthers: false, guestsCanModify: false,
    };
    let dispatched = false;
    try {
      const changed = await call(fetcher, mutation, token, {
        signal, payload, etag: existing ? action.etag : undefined, method: cancel ? "DELETE" : existing ? "PATCH" : "POST", beforeMutation() {
          checkGrant();
          const accepted = begin();
          if (accepted instanceof Promise) void accepted.catch(() => {});
          if (accepted !== true) throw new CalendarWriteError("calendar_write_scope");
          dispatched = true;
        },
      });
      if (cancel && changed !== deleted) throw new CalendarWriteError("calendar_write_unknown");
      const initial = cancel ? null : checkedReceipt(changed, action, existing, privatePrimary);
      checkGrant();
      const saved = await call(fetcher, target, token, { signal, allowNotFound: cancel });
      if (privatePrimary) checkGrant();
      if (cancel) {
        if (saved !== notFound && (saved?.id !== action.eventId || saved.status !== "cancelled")) throw new CalendarWriteError("calendar_write_unknown");
        return { calendarId: action.calendarId, eventId: action.eventId, previousEtag: action.etag, status: "cancelled",
          requestedNotifications: action.sendUpdates, evidence: saved === notFound ? "event_not_found" : "event_cancelled" };
      }
      const receipt = checkedReceipt(saved, action, existing, privatePrimary);
      if (receipt.etag !== initial.etag || receipt.url !== initial.url) throw new CalendarWriteError("calendar_write_unknown");
      return receipt;
    } catch (error) {
      if (dispatched && error?.code !== "calendar_write_stale") throw new CalendarWriteError("calendar_write_unknown");
      throw error;
    }
  }

  function checkRestEligibility(bindingId) {
    try {
      const eligible = restEligible?.(bindingId);
      if (eligible === true) return;
      if (eligible instanceof Promise) void eligible.catch(() => {});
    } catch { /* Treat unavailable host evidence as ineligible. */ }
    throw new CalendarWriteError("calendar_write_rest_unverified");
  }

  return { create: input => execute(input, "create"), reschedule: input => execute(input, "reschedule"),
    reschedulePrivatePrimary: input => execute(input, "reschedule", true), cancel: input => execute(input, "cancel") };
}
