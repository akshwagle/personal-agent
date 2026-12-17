import assert from "node:assert/strict";
import test from "node:test";
import { createGmailMcpReader } from "../src/gmail-mcp-reader.js";
import { GoogleConnectionError } from "../src/google-connections.js";

const endpoint = "https://gmailmcp.googleapis.com/mcp/v1self";
const identityUrl = "https://openidconnect.googleapis.com/v1/userinfo";
const bindingId = "a".repeat(48);
const actor = "owner@example.test";
const sub = "immutable-owner-subject";
const token = "fixture-oauth-token";
const query = Object.freeze({ service: "gmail", bindingId });
const header = { from: "sender@example.test", subject: "Exact fixture subject", date: "2026-12-05T12:14:00.000Z" };

function thread(id = "thread-one", fields = {}) {
  return { id, messageCount: 2, viewUrl: "https://hidden-view.example.test", messages: [{
    id: id + "-message", sender: header.from, subject: " Exact\nfixture subject \u202e", date: "2026-12-05T12:14:00Z",
    labelIds: ["INBOX", "UNREAD"], snippet: "private snippet", plaintextBody: "private body",
    toRecipients: ["secret-recipient@example.test"], raw: "private raw", ...fields,
  }] };
}

function fixture({ page = { threads: [thread()] }, reply, identity, prepare, beforeReply, sse = false } = {}) {
  let approved = true;
  let current = true;
  let count = 0;
  const calls = [];
  const reader = createGmailMcpReader({
    async prepareRead(id, { signal, authorize }) {
      assert.equal(id, bindingId);
      assert.equal(authorize(), true);
      count++;
      if (prepare) return prepare(id, { signal, authorize });
      return { actor, subject: sub, token, check: () => current };
    },
    async fetcher(url, options) {
      const target = String(url);
      calls.push({ target, options });
      assert.equal(options.headers.Authorization, "Bearer " + token);
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      if (target === identityUrl) {
        assert.equal(options.method, "GET");
        return Response.json(identity ?? { sub, email: actor, email_verified: true });
      }
      assert.equal(target, endpoint);
      assert.equal(options.method, "POST");
      const request = JSON.parse(options.body);
      assert.equal(request.method, "tools/call");
      assert.equal(request.jsonrpc, "2.0");
      const { _meta, ...tool } = request.params;
      assert.deepEqual(_meta["io.modelcontextprotocol/clientCapabilities"], {});
      assert.deepEqual(tool, { name: "search_threads", arguments: { pageSize: 8, query: "in:inbox", includeTrash: false, view: "THREAD_VIEW_SUMMARY" } });
      await beforeReply?.();
      const envelope = { jsonrpc: "2.0", id: request.id, result: reply ?? { resultType: "complete", structuredContent: page } };
      return sse ? new Response("event: message\ndata: " + JSON.stringify(envelope) + "\n\n", { headers: { "Content-Type": "text/event-stream" } })
        : Response.json(envelope);
    },
  });
  return {
    read: (overrides = {}) => reader.read({ ...query, authorize: request => Object.isFrozen(request) && approved, ...overrides }),
    calls, get count() { return count; }, removeApprove() { approved = false; }, removeLink() { current = false; },
  };
}

test("reads one exact Gmail MCP Inbox summary page and retains only safe authorized headers", async () => {
  const f = fixture();
  const result = await f.read();
  assert.deepEqual(result, { items: [header], truncated: false, coverage: { pageSize: 8, hasMore: false, skippedThreads: 0, omissions: [] } });
  assert.equal(f.count, 1);
  assert.deepEqual(f.calls.map(call => call.target), [identityUrl, endpoint]);
  assert.doesNotMatch(JSON.stringify(result), /thread-one|private|secret-recipient|hidden-view/);

  const refs = fixture({ sse: true, reply: { resultType: "complete",
    content: [{ type: "text", text: JSON.stringify({ threads: [thread()] }) }] } });
  assert.deepEqual((await refs.read({ includeThreadRefs: true })).items, [{ ...header, threadId: "thread-one" }]);
  assert.equal(refs.calls.length, 2);
  assert.deepEqual((await fixture({ page: {} }).read()).items, []);
});

