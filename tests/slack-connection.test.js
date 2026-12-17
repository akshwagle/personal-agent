import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSlackReader, slackChannelDirectoryCursor, slackChannelId, slackRange, slackScope } from "../src/slack-connection.js";
import { createConnections, standingReadTarget } from "../src/connections.js";

const token = "xoxb-fixture-00000000000000000000";
const identity = { teamId: "T12345678", channelId: "C12345678" };
const range = { timeMin: "2026-12-04T10:00:00.000Z", timeMax: "2026-12-04T11:00:00.000Z" };
const publicChannel = { id: identity.channelId, context_team_id: identity.teamId, name: "agent-fixture",
  is_channel: true, is_member: true, is_private: false, is_archived: false, is_shared: false, is_ext_shared: false };
const bot = { team_id: identity.teamId, bot_id: "B12345678", is_enterprise_install: false };
const workspaceFile = ".slack-reader-credentials-" + identity.teamId + ".json";

function fixture(t, reply) {
  const directory = mkdtempSync(join(tmpdir(), "slack-reader-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests = [];
  const response = (data, headers = {}, status = 200) => new Response(JSON.stringify(data), { status, headers: {
    "Content-Type": "application/json", "X-OAuth-Scopes": "channels:read,channels:history", ...headers,
  } });
  let override = reply;
  const slack = createSlackReader({ dataDir: directory, now: () => Date.parse(range.timeMax), async fetcher(url, options) {
    const request = { path: url.pathname, params: Object.fromEntries(options.body) };
    requests.push(request);
    assert.equal(url.origin, "https://slack.com");
    assert.equal(url.search, "");
    assert.equal(options.redirect, "error");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer " + token);
    const result = await override?.(request, response);
    if (result) return result;
    if (request.path === "/api/auth.test") return response({ ok: true, ...bot });
    if (request.path === "/api/conversations.info") return response({ ok: true, channel: publicChannel });
    if (request.path === "/api/conversations.history") return response({ ok: true, messages: [] });
    assert.fail("Unexpected Slack method");
  } });
  return { directory, requests, slack, replace(fn) { override = fn; } };
}

test("the installed bot is bound to one channel and reads at most one scoped history page", async t => {
  const f = fixture(t, ({ path, params }, response) => {
    if (path !== "/api/conversations.history") return;
    const first = Date.parse(range.timeMin) / 1000;
    const end = Date.parse(range.timeMax) / 1000;
    assert.deepEqual(params, { channel: identity.channelId, oldest: first + ".000000", latest: (end - 1) + ".999999", inclusive: "true", limit: "15" });
    return response({ ok: true, has_more: true, response_metadata: { next_cursor: "fixture-private-cursor" }, messages: [
      { type: "message", ts: end + ".000000", text: "Out of range" },
      { type: "message", ts: (first + 1) + ".123456", text: "A harmless note with " + token, files: [{ url_private: "private attachment" }] },
      { type: "message", ts: first + ".000000", text: "Exactly at start", user: "fixture-person" },
      { type: "message", subtype: "channel_join", ts: first + ".000001", text: "Ignored system event" },
      { type: "message", ts: (first - 1) + ".999999", text: "Out of range" },
    ] });
  });
  assert.deepEqual(f.slack.status(), { status: "slack_setup" });
  const link = await f.slack.connect({ token, ...identity });
  assert.equal(link.channelName, publicChannel.name);
  assert.equal(link.status, "connected");
  assert.equal("token" in link, false);
  const credentials = join(f.directory, workspaceFile);
  assert.equal(statSync(credentials).mode & 0o777, 0o600);
  const reopened = createSlackReader({ dataDir: f.directory });
  assert.deepEqual(reopened.status(), link);
  assert.equal(JSON.stringify(link).includes(token), false);
  await assert.rejects(f.slack.connect({ token, ...identity }), { code: "slack_connected" });
  const plan = { ...identity, ...range, bindingId: link.bindingId };
  let authorizations = 0;
  const result = await f.slack.read({ ...plan, authorize(approved) {
    authorizations++;
    assert.equal(slackScope(approved), slackScope(plan));
  } });
  assert.equal(authorizations, 4);
  assert.deepEqual(result.messages.map(item => item.text), ["A harmless note with [redacted]", "Exactly at start"]);
  assert.equal(result.truncated, true);
  assert.doesNotMatch(JSON.stringify(result), /private-cursor|private attachment|fixture-person|Out of range|Ignored system event|xoxb-/);
  assert.deepEqual(f.requests.map(row => row.path), ["/api/auth.test", "/api/conversations.info", "/api/auth.test", "/api/conversations.info", "/api/conversations.history"]);
});

test("Slack standing setup verifies the exact workspace and channel without reading history", async t => {
  const f = fixture(t);
  const { bindingId } = await f.slack.connect({ token, ...identity });
  const connections = createConnections({ slack: f.slack });
  const selection = { source: "slack", bindingId, query: `https://app.slack.com/client/${identity.teamId}/${identity.channelId}` };
  assert.deepEqual(connections.standingTargetSelection(selection), identity);
  assert.equal(connections.standingTargetSelection({ ...selection, query: "https://app.slack.com/client/T87654321/C12345678" }), null);
  assert.equal(connections.standingTargetSelection({ ...selection, query: "C87654321" }), null);
  f.requests.length = 0;
  const target = await connections.resolveStandingTarget(selection);
  assert.deepEqual(target, identity);
  assert.deepEqual(f.requests.map(item => item.path), ["/api/auth.test", "/api/conversations.info"]);
  const standingRead = { source: "slack", bindingId, target, generation: "fixture" };
  const raw = { service: "slack", bindingId, ...range, query: selection.query };
  const { input } = connections.approve(raw, { standingRead });
  assert.deepEqual(standingReadTarget(input), target);
  assert.throws(() => connections.approve({ ...raw, query: "C87654321" }, { standingRead }), /standing channel/);
  assert.throws(() => connections.approve({ ...raw, timeMax: "2026-12-20T11:00:00Z" }, { standingRead }), /valid date window/);
  f.replace(({ path }, response) => path === "/api/conversations.info" && response({ ok: true, channel: { ...publicChannel, context_team_id: "T87654321" } }));
  await assert.rejects(connections.resolveStandingTarget(selection), { code: "slack_link" });
  await assert.rejects(connections.read(input, undefined, () => true), { code: "slack_link" });
  assert.equal(f.requests.some(item => item.path === "/api/conversations.history"), false);
  f.replace(({ path }, response) => {
    if (path !== "/api/conversations.history") return;
    const row = { type: "message", ts: Date.parse(range.timeMin) / 1000 + ".000000", text: "exact scoped row" };
    return response({ ok: true, messages: [{ ...row, channel: identity.channelId }, { ...row, channel: "C87654321", text: "other channel fixture" }] });
  });
  const result = await connections.read(input, undefined, () => true);
  assert.match(result.text, /exact scoped row/);
  assert.doesNotMatch(result.text, /other channel fixture/);
});

test("linking rejects wider token scopes, a different workspace, and private or shared channels", async t => {
  const f = fixture(t);
  for (const reply of [
    (request, response) => request.path === "/api/auth.test" && response({ ok: true, ...bot }, { "X-OAuth-Scopes": "channels:read,channels:history,chat:write" }),
    (request, response) => request.path === "/api/auth.test" && response({ ok: true, ...bot, team_id: "T87654321" }),
    (request, response) => request.path === "/api/conversations.info" && response({ ok: true, channel: { ...publicChannel, is_private: true } }),
    (request, response) => request.path === "/api/conversations.info" && response({ ok: true, channel: { ...publicChannel, is_shared: true } }),
    (request, response) => request.path === "/api/conversations.info" && response({ ok: true, channel: { ...publicChannel, is_member: false } }),
    (request, response) => request.path === "/api/conversations.info" && response({ ok: true, channel: { ...publicChannel, context_team_id: "T87654321" } }),
  ]) {
    f.replace(reply);
    await assert.rejects(f.slack.connect({ token, ...identity }), { code: "slack_link" });
    assert.equal(f.slack.status().status, "slack_setup");
  }
  const previous = f.requests.length;
  await assert.rejects(f.slack.connect({ ...identity, token: "xoxp-fixture-user-token" }), { code: "slack_link" });
  await assert.rejects(f.slack.connect({ ...identity, token, channelId: "D12345678" }), { code: "slack_link" });
  assert.equal(f.requests.length, previous);
});

test("Slack's channel shape without is_member uses a bounded membership check before linking", async t => {
  const appUser = "U12345678";
  const channel = { ...publicChannel };
  delete channel.is_member;
  const f = fixture(t);
  function replies(include) {
    return ({ path, params }, response) => {
      if (path === "/api/auth.test") return response({ ok: true, ...bot, user_id: appUser });
      if (path === "/api/conversations.info") return response({ ok: true, channel });
      if (path !== "/api/conversations.members") return;
      assert.equal(params.channel, identity.channelId);
      assert.equal(params.limit, "200");
      return params.cursor ? response({ ok: true, members: include ? [appUser] : [] })
        : response({ ok: true, members: ["U87654321"], response_metadata: { next_cursor: "c2Vjb25k" } });
    };
  }
  f.replace(replies(false));
  await assert.rejects(f.slack.connect({ token, ...identity }), { code: "slack_link" });
  f.replace(replies(true));
  const link = await f.slack.connect({ token, ...identity });
  assert.equal(link.status, "connected");
  assert.equal(f.requests.filter(row => row.path === "/api/conversations.members").length, 4);
  assert.equal(f.requests.some(row => row.path === "/api/conversations.history"), false);
});

test("rechecks grants, workspace, channel membership and account disconnect around network reads", async t => {
  const f = fixture(t);
  const link = await f.slack.connect({ token, ...identity });
  const approved = { ...identity, ...range, bindingId: link.bindingId };
  for (const input of [{ ...approved, bindingId: "a".repeat(48) }, { ...approved, channelId: "C87654321" }]) {
    await assert.rejects(f.slack.read({ ...input, authorize() {} }), { code: "slack_scope" });
  }
  await assert.rejects(f.slack.read({ ...approved, authorize: () => false }), { code: "slack_scope" });
  assert.equal(f.requests.length, 2);

  let granted = true;
  f.replace(({ path }, response) => {
    if (path !== "/api/conversations.info") return;
    granted = false;
    return response({ ok: true, channel: publicChannel });
  });
  await assert.rejects(f.slack.read({ ...approved, authorize: () => granted }), { code: "slack_scope" });
  assert.equal(f.requests.some(row => row.path === "/api/conversations.history"), false);
  f.replace(({ path }, response) => path === "/api/conversations.info" && response({ ok: true, channel: { ...publicChannel, is_ext_shared: true } }));
  await assert.rejects(f.slack.read({ ...approved, authorize() {} }), { code: "slack_link" });
  f.replace(({ path }, response) => path === "/api/conversations.history" && response({ ok: false, error: "ratelimited" }, {}, 429));
  await assert.rejects(f.slack.read({ ...approved, authorize() {} }), { code: "slack_quota" });
  const stop = new AbortController();
  f.replace(({ path }, response) => {
    if (path !== "/api/conversations.history") return;
    stop.abort();
    return response({ ok: true, messages: [] });
  });
  await assert.rejects(f.slack.read({ ...approved, authorize() {}, signal: stop.signal }), { code: "slack_cancelled" });
  f.slack.disconnect();
  assert.equal(f.slack.status().status, "slack_setup");
  f.replace(undefined);
  const fresh = await f.slack.connect({ token, ...identity });
  assert.notEqual(fresh.bindingId, link.bindingId);
  await assert.rejects(f.slack.read({ ...approved, authorize() {} }), { code: "slack_scope" });
});

test("a malformed, linked or broadly readable token file cannot be used", async t => {
  const f = fixture(t);
  const path = join(f.directory, workspaceFile);
  const fixturePath = join(f.directory, "local-fixture");
  writeFileSync(fixturePath, "{}", { mode: 0o600 });
  symlinkSync(fixturePath, path);
  assert.equal(f.slack.status().status, "slack_link");
  unlinkSync(path);
  await f.slack.connect({ token, ...identity });
  chmodSync(path, 0o644);
  assert.equal(f.slack.status().status, "slack_link");
  assert.equal(f.requests.length, 2);
});

test("legacy and new Slack workspaces stay separated across reads, restart and unlink", async t => {
  const directory = mkdtempSync(join(tmpdir(), "slack-reader-workspaces-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const legacyPath = join(directory, ".slack-reader-credentials.json");
  const legacyBinding = "a".repeat(48);
  writeFileSync(legacyPath, JSON.stringify({ version: 1, bindingId: legacyBinding, token, ...identity,
    channelName: publicChannel.name, botId: bot.bot_id }), { mode: 0o600 });
  const alternate = { teamId: "T87654321", channelId: "C87654321", workspaceLabel: "other-fixture.slack.com" };
  const otherToken = "xoxb-fixture-99999999999999999999";
  const requests = [];
  let otherWorkspaceHost = alternate.workspaceLabel;
  const fetcher = async (url, options) => {
    const second = options.headers.Authorization === "Bearer " + otherToken;
    assert.equal(options.headers.Authorization, "Bearer " + (second ? otherToken : token));
    const expected = second ? alternate : identity;
    requests.push({ teamId: expected.teamId, path: url.pathname });
    const session = { ok: true, team_id: expected.teamId, bot_id: second ? "B87654321" : bot.bot_id,
      url: "https://" + (second ? otherWorkspaceHost : "legacy-fixture.slack.com") + "/" };
    let data = session;
    if (url.pathname !== "/api/auth.test") {
      assert.equal(options.body.get("channel"), expected.channelId);
      data = url.pathname === "/api/conversations.info" ? { ok: true, channel: { ...publicChannel,
        id: expected.channelId, context_team_id: expected.teamId, name: second ? "other-fixture" : publicChannel.name } }
        : { ok: true, messages: [{ type: "message", ts: (Date.parse(range.timeMin) / 1000) + ".000000", text: expected.teamId }] };
    }
    return new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json", "X-OAuth-Scopes": "channels:read,channels:history" } });
  };
  let slack = createSlackReader({ dataDir: directory, fetcher });
  assert.equal(slack.status().bindingId, legacyBinding);
  const other = await slack.connect({ ...alternate, token: otherToken });
  assert.equal(other.workspaceLabel, alternate.workspaceLabel);
  assert.equal(statSync(join(directory, ".slack-reader-credentials-" + alternate.teamId + ".json")).mode & 0o777, 0o600);
  slack = createSlackReader({ dataDir: directory, fetcher });
  assert.deepEqual(slack.list().map(row => row.bindingId), [legacyBinding, other.bindingId]);
  assert.doesNotMatch(JSON.stringify(slack.list()), /xoxb-/);
  assert.deepEqual(slack.status(other.bindingId), other);
  const otherRead = { ...alternate, ...range, bindingId: other.bindingId, authorize() {} };
  const firstRead = { ...identity, ...range, bindingId: legacyBinding, authorize() {} };
  const count = requests.length;
  await assert.rejects(slack.read({ ...firstRead, bindingId: other.bindingId }), { code: "slack_scope" });
  assert.equal(requests.length, count);
  await assert.rejects(slack.connect({ ...alternate, token: otherToken, channelId: "C99999999" }), { code: "slack_connected" });
  assert.equal(requests.length, count);
  assert.equal((await slack.read(firstRead)).messages[0].text, identity.teamId);
  assert.equal((await slack.read(otherRead)).messages[0].text, alternate.teamId);
  otherWorkspaceHost = "renamed-fixture.slack.com";
  await assert.rejects(slack.read(otherRead), { code: "slack_link" });
  otherWorkspaceHost = alternate.workspaceLabel;
  assert.throws(() => slack.disconnect(), { code: "slack_select" });
  assert.equal(slack.disconnect(other.bindingId), true);
  assert.equal(slack.status(other.bindingId).status, "slack_setup");
  assert.equal((await slack.read(firstRead)).messages[0].text, identity.teamId);
  const replacement = await slack.connect({ ...alternate, token: otherToken });
  assert.notEqual(replacement.bindingId, other.bindingId);
  await assert.rejects(slack.read(otherRead), { code: "slack_scope" });
  assert.equal(slack.disconnect(legacyBinding), true);
  assert.deepEqual(slack.list(), [replacement]);
});

test("an expected workspace hostname must match the authorized Slack workspace", async t => {
  const f = fixture(t, ({ path }, response) => path === "/api/auth.test" &&
    response({ ok: true, ...bot, url: "https://different-fixture.slack.com/" }));
  await assert.rejects(f.slack.connect({ token, ...identity, workspaceLabel: "chosen-fixture.slack.com" }), { code: "slack_link" });
  assert.deepEqual(f.slack.list(), []);
  assert.deepEqual(f.requests.map(({ path }) => path), ["/api/auth.test"]);
});

test("workspace user reads keep the exact channel and date window and reject non-channel or foreign responses", async t => {
  const directory = mkdtempSync(join(tmpdir(), "slack-reader-user-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const workspaceLabel = "workspace-fixture.slack.com";
  const teamId = "T22222222";
  const userId = "U22222222";
  const userToken = "xoxp-fixture-22222222222222222222";
  const requests = [];
  const first = Date.parse(range.timeMin) / 1000;
  let auth = { team_id: teamId, user_id: userId, url: "https://" + workspaceLabel + "/" };
  let scopes = "identify,channels:read,channels:history,groups:read,groups:history";
  let channel = { context_team_id: teamId, name: "fixture-public", is_channel: true, is_group: false, is_private: false,
    is_im: false, is_mpim: false, is_member: false };
  const fetcher = async (url, options) => {
    const method = url.pathname;
    assert.equal(url.origin, "https://slack.com");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer " + userToken);
    assert.equal(url.href.includes(userToken), false);
    assert.equal(options.method, method === "/api/auth.test" ? "POST" : "GET");
    const params = url.searchParams;
    const channelId = params.get("channel");
    requests.push([method, channelId]);
    let result = { ok: true, ...auth };
    if (method === "/api/conversations.info") result = { ok: true, channel: { id: channelId, ...channel } };
    else if (method === "/api/conversations.members") result = { ok: true, members: [userId] };
    else if (method === "/api/conversations.history") {
      assert.equal(params.get("oldest"), first + ".000000");
      assert.equal(params.get("latest"), (Date.parse(range.timeMax) / 1000 - 1) + ".999999");
      assert.equal(params.get("limit"), "15");
      result = { ok: true, messages: [{ type: "message", ts: first + ".000000", text: "In the selected channel" }] };
    }
    return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json", "X-OAuth-Scopes": scopes } });
  };
  const slack = createSlackReader({ dataDir: directory, fetcher });
  const input = { token: userToken, teamId, workspaceLabel };
  scopes += ",chat:write";
  await assert.rejects(slack.connectWorkspace(input), { code: "slack_link" });
  scopes = "identify,channels:history,groups:history,channels:read,groups:read";
  await assert.rejects(slack.connectWorkspace({ ...input, workspaceLabel: "wrong-fixture.slack.com" }), { code: "slack_link" });
  const linked = await slack.connectWorkspace({ token: userToken, workspaceLabel });
  assert.deepEqual(requests.map(row => row[0]), ["/api/auth.test", "/api/auth.test", "/api/auth.test"]);
  assert.deepEqual(linked, { status: "connected", bindingId: linked.bindingId, teamId, workspaceLabel, allChannels: true });
  assert.deepEqual(slack.list(), [linked]);
  assert.deepEqual(createSlackReader({ dataDir: directory }).status(linked.bindingId), linked);
  assert.doesNotMatch(JSON.stringify(linked), /xoxp-|U22222222/);
  const read = (channelId, options = {}) => slack.read({ teamId, channelId, ...range, bindingId: linked.bindingId,
    allChannels: true, authorize: value => slackScope(value) === slackScope({ teamId, channelId, ...range, allChannels: true }), ...options });
  await assert.rejects(read("D22222222"), { code: "slack_scope" });
  await assert.rejects(read("C22222222", { allChannels: false }), { code: "slack_scope" });
  await assert.rejects(read("C22222222", { teamId: "T33333333" }), { code: "slack_scope" });
  assert.equal(requests.length, 3);
  assert.equal((await read("C22222222")).channelName, "fixture-public", "a user can read a public channel without joining it");
  assert.deepEqual(requests.slice(-3), [["/api/auth.test", null], ["/api/conversations.info", "C22222222"], ["/api/conversations.history", "C22222222"]]);

  channel = { ...channel, is_channel: false, is_group: true, is_private: true, is_member: true, name: "fixture-private" };
  assert.equal((await read("G33333333")).channelName, "fixture-private");
  assert.deepEqual(requests.slice(-3), [["/api/auth.test", null], ["/api/conversations.info", "G33333333"], ["/api/conversations.history", "G33333333"]]);
  delete channel.is_member;
  await read("G33333333");
  assert.deepEqual(requests.slice(-2), [["/api/conversations.members", "G33333333"], ["/api/conversations.history", "G33333333"]]);
  const connections = createConnections({ slack });
  const standing = { source: "slack", bindingId: linked.bindingId, query: `https://${workspaceLabel}/archives/G33333333` };
  assert.deepEqual(await connections.resolveStandingTarget(standing), { teamId, channelId: "G33333333" });
  assert.deepEqual(requests.slice(-3), [["/api/auth.test", null], ["/api/conversations.info", "G33333333"], ["/api/conversations.members", "G33333333"]]);
  const baseline = channel;
  for (const replacement of [{ is_mpim: true }, { is_im: true }, { is_member: false }, { context_team_id: "T33333333" }]) {
    channel = { ...baseline, ...replacement };
    await assert.rejects(read("G33333333"), { code: "slack_link" });
    await assert.rejects(connections.resolveStandingTarget(standing), { code: "slack_link" });
    assert.equal(requests.at(-1)[0], "/api/conversations.info");
  }
  auth = { ...auth, user_id: "U33333333" };
  await assert.rejects(read("C22222222"), { code: "slack_link" });
  assert.equal(requests.at(-1)[0], "/api/auth.test");
});

function directoryFixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "slack-channel-directory-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const workspaces = [
    { workspaceLabel: "picker-fixture.slack.com", teamId: "T22222222", userId: "U22222222", token: "xoxp-fixture-22222222222222222222" },
    { workspaceLabel: "second-fixture.slack.com", teamId: "T33333333", userId: "U33333333", token: "xoxp-fixture-33333333333333333333" },
  ];
  const calls = [];
  let choose = () => undefined;
  const slack = createSlackReader({ dataDir, async fetcher(url, options) {
    const actor = workspaces.find(({ token }) => options.headers.Authorization === "Bearer " + token);
    assert.ok(actor);
    assert.equal(url.origin, "https://slack.com");
    assert.equal(options.redirect, "error");
    assert.equal(url.href.includes(actor.token), false);
    const method = url.pathname.slice(5);
    assert.equal(options.method, method === "auth.test" ? "POST" : "GET");
    const request = { method, team: actor.teamId, params: Object.fromEntries(url.searchParams) };
    calls.push(request);
    const auth = { ok: true, team_id: actor.teamId, user_id: actor.userId, url: "https://" + actor.workspaceLabel + "/" };
    const defaults = method === "auth.test" ? auth : { ok: true, channels: [] };
    const { body, scopes } = await choose(request, defaults) ?? {};
    return new Response(JSON.stringify(body ?? defaults), { headers: {
      "Content-Type": "application/json", "X-OAuth-Scopes": scopes ?? "channels:read,channels:history,groups:read,groups:history",
    } });
  } });
  const link = (index = 0) => slack.connectWorkspace(workspaces[index]);
  const row = (id, fields = {}) => ({ id, name: "fixture-channel", context_team_id: workspaces[0].teamId, is_channel: true,
    is_group: false, is_private: false, is_im: false, is_mpim: false, is_archived: false, topic: { value: "private-topic" }, ...fields });
  return { slack, link, calls, row, workspaces, choose(fn) { choose = fn; } };
}

test("the directory lists one bound page of eligible channel metadata using the saved Slack user", async t => {
  const f = directoryFixture(t);
  const { bindingId } = await f.link();
  const other = await f.link(1);
  const authCalls = f.calls.length;
  const { teamId } = f.workspaces[0];
  const publicRow = f.row("C12345678", { name: "public-channel" });
  const privateRow = f.row("G12345678", { name: "private-channel", is_channel: false, is_group: true, is_private: true, is_member: true });
  const partial = f.row("C34567890", { context_team_id: undefined, name: "provisional-label" });
  const foreignDetail = f.row("C56789012", { context_team_id: undefined, name: "unverified-detail" });
  const unknownMembership = f.row("G55555555", { ...privateRow, id: "G55555555", name: "unverified-member", is_member: undefined });
  const cursor = "dGVhbTpDMDYxRkE1UEI=";
  f.choose(({ method, team, params }) => {
    if (method === "auth.test") return;
    if (method === "conversations.info") {
      const details = {
        [partial.id]: f.row(partial.id, { name: "current-channel-name" }),
        [foreignDetail.id]: f.row(foreignDetail.id, { name: "foreign-detail", context_team_id: f.workspaces[1].teamId }),
        [unknownMembership.id]: { ...unknownMembership, is_member: false },
      };
      assert.deepEqual(Object.keys(params), ["channel"]);
      assert.ok(details[params.channel], "inspect only exact channel IDs with missing list evidence");
      return { body: { ok: true, channel: details[params.channel] } };
    }
    assert.equal(method, "conversations.list");
    assert.deepEqual(params, {
      types: "public_channel,private_channel", exclude_archived: "true", limit: "10", ...(params.cursor ? { cursor } : {}),
    });
    if (team !== teamId) {
      return { body: { ok: true, channels: [publicRow, f.row("C77777777", { context_team_id: team, name: "second-workspace" })] } };
    }
    if (params.cursor) return { body: { ok: true, channels: [], response_metadata: { next_cursor: "" } } };
    return { body: { ok: true, response_metadata: { next_cursor: cursor }, channels: [
      publicRow, privateRow, partial, foreignDetail, unknownMembership, publicRow,
      f.row("C00000001", { is_archived: true }), f.row("D00000002", { is_im: true }),
      f.row("G00000003", { ...privateRow, id: "G00000003", is_mpim: true }),
      f.row("G00000004", { ...privateRow, id: "G00000004", context_team_id: f.workspaces[1].teamId }),
    ] } };
  });
  const first = await f.slack.listChannels({ bindingId });
  assert.deepEqual(first, { bindingId, channels: [
    { id: publicRow.id, name: publicRow.name, visibility: "public" },
    { id: privateRow.id, name: privateRow.name, visibility: "private" },
    { id: partial.id, name: "current-channel-name", visibility: "public" },
  ], cursor });
  assert.deepEqual(f.calls.slice(authCalls).map(({ method }) => method), [
    "auth.test", "conversations.list", "conversations.info", "conversations.info", "conversations.info",
  ]);
  assert.deepEqual(await f.slack.listChannels({ bindingId, cursor }), { bindingId, channels: [], cursor: null });
  assert.deepEqual(await f.slack.listChannels({ bindingId: other.bindingId }), { bindingId: other.bindingId,
    channels: [{ id: "C77777777", name: "second-workspace", visibility: "public" }], cursor: null });

  f.choose(({ method }) => {
    if (method === "conversations.list") return { body: { ok: true, channels: [partial, publicRow] } };
    if (method === "conversations.info") return { body: { ok: false, error: "channel_not_found" } };
  });
  assert.deepEqual(await f.slack.listChannels({ bindingId }), { bindingId,
    channels: [{ id: publicRow.id, name: publicRow.name, visibility: "public" }], cursor: null });
});

test("the directory rejects wrong actors, malformed or looping cursors, and credentials changed during lookup", async t => {
  const f = directoryFixture(t);
  let link = await f.link();
  const lookup = options => f.slack.listChannels({ bindingId: link.bindingId, ...options });
  const count = f.calls.length;
  for (const cursor of ["", "not-a-cursor&limit=999", "a".repeat(513), f.workspaces[0].token, {}]) {
    assert.equal(slackChannelDirectoryCursor(cursor), null);
    await assert.rejects(lookup({ cursor }), { code: "slack_scope" });
  }
  await assert.rejects(lookup({ bindingId: "f".repeat(48) }), { code: "slack_scope" });
  await assert.rejects(lookup({ signal: AbortSignal.abort() }), { code: "slack_cancelled" });
  assert.equal(f.calls.length, count);
  for (const changes of [{ team_id: f.workspaces[1].teamId }, { user_id: f.workspaces[1].userId },
    { url: "https://different-fixture.slack.com/" }, { is_enterprise_install: true }, { bot_id: "B22222222" }]) {
    f.choose((_, defaults) => ({ body: { ...defaults, ...changes } }));
    await assert.rejects(lookup(), { code: "slack_link" });
    assert.equal(f.calls.at(-1).method, "auth.test");
  }
  for (const body of [
    { channels: {} }, { channels: new Array(11).fill(f.row("C00000001")) },
    { channels: [], response_metadata: { next_cursor: "malformed#cursor" } },
    { channels: [], response_metadata: { next_cursor: "same-cursor" } },
  ]) {
    f.choose(({ method }) => method === "conversations.list" ? { body: { ok: true, ...body } } : undefined);
    await assert.rejects(lookup({ cursor: "same-cursor" }), { code: "slack_unavailable" });
  }
  for (const boundary of ["auth.test", "conversations.list", "conversations.info"]) {
    f.choose(({ method }, defaults) => {
      if (method === boundary) assert.equal(f.slack.disconnect(link.bindingId), true);
      if (method === "conversations.list") return { body: { ok: true, channels: [f.row("C34567890", { context_team_id: undefined })] } };
      if (method === "conversations.info") return { body: { ok: true, channel: f.row("C34567890") } };
      return { body: defaults };
    });
    await assert.rejects(lookup(), { code: "slack_setup" });
    assert.equal(f.calls.at(-1).method, boundary);
    f.choose(() => undefined);
    link = await f.link();
  }
  const botFixture = fixture(t);
  const botLink = await botFixture.slack.connect({ token, ...identity });
  await assert.rejects(botFixture.slack.listChannels({ bindingId: botLink.bindingId }), { code: "slack_scope" });
  assert.equal(botFixture.requests.length, 2);
});

test("only raw channel IDs and links within the approved Slack workspace normalize to a channel", () => {
  const workspace = { teamId: "T22222222", workspaceLabel: "workspace-fixture.slack.com" };
  for (const value of ["C22222222", "https://workspace-fixture.slack.com/archives/C22222222",
    "https://workspace-fixture.slack.com/archives/C22222222/p1760000000000000", "https://app.slack.com/client/T22222222/C22222222"]) {
    assert.equal(slackChannelId(value, workspace), "C22222222");
  }
  assert.equal(slackChannelId("G33333333", workspace), "G33333333");
  for (const value of ["D22222222", "#general", "https://other-fixture.slack.com/archives/C22222222",
    "https://app.slack.com/client/T33333333/C22222222", "https://workspace-fixture.slack.com/archives/C22222222?token=example",
    "https://workspace-fixture.slack.com@external.invalid/archives/C22222222"]) {
    assert.equal(slackChannelId(value, workspace), null);
  }
});

test("scope canonicalizes absolute bounds and rejects invalid and oversized ranges", () => {
  assert.equal(slackScope({ ...identity, ...range }), `${identity.teamId} · ${identity.channelId} · ${range.timeMin} to ${range.timeMax}`);
  assert.deepEqual(slackRange({ timeMin: "2026-12-04T15:30:00+05:30", timeMax: range.timeMax }), range);
  for (const timeMin of ["2026-12-04", "2026-11-31T10:00:00Z", "2026-11-26T10:00:00Z", range.timeMax]) {
    assert.equal(slackRange({ timeMin, timeMax: range.timeMax }), null);
  }
});
