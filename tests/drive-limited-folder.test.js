import assert from "node:assert/strict";
import test from "node:test";
import { createDriveLimitedFolderWriter, driveLimitedFolderAction } from "../src/drive-limited-folder.js";
import { driveWriteScope } from "../src/drive-writer.js";

const mimeType = "application/vnd.google-apps.folder";
const action = { operation: "drive.folder.createLimited", bindingId: "e".repeat(48), actor: "owner@example.invalid",
  subject: "fixture-owner", parentId: "owned-parent", name: "Fixture review folder", acceptParentMetadataVisibility: true };
const folderId = "new-fixture-folder";
const owner = { id: "owner-permission", role: "owner", type: "user", emailAddress: action.actor };
const visibleMetadata = { id: "observer-permission", role: "reader", type: "user", view: "metadata", emailAddress: "reader@example.invalid" };
const complete = structuredContent => ({ resultType: "complete", structuredContent });

function fixture({ now = Date.now } = {}) {
  const calls = [];
  const parent = { id: action.parentId, owner: action.actor, mimeType, trashed: false, etag: "parent-version", capabilities: { canAddChildren: true } };
  const folder = { id: folderId, owner: action.actor, mimeType, trashed: false, title: action.name,
    etag: "new-version", parentId: action.parentId, inheritedPermissionsDisabled: true };
  const binding = { bindingId: action.bindingId, actor: action.actor, subject: action.subject, parentId: action.parentId };
  const state = { verify: { ...binding, credentialVersion: "fixture-credential", scope: driveWriteScope, standardTier: true,
    consumerAccount: true, parentAccess: "user-selected" }, permissions: { permissions: [owner, visibleMetadata] },
    created: false, liveApproval: true, dispatched: false };
  const transport = {
    async verify({ signal, ...scope }) {
      assert.deepEqual(scope, binding);
      return { ...state.verify };
    },
    async call({ params, signal, credentialVersion, ...scope }) {
      assert.deepEqual(scope, binding);
      assert.equal(credentialVersion, "fixture-credential");
      calls.push(params.name);
      switch (params.name) {
        case "get_file_metadata":
          assert.equal(params.arguments.excludeContentSnippets, true);
          if (params.arguments.fileId === action.parentId) return complete(parent);
          assert.ok(state.created);
          assert.equal(params.arguments.fileId, folderId);
          return complete(folder);
        case "create_file":
          assert.ok(state.dispatched);
          assert.deepEqual(params.arguments, { title: action.name, parentId: action.parentId, contentMimeType: mimeType,
            inheritedPermissionsDisabled: true });
          state.created = true;
          return complete({ ...folder, diagnostic: "private diagnostic" });
        case "get_file_permissions":
          assert.ok(state.created);
          assert.deepEqual(params.arguments, { fileId: folderId });
          return complete(state.permissions);
        default:
          assert.fail("Unexpected Drive call");
      }
    },
  };
  const options = { authorize(value) {
    assert.ok(Object.isFrozen(value));
    assert.deepEqual(value, action);
    return state.liveApproval;
  }, begin(value) {
    assert.ok(Object.isFrozen(value));
    assert.deepEqual(value, { parentId: action.parentId });
    if (state.dispatched) return false;
    state.dispatched = true;
    calls.push("begin");
    return true;
  } };
  const writer = createDriveLimitedFolderWriter({ transport, now });
  return { calls, parent, folder, state, transport, options, start: overrides => writer.start(action, { ...options, ...overrides }),
    async run() { return (await writer.start(action, options)).receipt; } };
}

test("Drive limited folder creation pins the exact actor, parent, visible name and empty payload", async () => {
  for (const invalid of [{ acceptParentMetadataVisibility: false }, { operation: "drive.create" }, { parentId: "root" }, { name: "../private" },
    { name: "password=fixture" }, { subject: "a subject" }, { content: "" }, { permissions: [] }]) {
    assert.equal(driveLimitedFolderAction({ ...action, ...invalid }), null);
  }
  const f = fixture();
  assert.deepEqual(await f.run(), { outcome: "created", folderId, parentId: action.parentId });
  assert.deepEqual(f.calls, ["get_file_metadata", "begin", "create_file", "get_file_metadata", "get_file_permissions", "get_file_metadata"]);
});

