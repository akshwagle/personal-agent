import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { createMcpOAuth } from "../src/mcp-oauth.js";

const resource = "https://mcp.example.com/mcp";
const issuer = "https://auth.example.com/accounts";
const clientId = "fixture-desktop-client";
const jwksUri = "https://auth.example.com/jwks";
const redirectUri = "http://127.0.0.1:4100/oauth/callback";
const options = { connectorId: "fixture", ownerBinding: "owner-connection", subject: "provider-owner", authorize: () => true };
const scopes = ["openid", "fixture:read"];
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "fixture-signing-key", use: "sig", alg: "RS256" };
const b64 = value => Buffer.from(JSON.stringify(value)).toString("base64url");

function fixture({ secrets, adjust } = {}) {
  const calls = [];
  const kept = new Map();
  const credentials = secrets ?? { get: async name => kept.get(name) ?? null, set: async (name, value) => kept.set(name, value), remove: async name => kept.delete(name) };
  const connector = { resource, issuer, clientId, jwksUri, scopes };
  const state = { clock: 1_000_000, nonce: null, omitRefreshIdentity: false, changes: {} };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchFn = async (url, init = {}) => {
    const text = String(url);
    calls.push({ url: text, method: init.method ?? "GET", body: init.body, redirect: init.redirect });
    const custom = await adjust?.(text, init, json);
    if (custom) return custom;
    if (text === "https://mcp.example.com/.well-known/oauth-protected-resource/mcp") {
      return json({ resource, authorization_servers: [issuer], ...state.changes.resource });
    }
    if (["https://auth.example.com/.well-known/oauth-authorization-server/accounts", issuer + "/.well-known/openid-configuration"].includes(text)) {
      return json({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token", jwks_uri: jwksUri,
        code_challenge_methods_supported: ["S256"], id_token_signing_alg_values_supported: ["RS256"], authorization_response_iss_parameter_supported: true,
        ...state.changes.metadata });
    }
    if (text === jwksUri) return json({ keys: [jwk], ...state.changes.jwks });
    if (text === issuer + "/token") {
      const form = new URLSearchParams(init.body);
      const refresh = form.get("grant_type") === "refresh_token";
      const suffix = refresh ? "2" : "1";
      const access = "access-" + suffix;
      const head = b64({ alg: "RS256", kid: jwk.kid, ...state.changes.header });
      const payload = b64({ iss: issuer, sub: options.subject, aud: clientId, ...(refresh ? {} : { nonce: state.nonce }),
        iat: Math.floor(state.clock / 1000), exp: Math.floor(state.clock / 1000) + 3600,
        at_hash: createHash("sha256").update(access).digest().subarray(0, 16).toString("base64url"), ...state.changes.claims });
      const signature = sign("RSA-SHA256", Buffer.from(`${head}.${payload}`), privateKey).toString("base64url");
      return json({ access_token: access, refresh_token: "refresh-" + suffix, expires_in: 3600, scope: scopes.join(" "), token_type: "Bearer",
        ...(refresh && state.omitRefreshIdentity ? {} : { id_token: `${head}.${payload}.${signature}` }), ...state.changes.token });
    }
    return json({}, 404);
  };
  const create = () => createMcpOAuth({ fetchFn, secrets: credentials, redirectUri, connectors: { fixture: connector }, now: () => state.clock });
  const oauth = create();
  const begin = async (input = options) => {
    const started = await oauth.begin(input);
    const url = new URL(started.authorizeUrl);
    state.nonce = url.searchParams.get("nonce");
    return { ...started, url };
  };
  const complete = (started, updates) => oauth.complete({ state: started.state, code: "fixture-code", iss: issuer, ...options, ...updates });
  return { oauth, begin, complete, create, state, calls, kept, connector };
}

