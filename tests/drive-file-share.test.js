import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createDriveFileShareWriter, driveFileShareAction, driveFileShareOperation, driveFileShareRecipient, DriveFileShareError } from "../src/drive-file-share.js";
import { createDriveFileShareApproval } from "../src/drive-file-share-approval.js";
import { driveWriteScope } from "../src/drive-writer.js";

const target = { bindingId: "a".repeat(48), actor: "owner@example.invalid", subject: "owner-subject", fileId: "selected-file" };
const parentId = "selected-parent";
const name = "Exact review.txt";
const mimeType = "text/plain";
const ownerPermissionId = "owner-permission";
const owner = { id: ownerPermissionId, type: "user", role: "owner", emailAddress: target.actor };
const recipientEmail = "viewer@example.invalid";
const reader = { id: "reader-permission", type: "user", role: "reader", emailAddress: recipientEmail };
const original = Buffer.from("\ufeffPrivate file bytes, repeated  spaces 🌱\r\n", "utf8");
const digest = value => createHash("sha256").update(value).digest("hex");
const token = "synthetic-never-a-real-token";
const parameters = { operation: driveFileShareOperation, recipientEmail, role: "reader", recipientAudience: "address-user-or-group", acceptSharingRisks: true };
const allowed = () => true;
const done = value => ({ resultType: "complete", structuredContent: value });
const opaqueState = "opaque-google-share-state";
const inputRequired = { resultType: "input_required", requestState: opaqueState, inputRequests: { approval_choice: { method: "elicitation/create", params: {
  mode: "form", message: "Private provider instructions", requestedSchema: { type: "object", required: ["approval_choice"], properties: {
    approval_choice: { type: "string", title: "Google approval", enum: ["ALLOW_ONCE", "DENY_ONCE", "ALLOW_RESOURCE_ALWAYS"] },
  } },
} } } };

const denial = reason => ({ resultType: "complete", isError: true, content: [{ type: "text", text: "Private provider reason" }],
  _meta: { "google.com/error": { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "mcp.googleapis.com", reason }] } },
});

function fixture({ content = original, recipient = reader } = {}) {
  const state = { calls: [], begins: [], content, recipient, permissions: [owner], etag: '"old-version"', time: 10_000,
    credential: { ...target, parentId, fileName: name, mimeType, ownerPermissionId, token, credentialVersion: "credential-session-fixture",
      standardTier: true, consumerAccount: true, scope: driveWriteScope, parentAccess: "user-selected" } };
  function readGrant(id) { assert.equal(id, target.bindingId); return { ...state.credential }; }
  async function fetcher(url, options) {
    assert.equal(url, "https://drivemcp.googleapis.com/mcp/v1");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    const { id, method, params } = JSON.parse(options.body);
    assert.equal(method, "tools/call");
    const { name: tool, arguments: args, requestState, inputResponses } = params;
    assert.equal(args.fileId, target.fileId);
    state.calls.push({ tool, args, ...(requestState === undefined ? {} : { requestState, inputResponses }) });
    let result = state.respond?.(tool, args, params);
    if (result instanceof Response) return result;
    if (result === undefined && tool === "get_file_metadata") {
      assert.deepEqual(args, { fileId: target.fileId, excludeContentSnippets: true, includeRichMetadata: true });
      result = done({ id: target.fileId, title: name, parentId, mimeType, etag: state.etag, fileSize: String(state.content.length),
        owner: target.actor, visibility: "PRIVATE", trashed: false, ...state.metadata });
    }
    if (result === undefined && tool === "get_file_permissions") {
      assert.deepEqual(args, { fileId: target.fileId });
      result = done({ permissions: state.permissions, ...state.permissionBody });
    }
    if (result === undefined && tool === "download_file_content") {
      assert.deepEqual(args, { fileId: target.fileId });
      result = done({ id: target.fileId, title: name, mimeType, content: state.content.toString("base64") });
    }
    if (result === undefined && tool === "share_file") {
      assert.deepEqual(args, { fileId: target.fileId, emailAddress: recipientEmail, role: "reader" });
      assert.ok(state.begins.length > 0);
      if (state.providerPrompt && requestState === undefined) result = inputRequired;
      else if (inputResponses?.approval_choice.content.approval_choice === "DENY_ONCE") result = denial("UserDeniedAction");
      else {
        state.permissions = [state.recipient, owner];
        state.etag = '"changed-by-acl"';
        result = state.shareReply ?? done({});
      }
    }
    assert.ok(result, tool);
    return Response.json({ jsonrpc: "2.0", id, result });
  }
  const writer = createDriveFileShareWriter({ readGrant, now: () => state.time, fetcher });
  const options = { authorize: allowed, begin(evidence) { state.begins.push(evidence); return true; } };
  const inspect = () => writer.inspect(target, { authorize: allowed });
  const review = async () => ({ ...await inspect(), ...parameters });
  const shares = () => state.calls.filter(call => call.tool === "share_file");
  return { state, writer, options, inspect, review, shares, readGrant, fetcher };
}

