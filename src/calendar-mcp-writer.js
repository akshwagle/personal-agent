import { validateGoogleEmail } from "./calendar.js";
import { completeGoogleMcpWriteResult, googleApprovalEnvelope, googleApprovalState, googleOneTimeChoices, googleMcpDenial } from "./google-mcp-approval.js";

export const calendarMcpWriteScope = "https://www.googleapis.com/auth/calendar.events";
const bindingPattern = /^[a-f0-9]{48}$/;
const subjectPattern = /^[A-Za-z0-9_-]{1,255}$/;
const notificationLevels = new Set(["NONE", "EXTERNAL_ONLY", "ALL"]);
const controls = /[\p{Cc}\p{Cf}]/u;
const guestPermissions = Object.freeze({ guestsCanInviteOthers: false, guestsCanModify: false, guestsCanSeeGuests: false });
const protocol = "2026-07-28";
const messages = {
  calendar_mcp_setup: "Set up a supported Calendar MCP write connection before creating an event.",
  calendar_mcp_scope: "Approve the exact calendar, dates, time zone, guests, reminders and email notification choice.",
  calendar_mcp_identity: "Google could not verify the approved account, primary calendar and Calendar event scope.",
  calendar_mcp_cancelled: "The calendar request stopped before dispatch.",
  calendar_mcp_approval_required: "Google Calendar needs a current one-time decision before creating the event.",
  calendar_mcp_denied: "Google Calendar did not create the event because approval was denied.",
  calendar_mcp_policy: "Google policy blocked this calendar action.",
  calendar_mcp_unknown: "Google Calendar may have created the event. Check the calendar before approving another create.",
};

export class CalendarMcpError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "CalendarMcpError";
    this.code = code;
  }
}

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const fail = code => { throw new CalendarMcpError(code); };
const noEntries = value => value === undefined || (Array.isArray(value) && value.length === 0);

