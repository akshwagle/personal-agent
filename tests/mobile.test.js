import assert from "node:assert/strict";
import { createECDH, createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";
import { driveFolderMime, driveLimitedFolderOperation } from "../src/drive-limited-folder.js";
import { driveBlobRevisionOperation } from "../src/drive-blob-revision.js";
import { githubDraftReleaseOperation } from "../src/github-draft-release.js";
import { createDriveMcpTransport } from "../src/drive-mcp-transport.js";
import { createDriveRevisionApproval } from "../src/drive-revision-approval.js";
import { driveWriteScope } from "../src/drive-writer.js";
import { createExternalActions } from "../src/external-actions.js";
import { externalActionBatchMode } from "../src/action-batch.js";
import { gmailSendScope } from "../src/gmail-writer.js";
import { googleReadScope } from "../src/google-connections.js";
import { createMobileServer } from "../src/mobile-server.js";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWebPush } from "../src/web-push.js";
import { validateFcmSubscription } from "../src/fcm-push.js";
import { createWorker } from "../src/worker.js";

const origin = "https://agent.example.ts.net";
const host = new URL(origin).host;

function fixture(t, { actions, codex, draft, gmailReplyBindings, androidPush, initialTime = Date.parse("2026-12-04T12:00:00Z") } = {}) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-mobile-")));
  let timestamp = initialTime;
  const now = () => timestamp;
  const file = join(dataDir, "tasks.sqlite");
  const open = () => createStore(file, now, { gmailReplyBindings });
  let store = open();
  let worker, handler;
  const push = createWebPush({ keyPath: join(dataDir, "push.json"), origin, now });
  function connect() {
    worker = createWorker(store, draft, { actions, codex, dataDir });
    [handler] = createMobileServer({ store, worker, origin, port: 4211, push, androidPush, now, actions }).listeners("request");
  }
  connect();

  t.after(() => { store.close(); rmSync(dataDir, { force: true, recursive: true }); });
  async function requestThrough(listener, method, url, data, headers) {
    const body = data === undefined ? [] : [Buffer.from(JSON.stringify(data))];
    const input = Object.assign(Readable.from(body), { method, url, headers: {
      ...(body.length ? { "content-type": "application/json" } : {}), ...headers } });
    const output = {
      writeHead(status, headers) { Object.assign(this, { status, headers }); },
      end(raw) { this.raw = String(raw); },
      get data() { return JSON.parse(this.raw); },
    };
    await listener(input, output);
    return output;
  }
  function request(method, url, data, token, overrides = {}) {
    return requestThrough(handler, method, url, data, { host, origin, ...(token ? { authorization: "Bearer " + token } : {}), ...overrides });
  }
  async function desktop() {
    const desktopHost = "127.0.0.1:4100";
    const server = createAgentServer({ store, worker, token: "isolated-receiver", dataDir, actions });
    server.address = () => ({ port: 4100 });
    const [listener] = server.listeners("request");
    const page = await requestThrough(listener, "GET", "/", undefined, { host: desktopHost });
    assert.equal(page.status, 200);
    const cookie = page.headers["Set-Cookie"].split(";", 1)[0];
    return (method, url, data, overrides = {}) => requestThrough(listener, method, url, data, { host: desktopHost,
      origin: `http://${desktopHost}`, cookie, ...overrides });
  }
  async function pair() {
    timestamp += 1000;
    const { code } = store.mobile.createPairing();
    const response = await request("POST", "/api/pair", { code, name: "Fixture phone" });
    assert.equal(response.status, 201);
    return { ...response.data, code };
  }
  return { request, desktop, pair, now, dataDir, get store() { return store; }, get worker() { return worker; },
    advance(ms) { timestamp += ms; }, restart() { store.close(); store = open(); connect(); } };
}

test("mobile pairs once, fences origin and exact approval, and recovers one Business receipt after restart", async t => {
  const runs = [];
  const app = fixture(t, { codex: { run: async input => {
    input.beforeTurn();
    runs.push({ prompt: input.prompt, allowed: input.allowExternal });
    return { text: "Business fixture result" };
  } } });
  const { token, code } = await app.pair();
  assert.equal((await app.request("GET", "/api/today")).status, 401);
  assert.deepEqual((await app.request("GET", "/api/external-actions", undefined, token)).data, { destinations: [] });
  assert.equal((await app.request("GET", "/api/today", undefined, token, { host: "foreign.example" })).status, 403);
  assert.equal((await app.request("POST", "/api/pair", { code }, null, { origin: "https://foreign.example" })).status, 403);
  assert.equal((await app.request("POST", "/api/pair", { code })).status, 429);
  app.advance(1000);
  assert.equal((await app.request("POST", "/api/pair", { code })).status, 401);
  const other = await app.pair();

  const body = { requestId: "request-00123", prompt: "Draft an outline", mode: "chat", runner: "business" };
  const preview = await app.request("POST", "/api/commands/preview", body, token);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.approvalRequired, true);
  assert.match(preview.data.destination, /Business/);
  assert.deepEqual(app.store.list().tasks, []);
  assert.equal((await app.request("POST", "/api/commands/preview", { ...body, prompt: "Different" }, token)).status, 409);
  const approved = { requestId: body.requestId, digest: preview.data.digest };
  const lookup = "/api/commands/receipt";
  assert.equal((await app.request("POST", lookup, approved)).status, 401);
  assert.equal((await app.request("POST", lookup, approved, token, { origin: "https://foreign.example" })).status, 403);
  assert.equal((await app.request("POST", lookup, { ...approved, digest: "f".repeat(64) }, token)).status, 409);
  assert.equal((await app.request("POST", lookup, approved, other.token)).status, 409);
  assert.deepEqual((await app.request("POST", lookup, approved, token)).data, { taskId: null, created: false });
  assert.deepEqual(app.store.list().tasks, []);
  assert.equal((await app.request("POST", "/api/commands/approve", { ...approved, digest: "f".repeat(64) }, token)).status, 409);
  assert.equal((await app.request("POST", "/api/commands/approve", approved, other.token)).status, 409);
  const first = await app.request("POST", "/api/commands/approve", approved, token);
  assert.equal(first.status, 201);
  app.restart();
  await app.worker.tick();
  assert.deepEqual((await app.request("POST", lookup, approved, token)).data, { taskId: first.data.taskId, created: false });
  assert.equal((await app.request("POST", lookup, approved, other.token)).status, 409);
  const repeated = await app.request("POST", "/api/commands/approve", approved, token);
  assert.deepEqual(repeated.data, { taskId: first.data.taskId, created: false });
  assert.deepEqual(runs, [{ prompt: body.prompt, allowed: true }]);
  const receipt = "/api/tasks/" + first.data.taskId;
  assert.equal((await app.request("GET", receipt, undefined, other.token)).status, 404);
  assert.equal((await app.request("GET", receipt, undefined, token)).data.result.text, "Business fixture result");
  assert.deepEqual((await app.request("GET", "/api/inbox", undefined, other.token)).data.items, []);
  assert.equal((await app.request("GET", "/api/inbox", undefined, token)).data.items[0].taskId, first.data.taskId);
  assert.equal((await app.request("GET", "/tasks", undefined, token)).status, 404);
});

test("a paired phone release review survives neither grant replacement nor restart with notes pending", async t => {
  const bindingId = "f".repeat(48);
  const actor = { type: "github-app", appId: 73, appSlug: "fixture-releases", installationId: 28 };
  const repo = { owner: "fixture-owner", repo: "fixture-repo", repositoryId: 89, visibility: "private", actor };
  const operation = githubDraftReleaseOperation;
  const body = "Private unpublished notes 🌱";
  let gate;
  let reviews = 0;
  const actions = {
    githubReleaseMobileStatus: () => ({ status: "connected", bindingId, ...repo }),
    async reviewMobileGitHubRelease(value, options) {
      reviews++;
      assert.equal(options.bindingId, bindingId);
      assert.equal(options.authorize(), true);
      if (gate) await gate.promise;
      const review = { operation, ...repo, ...value, draft: true, tagObjectSha: "1".repeat(40), commitSha: "1".repeat(40) };
      const approvalId = createHash("sha256").update(String(reviews)).digest("hex").slice(0, 48);
      const action = { ...review, bindingId, approvalId, reviewSha256: "a".repeat(64) };
      return { review, action };
    },
    async execute() { assert.fail("A draft release must remain unexecuted until the phone gives its exact approval"); },
  };
  const app = fixture(t, { actions });
  const phone = await app.pair();
  const other = await app.pair();
  const grant = allowed => app.store.mobile.setActionAccess(phone.deviceId, bindingId, allowed, operation);
  const request = { mode: "external-action", runner: "local", requestId: "release-review-fixture-01",
    action: { operation, bindingId, tag: "v1.0.0", title: "Release title fixture", body, prerelease: false, acceptTagRace: true } };
  const review = (value = request, token = phone.token) => app.request("POST", "/api/commands/preview", value, token);
  assert.equal((await review()).status, 403);
  assert.equal(reviews, 0);
  assert.equal(grant(true), true);
  assert.equal((await app.request("GET", "/api/external-actions", undefined, other.token)).data.githubRelease, undefined);
  assert.equal((await review(request, other.token)).status, 403);
  assert.equal((await review({ ...request, action: { ...request.action, draft: false } })).status, 400);
  assert.equal(reviews, 0);

  gate = Promise.withResolvers();
  const pending = review();
  for (let i = 0; i < 10 && !reviews; i++) await new Promise(setImmediate);
  assert.equal(reviews, 1);
  assert.equal(grant(false), true);
  assert.equal(grant(true), true);
  gate.resolve();
  assert.equal((await pending).status, 403);
  gate = undefined;
  assert.deepEqual(app.store.list().tasks, []);

  const preview = await review();
  assert.equal(preview.status, 200, preview.raw);
  assert.equal(preview.data.githubRelease.body, body);
  const sqlite = new DatabaseSync(join(app.dataDir, "tasks.sqlite"), { readOnly: true });
  try {
    const { approved_input: saved } = sqlite.prepare("SELECT approved_input FROM mobile_commands WHERE device_id=?").get(phone.deviceId);
    const { input } = JSON.parse(saved);
    assert.equal(input.action.bindingId, bindingId);
    assert.equal(input.action.operation, operation);
    assert.doesNotMatch(saved, /Private unpublished|Release title fixture/);
  } finally { sqlite.close(); }
  const receipt = { requestId: request.requestId, digest: preview.data.digest };
  assert.equal((await app.request("POST", "/api/commands/approve", receipt, other.token)).status, 409);
  app.restart();
  assert.equal((await app.request("POST", "/api/commands/approve", receipt, phone.token)).status, 410);
  assert.deepEqual(app.store.list().tasks, []);

  async function queue(requestId) {
    const next = await review({ ...request, requestId });
    assert.equal(next.status, 200, next.raw);
    return app.request("POST", "/api/commands/approve", { requestId, digest: next.data.digest }, phone.token);
  }
  const first = await queue("release-review-fixture-02");
  assert.equal(first.status, 201, first.raw);
  const task = app.store.claim(90_000);
  assert.equal(task.id, first.data.taskId);
  assert.equal(app.store.finish(task, "failed", { text: "Fixture failed before dispatch" }), true);
  assert.equal(grant(false), true);
  assert.equal(app.store.detail(task.id).reason, "grant_revoked");
  assert.equal(grant(true), true);
  assert.equal(app.store.transition(task.id, "retry"), false);
  assert.equal((await queue("release-review-fixture-03")).status, 201);
});

