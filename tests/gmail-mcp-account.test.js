import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { saveGoogleDesignation } from "../src/calendar.js";
import { createGmailMcpAccount } from "../src/gmail-mcp-account.js";
import { createGmailMcpWriter } from "../src/gmail-mcp-writer.js";
import { gmailSendScope } from "../src/gmail-writer.js";

const actor = "fixture-owner@example.invalid";
const subject = "fixture-subject";
const token = "fixture-access-token";
const refresh = "fixture-refresh-token";
const client = { clientId: "fixture123.apps.googleusercontent.com", clientSecret: "fixture-secret" };
const authorization = { ...client, agentEnabled: true, standardTier: true };
const scope = `openid email ${gmailSendScope}`;
const returnedScope = `openid https://www.googleapis.com/auth/userinfo.email ${gmailSendScope}`;
const tokenUrl = "https://oauth2.googleapis.com/token";
const userUrl = "https://openidconnect.googleapis.com/v1/userinfo";
const approval = { authorize: () => true };

function fixture(t, { designated = true } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "gmail-mcp-account-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  if (designated) saveGoogleDesignation(dataDir, actor);
  const path = join(dataDir, ".gmail-mcp-send-credentials.json");
  const calls = [];
  let challenge;
  let redirect;
  let callback;
  let override;
  let time = 1_000_000;

  function callbackServer(_options, handler) {
    callback = url => {
      let status;
      handler({ method: "GET", headers: { host: url.host }, url: url.pathname + url.search }, {
        writeHead(value, headers) { status = value; assert.equal(headers["Cache-Control"], "no-store"); },
        end(_text, done) { done?.(); },
      });
      return status;
    };
    return { once() {}, listen(port, host, ready) { assert.equal(port, 0); assert.equal(host, "127.0.0.1"); ready(); },
      address() { return { port: 39421 }; }, close() {}, closeAllConnections() {} };
  }

  async function fetcher(input, options) {
    const url = String(input);
    calls.push(url);
    assert.equal(options.redirect, "error");
    const alternate = await override?.(url, options);
    if (alternate) return alternate;
    if (url === tokenUrl) {
      assert.equal(options.method, "POST");
      assert.equal(options.body.get("client_id"), client.clientId);
      assert.equal(options.body.get("client_secret"), client.clientSecret);
      const tokens = { access_token: token, expires_in: 3600, token_type: "Bearer", scope: returnedScope };
      if (options.body.get("grant_type") === "authorization_code") {
        assert.equal(options.body.get("code"), "fixture-consent-code");
        assert.equal(options.body.get("redirect_uri"), redirect);
        assert.equal(createHash("sha256").update(options.body.get("code_verifier")).digest("base64url"), challenge);
        return Response.json({ ...tokens, refresh_token: refresh });
      }
      assert.equal(options.body.get("grant_type"), "refresh_token");
      assert.equal(options.body.get("refresh_token"), refresh);
      return Response.json(tokens);
    }
    assert.equal(url, userUrl);
    assert.equal(options.method, "GET");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    return Response.json({ email: actor, sub: subject, email_verified: true });
  }

  const account = createGmailMcpAccount({ dataDir, fetcher, callbackServer, now: () => time });
  function login(updates = {}) {
    return account.login({ ...authorization, openBrowser(address) {
      const url = new URL(address);
      assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
      assert.equal(url.searchParams.get("scope"), scope);
      assert.equal(url.searchParams.get("login_hint"), actor);
      assert.equal(url.searchParams.get("access_type"), "offline");
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      challenge = url.searchParams.get("code_challenge");
      redirect = url.searchParams.get("redirect_uri");
      const local = new URL(redirect);
      assert.equal(local.hostname, "127.0.0.1");
      local.searchParams.set("code", "fixture-consent-code");
      local.searchParams.set("state", "binding from a different request");
      assert.equal(callback(local), 400);
      local.searchParams.set("state", url.searchParams.get("state"));
      assert.equal(callback(local), 200);
    }, ...updates });
  }

  return { dataDir, path, account, login, calls, use(fn) { override = fn; }, advance(ms) { time += ms; } };
}

