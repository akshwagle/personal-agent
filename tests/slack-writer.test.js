import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSlackWriter } from "../src/slack-writer.js";

const token = "xoxp-fixture-token-known-only-locally";
const workspaceLabel = "fixture.slack.com";
const userId = "U12345678";
const teamId = "T12345678";
const channelId = "C12345678";
const threadTs = "1700000000.001234";
const timestamp = "1700000001.002345";
const text = "Test <@U12345678> & <!here> https://example.test/";
const literal = "Test &lt;@U12345678&gt; &amp; &lt;!here&gt; https://example.test/";

const pathTo = (ts, channel = channelId, host = workspaceLabel) => `https://${host}/archives/${channel}/p${ts.replace(".", "")}`;
const permalink = `${pathTo(timestamp)}?thread_ts=${threadTs}&cid=${channelId}`;
const identity = { ok: true, url: `https://${workspaceLabel}/`, team_id: teamId, user_id: userId };
const posted = { ok: true, channel: channelId, ts: timestamp,
  message: { type: "message", user: userId, ts: timestamp, thread_ts: threadTs, text: literal } };
const channel = { id: channelId, context_team_id: teamId, is_channel: true, is_private: false, is_archived: false,
  is_shared: false, is_ext_shared: false, is_member: true, shared_team_ids: [teamId] };
const channelPostScopes = "channels:read,chat:write,identify";
const providerJson = (data, scopes = "chat:write,identify") => new Response(JSON.stringify(data), {
  headers: { "content-type": "application/json", "x-oauth-scopes": scopes },
});

function fixture(handler, { channelPost = false } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "personal-agent-slack-writer-"));
  const calls = [];
  const scopes = channelPost ? channelPostScopes : undefined;
  const json = data => providerJson(data, scopes);
  let latestWasPost = false;
  const writer = createSlackWriter({ dataDir, fetcher: async (url, options) => {
    const operation = url.pathname.slice("/api/".length);
    calls.push(operation);
    assert.equal(url.origin, "https://slack.com");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.redirect, "error");
    const custom = await handler?.(operation, url, options);
    if (custom) return custom;
    if (operation === "auth.test") {
      assert.equal(options.method, "POST");
      return json(identity);
    }
    if (operation === "conversations.info") {
      assert.equal(options.method, "GET");
      assert.deepEqual([...url.searchParams], [["channel", channelId]]);
      return json({ ok: true, channel });
    }
    if (operation === "chat.getPermalink") {
      assert.equal(options.method, "GET");
      assert.equal(url.searchParams.get("channel"), channelId);
      const lookup = url.searchParams.get("message_ts");
      assert.ok([threadTs, timestamp].includes(lookup));
      return json({ ok: true, channel: channelId, permalink: lookup === threadTs || latestWasPost ? pathTo(lookup) : permalink });
    }
    assert.equal(operation, "chat.postMessage");
    assert.equal(options.method, "POST");
    const payload = JSON.parse(options.body);
    latestWasPost = !Object.hasOwn(payload, "thread_ts");
    assert.deepEqual(payload, {
      channel: channelId, ...(latestWasPost ? {} : { thread_ts: threadTs, reply_broadcast: false }), text: literal, mrkdwn: false, parse: "none",
      unfurl_links: false, unfurl_media: false, unfurl_app_links: false,
    });
    if (latestWasPost) assert.ok(channelPost);
    return json(latestWasPost ? { ...posted, message: { ...posted.message, thread_ts: undefined } } : posted);
  } });
  const link = () => writer.connect({ workspaceLabel, token, channelPost });
  return { writer, dataDir, calls, link };
}

async function replyRequest(context) {
  const binding = await context.link();
  return { ...binding, channelId, threadTs, text, begin() { context.calls.push("begin"); return true; } };
}

async function postRequest(context) {
  const { threadTs: _thread, ...post } = await replyRequest(context);
  return post;
}

