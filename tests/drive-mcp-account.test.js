import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { saveCredentials, saveGoogleDesignation } from "../src/calendar.js";
import { createDriveBlobAccount, createDriveMcpAccount } from "../src/drive-mcp-account.js";
import { driveWriteScope } from "../src/drive-writer.js";

const actor = "synthetic-owner@gmail.com";
const subject = "synthetic-oidc-subject";
const permissionId = "synthetic-drive-permission-id";
const parentId = "synthetic-drive-parent";
const parentName = "Synthetic selected folder";
const fileId = "synthetic-drive-text-file";
const fileName = "Synthetic selected file";
const client = { clientId: "picker-fixture.apps.googleusercontent.com", clientSecret: "synthetic-picker-client" };
const readClient = { clientId: "reader-fixture.apps.googleusercontent.com", clientSecret: "synthetic-read-client" };
const writeToken = "synthetic-write-access-token";
const readToken = "synthetic-read-access-token";
const writeRefresh = "synthetic-write-refresh-token";
const readRefresh = "synthetic-read-refresh-token";
const readScope = "openid email https://www.googleapis.com/auth/drive.metadata.readonly";
const code = "synthetic-picker-code";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const userInfo = "https://openidconnect.googleapis.com/v1/userinfo";
const driveAbout = "https://www.googleapis.com/drive/v3/about";
const mcp = "https://drivemcp.googleapis.com/mcp/v1";
const parent = { id: parentId, title: parentName, mimeType: "application/vnd.google-apps.folder", owner: actor, trashed: false,
  capabilities: { canAddChildren: true }, etag: "synthetic-parent-etag" };
const file = { id: fileId, title: fileName, parentId, mimeType: "text/plain", owner: actor, trashed: false };