test("Drive limited folder creation requires the current exact scoped account and approved eligible parent", async () => {
  for (const changed of [{ subject: "somebody-else" }, { credentialVersion: undefined }, { parentAccess: "unknown" },
    { consumerAccount: false }, { standardTier: false }, { scope: "https://www.googleapis.com/auth/drive" }]) {
    const f = fixture();
    Object.assign(f.state.verify, changed);
    await assert.rejects(f.run(), { code: "drive_folder_identity" });
    assert.deepEqual(f.calls, []);
  }
  for (const changed of [{ id: "wrong-parent" }, { sharedDriveId: "shared-drive" }, { shortcutDetails: {} }, { trashed: true },
    { owner: "another-owner@example.invalid" }, { capabilities: { canAddChildren: false } }]) {
    const f = fixture();
    Object.assign(f.parent, changed);
    await assert.rejects(f.run(), { code: "drive_folder_destination" });
    assert.deepEqual(f.calls, ["get_file_metadata"]);
  }
  const revoked = fixture();
  const original = revoked.transport.call.bind(revoked.transport);
  revoked.transport.call = async context => {
    const result = await original(context);
    revoked.state.liveApproval = false;
    return result;
  };
  await assert.rejects(revoked.run(), { code: "drive_folder_scope" });
  assert.equal(revoked.state.dispatched, false);
});

test("Drive limited folder receipt rejects content access, loss of verification and changed permission state", async () => {
  for (const permissions of [[owner, { ...visibleMetadata, view: undefined }], [owner, { ...visibleMetadata, role: "writer" }],
    [{ ...owner, pendingOwner: true }], [{ ...owner, emailAddress: "other@example.invalid" }], [visibleMetadata], [owner, owner]]) {
    const f = fixture();
    f.state.permissions = { permissions };
    await assert.rejects(f.run(), { code: "drive_folder_unknown", evidence: { parentId: action.parentId, folderId } });
    assert.equal(f.calls.filter(name => name === "create_file").length, 1);
  }
  const changed = fixture();
  const original = changed.transport.call.bind(changed.transport);
  changed.transport.call = async context => {
    const result = await original(context);
    if (context.params.name === "get_file_permissions") changed.folder.etag = "version-after-permission-read";
    return result;
  };
  await assert.rejects(changed.run(), { code: "drive_folder_unknown", evidence: { parentId: action.parentId, folderId } });
});

test("Drive limited folder never searches by name or redispatches after a lost reply or provider decision", async () => {
  for (const confirm of [false, true]) {
    const f = fixture();
    const original = f.transport.call.bind(f.transport);
    f.transport.call = async context => {
      const result = await original(context);
      if (context.params.name !== "create_file") return result;
      if (confirm) return { resultType: "input_required", requestState: "private state" };
      throw new Error("fixture response lost");
    };
    const code = confirm ? "drive_folder_confirmation_required" : "drive_folder_unknown";
    await assert.rejects(f.run(), error => error.code === code && !JSON.stringify(error).includes("private state") &&
      error.evidence?.folderId === undefined);
    await assert.rejects(f.run(), { code: "drive_folder_scope" });
    assert.equal(f.calls.filter(name => name === "create_file").length, 1);
    assert.equal(f.calls.some(name => name === "search_files"), false);
  }
});

const challenge = {
  resultType: "input_required", requestState: "private fixture state",
  inputRequests: { approval_choice: { method: "elicitation/create", params: { mode: "form", message: "Untrusted provider text",
    requestedSchema: { type: "object", required: ["approval_choice"], properties: { approval_choice: {
      type: "string", title: "Review selection", enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
    } } } } } },
};