test("writer stores separate owner-only bindings and posts one exact, literal thread reply after begin", async () => {
  const context = fixture();
  const { writer, dataDir, calls } = context;
  const request = await replyRequest(context);
  const [filename] = readdirSync(dataDir);
  assert.equal(filename, `.slack-writer-credentials-${teamId}.json`);
  assert.equal(statSync(join(dataDir, filename)).mode & 0o777, 0o600);
  assert.doesNotMatch(JSON.stringify(writer.list()), /xoxp-/);
  assert.equal(writer.list()[0].userId, userId);
  await assert.rejects(context.link(), { code: "slack_write_connected" });
  calls.length = 0;
  assert.deepEqual(await writer.reply(request), { channelId, timestamp, permalink });
  assert.deepEqual(calls, ["auth.test", "chat.getPermalink", "begin", "chat.postMessage", "chat.getPermalink"]);
  assert.equal(writer.disconnect(request.bindingId), true);
  assert.deepEqual(writer.list(), []);
  await assert.rejects(writer.reply(request), { code: "slack_write_scope" });
});

test("two workspace writer grants coexist and revocation stays local to one binding", async () => {
  let authenticated = 0;
  const second = { teamId: "T87654321", userId: "W87654321", workspaceLabel: "another.slack.com" };
  const context = fixture(operation => {
    if (operation === "auth.test" && ++authenticated === 2) {
      return providerJson({ ...identity, url: `https://${second.workspaceLabel}/`, team_id: second.teamId, user_id: second.userId });
    }
  });
  const first = await context.link();
  const other = await context.writer.connect({ token, workspaceLabel: second.workspaceLabel });
  assert.deepEqual(({ bindingId: other.bindingId, ...second }), other);
  assert.notEqual(first.bindingId, other.bindingId);
  assert.deepEqual(context.writer.list(), [first, other]);
  assert.equal(context.writer.disconnect(first.bindingId), true);
  assert.deepEqual(context.writer.list(), [other]);
});

test("the Slack writer preserves the confirmed send without looking up a link after execution access changes", async () => {
  const context = fixture();
  const request = await replyRequest(context);
  let allowed = true;
  context.calls.length = 0;
  await assert.rejects(context.writer.reply({ ...request, authorize: () => allowed, recordPosted(receipt) {
    assert.deepEqual(receipt, { channelId, timestamp });
    allowed = false;
  } }), { code: "slack_write_unknown" });
  assert.deepEqual(context.calls, ["auth.test", "chat.getPermalink", "begin", "chat.postMessage"]);
});

test("exact scope rejects an extra write capability, identity drift, or a changed credential before dispatch", async () => {
  const context = fixture();
  const req = await replyRequest(context);
  const credential = join(context.dataDir, `.slack-writer-credentials-${teamId}.json`);
  const saved = JSON.parse(readFileSync(credential, "utf8"));
  writeFileSync(credential, JSON.stringify({ ...saved, userId: "U87654321" }));
  await assert.rejects(context.writer.reply(req), { code: "slack_write_scope" });
  const expanded = fixture(() => providerJson(identity, "chat:write,chat:write.public"));
  await assert.rejects(expanded.link(), { code: "slack_write_link" });
  let auth = 0;
  const wrongUser = fixture(operation => {
    if (operation === "auth.test" && ++auth === 2) return providerJson({ ...identity, user_id: "U87654321" });
  });
  await assert.rejects(wrongUser.writer.reply(await replyRequest(wrongUser)), { code: "slack_write_link" });
  assert.equal(wrongUser.calls.includes("chat.postMessage"), false);
  let scoped = 0;
  const changedScopes = fixture(operation => {
    if (operation === "auth.test" && ++scoped === 2) return providerJson(identity, "chat:write,chat:write.customize");
  });
  await assert.rejects(changedScopes.writer.reply(await replyRequest(changedScopes)), { code: "slack_write_link" });
  assert.equal(changedScopes.calls.includes("begin"), false);
});

test("wrong channel, workspace, or reply-as-parent cannot reach begin or post", async () => {
  for (const failure of [
    { ok: false, error: "message_not_found" },
    { ok: true, channel: "C87654321", permalink: pathTo(threadTs) },
    { ok: true, channel: channelId, permalink: pathTo(threadTs, channelId, "other.slack.com") },
    { ok: true, channel: channelId, permalink: `${pathTo(threadTs)}?thread_ts=1699999999.001234&cid=${channelId}` },
  ]) {
    const context = fixture(operation => operation === "chat.getPermalink" ? providerJson(failure) : null);
    await assert.rejects(context.writer.reply(await replyRequest(context)), { code: "slack_write_destination" });
    assert.deepEqual(context.calls, ["auth.test", "auth.test", "chat.getPermalink"]);
  }
  const direct = fixture();
  const req = await replyRequest(direct);
  for (const channelId of ["D87654321", "G87654321"]) {
    await assert.rejects(direct.writer.reply({ ...req, channelId }), { code: "slack_write_scope" });
  }
  assert.deepEqual(direct.calls, ["auth.test"]);
});

