import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDriveFileShareApproval } from "../src/drive-file-share-approval.js";
import { driveFileShareOperation as operation } from "../src/drive-file-share.js";
import { driveWriteScope } from "../src/drive-writer.js";
import { createExternalActions } from "../src/external-actions.js";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const link = { status: "connected", bindingId: "a".repeat(48), actor: "owner@example.invalid", subject: "private-flow-account-subject",
  fileId: "fixture-exact-file", parentId: "fixture-parent-folder", fileName: "Reviewed file.txt" };
const viewerEmail = "viewer+review@example.invalid";
const owner = { id: "fixture-owner-private-permission", type: "user", role: "owner", emailAddress: link.actor };
const viewer = { id: "fixture-viewer-permission", type: "group", role: "reader", emailAddress: viewerEmail };
const bytes = Buffer.from("\ufeffA private synthetic file from Drive. 🌱\r\n", "utf8");
const contentSha256 = createHash("sha256").update(bytes).digest("hex");
const credential = { ...link, ownerPermissionId: owner.id, token: "private-flow-synthetic-provider-token", mimeType: "text/plain",
  credentialVersion: "private-flow-credential-version", scope: driveWriteScope, standardTier: true, consumerAccount: true, parentAccess: "user-selected" };
const opaqueState = "private-flow-provider-state";
const providerMessage = "Private provider prompt markup";
const providerFailure = "Private provider failure text";
const oldEtag = '"private-flow-old-etag"';
const reviewInput = { bindingId: link.bindingId, fileId: link.fileId, recipientEmail: viewerEmail, recipientAudience: "address-user-or-group",
  role: "reader", acceptSharingRisks: true, review: true };
const expectedReview = { operation, actor: link.actor, fileId: link.fileId, parentId: link.parentId, name: link.fileName,
  contentSha256, bytes: bytes.length, recipientEmail: viewerEmail, recipientAudience: "address-user-or-group", role: "reader", acceptSharingRisks: true };
const shareArguments = { fileId: link.fileId, emailAddress: viewerEmail, role: "reader" };
const expectedReceipt = { provider: "drive", operation, fileId: link.fileId, parentId: link.parentId, recipientEmail: viewerEmail,
  recipientType: viewer.type, permissionId: viewer.id, role: "reader", contentSha256, bytes: bytes.length };
const command = action => ({ action, mode: "external-action", runner: "local", grant: true, requestId: randomUUID() });

function assertRedacted(body) {
  const raw = JSON.stringify(body);
  for (const value of [link.subject, owner.id, credential.token, credential.credentialVersion, "private-flow-old-etag", opaqueState,
    "private-flow-new-etag", bytes.toString(), bytes.toString("base64"), providerMessage, providerFailure]) {
    assert.equal(raw.includes(JSON.stringify(value).slice(1, -1)), false, value);
  }
}

function complete(structuredContent) {
  return { resultType: "complete", structuredContent };
}

