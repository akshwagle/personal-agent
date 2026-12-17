import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createDriveTextUploadWriter, driveTextUploadAction, driveTextUploadOperation, DriveTextUploadError } from "../src/drive-text-upload.js";
import { driveFolderMime } from "../src/drive-limited-folder.js";
import { driveWriteScope } from "../src/drive-writer.js";

const digest = text => createHash("sha256").update(text, "utf8").digest("hex");
const target = Object.freeze({ bindingId: "a".repeat(48), actor: "owner@example.invalid", subject: "owner-subject", parentId: "PICKER_FOLDER" });
const parentName = "Private uploads";
const parentEtag = '"folder-review-1"';
const content = "\uFEFFExample résumé 🌿\r\nExact line ending.\n";
const name = "Résumé.txt";
const fileId = "CREATED_BLOB";
const mimeType = "text/plain";
const owner = { id: "PERMISSION_OWNER", role: "owner", type: "user", emailAddress: target.actor, pendingOwner: false };
const outsider = { id: "OTHER", role: "reader", type: "user", emailAddress: "other@example.invalid", view: "metadata" };
const currentGrant = { ...target, ownerPermissionId: owner.id, credentialVersion: target.bindingId, scope: driveWriteScope, standardTier: true,
  consumerAccount: true, parentAccess: "user-selected", token: "fixture-access-token-never-exposed" };
const approved = { operation: driveTextUploadOperation, ...target, parentName, parentEtag, ownerPermissionId: owner.id, credentialVersion: target.bindingId,
  approvedAudience: "owner-only", name, content, contentSha256: digest(content), acceptConcurrentSharingRisk: true };
const args = { title: name, contentMimeType: mimeType, base64Content: Buffer.from(content).toString("base64"), parentId: target.parentId,
  disableConversionToGoogleType: true };
const receipt = { outcome: "created", fileId, parentId: target.parentId, sha256: digest(content), bytes: Buffer.byteLength(content), observedAudience: "owner-only" };
const challenge = { resultType: "input_required", requestState: "provider-state-not-for-display", inputRequests: { approval_choice: {
  method: "elicitation/create", params: { mode: "form", message: "Approve this change.", requestedSchema: { type: "object",
    required: ["approval_choice"], properties: { approval_choice: { type: "string", title: "Choose", enum: ["ALLOW_ONCE", "DENY_ONCE"] } } } },
} } };
const complete = data => ({ resultType: "complete", structuredContent: data });
const denial = { resultType: "complete", isError: true, _meta: { "google.com/error": { details: [
  { "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "mcp.googleapis.com", reason: "UserDeniedAction" },
] } } };

function fixture({ prompt = false } = {}) {
  const state = { calls: [], begins: [], time: 1000, grant: currentGrant, parent: {}, child: {}, parentPermissions: [owner], childPermissions: [owner],
    created: false, previews: [] };
  const metadata = (id, updates) => id === target.parentId ? { id, title: parentName, mimeType: driveFolderMime, owner: target.actor,
    etag: state.created ? '"folder-after-add"' : parentEtag, trashed: false, visibility: "PRIVATE", inheritedPermissionsDisabled: true,
    capabilities: { canAddChildren: true }, ...updates } : { id, title: name, parentId: target.parentId, mimeType, etag: '"created-etag-1"',
    owner: target.actor, fileSize: String(Buffer.byteLength(content)), trashed: false, visibility: "PRIVATE", ...updates };
  const writer = createDriveTextUploadWriter({ now: () => state.time, readGrant(bindingId) {
    assert.equal(bindingId, target.bindingId);
    return state.grant;
  }, async fetcher(endpoint, request) {
    assert.equal(endpoint, "https://drivemcp.googleapis.com/mcp/v1");
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.Authorization, `Bearer ${currentGrant.token}`);
    const { id, method, params } = JSON.parse(request.body);
    assert.equal(method, "tools/call");
    const { name: tool, arguments: args } = params;
    state.calls.push(params);
    state.onCall?.(tool, args, state.calls.length);
    let result = state.reply?.(params, state.calls.length);
    if (!result) {
      if (tool === "get_file_metadata") {
        assert.deepEqual(args, { fileId: args.fileId, excludeContentSnippets: true, includeRichMetadata: true });
        assert.ok([target.parentId, fileId].includes(args.fileId));
        result = complete(metadata(args.fileId, args.fileId === fileId ? state.child : state.parent));
      } else if (tool === "get_file_permissions") {
        assert.deepEqual(args, { fileId: args.fileId });
        assert.ok([target.parentId, fileId].includes(args.fileId));
        result = complete({ permissions: args.fileId === fileId ? state.childPermissions : state.parentPermissions });
      } else if (tool === "download_file_content") {
        assert.deepEqual(args, { fileId });
        result = complete({ id: fileId, title: name, mimeType, content: Buffer.from(content).toString("base64") });
      } else {
        assert.equal(tool, "create_file");
        if (prompt && !params.requestState) result = challenge;
        else if (params.inputResponses?.approval_choice?.content?.approval_choice === "DENY_ONCE") result = denial;
        else {
          state.created = true;
          result = complete(metadata(fileId));
        }
      }
    }
    return Response.json({ id, jsonrpc: "2.0", result });
  } });
  const options = { authorize: exact => exact?.operation === driveTextUploadOperation || exact?.parentId === target.parentId,
    begin(evidence) { state.begins.push({ evidence, after: state.calls.length }); return true; } };
  return { state, writer, options, creations: () => state.calls.filter(params => params.name === "create_file") };
}