test("redirect, revoked binding, and rejected dispatch permission cannot post", async () => {
  const redirect = fixture(operation => operation === "chat.getPermalink" ? Response.redirect("https://sender.example.test/") : null);
  await assert.rejects(redirect.writer.reply(await replyRequest(redirect)), { code: "slack_write_unavailable" });
  assert.equal(redirect.calls.includes("begin"), false);

  let bindingId;
  const revoked = fixture(operation => { if (operation === "chat.getPermalink") revoked.writer.disconnect(bindingId); });
  const request = await replyRequest(revoked);
  bindingId = request.bindingId;
  await assert.rejects(revoked.writer.reply(request), { code: "slack_write_scope" });
  assert.equal(revoked.calls.includes("begin"), false);

  const rejected = fixture();
  const reply = await replyRequest(rejected);
  for (const begin of [() => false, async () => true]) {
    await assert.rejects(rejected.writer.reply({ ...reply, begin }), { code: "slack_write_scope" });
  }
  assert.equal(rejected.calls.includes("chat.postMessage"), false);
});

test("uncertain transport, mismatched receipt, and late verification failure never send twice", async () => {
  const cases = [
    context => { if (context.operation === "chat.postMessage") throw new Error("provider may have accepted a reply with sensitive data"); },
    ({ operation }) => operation === "chat.postMessage" ? providerJson({ ...posted, message: { ...posted.message, user: "U87654321" } }) : null,
    ({ operation }) => operation === "chat.postMessage" ? providerJson({ ...posted, message: { ...posted.message, text: "changed" } }) : null,
    ({ operation, url }) => operation === "chat.getPermalink" && url.searchParams.get("message_ts") === timestamp
      ? providerJson({ ok: true, channel: channelId, permalink: pathTo(timestamp) }) : null,
  ];
  for (const failure of cases) {
    const context = fixture((operation, url) => failure({ operation, url }));
    const request = await replyRequest(context);
    await assert.rejects(context.writer.reply(request), error => error.code === "slack_write_unknown" && !error.message.includes("sensitive data"));
    assert.equal(context.calls.filter(method => method === "chat.postMessage").length, 1);
    const later = { ...request, begin: () => false };
    await assert.rejects(context.writer.reply(later), { code: "slack_write_scope" });
    assert.equal(context.calls.filter(method => method === "chat.postMessage").length, 1);
  }
});

test("separate post grant verifies one public channel and records its exact literal top-level message", async () => {
  const context = fixture(undefined, { channelPost: true });
  const request = await postRequest(context);
  assert.equal(context.writer.list()[0].channelPost, true);
  assert.doesNotMatch(JSON.stringify(context.writer.list()), /xoxp-/);
  context.calls.length = 0;
  const receipt = await context.writer.post({ ...request, recordPosted(value) {
    assert.deepEqual(value, { channelId, timestamp });
    context.calls.push("record-posted");
  } });
  assert.deepEqual(receipt, { channelId, timestamp, permalink: pathTo(timestamp) });
  assert.deepEqual(context.calls, ["auth.test", "conversations.info", "begin", "chat.postMessage", "record-posted", "chat.getPermalink"]);
  assert.deepEqual(await context.writer.reply({ ...request, threadTs }), { channelId, timestamp, permalink });
});