function fixture(t, { email = actor, readLinked = true } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "agent-drive-mcp-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  if (email) saveGoogleDesignation(dataDir, email);
  const readPath = join(dataDir, ".google-drive-credentials.json");
  if (readLinked) saveCredentials(readPath, { version: 1, service: "drive", email, subject, ...readClient,
    bindingId: "1".repeat(48), standardTier: true, scopes: readScope, refreshToken: readRefresh });
  const requests = [];
  let browser;
  let respondToCallback;
  let override;
  let time = 500_000;

  function callbackServer(_options, handler) {
    respondToCallback = url => {
      let status;
      handler({ method: "GET", headers: { host: url.host }, url: url.pathname + url.search }, {
        writeHead(value, headers) { status = value; assert.equal(headers["Cache-Control"], "no-store"); },
        end(message, done) { assert.ok(!message.includes(code)); done?.(); },
      });
      return status;
    };
    return { once() {}, listen(port, host, ready) { assert.equal(port, 0); assert.equal(host, "127.0.0.1"); ready(); },
      address() { return { port: 39523 }; }, close() {}, closeAllConnections() {} };
  }

  function fetcher(input, options) {
    const url = new URL(input);
    const endpoint = url.origin + url.pathname;
    requests.push(endpoint);
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    const result = override?.(endpoint, options);
    if (result) return result;
    if (endpoint === tokenEndpoint) {
      assert.equal(options.method, "POST");
      const exchange = options.body.get("grant_type") === "authorization_code";
      const reader = options.body.get("client_id") === readClient.clientId;
      assert.equal(options.body.get("client_id"), reader ? readClient.clientId : client.clientId);
      assert.equal(options.body.get("client_secret"), reader ? readClient.clientSecret : client.clientSecret);
      const response = { access_token: reader ? readToken : writeToken, token_type: "Bearer", expires_in: 3600,
        scope: reader ? readScope : driveWriteScope };
      if (exchange) {
        assert.equal(reader, false);
        assert.equal(options.body.get("code"), code);
        assert.equal(options.body.get("redirect_uri"), browser.searchParams.get("redirect_uri"));
        assert.equal(createHash("sha256").update(options.body.get("code_verifier")).digest("base64url"), browser.searchParams.get("code_challenge"));
        assert.equal(options.body.has("pickedFileId"), false);
        return Response.json({ ...response, refresh_token: writeRefresh });
      }
      assert.equal(options.body.get("grant_type"), "refresh_token");
      assert.equal(options.body.get("refresh_token"), reader ? readRefresh : writeRefresh);
      return Response.json(response);
    }
    if (endpoint === userInfo) {
      assert.deepEqual(options.headers, { Authorization: `Bearer ${readToken}`, Accept: "application/json" });
      return Response.json({ email: actor, email_verified: true, sub: subject });
    }
    if (endpoint === driveAbout) {
      assert.equal(options.method, "GET");
      assert.ok([`Bearer ${readToken}`, `Bearer ${writeToken}`].includes(options.headers.Authorization));
      assert.deepEqual(Object.fromEntries(url.searchParams), { fields: "user(me,emailAddress,permissionId)" });
      return Response.json({ user: { me: true, emailAddress: actor, permissionId } });
    }
    assert.equal(endpoint, mcp);
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, `Bearer ${writeToken}`);
    const rpc = JSON.parse(options.body);
    assert.equal(rpc.method, "tools/call");
    assert.equal(rpc.params.name, "get_file_metadata");
    const selected = browser.searchParams.get("mimetypes") === "text/plain" ? file : parent;
    assert.deepEqual(rpc.params.arguments, { fileId: selected.id, excludeContentSnippets: true });
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", structuredContent: selected } });
  }

  const accountOptions = { dataDir, fetcher, callbackServer, now: () => time };
  const account = createDriveMcpAccount(accountOptions);
  const blob = createDriveBlobAccount(accountOptions);
  function selectedLogin({ changeCallback, ...overrides } = {}, textFile = false) {
    return (textFile ? blob : account).login({ ...client, agentEnabled: true, standardTier: true, openBrowser(address) {
      browser = new URL(address);
      assert.equal(browser.origin + browser.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
      const params = browser.searchParams;
      assert.equal(params.get("scope"), driveWriteScope);
      assert.equal(params.get("trigger_onepick"), "true");
      assert.equal(params.get("allow_folder_selection"), textFile ? null : "true");
      assert.equal(params.get("mimetypes"), textFile ? "text/plain" : "application/vnd.google-apps.folder");
      assert.equal(params.has("allow_multiple"), false);
      assert.equal(params.get("prompt"), "consent");
      assert.equal(params.get("login_hint"), actor);
      assert.equal(params.get("code_challenge_method"), "S256");
      const redirect = new URL(params.get("redirect_uri"));
      redirect.search = new URLSearchParams({ state: "wrong", code, scope: driveWriteScope, picked_file_ids: textFile ? fileId : parentId });
      assert.equal(respondToCallback(redirect), 400);
      redirect.searchParams.set("state", params.get("state"));
      changeCallback?.(redirect.searchParams);
      assert.equal(respondToCallback(redirect), changeCallback ? 400 : 200);
    }, ...overrides });
  }

  return { account, blob, dataDir, login: options => selectedLogin(options), blobLogin: options => selectedLogin(options, true), requests,
    path: join(dataDir, ".drive-mcp-folder-credentials.json"), blobPath: join(dataDir, ".drive-mcp-blob-credentials.json"), readPath,
    advance(ms) { time += ms; }, use(fn) { override = fn; } };
}

test("Drive owner setup binds the Picker-selected parent to an independently verified account", async t => {
  const f = fixture(t);
  const linked = await f.login({ parentId: "untrusted-id-is-ignored" });
  assert.deepEqual(linked, { status: "connected", actor, subject, parentId, parentName, bindingId: linked.bindingId });
  assert.match(linked.bindingId, /^[a-f0-9]{48}$/);
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  const saved = readFileSync(f.path, "utf8");
  assert.equal(saved.includes(writeRefresh), true);
  for (const value of [writeToken, readRefresh, readToken, code, "untrusted-id-is-ignored"]) assert.equal(saved.includes(value), false);
  assert.deepEqual(f.requests, [tokenEndpoint, userInfo, driveAbout, tokenEndpoint, driveAbout, mcp]);
  await assert.rejects(f.login(), { code: "drive_mcp_connected" });
});