test("the phone grant migration preserves existing operations and adds Drive as a separate opt-in", async t => {
  const app = fixture(t);
  const { deviceId } = await app.pair();
  const bindingId = "a".repeat(48);
  assert.ok(app.store.mobile.setActionAccess(deviceId, bindingId, true, "slack.reply"));
  assert.ok(app.store.mobile.setActionAccess(deviceId, bindingId, true, "slack.post"));
  assert.ok(app.store.mobile.setActionAccess(deviceId, bindingId, true, "slack.dm"));
  assert.ok(app.store.mobile.setActionAccess(deviceId, bindingId, true, "calendar.create"));
  assert.ok(app.store.mobile.setActionAccess(deviceId, bindingId, true, "gmail.send"));
  const old = new DatabaseSync(join(app.dataDir, "tasks.sqlite"));
  try {
    old.exec(`BEGIN;
      ALTER TABLE mobile_operation_access RENAME TO mobile_operation_access_saved;
      CREATE TABLE mobile_operation_access (
        device_id TEXT NOT NULL REFERENCES mobile_devices(id), binding_id TEXT NOT NULL,
        operation TEXT NOT NULL CHECK(operation IN ('slack.post','slack.dm','calendar.create','gmail.send')), PRIMARY KEY(device_id,binding_id,operation)
      ) STRICT;
      INSERT INTO mobile_operation_access SELECT * FROM mobile_operation_access_saved;
      DROP TABLE mobile_operation_access_saved;
      COMMIT;`);
  } finally { old.close(); }
  app.restart();
  assert.ok(app.store.mobile.hasActionAccess(deviceId, bindingId, "slack.reply"));
  assert.ok(app.store.mobile.hasActionAccess(deviceId, bindingId, "slack.post"));
  assert.ok(app.store.mobile.hasActionAccess(deviceId, bindingId, "calendar.create"));
  assert.ok(app.store.mobile.hasActionAccess(deviceId, bindingId, "gmail.send"));
  assert.ok(app.store.mobile.hasActionAccess(deviceId, bindingId, "slack.dm"));
  assert.equal(app.store.mobile.hasActionAccess(deviceId, bindingId, driveLimitedFolderOperation), false);
  assert.ok(app.store.mobile.setActionAccess(deviceId, bindingId, true, driveLimitedFolderOperation));
  assert.equal(app.store.mobile.hasActionAccess(deviceId, bindingId, driveBlobRevisionOperation), false);
  assert.ok(app.store.mobile.setActionAccess(deviceId, bindingId, true, driveBlobRevisionOperation));
  app.restart();
  assert.deepEqual(app.store.mobile.actionAccess().map(row => row.operation).sort(),
    ["calendar.create", driveBlobRevisionOperation, driveLimitedFolderOperation, "gmail.send", "slack.dm", "slack.post", "slack.reply"]);
});

test("a phone keeps Drive text unapproved in memory and can approve only its own exact review", async t => {
  const operation = driveBlobRevisionOperation;
  const link = { status: "connected", bindingId: "f".repeat(48), actor: "drive-text@example.invalid", subject: "private-drive-subject",
    fileId: "exact-text-file", parentId: "exact-text-parent", fileName: "Exact private text" };
  const before = "\ufeffPrevious private text\n";
  const after = "Replacement private text 🐱\n";
  const etag = '"private-drive-version"';
  const ownerPermissionId = "private-drive-owner";
  const calls = [];
  let duringInspection;
  const inspection = { get_file_metadata: { id: link.fileId, title: link.fileName, parentId: link.parentId, owner: link.actor, mimeType: "text/plain",
    trashed: false, visibility: "PRIVATE", fileSize: String(Buffer.byteLength(before)), etag, capabilities: { canEdit: true } },
    get_file_permissions: { permissions: [{ id: ownerPermissionId, emailAddress: link.actor, role: "owner", type: "user" }] },
    download_file_content: { id: link.fileId, title: link.fileName, mimeType: "text/plain", content: Buffer.from(before).toString("base64") } };
  const driveRevision = createDriveRevisionApproval({ account: { status: () => link, async prepareGrant(id, { authorize }) {
    assert.equal(id, link.bindingId);
    assert.equal(authorize(), true);
    return { readGrant: () => ({ ...link, ownerPermissionId, mimeType: "text/plain", token: "synthetic-drive-text-token", scope: driveWriteScope,
      credentialVersion: "fixture-drive-text-version", fileAccess: "user-selected", consumerAccount: true, standardTier: true }) };
  } }, async fetcher(url, request) {
    assert.equal(String(url), "https://drivemcp.googleapis.com/mcp/v1");
    const rpc = JSON.parse(request.body);
    calls.push(rpc.params);
    assert.equal(rpc.params.arguments.fileId, link.fileId);
    assert.ok(Object.hasOwn(inspection, rpc.params.name));
    duringInspection?.();
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", structuredContent: inspection[rpc.params.name] } });
  } });
  const app = fixture(t, { actions: createExternalActions({ driveRevision }) });
  const phone = await app.pair();
  const other = await app.pair();
  const command = { requestId: "drive-text-fixture-01", mode: "external-action", runner: "local", action: { operation, bindingId: link.bindingId,
    fileId: link.fileId, content: after, acceptConcurrentSharingRisk: true } };
  const previewPath = "/api/commands/preview";
  const approvePath = "/api/commands/approve";
  const setAccess = allowed => app.store.mobile.setActionAccess(phone.deviceId, link.bindingId, allowed, operation);
  assert.ok(app.store.mobile.setActionAccess(phone.deviceId, link.bindingId, true, driveLimitedFolderOperation));
  assert.equal((await app.request("POST", previewPath, command, phone.token)).status, 403);
  assert.ok(setAccess(true));
  assert.equal((await app.request("GET", "/api/external-actions", undefined, other.token)).data.driveText, undefined);
  assert.equal((await app.request("POST", previewPath, command, other.token)).status, 403);
  assert.equal((await app.request("POST", previewPath, { ...command, action: { ...command.action, fileId: "different-file" } }, phone.token)).status, 400);
  assert.equal(calls.length, 0);

  const proposed = await app.request("POST", previewPath, command, phone.token);
  assert.equal(proposed.status, 200, proposed.raw);
  assert.equal(proposed.data.driveText.previousText, before);
  assert.equal(proposed.data.driveText.content, after);
  assert.equal(proposed.data.driveText.contentSha256, createHash("sha256").update(after).digest("hex"));
  for (const privateField of [link.subject, ownerPermissionId, etag, "synthetic-drive-text-token"]) assert.ok(!proposed.raw.includes(privateField));
  const approval = { requestId: command.requestId, digest: proposed.data.digest };
  assert.equal((await app.request("POST", approvePath, approval, other.token)).status, 409);
  assert.deepEqual(app.store.list().tasks, []);

  const db = new DatabaseSync(join(app.dataDir, "tasks.sqlite"));
  t.after(() => db.close());
  const row = db.prepare("SELECT approved_input FROM mobile_commands WHERE device_id=? AND request_id=?").get(phone.deviceId, command.requestId);
  assert.ok(!row.approved_input.includes("Previous private text"));
  assert.ok(!row.approved_input.includes("Replacement private text"));
  const { bindingId: _bindingId, ...pin } = JSON.parse(row.approved_input).input.action;
  assert.throws(() => driveRevision.prepare(pin), { code: "drive_revision_stale" });
  assert.throws(() => driveRevision.prepare(pin, other.deviceId), { code: "drive_revision_stale" });
  assert.ok(setAccess(false));
  assert.ok(setAccess(true));
  assert.equal((await app.request("POST", approvePath, approval, phone.token)).status, 410);

  duringInspection = () => setAccess(false);
  const revokedDuringRead = await app.request("POST", previewPath, { ...command, requestId: "drive-text-fixture-race" }, phone.token);
  assert.equal(revokedDuringRead.status, 400);
  assert.equal(revokedDuringRead.data.driveText, undefined);
  assert.ok(!revokedDuringRead.raw.includes("Previous private text"));
  duringInspection = undefined;
  assert.ok(setAccess(true));

  const fresh = { ...command, requestId: "drive-text-fixture-02" };
  const repeated = await app.request("POST", previewPath, fresh, phone.token);
  const freshApproval = { requestId: fresh.requestId, digest: repeated.data.digest };
  const accepted = await app.request("POST", approvePath, freshApproval, phone.token);
  assert.equal(accepted.status, 201, accepted.raw);
  const path = `/api/tasks/${accepted.data.taskId}`;
  assert.equal((await app.request("GET", path, undefined, other.token)).status, 404);
  assert.equal((await app.request("GET", path, undefined, phone.token)).data.approvedDriveText.content, after);
  assert.deepEqual((await app.request("POST", approvePath, freshApproval, phone.token)).data, { taskId: accepted.data.taskId, created: false });
  assert.equal(app.store.detail(accepted.data.taskId).action.previousText, undefined);
});

