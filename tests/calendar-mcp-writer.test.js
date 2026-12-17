import assert from "node:assert/strict";
import test from "node:test";
import { calendarMcpCreateAction, calendarMcpWriteScope, createCalendarMcpWriter } from "../src/calendar-mcp-writer.js";

const actor = "owner@example.invalid";
const subject = "fixture-subject";
const calendarId = actor;
const bindingId = "a".repeat(48);
const guest = "participant@example.invalid";
const credentialVersion = "verified-fixture-credential";
const notifications = "EXTERNAL_ONLY";
const requestState = '{"elicitationId":"test","requestBinding":"fixture only"}';
const guestPermissions = { guestsCanInviteOthers: false, guestsCanModify: false, guestsCanSeeGuests: false };
const action = { bindingId, actor, subject, calendarId, summary: "Fixture meeting", start: "2027-07-07T09:30:00", end: "2027-07-07T10:00:00",
  timeZone: "America/Los_Angeles", allDay: false, attendees: [guest], notificationLevel: notifications,
  useDefaultReminders: false, overrideReminders: [{ method: "popup", minutes: 10 }] };
const event = {
  id: "event-fixture-1", status: "confirmed", eventType: "DEFAULT", htmlLink: "https://calendar.google.com/calendar/event?eid=fixture",
  summary: action.summary, visibility: "private", creator: { email: actor }, organizer: { email: calendarId, self: true },
  start: { dateTime: "2027-07-07T16:30:00Z", timeZone: action.timeZone }, end: { dateTime: "2027-07-07T10:00:00-07:00", timeZone: action.timeZone },
  useDefaultReminders: false, overrideReminders: action.overrideReminders,
  attendees: [{ email: actor, organizer: true }, { email: guest }], guestPermissions,
};
const receipt = { calendarId, eventId: event.id, url: event.htmlLink, start: action.start, end: action.end,
  timeZone: action.timeZone, allDay: false, requestedNotifications: notifications };

