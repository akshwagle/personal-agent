import { CalendarError, calendarRange, projectCalendarEvents, verifyGoogleIdentity } from "./calendar.js";
import { validMcpCalendarId } from "./calendar-mcp-transport.js";
import { callGoogleMcp } from "./google-mcp-transport.js";

const endpoint = "https://calendarmcp.googleapis.com/mcp/v1self";
const pageSize = 10;
const bindingPattern = /^[a-f0-9]{48}$/;
const eventType = ["DEFAULT", "OUT_OF_OFFICE", "FOCUS_TIME", "FROM_GMAIL", "WORKING_LOCATION", "BIRTHDAY"];

function eventPage(reply) {
  const unavailable = () => new CalendarError("calendar_unavailable");
  if (reply.resultType !== "complete" || (reply.isError !== undefined && reply.isError !== false)) throw unavailable();
  let page = reply.structuredContent;
  const text = reply.content?.length === 1 && reply.content[0]?.type === "text" ? reply.content[0].text : null;
  if (page === undefined && typeof text === "string") {
    try { page = JSON.parse(text); } catch { throw unavailable(); }
  }
  const events = page?.events === undefined ? [] : page.events;
  if (page?.accessRole !== "owner" || !Array.isArray(events) || events.length > pageSize ||
      (page.nextPageToken !== undefined && (typeof page.nextPageToken !== "string" || page.nextPageToken.length > 8192))) throw unavailable();
  return { events, timeZone: page.timeZone, hasMore: Boolean(page.nextPageToken) };
}

export function createCalendarMcpReader({ fetcher = fetch, prepareRead } = {}) {
  async function read({ calendarId, timeMin, timeMax, bindingId, signal, authorize } = {}) {
    const range = calendarRange({ calendarId, timeMin, timeMax });
    if (!range || !validMcpCalendarId(calendarId) || typeof bindingId !== "string" || !bindingPattern.test(bindingId)) throw new CalendarError("calendar_scope");
    function approved() {
      if (signal?.aborted) throw new CalendarError("calendar_cancelled");
      if (typeof authorize !== "function" || authorize(range) !== true) throw new CalendarError("calendar_scope");
      return true;
    }
    approved();
    const { actor, subject, calendarId: primary, token, check } = await prepareRead(bindingId, { signal, authorize: approved });
    if (primary !== calendarId) throw new CalendarError("calendar_scope");
    check();
    const observedSubject = await verifyGoogleIdentity(fetcher, token, actor, signal);
    check();
    if (observedSubject !== subject) throw new CalendarError("calendar_identity");
    let reply;
    try {
      reply = await callGoogleMcp({ fetcher, endpoint, token, signal, allowElicitation: false, params: { name: "list_events", arguments: {
        calendarId, startTime: range.timeMin.slice(0, 19), endTime: range.timeMax.slice(0, 19),
        timeZone: "UTC", orderBy: "startTime", pageSize, eventType,
      } } });
    } catch {
      check();
      throw new CalendarError("calendar_unavailable");
    }
    check();
    const page = eventPage(reply);
    const { hasMore } = page;
    const events = projectCalendarEvents(page.events, range, page.timeZone);
    return { timeMin: range.timeMin, timeMax: range.timeMax, events, truncated: hasMore || page.events.some(item => !!item?.recurrence?.length),
      coverage: { pageSize, hasMore, recurrence: "not-expanded" } };
  }
  return { read };
}
