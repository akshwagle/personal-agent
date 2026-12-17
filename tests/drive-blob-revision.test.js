import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createDriveBlobRevisionTransport, createDriveBlobRevisionWriter, driveBlobRevisionAction, driveBlobRevisionOperation } from "../src/drive-blob-revision.js";
import { driveWriteScope } from "../src/drive-writer.js";

const target = Object.freeze({ bindingId: "a".repeat(48), actor: "owner@example.invalid", subject: "fixture-owner", fileId: "selected-file" });
const parentId = "selected-parent";
const ownerPermissionId = "owner-permission";
const fileName = "Reviewed text.txt";
const mimeType = "text/plain";
const oldText = "\uFEFFOriginal tea 🍵\r\n";
const content = "New values\r\nSecond line. 🍵";
const oldEtag = '"prior/tag+2026="';
const newEtag = '"next/tag+2026="';
const newRevision = "new-blob-revision";
const token = "fixture-private-opaque-token";
const requestState = "fixture-private-request-state";
const checksum = bytes => createHash("sha256").update(bytes).digest("hex");
const owner = { id: ownerPermissionId, type: "user", role: "owner", emailAddress: target.actor };
const action = Object.freeze({ ...target, operation: driveBlobRevisionOperation, parentId, name: fileName, mimeType, etag: oldEtag,
  previousSha256: checksum(oldText), ownerPermissionId, approvedAudience: "owner-only", content, acceptConcurrentSharingRisk: true });

function challenge() {
  return { resultType: "input_required", requestState, inputRequests: { approval_choice: { method: "elicitation/create",
    params: { mode: "form", message: `Provider says ${requestState}`, requestedSchema: { type: "object", required: ["approval_choice"],
      properties: { approval_choice: { type: "string", title: `Provider title ${requestState}`, enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"] } },
    } },
  } } };
}

function rejected(reason, status = "FAILED_PRECONDITION") {
  return { resultType: "complete", isError: true, _meta: { "google.com/error": { status,
    details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "mcp.googleapis.com", reason }],
  } } };
}

function fixture() {
  let grants = { ...target, parentId, ownerPermissionId, fileName, mimeType, parentAccess: "user-selected", scope: driveWriteScope,
    standardTier: true, consumerAccount: true, credentialVersion: "fixture-credential-version", token };
  const calls = [];
  const phases = [];
  const state = { allow: true, now: Date.now(), etag: oldEtag, bytes: Buffer.from(oldText), effects: 0,
    metadata: {}, permissions: [owner], staged: false, beforeUpload: null, afterUpload: null, badRevision: null, download: {},
    loseResponse: false, uploadReply: null };
  const transport = createDriveBlobRevisionTransport({ readGrant(id) {
    assert.equal(id, target.bindingId);
    return grants;
  }, async fetcher(destination, request) {
    assert.equal(destination, "https://drivemcp.googleapis.com/mcp/v1");
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.Authorization, `Bearer ${token}`);
    const rpc = JSON.parse(request.body);
    assert.equal(rpc.method, "tools/call");
    assert.deepEqual(rpc.params._meta["io.modelcontextprotocol/clientCapabilities"], { elicitation: { form: {} } });
    const { name, arguments: args, requestState: requestRef, inputResponses } = rpc.params;
    calls.push({ name, args, requestRef, inputResponses });
    assert.equal(args.fileId, target.fileId);
    const complete = structuredContent => ({ resultType: "complete", structuredContent });
    let result;
    switch (name) {
      case "get_file_metadata":
        assert.equal(args.excludeContentSnippets, true);
        assert.equal(args.includeRichMetadata, true);
        result = complete({ id: target.fileId, owner: target.actor, parentId, title: fileName, mimeType, etag: state.etag, trashed: false,
          visibility: "PRIVATE", capabilities: { canEdit: true }, fileSize: String(state.bytes.byteLength), ...state.metadata });
        break;
      case "get_file_permissions":
        result = complete({ permissions: state.permissions });
        break;
      case "download_file_content":
        result = complete({ id: target.fileId, title: fileName, mimeType, content: state.bytes.toString("base64"), ...state.download });
        break;
      case "upload_file_revision":
        assert.ok(phases.length > 0);
        assert.deepEqual(args, { fileId: target.fileId, contentMimeType: mimeType, base64Content: Buffer.from(content).toString("base64"), etag: oldEtag });
        if (state.staged && requestRef === undefined) {
          result = challenge();
          break;
        }
        if (state.staged) assert.equal(requestRef, requestState);
        if (inputResponses?.approval_choice?.content.approval_choice === "DENY_ONCE") {
          result = rejected("UserDeniedAction");
          break;
        }
        state.beforeUpload?.();
        if (args.etag !== state.etag) {
          result = rejected("FileVersionChanged");
          break;
        }
        state.effects++;
        state.bytes = Buffer.from(args.base64Content, "base64");
        state.etag = newEtag;
        state.afterUpload?.();
        if (state.loseResponse) throw new Error("Private provider diagnostic");
        result = { ...complete({ id: newRevision, mimeType, fileEtag: newEtag, ...state.badRevision }), ...state.uploadReply };
        break;
      default: assert.fail(`Unexpected Drive tool ${name}`);
    }
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  } });
  const writer = createDriveBlobRevisionWriter({ transport, now: () => state.now });
  const authorize = proposal => state.allow && (proposal.operation === undefined ? proposal.fileId === target.fileId : proposal.content === content);
  function checkpoint(phase) {
    return value => {
      assert.deepEqual(value, { fileId: target.fileId, parentId, sha256: checksum(content) });
      if (phases.includes(phase)) return false;
      phases.push(phase);
      return true;
    };
  }
  return { state, calls, phases, transport, writer, authorize, changeGrant(update) { grants = { ...grants, ...update }; },
    inspect: () => writer.inspect(target, { authorize }), start: (overrides = {}) => writer.start(action, { authorize, begin: checkpoint("initial"), ...overrides }),
    confirm: (reply, decision, overrides = {}) => reply.confirm({ decision, authorize, begin: checkpoint("continuation"), ...overrides }),
    uploads: () => calls.filter(call => call.name === "upload_file_revision") };
}