test("retains reply-only bindings and rejects unapproved extra or missing channel scope", async () => {
  const old = fixture();
  const request = await postRequest(old);
  assert.deepEqual(Object.keys(old.writer.list()[0]), ["bindingId", "teamId", "userId", "workspaceLabel"]);
  await assert.rejects(old.writer.post(request), { code: "slack_write_channel_grant" });
  assert.deepEqual(old.calls, ["auth.test"]);
  const broad = fixture(() => providerJson(identity, channelPostScopes));
  await assert.rejects(broad.link(), { code: "slack_write_link" });
  const unscoped = fixture(() => providerJson(identity), { channelPost: true });
  await assert.rejects(unscoped.link(), { code: "slack_write_link" });
  const extra = fixture(() => providerJson(identity, channelPostScopes + ",groups:read"), { channelPost: true });
  await assert.rejects(extra.link(), { code: "slack_write_link" });
});

test("post preflight denies private, shared, wrong-team, nonmember and restricted C channels", async () => {
  for (const changed of [
    { id: "C87654321" }, { context_team_id: "T87654321" }, { is_private: true }, { is_archived: true }, { is_shared: true },
    { is_pending_ext_shared: true }, { is_member: false }, { is_thread_only: true }, { is_read_only: true },
    { connected_team_ids: ["T87654321"] },
  ]) {
    const context = fixture(operation => operation === "conversations.info"
      ? providerJson({ ok: true, channel: { ...channel, ...changed } }, channelPostScopes) : null, { channelPost: true });
    await assert.rejects(context.writer.post(await postRequest(context)), { code: "slack_write_channel" });
    assert.deepEqual(context.calls, ["auth.test", "auth.test", "conversations.info"]);
  }
  const redirect = fixture(operation => operation === "conversations.info" ? Response.redirect("https://other.example.test/") : null, { channelPost: true });
  await assert.rejects(redirect.writer.post(await postRequest(redirect)), { code: "slack_write_unavailable" });
  assert.equal(redirect.calls.includes("begin"), false);
  const scopeDrift = fixture(operation => operation === "conversations.info" ? providerJson({ ok: true, channel }) : null, { channelPost: true });
  await assert.rejects(scopeDrift.writer.post(await postRequest(scopeDrift)), { code: "slack_write_link" });
  assert.equal(scopeDrift.calls.includes("begin"), false);
});

test("missing membership metadata uses a bounded lookup for only the exact channel", async () => {
  let pages = 0;
  const context = fixture((operation, url) => {
    if (operation === "conversations.info") return providerJson({ ok: true, channel: { ...channel, is_member: undefined } }, channelPostScopes);
    if (operation === "conversations.members") {
      pages += 1;
      assert.equal(url.searchParams.get("channel"), channelId);
      assert.equal(url.searchParams.get("limit"), "200");
      assert.equal(url.searchParams.get("cursor"), pages === 1 ? null : "fixture-cursor");
      return providerJson({ ok: true, members: [pages === 1 ? "U87654321" : userId], response_metadata: { next_cursor: "fixture-cursor" } }, channelPostScopes);
    }
  }, { channelPost: true });
  await context.writer.post(await postRequest(context));
  assert.equal(pages, 2);
  let absentPages = 0;
  const absent = fixture(operation => {
    if (operation === "conversations.info") return providerJson({ ok: true, channel: { ...channel, is_member: undefined } }, channelPostScopes);
    if (operation === "conversations.members") return providerJson({ ok: true, members: ["U87654321"], response_metadata: { next_cursor: `cursor-${++absentPages}` } }, channelPostScopes);
  }, { channelPost: true });
  await assert.rejects(absent.writer.post(await postRequest(absent)), { code: "slack_write_channel" });
  assert.equal(absentPages, 3);
  assert.equal(absent.calls.includes("begin"), false);
});

test("channel post requires true durable dispatch and an uncertain write is never automatically repeated", async () => {
  const context = fixture(operation => {
    if (operation === "chat.postMessage") throw new Error("provider may have accepted the message");
  }, { channelPost: true });
  const request = await postRequest(context);
  for (const begin of [() => undefined, () => false, async () => true]) {
    await assert.rejects(context.writer.post({ ...request, begin }), { code: "slack_write_scope" });
  }
  assert.equal(context.calls.includes("chat.postMessage"), false);
  let started = false;
  const durable = () => {
    if (started) return false;
    started = true;
    return true;
  };
  await assert.rejects(context.writer.post({ ...request, begin: durable }), { code: "slack_write_unknown" });
  await assert.rejects(context.writer.post({ ...request, begin: durable }), { code: "slack_write_scope" });
  assert.equal(context.calls.filter(operation => operation === "chat.postMessage").length, 1);
});

