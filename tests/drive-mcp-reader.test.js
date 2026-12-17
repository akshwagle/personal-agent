import assert from "node:assert/strict";
import test from "node:test";
import { createDriveMcpReader } from "../src/drive-mcp-reader.js";
import { GoogleConnectionError } from "../src/google-connections.js";

const endpoint = "https://drivemcp.googleapis.com/mcp/v1self";
const identityUrl = "https://openidconnect.googleapis.com/v1/userinfo";
const bindingId = "d".repeat(48);
const actor = "owner@example.test";
const sub = "immutable-owner-subject";
const token = "fixture-oauth-token";
const query = "Résumé's \\ notes";
const item = { name: "re\u0301sume\u0301's \\ notes (2026)", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-12-05T12:14:00.023456Z" };

function ownedFile(overrides = {}) {
  return { title: item.name, mimeType: item.mimeType, modifiedTime: item.modifiedTime, owner: actor, trashed: false,
    id: "private-file-id", etag: "private-etag", parentId: "private-parent", description: "private-description",
    viewUrl: "https://example.test/private-view", contentSnippet: "private-snippet", ...overrides };
}

function fixture({ page = { files: [ownedFile()] }, reply, identity, prepare, beforeIdentity, beforeReply, sse = false } = {}) {
  let permitted = true;
  let linked = true;
  let prepareCount = 0;
  const calls = [];
  const reader = createDriveMcpReader({
    async prepareRead(id, { signal, authorize }) {
      assert.equal(id, bindingId);
      assert.equal(authorize(), true);
      prepareCount++;
      if (prepare) return prepare(id, { signal, authorize });
      return { actor, subject: sub, token, check: () => linked };
    },
    async fetcher(url, options) {
      const target = String(url);
      calls.push(target);
      assert.equal(options.headers.Authorization, "Bearer " + token);
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      if (target === identityUrl) {
        assert.equal(options.method, "GET");
        await beforeIdentity?.();
        return Response.json(identity ?? { sub, email: actor, email_verified: true });
      }
      assert.equal(target, endpoint);
      assert.equal(options.method, "POST");
      const request = JSON.parse(options.body);
      assert.equal(request.method, "tools/call");
      assert.equal(request.jsonrpc, "2.0");
      const { _meta, ...tool } = request.params;
      assert.deepEqual(_meta["io.modelcontextprotocol/clientCapabilities"], {});
      assert.deepEqual(tool, { name: "search_files", arguments: { pageSize: 20,
        query: "owner = 'me' and trashed = false and title contains 'Résumé\\'s \\\\ notes'", excludeContentSnippets: true } });
      await beforeReply?.();
      const envelope = { jsonrpc: "2.0", id: request.id, result: reply ?? { resultType: "complete", structuredContent: page } };
      return sse ? new Response("event: message\ndata: " + JSON.stringify(envelope) + "\n\n", { headers: { "Content-Type": "text/event-stream" } })
        : Response.json(envelope);
    },
  });
  function authorize(request) {
    assert.equal(Object.isFrozen(request), true);
    assert.deepEqual(request, { service: "drive", query });
    return permitted;
  }
  return { read: (overrides = {}) => reader.read({ service: "drive", bindingId, query: "   " + query.normalize("NFD") + " ", authorize, ...overrides }), calls,
    get prepareCount() { return prepareCount; }, revokeApproval() { permitted = false; }, replaceLink() { linked = false; } };
}

test("reads one self-mode Drive page using the exact escaped prefix and projects only metadata", async () => {
  const f = fixture();
  const result = await f.read();
  assert.deepEqual(result, { items: [item], truncated: false, coverage: { pageSize: 20, hasMore: false, skippedFiles: 0 } });
  assert.equal(f.prepareCount, 1);
  assert.deepEqual(f.calls, [identityUrl, endpoint]);
  assert.doesNotMatch(JSON.stringify(result), /private-|owner@example|etag|http/);

  const sse = fixture({ sse: true, reply: { resultType: "complete",
    content: [{ type: "text", text: JSON.stringify({ files: [ownedFile({ owner: "Owner@Example.Test" })] }) }] } });
  assert.deepEqual((await sse.read()).items, [item]);
  assert.deepEqual(sse.calls, [identityUrl, endpoint]);
  assert.deepEqual(await fixture({ page: {} }).read(), { items: [], truncated: false,
    coverage: { pageSize: 20, hasMore: false, skippedFiles: 0 } });
});

test("omits unverified file rows and projects eligible shortcut metadata without examining the target", async () => {
  const shortcut = { ...item, name: item.name + " shortcut", mimeType: "application/vnd.google-apps.shortcut" };
  const files = [ownedFile(), ownedFile({ owner: "foreign@example.test" }), ownedFile({ owner: undefined }),
    ownedFile({ owner: { emailAddress: actor } }), ownedFile({ trashed: true }), ownedFile({ trashed: undefined }),
    ownedFile({ sharedDriveId: "private-shared-drive" }), ownedFile({ shortcutDetails: { targetFileId: "private-target" } }),
    ownedFile({ title: shortcut.name, mimeType: shortcut.mimeType, shortcutDetails: { targetFileId: "private-target" } }),
    ownedFile({ id: "wrong/id", mimeType: shortcut.mimeType }), ownedFile({ title: "other " + item.name }),
    ownedFile({ title: "\u202E" + item.name }), ownedFile({ title: item.name + "\ud800" }),
    ownedFile({ mimeType: "private-disguised-field" }), ownedFile({ modifiedTime: "2026-02-30T12:14:00Z" }), null];
  const f = fixture({ page: { files, nextPageToken: "private-cursor" } });
  const result = await f.read();
  assert.deepEqual(result, { items: [item, shortcut], truncated: true, coverage: { pageSize: 20, hasMore: true, skippedFiles: files.length - 2 } });
  assert.doesNotMatch(JSON.stringify(result), /foreign@example|private-/);
  assert.deepEqual(f.calls, [identityUrl, endpoint]);
});

test("rejects oversized or malformed Drive pages and never sends a continuation for provider prompts", async () => {
  for (const reply of [
    { resultType: "complete", structuredContent: { files: Array.from({ length: 21 }, () => ownedFile()) } },
    { resultType: "complete", structuredContent: { message: "temporarily unavailable private-state" } },
    { resultType: "complete", structuredContent: { files: null } },
    { resultType: "complete", structuredContent: { files: [], nextPageToken: { key: "private-state" } } },
    { resultType: "complete", structuredContent: { files: [], nextPageToken: "x".repeat(8193) } },
    { resultType: "complete", isError: true, structuredContent: { files: [ownedFile()] } },
    { resultType: "complete", content: [{ type: "text", text: "malformed private-state" }] },
    { resultType: "inputRequired", requestState: "private-state", inputRequests: { approval_choice: {} } },
  ]) {
    const f = fixture({ reply });
    await assert.rejects(f.read(), error => error.code === "google_unavailable" && !error.message.includes("private-state"));
    assert.deepEqual(f.calls, [identityUrl, endpoint]);
  }
});

test("checks immutable account binding and task approval before Drive access and propagates a reconnect", async () => {
  const f = fixture();
  for (const overrides of [{ service: "gmail" }, { bindingId: "invalid" }, { query: "x".repeat(101) }, { query: "bad\nquery" },
    { query: "bad\ud800query" }, { authorize: () => undefined }, { authorize: async () => true }]) {
    await assert.rejects(f.read(overrides), { code: "google_scope" });
  }
  assert.equal(f.prepareCount, 0);
  assert.deepEqual(f.calls, []);

  for (const identity of [{ email: actor, email_verified: true, sub: "different-subject" },
    { email: actor, email_verified: false, sub }, { email: "other@example.test", email_verified: true, sub }]) {
    const mismatch = fixture({ identity });
    await assert.rejects(mismatch.read(), { code: "google_identity" });
    assert.deepEqual(mismatch.calls, [identityUrl]);
  }
  const rejected = new GoogleConnectionError("google_reconnect", "drive");
  const reconnect = fixture({ prepare() { throw rejected; } });
  await assert.rejects(reconnect.read(), error => error === rejected);
  assert.deepEqual(reconnect.calls, []);
});

test("rechecks grants after refresh and rejects in-flight metadata on replacement, revocation or cancellation", async () => {
  const refreshing = fixture({ prepare() {
    refreshing.replaceLink();
    return { actor, subject: sub, token, check: () => false };
  } });
  await assert.rejects(refreshing.read(), { code: "google_scope" });
  assert.deepEqual(refreshing.calls, []);

  const unlink = fixture({ beforeIdentity() { unlink.replaceLink(); } });
  await assert.rejects(unlink.read(), { code: "google_scope" });
  assert.deepEqual(unlink.calls, [identityUrl]);

  const revoked = fixture({ beforeReply() { revoked.revokeApproval(); } });
  await assert.rejects(revoked.read(), { code: "google_scope" });
  assert.deepEqual(revoked.calls, [identityUrl, endpoint]);

  const controller = new AbortController();
  const stopped = fixture({ beforeReply() { controller.abort(); } });
  await assert.rejects(stopped.read({ signal: controller.signal }), { code: "google_cancelled" });
  assert.deepEqual(stopped.calls, [identityUrl, endpoint]);
});