test("Gmail send links only the designated owner after an exact PKCE approval", async t => {
  const f = fixture(t, { designated: false });
  assert.deepEqual(f.account.status(), { status: "gmail_mcp_designation" });
  await assert.rejects(f.login(), { code: "gmail_mcp_designation" });
  saveGoogleDesignation(f.dataDir, actor);
  for (const overrides of [{ agentEnabled: false }, { standardTier: false }, { clientSecret: "" }]) {
    await assert.rejects(f.login(overrides), { code: "gmail_mcp_policy" });
  }
  assert.deepEqual(f.calls, []);
  f.use(url => url === userUrl ? Response.json({ email: "other@example.invalid", sub: "other", email_verified: true }) : undefined);
  await assert.rejects(f.login(), { code: "gmail_mcp_identity" });
  assert.deepEqual(f.account.status(), { status: "gmail_mcp_setup" });
  f.use(undefined);
  const saved = await f.login();
  assert.deepEqual(saved, { status: "connected", actor, bindingId: saved.bindingId });
  assert.match(saved.bindingId, /^[a-f0-9]{48}$/);
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  const raw = readFileSync(f.path, "utf8");
  assert.equal(JSON.parse(raw).subject, subject);
  assert.equal(raw.includes(token), false);
  assert.equal(raw.includes("fixture-consent-code"), false);
  await assert.rejects(f.login(), { code: "gmail_mcp_connected" });
  chmodSync(f.path, 0o644);
  assert.deepEqual(f.account.status(), { status: "gmail_mcp_policy" });
});

test("Gmail send refresh checks exact scope and immutable owner before exposing an action token", async t => {
  const f = fixture(t);
  const linked = await f.login();
  const initialCalls = f.calls.length;
  await assert.rejects(f.account.prepareGrant(linked.bindingId), { code: "gmail_mcp_scope" });
  await assert.rejects(f.account.prepareGrant("a".repeat(48), approval), { code: "gmail_mcp_scope" });
  assert.equal(f.calls.length, initialCalls);
  for (const wrongScope of [undefined, `${scope} https://www.googleapis.com/auth/gmail.metadata`]) {
    f.use(url => url === tokenUrl ? Response.json({ access_token: token, expires_in: 3600, token_type: "Bearer", scope: wrongScope }) : undefined);
    await assert.rejects(f.account.prepareGrant(linked.bindingId, approval), { code: "gmail_mcp_policy" });
    assert.equal(f.calls.at(-1), tokenUrl);
  }
  f.use(url => url === userUrl ? Response.json({ email: actor, sub: "changed-subject", email_verified: true }) : undefined);
  await assert.rejects(f.account.prepareGrant(linked.bindingId, approval), { code: "gmail_mcp_identity" });
  assert.equal(f.calls.at(-1), userUrl);
  f.use(undefined);
  const { readGrant } = await f.account.prepareGrant(linked.bindingId, approval);
  assert.deepEqual(readGrant(linked.bindingId), { kind: "gmail-mcp-send", bindingId: linked.bindingId, actor, subject, token,
    scope: gmailSendScope, standardTier: true });
  assert.throws(() => readGrant("a".repeat(48)), { code: "gmail_mcp_scope" });
  f.advance(3_600_000);
  assert.throws(() => readGrant(linked.bindingId), { code: "gmail_mcp_unavailable" });
});

