import assert from "node:assert/strict";
import test from "node:test";
import { calendarWriteScope, createCalendarWriter } from "../src/calendar-writer.js";

const actor = { email: "owner@example.test", subject: "fixture-account" };
const calendarId = "work-fixture@group.calendar.google.com";
const eventId = "1c".repeat(16);
const token = "owner-fixture-token";
const bindingId = "a".repeat(48);
const scope = `openid ${calendarWriteScope} https://www.googleapis.com/auth/userinfo.email`;
const etag = '"98700"';
const nextEtag = '"98701"';
const priorStart = { dateTime: "2026-12-05T09:00:00-05:00", timeZone: "America/New_York" };
const priorEnd = { dateTime: "2026-12-05T10:00:00-05:00", timeZone: "America/New_York" };
const start = { dateTime: "2026-12-05T11:00:00-05:00", timeZone: "America/New_York" };
const end = { dateTime: "2026-12-05T12:00:00-05:00", timeZone: "America/New_York" };
const reminders = { useDefault: false, overrides: [{ method: "popup", minutes: 15 }] };
const htmlLink = "https://calendar.google.com/calendar/event?eid=Rml4dHVyZQ";
const request = { bindingId, ...actor, calendarId, eventId, summary: "Fixture meeting", start, end, reminders,
  attendees: ["second@example.test", "first@example.test"], sendUpdates: "externalOnly" };