test("a phone can create one exact Drive folder through an isolated provider decision and verified receipt", async t => {
  const operation = driveLimitedFolderOperation;
  const bindingId = "d".repeat(48);
  const actor = "drive-owner@example.invalid";
  const subject = "private-drive-fixture-subject";
  const parentId = "fixture-owned-parent";
  const folderId = "fixture-created-folder";
  const requestState = "private-drive-fixture-request-state";
  const token = "fixture-only-drive-credential";
  const link = { status: "connected", bindingId, actor, subject, parentId, parentName: "Approved fixture parent" };
  let current = link;
  let created;
  const calls = [];
  const fixtureAccount = { status: () => current, async prepareTransport(id, { authorize }) {
    assert.equal(id, bindingId);
    function readGrant() {
      if (authorize() !== true || current !== link) throw new Error("Fixture grant changed");
      return { bindingId, actor, subject, parentId, token, credentialVersion: "fixture-drive-version", scope: driveWriteScope,
        standardTier: true, consumerAccount: true, parentAccess: "user-selected" };
    }
    return { transport: createDriveMcpTransport({ readGrant, async fetcher(url, request) {
      assert.equal(String(url), "https://drivemcp.googleapis.com/mcp/v1");
      assert.equal(request.headers.Authorization, `Bearer ${token}`);
      const rpc = JSON.parse(request.body);
      calls.push(rpc.params);
      const { name, arguments: args, requestState: state } = rpc.params;
      let result;
      if (name === "get_file_metadata") {
        assert.equal(args.excludeContentSnippets, true);
        if (args.fileId === parentId) result = { id: parentId, owner: actor, mimeType: driveFolderMime, trashed: false,
          etag: "parent-version", capabilities: { canAddChildren: true } };
        else {
          assert.equal(args.fileId, folderId);
          result = created;
        }
      } else if (name === "get_file_permissions") {
        assert.deepEqual(args, { fileId: folderId });
        result = { permissions: [{ id: "fixture-owner", type: "user", role: "owner", emailAddress: actor },
          { id: "fixture-observer", type: "user", role: "reader", view: "metadata" }] };
      } else {
        assert.equal(name, "create_file");
        if (state === undefined) return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {
          resultType: "input_required", requestState, inputRequests: { approval_choice: { method: "elicitation/create", params: {
            mode: "form", message: `Private provider body ${requestState}`, requestedSchema: { type: "object", required: ["approval_choice"],
              properties: { approval_choice: { type: "string", title: `Private provider title ${requestState}`, enum: ["ALLOW_ONCE", "DENY_ONCE"] } } },
          } } },
        } });
        assert.equal(state, requestState);
        assert.deepEqual(rpc.params.inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
        assert.equal(created, undefined);
        created = result = { id: folderId, parentId: args.parentId, title: args.title, mimeType: driveFolderMime, trashed: false, owner: actor,
          inheritedPermissionsDisabled: args.inheritedPermissionsDisabled, etag: "created-folder-version", diagnostic: requestState };
      }
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", structuredContent: result } });
    } }) };
  } };
  const app = fixture(t, { actions: createExternalActions({ driveAccount: fixtureAccount }), initialTime: Date.now() });
  const phone = await app.pair();
  const other = await app.pair();
  const drive = { actor, parentId, name: "Reviewed folder", acceptParentMetadataVisibility: true };
  const command = { requestId: "drive-fixture-001", mode: "external-action", runner: "local", action: { operation, bindingId, ...drive } };
  const previewPath = "/api/commands/preview";
  const approvalPath = "/api/commands/approve";
  const destinations = "/api/external-actions";
  const createCalls = () => calls.filter(call => call.name === "create_file");
  const setAccess = allowed => app.store.mobile.setActionAccess(phone.deviceId, bindingId, allowed, operation);

  assert.ok(app.store.mobile.setActionAccess(phone.deviceId, bindingId, true, "gmail.send"));
  assert.equal((await app.request("GET", destinations, undefined, phone.token)).data.drive, undefined);
  assert.equal((await app.request("POST", previewPath, command, phone.token)).status, 403);
  assert.ok(setAccess(true));
  assert.equal((await app.request("GET", destinations, undefined, other.token)).data.drive, undefined);
  assert.equal((await app.request("POST", previewPath, command, other.token)).status, 403);
  const { subject: _subject, ...visibleLink } = link;
  assert.deepEqual((await app.request("GET", destinations, undefined, phone.token)).data.drive, visibleLink);
  for (const changed of [{ acceptParentMetadataVisibility: false }, { subject }, { content: "extra contents" }]) {
    assert.equal((await app.request("POST", previewPath, { ...command, action: { ...command.action, ...changed } }, phone.token)).status, 400);
  }
  assert.equal((await app.request("POST", previewPath, { ...command, action: { ...command.action, parentId: "wrong-parent" } }, phone.token)).status, 409);
  const proposed = await app.request("POST", previewPath, command, phone.token);
  assert.equal(proposed.status, 200);
  assert.deepEqual(proposed.data.drive, drive);
  assert.equal((await app.request("POST", previewPath, { ...command, action: { ...command.action, name: "Different name" } }, phone.token)).status, 409);
  const approve = { requestId: command.requestId, digest: proposed.data.digest };
  assert.equal((await app.request("POST", approvalPath, approve, other.token)).status, 409);
  current = { ...link, bindingId: "e".repeat(48), parentId: "different-parent" };
  assert.equal((await app.request("GET", destinations, undefined, phone.token)).data.drive, undefined);
  assert.equal((await app.request("POST", approvalPath, approve, phone.token)).status, 409);
  assert.equal(calls.length, 0);
  current = link;
  const accepted = await app.request("POST", approvalPath, approve, phone.token);
  assert.equal(accepted.status, 201, accepted.raw);
  const path = `/api/tasks/${accepted.data.taskId}`;
  await app.worker.tick();
  const pending = await app.request("GET", path, undefined, phone.token);
  assert.deepEqual(pending.data.approvedDrive, drive);
  assert.deepEqual(pending.data.providerApproval.choices, ["ALLOW_ONCE", "DENY_ONCE"]);
  for (const secret of [token, subject, requestState, bindingId]) assert.ok(!pending.raw.includes(secret));
  assert.equal(createCalls().length, 1);
  assert.equal(created, undefined);
  const choice = { reference: pending.data.providerApproval.id, decision: "ALLOW_ONCE" };
  assert.equal((await app.request("GET", path, undefined, other.token)).status, 404);
  assert.equal((await app.request("POST", path + "/provider-approval", choice, other.token)).status, 404);
  current = { ...link, status: "drive_mcp_reconnect" };
  assert.equal((await app.request("GET", path, undefined, phone.token)).data.providerApproval, undefined);
  assert.equal((await app.request("POST", path + "/provider-approval", choice, phone.token)).status, 409);
  current = link;
  assert.equal((await app.request("POST", path + "/provider-approval", choice, phone.token)).status, 200);
  assert.equal((await app.request("POST", path + "/provider-approval", choice, phone.token)).status, 409);
  await app.worker.tick();
  const completed = await app.request("GET", path, undefined, phone.token);
  assert.deepEqual(completed.data.result.receipt, { provider: "drive", folderId, parentId });
  assert.ok(!completed.raw.includes(requestState));
  assert.deepEqual(createCalls().map(call => call.arguments), Array(2).fill({ title: drive.name, parentId, contentMimeType: driveFolderMime,
    inheritedPermissionsDisabled: true }));
  assert.deepEqual((await app.request("POST", approvalPath, approve, phone.token)).data, { taskId: accepted.data.taskId, created: false });
  const taskRecord = new DatabaseSync(join(app.dataDir, "tasks.sqlite"));
  try {
    const original = app.store.detail(accepted.data.taskId).result;
    const overwrite = taskRecord.prepare("UPDATE tasks SET result=? WHERE id=?");
    for (const invalid of [{ parentId: "another-parent" }, { folderId: parentId }, { folderId: "../../outside" }]) {
      overwrite.run(JSON.stringify({ ...original, receipt: { ...original.receipt, ...invalid } }), accepted.data.taskId);
      assert.equal((await app.request("GET", path, undefined, phone.token)).data.result.receipt, undefined);
    }
    overwrite.run(JSON.stringify(original), accepted.data.taskId);
  } finally { taskRecord.close(); }

  const next = { ...command, requestId: "drive-fixture-002", action: { ...command.action, name: "Separate reviewed folder" } };
  const secondPreview = await app.request("POST", previewPath, next, phone.token);
  const second = await app.request("POST", approvalPath, { requestId: next.requestId, digest: secondPreview.data.digest }, phone.token);
  assert.equal(second.status, 201, second.raw);
  await app.worker.tick();
  const nextPath = `/api/tasks/${second.data.taskId}`;
  const { providerApproval } = (await app.request("GET", nextPath, undefined, phone.token)).data;
  assert.ok(providerApproval);
  assert.ok(setAccess(false));
  assert.ok(setAccess(true));
  assert.equal((await app.request("POST", nextPath + "/provider-approval", { ...choice, reference: providerApproval.id }, phone.token)).status, 409);
  await app.worker.tick();
  assert.equal(createCalls().length, 3);
  assert.equal((await app.request("GET", nextPath, undefined, phone.token)).data.reason, "grant_revoked");
  const third = { ...command, requestId: "drive-fixture-003", action: { ...command.action, name: "Folder waiting for a decision" } };
  const thirdPreview = await app.request("POST", previewPath, third, phone.token);
  const thirdApproved = await app.request("POST", approvalPath, { requestId: third.requestId, digest: thirdPreview.data.digest }, phone.token);
  assert.equal(thirdApproved.status, 201);
  await app.worker.tick();
  const thirdPath = `/api/tasks/${thirdApproved.data.taskId}`;
  const { providerApproval: thirdChoice } = (await app.request("GET", thirdPath, undefined, phone.token)).data;
  assert.ok(thirdChoice);
  app.restart();
  assert.equal((await app.request("POST", thirdPath + "/provider-approval", { ...choice, reference: thirdChoice.id }, phone.token)).status, 409);
  await app.worker.tick();
  assert.equal((await app.request("GET", thirdPath, undefined, phone.token)).data.reason, "provider_approval_expired");
  assert.equal(createCalls().length, 4);
  assert.deepEqual((await app.request("GET", path, undefined, phone.token)).data.result.receipt, completed.data.result.receipt);
  assert.ok(app.store.mobile.revoke(phone.deviceId));
  assert.equal((await app.request("GET", path, undefined, phone.token)).status, 401);
});

