import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";
import { createDriveFileShareApproval } from "../src/drive-file-share-approval.js";
import { driveFileShareOperation as operation } from "../src/drive-file-share.js";
import { driveWriteScope } from "../src/drive-writer.js";
import { createExternalActions } from "../src/external-actions.js";
import { createMobileServer } from "../src/mobile-server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const origin = "https://share-fixture.example.ts.net";
const fileContents = Buffer.from("Private review fixture text. 🌱\r\n");
const contentSha256 = createHash("sha256").update(fileContents).digest("hex");
const link = { status: "connected", bindingId: "d".repeat(48), actor: "owner@example.invalid", subject: "private-mobile-share-subject",
  fileId: "mobile-selected-file", parentId: "mobile-selected-parent", fileName: "Mobile-selected file.txt" };
const { status, bindingId, actor, fileId, parentId, fileName } = link;
const publicLink = { status, bindingId, actor, fileId, parentId, fileName };
const owner = { id: "private-owner-fixture-permission", type: "user", role: "owner", emailAddress: actor };
const recipientEmail = "fixture-viewer@example.invalid";
const viewer = { id: "verified-recipient-permission", type: "group", role: "reader", emailAddress: recipientEmail };
const token = "private-fixture-oauth-token";
const requestState = "private-fixture-provider-state";
const etag = "private-fixture-old-etag";
const proposal = { operation, bindingId, fileId, recipientEmail, role: "reader", recipientAudience: "address-user-or-group", acceptSharingRisks: true };
const publicReview = { operation, actor, fileId, parentId, name: fileName, contentSha256, bytes: fileContents.length,
  recipientEmail, recipientAudience: "address-user-or-group", role: "reader", acceptSharingRisks: true };
const checkedReceipt = { provider: "drive", operation, fileId, parentId, recipientEmail, role: "reader", contentSha256,
  bytes: fileContents.length, recipientType: "group", permissionId: viewer.id };
const paths = { destinations: "/api/external-actions", preview: "/api/commands/preview", approve: "/api/commands/approve", receipt: "/api/commands/receipt" };

const command = (action = proposal) => ({ mode: "external-action", runner: "local", requestId: randomUUID(), action });
const approval = (input, viewed) => ({ requestId: input.requestId, digest: viewed.digest });
const completed = structuredContent => ({ resultType: "complete", structuredContent });