const fails = code => error => {
  assert.ok(error instanceof DriveFileShareError);
  assert.equal(error.code, `drive_share_${code}`);
  assert.doesNotMatch(JSON.stringify(error), /viewer@example|Private file bytes|opaque-google|synthetic-never|Private provider/);
  return true;
};

test("inspects private content without exposing bytes, then shares only the exact email as reader and verifies both observations", async () => {
  const { writer, state, options, review, shares } = fixture();
  const action = await review();
  assert.deepEqual(action, { ...target, parentId, name, mimeType, etag: '"old-version"', bytes: original.length, contentSha256: digest(original),
    ownerPermissionId, ...parameters });
  assert.deepEqual(shares(), []);
  assert.deepEqual(state.begins, []);
  const { receipt } = await writer.start(action, { ...options, authorize(value) { assert.deepEqual(value, action); return true; } });
  assert.deepEqual(receipt, { outcome: "shared", fileId: target.fileId, parentId, recipientEmail, recipientType: "user", permissionId: reader.id,
    role: "reader", contentSha256: digest(original), bytes: original.length });
  assert.deepEqual(state.begins, [{ fileId: target.fileId, parentId }]);
  const writeIndex = state.calls.findIndex(call => call.tool === "share_file");
  assert.deepEqual(state.calls.slice(writeIndex + 1).map(call => call.tool),
    ["get_file_metadata", "get_file_permissions", "download_file_content", "get_file_permissions", "get_file_metadata"]);
});

test("accepts an explicitly approved address resolving to a group and a properly decoded empty text file", async () => {
  const { writer, state, options, review } = fixture({ content: Buffer.alloc(0), recipient: { ...reader, type: "group", emailAddress: recipientEmail.toUpperCase() } });
  state.shareReply = { resultType: "complete", content: [] };
  const { receipt } = await writer.start(await review(), options);
  assert.equal(receipt.recipientType, "group");
  assert.equal(receipt.bytes, 0);
  assert.equal(receipt.contentSha256, digest(Buffer.alloc(0)));
});

test("rejects noncanonical recipient fields and covert changes before inspecting or dispatching", async () => {
  const { writer, options, review, shares, state } = fixture();
  assert.equal(driveFileShareRecipient("viewer+tag@example.invalid"), true);
  for (const email of ["Viewer@example.invalid", "me@example.invalid ", "other@example.invalid,viewer@example.invalid", "Someone <viewer@example.invalid>",
    "weird..dots@example.invalid", "person@-example.invalid", "person@[127.0.0.1]", "person\u202e@example.invalid"]) {
    assert.equal(driveFileShareRecipient(email), false);
  }
  await assert.rejects(writer.inspect({ ...target, fileId: "other-file" }, options), fails("identity"));
  await assert.rejects(writer.inspect({ ...target, recipientEmail }, options), fails("scope"));
  assert.deepEqual(state.calls, []);
  const action = await review();
  for (const changes of [{ recipientEmail: target.actor }, { recipientAudience: "address-user" }, { role: "writer" }, { acceptSharingRisks: false },
    { expirationTime: "2027-12-03T00:00:00Z" }, { permissionId: "anyoneWithLink" }, { chatSpaceId: "spaces/test" }, { bytes: -1 }, { mimeType: "text/html" }]) {
    assert.equal(driveFileShareAction({ ...action, ...changes }), null);
    await assert.rejects(writer.start({ ...action, ...changes }, options), fails("scope"));
  }
  assert.deepEqual(shares(), []);
});