async function fixture(t, outcome = "success") {
  const dataDir = await mkdtemp(join(tmpdir(), "agent-drive-share-flow-"));
  const store = createStore(join(dataDir, "tasks.sqlite"));
  const calls = [];
  const shares = () => calls.filter(call => call.name === "share_file");
  let permissions = [owner];
  let etag = oldEtag;
  let reviewOffset = 0;
  let dispatchTaskId;
  const account = {
    status: () => link,
    async prepareGrant(bindingId, { authorize }) {
      assert.equal(bindingId, link.bindingId);
      return { readGrant(expectedId) {
        assert.equal(expectedId, bindingId);
        assert.equal(authorize(), true);
        return credential;
      } };
    },
  };
  const driveShare = createDriveFileShareApproval({ account, now: () => Date.now() + reviewOffset, async fetcher(url, options) {
    assert.equal(url, "https://drivemcp.googleapis.com/mcp/v1");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, `Bearer ${credential.token}`);
    const { id, method, params } = JSON.parse(options.body);
    assert.equal(method, "tools/call");
    assert.equal(params.arguments.fileId, link.fileId);
    calls.push(params);
    let result;
    switch (params.name) {
      case "get_file_metadata":
        result = complete({ id: link.fileId, title: link.fileName, parentId: link.parentId, mimeType: credential.mimeType, etag,
          fileSize: String(bytes.length), owner: link.actor, visibility: "PRIVATE", trashed: false });
        break;
      case "get_file_permissions":
        result = complete({ permissions });
        break;
      case "download_file_content":
        result = complete({ id: link.fileId, title: link.fileName, mimeType: credential.mimeType, content: bytes.toString("base64") });
        break;
      case "share_file": {
        assert.deepEqual(params.arguments, shareArguments);
        assert.equal(store.externalActionDispatched(dispatchTaskId), true);
        if (params.requestState === undefined) {
          assert.equal(params.inputResponses, undefined);
          result = { resultType: "input_required", requestState: opaqueState, inputRequests: { approval_choice: {
            method: "elicitation/create", params: { mode: "form", message: providerMessage, requestedSchema: {
              type: "object", required: ["approval_choice"], properties: { approval_choice: {
                type: "string", title: "Google approval", enum: ["ALLOW_ONCE", "DENY_ONCE", "ALLOW_RESOURCE_ALWAYS"],
              } },
            } },
          } } };
          break;
        }
        const decision = outcome === "deny" ? "DENY_ONCE" : "ALLOW_ONCE";
        assert.equal(params.requestState, opaqueState);
        assert.deepEqual(params.inputResponses, { approval_choice: { action: "accept", content: { approval_choice: decision } } });
        if (outcome === "deny") {
          result = { resultType: "complete", isError: true, content: [{ type: "text", text: providerFailure }],
            _meta: { "google.com/error": { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "mcp.googleapis.com", reason: "UserDeniedAction" }] } } };
          break;
        }
        permissions = [owner, viewer];
        etag = '"private-flow-new-etag"';
        if (outcome === "lost") throw new Error(providerFailure);
        result = complete({});
        break;
      }
      default: assert.fail(`Unexpected fixture Drive tool: ${params.name}`);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  } });
  const actions = createExternalActions({ driveShare });
  const worker = createWorker(store, () => assert.fail("Drive share does not need a model"), { dataDir, actions });
  const server = createAgentServer({ store, worker, token: "synthetic-local-handoff-token", dataDir, actions });
  t.after(async () => {
    worker.shutdown();
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dashboard = await fetch(`${origin}/`, { redirect: "error" });
  assert.equal(dashboard.status, 200);
  const cookie = dashboard.headers.get("set-cookie").split(";")[0];
  await dashboard.arrayBuffer();

  async function request(path, { body, requestOrigin = origin, authenticated = true, status = 200 } = {}) {
    const response = await fetch(`${origin}${path}`, { redirect: "error", method: body === undefined ? "GET" : "POST",
      headers: { ...(authenticated ? { Cookie: cookie } : {}), ...(body === undefined ? {} : {
        Origin: requestOrigin, "Content-Type": "application/json",
      }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = await response.json();
    assert.equal(response.status, status, `${path}: ${JSON.stringify(data)}`);
    assertRedacted(data);
    return data;
  }

  async function review(recipientEmail = viewerEmail) {
    const before = shares().length;
    const expected = { ...expectedReview, recipientEmail };
    const data = await request("/api/drive/file-share-review", { body: { ...reviewInput, recipientEmail } });
    assert.deepEqual(data.review, expected);
    assert.deepEqual(data.action, { operation, approvalId: data.action.approvalId,
      reviewSha256: createHash("sha256").update(JSON.stringify(expected)).digest("hex") });
    assert.match(data.action.approvalId, /^[a-f0-9]{48}$/);
    assert.equal(shares().length, before);
    return data.action;
  }

  async function enqueue(action) {
    const before = shares().length;
    const body = command(action);
    const { taskId, created } = await request("/api/tasks", { body, status: 201 });
    assert.equal(created, true);
    assert.equal(shares().length, before);
    dispatchTaskId = taskId;
    return { body, taskId };
  }

  async function stage(taskId) {
    await worker.tick();
    const task = await request(`/api/tasks/${taskId}`);
    assert.equal(task.state, "blocked");
    assert.equal(task.reason, "provider_approval_required");
    assert.deepEqual(task.action, expectedReview);
    assert.equal(task.result?.receipt, undefined);
    const { id, question, details, choices } = task.providerApproval;
    assert.match(id, /^[a-f0-9-]{36}$/);
    assert.equal(question, "Allow sharing the approved Drive file as Viewer?");
    assert.match(details, /person or a group.*editable.*notify/);
    assert.deepEqual(choices, ["ALLOW_ONCE", "DENY_ONCE"]);
    assert.equal(shares().length, 1);
    assert.deepEqual(permissions, [owner]);
    return id;
  }

  const choose = (taskId, reference, decision, options) => request(`/api/tasks/${taskId}/provider-approval`, { body: { reference, decision }, ...options });
  return { request, review, enqueue, stage, choose, tick: () => worker.tick(), calls, shares, permissions: () => permissions,
    removeViewer() { permissions = [owner]; },
    storedReceipt(taskId) {
      const freshStore = createStore(join(dataDir, "tasks.sqlite"));
      try { return freshStore.externalActionReceipt(taskId); } finally { freshStore.close(); }
    },
    expireReview: () => { reviewOffset = 15 * 60_000; }, resetReviewClock: () => { reviewOffset = 0; } };
}

test("Drive share expires unsubmitted reviews and verifies one separately confirmed share through the dashboard API", async t => {
  const flow = await fixture(t);
  const { driveShare } = await flow.request("/api/external-actions");
  assert.deepEqual(driveShare, { status: "connected", bindingId: link.bindingId, actor: link.actor,
    fileId: link.fileId, parentId: link.parentId, fileName: link.fileName });
  await flow.request("/api/drive/file-share-review", { body: { ...reviewInput, fileId: "different-file" }, status: 409 });
  assert.equal(flow.calls.length, 0);

  const expired = await flow.review();
  flow.expireReview();
  await flow.request("/api/tasks", { body: { mode: "external-action", runner: "local", grant: true, requestId: randomUUID(), action: expired }, status: 409 });
  assert.deepEqual((await flow.request("/api/tasks")).tasks, []);
  flow.resetReviewClock();

  const action = await flow.review();
  const { body, taskId } = await flow.enqueue(action);
  flow.expireReview();
  assert.deepEqual(await flow.request("/api/tasks", { body }), { taskId, created: false });
  await flow.request("/api/tasks", { body: { ...body, action: { ...action, reviewSha256: "0".repeat(64) } }, status: 409 });
  flow.resetReviewClock();

  const reference = await flow.stage(taskId);
  await flow.request(`/api/tasks/${taskId}`, { authenticated: false, status: 401 });
  await flow.choose(taskId, reference, "ALLOW_ONCE", { requestOrigin: "https://not-the-loopback-origin.invalid", status: 403 });
  await flow.choose(taskId, randomUUID(), "ALLOW_ONCE", { status: 409 });
  await flow.choose(taskId, reference, "ALLOW_RESOURCE_ALWAYS", { status: 409 });
  await flow.choose(taskId, reference, "ALLOW_ONCE");
  await flow.choose(taskId, reference, "ALLOW_ONCE", { status: 409 });
  assert.equal(flow.shares().length, 1);
  await flow.tick();

  const task = await flow.request(`/api/tasks/${taskId}`);
  assert.equal(task.state, "completed");
  assert.equal(task.actionDispatched, true);
  assert.equal(task.providerApproval, undefined);
  assert.equal(task.result.verified, true);
  assert.deepEqual(task.action, expectedReview);
  assert.deepEqual(task.result.receipt, expectedReceipt);
  assert.deepEqual(flow.permissions(), [owner, viewer]);
  const continuationIndex = flow.calls.indexOf(flow.shares()[1]);
  assert.deepEqual(flow.calls.slice(continuationIndex + 1).map(call => call.name),
    ["get_file_metadata", "get_file_permissions", "download_file_content", "get_file_permissions", "get_file_metadata"]);
  assert.deepEqual(await flow.request("/api/tasks", { body }), { taskId, created: false });
  await flow.tick();
  assert.equal(flow.shares().length, 2);
});

test("Drive share records an explicit provider denial without a permission or verified receipt", async t => {
  const flow = await fixture(t, "deny");
  const action = await flow.review();
  const { body, taskId } = await flow.enqueue(action);
  const reference = await flow.stage(taskId);
  await flow.choose(taskId, reference, "DENY_ONCE");
  await flow.tick();

  const task = await flow.request(`/api/tasks/${taskId}`);
  assert.equal(task.state, "blocked");
  assert.equal(task.reason, "drive_share_denied");
  assert.equal(task.actionDispatched, false);
  assert.equal(task.providerApproval, undefined);
  assert.equal(task.result.verified, undefined);
  assert.equal(task.result.receipt, undefined);
  assert.deepEqual(flow.permissions(), [owner]);
  await flow.choose(taskId, reference, "ALLOW_ONCE", { status: 409 });
  assert.deepEqual(await flow.request("/api/tasks", { body }), { taskId, created: false });
  await flow.tick();
  assert.equal(flow.shares().length, 2);
});

test("Drive share reserves an uncertain effect and recovers the exact current permission with read-only evidence", async t => {
  const flow = await fixture(t, "lost");
  const action = await flow.review();
  const duplicate = await flow.review();
  assert.notEqual(duplicate.approvalId, action.approvalId);
  const { body, taskId } = await flow.enqueue(action);
  const reference = await flow.stage(taskId);
  await flow.choose(taskId, reference, "ALLOW_ONCE");
  await flow.tick();

  const task = await flow.request(`/api/tasks/${taskId}`);
  assert.equal(task.state, "blocked");
  assert.equal(task.reason, "action_outcome_unknown");
  assert.equal(task.actionDispatched, true);
  assert.equal(task.result.verified, undefined);
  assert.equal(task.result.receipt, undefined);
  assert.equal(task.providerApproval, undefined);
  assert.equal(task.shareReviewPending, true);
  assert.deepEqual(flow.permissions(), [owner, viewer]);
  await flow.request(`/api/tasks/${taskId}/retry`, { body: {}, status: 409 });
  await flow.choose(taskId, reference, "ALLOW_ONCE", { status: 409 });
  assert.deepEqual(await flow.request("/api/tasks", { body: { ...body, requestId: randomUUID() } }), { taskId, created: false });
  await flow.request("/api/tasks", { body: { ...body, action: duplicate, requestId: randomUUID() }, status: 409 });
  assert.deepEqual(await flow.request("/api/tasks", { body }), { taskId, created: false });

  const path = `/api/tasks/${taskId}`;
  const checkPath = path + "/check-drive-share";
  const start = flow.calls.length;
  await flow.request(checkPath, { body: { fileId: "different-file" }, status: 400 });
  await flow.request(checkPath, { body: {}, authenticated: false, status: 401 });
  await flow.request(checkPath, { body: {}, requestOrigin: "https://not-the-loopback-origin.invalid", status: 403 });
  assert.equal(flow.calls.length, start);
  assert.deepEqual(await flow.request(checkPath, { body: {} }), { status: "verified" });
  assert.deepEqual(flow.calls.slice(start).map(call => call.name),
    ["get_file_metadata", "get_file_permissions", "download_file_content", "get_file_permissions", "get_file_metadata"]);
  const recovered = await flow.request(path);
  assert.equal(recovered.state, "completed");
  assert.equal(recovered.reason, null);
  assert.equal(recovered.shareReviewPending, undefined);
  assert.equal(recovered.actionDispatched, true);
  assert.equal(recovered.result.verified, true);
  assert.equal(recovered.result.text, "Google Drive currently shows Viewer access for the approved address.");
  assert.deepEqual(recovered.result.receipt, expectedReceipt);
  const { files: exportedFiles, ...verifiedResult } = recovered.result;
  assert.deepEqual(exportedFiles, []);
  assert.deepEqual(flow.storedReceipt(taskId), verifiedResult);
  const checked = flow.calls.length;
  await flow.request(checkPath, { body: {}, status: 409 });
  await flow.request(path + "/acknowledge-drive-share", { body: { acceptUnconfirmed: true }, status: 409 });
  flow.expireReview();
  assert.deepEqual(await flow.request("/api/tasks", { body }), { taskId, created: false });
  await flow.tick();
  assert.equal(flow.calls.length, checked);
  assert.equal(flow.shares().length, 2);
  assert.equal((await flow.request("/api/tasks")).tasks.length, 1);
});

for (const revoke of [false, true]) {
  test(`an unresolved Drive readback preserves the reservation until explicit acknowledgment${revoke ? " after revocation" : ""}`, async t => {
    const flow = await fixture(t, "lost");
    const { body, taskId } = await flow.enqueue(await flow.review());
    const reference = await flow.stage(taskId);
    await flow.choose(taskId, reference, "ALLOW_ONCE");
    await flow.tick();
    flow.removeViewer();
    const path = `/api/tasks/${taskId}`;
    const checkPath = path + "/check-drive-share";
    const acknowledgePath = path + "/acknowledge-drive-share";
    const start = flow.calls.length;
    assert.deepEqual(await flow.request(checkPath, { body: {} }), { status: "unconfirmed" });
    assert.deepEqual(flow.calls.slice(start).map(call => call.name), ["get_file_metadata", "get_file_permissions"]);
    const awaiting = await flow.request(path);
    assert.equal(awaiting.reason, "action_outcome_unknown");
    assert.equal(awaiting.shareReviewPending, true);
    assert.equal(flow.storedReceipt(taskId), undefined);

    const alternate = command(await flow.review("alternative@example.invalid"));
    await flow.request("/api/tasks", { body: alternate, status: 409 });
    if (revoke) {
      assert.deepEqual(await flow.request(path + "/revoke", { body: {} }), { ok: true });
      const revoked = await flow.request(path);
      assert.equal(revoked.reason, "grant_revoked");
      assert.equal(revoked.shareReviewPending, true);
      const beforeDenied = flow.calls.length;
      await flow.request(checkPath, { body: {}, status: 409 });
      assert.equal(flow.calls.length, beforeDenied);
      await flow.request("/api/tasks", { body: alternate, status: 409 });
    }
    const beforeAck = flow.calls.length;
    await flow.request(acknowledgePath, { body: { acceptUnconfirmed: false }, status: 400 });
    await flow.request(acknowledgePath, { body: { acceptUnconfirmed: true, fileId: "other-file" }, status: 400 });
    await flow.request(acknowledgePath, { body: { acceptUnconfirmed: true }, authenticated: false, status: 401 });
    await flow.request("/api/tasks", { body: alternate, status: 409 });
    assert.deepEqual(await flow.request(acknowledgePath, { body: { acceptUnconfirmed: true } }), { changed: true });
    await flow.request(acknowledgePath, { body: { acceptUnconfirmed: true }, status: 409 });
    await flow.request(checkPath, { body: {}, status: 409 });
    assert.equal(flow.calls.length, beforeAck);
    const closed = await flow.request(path);
    assert.equal(closed.state, "blocked");
    assert.equal(closed.reason, "drive_share_unconfirmed");
    assert.equal(closed.shareReviewPending, undefined);
    assert.equal(closed.result.verified, undefined);
    assert.equal(flow.storedReceipt(taskId), undefined);
    await flow.request(path + "/retry", { body: {}, status: 409 });
    assert.deepEqual(await flow.request("/api/tasks", { body }), { taskId, created: false });
    await flow.tick();
    assert.equal(flow.shares().length, 2);
    const newTask = await flow.request("/api/tasks", { body: alternate, status: 201 });
    assert.notEqual(newTask.taskId, taskId);
    assert.equal((await flow.request(`/api/tasks/${newTask.taskId}`)).action.recipientEmail, "alternative@example.invalid");
    assert.equal(flow.shares().length, 2);
  });
}