test("a phone can reply only to the Mac-approved Gmail thread while account and read evidence remain current", async t => {
  const actor = "fixture@example.invalid";
  const accountSubject = "fixture-account-id-private";
  const read = { bindingId: "a".repeat(48), actor, subject: accountSubject };
  const send = { bindingId: "b".repeat(48), actor, subject: accountSubject };
  const threadId = "approved-thread";
  const subject = "Re: Fixture note";
  const to = "confirmed@example.invalid";
  const calls = [];
  let sent = 0;
  let currentRead = read;
  const actions = createExternalActions({ gmailAccount: { status: () => ({ status: "connected", bindingId: send.bindingId, actor }),
    async prepareGrant(bindingId, { authorize }) {
      assert.equal(bindingId, send.bindingId);
      assert.ok(authorize());
      return { readGrant: () => ({ kind: "gmail-mcp-send", bindingId, actor, subject: accountSubject, token: "fixture-only-secret-token", scope: gmailSendScope, standardTier: true }) };
    } }, async fetcher(url, options) {
    if (String(url) === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json({ sub: accountSubject, email: actor, email_verified: true });
    assert.equal(String(url), "https://gmailmcp.googleapis.com/mcp/v1");
    const rpc = JSON.parse(options.body);
    calls.push(rpc.params);
    assert.equal(rpc.params.arguments.replyThreadId, threadId);
    assert.deepEqual(rpc.params.arguments.to, [to]);
    assert.equal(rpc.params.arguments.subject, subject);
    let result;
    if (!rpc.params.requestState) result = { resultType: "input_required", requestState: "fixture-only-private-provider-state", inputRequests: { approval_choice: {
      method: "elicitation/create", params: { mode: "form", message: "Review this reply", requestedSchema: { type: "object",
        required: ["approval_choice"], properties: { approval_choice: { title: "Reply once", type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } } } },
    } } };
    else { sent++; result = { resultType: "complete", structuredContent: { id: "gmail-reply-1", threadId } }; }
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  } });
  const app = fixture(t, { actions, gmailReplyBindings: () => [currentRead, send], initialTime: Date.now() });
  const phone = await app.pair(), other = await app.pair();
  const connection = { service: "gmail", bindingId: read.bindingId, includeThreadRefs: true };
  const source = app.store.enqueue({ source: "direct", title: "Inbox fixture", input: { mode: "connection", connection },
    grant: { kind: "connection-read", scope: googleReadScope(connection) } });
  assert.ok(app.store.finish(app.store.claim(1000), "completed", { verified: false,
    gmailThreads: [{ threadId, subject: "Fixture note", from: "Display only <not-the-recipient@example.invalid>" }] }));
  const grant = app.store.gmailReplyGrant(source.taskId, { deviceId: phone.deviceId, threadId, to, subject });
  assert.ok(grant);
  const path = "/api/commands/preview";
  const lookup = "/api/external-actions";
  const base = { requestId: "gmail-phone-reply-01", mode: "external-action", runner: "local", action: { operation: "gmail.send",
    replyAccessId: grant.id, body: "Unique fixture reply text\nLine two. " } };
  assert.deepEqual((await app.request("GET", lookup, undefined, phone.token)).data, { destinations: [], gmailReplies: [{ id: grant.id, actor, threadId, to, subject, expiresAt: grant.expiresAt }] });
  assert.deepEqual((await app.request("GET", lookup, undefined, other.token)).data, { destinations: [] });
  assert.equal((await app.request("POST", path, base, other.token)).status, 403);
  assert.equal((await app.request("POST", path, { ...base, action: { ...base.action, to: ["another@example.invalid"] } }, phone.token)).status, 400);
  const shown = await app.request("POST", path, base, phone.token);
  assert.equal(shown.status, 200, shown.raw);
  assert.deepEqual(shown.data.gmail, { bindingId: send.bindingId, actor, to: [to], cc: [], bcc: [], subject, body: base.action.body, replyThreadId: threadId });
  const handle = preview => ({ requestId: preview.data.requestId, digest: preview.data.digest });
  const approve = preview => app.request("POST", "/api/commands/approve", handle(preview), phone.token);
  const db = new DatabaseSync(join(app.dataDir, "tasks.sqlite"));
  try {
    const entry = db.prepare("SELECT approved_input FROM mobile_commands WHERE device_id=? AND request_id=?").get(phone.deviceId, base.requestId);
    assert.deepEqual(JSON.parse(entry.approved_input), { input: { mode: "external-action", gmailReplyAccessId: grant.id } });
  } finally { db.close(); }
  currentRead = { ...read, subject: "wrong-account-id" };
  assert.equal((await approve(shown)).status, 403);
  currentRead = read;
  const accepted = await approve(shown);
  assert.equal(accepted.status, 201, accepted.raw);
  await app.worker.tick();
  const taskPath = `/api/tasks/${accepted.data.taskId}`;
  const pending = await app.request("GET", taskPath, undefined, phone.token);
  assert.ok(pending.data.providerApproval);
  const choice = { reference: pending.data.providerApproval.id, decision: "ALLOW_ONCE" };
  assert.equal((await app.request("POST", taskPath + "/provider-approval", choice, other.token)).status, 404);
  assert.equal((await app.request("POST", taskPath + "/provider-approval", choice, phone.token)).status, 200);
  await app.worker.tick();
  const finished = await app.request("GET", taskPath, undefined, phone.token);
  assert.deepEqual(finished.data.result.receipt, { provider: "gmail", messageId: "gmail-reply-1", threadId });
  assert.equal(sent, 1);
  assert.deepEqual(calls[0].arguments, calls[1].arguments);
  assert.equal(calls[1].arguments.body, base.action.body);
  assert.ok(!finished.raw.includes(accountSubject));

  const next = await app.request("POST", path, { ...base, requestId: "gmail-phone-reply-02", action: { ...base.action, body: "Another fixture message" } }, phone.token);
  const second = await approve(next);
  const secondPath = `/api/tasks/${second.data.taskId}`;
  await app.worker.tick();
  const staged = await app.request("GET", secondPath, undefined, phone.token);
  assert.ok(staged.data.providerApproval);
  assert.ok(app.store.revoke(source.taskId));
  const nextChoice = { reference: staged.data.providerApproval.id, decision: "ALLOW_ONCE" };
  assert.equal((await app.request("POST", secondPath + "/provider-approval", nextChoice, phone.token)).status, 409);
  assert.equal((await app.request("GET", secondPath, undefined, phone.token)).data.reason, "grant_revoked");
  assert.equal((await app.request("GET", lookup, undefined, phone.token)).data.gmailReplies, undefined);
  assert.equal(calls.length, 3);
  assert.deepEqual((await approve(shown)).data, { taskId: accepted.data.taskId, created: false });
});

test("a paired Gmail thread target expires with its source and leaves no unused phone drafts in SQLite", async t => {
  const actor = "owner@example.invalid";
  const read = { actor, bindingId: "a".repeat(48), subject: "same-stable-account" };
  const send = { ...read, bindingId: "b".repeat(48) };
  const actions = createExternalActions({ gmailAccount: { status: () => ({ status: "connected", actor, bindingId: send.bindingId }) } });
  const app = fixture(t, { actions, gmailReplyBindings: () => [read, send] });
  const phone = await app.pair();
  const connection = { service: "gmail", bindingId: read.bindingId, includeThreadRefs: true };
  const source = app.store.enqueue({ source: "direct", title: "A recent Gmail read", input: { mode: "connection", connection },
    grant: { kind: "connection-read", scope: googleReadScope(connection) } });
  const threadId = "safe-reviewed-thread";
  assert.ok(app.store.finish(app.store.claim(1000), "completed", { verified: true, gmailThreads: [{ threadId }] }));
  const grant = app.store.gmailReplyGrant(source.taskId, { deviceId: phone.deviceId, threadId, to: "contact@example.invalid", subject: "Reviewed subject" });
  assert.ok(grant);
  const preview = requestId => app.request("POST", "/api/commands/preview", { requestId, mode: "external-action", runner: "local",
    action: { operation: "gmail.send", replyAccessId: grant.id, body: "Unapproved reply remains in memory" } }, phone.token);
  const first = await preview("expired-reply-on-restart");
  assert.equal(first.status, 200, first.raw);
  app.restart();
  const approve = before => app.request("POST", "/api/commands/approve", { requestId: before.data.requestId, digest: before.data.digest }, phone.token);
  assert.equal((await approve(first)).status, 410);
  const second = await preview("expired-reply-after-day");
  assert.equal(second.status, 200, second.raw);
  const accepted = await approve(second);
  assert.equal(accepted.status, 201, accepted.raw);
  app.advance(24 * 60 * 60_000);
  assert.equal(app.store.gmailReplySource(source.taskId), null);
  assert.equal(app.store.expireGmailReplyAccess(), 1);
  assert.equal(app.store.detail(accepted.data.taskId).reason, "grant_revoked");
  assert.equal(app.store.externalActionDispatched(accepted.data.taskId), false);
  assert.equal((await preview("read-no-longer-current")).status, 403);
  const newerSource = app.store.enqueue({ source: "direct", title: "A fresh Gmail read", input: { mode: "connection", connection },
    grant: { kind: "connection-read", scope: googleReadScope(connection) } });
  assert.ok(app.store.finish(app.store.claim(1000), "completed", { verified: true, gmailThreads: [{ threadId }] }));
  const freshGrant = app.store.gmailReplyGrant(newerSource.taskId, { deviceId: phone.deviceId, threadId,
    to: "contact@example.invalid", subject: "Reviewed subject" });
  const reviewedAgain = await app.request("POST", "/api/commands/preview", { requestId: "new-authorized-reply",
    mode: "external-action", runner: "local", action: { operation: "gmail.send", replyAccessId: freshGrant.id,
      body: "Unapproved reply remains in memory" } }, phone.token);
  assert.equal((await approve(reviewedAgain)).status, 201);
});

test("a Gmail send is previewed exactly and its provider decision stays with the granted phone", async t => {
  const bindingId = "c".repeat(48);
  const actor = "gmail-owner@example.invalid";
  const subject = "gmail-mobile-fixture-subject";
  const link = { status: "connected", bindingId, actor };
  const secret = "opaque-gmail-mobile-fixture";
  const calls = [];
  const actions = createExternalActions({ gmailAccount: { status: () => link, async prepareGrant(id, { authorize }) {
    assert.equal(id, bindingId);
    assert.ok(authorize());
    return { readGrant: () => ({ kind: "gmail-mcp-send", bindingId, actor, subject, token: "fixture-only-token-value", scope: gmailSendScope, standardTier: true }) };
  } }, async fetcher(url, request) {
    if (String(url) === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json({ sub: subject, email: actor, email_verified: true });
    assert.equal(String(url), "https://gmailmcp.googleapis.com/mcp/v1");
    const rpc = JSON.parse(request.body);
    calls.push(rpc.params);
    const result = rpc.params.requestState === undefined ? { resultType: "input_required", requestState: secret, inputRequests: { approval_choice: {
      method: "elicitation/create", params: { mode: "form", message: `Provider message ${secret}`, requestedSchema: { type: "object",
        required: ["approval_choice"], properties: { approval_choice: { title: `Provider title ${secret}`, type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } } } },
    } } } : { resultType: "complete", structuredContent: { id: "fixture-message", threadId: "fixture-thread" } };
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  } });
  const app = fixture(t, { actions, initialTime: Date.now() });
  const { token, deviceId } = await app.pair();
  const other = await app.pair();
  const gmail = { bindingId, actor, to: ["reader@example.invalid"], cc: ["reader-copy@example.invalid"], bcc: ["archive@example.invalid"],
    subject: "Exact phone subject", body: "Exact phone body.\nSecond line." };
  const command = { requestId: "gmail-fixture-001", mode: "external-action", runner: "local", action: { operation: "gmail.send", ...gmail } };
  const previewPath = "/api/commands/preview";
  assert.equal((await app.request("POST", previewPath, command, token)).status, 403);
  assert.ok(app.store.mobile.setActionAccess(deviceId, bindingId, true, "gmail.send"));
  assert.equal((await app.request("GET", "/api/external-actions", undefined, other.token)).data.gmail, undefined);
  assert.deepEqual((await app.request("GET", "/api/external-actions", undefined, token)).data.gmail, link);
  for (const unsupported of [{ attachments: [] }, { replyThreadId: "fixture-thread" }, { includeSignature: true }]) {
    assert.equal((await app.request("POST", previewPath, { ...command, action: { ...command.action, ...unsupported } }, token)).status, 400);
  }
  const preview = await app.request("POST", previewPath, command, token);
  assert.deepEqual(preview.data.gmail, gmail);
  assert.equal((await app.request("POST", previewPath, { ...command, action: { ...command.action, bcc: [] } }, token)).status, 409);
  assert.equal(calls.length, 0);
  const approve = { requestId: command.requestId, digest: preview.data.digest };
  const first = await app.request("POST", "/api/commands/approve", approve, token);
  assert.equal(first.status, 201);
  const path = "/api/tasks/" + first.data.taskId;
  await app.worker.tick();
  assert.equal(calls.length, 1);
  const pending = await app.request("GET", path, undefined, token);
  assert.deepEqual(pending.data.approvedGmail, gmail);
  assert.ok(!pending.raw.includes(secret));
  const decision = { reference: pending.data.providerApproval.id, decision: "ALLOW_ONCE" };
  assert.equal((await app.request("GET", path, undefined, other.token)).status, 404);
  assert.equal((await app.request("POST", path + "/provider-approval", decision, other.token)).status, 404);
  assert.equal((await app.request("POST", path + "/provider-approval", decision, token)).status, 200);
  assert.equal((await app.request("POST", path + "/provider-approval", decision, token)).status, 409);
  await app.worker.tick();
  const done = await app.request("GET", path, undefined, token);
  assert.deepEqual(done.data.result.receipt, { provider: "gmail", messageId: "fixture-message", threadId: "fixture-thread" });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].arguments, { to: gmail.to, cc: gmail.cc, bcc: gmail.bcc, subject: gmail.subject, body: gmail.body, includeSignature: false });
  assert.deepEqual(calls[0].arguments, calls[1].arguments);
  assert.deepEqual((await app.request("POST", "/api/commands/approve", approve, token)).data, { taskId: first.data.taskId, created: false });

  const next = { ...command, requestId: "gmail-fixture-002", action: { ...command.action, body: "A separate fixture message." } };
  const secondPreview = await app.request("POST", previewPath, next, token);
  const second = await app.request("POST", "/api/commands/approve", { requestId: next.requestId, digest: secondPreview.data.digest }, token);
  await app.worker.tick();
  const nextPath = "/api/tasks/" + second.data.taskId;
  const { providerApproval } = (await app.request("GET", nextPath, undefined, token)).data;
  assert.ok(app.store.mobile.setActionAccess(deviceId, bindingId, false, "gmail.send"));
  assert.ok(app.store.mobile.setActionAccess(deviceId, bindingId, true, "gmail.send"));
  assert.equal((await app.request("POST", nextPath + "/provider-approval", { reference: providerApproval.id, decision: "ALLOW_ONCE" }, token)).status, 409);
  await app.worker.tick();
  assert.equal(calls.length, 3);
  assert.equal((await app.request("GET", nextPath, undefined, token)).data.reason, "grant_revoked");
  assert.deepEqual((await app.request("GET", path, undefined, token)).data.result.receipt, done.data.result.receipt);
});