test("configured sign-in uses exact resource, issuer, preregistered client, scopes and PKCE", async () => {
  const f = fixture();
  const started = await f.begin();
  assert.equal(started.url.origin + started.url.pathname, issuer + "/authorize");
  assert.equal(started.url.searchParams.get("client_id"), clientId);
  assert.equal(started.url.searchParams.get("redirect_uri"), redirectUri);
  assert.equal(started.url.searchParams.get("resource"), resource);
  assert.equal(started.url.searchParams.get("scope"), "fixture:read openid");
  assert.equal(started.url.searchParams.get("state"), started.state);
  assert.ok(f.state.nonce.length > 20);
  assert.equal(started.url.searchParams.get("code_challenge_method"), "S256");

  const { id, expiresAt } = await f.complete(started);
  const token = f.calls.find(call => call.url.endsWith("/token"));
  const form = new URLSearchParams(token.body);
  assert.equal(token.redirect, "error");
  assert.equal(form.get("resource"), resource);
  assert.equal(form.get("client_id"), clientId);
  assert.equal(form.get("code"), "fixture-code");
  assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"), started.url.searchParams.get("code_challenge"));
  assert.deepEqual(await f.oauth.status(id, options), { status: "connected", expiresAt, lastVerifiedAt: f.state.clock });
  assert.equal(await f.create().token(id, options), "access-1");
  assert.equal(f.kept.size, 1);
  assert.ok(f.kept.has(`mcp-oauth-${id}`));
  await assert.rejects(f.complete(started), { code: "oauth_expired" });
  assert.equal(f.calls.filter(call => call.method === "POST").length, 1);
});

test("a different owner cannot use callback state; a mismatched advertised issuer consumes it without token exchange", async () => {
  const f = fixture();
  const started = await f.begin();
  await assert.rejects(f.complete(started, { ownerBinding: "another-owner" }), { code: "oauth_expired" });
  await assert.rejects(f.complete(started, { iss: "https://other.example.com" }), { code: "oauth_identity" });
  await assert.rejects(f.complete(started), { code: "oauth_expired" });
  await assert.rejects(f.complete(await f.begin(), { iss: undefined }), { code: "oauth_identity" });
  assert.equal(f.calls.filter(call => call.method === "POST").length, 0);
  assert.equal(f.kept.size, 0);
});

test("connector discovery rejects unconfigured endpoints and exact resource or issuer mismatch", async () => {
  const f = fixture();
  await assert.rejects(f.begin({ ...options, connectorId: "unreviewed" }), { code: "oauth_policy" });
  assert.deepEqual(f.calls, []);
  for (const changes of [{ resource: { resource: resource + "/another" } }, { resource: { authorization_servers: ["https://other.example.com"] } },
    { metadata: { issuer: "https://other.example.com" } }, { metadata: { jwks_uri: issuer + "/unreviewed" } },
    { metadata: { token_endpoint: "https://other.example.com/token" } }, { metadata: { code_challenge_methods_supported: ["plain"] } }]) {
    f.state.changes = changes;
    await assert.rejects(f.begin(), { code: "oauth_metadata" });
  }
  const x = fixture({ adjust: (url, _init, json) => url.includes("oauth-authorization-server") ? json({}, 404) : null });
  await x.begin();
  assert.ok(x.calls.some(call => call.url === issuer + "/.well-known/openid-configuration"));
  assert.ok(!f.calls.some(call => call.url.startsWith("https://other.example.com")));
  for (const invalid of ["http://mcp.example.com/mcp", "https://127.0.0.1/mcp", "https://mcp.internal/mcp", "https://user:pw@mcp.example.com/mcp"]) {
    f.connector.resource = invalid;
    await assert.rejects(f.begin(), { code: "oauth_policy" });
  }
});

test("signed account, audience, nonce and token linkage must match, with no broader or reduced scope", async () => {
  for (const [changes, code] of [
    [{ claims: { sub: "different-account" } }, "oauth_identity"], [{ claims: { iss: issuer + "/elsewhere" } }, "oauth_identity"],
    [{ claims: { aud: [clientId, "unreviewed"] } }, "oauth_identity"], [{ claims: { nonce: "bad" } }, "oauth_identity"],
    [{ claims: { at_hash: "bad" } }, "oauth_identity"], [{ header: { alg: "none" } }, "oauth_identity"],
    [{ jwks: { keys: [] } }, "oauth_identity"], [{ token: { scope: "openid fixture:read fixture:write" } }, "oauth_scope"],
    [{ token: { scope: "openid" } }, "oauth_scope"], [{ token: { expires_in: 0 } }, "oauth_unavailable"],
  ]) {
    const f = fixture();
    f.state.changes = changes;
    await assert.rejects(f.complete(await f.begin()), { code });
    assert.equal(f.kept.size, 0);
  }
});

