import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { saveGoogleDesignation } from "../src/calendar.js";
import { calendarMcpReadScopes, createCalendarMcpAccount, createCalendarMcpReadAccount } from "../src/calendar-mcp-account.js";
import { createCalendarMcpReader } from "../src/calendar-mcp-reader.js";
import { calendarMcpScopes } from "../src/calendar-mcp-transport.js";
import { createCalendarMcpWriter } from "../src/calendar-mcp-writer.js";

const actor = "owner@example.invalid";
const calendarId = "owner-calendar@example.invalid";
const subject = "fixture-subject";
const client = { clientId: "fixture123.apps.googleusercontent.com", clientSecret: "fixture-private-client" };
const token = "fixture-private-access-token";
const refreshToken = "fixture-private-refresh";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const userInfo = "https://openidconnect.googleapis.com/v1/userinfo";
const primary = "https://www.googleapis.com/calendar/v3/users/me/calendarList/primary?fields=id%2Cprimary%2CaccessRole";
const mcp = "https://calendarmcp.googleapis.com/mcp/v1";
const readMcp = "https://calendarmcp.googleapis.com/mcp/v1self";
const owner = { id: calendarId, primary: true, accessRole: "owner" };
const signedIn = { email: actor, email_verified: true, sub: subject };
const allowed = () => true;
const state = '{"elicitationId":"fixture","requestBinding":"provider-opaque"}';
const event = { calendarId, actor, subject, summary: "Fixture Calendar hold", start: "2027-05-01", end: "2027-05-02", allDay: true,
  timeZone: "America/Los_Angeles", attendees: [], notificationLevel: "NONE", useDefaultReminders: false };
const saved = { id: "provider-event", status: "confirmed", eventType: "DEFAULT", summary: event.summary,
  htmlLink: "https://calendar.google.com/calendar/event?eid=fixture", visibility: "private", organizer: { email: calendarId, self: true },
  creator: { email: actor }, start: { date: event.start }, end: { date: event.end }, useDefaultReminders: false,
  guestPermissions: { guestsCanInviteOthers: false, guestsCanModify: false, guestsCanSeeGuests: false } };

function challenge() {
  return { resultType: "input_required", requestState: state, inputRequests: { approval_choice: { method: "elicitation/create", params: {
    mode: "form", message: "Review the calendar and date in Google Calendar.", requestedSchema: { type: "object", required: ["approval_choice"],
      properties: { approval_choice: { title: "Create the event?", type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } },
    },
  } } } };
}