test("one paired phone approves every exact Slack batch step and recovers the original receipts after restart", async t => {
  const first = { bindingId: "a".repeat(48), workspaceLabel: "fixture.slack.com", teamId: "T123456", userId: "U123456" };
  const second = { bindingId: "b".repeat(48), workspaceLabel: "second.slack.com", teamId: "T654321", userId: "U654321", channelPost: true };
  const sent = [];
  let currentUser = second.userId;
  const actions = createExternalActions({ slackWriter: { list: () => [first, { ...second, userId: currentUser }],
    async reply({ begin, recordPosted, channelId, threadTs, text, workspaceLabel }) {
      assert.ok(begin());
      sent.push(text);
      const receipt = { channelId, timestamp: "1733300010.123456" };
      recordPosted(receipt);
      return { ...receipt, permalink: `https://${workspaceLabel}/archives/${channelId}/p1733300010123456?thread_ts=${threadTs}&cid=${channelId}` };
    },
    async post({ begin, channelId, text, workspaceLabel }) {
      assert.ok(begin());
      sent.push(text);
      return { channelId, timestamp: "1733300011.123456", permalink: `https://${workspaceLabel}/archives/${channelId}/p1733300011123456` };
    },
  } });
  const app = fixture(t, { actions });
  const phone = await app.pair();
  const other = await app.pair();
  const request = { mode: externalActionBatchMode, runner: "local", requestId: "phone-batch-test-01", actions: [
    { operation: "slack.reply", bindingId: first.bindingId, threadLink: "https://fixture.slack.com/archives/C123456/p1733300000123456", text: "  Exact reply\n" },
    { operation: "slack.post", bindingId: second.bindingId, userId: second.userId, channelLink: "https://second.slack.com/archives/C654321", text: "Exact post" },
  ] };
  const grant = (link, op, allowed = true) => app.store.mobile.setActionAccess(phone.deviceId, link.bindingId, allowed, op);
  const preview = (body, device = phone) => app.request("POST", "/api/commands/preview", body, device.token);
  const approve = ({ requestId, digest }, device = phone) => app.request("POST", "/api/commands/approve", { requestId, digest }, device.token);
  assert.ok(grant(first, "slack.reply"));
  assert.equal((await preview(request)).status, 403);
  assert.ok(grant(second, "slack.post"));
  assert.equal((await preview(request, other)).status, 403);
  const proposed = await preview(request);
  assert.equal(proposed.status, 200, proposed.raw);
  assert.deepEqual(proposed.data.batch.map(item => item.text), request.actions.map(item => item.text));
  assert.notEqual(proposed.data.batch[0].teamId, proposed.data.batch[1].teamId);
  assert.ok(!proposed.raw.includes(first.bindingId));
  assert.deepEqual(sent, []);
  const db = new DatabaseSync(join(app.dataDir, "tasks.sqlite"));
  try {
    const row = db.prepare("SELECT approved_input FROM mobile_commands WHERE device_id=? AND request_id=?").get(phone.deviceId, request.requestId);
    const saved = JSON.parse(row.approved_input);
    assert.deepEqual(saved.input.batch, request.actions.map(({ bindingId, operation }) => ({ bindingId, operation })));
    assert.ok(!row.approved_input.includes("Exact reply"));
  } finally { db.close(); }
  assert.equal((await approve(proposed.data, other)).status, 409);
  assert.equal((await preview({ ...request, actions: [...request.actions].reverse() })).status, 409);

  currentUser = "U001234";
  assert.equal((await approve(proposed.data)).status, 409);
  currentUser = second.userId;
  assert.ok(grant(second, "slack.post", false));
  assert.ok(grant(second, "slack.post"));
  assert.equal((await approve(proposed.data)).status, 410);
  const interrupted = await preview({ ...request, requestId: "phone-batch-before-restart" });
  assert.equal(interrupted.status, 200);
  app.restart();
  assert.equal((await approve(interrupted.data)).status, 410);
  assert.deepEqual(sent, []);
  const next = await preview({ ...request, requestId: "phone-batch-test-02" });
  const accepted = await approve(next.data);
  assert.equal(accepted.status, 201, accepted.raw);
  const path = `/api/tasks/${accepted.data.taskId}`;
  app.restart();
  await app.worker.tick();
  assert.deepEqual((await approve(next.data)).data, { taskId: accepted.data.taskId, created: false });
  assert.equal((await app.request("GET", path, undefined, other.token)).status, 404);
  const task = (await app.request("GET", path, undefined, phone.token)).data;
  assert.equal(task.state, "completed");
  assert.deepEqual(task.batch, next.data.batch);
  assert.deepEqual(task.batchSteps.map(item => item.state), ["verified", "verified"]);
  assert.deepEqual(task.batchSteps.map(item => item.receipt.provider), ["slack", "slack"]);
  assert.match(task.batchSteps[0].receipt.permalink, /thread_ts=1733300000.123456/);
  assert.deepEqual(sent, request.actions.map(item => item.text));

  const third = await preview({ ...request, requestId: "phone-batch-test-03", actions: request.actions.map(item => ({ ...item, text: "New " + item.text })) });
  const queued = await approve(third.data);
  assert.equal(queued.status, 201, queued.raw);
  assert.ok(grant(second, "slack.post", false));
  assert.ok(grant(second, "slack.post"));
  await app.worker.tick();
  const revoked = (await app.request("GET", `/api/tasks/${queued.data.taskId}`, undefined, phone.token)).data;
  assert.equal(revoked.reason, "grant_revoked");
  assert.deepEqual(revoked.batchSteps.map(item => item.state), ["released", "released"]);
  assert.equal(sent.length, 2);
});

test("a phone approves one exact Slack reply and gets a private verified or uncertain receipt", async t => {
  const binding = { bindingId: "a".repeat(48), workspaceLabel: "fixture.slack.com", teamId: "T123456", userId: "U123456" };
  const alternate = { bindingId: "b".repeat(48), workspaceLabel: "second.slack.com", teamId: "T654321", userId: "U654321" };
  const { teamId } = binding;
  const threadLink = "https://fixture.slack.com/archives/C123456/p1733300000123456";
  const permalink = "https://fixture.slack.com/archives/C123456/p1733300010123456?thread_ts=1733300000.123456&cid=C123456";
  const sent = [];
  const actions = createExternalActions({ slackWriter: {
    list: () => [binding, alternate],
    async reply({ channelId, threadTs, text, begin }) {
      assert.ok(begin());
      sent.push({ channelId, threadTs, text });
      if (sent.length > 1) throw new Error("Fixture lost the reply response");
      return { channelId, timestamp: "1733300010.123456", permalink };
    },
  } });
  const app = fixture(t, { actions });
  const { token, deviceId } = await app.pair();
  const other = await app.pair();
  assert.equal((await app.request("GET", "/api/external-actions")).status, 401);
  const reply = { operation: "slack.reply", bindingId: binding.bindingId, threadLink, text: "  Exact fixture reply\nLine two. " };
  const input = { requestId: "fixture-slack-1", mode: "external-action", runner: "local", action: reply };
  assert.deepEqual((await app.request("GET", "/api/external-actions", undefined, token)).data, { destinations: [] });
  assert.equal((await app.request("POST", "/api/commands/preview", input, token)).status, 403);
  assert.equal(app.store.mobile.setActionAccess(deviceId, binding.bindingId, true), true);
  assert.deepEqual(app.store.mobile.actionAccess(), [{ deviceId, bindingId: binding.bindingId, operation: "slack.reply" }]);
  app.restart();
  assert.deepEqual((await app.request("GET", "/api/external-actions", undefined, token)).data, { destinations: [{ ...binding, reply: true }] });
  assert.deepEqual((await app.request("GET", "/api/external-actions", undefined, other.token)).data, { destinations: [] });
  assert.equal((await app.request("POST", "/api/commands/preview", input, other.token)).status, 403);
  assert.equal((await app.request("POST", "/api/commands/preview", { ...input, action: { ...reply, bindingId: alternate.bindingId } }, token)).status, 403);
  assert.equal((await app.request("POST", "/api/commands/preview", { ...input, action: { ...reply, threadLink: "https://other.slack.com/archives/C123456/p1733300000123456" } }, token)).status, 400);
  const preview = await app.request("POST", "/api/commands/preview", input, token);
  assert.equal(preview.status, 200, preview.raw);
  assert.equal(preview.data.text, reply.text);
  assert.equal(preview.data.destination, "fixture.slack.com as U123456");
  assert.match(preview.data.scope, /C123456.*1733300000\.123456/);
  assert.deepEqual(sent, []);
  assert.equal((await app.request("POST", "/api/commands/preview", { ...input, action: { ...reply, text: "changed" } }, token)).status, 409);
  const approval = { requestId: preview.data.requestId, digest: preview.data.digest };
  assert.equal((await app.request("POST", "/api/commands/approve", approval, other.token)).status, 409);
  assert.deepEqual((await app.request("POST", "/api/commands/receipt", approval, token)).data, { taskId: null, created: false });
  await app.worker.tick();
  assert.deepEqual(sent, []);
  const { taskId } = (await app.request("POST", "/api/commands/approve", approval, token)).data;
  await app.worker.tick();
  assert.deepEqual((await app.request("POST", "/api/commands/approve", approval, token)).data, { taskId, created: false });
  assert.deepEqual(sent, [{ channelId: "C123456", threadTs: "1733300000.123456", text: reply.text }]);
  assert.equal((await app.request("GET", "/api/tasks/" + taskId, undefined, other.token)).status, 404);
  const done = (await app.request("GET", "/api/tasks/" + taskId, undefined, token)).data;
  assert.equal(done.state, "completed");
  assert.equal(done.actionDispatched, true);
  assert.deepEqual(done.result.receipt, { provider: "slack", channelId: "C123456", timestamp: "1733300010.123456", permalink });
  assert.ok(!JSON.stringify(done).includes(reply.text));

  assert.equal(app.store.mobile.setActionAccess(other.deviceId, binding.bindingId, true), true);
  for (const requester of [token, other.token]) {
    const duplicate = (await app.request("POST", "/api/commands/preview", { ...input, requestId: "fixture-duplicate" }, requester)).data;
    const refused = await app.request("POST", "/api/commands/approve", { requestId: duplicate.requestId, digest: duplicate.digest }, requester);
    assert.equal(refused.status, 409);
    assert.equal(refused.data.taskId, undefined);
    assert.ok(!refused.raw.includes(taskId));
  }
  assert.deepEqual(app.store.mobile.tasks(other.deviceId), []);

  const requestId = "fixture-slack-2";
  const retry = (await app.request("POST", "/api/commands/preview", { ...input, requestId, action: { ...reply, text: "A second approved fixture reply." } }, token)).data;
  const uncertain = (await app.request("POST", "/api/commands/approve", { requestId, digest: retry.digest }, token)).data;
  await app.worker.tick();
  const path = "/api/tasks/" + uncertain.taskId;
  const blocked = (await app.request("GET", path, undefined, token)).data;
  assert.equal(blocked.actionDispatched, true);
  assert.equal(blocked.reason, "action_outcome_unknown");
  assert.equal(blocked.actionThread, threadLink);
  assert.equal(blocked.result.receipt, undefined);
  assert.equal((await app.request("POST", path + "/resume", {}, token)).status, 409);
  await app.worker.tick();
  assert.equal(sent.length, 2);
});

test("phone public posts need a separate operation grant and its revocation leaves a thread reply queued", async t => {
  const bindingId = "f".repeat(48);
  const account = { bindingId, userId: "U123456", teamId: "T123456", workspaceLabel: "fixture.slack.com", channelPost: true };
  const channelLink = `https://${account.workspaceLabel}/archives/C123456`;
  const threadLink = `${channelLink}/p1733300000123456`;
  const sent = [];
  const actions = createExternalActions({ slackWriter: {
    list: () => [account],
    async post({ channelId, text, begin }) {
      assert.ok(begin());
      sent.push(text);
      if (sent.length > 1) throw new Error("Synthetic lost response after post");
      return { channelId, timestamp: "1733300010.123456", permalink: `${channelLink}/p1733300010123456` };
    },
  } });
  const app = fixture(t, { actions });
  const { deviceId, token } = await app.pair();
  const other = await app.pair();
  const dashboardAccount = { bindingId, workspaceLabel: account.workspaceLabel, teamId: account.teamId, userId: account.userId };
  const access = (allowed, op) => app.store.mobile.setActionAccess(deviceId, bindingId, allowed, op);
  const check = (method, path, body, auth = token) => app.request(method, path, body, auth);
  const preview = (requestId, action) => check("POST", "/api/commands/preview", { mode: "external-action", runner: "local", requestId, action });
  const approve = ({ requestId, digest }) => check("POST", "/api/commands/approve", { requestId, digest });
  const post = { operation: "slack.post", bindingId, userId: account.userId, channelLink, text: "  Public fixture post.\nLine two." };
  assert.ok(access(true, "slack.reply"));
  assert.equal((await preview("fixture-public-post", post)).status, 403);
  assert.ok(access(true, "slack.post"));
  app.restart();
  assert.deepEqual((await check("GET", "/api/external-actions")).data.destinations, [{ ...dashboardAccount, reply: true, channelPost: true }]);
  assert.deepEqual((await check("GET", "/api/external-actions", undefined, other.token)).data.destinations, []);
  assert.equal((await preview("fixture-wrong-poster", { ...post, userId: "U999999" })).status, 409);
  assert.ok(access(false, "slack.reply"));
  assert.deepEqual((await check("GET", "/api/external-actions")).data.destinations, [{ ...dashboardAccount, channelPost: true }]);

  const shown = await preview("fixture-public-post", post);
  assert.equal(shown.status, 200);
  assert.equal(shown.data.text, post.text);
  assert.match(shown.data.scope, /public channel C123456/);
  assert.deepEqual((await check("POST", "/api/commands/receipt", { requestId: shown.data.requestId, digest: shown.data.digest })).data,
    { taskId: null, created: false });
  const { taskId } = (await approve(shown.data)).data;
  assert.equal((await approve(shown.data)).status, 200);
  await app.worker.tick();
  const done = (await check("GET", `/api/tasks/${taskId}`)).data;
  assert.equal(done.actionOperation, "slack.post");
  assert.equal(done.actionDestination, channelLink);
  assert.equal(done.result.receipt.permalink, `${channelLink}/p1733300010123456`);
  const uncertain = (await approve((await preview("fixture-uncertain-public-post", { ...post, text: "Uncertain fixture." })).data)).data;
  await app.worker.tick();
  const recovery = (await check("GET", `/api/tasks/${uncertain.taskId}`)).data;
  assert.equal(recovery.reason, "action_outcome_unknown");
  assert.equal(recovery.actionDestination, channelLink);

  assert.ok(access(true, "slack.reply"));
  const queuedPost = (await approve((await preview("fixture-queued-public-post", { ...post, text: "Queued fixture." })).data)).data;
  const queuedReply = (await approve((await preview("fixture-queued-thread-reply", { operation: "slack.reply", bindingId, threadLink, text: "Queued reply." })).data)).data;
  assert.ok(access(false, "slack.post"));
  assert.equal(app.store.detail(queuedPost.taskId).reason, "grant_revoked");
  assert.equal(app.store.detail(queuedReply.taskId).state, "queued");
  assert.equal((await preview("fixture-denied-post", post)).status, 403);
  assert.deepEqual(sent, [post.text, "Uncertain fixture."]);
});

