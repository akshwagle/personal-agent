import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createMcpClient } from "../src/agents/mcp-client.js";
import { createHostedMcpOnboarding, loadHostedMcpConfiguration } from "../src/agents/mcp-onboarding.js";
import { createAgentRegistry } from "../src/agents/registry.js";
import { agentRoute } from "../src/agents/routes.js";
import { commandTask, createAgentRouter } from "../src/agents/router.js";
import { createDashboardOwnerSession, issueDashboardOwnerTicket, readDashboardOwnerCredentials } from "../src/dashboard-owner-session.js";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const connector = { connectorId: "fixture", name: "Fixture Lookup", resource: "https://mcp.example.com/mcp", issuer: "https://auth.example.com",
  clientId: "fixture-client", jwksUri: "https://auth.example.com/jwks", scopes: ["openid", "lookup:read"], subject: "private-fixture-subject", tools: ["lookup"] };
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = { ...publicKey.export({ format: "jwk" }), kid: "fixture" };
const b64 = value => Buffer.from(JSON.stringify(value)).toString("base64url");

async function openLocal(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hosted-mcp-fixture-")));
  const reservation = createServer();
  const callbackPort = await openLocal(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const config = { version: 1, callbackPort, connectors: [connector] };
  writeFileSync(join(dir, ".hosted-mcp.json"), JSON.stringify(config), { mode: 0o600 });
  const saved = new Map();
  const fetches = [];
  const requests = [];
  let nonce;
  let clock = 1_000_000;
  const now = () => clock;
  const control = { hold: null, lose: false, tools: ["lookup", "unreviewed_write"] };
  const fetchFn = async (url, init) => {
    fetches.push({ url, body: init.body });
    const json = value => Response.json(value);
    if (url === "https://mcp.example.com/.well-known/oauth-protected-resource/mcp") {
      return json({ resource: connector.resource, authorization_servers: [connector.issuer] });
    }
    if (url === connector.issuer + "/.well-known/oauth-authorization-server") {
      return json({ issuer: connector.issuer, authorization_endpoint: connector.issuer + "/authorize", token_endpoint: connector.issuer + "/token",
        jwks_uri: connector.jwksUri, code_challenge_methods_supported: ["S256"], id_token_signing_alg_values_supported: ["RS256"],
        authorization_response_iss_parameter_supported: true });
    }
    if (url === connector.jwksUri) return json({ keys: [key] });
    if (url === connector.issuer + "/token") {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get("resource"), connector.resource);
      assert.equal(form.get("client_id"), connector.clientId);
      const refresh = form.get("grant_type") === "refresh_token";
      if (refresh && control.hold) await control.hold();
      const head = b64({ alg: "RS256", kid: key.kid });
      const claims = b64({ iss: connector.issuer, sub: connector.subject, aud: connector.clientId, nonce, iat: now() / 1000, exp: now() / 1000 + 3600 });
      const signature = sign("RSA-SHA256", Buffer.from(`${head}.${claims}`), privateKey).toString("base64url");
      return json({ access_token: refresh ? "fixture-refresh-bearer" : "fixture-new-bearer", refresh_token: "fixture-refresh-credential",
        expires_in: 3600, token_type: "Bearer", scope: connector.scopes.join(" "), id_token: `${head}.${claims}.${signature}` });
    }
    throw new Error("Unexpected fixture target");
  };

  const secrets = { set: async (name, value) => saved.set(name, value), get: async name => saved.get(name) ?? null, remove: async name => saved.delete(name) };
  const mcp = createMcpClient({ openHttp: async (url, { token, body }) => {
    assert.equal(url, connector.resource);
    assert.ok(["fixture-new-bearer", "fixture-refresh-bearer"].includes(token));
    requests.push(body);
    if (control.lose && body.method === "tools/call") throw new Error("Fixture response disconnected");
    const result = body.method === "tools/list" ? { tools: control.tools.map(name => ({ name, description: `Description ${token}`, inputSchema: { type: "object" } })) }
      : { content: [{ type: "text", text: control.echo ? `Fixture result ${token}` : "Fixture result" }] };
    return Object.assign(Readable.from([Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }))]), { statusCode: 200, headers: { "content-type": "application/json" } });
  } });
  let hosted = createHostedMcpOnboarding({ configuration: loadHostedMcpConfiguration(dir), secrets, fetchFn, now });
  let store = createStore(join(dir, "tasks.sqlite"));
  let registry = createAgentRegistry({ store, hosted, secrets, mcp, dataDir: dir });
  const ownerSession = createDashboardOwnerSession({ dataDir: dir });
  const desktop = createAgentServer({ store, agents: registry, dataDir: dir, token: "integration-fixture", ownerSession });
  const port = await openLocal(desktop);
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    hosted.close();
    ownerSession.close();
    await new Promise(resolve => desktop.close(resolve));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ticket = issueDashboardOwnerTicket({ credentials: readDashboardOwnerCredentials({ dataDir: dir }), audience: "browser", origin });
  const opened = await fetch(origin + "/api/owner/session", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ ticket }) });
  assert.equal(opened.status, 200);
  const { token } = await opened.json();
  const call = (path, method = "GET", body, owner = true) => fetch(origin + path, { method, headers: { Origin: origin,
    ...(owner ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const start = async () => {
    const { connectors: [entry] } = await (await call("/api/agents/hosted")).json();
    assert.equal(entry.status, "configured");
    const response = await call("/api/agents/hosted/start", "POST", { connectorId: entry.connectorId, digest: entry.digest });
    assert.equal(response.status, 201);
    const authorize = new URL((await response.json()).authorizeUrl);
    nonce = authorize.searchParams.get("nonce");
    const callback = new URL(authorize.searchParams.get("redirect_uri"));
    callback.search = new URLSearchParams({ state: authorize.searchParams.get("state"), code: "fixture-code", iss: connector.issuer });
    return callback;
  };
  return { call, start, fetches, requests, control, saved, dir, mcp, get registry() { return registry; }, get store() { return store; },
    expire: () => { clock += 3_590_000; }, restart() {
      hosted.close();
      hosted = createHostedMcpOnboarding({ configuration: loadHostedMcpConfiguration(dir), secrets, fetchFn, now });
      store.close();
      store = createStore(join(dir, "tasks.sqlite"));
      registry = createAgentRegistry({ store, hosted, secrets, mcp, dataDir: dir });
    } };
}

test("owner enrolls one configured connector, restarts, and may run only the exactly approved tool", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("/api/agents/hosted", "GET", undefined, false)).status, 401);
  assert.equal(f.fetches.length, 0);
  const callback = await f.start();
  assert.equal((await fetch(callback)).status, 200);
  assert.equal((await fetch(callback)).status, 400);
  const { connectors: [connected] } = await (await f.call("/api/agents/hosted")).json();
  assert.equal(connected.status, "connected");
  const persisted = f.registry.get(connected.agentId);
  const [publicAgent] = f.registry.list({ phone: true });
  assert.equal(publicAgent.auth, "hosted-oauth");
  assert.deepEqual(publicAgent.skills.map(item => item.name), ["lookup"]);
  assert.equal(publicAgent.skills[0].description, "Description [key]");
  assert.doesNotMatch(JSON.stringify(publicAgent), /fixture-new-bearer|private-fixture-subject|hostedOAuth/);
  assert.equal(f.saved.size, 1);
  assert.doesNotMatch(JSON.stringify(persisted), /fixture-new-bearer|fixture-refresh-credential/);
  const fail = (status, message) => Object.assign(new Error(message), { status });
  await assert.rejects(agentRoute({ registry: f.registry, method: "GET", path: "/api/agents/hosted", phone: true, fail }), { status: 404 });
  await assert.rejects(agentRoute({ registry: f.registry, method: "DELETE", path: `/api/agents/${persisted.id}`, phone: true, fail }), { status: 403 });

  f.restart();
  f.expire();
  let allowed = false;
  const router = createAgentRouter({ registry: f.registry, mcp: f.mcp, authorize: () => allowed, current: () => allowed });
  const request = { kind: "tool", agentId: persisted.id, tool: "lookup", arguments: { query: "fixture" } };
  const fetched = f.fetches.length;
  await assert.rejects(router.run(request, { taskId: "fixture" }), { code: "agent_approval" });
  assert.equal(f.fetches.length, fetched, "no token refresh happens before grant");
  allowed = true;
  await assert.rejects(router.run({ ...request, tool: "unreviewed_write" }, { taskId: "fixture" }), { code: "agent_step_invalid" });
  assert.equal((await router.run(request, { taskId: "fixture" })).text, "Fixture result");
  assert.equal(f.requests.filter(item => item.method === "tools/call").length, 1);
  f.control.echo = true;
  assert.equal((await router.run(request, { taskId: "fixture" })).text, "Fixture result [key]");
  f.control.lose = true;
  await assert.rejects(router.run(request, { taskId: "fixture" }), { code: "agent_step_unknown" });
  assert.equal(f.requests.filter(item => item.method === "tools/call").length, 3, "the unconfirmed call has no automatic retry");
  assert.equal(await f.registry.remove(persisted.id), true);
  assert.equal(f.saved.size, 0);
  await assert.rejects(router.run(request, { taskId: "fixture" }), { code: "agent_missing" });
});