const failWith = (code, evidence) => error => {
  assert.ok(error instanceof DriveTextUploadError);
  assert.equal(error.code, code);
  assert.deepEqual(error.evidence, evidence);
  assert.doesNotMatch(JSON.stringify(error), /fixture-access-token|résumé|provider-state/);
  return true;
};

test("inspects one Picker parent and verifies the exact UTF-8 bytes on a newly created private blob", async () => {
  const { writer, options, state, creations } = fixture();
  const proof = await writer.inspect(target, { authorize: exact => { assert.deepEqual(exact, target); return true; } });
  assert.deepEqual(proof, { ...target, parentName, parentEtag, ownerPermissionId: owner.id, credentialVersion: target.bindingId, approvedAudience: "owner-only" });
  assert.equal(creations().length, 0);
  state.calls.length = 0;
  assert.deepEqual(await writer.start(approved, { ...options, authorize: exact => { assert.deepEqual(exact, approved); return true; } }), { receipt });
  assert.deepEqual(creations().map(item => item.arguments), [args]);
  assert.deepEqual(state.calls.map(item => [item.name, item.arguments.fileId]), [
    ["get_file_metadata", target.parentId], ["get_file_permissions", target.parentId], ["get_file_metadata", target.parentId],
    ["create_file", undefined], ["get_file_metadata", fileId], ["get_file_permissions", fileId], ["download_file_content", fileId],
    ["get_file_permissions", fileId], ["get_file_metadata", fileId], ["get_file_metadata", target.parentId],
    ["get_file_permissions", target.parentId], ["get_file_metadata", target.parentId],
  ]);
  assert.deepEqual(state.begins, [{ evidence: { parentId: target.parentId }, after: 3 }]);
  assert.equal(Object.isFrozen(driveTextUploadAction(approved)), true);
});