function requestSignal(signal) {
  const timeout = AbortSignal.timeout(8000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function email(value) {
  try { return validateGoogleEmail(value); } catch { return null; }
}

function date(value) {
  if (!matches(/^\d{4}-\d{2}-\d{2}$/, value)) return null;
  const parsed = new Date(value + "T00:00:00Z");
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

function zone(value) {
  if (!matches(/^[A-Za-z][A-Za-z0-9_+./-]{0,100}$/, value)) return null;
  try { return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone; }
  catch { return null; }
}

function localTime(value, formatter) {
  const parts = Object.fromEntries(formatter.formatToParts(value).map(part => [part.type, part.value]));
  return `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

function instantOf(local, timeZone) {
  if (!matches(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/, local) || !date(local.slice(0, 10))) return null;
  const format = new Intl.DateTimeFormat("en-CA", { timeZone, calendar: "iso8601", numberingSystem: "latn", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const naive = Date.parse(local + "Z");
  const instants = new Set();
  // A Calendar local timestamp has no offset. Reject gaps and repeated local
  // times because the provider could otherwise choose a different instant.
  for (const day of [-2, 0, 2]) {
    const probe = naive + day * 86_400_000;
    const candidate = naive - (Date.parse(localTime(probe, format) + "Z") - probe);
    if (localTime(candidate, format) === local) instants.add(candidate);
  }
  return instants.size === 1 ? instants.values().next().value : null;
}

function reminders(values) {
  if (!Array.isArray(values) || values.length > 5) return null;
  const normalized = [];
  for (const item of values) {
    if (!object(item) || Object.keys(item).length !== 2 || !["email", "popup"].includes(item.method) ||
        !Number.isSafeInteger(item.minutes) || item.minutes < 0 || item.minutes > 40320) return null;
    normalized.push({ method: item.method, minutes: item.minutes });
  }
  if (new Set(normalized.map(item => `${item.method}:${item.minutes}`)).size !== normalized.length) return null;
  return normalized.sort((a, b) => a.minutes - b.minutes || a.method.localeCompare(b.method));
}

export function calendarMcpCreateAction(input) {
  const fields = ["bindingId", "actor", "subject", "calendarId", "summary", "start", "end", "timeZone", "allDay", "attendees",
    "notificationLevel", "useDefaultReminders", "overrideReminders", "visibility"];
  if (!object(input) || Object.keys(input).some(key => !fields.includes(key))) return null;
  const { bindingId, actor, subject, calendarId, summary, start, end, allDay, attendees, notificationLevel, useDefaultReminders } = input;
  const timeZone = zone(input.timeZone);
  const overrideReminders = reminders(input.overrideReminders === undefined ? [] : input.overrideReminders);
  if (!matches(bindingPattern, bindingId) || !matches(subjectPattern, subject) || !actor || email(actor) !== actor ||
      !calendarId || email(calendarId) !== calendarId || !matches(/^[a-z0-9._%+@-]{1,254}$/, calendarId) ||
      typeof summary !== "string" || !summary.trim() || summary.length > 500 || !summary.isWellFormed() || controls.test(summary) ||
      !timeZone || typeof allDay !== "boolean" || !Array.isArray(attendees) || attendees.length > 40 ||
      !notificationLevels.has(notificationLevel) || typeof useDefaultReminders !== "boolean" || !overrideReminders ||
      (useDefaultReminders && overrideReminders.length) || (input.visibility !== undefined && input.visibility !== "private")) return null;
  const guests = Array.from(attendees);
  if (guests.some(guest => !guest || email(guest) !== guest || guest === actor || guest === calendarId) || new Set(guests).size !== guests.length) return null;
  const first = allDay ? date(start) : instantOf(start, timeZone);
  const last = allDay ? date(end) : instantOf(end, timeZone);
  if (first === null || last === null || first >= last) return null;
  return Object.freeze({ bindingId, actor, subject, calendarId, summary, start, end, timeZone, allDay, attendees: Object.freeze(guests.sort()),
    notificationLevel, useDefaultReminders, overrideReminders: Object.freeze(overrideReminders.map(Object.freeze)), visibility: "private" });
}

function providerArgs(action) {
  return { calendarId: action.calendarId, summary: action.summary, startTime: action.allDay ? `${action.start}T00:00:00` : action.start,
    endTime: action.allDay ? `${action.end}T00:00:00` : action.end, timeZone: action.timeZone, allDay: action.allDay,
    attendees: action.attendees.map(email => ({ email })), notificationLevel: action.notificationLevel,
    useDefaultReminders: action.useDefaultReminders, overrideReminders: action.overrideReminders, visibility: action.visibility,
    addGoogleMeetUrl: false, eventType: "DEFAULT", guestPermissions };
}

function checkedTime(value, expected, action) {
  if (action.allDay) return value?.date === expected && value.dateTime == null && (value.timeZone == null || zone(value.timeZone) === action.timeZone);
  return value?.date == null && zone(value?.timeZone) === action.timeZone &&
    matches(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/, value?.dateTime) &&
    date(value.dateTime.slice(0, 10)) && Date.parse(value.dateTime) === instantOf(expected, action.timeZone);
}

function matchingGuests(value, action) {
  if (!Array.isArray(value) || value.length > action.attendees.length + 1) return false;
  const guests = [];
  let organizerAdded = false;
  for (const row of value) {
    const address = email(row?.email);
    if (!address || row.resource === true || row.optionalAttendee === true || (row.additionalGuests !== undefined && row.additionalGuests !== 0)) return false;
    if (address === action.actor || address === action.calendarId) {
      if (!action.attendees.length || organizerAdded || (row.organizer !== true && row.self !== true)) return false;
      organizerAdded = true;
    } else guests.push(address);
  }
  return JSON.stringify(guests.sort()) === JSON.stringify(action.attendees);
}

export function calendarEventLink(value) {
  const link = typeof value === "string" && value.length <= 3000 ? URL.parse(value) : null;
  return link && value === link.href && ["https://calendar.google.com", "https://www.google.com"].includes(link.origin) &&
    !link.username && !link.password && !link.hash && link.pathname === "/calendar/event" && [...link.searchParams].length === 1 &&
    matches(/^[A-Za-z0-9_=-]{1,2800}$/, link.searchParams.get("eid")) ? link.href : null;
}

function checkedReceipt(event, action) {
  const url = calendarEventLink(event?.htmlLink);
  if (!url || !matches(/^[A-Za-z0-9._@-]{1,1024}$/, event.id) || [".", ".."].includes(event.id) ||
      (event.status !== undefined && event.status !== "confirmed") || (event.eventType !== undefined && event.eventType !== "DEFAULT") ||
      event.summary !== action.summary || event.visibility !== action.visibility || email(event.creator?.email) !== action.actor ||
      email(event.organizer?.email) !== action.calendarId || event.organizer.self !== true || event.attendeesOmitted === true ||
      !noEntries(event.recurrence) || !noEntries(event.attachments) || event.recurringEventId || event.conferenceData || event.conferenceUrl ||
      !checkedTime(event.start, action.start, action) || !checkedTime(event.end, action.end, action) || !matchingGuests(event.attendees ?? [], action) ||
      event.useDefaultReminders !== action.useDefaultReminders ||
      JSON.stringify(reminders(event.overrideReminders ?? [])) !== JSON.stringify(action.overrideReminders) ||
      Object.keys(guestPermissions).some(key => event.guestPermissions?.[key] !== false)) fail("calendar_mcp_unknown");
  return { calendarId: action.calendarId, eventId: event.id, url, start: action.start, end: action.end, timeZone: action.timeZone,
    allDay: action.allDay, requestedNotifications: action.notificationLevel };
}

function completed(result, action) {
  if (googleApprovalEnvelope(result)) fail("calendar_mcp_approval_required");
  const denial = googleMcpDenial(result, true);
  if (denial) fail("calendar_mcp_" + denial);
  if (!completeGoogleMcpWriteResult(result) || result.isError === true) fail("calendar_mcp_unknown");
  const text = result.content?.length === 1 && result.content[0]?.type === "text" ? result.content[0].text : null;
  let event = result.structuredContent;
  if (event === undefined && typeof text === "string" && text.length <= 65_536) {
    try { event = JSON.parse(text); } catch { fail("calendar_mcp_unknown"); }
  }
  return checkedReceipt(event, action);
}

function approvalPrompt(result) {
  if (!googleApprovalState(result)) fail("calendar_mcp_approval_required");
  return { question: "Allow creating this Calendar event?",
    details: "Review the approved calendar, dates, time zone, guests, reminders, and notification choice before you decide.", choices: googleOneTimeChoices };
}

// An installed transport must verify the same identity and provider primary
// calendar on both calls, and supply bounded results from the fixed MCP origin.
export function createCalendarMcpWriter({ transport, now = Date.now } = {}) {
  async function start(input, { signal, authorize, begin } = {}) {
    if (typeof transport?.verify !== "function" || typeof transport?.call !== "function") fail("calendar_mcp_setup");
    const action = calendarMcpCreateAction(input);
    if (!action) fail("calendar_mcp_scope");
    const { bindingId, actor, subject, calendarId } = action;

    function check(signal, authorize) {
      if (signal?.aborted) fail("calendar_mcp_cancelled");
      if (typeof authorize !== "function" || authorize(action) !== true) fail("calendar_mcp_scope");
    }
    async function verify(signal, authorize) {
      check(signal, authorize);
      let proof;
      try { proof = await transport.verify({ bindingId, actor, subject, calendarId, signal: requestSignal(signal) }); }
      catch {
        check(signal, authorize);
        fail("calendar_mcp_identity");
      }
      check(signal, authorize);
      if (proof?.bindingId !== bindingId || proof.actor !== actor || proof.subject !== subject || proof.calendarId !== calendarId ||
          proof.primary !== true || proof.accessRole !== "owner" || proof.scope !== calendarMcpWriteScope || proof.standardTier !== true ||
          !matches(/^[A-Za-z0-9_-]{16,128}$/, proof.credentialVersion)) fail("calendar_mcp_identity");
      return proof.credentialVersion;
    }
    const args = providerArgs(action);
    async function call(credentialVersion, signal, continuation) {
      try {
        return await transport.call({ bindingId, credentialVersion, signal: requestSignal(signal),
          params: { name: "create_event", arguments: structuredClone(args), ...continuation, _meta: {
            "io.modelcontextprotocol/protocolVersion": protocol,
            "io.modelcontextprotocol/clientInfo": { name: "Personal Agent", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
          } } });
      } catch {
        fail("calendar_mcp_unknown");
      }
    }

    if (typeof begin !== "function") fail("calendar_mcp_scope");
    const version = await verify(signal, authorize);
    check(signal, authorize);
    // Google may create immediately if its policy does not require an extra prompt.
    if (begin() !== true) fail("calendar_mcp_scope");
    const initial = await call(version, signal);
    if (!googleApprovalEnvelope(initial)) return { status: "completed", receipt: completed(initial, action) };

    const expiresAt = now() + 90_000;
    const prompt = Object.freeze({ ...approvalPrompt(initial), action, expiresAt });
    const requestState = initial.requestState;
    let consumed = false;
    async function confirm({ decision, signal, authorize, begin } = {}) {
      check(signal, authorize);
      if (!googleOneTimeChoices.includes(decision) || typeof begin !== "function") fail("calendar_mcp_scope");
      if (consumed || now() >= expiresAt) fail("calendar_mcp_approval_required");
      consumed = true;
      if (await verify(signal, authorize) !== version) fail("calendar_mcp_identity");
      check(signal, authorize);
      if (now() >= expiresAt) fail("calendar_mcp_approval_required");
      if (begin() !== true) fail("calendar_mcp_scope");
      const result = await call(version, signal, { requestState,
        inputResponses: { approval_choice: { action: "accept", content: { approval_choice: decision } } } });
      const receipt = completed(result, action);
      if (decision !== "ALLOW_ONCE") fail("calendar_mcp_unknown");
      return { status: "completed", receipt };
    }

    return { status: "approval_required", prompt, confirm };
  }

  return { start };
}