test("Slack DM phone grants are separate and the exact recipient and receipts stay with one device", async t => {
  const account = { bindingId: "a".repeat(48), workspaceLabel: "fixture.slack.com", teamId: "T123456", userId: "U123456", dm: true };
  const { bindingId, userId, teamId, workspaceLabel } = account;
  const channelId = "D567890", recipientId = "W123456";
  const channelLink = `https://app.slack.com/client/${teamId}/${channelId}`;
  const timestamp = "1733300010.123456";
  const permalink = `https://${workspaceLabel}/archives/${channelId}/p${timestamp.replace(".", "")}`;
  const text = "  Fixture <literal>|no markup\nline two. ";
  const approvedAction = { operation: "slack.dm", bindingId, userId, channelLink, recipientId, text };
  const sends = [];
  const actions = createExternalActions({ slackWriter: { list: () => [account], async dm(input) {
    const { begin, recordPosted, signal, ...action } = input;
    assert.deepEqual(action, { bindingId, teamId, workspaceLabel, userId, channelId, recipientId, text });
    assert.ok(begin());
    sends.push(action);
    return { channelId, recipientId, timestamp, permalink };
  } } });
  const app = fixture(t, { actions });
  const owner = await app.pair();
  const other = await app.pair();
  const access = (allowed, op = "slack.dm", deviceId = owner.deviceId) => app.store.mobile.setActionAccess(deviceId, bindingId, allowed, op);
  const request = (method, path, fields, device = owner) => app.request(method, path, fields, device.token);
  const preview = (requestId, action = approvedAction, device = owner) => request("POST", "/api/commands/preview", {
    requestId, action, mode: "external-action", runner: "local",
  }, device);
  const handle = ({ requestId, digest }) => ({ requestId, digest });
  const approve = (entry, device = owner) => request("POST", "/api/commands/approve", handle(entry), device);
  assert.ok(access(true, "slack.reply"));
  assert.ok(access(true, "slack.reply", other.deviceId));
  assert.equal((await preview("fixture-slack-dm")).status, 403);
  assert.ok(access(true));
  app.restart();
  assert.deepEqual((await request("GET", "/api/external-actions")).data.destinations, [{ bindingId, workspaceLabel, teamId, userId, reply: true, dm: true }]);
  assert.deepEqual((await request("GET", "/api/external-actions", undefined, other)).data.destinations, [{ bindingId, workspaceLabel, teamId, userId, reply: true }]);
  assert.equal((await preview("fixture-slack-dm", approvedAction, other)).status, 403);
  assert.equal((await preview("fixture-wrong-actor", { ...approvedAction, userId: "U999999" })).status, 409);
  for (const alteration of [{ recipientId: userId }, { recipientId: "bad" }, { channelLink: channelLink.replace(teamId, "T999999") },
    { channelLink: channelLink.replace(channelId, "C567890") }, { attachments: [] }, { threadLink: channelLink }]) {
    assert.equal((await preview("fixture-invalid-dm", { ...approvedAction, ...alteration })).status, 400);
  }
  const shown = await preview("fixture-slack-dm");
  assert.equal(shown.status, 200);
  assert.deepEqual(shown.data.slackDirect, { channelLink, recipientId, userId });
  assert.equal(shown.data.text, text);
  assert.equal((await approve(shown.data, other)).status, 409);
  assert.deepEqual(sends, []);
  const approved = await approve(shown.data);
  assert.equal(approved.status, 201);
  assert.equal((await approve(shown.data)).status, 200);
  await app.worker.tick();
  assert.equal(sends.length, 1);
  const detail = `/api/tasks/${approved.data.taskId}`;
  assert.equal((await request("GET", detail, undefined, other)).status, 404);
  assert.equal((await request("POST", "/api/commands/receipt", handle(shown.data), other)).status, 409);
  const saved = (await request("GET", detail)).data;
  assert.deepEqual(saved.approvedSlackDirect, { channelLink, recipientId, userId });
  assert.deepEqual(saved.result.receipt, { provider: "slack", channelId, recipientId, timestamp, permalink });
  assert.equal(JSON.stringify(saved).includes(text), false);

  const changed = { ...approvedAction, text: "New fixture." };
  const queued = await approve((await preview("fixture-queued-dm", changed)).data);
  assert.equal(queued.status, 201);
  const pending = (await preview("fixture-pending-dm", { ...changed, text: "Pending fixture." })).data;
  assert.ok(access(false));
  await app.worker.tick();
  assert.equal((await request("GET", `/api/tasks/${queued.data.taskId}`)).data.reason, "grant_revoked");
  assert.equal((await approve(pending)).status, 410);
  assert.equal((await preview("fixture-revoked-dm")).status, 403);
  assert.equal((await request("GET", detail)).data.result.receipt.permalink, permalink);
  assert.ok(app.store.mobile.hasActionAccess(owner.deviceId, bindingId, "slack.reply"));
  assert.equal(sends.length, 1);
});

test("phone writer revocation invalidates its pending and queued actions while preserving prior receipts", async t => {
  const binding = { bindingId: "a".repeat(48), workspaceLabel: "fixture.slack.com", teamId: "T123456", userId: "U123456" };
  const threadLink = "https://fixture.slack.com/archives/C123456/p1733300000123456";
  let installed = true;
  const actions = createExternalActions({ slackWriter: {
    list: () => installed ? [binding] : [],
    reply: () => assert.fail("A revoked or unlinked phone writer must not send"),
  } });
  const app = fixture(t, { actions });
  const { token, deviceId } = await app.pair();
  const { bindingId } = binding;
  const setAccess = allowed => app.store.mobile.setActionAccess(deviceId, bindingId, allowed);
  const preview = (requestId, text) => app.request("POST", "/api/commands/preview", { requestId, mode: "external-action", runner: "local",
    action: { operation: "slack.reply", bindingId, threadLink, text } }, token);
  const approve = ({ requestId, digest }) => app.request("POST", "/api/commands/approve", { requestId, digest }, token);
  assert.equal(setAccess("true"), false);
  assert.equal(setAccess(true), true);
  const pending = (await preview("fixture-pending", "Pending reply")).data;
  const queued = (await preview("fixture-queued1", "Queued reply")).data;
  const accepted = await approve(queued);
  assert.equal(accepted.status, 201);
  assert.equal(setAccess(false), true);
  assert.deepEqual(app.store.mobile.actionAccess(), []);
  assert.equal((await approve(pending)).status, 410);
  assert.equal((await app.request("POST", "/api/commands/receipt", { requestId: pending.requestId, digest: pending.digest }, token)).status, 410);
  assert.deepEqual((await app.request("POST", "/api/commands/receipt", { requestId: queued.requestId, digest: queued.digest }, token)).data,
    { taskId: accepted.data.taskId, created: false });
  assert.deepEqual((await approve(queued)).data, { taskId: accepted.data.taskId, created: false });
  assert.equal(app.store.detail(accepted.data.taskId).reason, "grant_revoked");
  app.restart();
  assert.deepEqual((await app.request("GET", "/api/external-actions", undefined, token)).data, { destinations: [] });

  assert.equal(setAccess(true), true);
  assert.equal((await approve(pending)).status, 410);
  await app.worker.tick();
  assert.equal(app.store.detail(accepted.data.taskId).state, "blocked");
  const current = await preview("fixture-current", "Fresh reply");
  assert.equal(current.status, 200);
  installed = false;
  assert.deepEqual((await app.request("GET", "/api/external-actions", undefined, token)).data, { destinations: [] });
  assert.equal((await approve(current.data)).status, 409);
  assert.equal(app.store.mobile.tasks(deviceId).length, 1);
  assert.equal(app.store.mobile.revoke(deviceId), true);
  assert.deepEqual(app.store.mobile.actionAccess(), []);
  assert.equal(setAccess(true), false);
});