test("Drive owner setup rejects missing setup and ambiguous or excessive Picker callback scope", async t => {
  const f = fixture(t);
  const noDesignation = fixture(t, { email: null, readLinked: false });
  await assert.rejects(noDesignation.login(), { code: "drive_mcp_designation" });
  const noReader = fixture(t, { readLinked: false });
  await assert.rejects(noReader.login(), { code: "drive_mcp_read_binding" });
  for (const overrides of [{ agentEnabled: false }, { standardTier: false }]) {
    await assert.rejects(f.login(overrides), { code: "drive_mcp_policy" });
  }
  for (const changeCallback of [params => params.delete("picked_file_ids"), params => params.append("picked_file_ids", parentId),
    params => params.set("picked_file_ids", `${parentId},other-folder`), params => params.set("scope", `openid ${driveWriteScope}`),
    params => params.set("picked_file_ids", "root")]) {
    await assert.rejects(f.login({ changeCallback }), { code: "drive_mcp_picker" });
  }
  assert.deepEqual(f.requests, []);
});

test("Drive owner setup denies account mismatch and unowned, shared-drive or unusable selections", async t => {
  const f = fixture(t);
  f.use((endpoint, options) => endpoint === driveAbout && options.headers.Authorization === `Bearer ${writeToken}`
    ? Response.json({ user: { me: true, emailAddress: actor, permissionId: "different-drive-account" } }) : undefined);
  await assert.rejects(f.login(), { code: "drive_mcp_identity" });
  assert.equal(f.requests.includes(mcp), false);
  for (const changes of [{ owner: "different-owner@gmail.com" }, { sharedDriveId: "shared-drive" }, { trashed: true },
    { id: "different-folder" }, { mimeType: "application/vnd.google-apps.shortcut" }, { capabilities: { canAddChildren: false } }]) {
    f.use((endpoint, options) => endpoint === mcp ? Response.json({ jsonrpc: "2.0", id: JSON.parse(options.body).id,
      result: { resultType: "complete", structuredContent: { ...parent, ...changes } } }) : undefined);
    await assert.rejects(f.login(), { code: "drive_mcp_destination" });
  }
  assert.deepEqual(f.account.status(), { status: "drive_mcp_setup" });
});

test("Drive prepared transport uses only the write grant and rechecks binding, approval, and expiry for a new worker", async t => {
  const f = fixture(t);
  const { bindingId } = await f.login();
  f.requests.length = 0;
  await assert.rejects(f.account.prepareTransport(bindingId, { authorize: () => false }), { code: "drive_mcp_scope" });
  assert.deepEqual(f.requests, []);
  const original = new AbortController();
  let allowed = true;
  const { transport } = await f.account.prepareTransport(bindingId, { signal: original.signal, authorize: () => allowed });
  assert.deepEqual(f.requests, [tokenEndpoint]);
  original.abort();
  const context = { bindingId, actor, subject, parentId, signal: new AbortController().signal };
  const verified = await transport.verify(context);
  assert.equal(verified.consumerAccount, true);
  assert.equal(verified.parentAccess, "user-selected");
  assert.equal(verified.token, undefined);
  assert.deepEqual(f.requests, [tokenEndpoint]);
  await assert.rejects(transport.verify({ ...context, parentId: "different-parent" }));
  await assert.rejects(transport.verify({ ...context, subject: "different-oidc-subject" }));
  assert.deepEqual(f.requests, [tokenEndpoint]);
  allowed = false;
  await assert.rejects(transport.verify(context), { code: "drive_mcp_scope" });
  allowed = true;
  f.use(endpoint => endpoint === tokenEndpoint
    ? Response.json({ access_token: writeToken, token_type: "Bearer", expires_in: 3600, scope: `${driveWriteScope} email` }) : undefined);
  await assert.rejects(f.account.prepareTransport(bindingId, { authorize: () => true }), { code: "drive_mcp_policy" });
  f.advance(3_600_000);
  await assert.rejects(transport.verify(context), { code: "drive_mcp_unavailable" });
  assert.deepEqual(f.requests, [tokenEndpoint, tokenEndpoint]);
});

