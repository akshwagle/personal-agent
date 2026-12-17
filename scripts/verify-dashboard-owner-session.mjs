import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDashboardOwnerSession, issueDashboardOwnerTicket, readDashboardOwnerCredentials } from "../src/dashboard-owner-session.js";
import { startDesktopEndpoint } from "../src/desktop-endpoint.js";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";

const { chromium } = createRequire(import.meta.url)(process.env.AGENT_PLAYWRIGHT || "playwright");
const evidence = process.env.AGENT_GOAL_EVIDENCE ?? fileURLToPath(new URL("../.goal-evidence/", import.meta.url));

async function recordEvidence() {
  const id = "dashboard-owner-session-browser";
  const record = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(),
    method: "node scripts/verify-dashboard-owner-session.mjs", observations: {
      "initial-lock": "A fresh browser tab hid and disabled the dashboard and made no API requests before a ticket was accepted.",
      "single-use": "The first exchange opened the dashboard. The same ticket was refused in a separate tab.",
      "tab-expiry": "A reload reused the current tab session. The shortened fixture expiry removed the token and displayed the owner lock screen without task data.",
      "server-revocation": "The Lock button revoked the server token. A separate server-side revocation also locked a resumed browser session when its next poll received an unauthorized response.",
      "authenticated-download": "The browser sent its bearer only on the local API request and saved the exact filename and bytes.",
      "native-isolation": "The HTTPS dashboard used its Secure cookie and direct download while ignoring a browser token placed in session storage.",
      "deep-link": "The ticket fragment was removed and the exact task query and task-detail section were preserved.",
    } };
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  const staged = join(evidence, `.${id}.${process.pid}.json`);
  try {
    await writeFile(staged, JSON.stringify(record, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(staged, join(evidence, id + ".json"));
  } finally {
    await rm(staged, { force: true });
  }
  console.log(`PASS ${id} [fixture]`, Object.keys(record.observations).join(", "));
}

const dir = await mkdtemp(join(tmpdir(), "personal-agent-owner-ui-"));
const store = createStore(join(dir, "tasks.sqlite"));
const authority = createDashboardOwnerSession({ dataDir: dir });
const credentials = readDashboardOwnerCredentials({ dataDir: dir });
const id = "11223344-5566-4778-8990-001122334455";
const title = "Private fixture task label";
const filename = "fixture-λ.txt";
const secret = "Private fixture output";
const task = { id, title, source: "direct", state: "completed", mode: "workspace", runner: "local", created_at: Date.now(), updated_at: Date.now(),
  result: { text: secret, verified: true, artifacts: [{ name: filename, text: "Exact downloaded bytes λ" }] } };
const baseStore = { ...store, list: () => ({ tasks: [task] }), detail: taskID => taskID === id ? task : null };
function observedServer(requests, tls) {
  const server = createAgentServer({ store: baseStore, token: "unused-fixture-integration", worker: {}, dataDir: dir, ownerSession: authority, tls });
  server.prependListener("request", request => {
    if (request.url.startsWith("/api/")) requests.push({ path: request.url, auth: request.headers.authorization, cookie: request.headers.cookie });
  });
  return server;
}

const requests = [];
const server = observedServer(requests);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const ticket = (audience = "browser", destination = origin) => issueDashboardOwnerTicket({ credentials, audience, origin: destination });
const sessionKey = "personal-agent.owner-session.v1";
let browser;
let desktop;
try {
  browser = await chromium.launch();
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const session = () => page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), sessionKey);
  const locked = async () => {
    await page.locator("#owner-login").waitFor();
    assert.equal(await page.getByText(secret, { exact: true }).count(), 0);
    assert.equal(await session(), null);
  };
  const unlock = async () => {
    await page.getByLabel("Owner sign-in ticket").fill(JSON.stringify(ticket()));
    await page.getByRole("button", { name: "Unlock dashboard" }).click();
    await page.locator("#task-result").filter({ hasText: secret }).waitFor();
  };
  await page.goto(`${origin}/?task=${id}#chat`);
  await locked();
  assert.equal(await page.locator("#dashboard-layout").isVisible(), false);
  assert.equal(await page.locator("#dashboard-layout").getAttribute("inert"), "");
  assert.equal(await page.getByText(title, { exact: true }).count(), 0);
  assert.equal(requests.length, 0);
  const signed = ticket();
  await page.goto(`${origin}/?task=${id}#owner-ticket=${encodeURIComponent(JSON.stringify(signed))}`);
  await page.locator("#dashboard-layout").waitFor();
  await page.locator("#task-result").filter({ hasText: secret }).waitFor();
  assert.equal(new URL(page.url()).hash, "#task-detail");
  assert.equal(new URL(page.url()).searchParams.get("task"), id);
  assert.equal(await page.locator("#owner-ticket").inputValue(), "");
  const initial = await session();
  assert.match(initial.token, /^[a-f0-9]{64}$/u);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), sessionKey), null);
  assert.equal(requests.filter(r => r.path === "/api/owner/session").length, 1);
  assert.equal(requests.find(r => r.path === "/api/owner/session").auth, undefined);
  assert.ok(requests.filter(r => r.path.startsWith("/api/tasks")).every(r => r.auth === `Bearer ${initial.token}` && !r.cookie));
  await page.reload();
  await page.locator("#task-result").filter({ hasText: secret }).waitFor();
  assert.deepEqual(await session(), initial);
  const other = await context.newPage();
  await other.goto(`${origin}/?task=${id}#owner-ticket=${encodeURIComponent(JSON.stringify(signed))}`);
  await other.locator("#owner-status").filter({ hasText: "could not unlock" }).waitFor();
  assert.equal(await other.locator("#dashboard-layout").isVisible(), false);
  assert.equal(new URL(other.url()).hash, "#task-detail");
  assert.equal(await other.getByText(secret, { exact: true }).count(), 0);
  await other.close();
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: filename, exact: true }).click();
  const saved = await download;
  assert.equal(saved.suggestedFilename(), filename);
  assert.equal(await readFile(await saved.path(), "utf8"), "Exact downloaded bytes λ");
  assert.ok(requests.some(r => r.path.startsWith(`/api/tasks/${id}/file?`) && r.auth === `Bearer ${initial.token}`));
  const revoked = page.waitForResponse(response => response.url().endsWith("/api/owner/session/revoke"));
  await page.getByRole("button", { name: "Lock dashboard" }).click();
  assert.equal((await revoked).status(), 204);
  await locked();
  await unlock();
  const newSession = await session();
  assert.notEqual(initial.token, newSession.token);
  const remoteRevoke = await fetch(`${origin}/api/owner/session/revoke`, {
    method: "POST", headers: { Origin: origin, Authorization: `Bearer ${newSession.token}` },
  });
  assert.equal(remoteRevoke.status, 204);
  await locked();

  await page.route("**/api/owner/session", async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    await route.fulfill({ response, json: { ...await response.json(), expiresAt: Date.now() + 1500 } });
  }, { times: 1 });
  await unlock();
  await locked();

  const nativeRequests = [];
  desktop = await startDesktopEndpoint({ dataDir: dir, browserPort: server.address().port, createServer: tls => observedServer(nativeRequests, tls) });
  const desktopOrigin = `https://127.0.0.1:${desktop.descriptor.port}`;
  const native = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true });
  const authentication = await native.request.post(`${desktopOrigin}/api/owner/session`, {
    headers: { Origin: desktopOrigin }, data: { ticket: ticket("native", desktopOrigin) },
  });
  assert.equal(authentication.status(), 200);
  const { token } = await authentication.json();
  assert.equal(token, undefined);
  assert.match(authentication.headers()["set-cookie"], /; HttpOnly; SameSite=Strict; Secure$/u);
  const nativePage = await native.newPage();
  await nativePage.addInitScript(({ key, session }) => sessionStorage.setItem(key, JSON.stringify(session)), { key: sessionKey, session: initial });
  await nativePage.goto(`${desktopOrigin}/?task=${id}#task-detail`);
  await nativePage.locator("#task-result").filter({ hasText: secret }).waitFor();
  assert.equal(await nativePage.locator("#owner-login").isVisible(), false);
  assert.equal(await nativePage.locator("#owner-lock-button").isVisible(), false);
  const nativeDownload = nativePage.waitForEvent("download");
  await nativePage.getByRole("link", { name: filename, exact: true }).click();
  const savedNatively = await nativeDownload;
  assert.equal(savedNatively.suggestedFilename(), filename);
  assert.equal(await readFile(await savedNatively.path(), "utf8"), "Exact downloaded bytes λ");
  assert.ok(nativeRequests.every(request => !request.auth));
  assert.ok(nativeRequests.some(request => request.path.startsWith(`/api/tasks/${id}/file?`) && request.cookie?.startsWith("__Secure-personal_agent_desktop_session=")));
  assert.deepEqual(errors, []);
  await recordEvidence();
} finally {
  await browser?.close();
  await desktop?.close();
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
  authority.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
}