test("one-tap Slack reply access stays bound to one paired phone and current Mac policy", { timeout: 3000 }, async t => {
  const binding = { bindingId: "a".repeat(48), workspaceLabel: "fixture.slack.com", teamId: "T123456", userId: "U123456" };
  const { bindingId, workspaceLabel, userId } = binding;
  const channelId = "C123456";
  const threadTs = "1733300000.123456";
  const threadLink = `https://${workspaceLabel}/archives/${channelId}/p${threadTs.replace(".", "")}`;
  const permalink = `https://${workspaceLabel}/archives/${channelId}/p1733300010123456?thread_ts=${threadTs}&cid=${channelId}`;
  const sent = [];
  let linked = true;
  let preflight;
  const actions = createExternalActions({ slackWriter: {
    list: () => linked ? [binding] : [],
    async reply({ channelId, threadTs, text, begin }) {
      if (preflight) {
        preflight.started.resolve();
        await preflight.release.promise;
      }
      assert.equal(begin(), true);
      sent.push({ channelId, threadTs, text });
      return { channelId, timestamp: "1733300010.123456", permalink };
    },
  } });
  const app = fixture(t, { actions });
  const phone = await app.pair();
  const other = await app.pair();
  let mac = await app.desktop();
  const policyPath = "/api/mobile/slack-exact-replies";
  const accessPath = "/api/mobile/action-access";
  const exactPath = "/api/commands/exact-slack-reply";
  const approvalPath = "/api/commands/approve";
  const receiptPath = "/api/commands/receipt";
  const ordinaryPath = "/api/commands/preview";
  const policyPayload = { deviceId: phone.deviceId, bindingId, allowed: true };
  const setPolicy = allowed => mac("POST", policyPath, { ...policyPayload, allowed });
  const command = (requestId, text) => ({ requestId, mode: "external-action", runner: "local", action: {
    operation: "slack.reply", bindingId, userId, threadLink, text,
  } });
  const text = "  Private exact fixture reply.\nSecond line. ";
  const first = command("first-exact-reply-fixture", text);
  const post = (path, data, requester = phone) => app.request("POST", path, data, requester.token);
  const reveal = requester => app.request("GET", "/api/external-actions", undefined, requester.token);
  const handle = ({ data: { requestId, digest } }) => ({ requestId, digest });
  assert.equal((await setPolicy(true)).status, 409);
  assert.equal((await post(exactPath, first)).status, 403);
  assert.equal((await mac("POST", accessPath, { deviceId: other.deviceId, bindingId, allowed: true })).status, 200);
  assert.equal((await mac("POST", accessPath, policyPayload)).status, 200);
  assert.deepEqual((await reveal(phone)).data.destinations, [{ ...binding, reply: true }]);
  assert.equal((await post(exactPath, first)).status, 403);
  assert.equal((await mac("POST", policyPath, policyPayload, { cookie: undefined })).status, 401);
  assert.equal((await mac("POST", policyPath, policyPayload, { origin: "https://outside.invalid" })).status, 403);
  assert.equal((await mac("POST", policyPath, { ...policyPayload, extra: true })).status, 409);
  linked = false;
  assert.equal((await setPolicy(true)).status, 409);
  linked = true;
  assert.equal((await setPolicy(true)).status, 200);
  assert.equal((await setPolicy(true)).status, 200);
  assert.deepEqual((await mac("GET", accessPath)).data.slackExactReplies, [{ deviceId: phone.deviceId, bindingId }]);
  assert.deepEqual((await reveal(phone)).data.destinations, [{ ...binding, reply: true, exactReply: true }]);
  assert.deepEqual((await reveal(other)).data.destinations, [{ ...binding, reply: true }]);
  assert.equal((await post(exactPath, first, other)).status, 403);
  assert.equal((await post(exactPath, { ...first, custom: true })).status, 400);
  assert.equal((await post(exactPath, { ...first, action: { ...first.action, mention: "<!here>" } })).status, 400);
  assert.equal((await post(exactPath, { ...first, action: { ...first.action, operation: "slack.post" } })).status, 400);
  assert.equal((await post(exactPath, { ...first, action: { ...first.action, userId: "U999999" } })).status, 409);
  assert.equal((await post(exactPath, { ...first, action: { ...first.action, threadLink: threadLink + "?thread_ts=123" } })).status, 400);
  assert.equal((await post(exactPath, { ...first, action: { ...first.action, threadLink: threadLink.replace(workspaceLabel, "another.slack.com") } })).status, 400);

  const preview = await post(exactPath, first);
  assert.equal(preview.status, 200, preview.raw);
  assert.deepEqual(preview.data.slackThread, { threadLink, workspaceLabel, userId });
  assert.equal(preview.data.requestId, first.requestId);
  assert.equal(preview.data.exactSlackReply, true);
  assert.equal(preview.data.approvalRequired, true);
  assert.equal(preview.data.text, text);
  assert.deepEqual((await post(exactPath, first)).data, { ...preview.data, taskId: null });
  assert.equal((await post(exactPath, { ...first, action: { ...first.action, text: "Changed reply" } })).status, 409);
  assert.equal((await post(ordinaryPath, first)).status, 409);
  assert.deepEqual(app.store.list().tasks, []);
  const db = new DatabaseSync(join(app.dataDir, "tasks.sqlite"), { readOnly: true });
  try {
    const { approved_input: raw } = db.prepare("SELECT approved_input FROM mobile_commands WHERE device_id=? AND request_id=?")
      .get(phone.deviceId, first.requestId);
    assert.doesNotMatch(raw, /Private exact fixture|Second line|p1733300000123456|U123456/);
    const { input } = JSON.parse(raw);
    assert.deepEqual(input.action, { operation: "slack.reply", bindingId });
    assert.match(input.exactSlackReplyPolicy, /^[a-f0-9-]{36}$/);
    assert.ok(!preview.raw.includes(input.exactSlackReplyPolicy));
  } finally { db.close(); }

  const firstHandle = handle(preview);
  assert.match(firstHandle.digest, /^[a-f0-9]{64}$/);
  assert.equal((await post(approvalPath, firstHandle, other)).status, 409);
  assert.equal((await post(approvalPath, { ...firstHandle, digest: "f".repeat(64) })).status, 409);
  assert.deepEqual((await post(receiptPath, firstHandle)).data, { taskId: null, created: false });
  const approved = await post(approvalPath, firstHandle);
  assert.equal(approved.status, 201, approved.raw);
  const { taskId } = approved.data;
  app.restart();
  mac = await app.desktop();
  await app.worker.tick();
  const fromReceipt = { taskId, created: false };
  assert.deepEqual((await post(receiptPath, firstHandle)).data, fromReceipt);
  assert.deepEqual((await post(approvalPath, firstHandle)).data, fromReceipt);
  const detail = await app.request("GET", `/api/tasks/${taskId}`, undefined, phone.token);
  assert.equal(detail.data.state, "completed");
  assert.equal(detail.data.result.verified, true);
  assert.equal(detail.data.result.receipt.permalink, permalink);
  assert.equal((await app.request("GET", `/api/tasks/${taskId}`, undefined, other.token)).status, 404);
  assert.deepEqual(sent, [{ channelId, threadTs, text }]);

  const awaiting = await post(exactPath, command("pending-exact-reply-fixture", "Unsent fixture."));
  const queued = await post(exactPath, command("queued-exact-reply-fixture", "Reserved fixture."));
  assert.equal(awaiting.status, 200);
  assert.equal(queued.status, 200);
  const queuedReply = await post(approvalPath, handle(queued));
  assert.equal(queuedReply.status, 201);
  const ordinary = await post(ordinaryPath, command("ordinary-reply-fixture", "Normal fixture reply."));
  assert.equal(ordinary.status, 200);
  assert.equal((await setPolicy(false)).status, 200);
  assert.deepEqual((await mac("GET", accessPath)).data.slackExactReplies, []);
  assert.deepEqual((await reveal(phone)).data.destinations, [{ ...binding, reply: true }]);
  assert.equal((await post(exactPath, first)).status, 403);
  assert.deepEqual((await post(receiptPath, firstHandle)).data, fromReceipt);
  assert.equal(app.store.detail(queuedReply.data.taskId).reason, "grant_revoked");
  assert.equal(app.store.detail(queuedReply.data.taskId).actionDispatched, false);
  assert.equal((await setPolicy(true)).status, 200);
  assert.equal((await post(approvalPath, handle(awaiting))).status, 410);
  assert.equal((await post(receiptPath, handle(awaiting))).status, 410);
  assert.equal(app.store.transition(queuedReply.data.taskId, "retry"), false);
  const ordinaryApproved = await post(approvalPath, handle(ordinary));
  assert.equal(ordinaryApproved.status, 201);
  await app.worker.tick();
  assert.deepEqual(sent, [{ channelId, threadTs, text }, { channelId, threadTs, text: "Normal fixture reply." }]);
  assert.equal(app.store.detail(ordinaryApproved.data.taskId).state, "completed");

  const racing = await post(exactPath, command("racing-exact-reply-fixture", "Blocked during fixture preflight."));
  assert.equal(racing.status, 200);
  const racingApproved = await post(approvalPath, handle(racing));
  assert.equal(racingApproved.status, 201);
  preflight = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  const running = app.worker.tick();
  try {
    await Promise.race([preflight.started.promise, running]);
    assert.equal(app.store.detail(racingApproved.data.taskId).state, "running");
    assert.equal((await setPolicy(false)).status, 200);
    assert.equal((await setPolicy(true)).status, 200);
  } finally {
    preflight.release.resolve();
    await running;
    preflight = undefined;
  }
  const blocked = app.store.detail(racingApproved.data.taskId);
  assert.equal(blocked.reason, "grant_revoked");
  assert.equal(blocked.actionDispatched, false);
  assert.equal(sent.length, 2);

  assert.equal((await mac("POST", accessPath, { ...policyPayload, allowed: false })).status, 200);
  assert.equal((await mac("POST", accessPath, policyPayload)).status, 200);
  assert.deepEqual((await reveal(phone)).data.destinations, [{ ...binding, reply: true }]);
  assert.equal((await post(exactPath, command("revoked-grant-reply-fixture", "Another fixture."))).status, 403);
  assert.equal((await mac("POST", `/api/mobile/devices/${phone.deviceId}/revoke`, {})).status, 200);
  assert.equal((await setPolicy(true)).status, 409);
  assert.equal((await post(receiptPath, firstHandle)).status, 401);
});

test("a phone writer grant revoked during preflight blocks dispatch even after a fresh grant", { timeout: 3000 }, async t => {
  const binding = { bindingId: "a".repeat(48), workspaceLabel: "fixture.slack.com", teamId: "T123456", userId: "U123456" };
  const gate = Promise.withResolvers();
  const preflight = Promise.withResolvers();
  let sent = false;
  const actions = createExternalActions({ slackWriter: {
    list: () => [binding],
    async reply({ begin }) {
      preflight.resolve();
      await gate.promise;
      if (begin() === true) sent = true;
    },
  } });
  const app = fixture(t, { actions });
  const { token, deviceId } = await app.pair();
  const { bindingId } = binding;
  assert.equal(app.store.mobile.setActionAccess(deviceId, bindingId, true), true);
  const preview = await app.request("POST", "/api/commands/preview", { requestId: "fixture-preflight", mode: "external-action", runner: "local",
    action: { operation: "slack.reply", bindingId, threadLink: "https://fixture.slack.com/archives/C123456/p1733300000123456", text: "Fixture reply" } }, token);
  assert.equal(preview.status, 200);
  const { requestId, digest } = preview.data;
  const approved = await app.request("POST", "/api/commands/approve", { requestId, digest }, token);
  assert.equal(approved.status, 201);
  const work = app.worker.tick();
  try {
    await Promise.race([preflight.promise, work]);
    assert.equal(app.store.detail(approved.data.taskId).state, "running");
    assert.equal(app.store.mobile.setActionAccess(deviceId, bindingId, false), true);
    assert.equal(app.store.mobile.setActionAccess(deviceId, bindingId, true), true);
  } finally {
    gate.resolve();
    await work;
  }
  assert.equal(sent, false);
  const task = app.store.detail(approved.data.taskId);
  assert.equal(task.reason, "grant_revoked");
  assert.equal(task.actionDispatched, false);
});

test("checked files, calendar export, and device notifications stay scoped to the approving phone", async t => {
  const app = fixture(t);
  const { token, deviceId } = await app.pair();
  const other = await app.pair();
  async function approve(input) {
    const preview = await app.request("POST", "/api/commands/preview", input, token);
    assert.equal(preview.status, 200, preview.raw);
    const result = await app.request("POST", "/api/commands/approve", { requestId: input.requestId, digest: preview.data.digest }, token);
    assert.equal(result.status, 201, result.raw);
    return result.data.taskId;
  }
  const file = { path: "answer.json", check: "json", content: '{"checked":true}\n' };
  const fileCommand = { mode: "file", runner: "local", prompt: "Save answer", requestId: "request-00124", operation: file };
  assert.equal((await app.request("POST", "/api/commands/preview", { ...fileCommand, operation: { ...file, content: "{invalid" } }, token)).status, 400);
  const fileTask = await approve(fileCommand);
  const receipt = "/api/tasks/" + fileTask;
  assert.equal((await app.request("POST", receipt + "/pause", {}, token)).status, 200);
  assert.equal((await app.request("POST", receipt + "/resume", {}, token)).status, 200);
  await app.worker.tick();
  assert.equal(readFileSync(join(app.dataDir, "workspaces", fileTask, file.path), "utf8"), file.content);
  const result = (await app.request("GET", receipt, undefined, token)).data.result;
  assert.equal(result.verified, true);
  assert.deepEqual(result.files, [file.path]);
  assert.equal(result.workspace, undefined);
  const download = receipt + "/file?name=answer.json";
  assert.equal((await app.request("GET", download, undefined, token)).raw, file.content);
  assert.equal((await app.request("GET", download, undefined, other.token)).status, 404);

  const at = app.now() + 120_000;
  const reminderTask = await approve({ requestId: "request-00125", prompt: "Call client", mode: "reminder", runner: "local", reminder: { title: "Private client; call", at } });
  await app.worker.tick();
  const [reminder] = (await app.request("GET", "/api/reminders", undefined, token)).data.items;
  assert.equal(reminder.at, at);
  const calendar = "/api/reminders/" + reminder.id + "/calendar";
  assert.equal((await app.request("GET", calendar, undefined, other.token)).status, 404);
  const ics = await app.request("GET", calendar, undefined, token);
  assert.equal(ics.headers["Content-Type"], "text/calendar; charset=utf-8");
  assert.match(ics.raw, /SUMMARY:Private client\\; call\r\nBEGIN:VALARM/);

  const key = createECDH("prime256v1");
  const subscription = { endpoint: "https://web.push.apple.com/fixture", keys: { p256dh: key.generateKeys().toString("base64url"), auth: Buffer.alloc(16).toString("base64url") } };
  assert.equal((await app.request("POST", "/api/notifications/subscribe", subscription, token)).status, 200);
  assert.equal((await app.request("POST", "/api/notifications/settings", { enabled: true, kinds: ["reminder"], quietStart: "00:00", quietEnd: "00:00", timeZone: "UTC" }, token)).status, 200);
  app.restart();
  app.advance(121_000);
  assert.equal(app.store.engagement.tick().length, 1);
  assert.deepEqual(app.store.engagement.tick(), []);
  const [delivery] = app.store.engagement.dueDeliveries();
  assert.equal(delivery.deviceId, deviceId);
  assert.doesNotMatch(JSON.stringify(delivery.notification), /Private client/);
  const due = (await app.request("GET", "/api/inbox", undefined, token)).data.items.find(item => item.kind === "reminder");
  assert.equal(due.taskId, reminderTask);
  assert.equal(app.store.mobile.revoke(deviceId), true);
  assert.equal(app.store.engagement.deliveryCurrent(delivery), false);
  assert.equal((await app.request("GET", "/api/today", undefined, token)).status, 401);
});