test("Drive expired refresh is local to the old binding and re-link does not restore approval", async t => {
  const f = fixture(t);
  const { bindingId } = await f.login();
  f.use(endpoint => endpoint === tokenEndpoint ? Response.json({ error: "invalid_grant" }, { status: 400 }) : undefined);
  await assert.rejects(f.account.prepareTransport(bindingId, { authorize: () => true }), { code: "drive_mcp_reconnect" });
  assert.deepEqual(f.account.status(), { status: "drive_mcp_reconnect" });
  assert.equal(f.account.disconnect(), true);
  assert.equal(f.account.disconnect(), false);
  f.use(undefined);
  const replacement = await f.login();
  assert.notEqual(bindingId, replacement.bindingId);
  await assert.rejects(f.account.prepareTransport(bindingId, { authorize: () => true }), { code: "drive_mcp_scope" });
  writeFileSync(f.path, JSON.stringify({ ...JSON.parse(readFileSync(f.path, "utf8")), actor: "other-owner@gmail.com" }));
  assert.deepEqual(f.account.status(), { status: "drive_mcp_identity" });
});

test("Drive text setup pins exactly one Picker-selected blob and keeps the folder grant separate", async t => {
  const f = fixture(t);
  const folder = await f.login();
  assert.deepEqual(f.blob.status(), { status: "drive_mcp_setup" });
  f.requests.length = 0;
  const linked = await f.blobLogin({ fileId: "untrusted-id-is-ignored", parentId: "untrusted-parent-is-ignored" });
  const { bindingId } = linked;
  assert.match(bindingId, /^[a-f0-9]{48}$/);
  assert.notEqual(bindingId, folder.bindingId);
  assert.deepEqual(linked, { status: "connected", bindingId, actor, subject, parentId, fileId, fileName, mimeType: "text/plain" });
  assert.deepEqual(f.requests, [tokenEndpoint, userInfo, driveAbout, tokenEndpoint, driveAbout, mcp]);
  assert.equal(statSync(f.blobPath).mode & 0o777, 0o600);
  const saved = readFileSync(f.blobPath, "utf8");
  assert.equal(saved.includes(writeRefresh), true);
  for (const value of [writeToken, readRefresh, readToken, code, "untrusted-"]) assert.equal(saved.includes(value), false);
  assert.deepEqual(f.account.status(), folder);
  f.requests.length = 0;
  await assert.rejects(f.blob.prepareGrant(folder.bindingId, { authorize: () => true }), { code: "drive_mcp_scope" });
  await assert.rejects(f.account.prepareTransport(bindingId, { authorize: () => true }), { code: "drive_mcp_scope" });
  assert.deepEqual(f.requests, []);
  assert.equal(f.blob.disconnect(), true);
  assert.deepEqual(f.account.status(), folder);
  writeFileSync(f.blobPath, readFileSync(f.path), { mode: 0o600 });
  assert.deepEqual(f.blob.status(), { status: "drive_mcp_policy" });
});

test("Drive text setup rejects ambiguous Picker results and nonmatching blob metadata", async t => {
  const f = fixture(t);
  for (const changeCallback of [params => params.append("picked_file_ids", fileId),
    params => params.set("picked_file_ids", `${fileId},${parentId}`), params => params.set("scope", `${driveWriteScope} email`)]) {
    await assert.rejects(f.blobLogin({ changeCallback }), { code: "drive_mcp_picker" });
  }
  assert.deepEqual(f.requests, []);
  f.use((endpoint, options) => endpoint === driveAbout && options.headers.Authorization === `Bearer ${writeToken}`
    ? Response.json({ user: { me: true, emailAddress: actor, permissionId: "another-owner-id" } }) : undefined);
  await assert.rejects(f.blobLogin(), { code: "drive_mcp_identity" });
  assert.equal(f.requests.includes(mcp), false);
  for (const changes of [{ owner: "another-owner@gmail.com" }, { sharedDriveId: "other-drive" }, { shortcutDetails: {} },
    { trashed: true }, { trashed: undefined }, { id: "different-file" }, { mimeType: "application/vnd.google-apps.shortcut" },
    { parentId: "root" }, { parentId: undefined }, { parentId: fileId }, { title: "line\nbreak" }, { title: " x.txt" },
    { title: "a".repeat(121) }, { title: "bad/file" }]) {
    f.use((endpoint, options) => endpoint === mcp ? Response.json({ jsonrpc: "2.0", id: JSON.parse(options.body).id,
      result: { resultType: "complete", structuredContent: { ...file, ...changes } } }) : undefined);
    await assert.rejects(f.blobLogin(), { code: "drive_mcp_destination" });
    assert.deepEqual(f.blob.status(), { status: "drive_mcp_setup" });
  }
});