const owned = { kind: "calendar#events", accessRole: "owner" };
const events = `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
const resource = `${events}/${eventId}`;
const primaryEvents = "/calendar/v3/calendars/primary/events";
const primaryResource = `${primaryEvents}/${eventId}`;
const privateRequest = { ...request, calendarId: actor.email, previousStart: priorStart, previousEnd: priorEnd, etag,
  visibility: "private", attendees: [], sendUpdates: "none" };
const response = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function eventFor(input, { version = nextEtag, start: initial = input.start, end: final = input.end } = {}) {
  return { kind: "calendar#event", eventType: "default", status: "confirmed", id: input.eventId, etag: version, summary: input.summary,
    start: initial, end: final, organizer: { self: true, email: input.calendarId }, creator: { email: input.email },
    attendees: input.attendees.map(email => ({ email, responseStatus: "accepted" })), reminders: input.reminders, htmlLink,
    ...(input.visibility ? { visibility: input.visibility } : {}) };
}

function fixture({ update = false, cancel = false, primary = false, input = request, behavior, restEligible = id => id === bindingId } = {}) {
  let written;
  let grant = { kind: "google-calendar-write", bindingId, ...actor, calendarId: input.calendarId, token, scope };
  const calls = [];
  const eventList = primary ? primaryEvents : events;
  const eventResource = primary ? primaryResource : resource;
  const writer = createCalendarWriter({ readGrant: () => grant, restEligible, fetcher: async (url, options) => {
    calls.push(`${options.method} ${url.pathname}`);
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    const override = await behavior?.({ url, options, written, changeGrant: value => { grant = value; } });
    if (override) return override;
    if (url.pathname === "/v1/userinfo") {
      assert.equal(url.origin, "https://openidconnect.googleapis.com");
      return response({ email: actor.email, email_verified: true, sub: actor.subject });
    }
    assert.equal(url.origin, "https://www.googleapis.com");
    if (options.method === "GET" && url.pathname === eventList) {
      assert.equal(url.searchParams.get("fields"), "kind,accessRole");
      assert.equal(url.searchParams.get("maxResults"), "1");
      return response(owned);
    }
    if (options.method === "GET" && url.pathname === eventResource) {
      if (cancel && written) return response({ id: input.eventId, status: "cancelled" });
      if (written) return response(eventFor(input));
      if (!update && !cancel) return response({ error: { code: 404 } }, 404);
      return response(eventFor(input, { version: etag, start: priorStart, end: priorEnd }));
    }
    if (cancel) {
      assert.equal(url.pathname, eventResource);
      assert.equal(options.method, "DELETE");
      assert.equal(url.searchParams.toString(), `sendUpdates=${input.sendUpdates}`);
      assert.equal(options.body, undefined);
      assert.equal(options.headers["If-Match"], etag);
      written = true;
      return new Response(null, { status: 204 });
    }
    assert.equal(url.pathname, update ? eventResource : eventList);
    assert.equal(options.method, update ? "PATCH" : "POST");
    assert.equal(url.searchParams.get("sendUpdates"), input.sendUpdates);
    assert.equal(url.searchParams.has("sendNotifications"), false);
    written = JSON.parse(options.body);
    return response(eventFor(input));
  } });
  const begin = () => { calls.push("begin"); return true; };
  return { writer, begin, calls, changeGrant: value => { grant = value; }, get written() { return written; } };
}

const privateFixture = options => fixture({ update: true, primary: true, input: privateRequest, ...options });

test("creates one exact event and verifies the saved provider version", async () => {
  const context = fixture();
  const result = await context.writer.create({ ...request, begin: context.begin });
  assert.deepEqual(context.written, { id: eventId, summary: request.summary, start, end,
    attendees: [{ email: "first@example.test" }, { email: "second@example.test" }], reminders, guestsCanInviteOthers: false, guestsCanModify: false });
  assert.deepEqual(result, { calendarId, eventId, etag: nextEtag, url: htmlLink, start, end, requestedNotifications: "externalOnly" });
  assert.deepEqual(context.calls, ["GET /v1/userinfo", `GET ${events}`, `GET ${resource}`, "begin", `POST ${events}`, `GET ${resource}`]);
  await assert.rejects(context.writer.create({ ...request, begin: context.begin }), { code: "calendar_write_stale" });
  assert.equal(context.calls.filter(call => call === `POST ${events}`).length, 1);
});

test("reschedule sends only approved times, keeps reminders and guests, and uses the exact If-Match", async () => {
  const context = fixture({ update: true, behavior({ options }) {
    if (options.method === "PATCH") assert.equal(options.headers["If-Match"], etag);
  } });
  const result = await context.writer.reschedule({ ...request, previousStart: priorStart, previousEnd: priorEnd, etag, begin: context.begin });
  assert.deepEqual(context.written, { start, end });
  assert.equal(result.etag, nextEtag);
  assert.equal(result.requestedNotifications, "externalOnly");
  assert.deepEqual(context.calls, ["GET /v1/userinfo", `GET ${events}`, `GET ${resource}`, "begin", `PATCH ${resource}`, `GET ${resource}`]);
});

test("private primary reschedule uses the primary alias, preserves privacy and sends one time-only conditional change", async () => {
  const context = privateFixture({ behavior({ url, options }) {
    if (url.pathname === primaryResource) {
      assert.ok(url.searchParams.get("fields")?.split(",").includes("visibility"));
      assert.equal(url.searchParams.has("maxAttendees"), false);
    }
    if (options.method === "PATCH") {
      assert.equal(options.headers["If-Match"], etag);
      assert.equal(url.searchParams.get("sendUpdates"), "none");
    }
  } });
  const approved = { ...privateRequest, begin: context.begin };
  assert.deepEqual(await context.writer.reschedulePrivatePrimary(approved), { calendarId: actor.email, eventId, previousEtag: etag,
    etag: nextEtag, visibility: "private", url: htmlLink, start, end, requestedNotifications: "none" });
  assert.deepEqual(context.written, { start, end });
  assert.deepEqual(context.calls, ["GET /v1/userinfo", `GET ${primaryEvents}`, `GET ${primaryResource}`, "begin", `PATCH ${primaryResource}`,
    `GET ${primaryResource}`]);
  await assert.rejects(context.writer.reschedulePrivatePrimary(approved), { code: "calendar_write_stale" });
  assert.equal(context.calls.filter(call => call === `PATCH ${primaryResource}`).length, 1);
});

test("private primary reschedule requires the exact owner and host eligibility before any request", async () => {
  const context = privateFixture();
  for (const changed of [{ calendarId }, { calendarId: "primary" }, { email: "different@example.test" }, { visibility: undefined },
    { visibility: "default" }, { attendees: ["guest@example.test"] }, { sendUpdates: "externalOnly" }, { etag: "*" },
    { start: priorStart, end: priorEnd }]) {
    await assert.rejects(context.writer.reschedulePrivatePrimary({ ...privateRequest, ...changed, begin: context.begin }), { code: "calendar_write_scope" });
  }
  assert.deepEqual(context.calls, []);
  const ineligible = privateFixture({ restEligible: null });
  await assert.rejects(ineligible.writer.reschedulePrivatePrimary({ ...privateRequest, restEligible: true, begin: ineligible.begin }),
    { code: "calendar_write_rest_unverified" });
  assert.deepEqual(ineligible.calls, []);
  const changed = privateFixture({ restEligible: async () => { throw new Error("untrusted eligibility diagnostic"); } });
  await assert.rejects(changed.writer.reschedulePrivatePrimary({ ...privateRequest, begin: changed.begin }), { code: "calendar_write_rest_unverified" });
  assert.deepEqual(changed.calls, []);
});

test("private primary reschedule stops before dispatch on stale privacy, organizer, attendees or provider version", async () => {
  const reviewed = eventFor(privateRequest, { version: etag, start: priorStart, end: priorEnd });
  for (const changed of [{ visibility: undefined }, { visibility: "public" }, { organizer: { self: false, email: actor.email } },
    { organizer: { self: true, email: "another@example.test" } }, { attendees: [{ email: "guest@example.test" }] },
    { attendeesOmitted: true }, { attendeesOmitted: "false" }, { etag: nextEtag }]) {
    const context = privateFixture({ behavior: ({ url }) => url.pathname === primaryResource ? response({ ...reviewed, ...changed }) : null });
    await assert.rejects(context.writer.reschedulePrivatePrimary({ ...privateRequest, begin: context.begin }), { code: "calendar_write_stale" });
    assert.ok(!context.calls.includes("begin"));
  }
  const ownership = privateFixture({ behavior: ({ url }) => url.pathname === primaryEvents ? response({ ...owned, accessRole: "writer" }) : null });
  await assert.rejects(ownership.writer.reschedulePrivatePrimary({ ...privateRequest, begin: ownership.begin }), { code: "calendar_write_identity" });
  assert.ok(!ownership.calls.includes("begin"));
  const lostEligibility = privateFixture({ restEligible: () => eligible,
    behavior: ({ url }) => { if (url.pathname === primaryResource) eligible = false; } });
  let eligible = true;
  await assert.rejects(lostEligibility.writer.reschedulePrivatePrimary({ ...privateRequest, begin: lostEligibility.begin }),
    { code: "calendar_write_rest_unverified" });
  assert.ok(!lostEligibility.calls.includes("begin"));
});

test("private primary reschedule distinguishes a failed precondition from unknown outcomes and never retries", async () => {
  const conditional = privateFixture({ behavior: ({ options }) => options.method === "PATCH" ? response({}, 412) : null });
  await assert.rejects(conditional.writer.reschedulePrivatePrimary({ ...privateRequest, begin: conditional.begin }), { code: "calendar_write_stale" });
  assert.equal(conditional.calls.filter(call => call === `PATCH ${primaryResource}`).length, 1);
  assert.equal(conditional.calls.at(-1), `PATCH ${primaryResource}`);

  const saved = eventFor(privateRequest);
  for (const behavior of [
    ({ options }) => { if (options.method === "PATCH") throw new Error("untrusted provider diagnostic"); },
    ({ options }) => options.method === "PATCH" ? response({ ...saved, visibility: "public" }) : null,
    ({ written }) => written ? response({ ...saved, organizer: { self: false, email: actor.email } }) : null,
    ({ written }) => written ? response({ ...saved, attendees: [{ email: "guest@example.test" }] }) : null,
    ({ written }) => written ? response({ ...saved, attendeesOmitted: true }) : null,
    ({ written, changeGrant }) => { if (written) changeGrant(null); },
  ]) {
    const context = privateFixture({ behavior });
    let consumed = false;
    const approved = { ...privateRequest, begin() {
      if (consumed) return false;
      consumed = true;
      return true;
    } };
    await assert.rejects(context.writer.reschedulePrivatePrimary(approved), error =>
      error.code === "calendar_write_unknown" && !error.message.includes("untrusted provider diagnostic"));
    await assert.rejects(context.writer.reschedulePrivatePrimary(approved));
    assert.equal(context.calls.filter(call => call === `PATCH ${primaryResource}`).length, 1);
  }
});

test("all-day events use an exclusive end and preserve a no-notification choice", async () => {
  const allDay = { ...request, start: { date: "2026-12-05" }, end: { date: "2026-12-06" }, attendees: [], reminders: { useDefault: false, overrides: [] }, sendUpdates: "none" };
  const context = fixture({ input: allDay });
  const result = await context.writer.create({ ...allDay, begin: context.begin });
  assert.deepEqual(result.start, allDay.start);
  assert.deepEqual(result.end, allDay.end);
  assert.equal(result.requestedNotifications, "none");
  assert.deepEqual(context.written.attendees, []);
  await assert.rejects(context.writer.create({ ...allDay, end: allDay.start, begin: context.begin }), { code: "calendar_write_scope" });
});

test("converting a timed event to an all-day event clears the old time-of-day fields", async () => {
  const allDay = { ...request, start: { date: "2026-12-07" }, end: { date: "2026-12-08" } };
  const context = fixture({ update: true, input: allDay });
  await context.writer.reschedule({ ...allDay, previousStart: priorStart, previousEnd: priorEnd, etag, begin: context.begin });
  assert.deepEqual(context.written, {
    start: { date: "2026-12-07", dateTime: null, timeZone: null }, end: { date: "2026-12-08", dateTime: null, timeZone: null },
  });
});

test("requires exact approved accounts, scopes, intervals and provider identifiers before transport", async () => {
  const context = fixture();
  await assert.rejects(createCalendarWriter().create({ ...request, begin() {} }), { code: "calendar_write_scope" });
  for (const invalid of [
    { email: "different@example.test" }, { calendarId: "primary" }, { eventId: "../other" }, { sendUpdates: undefined },
    { attendees: ["first@example.test", "first@example.test"] }, { reminders: { useDefault: false, overrides: [{ method: "sms", minutes: 1 }] } },
    { start: { ...start, dateTime: "2026-12-05T11:00:00+02:00" } }, { start: { ...start, timeZone: "Not/AZone" } },
    { start: { date: "2026-02-30" } }, { start: { date: "2026-12-05" } }, { end: start },
  ]) await assert.rejects(context.writer.create({ ...request, ...invalid, begin: context.begin }), { code: "calendar_write_scope" });
  await assert.rejects(context.writer.reschedule({ ...request, previousStart: priorStart, previousEnd: priorEnd, etag: "*", begin: context.begin }), { code: "calendar_write_scope" });
  context.changeGrant({ ...request, kind: "google-calendar-write", scope: `${scope} https://www.googleapis.com/auth/calendar`, token });
  await assert.rejects(context.writer.create({ ...request, begin: context.begin }), { code: "calendar_write_scope" });
  assert.deepEqual(context.calls, []);
});