test("native Android push registrations are scoped to a paired device and preserve missing transport retries", async t => {
  const subscription = { kind: "fcm", token: "fixture-android-token:" + "A".repeat(96) };
  const notEnabled = fixture(t);
  const disabledPhone = await notEnabled.pair();
  assert.equal((await notEnabled.request("POST", "/api/notifications/subscribe", subscription, disabledPhone.token)).status, 503);
  const app = fixture(t, { androidPush: { validate: validateFcmSubscription } });
  const android = await app.pair();
  const other = await app.pair();
  const register = (proposal, token = android.token, headers) => app.request("POST", "/api/notifications/subscribe", proposal, token, headers);
  const settings = token => app.request("GET", "/api/notifications/settings", undefined, token);
  assert.equal((await register(subscription, null)).status, 401);
  assert.equal((await register(subscription, android.token, { origin: "https://wrong.example" })).status, 403);
  assert.equal((await register({ ...subscription, receipt: "no extra fields" })).status, 400);
  assert.equal((await register(subscription)).status, 200);
  assert.equal((await register(subscription, other.token)).status, 409);
  const actual = await settings(android.token);
  assert.equal(actual.data.androidPush, true);
  assert.equal(actual.data.transport, "fcm");
  assert.equal(actual.data.subscribed, true);
  assert.equal(actual.raw.includes(subscription.token), false);
  assert.equal((await settings(other.token)).data.transport, undefined);
  assert.equal((await app.request("POST", "/api/notifications/settings", { enabled: true, kinds: ["reminder"],
    quietStart: "12:03", quietEnd: "12:05", timeZone: "UTC" }, android.token)).status, 200);
  const at = app.now() + 120_000;
  app.store.engagement.scheduleReminder({ title: "Private reminder", deviceId: android.deviceId, at });
  app.restart();
  app.advance(121_000);
  app.store.engagement.tick();
  assert.deepEqual(app.store.engagement.dueDeliveries({ android: false }), []);
  const [delivery] = app.store.engagement.dueDeliveries({ web: false });
  assert.equal(delivery.deviceId, android.deviceId);
  assert.deepEqual(delivery.subscription, subscription);
  assert.doesNotMatch(JSON.stringify(delivery.notification), /Private reminder/);
  app.advance(58_000);
  assert.equal(app.store.engagement.deliveryCurrent(delivery), false);
  assert.equal(app.store.engagement.settleDelivery({ id: delivery.id, lease: delivery.lease, success: false, permanent: false }), true);
  assert.deepEqual(app.store.engagement.dueDeliveries(), []);
  app.advance(120_000);
  const [retried] = app.store.engagement.dueDeliveries({ web: false });
  assert.equal(retried.id, delivery.id);
  assert.equal(retried.attempt, 2);
  assert.equal(app.store.mobile.revoke(android.deviceId), true);
  assert.equal(app.store.engagement.deliveryCurrent(retried), false);
  assert.equal((await register(subscription)).status, 401);
});

test("background FCM refresh needs the paired device's existing native opt-in and fences stale delivery claims", async t => {
  const app = fixture(t, { androidPush: { validate: validateFcmSubscription } });
  const phone = await app.pair(), other = await app.pair();
  const post = (path, body, auth = phone.token) => app.request("POST", "/api/notifications/" + path, body, auth);
  const initial = { kind: "fcm", token: "fixture-android-token-initial" };
  const next = { kind: "fcm", token: "fixture-android-token-rotated" };
  const prefs = { enabled: true, kinds: ["reminder"], quietStart: "00:00", quietEnd: "00:00", timeZone: "UTC" };

  assert.equal((await post("refresh", initial, null)).status, 401);
  assert.equal((await post("settings", prefs)).status, 200);
  assert.equal((await post("refresh", initial)).status, 409);
  assert.equal((await post("subscribe", initial)).status, 200);
  assert.equal((await post("refresh", { kind: "web" })).status, 400);
  await post("settings", { ...prefs, enabled: false });
  assert.equal((await post("refresh", next)).status, 409);
  await post("settings", prefs);
  await post("settings", prefs, other.token);
  assert.equal((await post("refresh", initial, other.token)).status, 409);
  const at = app.now() + 120_000;
  app.store.engagement.scheduleReminder({ title: "Fixture", deviceId: phone.deviceId, at });
  app.advance(121_000);
  app.store.engagement.tick();
  const [oldLease] = app.store.engagement.dueDeliveries();
  assert.deepEqual(oldLease.subscription, initial);
  assert.deepEqual((await post("refresh", next)).data, { subscribed: true });
  assert.equal(app.store.engagement.deliveryCurrent(oldLease), false);
  assert.equal(app.store.engagement.expireSubscription(phone.deviceId, initial), false);
  const [rotated] = app.store.engagement.dueDeliveries();
  assert.deepEqual(rotated.subscription, next);
  assert.equal(rotated.id, oldLease.id);
  assert.equal((await post("refresh", next)).status, 200);
  assert.equal(app.store.engagement.deliveryCurrent(rotated), true);
  assert.equal(app.store.engagement.expireSubscription(phone.deviceId, next), true);
  app.restart();
  assert.equal((await post("refresh", next)).status, 409);
  const renewed = { kind: "fcm", token: "fixture-android-token-after-expiry" };
  assert.deepEqual((await post("refresh", renewed)).data, { subscribed: true });
  assert.equal(app.store.engagement.expireSubscription(phone.deviceId, renewed), true);
  assert.equal((await post("unsubscribe", {})).status, 200);
  assert.equal((await post("refresh", initial)).status, 409);

  const point = createECDH("prime256v1");
  point.generateKeys();
  const web = { endpoint: "https://web.push.apple.com/fixture", keys: { p256dh: point.getPublicKey().toString("base64url"),
    auth: Buffer.alloc(16, 1).toString("base64url") } };
  assert.equal((await post("subscribe", web)).status, 200);
  assert.equal((await post("refresh", renewed)).status, 409);
  assert.deepEqual(app.store.engagement.subscription(phone.deviceId), web);
  assert.equal(app.store.mobile.revoke(phone.deviceId), true);
  assert.equal((await post("refresh", renewed)).status, 401);
});

test("phone task details omit aggregate queue position including other devices and desktop work", async t => {
  const app = fixture(t);
  const first = await app.pair();
  const second = await app.pair();
  async function submit(device, requestId) {
    const preview = await app.request("POST", "/api/commands/preview", { requestId, mode: "chat", runner: "ollama", prompt: "Local draft" }, device.token);
    return (await app.request("POST", "/api/commands/approve", { requestId, digest: preview.data.digest }, device.token)).data.taskId;
  }
  app.store.enqueue({ source: "direct", title: "A desktop task", input: { prompt: "Draft privately" } });
  const privateTask = await submit(second, "other-queued-001");
  app.advance(1000);
  const taskId = await submit(first, "phone-queued-001");
  assert.equal(app.store.detail(taskId).queuePosition, 3);
  const owned = await app.request("GET", "/api/tasks/" + taskId, undefined, first.token);
  assert.equal(owned.status, 200);
  assert.equal(owned.data.state, "queued");
  assert.equal(Object.hasOwn(owned.data, "queuePosition"), false);
  assert.equal((await app.request("GET", "/api/tasks/" + privateTask, undefined, first.token)).status, 404);
});

test("expired phone approval stays expired and device revocation fences a running Ollama task", async t => {
  let release;
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const app = fixture(t, { draft: async () => new Promise(resolve => { release = resolve; started(); }) });
  const { token, deviceId } = await app.pair();
  const body = { requestId: "request-00126", mode: "chat", runner: "ollama", prompt: "Draft locally" };
  const expired = (await app.request("POST", "/api/commands/preview", body, token)).data;
  app.advance(16 * 60_000);
  assert.equal((await app.request("POST", "/api/commands/approve", { requestId: body.requestId, digest: expired.digest }, token)).status, 410);
  const fresh = (await app.request("POST", "/api/commands/preview", { ...body, requestId: "request-00127" }, token)).data;
  const submitted = (await app.request("POST", "/api/commands/approve", { requestId: fresh.requestId, digest: fresh.digest }, token)).data;
  const work = app.worker.tick();
  await ready;
  assert.equal(app.store.mobile.revoke(deviceId), true);
  assert.equal(app.store.detail(submitted.taskId).reason, "grant_revoked");
  release("Late answer");
  await work;
  assert.equal(app.store.detail(submitted.taskId).state, "blocked");
  assert.doesNotMatch(app.store.detail(submitted.taskId).result.text, /Late answer/);
});

test("phone digest settings and actionable suggestions remain private to that phone", async t => {
  const app = fixture(t);
  const owner = await app.pair();
  const other = await app.pair();
  const config = { daily: true, weekly: false, time: "09:30", timeZone: "UTC" };
  assert.deepEqual((await app.request("POST", "/api/digest/settings", config, owner.token)).data, config);
  assert.equal((await app.request("GET", "/api/digest/settings", undefined, other.token)).data.daily, false);
  const body = { requestId: "request-00128", mode: "chat", runner: "business", prompt: "Draft a private follow-up" };
  const preview = (await app.request("POST", "/api/commands/preview", body, owner.token)).data;
  const submitted = (await app.request("POST", "/api/commands/approve", { requestId: preview.requestId, digest: preview.digest }, owner.token)).data;
  await app.worker.tick();
  const [suggestion] = (await app.request("GET", "/api/suggestions", undefined, owner.token)).data.items;
  assert.deepEqual(suggestion.taskIds, [submitted.taskId]);
  assert.deepEqual((await app.request("GET", "/api/suggestions", undefined, other.token)).data.items, []);
  assert.equal((await app.request("POST", "/api/suggestions", { id: suggestion.id, action: "dismiss" }, other.token)).status, 409);
  app.advance(86_400_000);
  app.store.engagement.tick();
  const digest = (await app.request("GET", "/api/inbox", undefined, owner.token)).data.items.find(item => item.kind === "digest").digest;
  assert.equal(digest.counts.attention, 1);
  assert.equal(digest.suggestionCount, 1);
  assert.deepEqual((await app.request("GET", "/api/inbox", undefined, other.token)).data.items, []);
  assert.equal((await app.request("POST", "/api/suggestions", { id: suggestion.id, action: "dismiss" }, owner.token)).status, 200);
  assert.deepEqual((await app.request("GET", "/api/suggestions", undefined, owner.token)).data.items, []);
});