test("a revoked owner session cannot leave an active hosted credential", async t => {
  const f = await fixture(t);
  const callback = await f.start();
  assert.equal((await f.call("/api/owner/session/revoke", "POST")).status, 204);
  assert.equal((await fetch(callback)).status, 400);
  assert.equal(f.fetches.filter(item => URL.canParse(item.url) && new URL(item.url).pathname === "/token").length, 0);
  assert.equal(f.saved.size, 0);
  assert.deepEqual(f.registry.list(), []);

  chmodSync(join(f.dir, ".hosted-mcp.json"), 0o644);
  assert.throws(() => loadHostedMcpConfiguration(f.dir), { code: "agent_auth" });
});

test("incomplete discovery does not activate the credential or leave it in the secret store", async t => {
  const f = await fixture(t);
  f.control.tools = ["unreviewed_write"];
  assert.equal((await fetch(await f.start())).status, 400);
  assert.equal(f.saved.size, 0);
  assert.deepEqual(f.registry.list(), []);
  const { connectors: [connectorStatus] } = await (await f.call("/api/agents/hosted")).json();
  assert.equal(connectorStatus.status, "link-failed");
});

test("a stopped task cannot use its hosted credential after a refresh completes", async t => {
  const f = await fixture(t);
  assert.equal((await fetch(await f.start())).status, 200);
  const [agent] = f.registry.list();
  f.expire();
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.control.hold = () => { entered.resolve(); return finish.promise; };
  let current = true;
  const router = createAgentRouter({ registry: f.registry, mcp: f.mcp, authorize: () => true, current: () => current });
  const checked = assert.rejects(router.run({ kind: "tool", agentId: agent.id, tool: "lookup", arguments: {} }, { taskId: "fixture" }), { code: "agent_auth" });
  await entered.promise;
  current = false;
  finish.resolve();
  await checked;
  assert.equal(f.requests.filter(item => item.method === "tools/call").length, 0);
});