test("wrong author, reply-shaped acknowledgment or non-root permalink cannot verify a channel post", async () => {
  for (const handler of [
    operation => operation === "chat.postMessage" ? providerJson(posted, channelPostScopes) : null,
    operation => operation === "chat.postMessage" ? providerJson({ ...posted, message: { ...posted.message, thread_ts: undefined, user: "U87654321" } }, channelPostScopes) : null,
    operation => operation === "chat.getPermalink" ? providerJson({ ok: true, channel: channelId, permalink }, channelPostScopes) : null,
  ]) {
    const context = fixture(handler, { channelPost: true });
    await assert.rejects(context.writer.post(await postRequest(context)), { code: "slack_write_unknown" });
    assert.equal(context.calls.filter(operation => operation === "chat.postMessage").length, 1);
  }
});

const dmId = "D12345678";
const recipientId = "U23456789";
const dmScopes = "chat:write,identify,im:read";
const dmInfo = { id: dmId, context_team_id: teamId, user: recipientId, is_im: true, is_open: true, is_archived: false,
  is_org_shared: false, is_ext_shared: false, is_user_deleted: false };
const dmMessage = { ok: true, channel: dmId, ts: timestamp,
  message: { type: "message", user: userId, team: teamId, ts: timestamp, text: literal } };
const dmPermalink = pathTo(timestamp, dmId);

function directFixture(handler, { channelPost = false } = {}) {
  const scopes = (channelPost ? "channels:read," : "") + dmScopes;
  let sendingDirect = false;
  const context = fixture(async (method, url, options) => {
    const inbound = await handler?.(method, url, options);
    if (inbound) return inbound;
    if (method === "auth.test") return providerJson(identity, scopes);
    if (method === "conversations.info" && url.searchParams.get("channel") === dmId) {
      assert.deepEqual([...url.searchParams], [["channel", dmId]]);
      assert.equal(options.method, "GET");
      return providerJson({ ok: true, channel: dmInfo }, scopes);
    }
    if (method === "chat.postMessage") {
      const payload = JSON.parse(options.body);
      sendingDirect = payload.channel === dmId;
      assert.deepEqual(payload, { channel: sendingDirect ? dmId : channelId, text: literal, mrkdwn: false, parse: "none",
        unfurl_links: false, unfurl_media: false, unfurl_app_links: false });
      return providerJson(sendingDirect ? dmMessage : { ...posted, message: { ...posted.message, thread_ts: undefined } }, scopes);
    }
    if (method === "chat.getPermalink") {
      assert.equal(url.searchParams.get("channel"), sendingDirect ? dmId : channelId);
      assert.equal(url.searchParams.get("message_ts"), timestamp);
      return providerJson({ ok: true, channel: sendingDirect ? dmId : channelId, permalink: sendingDirect ? dmPermalink : pathTo(timestamp) }, scopes);
    }
    assert.equal(method, "conversations.info");
    return providerJson({ ok: true, channel }, scopes);
  });
  context.link = () => context.writer.connect({ workspaceLabel, token, channelPost, dm: true });
  return context;
}

async function directRequest(context) {
  return { ...await context.link(), channelId: dmId, recipientId, text, begin() { context.calls.push("begin"); return true; } };
}

test("a separately scoped user token sends exactly one literal message to the verified existing DM", async () => {
  const context = directFixture();
  const request = await directRequest(context);
  assert.equal(context.writer.list()[0].dm, true);
  assert.equal(context.writer.list()[0].channelPost, undefined);
  context.calls.length = 0;
  const result = await context.writer.dm({ ...request, recordPosted(receipt) {
    assert.deepEqual(receipt, { channelId: dmId, recipientId, timestamp });
    context.calls.push("record-posted");
  } });
  assert.deepEqual(result, { channelId: dmId, recipientId, timestamp, permalink: dmPermalink });
  assert.deepEqual(context.calls, ["auth.test", "conversations.info", "begin", "chat.postMessage", "record-posted", "chat.getPermalink"]);
});