function fixture(t, { designate = true, read = false } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "agent-calendar-mcp-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  if (designate) saveGoogleDesignation(dataDir, actor);
  const requests = [];
  const scopes = read ? calendarMcpReadScopes : calendarMcpScopes;
  const toolEndpoint = read ? readMcp : mcp;
  let callback;
  let browser;
  let override;
  let at = 500_000;

  function callbackServer(_options, handler) {
    callback = url => {
      let status;
      handler({ method: "GET", headers: { host: url.host }, url: url.pathname + url.search }, {
        writeHead(value, headers) { status = value; assert.equal(headers["Cache-Control"], "no-store"); },
        end(_message, done) { done?.(); },
      });
      return status;
    };
    return { once() {}, listen(port, host, ready) { assert.equal(port, 0); assert.equal(host, "127.0.0.1"); ready(); },
      address() { return { port: 39422 }; }, close() {}, closeAllConnections() {} };
  }

  function fetcher(input, options) {
    const url = String(input);
    requests.push({ url, method: options.method, ...(url === toolEndpoint ? { rpc: JSON.parse(options.body) } : {}) });
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    const replacement = override?.(url, options, requests.at(-1).rpc);
    if (replacement) return replacement;
    if (url === tokenEndpoint) {
      assert.equal(options.method, "POST");
      assert.equal(options.body.get("client_id"), client.clientId);
      assert.equal(options.body.get("client_secret"), client.clientSecret);
      const grant = { access_token: token, token_type: "Bearer", expires_in: 3600, scope: scopes };
      if (options.body.get("grant_type") === "authorization_code") {
        assert.equal(options.body.get("redirect_uri"), browser.searchParams.get("redirect_uri"));
        assert.equal(options.body.get("code"), "fixture-code");
        assert.equal(createHash("sha256").update(options.body.get("code_verifier")).digest("base64url"), browser.searchParams.get("code_challenge"));
        return Response.json({ ...grant, refresh_token: refreshToken });
      }
      assert.equal(options.body.get("grant_type"), "refresh_token");
      assert.equal(options.body.get("refresh_token"), refreshToken);
      return Response.json(grant);
    }
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    if (url === userInfo) return Response.json(signedIn);
    if (url === primary) return Response.json(owner);
    assert.equal(url, toolEndpoint);
    assert.equal(options.method, "POST");
    assert.equal(options.headers["MCP-Protocol-Version"], "2026-07-28");
    const { rpc } = requests.at(-1);
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", structuredContent: saved } });
  }

  const makeAccount = read ? createCalendarMcpReadAccount : createCalendarMcpAccount;
  const account = makeAccount({ dataDir, fetcher, callbackServer, now: () => at });
  function login(overrides = {}) {
    return account.login({ ...client, agentEnabled: true, standardTier: true, openBrowser(address) {
      browser = new URL(address);
      assert.equal(browser.origin + browser.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
      assert.equal(browser.searchParams.get("scope"), scopes);
      assert.equal(browser.searchParams.get("login_hint"), actor);
      assert.equal(browser.searchParams.get("code_challenge_method"), "S256");
      const redirect = new URL(browser.searchParams.get("redirect_uri"));
      redirect.search = new URLSearchParams({ state: "wrong", code: "fixture-code" });
      assert.equal(callback(redirect), 400);
      redirect.searchParams.set("state", browser.searchParams.get("state"));
      assert.equal(callback(redirect), 200);
    }, ...overrides });
  }

  return { dataDir, path: join(dataDir, read ? ".calendar-mcp-read-credentials.json" : ".calendar-mcp-write-credentials.json"), account, login, requests, fetcher,
    advance(ms) { at += ms; }, use(fn) { override = fn; } };
}

async function start(f, options = {}) {
  const { bindingId } = f.account.status();
  const { transport } = await f.account.prepareTransport(bindingId, { authorize: allowed, ...options });
  const writer = createCalendarMcpWriter({ transport });
  return writer.start({ ...event, bindingId }, { authorize: allowed, begin: allowed, signal: options.signal });
}

const approvedWindow = { calendarId, timeMin: "2027-05-01T07:00:00Z", timeMax: "2027-05-02T07:00:00Z" };
const readToolReply = (rpc, structuredContent) => Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", structuredContent } });

test("Calendar MCP read uses a separate narrow authorization and only returns checked event titles and times", async t => {
  const f = fixture(t, { read: true });
  const otherPaths = [".calendar-mcp-write-credentials.json", ".google-calendar-credentials.json"].map(name => join(f.dataDir, name));
  for (const path of otherPaths) writeFileSync(path, "untouched fixture", { mode: 0o600 });
  f.use(url => url === primary && Response.json({ ...owner, primary: false }));
  await assert.rejects(f.login(), { code: "calendar_identity" });
  f.use(undefined);
  const status = await f.login();
  assert.deepEqual(status, { status: "connected", calendarId, bindingId: status.bindingId });
  assert.equal(JSON.parse(readFileSync(f.path, "utf8")).scopes, calendarMcpReadScopes);
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  const inWindow = { summary: "<fixture>\u202e agenda", start: { dateTime: "2027-05-01T11:00:00-07:00" }, end: { dateTime: "2027-05-01T11:30:00-07:00" },
    description: "private-description", attendees: [{ email: "private-guest@example.invalid" }], id: "private-event-id" };
  const allDay = { summary: "Fixture all day", start: { date: "2027-05-01" }, end: { date: "2027-05-02" } };
  f.use((url, _options, rpc) => url === readMcp && readToolReply(rpc, { accessRole: "owner", timeZone: "America/Los_Angeles", nextPageToken: "private-page",
    events: [allDay, inWindow, { ...inWindow, status: "cancelled" },
      { ...inWindow, start: { dateTime: "2027-05-02T07:00:00Z" }, end: { dateTime: "2027-05-02T07:10:00Z" } },
      { ...allDay, start: { date: "2027-05-02" }, end: { date: "2027-05-03" } }] }));
  const reader = createCalendarMcpReader({ fetcher: f.fetcher, prepareRead: f.account.prepareRead });
  const result = await reader.read({ ...approvedWindow, bindingId: status.bindingId, authorize: allowed });
  const rpc = f.requests.at(-1).rpc;
  assert.equal(rpc.params.name, "list_events");
  assert.deepEqual(rpc.params._meta["io.modelcontextprotocol/clientCapabilities"], {});
  assert.deepEqual(rpc.params.arguments, { calendarId, startTime: "2027-05-01T07:00:00", endTime: "2027-05-02T07:00:00", timeZone: "UTC", orderBy: "startTime", pageSize: 10,
    eventType: ["DEFAULT", "OUT_OF_OFFICE", "FOCUS_TIME", "FROM_GMAIL", "WORKING_LOCATION", "BIRTHDAY"] });
  assert.deepEqual(f.requests.slice(-3).map(request => request.url), [tokenEndpoint, userInfo, readMcp]);
  assert.deepEqual(result.events, [{ title: "Fixture all day", start: "2027-05-01", end: "2027-05-02", allDay: true },
    { title: "<fixture>  agenda", start: "2027-05-01T18:00:00.000Z", end: "2027-05-01T18:30:00.000Z", allDay: false }]);
  assert.deepEqual(result.coverage, { pageSize: 10, hasMore: true, recurrence: "not-expanded" });
  assert.equal(result.truncated, true);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  for (const path of otherPaths) assert.equal(readFileSync(path, "utf8"), "untouched fixture");
});

test("Calendar MCP reads fail closed on wrong scope, identity, unsolicited confirmation, revocation and expired OAuth", async t => {
  const f = fixture(t, { read: true });
  const { bindingId } = await f.login();
  const reader = createCalendarMcpReader({ fetcher: f.fetcher, prepareRead: f.account.prepareRead });
  const input = { ...approvedWindow, bindingId, authorize: allowed };
  f.requests.length = 0;
  await assert.rejects(reader.read({ ...input, authorize: () => false }), { code: "calendar_scope" });
  await assert.rejects(reader.read({ ...input, bindingId: "b".repeat(48) }), { code: "calendar_scope" });
  assert.deepEqual(f.requests, []);
  f.use(url => url === userInfo && Response.json({ ...signedIn, sub: "other-account-subject" }));
  await assert.rejects(reader.read(input), { code: "calendar_identity" });
  assert.equal(f.requests.some(request => request.url === readMcp), false);
  f.use((url, _options, rpc) => url === readMcp && Response.json({ jsonrpc: "2.0", id: rpc.id, result: challenge() }));
  await assert.rejects(reader.read(input), { code: "calendar_unavailable" });
  assert.equal(f.requests.filter(request => request.url === readMcp).length, 1);
  f.use((url, _options, rpc) => url === readMcp && readToolReply(rpc, { accessRole: "reader", events: [] }));
  await assert.rejects(reader.read(input), { code: "calendar_unavailable" });
  let allowedRead = true;
  f.use((url, _options, rpc) => {
    if (url !== readMcp) return;
    allowedRead = false;
    return readToolReply(rpc, { accessRole: "owner", events: [saved] });
  });
  await assert.rejects(reader.read({ ...input, authorize: () => allowedRead }), { code: "calendar_scope" });
  f.use(url => url === tokenEndpoint && Response.json({ error: "invalid_grant" }, { status: 400 }));
  await assert.rejects(reader.read(input), { code: "calendar_mcp_read_reconnect" });
  assert.deepEqual(f.account.status(), { status: "calendar_mcp_read_reconnect" });
  assert.equal(f.account.disconnect(), true);
  f.use(undefined);
  const relinked = await f.login();
  assert.notEqual(relinked.bindingId, bindingId);
  await assert.rejects(reader.read(input), { code: "calendar_scope" });
});

test("Calendar MCP owner login uses exact scopes, verified identity, primary resource and private local storage", async t => {
  const f = fixture(t, { designate: false });
  await assert.rejects(f.login(), { code: "calendar_mcp_designation" });
  saveGoogleDesignation(f.dataDir, actor);
  for (const overrides of [{ standardTier: false }, { agentEnabled: false }]) await assert.rejects(f.login(overrides), { code: "calendar_mcp_policy" });
  assert.deepEqual(f.requests, []);
  f.use(url => url === primary && Response.json({ ...owner, primary: false }));
  await assert.rejects(f.login(), { code: "calendar_mcp_identity" });
  assert.deepEqual(f.account.status(), { status: "calendar_mcp_setup" });
  f.use(url => url === userInfo && Response.json({ ...signedIn, email_verified: false }));
  await assert.rejects(f.login(), { code: "calendar_mcp_identity" });
  f.use(undefined);
  const account = await f.login();
  assert.deepEqual(account, { status: "connected", actor, subject, calendarId, bindingId: account.bindingId });
  assert.match(account.bindingId, /^[a-f0-9]{48}$/);
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  assert.equal(readFileSync(f.path, "utf8").includes(token), false);
  assert.deepEqual(f.requests.map(row => row.url).slice(-3), [tokenEndpoint, userInfo, primary]);
  await assert.rejects(f.login(), { code: "calendar_mcp_connected" });
});

test("Calendar MCP provider confirmation works with a new worker and the identical one-time request", async t => {
  const f = fixture(t);
  await f.login();
  f.requests.length = 0;
  f.use((url, options, rpc) => {
    if (url !== mcp) return;
    assert.equal(options.headers["MCP-Protocol-Version"], "2026-07-28");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.deepEqual(rpc.params._meta["io.modelcontextprotocol/clientCapabilities"], { elicitation: { form: {} } });
    const payload = { jsonrpc: "2.0", id: rpc.id, result: rpc.params.requestState ? { resultType: "complete", structuredContent: saved } : challenge() };
    return new Response(`: keep-alive\r\n\r\nevent: message\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`, {
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
  });
  const first = new AbortController();
  const pending = await start(f, { signal: first.signal });
  assert.equal(pending.status, "approval_required");
  first.abort();
  const result = await pending.confirm({ decision: "ALLOW_ONCE", authorize: allowed, begin: allowed, signal: new AbortController().signal });
  assert.equal(result.receipt.eventId, saved.id);
  assert.deepEqual(f.requests.map(row => row.url), [tokenEndpoint, userInfo, primary, mcp, userInfo, primary, mcp]);
  const tools = f.requests.filter(row => row.rpc).map(row => row.rpc);
  assert.equal(tools[0].method, "tools/call");
  assert.equal(tools[0].params.name, "create_event");
  assert.equal(tools[0].params.arguments.calendarId, calendarId);
  assert.equal(tools[0].params.arguments.notificationLevel, "NONE");
  assert.deepEqual(tools[1].params.arguments, tools[0].params.arguments);
  assert.equal(tools[1].params.requestState, state);
  assert.deepEqual(tools[1].params.inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
  await assert.rejects(pending.confirm({ decision: "ALLOW_ONCE", authorize: allowed, begin: allowed }), { code: "calendar_mcp_approval_required" });
  assert.equal(f.requests.filter(row => row.rpc).length, 2);
});

test("Calendar MCP stops on relink, durable revocation, wrong subject, and changed primary calendar", async t => {
  const f = fixture(t);
  const { bindingId } = await f.login();
  await assert.rejects(f.account.prepareTransport(bindingId, { authorize: () => false }), { code: "calendar_mcp_scope" });
  f.use(url => url === userInfo && Response.json({ ...signedIn, sub: "another-subject" }));
  await assert.rejects(start(f), { code: "calendar_mcp_identity" });
  f.use(url => url === primary && Response.json({ ...owner, id: "another@example.invalid" }));
  await assert.rejects(start(f), { code: "calendar_mcp_identity" });
  assert.equal(f.requests.some(row => row.url === mcp), false);
  let allowedByOwner = true;
  f.use((url, _options, rpc) => url === mcp && Response.json({ jsonrpc: "2.0", id: rpc.id, result: challenge() }));
  const revoked = await start(f, { authorize: () => allowedByOwner });
  allowedByOwner = false;
  await assert.rejects(revoked.confirm({ authorize: allowed, begin: allowed, decision: "ALLOW_ONCE" }), { code: "calendar_mcp_identity" });
  const relinking = await start(f);
  f.account.disconnect();
  assert.notEqual((await f.login()).bindingId, bindingId);
  await assert.rejects(relinking.confirm({ authorize: allowed, begin: allowed, decision: "ALLOW_ONCE" }), { code: "calendar_mcp_identity" });
  assert.equal(f.requests.filter(row => row.url === mcp).length, 2);
});

test("Calendar MCP rejects wider refresh scopes and remembers an expired authorization separately from reads", async t => {
  const f = fixture(t);
  const legacyFile = join(f.dataDir, ".google-calendar-credentials.json");
  writeFileSync(legacyFile, "fixture legacy read file\n", { mode: 0o600 });
  const { bindingId } = await f.login();
  f.use(url => url === tokenEndpoint && Response.json({ access_token: token, token_type: "Bearer", expires_in: 3600,
    scope: `${calendarMcpScopes} https://www.googleapis.com/auth/calendar` }));
  await assert.rejects(f.account.prepareTransport(bindingId, { authorize: allowed }), { code: "calendar_mcp_policy" });
  f.use(url => url === tokenEndpoint && Response.json({ error: "invalid_grant", error_description: "private provider detail" }, { status: 400 }));
  await assert.rejects(f.account.prepareTransport(bindingId, { authorize: allowed }), error => error.code === "calendar_mcp_reconnect" &&
    !error.message.includes("private provider detail"));
  const restarted = createCalendarMcpAccount({ dataDir: f.dataDir, fetcher: () => assert.fail("The expired connection cannot refresh again") });
  assert.deepEqual(restarted.status(), { status: "calendar_mcp_reconnect" });
  await assert.rejects(restarted.prepareTransport(bindingId, { authorize: allowed }), { code: "calendar_mcp_reconnect" });
  assert.equal(restarted.disconnect(), true);
  assert.equal(readFileSync(legacyFile, "utf8"), "fixture legacy read file\n");
});

test("Calendar MCP takes no second dispatch on bad wire receipt, redirect, or oversized response", async t => {
  const f = fixture(t);
  await f.login();
  for (const response of [
    (_rpc) => Response.redirect("https://example.invalid/not-calendar"),
    (rpc) => Response.json({ jsonrpc: "2.0", id: `${rpc.id}-different`, result: { resultType: "complete", structuredContent: saved } }),
    (rpc) => Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", structuredContent: { text: "a".repeat(65_537) } } }),
  ]) {
    f.requests.length = 0;
    f.use((url, _options, rpc) => url === mcp && response(rpc));
    await assert.rejects(start(f), { code: "calendar_mcp_unknown" });
    assert.equal(f.requests.filter(row => row.url === mcp).length, 1);
  }
});

test("Calendar MCP transport rejects changed continuation arguments even after a fresh ownership check", async t => {
  const f = fixture(t);
  const { bindingId } = await f.login();
  const { transport } = await f.account.prepareTransport(bindingId, { authorize: allowed });
  const expected = { bindingId, actor, subject, calendarId };
  const args = { calendarId, summary: event.summary };
  const request = { name: "create_event", arguments: args };
  f.use((url, _options, rpc) => url === mcp && Response.json({ jsonrpc: "2.0", id: rpc.id, result: challenge() }));
  const proof = await transport.verify(expected);
  await transport.call({ bindingId, credentialVersion: proof.credentialVersion, params: request });
  await transport.verify(expected);
  await assert.rejects(transport.call({ bindingId, credentialVersion: proof.credentialVersion, params: {
    ...request, arguments: { ...args, summary: "different event" }, requestState: state,
    inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
  } }), /usable verification/);
  assert.equal(f.requests.filter(row => row.url === mcp).length, 1);
});

test("Calendar MCP owner CLI needs a TTY to link or remove and keeps local status free of private values", async t => {
  const f = fixture(t);
  const { bindingId } = await f.login();
  const script = fileURLToPath(new URL("../scripts/calendar-write-account.mjs", import.meta.url));
  const opts = { env: { AGENT_DATA_DIR: f.dataDir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
  for (const command of ["login", "disconnect"]) {
    const outcome = spawnSync(process.execPath, [script, command], opts);
    assert.equal(outcome.status, 2);
    assert.match(outcome.stderr, /interactive Mac terminal/);
  }
  const result = spawnSync(process.execPath, [script, "status"], opts);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Local Calendar create authorization/);
  for (const value of [actor, calendarId, subject, bindingId, refreshToken, token, client.clientSecret]) assert.equal(result.stdout.includes(value), false);
});