test("rejects incomplete approvals, invalid Unicode or bytes, and drifted or broader grants before any mutation", async () => {
  const { writer, options, state, creations } = fixture();
  for (const patch of [{ contentSha256: "0".repeat(64) }, { content: "bad\ud800" }, { content: "x\0" }, { content: "🌿".repeat(4097) },
    { name: "../file.txt" }, { acceptConcurrentSharingRisk: false }, { parentId: "root" }, { approvedAudience: "shared" }, { url: "https://other.invalid" }]) {
    assert.equal(driveTextUploadAction({ ...approved, ...patch }), null);
    await assert.rejects(writer.start({ ...approved, ...patch }, options), failWith("drive_upload_scope"));
  }
  for (const patch of [{ scope: "https://www.googleapis.com/auth/drive" }, { parentAccess: "unspecified" }, { ownerPermissionId: "CHANGED" },
    { credentialVersion: "b".repeat(48) }, { actor: "other@example.invalid" }, { standardTier: false }, { consumerAccount: false }]) {
    state.grant = { ...currentGrant, ...patch };
    await assert.rejects(writer.start(approved, options), failWith("drive_upload_identity"));
  }
  state.grant = currentGrant;
  await assert.rejects(writer.start(approved, { ...options, authorize: () => Promise.resolve(true) }), failWith("drive_upload_scope"));
  assert.equal(state.calls.length, 0);
  for (const patch of [{ etag: '"new-etag"' }, { title: "Renamed" }, { inheritedPermissionsDisabled: false }, { sharedDriveId: "SHARED_DRIVE" },
    { visibility: "UNLISTED" }, { trashed: true }, { shortcutDetails: { targetId: "OTHER" } }]) {
    state.parent = patch;
    await assert.rejects(writer.start(approved, options), failWith("drive_upload_stale"));
  }
  state.parent = {};
  state.parentPermissions = [owner, outsider];
  await assert.rejects(writer.start(approved, options), failWith("drive_upload_stale"));
  state.parentPermissions = [{ ...owner, id: "CHANGED" }];
  await assert.rejects(writer.start(approved, options), failWith("drive_upload_stale"));
  state.parentPermissions = [owner];
  await assert.rejects(writer.start(approved, { ...options, begin: () => false }), failWith("drive_upload_scope"));
  assert.equal(creations().length, 0);
});