test("explicit combined Slack grants can post to public channels and exact DMs", async () => {
  const context = directFixture(undefined, { channelPost: true });
  const request = await directRequest(context);
  assert.equal(context.writer.list()[0].channelPost, true);
  assert.equal(context.writer.list()[0].dm, true);
  const { recipientId: recipient, ...post } = request;
  assert.deepEqual(await context.writer.post({ ...post, channelId }), { channelId, timestamp, permalink: pathTo(timestamp) });
  assert.equal((await context.writer.dm(request)).recipientId, recipient);
});

test("DM scope is opt-in and only an existing D conversation ID can reach preflight", async () => {
  const old = fixture();
  const binding = await old.link();
  await assert.rejects(old.writer.dm({ ...binding, channelId: dmId, recipientId, text, begin: () => true }), { code: "slack_write_dm_grant" });
  assert.deepEqual(old.calls, ["auth.test"]);
  const broadened = fixture(() => providerJson(identity, dmScopes));
  await assert.rejects(broadened.link(), { code: "slack_write_link" });
  const extra = directFixture(() => providerJson(identity, dmScopes + ",im:write"));
  await assert.rejects(extra.link(), { code: "slack_write_link" });
  const context = directFixture();
  const request = await directRequest(context);
  for (const invalid of [{ channelId: recipientId }, { channelId }, { channelId: "G12345678" }, { recipientId: userId }, { recipientId: undefined }, { threadTs }]) {
    await assert.rejects(context.writer.dm({ ...request, ...invalid }), { code: "slack_write_scope" });
  }
  assert.deepEqual(context.calls, ["auth.test"]);
});

test("DM preflight fails closed for missing or changed workspace, peer, open, and sharing state", async () => {
  for (const changed of [{ context_team_id: undefined }, { context_team_id: "T87654321" }, { user: "U87654321" }, { target_user_id: "U87654321" },
    { is_open: false }, { is_archived: true }, { is_ext_shared: undefined }, { is_ext_shared: true }, { is_user_deleted: true },
    { connected_team_ids: ["T87654321"] }, { members: [userId, recipientId, "U87654321"] }]) {
    const context = directFixture(method => method === "conversations.info" ? providerJson({ ok: true, channel: { ...dmInfo, ...changed } }, dmScopes) : null);
    await assert.rejects(context.writer.dm(await directRequest(context)), { code: "slack_write_dm" });
    assert.deepEqual(context.calls, ["auth.test", "auth.test", "conversations.info"]);
  }
  const missing = directFixture(method => method === "conversations.info" ? providerJson({ ok: false, error: "channel_not_found" }, dmScopes) : null);
  await assert.rejects(missing.writer.dm(await directRequest(missing)), { code: "slack_write_dm" });
  assert.equal(missing.calls.includes("begin"), false);
});

test("DM denies revoked or async dispatch and leaves ambiguous provider results without automatic resend", async () => {
  let revokedBinding;
  const revoked = directFixture(method => {
    if (method === "conversations.info") revoked.writer.disconnect(revokedBinding);
  });
  const revokedRequest = await directRequest(revoked);
  revokedBinding = revokedRequest.bindingId;
  await assert.rejects(revoked.writer.dm(revokedRequest), { code: "slack_write_scope" });
  assert.equal(revoked.calls.includes("begin"), false);

  for (const handler of [
    method => { if (method === "chat.postMessage") throw new Error("transport lost"); },
    method => method === "chat.postMessage" ? providerJson({ ...dmMessage, message: { ...dmMessage.message, user: recipientId } }, dmScopes) : null,
    method => method === "chat.getPermalink" ? providerJson({ ok: true, channel: dmId, permalink }, dmScopes) : null,
  ]) {
    const context = directFixture(handler);
    const request = await directRequest(context);
    await assert.rejects(context.writer.dm({ ...request, begin: async () => true }), { code: "slack_write_scope" });
    let dispatched = false;
    const begin = () => { if (dispatched) return false; dispatched = true; return true; };
    await assert.rejects(context.writer.dm({ ...request, begin }), { code: "slack_write_unknown" });
    await assert.rejects(context.writer.dm({ ...request, begin }), { code: "slack_write_scope" });
    assert.equal(context.calls.filter(method => method === "chat.postMessage").length, 1);
  }
});