test("blocks stale selected file identity, content, eligibility, and pre-existing readers before beginning", async () => {
  const cases = [
    ["identity", state => { state.credential.actor = "other@example.invalid"; }],
    ["identity", state => { state.credential.scope = "https://www.googleapis.com/auth/drive"; }],
    ["identity", state => { state.credential.ownerPermissionId = "other-owner-permission"; }],
    ["stale", state => { state.etag = '"different"'; }],
    ["stale", state => { state.content = Buffer.alloc(original.length, "a"); }],
    ["stale", state => { state.permissions = [owner, reader]; }],
    ["stale", state => { state.permissions = [{ ...owner, id: "different-owner-permission" }]; }],
    ["stale", state => { state.permissionBody = { nextPageToken: "unseen" }; }],
    ["stale", state => { state.metadata = { visibility: "PUBLIC" }; }],
    ["stale", state => { state.metadata = { sharedDriveId: "unapproved-shared-drive" }; }],
    ["stale", state => { state.metadata = { publishMetadata: {} }; }],
    ["stale", state => { state.metadata = { parentId: "new-parent" }; }],
  ];
  for (const [code, change] of cases) {
    const { state, writer, options, review, shares } = fixture();
    const action = await review();
    change(state);
    await assert.rejects(writer.start(action, options), fails(code));
    assert.deepEqual(shares(), []);
    assert.deepEqual(state.begins, []);
  }
});

test("a provider confirmation exposes only one-time options and sends the exact reviewed args once again after another preflight", async () => {
  const { writer, state, options, review, shares } = fixture();
  state.providerPrompt = true;
  const { prompt, confirm } = await writer.start(await review(), options);
  assert.deepEqual(prompt.choices, ["ALLOW_ONCE", "DENY_ONCE"]);
  assert.equal(prompt.expiresAt, state.time + 90_000);
  assert.match(prompt.details, /person or a group.*Google may notify/);
  assert.doesNotMatch(JSON.stringify(prompt), /opaque-google|Private provider/);
  assert.deepEqual(state.permissions, [owner]);
  assert.equal(shares().length, 1);
  await assert.rejects(confirm({ ...options, decision: "ALLOW_RESOURCE_ALWAYS" }), fails("scope"));
  assert.equal((await confirm({ ...options, decision: "ALLOW_ONCE" })).permissionId, reader.id);
  assert.deepEqual(shares(), [
    { tool: "share_file", args: { fileId: target.fileId, emailAddress: recipientEmail, role: "reader" } },
    { tool: "share_file", args: { fileId: target.fileId, emailAddress: recipientEmail, role: "reader" }, requestState: opaqueState,
      inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } } },
  ]);
  await assert.rejects(confirm({ ...options, decision: "ALLOW_ONCE" }), fails("confirmation"));
  assert.equal(state.begins.length, 2);
});

test("expired, stale, revoked, denied, or rejected continuation never creates access", async () => {
  for (const [code, change, decision, count] of [
    ["confirmation", state => { state.time += 90_000; }, "ALLOW_ONCE", 1],
    ["stale", state => { state.etag = '"changed-while-waiting"'; }, "ALLOW_ONCE", 1],
    ["scope", (_, next) => { next.authorize = () => false; }, "ALLOW_ONCE", 1],
    ["scope", (_, next) => { next.begin = async () => true; }, "ALLOW_ONCE", 1],
    ["cancelled", (_, next) => { next.signal = AbortSignal.abort(); }, "ALLOW_ONCE", 1],
    ["denied", () => {}, "DENY_ONCE", 2],
  ]) {
    const { writer, state, options, review, shares } = fixture();
    state.providerPrompt = true;
    const { confirm } = await writer.start(await review(), options);
    const next = { ...options, decision };
    change(state, next);
    await assert.rejects(confirm(next), fails(code));
    assert.equal(shares().length, count);
    assert.deepEqual(state.permissions, [owner]);
  }
});

