import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { calendarRange, calendarScope, createCalendarReader, loadCalendarClient, saveGoogleDesignation } from "../src/calendar.js";

const credentials = ".google-calendar-credentials.json";
const scope = "https://www.googleapis.com/auth/calendar.events.owned.readonly";
const client = { clientId: "fixture123.apps.googleusercontent.com", clientSecret: "fixture-secret" };
const bindingId = "7".repeat(48);
const range = {
  calendarId: "fixture-calendar@example.invalid",
  timeMin: "2026-12-04T00:00:00.000Z",
  timeMax: "2026-12-05T00:00:00.000Z",
};

function fixture(t, fetcher, saved = true, callbackServer) {
  const dataDir = mkdtempSync(join(tmpdir(), "personal-agent-calendar-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const path = join(dataDir, credentials);
  if (saved) writeFileSync(path, JSON.stringify({
    version: 1, ...client, calendarId: range.calendarId, bindingId, refreshToken: "fixture-only",
    standardTier: true, scope,
  }), { mode: 0o600 });
  return { reader: createCalendarReader({ dataDir, fetcher, callbackServer }), path, dataDir };
}

const json = (body, status = 200) => Response.json(body, { status });
const read = (reader, extra = {}) => reader.read({ ...range, bindingId, authorize: () => {}, ...extra });
const tokenResult = { access_token: "sample-token", token_type: "Bearer" };

test("Calendar canonicalizes exact time bounds and rejects malformed or wide requests", () => {
  assert.deepEqual(calendarRange({ ...range, timeMin: "2026-12-04T05:30:00+05:30" }), range);
  assert.equal(calendarScope(range), `${range.calendarId} · ${range.timeMin} to ${range.timeMax}`);
  for (const input of [
    { calendarId: ".." }, { calendarId: "https://example.invalid" }, { timeMin: "2026-12-04" },
    { timeMin: "2026-11-31T12:00:00Z" }, { timeMin: "2026-12-04T00:00:00.025Z" },
    { timeMin: range.timeMax }, { timeMax: "2027-02-04T00:00:00Z" },
  ]) assert.equal(calendarRange({ ...range, ...input }), null);
});

test("Calendar rejects missing, mismatched, or revoked scope before any request", async t => {
  const { reader } = fixture(t, () => assert.fail("The network must remain untouched"));
  const input = { ...range, bindingId };
  assert.deepEqual(reader.status(), { status: "connected", calendarId: range.calendarId, bindingId });
  await assert.rejects(reader.read(input), { code: "calendar_scope" });
  await assert.rejects(read(reader, { calendarId: "primary" }), { code: "calendar_scope" });
  await assert.rejects(read(reader, { bindingId: "8".repeat(48) }), { code: "calendar_scope" });
  await assert.rejects(read(reader, { authorize: () => false }), { code: "calendar_scope" });
  await assert.rejects(read(reader, { signal: AbortSignal.abort() }), { code: "calendar_cancelled" });
  reader.disconnect();
  await assert.rejects(read(reader), { code: "calendar_setup" });
});

test("Calendar uses fixed endpoints and returns only the approved bounded agenda", async t => {
  const calls = [];
  const reads = [];
  const { reader } = fixture(t, async (url, options) => {
    calls.push([String(url), options.method]);
    assert.equal(options.redirect, "error");
    if (options.method === "POST") {
      assert.equal(String(url), "https://oauth2.googleapis.com/token");
      assert.equal(options.body.get("grant_type"), "refresh_token");
      assert.equal(options.body.get("refresh_token"), "fixture-only");
      return json(tokenResult);
    }
    assert.equal(url.origin, "https://www.googleapis.com");
    assert.equal(url.pathname, "/calendar/v3/calendars/fixture-calendar%40example.invalid/events");
    assert.equal(url.searchParams.get("timeMin"), range.timeMin);
    assert.equal(url.searchParams.get("timeMax"), range.timeMax);
    assert.equal(url.searchParams.get("maxResults"), "40");
    assert.equal(url.searchParams.get("pageToken"), null);
    assert.equal(options.headers.Authorization, "Bearer sample-token");
    return json({ nextPageToken: "opaque", timeZone: "Asia/Kolkata", items: [
      { summary: "Private fixture\u0001", description: "not selected", attendees: ["not selected"],
        start: { dateTime: "2026-12-04T08:30:00+05:30" }, end: { dateTime: "2026-12-04T09:00:00+05:30" } },
      { summary: "All-day fixture", start: { date: "2026-12-04" }, end: { date: "2026-12-05" } },
      { summary: "Earlier", start: { date: "2026-12-03" }, end: { date: "2026-12-04" } },
      { summary: "Later", start: { dateTime: range.timeMax }, end: { dateTime: "2026-12-05T01:00:00Z" } },
      { summary: "Cancelled", status: "cancelled", start: { date: "2026-12-04" }, end: { date: "2026-12-05" } },
    ] });
  });
  const result = await read(reader, { authorize: approval => { reads.push(approval); } });
  assert.deepEqual(result, {
    timeMin: range.timeMin, timeMax: range.timeMax, truncated: true,
    events: [
      { title: "Private fixture", start: "2026-12-04T03:00:00.000Z", end: "2026-12-04T03:30:00.000Z", allDay: false },
      { title: "All-day fixture", start: "2026-12-04", end: "2026-12-05", allDay: true },
    ],
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(reads, [range, range, range]);
});

test("Calendar rechecks grants and credential identity after token refresh", async t => {
  const check = fixture(t, async (_, options) => {
    assert.equal(options.method, "POST");
    return json(tokenResult);
  });
  let checks = 0;
  await assert.rejects(read(check.reader, { authorize: () => ++checks < 2 }), { code: "calendar_scope" });
  const swapped = fixture(t, async (_, options) => {
    assert.equal(options.method, "POST");
    changed.disconnect();
    return json(tokenResult);
  });
  const changed = swapped.reader;
  await assert.rejects(read(changed), { code: "calendar_setup" });
});

test("Calendar ignores raw provider error detail and refuses broadened scopes", async t => {
  for (const [reply, code] of [
    [json({ error: "sensitive raw debug" }, 429), "calendar_quota"],
    [json({ ...tokenResult, scope: "https://www.googleapis.com/auth/calendar" }), "calendar_policy"],
    [new Response("secret raw debug", { status: 200 }), "calendar_unavailable"],
  ]) {
    const { reader } = fixture(t, async () => reply);
    await assert.rejects(read(reader), error => error.code === code && !error.message.includes("raw debug"));
  }
});

test("Calendar remembers a rejected refresh without reusing the token or erasing its saved link", async t => {
  let attempts = 0;
  const { reader, path, dataDir } = fixture(t, async (url, options) => {
    attempts++;
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    assert.equal(options.body.get("grant_type"), "refresh_token");
    return json({ error: "invalid_grant", error_description: "private provider detail" }, 400);
  });
  await assert.rejects(read(reader), error => error.code === "calendar_reconnect" &&
    error.message.includes("calendar:account -- login") && !error.message.includes("private provider detail"));
  const restarted = createCalendarReader({ dataDir, fetcher: () => assert.fail("Reconnect state should survive a restart") });
  assert.deepEqual(restarted.status(), { status: "calendar_reconnect" });
  await assert.rejects(read(restarted), { code: "calendar_reconnect" });
  assert.equal(attempts, 1);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("Calendar does not mark unrelated token endpoint errors as a lost authorization", async t => {
  let attempts = 0;
  const { reader } = fixture(t, async () => {
    attempts++;
    return attempts === 1 ? json({ error: "invalid_request" }, 400)
      : json({ error: "invalid_grant" }, 503);
  });
  await assert.rejects(read(reader), { code: "calendar_setup" });
  assert.equal(reader.status().status, "connected");
  await assert.rejects(read(reader), { code: "calendar_unavailable" });
  assert.equal(reader.status().status, "connected");
});

test("Calendar pins the designated verified identity before reading account events", async t => {
  const email = "owner@example.invalid";
  let subject = "expected-subject";
  let calendarReads = 0;
  const { reader, path, dataDir } = fixture(t, async url => {
    if (String(url) === "https://oauth2.googleapis.com/token") return json(tokenResult);
    if (String(url) === "https://openidconnect.googleapis.com/v1/userinfo") {
      return json({ email, sub: subject, email_verified: true });
    }
    calendarReads++;
    return json({ items: [] });
  }, false);
  await assert.rejects(reader.login({
    ...client, calendarId: range.calendarId, standardTier: true, requireDesignation: true,
    openBrowser() { assert.fail("No designation should not open the browser"); },
  }), { code: "calendar_designation" });
  saveGoogleDesignation(dataDir, email);
  writeFileSync(path, JSON.stringify({
    version: 1, ...client, email, subject, calendarId: range.calendarId, bindingId,
    refreshToken: "fixture-only", standardTier: true, scope: "openid email " + scope,
  }), { mode: 0o600 });
  assert.equal((await read(reader)).events.length, 0);
  assert.equal(calendarReads, 1);
  subject = "changed-subject";
  await assert.rejects(read(reader), { code: "calendar_identity" });
  assert.equal(calendarReads, 1);
});

test("Calendar requires explicit re-linking after designating an account for legacy credentials", async t => {
  const { reader, dataDir } = fixture(t, () => assert.fail("Legacy authorization must not access Google"));
  assert.equal(reader.status().status, "connected");
  saveGoogleDesignation(dataDir, "owner@example.invalid");
  assert.equal(reader.status().status, "calendar_identity");
  await assert.rejects(read(reader), { code: "calendar_identity" });
});

test("Calendar desktop login uses loopback, PKCE and state, then stores private read-only credentials", async t => {
  let upstream = 0;
  let challenge;
  let redirect;
  let callback;
  function callbackServer(_options, handler) {
    callback = url => new Promise(resolve => {
      let status;
      handler({ method: "GET", headers: { host: url.host }, url: url.pathname + url.search }, {
        writeHead(value, headers) {
          status = value;
          assert.equal(headers["Cache-Control"], "no-store");
          assert.equal(headers["Referrer-Policy"], "no-referrer");
        },
        end(_body, done) { done?.(); resolve(status); },
      });
    });
    return {
      once() {},
      listen(port, host, listening) {
        assert.equal(port, 0);
        assert.equal(host, "127.0.0.1");
        listening();
      },
      address() { return { port: 23801 }; },
      close() {},
      closeAllConnections() {},
    };
  }
  const { reader, path, dataDir } = fixture(t, async (url, options) => {
    upstream++;
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    assert.equal(options.body.get("grant_type"), "authorization_code");
    assert.equal(options.body.get("redirect_uri"), redirect);
    assert.equal(options.body.get("code"), "fixture-only-code");
    assert.equal(createHash("sha256").update(options.body.get("code_verifier")).digest("base64url"), challenge);
    return json({ ...tokenResult, scope, refresh_token: "fixture-only-refresh" });
  }, false, callbackServer);
  const importPath = join(dataDir, "client.json");
  writeFileSync(importPath, JSON.stringify({ installed: {
    client_id: client.clientId, client_secret: client.clientSecret, auth_uri: "https://ignored.example.invalid",
  } }), { mode: 0o600 });
  assert.deepEqual(loadCalendarClient(importPath), client);
  assert.deepEqual(reader.status(), { status: "calendar_setup" });
  await assert.rejects(reader.login({ ...client, calendarId: range.calendarId, standardTier: false, openBrowser() {} }),
    { code: "calendar_policy" });
  async function signIn() {
    await reader.login({
      ...client, calendarId: range.calendarId, standardTier: true,
      async openBrowser(address) {
        const auth = new URL(address);
        assert.equal(auth.origin, "https://accounts.google.com");
        assert.equal(auth.searchParams.get("scope"), scope);
        assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
        redirect = auth.searchParams.get("redirect_uri");
        challenge = auth.searchParams.get("code_challenge");
        const request = new URL(redirect);
        assert.equal(request.hostname, "127.0.0.1");
        assert.equal(request.pathname, "/");
        request.searchParams.set("code", "fixture-only-code");
        request.searchParams.set("state", "wrong");
        assert.equal(await callback(request), 400);
        assert.equal(reader.status().status, "calendar_setup");
        request.searchParams.set("state", auth.searchParams.get("state"));
        assert.equal(await callback(request), 200);
      },
    });
    return reader.status().bindingId;
  }
  const first = await signIn();
  assert.equal(upstream, 1);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  reader.disconnect();
  const second = await signIn();
  assert.equal(upstream, 2);
  assert.notEqual(first, second);
  await assert.rejects(read(reader, { bindingId: first }), { code: "calendar_scope" });
});