test("refreshes the approved parent before one Google confirmation and keeps provider state private", async () => {
  const { writer, options, state, creations } = fixture({ prompt: true });
  const pending = await writer.start(approved, options);
  assert.deepEqual(Object.keys(pending.prompt).sort(), ["choices", "details", "expiresAt", "question"]);
  assert.deepEqual(pending.prompt.choices, ["ALLOW_ONCE", "DENY_ONCE"]);
  assert.equal(pending.prompt.expiresAt, 91_000);
  assert.doesNotMatch(JSON.stringify(pending), /provider-state|fixture-access-token|owner-subject|résumé/);
  assert.equal(creations().length, 1);
  const first = pending.confirm({ ...options, decision: "ALLOW_ONCE" });
  await assert.rejects(pending.confirm({ ...options, decision: "ALLOW_ONCE" }), failWith("drive_upload_confirmation"));
  assert.deepEqual(await first, receipt);
  assert.deepEqual(creations().map(item => item.arguments), [args, args]);
  assert.equal(creations()[1].requestState, challenge.requestState);
  assert.deepEqual(creations()[1].inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
  assert.deepEqual(state.begins.map(item => item.after), [3, 7]);
});

test("confirmation cannot replay after expiry, cancellation, revoked authority or a widened parent ACL", async () => {
  for (const [change, code] of [
    [(state, next) => { state.time = 91_000; }, "drive_upload_confirmation"],
    [(state, next) => { next.signal = AbortSignal.abort(); }, "drive_upload_cancelled"],
    [(state, next) => { next.authorize = () => false; }, "drive_upload_scope"],
    [state => { state.parentPermissions = [owner, outsider]; }, "drive_upload_stale"],
    [state => { state.parent = { etag: '"new-etag"' }; }, "drive_upload_stale"],
    [state => { state.grant = { ...currentGrant, token: "new-token-same-credential-version" }; }, "drive_upload_identity"],
  ]) {
    const { writer, options, state, creations } = fixture({ prompt: true });
    const pending = await writer.start(approved, options);
    const next = { ...options, decision: "ALLOW_ONCE" };
    change(state, next);
    await assert.rejects(pending.confirm(next), failWith(code));
    assert.equal(creations().length, 1);
  }
  const { writer, options, state, creations } = fixture({ prompt: true });
  const pending = await writer.start(approved, options);
  await assert.rejects(pending.confirm({ ...options, decision: "DENY_ONCE" }), failWith("drive_upload_denied"));
  assert.equal(creations().length, 2);
  assert.equal(state.created, false);
});

test("uncertain create or mismatched child never triggers recovery by name, another create, or deletion", async () => {
  for (const change of [
    state => { state.reply = ({ name }) => { if (name === "create_file") throw new Error("lost acknowledgement"); }; },
    state => { state.reply = ({ name }) => name === "create_file" && complete({ id: fileId, mimeType, parentId: "WRONG", title: "Résumé.txt", etag: '"created-etag-1"' }); },
    state => { state.reply = ({ name }) => name === "create_file" && { ...challenge, requestState: "" }; },
  ]) {
    const { writer, options, state, creations } = fixture();
    change(state);
    await assert.rejects(writer.start(approved, options), failWith("drive_upload_unknown", { parentId: target.parentId }));
    assert.equal(creations().length, 1);
    assert.equal(state.calls.length, 4);
  }
  for (const change of [
    state => { state.childPermissions = [owner, outsider]; },
    state => { state.child = { etag: '"wrong-etag"' }; },
    state => { state.reply = ({ name: tool }) => tool === "download_file_content" && complete({ id: fileId, title: name, mimeType,
      content: Buffer.from(content.replace("\r\n", "\n")).toString("base64") }); },
    state => { state.onCall = tool => { if (tool === "download_file_content") state.parentPermissions = [owner, outsider]; }; },
    state => { state.onCall = tool => { if (tool === "download_file_content") state.grant = null; }; },
  ]) {
    const { writer, options, state, creations } = fixture();
    change(state);
    await assert.rejects(writer.start(approved, options), failWith("drive_upload_unknown", { parentId: target.parentId, fileId }));
    assert.equal(creations().length, 1);
    assert.ok(state.calls.every(({ name }) => ["create_file", "get_file_metadata", "get_file_permissions", "download_file_content"].includes(name)));
  }
});

test("competing starts must each win the same durable begin before any create", async () => {
  const { writer, options, creations } = fixture();
  let dispatched = false;
  const access = { ...options, begin() {
    if (dispatched) return false;
    dispatched = true;
    return true;
  } };
  const results = await Promise.allSettled([writer.start(approved, access), writer.start(approved, access)]);
  assert.deepEqual(results.filter(result => result.status === "fulfilled").map(result => result.value), [{ receipt }]);
  assert.deepEqual(results.filter(result => result.status === "rejected").map(result => result.reason.code), ["drive_upload_scope"]);
  assert.equal(creations().length, 1);
});

test("Drive text upload keeps contradictory creation and confirmation fields uncertain", async () => {
  const child = { id: fileId, parentId: target.parentId, title: name, mimeType, etag: '"created-etag-1"' };
  for (const reply of [
    { ...challenge, structuredContent: child },
    { ...complete(child), inputRequests: challenge.inputRequests },
    { ...denial, content: [{ type: "text", text: JSON.stringify(child) }] },
  ]) {
    const { state, writer, options, creations } = fixture();
    state.reply = params => params.name === "create_file" ? reply : undefined;
    await assert.rejects(writer.start(approved, options), failWith("drive_upload_unknown", { parentId: target.parentId }));
    assert.equal(creations().length, 1);
    assert.equal(state.begins.length, 1);
    assert.equal(state.calls.at(-1).name, "create_file");
  }
});