test("retains uncertain outcomes without replay on transport loss, conflicting or changing ACLs, and contradictory acknowledgments", async () => {
  for (const [code, change] of [
    ["policy", state => { state.respond = tool => tool === "share_file" ? denial("AdminPolicyBlock") : undefined; }],
    ["unknown", state => { state.respond = tool => { if (tool === "share_file") throw new Error(token); }; }],
    ["unknown", state => { state.respond = tool => tool === "share_file" ? Response.redirect("https://untrusted.invalid/", 307) : undefined; }],
    ["unknown", state => { state.shareReply = { ...denial("AdminPolicyBlock"), structuredContent: {} }; }],
    ["unknown", state => { state.shareReply = done({ shareableLink: "https://untrusted.invalid/" }); }],
    ["unknown", state => { state.recipient = { ...reader, type: "domain" }; }],
    ["unknown", state => { state.recipient = { ...reader, role: "commenter" }; }],
    ["unknown", state => { state.recipient = { ...reader, emailAddress: "wrong@example.invalid" }; }],
    ["unknown", state => { state.recipient = { ...reader, id: "anyoneWithLink" }; }],
    ["unknown", state => { state.recipient = { ...reader, expirationTime: "2027-12-04T09:00:00Z" }; }],
    ["unknown", state => { state.respond = tool => {
      if (tool === "download_file_content" && state.permissions.length === 2) state.content = Buffer.alloc(original.length, "a");
    }; }],
    ["unknown", state => { state.respond = tool => {
      if (tool === "download_file_content" && state.permissions.length === 2) state.permissions = [owner, { ...reader, id: "rebound-id" }];
    }; }],
    ["unknown", state => { state.respond = tool => {
      if (tool === "download_file_content" && state.permissions.length === 2) state.etag = '"unstable-etag"';
    }; }],
  ]) {
    const { writer, state, options, review, shares } = fixture();
    const action = await review();
    change(state);
    await assert.rejects(writer.start(action, options), fails(code));
    assert.equal(shares().length, 1);
    assert.equal(state.begins.length, 1);
  }
});

test("requires a synchronous one-time dispatch and treats revocation immediately after it as uncertain", async () => {
  const { writer, state, options, review, shares } = fixture();
  const action = await review();
  await assert.rejects(writer.start(action, { ...options, authorize: () => false }), fails("scope"));
  await assert.rejects(writer.start(action, { ...options, begin: async () => true }), fails("scope"));
  assert.deepEqual(shares(), []);
  let active = true;
  await assert.rejects(writer.start(action, { authorize: () => active, begin() {
    active = false;
    return true;
  } }), fails("unknown"));
  assert.deepEqual(shares(), []);
  const outcomes = await Promise.allSettled([1, 2].map(() => writer.start(action, { ...options, begin(evidence) {
    return state.begins.length === 0 && options.begin(evidence);
  } })));
  assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 1);
  assert.equal(shares().length, 1);
});

test("reconciliation observes a lost share through stable metadata, content, and exact Viewer ACL without a new share or begin", async () => {
  const fixtureState = fixture({ recipient: { ...reader, type: "group" } });
  const { writer, state, options, review, shares } = fixtureState;
  const action = await review();
  state.respond = tool => {
    if (tool !== "share_file") return undefined;
    state.permissions = [owner, state.recipient];
    state.etag = '"observed-post-share"';
    throw new Error("Synthetic lost reply");
  };
  await assert.rejects(writer.start(action, options), fails("unknown"));
  const from = state.calls.length;
  const observed = await writer.reconcile(action, { authorize(value) { assert.deepEqual(value, action); return true; } });
  assert.deepEqual(observed, { status: "verified", receipt: { outcome: "observed", fileId: target.fileId, parentId,
    recipientEmail, recipientType: "group", permissionId: reader.id, role: "reader", contentSha256: digest(original), bytes: original.length } });
  assert.deepEqual(state.calls.slice(from).map(call => call.tool),
    ["get_file_metadata", "get_file_permissions", "download_file_content", "get_file_permissions", "get_file_metadata"]);
  assert.equal(shares().length, 1);
  assert.equal(state.begins.length, 1);
});