test("restart resumes exact grants, refreshes once across concurrent users, and refuses other owners, accounts or configurations", async () => {
  const f = fixture();
  const { id } = await f.complete(await f.begin());
  const restarted = f.create();
  await assert.rejects(restarted.token(id, { ...options, ownerBinding: "another-owner" }), { code: "oauth_reconnect" });
  await assert.rejects(restarted.token(id, { ...options, subject: "another-account" }), { code: "oauth_reconnect" });
  await assert.rejects(restarted.token(id, { ...options, authorize: () => false }), { code: "oauth_cancelled" });
  f.state.clock += 3_590_000;
  assert.equal((await restarted.status(id, options)).status, "refresh-needed");
  assert.deepEqual(await Promise.all([restarted.token(id, options), restarted.token(id, options)]), ["access-2", "access-2"]);
  const refreshes = f.calls.filter(call => new URLSearchParams(call.body).get("grant_type") === "refresh_token");
  assert.equal(refreshes.length, 1);
  assert.equal(new URLSearchParams(refreshes[0].body).get("resource"), resource);
  assert.equal(await f.create().token(id, options), "access-2");
  f.connector.scopes = ["openid", "fixture:other"];
  await assert.rejects(restarted.token(id, options), { code: "oauth_reconnect" });
  assert.equal(await restarted.forget(id, options), true, "an owner can remove a now-obsolete configuration");
  assert.equal(f.kept.size, 0);
});

test("a moved token endpoint and a refresh without matching identity cannot replace the stored grant", async () => {
  const f = fixture();
  const { id } = await f.complete(await f.begin());
  const before = f.kept.get(`mcp-oauth-${id}`);
  f.state.clock += 3_590_000;
  f.state.changes.metadata = { token_endpoint: issuer + "/new-token" };
  await assert.rejects(f.oauth.token(id, options), { code: "oauth_reconnect" });
  assert.ok(!f.calls.some(call => call.url === issuer + "/new-token"));
  f.state.changes = {};
  f.state.omitRefreshIdentity = true;
  await assert.rejects(f.oauth.token(id, options), { code: "oauth_identity" });
  assert.equal(f.kept.get(`mcp-oauth-${id}`), before);
});

test("forget fences a concurrent refresh and removes the durable credential", async () => {
  const reachedToken = Promise.withResolvers();
  const resumeToken = Promise.withResolvers();
  const f = fixture({ adjust: async (url, init) => {
    if (url === issuer + "/token" && new URLSearchParams(init.body).get("grant_type") === "refresh_token") {
      reachedToken.resolve();
      await resumeToken.promise;
    }
  } });
  const { id } = await f.complete(await f.begin());
  f.state.clock += 3_590_000;
  const access = assert.rejects(f.oauth.token(id, options), { code: "oauth_cancelled" });
  await reachedToken.promise;
  await assert.rejects(f.oauth.forget(id, { ...options, subject: "another-subject" }), { code: "oauth_reconnect" });
  const forgetting = f.oauth.forget(id, options);
  await new Promise(resolve => setImmediate(resolve));
  resumeToken.resolve();
  assert.equal(await forgetting, true);
  await access;
  assert.equal(f.kept.size, 0);
  await assert.rejects(f.create().token(id, options), { code: "oauth_reconnect" });
});

test("expired, cancelled and unauthorized attempts issue no token request", async () => {
  const f = fixture();
  let started = await f.begin();
  assert.equal(f.oauth.cancel({ state: started.state, ownerBinding: "different-owner" }), false);
  assert.equal(f.oauth.cancel({ state: started.state, ownerBinding: options.ownerBinding }), true);
  await assert.rejects(f.complete(started), { code: "oauth_expired" });
  started = await f.begin();
  f.state.clock = started.expiresAt;
  await assert.rejects(f.complete(started), { code: "oauth_expired" });
  await assert.rejects(f.begin({ ...options, authorize: () => false }), { code: "oauth_cancelled" });
  assert.equal(f.calls.filter(call => call.method === "POST").length, 0);
});