function fixture(t) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "mobile-drive-share-")));
  const dbFile = join(dataDir, "tasks.sqlite");
  let time = Date.now();
  const now = () => time;
  const calls = [];
  let handler, worker, store, holdMetadata;
  let permissions = [owner];
  let version = etag;
  const account = { status: () => ({ ...link }), async prepareGrant(id, { authorize }) {
    assert.equal(id, bindingId);
    assert.equal(authorize(), true);
    return { readGrant(expected) {
      assert.equal(expected, bindingId);
      assert.equal(authorize(), true);
      return { ...link, ownerPermissionId: owner.id, token, mimeType: "text/plain", credentialVersion: "mobile-fixture-grant-version",
        scope: driveWriteScope, standardTier: true, consumerAccount: true, parentAccess: "user-selected" };
    } };
  } };

  async function fetcher(url, options) {
    assert.equal(url, "https://drivemcp.googleapis.com/mcp/v1");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.redirect, "error");
    const { id, method, params } = JSON.parse(options.body);
    assert.equal(method, "tools/call");
    const { name, arguments: args } = params;
    assert.equal(args.fileId, fileId);
    calls.push(params);
    let result;
    switch (name) {
      case "get_file_metadata":
        if (holdMetadata) await holdMetadata();
        result = completed({ id: fileId, title: fileName, parentId, mimeType: "text/plain", fileSize: String(fileContents.length),
          etag: version, owner: actor, visibility: "PRIVATE", trashed: false });
        break;
      case "get_file_permissions": result = completed({ permissions }); break;
      case "download_file_content":
        result = completed({ id: fileId, title: fileName, mimeType: "text/plain", content: fileContents.toString("base64") });
        break;
      case "share_file":
        assert.deepEqual(args, { fileId, emailAddress: recipientEmail, role: "reader" });
        if (params.requestState === undefined) {
          assert.equal(params.inputResponses, undefined);
          result = { resultType: "input_required", requestState, inputRequests: { approval_choice: { method: "elicitation/create", params: {
            mode: "form", message: "Private Google choice copied nowhere", requestedSchema: { type: "object", required: ["approval_choice"], properties: {
              approval_choice: { type: "string", title: "Google approval", enum: ["ALLOW_ONCE", "DENY_ONCE"] },
            } },
          } } } };
        } else {
          assert.equal(params.requestState, requestState);
          assert.deepEqual(params.inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
          permissions = [owner, viewer];
          version = "private-fixture-new-etag";
          result = completed({});
        }
        break;
      default: assert.fail(`Unexpected fixture tool: ${name}`);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  }

  function open() {
    store = createStore(dbFile, now);
    const driveShare = createDriveFileShareApproval({ account, fetcher });
    const actions = createExternalActions({ driveShare });
    worker = createWorker(store, () => assert.fail("An exact Drive share does not use a model"), { dataDir, actions });
    [handler] = createMobileServer({ store, worker, origin, port: 4211, now, actions }).listeners("request");
  }
  open();
  t.after(() => {
    worker.shutdown();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function request(device, path, body, status = 200) {
    const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const input = Object.assign(Readable.from(payload), { method: body === undefined ? "GET" : "POST", url: path,
      headers: { host: new URL(origin).host, origin, ...(device && { authorization: `Bearer ${device.token}` }),
        ...(payload.length && { "content-type": "application/json" }) } });
    const output = { writeHead(code) { assert.equal(code, status, path); }, end(raw) { this.data = JSON.parse(String(raw)); } };
    await handler(input, output);
    return output.data;
  }

  async function pair(name) {
    time += 1000;
    return request(null, "/api/pair", { name, code: store.mobile.createPairing().code }, 201);
  }

  function pendingRow(device, requestId) {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try { return db.prepare("SELECT approved_input,task_id FROM mobile_commands WHERE device_id=? AND request_id=?").get(device.deviceId, requestId); }
    finally { db.close(); }
  }

  return { request, pair, calls, pendingRow, shares: () => calls.filter(call => call.name === "share_file"), tick: () => worker.tick(),
    access: (device, allowed) => store.mobile.setActionAccess(device.deviceId, bindingId, allowed, operation),
    hold: callback => { holdMetadata = callback; }, restart() { worker.shutdown(); store.close(); open(); } };
}

test("one paired phone can privately review and confirm one exact Drive Viewer share and recover its receipt", async t => {
  const flow = fixture(t);
  const phone = await flow.pair("Authorized phone");
  const other = await flow.pair("Other phone");
  const input = command();
  assert.equal((await flow.request(phone, paths.destinations)).driveShare, undefined);
  await flow.request(phone, paths.preview, input, 403);
  assert.equal(flow.access(phone, true), true);
  assert.deepEqual((await flow.request(phone, paths.destinations)).driveShare, publicLink);
  assert.equal((await flow.request(other, paths.destinations)).driveShare, undefined);
  await flow.request(other, paths.preview, input, 403);
  await flow.request(phone, paths.preview, { ...input, extra: true }, 400);
  await flow.request(phone, paths.preview, { ...input, action: { ...proposal, role: "writer" } }, 400);
  await flow.request(phone, paths.preview, { ...input, action: { ...proposal, fileId: "different-file" } }, 400);
  await flow.request(phone, paths.preview, { ...input, action: { ...proposal, bindingId: "e".repeat(48) } }, 403);
  assert.deepEqual(flow.calls, []);

  const view = await flow.request(phone, paths.preview, input);
  assert.deepEqual(view.driveShare, publicReview);
  assert.equal(view.approvalRequired, true);
  assert.equal((await flow.request(phone, paths.preview, input)).digest, view.digest);
  await flow.request(phone, paths.preview, { ...input, action: { ...proposal, recipientEmail: "different@example.invalid" } }, 409);
  const stored = flow.pendingRow(phone, input.requestId);
  assert.deepEqual(JSON.parse(stored.approved_input), { input: { mode: "external-action", action: { operation, bindingId } } });
  assert.equal(stored.task_id, null);
  assert.equal(flow.shares().length, 0);

  const approved = approval(input, view);
  await flow.request(other, paths.approve, approved, 409);
  await flow.request(phone, paths.approve, { ...approved, digest: "0".repeat(64) }, 409);
  assert.deepEqual(await flow.request(phone, paths.receipt, approved), { taskId: null, created: false });
  const { taskId } = await flow.request(phone, paths.approve, approved, 201);
  assert.equal(flow.pendingRow(phone, input.requestId).approved_input, null);
  const path = `/api/tasks/${taskId}`;
  await flow.request(other, path, undefined, 404);
  assert.equal(flow.shares().length, 0);

  await flow.tick();
  const pending = await flow.request(phone, path);
  assert.deepEqual(pending.driveShare, publicReview);
  assert.equal(pending.actionOperation, operation);
  assert.equal(pending.reason, "provider_approval_required");
  const { id, choices } = pending.providerApproval;
  assert.deepEqual(choices, ["ALLOW_ONCE", "DENY_ONCE"]);
  assert.doesNotMatch(JSON.stringify(pending), /private-mobile-share|private-fixture|Private Google choice|Private review fixture/);
  assert.equal(flow.shares().length, 1);

  const choose = { reference: id, decision: "ALLOW_ONCE" };
  await flow.request(other, path + "/provider-approval", choose, 404);
  await flow.request(phone, path + "/provider-approval", { ...choose, decision: "ALLOW_RESOURCE_ALWAYS" }, 409);
  assert.deepEqual(await flow.request(phone, path + "/provider-approval", choose), { ok: true });
  await flow.request(phone, path + "/provider-approval", choose, 409);
  await flow.tick();
  const saved = await flow.request(phone, path);
  assert.equal(saved.state, "completed");
  assert.equal(saved.result.verified, true);
  assert.deepEqual(saved.result.receipt, checkedReceipt);
  assert.equal(saved.providerApproval, undefined);
  assert.equal(flow.shares().length, 2);
  assert.deepEqual(await flow.request(phone, paths.approve, approved), { taskId, created: false });
  assert.equal(flow.access(phone, false), true);
  assert.equal((await flow.request(phone, paths.destinations)).driveShare, undefined);
  assert.deepEqual((await flow.request(phone, path)).result.receipt, checkedReceipt);
  await flow.request(phone, path + "/check-drive-share", {}, 404);
  await flow.request(other, path, undefined, 404);
  assert.equal(flow.shares().length, 2);
});

test("a phone share review cannot survive device grant replacement or restart, and an old provider decision stays revoked", async t => {
  const flow = fixture(t);
  const phone = await flow.pair("Revocation fixture phone");
  assert.equal(flow.access(phone, true), true);
  const input = command();
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  flow.hold(async () => { entered.resolve(); await released.promise; });
  const first = flow.request(phone, paths.preview, input, 403);
  await entered.promise;
  try {
    assert.equal(flow.access(phone, false), true);
    assert.equal(flow.access(phone, true), true);
  } finally { flow.hold(undefined); released.resolve(); }
  await first;
  assert.equal(flow.pendingRow(phone, input.requestId), undefined);
  const preview = await flow.request(phone, paths.preview, input);
  const oldApproval = approval(input, preview);
  flow.restart();
  await flow.request(phone, paths.approve, oldApproval, 410);

  const revocable = command();
  const next = await flow.request(phone, paths.preview, revocable);
  assert.equal(flow.access(phone, false), true);
  assert.equal(flow.access(phone, true), true);
  await flow.request(phone, paths.approve, approval(revocable, next), 410);

  const current = command();
  const currentView = await flow.request(phone, paths.preview, current);
  const { taskId } = await flow.request(phone, paths.approve, approval(current, currentView), 201);
  await flow.tick();
  const path = `/api/tasks/${taskId}`;
  const staged = await flow.request(phone, path);
  const pendingChoice = { reference: staged.providerApproval.id, decision: "ALLOW_ONCE" };
  assert.equal(flow.access(phone, false), true);
  assert.equal(flow.access(phone, true), true);
  await flow.request(phone, path + "/provider-approval", pendingChoice, 409);
  await flow.tick();
  const blocked = await flow.request(phone, path);
  assert.equal(blocked.reason, "grant_revoked");
  assert.equal(blocked.providerApproval, undefined);
  assert.equal(blocked.result.receipt, undefined);
  assert.equal(flow.shares().length, 1);
});