test("skips latest messages outside Inbox and reports first-page and policy limits without following them", async () => {
  const f = fixture({ page: {
    threads: [thread("approved"), thread("only-older-qualifies", { labelIds: ["SENT"] }), thread("empty-labels", { labelIds: [] }),
      thread("trashed", { labelIds: ["INBOX", "TRASH"] }), thread("draft", { labelIds: ["INBOX", "DRAFT"] }), { id: "missing-summary" }],
    nextPageToken: "secret-cursor", resultCountEstimate: "500",
    omittedContent: { omittedReasonCounts: [{ reason: "CONFIDENTIAL", omittedCount: 2 }, { reason: "NEW_PRIVATE_ENUM", omittedCount: 1 }] },
  } });
  const result = await f.read({ includeThreadRefs: true });
  assert.deepEqual(result, { items: [{ ...header, threadId: "approved" }], truncated: true,
    coverage: { pageSize: 8, hasMore: true, skippedThreads: 5, omissions: [
      { reason: "CONFIDENTIAL", count: 2 }, { reason: "OMISSION_REASON_UNSPECIFIED", count: 1 }] } });
  assert.doesNotMatch(JSON.stringify(result), /only-older-qualifies|secret-cursor|private body|NEW_PRIVATE_ENUM|500/);
  assert.equal(f.calls.length, 2);
  const omittedOnly = await fixture({ page: { omittedContent: { omittedReasonCounts: [{ reason: "SPAM", omittedCount: 1 }] } } }).read();
  assert.deepEqual(omittedOnly.items, []);
  assert.equal(omittedOnly.truncated, true);
});

test("checks authorization and immutable Gmail identity before mailbox access", async () => {
  const f = fixture();
  for (const overrides of [{ service: "drive" }, { query: "in:anywhere" }, { bindingId: "mismatched" }, { includeThreadRefs: 1 }, { authorize: () => undefined }]) {
    await assert.rejects(f.read(overrides), { code: "google_scope" });
  }
  assert.equal(f.count, 0);
  assert.deepEqual(f.calls, []);

  for (const identity of [{ email: actor, email_verified: true, sub: "different-subject" },
    { email: actor, email_verified: false, sub }, { email: "other@example.test", email_verified: true, sub }]) {
    const mismatch = fixture({ identity });
    await assert.rejects(mismatch.read(), { code: "google_identity" });
    assert.deepEqual(mismatch.calls.map(call => call.target), [identityUrl]);
  }
  const rejected = new GoogleConnectionError("google_reconnect", "gmail");
  const reconnect = fixture({ prepare() { throw rejected; } });
  await assert.rejects(reconnect.read(), error => error === rejected);
  assert.equal(reconnect.calls.length, 0);
});

test("revocation, link replacement and cancellation discard an in-flight response", async () => {
  for (const stop of ["approval", "link", "abort"]) {
    const abort = new AbortController();
    const f = fixture({ beforeReply() {
      if (stop === "approval") f.removeApprove();
      if (stop === "link") f.removeLink();
      if (stop === "abort") abort.abort();
    } });
    await assert.rejects(f.read({ signal: abort.signal }), { code: stop === "abort" ? "google_cancelled" : "google_scope" });
    assert.equal(f.calls.length, 2);
  }
});

test("rejects malformed provider responses and Google elicitation without replay or private errors", async () => {
  for (const page of [{ threads: Array.from({ length: 9 }, (_, index) => thread("thread-" + index)) }, { threads: [thread(), thread()] },
    { threads: [thread("wrong-thread", { threadId: "unrelated" })] }, { threads: [{ id: "overfull", messages: [{}, {}] }] },
    { threads: null }, { omittedContent: { omittedReasonCounts: [{ reason: "SPAM", omittedCount: -1 }] } }, { nextPageToken: 42 }]) {
    await assert.rejects(fixture({ page }).read(), { code: "google_unavailable" });
  }
  for (const reply of [
    { resultType: "input_required", requestState: "secret-state", inputRequests: { secret: true } },
    { resultType: "complete", isError: true, content: [{ type: "text", text: "private provider error" }] },
    { resultType: "complete", content: [{ type: "text", text: "private malformed JSON" }] },
  ]) {
    const f = fixture({ reply });
    await assert.rejects(f.read(), error => error.code === "google_unavailable" && !/secret|private/.test(error.message));
    assert.equal(f.calls.length, 2);
  }
});