test("Gmail send recovery survives restart and keeps the Gmail metadata link intact", async t => {
  const f = fixture(t);
  const readFile = join(f.dataDir, ".google-gmail-credentials.json");
  writeFileSync(readFile, "fixture read authorization\n", { mode: 0o600 });
  const { bindingId } = await f.login();
  f.use(url => url === tokenUrl ? Response.json({ error: "invalid_grant", error_description: "private provider diagnostics" }, { status: 400 }) : undefined);
  await assert.rejects(f.account.prepareGrant(bindingId, approval), error => error.code === "gmail_mcp_reconnect" &&
    !error.message.includes("private provider diagnostics"));
  assert.equal(statSync(`${f.path}.reconnect-${bindingId}`).mode & 0o777, 0o600);
  const otherProcess = createGmailMcpAccount({ dataDir: f.dataDir, fetcher: () => assert.fail("Revoked token should not be refreshed") });
  assert.deepEqual(otherProcess.status(), { status: "gmail_mcp_reconnect" });
  await assert.rejects(otherProcess.prepareGrant(bindingId, approval), { code: "gmail_mcp_reconnect" });
  assert.equal(otherProcess.disconnect(), true);
  assert.equal(otherProcess.disconnect(), false);
  assert.equal(readFileSync(readFile, "utf8"), "fixture read authorization\n");
  f.use(undefined);
  const linked = await f.login();
  assert.notEqual(linked.bindingId, bindingId);
  await assert.rejects(f.account.prepareGrant(bindingId, approval), { code: "gmail_mcp_scope" });
});

test("a fresh grant works with the writer fixture and stops on revocation or relinking", async t => {
  const f = fixture(t);
  const { bindingId } = await f.login();
  let approved = true;
  const { readGrant } = await f.account.prepareGrant(bindingId, { authorize: () => approved });
  const writer = createGmailMcpWriter({ readGrant, fetcher(url, options) {
    if (String(url) === userUrl) return Response.json({ email: actor, sub: subject, email_verified: true });
    assert.equal(String(url), "https://gmailmcp.googleapis.com/mcp/v1");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    return Response.json({ jsonrpc: "2.0", id: JSON.parse(options.body).id,
      result: { resultType: "complete", structuredContent: { id: "message-1", threadId: "thread-1" } } });
  } });
  const receipt = await writer.send({ bindingId, actor, to: ["receiver@example.invalid"], subject: "Fixture", body: "Fixture text",
    authorize: () => approved, begin: () => true, approveProvider: () => assert.fail("Fixture has no provider prompt") });
  assert.deepEqual(receipt, { messageId: "message-1", threadId: "thread-1" });
  approved = false;
  assert.throws(() => readGrant(bindingId), { code: "gmail_mcp_scope" });
  approved = true;
  f.account.disconnect();
  await f.login();
  assert.throws(() => readGrant(bindingId), { code: "gmail_mcp_scope" });
});

test("a staged confirmation can use the same verified grant after the original worker stops", async t => {
  const f = fixture(t);
  const { bindingId } = await f.login();
  const worker = new AbortController();
  let approved = true;
  const { readGrant } = await f.account.prepareGrant(bindingId, { signal: worker.signal, authorize: () => approved });
  const before = readGrant(bindingId);
  const calls = f.calls.length;
  worker.abort();

  assert.deepEqual(readGrant(bindingId), before);
  await assert.rejects(f.account.prepareGrant(bindingId, { ...approval, signal: worker.signal }), { code: "gmail_mcp_cancelled" });
  assert.equal(f.calls.length, calls);
  approved = false;
  assert.throws(() => readGrant(bindingId), { code: "gmail_mcp_scope" });
  approved = true;
  f.account.disconnect();
  await f.login();
  assert.throws(() => readGrant(bindingId), { code: "gmail_mcp_scope" });
});

test("the owner CLI only allows local status without a TTY and prints no credentials", async t => {
  const f = fixture(t);
  const script = fileURLToPath(new URL("../scripts/gmail-send-account.mjs", import.meta.url));
  const options = { encoding: "utf8", env: { AGENT_DATA_DIR: f.dataDir }, stdio: ["ignore", "pipe", "pipe"] };
  for (const command of ["login", "disconnect"]) {
    const result = spawnSync(process.execPath, [script, command], options);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /interactive Mac terminal/);
  }
  const linked = await f.login();
  const status = execFileSync(process.execPath, [script, "status"], options);
  assert.match(status, /local Gmail send-only authorization/);
  for (const privateValue of [actor, subject, client.clientSecret, refresh, linked.bindingId]) assert.equal(status.includes(privateValue), false);
});