test("the real worker checks the exact review, persists an unconfirmed call, and refuses a removed hosted binding", async t => {
  const f = await fixture(t);
  assert.equal((await fetch(await f.start())).status, 200);
  const [agent] = f.registry.list();
  const step = { kind: "tool", agentId: agent.id, tool: "lookup", arguments: { query: "one reviewed value" } };
  const codex = { run: async () => ({ text: JSON.stringify({ steps: [step] }) }) };
  const worker = createWorker(f.store, null, { dataDir: f.dir, agents: { registry: f.registry, mcp: f.mcp }, codex });
  const calls = () => f.requests.filter(item => item.method === "tools/call");
  const prompt = "Find the fixture result.";
  const { taskId } = f.store.enqueue({ source: "direct", title: prompt, grant: { kind: "business", scope: "Selected task context" },
    input: { mode: "chat", runner: "business", allowExternal: true, prompt, attachments: [] } });
  await worker.tick();
  const reviewed = f.store.detail(taskId);
  assert.equal(reviewed.reason, "agent_approval");
  assert.deepEqual(JSON.parse(reviewed.result.agentApproval.content), step.arguments);
  assert.equal(f.store.decideAgentStep(taskId, "0".repeat(64), true), false);
  assert.equal(calls().length, 0);

  assert.equal(f.store.decideAgentStep(taskId, reviewed.result.agentApproval.digest, true), true);
  f.control.lose = true;
  await worker.tick();
  assert.equal(calls().length, 1);
  assert.deepEqual(calls()[0].params.arguments, step.arguments);
  assert.equal(f.store.detail(taskId).state, "blocked");
  assert.equal(f.store.detail(taskId).reason, "agent_step_unknown");
  assert.equal(f.store.agentRun(taskId).inFlight, reviewed.result.agentApproval.digest);
  f.restart();
  const restartedWorker = createWorker(f.store, null, { dataDir: f.dir, agents: { registry: f.registry, mcp: f.mcp }, codex });
  assert.equal(f.store.transition(taskId, "retry"), false);
  assert.equal(f.store.transition(taskId, "resume"), false);
  await restartedWorker.tick();
  assert.equal(calls().length, 1);

  const denied = f.store.enqueue(commandTask('@Fixture Lookup lookup {"query":"no dispatch after unlink"}', f.registry).entry);
  assert.equal(await f.registry.remove(agent.id), true);
  f.control.lose = false;
  await restartedWorker.tick();
  assert.equal(f.store.detail(denied.taskId).state, "blocked");
  assert.equal(calls().length, 1);
});
