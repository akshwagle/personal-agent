import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { saveGoogleDesignation } from "../src/calendar.js";
import { createDriveMcpReadAccount, driveMcpReadScopes } from "../src/drive-mcp-read-account.js";
import { GoogleConnectionError } from "../src/google-connections.js";

const actor = "drive-owner@example.invalid";
const subject = "fixture-google-immutable-subject";
const client = { clientId: "fixture-read123.apps.googleusercontent.com", clientSecret: "fixture-private-client" };
const token = "fixture-drive-read-access-token";
const refreshToken = "fixture-drive-read-refresh-token";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const userInfo = "https://openidconnect.googleapis.com/v1/userinfo";
const signedIn = { email: actor, email_verified: true, sub: subject };
const exactScope = "openid email https://www.googleapis.com/auth/drive.metadata.readonly";
const allowed = () => true;
const prefix = "google_drive_mcp_";

function fixture(t, { designate = true } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "drive-mcp-read-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  if (designate) saveGoogleDesignation(dataDir, actor);
  const requests = [];
  let callback;
  let authorization;
  let override;
  let time = 10_000;

  function callbackServer(_options, handler) {
    callback = url => {
      let status;
      handler({ method: "GET", headers: { host: url.host }, url: url.pathname + url.search }, {
        writeHead(value, headers) { status = value; assert.equal(headers["Cache-Control"], "no-store"); },
        end(_message, done) { done?.(); },
      });
      return status;
    };
    return { once() {}, listen(port, host, ready) { assert.equal(port, 0); assert.equal(host, "127.0.0.1"); ready(); },
      address() { return { port: 39422 }; }, close() {}, closeAllConnections() {} };
  }

  async function fetcher(input, options) {
    const url = String(input);
    requests.push(url);
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.ok(options.signal instanceof AbortSignal);
    if (url === userInfo) {
      assert.equal(options.method, "GET");
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      return await override?.(url) ?? Response.json(signedIn);
    }
    assert.equal(url, tokenEndpoint);
    assert.equal(options.method, "POST");
    assert.equal(options.body.get("client_id"), client.clientId);
    assert.equal(options.body.get("client_secret"), client.clientSecret);
    const grantType = options.body.get("grant_type");
    const grant = { access_token: token, token_type: "Bearer", expires_in: 3600, scope: exactScope };
    if (grantType === "authorization_code") {
      assert.equal(options.body.get("code"), "fixture-oauth-code");
      assert.equal(options.body.get("redirect_uri"), authorization.searchParams.get("redirect_uri"));
      assert.equal(createHash("sha256").update(options.body.get("code_verifier")).digest("base64url"), authorization.searchParams.get("code_challenge"));
      return await override?.(url, grantType, grant) ?? Response.json({ ...grant, refresh_token: refreshToken });
    }
    assert.equal(grantType, "refresh_token");
    assert.equal(options.body.get("refresh_token"), refreshToken);
    assert.equal(options.body.has("scope"), false);
    return await override?.(url, grantType, grant) ?? Response.json(grant);
  }

  const account = createDriveMcpReadAccount({ dataDir, fetcher, callbackServer, now: () => time });
  function login(overrides = {}) {
    return account.login({ ...client, agentEnabled: true, standardTier: true, openBrowser(address) {
      authorization = new URL(address);
      assert.equal(authorization.origin + authorization.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
      assert.equal(authorization.searchParams.get("scope"), exactScope);
      assert.equal(authorization.searchParams.get("login_hint"), actor);
      assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
      assert.equal(authorization.searchParams.get("access_type"), "offline");
      const redirect = new URL(authorization.searchParams.get("redirect_uri"));
      redirect.search = new URLSearchParams({ state: "wrong", code: "fixture-oauth-code" });
      assert.equal(callback(redirect), 400);
      redirect.searchParams.set("state", authorization.searchParams.get("state"));
      assert.equal(callback(redirect), 200);
    }, ...overrides });
  }

  return { account, dataDir, path: join(dataDir, ".drive-mcp-read-credentials.json"), requests, login,
    use(response) { override = response; }, advance(ms) { time += ms; } };
}

const hasCode = reason => ({ code: prefix + reason });

test("Drive MCP links only its read scope and pins the designated verified Google subject", async t => {
  const f = fixture(t, { designate: false });
  assert.equal(driveMcpReadScopes, exactScope);
  assert.deepEqual(f.account.status(), { status: prefix + "designation" });
  await assert.rejects(f.login(), hasCode("designation"));
  saveGoogleDesignation(f.dataDir, actor);
  assert.deepEqual(f.account.status(), { status: prefix + "setup" });
  await assert.rejects(f.login({ agentEnabled: false }), hasCode("policy"));
  await assert.rejects(f.login({ standardTier: false }), hasCode("policy"));
  assert.deepEqual(f.requests, []);
  f.use((url, _type, grant) => url === tokenEndpoint && Response.json({ ...grant, refresh_token: refreshToken, scope: exactScope + " https://www.googleapis.com/auth/drive.file" }));
  await assert.rejects(f.login(), hasCode("policy"));
  f.use(url => url === userInfo ? Response.json({ ...signedIn, email_verified: false }) : undefined);
  await assert.rejects(f.login(), hasCode("identity"));
  f.use(url => url === userInfo ? Response.json({ ...signedIn, email: "different@example.invalid" }) : undefined);
  await assert.rejects(f.login(), hasCode("identity"));
  f.use(undefined);
  const state = await f.login();
  assert.deepEqual(state, { status: "connected", bindingId: state.bindingId });
  assert.match(state.bindingId, /^[a-f0-9]{48}$/);
  assert.deepEqual(f.account.readIdentity(), { actor, subject, bindingId: state.bindingId });
  assert.deepEqual(f.requests.slice(-2), [tokenEndpoint, userInfo]);
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  assert.ok(!readFileSync(f.path, "utf8").includes(token));
  await assert.rejects(f.login(), hasCode("connected"));
});

test("Drive MCP refresh needs exact task authorization, scope and TTL before further provider calls", async t => {
  const f = fixture(t);
  const { bindingId } = await f.login();
  f.requests.length = 0;
  await assert.rejects(f.account.prepareRead("a".repeat(48), { authorize: allowed }), hasCode("scope"));
  await assert.rejects(f.account.prepareRead(bindingId, {}), hasCode("scope"));
  await assert.rejects(f.account.prepareRead(bindingId, { authorize: () => false }), hasCode("scope"));
  await assert.rejects(f.account.prepareRead(bindingId, { authorize: allowed, signal: AbortSignal.abort() }), hasCode("cancelled"));
  assert.deepEqual(f.requests, []);

  for (const changes of [{ scope: undefined }, { scope: exactScope.replace(".metadata.readonly", ".readonly") },
    { scope: exactScope + " https://www.googleapis.com/auth/drive.file" }, { expires_in: 0 }, { access_token: "delimiter:included" }]) {
    f.use((_url, _type, grant) => Response.json({ ...grant, ...changes }));
    await assert.rejects(f.account.prepareRead(bindingId, { authorize: allowed }), hasCode("policy"));
  }
  f.use((_url, _type, grant) => Response.json({ ...grant, scope: "https://www.googleapis.com/auth/drive.metadata.readonly https://www.googleapis.com/auth/userinfo.email openid", expires_in: 60 }));
  const grant = await f.account.prepareRead(bindingId, { authorize: allowed });
  assert.deepEqual({ actor: grant.actor, subject: grant.subject, token: grant.token }, { actor, subject, token });
  assert.equal(grant.check(), true);
  f.advance(55_000);
  assert.throws(grant.check, hasCode("unavailable"));
  assert.equal(f.requests.filter(url => url === tokenEndpoint).length, 6);
  assert.equal(f.requests.includes(userInfo), false);
});

test("Drive MCP stops on a revoked approval, changed credential or cancellation while refreshing", async t => {
  const f = fixture(t);
  const { bindingId } = await f.login();
  let current = true;
  const authorize = () => current;
  f.use(() => { current = false; });
  await assert.rejects(f.account.prepareRead(bindingId, { authorize }), hasCode("scope"));
  f.use(undefined);
  current = true;
  const controller = new AbortController();
  const grant = await f.account.prepareRead(bindingId, { authorize, signal: controller.signal });
  current = false;
  assert.throws(grant.check, hasCode("scope"));
  current = true;
  const stored = JSON.parse(readFileSync(f.path, "utf8"));
  f.use(() => writeFileSync(f.path, JSON.stringify({ ...stored, refreshToken: "replacement-refresh-token" })));
  await assert.rejects(f.account.prepareRead(bindingId, { authorize }), hasCode("scope"));
  assert.throws(grant.check, hasCode("scope"));
  controller.abort();
  assert.throws(grant.check, hasCode("cancelled"));
  f.use(undefined);
  assert.equal(f.account.disconnect(), true);
  assert.notEqual((await f.login()).bindingId, bindingId);
  await assert.rejects(f.account.prepareRead(bindingId, { authorize }), hasCode("scope"));
});

test("Drive MCP invalid_grant persists scoped recovery and leaves Drive REST and selected-item credentials alone", async t => {
  const f = fixture(t);
  const existing = [".google-drive-credentials.json", ".drive-mcp-folder-credentials.json", ".drive-mcp-blob-credentials.json"].map(name => join(f.dataDir, name));
  for (const file of existing) writeFileSync(file, "independent fixture\n", { mode: 0o600 });
  const { bindingId } = await f.login();
  f.use(() => Response.json({ error: "invalid_grant", error_description: "Private provider content" }, { status: 400 }));
  await assert.rejects(f.account.prepareRead(bindingId, { authorize: allowed }), error => error instanceof GoogleConnectionError &&
    error.code === prefix + "reconnect" && error.message.includes("drive:mcp-read-account") && !error.message.includes("Private provider content"));
  const restarted = createDriveMcpReadAccount({ dataDir: f.dataDir, fetcher: () => assert.fail("A disconnected grant cannot call Google") });
  const state = restarted.status();
  assert.deepEqual(state, { status: prefix + "reconnect" });
  assert.equal(state.reauthorizationBindingId, bindingId);
  assert.ok(!JSON.stringify(state).includes(bindingId));
  assert.equal(restarted.readIdentity(), null);
  await assert.rejects(restarted.prepareRead(bindingId, { authorize: allowed }), hasCode("reconnect"));
  assert.equal(restarted.disconnect(), true);
  assert.equal(restarted.disconnect(), false);
  for (const file of existing) assert.equal(readFileSync(file, "utf8"), "independent fixture\n");
});

test("Drive MCP account CLI keeps identity and credential values out of status output and needs an interactive login", async t => {
  const f = fixture(t);
  const { bindingId } = await f.login();
  const script = fileURLToPath(new URL("../scripts/drive-mcp-read-account.mjs", import.meta.url));
  const opts = { env: { AGENT_DATA_DIR: f.dataDir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
  for (const command of ["login", "disconnect"]) {
    const result = spawnSync(process.execPath, [script, command], opts);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /interactive Mac terminal/);
  }
  const connected = spawnSync(process.execPath, [script, "status"], opts);
  assert.equal(connected.status, 0);
  assert.match(connected.stdout, /Drive MCP read authorization is saved locally/);
  for (const value of [actor, subject, bindingId, client.clientId, client.clientSecret, token, refreshToken]) {
    assert.ok(!`${connected.stdout}${connected.stderr}`.includes(value));
  }
  chmodSync(f.path, 0o644);
  assert.deepEqual(f.account.status(), { status: prefix + "policy" });
});