test("Drive blob grant refresh rechecks local binding, approval, and expiry without Drive REST calls", async t => {
  const f = fixture(t);
  const { bindingId } = await f.blobLogin();
  f.requests.length = 0;
  let approved = true;
  const authorize = () => approved;
  await assert.rejects(f.blob.prepareGrant(bindingId, { authorize: async () => true }), { code: "drive_mcp_scope" });
  await assert.rejects(f.blob.prepareGrant(bindingId, { authorize, signal: AbortSignal.abort() }), { code: "drive_mcp_cancelled" });
  assert.deepEqual(f.requests, []);
  f.use(endpoint => endpoint === tokenEndpoint
    ? Response.json({ access_token: writeToken, token_type: "Bearer", expires_in: 3600, scope: `${driveWriteScope} email` }) : undefined);
  await assert.rejects(f.blob.prepareGrant(bindingId, { authorize }), { code: "drive_mcp_policy" });
  assert.deepEqual(f.requests, [tokenEndpoint]);
  f.use(undefined);
  const { readGrant } = await f.blob.prepareGrant(bindingId, { authorize });
  const grant = readGrant(bindingId);
  assert.deepEqual(grant, { bindingId, actor, subject, fileId, parentId, fileName, mimeType: "text/plain", token: writeToken,
    credentialVersion: grant.credentialVersion, scope: driveWriteScope, standardTier: true, consumerAccount: true,
    parentAccess: "user-selected", ownerPermissionId: permissionId });
  assert.match(grant.credentialVersion, /^[a-f0-9]{48}$/);
  assert.equal(Object.isFrozen(grant), true);
  assert.throws(() => readGrant("1".repeat(48)), { code: "drive_mcp_scope" });
  approved = false;
  assert.throws(() => readGrant(bindingId), { code: "drive_mcp_scope" });
  approved = true;
  const saved = JSON.parse(readFileSync(f.blobPath, "utf8"));
  writeFileSync(f.blobPath, JSON.stringify({ ...saved, fileName: "Different .txt" }));
  assert.throws(() => readGrant(bindingId), { code: "drive_mcp_scope" });
  writeFileSync(f.blobPath, JSON.stringify(saved));
  f.advance(3_595_000);
  assert.throws(() => readGrant(bindingId), { code: "drive_mcp_unavailable" });
  assert.deepEqual(f.requests, [tokenEndpoint, tokenEndpoint]);
});

test("Owner Drive setup command reports the exact local profile without exposing credentials", async t => {
  const f = fixture(t);
  const status = (...args) => spawnSync(process.execPath, ["scripts/drive-write-account.mjs", ...args, "status"],
    { env: { ...process.env, AGENT_DATA_DIR: f.dataDir }, encoding: "utf8" });
  assert.equal(status("--text").status, 1);
  assert.match(status("--text").stderr, /--text login/);
  await f.blobLogin();
  const blob = status("--text");
  assert.equal(blob.status, 0);
  assert.equal(blob.stderr, "");
  assert.equal(blob.stdout, "Local Drive text file authorization is saved. Google verifies it when an approved text file request runs.\n");
  const folder = status();
  assert.equal(folder.status, 1);
  assert.match(folder.stderr, /drive-write-account\.mjs login/);
  assert.deepEqual(f.requests, [tokenEndpoint, userInfo, driveAbout, tokenEndpoint, driveAbout, mcp]);
});
