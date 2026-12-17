import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, createServer as createSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkServerIdentity } from "node:tls";
import { fileURLToPath } from "node:url";
import { startDesktopEndpoint } from "../src/desktop-endpoint.js";
import { createAgentServer } from "../src/server.js";
import { createDashboardOwnerSession, issueDashboardOwnerTicket, readDashboardOwnerCredentials } from "../src/dashboard-owner-session.js";

const descriptorName = "desktop-endpoint.json";
const identityName = ".desktop-loopback-identity.json";
const fixtureToken = "test-reelmind-token";

function dataDirectory(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "personal-agent-desktop-endpoint-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

async function browserServer(t, store, ownerSession) {
  const listener = createAgentServer({ store, token: fixtureToken, ownerSession });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => new Promise(done => listener.close(done)));
  return listener.address().port;
}

test("desktop and browser mint isolated sessions only after an exact owner ticket", async t => {
  const dataDir = dataDirectory(t);
  const ownerSession = createDashboardOwnerSession({ dataDir });
  t.after(() => ownerSession.close());
  const store = { list: () => ({ tasks: ["one authorized fixture task"] }) };
  const browserPort = await browserServer(t, store, ownerSession);
  const endpoint = await startDesktopEndpoint({ dataDir, browserPort, createServer: tls => createAgentServer({ store, tls, ownerSession }) });
  t.after(() => endpoint.close());
  const nativePort = endpoint.descriptor.port;
  const { cert: ca } = JSON.parse(readFileSync(join(dataDir, identityName), "utf8"));
  const origins = { browser: `http://127.0.0.1:${browserPort}`, native: `https://127.0.0.1:${nativePort}` };
  const credentials = readDashboardOwnerCredentials({ dataDir });
  const login = (audience, ticket, origin = origins[audience]) => request(audience === "native" ? nativePort : browserPort, "/api/owner/session", {
    ...(audience === "native" ? { ca } : {}), method: "POST", headers: { origin }, body: { ticket },
  });
  const head = await request(nativePort, "/", { ca, method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers["set-cookie"], undefined);
  const locked = await request(browserPort, "/?task=a-fake-deep-link");
  assert.equal(locked.status, 200);
  assert.match(locked.data, /Unlock Personal Agent/);
  assert.equal(locked.headers["set-cookie"], undefined);
  assert.equal((await request(nativePort, "/", { ca })).status, 401);
  assert.equal((await request(browserPort, "/api/tasks")).status, 401);
  assert.equal((await request(browserPort, "/api/tasks", { headers: { authorization: "Bearer " + fixtureToken } })).status, 401);

  const browserTicket = issueDashboardOwnerTicket({ credentials, audience: "browser", origin: origins.browser });
  assert.equal((await login("native", browserTicket)).status, 401);
  assert.equal((await login("browser", browserTicket, "http://localhost:4100")).status, 403);
  const browserLogins = await Promise.all([login("browser", browserTicket), login("browser", browserTicket)]);
  assert.deepEqual(browserLogins.map(item => item.status).sort(), [200, 401]);
  const browser = browserLogins.find(item => item.status === 200);
  assert.equal(browser.headers["set-cookie"], undefined);
  const { token, expiresAt } = JSON.parse(browser.data);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.ok(expiresAt > Date.now());
  const authorization = "Bearer " + token;
  assert.equal((await request(browserPort, "/api/tasks", { headers: { authorization } })).status, 200);
  assert.equal((await request(nativePort, "/api/tasks", { ca, headers: { authorization } })).status, 401);

  const nativeTicket = issueDashboardOwnerTicket({ credentials, audience: "native", origin: origins.native });
  const native = await login("native", nativeTicket);
  assert.equal(native.status, 200, native.data);
  assert.deepEqual(Object.keys(JSON.parse(native.data)), ["expiresAt"]);
  const cookieHeader = native.headers["set-cookie"][0];
  assert.match(cookieHeader, /^__Secure-personal_agent_desktop_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Secure$/);
  const cookie = cookieHeader.split(";", 1)[0];
  assert.equal((await request(nativePort, "/", { ca, headers: { cookie } })).status, 200);
  assert.equal((await request(nativePort, "/api/tasks", { ca, headers: { cookie } })).data, '{"tasks":["one authorized fixture task"]}');
  assert.equal((await request(browserPort, "/api/tasks", { headers: { cookie } })).status, 401);
  assert.equal((await request(browserPort, "/api/owner/session/revoke", { method: "POST", headers: { origin: origins.browser, authorization } })).status, 204);
  assert.equal((await request(browserPort, "/api/tasks", { headers: { authorization } })).status, 401);

  const rotated = createDashboardOwnerSession({ dataDir });
  t.after(() => rotated.close());
  assert.equal((await request(nativePort, "/api/tasks", { ca, headers: { cookie } })).status, 401);
});

function request(port, path, { ca, method = "GET", headers = {}, body } = {}) {
  const transport = ca ? httpsRequest : httpRequest;
  if (body !== undefined) headers = { ...headers, "Content-Type": "application/json" };
  return new Promise((resolve, reject) => {
    const pending = transport({ host: "127.0.0.1", port, path, method, headers, ca, agent: false, timeout: 2000,
      ...(ca ? { checkServerIdentity: (_name, certificate) => checkServerIdentity("127.0.0.1", certificate) } : {}) }, response => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { data += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, data }));
    });
    pending.on("error", reject);
    pending.on("timeout", () => pending.destroy(new Error("Desktop fixture request timed out.")));
    pending.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test("serves a pinned desktop session on a separate loopback HTTPS port", async t => {
  const dataDir = dataDirectory(t);
  const queued = [];
  const store = {
    list: () => ({ tasks: queued.map(item => item.title) }),
    enqueue(task) { queued.push(task); return { taskId: "fixture", created: true }; },
    learning: { exportData: () => ({ fixture: "local data" }) },
  };
  const browserPort = await browserServer(t, store);
  const descriptorPath = join(dataDir, descriptorName);
  const identityPath = join(dataDir, identityName);
  let opened = 0;
  const createServer = tls => {
    assert.throws(() => statSync(descriptorPath), { code: "ENOENT" });
    opened++;
    return createAgentServer({ store, tls });
  };
  const endpoint = await startDesktopEndpoint({ dataDir, browserPort, createServer });
  t.after(() => endpoint.close());
  const descriptor = JSON.parse(readFileSync(descriptorPath, "utf8"));
  assert.deepEqual(descriptor, endpoint.descriptor);
  assert.deepEqual(Object.keys(descriptor), ["version", "browserPort", "port", "certificateSha256"]);
  assert.equal(descriptor.browserPort, browserPort);
  assert.notEqual(descriptor.port, browserPort);
  assert.equal(statSync(descriptorPath).mode & 0o777, 0o600);
  assert.equal(statSync(identityPath).mode & 0o777, 0o600);
  const { cert: ca } = JSON.parse(readFileSync(identityPath, "utf8"));
  assert.equal(descriptor.certificateSha256, createHash("sha256").update(new X509Certificate(ca).raw).digest("hex"));

  const browser = await request(browserPort, "/");
  const browserCookie = browser.headers["set-cookie"][0];
  assert.match(browserCookie, /^personal_agent_session=[a-f0-9]{64}; Path=\/api; HttpOnly; SameSite=Strict$/);
  const preflight = await request(descriptor.port, "/", { ca, method: "HEAD" });
  assert.equal(preflight.status, 200);
  assert.equal(preflight.headers["set-cookie"], undefined);
  const desktop = await request(descriptor.port, "/", { ca });
  const secureCookie = desktop.headers["set-cookie"][0];
  assert.match(secureCookie, /^__Secure-personal_agent_desktop_session=[a-f0-9]{64}; Path=\/api; HttpOnly; SameSite=Strict; Secure$/);
  assert.equal(desktop.headers["x-personal-agent-dashboard"], "1");
  assert.equal(desktop.headers["x-personal-agent-instance"], preflight.headers["x-personal-agent-instance"]);
  assert.notEqual(desktop.headers["x-personal-agent-instance"], browser.headers["x-personal-agent-instance"]);

  const cookie = secureCookie.split(";")[0];
  const webCookie = browserCookie.split(";")[0];
  const host = "127.0.0.1:" + descriptor.port;
  const origin = "https://" + host;
  assert.equal((await request(browserPort, "/api/tasks", { headers: { cookie } })).status, 401);
  assert.equal((await request(descriptor.port, "/api/tasks", { ca, headers: { cookie: webCookie } })).status, 401);
  assert.equal((await request(descriptor.port, "/api/tasks", { ca, headers: { cookie, Host: "untrusted.test" } })).status, 403);
  assert.equal((await request(descriptor.port, "/tasks", { ca, method: "POST", headers: { authorization: "Bearer " + fixtureToken }, body: {} })).status, 404);
  const draft = { prompt: "Private local task", mode: "chat", runner: "ollama" };
  assert.equal((await request(descriptor.port, "/api/tasks", { ca, method: "POST", headers: { cookie, origin: "http://" + host }, body: draft })).status, 403);
  assert.equal((await request(descriptor.port, "/api/tasks", { ca, method: "POST", headers: { cookie, origin, "sec-fetch-site": "same-origin" }, body: draft })).status, 201);
  assert.deepEqual(JSON.parse((await request(browserPort, "/api/tasks", { headers: { cookie: webCookie } })).data), { tasks: [draft.prompt] });
  const downloaded = await request(descriptor.port, "/api/learning/export", { ca, headers: { cookie } });
  assert.equal(downloaded.headers["x-personal-agent-instance"], preflight.headers["x-personal-agent-instance"]);
  assert.equal(downloaded.headers["x-personal-agent-dashboard"], "1");
  assert.deepEqual(JSON.parse(downloaded.data), { fixture: "local data" });

  const idle = connect({ host: "127.0.0.1", port: descriptor.port });
  await once(idle, "connect");
  const retired = new Promise((resolve, reject) => {
    idle.once("error", error => { if (error.code !== "ECONNRESET") reject(error); });
    idle.once("close", resolve);
  });
  await endpoint.close();
  await retired;
  assert.throws(() => statSync(descriptorPath), { code: "ENOENT" });
  const restarted = await startDesktopEndpoint({ dataDir, browserPort, createServer });
  t.after(() => restarted.close());
  assert.equal(restarted.descriptor.certificateSha256, descriptor.certificateSha256);
  assert.equal((await request(restarted.descriptor.port, "/api/tasks", { ca, headers: { cookie } })).status, 401);
  assert.equal(opened, 2);
});

test("a malformed or unsafe TLS identity cannot replace the browser dashboard", async t => {
  const dataDir = dataDirectory(t);
  const browserPort = await browserServer(t, { list: () => ({ tasks: [] }) });
  const descriptorPath = join(dataDir, descriptorName);
  const identityPath = join(dataDir, identityName);
  const start = () => startDesktopEndpoint({ dataDir, browserPort, createServer: () => assert.fail("Unsafe identity must fail before creating TLS.") });
  const stalePort = browserPort === 1024 ? 1025 : 1024;
  writeFileSync(descriptorPath, JSON.stringify({ version: 1, browserPort, port: stalePort, certificateSha256: "c".repeat(64) }), { mode: 0o600 });
  writeFileSync(identityPath, "null\n", { mode: 0o600 });
  await assert.rejects(start(), /identity is invalid/);
  assert.throws(() => statSync(descriptorPath), { code: "ENOENT" });
  assert.equal(readFileSync(identityPath, "utf8"), "null\n");
  assert.equal((await request(browserPort, "/", { method: "HEAD" })).status, 200);

  rmSync(identityPath);
  const unrelatedFile = join(dataDir, "do-not-overwrite");
  writeFileSync(unrelatedFile, "private fixture\n", { mode: 0o600 });
  symlinkSync(unrelatedFile, identityPath);
  await assert.rejects(start());
  assert.equal(readFileSync(unrelatedFile, "utf8"), "private fixture\n");
  assert.throws(() => statSync(descriptorPath), { code: "ENOENT" });
});

test("shutdown leaves a different descriptor generation intact", async t => {
  const dataDir = dataDirectory(t);
  const browserPort = await browserServer(t, {});
  const createServer = tls => createAgentServer({ store: {}, tls });
  const endpoint = await startDesktopEndpoint({ dataDir, browserPort, createServer });
  t.after(() => endpoint.close());
  const path = join(dataDir, descriptorName);
  const other = { ...endpoint.descriptor, certificateSha256: "f".repeat(64) };
  writeFileSync(path, JSON.stringify(other), { mode: 0o600 });
  await endpoint.close();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), other);
  const restarted = await startDesktopEndpoint({ dataDir, browserPort, createServer });
  t.after(() => restarted.close());
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), restarted.descriptor);
});