test("reconciliation stays unconfirmed for old, tampered, or drifting evidence and stops reads immediately upon revocation", async () => {
  for (const change of [
    state => { state.permissions = [owner]; },
    state => { state.permissions = [owner, { ...reader, emailAddress: "other@example.invalid" }]; },
    state => { state.permissions = [owner, { ...reader, role: "writer" }]; },
    state => { state.permissions = [{ ...owner, id: "different-owner" }, reader]; },
    state => { state.content = Buffer.alloc(original.length, "a"); },
    state => { state.metadata = { parentId: "changed-parent" }; },
    state => { state.credential.bindingId = "b".repeat(48); },
    state => { state.respond = tool => {
      if (tool === "download_file_content") state.permissions = [owner, { ...reader, id: "rebound-reader" }];
    }; },
  ]) {
    const { writer, state, options, review, shares } = fixture();
    const action = await review();
    state.permissions = [owner, reader];
    change(state);
    assert.deepEqual(await writer.reconcile(action, options), { status: "unconfirmed" });
    assert.deepEqual(shares(), []);
    assert.deepEqual(state.begins, []);
  }
  const { writer, state, review, shares } = fixture();
  const action = await review();
  const before = state.calls.length;
  const stop = new AbortController();
  state.permissions = [owner, reader];
  state.respond = () => { stop.abort(); };
  assert.deepEqual(await writer.reconcile(action, { authorize: allowed, signal: stop.signal }), { status: "unconfirmed" });
  assert.deepEqual(state.calls.slice(before).map(call => call.tool), ["get_file_metadata"]);
  assert.deepEqual(await writer.reconcile(action, { authorize: () => false }), { status: "unconfirmed" });
  assert.deepEqual(await writer.reconcile({ ...action, recipientAudience: "unsafe-other" }, { authorize: allowed }), { status: "unconfirmed" });
  assert.equal(state.calls.length, before + 1);
  assert.deepEqual(shares(), []);
});

test("a persisted exact share approval reconciles after restart while a changed binding or digest never reaches the provider", async () => {
  const { state, shares, readGrant, fetcher } = fixture();
  let preparations = 0;
  const account = { status: () => ({ ...state.credential, status: "connected" }), async prepareGrant(id, { authorize }) {
    assert.equal(id, target.bindingId);
    assert.equal(authorize(), true);
    preparations++;
    return { readGrant };
  } };
  const make = () => createDriveFileShareApproval({ account, fetcher, now: () => state.time });
  const first = make();
  const { operation, ...share } = parameters;
  const { action: pin } = await first.review({ bindingId: target.bindingId, fileId: target.fileId, ...share, review: true });
  assert.equal(operation, pin.operation);
  const action = first.prepare(pin);
  const restarted = make();
  assert.throws(() => restarted.prepare(pin), fails("scope"));
  state.permissions = [owner, reader];
  const received = await restarted.reconcile(action, { authorize(value) { assert.equal(value, action); return true; } });
  assert.equal(received.status, "verified");
  assert.equal(received.receipt.outcome, "observed");
  assert.equal(preparations, 2);

  assert.deepEqual(await restarted.reconcile({ ...action, reviewSha256: "f".repeat(64) }, { authorize: allowed }), { status: "unconfirmed" });
  assert.deepEqual(await restarted.reconcile(action, { authorize: () => false }), { status: "unconfirmed" });
  state.credential.bindingId = "b".repeat(48);
  assert.deepEqual(await restarted.reconcile(action, { authorize: allowed }), { status: "unconfirmed" });
  assert.equal(preparations, 2);
  assert.deepEqual(shares(), []);
});

test("Drive sharing cannot complete or reopen approval from contradictory replies", async () => {
  for (const envelope of [
    { ...inputRequired, structuredContent: {} },
    { resultType: "complete", content: [], requestState: opaqueState },
    { ...denial("UserDeniedAction"), content: [{ type: "text", text: "{}" }] },
  ]) {
    const { writer, state, options, review, shares } = fixture();
    state.shareReply = envelope;
    await assert.rejects(writer.start(await review(), options), fails("unknown"));
    assert.equal(shares().length, 1);
    assert.equal(state.begins.length, 1);
    assert.equal(state.calls.at(-1).tool, "share_file");
  }
});