test("identity, ownership, redirect, drift and revocation failures stop before dispatch", async () => {
  for (const failure of [
    { url: "/v1/userinfo", body: () => response({ email: actor.email, email_verified: true, sub: "other" }), code: "calendar_write_identity" },
    { url: events, body: () => response({ ...owned, accessRole: "writer" }), code: "calendar_write_identity" },
    { url: events, body: () => Response.redirect("https://other.example.test/"), code: "calendar_write_unavailable" },
    { url: resource, body: () => response(eventFor(request, { version: nextEtag, start: priorStart, end: priorEnd })), code: "calendar_write_stale" },
    { url: resource, body: () => response({ ...eventFor(request, { version: etag, start: priorStart, end: priorEnd }), attendees: [] }), code: "calendar_write_stale" },
    { url: resource, body: () => response({ ...eventFor(request, { version: etag, start: priorStart, end: priorEnd }), recurringEventId: "other" }), code: "calendar_write_stale" },
  ]) {
    const context = fixture({ update: true, behavior: ({ url }) => url.pathname === failure.url ? failure.body() : null });
    await assert.rejects(context.writer.reschedule({ ...request, previousStart: priorStart, previousEnd: priorEnd, etag, begin: context.begin }), { code: failure.code });
    assert.equal(context.calls.includes("begin"), false);
  }
  const revoked = fixture({ behavior: ({ url, changeGrant }) => { if (url.pathname === resource) changeGrant(null); } });
  await assert.rejects(revoked.writer.create({ ...request, begin: revoked.begin }), { code: "calendar_write_scope" });
  assert.equal(revoked.calls.includes("begin"), false);
  const rejected = fixture();
  await assert.rejects(rejected.writer.create({ ...request, begin: () => false }), { code: "calendar_write_scope" });
  assert.equal(rejected.calls.includes(`POST ${events}`), false);
  const nullResult = fixture({ behavior: ({ url }) => url.pathname === resource ? response(null) : null });
  await assert.rejects(nullResult.writer.create({ ...request, begin: nullResult.begin }), { code: "calendar_write_stale" });
  assert.equal(nullResult.calls.includes(`POST ${events}`), false);
});