test("Drive text revision inspects exact prior bytes and reads back the new revision through the fixed MCP tools", async () => {
  const f = fixture();
  const { previousText, ...review } = await f.inspect();
  assert.equal(previousText, oldText);
  assert.deepEqual(review, { ...target, name: fileName, parentId, mimeType, ownerPermissionId, etag: oldEtag,
    previousSha256: checksum(oldText), approvedAudience: "owner-only" });
  assert.equal(f.uploads().length, 0);
  const { receipt } = await f.start();
  assert.deepEqual(receipt, { outcome: "updated", fileId: target.fileId, parentId, sha256: checksum(content), previousSha256: checksum(oldText),
    revisionId: newRevision, previousEtag: oldEtag, etag: newEtag, bytes: Buffer.byteLength(content), observedAudience: "owner-only" });
  assert.deepEqual(f.calls.filter(call => call.name === "download_file_content").map(call => call.args),
    [{ fileId: target.fileId }, { fileId: target.fileId }, { fileId: target.fileId, revisionId: newRevision }]);
  assert.deepEqual(f.phases, ["initial"]);
  assert.equal(f.state.effects, 1);
});

test("Drive text revision rejects unsupported exact fields, invalid prior text and changed sharing or ownership before dispatch", async () => {
  for (const changed of [ { content: "" }, { content: "x".repeat(16_385) }, { content: oldText }, { content: "unsafe\x01" },
    { mimeType: "application/vnd.google-apps.document" }, { acceptConcurrentSharingRisk: false }, { approvedAudience: "anyone" }, { previousText: oldText } ]) {
    assert.equal(driveBlobRevisionAction({ ...action, ...changed }), null);
  }
  for (const metadata of [{ parentId: "outside" }, { title: "Different.txt" }, { owner: "different@example.invalid" }, { readOnly: true },
    { capabilities: { canEdit: false } }, { visibility: "PUBLIC" }, { sharedDriveId: "shared-parent" }, { etag: "newer-before-dispatch" }]) {
    const f = fixture();
    f.state.metadata = metadata;
    await assert.rejects(f.start(), { code: "drive_revision_stale" });
    assert.equal(f.uploads().length, 0);
    assert.deepEqual(f.phases, []);
  }
  for (const permissions of [[{ ...owner, id: "other-owner-id" }], [{ ...owner, pendingOwner: true }], [owner, { type: "user", role: "reader" }]]) {
    const f = fixture();
    f.state.permissions = permissions;
    await assert.rejects(f.inspect(), { code: "drive_revision_stale" });
    assert.equal(f.calls.some(call => call.name === "download_file_content"), false);
  }
  for (const bytes of [Buffer.from([0xff]), Buffer.from("A\0B"), Buffer.from("x".repeat(16_385))]) {
    const f = fixture();
    f.state.bytes = bytes;
    await assert.rejects(f.inspect(), { code: "drive_revision_stale" });
    assert.equal(f.uploads().length, 0);
  }
  for (const grant of [{ parentAccess: "app-created" }, { scope: "https://www.googleapis.com/auth/drive" }, { ownerPermissionId: undefined }]) {
    const f = fixture();
    f.changeGrant(grant);
    await assert.rejects(f.start(), { code: "drive_revision_identity" });
    assert.deepEqual(f.calls, []);
  }
  const changedBytes = fixture();
  changedBytes.state.bytes = Buffer.from("Different contents");
  await assert.rejects(changedBytes.start(), { code: "drive_revision_stale" });
  assert.equal(changedBytes.uploads().length, 0);
});

