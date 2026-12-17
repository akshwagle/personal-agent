import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDashboardOwnerSession, issueDashboardOwnerTicket, readDashboardOwnerCredentials } from "../src/dashboard-owner-session.js";
import { createAgentServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { doubleText } from "./text-size-checks.mjs";

const evidence = process.env.AGENT_GOAL_EVIDENCE ?? fileURLToPath(new URL("../.goal-evidence/", import.meta.url));
const { chromium } = createRequire(import.meta.url)(process.env.AGENT_PLAYWRIGHT || "playwright");
const dir = await mkdtemp(join(tmpdir(), "personal-agent-hosted-dashboard-"));
const store = createStore(join(dir, "tasks.sqlite"));
const ownerSession = createDashboardOwnerSession({ dataDir: dir });
const fixtureId = "12345678-1234-4123-8123-123456789012";
const issuer = "https://auth.example.invalid";
const resource = "https://connect.example.invalid/exact/mcp";
const scopes = ["openid", "fixture:documents.read", "https://connect.example.invalid/scopes/one-long-and-exact-resource-scope"];
const fixture = { connectorId: "fixture", digest: "a".repeat(64), issuer, resource, scopes, tools: ["lookup"], name: "Fixture Lookup" };
const agent = { id: fixtureId, name: fixture.name, kind: "mcp", local: false, enabled: true, skills: [{ id: "lookup", name: "lookup" }], auth: "hosted-oauth" };
let phase = "empty";
let wrongLink = false;
const starts = [];
const unlinks = [];
const registry = {
  list: () => phase === "connected" ? [agent] : [],
  get: id => phase === "connected" && id === fixtureId ? { ...agent, hostedOAuth: {} } : null,
  hostedStatus: async () => phase === "empty" ? [] : [{ ...fixture, status: phase, ...(phase === "connected" ? { agentId: fixtureId } : {}) }],
  async startHosted(value) {
    assert.equal(value.ownerCurrent(), true);
    starts.push({ connectorId: value.connectorId, digest: value.digest });
    phase = wrongLink ? "configured" : "awaiting-sign-in";
    return { authorizeUrl: `${wrongLink ? "https://other.example.invalid" : issuer}/authorize?state=fixture-once`, expiresAt: Date.now() + 60_000 };
  },
  async remove(id) { unlinks.push(id); phase = "configured"; },
};
const server = createAgentServer({ store, worker: {}, dataDir: dir, token: "fixture-only", ownerSession, agents: registry });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const providerRequests = [];
  const errors = [];
  await context.route(url => url.origin !== origin, route => {
    providerRequests.push(route.request().url());
    return route.fulfill({ contentType: "text/plain", body: "Provider fixture page" });
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(origin + "/#plugins");
  assert.equal(await page.getByText("Hosted connectors", { exact: true }).isVisible(), false);
  const ticket = issueDashboardOwnerTicket({ credentials: readDashboardOwnerCredentials({ dataDir: dir }), audience: "browser", origin });
  await page.getByLabel("Owner sign-in ticket").fill(JSON.stringify(ticket));
  await page.getByRole("button", { name: "Unlock dashboard" }).click();
  const card = page.locator("#hosted-mcp-card");
  await card.locator("summary").click();
  await card.getByText("No hosted connectors are configured on this Mac.").waitFor();

  phase = "configured";
  const refresh = card.getByRole("button", { name: "Refresh connector status" });
  await refresh.click();
  const select = card.getByLabel("Connector", { exact: true });
  await select.waitFor();
  assert.equal(await select.inputValue(), "fixture");
  assert.equal(await page.locator("#hosted-mcp-resource").innerText(), resource);
  assert.equal(await page.locator("#hosted-mcp-issuer").innerText(), issuer);
  assert.deepEqual(await page.locator("#hosted-mcp-scopes li").allTextContents(), scopes);
  assert.deepEqual(await page.locator("#hosted-mcp-tools li").allTextContents(), ["lookup"]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
  await doubleText(page);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);

  const start = card.getByRole("button", { name: "Prepare sign-in" });
  wrongLink = true;
  await start.click();
  await card.getByRole("alert").filter({ hasText: "did not match the reviewed issuer" }).waitFor();
  assert.equal(await page.locator("#hosted-mcp-open").getAttribute("href"), null);
  wrongLink = false;
  await start.focus();
  await start.press("Enter");
  const open = card.getByRole("link", { name: "Open provider sign-in in your browser" });
  await open.waitFor();
  assert.equal(await open.getAttribute("href"), issuer + "/authorize?state=fixture-once");
  assert.match(await open.getAttribute("rel"), /noopener.*noreferrer/);
  assert.equal(await open.evaluate(link => document.activeElement === link), true);
  assert.deepEqual(providerRequests, []);
  assert.deepEqual(starts, Array(2).fill({ connectorId: "fixture", digest: fixture.digest }));
  assert.equal(await page.evaluate(() => Object.values(localStorage).concat(Object.values(sessionStorage)).some(value => value.includes("fixture-once"))), false);

  const popupReady = context.waitForEvent("page");
  await open.press("Enter");
  const provider = await popupReady;
  await provider.getByText("Provider fixture page").waitFor();
  assert.deepEqual(providerRequests, [issuer + "/authorize?state=fixture-once"]);
  await provider.close();
  phase = "connected";
  await refresh.click();
  await card.getByRole("status").filter({ hasText: "Linked. Each tool request" }).waitFor();
  assert.equal(await page.locator("#hosted-mcp-open").getAttribute("href"), null);
  await page.getByText("Fixture Lookup", { exact: true }).filter({ visible: true }).first().waitFor();

  await card.getByRole("button", { name: "Unlink from this Mac" }).click();
  const confirmation = card.getByRole("group", { name: "Unlink Fixture Lookup from this Mac?" });
  await confirmation.getByText(/removes its saved access on this Mac/).waitFor();
  const keep = confirmation.getByRole("button", { name: "Keep connection" });
  assert.equal(await keep.evaluate(button => document.activeElement === button), true);
  await keep.press("Enter");
  assert.deepEqual(unlinks, []);
  await card.getByRole("button", { name: "Unlink from this Mac" }).press("Enter");
  await confirmation.getByRole("button", { name: "Confirm unlink" }).press("Enter");
  await card.getByRole("status").filter({ hasText: "Ready to link" }).waitFor();
  assert.deepEqual(unlinks, [fixtureId]);
  assert.deepEqual(errors, []);
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  const id = "hosted-mcp-dashboard-browser";
  const report = { id, kind: "fixture", status: "passed", observedAt: new Date().toISOString(), method: "node scripts/verify-hosted-mcp-dashboard.mjs",
    observations: { review: "The authenticated Mac view showed the exact resource, issuer, scopes and allowed tool before starting sign-in.",
      "external-link": "A different issuer was rejected; only the explicit click opened the approved HTTPS provider in a separate tab. The temporary URL was absent from storage.",
      status: "Refresh showed the linked state and removed the used sign-in URL.", unlink: "Cancelling the confirmation made no request. Confirming removed exactly the linked fixture agent.",
      layout: "At 390 pixels, ordinary and 200% text fit without horizontal overflow. Keyboard actions used normal focus and no page error was emitted." } };
  await writeFile(join(evidence, id + ".json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(`PASS ${id} [fixture]`, Object.keys(report.observations).join(", "));
} finally {
  await browser?.close();
  ownerSession.close();
  await new Promise(resolve => server.close(resolve));
  store.close();
  await rm(dir, { recursive: true, force: true });
}