test("a provider 412 denies a conditional update and an ambiguous attempt is never retried", async () => {
  const drift = fixture({ update: true, behavior: ({ options }) => options.method === "PATCH" ? response({ error: { code: 412 } }, 412) : null });
  await assert.rejects(drift.writer.reschedule({ ...request, previousStart: priorStart, previousEnd: priorEnd, etag, begin: drift.begin }), { code: "calendar_write_stale" });
  assert.equal(drift.calls.filter(call => call === `PATCH ${resource}`).length, 1);
  for (const behavior of [
    ({ options }) => { if (options.method === "POST") throw new Error("untrusted provider message"); },
    ({ options }) => options.method === "POST" ? response({ ...eventFor(request), htmlLink: "https://other.example.test/" }) : null,
    ({ options }) => options.method === "POST" ? response({ ...eventFor(request), organizer: { email: "other@example.test", self: true } }) : null,
    ({ written }) => written ? response({ ...eventFor(request), etag: '"subsequent-version"' }) : null,
  ]) {
    const context = fixture({ behavior });
    await assert.rejects(context.writer.create({ ...request, begin: context.begin }), error =>
      error.code === "calendar_write_unknown" && !error.message.includes("untrusted"));
    assert.equal(context.calls.filter(call => call === `POST ${events}`).length, 1);
  }
});