test("Drive text revision stages only one-time provider choices and sends one exact continuation", async () => {
  const f = fixture();
  f.state.staged = true;
  const reply = await f.start();
  assert.deepEqual(reply.prompt.choices, ["ALLOW_ONCE", "DENY_ONCE"]);
  assert.ok(!JSON.stringify(reply).includes(requestState));
  assert.equal(f.state.effects, 0);
  await assert.rejects(f.confirm(reply, "ALLOW_TOOL_ALWAYS"), { code: "drive_revision_scope" });
  const calls = await Promise.allSettled([f.confirm(reply, "ALLOW_ONCE"), f.confirm(reply, "ALLOW_ONCE")]);
  assert.equal(calls[0].value.revisionId, newRevision);
  assert.equal(calls[1].reason.code, "drive_revision_confirmation");
  assert.equal(f.state.effects, 1);
  assert.deepEqual(f.phases, ["initial", "continuation"]);
  assert.deepEqual(f.uploads().map(call => call.requestRef), [undefined, requestState]);
  assert.deepEqual(f.uploads()[0].args, f.uploads()[1].args);
  assert.deepEqual(f.uploads()[1].inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
});

test("Drive text revision fences revoked, changed, expired and denied staged operations", async () => {
  for (const [change, code] of [
    [f => { f.state.allow = false; }, "drive_revision_scope"], [f => f.changeGrant({ credentialVersion: "different-version" }), "drive_revision_identity"],
    [f => f.changeGrant({ ownerPermissionId: "changed-owner-permission" }), "drive_revision_identity"],
    [f => { f.state.etag = "different-version"; }, "drive_revision_stale"],
    [f => { f.state.now += 90_000; }, "drive_revision_confirmation"],
  ]) {
    const f = fixture();
    f.state.staged = true;
    const reply = await f.start();
    change(f);
    await assert.rejects(f.confirm(reply, "ALLOW_ONCE"), { code });
    assert.equal(f.uploads().length, 1);
    assert.equal(f.state.effects, 0);
  }
  const f = fixture();
  f.state.staged = true;
  const reply = await f.start();
  await assert.rejects(f.confirm(reply, "DENY_ONCE"), { code: "drive_revision_denied" });
  assert.equal(f.uploads().length, 2);
  assert.equal(f.state.effects, 0);
});

test("Drive upload passes the reviewed etag through to the provider and blocks a race without applying a change", async () => {
  const f = fixture();
  f.state.beforeUpload = () => { f.state.etag = "editor-raced-after-last-read"; };
  await assert.rejects(f.start(), { code: "drive_revision_unknown" });
  assert.equal(f.state.effects, 0);
  assert.equal(f.uploads().length, 1);
  assert.equal(f.uploads()[0].args.etag, oldEtag);
  assert.equal(f.state.bytes.toString("utf8"), oldText);
});

test("Drive reports lost or mismatched post-dispatch evidence without replaying the upload", async () => {
  for (const change of [f => { f.state.loseResponse = true; }, f => { f.state.badRevision = { fileEtag: oldEtag }; },
    f => { f.state.badRevision = { publishMetadata: {} }; }, f => { f.state.afterUpload = () => { f.state.etag = "edited-again"; }; },
    f => { f.state.afterUpload = () => { f.state.permissions = [owner, { type: "user", role: "reader" }]; }; },
    f => { f.state.afterUpload = () => { f.state.download = { content: Buffer.alloc(Buffer.byteLength(content)).toString("base64") }; }; } ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.start(), error => error.code === "drive_revision_unknown" && error.evidence?.fileId === target.fileId &&
      error.evidence?.sha256 === checksum(content) && !JSON.stringify(error).includes(token));
    await assert.rejects(f.start());
    assert.equal(f.uploads().length, 1);
    assert.equal(f.state.effects, 1);
  }
});

test("Drive revision transport cannot read or upload a different file, change sharing, or invent a version", async () => {
  const f = fixture();
  const proof = f.transport.verify(target);
  assert.ok(!JSON.stringify(proof).includes(token));
  await f.inspect();
  const call = (name, args) => f.transport.call({ ...target, credentialVersion: proof.credentialVersion, params: { name, arguments: args } });
  for (const [name, args] of [["get_file_metadata", { fileId: "outside-file", excludeContentSnippets: true, includeRichMetadata: true }],
    ["update_file", { fileId: target.fileId, etag: oldEtag, title: "Different.txt" }],
    ["download_file_content", { fileId: target.fileId, revisionId: "unapproved-history" }],
    ["upload_file_revision", { fileId: target.fileId, etag: "invented-version", contentMimeType: mimeType, base64Content: "YQ==" }]]) {
    await assert.rejects(call(name, args), { code: "drive_revision_scope" });
  }
  assert.equal(f.calls.length, 5);
  assert.equal(f.uploads().length, 0);
});

test("Drive revision keeps contradictory upload and confirmation fields uncertain", async () => {
  for (const envelope of [challenge(), { resultType: "complete", requestState }, rejected("UserDeniedAction")]) {
    const f = fixture();
    f.state.uploadReply = envelope;
    await assert.rejects(f.start(), { code: "drive_revision_unknown", evidence: {
      fileId: target.fileId, parentId, sha256: checksum(content),
    } });
    assert.equal(f.uploads().length, 1);
    assert.equal(f.state.effects, 1);
    assert.deepEqual(f.phases, ["initial"]);
    assert.equal(f.calls.at(-1).name, "upload_file_revision");
  }
});