function challenge() {
  return { resultType: "input_required", requestState, inputRequests: { approval_choice: { method: "elicitation/create", params: {
    mode: "form", message: "Google Calendar verification context", requestedSchema: { type: "object", required: ["approval_choice"],
      properties: { approval_choice: { type: "string", title: "Create this event?", enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"] } },
    },
  } } } };
}

function fixture({ onCall, onVerify } = {}) {
  let time = 10_000;
  const calls = [];
  const order = [];
  let proof = { actor, subject, calendarId, bindingId, scope: calendarMcpWriteScope, standardTier: true,
    primary: true, accessRole: "owner", credentialVersion };
  const writer = createCalendarMcpWriter({ now: () => time, transport: {
    verify(request) {
      order.push("verify");
      assert.deepEqual({ ...request, signal: undefined }, { actor, subject, calendarId, bindingId, signal: undefined });
      assert.equal(request.signal.aborted, false);
      return onVerify ? onVerify(proof) : proof;
    },
    call(request) {
      order.push("call");
      assert.equal(request.bindingId, bindingId);
      assert.equal(request.credentialVersion, credentialVersion);
      assert.equal(request.signal.aborted, false);
      assert.equal(request.params.name, "create_event");
      assert.deepEqual(request.params._meta["io.modelcontextprotocol/clientCapabilities"], { elicitation: { form: {} } });
      assert.equal(request.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
      calls.push(request.params);
      return onCall ? onCall(request.params, calls.length) : { resultType: "complete", structuredContent: event };
    },
  } });
  return { calls, order, change(next) { proof = { ...proof, ...next }; }, advance(ms) { time += ms; },
    start(fields = action, options = {}) {
      return writer.start(fields, { authorize: () => true, begin() { order.push("begin"); return true; }, ...options });
    },
    confirm(pending, options = {}) {
      return pending.confirm({ decision: "ALLOW_ONCE", authorize: () => true, begin() { order.push("confirm"); return true; }, ...options });
    } };
}

test("Calendar normalizes an exact event and rejects ambiguous times or wider provider fields", async () => {
  assert.equal(calendarMcpCreateAction(action).visibility, "private");
  assert.deepEqual(calendarMcpCreateAction({ ...action, attendees: ["z@example.invalid", guest] }).attendees, [guest, "z@example.invalid"]);
  for (const invalid of [
    { calendarId: "primary" }, { end: action.start }, { timeZone: "+07:00" }, { notificationLevel: undefined }, { notificationLevel: "NOTIFICATION_LEVEL_UNSPECIFIED" },
    { subject: "" }, { start: "2027-02-30T09:30:00" }, { start: "2027-03-14T02:30:00", end: "2027-03-14T04:00:00" },
    { start: "2027-11-07T01:30:00", end: "2027-11-07T03:00:00" }, { start: `${action.start}-07:00` },
    { attendees: [guest, guest] }, { attendees: [actor] }, { visibility: "public" }, { attachments: [] }, { addGoogleMeetUrl: true },
    { overrideReminders: [{ method: "popup", minutes: 40321 }] }, { useDefaultReminders: true }, { allDay: true },
  ]) assert.equal(calendarMcpCreateAction({ ...action, ...invalid }), null, JSON.stringify(invalid));
  await assert.rejects(createCalendarMcpWriter().start(action), { code: "calendar_mcp_setup" });
});

test("Calendar creates one private event and verifies the exact saved fields and requested notification policy", async () => {
  const f = fixture();
  assert.deepEqual(await f.start(), { status: "completed", receipt });
  assert.deepEqual(f.order, ["verify", "begin", "call"]);
  assert.deepEqual(f.calls[0].arguments, {
    calendarId, summary: action.summary, startTime: action.start, endTime: action.end, timeZone: action.timeZone, allDay: false,
    attendees: [{ email: guest }], notificationLevel: notifications, useDefaultReminders: false, overrideReminders: action.overrideReminders,
    visibility: "private", addGoogleMeetUrl: false, eventType: "DEFAULT", guestPermissions,
  });
});

test("Calendar all-day create uses exclusive calendar dates and explicit no notifications or reminders", async () => {
  const fields = { ...action, start: "2027-07-07", end: "2027-07-09", allDay: true, notificationLevel: "NONE", attendees: [], overrideReminders: [] };
  const f = fixture({ onCall: () => ({ resultType: "complete", content: [{ type: "text", text: JSON.stringify({ ...event,
    start: { date: fields.start }, end: { date: fields.end }, attendees: undefined, overrideReminders: undefined }) }] }) });
  const result = await f.start(fields);
  assert.equal(f.calls[0].arguments.startTime, "2027-07-07T00:00:00");
  assert.equal(f.calls[0].arguments.endTime, "2027-07-09T00:00:00");
  assert.equal(f.calls[0].arguments.allDay, true);
  assert.equal(result.receipt.requestedNotifications, "NONE");
  assert.equal(result.receipt.end, "2027-07-09");
});

test("Calendar blocks missing local approval, another owner, broad token and denied durable dispatch", async () => {
  const f = fixture();
  await assert.rejects(f.start(action, { authorize: () => false }), { code: "calendar_mcp_scope" });
  assert.deepEqual(f.order, []);
  for (const wrong of [{ primary: false }, { accessRole: "writer" }, { calendarId: "other@example.invalid" },
    { actor: "other@example.invalid" }, { subject: "different" }, { standardTier: false }, { scope: "https://www.googleapis.com/auth/calendar" },
    { scope: "https://www.googleapis.com/auth/calendar.events.owned" }]) {
    const other = fixture();
    other.change(wrong);
    await assert.rejects(other.start(), { code: "calendar_mcp_identity" });
    assert.deepEqual(other.order, ["verify"]);
  }
  await assert.rejects(f.start(action, { begin() {} }), { code: "calendar_mcp_scope" });
  assert.deepEqual(f.calls, []);
});

test("Calendar staged confirmation preserves exact arguments and accepts one fresh one-time decision", async () => {
  const f = fixture({ onCall: (_params, index) => index === 1 ? challenge() : { resultType: "complete", structuredContent: event } });
  const original = new AbortController();
  const pending = await f.start(action, { signal: original.signal });
  assert.equal(pending.status, "approval_required");
  assert.deepEqual(pending.prompt.choices, ["ALLOW_ONCE", "DENY_ONCE"]);
  assert.deepEqual(pending.prompt.action, calendarMcpCreateAction(action));
  assert.equal(JSON.stringify(pending.prompt).includes("requestBinding"), false);
  original.abort();
  await assert.rejects(f.confirm(pending, { decision: "ALLOW_TOOL_ALWAYS" }), { code: "calendar_mcp_scope" });
  assert.deepEqual(await f.confirm(pending, { signal: new AbortController().signal }), { status: "completed", receipt });
  assert.deepEqual(f.order, ["verify", "begin", "call", "verify", "confirm", "call"]);
  assert.deepEqual(f.calls[1].arguments, f.calls[0].arguments);
  assert.equal(f.calls[1].requestState, requestState);
  assert.deepEqual(f.calls[1].inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
  await assert.rejects(f.confirm(pending), { code: "calendar_mcp_approval_required" });
  assert.equal(f.calls.length, 2);
});

test("Calendar pending approval expires, cannot survive credential changes, and reports provider denial", async () => {
  const expired = fixture({ onCall: () => challenge() });
  const first = await expired.start();
  expired.advance(90_000);
  await assert.rejects(expired.confirm(first), { code: "calendar_mcp_approval_required" });
  assert.equal(expired.calls.length, 1);
  const changed = fixture({ onCall: () => challenge() });
  const second = await changed.start();
  changed.change({ credentialVersion: "changed-fixture-credential" });
  await assert.rejects(changed.confirm(second), { code: "calendar_mcp_identity" });
  assert.equal(changed.calls.length, 1);
  const denied = fixture({ onCall: (_params, index) => index === 1 ? challenge() : { resultType: "complete", isError: true,
    content: [{ type: "text", text: "Action canceled. The user declined the confirmation request." }] } });
  await assert.rejects(denied.confirm(await denied.start(), { decision: "DENY_ONCE" }), { code: "calendar_mcp_denied" });
  assert.equal(denied.calls[1].inputResponses.approval_choice.content.approval_choice, "DENY_ONCE");
});

test("Calendar treats drift or an unfinished provider result as uncertain without repeating create", async () => {
  for (const override of [{ organizer: { email: calendarId } }, { attendees: [{ email: guest }, { email: "unexpected@example.invalid" }] },
    { visibility: "default" }, { start: { ...event.start, timeZone: "UTC" } }, { guestPermissions: { guestsCanInviteOthers: true } },
    { overrideReminders: [] }, { htmlLink: "https://example.invalid/calendar/event?eid=fixture" }, { eventType: "OUT_OF_OFFICE" }]) {
    const f = fixture({ onCall: () => ({ resultType: "complete", structuredContent: { ...event, ...override } }) });
    await assert.rejects(f.start(), { code: "calendar_mcp_unknown" });
    assert.equal(f.calls.length, 1);
  }
  const f = fixture({ onCall: () => { throw new Error("private transport diagnostic"); } });
  await assert.rejects(f.start(), error => error.code === "calendar_mcp_unknown" && !error.message.includes("private"));
  assert.equal(f.calls.length, 1);
});

test("Calendar keeps contradictory event and approval evidence uncertain", async () => {
  const acknowledgement = { resultType: "complete", structuredContent: event };
  const denial = { resultType: "complete", isError: true,
    content: [{ type: "text", text: "Action canceled. The user declined the confirmation request." }] };
  for (const response of [
    { ...challenge(), structuredContent: event },
    { ...challenge(), content: [{ type: "text", text: JSON.stringify(event) }] },
    { ...acknowledgement, requestState, inputRequests: challenge().inputRequests },
    { ...denial, structuredContent: event },
    { ...acknowledgement, content: denial.content },
  ]) {
    const f = fixture({ onCall: () => response });
    await assert.rejects(f.start(), { code: "calendar_mcp_unknown" });
    assert.equal(f.calls.length, 1);
    assert.equal(f.order.filter(step => step === "begin").length, 1);
  }
  const f = fixture({ onCall: (_params, index) => index === 1 ? challenge() : { ...denial, structuredContent: event } });
  const pending = await f.start();
  await assert.rejects(f.confirm(pending, { decision: "DENY_ONCE" }), { code: "calendar_mcp_unknown" });
  await assert.rejects(f.confirm(pending), { code: "calendar_mcp_approval_required" });
  assert.equal(f.calls.length, 2);
});