const cancellation = { bindingId, ...actor, calendarId, eventId, summary: request.summary, reminders, attendees: request.attendees,
  previousStart: priorStart, previousEnd: priorEnd, etag, sendUpdates: "all" };

test("conditional cancellation deletes exactly the approved event version and confirms its tombstone", async () => {
  const context = fixture({ cancel: true, input: cancellation });
  const receipt = await context.writer.cancel({ ...cancellation, begin: context.begin });
  assert.deepEqual(receipt, { calendarId, eventId, previousEtag: etag, status: "cancelled", requestedNotifications: "all", evidence: "event_cancelled" });
  assert.deepEqual(context.calls, ["GET /v1/userinfo", `GET ${events}`, `GET ${resource}`, "begin", `DELETE ${resource}`, `GET ${resource}`]);
  await assert.rejects(context.writer.cancel({ ...cancellation, begin: context.begin }), { code: "calendar_write_stale" });
  assert.equal(context.calls.filter(call => call === `DELETE ${resource}`).length, 1);
});

test("cancelling and rescheduling require a host-confirmed REST path independent of the action", async () => {
  const context = fixture({ cancel: true, input: cancellation, restEligible: null });
  await assert.rejects(context.writer.cancel({ ...cancellation, restEligible: true, begin: context.begin }), { code: "calendar_write_rest_unverified" });
  await assert.rejects(context.writer.reschedule({ ...request, previousStart: priorStart, previousEnd: priorEnd, etag, begin: context.begin }),
    { code: "calendar_write_rest_unverified" });
  assert.deepEqual(context.calls, []);

  let eligible = true;
  const lost = fixture({ cancel: true, input: cancellation, restEligible: () => eligible,
    behavior: ({ url }) => { if (url.pathname === resource) eligible = false; } });
  await assert.rejects(lost.writer.cancel({ ...cancellation, begin: lost.begin }), { code: "calendar_write_rest_unverified" });
  assert.equal(lost.calls.includes("begin"), false);
});

