import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { createServiceOAuth } from "../src/service-oauth.js";

const endpoint = "https://mcp.example.com/food";
const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });

function fixture({ register = true, registerOk = true, tokenOk = true, clock = { t: 1_000_000 } } = {}) {
  const kept = new Map();
  const calls = [];
  const secrets = { get: async name => kept.get(name) ?? null, set: async (name, value) => kept.set(name, value), remove: async name => kept.delete(name) };
  const fetch = async (url, options = {}) => {
    calls.push({ url, body: options.body });
    if (url.endsWith("/.well-known/oauth-protected-resource")) return json({ authorization_servers: ["https://mcp.example.com"] });
    if (url.endsWith("/.well-known/oauth-authorization-server")) return json({ authorization_endpoint: "https://mcp.example.com/auth/authorize", token_endpoint: "https://mcp.example.com/auth/token", ...(register ? { registration_endpoint: "https://mcp.example.com/auth/register" } : {}) });
    if (url.endsWith("/auth/register")) return registerOk ? json({ client_id: "client-1" }, 201) : json({ error: "invalid_redirect_uri" }, 400);
    if (url.endsWith("/auth/token")) return tokenOk ? json({ access_token: calls.some(c => String(c.body).includes("grant_type=refresh_token")) ? "access-2" : "access-1", refresh_token: "refresh-1", expires_in: 3600 }) : json({ error: "bad" }, 400);
    return json({}, 404);
  };
  let opened;
  const oauth = createServiceOAuth({ fetch, secrets, openUrl: async url => { opened = url; }, now: () => clock.t });
  return { oauth, kept, calls, clock, opened: () => opened };
}

const hit = url => new Promise(resolve => httpRequest(url, response => { response.resume(); response.on("end", resolve); }).end());

test("signing in opens the service page with PKCE, then stores the token in the keychain only", async () => {
  const f = fixture();
  const started = await f.oauth.begin(endpoint);
  assert.equal(started.state, "waiting");
  const page = new URL(f.opened());
  assert.equal(page.origin + page.pathname, "https://mcp.example.com/auth/authorize");
  assert.equal(page.searchParams.get("code_challenge_method"), "S256");
  assert.equal(page.searchParams.get("client_id"), "client-1");
  assert.match(page.searchParams.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  assert.equal((await f.oauth.status(endpoint)).state, "waiting");
  assert.equal(await f.oauth.token(endpoint), null, "no token before the owner signs in");
  await hit(`${page.searchParams.get("redirect_uri")}?code=abc&state=${page.searchParams.get("state")}`);
  assert.equal((await f.oauth.status(endpoint)).state, "connected");
  assert.equal(await f.oauth.token(endpoint), "access-1");
  assert.ok([...f.kept.keys()].every(name => /^mcp-[a-z0-9-]+$/.test(name)));
});

test("a wrong state or a refusal never stores a token", async () => {
  const f = fixture();
  await f.oauth.begin(endpoint);
  const page = new URL(f.opened());
  await hit(`${page.searchParams.get("redirect_uri")}?code=abc&state=wrong`);
  assert.equal((await f.oauth.status(endpoint)).state, "failed");
  assert.equal(f.kept.size, 0);
});

test("an expired token is refreshed once and the new one is kept", async () => {
  const f = fixture();
  await f.oauth.begin(endpoint);
  const page = new URL(f.opened());
  await hit(`${page.searchParams.get("redirect_uri")}?code=abc&state=${page.searchParams.get("state")}`);
  f.clock.t += 3_700_000;
  assert.equal(await f.oauth.token(endpoint), "access-2");
});

test("a service that rejects the return address is explained in plain words", async () => {
  const f = fixture({ registerOk: false });
  const result = await f.oauth.begin(endpoint);
  assert.equal(result.state, "failed");
  assert.match(result.message, /approved|website sign-in/);
  assert.equal(f.opened(), undefined, "no browser page is opened");
});

test("a service with no open registration says it only lets approved apps connect", async () => {
  const result = await fixture({ register: false }).oauth.begin(endpoint);
  assert.match(result.message, /pre-approved/);
});

test("disconnect removes the saved token and an unsafe address is refused", async () => {
  const f = fixture();
  await f.oauth.begin(endpoint);
  const page = new URL(f.opened());
  await hit(`${page.searchParams.get("redirect_uri")}?code=abc&state=${page.searchParams.get("state")}`);
  await f.oauth.disconnect(endpoint);
  assert.equal(f.kept.size, 0);
  assert.equal((await f.oauth.status(endpoint)).state, "none");
  assert.equal((await f.oauth.begin("http://169.254.169.254/x")).state, "failed");
});