test("the production worker keeps its browser dashboard and queue available when desktop TLS cannot start", async t => {
  const dataDir = dataDirectory(t);
  writeFileSync(join(dataDir, identityName), "null\n", { mode: 0o600 });
  const reserve = createSocket();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const { port } = reserve.address();
  await new Promise(done => reserve.close(done));

  const entry = fileURLToPath(new URL("../src/main.js", import.meta.url));
  const child = spawn(process.execPath, [entry], { env: { PATH: "/usr/bin:/bin", AGENT_PORT: String(port), AGENT_DATA_DIR: dataDir, AGENT_MAC_NOTIFICATIONS: "off" },
    stdio: ["ignore", "ignore", "pipe"] });
  const closed = once(child, "close");
  try {
    let errorLog = "";
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("The worker did not report the TLS setup failure.")), 4000);
      child.stderr.on("data", chunk => {
        errorLog += chunk.toString();
        if (errorLog.includes("Personal Agent desktop TLS is unavailable.")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.once("error", error => { clearTimeout(timeout); reject(error); });
      child.once("exit", () => { clearTimeout(timeout); reject(new Error("The browser worker exited.")); });
    });
    const dashboard = await request(port, "/");
    assert.equal(dashboard.status, 200);
    assert.equal(dashboard.headers["set-cookie"], undefined);
    assert.equal((await request(port, "/api/tasks")).status, 401);
    const origin = `http://127.0.0.1:${port}`;
    const credentials = readDashboardOwnerCredentials({ dataDir });
    const ticket = issueDashboardOwnerTicket({ credentials, audience: "browser", origin });
    const login = await request(port, "/api/owner/session", { method: "POST", headers: { origin }, body: { ticket } });
    assert.equal(login.status, 200, login.data);
    const tasks = await request(port, "/api/tasks", { headers: { authorization: "Bearer " + JSON.parse(login.data).token } });
    assert.equal(tasks.status, 200);
    assert.deepEqual(JSON.parse(tasks.data).tasks, []);
    assert.throws(() => statSync(join(dataDir, descriptorName)), { code: "ENOENT" });
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