test("cancellation rejects changed prior event, missing approval, or conditional failure without retry", async () => {
  const invalid = fixture({ cancel: true, input: cancellation });
  for (const fields of [{ etag: "*" }, { sendUpdates: undefined }, { start }, { previousStart: priorEnd }]) {
    await assert.rejects(invalid.writer.cancel({ ...cancellation, ...fields, begin: invalid.begin }), { code: "calendar_write_scope" });
  }
  assert.deepEqual(invalid.calls, []);
  for (const changed of [{ etag: nextEtag }, { start }, { attendees: [] }]) {
    const stale = fixture({ cancel: true, input: cancellation, behavior: ({ url }) => url.pathname === resource ?
      response({ ...eventFor(cancellation, { version: etag, start: priorStart, end: priorEnd }), ...changed }) : null });
    await assert.rejects(stale.writer.cancel({ ...cancellation, begin: stale.begin }), { code: "calendar_write_stale" });
    assert.equal(stale.calls.includes("begin"), false);
  }
  await assert.rejects(invalid.writer.cancel({ ...cancellation, begin() {} }), { code: "calendar_write_scope" });
  assert.equal(invalid.calls.includes(`DELETE ${resource}`), false);
  const conditional = fixture({ cancel: true, input: cancellation,
    behavior: ({ options }) => options.method === "DELETE" ? response({}, 412) : null });
  await assert.rejects(conditional.writer.cancel({ ...cancellation, begin: conditional.begin }), { code: "calendar_write_stale" });
  assert.equal(conditional.calls.filter(call => call === `DELETE ${resource}`).length, 1);
});

test("cancellation distinguishes an acknowledged event removal from ambiguous outcomes", async () => {
  const gone = fixture({ cancel: true, input: cancellation, behavior: ({ written }) => written ? response({}, 404) : null });
  const receipt = await gone.writer.cancel({ ...cancellation, begin: gone.begin });
  assert.equal(receipt.evidence, "event_not_found");
  for (const behavior of [
    ({ options }) => options.method === "DELETE" ? response(null, 200) : null,
    ({ options }) => { if (options.method === "DELETE") throw new Error("provider diagnostic"); },
    ({ written }) => written ? response({ id: "another-event", status: "cancelled" }) : null,
    ({ written }) => written ? response({ id: eventId, status: "confirmed" }) : null,
  ]) {
    const unknown = fixture({ cancel: true, input: cancellation, behavior });
    await assert.rejects(unknown.writer.cancel({ ...cancellation, begin: unknown.begin }), { code: "calendar_write_unknown" });
    assert.equal(unknown.calls.filter(call => call === `DELETE ${resource}`).length, 1);
  }
});