test("Drive resumes the same create proposal after a one-time decision and re-verifies parent and receipt", async () => {
  const f = fixture();
  const original = f.transport.call.bind(f.transport);
  let initialArguments;
  f.transport.call = async context => {
    if (context.params.name !== "create_file") return original(context);
    if (!context.params.requestState) {
      assert.ok(f.state.dispatched);
      initialArguments = context.params.arguments;
      return challenge;
    }
    assert.equal(context.params.requestState, challenge.requestState);
    assert.deepEqual(context.params.arguments, initialArguments);
    assert.deepEqual(context.params.inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
    return original(context);
  };
  const pending = await f.start();
  assert.deepEqual(pending.prompt.choices, ["ALLOW_ONCE", "DENY_ONCE"]);
  assert.doesNotMatch(JSON.stringify(pending.prompt), /private fixture state|Untrusted provider text/);
  let continuations = 0;
  await assert.rejects(pending.confirm({ ...f.options, decision: "ALLOW_TOOL_ALWAYS" }), { code: "drive_folder_scope" });
  assert.deepEqual(await pending.confirm({ decision: "ALLOW_ONCE", authorize: f.options.authorize,
    begin() { continuations++; return true; } }), { outcome: "created", folderId, parentId: action.parentId });
  await assert.rejects(pending.confirm({ ...f.options, decision: "ALLOW_ONCE" }), { code: "drive_folder_confirmation_required" });
  assert.equal(continuations, 1);
  assert.equal(f.calls.filter(name => name === "get_file_metadata").length, 4);
});

test("Drive stops a staged creation on expiry, changed parent, revoked approval or verified denial", async () => {
  for (const reason of ["expired", "changed", "revoked", "denied", "text-only denial"]) {
    let now = 1000;
    const f = fixture({ now: () => now });
    const original = f.transport.call.bind(f.transport);
    let continuations = 0;
    f.transport.call = async context => {
      if (context.params.name !== "create_file") return original(context);
      if (!context.params.requestState) return challenge;
      continuations++;
      assert.deepEqual(context.params.inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "DENY_ONCE" } } });
      return { resultType: "complete", isError: true,
        content: [{ type: "text", text: "Action canceled. The user declined the confirmation request." }],
        ...(reason === "denied" ? { _meta: { "google.com/error": { details: [
          { "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "mcp.googleapis.com", reason: "UserDeniedAction" },
        ] } } } : {}) };
    };
    const pending = await f.start();
    if (reason === "expired") now += 90_000;
    if (reason === "changed") f.parent.trashed = true;
    if (reason === "revoked") f.state.liveApproval = false;
    const code = { expired: "drive_folder_confirmation_required", changed: "drive_folder_destination",
      revoked: "drive_folder_scope", denied: "drive_folder_denied", "text-only denial": "drive_folder_unknown" }[reason];
    await assert.rejects(pending.confirm({ decision: "DENY_ONCE", authorize: f.options.authorize,
      begin() { return true; } }), { code });
    assert.equal(continuations, ["denied", "text-only denial"].includes(reason) ? 1 : 0);
    assert.equal(f.state.created, false);
  }
});

test("Drive folder creation cannot resolve contradictory result and confirmation fields", async () => {
  const denied = { resultType: "complete", isError: true, _meta: { "google.com/error": { details: [
    { "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "mcp.googleapis.com", reason: "UserDeniedAction" },
  ] } } };
  for (const envelope of [challenge, { resultType: "complete", requestState: challenge.requestState }, denied]) {
    const f = fixture();
    const original = f.transport.call.bind(f.transport);
    f.transport.call = async context => {
      const result = await original(context);
      return context.params.name === "create_file" ? { ...result, ...envelope } : result;
    };
    await assert.rejects(f.run(), { code: "drive_folder_unknown", evidence: { parentId: action.parentId } });
    await assert.rejects(f.run(), { code: "drive_folder_scope" });
    assert.equal(f.calls.filter(tool => tool === "create_file").length, 1);
    assert.equal(f.calls.includes("get_file_permissions"), false);
  }
});
