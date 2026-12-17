import assert from "node:assert/strict";
import { checkTooltip, checkView } from "./text-size-checks.mjs";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { externalActionBatchMode, prepareExternalActionBatch } from "../src/action-batch.js";
import { CalendarError } from "../src/calendar.js";
import { createCalendarMcpReader } from "../src/calendar-mcp-reader.js";
import { createConnections } from "../src/connections.js";
import { createDashboardOwnerSession, issueDashboardOwnerTicket, readDashboardOwnerCredentials } from "../src/dashboard-owner-session.js";
import { createDriveMcpReader } from "../src/drive-mcp-reader.js";
import { createExternalActions } from "../src/external-actions.js";
import { createGmailMcpReader } from "../src/gmail-mcp-reader.js";
import { GoogleConnectionError } from "../src/google-connections.js";
import { githubBranchReviewDigest } from "../src/github-branch-publisher.js";
import { createAgentServer } from "../src/server.js";
import { createSlackReader } from "../src/slack-connection.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const mode = process.argv[2] ?? "baseline";
const evidence = process.env.AGENT_GOAL_EVIDENCE ?? join(root, ".goal-evidence");
const { chromium } = createRequire(import.meta.url)(process.env.AGENT_PLAYWRIGHT || "playwright");
const directory = await mkdtemp(join(tmpdir(), "personal-agent-browser-"));
const port = process.env.AGENT_TEST_PORT || "4165";
const origin = "http://127.0.0.1:" + port;
let agent;
let browser;
let writingFixture;
const traceDirectory = process.env.AGENT_BROWSER_TRACE;
const tracedContexts = [];
let scenarioFailed = false;
const writingPrompts = [];
const sampleExcerpt = "The fixture is ready for a final review.";

async function startWritingFixture() {
  const model = "writing-fixture";
  writingFixture = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.method === "GET" && request.url === "/api/tags") {
      response.end(JSON.stringify({ models: [{ name: model, size: 1, details: { format: "gguf" } }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/chat") { response.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const prompt = messages.at(-1).content;
    writingPrompts.push(prompt);
    const content = prompt.includes("Draft a fixture source note") ? sampleExcerpt : "The next fixture draft is ready.";
    response.end(JSON.stringify({ done: true, message: { role: "assistant", content } }));
  });
  writingFixture.listen(0, "127.0.0.1");
  await once(writingFixture, "listening");
  return { AGENT_OLLAMA_MODEL: model, AGENT_OLLAMA_PORT: String(writingFixture.address().port) };
}

async function start(options = {}) {
  agent = spawn(process.execPath, ["src/main.js"], {
    cwd: root,
    env: { ...process.env, AGENT_PORT: port, AGENT_DATA_DIR: directory, AGENT_OLLAMA_MODEL: "", AGENT_POWER_CONF: join(directory, "power.conf"), AGENT_MAC_NOTIFICATIONS: "off", ...options },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const started = new Promise((resolve, reject) => {
    let diagnostic = "";
    agent.once("error", reject);
    agent.stderr.on("data", data => { diagnostic = (diagnostic + data).slice(-300); });
    agent.once("exit", code => reject(new Error("Agent exited before listening, code " + code + ". " + diagnostic.trim())));
    agent.stdout.on("data", data => {
      if (data.toString().includes("Personal Agent dashboard")) resolve();
    });
  });
  await Promise.race([started, delay(5000, undefined, { ref: false }).then(() => { throw new Error("Agent did not start"); })]);
}

async function stop() {
  if (!agent || agent.exitCode !== null || agent.signalCode !== null) return;
  const exited = once(agent, "exit");
  agent.kill();
  await exited;
}

async function unlockDashboard(page) {
  const credentials = readDashboardOwnerCredentials({ dataDir: directory });
  const ticket = issueDashboardOwnerTicket({ credentials, audience: "browser", origin: new URL(page.url()).origin });
  await page.locator("#owner-ticket").fill(JSON.stringify(ticket));
  await page.locator("#owner-submit").click();
  await page.locator("#dashboard-layout").waitFor();
}

async function record(id, kind, observations) {
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  const report = { id, kind, status: "passed", observedAt: new Date().toISOString(), method: `npm run test:browser -- ${mode}`, observations };
  await writeFile(join(evidence, id + ".json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(`PASS ${id} [${kind}]`, Object.keys(observations).join(", "));
}

async function submit(page, prompt) {
  await page.locator("#prompt").fill(prompt);
  if (await page.locator("#runner").inputValue() === "business") await page.locator("#allow-external").check();
  await page.getByRole("button", { name: "Send task" }).click();
  await page.waitForURL(/\?task=/);
}

async function waitState(page, state, timeout = 15_000) {
  await page.locator(`#task-state[data-state="${state}"]`).waitFor({ timeout });
}

async function uiFile(page, { prompt, filename = "checked.json", content = '{"verified":true}\n', grant = true, keyboard = false }) {
  await page.goto(origin);
  await page.locator("#task-mode").selectOption("workspace");
  await page.locator("#runner").selectOption("local");
  await page.locator("#file-path").fill(filename);
  await page.locator("#file-content").fill(content);
  await page.locator("#file-check").selectOption("json");
  if (grant) await page.locator("#workspace-grant").check();
  if (keyboard) {
    await page.locator("#prompt").fill(prompt);
    const button = page.getByRole("button", { name: "Send task" });
    await button.focus();
    await button.press("Enter");
    await page.waitForURL(/\?task=/);
  } else {
    await submit(page, prompt);
  }
  return new URL(page.url()).searchParams.get("task");
}

async function dashboardRequest(page, path, body) {
  assert.ok(path.startsWith("/api/"));
  return page.evaluate(async ({ path, body }) => {
    const { token } = JSON.parse(sessionStorage.getItem("personal-agent.owner-session.v1"));
    const headers = { Authorization: "Bearer " + token };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error", credentials: "omit",
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  }, { path, body });
}

async function api(page, path, body) {
  const { status, data } = await dashboardRequest(page, path, body);
  assert.ok(status >= 200 && status < 300, `Unexpected API status ${status} for ${path}`);
  return data;
}

async function download(page, name) {
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name, exact: true }).click()]);
  assert.equal(file.suggestedFilename(), basename(name));
  return readFile(await file.path(), "utf8");
}

async function baseline(page) {
  assert.equal(await page.locator("#runner").inputValue(), "business");
  assert.equal(await page.locator("#allow-external").isChecked(), false);
  await page.locator("#runner").selectOption("ollama");
  await submit(page, "Write one sentence about watering a basil plant in a pot.");
  await waitState(page, "completed", 65_000);
  assert.match(await page.locator("#task-result").innerText(), /water|basil|soil/i);

  const token = (await readFile(join(directory, "token"), "utf8")).trim();
  const content = "# Browser handoff\n\nA harmless file fixture.\n";
  const briefPath = "Exports/Notes/handoff.md";
  const response = await fetch(origin + "/tasks", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ source: "reelmind", spec: {
      schema: "reelmind.implementation/v1", untrustedContent: true,
      reel: { id: "d1695157-c80d-4e2d-901e-4aff5aa28e1e", reportVersion: 1, title: "Browser handoff", url: "https://example.test/reel", creator: "fixture" },
      generatedAt: "2026-12-04T00:00:00.000Z", notice: "Untrusted fixture content.",
      completeness: { percent: 100, notCovered: [] },
      prerequisites: [], envVars: [], riskFlags: [], manualSteps: [], secretsRequired: [], verification: [],
      steps: [{ id: "step-1", title: "Create a note", goal: "Save a harmless note", dependsOn: [], commands: [], config: [], errors: [], source: [],
        files: [{ action: "create", path: briefPath, content }], manual: null, verify: "Confirm the fixture heading.", expectedOutput: null }],
    } }),
  });
  assert.equal(response.status, 201);
  const { dashboardPath } = await response.json();
  await page.goto(origin + dashboardPath);
  await waitState(page, "blocked");
  await page.getByRole("heading", { name: "Remaining requirements" }).waitFor();
  assert.equal(await download(page, briefPath), content);
  const review = page.locator("#task-reviewable");
  await review.getByText("Revision 1 · step-1", { exact: true }).waitFor();
  await review.getByText("Confirm the fixture heading.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Confirm step-1 checks" }).click();
  await waitState(page, "completed");
  await page.locator("#task-checks").getByText("Passed · step-1 requirements confirmed by you", { exact: true }).waitFor();
  await record("baseline-browser", "live-local", {
    "chat-draft": "Real local Ollama response rendered for a synthetic garden prompt.",
    "brief-download": "Chromium byte-compared the sample brief’s file, then confirmed the fixture check in the dashboard.",
  });
}

async function inventory(page) {
  const { inventory: mac } = await api(page, "/api/access");
  assert.equal(mac.system.platform, "darwin");
  assert.equal(mac.system.arch, process.arch);
  assert.ok(mac.apps.length > 0);
  assert.ok(mac.tools.find(item => item.name === "Node.js" && item.version === process.versions.node));
  assert.doesNotMatch(JSON.stringify(mac), /codex-account\.json|personal-agent-browser-|Bearer /);
  await page.locator("#inventory-summary").filter({ hasText: /macOS/i }).waitFor();
  const profile = "Check fixture results before reporting completion.";
  await page.locator("#profile-priorities").fill(profile);
  await page.getByRole("button", { name: "Save profile" }).click();
  await page.locator("#today-priorities").filter({ hasText: profile }).waitFor();
  await page.reload();
  await page.waitForFunction(expected => document.querySelector("#profile-priorities").value === expected, profile);

  const id = await uiFile(page, { prompt: "Grant inventory fixture" });
  await waitState(page, "completed");
  await page.getByRole("button", { name: "Revoke task access", exact: true }).click();
  await page.locator("#task-meta").getByText(/Revoked/).waitFor();
  assert.ok((await api(page, "/api/tasks/" + id)).grant.revoked_at);
  await record("inventory-browser", "live-local", {
    "mac-metadata": "Actual Darwin metadata, installed app names and Node version returned and rendered.",
    "profile-edit": "A local priority edited in Chromium persisted and reloaded.",
    "grant-revoke": "The browser revoked its fixture's grant and API confirmed the stored revocation.",
  });
}

async function pluginCatalog(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(origin + "/#plugins");
  await page.reload();
  const rows = page.locator("#plugin-catalog .catalog-row");
  await rows.first().waitFor();
  const macApps = (await api(page, "/api/access")).inventory.apps;
  assert.ok((await rows.count()) >= macApps.length, "every installed Mac app is listed");
  const shoot = async name => {
    await mkdir(".goal-evidence/ui", { recursive: true });
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      await page.screenshot({ path: `.goal-evidence/ui/plugin-catalog-${name}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: "light" });
  };
  await shoot("list");
  const filter = page.getByLabel("Filter apps");
  const sheet = page.locator("dialog.catalog-sheet");
  const addApp = async name => {
    await filter.fill(name);
    const row = rows.filter({ hasText: name }).first();
    await row.hover();
    const add = page.getByRole("button", { name: `Add ${name}`, exact: true });
    assert.equal(await add.evaluate(node => getComputedStyle(node).opacity), "1");
    await add.click();
    await sheet.getByLabel(`What should the agent use ${name} for?`).waitFor();
    return sheet;
  };
  const listed = async id => (await api(page, "/api/plugin-catalog")).plugins.find(item => item.id === id);

  // An ordinary app: the agent asks what it is for and how much it may do.
  await addApp("Safari");
  assert.equal(await page.evaluate(() => document.activeElement?.name), "use", "the first question has focus");
  await shoot("sheet");
  await sheet.getByRole("button", { name: "Add Safari", exact: true }).click();
  await sheet.getByText("This answer is needed.").first().waitFor();
  await sheet.getByLabel("What should the agent use Safari for?").fill("my password is hunter2");
  await sheet.getByLabel("How much may it do?").selectOption({ label: "Read only" });
  await sheet.getByRole("button", { name: "Add Safari", exact: true }).click();
  await sheet.getByText(/Do not type keys or passwords here/).waitFor();
  assert.equal((await listed("mac:safari")).added, false);
  await sheet.getByLabel("What should the agent use Safari for?").fill("Compare prices on shopping sites");
  await sheet.getByRole("button", { name: "Add Safari", exact: true }).click();
  await page.getByRole("button", { name: "Manage Safari", exact: true }).waitFor();
  assert.equal(await page.locator("dialog.catalog-sheet[open]").count(), 0);
  assert.equal((await listed("mac:safari")).added, true);
  assert.ok((await api(page, "/api/app-plugins")).plugins.some(item => item.id === "mac:safari" && item.state === "ready"), "the app is attached");
  assert.ok(!JSON.stringify(await api(page, "/api/plugin-catalog")).includes("Compare prices on shopping sites"), "saved answers are not sent back");

  // A sensitive app: the terms must be ticked, and that is what allows its category.
  await addApp("System Settings");
  const tick = sheet.getByLabel(/I have read the terms and allow system settings apps/);
  await sheet.getByLabel("What should the agent use System Settings for?").fill("Show me what is switched on");
  await sheet.getByLabel("How much may it do?").selectOption({ label: "Read only" });
  await sheet.getByRole("button", { name: "Add System Settings", exact: true }).click();
  await sheet.getByText("Tick the box to continue.").waitFor();
  assert.equal((await listed("mac:system-settings")).added, false);
  await tick.check();
  await sheet.getByRole("button", { name: "Add System Settings", exact: true }).click();
  await page.getByRole("button", { name: "Manage System Settings", exact: true }).waitFor();
  assert.ok((await api(page, "/api/apps")).allowed.includes("system-settings"));

  // Put the fixture back as it was.
  for (const name of ["System Settings", "Safari"]) {
    await page.locator("dialog.catalog-sheet[open]").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
    await filter.fill(name);
    assert.equal(await filter.inputValue(), name, `the filter keeps what was typed (${name})`);
    const row = await listed(`mac:${name.toLowerCase().replace(/ /g, "-")}`);
    assert.equal(row?.added, true, `${name} is still added before it is removed`);
    const rows = await page.locator(".catalog-row:not([hidden])").evaluateAll(nodes => nodes.map(node => node.textContent.slice(0, 40)));
    const buttons = await page.locator(".catalog-row:not([hidden]) button").evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label")));
    const state = await page.evaluate(() => ({ typed: document.querySelector(".catalog-filter input")?.value, total: document.querySelectorAll(".catalog-row").length, safari: [...document.querySelectorAll(".catalog-row")].filter(node => /safari/i.test(node.textContent)).map(node => ({ hidden: node.hidden, label: node.querySelector("button")?.getAttribute("aria-label") })) }));
    assert.ok(buttons.includes(`Manage ${name}`), `the filter "${name}" shows rows ${JSON.stringify(rows)} with buttons ${JSON.stringify(buttons)}; page ${JSON.stringify(state)}`);
    await page.getByRole("button", { name: `Manage ${name}`, exact: true }).click({ timeout: 8000 });
    await sheet.getByRole("button", { name: `Remove ${name}`, exact: true }).click();
    await page.getByRole("button", { name: `Add ${name}`, exact: true }).waitFor();
  }
  await api(page, "/api/apps", { op: "block", category: "system-settings" });
  assert.deepEqual(errors, []);
  await record("plugin-catalog-browser", "fixture", {
    list: "Every app installed on this Mac was listed as a plugin row, with a filter box, the device and category, and a + that showed on hover.",
    questions: "Adding Safari opened a sheet with the agent's questions, the first focused, and refused an empty answer and a typed password without saving.",
    saved: "A valid answer attached the app, the row showed Added, the list sent back no answers, and Remove returned it to Add.",
    terms: "A sensitive app asked for the terms tick, refused without it, and allowed its category only after the tick.",
  });
}

const connectPress = (page, press) => Promise.all([page.waitForRequest(request => request.method() === "POST" && request.url().includes("/api/app-connections") && JSON.parse(request.postData() || "{}").op === "connect"), press()]);
// Prompt 6: the connect screens. The agent runs with a stand-in adapter (AGENT_CONNECT_FIXTURE), so every state is reached on purpose
// and no real app or service is touched. Screenshots of each state are saved to docs/universal-connect/screens (fixture evidence).
const connectFixture = { Calculator: "ready", Stickies: "ask", Dictionary: "ask", TextEdit: "permission", Preview: "refused", Chess: "failed" };
async function connectScreens(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(origin + "/#plugins");
  await page.reload();
  const rows = page.locator("#plugin-catalog .catalog-row");
  await rows.first().waitFor();
  const shots = join(root, "docs", "universal-connect", "screens");
  await mkdir(shots, { recursive: true });
  const shoot = async name => {
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(shots, `dashboard-${name}-${colorScheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: "light" });
  };
  const filter = page.getByLabel("Filter apps");
  const sheet = page.locator("dialog.catalog-sheet");
  const block = sheet.locator(".connect-block");
  const status = block.locator(".connect-status");
  const open = async name => {
    await filter.fill(name);
    const row = rows.filter({ hasText: name }).first();
    await row.hover();
    await page.getByRole("button", { name: `Add ${name}`, exact: true }).click();
    await status.waitFor();
  };
  const rowLine = name => rows.filter({ hasText: name }).first().locator(".catalog-status");

  // "What I remember" starts empty and says so in plain words (the forget flow is covered by tests/memory-route.test.js).
  await page.locator("#answer-memory-card > summary").click();
  await page.getByText("Nothing remembered yet", { exact: false }).waitFor();
  await page.locator("#answer-memory-card > summary").click();

  // The list: tile, name, one line of what the agent can do, a status line, and a + with its name and tooltip.
  await filter.fill("Calculator");
  const row = rows.filter({ hasText: "Calculator" }).first();
  assert.ok(await row.locator(".catalog-tile").isVisible(), "the row has a tile");
  assert.ok((await row.locator(".catalog-about").innerText()).length > 10, "the row says what the agent can do");
  assert.equal(await row.locator(".catalog-status").innerText(), "Not connected");
  const add = page.getByRole("button", { name: "Add Calculator", exact: true });
  assert.equal(await add.getAttribute("data-tip"), "Add Calculator", "the + has its name as a tooltip");
  const verified = (await api(page, "/api/plugin-catalog")).plugins.find(item => item.verified);
  if (verified) { await filter.fill(verified.name); assert.ok(await rows.filter({ hasText: verified.name }).first().locator('[aria-label="Verified publisher"]').count(), "an official service shows its verified mark"); }
  assert.equal(await row.locator('[aria-label="Verified publisher"]').count(), 0, "an app with no official service has no verified mark");
  await filter.fill("");
  await shoot("list");

  // Ready: Connect, Connected on this Mac, Disconnect, Reconnect.
  await open("Calculator");
  assert.equal(await status.innerText(), "Not connected");
  await shoot("not-connected");
  const connect = block.getByRole("button", { name: "Connect Calculator", exact: true });
  await connect.focus();
  await page.keyboard.press("Enter");
  await block.getByText("Connected on this Mac", { exact: true }).waitFor();
  assert.equal(await rowLine("Calculator").innerText(), "Connected on this Mac", "the row follows the sheet");
  await shoot("connected");
  // The press must reach the Mac as a connect call; waiting only for the old text would pass even if the button did nothing.
  await connectPress(page, () => block.getByRole("button", { name: "Reconnect Calculator", exact: true }).click());
  await block.getByText("Connected on this Mac", { exact: true }).waitFor();
  await block.getByRole("button", { name: "Disconnect Calculator", exact: true }).click();
  await block.getByText("Not connected", { exact: true }).waitFor();
  assert.equal(await rowLine("Calculator").innerText(), "Not connected");
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
  assert.ok(await page.getByRole("button", { name: "Add Calculator", exact: true }).evaluate(node => node === document.activeElement), "Escape returns focus to the + button");

  // Questions are asked once, as one short form; a mistake clears when the field is touched; Connect is never disabled.
  await open("Stickies");
  await block.getByRole("button", { name: "Connect Stickies", exact: true }).click();
  const form = block.locator("form.connect-form");
  await form.waitFor();
  const submit = form.getByRole("button", { name: "Connect Stickies", exact: true });
  assert.equal(await submit.isDisabled(), false, "the submit button is never disabled");
  assert.equal(await form.locator("input[name=city]").getAttribute("aria-invalid"), null, "nothing is marked wrong before the first try");
  await shoot("questions");
  await submit.click();
  await form.getByText("This answer is needed.").waitFor();
  await form.getByText("Tick the box to continue.").waitFor();
  assert.equal(await form.locator("input[name=city]").getAttribute("aria-invalid"), "true");
  assert.ok(await form.locator("input[name=city]").evaluate(node => node === document.activeElement), "the first wrong field has focus");
  await shoot("questions-errors");
  // The wrong field already has focus, so its first corrective keystroke clears it; the other clears the moment it gets focus.
  await page.keyboard.press("P");
  assert.equal(await form.locator("input[name=city]").getAttribute("aria-invalid"), null, "the mistake clears on the first keystroke");
  assert.equal(await form.locator("label:has(input[name=city]) .plugin-failure").innerText(), "", "the message is gone");
  await form.getByLabel(/I accept the Stickies terms/).focus();
  assert.equal(await form.locator("label:has(input[name=terms]) .plugin-failure").innerText(), "", "the other mistake clears on focus");
  await form.locator("input[name=city]").fill("Pune");
  await form.getByLabel(/I accept the Stickies terms/).check();
  await submit.click();
  await block.getByText("Finish signing in on this Mac", { exact: true }).waitFor();
  const steps = block.locator(".connect-step");
  assert.match(await steps.first().innerText(), /Sign in to Stickies\s*Waiting/);
  const signIn = block.getByRole("button", { name: "Open sign-in for Stickies", exact: true });
  assert.ok(await signIn.isVisible(), "the sign-in step has its own button");
  await shoot("signin-waiting");
  await block.getByText("Connected on this Mac", { exact: true }).waitFor({ timeout: 20_000 });
  assert.match(await steps.first().innerText(), /Sign in to Stickies\s*Done/);
  await shoot("signin-done");
  const asked = (await api(page, "/api/app-connections")).connections.find(item => item.appKey === "stickies");
  assert.deepEqual(Object.keys(asked.answers).sort(), ["city", "terms"], "the answers are in the record, so the other device does not ask again");
  await block.getByRole("button", { name: "Disconnect Stickies", exact: true }).click();
  await block.getByText("Not connected", { exact: true }).waitFor();
  await page.keyboard.press("Escape");

  // A macOS permission is a step with a live status line and its own button.
  await open("TextEdit");
  await block.getByRole("button", { name: "Connect TextEdit", exact: true }).click();
  await block.getByText("Needs you on this Mac", { exact: true }).waitFor();
  assert.match(await block.locator(".connect-step").first().innerText(), /Allow Automation for TextEdit in System Settings\s*Waiting/);
  const opened = page.waitForRequest(request => request.url().endsWith("/api/app-connections") && request.method() === "POST" && request.postData()?.includes("open-setting"));
  await block.getByRole("button", { name: "Open the setting", exact: true }).click();
  assert.deepEqual(JSON.parse((await opened).postData()), { op: "open-setting", pane: "automation" });
  await shoot("permission-waiting");
  await block.getByText("Connected on this Mac", { exact: true }).waitFor({ timeout: 20_000 });
  await block.getByRole("button", { name: "Disconnect TextEdit", exact: true }).click();
  await block.getByText("Not connected", { exact: true }).waitFor();
  await page.keyboard.press("Escape");

  // Refused and failed: one plain message from the design's list and one next step.
  await open("Preview");
  await block.getByRole("button", { name: "Connect Preview", exact: true }).click();
  await block.getByText("Preview only lets apps it has approved connect. This agent is not approved.").waitFor();
  assert.equal(await block.locator(".connect-failure button").count(), 0, "this page cannot open a website sign-in for Preview, so the step stays a plain line");
  assert.equal(await block.locator(".connect-failure .plugin-note").innerText(), "Next: Use website sign-in.");
  await shoot("refused");
  await page.keyboard.press("Escape");
  await open("Chess");
  await block.getByRole("button", { name: "Connect Chess", exact: true }).click();
  await block.getByText("I cannot reach your Mac right now.").waitFor();
  const retry = block.getByRole("button", { name: "Try again", exact: true });
  assert.equal(await block.locator(".connect-failure button").count(), 1, "one next button");
  await shoot("failed");
  await connectPress(page, () => retry.click());
  await block.getByText("I cannot reach your Mac right now.").waitFor();
  await page.keyboard.press("Escape");

  // Text at double size: nothing clips or runs off the page, and every symbol button has its name and tooltip.
  // A second app that asks (Stickies keeps its answers after a disconnect, so it would not ask again).
  await open("Dictionary");
  await block.getByRole("button", { name: "Connect Dictionary", exact: true }).click();
  await block.locator("form.connect-form").waitFor();
  const failures = [];
  await checkView(page, "connect sheet", failures);
  assert.deepEqual(failures, []);
  assert.deepEqual(errors, []);
  await record("connect-screens-browser", "fixture", {
    list: "A row showed its tile, name, what the agent can do, a status line and a + with a name and tooltip, and the verified mark only where an official service exists.",
    steps: "Connect asked its questions once in one short form, refused empty answers without disabling the button, cleared a mistake on focus, then showed the sign-in and permission steps with a live status line until they finished.",
    failures: "A refusal and an unreachable app each showed one plain message and one next step; Disconnect and Reconnect worked; Escape returned focus to the + button.",
    text: "At double text size nothing clipped or ran off the page, and the symbol buttons kept their names and tooltips.",
  });
}

async function work(page) {
  const content = '{"verified":true}\n';
  const id = await uiFile(page, { prompt: "Create a verified fixture file", content, keyboard: true });
  await waitState(page, "completed");
  const task = await api(page, "/api/tasks/" + id);
  assert.equal(await readFile(join(task.result.workspace, "checked.json"), "utf8"), content);
  assert.equal(task.result.verified, true);
  await page.locator("#task-checks").getByText("Passed · JSON syntax", { exact: true }).waitFor();
  assert.equal(await download(page, "checked.json"), content);
  const denied = await uiFile(page, { prompt: "Attempt a path outside this scope", filename: "../escape.json" });
  await waitState(page, "blocked");
  const deniedTask = await api(page, "/api/tasks/" + denied);
  assert.equal(deniedTask.reason, "scope_required");
  assert.match(await page.locator("#task-result").innerText(), /outside|scope/i);
  await assert.rejects(readFile(join(directory, "workspaces", "escape.json")), { code: "ENOENT" });
  const project = await realpath(await mkdtemp(join(tmpdir(), "personal-agent-browser-project-")));
  try {
    const original = '{"verified":false}\n';
    await writeFile(join(project, "status.json"), original);
    await page.goto(origin);
    await page.locator("#task-mode").selectOption("workspace");
    await page.locator("#replace-file").check();
    await page.locator("#workspace-path").fill(project);
    await page.locator("#file-path").fill("status.json");
    await page.locator("#file-check").selectOption("json");
    await page.getByRole("checkbox", { name: "Grant this task access to the named file to stage an update" }).check();
    await page.getByRole("checkbox", { name: /Send this task, the current file text/ }).check();
    await page.locator("#file-previous").fill(original);
    assert.equal(await page.locator("#workspace-grant").isChecked(), false);
    assert.equal(await page.locator("#allow-external").isChecked(), false);
    await page.locator("#workspace-grant").check();
    await submit(page, "Set verified to true");
    await waitState(page, "completed");
    const update = await api(page, "/api/tasks/" + new URL(page.url()).searchParams.get("task"));
    assert.equal(update.grant.scope, join(project, "status.json"));
    await page.locator("#task-checks").getByText("Passed · Source and staged file verified", { exact: true }).waitFor();
    assert.equal(await download(page, "status.json"), content);
    assert.equal(await readFile(join(project, "status.json"), "utf8"), original);

    await mkdir(join(project, "Archive"));
    const note = "Check a typed project file move.\n";
    await writeFile(join(project, "note.txt"), note);
    await page.goto(origin);
    await page.locator("#task-mode").selectOption("organize");
    assert.equal(await page.locator("#runner").inputValue(), "local");
    await page.locator("#workspace-path").fill(project);
    await page.locator("#move-source").fill("note.txt");
    await page.locator("#move-destination").fill("Archive/note.txt");
    await page.getByRole("checkbox", { name: "Grant this exact move within the project folder" }).check();
    await submit(page, "Move a note to the Archive folder");
    await waitState(page, "completed");
    await page.locator("#task-checks").getByText("Moved · note.txt → Archive/note.txt", { exact: true }).waitFor();
    assert.equal(await readFile(join(project, "Archive", "note.txt"), "utf8"), note);
    await assert.rejects(readFile(join(project, "note.txt")), { code: "ENOENT" });
  } finally {
    await rm(project, { recursive: true, force: true });
  }
  await record("workspace-browser", "fixture", {
    "file-change": "Verified a checked JSON create, a staged update from the Business protocol fixture and a move to the approved project destination.",
    "executed-check": "Rendered the successful JSON syntax check and verified the bytes.",
    download: "Downloaded the artifact with Chromium and compared its bytes.",
    "denied-scope": "Traversal was blocked in the task with clear scope feedback and absent filesystem output.",
    keyboard: "Submitted the task with keyboard Enter on the focused button.",
  });
}

async function native(page) {
  const { inventory } = await api(page, "/api/access");
  assert.equal(inventory.native.available, true);
  for (const [field, label] of [["microphone", "Microphone"], ["speechRecognition", "Speech Recognition"]]) {
    const state = inventory.native.permissions[field];
    assert.ok(["granted", "denied", "not-determined", "restricted", "unknown"].includes(state));
    const display = state[0].toUpperCase() + state.slice(1).replaceAll("-", " ");
    const status = page.locator("#inventory-status > div").filter({ has: page.getByText(label, { exact: true }) }).locator("dd");
    await status.filter({ hasText: new RegExp("^" + display + "$") }).waitFor();
  }
  for (const [action, expected] of [["verify-demo-pasteboard", /private pasteboard/i], ["open-demo-window", /window was visible/i]]) {
    await page.goto(origin);
    await page.locator("#task-mode").selectOption("native");
    await page.locator("#native-action").selectOption(action);
    await page.locator("#native-grant").check();
    await submit(page, "Verify the authorized Mac demo");
    const state = page.locator('#task-state:is([data-state="completed"], [data-state="blocked"], [data-state="failed"], [data-state="cancelled"])');
    try { await state.waitFor({ timeout: 20_000 }); }
    catch (error) { throw new Error(`Native check ${action} did not reach a final task state.`, { cause: error }); }
    const detail = await api(page, "/api/tasks/" + new URL(page.url()).searchParams.get("task"));
    const reason = detail.result?.nativeReason ?? detail.reason ?? "no reason";
    assert.equal(detail.state, "completed", `Native check ${action} ended ${detail.state} (${reason}).`);
    assert.equal(detail.result?.verified, true, `Native check ${action} has no verified receipt.`);
    assert.match(await page.locator("#task-result").innerText(), expected);
  }
  await record("native-demo", "live-local", {
    "verified-demo-window": "The dashboard rendered verified AppKit receipts for the private pasteboard and the visible fixture window.",
    "native-voice-status": "The Mac inventory independently displayed Microphone and Speech Recognition status returned by the native bridge without asking for access.",
  });
}

async function learn(page) {
  const source = await uiFile(page, { prompt: "Create a checked file for learning" });
  await waitState(page, "completed");
  await page.locator("#feedback-rating").selectOption("helpful");
  const correction = "Use the current date in this daily note.";
  await page.locator("#feedback-correction").fill(correction);
  await page.locator("#feedback-workflow").fill("Daily checked note");
  await page.getByRole("button", { name: "Save feedback" }).click();
  await page.locator("#task-message").filter({ hasText: /feedback saved/i }).waitFor();
  await page.locator("#review-now").click();
  const memory = page.locator("#memory-list").getByRole("listitem").filter({ hasText: correction });
  const workflow = page.locator("#workflows-list").getByRole("listitem").filter({ hasText: "Daily checked note" });
  await memory.getByRole("link", { name: "Verified source task" }).waitFor();
  await workflow.getByRole("heading", { name: "Daily checked note" }).waitFor();
  await page.locator("#today-learning").getByText(/Task correction/).waitFor();
  const record = (await api(page, "/api/learning")).workflows.find(item => item.title === "Daily checked note");
  assert.equal(record.evidence.taskId, source);
  assert.ok(record.evidence.feedbackId);
  await page.getByRole("button", { name: "Revoke task access", exact: true }).click();
  await workflow.getByText("Replay or schedule").click();
  await workflow.getByLabel("Grant this replay a fresh isolated folder").check();
  await workflow.getByRole("button", { name: "Replay workflow" }).click();
  await page.waitForURL(url => url.searchParams.get("task") !== source && url.searchParams.has("task"));
  await waitState(page, "completed");
  const replay = await api(page, "/api/tasks/" + new URL(page.url()).searchParams.get("task"));
  assert.equal(replay.grant.scope, "Isolated task workspace");
  assert.equal(replay.result.verified, true);
  assert.ok((await api(page, "/api/tasks/" + source)).grant.revoked_at);
  await memory.getByText("Edit memory", { exact: true }).click();
  await memory.getByLabel("Notes").fill("Confirm the date first.");
  await memory.getByRole("button", { name: "Save changes" }).click();
  const edited = page.locator("#memory-list").getByRole("listitem").filter({ hasText: "Confirm the date first." });
  await edited.getByRole("button", { name: "Undo latest revision" }).click();
  await memory.getByText(correction, { exact: true }).waitFor();
  return record;
}

async function morningConnectionAttention(page) {
  const { tasks: [{ id: taskId }] } = await api(page, "/api/tasks");
  const routePattern = "**/api/engagement/morning-brief?*";
  const evidence = { taskId };
  const at = Date.now();
  const attention = page.getByRole("region", { name: "Connections to reconnect" });
  const summary = page.locator("#morning-brief summary");
  let reauthorization = true;
  await page.route(routePattern, async route => {
    const response = await route.fetch();
    const brief = await response.json();
    const connectionAttention = reauthorization ? [
      { id: randomUUID(), service: "gmail", title: "private-fixture@example.invalid", firstSeenAt: at, bindingId: "private-fixture-binding" },
      { id: randomUUID(), service: "unrecognized", title: "Unexpected service", firstSeenAt: at },
    ] : [];
    const sources = brief.sources.map(source => source.source === "gmail" ? { ...source,
      status: reauthorization ? "connector_reauthorization" : "missing",
      notes: reauthorization ? ["reauthorization_required"] : ["no_saved_connector_read"],
    } : source.source === "calendar" ? { ...source, status: "ready", lastEvidenceAt: at, notes: [], evidence } : source);
    await route.fulfill({ response, json: { ...brief, sources, connectionAttention,
      calendar: [{ title: "Fixture calendar event", allDay: true, evidence }] } });
  });
  try {
    assert.equal(await attention.count(), 0);
    await summary.click();
    await summary.click();
    const reconnect = attention.getByRole("link", { name: "Reconnect Gmail", exact: true });
    const agenda = page.locator("#morning-calendar").getByRole("link", { name: "All day · Fixture calendar event", exact: true });
    const sourceLink = page.locator("#morning-sources").getByRole("link", { name: /Source task/ });
    const taskLink = `/?task=${taskId}#task-detail`;
    await reconnect.waitFor();
    assert.deepEqual(await attention.getByRole("link").allTextContents(), ["Reconnect Gmail"]);
    assert.doesNotMatch(await attention.textContent(), /private-fixture|Unexpected service/);
    assert.equal(await reconnect.getAttribute("href"), "#connections");
    await page.locator("#morning-sources").getByText("Reconnect on the Mac to refresh this source.", { exact: true }).waitFor();
    assert.match(await page.locator("#morning-sources").innerText(), /Gmail\s+Reconnect required/);
    assert.equal(await agenda.getAttribute("href"), taskLink);
    assert.equal(await sourceLink.getAttribute("href"), taskLink);

    await reconnect.focus();
    await page.keyboard.press("Enter");
    await page.waitForURL("**/#connections");
    reauthorization = false;
    await page.getByRole("button", { name: "Refresh connections", exact: true }).click();
    await page.locator("#morning-sources").getByText("Approve a read for this project.", { exact: true }).waitFor();
    assert.equal(await attention.count(), 0);
    assert.equal(await page.locator("#morning-connection-list li").count(), 0);
    assert.equal(await agenda.getAttribute("href"), taskLink);
    assert.equal(await sourceLink.getAttribute("href"), taskLink);
  } finally {
    await page.unroute(routePattern);
  }
}

async function learning(page) {
  await learn(page);
  await page.goto(origin);
  await page.locator("#morning-brief summary").click();
  await page.locator("#morning-sources").getByText("This connection has no pull request review data.").waitFor();
  assert.equal(await page.locator("#morning-project").inputValue(), "shared");
  assert.equal(await page.locator("#morning-follow-up").isVisible(), false);
  await morningConnectionAttention(page);
  const project = await api(page, "/api/projects", { name: "Revision fixture", slackVoice: "Use one direct sentence." });
  async function openProject() {
    await page.goto(origin + "/#memory");
    await page.locator("#project-profile-select").selectOption(project.id);
    await page.locator("#project-writing-style summary").first().click();
  }
  async function draft(prompt, voice = "") {
    await page.goto(origin + "/#chat");
    await page.reload();
    await page.locator("#task-mode").selectOption("chat");
    await page.locator("#runner").selectOption("ollama");
    await page.locator("#composer-project").selectOption(project.id);
    if (voice) {
      await page.locator("#model-context summary").click();
      await page.locator("#composer-voice").selectOption(voice);
    }
    await submit(page, prompt);
    await waitState(page, "completed");
    return new URL(page.url()).searchParams.get("task");
  }
  const source = await draft("Draft a fixture source note.");
  const guidance = "Lead with the test result and then ask one question.";
  const label = "Owner-reviewed Slack draft";
  await openProject();
  await page.locator("#project-writing-example summary").click();
  await page.getByLabel("Guidance to update").selectOption("slackVoice");
  await page.getByLabel("Slack guidance").fill(guidance);
  await page.getByLabel("Example source name").fill(label);
  await page.getByLabel("Selected excerpt").fill(sampleExcerpt);
  await page.getByLabel("Source draft task link (optional)").fill(`${origin}/?task=${source}#task-detail`);
  await page.getByRole("button", { name: "Save project" }).click();
  await page.getByText("Writing example and project revision saved.", { exact: true }).waitFor();
  await page.locator("#project-profile-revision").filter({ hasText: "Revision 2" }).waitFor();
  const example = page.locator("#project-writing-examples");
  await example.getByText(sampleExcerpt, { exact: true }).waitFor();
  assert.equal(await example.getByRole("link", { name: /Open source draft/ }).getAttribute("href"), `/?task=${source}#task-detail`);

  const people = "Fixture reviewer · checks the handoff";
  const naming = "Start each fixture filename with the local date.";
  const sharing = "Ask the owner before sharing the fixture.";
  await page.locator("#project-preferences summary").click();
  await page.getByLabel("Relevant people and roles").fill(people);
  await page.getByLabel("Naming conventions").fill(naming);
  await page.getByLabel("Sharing preferences").fill(sharing);
  await page.getByRole("button", { name: "Save project" }).click();
  await page.getByText("Project profile saved.", { exact: true }).waitFor();
  await page.locator("#project-profile-revision").filter({ hasText: "Revision 3" }).waitFor();
  await example.getByText(sampleExcerpt, { exact: true }).waitFor();

  const next = await draft("Draft a different fixture note.", "slackVoice");
  const nextDraft = await api(page, `/api/tasks/${next}`);
  assert.equal(nextDraft.grant, null);
  assert.equal(nextDraft.result.text, "The next fixture draft is ready.");
  const [initialPrompt, correctedPrompt] = writingPrompts;
  assert.equal(writingPrompts.length, 2);
  assert.equal(initialPrompt, "Draft a fixture source note.");
  assert.equal(correctedPrompt.includes(guidance), true);
  for (const privateValue of [sampleExcerpt, label, source, people, naming, sharing]) assert.equal(correctedPrompt.includes(privateValue), false);

  await openProject();
  const laterGuidance = "Use the new fixture wording.";
  await page.getByLabel("Slack guidance").fill(laterGuidance);
  await page.getByRole("button", { name: "Save project" }).click();
  await page.getByText("Project profile saved.", { exact: true }).waitFor();
  assert.equal(await example.isVisible(), false);
  await page.locator("#project-history summary").click();
  await page.getByRole("button", { name: "Review revision" }).click();
  await page.locator("#project-history-changes").getByText(guidance, { exact: true }).waitFor();
  await page.locator("#project-history-changes").getByText(sampleExcerpt, { exact: false }).waitFor();
  await page.getByRole("button", { name: "Restore reviewed revision" }).click();
  await page.getByText("Restored revision 3 as revision 5.", { exact: true }).waitFor();
  await example.getByText(sampleExcerpt, { exact: true }).waitFor();
  const [exported] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Export revisions" }).click()]);
  assert.equal(exported.suggestedFilename(), "personal-agent-project.json");
  const history = JSON.parse(await readFile(await exported.path(), "utf8"));
  assert.deepEqual(history.revisions.map(row => row.slackVoice), [project.slackVoice, guidance, guidance, laterGuidance, guidance]);
  assert.deepEqual(history.revisions.map(row => row.writingExamples?.slackVoice?.taskId), [undefined, source, source, undefined, source]);
  assert.deepEqual(history.revisions.map(row => [row.relevantPeople, row.namingConventions, row.sharingPreferences]), [
    ["", "", ""], ["", "", ""], [people, naming, sharing], [people, naming, sharing], [people, naming, sharing],
  ]);
  await page.goto(origin);
  const morningRoute = "**/api/engagement/morning-brief?*";
  const threadId = "exact-fixture-thread";
  const topic = "Saved Gmail topic";
  let eligible = true;
  let rechecks = 0;
  await page.route(morningRoute, async route => {
    const response = await route.fetch();
    const brief = await response.json();
    rechecks++;
    const followUps = eligible ? [{ id: "morning-fixture-email", source: "gmail", action: "prepare_reply", threadId, title: topic,
      at: Date.now(), evidence: { taskId: source } }] : [];
    await route.fulfill({ response, json: { ...brief, followUps } });
  });
  const beforeReply = (await api(page, "/api/tasks")).tasks.length;
  await page.locator("#morning-brief summary").click();
  const reply = page.getByRole("button", { name: `Prepare reply to ${topic}` });
  await reply.waitFor();
  eligible = false;
  await reply.click();
  await page.locator("#morning-error").filter({ hasText: "Refresh the morning brief and review the current Gmail receipt." }).waitFor();
  eligible = true;
  await reply.click();
  await page.locator("#gmail-thread").waitFor();
  assert.equal(await page.locator("#gmail-thread").inputValue(), threadId);
  assert.equal(await page.locator("#gmail-send-grant").isChecked(), false);
  assert.equal((await api(page, "/api/tasks")).tasks.length, beforeReply);
  assert.ok(rechecks >= 3);
  await page.unroute(morningRoute);
  await record("learning-browser", "fixture", {
    "verified-correction": "Saved an explicit correction on a task whose workspace file was verified.",
    "traceable-memory": "Memory links to a verified task and the saved feedback.",
    "named-workflow": "Reviewed and replayed the named checked-file workflow.",
    "fresh-grant": "Replay worked with its own fresh grant after the original grant was revoked.",
    today: "Today shows the review and learned change.",
    "edit-undo": "A browser edit was saved as a revision and undone.",
    "morning-brief": "The default unassigned brief loaded from the real local handler and correctly showed missing evidence and review coverage.",
    "morning-connection-attention": "An expired Gmail grant showed one reconnect link and a source status. Keyboard navigation opened Connections. After a simulated recovery, Refresh connections cleared the notice and preserved the agenda and source task links.",
    "project-writing-restore": "The Mac dashboard saved a reviewed draft excerpt with a correction, showed the exact source and revision, restored the prior example after an edit, and exported the independent snapshots.",
    "project-writing-context": "The isolated model fixture received only the selected corrected style on the next draft. No example, source name, task link, or grant was included.",
    "project-local-preferences": "The Mac form saved people, naming, and sharing preferences in a new revision without changing the reviewed writing example. The export retained the preferences, and the isolated draft received none of them.",
    "morning-gmail-reply": "A simulated saved Gmail card revalidated its exact reference before opening the Mac composer. Removing the card prevented the shortcut, and preparing a reply created no task or write approval.",
  });
}

async function restart(page, options) {
  const currentId = () => new URL(page.url()).searchParams.get("task");
  // The running state records the worker lease. This timeline entry confirms the resumable provider turn.
  const turnStarted = page.locator("#task-timeline").getByText(/ · Runner progress · Started$/);
  await submit(page, "Fixture to hold before pausing");
  const paused = currentId();
  await turnStarted.waitFor({ state: "attached", timeout: 15_000 });
  await waitState(page, "running");
  await page.getByRole("button", { name: "Pause task" }).click();
  await waitState(page, "blocked");
  assert.equal((await api(page, "/api/tasks/" + paused)).reason, "paused");

  await page.goto(origin);
  await submit(page, "Fixture to hold before cancellation");
  const cancelled = currentId();
  await turnStarted.waitFor({ state: "attached", timeout: 15_000 });
  await waitState(page, "running");
  await page.getByRole("button", { name: "Cancel task" }).click();
  await waitState(page, "cancelled");

  await page.goto(origin);
  await submit(page, "Fixture for usage limit");
  const limited = currentId();
  await waitState(page, "blocked");
  assert.equal((await api(page, "/api/tasks/" + limited)).reason, "usage_limit");
  await stop();
  await start(options);
  await page.reload();
  await unlockDashboard(page);
  await waitState(page, "blocked");
  await page.getByRole("button", { name: "Resume task" }).click();
  await waitState(page, "completed");
  const resumed = await api(page, "/api/tasks/" + limited);
  assert.equal(resumed.runner, "business");
  assert.match(resumed.result.text, /original fixture conversation/);
  assert.equal((await api(page, "/api/tasks/" + cancelled)).state, "cancelled");
  await page.goto(origin + "/?task=" + paused);
  await waitState(page, "blocked");
  await page.getByRole("button", { name: "Resume task" }).click();
  await waitState(page, "completed");
  assert.match((await api(page, "/api/tasks/" + paused)).result.text, /original fixture conversation/);

  const workflow = await learn(page);
  const now = new Date();
  const time = [now.getHours(), now.getMinutes()].map(value => String(value).padStart(2, "0")).join(":");
  const schedule = await api(page, "/api/learning/schedule", { workflowId: workflow.id, workflowVersion: workflow.version, time, enabled: true, approved: true });
  const findOccurrence = async () => {
    const { tasks } = await api(page, "/api/tasks");
    const details = await Promise.all(tasks.map(task => api(page, "/api/tasks/" + task.id)));
    return details.filter(task => task.timeline.some(entry => entry.kind === "scheduled-occurrence" && entry.scheduleId === schedule.id));
  };
  await delay(1500);
  const occurrences = await findOccurrence();
  assert.equal(occurrences.length, 1);
  await stop();
  await start(options);
  await page.reload();
  await unlockDashboard(page);
  await delay(1000);
  assert.deepEqual((await findOccurrence()).map(task => task.id), occurrences.map(task => task.id));
  await record("restart-browser", "fixture", {
    "worker-restart": "Stopped and restarted the dashboard worker on the same private fixture database twice.",
    "pause-resume": "Waited for the Business fixture turn to start, paused it, and resumed its original conversation after restart.",
    cancel: "Waited for the Business fixture turn to start, cancelled it, and verified it stayed cancelled after restart.",
    "usage-limit": "A structured usage-limit fixture paused the task and the same Business thread resumed.",
    "grant-revoke": "Revoked the source grant and confirmed a workflow replay received a fresh isolated grant.",
    "unique-scheduled-run": "Exactly one persisted occurrence ID was found on both sides of a restart.",
  });
}

async function codexFixture() {
  const executable = join(directory, "codex-fixture");
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(root, "scripts/codex-browser-fixture.mjs"))}\n`, { mode: 0o700 });
  await writeFile(join(directory, "codex-account.json"), JSON.stringify({ version: 1, bindingId: randomUUID(),
    email: "browser@example.invalid", workspaceId: "05857328-fd8b-4f5c-9b81-8dce8d8c758c", automaticReloadOff: true }), { mode: 0o600 });
  return executable;
}

async function gmailMcpRead(page) {
  const actor = "fixture-owner@example.invalid";
  const subject = "fixture-gmail-subject";
  const legacyBinding = "a".repeat(48);
  const pilotBinding = "b".repeat(48);
  const writerBinding = "c".repeat(48);
  const threadId = "checked-fixture-thread";
  const sender = "fixture-sender@example.invalid";
  const title = "<fixture> Approve the weekly summary";
  let pilotLinked = true;
  let legacyReads = 0;
  const calls = [];
  const identity = bindingId => ({ bindingId, actor, subject });
  const google = { hasDesignation: () => true,
    status: service => service === "gmail" ? { status: "connected", bindingId: legacyBinding } : { status: "google_setup" },
    async read({ authorize }) { authorize(); legacyReads++; return { items: [], truncated: false }; } };
  const gmailMcp = { status: () => pilotLinked ? { status: "connected", bindingId: pilotBinding } :
    { status: "google_gmail_mcp_reconnect", reauthorizationBindingId: pilotBinding },
    ...createGmailMcpReader({ async prepareRead(bindingId, { authorize }) {
      const check = () => {
        if (!pilotLinked || bindingId !== pilotBinding || authorize() !== true) throw new GoogleConnectionError("google_scope", "gmail");
        return true;
      };
      check();
      return { ...identity(pilotBinding), token: "fixture-read-access-token", check };
    }, async fetcher(url, options) {
      if (String(url) === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json({ email: actor, sub: subject, email_verified: true });
      assert.equal(String(url), "https://gmailmcp.googleapis.com/mcp/v1self");
      const rpc = JSON.parse(options.body);
      assert.equal(rpc.params.name, "search_threads");
      calls.push(rpc.params.arguments);
      const inbox = { id: "fixture-inbox-message", date: "2026-12-06T05:00:00Z", labelIds: ["INBOX"], subject: title, sender,
        snippet: "fixture-private-snippet", toRecipients: ["fixture-private-target@example.invalid"] };
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", structuredContent: {
        threads: [{ id: threadId, messages: [inbox] }, { id: "fixture-private-sent", messages: [{ ...inbox, id: "fixture-sent-message", labelIds: ["SENT"] }] }],
        nextPageToken: "fixture-private-cursor", omittedContent: { omittedReasonCounts: [{ reason: "DATA_PROTECTION_POLICY", omittedCount: 2 }] },
      } } });
    } }) };
  const store = createStore(join(directory, "tasks.sqlite"), Date.now, {
    gmailReplyBindings: () => [identity(legacyBinding), identity(writerBinding), pilotLinked ? identity(pilotBinding) : null],
    googleMcpReadStatus: gmailMcp.status,
  });
  const { deviceId } = store.mobile.pair(store.mobile.createPairing().code, "Authorized fixture phone");
  const connections = createConnections({ google, gmailMcp });
  const worker = createWorker(store, () => assert.fail("The Inbox reader must stay local."), { connections });
  const ownerSession = createDashboardOwnerSession({ dataDir: directory });
  const server = createAgentServer({ store, worker, connections, ownerSession });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin + "/#connections");
    await unlockDashboard(page);
    const picker = page.locator("#connection-service");
    const grant = page.locator("#connection-grant");
    const refs = page.locator("#gmail-read-threads");
    const pilot = page.getByRole("link", { name: "Use Gmail MCP pilot in Chat", exact: true });
    const standard = page.getByRole("link", { name: "Use Gmail in Chat", exact: true });
    const select = async (connection, prompt) => {
      await connection.click();
      await page.locator("#prompt").fill(prompt);
    };
    const submitRead = async () => {
      await grant.check();
      const previous = page.url();
      const sent = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
      await page.locator("#composer-submit").click();
      const response = await sent;
      assert.equal(response.status(), 201);
      const proposal = response.request().postDataJSON();
      await page.waitForURL(url => url.href !== previous && !!url.searchParams.get("task"));
      return { taskId: new URL(page.url()).searchParams.get("task"), proposal };
    };

    await select(standard, "Read the standard fixture mailbox");
    await refs.check();
    await grant.check();
    await picker.selectOption("gmail:mcp");
    assert.equal(await grant.isChecked(), false);
    assert.equal(await refs.isChecked(), false);
    assert.equal(await refs.isVisible(), true);
    assert.equal(await picker.locator("option[value='gmail']").textContent(), "Gmail");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const plain = await submitRead();
    assert.deepEqual(plain.proposal.connection, { service: "gmail", source: "mcp", bindingId: pilotBinding });
    await worker.tick();
    await waitState(page, "completed");
    const plainTask = await api(page, `/api/tasks/${plain.taskId}`);
    assert.equal(plainTask.gmailThreads, undefined);
    assert.match(plainTask.result.text, /another page.*current Inbox header.*data protection policy \(2\)/);
    assert.doesNotMatch(JSON.stringify(plainTask), /fixture-private-|fixture-inbox-message|checked-fixture-thread/);
    assert.deepEqual(calls, [{ pageSize: 8, query: "in:inbox", includeTrash: false, view: "THREAD_VIEW_SUMMARY" }]);

    await select(pilot, "Read fixture Gmail with optional reply targets");
    await refs.check();
    const withRefs = await submitRead();
    assert.deepEqual(withRefs.proposal.connection, { service: "gmail", source: "mcp", bindingId: pilotBinding, includeThreadRefs: true });
    await worker.tick();
    await waitState(page, "completed");
    const withRefsPath = `/api/tasks/${withRefs.taskId}`;
    const approved = await api(page, withRefsPath);
    assert.deepEqual(approved.gmailThreads, [{ from: sender, subject: title, date: "2026-12-06T05:00:00.000Z", threadId }]);
    const brief = await api(page, "/api/engagement/morning-brief?projectId=shared&timeZone=UTC");
    assert.ok(brief.sources.find(item => item.source === "gmail").notes.includes("gmail_mcp_read_was_limited"));
    assert.ok(brief.followUps.some(item => item.action === "prepare_reply" && item.threadId === threadId && item.evidence.taskId === withRefs.taskId));
    const shared = await api(page, withRefsPath + "/gmail-reply-access", { deviceId, threadId, to: sender, subject: "Re: Weekly summary", grant: true });
    assert.equal(shared.deviceId, deviceId);
    assert.equal(shared.threadId, threadId);

    const reply = page.locator("#task-gmail-thread-list").getByRole("button", { name: /Prepare reply/ });
    await reply.waitFor();
    await reply.evaluate((button, path) => {
      const original = window.fetch;
      window.fetch = (request, ...args) => String(request) === new URL(path, location.href).href
        ? Promise.resolve(Response.json({ id: path.split("/").at(-1) })) : original(request, ...args);
      try { button.click(); } finally { window.fetch = original; }
    }, withRefsPath);
    await page.locator("#task-error").filter({ hasText: "Refresh this task to review the current Gmail reply targets" }).waitFor();
    assert.equal(await page.locator("#gmail-thread").inputValue(), "");

    await reply.click();
    await page.locator("#gmail-thread[readonly]").waitFor();
    assert.equal(await page.locator("#gmail-thread").inputValue(), threadId);
    await page.locator("#gmail-body").fill("Keep my own draft text when the receipt closes.");
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await page.getByText(/This Gmail reply target is unavailable/).waitFor();
    assert.equal(await page.locator("#gmail-thread").inputValue(), "");
    assert.equal(await page.locator("#gmail-body").inputValue(), "Keep my own draft text when the receipt closes.");
    assert.equal(await page.locator("#gmail-send-grant").isChecked(), false);
    assert.equal(await page.locator("#task-gmail-thread-list").getByRole("button", { name: /Prepare reply/ }).count(), 0);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));

    const reopened = await api(page, withRefsPath);
    assert.equal(reopened.googleMcpReceipt.state, "available");
    const durable = new DatabaseSync(join(directory, "tasks.sqlite"), { readOnly: true });
    assert.ok(!durable.prepare("SELECT result FROM tasks WHERE id=?").get(withRefs.taskId).result.includes(title));
    assert.equal(durable.prepare("SELECT COUNT(*) AS count FROM gmail_reply_access").get().count, 0);
    durable.close();

    await select(pilot, "Read once more after retirement");
    const queued = await submitRead();
    await select(pilot, "Review the selected link");
    await grant.check();
    pilotLinked = false;
    await worker.tick();
    await waitState(page, "blocked");
    await page.getByRole("button", { name: "Refresh connections", exact: true }).click();
    await page.locator("[data-connection-id='gmail:mcp'] .pill").filter({ hasText: "Reconnect required" }).waitFor();
    assert.equal(await picker.inputValue(), "");
    assert.equal(await grant.isChecked(), false);
    assert.equal((await api(page, `/api/tasks/${queued.taskId}`)).reason, "connection_changed");
    assert.equal((await api(page, withRefsPath)).gmailThreads, undefined);
    assert.equal(store.gmailReplyTargets(deviceId).length, 0);
    assert.equal(legacyReads, 0);
    assert.equal(calls.length, 2);
    const after = await api(page, "/api/engagement/morning-brief?projectId=shared&timeZone=UTC");
    assert.ok(after.connectionAttention.some(item => item.service === "gmail:mcp"));
    assert.ok(!after.followUps.some(item => item.threadId === threadId));
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    ownerSession.close();
    store.close();
  }
  await record("gmail-mcp-read-browser", "fixture", {
    source: "Gmail and Gmail MCP had separate choices. The standard choice persisted as an independent route. Switching cleared consent and optional references.",
    receipt: "Only confirmed Inbox headers were displayed in a temporary receipt. The test checked the durable row for absence of the title. The receipt showed further pages, skipped headers, and Google policy omissions.",
    followup: "Only explicit thread ID consent enabled a morning follow-up and separately screened phone reply grant against an independent writer.",
    revoke: "A browser offline event cleared a prepared reply target and review while retaining typed text. A disconnected pilot stopped a queued read, removed its temporary phone reply target, and showed a scoped reconnect alert.",
  });
}

async function driveMcpRead(page) {
  const legacyBinding = "d".repeat(48);
  const pilotBinding = "e".repeat(48);
  const actor = "fixture-owner@example.invalid";
  const subject = "fixture-drive-subject";
  const title = "Fixture's <planning> document";
  const literalPrefix = "Fixture's <planning>";
  let pilotStatus = { status: "google_drive_mcp_setup" };
  const pilotReads = [];
  const legacyReads = [];
  const google = { hasDesignation: () => true,
    status: service => service === "drive" ? { status: "connected", bindingId: legacyBinding } : { status: "google_setup" },
    async read({ service, bindingId, query, authorize }) {
      assert.equal(service, "drive");
      assert.equal(bindingId, legacyBinding);
      authorize();
      legacyReads.push(query);
      return { items: [{ name: "Legacy fixture document", mimeType: "text/plain", modifiedTime: "2026-12-05T08:30:00.000Z" }], truncated: false };
    } };
  const driveMcp = { status: () => pilotStatus, ...createDriveMcpReader({ async prepareRead(bindingId, { authorize }) {
    const check = () => pilotStatus.bindingId === bindingId && authorize() === true;
    assert.equal(check(), true);
    return { actor, subject, token: "fixture-drive-read-token", check };
  }, async fetcher(url, options) {
    if (String(url) === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json({ email: actor, sub: subject, email_verified: true });
    assert.equal(String(url), "https://drivemcp.googleapis.com/mcp/v1self");
    const rpc = JSON.parse(options.body);
    assert.equal(rpc.params.name, "search_files");
    pilotReads.push(rpc.params.arguments);
    const matching = { id: "fixture-private-file-id", title, mimeType: "text/plain", modifiedTime: "2026-12-06T08:30:00Z",
      owner: actor, trashed: false, contentSnippet: "fixture-private-snippet" };
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", structuredContent: {
      files: [matching, { ...matching, title: "Different prefix fixture" }, { ...matching, owner: "foreign@example.invalid" }],
      nextPageToken: "fixture-private-cursor",
    } } });
  } }) };
  const store = createStore(join(directory, "tasks.sqlite"), Date.now, { googleMcpReadStatus: driveMcp.status });
  const project = store.projects.create({ name: "Drive metadata fixture", notes: "Private fixture project notes" });
  const connections = createConnections({ google, driveMcp });
  const worker = createWorker(store, () => assert.fail("Drive metadata reads must stay local."), { connections });
  const ownerSession = createDashboardOwnerSession({ dataDir: directory });
  const server = createAgentServer({ store, worker, connections, ownerSession });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin + "/#connections");
    await unlockDashboard(page);
    const card = page.locator("[data-connection-id='drive:mcp']");
    const picker = page.locator("#connection-service");
    const grant = page.locator("#connection-grant");
    const query = page.locator("#connection-query");
    const pilot = card.getByRole("link", { name: /^Use Drive MCP pilot.* in Chat$/ });
    const standard = page.getByRole("link", { name: "Use Google Drive in Chat", exact: true });
    const refresh = page.getByRole("button", { name: "Refresh connections", exact: true });
    const select = async (connection, prompt, prefix) => {
      await connection.click();
      await page.locator("#prompt").fill(prompt);
      await query.fill(prefix);
    };
    const submitRead = async () => {
      await grant.check();
      const previous = page.url();
      const sent = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
      await page.locator("#composer-submit").click();
      const response = await sent;
      assert.equal(response.status(), 201);
      const proposal = response.request().postDataJSON();
      await page.waitForURL(url => url.href !== previous && !!url.searchParams.get("task"));
      return { taskId: new URL(page.url()).searchParams.get("task"), proposal };
    };

    await card.getByText("Setup instructions", { exact: true }).click();
    await card.getByText("npm run drive:mcp-read-account -- login", { exact: true }).waitFor();
    assert.equal(await pilot.count(), 0);
    assert.equal(await picker.locator("option[value='drive:mcp']").count(), 0);
    pilotStatus = { status: "connected", bindingId: pilotBinding, actor };
    await refresh.click();
    await pilot.waitFor();
    await select(standard, "Read the standard Drive fixture", "Legacy fixture");
    const legacy = await submitRead();
    assert.deepEqual(legacy.proposal.connection, { service: "drive", bindingId: legacyBinding, query: "Legacy fixture" });
    await worker.tick();
    await waitState(page, "completed");
    assert.match((await api(page, "/api/tasks/" + legacy.taskId)).result.text, /Legacy fixture document/);

    await select(standard, "Review exact Drive metadata", literalPrefix);
    await grant.check();
    await picker.selectOption("drive:mcp");
    assert.equal(await grant.isChecked(), false);
    assert.equal(await query.inputValue(), "");
    assert.equal(await query.getAttribute("maxlength"), "100");
    await page.locator("#drive-read-pilot-note").waitFor();
    await query.fill(literalPrefix);
    await page.locator("#composer-project").selectOption(project.id);
    const read = await submitRead();
    assert.deepEqual(read.proposal.connection, { service: "drive", source: "mcp", bindingId: pilotBinding, query: literalPrefix });
    assert.equal(read.proposal.projectProfileId, project.id);
    assert.doesNotMatch(JSON.stringify(read.proposal), /Private fixture project notes/);
    await worker.tick();
    await waitState(page, "completed");
    const task = await api(page, "/api/tasks/" + read.taskId);
    const digest = await api(page, `/api/engagement/digest?projectId=${project.id}`);
    assert.ok(digest.evidence.some(item => item.id === read.taskId));
    assert.doesNotMatch(JSON.stringify(task), /Private fixture project notes/);
    assert.match(task.result.text, /Drive MCP checked one page.*eligible files/);
    assert.match(task.result.text, /Fixture's <planning> document.*text\/plain/);
    assert.match(task.result.text, /another page|more files|remaining pages/i);
    assert.match(task.result.text, /skipped|excluded/i);
    assert.equal(task.result.verified, false);
    assert.doesNotMatch(JSON.stringify(task), /fixture-private-|Different prefix fixture|foreign@example\.invalid/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await select(pilot, "Queue a Drive pilot read before disconnect", literalPrefix);
    const queued = await submitRead();
    await select(pilot, "Keep this draft while the pilot disconnects", literalPrefix);
    await grant.check();
    pilotStatus = { status: "google_drive_mcp_reconnect", reauthorizationBindingId: pilotBinding };
    await worker.tick();
    await waitState(page, "blocked");
    await refresh.click();
    await card.locator(".pill").filter({ hasText: "Reconnect required" }).waitFor();
    assert.equal((await api(page, "/api/tasks/" + queued.taskId)).reason, "connection_changed");
    assert.equal(await picker.inputValue(), "");
    assert.equal(await grant.isChecked(), false);
    assert.equal(await picker.locator("option[value='drive']").textContent(), "Google Drive");
    await page.locator("#morning-brief summary").click();
    const attention = page.locator("#morning-connection-list");
    await attention.getByRole("link", { name: "Reconnect Drive MCP pilot", exact: true }).waitFor();
    assert.equal(await attention.getByRole("link", { name: "Reconnect Google Drive", exact: true }).count(), 0);
    assert.deepEqual(legacyReads, ["Legacy fixture"]);
    assert.deepEqual(pilotReads, [{ query: "owner = 'me' and trashed = false and title contains 'Fixture\\'s <planning>'", pageSize: 20,
      excludeContentSnippets: true }]);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    ownerSession.close();
    store.close();
  }
  await record("drive-mcp-read-browser", "fixture", {
    source: "The Mac showed separate standard Drive and opt-in MCP choices. An unlinked pilot displayed its own setup. Selecting the linked pilot cleared the earlier prefix and consent.",
    scope: "The selected MCP route kept the exact literal prefix, identity binding and optional project ID. Standard Drive kept its original task request and reader.",
    receipt: "The reader used one metadata-only search, hid file IDs, the cursor and snippets, excluded unmatched rows, and rendered partial coverage notes.",
    revoke: "Disconnecting the pilot stopped a queued read, cleared consent, and showed a separate Today reconnect alert without falling back to standard Drive.",
  });
}

async function calendarMcpRead(page) {
  const calendarId = "calendar-fixture@example.invalid";
  const actor = "account-fixture@example.invalid";
  const subject = "fixture-calendar-subject";
  const old = "a".repeat(48);
  let current = "b".repeat(48);
  let restCalls = 0;
  const calls = [];
  const calendar = { status: () => ({ status: "connected", calendarId, bindingId: old }), async read() {
    restCalls++;
    return { events: [], truncated: false };
  } };
  const calendarMcp = { status: () => current ? { status: "connected", calendarId, bindingId: current } : { status: "calendar_mcp_read_reconnect" },
    ...createCalendarMcpReader({ async prepareRead(bindingId, { authorize }) {
      const check = () => {
        if (bindingId !== current || authorize() !== true) throw new CalendarError("calendar_scope");
        return true;
      };
      check();
      return { actor, subject, calendarId, token: "calendar-read-test-only", check };
    }, async fetcher(url, options) {
      const endpoint = String(url);
      if (endpoint === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json({ email: actor, sub: subject, email_verified: true });
      assert.equal(endpoint, "https://calendarmcp.googleapis.com/mcp/v1self");
      const rpc = JSON.parse(options.body);
      assert.equal(rpc.params.name, "list_events");
      calls.push(rpc.params.arguments);
      const anchor = Date.parse(rpc.params.arguments.startTime + "Z");
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", structuredContent: { accessRole: "owner",
        nextPageToken: "fixture-private-page", events: [{ id: "fixture-private-id", summary: "<fixture> Calendar MCP meeting",
          description: "fixture-private-description", start: { dateTime: new Date(anchor + 3600_000).toISOString() },
          end: { dateTime: new Date(anchor + 5400_000).toISOString() } }] } } });
    } }) };
  const store = createStore(join(directory, "tasks.sqlite"), Date.now, { googleMcpReadStatus: calendarMcp.status });
  const worker = createWorker(store, () => assert.fail("Calendar reads must not use a model."), { calendar, calendarMcp });
  const connections = createConnections({ calendar });
  const ownerSession = createDashboardOwnerSession({ dataDir: directory });
  const server = createAgentServer({ store, worker, calendar, calendarMcp, connections, ownerSession });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await unlockDashboard(page);
    await page.locator("#task-mode").selectOption("calendar");
    const picker = page.getByLabel("Calendar connection", { exact: true });
    await picker.locator('option[value="mcp"]').waitFor({ state: "attached" });
    assert.equal(await picker.inputValue(), "rest");
    const grant = page.locator("#calendar-grant");
    await page.locator("#calendar-start").fill("2027-01-07T09:00");
    await page.locator("#calendar-end").fill("2027-01-07T14:00");
    await page.locator("#prompt").fill("Read the approved Calendar window");
    await grant.check();
    await picker.selectOption("mcp");
    assert.equal(await grant.isChecked(), false);
    await page.locator("#calendar-mcp-pilot").filter({ hasText: "can omit occurrences" }).waitFor();
    assert.match(await page.locator("#calendar-read-scope").innerText(), /example\.invalid · \d{4}.*Z to .*Z \(UTC, end exclusive\)/);
    await grant.check();
    await page.locator("#calendar-end").fill("2027-01-07T15:00");
    assert.equal(await grant.isChecked(), false);
    assert.deepEqual(calls, []);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    const approve = async () => {
      await grant.check();
      const response = page.waitForResponse(result => result.url().endsWith("/api/tasks") && result.request().method() === "POST");
      const previous = page.url();
      await page.getByRole("button", { name: "Send task", exact: true }).click();
      const submitted = await response;
      assert.equal(submitted.status(), 201);
      const proposal = submitted.request().postDataJSON();
      await page.waitForURL(url => url.href !== previous && !!url.searchParams.get("task"));
      return { taskId: new URL(page.url()).searchParams.get("task"), proposal };
    };
    const pending = await approve();
    assert.equal(pending.proposal.calendar.bindingId, current);
    assert.equal(pending.proposal.calendar.source, "mcp");
    const denied = await dashboardRequest(page, "/api/tasks",
      { ...pending.proposal, calendar: { ...pending.proposal.calendar, source: "rest" } });
    assert.equal(denied.status, 409);
    await page.locator("#task-mode").selectOption("calendar");
    await picker.selectOption("mcp");
    await page.locator("#calendar-start").fill("2027-01-07T09:00");
    await page.locator("#calendar-end").fill("2027-01-07T15:00");
    current = null;
    await worker.tick();
    await waitState(page, "blocked");
    assert.deepEqual(calls, []);
    assert.equal(restCalls, 0);
    await page.getByRole("button", { name: "Refresh calendar connections" }).click();
    await page.locator("#calendar-status").filter({ hasText: "selected Calendar MCP connection is unavailable" }).waitFor();
    assert.equal(await picker.inputValue(), "mcp");
    assert.equal(await grant.isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Send task", exact: true }).isVisible(), false);

    current = "c".repeat(48);
    await page.getByRole("button", { name: "Refresh calendar connections" }).click();
    await page.locator("#calendar-mcp-pilot").filter({ hasText: "can omit occurrences" }).waitFor();
    assert.equal(await grant.isChecked(), false);
    await page.locator("#prompt").fill("Read with the replacement Calendar MCP connection");
    const saved = await approve();
    assert.equal(saved.proposal.calendar.bindingId, current);
    await worker.tick();
    await waitState(page, "completed");
    const { result } = store.detail(saved.taskId);
    assert.equal(result.verified, false);
    assert.match(result.text, /<fixture> Calendar MCP meeting/);
    assert.match(result.text, /Google reported more results.*omit occurrences/);
    assert.doesNotMatch(JSON.stringify(result), /fixture-private-/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].calendarId, calendarId);
    assert.equal(calls[0].timeZone, "UTC");
    assert.equal(calls[0].startTime, saved.proposal.calendar.timeMin.slice(0, 19));
    assert.equal(calls[0].endTime, saved.proposal.calendar.timeMax.slice(0, 19));
    const brief = await api(page, "/api/engagement/morning-brief?projectId=shared&timeZone=UTC");
    const calendarBrief = brief.sources.find(item => item.source === "calendar");
    assert.equal(calendarBrief.evidence.taskId, saved.taskId);
    assert.equal(calendarBrief.status, "partial");
    assert.ok(calendarBrief.notes.includes("calendar_recurrence_not_expanded"));

    await page.locator("#task-mode").selectOption("calendar");
    await picker.locator('option[value="mcp"]').waitFor({ state: "attached" });
    assert.equal(await picker.inputValue(), "rest");
    await page.locator("#calendar-start").fill("2027-01-07T09:00");
    await page.locator("#calendar-end").fill("2027-01-07T15:00");
    await page.locator("#prompt").fill("Read with the standard Calendar connection");
    const legacy = await approve();
    assert.equal(legacy.proposal.calendar.source, undefined);
    assert.equal(legacy.proposal.calendar.bindingId, old);
    await worker.tick();
    assert.equal(store.detail(legacy.taskId).state, "completed");
    assert.equal(restCalls, 1);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    ownerSession.close();
    store.close();
  }
  await record("calendar-mcp-read-browser", "fixture", {
    source: "The dashboard kept the standard Calendar default and accepted a separately chosen MCP binding. The existing Calendar route still completed an ordinary read.",
    approval: "Changing the source or end time cleared approval. The visible UTC window matched the exact scoped MCP provider call.",
    receipt: "One page produced only checked titles and times in the stored receipt. Extra pages and possible missing recurring occurrences were disclosed.",
    revoke: "Removing the selected link after approval prevented dispatch. The composer did not select the legacy source on refresh. Relinking required fresh consent.",
  });
}

async function slackChannelPicker(page) {
  const teams = [
    { token: "xox" + "p-fixture-first-123456", id: "T11111111", user: "U11111111", host: "first-fixture.slack.com" },
    { token: "xox" + "p-fixture-second-123456", id: "T22222222", user: "U22222222", host: "second-fixture.slack.com" },
  ];
  const publicChannel = { id: "C11111111", name: "fixture-public", team: teams[0], is_private: false };
  const privateChannel = { id: "G11111111", name: "fixture-private", team: teams[0], is_private: true };
  const otherChannel = { id: "C22222222", name: "other-workspace", team: teams[1], is_private: false };
  const channels = [publicChannel, privateChannel, otherChannel];
  const providerView = ({ id, name, team, is_private }) => ({ id, name, context_team_id: team.id, is_channel: !is_private,
    is_group: is_private, is_private, is_im: false, is_mpim: false, is_archived: false, is_member: true });
  const cursor = "c2Vjb25kLXBhZ2U=";
  const alternateCursor = "dGhpcmQtcGFnZQ==";
  const requests = [];
  let cycle = false;
  let beforeDirectory;
  let releaseDirectory;
  const slack = createSlackReader({ dataDir: directory, async fetcher(url, options) {
    const team = teams.find(item => options.headers.Authorization === `Bearer ${item.token}`);
    assert.ok(team, "Slack transport selected the saved fixture binding.");
    const method = url.pathname.split("/").at(-1);
    const pageCursor = url.searchParams.get("cursor");
    const channelId = url.searchParams.get("channel");
    requests.push({ team, method, cursor: pageCursor, channelId });
    let result;
    if (method === "auth.test") result = { team_id: team.id, user_id: team.user, url: `https://${team.host}/` };
    else if (method === "conversations.list") {
      if (beforeDirectory && team === teams[0]) {
        beforeDirectory();
        beforeDirectory = null;
        await new Promise(resolve => { releaseDirectory = resolve; });
      }
      const entries = team === teams[1] ? [otherChannel] : pageCursor ? [privateChannel] : [publicChannel];
      const next = team === teams[1] ? "" : !pageCursor || (cycle && pageCursor === alternateCursor) ? cursor
        : cycle ? alternateCursor : "";
      result = { channels: entries.map(providerView), response_metadata: { next_cursor: next } };
    } else if (method === "conversations.info") {
      const selected = channels.find(item => item.id === channelId && item.team === team);
      assert.ok(selected, "A channel detail read must use the selected account.");
      result = { channel: providerView(selected) };
    } else {
      assert.equal(method, "conversations.history");
      assert.equal(channelId, privateChannel.id);
      assert.equal(team, privateChannel.team);
      result = { messages: [] };
    }
    return Response.json({ ok: true, ...result }, { headers: { "X-OAuth-Scopes": "identify,channels:read,channels:history,groups:read,groups:history" } });
  } });
  const [first, second] = await Promise.all(teams.map(({ token, host }) => slack.connectWorkspace({ token, workspaceLabel: host })));
  requests.length = 0;
  const store = createStore(join(directory, "tasks.sqlite"));
  const connections = createConnections({ slack });
  const worker = createWorker(store, () => assert.fail("The picker and approved Slack read do not use a model."), { dataDir: directory, connections });
  const ownerSession = createDashboardOwnerSession({ dataDir: directory });
  const server = createAgentServer({ store, worker, connections, dataDir: directory, ownerSession });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await unlockDashboard(page);
    await page.locator("#task-mode").selectOption("connection");
    const service = page.locator("#connection-service");
    const find = page.locator("#slack-channel-find");
    const more = page.locator("#slack-channel-more");
    const result = page.locator("#slack-channel-results");
    const query = page.locator("#connection-query");
    const grant = page.locator("#connection-grant");
    await service.selectOption(`slack:${first.bindingId}`);
    assert.deepEqual(requests, [], "Selecting a workspace alone must not fetch Slack metadata.");
    await find.click();
    await result.getByText("#fixture-public", { exact: false }).waitFor();
    await result.locator(`button[data-channel-id="${publicChannel.id}"]`).click();
    assert.equal(await query.inputValue(), publicChannel.id);
    await grant.check();
    await find.click();
    await more.click();
    await result.locator(`button[data-channel-id="${privateChannel.id}"]`).click();
    assert.equal(await query.inputValue(), privateChannel.id);
    assert.equal(await grant.isChecked(), false, "Choosing another channel clears exact read approval.");
    assert.equal(requests.some(row => row.method === "conversations.history"), false);
    assert.deepEqual(requests.filter(row => row.method === "conversations.list").map(row => [row.team.id, row.cursor]),
      [[teams[0].id, null], [teams[0].id, null], [teams[0].id, cursor]]);

    cycle = true;
    await find.click();
    await more.click();
    await more.click();
    await page.locator("#slack-channel-status").filter({ hasText: "Slack repeated a directory page" }).waitFor();
    assert.equal(await more.isVisible(), false);
    assert.equal(await result.locator("button").count(), 2);
    cycle = false;

    const started = new Promise(resolve => { beforeDirectory = resolve; });
    await find.click();
    await started;
    await service.selectOption(`slack:${second.bindingId}`);
    releaseDirectory();
    await find.click();
    await result.getByText("#other-workspace", { exact: false }).waitFor();
    assert.equal(await result.locator("button").count(), 1);
    assert.equal(await query.inputValue(), "");
    await service.selectOption(`slack:${first.bindingId}`);
    await query.fill(privateChannel.id);
    await page.locator("#connection-start").fill("2026-12-04T10:00");
    await page.locator("#connection-end").fill("2026-12-04T11:00");
    await grant.check();
    const taskRequest = page.waitForRequest(request => request.url().endsWith("/api/tasks") && request.method() === "POST");
    await submit(page, "Read the selected fixture channel");
    const { connection } = (await taskRequest).postDataJSON();
    assert.equal(connection.bindingId, first.bindingId);
    assert.equal(connection.query, privateChannel.id);
    assert.equal(Date.parse(connection.timeMax) - Date.parse(connection.timeMin), 60 * 60_000);
    await worker.tick();
    await waitState(page, "completed");
    assert.equal(requests.filter(row => row.method === "conversations.history").length, 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally {
    releaseDirectory?.();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    ownerSession.close();
    worker.shutdown();
    store.close();
  }
  await record("slack-channel-directory-browser", "fixture", {
    directory: "The Mac explicitly loaded and paged channel metadata from the selected linked Slack user workspace. Loading names made no history request.",
    isolation: "Switching workspaces cleared the old choice and ignored a delayed result. The second workspace showed only its own channel.",
    approval: "Selecting a different channel cleared prior read consent. The manual input remained available, and the checked task read only the newly approved channel and date window.",
  });
}

async function connections(page) {
  const nav = page.getByRole("navigation", { name: "Dashboard sections" });
  assert.deepEqual(await nav.getByRole("link").allTextContents(), ["New command", "Tasks", "Inbox", "Plugins", "Settings"]);
  assert.equal(await page.getByRole("button", { name: "Open menu" }).isVisible(), false, "a wide window keeps the sidebar open");
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Skip to main content");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.id), "main");
  const pluginsLink = nav.getByRole("link", { name: "Plugins" });
  await pluginsLink.focus();
  await pluginsLink.press("Enter");
  await nav.locator('a[href="#plugins"][aria-current="page"]').waitFor();
  await page.getByRole("link", { name: "Phone pairing, models and Mac access" }).click();
  await page.getByRole("heading", { name: "Connections", exact: true }).waitFor();
  for (const service of ["ChatGPT Business", "Gmail", "Gmail MCP pilot", "Google Contacts", "Google Calendar", "Google Drive", "Drive MCP pilot", "Slack", "GitHub"]) {
    await page.locator("#connection-cards").getByRole("heading", { name: service, exact: true }).waitFor();
  }
  assert.equal(await page.locator("#connection-cards .pill").filter({ hasText: "Setup required" }).count(), 8);
  assert.equal(await page.locator("#connection-cards").getByRole("link", { name: /^Use .* in Chat$/ }).count(), 0);
  const googleDrive = page.locator("#connection-cards li").filter({ has: page.getByRole("heading", { name: "Google Drive" }) });
  await googleDrive.getByText("Setup instructions", { exact: true }).click();
  await googleDrive.getByText("npm run google:account -- drive login", { exact: true }).waitFor();
  const github = page.locator("#connection-cards li").filter({ has: page.getByRole("heading", { name: "GitHub", exact: true }) });
  await github.getByText("Setup instructions", { exact: true }).click();
  await github.getByText("npm run github:account -- connect-all", { exact: true }).waitFor();
  assert.equal(await github.getByRole("link", { name: "Open GitHub’s fine-grained token setup" }).getAttribute("href"),
    "https://github.com/settings/personal-access-tokens/new");

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const { connections: rows } = await api(page, "/api/connections");
  let bindingId = randomUUID();
  const gmailBinding = randomUUID();
  const githubBinding = randomUUID();
  const slackBindings = [randomUUID(), randomUUID()];
  let blockedRefresh;
  await page.route("**/api/connections", async route => {
    if (blockedRefresh) await blockedRefresh;
    const connections = rows.flatMap(row => {
      if (row.readSource === "mcp") return [row];
      const connected = { ...row, state: "connected", stateLabel: "Linked on Mac" };
      if (row.id === "slack") {
        return slackBindings.map((id, index) => ({ ...connected, bindingId: id, connectionKey: `slack:${id}`,
          target: `workspace-${index + 1}.slack.com`, requiresQuery: true, queryLabel: "Slack channel link or ID", queryMaxLength: 240 }));
      }
      if (row.id === "github") return [{ ...connected, bindingId: githubBinding, target: "fixture-owner repositories",
        requiresQuery: true, reviewsEnabled: true, queryLabel: "Repository (owner/name)", queryMaxLength: 140 }];
      return [["drive", "gmail"].includes(row.id) ? { ...connected, bindingId: row.id === "drive" ? bindingId : gmailBinding } : row];
    });
    await route.fulfill({ json: { connections } });
  });
  await page.getByRole("button", { name: "Refresh connections" }).click();
  await page.getByRole("link", { name: "Use Slack (workspace-2.slack.com) in Chat" }).click();
  assert.equal(await page.locator("#connection-service").inputValue(), `slack:${slackBindings[1]}`);
  await page.getByLabel("Slack channel link or ID").fill("https://workspace-2.slack.com/archives/CHAN123");
  await page.locator("#connection-start").fill("2026-12-03T00:00");
  await page.locator("#connection-end").fill("2026-12-04T00:00");
  const grant = page.getByRole("checkbox", { name: "Allow this scoped read and save the result locally" });
  await grant.check();
  await page.locator("#connection-service").selectOption(`slack:${slackBindings[0]}`);
  assert.equal(await grant.isChecked(), false);
  assert.equal(await page.locator("#connection-query").inputValue(), "");
  await page.locator("#connection-service").selectOption("github");
  await page.getByLabel("Repository (owner/name)").fill("fixture-owner/repository");
  assert.equal(await page.locator("#connection-range").isVisible(), false);
  await grant.check();
  await page.locator("#github-read-reviews").check();
  assert.equal(await grant.isChecked(), false);
  await page.locator("#connection-scope").getByText("Direct pull request review requests", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Open menu" }).click();
  await nav.getByRole("link", { name: "Plugins" }).click();
  await page.getByRole("link", { name: "Phone pairing, models and Mac access" }).click();
  await page.getByRole("link", { name: "Use Google Drive in Chat" }).click();
  await page.locator("#connection-query").waitFor();
  assert.equal(await page.locator("#connection-service").inputValue(), "drive");
  assert.equal(await page.locator("#runner").inputValue(), "local");
  assert.equal(await page.locator("#allow-external").isVisible(), false);
  await page.locator("#prompt").fill("Find a fixture document");
  await page.locator("#connection-query").fill("Fixture");
  assert.equal(await grant.isChecked(), false);
  await grant.check();
  await page.locator("#connection-query").fill("Updated prefix");
  assert.equal(await grant.isChecked(), false);
  await grant.check();

  // A refresh that began with Drive selected cannot replace a Gmail decision made while it was in flight.
  await page.waitForFunction(() => !document.querySelector("#refresh-connections").disabled);
  let releaseRefresh;
  blockedRefresh = new Promise(resolve => { releaseRefresh = resolve; });
  const refreshRequest = page.waitForRequest(request => request.url().endsWith("/api/connections"));
  await page.getByRole("button", { name: "Refresh connections" }).click();
  await refreshRequest;
  await page.locator("#connection-service").selectOption("gmail");
  assert.equal(await grant.isChecked(), false);
  await grant.check();
  releaseRefresh();
  blockedRefresh = null;
  await page.waitForFunction(() => !document.querySelector("#refresh-connections").disabled);
  assert.equal(await page.locator("#connection-service").inputValue(), "gmail");
  assert.equal(await grant.isChecked(), true);

  await page.locator("#connection-service").selectOption("drive");
  await page.locator("#connection-query").fill("Updated prefix");
  await grant.check();
  bindingId = randomUUID();
  await page.getByRole("button", { name: "Refresh connections" }).click();
  await page.waitForFunction(() => !document.querySelector("#connection-grant").checked);
  assert.equal(await page.locator("#connection-service").inputValue(), "drive");
  await grant.check();
  const posted = page.waitForRequest(request => request.url().endsWith("/api/tasks") && request.method() === "POST");
  await page.getByRole("button", { name: "Send task" }).click();
  const body = (await posted).postDataJSON();
  assert.equal(body.mode, "connection");
  assert.equal(body.runner, "local");
  assert.equal(body.grant, true);
  assert.equal(body.allowExternal, false);
  assert.deepEqual(body.connection, { service: "drive", bindingId, query: "Updated prefix" });
  await page.locator("#composer-error").filter({ hasText: /Reload Connections/ }).waitFor();
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);

  const sender = { bindingId: "e".repeat(48), workspaceLabel: "workspace-2.slack.com", userId: "U123456" };
  const postWriters = [
    { bindingId: "a".repeat(48), workspaceLabel: sender.workspaceLabel, userId: "U234567", channelPost: true },
    { bindingId: "b".repeat(48), workspaceLabel: "workspace-3.slack.com", userId: "U345678", channelPost: true },
  ];
  const externalActions = "**/api/external-actions";
  await page.route(externalActions, route => route.request().method() === "GET"
    ? route.fulfill({ json: { destinations: [sender, ...postWriters] } }) : route.continue());
  await page.locator("#task-mode").selectOption("external-action");
  const writer = page.getByLabel("Workspace and sender");
  await writer.selectOption(sender.bindingId);
  const threadLink = "https://workspace-2.slack.com/archives/C123456/p1740000000000000";
  await page.getByLabel("Parent message link").fill(threadLink);
  await page.getByLabel("Final reply").fill("Before correction");
  const sendGrant = page.getByRole("checkbox", { name: "Send this exact reply from the selected Slack account" });
  await sendGrant.check();
  await page.getByLabel("Final reply").fill("Fixture reply\nPreserve this line.");
  assert.equal(await sendGrant.isChecked(), false);
  await sendGrant.check();
  const writeRequest = page.waitForRequest(request => request.url().endsWith("/api/tasks") && request.method() === "POST");
  await page.getByRole("button", { name: "Send task" }).click();
  const writeBody = (await writeRequest).postDataJSON();
  assert.deepEqual(writeBody.action, { operation: "slack.reply", bindingId: sender.bindingId, threadLink, text: "Fixture reply\nPreserve this line." });
  assert.equal(writeBody.grant, true);
  assert.equal(writeBody.allowExternal, false);
  assert.match(writeBody.requestId, /^[a-f0-9-]{36}$/);
  await page.locator("#composer-error").filter({ hasText: /Link Slack reply access/ }).waitFor();
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);

  await sendGrant.check();
  await page.getByLabel("Message type").selectOption("slack.post");
  const postGrant = page.getByRole("checkbox", { name: "Post this exact text in the public channel from the selected Slack account" });
  const postChannel = page.getByLabel("Public channel link");
  const postMessage = page.getByLabel("Final post");
  await page.locator("#slack-write-status").filter({ hasText: /People in this workspace can see this public post/ }).waitFor();
  assert.equal(await postGrant.isChecked(), false);
  assert.equal(await postChannel.inputValue(), "");
  assert.deepEqual(await writer.locator("option").evaluateAll(options => options.map(option => option.value)),
    ["", ...postWriters.map(option => option.bindingId)]);
  const [postSender, otherSender] = postWriters;
  await writer.selectOption(otherSender.bindingId);
  await postGrant.check();
  await writer.selectOption(postSender.bindingId);
  assert.equal(await postGrant.isChecked(), false);
  assert.equal(await writer.locator("option:checked").textContent(), `${postSender.workspaceLabel} · ${postSender.userId}`);
  const channelLink = `https://${postSender.workspaceLabel}/archives/C123456`;
  await postChannel.fill(`https://${postSender.workspaceLabel}/archives/C234567`);
  await postGrant.check();
  await postChannel.fill(channelLink);
  assert.equal(await postGrant.isChecked(), false);
  const postText = "Fixture channel post\nKeep <this & that> literal.";
  await postGrant.check();
  await postMessage.fill(postText);
  assert.equal(await postGrant.isChecked(), false);
  assert.equal(await page.evaluate(() => innerWidth === 390 && document.documentElement.scrollWidth <= innerWidth), true);
  await postGrant.check();
  const postResponse = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Send task" }).click();
  const deniedPost = await postResponse;
  const postBody = deniedPost.request().postDataJSON();
  assert.deepEqual(postBody.action, { operation: "slack.post", bindingId: postSender.bindingId,
    userId: postSender.userId, channelLink, text: postText });
  assert.equal(postBody.mode, "external-action");
  assert.equal(postBody.runner, "local");
  assert.equal(postBody.allowExternal, false);
  assert.equal(postBody.grant, true);
  assert.match(postBody.requestId, /^[a-f0-9-]{36}$/);
  assert.notEqual(postBody.requestId, writeBody.requestId);
  assert.equal(deniedPost.status(), 409);
  await page.locator("#composer-error").filter({ hasText: /Link Slack channel-post access/ }).waitFor();
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);

  const dmSender = { bindingId: "8".repeat(48), workspaceLabel: "fixture.slack.com", userId: "U123456", dm: true };
  await page.route("**/api/external-actions", route => route.fulfill({ json: { destinations: [sender, dmSender] } }));
  await page.getByLabel("Message type").selectOption("slack.dm");
  await writer.selectOption(dmSender.bindingId);
  assert.deepEqual(await writer.locator("option").evaluateAll(options => options.map(option => option.value)), ["", dmSender.bindingId]);
  const directLink = "https://app.slack.com/client/T123456/D123456";
  await page.locator("#slack-thread").fill(directLink);
  await page.locator("#slack-recipient").fill("U234567");
  await page.locator("#slack-reply").fill("Exact direct message.");
  await page.locator("#slack-send-grant").check();
  await page.locator("#slack-recipient").fill("U345678");
  assert.equal(await page.locator("#slack-send-grant").isChecked(), false);
  await page.locator("#slack-send-grant").check();
  const dmResponse = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Send task" }).click();
  const deniedDm = await dmResponse;
  assert.deepEqual(deniedDm.request().postDataJSON().action, { operation: "slack.dm", bindingId: dmSender.bindingId,
    userId: dmSender.userId, recipientId: "U345678", channelLink: directLink, text: "Exact direct message." });
  assert.equal(deniedDm.status(), 409);
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);

  const email = { status: "connected", bindingId: "9".repeat(48), actor: "fixture@example.invalid" };
  await page.route("**/api/external-actions", route => route.fulfill({ json: { destinations: [], gmail: email } }));
  await page.locator("#task-mode").selectOption("connection");
  await page.locator("#connection-service").selectOption("gmail");
  await grant.check();
  await page.locator("#gmail-read-threads").check();
  assert.equal(await grant.isChecked(), false);
  await page.locator("#connection-scope").getByText("Gmail thread IDs", { exact: false }).waitFor();
  await page.locator("#task-mode").selectOption("gmail-action");
  await page.getByText(`Sending from ${email.actor}.`, { exact: false }).waitFor();
  await page.locator("#gmail-to").fill("recipient@example.invalid");
  await page.locator("#gmail-bcc").fill("archive@example.invalid");
  await page.locator("#gmail-subject").fill("Fixture Gmail subject");
  await page.locator("#gmail-thread").fill("fixture-thread");
  await page.locator("#gmail-body").fill("First draft");
  const emailGrant = page.locator("#gmail-send-grant");
  await emailGrant.check();
  const bodyText = "Final fixture message.\nKeep this second line.";
  await page.locator("#gmail-body").fill(bodyText);
  assert.equal(await emailGrant.isChecked(), false);
  await emailGrant.check();
  const file = { name: "report.txt", mimeType: "text/plain", buffer: Buffer.from("Exact browser attachment fixture.\n") };
  await page.locator("#gmail-attachments").setInputFiles(file);
  const fileDigest = createHash("sha256").update(file.buffer).digest("hex");
  await page.locator("#gmail-attachment-list").getByText(fileDigest, { exact: false }).waitFor();
  assert.equal(await emailGrant.isChecked(), false);
  await emailGrant.check();
  const emailResponse = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Send task" }).click();
  const deniedEmail = await emailResponse;
  const emailBody = deniedEmail.request().postDataJSON();
  assert.deepEqual(emailBody.action, { operation: "gmail.send", bindingId: email.bindingId, actor: email.actor, to: ["recipient@example.invalid"],
    cc: [], bcc: ["archive@example.invalid"], subject: "Fixture Gmail subject", body: bodyText, replyThreadId: "fixture-thread",
    attachments: [{ filename: file.name, mimeType: file.mimeType, content: file.buffer.toString("base64") }] });
  assert.equal(emailBody.mode, "external-action");
  assert.equal(emailBody.runner, "local");
  assert.equal(emailBody.grant, true);
  assert.equal(deniedEmail.status(), 409);
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);

  const gmailTask = randomUUID();
  const reference = randomUUID();
  await page.route(`**/api/tasks/${gmailTask}`, route => route.fulfill({ json: { id: gmailTask, source: "direct", mode: "external-action", runner: "local",
    title: "Reply in Gmail", state: "blocked", reason: "provider_approval_required", action: { ...emailBody.action,
      attachments: [{ filename: file.name, mimeType: file.mimeType, size: file.buffer.length, sha256: fileDigest }] }, actionDispatched: true,
    providerApproval: { id: reference, question: "Gmail fixture requires review", details: "Review the exact approved message.", choices: ["ALLOW_ONCE", "DENY_ONCE"] } } }));
  await page.goto(origin + `/?task=${gmailTask}#task-detail`);
  await page.getByRole("heading", { name: "Gmail fixture requires review" }).waitFor();
  await page.getByText("archive@example.invalid", { exact: true }).waitFor();
  const decisionResponse = page.waitForResponse(response => response.url().endsWith("/provider-approval") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Deny this Gmail send" }).click();
  const staleDecision = await decisionResponse;
  assert.deepEqual(staleDecision.request().postDataJSON(), { reference, decision: "DENY_ONCE" });
  assert.equal(staleDecision.status(), 409);

  const readTask = randomUUID();
  await page.route(`**/api/tasks/${readTask}`, route => route.fulfill({ json: { id: readTask, source: "direct", mode: "connection", runner: "local",
    title: "Read Gmail thread targets", state: "completed", gmailThreads: [{ threadId: "selected-thread", subject: "Saved fixture subject",
      from: "untrusted@example.invalid", date: "Fixture date" }] } }));
  await page.goto(origin + `/?task=${readTask}#task-detail`);
  await page.getByRole("button", { name: "Prepare reply to Saved fixture subject" }).click();
  await page.waitForFunction(() => document.querySelector("#gmail-thread").value === "selected-thread");
  assert.equal(await page.locator("#gmail-to").inputValue(), "");
  assert.equal(await page.locator("#gmail-send-grant").isChecked(), false);

  const calendar = { status: "connected", bindingId: "6".repeat(48), actor: "fixture-calendar@example.invalid", calendarId: "fixture-calendar@example.invalid" };
  await page.route("**/api/external-actions", route => route.fulfill({ json: { destinations: [], calendar } }));
  await page.locator("#task-mode").selectOption("calendar-create");
  await page.locator("#calendar-write-status").getByText(calendar.actor, { exact: false }).waitFor();
  await page.locator("#calendar-create-title").fill("Calendar composer fixture");
  await page.locator("#calendar-create-all-day").check();
  await page.locator("#calendar-create-start").fill("2027-01-05");
  await page.locator("#calendar-create-end").fill("2027-01-06");
  await page.locator("#calendar-create-zone").fill("America/Los_Angeles");
  await page.locator("#calendar-create-guests").fill("guest@example.invalid");
  await page.locator("#calendar-create-reminder").selectOption("popup");
  await page.locator("#calendar-create-minutes").fill("30");
  const calendarGrant = page.locator("#calendar-create-grant");
  await calendarGrant.check();
  await page.locator("#calendar-create-notify").selectOption("ALL");
  assert.equal(await calendarGrant.isChecked(), false);
  await calendarGrant.check();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const calendarResponse = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Send task" }).click();
  const deniedCalendar = await calendarResponse;
  const calendarBody = deniedCalendar.request().postDataJSON();
  assert.deepEqual(calendarBody.action, { operation: "calendar.create", bindingId: calendar.bindingId, actor: calendar.actor, calendarId: calendar.calendarId,
    summary: "Calendar composer fixture", start: "2027-01-05", end: "2027-01-06", timeZone: "America/Los_Angeles", allDay: true,
    attendees: ["guest@example.invalid"], notificationLevel: "ALL", useDefaultReminders: false, overrideReminders: [{ method: "popup", minutes: 30 }] });
  assert.equal(calendarBody.runner, "local");
  assert.equal(calendarBody.grant, true);
  assert.equal(deniedCalendar.status(), 409);
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);
  await record("connections-browser", "fixture", {
    keyboard: "Skip link moved focus to main and Enter selected Connections.",
    reflow: "Dashboard fits a 390-pixel viewport.",
    setup: "Six unlinked provider cards showed their scope and setup status. Drive and GitHub instructions were visible on demand.",
    consent: "The fixture required fresh approval after a scope change, preserved the current Gmail selection during a delayed refresh, and cleared the Drive grant after relinking.",
    "workspace-and-repository": "The dashboard kept the two Slack workspace selections distinct, reset consent on switching workspaces, and showed an exact repository input for account-wide GitHub access.",
    "github-review-scope": "A separate GitHub read choice described direct pull request review requests and reset the existing repository approval before adding that scope.",
    "exact-read": "The browser sent the exact locally approved read with cloud sharing off. The real server rejected the unbound fixture identity and queued zero tasks.",
    "slack-reply": "The Mac composer required renewed consent after editing the final text, retained the exact thread and actor, and the real server denied an unbound write identity.",
    "slack-post": "At 390 pixels, the Mac composer showed only post-capable writers and cleared consent after operation, sender, channel, or text changes. The exact approved sender, channel link, and message reached the real server, which denied the unbound fixture and queued zero tasks.",
    "slack-dm": "The Mac showed only DM-enabled writers, cleared approval after an exact recipient change, and submitted the specified existing conversation and literal text. The real server denied the unbound fixture.",
    "gmail-send": "The composer reset approval after edits and attachment selection and submitted exact recipients, subject, body, thread, and reviewed attachment bytes. The real server denied the unbound send. A synthetic task showed a separately reviewed provider decision, which the server rejected without a matching live prompt.",
    "gmail-reply-target": "The Gmail read composer required new review for thread IDs. A saved receipt prefilled only the chosen thread and left recipients and send approval open for the owner.",
    "calendar-create": "The Calendar composer reset approval after changing notifications and submitted one exact private event with its date range, time zone, guest and reminder. The real server denied the unbound fixture.",
  });
}

async function githubBranch(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#task-mode").selectOption("github-branch");
  assert.deepEqual((await api(page, "/api/external-actions")).github, { status: "setup" });
  await page.locator("#github-branch-status").filter({ hasText: "Link the repository-scoped GitHub App" }).waitFor();
  assert.equal(await page.locator("#github-review-branch").isDisabled(), true);
  assert.equal((await dashboardRequest(page, "/api/github/branch-review", {})).status, 409);

  const request = { repository: { path: "/usr/local/fixture-secret-path", dev: "1", ino: "2", gitDev: "3", gitIno: "4", objectDev: "5", objectIno: "6" },
    owner: "example-owner", repo: "example-repo", issueNumber: 11, base: "main", baseSha: "a".repeat(40), head: "local/issue-11", headSha: "b".repeat(40),
    title: "Issue 11 fixture", body: "A fixture body", checks: [{ path: "report.txt", kind: "contains", expected: "<script>literal</script>" }] };
  const branch = "reviewed/issue-11";
  const patch = "diff --git a/report.txt b/report.txt\n--- a/report.txt\n+++ b/report.txt\n@@ -1 +1 @@\n-Previous\n+<script>literal</script>\n";
  const action = { operation: "github.publishBranch", approvalId: "c".repeat(48), reviewSha256: "d".repeat(64) };
  const target = { owner: "example-owner", repo: "example-repo", repositoryId: 4_000_000_000, visibility: "private",
    actor: { type: "github-app", appId: 123, appSlug: "fixture-app", installationId: 456 }, base: request.base, baseSha: request.baseSha, headSha: request.headSha, branch };
  const review = { ...target, issueNumber: request.issueNumber, title: request.title, body: request.body, head: request.head,
    patch, patchSha256: createHash("sha256").update(patch).digest("hex"), files: ["report.txt"], checks: [
      { path: "report.txt", kind: "contains", name: "Exact text is present", commit: request.headSha, passed: true },
    ] };
  const taskId = randomUUID();
  const repoUrl = `https://github.com/${target.owner}/${target.repo}`;
  const receipt = { provider: "github", owner: target.owner, repo: target.repo, repositoryId: target.repositoryId, actor: target.actor, ref: `refs/heads/${branch}`,
    sha: target.headSha, url: `${repoUrl}/tree/${branch}`, commitUrl: `${repoUrl}/commit/${target.headSha}`, reviewedCompareUrl: `${repoUrl}/compare/${target.baseSha}...${target.headSha}` };
  let alteredReceipt = false;
  let needsReadback = false;
  let branchChecked = false;
  let reviewCount = 0;
  const submits = [];
  const checkCalls = [];
  await page.route("**/api/external-actions", route => route.fulfill({ json: { destinations: [], github: { status: "connected" } } }));
  await page.route("**/api/github/branch-review", route => {
    assert.deepEqual(route.request().postDataJSON(), { reviewRequest: request, branch });
    const value = reviewCount++ === 0 ? { ...review, branch: "different-branch" } : reviewCount === 2 ? { ...review, patch: patch + "extra" } : review;
    return route.fulfill({ json: { action, review: value } });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    const send = route.request().postDataJSON();
    submits.push(send);
    if (submits.length === 1) return route.fulfill({ status: 503, json: { error: "Fixture receipt unavailable. Retry with this same review." } });
    return route.fulfill({ status: 201, json: { taskId } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: { id: taskId, title: "Publish a GitHub branch", source: "direct", runner: "local",
    mode: "external-action", action: { ...target, operation: action.operation, reviewSha256: action.reviewSha256 }, actionDispatched: true,
    grant: { kind: "external-action", revoked_at: null }, ...(needsReadback ? { state: "blocked", reason: "action_outcome_unknown" } : { state: "completed", result: {
      text: branchChecked ? "GitHub shows the approved commit on the branch. The original push acknowledgment is unavailable." : "GitHub confirmed the branch.",
      verified: true, receipt: alteredReceipt ? { ...receipt, url: "https://github.com/other/other/tree/reviewed/issue-11" } : { ...receipt, ...(branchChecked ? { observed: true } : {}) },
    } }) } }));
  await page.route(`**/api/tasks/${taskId}/check-branch`, route => {
    assert.equal(route.request().method(), "POST");
    checkCalls.push(route.request().postDataJSON());
    if (checkCalls.length === 1) return route.fulfill({ json: { status: "unknown" } });
    if (checkCalls.length === 2) return route.fulfill({ json: { status: "conflict" } });
    needsReadback = false;
    branchChecked = true;
    return route.fulfill({ json: { status: "observed" } });
  });

  await page.locator("#task-mode").selectOption("chat");
  await page.locator("#task-mode").selectOption("github-branch");
  await page.locator("#github-branch-status").filter({ hasText: "GitHub App publication is available" }).waitFor();
  assert.equal(await page.locator("#runner").inputValue(), "local");
  assert.equal(await page.locator("#model-context").isVisible(), false);
  await page.locator("#github-review-file").setInputFiles({ name: "review.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(request)) });
  await page.waitForFunction(() => !!document.getElementById("github-review-request").value);
  await page.locator("#github-new-branch").fill(branch);
  const reviewButton = page.getByRole("button", { name: "Review branch and patch" });
  const approveButton = page.getByRole("button", { name: "Approve and publish branch" });
  await reviewButton.click();
  await page.locator("#composer-error").filter({ hasText: "did not return the exact GitHub branch review" }).waitFor();
  assert.equal(await approveButton.count(), 0);
  await reviewButton.click();
  await page.locator("#composer-error").filter({ hasText: "does not match its review hash" }).waitFor();
  assert.equal(await approveButton.count(), 0);
  await reviewButton.click();
  await page.getByRole("heading", { name: "Review the exact GitHub branch" }).waitFor();
  assert.equal(await page.locator("#github-branch-patch").textContent(), patch);
  assert.equal(await page.locator("#github-branch-patch script").count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const details = await page.locator("#github-branch-details").innerText();
  for (const value of [target.owner, target.repo, String(target.repositoryId), target.actor.appSlug, String(target.actor.installationId), target.baseSha, target.headSha, `refs/heads/${branch}`]) {
    assert.ok(details.includes(value), value);
  }
  assert.match(await page.locator("#github-branch-checks").innerText(), /Exact text is present/);
  assert.equal(submits.length, 0);
  await page.locator("#github-branch-grant").check();
  await page.locator("#github-new-branch").fill("changed/branch");
  assert.equal(await page.locator("#github-branch-grant").isChecked(), false);
  assert.equal(await approveButton.count(), 0);
  await page.locator("#github-new-branch").fill(branch);
  await reviewButton.click();
  await page.locator("#github-branch-grant").check();
  await approveButton.click();
  await page.locator("#composer-error").filter({ hasText: "Fixture receipt unavailable" }).waitFor();
  await approveButton.click();
  await page.waitForURL(`**/?task=${taskId}#task-detail`);
  assert.equal(submits.length, 2);
  assert.deepEqual(submits[0], submits[1]);
  assert.deepEqual(submits[0], { mode: "external-action", runner: "local", grant: true, action, requestId: submits[0].requestId });
  assert.match(submits[0].requestId, /^[0-9a-f-]{36}$/);
  const links = page.locator("#task-provider-receipt a");
  await links.first().waitFor();
  assert.deepEqual(await links.evaluateAll(items => items.map(item => item.href)), [receipt.url, receipt.commitUrl, receipt.reviewedCompareUrl]);
  alteredReceipt = true;
  await page.reload();
  await waitState(page, "completed");
  assert.equal(await links.count(), 0);
  const checkBranch = page.getByRole("button", { name: "Check GitHub branch" });
  assert.equal(await checkBranch.count(), 0);
  alteredReceipt = false;
  needsReadback = true;
  await page.reload();
  await waitState(page, "blocked");
  assert.equal(await page.getByRole("button", { name: "Retry task" }).count(), 0);
  await checkBranch.click();
  await page.locator("#task-message").filter({ hasText: "has not confirmed" }).waitFor();
  await checkBranch.click();
  await page.locator("#task-message").filter({ hasText: "different commit" }).waitFor();
  await checkBranch.click();
  await waitState(page, "completed");
  await page.getByRole("link", { name: "Open observed GitHub branch" }).waitFor();
  assert.equal(await checkBranch.count(), 0);
  assert.deepEqual(checkCalls, [{}, {}, {}]);
  assert.equal(submits.length, 2);
  assert.deepEqual(errors, []);
  await record("github-branch-browser", "fixture", {
    setup: "The real local endpoint reported setup without GitHub App credentials and the composer withheld review.",
    review: "The composer rendered the exact patch and checked commit without HTML, denied a changed branch and hash, and cleared approval on editing.",
    approval: "The typed task carried only the review capability, using the same request ID for a repeated submission.",
    receipt: "The dashboard showed verified branch, commit and compare links, and withheld a mismatched link.",
    readback: "The blocked task checked for the approved commit without resubmitting the push. It distinguished unknown, conflict and an observed exact branch.",
  });
}

async function slackBatch(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });

  const alpha = { bindingId: "a".repeat(48), teamId: "T123456", workspaceLabel: "alpha.slack.com", userId: "U123456", dm: true };
  const beta = { bindingId: "b".repeat(48), teamId: "T345678", workspaceLabel: "beta.slack.com", userId: "U234567", channelPost: true };
  const actions = createExternalActions({ slackWriter: { list: () => [alpha, beta], post() {}, dm() {} } });
  const taskId = randomUUID();
  const parent = "https://alpha.slack.com/archives/C123456/p1733300000123456";
  const channel = "https://app.slack.com/client/T345678/C654321";
  const direct = "https://app.slack.com/client/T123456/D123456";
  const reply = "Exact reply <i>with literal markup</i>.\nKeep this line.";
  const post = "Revised public post.";
  const dm = "Exact direct message.";
  const receipt = { provider: "slack", channelId: "C123456", timestamp: "1733300020.123456",
    permalink: "https://alpha.slack.com/archives/C123456/p1733300020123456?thread_ts=1733300000.123456&cid=C123456" };

  let connected = false;
  let tamper = "order";
  let review;
  let displayedReceipt = receipt;
  let lastStep = "reserved";
  const drafts = [];
  const submissions = [];
  await page.route("**/api/external-actions", route => connected
    ? route.fulfill({ json: { destinations: actions.destinations() } }) : route.continue());
  await page.route("**/api/external-actions/batch/review", route => {
    assert.equal(route.request().method(), "POST");
    const input = route.request().postDataJSON();
    drafts.push(input);
    assert.match(input.requestId, /^[a-f0-9-]{36}$/);
    const [entry, preview] = prepareExternalActionBatch(input.actions, actions);
    const reviewNonce = randomBytes(24).toString("hex");
    const digest = createHash("sha256").update(JSON.stringify([entry.grant.scope, reviewNonce])).digest("hex");
    review = { ...preview, requestId: input.requestId, digest, reviewNonce };
    if (tamper === "order") return route.fulfill({ json: { ...review, batch: review.batch.toReversed() } });
    if (tamper === "digest") return route.fulfill({ json: { ...review, digest: "d".repeat(64) } });
    if (tamper === "nonce") return route.fulfill({ json: { ...review, reviewNonce: randomBytes(24).toString("hex") } });
    return route.fulfill({ json: review });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    submissions.push(route.request().postDataJSON());
    return submissions.length === 1 ? route.fulfill({ status: 503, json: { error: "Fixture approval response unavailable." } })
      : route.fulfill({ status: 201, json: { taskId } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: {
    id: taskId, title: "Send a Slack batch", source: "direct", runner: "local", mode: externalActionBatchMode,
    state: "blocked", reason: "action_outcome_unknown", grant: { kind: externalActionBatchMode, revoked_at: null },
    batch: review.batch, batchSteps: [{ index: 0, state: "verified", receipt: displayedReceipt }, { index: 1, state: "dispatched" }, { index: 2, state: lastStep }],
  } }));

  const mode = page.locator("#task-mode");
  const operation = page.locator("#slack-operation");
  const writer = page.locator("#slack-writer");
  const text = page.locator("#slack-reply");
  const add = page.locator("#slack-batch-add");
  const reviewButton = page.getByRole("button", { name: "Review Slack batch", exact: true });
  const approve = page.getByRole("button", { name: "Approve and send Slack batch", exact: true });
  const error = page.locator("#slack-batch-error");
  await mode.selectOption("external-action");
  await page.locator("#slack-write-status").filter({ hasText: /Link Slack write access/ }).waitFor();
  assert.equal(await add.isDisabled(), true);
  connected = true;
  await mode.selectOption("chat");
  await mode.selectOption("external-action");

  const stage = async (kind, sender, destination, message, recipient) => {
    await operation.selectOption(kind);
    await writer.selectOption(sender.bindingId);
    await page.locator("#slack-thread").fill(destination);
    if (recipient) await page.locator("#slack-recipient").fill(recipient);
    await text.fill(message);
    await add.click();
  };
  await stage("slack.reply", alpha, parent, reply);
  assert.equal(await reviewButton.isDisabled(), true);
  assert.equal(await page.locator("#composer-submit").isVisible(), false);
  await stage("slack.post", beta, channel, "Original public post.");
  await stage("slack.dm", alpha, direct, dm, "W123456");
  await stage("slack.dm", alpha, direct, "Remove this draft.", "W123456");
  await stage("slack.dm", alpha, direct, "Remove this other draft.", "W123456");
  assert.equal(await add.isDisabled(), true);
  await page.getByRole("button", { name: "Remove step 5", exact: true }).click();
  await page.getByRole("button", { name: "Remove step 4", exact: true }).click();
  await page.getByRole("button", { name: "Edit step 2", exact: true }).click();
  await page.waitForFunction(binding => document.querySelector("#slack-writer").value === binding, beta.bindingId);
  await text.fill(post);
  await page.getByRole("button", { name: "Update batch step", exact: true }).click();
  assert.equal(await page.locator("#slack-batch-drafts > li").count(), 3);

  await reviewButton.click();
  await error.filter({ hasText: /exact Slack accounts, destinations, and messages/ }).waitFor();
  assert.equal(await approve.count(), 0);
  tamper = "digest";
  await reviewButton.click();
  await error.filter({ hasText: /approval digest/ }).waitFor();
  assert.equal(await approve.count(), 0);
  tamper = "nonce";
  await reviewButton.click();
  await error.filter({ hasText: /approval digest/ }).waitFor();
  assert.equal(await approve.count(), 0);
  tamper = null;
  await reviewButton.click();
  await approve.waitFor();
  const exact = [
    { operation: "slack.reply", bindingId: alpha.bindingId, threadLink: parent, text: reply },
    { operation: "slack.post", bindingId: beta.bindingId, userId: beta.userId, channelLink: channel, text: post },
    { operation: "slack.dm", bindingId: alpha.bindingId, userId: alpha.userId, channelLink: direct, recipientId: "W123456", text: dm },
  ];
  assert.deepEqual(drafts.map(draft => draft.actions), Array(4).fill(exact));
  const reviewed = page.locator("#slack-batch-review-steps");
  assert.deepEqual(await reviewed.locator("h4").allTextContents(), ["1. Thread reply", "2. Public channel post", "3. Direct message"]);
  assert.deepEqual(await reviewed.locator("pre").allTextContents(), [reply, post, dm]);
  assert.equal(await reviewed.locator("pre i").count(), 0);
  for (const identity of [alpha.workspaceLabel, beta.workspaceLabel, alpha.userId, beta.userId, "W123456", "C123456", "C654321", "D123456"]) {
    assert.ok((await reviewed.innerText()).includes(identity), identity);
  }
  assert.equal(await reviewed.getByRole("link", { name: "Open the direct conversation" }).getAttribute("href"), direct);
  assert.equal(await page.evaluate(() => innerWidth === 390 && document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(submissions, []);

  await approve.click();
  await error.filter({ hasText: "Fixture approval response unavailable." }).waitFor();
  await approve.click();
  await page.waitForURL(`**/?task=${taskId}#task-detail`);
  assert.deepEqual(submissions, [submissions[0], submissions[0]]);
  assert.deepEqual(submissions[0], { mode: externalActionBatchMode, runner: "local", grant: true, requestId: review.requestId, digest: review.digest });
  await waitState(page, "blocked");
  const result = page.locator("#task-slack-batch");
  await result.getByText("1 of 3 messages verified in Slack.").waitFor();
  assert.equal(await result.getByRole("link", { name: "Open the verified Slack message" }).getAttribute("href"), receipt.permalink);
  await result.getByText("Outcome unverified. Check Slack before sending again.").waitFor();
  await result.getByText("Unsent · held after the unverified step").waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry task" }).count(), 0);

  displayedReceipt = { ...receipt, permalink: "https://example.invalid/forged-message" };
  lastStep = "released";
  await page.reload();
  await waitState(page, "blocked");
  await result.getByText("Unsent · skipped").waitFor();
  assert.equal(await result.getByRole("link", { name: "Open the verified Slack message" }).count(), 0);
  assert.deepEqual(errors, []);
  await record("slack-batch-browser", "fixture", {
    eligibility: "The Mac required a linked writer and held two to five staged Slack messages with in-place editing and removal.",
    review: "The 390-pixel review showed an ordered reply, public channel post and direct message with exact actors, destinations and literal text. Reordered messages, an altered digest and an altered review nonce were refused.",
    approval: "One approval submitted the exact batch with its request ID and digest. A lost response reused the same payload.",
    receipts: "The dashboard verified the saved Slack link, showed the uncertain and unsent actions, and withheld Retry and a forged receipt link.",
  });
}

async function githubDraftPr(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });

  const publicationTaskId = randomUUID();
  const taskId = randomUUID();
  const owner = "fixture-owner";
  const repo = "fixture-repo";
  const repositoryId = 4_000_000_023;
  const visibility = "private";
  const base = "main";
  const baseSha = "a".repeat(40);
  const head = "reviewed/issue-23";
  const headSha = "b".repeat(40);
  const actor = { type: "github-app", appId: 123, appSlug: "branch-app", installationId: 456 };
  const repoUrl = `https://github.com/${owner}/${repo}`;
  const compareUrl = `${repoUrl}/compare/${baseSha}...${headSha}`;
  const branchAction = { operation: "github.publishBranch", owner, repo, repositoryId, visibility, actor, base, baseSha, branch: head, headSha,
    reviewSha256: "c".repeat(64) };
  const branchReceipt = { provider: "github", owner, repo, repositoryId, actor, ref: `refs/heads/${head}`, sha: headSha,
    url: `${repoUrl}/tree/${head}`, commitUrl: `${repoUrl}/commit/${headSha}`, reviewedCompareUrl: compareUrl };
  const grant = { kind: "external-action", revoked_at: null };
  const publication = { id: publicationTaskId, title: "Publish a GitHub branch", source: "direct", runner: "local", mode: "external-action",
    state: "completed", actionDispatched: true, action: branchAction, grant,
    result: { text: "GitHub verified the published branch.", verified: true, receipt: branchReceipt } };
  const connection = { status: "connected", owner, repo, repositoryId };

  const operation = "github.createDraftPullRequest";
  const title = "Fixture PR for issue 23 <em>literal</em>";
  const body = "Review the pinned fixture commit.\n\n<sample>Literal text 🪶</sample>\n";
  const botLogin = "draft-review-app[bot]";
  const botUserId = 789;
  const review = { operation, publicationTaskId, owner, repo, repositoryId, visibility, base, baseSha, head, headSha,
    compareUrl, title, body, botLogin, botUserId, acceptMutableRefs: true };
  const reviewHash = value => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
  const approval = { operation, approvalId: "e".repeat(48), reviewSha256: reviewHash(review) };
  const number = 23;
  const receipt = { provider: "github", operation, repositoryId, id: 9_000_000_023, number, url: `${repoUrl}/pull/${number}`,
    head, headSha, base, baseSha, botLogin, botUserId, draft: true };

  let source = publication;
  let status = { status: "setup" };
  let displayedReceipt = receipt;
  let reviewCount = 0;
  const submits = [];
  await page.route("**/api/external-actions", async route => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), githubPullRequest: status } });
  });
  await page.route(`**/api/tasks/${publicationTaskId}`, route => route.fulfill({ json: source }));
  await page.route(`**/api/tasks/${publicationTaskId}/draft-pull-request-review`, route => {
    assert.equal(route.request().method(), "POST");
    assert.deepEqual(route.request().postDataJSON(), { review: true, acceptMutableRefs: true });
    reviewCount++;
    if (reviewCount === 1) return route.fulfill({ json: { action: approval, review: { ...review, body: body + "Changed after hashing" } } });
    if (reviewCount === 2) {
      const swapped = { ...review, publicationTaskId: "11111111-1111-4111-8111-111111111111" };
      return route.fulfill({ json: { action: { ...approval, reviewSha256: reviewHash(swapped) }, review: swapped } });
    }
    return route.fulfill({ json: { action: approval, review } });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    submits.push(route.request().postDataJSON());
    if (submits.length === 1) return route.fulfill({ status: 503, json: { error: "Fixture receipt unavailable. Retry with this same review." } });
    return route.fulfill({ status: 201, json: { taskId } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: { id: taskId, title: "Create a GitHub draft pull request",
    state: "completed", source: "direct", runner: "local", mode: "external-action", actionDispatched: true, action: review, grant,
    result: { text: "GitHub confirmed the reviewed draft pull request.", verified: true, receipt: displayedReceipt } } }));

  const start = page.locator("#github-draft-pr-start");
  const panel = page.locator("#github-draft-pr-options");
  const access = page.locator("#github-draft-pr-status");
  const risk = page.locator("#github-draft-pr-risk");
  const reviewButton = page.getByRole("button", { name: "Review draft pull request", exact: true });
  const approve = page.getByRole("button", { name: "Approve and create draft pull request", exact: true });
  const error = page.locator("#github-draft-pr-error");
  const waitPublication = async () => {
    await page.reload();
    await page.locator(`#task-state[data-state="${source.state}"]`).waitFor();
  };
  await page.goto(`${origin}/?task=${publicationTaskId}#task-detail`);
  await waitState(page, "completed");
  await access.filter({ hasText: /GitHub App|connect/i }).waitFor();
  assert.equal(await start.isVisible(), false);

  status = { ...connection, repositoryId: repositoryId + 1 };
  await waitPublication();
  await access.filter({ hasText: `${owner}/${repo}` }).waitFor();
  assert.equal(await start.isVisible(), false);

  status = connection;
  for (const ineligible of [
    { ...publication, state: "blocked", reason: "action_outcome_unknown", result: undefined },
    { ...publication, grant: { ...grant, revoked_at: Date.now() } },
    { ...publication, result: { ...publication.result, verified: false } },
    { ...publication, result: { ...publication.result, receipt: { ...branchReceipt, sha: "d".repeat(40) } } },
  ]) {
    source = ineligible;
    await waitPublication();
    assert.equal(await panel.isVisible(), false);
  }
  assert.equal(reviewCount, 0);

  source = publication;
  await waitPublication();
  await start.waitFor();
  assert.equal(await reviewButton.isDisabled(), true);
  assert.match(await panel.innerText(), /branch can move|branch can advance/);
  await risk.check();
  await reviewButton.click();
  await error.filter({ hasText: /hash/i }).waitFor();
  assert.equal(await approve.count(), 0);
  await reviewButton.click();
  await error.filter({ hasText: /did not return|match|exact/i }).waitFor();
  assert.equal(await approve.count(), 0);
  await reviewButton.click();
  await approve.waitFor();
  assert.equal(reviewCount, 3);
  assert.equal(await page.locator("#github-draft-pr-title-text").textContent(), title);
  assert.equal(await page.locator("#github-draft-pr-body").textContent(), body);
  assert.equal(await page.locator("#github-draft-pr-title-text em, #github-draft-pr-body sample").count(), 0);
  const details = await page.locator("#github-draft-pr-details").innerText();
  for (const value of [`${owner}/${repo}`, repositoryId, visibility, base, baseSha, head, headSha, botLogin, botUserId]) {
    assert.ok(details.includes(String(value)), String(value));
  }
  assert.equal(await page.locator("#github-draft-pr-compare a").getAttribute("href"), compareUrl);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(submits.length, 0, "review does not queue a draft pull request");

  await approve.click();
  await error.filter({ hasText: "Fixture receipt unavailable" }).waitFor();
  await approve.click();
  await page.waitForURL(`**/?task=${taskId}#task-detail`);
  assert.deepEqual(submits, [submits[0], submits[0]]);
  assert.deepEqual(submits[0], { mode: "external-action", runner: "local", grant: true, action: approval, requestId: submits[0].requestId });
  assert.match(submits[0].requestId, /^[0-9a-f-]{36}$/);
  await waitState(page, "completed");
  const link = page.getByRole("link", { name: "Open the verified GitHub draft pull request", exact: true });
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), receipt.url);
  assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
  for (const mismatch of [{ draft: false }, { headSha: "d".repeat(40) }, { botUserId: botUserId + 1 }, { url: `${repoUrl}/issues/${number}` },
    { url: `https://example.invalid/${owner}/${repo}/pull/${number}` }]) {
    displayedReceipt = { ...receipt, ...mismatch };
    await page.reload();
    await waitState(page, "completed");
    assert.equal(await link.count(), 0);
  }
  assert.deepEqual(errors, []);
  await record("github-draft-pr-browser", "fixture", {
    eligibility: "Only a completed, verified branch receipt with a current grant and matching linked repository exposed draft pull request review.",
    review: "At 390 pixels the Mac showed exact commits, literal title and body, the App bot, and a canonical compare link. A mismatched hash and a different source receipt were both rejected.",
    approval: "A separate owner confirmation submitted only the review capability. A lost response reused the original request ID and same approval.",
    receipt: "The verified draft linked the exact GitHub pull request. Mismatched commits, bot, draft state and unsafe destinations produced no verified link.",
  });
}

async function githubDraftRelease(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/^https:\/\//, route => route.abort());
  const taskId = randomUUID();
  const operation = "github.createDraftRelease";
  const owner = "fixture-owner";
  const repo = "fixture-release";
  const repositoryId = 4_000_000_042;
  const visibility = "private";
  const actor = { type: "github-app", appId: 301, appSlug: "fixture-release-app", installationId: 502 };
  const tag = "v1.2.3";
  const tagObjectSha = "1".repeat(40);
  const commitSha = "2".repeat(40);
  const title = "Fixture <sample>release title</sample>";
  const body = "Release notes <sample>literal 🪶</sample>.\n\nKeep the exact final line.\n";
  const prerelease = true;
  const draft = true;
  const acceptTagRace = true;
  const url = `https://github.com/${owner}/${repo}/releases`;
  const reviewRequest = { tag, title, body, prerelease, acceptTagRace };
  const review = { operation, owner, repo, repositoryId, visibility, actor, tag, tagObjectSha, commitSha, title, body, prerelease, draft, acceptTagRace };
  const reviewHash = value => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
  const action = { operation, approvalId: "4".repeat(48), reviewSha256: reviewHash(review) };
  const receipt = { provider: "github", operation, owner, repo, repositoryId, releaseId: 5_000_000_042,
    url, tag, tagObjectSha, commitSha, title, prerelease, draft, actor };
  const linked = { status: "connected", owner, repo, repositoryId, visibility, actor };
  let connection = { status: "setup" };
  let reply = { action, review };
  let receiptOverride = receipt;
  let uncertain = false;
  const reviews = [];
  const approvals = [];
  let accepted;
  await page.route("**/api/external-actions", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), githubRelease: connection } });
  });
  await page.route("**/api/github/draft-release-review", route => {
    assert.equal(route.request().method(), "POST");
    reviews.push(route.request().postDataJSON());
    return route.fulfill({ json: reply });
  });
  await page.route("**/api/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue();
    const input = route.request().postDataJSON();
    approvals.push(input);
    if (approvals.length === 1) return route.fulfill({ status: 409, json: { error: "The draft release review expired. Review the exact tag again." } });
    if (!accepted) {
      accepted = input;
      return route.fulfill({ status: 503, json: { error: "Fixture draft release receipt is unavailable. Retry this approval." } });
    }
    if (JSON.stringify(input) !== JSON.stringify(accepted)) {
      return route.fulfill({ status: 409, json: { error: "Changed approval request." } });
    }
    return route.fulfill({ status: 200, json: { taskId, created: false } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: {
    id: taskId, title: "Create a GitHub draft release", source: "direct", runner: "local", mode: "external-action",
    action: review, actionDispatched: true, grant: { kind: "external-action", revoked_at: null },
    ...(uncertain ? { state: "blocked", reason: "action_outcome_unknown", result: { text: "Review the draft outcome in GitHub." } } :
      { state: "completed", result: { text: "GitHub confirmed the draft release.", verified: true, receipt: receiptOverride } }),
  } }));

  const modePicker = page.locator("#task-mode");
  const field = name => page.locator(`#github-draft-release-${name}`);
  const reviewButton = page.getByRole("button", { name: "Review GitHub draft release", exact: true });
  const approve = page.getByRole("button", { name: "Approve and create GitHub draft release", exact: true });
  const error = page.locator("#composer-error");
  const preview = field("preview");
  await modePicker.selectOption("github-draft-release");
  await field("status").filter({ hasText: /link|setup/i }).waitFor();
  assert.equal(await reviewButton.isDisabled(), true);
  assert.equal(reviews.length, 0);
  connection = linked;
  await modePicker.selectOption("chat");
  await modePicker.selectOption("github-draft-release");
  await field("destination").getByText(repositoryId.toString(), { exact: true }).waitFor();
  assert.equal(await page.locator("#runner").inputValue(), "local");
  assert.equal(await page.locator("#allow-external").isVisible(), false);
  for (const [name, value] of Object.entries({ tag, title, body })) await field(name).fill(value);
  await field("prerelease").check();
  assert.equal(await reviewButton.isDisabled(), true);
  await field("risk").check();

  for (const mismatch of [
    { tag: "v1.2.4" },
    { repositoryId: repositoryId + 1 },
    { actor: { ...actor, installationId: actor.installationId + 1 } },
    { draft: false },
  ]) {
    const wrong = { ...review, ...mismatch };
    reply = { action: { ...action, reviewSha256: reviewHash(wrong) }, review: wrong };
    await reviewButton.click();
    await error.filter({ hasText: "The Mac did not return the exact GitHub draft release for review." }).waitFor();
    assert.equal(await preview.isVisible(), false);
    assert.equal(await approve.isVisible(), false);
  }
  reply = { action: { ...action, reviewSha256: "f".repeat(64) }, review };
  await reviewButton.click();
  await error.filter({ hasText: "The displayed draft release does not match its review hash." }).waitFor();
  assert.equal(await preview.isVisible(), false);

  reply = { action, review };
  await reviewButton.click();
  await preview.waitFor({ timeout: 8000 }).catch(async cause => {
    throw new Error("The fixture draft release preview was rejected. " + await error.textContent(), { cause });
  });
  const details = await field("details").innerText();
  for (const value of [`${owner}/${repo}`, repositoryId.toString(), visibility, actor.appSlug, title, tag, tagObjectSha, commitSha]) {
    assert.ok(details.includes(value), value);
  }
  assert.equal(await field("preview-body").textContent(), body);
  assert.equal(await preview.locator("sample").count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await field("grant").isChecked(), false);
  assert.deepEqual(approvals, [], "Review does not approve the release.");

  await field("grant").check();
  await field("body").fill(body + "Changed text after review.");
  assert.equal(await preview.isVisible(), false);
  assert.equal(await field("grant").isChecked(), false);
  await field("body").fill(body);
  await field("risk").check();
  const expiredAction = { ...action, approvalId: "5".repeat(48) };
  reply = { action: expiredAction, review };
  await reviewButton.click();
  await field("grant").check();
  await approve.click();
  await error.filter({ hasText: "The draft release review expired." }).waitFor();
  assert.equal(await preview.isVisible(), false);
  assert.equal(await field("grant").isChecked(), false);

  await field("risk").check();
  reply = { action, review };
  await reviewButton.click();
  await field("grant").check();
  await approve.click();
  await error.filter({ hasText: "Fixture draft release receipt is unavailable." }).waitFor();
  assert.equal(await preview.isVisible(), true);
  await approve.click();
  await page.waitForURL(`**/?task=${taskId}#task-detail`);
  await waitState(page, "completed");
  assert.equal(approvals.length, 3);
  assert.notEqual(approvals[0].requestId, approvals[1].requestId);
  assert.deepEqual(approvals[0].action, expiredAction);
  assert.match(approvals[1].requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(approvals[1], { mode: "external-action", runner: "local", grant: true, requestId: approvals[1].requestId, action });
  assert.deepEqual(approvals[2], approvals[1]);
  assert.deepEqual(reviews, Array.from({ length: 8 }, () => reviewRequest));

  const links = page.locator("#task-provider-receipt a");
  const releases = links.filter({ hasText: "Open GitHub releases" });
  await releases.waitFor();
  assert.equal(await releases.getAttribute("href"), url);
  assert.equal(await releases.getAttribute("rel"), "noopener noreferrer");
  for (const mismatch of [{ draft: false }, { tagObjectSha: "a".repeat(40) }, { commitSha: "b".repeat(40) },
    { actor: { ...actor, appId: actor.appId + 1 } }, { url: url + "/tag/" + tag }, { url: "https://example.invalid/" + repo }]) {
    receiptOverride = { ...receipt, ...mismatch };
    await page.reload();
    await waitState(page, "completed");
    assert.equal(await links.count(), 0);
  }
  uncertain = true;
  await page.reload();
  await waitState(page, "blocked");
  assert.equal(await links.count(), 1);
  assert.equal(await links.first().getAttribute("href"), url);
  assert.equal(await page.getByRole("button", { name: "Retry task", exact: true }).count(), 0);
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);
  assert.deepEqual(errors, []);
  await record("github-draft-release-browser", "fixture", {
    setup: "The draft release composer required the repository-scoped release App and explicit acknowledgment of the tag race.",
    review: "At 390 pixels the review showed the exact tag object, commit, GitHub App and literal notes. Wrong tag, repository, actor, draft state and review hash were rejected.",
    approval: "Editing or expiring the review cleared consent. A lost response retried only the exact same request ID and opaque approval.",
    receipt: "The verified draft linked the canonical GitHub releases list. Mismatched receipts withheld the link, and an uncertain outcome offered only the releases list for review.",
  });
}

async function githubPrMergeCheck(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/^https:\/\//, route => route.abort());
  const owner = "fixture-owner";
  const repo = "fixture-merge-check";
  const repositoryId = 4_000_000_042;
  const visibility = "private";
  const actor = { type: "github-app", appId: 301, appSlug: "fixture-readonly-merge-app", installationId: 502 };
  const pullNumber = 42;
  const pullId = 5_000_000_042;
  const base = "main";
  const baseSha = "1".repeat(40);
  const head = "reviewed/issue-42";
  const headSha = "2".repeat(40);
  const baseParentSha = "3".repeat(40);
  const mergeSha = "4".repeat(40);
  const title = "Fixture merge check <sample>title</sample>";
  const mergeMethod = "merge";
  const repoUrl = `https://github.com/${owner}/${repo}`;
  const url = `${repoUrl}/pull/${pullNumber}`;
  const operation = "github.verifyPullRequestMerge";
  const taskId = randomUUID();
  const review = { operation, owner, repo, repositoryId, visibility, actor, pullNumber, pullId, url, title, base, baseSha, head, headSha, mergeMethod };
  const reviewHash = value => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
  const action = { operation, approvalId: "e".repeat(48), reviewSha256: reviewHash(review) };
  const expiredAction = { ...action, approvalId: "f".repeat(48) };
  const receipt = { provider: "github", operation, owner, repo, repositoryId, pullNumber, pullId, url, headSha,
    base, baseSha, baseParentSha, mergeSha, mergeMethod, merged: true, observed: true };
  const linked = { status: "connected", owner, repo, repositoryId, visibility, actor };
  const beforeMerge = { state: "blocked", reason: "github_merge_open",
    result: { text: "This pull request is still open. After merging on GitHub, retry this check to verify the result." } };
  let connection = { status: "setup" };
  let reply = { action, review };
  let completed = false;
  let displayedReceipt = receipt;
  let accepted;
  const reviews = [];
  const approvals = [];
  const retries = [];
  await page.route("**/api/external-actions", async route => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), githubMerge: connection } });
  });
  await page.route("**/api/github/pr-merge-review", route => {
    assert.equal(route.request().method(), "POST");
    reviews.push(route.request().postDataJSON());
    return route.fulfill({ json: reply });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    const input = route.request().postDataJSON();
    approvals.push(input);
    if (approvals.length === 1) return route.fulfill({ status: 409, json: { error: "The merge check review expired." } });
    if (!accepted) {
      accepted = input;
      return route.fulfill({ status: 503, json: { error: "Fixture check receipt unavailable. Retry this approval." } });
    }
    if (JSON.stringify(input) !== JSON.stringify(accepted)) return route.fulfill({ status: 409, json: { error: "Changed check approval." } });
    return route.fulfill({ status: 200, json: { taskId, created: false } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: { id: taskId, title: "Verify a GitHub pull request merge",
    source: "direct", runner: "local", mode: "external-action", action: review, actionDispatched: false,
    grant: { kind: "external-action", revoked_at: null }, ...(completed ? { state: "completed", result: {
      text: "GitHub shows the reviewed head merged into the approved base branch.", verified: true, receipt: displayedReceipt,
      checks: [{ name: "Verified repository, pull request, merge commit, and both commit parents", passed: true }],
    } } : beforeMerge) } }));
  await page.route(`**/api/tasks/${taskId}/retry`, route => {
    assert.equal(route.request().method(), "POST");
    retries.push(route.request().postDataJSON());
    completed = true;
    return route.fulfill({ json: { ok: true } });
  });

  const modePicker = page.locator("#task-mode");
  const field = name => page.locator(`#github-pr-merge-${name}`);
  const reviewButton = page.getByRole("button", { name: "Review GitHub merge check", exact: true });
  const approve = page.locator("#composer-submit");
  const error = page.locator("#composer-error");
  const preview = field("preview");
  await modePicker.selectOption("github-pr-merge");
  await field("status").filter({ hasText: "Link a read-only GitHub merge-check App" }).waitFor();
  assert.equal(await reviewButton.isDisabled(), true);
  assert.deepEqual(reviews, []);
  connection = linked;
  await modePicker.selectOption("chat");
  await modePicker.selectOption("github-pr-merge");
  await field("destination").getByText(`${owner}/${repo}`, { exact: true }).waitFor();
  assert.equal(await page.locator("#runner").inputValue(), "local");
  assert.equal(await page.locator("#allow-external").isVisible(), false);
  assert.equal(await field("risk").count(), 0);
  await field("number").fill("0");
  await reviewButton.click();
  await error.filter({ hasText: "Choose one exact pull request number" }).waitFor();
  assert.deepEqual(reviews, []);

  await field("number").fill(String(pullNumber));
  for (const mismatch of [{ pullNumber: pullNumber + 1, url: `${repoUrl}/pull/${pullNumber + 1}` }, { repositoryId: repositoryId + 1 },
    { actor: { ...actor, installationId: actor.installationId + 1 } }, { url: `${repoUrl}/issues/${pullNumber}` }]) {
    const wrong = { ...review, ...mismatch };
    reply = { action: { ...action, reviewSha256: reviewHash(wrong) }, review: wrong };
    await reviewButton.click();
    await error.filter({ hasText: "The Mac did not return the exact GitHub pull request and read account for review." }).waitFor();
    assert.equal(await preview.isVisible(), false);
    assert.equal(await approve.isVisible(), false);
  }
  reply = { action: { ...action, reviewSha256: "0".repeat(64) }, review };
  await reviewButton.click();
  await error.filter({ hasText: "The GitHub pull request check does not match its review hash." }).waitFor();
  assert.equal(await preview.isVisible(), false);

  reply = { action, review };
  await reviewButton.click();
  await preview.waitFor();
  const details = await field("details").innerText();
  for (const expected of [`#${pullNumber}`, title, repositoryId.toString(), actor.appSlug, base, baseSha, head, headSha]) assert.ok(details.includes(expected), expected);
  const reviewLink = field("preview-link").getByRole("link", { name: "Open this pull request on GitHub", exact: true });
  assert.equal(await reviewLink.getAttribute("href"), url);
  assert.equal(await reviewLink.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await preview.locator("sample").count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await field("grant").isChecked(), false);
  await approve.click();
  assert.deepEqual(approvals, [], "The exact read-only check requires separate grant consent.");
  await field("grant").check();
  await field("number").fill(String(pullNumber + 1));
  assert.equal(await preview.isVisible(), false);
  assert.equal(await field("grant").isChecked(), false);

  await field("number").fill(String(pullNumber));
  reply = { action: expiredAction, review };
  await reviewButton.click();
  await field("grant").check();
  await approve.click();
  await error.filter({ hasText: "The merge check review expired." }).waitFor();
  assert.equal(await preview.isVisible(), false);
  assert.equal(await field("grant").isChecked(), false);
  reply = { action, review };
  await reviewButton.click();
  await field("grant").check();
  await approve.click();
  await error.filter({ hasText: "Fixture check receipt unavailable." }).waitFor();
  await approve.click();
  await page.waitForURL(`**/?task=${taskId}#task-detail`);
  await waitState(page, "blocked");
  assert.equal(approvals.length, 3);
  assert.notEqual(approvals[0].requestId, approvals[1].requestId);
  assert.deepEqual(approvals[0].action, expiredAction);
  assert.match(approvals[1].requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(approvals[1], { mode: "external-action", runner: "local", grant: true, requestId: approvals[1].requestId, action });
  assert.deepEqual(approvals[2], approvals[1]);
  assert.deepEqual(reviews, Array.from({ length: 8 }, () => ({ pullNumber })));

  const fallback = page.getByRole("link", { name: "Open the approved pull request", exact: true });
  const verified = page.getByRole("link", { name: "Open the merged pull request", exact: true });
  const mergeCommit = page.getByRole("link", { name: "Open the verified merge commit", exact: true });
  assert.equal(await fallback.getAttribute("href"), url);
  assert.equal(await mergeCommit.count(), 0);
  await page.locator("#task-result").getByText(/still open/).waitFor();
  await page.getByRole("button", { name: "Retry task", exact: true }).click();
  await waitState(page, "completed");
  assert.deepEqual(retries, [{}]);
  assert.equal(await verified.getAttribute("href"), url);
  assert.equal(await mergeCommit.getAttribute("href"), `${repoUrl}/commit/${mergeSha}`);
  assert.equal(await mergeCommit.getAttribute("rel"), "noopener noreferrer");
  await page.locator("#task-provider-receipt").getByText(`Updated base parent ${baseParentSha}`, { exact: false }).waitFor();
  await page.locator("#task-provider-receipt").getByText("Observed on GitHub", { exact: false }).waitFor();
  for (const mismatch of [{ observed: false }, { actor }, { pullId: pullId + 1 }, { url: "https://example.invalid/pull/42" },
    { headSha: "f".repeat(40) }, { baseParentSha: headSha }, { mergeSha: "bad-commit" }]) {
    displayedReceipt = { ...receipt, ...mismatch };
    await page.reload();
    await waitState(page, "completed");
    assert.equal(await verified.count(), 0);
    assert.equal(await mergeCommit.count(), 0);
    assert.equal(await fallback.getAttribute("href"), url);
  }
  assert.equal(approvals.length, 3);
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);
  assert.deepEqual(errors, []);
  await record("github-pr-merge-check-browser", "fixture", {
    setup: "The Mac required the repository-scoped read-only App and a positive pull request number.",
    review: "The review showed exact pull request identity, linked App, and commit pins. Changed pull request, repository, App, URL and digest were rejected.",
    approval: "A separate read consent queued the exact check. An edited number or expired review cleared consent, and a lost response reused the same request ID and pin.",
    receipt: "An open pull request showed its approved link and local Retry. The same task then showed an observed merge and its updated base parent. Unverified receipts withheld the commit link.",
  });
}

async function githubRepositoryDescription(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().route(/^https:\/\//, route => route.abort());
  const owner = "fixture-owner";
  const repo = "fixture-description";
  const repositoryId = 4_000_000_042;
  const visibility = "private";
  const actor = { type: "github-app", appId: 301, appSlug: "fixture-description-app", installationId: 502 };
  const operation = "github.updateRepositoryDescription";
  const url = `https://github.com/${owner}/${repo}`;
  const current = "Current <sample>literal description</sample>";
  const replacement = "Reviewed <sample>literal description 🪶</sample>";
  const acceptConcurrentEdit = true;
  const replaceTaskId = randomUUID();
  const clearTaskId = randomUUID();
  const unconfirmedTaskId = randomUUID();
  const unconfirmedDescription = "An unconfirmed synthetic description.";
  const view = (description, previousDescription = current) => ({ operation, owner, repo, repositoryId, visibility, actor, previousDescription,
    description, acceptConcurrentEdit });
  const hash = value => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
  const receipt = description => ({ provider: "github", operation, owner, repo, repositoryId, visibility, actor, url, description });
  let connection = { status: "setup" };
  let latestDescription = current;
  let transform = value => value;
  let acceptedReplace;
  let latestPin;
  let replaceReceipt = receipt(replacement);
  let uncertain = false;
  let revoked = false;
  const requests = [];
  const approvals = [];
  const readbacks = [];
  const acknowledgments = [];
  await page.route("**/api/external-actions", async route => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), githubDescription: connection } });
  });
  await page.route("**/api/github/repository-description-review", route => {
    assert.equal(route.request().method(), "POST");
    const request = route.request().postDataJSON();
    requests.push(request);
    const review = view(request.description, latestDescription);
    latestPin = { operation, approvalId: requests.length.toString(16).padStart(48, "0"), reviewSha256: hash(review) };
    return route.fulfill({ json: transform({ action: latestPin, review }) });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    const input = route.request().postDataJSON();
    approvals.push(input);
    if (approvals.length === 1) return route.fulfill({ status: 409, json: { error: "The repository description review expired." } });
    if (approvals.length === 2) {
      acceptedReplace = input;
      latestDescription = replacement;
      return route.fulfill({ status: 503, json: { error: "Fixture description receipt unavailable. Retry this approval." } });
    }
    if (approvals.length === 3) {
      assert.deepEqual(input, acceptedReplace);
      return route.fulfill({ status: 200, json: { taskId: replaceTaskId, created: false } });
    }
    assert.equal(approvals.length, 4);
    assert.notDeepEqual(input.action, acceptedReplace.action);
    latestDescription = "";
    return route.fulfill({ status: 201, json: { taskId: clearTaskId, created: true } });
  });
  const task = { title: "Update the GitHub repository description", source: "direct", runner: "local", mode: "external-action",
    actionDispatched: true, grant: { kind: "external-action", revoked_at: null } };
  await page.route(`**/api/tasks/${replaceTaskId}`, route => route.fulfill({ json: {
    ...task, id: replaceTaskId, action: view(replacement), grant: { ...task.grant, revoked_at: revoked ? Date.now() : null },
    ...(uncertain ? { state: "blocked", reason: revoked ? "grant_revoked" : "action_outcome_unknown",
      result: { text: "Review the updated description in GitHub." } } : { state: "completed", result: { verified: true, receipt: replaceReceipt } }),
  } }));
  const { actor: writer, ...observedFields } = receipt(replacement);
  const observedReceipt = { ...observedFields, observed: true };
  await page.route(`**/api/tasks/${replaceTaskId}/check-description`, route => {
    assert.equal(route.request().method(), "POST");
    readbacks.push(route.request().postDataJSON());
    assert.equal(uncertain && !revoked, true);
    if (readbacks.length === 1) return route.fulfill({ json: { status: "unknown" } });
    if (readbacks.length === 2) return route.fulfill({ json: { status: "conflict" } });
    assert.equal(readbacks.length, 3);
    uncertain = false;
    replaceReceipt = observedReceipt;
    return route.fulfill({ json: { status: "observed" } });
  });
  await page.route(`**/api/tasks/${clearTaskId}`, route => route.fulfill({ json: { ...task, id: clearTaskId, action: view("", replacement),
    state: "completed", result: { verified: true, receipt: receipt("") } } }));
  let unconfirmedReason = "action_outcome_unknown";
  await page.route(`**/api/tasks/${unconfirmedTaskId}`, route => route.fulfill({ json: { ...task, id: unconfirmedTaskId,
    action: view(unconfirmedDescription), state: "blocked", reason: unconfirmedReason, result: { text: unconfirmedReason === "action_outcome_unknown"
      ? "Review the repository before resolving this unconfirmed update."
      : "The earlier update remains unconfirmed. You released its reservation after checking GitHub. A new change needs a fresh review." } } }));
  await page.route(`**/api/tasks/${unconfirmedTaskId}/acknowledge-description`, route => {
    assert.equal(route.request().method(), "POST");
    assert.equal(unconfirmedReason, "action_outcome_unknown");
    const input = route.request().postDataJSON();
    assert.deepEqual(input, { acceptUnconfirmed: true });
    acknowledgments.push(input);
    unconfirmedReason = "github_description_unconfirmed";
    return route.fulfill({ json: { changed: true } });
  });
  await page.context().route(url, route => route.fulfill({ contentType: "text/html",
    body: "<h1>Fixture GitHub repository</h1><p>The description still differs.</p>" }));

  const field = name => page.locator(`#github-repository-description-${name}`);
  const reviewButton = page.getByRole("button", { name: "Review GitHub repository description", exact: true });
  const approve = page.getByRole("button", { name: "Approve and update GitHub repository description", exact: true });
  const error = page.locator("#composer-error");
  const preview = field("preview");
  const modePicker = page.locator("#task-mode");
  async function openDescription() {
    await page.goto(origin + "/#chat");
    await modePicker.selectOption("github-repository-description");
  }
  await openDescription();
  await field("status").filter({ hasText: /link|setup/i }).waitFor();
  assert.equal(await reviewButton.isDisabled(), true);
  assert.deepEqual(requests, []);
  connection = { status: "connected", owner, repo, repositoryId, visibility, actor };
  await modePicker.selectOption("chat");
  await modePicker.selectOption("github-repository-description");
  await field("destination").getByText(`${owner}/${repo}`, { exact: true }).waitFor();
  assert.equal(await page.locator("#runner").inputValue(), "local");
  assert.equal(await page.locator("#allow-external").isVisible(), false);
  await field("text").fill(replacement);
  assert.equal(await reviewButton.isDisabled(), true);
  await field("risk").check();

  for (const mismatch of [{ description: replacement + " changed" }, { repositoryId: repositoryId + 1 },
    { actor: { ...actor, installationId: actor.installationId + 1 } }]) {
    transform = ({ review, action }) => {
      const changed = { ...review, ...mismatch };
      return { action: { ...action, reviewSha256: hash(changed) }, review: changed };
    };
    await reviewButton.click();
    await error.filter({ hasText: "The Mac did not return the exact GitHub repository description for review." }).waitFor();
    assert.equal(await preview.isVisible(), false);
  }
  transform = ({ review, action }) => ({ action, review: { ...review, previousDescription: "Changed after hash" } });
  await reviewButton.click();
  await error.filter({ hasText: "The displayed repository description does not match its review hash." }).waitFor();
  assert.equal(await preview.isVisible(), false);

  transform = value => value;
  await reviewButton.click();
  await preview.waitFor();
  assert.equal(await field("previous").textContent(), current);
  assert.equal(await field("next").textContent(), replacement);
  assert.equal(await preview.locator("sample").count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const details = await field("details").innerText();
  for (const value of [`${owner}/${repo}`, repositoryId.toString(), visibility, actor.appSlug]) assert.ok(details.includes(value), value);
  assert.equal(await field("grant").isChecked(), false);
  assert.deepEqual(approvals, []);

  await field("grant").check();
  await field("text").fill(replacement + " changed");
  assert.equal(await preview.isVisible(), false);
  assert.equal(await field("grant").isChecked(), false);
  await field("text").fill(replacement);
  await field("risk").check();
  await reviewButton.click();
  await field("grant").check();
  const expiredPin = latestPin;
  await approve.click();
  await error.filter({ hasText: "The repository description review expired." }).waitFor();
  assert.equal(await preview.isVisible(), false);
  assert.equal(await field("grant").isChecked(), false);
  await field("risk").check();
  await reviewButton.click();
  await field("grant").check();
  const replacePin = latestPin;
  await approve.click();
  await error.filter({ hasText: "Fixture description receipt unavailable." }).waitFor();
  await approve.click();
  await page.waitForURL(`**/?task=${replaceTaskId}#task-detail`);
  await waitState(page, "completed");
  assert.equal(approvals.length, 3);
  assert.deepEqual(approvals[0].action, expiredPin);
  assert.notEqual(approvals[0].requestId, approvals[1].requestId);
  const envelope = { mode: "external-action", runner: "local", grant: true };
  assert.deepEqual(approvals[1], { ...envelope, action: replacePin, requestId: approvals[1].requestId });
  assert.match(approvals[1].requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(approvals[2], approvals[1]);
  const verified = page.getByRole("link", { name: "Open the verified GitHub repository", exact: true });
  assert.equal(await verified.getAttribute("href"), url);
  assert.equal(await verified.getAttribute("rel"), "noopener noreferrer");
  for (const mismatch of [{ description: current }, { repositoryId: repositoryId + 1 }, { actor: { ...actor, appId: actor.appId + 1 } },
    { url: url + "/settings" }, { url: "https://example.invalid/" + repo }]) {
    replaceReceipt = { ...receipt(replacement), ...mismatch };
    await page.reload();
    await waitState(page, "completed");
    assert.equal(await verified.count(), 0);
  }
  uncertain = true;
  revoked = true;
  await page.reload();
  await waitState(page, "blocked");
  assert.equal(await page.getByRole("link", { name: "Check the approved repository on GitHub", exact: true }).getAttribute("href"), url);
  const check = page.getByRole("button", { name: "Check GitHub description", exact: true });
  assert.equal(await check.count(), 0);
  assert.deepEqual(readbacks, []);
  revoked = false;
  await page.reload();
  await waitState(page, "blocked");
  await check.waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry task", exact: true }).count(), 0);
  const taskMessage = page.locator("#task-message");
  await check.click();
  await taskMessage.filter({ hasText: "GitHub has not confirmed the approved repository description." }).waitFor();
  await waitState(page, "blocked");
  await check.click();
  await taskMessage.filter({ hasText: "GitHub shows a different description. Inspect the repository before releasing this reservation." }).waitFor();
  await waitState(page, "blocked");
  await check.click();
  await taskMessage.filter({ hasText: "GitHub shows the approved repository description. The original update acknowledgment is unavailable." }).waitFor();
  await waitState(page, "completed");
  const observedLink = page.getByRole("link", { name: "Open the observed GitHub repository", exact: true });
  assert.equal(await observedLink.getAttribute("href"), url);
  assert.equal(await verified.count(), 0);
  assert.equal(await check.count(), 0);
  assert.deepEqual((await api(page, `/api/tasks/${replaceTaskId}`)).result.receipt, observedReceipt);
  assert.equal(Object.hasOwn(observedReceipt, "actor"), false);
  assert.deepEqual(readbacks, [{}, {}, {}]);
  assert.equal(approvals.length, 3, "Readback does not queue another update.");

  await openDescription();
  await field("destination").getByText(`${owner}/${repo}`, { exact: true }).waitFor();
  await field("risk").check();
  assert.equal(await field("text").inputValue(), "");
  assert.equal(await field("clear").isChecked(), false);
  await reviewButton.click();
  await error.filter({ hasText: "Enter one line of up to 350 characters, or choose Clear the repository description." }).waitFor();
  assert.equal(requests.length, 7, "Blank text cannot request erasure by itself.");
  await field("clear").check();
  assert.equal(await field("text").isDisabled(), true);
  await field("risk").check();
  await reviewButton.click();
  await preview.waitFor();
  assert.equal(await field("previous").textContent(), replacement);
  await field("next-empty").waitFor();
  assert.equal(await field("next").isVisible(), false);
  assert.deepEqual(requests, [...Array.from({ length: 7 }, () => ({ description: replacement, acceptConcurrentEdit })),
    { description: "", acceptConcurrentEdit }]);
  assert.equal(approvals.length, 3, "Reviewing an explicit clear still requires separate approval.");
  await field("grant").check();
  await approve.click();
  await page.waitForURL(`**/?task=${clearTaskId}#task-detail`);
  await waitState(page, "completed");
  assert.equal(await verified.getAttribute("href"), url);
  assert.equal(approvals.length, 4);
  assert.deepEqual(approvals[3], { ...envelope, action: latestPin, requestId: approvals[3].requestId });
  assert.notEqual(approvals[3].requestId, approvals[1].requestId);

  await page.goto(`${origin}/?task=${unconfirmedTaskId}#task-detail`);
  await waitState(page, "blocked");
  const inspect = page.getByRole("link", { name: "Check the approved repository on GitHub", exact: true });
  assert.equal(await inspect.getAttribute("href"), url);
  const openedRepository = page.context().waitForEvent("page");
  await inspect.click();
  const repositoryPage = await openedRepository;
  try {
    await repositoryPage.getByRole("heading", { name: "Fixture GitHub repository", exact: true }).waitFor();
    assert.equal(repositoryPage.url(), url);
  } finally {
    await repositoryPage.close();
  }
  const acknowledge = page.getByRole("button", { name: "Release for a new review", exact: true });
  const accept = page.getByRole("checkbox", { name: "I checked the repository and accept that the earlier update is unconfirmed", exact: true });
  await page.getByText("Release this repository for a new review", { exact: true }).click();
  assert.equal(await accept.isChecked(), false);
  assert.equal(await acknowledge.isDisabled(), true);
  assert.deepEqual(acknowledgments, []);
  await accept.check();
  await acknowledge.click();
  await taskMessage.filter({ hasText: "The earlier update stays unconfirmed. You can start a fresh description review." }).waitFor();
  await page.locator("#task-state").filter({ hasText: "Description update unconfirmed" }).waitFor();
  assert.equal(await inspect.getAttribute("href"), url);
  assert.equal(await check.count(), 0);
  assert.equal(await acknowledge.count(), 0);
  assert.equal(await page.getByRole("button", { name: "Retry task", exact: true }).count(), 0);
  assert.equal(await verified.count(), 0);
  assert.equal(await observedLink.count(), 0);
  const unconfirmed = await api(page, `/api/tasks/${unconfirmedTaskId}`);
  assert.equal(unconfirmed.reason, "github_description_unconfirmed");
  assert.equal(unconfirmed.result.verified, undefined);
  assert.equal(unconfirmed.result.receipt, undefined);
  await page.reload();
  await page.locator("#task-state").filter({ hasText: "Description update unconfirmed" }).waitFor();
  assert.equal(await inspect.getAttribute("href"), url);
  assert.equal(await check.count(), 0);
  assert.equal(await acknowledge.count(), 0);
  assert.deepEqual(acknowledgments, [{ acceptUnconfirmed: true }]);
  assert.deepEqual(readbacks, [{}, {}, {}]);
  assert.equal(approvals.length, 4, "Acknowledging an unconfirmed attempt does not queue an update.");
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);
  assert.deepEqual(errors, []);
  await record("github-repository-description-browser", "fixture", {
    setup: "The Mac required the linked exact repository App and concurrent-edit acknowledgment.",
    review: "Displayed literal before and after descriptions. Rejected changed repository, actor, requested value and review digest.",
    approval: "An edit or expired approval cleared consent. A lost receipt repeated the same request ID and pin. Clearing the description required its own explicit choice and approval.",
    receipt: "Verified replacement and clearing linked the exact repository. Tampered receipts withheld the link. Readback distinguished unknown, conflict, and observed results without resending the update. A revoked grant hid readback, and the observed receipt recorded the exact value without attributing the earlier write to an actor.",
    unconfirmed: "Opened the exact repository link, explicitly acknowledged an unconfirmed attempt, and verified the terminal state kept its inspection link while offering no retry, readback, or second acknowledgment.",
  });
}

async function githubPrChecks(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/^https:\/\//, route => route.abort());

  const sourceTaskId = randomUUID();
  const taskId = randomUUID();
  const owner = "fixture-owner";
  const repo = "fixture-ci";
  const repositoryId = 4_000_000_041;
  const number = 41;
  const headSha = "07".repeat(20);
  const baseSha = "14".repeat(20);
  const head = "reviewed/checks-41";
  const base = "main";
  const gitUrl = `https://github.com/${owner}/${repo}`;
  const url = `${gitUrl}/pull/${number}`;
  const taskUrl = id => `/?task=${id}#task-detail`;
  const operation = "github.createDraftPullRequest";
  const botLogin = "fixture-pull-app[bot]";
  const botUserId = 551;
  const action = { operation, publicationTaskId: randomUUID(), owner, repo, repositoryId, visibility: "private", base, baseSha, head, headSha,
    compareUrl: `${gitUrl}/compare/${baseSha}...${headSha}`, title: "Fixture draft for CI readback", body: "Read the checks on the pinned head.",
    botLogin, botUserId, acceptMutableRefs: true };
  const receipt = { provider: "github", operation, repositoryId, id: 5_000_000_041, number, url, head, headSha, base, baseSha, botLogin, botUserId, draft: true };
  const published = { id: sourceTaskId, title: action.title, state: "completed", source: "direct", runner: "local", mode: "external-action", action,
    actionDispatched: true, grant: { kind: "external-action", revoked_at: null }, result: { text: "GitHub verified the draft.", verified: true, receipt } };
  const readApp = { status: "connected", owner, repo, repositoryId };
  const checks = { headSha, head, base, baseSha, draft: true, state: "open", limited: false,
    checkRuns: [{ name: "Build <sample>CI</sample>", status: "completed", conclusion: "success", appId: 331 },
      { name: "Review queue", status: "in_progress", conclusion: null, appId: 331 }],
    statuses: [{ context: "Build <sample>CI</sample>", state: "pending" }] };
  const taskTarget = { sourceTaskId, owner, repo, repositoryId, number, headSha, url };
  const submitted = [];
  let status = { status: "setup" };
  let source = published;
  let evidence = checks;
  await page.route("**/api/external-actions", async route => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), githubChecks: status } });
  });
  await page.route(`**/api/tasks/${sourceTaskId}`, route => route.fulfill({ json: source }));
  await page.route(`**/api/tasks/${sourceTaskId}/github-checks`, route => {
    assert.equal(route.request().method(), "POST");
    submitted.push(route.request().postDataJSON());
    if (submitted.length === 1) return route.fulfill({ status: 503, json: { error: "Fixture read receipt unavailable" } });
    return route.fulfill({ status: 200, json: { taskId, created: false } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: { id: taskId, title: "Read GitHub checks for the approved commit", state: "completed",
    source: "direct", runner: "local", mode: "github-pr-checks", githubChecks: taskTarget, grant: { kind: "github-pr-checks", revoked_at: null },
    result: { text: "Read the observed GitHub checks for the approved commit.", verified: true, githubChecks: evidence } } }));

  const panel = page.locator("#github-pr-checks-options");
  const availability = page.locator("#github-pr-checks-status");
  const approve = page.getByRole("button", { name: "Check this commit on GitHub", exact: true });
  const taskPanel = page.locator("#task-github-pr-checks");
  const checkRuns = taskPanel.locator("#task-github-pr-checks-runs li");
  const commitStatuses = taskPanel.locator("#task-github-pr-checks-statuses li");
  const resultStatus = taskPanel.locator("#task-github-pr-checks-status");
  const reloadCompleted = async () => { await page.reload(); await waitState(page, "completed"); };
  await page.goto(origin + taskUrl(sourceTaskId));
  await waitState(page, "completed");
  await availability.filter({ hasText: "Link the read-only GitHub Checks App" }).waitFor();
  assert.equal(await approve.count(), 0);

  status = { ...readApp, repositoryId: repositoryId + 1 };
  await reloadCompleted();
  await availability.filter({ hasText: "Link the read-only GitHub Checks App" }).waitFor();
  assert.equal(await approve.count(), 0);
  status = readApp;
  for (const ineligible of [
    { ...published, grant: { ...published.grant, revoked_at: Date.now() } },
    { ...published, result: { ...published.result, receipt: { ...receipt, headSha: "ff".repeat(20) } } },
  ]) {
    source = ineligible;
    await reloadCompleted();
    assert.equal(await panel.isVisible(), false);
  }
  assert.equal(submitted.length, 0);

  source = published;
  await reloadCompleted();
  await approve.waitFor();
  const approvedScope = await panel.locator("#github-pr-checks-details").innerText();
  for (const value of [`${owner}/${repo}`, String(repositoryId), `#${number}`, headSha]) assert.ok(approvedScope.includes(value), value);
  assert.match(await availability.innerText(), /Read the check runs and commit statuses/);
  await approve.click();
  await page.locator("#github-pr-checks-error").filter({ hasText: "Fixture read receipt unavailable" }).waitFor();
  await reloadCompleted();
  await approve.click();
  await page.waitForURL(`**${taskUrl(taskId)}`);
  assert.equal(submitted.length, 2);
  assert.match(submitted[0].requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(submitted, Array(2).fill({ grant: true, requestId: submitted[0].requestId }));
  await waitState(page, "completed");
  assert.ok((await taskPanel.locator("#task-github-pr-checks-details").innerText()).includes(headSha));
  const sourceLink = taskPanel.getByRole("link", { name: "Open the source draft pull request task" });
  const prLink = taskPanel.getByRole("link", { name: "Open this pull request on GitHub" });
  assert.equal(await sourceLink.getAttribute("href"), taskUrl(sourceTaskId));
  assert.equal(await prLink.getAttribute("href"), url);
  assert.equal(await prLink.getAttribute("rel"), "noopener noreferrer");
  const observedRuns = await checkRuns.allTextContents();
  assert.equal(observedRuns.length, 2);
  assert.match(observedRuns[0], /^Build <sample>CI<\/sample>.*completed.*success/i);
  assert.match(observedRuns[1], /Review queue.*in progress/i);
  assert.match(await commitStatuses.innerText(), /^Build <sample>CI<\/sample>.*pending/i);
  assert.equal(await taskPanel.locator("sample").count(), 0);
  assert.equal(await taskPanel.getByRole("button", { name: /merge/i }).count(), 0);
  assert.doesNotMatch(await taskPanel.innerText(), /ready to merge/i);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  evidence = { ...checks, limited: true };
  await reloadCompleted();
  await resultStatus.filter({ hasText: "GitHub returned a limited list for this commit." }).waitFor();
  assert.equal(await checkRuns.count(), 2);
  assert.equal(await commitStatuses.count(), 1);
  evidence = { ...checks, checkRuns: [], statuses: [] };
  await reloadCompleted();
  await resultStatus.filter({ hasText: "GitHub reported no check runs or commit statuses for this commit." }).waitFor();
  evidence = { ...checks, headSha: "ee".repeat(20) };
  await reloadCompleted();
  await resultStatus.filter({ hasText: "does not establish check results for the approved commit" }).waitFor();
  assert.equal(await checkRuns.count(), 0);
  assert.equal(await commitStatuses.count(), 0);
  assert.ok((await taskPanel.locator("#task-github-pr-checks-details").innerText()).includes(headSha));
  assert.deepEqual(errors, []);
  await record("github-pr-checks-browser", "fixture", {
    eligibility: "The Mac withheld the check action for an unlinked or different repository App, a revoked source grant, or a draft receipt with a different head SHA.",
    approval: "One read approval submitted only the source receipt route, request ID and grant. The Mac reused the same request ID after a lost response and reload.",
    results: "The Mac displayed the full approved SHA, separate check and legacy status rows with the same name, and links to the source receipt and canonical PR without implying merge readiness.",
    partial: "The Mac labeled limited and empty snapshots explicitly and withheld results from a different commit.",
  });
}

async function driveFolder(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  const mode = page.locator("#task-mode");
  await mode.selectOption("drive-folder");
  await page.locator("#drive-folder-status").filter({ hasText: "node scripts/drive-write-account.mjs login" }).waitFor();
  assert.equal(await page.locator("#drive-folder-name").isDisabled(), true);
  assert.equal(await page.locator("#runner").inputValue(), "local");
  assert.equal(await page.locator("#model-context").isVisible(), false);

  const actor = "fixture-owner@example.invalid";
  const initial = { status: "connected", bindingId: "a".repeat(48), actor, parentId: "old-approved-parent", parentName: "Earlier parent folder" };
  const current = { ...initial, bindingId: "b".repeat(48), parentId: "current-approved-parent", parentName: "Current parent folder" };
  let drive = initial;
  const id = randomUUID(), reference = randomUUID();
  const visibleName = "Harmless folder <literal>";
  const action = { operation: "drive.folder.createLimited", bindingId: current.bindingId, actor, parentId: current.parentId, name: visibleName,
    acceptParentMetadataVisibility: true };
  const folderId = "fixture-folder-id";
  let stage = "blocked";
  let receipt = { provider: "drive", parentId: current.parentId, folderId, url: "https://example.invalid/provider-supplied" };
  const submits = [];
  const decisions = [];
  await page.route("**/api/external-actions", route => route.fulfill({ json: { destinations: [], drive } }));
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    submits.push(route.request().postDataJSON());
    return route.fulfill({ status: 201, json: { taskId: id } });
  });
  await page.route(`**/api/tasks/${id}`, route => route.fulfill({ json: {
    id, title: "Create a limited-access Drive folder", source: "direct", mode: "external-action", runner: "local", state: stage, action,
    actionDispatched: true, ...(stage === "blocked" ? { reason: "provider_approval_required", providerApproval: { id: reference,
      question: "Allow creation of this Drive folder?", details: "People with access to the parent may see its name and existence.", choices: ["ALLOW_ONCE", "DENY_ONCE"] },
    } : { result: { text: "Drive confirmed the approved folder.", verified: true, receipt } }),
  } }));
  await page.route(`**/api/tasks/${id}/provider-approval`, route => {
    decisions.push(route.request().postDataJSON());
    stage = "completed";
    return route.fulfill({ json: { ok: true } });
  });

  await mode.selectOption("chat");
  await mode.selectOption("drive-folder");
  await page.locator("#drive-folder-destination").filter({ hasText: initial.parentName }).waitFor();
  const folderName = page.locator("#drive-folder-name");
  const visibility = page.locator("#drive-folder-visibility");
  const grant = page.locator("#drive-folder-grant");
  const create = page.getByRole("button", { name: "Approve and create Drive folder" });
  await folderName.fill("First name");
  await grant.check();
  await create.click();
  assert.equal(submits.length, 0);
  await visibility.check();
  assert.equal(await grant.isChecked(), false);
  await grant.check();
  await folderName.fill(visibleName);
  assert.equal(await visibility.isChecked(), false);
  assert.equal(await grant.isChecked(), false);
  await visibility.check();
  await grant.check();
  drive = current;
  await create.click();
  await page.locator("#composer-error").filter({ hasText: "Drive account, parent, or details changed" }).waitFor();
  await page.locator("#drive-folder-destination").filter({ hasText: current.parentName }).waitFor();
  assert.equal(await visibility.isChecked(), false);
  assert.equal(await grant.isChecked(), false);
  assert.equal(submits.length, 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await visibility.check();
  await grant.check();
  await create.click();
  await page.waitForURL(`**/?task=${id}#task-detail`);
  assert.equal(submits.length, 1);
  assert.deepEqual(submits[0], { mode: "external-action", runner: "local", allowExternal: false, grant: true, action, requestId: submits[0].requestId });
  assert.match(submits[0].requestId, /^[a-f0-9-]{36}$/);
  await page.getByRole("heading", { name: "Allow creation of this Drive folder?" }).waitFor();
  const taskDetails = await page.locator("#task-meta").innerText();
  for (const value of [current.actor, current.parentId, visibleName, "name and existence"]) assert.ok(taskDetails.includes(value), value);
  await page.getByRole("button", { name: "Allow this Drive folder once" }).click();
  await waitState(page, "completed");
  assert.deepEqual(decisions, [{ reference, decision: "ALLOW_ONCE" }]);
  const link = page.getByRole("link", { name: "Open the verified Drive folder" });
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), `https://drive.google.com/drive/folders/${folderId}`);
  receipt = { ...receipt, folderId: "../../untrusted" };
  await page.reload();
  await waitState(page, "completed");
  assert.equal(await link.count(), 0);
  receipt = { ...receipt, folderId, parentId: "another-parent" };
  await page.reload();
  await waitState(page, "completed");
  assert.equal(await link.count(), 0);
  assert.deepEqual(errors, []);
  await record("drive-folder-browser", "fixture", {
    setup: "The disconnected dashboard showed local setup and withheld the Drive form controls.",
    approval: "The Mac required separate name visibility and exact folder consent, cleared both after edits or destination changes, and submitted only the approved folder action.",
    receipt: "The provider decision stayed staged. A verified matching receipt opened the fixed Drive origin and exact folder ID, while malformed or mismatched values produced no link.",
  });
}

async function githubExactIssue(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/^https:\/\//, route => route.abort());
  const owner = "fixture-owner";
  const repo = "fixture-issue";
  const target = `${owner}/${repo}`;
  const number = 42;
  const issueScope = `GitHub · ${target} · Issue #${number} · Title, body, and last update`;
  const bindingId = "a".repeat(48);
  const taskId = randomUUID();
  const listId = randomUUID();
  const issueBody = "<sample>Literal fixture markup</sample>\r\nSecond line: café 🪶\n";
  const githubIssue = { owner, repo, repositoryId: 4_000_000_042, number, issueId: 5_000_000_042,
    title: "Fixture <sample>issue</sample>", body: issueBody, bodySha256: createHash("sha256").update(issueBody).digest("hex"),
    updatedAt: "2026-12-05T07:00:00Z", url: `https://github.com/${target}/issues/${number}` };
  const issuePrompt = "Read the approved fixture GitHub issue";
  const listPrompt = "Read the fixture GitHub repository and my review requests";
  const fixtureTask = { state: "completed", source: "direct", runner: "local", mode: "connection", timeline: [] };
  const posted = [];
  let issueReceipt = githubIssue;
  await page.route("**/api/connections", async route => {
    const response = await route.fetch();
    const { connections } = await response.json();
    await route.fulfill({ response, json: { connections: connections.map(row => row.id === "github"
      ? { ...row, state: "connected", stateLabel: "Linked on Mac", bindingId, target: owner + " repositories",
        requiresQuery: true, queryLabel: "Repository (owner/name)", queryMaxLength: 140, reviewsEnabled: true } : row) } });
  });
  await page.route("**/api/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON();
    posted.push(body);
    await route.fulfill({ status: 201, json: { taskId: body.connection?.issueNumber ? taskId : listId, created: true } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: { ...fixtureTask, id: taskId, title: issuePrompt,
    grant: { kind: "connection-read", scope: issueScope, revoked_at: null },
    result: { text: "Read the exact approved GitHub issue.", verified: true, githubIssue: issueReceipt } } }));
  await page.route(`**/api/tasks/${listId}`, route => route.fulfill({ json: { ...fixtureTask, id: listId, title: listPrompt,
    grant: { kind: "connection-read", scope: "Fixture repository and direct review requests", revoked_at: null },
    result: { text: "Read the fixture repository list.", verified: true } } }));

  const issueNumber = page.locator("#github-read-issue-number");
  const repoInput = page.locator("#connection-query");
  const reviews = page.locator("#github-read-reviews");
  const grant = page.locator("#connection-grant");
  const scope = page.locator("#connection-scope");
  const panel = page.locator("#task-github-issue");
  const link = page.getByRole("link", { name: "Open the verified GitHub issue", exact: true });
  async function chooseGitHub() {
    await page.goto(origin + "/#chat");
    await page.locator("#task-mode").selectOption("connection");
    await page.locator("#connection-service").selectOption("github");
    await repoInput.fill(target);
    await issueNumber.waitFor();
    assert.equal(await page.locator("#runner").inputValue(), "local");
    assert.equal(await page.locator("#allow-external").isVisible(), false);
  }

  await chooseGitHub();
  await reviews.check();
  await grant.check();
  await issueNumber.fill("0");
  await scope.getByText("Enter a positive GitHub issue number.", { exact: true }).waitFor();
  assert.equal(await grant.isDisabled(), true);
  await issueNumber.fill(String(number));
  await scope.getByText(issueScope, { exact: true }).waitFor();
  assert.equal(await grant.isChecked(), false);
  assert.equal(await reviews.isChecked(), false);
  assert.equal(await reviews.isVisible(), false);
  await grant.check();
  await issueNumber.clear();
  await reviews.waitFor();
  assert.equal(await grant.isChecked(), false);
  assert.equal(await reviews.isChecked(), false);
  await reviews.check();
  await scope.getByText("Direct pull request review requests", { exact: false }).waitFor();
  await grant.check();
  await submit(page, listPrompt);
  await page.waitForURL(`**/?task=${listId}#task-detail`);
  await waitState(page, "completed");
  const request = { mode: "connection", runner: "local", grant: true, allowExternal: false };
  assert.deepEqual(posted[0], { ...request, prompt: listPrompt, connection: { service: "github", bindingId, query: target, includeReviews: true } });
  assert.equal(await panel.isVisible(), false);

  await chooseGitHub();
  await issueNumber.fill(String(number - 1));
  await grant.check();
  await issueNumber.fill(String(number));
  assert.equal(await grant.isChecked(), false);
  await grant.check();
  await repoInput.fill(owner + "/other-fixture-repo");
  assert.equal(await grant.isChecked(), false);
  await repoInput.fill(target);
  await scope.getByText(issueScope, { exact: true }).waitFor();
  await page.locator("#prompt").fill(issuePrompt);
  await page.getByRole("button", { name: "Send task", exact: true }).click();
  assert.equal(posted.length, 1, "The exact issue needs a new grant after changing the issue or repository.");
  await grant.check();
  await submit(page, issuePrompt);
  await page.waitForURL(`**/?task=${taskId}#task-detail`);
  await waitState(page, "completed");
  assert.deepEqual(posted[1], { ...request, prompt: issuePrompt, connection: { service: "github", bindingId, query: target, issueNumber: number } });
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), githubIssue.url);
  assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await panel.locator("#task-github-issue-title").textContent(), githubIssue.title);
  assert.equal(await panel.locator("#task-github-issue-body").textContent(), issueBody);
  const details = await panel.locator("#task-github-issue-details").innerText();
  const displayDate = await page.evaluate(value => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
    .format(new Date(value)), githubIssue.updatedAt);
  for (const value of [target, String(githubIssue.repositoryId), String(githubIssue.issueId), "#" + number, displayDate, githubIssue.bodySha256]) {
    assert.ok(details.includes(value), value);
  }
  assert.equal(await panel.locator("sample").count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  const overlongBody = "é".repeat(6001);
  for (const invalid of [
    { body: issueBody + "Modified fixture bytes." },
    { bodySha256: "0".repeat(64) },
    { body: overlongBody, bodySha256: createHash("sha256").update(overlongBody).digest("hex") },
    { url: githubIssue.url + "#issuecomment-100" },
    { url: "https://example.invalid/" + target + "/issues/" + number },
  ]) {
    issueReceipt = { ...githubIssue, ...invalid };
    await page.reload();
    await waitState(page, "completed");
    await assert.rejects(link.waitFor({ timeout: 400 }), { name: "TimeoutError" });
    assert.equal(await panel.isVisible(), false);
  }
  assert.equal(posted.length, 2);
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);
  assert.deepEqual(errors, []);
  await record("github-exact-issue-browser", "fixture", {
    scope: "The Mac showed the exact repository, issue number, and approved fields. Changing the issue or repository required a new grant.",
    read: "The approved local request sent one numeric issue number. Removing it preserved the separate repository and direct-review request.",
    receipt: "Rendered exact title and UTF-8 body as literal text with a canonical GitHub issue link. Changed body bytes, digest or URL suppressed the issue receipt.",
  });
}

async function githubIssueBranch(page, options) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/^https:\/\//, route => route.abort());
  const sourceTaskId = randomUUID();
  const taskUrl = id => `/?task=${id}#task-detail`;
  const hash = value => createHash("sha256").update(value, "utf8").digest("hex");
  const owner = "fixture-owner";
  const repo = "fixture-repo";
  const issueNumber = 42;
  const issueBody = "The isolated fixture needs checked documentation changes.\n";
  const issue = { owner, repo, repositoryId: 4_000_000_042, number: issueNumber, issueId: 5_000_000_042,
    bodySha256: hash(issueBody), updatedAt: "2026-12-05T07:00:00Z", url: `https://github.com/${owner}/${repo}/issues/${issueNumber}` };
  const readGrant = { kind: "connection-read", revoked_at: null };
  const issueTask = { id: sourceTaskId, title: "Read the fixture GitHub issue", state: "completed", source: "direct", runner: "local", mode: "connection",
    grant: readGrant, result: { verified: true, text: "Read the exact approved GitHub issue.",
      githubIssue: { ...issue, title: "A fixture issue for a local branch", body: issueBody } } };
  const actor = { name: "Personal Agent", email: "personal-agent@local.invalid" };
  const repositoryPath = "/private/tmp/personal-agent-issue-branch-checkout";
  const outputPath = "/private/tmp/personal-agent-issue-branch-output";
  const base = "main";
  const baseSha = "1".repeat(40);
  const head = "codex/issue-42";
  const headSha = "2".repeat(40);
  const title = "Fixture <sample>local branch title</sample>";
  const initialBody = "Initial local draft.";
  const body = "<sample>Literal description 🪶</sample>\nPreserve the newline.\n";
  const path = "docs/state.json";
  const check = "json";
  const before = '{"state":"before"}\n';
  const content = '{"state":"<sample>révisé 🌱</sample>"}\n';
  const previousSha256 = hash(before);
  const change = { path, check, content, previousSha256 };
  const second = { path: "docs/README.md", check: "text", content: "# Second reviewed file\n", previousSha256: null };
  const plan = { repositoryPath, outputPath, base, baseSha, head, title, body, change };
  const commitRepository = { path: outputPath + "/github-issue-fixture", dev: "1", ino: "201", gitDev: "1", gitIno: "202",
    objectDev: "1", objectIno: "203" };
  const artifactName = "github-branch-review.json";
  const diffName = "github-branch.patch";
  const reviewArtifact = JSON.stringify({ repository: commitRepository, owner, repo, issueNumber, base, baseSha, head, headSha, title, body,
    checks: [{ path, kind: check }, { path: second.path, kind: second.check }], approved: true }, null, 2) + "\n";
  const diff = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${before}+${content}` +
    `diff --git a/${second.path} b/${second.path}\n--- /dev/null\n+++ b/${second.path}\n@@ -0,0 +1 @@\n+${second.content}`;
  const result = { text: "Verified the checked local branch for the approved GitHub issue.", verified: true,
    checks: [{ name: "JSON syntax", passed: true }] };
  const fixtureTitle = "Prepare a local GitHub issue branch";
  // Chromium downloads use the real attachment route, which reads artifacts from the fixture database.
  const store = createStore(join(directory, "tasks.sqlite"));
  let taskId;
  try {
    ({ taskId } = store.enqueue({ source: "direct", title: fixtureTitle, input: { mode: "workspace", runner: "local", prompt: fixtureTitle } }));
    const leased = store.claim(5000);
    assert.equal(leased?.id, taskId);
    assert.equal(store.finish(leased, "completed", { ...result,
      artifacts: [{ name: artifactName, text: reviewArtifact }, { name: diffName, text: diff }] }), true);
  } finally {
    store.close();
  }
  await start(options);

  let source = { ...issueTask, grant: { ...readGrant, revoked_at: Date.now() } };
  let reviewMode;
  const { promise: heldReview, resolve: releaseReview } = Promise.withResolvers();
  let queued;
  let lastApproval;
  const reviewRequests = [];
  const submissions = [];
  const reviewPath = `/api/tasks/${sourceTaskId}/github-issue-branch-review`;
  await page.route(`**/api/tasks/${sourceTaskId}`, route => route.fulfill({ json: source }));
  await page.route(`**${reviewPath}`, async route => {
    assert.equal(route.request().method(), "POST");
    const request = route.request().postDataJSON();
    reviewRequests.push(request);
    const { review, acceptLocalAuthor, ...reviewed } = request;
    let preview = { sourceTaskId, issue, ...reviewed, actor };
    if (reviewMode === "held") await heldReview;
    if (reviewMode === "changed-issue") preview = { ...preview, issue: { ...issue, issueId: issue.issueId + 1 } };
    if (reviewMode === "changed-file") preview = { ...preview, change: { ...change, content: before } };
    if (reviewMode === "changed-second") preview = { ...preview, changes: [change, { ...second, previousSha256 }] };
    lastApproval = { approvalId: reviewRequests.length.toString(16).padStart(48, "0"),
      reviewSha256: hash(JSON.stringify({ preview, commitRepository })) };
    await route.fulfill({ json: { action: lastApproval, preview } });
  });
  await page.route("**/api/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue();
    const request = route.request().postDataJSON();
    submissions.push(request);
    if (submissions.length === 1) return route.fulfill({ status: 409, json: { error: "The source issue approval changed. Review again." } });
    if (!queued) {
      queued = request;
      return route.fulfill({ status: 503, json: { error: "Fixture branch receipt unavailable. Retry the same approval." } });
    }
    if (JSON.stringify(queued) !== JSON.stringify(request)) return route.fulfill({ status: 409, json: { error: "The retry changed the approved request." } });
    await route.fulfill({ status: 200, json: { taskId, created: false } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: { id: taskId, title: fixtureTitle,
    source: "direct", state: "completed", runner: "local", mode: "github-issue-branch", timeline: [],
    result: { ...result, files: [artifactName, diffName] } } }));

  const panel = page.locator("#github-issue-branch");
  const preview = page.locator("#github-issue-branch-preview");
  const field = name => page.locator(`#github-issue-branch-${name}`);
  const reviewButton = page.getByRole("button", { name: "Review local branch change", exact: true });
  const approve = page.getByRole("button", { name: "Approve and prepare local branch", exact: true });
  const error = field("error");
  const sameRead = page.getByRole("link", { name: "Open the verified GitHub issue", exact: true });
  async function openIssue() {
    await page.goto(origin + taskUrl(sourceTaskId));
    await waitState(page, "completed");
    await sameRead.waitFor();
  }
  await page.goto(origin + taskUrl(sourceTaskId));
  await unlockDashboard(page);
  await waitState(page, "completed");
  await sameRead.waitFor();
  assert.equal(await panel.isVisible(), false, "A revoked read cannot prepare a local branch.");
  assert.equal(reviewRequests.length, 0);
  assert.equal(submissions.length, 0);
  source = issueTask;
  await openIssue();
  await panel.waitFor();
  await panel.getByText("Prepare a local branch change", { exact: true }).click();
  for (const [name, value] of Object.entries({ "repository-path": repositoryPath, "output-path": outputPath, base, "base-sha": baseSha,
    head, title, body: initialBody, "change-path": path, "previous-sha": previousSha256, content })) await field(name).fill(value);
  await field("check").selectOption(check);
  await reviewButton.click();
  assert.equal(reviewRequests.length, 0, "Review requires consent to the local author.");
  await field("accept-author").check();

  reviewMode = "held";
  const pending = page.waitForRequest(request => request.url() === origin + reviewPath && request.method() === "POST");
  const response = page.waitForResponse(item => item.url() === origin + reviewPath);
  await reviewButton.click();
  await pending;
  await field("body").fill(body);
  releaseReview();
  await response;
  await page.waitForFunction(() => !document.querySelector("#github-issue-branch-review").disabled);
  assert.equal(await preview.isVisible(), false, "An in-flight review cannot approve stale form contents.");
  assert.deepEqual(reviewRequests[0], { ...plan, body: initialBody, acceptLocalAuthor: true, review: true });
  for (const changed of ["changed-issue", "changed-file"]) {
    reviewMode = changed;
    await reviewButton.click();
    await error.filter({ hasText: /did not return the exact issue/i }).waitFor();
    assert.equal(await preview.isVisible(), false);
  }
  reviewMode = undefined;
  await reviewButton.click();
  await approve.waitFor();
  assert.deepEqual(reviewRequests.at(-1), { ...plan, acceptLocalAuthor: true, review: true });
  assert.equal(await field("preview-title").textContent(), title);
  assert.equal(await field("preview-body").textContent(), body);
  assert.equal(await field("preview-content").textContent(), content);
  assert.equal(await preview.locator("sample").count(), 0);
  const details = await field("details").innerText();
  for (const value of [`${owner}/${repo} #${issueNumber}`, issue.bodySha256, repositoryPath, outputPath, baseSha, head, actor.email, path, previousSha256, hash(content)]) {
    assert.ok(details.includes(value), value);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(submissions.length, 0, "A preview alone cannot queue a branch task.");

  await page.getByRole("button", { name: "Add another file", exact: true }).click();
  const secondFile = page.getByRole("group", { name: "File 2" });
  assert.equal(await secondFile.locator("input").first().evaluate(input => document.activeElement === input), true);
  await secondFile.getByLabel("File path relative to the repository").fill(second.path);
  await secondFile.getByLabel("Final file text").fill(second.content);
  assert.equal(await approve.isVisible(), false, "adding a file clears the previous approval");
  reviewMode = "changed-second";
  await reviewButton.click();
  await error.filter({ hasText: /did not return the exact issue/i }).waitFor();
  assert.equal(await preview.isVisible(), false);
  reviewMode = undefined;
  await reviewButton.click();
  await approve.waitFor();
  const { change: singleChange, ...branch } = plan;
  assert.deepEqual(reviewRequests.at(-1), { ...branch, changes: [singleChange, second], acceptLocalAuthor: true, review: true });
  assert.equal(await preview.getByLabel(`Reviewed file text for ${second.path}`).textContent(), second.content);
  assert.match(await field("preview-extra").innerText(), new RegExp(hash(second.content)));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await field("head").fill("codex/stale-review");
  assert.equal(await preview.isVisible(), false);
  assert.equal(await approve.isVisible(), false);
  await field("head").fill(head);
  await reviewButton.click();
  await approve.click();
  await error.filter({ hasText: "The source issue approval changed." }).waitFor();
  assert.equal(await preview.isVisible(), false);
  await reviewButton.click();
  await approve.click();
  await error.filter({ hasText: "Fixture branch receipt unavailable." }).waitFor();
  assert.equal(await preview.isVisible(), true);
  await approve.click();
  await page.waitForURL(`**${taskUrl(taskId)}`);
  await waitState(page, "completed");
  assert.equal(submissions.length, 3);
  assert.notEqual(submissions[0].requestId, submissions[1].requestId);
  assert.deepEqual(submissions[1], { mode: "github-issue-branch", runner: "local", grant: true, requestId: submissions[1].requestId,
    sourceTaskId, ...lastApproval });
  assert.match(submissions[1].requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(submissions[2], submissions[1]);
  await page.locator("#task-checks").getByText("Passed · JSON syntax", { exact: true }).waitFor();
  assert.equal(await download(page, artifactName), reviewArtifact);
  assert.equal(await download(page, diffName), diff);
  assert.deepEqual((await api(page, "/api/tasks")).tasks.map(({ id, state }) => ({ id, state })), [{ id: taskId, state: "completed" }]);
  assert.deepEqual(errors, []);
  await record("github-issue-branch-browser", "fixture", {
    eligibility: "The verified, actively granted issue exposed local branch preparation. A revoked issue read could not open it.",
    review: "Approved the fixed local author, checkout and output paths, base, branch and both literal checked files. A changed second-file digest invalidated review. An in-flight review ignored after an edit and the original single-file preview still works.",
    approval: "A field edit and a stale source response cleared approval. After losing the receipt, the dashboard retried only the original request ID and opaque approval.",
    artifact: "The checked task showed the verified check. The dashboard's attachment route downloaded the exact synthetic review JSON and diff from the fixture database.",
  });
}

async function githubIssuePublication(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/^https:\/\//, route => route.abort());
  const hash = value => createHash("sha256").update(value, "utf8").digest("hex");
  const localTaskId = randomUUID();
  const revocableTaskId = randomUUID();
  const issueTaskId = randomUUID();
  const publicationTaskId = randomUUID();
  const taskUrl = id => `/?task=${id}#task-detail`;
  const owner = "fixture-owner";
  const repo = "fixture-checked-branch";
  const repository = `${owner}/${repo}`;
  const repositoryId = 4_000_000_042;
  const repoUrl = `https://github.com/${repository}`;
  const issueNumber = 42;
  const issueId = 5_000_000_042;
  const issueUrl = `${repoUrl}/issues/${issueNumber}`;
  const issueBodySha256 = hash("An explicitly read issue used to prepare this fixture branch.");
  const base = "main";
  const baseSha = "1".repeat(40);
  const head = "codex/issue-42";
  const headSha = "2".repeat(40);
  const title = "Fixture publication <sample>review title</sample>";
  const body = "Review the checked fixture branch.\n<sample>Literal description 🪶</sample>\n";
  const path = "docs/state.json";
  const check = "json";
  const fileText = '{"state":"<sample>révisé 🌱</sample>"}\n';
  const fileSha256 = hash(fileText);
  const secondPath = "docs/README.md";
  const secondText = "# Checked notes\n";
  const secondHash = hash(secondText);
  const patch = `diff --git a/${secondPath} b/${secondPath}\n--- /dev/null\n+++ b/${secondPath}\n@@ -0,0 +1 @@\n+${secondText}` +
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-{"state":"before"}\n+${fileText}`;
  const patchSha256 = hash(patch);
  const visibility = "private";
  const actor = { type: "github-app", appId: 731, appSlug: "fixture-publish-app", installationId: 844 };
  const target = { owner, repo, repositoryId, visibility, actor, branch: head, base, baseSha, headSha };
  const proposal = { base, baseSha, head, headSha, title, body };
  const changes = [{ path, check, fileSha256 }, { path: secondPath, check: "text", fileSha256: secondHash }];
  const files = [secondPath, path];
  const branchSource = { owner, repo, repositoryId, issueNumber, issueId, issueUrl, issueBodySha256, ...proposal,
    changes, patchSha256, sourceIssueTaskId: issueTaskId };
  const preparedTask = id => ({ id, title, mode: "github-issue-branch", state: "completed", source: "direct", runner: "local",
    grant: { kind: "github-issue-branch", revoked_at: null }, githubIssueBranchPublication: branchSource,
    result: { text: "Verified the local preparation.", verified: true } });
  const initial = preparedTask(localTaskId);
  let source = initial;
  let revocable = preparedTask(revocableTaskId);
  const checks = [{ path, kind: check, name: "JSON syntax", passed: true, commit: headSha, blob: "3".repeat(40), sha256: fileSha256 },
    { path: secondPath, kind: "text", name: "Nonempty text", passed: true, commit: headSha, blob: "6".repeat(40), sha256: secondHash }];
  const reviewFor = localTaskId => ({ ...target, issueNumber, head, title, body, patch, patchSha256, files, checks,
    source: { localTaskId, issueTaskId, issueId, issueNumber, issueUrl, issueBodySha256, repositoryId } });
  const mainDigest = githubBranchReviewDigest({ schema: "personal-agent.github-pr-review/v1", status: "review-ready", repository,
    issueNumber, ...proposal, proposal: { owner, repo, ...proposal }, patch, patchSha256, files, tests: checks });
  const action = { operation: "github.publishBranch", approvalId: "4".repeat(48), reviewSha256: mainDigest };
  const receipt = { provider: "github", owner, repo, repositoryId, actor, ref: `refs/heads/${head}`, sha: headSha,
    url: `${repoUrl}/tree/${head}`, commitUrl: `${repoUrl}/commit/${headSha}`, reviewedCompareUrl: `${repoUrl}/compare/${baseSha}...${headSha}` };
  const reviewCalls = [];
  const submissions = [];
  const revocations = [];
  let matchPreview = review => ({ action, review });
  await page.route(`**/api/tasks/${localTaskId}`, route => route.fulfill({ json: source }));
  await page.route(`**/api/tasks/${revocableTaskId}`, route => route.fulfill({ json: revocable }));
  for (const id of [localTaskId, revocableTaskId]) {
    await page.route(`**/api/tasks/${id}/branch-publication-review`, route => {
      assert.equal(route.request().method(), "POST");
      reviewCalls.push({ id, body: route.request().postDataJSON() });
      return route.fulfill({ json: matchPreview(reviewFor(id)) });
    });
  }
  await page.route(`**/api/tasks/${revocableTaskId}/revoke`, route => {
    assert.equal(route.request().method(), "POST");
    revocations.push(route.request().postDataJSON());
    revocable = { ...revocable, grant: { ...revocable.grant, revoked_at: Date.now() }, githubIssueBranchPublication: undefined };
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    const submitted = route.request().postDataJSON();
    submissions.push(submitted);
    if (submissions.length === 1) return route.fulfill({ status: 503, json: { error: "Fixture publication receipt unavailable. Retry the same approval." } });
    if (JSON.stringify(submitted) !== JSON.stringify(submissions[0])) {
      return route.fulfill({ status: 409, json: { error: "The retry changed the approved publication." } });
    }
    return route.fulfill({ status: 200, json: { taskId: publicationTaskId, created: false } });
  });
  await page.route(`**/api/tasks/${publicationTaskId}`, route => route.fulfill({ json: { id: publicationTaskId, title: "Publish the checked GitHub branch",
    mode: "external-action", state: "completed", source: "direct", runner: "local", actionDispatched: true,
    action: { ...target, operation: action.operation, reviewSha256: mainDigest }, grant: { kind: "external-action", revoked_at: null },
    result: { text: "GitHub confirmed the checked branch.", verified: true, receipt } } }));

  const field = name => page.locator(`#github-issue-publication-${name}`);
  const panel = field("options");
  const preview = field("preview");
  const reviewButton = page.getByRole("button", { name: "Review GitHub branch publication", exact: true });
  const approve = page.getByRole("button", { name: "Approve and publish GitHub branch", exact: true });
  const error = field("error");
  const sourceError = /did not return the exact prepared branch, source issue, and checked file/i;
  const integrityError = /does not match the publication review hash/i;
  async function openTask(id = localTaskId) {
    const url = origin + taskUrl(id);
    if (page.url() === url) await page.reload();
    else await page.goto(url);
    await waitState(page, "completed");
  }
  for (const ineligible of [
    { ...initial, grant: { ...initial.grant, revoked_at: Date.now() } },
    { ...initial, result: { ...initial.result, verified: false } },
    { ...initial, githubIssueBranchPublication: { ...branchSource, patchSha256: "invalid-digest" } },
  ]) {
    source = ineligible;
    await openTask();
    assert.equal(await panel.isVisible(), false);
  }
  assert.deepEqual(reviewCalls, []);

  for (const changed of [{ headSha: "f".repeat(40) }, { patchSha256: "e".repeat(64) },
    { changes: [changes[0], { ...changes[1], fileSha256: "d".repeat(64) }] }, { issueBodySha256: "c".repeat(64) }]) {
    source = { ...initial, githubIssueBranchPublication: { ...branchSource, ...changed } };
    await openTask();
    await reviewButton.click();
    await error.filter({ hasText: sourceError }).waitFor();
    assert.equal(await preview.isVisible(), false);
    assert.equal(await approve.isVisible(), false);
  }
  source = initial;
  await openTask();
  for (const [changeReview, message] of [
    [review => ({ action, review: { ...review, source: { ...review.source, localTaskId: revocableTaskId } } }), sourceError],
    [review => ({ action, review: { ...review, checks: review.checks.toReversed() } }), sourceError],
    [review => ({ action, review: { ...review, patch: patch + "Changed fixture patch." } }), integrityError],
    [review => ({ action: { ...action, reviewSha256: "a".repeat(64) }, review }), integrityError],
  ]) {
    matchPreview = changeReview;
    await reviewButton.click();
    await error.filter({ hasText: message }).waitFor();
    assert.equal(await preview.isVisible(), false);
    assert.equal(await approve.isVisible(), false);
  }
  matchPreview = review => ({ action, review });
  await reviewButton.click();
  await approve.waitFor({ timeout: 6000 }).catch(async cause => {
    throw new Error("The prepared publication preview was rejected. " + await error.textContent(), { cause });
  });
  assert.equal(await field("issue").getAttribute("href"), issueUrl);
  assert.equal(await field("local-source").getAttribute("href"), taskUrl(issueTaskId));
  assert.equal(await field("title").textContent(), title);
  assert.equal(await field("body").textContent(), body);
  assert.equal(await field("patch").textContent(), patch);
  assert.equal(await preview.locator("sample").count(), 0);
  const details = await field("details").innerText();
  for (const value of [repository, String(repositoryId), visibility, actor.appSlug, `refs/heads/${head}`, baseSha, headSha]) assert.ok(details.includes(value), value);
  assert.match(await field("checks").innerText(), /JSON syntax/);
  assert.match(await field("checks").innerText(), /README\.md · Nonempty text/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(submissions, [], "Review does not approve a publication.");

  await approve.click();
  await error.filter({ hasText: "Fixture publication receipt unavailable." }).waitFor();
  assert.equal(await field("close").isDisabled(), true);
  await approve.click();
  await page.waitForURL(`**${taskUrl(publicationTaskId)}`);
  await waitState(page, "completed");
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[0], { mode: "external-action", runner: "local", action, grant: true, requestId: submissions[0].requestId });
  assert.match(submissions[0].requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(submissions[1], submissions[0]);
  const receiptLinks = page.locator("#task-provider-receipt a");
  await receiptLinks.first().waitFor();
  assert.deepEqual(await receiptLinks.evaluateAll(items => items.map(item => item.href)), [receipt.url, receipt.commitUrl, receipt.reviewedCompareUrl]);

  await openTask(revocableTaskId);
  await reviewButton.click();
  await approve.waitFor();
  await page.getByRole("button", { name: "Revoke task access", exact: true }).click();
  await panel.waitFor({ state: "hidden" });
  assert.equal(await approve.isVisible(), false);
  assert.deepEqual(revocations, [{}]);
  assert.equal(submissions.length, 2, "A revoked preparation cannot submit its pending publication review.");
  assert.deepEqual(reviewCalls, [...Array.from({ length: 9 }, () => ({ id: localTaskId, body: { review: true } })),
    { id: revocableTaskId, body: { review: true } }]);
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);
  assert.deepEqual(errors, []);
  await record("github-issue-publication-browser", "fixture", {
    eligibility: "Only a verified, unrevoked local preparation with exact GitHub issue and commit evidence exposed publication review.",
    review: "Verified the source issue, both file digests, ordered checks, commits, destination and literal patch. Rejected a changed second-file digest, swapped checks and inconsistent review bytes.",
    approval: "Separate approval sent the exact publication pin and repeated the same request ID after an unavailable response. The fixture displayed the checked publication links.",
    revoke: "Revoking a prepared local task with an open review hid approval without sending a publication task.",
  });
}

async function githubIssueComment(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  const mode = page.locator("#task-mode");
  const issueField = page.getByLabel("Issue number", { exact: true });
  const bodyField = page.getByLabel("Comment text", { exact: true });
  const reviewButton = page.getByRole("button", { name: "Review issue comment" });
  const grant = page.getByLabel("Post this exact comment as the GitHub App shown above");
  const submit = page.getByRole("button", { name: "Approve and post comment" });
  const preview = page.getByRole("heading", { name: "Review the exact GitHub issue comment" });
  const error = page.locator("#composer-error");
  const initial = { status: "connected", bindingId: "a".repeat(48), owner: "fixture-owner", repo: "review-repo", repositoryId: 4_000_000_000,
    visibility: "private", appSlug: "fixture-issue-app" };
  const moved = { ...initial, bindingId: "b".repeat(48), repo: "other-review-repo", repositoryId: 4_000_000_001, visibility: "internal", appSlug: "other-fixture-app" };
  const issueNumber = 19;
  const body = "Reviewed the fixture.\nPlease keep <sample> literal.";
  const bodySha256 = createHash("sha256").update(body).digest("hex");
  const action = { operation: "github.createIssueComment", approvalId: "c".repeat(48), bodySha256 };
  const taskId = randomUUID();
  const commentId = "9934567891";
  const issueUrl = `https://github.com/${moved.owner}/${moved.repo}/issues/${issueNumber}`;
  const commentUrl = `${issueUrl}#issuecomment-${commentId}`;
  const receipt = { provider: "github", operation: action.operation, repositoryId: moved.repositoryId, issueNumber, commentId,
    url: commentUrl, actor: { botLogin: `${moved.appSlug}[bot]` }, bodySha256 };
  let linked = { status: "setup" };
  let reviewQuality = "wrong-bot";
  let receiptView = receipt;
  let completed = true;
  let blocker = "action_outcome_unknown";
  const posts = [];
  const previews = [];
  await page.route("**/api/external-actions", route => route.fulfill({ json: { destinations: [], githubIssue: linked } }));
  await page.route("**/api/github/issue-comment-review", route => {
    const request = route.request().postDataJSON();
    previews.push(request);
    assert.deepEqual(request, { bindingId: linked.bindingId, issueNumber, body, review: true });
    const hashed = reviewQuality === "wrong-hash" ? "d".repeat(64) : bodySha256;
    return route.fulfill({ json: {
      action: { ...action, bodySha256: hashed },
      review: { owner: linked.owner, repo: linked.repo, repositoryId: linked.repositoryId, visibility: linked.visibility,
        issueUrl: `https://github.com/${linked.owner}/${linked.repo}/issues/${issueNumber}`, issueTitle: "Synthetic dashboard issue", issueNumber, body, bodySha256: hashed,
        botLogin: reviewQuality === "wrong-bot" ? "different-bot[bot]" : `${linked.appSlug}[bot]` },
    } });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    posts.push(route.request().postDataJSON());
    if (posts.length === 1) return route.fulfill({ status: 503, json: { error: "The fixture lost its receipt. Retry this approval." } });
    return route.fulfill({ status: 201, json: { taskId } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: {
    id: taskId, title: "Post a GitHub issue comment", source: "direct", mode: "external-action", runner: "local", actionDispatched: true,
    action: { ...moved, operation: action.operation, botLogin: receipt.actor.botLogin, issueNumber, body, bodySha256 },
    grant: { kind: "external-action", revoked_at: null },
    ...(completed ? { state: "completed", result: { verified: true, receipt: receiptView, text: "GitHub confirmed the approved comment." } } :
      { state: "blocked", reason: blocker }),
  } }));

  await mode.selectOption("github-issue-comment");
  await page.locator("#github-issue-comment-status").getByText("node scripts/github-app-account.mjs --issues connect", { exact: false }).waitFor();
  assert.equal(await reviewButton.isDisabled(), true);
  assert.equal(await issueField.isDisabled(), true);
  assert.equal(await page.locator("#runner").inputValue(), "local");
  assert.equal(await page.locator("#model-context").isVisible(), false);

  linked = initial;
  await mode.selectOption("chat");
  await mode.selectOption("github-issue-comment");
  await page.locator("#github-issue-comment-destination").filter({ hasText: `${initial.appSlug}[bot]` }).waitFor();
  await issueField.fill(String(issueNumber));
  await bodyField.fill(body);
  await reviewButton.click();
  await error.filter({ hasText: "did not return the exact GitHub issue comment review" }).waitFor();
  assert.equal(await submit.isVisible(), false);
  reviewQuality = "wrong-hash";
  await reviewButton.click();
  await error.filter({ hasText: "does not match its review hash" }).waitFor();
  assert.equal(await preview.isVisible(), false);
  reviewQuality = "exact";
  await reviewButton.click();
  await preview.waitFor();
  assert.equal(await grant.isChecked(), false);
  await grant.check();
  await bodyField.fill(body + " Changed.");
  assert.equal(await grant.isChecked(), false);
  assert.equal(await preview.isVisible(), false);
  await bodyField.fill(body);
  await reviewButton.click();
  await preview.waitFor();
  await grant.check();
  await issueField.fill("20");
  assert.equal(await grant.isChecked(), false);
  await issueField.fill(String(issueNumber));
  await reviewButton.click();
  await preview.waitFor();
  await mode.selectOption("chat");
  await mode.selectOption("github-issue-comment");
  assert.equal(await preview.isVisible(), false);
  assert.equal(await grant.isChecked(), false);
  await reviewButton.click();
  await preview.waitFor();
  await grant.check();
  linked = moved;
  await submit.click();
  await error.filter({ hasText: "GitHub access or the comment changed" }).waitFor();
  assert.equal(await grant.isChecked(), false);
  assert.equal(posts.length, 0);

  await reviewButton.click();
  await preview.waitFor();
  const details = await page.locator("#github-issue-comment-details").innerText();
  for (const value of [moved.repo, moved.appSlug, "internal", "#19", "Synthetic dashboard issue", bodySha256]) assert.ok(details.includes(value), value);
  assert.equal(await page.locator("#github-issue-comment-preview-body").textContent(), body);
  assert.equal(await page.locator("#github-issue-comment-preview-body sample").count(), 0);
  assert.match(await page.locator("#github-issue-comment-preview").innerText(), /notify subscribers.*workflows/);
  assert.equal(await page.getByRole("link", { name: "Open the reviewed GitHub issue" }).getAttribute("href"), issueUrl);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await submit.click();
  assert.equal(posts.length, 0);
  await grant.check();
  await submit.click();
  await error.filter({ hasText: "lost its receipt" }).waitFor();
  await submit.click();
  await page.waitForURL(`**/?task=${taskId}#task-detail`);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], { mode: "external-action", runner: "local", grant: true, action, requestId: posts[0].requestId });
  assert.match(posts[0].requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal(previews.at(-1).bindingId, moved.bindingId);

  await waitState(page, "completed");
  assert.equal(await page.locator("#task-approved-message").textContent(), body);
  const link = page.getByRole("link", { name: "Open the verified GitHub comment" });
  assert.equal(await link.getAttribute("href"), commentUrl);
  for (const invalid of [{ url: "https://example.invalid/comment" }, { actor: { botLogin: "other[bot]" } }, { issueNumber: 20 }]) {
    receiptView = { ...receipt, ...invalid };
    await page.reload();
    await waitState(page, "completed");
    assert.equal(await link.count(), 0);
  }
  completed = false;
  await page.reload();
  await waitState(page, "blocked");
  assert.equal(await page.getByRole("link", { name: "Check the approved GitHub issue" }).getAttribute("href"), issueUrl);
  blocker = "grant_revoked";
  await page.reload();
  await waitState(page, "blocked");
  assert.equal(await page.getByRole("link", { name: "Check the approved GitHub issue" }).getAttribute("href"), issueUrl);
  assert.deepEqual(errors, []);
  await record("github-issue-comment-browser", "fixture", {
    review: "At 390px the dashboard showed the exact repository, visibility, bot, issue and literal comment, and rejected a mismatched bot or digest.",
    approval: "Edits, mode switches, and target changes cleared consent. A lost response used the same task approval and request identifier.",
    receipt: "The completed task linked the exact GitHub comment. Wrong URLs, actors and issue numbers produced no verified link. An uncertain effect linked only the approved issue.",
  });
}

async function githubIssueLabel(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  const mode = page.locator("#task-mode");
  const destination = page.locator("#github-issue-label-destination");
  const issueField = page.locator("#github-issue-label-number");
  const labelField = page.locator("#github-issue-label-name");
  const reviewButton = page.getByRole("button", { name: "Review issue label" });
  const preview = page.getByRole("heading", { name: "Review the exact GitHub issue label" });
  const details = page.locator("#github-issue-label-details");
  const grant = page.locator("#github-issue-label-grant");
  const submit = page.getByRole("button", { name: "Approve and add label" });
  const error = page.locator("#composer-error");
  const operation = "github.addIssueLabel";
  const app = { status: "connected", bindingId: "a".repeat(48), owner: "fixture-owner", repo: "labels-fixture",
    repositoryId: 4_000_000_000, visibility: "private", appSlug: "fixture-issues", labels: true };
  const moved = { ...app, bindingId: "b".repeat(48), repo: "selected-labels-repo", repositoryId: 4_000_000_001, visibility: "internal", appSlug: "scoped-issues" };
  const labelName = "Needs <review>";
  const labelSha256 = createHash("sha256").update(labelName).digest("hex");
  const issueTitle = "Synthetic issue <sample>";
  const issueUrl = ({ owner, repo }, issueNumber) => `https://github.com/${owner}/${repo}/issues/${issueNumber}`;
  const bot = app => `${app.appSlug}[bot]`;
  const issues = new Map([
    [21, { taskId: randomUUID(), action: { operation, approvalId: "c".repeat(48), labelSha256 }, outcome: "added" }],
    [22, { taskId: randomUUID(), action: { operation, approvalId: "d".repeat(48), labelSha256 }, outcome: "already_present" }],
  ]);
  let linked = { status: "setup" };
  let reviewVariant = "wrong-name";
  let completionOverride = null;
  const previews = [];
  const submissions = [];
  await page.route("**/api/external-actions", route => route.fulfill({ json: { destinations: [], githubIssue: linked } }));
  await page.route("**/api/github/issue-label-review", route => {
    assert.equal(route.request().method(), "POST");
    const request = route.request().postDataJSON();
    previews.push(request);
    const { issueNumber } = request;
    const target = issues.get(issueNumber);
    assert.ok(target);
    assert.deepEqual(request, { bindingId: linked.bindingId, issueNumber, labelName, review: true });
    const hash = reviewVariant === "wrong-hash" ? "f".repeat(64) : labelSha256;
    return route.fulfill({ json: {
      action: { ...target.action, labelSha256: hash },
      review: { operation, owner: linked.owner, repo: linked.repo, repositoryId: linked.repositoryId,
        visibility: linked.visibility, botLogin: bot(linked), issueNumber, issueUrl: issueUrl(linked, issueNumber), issueTitle,
        labelName: reviewVariant === "wrong-name" ? "A different label" : labelName, labelSha256: hash,
        alreadyPresent: target.outcome === "already_present" },
    } });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON();
    submissions.push(body);
    const target = [...issues.values()].find(value => value.action.approvalId === body.action.approvalId);
    assert.ok(target);
    if (submissions.length === 1) return route.fulfill({ status: 503, json: { error: "The fixture lost its receipt." } });
    return route.fulfill({ status: 201, json: { taskId: target.taskId } });
  });
  for (const [issueNumber, target] of issues) {
    await page.route(`**/api/tasks/${target.taskId}`, route => route.fulfill({ json: {
      id: target.taskId, title: "Add a GitHub issue label", source: "direct", mode: "external-action", runner: "local",
      actionDispatched: target.outcome === "added", action: { owner: moved.owner, repo: moved.repo, repositoryId: moved.repositoryId,
        visibility: moved.visibility, operation, botLogin: bot(moved), issueNumber, labelName, labelSha256 },
      grant: { kind: "external-action", revoked_at: null },
      ...(completionOverride?.unknown ? { state: "blocked", reason: "action_outcome_unknown" } : { state: "completed", result: {
        text: target.outcome === "added" ? "GitHub verified the added issue label." : "The approved label was already present.", verified: true,
        receipt: { provider: "github", operation, repositoryId: moved.repositoryId, issueNumber, labelName, outcome: target.outcome,
          url: issueUrl(moved, issueNumber), actor: { botLogin: bot(moved) }, ...completionOverride },
      } }),
    } }));
  }

  await mode.selectOption("github-issue-label");
  await page.locator("#github-issue-label-status").filter({ hasText: "node scripts/github-app-account.mjs --issues connect" }).waitFor();
  assert.equal(await reviewButton.isDisabled(), true);
  assert.equal(await issueField.isDisabled(), true);
  assert.equal(await page.locator("#runner").inputValue(), "local");
  assert.equal(await page.locator("#model-context").isVisible(), false);

  linked = { ...app, labels: false };
  await mode.selectOption("github-issue-comment");
  await page.locator("#github-issue-comment-destination").filter({ hasText: bot(app) }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Review issue comment" }).isEnabled(), true);
  await mode.selectOption("github-issue-label");
  await page.locator("#github-issue-label-status").filter({ hasText: "GitHub issue labels are unavailable" }).waitFor();
  assert.equal(await reviewButton.isDisabled(), true);

  linked = app;
  await mode.selectOption("chat");
  await mode.selectOption("github-issue-label");
  await destination.filter({ hasText: bot(app) }).waitFor();
  await issueField.fill("21");
  await labelField.fill(labelName);
  for (const variant of ["wrong-name", "wrong-hash"]) {
    reviewVariant = variant;
    await reviewButton.click();
    await error.waitFor();
    assert.equal(await preview.isVisible(), false);
    assert.equal(await submit.isVisible(), false);
  }
  reviewVariant = "exact";
  await reviewButton.click();
  await preview.waitFor();
  await grant.check();
  await labelField.fill("Another existing label");
  assert.equal(await grant.isChecked(), false);
  assert.equal(await preview.isVisible(), false);
  await labelField.fill(labelName);
  await reviewButton.click();
  await preview.waitFor();
  await grant.check();
  linked = moved;
  await submit.click();
  await destination.filter({ hasText: bot(moved) }).waitFor();
  assert.equal(await grant.isChecked(), false);
  assert.equal(await preview.isVisible(), false);
  assert.equal(submissions.length, 0);

  const verified = page.getByRole("link", { name: "Open the verified GitHub issue" });
  for (const [issueNumber, target] of issues) {
    if (issueNumber !== 21) {
      await page.goto(origin);
      await mode.selectOption("github-issue-label");
      await destination.filter({ hasText: bot(moved) }).waitFor();
      await issueField.fill(String(issueNumber));
      await labelField.fill(labelName);
    }
    await reviewButton.click();
    await preview.waitFor();
    const text = await details.innerText();
    for (const value of [moved.repo, moved.visibility, bot(moved), labelName, `#${issueNumber}`, issueTitle, target.outcome === "added" ? "Ready to add" : "Already present"]) {
      assert.ok(text.includes(value), value);
    }
    assert.equal(await details.locator("review,sample").count(), 0);
    assert.equal(await page.getByRole("link", { name: "Open the reviewed GitHub issue" }).getAttribute("href"), issueUrl(moved, issueNumber));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await grant.isChecked(), false);
    await grant.check();
    await submit.click();
    if (issueNumber === 21) {
      await error.filter({ hasText: "lost its receipt" }).waitFor();
      await submit.click();
    }
    await page.waitForURL(`**/?task=${target.taskId}#task-detail`);
    if (issueNumber === 21) assert.deepEqual(submissions[0], submissions[1]);
    await waitState(page, "completed");
    assert.equal(await verified.getAttribute("href"), issueUrl(moved, issueNumber));
    const last = submissions.at(-1);
    assert.deepEqual(last, { mode: "external-action", runner: "local", grant: true, action: target.action, requestId: last.requestId });
    assert.match(last.requestId, /^[a-f0-9-]{36}$/);
  }
  assert.equal(submissions.length, 3);
  assert.equal(previews.at(-1).bindingId, moved.bindingId);
  for (const invalid of [{ url: "https://example.invalid/issue" }, { labelName: "A different label" }, { actor: { botLogin: "other[bot]" } }]) {
    completionOverride = invalid;
    await page.reload();
    await waitState(page, "completed");
    assert.equal(await verified.count(), 0);
  }
  completionOverride = { unknown: true };
  await page.goto(`${origin}/?task=${issues.get(21).taskId}#task-detail`);
  await waitState(page, "blocked");
  assert.equal(await page.getByRole("link", { name: "Check the approved GitHub issue" }).getAttribute("href"), issueUrl(moved, 21));
  assert.equal(submissions.length, 3);
  assert.deepEqual(errors, []);
  await record("github-issue-label-browser", "fixture", {
    review: "The 390px composer required the separate label capability and displayed the exact App, issue, label and current label status as literal text.",
    approval: "Bad review names and hashes were rejected. An edited label or changed binding cleared consent. A lost receipt repeated only the same approved action and request ID.",
    receipt: "Added and already-present outcomes opened the exact issue. Mismatched receipt fields hid the verified link. An uncertain outcome opened only the approved issue for review.",
  });
}

async function githubPrComment(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  const mode = page.locator("#task-mode");
  const number = page.locator("#github-pr-comment-number");
  const text = page.locator("#github-pr-comment-body");
  const reviewButton = page.getByRole("button", { name: "Review pull request comment" });
  const grant = page.locator("#github-pr-comment-grant");
  const submit = page.getByRole("button", { name: "Approve and post PR comment" });
  const preview = page.locator("#github-pr-comment-preview");
  const error = page.locator("#composer-error");
  const app = { status: "connected", bindingId: "a".repeat(48), owner: "fixture-owner", repo: "pr-comment-fixture",
    repositoryId: 4_000_000_004, visibility: "private", appSlug: "fixture-pr-app" };
  const linkedBot = `${app.appSlug}[bot]`;
  const pullNumber = 24;
  const body = "Reviewed the synthetic conversation.\nKeep <sample> literal.";
  const bodySha256 = createHash("sha256").update(body).digest("hex");
  const action = { operation: "github.createPullRequestComment", approvalId: "b".repeat(48), bodySha256 };
  const baseUrl = `https://github.com/${app.owner}/${app.repo}`;
  const pullRequestUrl = `${baseUrl}/pull/${pullNumber}`;
  const issueUrl = `${baseUrl}/issues/${pullNumber}`;
  const taskId = randomUUID();
  const commentId = "9034000012";
  const commentUrl = `${pullRequestUrl}#issuecomment-${commentId}`;
  const receipt = { provider: "github", operation: action.operation, repositoryId: app.repositoryId, pullNumber, commentId,
    url: commentUrl, actor: { botLogin: linkedBot }, bodySha256 };
  let linked = app;
  let reviewVariant = "issue-url";
  let completion = { state: "completed", result: { verified: true, receipt, text: "GitHub confirmed the approved PR conversation comment." } };
  const reviews = [];
  const submissions = [];

  await page.route("**/api/external-actions", route => route.fulfill({ json: { destinations: [], githubIssue: linked } }));
  await page.route("**/api/github/issue-comment-review", route => {
    assert.deepEqual(route.request().postDataJSON(), { bindingId: app.bindingId, issueNumber: pullNumber, body, review: true });
    return route.fulfill({ json: { action: { operation: "github.createIssueComment", approvalId: "c".repeat(48), bodySha256 },
      review: { owner: app.owner, repo: app.repo, repositoryId: app.repositoryId, visibility: app.visibility, botLogin: linkedBot,
        issueNumber: pullNumber, issueUrl, issueTitle: "Synthetic issue with the same number", body, bodySha256 } } });
  });
  await page.route("**/api/github/pull-request-comment-review", route => {
    const request = route.request().postDataJSON();
    reviews.push(request);
    assert.deepEqual(request, { bindingId: app.bindingId, pullNumber, body, review: true });
    const hash = reviewVariant === "wrong-hash" ? "d".repeat(64) : bodySha256;
    const result = { operation: action.operation, owner: app.owner, repo: app.repo, repositoryId: app.repositoryId, visibility: app.visibility,
      botLogin: linkedBot, pullNumber, pullRequestUrl, pullRequestTitle: "Synthetic PR <sample>", body, bodySha256: hash };
    if (reviewVariant === "issue-url") result.pullRequestUrl = issueUrl;
    if (reviewVariant === "swapped-pr") Object.assign(result, { pullNumber: 25, pullRequestUrl: `${baseUrl}/pull/25` });
    const operation = reviewVariant === "issue-action" ? "github.createIssueComment" : action.operation;
    return route.fulfill({ json: { action: { ...action, operation, bodySha256: hash }, review: result } });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    submissions.push(route.request().postDataJSON());
    if (submissions.length === 1) return route.fulfill({ status: 503, json: { error: "The fixture lost its receipt. Retry this approval." } });
    return route.fulfill({ status: 201, json: { taskId } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: {
    id: taskId, title: "Post a GitHub pull request comment", source: "direct", mode: "external-action", runner: "local", actionDispatched: true,
    action: { owner: app.owner, repo: app.repo, repositoryId: app.repositoryId, visibility: app.visibility,
      operation: action.operation, botLogin: linkedBot, pullNumber, body, bodySha256 },
    grant: { kind: "external-action", revoked_at: null }, ...completion,
  } }));

  await mode.selectOption("github-pr-comment");
  await page.locator("#github-pr-comment-status").filter({ hasText: "unavailable for the linked App" }).waitFor();
  assert.equal(await reviewButton.isDisabled(), true);
  assert.equal(await number.isDisabled(), true);
  assert.equal(await page.locator("#runner").inputValue(), "local");
  assert.equal(await page.locator("#model-context").isVisible(), false);
  assert.deepEqual(reviews, []);

  linked = { ...app, prComments: true };
  await mode.selectOption("github-issue-comment");
  await page.locator("#github-issue-comment-destination").filter({ hasText: linkedBot }).waitFor();
  await page.locator("#github-issue-comment-number").fill(String(pullNumber));
  await page.locator("#github-issue-comment-body").fill(body);
  await page.getByRole("button", { name: "Review issue comment" }).click();
  await page.locator("#github-issue-comment-grant").check();
  await mode.selectOption("github-pr-comment");
  await page.locator("#github-pr-comment-destination").filter({ hasText: linkedBot }).waitFor();
  assert.equal(await grant.isChecked(), false);
  assert.equal(await grant.isDisabled(), true);
  assert.equal(await preview.isVisible(), false);
  assert.deepEqual(submissions, []);

  await number.fill(String(pullNumber));
  await text.fill(body);
  for (const variant of ["issue-url", "swapped-pr", "issue-action", "wrong-hash"]) {
    reviewVariant = variant;
    await reviewButton.click();
    await error.filter({ hasText: variant === "wrong-hash" ? "does not match its review hash" : "did not return the exact GitHub pull request comment review" }).waitFor();
    assert.equal(await preview.isVisible(), false);
    assert.equal(await grant.isDisabled(), true);
  }
  assert.deepEqual(submissions, []);
  reviewVariant = "exact";
  await reviewButton.click();
  await preview.waitFor();
  await grant.check();
  await text.fill(body + " Edited.");
  assert.equal(await preview.isVisible(), false);
  assert.equal(await grant.isChecked(), false);
  await text.fill(body);
  await reviewButton.click();
  await preview.waitFor();
  const details = await page.locator("#github-pr-comment-details").innerText();
  for (const value of [app.repo, app.visibility, linkedBot, "#24", "Synthetic PR <sample>", bodySha256]) assert.ok(details.includes(value), value);
  assert.equal(await page.locator("#github-pr-comment-preview-body").textContent(), body);
  assert.equal(await page.locator("#github-pr-comment-preview-body sample").count(), 0);
  const reviewed = page.getByRole("link", { name: "Open the reviewed GitHub pull request" });
  assert.equal(await reviewed.getAttribute("href"), pullRequestUrl);
  assert.match(await preview.innerText(), /notify subscribers.*workflows/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await submit.click();
  assert.equal(submissions.length, 0);
  await grant.check();
  await submit.click();
  await error.filter({ hasText: "fixture lost its receipt" }).waitFor();
  await submit.click();
  await page.waitForURL(`**/?task=${taskId}#task-detail`);
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[0], { mode: "external-action", runner: "local", grant: true, action, requestId: submissions[0].requestId });
  assert.match(submissions[0].requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(submissions[1], submissions[0]);

  await waitState(page, "completed");
  assert.equal(await page.locator("#task-approved-message").textContent(), body);
  const verified = page.getByRole("link", { name: "Open the verified GitHub pull request comment" });
  assert.equal(await verified.getAttribute("href"), commentUrl);
  for (const invalid of [{ url: `${issueUrl}#issuecomment-${commentId}` }, { pullNumber: 25 }, { url: "https://example.invalid/comment" },
    { actor: { botLogin: "other[bot]" } }, { operation: "github.createIssueComment" }]) {
    completion = { state: "completed", result: { verified: true, receipt: { ...receipt, ...invalid } } };
    await page.reload();
    await waitState(page, "completed");
    assert.equal(await verified.count(), 0);
  }
  completion = { state: "blocked", reason: "action_outcome_unknown" };
  await page.reload();
  await waitState(page, "blocked");
  const unknown = page.getByRole("link", { name: "Check the approved GitHub pull request" });
  assert.equal(await unknown.getAttribute("href"), pullRequestUrl);
  assert.equal(await verified.count(), 0);
  assert.equal(submissions.length, 2);
  assert.deepEqual(errors, []);
  await record("github-pr-comment-browser", "fixture", {
    review: "At 390px the PR composer required its own capability and showed the exact repository, bot, PR and literal body. Swapped PR, issue URLs and operation, and a wrong digest were rejected.",
    approval: "An approved issue conversation did not carry consent into PR mode. Edits cleared consent. A lost response reused the identical PR approval and request ID.",
    receipt: "The completed task linked the exact PR comment. Mismatched receipt fields hid the link. An uncertain outcome linked only the approved PR.",
  });
}

async function driveTextRevision(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  const mode = page.locator("#task-mode");
  const text = page.locator("#drive-text-content");
  const risk = page.locator("#drive-text-sharing-risk");
  const grant = page.locator("#drive-text-grant");
  const preview = page.locator("#drive-text-preview");
  const reviewButton = page.getByRole("button", { name: "Review text replacement" });
  const submit = page.getByRole("button", { name: "Approve and replace Drive text" });
  const error = page.locator("#composer-error");
  const initial = { status: "connected", bindingId: "a".repeat(48), actor: "first@example.invalid",
    fileId: "selected-file-old", parentId: "selected-parent-old", fileName: "Original fixture.txt" };
  const changed = { ...initial, bindingId: "b".repeat(48), actor: "second@example.invalid",
    fileId: "selected-file-new", parentId: "selected-parent-new", fileName: "Selected fixture" };
  const checkedBefore = "\uFEFFCurrent <literal> text\r\n";
  const checkedAfter = "Replacement with a 🪶\n  literal <tag>.";
  const previousSha256 = createHash("sha256").update(checkedBefore).digest("hex");
  const contentSha256 = createHash("sha256").update(checkedAfter).digest("hex");
  const action = { operation: "drive.blob.replaceText", approvalId: "c".repeat(48), contentSha256 };
  const taskId = randomUUID();
  const reference = randomUUID();
  const submissions = [];
  const choices = [];
  let connection = { status: "drive_mcp_setup" };
  let alteredHash = true;
  let waiting = true;
  let unknown = false;
  const { actor, fileId, parentId, fileName: name } = changed;
  const taskAction = { operation: action.operation, actor, fileId, parentId, name, content: checkedAfter, contentSha256, previousSha256,
    acceptConcurrentSharingRisk: true, approvedAudience: "owner-only" };
  const receipt = { provider: "drive", operation: action.operation, fileId, parentId, revisionId: "verified-revision",
    previousSha256, sha256: contentSha256, bytes: Buffer.byteLength(checkedAfter), approvedAudience: "owner-only" };
  let displayed = receipt;
  await page.route("**/api/external-actions", route => route.fulfill({ json: { destinations: [], driveText: connection } }));
  await page.route("**/api/drive/text-revision-review", route => {
    const body = route.request().postDataJSON();
    assert.deepEqual(body, { bindingId: connection.bindingId, fileId: connection.fileId, content: checkedAfter, acceptConcurrentSharingRisk: true, review: true });
    return route.fulfill({ json: { action, review: { ...taskAction, actor: connection.actor, fileId: connection.fileId,
      parentId: connection.parentId, name: connection.fileName, previousSha256: alteredHash ? "f".repeat(64) : previousSha256,
      previousText: checkedBefore } } });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    submissions.push(route.request().postDataJSON());
    return submissions.length === 1 ? route.fulfill({ status: 503, json: { error: "Fixture task receipt lost." } })
      : route.fulfill({ status: 201, json: { taskId } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: {
    id: taskId, title: "Replace Google Drive text", source: "direct", mode: "external-action", runner: "local",
    actionDispatched: true, action: taskAction, grant: { kind: "external-action", revoked_at: null },
    ...(waiting ? { state: "blocked", reason: "provider_approval_required",
      providerApproval: { id: reference, choices: ["ALLOW_ONCE", "DENY_ONCE"], expiresAt: Date.now() + 60_000, question: "Allow replacing this Drive text?" } }
      : unknown ? { state: "blocked", reason: "action_outcome_unknown" }
        : { state: "completed", result: { verified: true, text: "Verified saved text.", receipt: displayed } }),
  } }));
  await page.route(`**/api/tasks/${taskId}/provider-approval`, route => {
    choices.push(route.request().postDataJSON());
    waiting = false;
    return route.fulfill({ json: { ok: true } });
  });

  await mode.selectOption("drive-text");
  await page.locator("#drive-text-status").filter({ hasText: "node scripts/drive-write-account.mjs --text login" }).waitFor();
  assert.equal(await text.isDisabled(), true);
  connection = initial;
  await mode.selectOption("chat");
  await mode.selectOption("drive-text");
  await page.locator("#drive-text-destination").filter({ hasText: initial.fileName }).waitFor();
  await text.fill(checkedAfter);
  assert.equal(await reviewButton.isDisabled(), true);
  await risk.check();
  await reviewButton.click();
  await error.filter({ hasText: "does not match its review hash" }).waitFor();
  assert.equal(await preview.isVisible(), false);
  alteredHash = false;
  await reviewButton.click();
  await preview.waitFor();
  assert.equal(await page.locator("#drive-text-before").textContent(), checkedBefore);
  assert.equal(await page.locator("#drive-text-after").textContent(), checkedAfter);
  assert.equal(await page.locator("#drive-text-after tag").count(), 0);
  await grant.check();
  await text.fill("Different replacement");
  assert.equal(await grant.isChecked(), false);
  assert.equal(await preview.isVisible(), false);
  await text.fill(checkedAfter);
  await reviewButton.click();
  await preview.waitFor();
  await grant.check();
  connection = changed;
  await submit.click();
  await error.filter({ hasText: /Drive.*changed/i }).waitFor();
  assert.equal(await risk.isChecked(), false);
  assert.equal(await grant.isChecked(), false);
  assert.deepEqual(submissions, []);
  await risk.check();
  await reviewButton.click();
  await preview.waitFor();
  for (const value of [actor, name, fileId, previousSha256, contentSha256]) {
    assert.ok((await page.locator("#drive-text-details").innerText()).includes(value), value);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await grant.check();
  await submit.click();
  await error.filter({ hasText: "Fixture task receipt lost." }).waitFor();
  await submit.click();
  await page.waitForURL(`**/?task=${taskId}#task-detail`);
  assert.deepEqual(submissions[0], { mode: "external-action", runner: "local", grant: true, action, requestId: submissions[0].requestId });
  assert.deepEqual(submissions[0], submissions[1]);
  const allow = page.getByRole("button", { name: "Allow this Drive revision once" });
  await allow.click();
  await waitState(page, "completed");
  assert.deepEqual(choices, [{ reference, decision: "ALLOW_ONCE" }]);
  const verified = page.getByRole("link", { name: "Open the verified Drive text file" });
  const url = `https://drive.google.com/file/d/${fileId}/view`;
  assert.equal(await verified.getAttribute("href"), url);
  for (const change of [{ fileId: "other-file" }, { revisionId: "head" }, { sha256: "f".repeat(64) }]) {
    displayed = { ...receipt, ...change };
    await page.reload();
    await waitState(page, "completed");
    assert.equal(await verified.count(), 0);
  }
  unknown = true;
  await page.reload();
  await waitState(page, "blocked");
  assert.equal(await page.getByRole("link", { name: "Check the approved Drive text file" }).getAttribute("href"), url);
  assert.deepEqual(errors, []);
  await record("drive-text-browser", "fixture", {
    review: "At 390 pixels the Mac showed the account and exact selected text file, compared both literal texts and their hashes, and required the sharing acknowledgment.",
    approval: "Changed text or selection cleared approval. A lost response reused the same opaque approval and request ID. The task showed the Google one-time decision.",
    receipt: "The verified revision linked the exact Drive file. A mismatched file, revision or content hash produced no verified link. An uncertain action linked the original file.",
  });
}

async function driveTextUpload(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/^https:\/\//, route => route.abort());

  const first = { status: "connected", bindingId: "a".repeat(48), actor: "drive-owner@example.invalid",
    parentId: "owner-selected-original-parent", parentName: "Original fixture folder" };
  const selected = { ...first, bindingId: "b".repeat(48), parentId: "owner-selected-new-parent", parentName: "Approved private fixture folder" };
  const name = "Exact fixture upload.txt";
  const content = "\uFEFFPlain text 🪶\n  <sample>Literal fixture markup</sample>\n";
  const contentSha256 = createHash("sha256").update(content, "utf8").digest("hex");
  const operation = "drive.blob.createText";
  const approvalId = "c".repeat(48);
  const fileId = "verified-fixture-upload";
  const reference = randomUUID();
  const taskId = randomUUID();
  const submissions = [];
  const providerChoices = [];
  let connection = { status: "drive_mcp_setup" };
  let reviewCount = 0;
  let stage = "waiting";
  const { actor, parentId, parentName } = selected;
  const approved = { operation, actor, parentId, parentName, name, contentSha256, approvedAudience: "owner-only", acceptConcurrentSharingRisk: true };
  const receipt = { provider: "drive", operation, fileId, parentId, sha256: contentSha256, bytes: Buffer.byteLength(content), approvedAudience: "owner-only" };
  let displayedReceipt = receipt;
  await page.route("**/api/external-actions", async route => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), drive: connection } });
  });
  await page.route("**/api/drive/text-upload-review", route => {
    const body = route.request().postDataJSON();
    assert.equal(route.request().method(), "POST");
    assert.deepEqual(body, { bindingId: connection.bindingId, parentId: connection.parentId, name, content, acceptConcurrentSharingRisk: true, review: true });
    const reviewed = { ...approved, actor: connection.actor, parentId: connection.parentId, parentName: connection.parentName, approvalId, content };
    reviewCount++;
    if (reviewCount === 1) reviewed.contentSha256 = "f".repeat(64);
    if (reviewCount === 2) reviewed.parentId = "different-substituted-fixture-folder";
    return route.fulfill({ json: { approval: reviewed } });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    submissions.push(route.request().postDataJSON());
    if (submissions.length === 1) return route.fulfill({ status: 503, json: { error: "Fixture upload receipt unavailable" } });
    return route.fulfill({ status: 201, json: { taskId } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: {
    id: taskId, title: "Create Google Drive text", source: "direct", mode: "external-action", runner: "local", action: approved,
    actionDispatched: true, grant: { kind: "external-action", revoked_at: null },
    ...(stage === "waiting" ? { state: "blocked", reason: "provider_approval_required", providerApproval: {
      id: reference, expiresAt: Date.now() + 60_000, question: "Create this Drive text file?", details: "Review the approved folder and file.",
      choices: ["ALLOW_ONCE", "DENY_ONCE"],
    } } : stage === "unknown" ? { state: "blocked", reason: "action_outcome_unknown" }
      : { state: "completed", result: { verified: true, text: "Drive confirmed the approved bytes and observed access.", receipt: displayedReceipt } }),
  } }));
  await page.route(`**/api/tasks/${taskId}/provider-approval`, route => {
    assert.equal(route.request().method(), "POST");
    providerChoices.push(route.request().postDataJSON());
    stage = "complete";
    return route.fulfill({ json: { ok: true } });
  });

  const mode = page.locator("#task-mode");
  const filename = page.locator("#drive-text-upload-name");
  const text = page.locator("#drive-text-upload-content");
  const risk = page.locator("#drive-text-upload-sharing-risk");
  const preview = page.locator("#drive-text-upload-preview");
  const grant = page.locator("#drive-text-upload-grant");
  const review = page.getByRole("button", { name: "Review Drive text upload", exact: true });
  const submit = page.getByRole("button", { name: "Approve and create Drive text file", exact: true });
  const error = page.locator("#composer-error");
  await mode.selectOption("drive-text-upload");
  await page.locator("#drive-text-upload-status").filter({ hasText: /link|select/i }).waitFor();
  assert.equal(await filename.isDisabled(), true);
  assert.equal(await review.isDisabled(), true);

  connection = first;
  await mode.selectOption("chat");
  await mode.selectOption("drive-text-upload");
  await page.locator("#drive-text-upload-destination").filter({ hasText: first.parentId }).waitFor();
  await filename.fill(name);
  await text.fill(content);
  assert.equal(await review.isDisabled(), true);
  const sharingNote = await page.locator("#drive-text-upload-sharing-note").innerText();
  assert.match(sharingNote, /owner.only/i);
  assert.match(sharingNote, /sharing changes during creation/i);
  await risk.check();
  await review.click();
  await error.filter({ hasText: /hash/i }).waitFor();
  assert.equal(await preview.isVisible(), false);
  await review.click();
  await error.filter({ hasText: /exact|match/i }).waitFor();
  assert.equal(await preview.isVisible(), false);
  await review.click();
  await preview.waitFor();
  assert.equal(await page.locator("#drive-text-upload-after").textContent(), content);
  assert.equal(await page.locator("#drive-text-upload-after sample").count(), 0);
  await grant.check();
  await filename.fill("Changed fixture name.txt");
  assert.equal(await grant.isChecked(), false);
  assert.equal(await preview.isVisible(), false);
  assert.equal(await submit.count(), 0);
  await filename.fill(name);
  await risk.check();
  await review.click();
  await preview.waitFor();
  await grant.check();
  await text.fill("Changed upload bytes");
  assert.equal(await grant.isChecked(), false);
  assert.equal(await preview.isVisible(), false);
  await text.fill(content);
  await risk.check();
  await review.click();
  await preview.waitFor();
  await grant.check();
  connection = selected;
  await submit.click();
  await error.filter({ hasText: /Drive.*changed/i }).waitFor();
  assert.equal(await grant.isChecked(), false);
  assert.equal(await risk.isChecked(), false);
  assert.equal(submissions.length, 0);
  assert.equal(providerChoices.length, 0);

  await filename.fill(name);
  await text.fill(content);
  await risk.check();
  await review.click();
  await preview.waitFor();
  const shown = await page.locator("#drive-text-upload-details").innerText();
  for (const value of [actor, parentName, parentId, name, contentSha256]) assert.ok(shown.includes(value), value);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(submissions.length, 0);
  await grant.check();
  await submit.click();
  await error.filter({ hasText: "Fixture upload receipt unavailable" }).waitFor();
  await submit.click();
  await page.waitForURL(`**/?task=${taskId}#task-detail`);
  assert.equal(submissions.length, 2);
  assert.match(submissions[0].requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(submissions, Array(2).fill({ mode: "external-action", runner: "local", grant: true, requestId: submissions[0].requestId,
    action: { operation, approvalId, contentSha256 } }));
  await waitState(page, "blocked");
  await page.locator("#task-provider-question").filter({ hasText: "Create this Drive text file?" }).waitFor();
  assert.equal(await page.getByText("Plain text 🪶", { exact: false }).isVisible(), false);
  assert.equal(await page.locator("#task-provider-receipt a").count(), 0);
  assert.deepEqual(providerChoices, []);
  const allow = page.locator("#gmail-allow-once");
  await allow.click();
  await waitState(page, "completed");
  assert.deepEqual(providerChoices, [{ reference, decision: "ALLOW_ONCE" }]);
  assert.equal(await allow.isVisible(), false);
  const verified = page.locator("#task-provider-receipt a");
  const fileUrl = `https://drive.google.com/file/d/${fileId}/view`;
  assert.equal(await verified.getAttribute("href"), fileUrl);
  for (const mismatch of [{ parentId: "other-parent" }, { sha256: "e".repeat(64) }, { approvedAudience: "public" }, { fileId: "https://example.invalid/other" }]) {
    displayedReceipt = { ...receipt, ...mismatch };
    await page.reload();
    await waitState(page, "completed");
    assert.equal(await page.locator("#task-provider-receipt a").count(), 0);
  }
  stage = "unknown";
  await page.reload();
  await waitState(page, "blocked");
  assert.equal(await page.locator("#task-provider-receipt a").getAttribute("href"), `https://drive.google.com/drive/folders/${parentId}`);
  assert.equal(await page.getByRole("button", { name: /Retry task/ }).count(), 0);
  assert.deepEqual(providerChoices, [{ reference, decision: "ALLOW_ONCE" }]);
  assert.deepEqual(errors, []);
  await record("drive-text-upload-browser", "fixture", {
    review: "The Mac required a linked parent and sharing acknowledgment, rejected a changed hash or parent, and showed the exact literal upload text, destination, and hash.",
    approval: "Editing the name or text or changing the parent cleared approval. No upload task was sent before exact approval. Retrying a lost task response reused the same request ID and opaque approval.",
    receipt: "A staged Google decision allowed the upload once. The Mac linked a matching Drive file receipt and withheld the link for a changed parent, SHA, access, or invalid file ID. An uncertain result linked only the approved parent.",
  });
}

async function driveFileShare(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/^https:\/\//, route => route.abort());
  const operation = "drive.file.shareReader";
  const bindingId = "8".repeat(48);
  const actor = "drive-owner@example.invalid";
  const fileId = "fixture-selected-share-file";
  const parentId = "fixture-private-share-parent";
  const name = "Fixture <sample> release notes.txt";
  const url = `https://drive.google.com/file/d/${fileId}/view`;
  const fileContent = "Exact fixture bytes 🪶\n";
  const contentSha256 = createHash("sha256").update(fileContent, "utf8").digest("hex");
  const bytes = Buffer.byteLength(fileContent);
  const recipientEmail = "fixture-reader@example.invalid";
  const recipientAudience = "address-user-or-group";
  const role = "reader";
  const acceptSharingRisks = true;
  const taskId = randomUUID();
  const reference = randomUUID();
  const input = { bindingId, fileId, recipientEmail, recipientAudience, role, acceptSharingRisks, review: true };
  const review = { operation, actor, fileId, parentId, name, contentSha256, bytes, recipientEmail, recipientAudience, role, acceptSharingRisks };
  const hash = value => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
  const action = { operation, approvalId: "a".repeat(48), reviewSha256: hash(review) };
  const expired = { ...action, approvalId: "b".repeat(48) };
  const receipt = { provider: "drive", operation, fileId, parentId, recipientEmail, recipientType: "user", permissionId: "fixture-reader-permission",
    role, contentSha256, bytes };
  const linked = { status: "connected", bindingId, actor, fileId, parentId, fileName: name };
  const question = "Allow viewer access for this one Drive file?";
  const providerDetails = `Read access for ${recipientEmail} on ${name}`;
  const reviews = [];
  const approvals = [];
  const decisions = [];
  const accessChecks = [];
  const releases = [];
  let connection = { status: "drive_mcp_setup" };
  let serverReview = { action, review };
  let stage = "provider";
  let displayed = receipt;
  let isReserved = true;
  let accessStatus = "unconfirmed";
  let displayedReview = review;
  await page.route("**/api/external-actions", async route => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), driveShare: connection } });
  });
  await page.route("**/api/drive/file-share-review", route => {
    assert.equal(route.request().method(), "POST");
    reviews.push(route.request().postDataJSON());
    return route.fulfill({ json: serverReview });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    approvals.push(route.request().postDataJSON());
    if (approvals.length === 1) return route.fulfill({ status: 410, json: { error: "The Drive file sharing review expired." } });
    if (approvals.length === 2) return route.fulfill({ status: 503, json: { error: "Fixture Drive sharing receipt unavailable. Retry the same approval." } });
    assert.equal(approvals.length, 3);
    assert.deepEqual(approvals[2], approvals[1]);
    return route.fulfill({ status: 200, json: { taskId, created: false } });
  });
  await page.route(`**/api/tasks/${taskId}`, route => route.fulfill({ json: {
    id: taskId, title: "Give viewer access to one Drive file", source: "direct", runner: "local", mode: "external-action",
    action: displayedReview, actionDispatched: true, grant: { kind: "external-action", revoked_at: ["revoked", "released"].includes(stage) ? 1 : null },
    ...(stage === "provider" ? { state: "blocked", reason: "provider_approval_required",
      providerApproval: { id: reference, question, details: providerDetails, choices: ["ALLOW_ONCE", "DENY_ONCE"], expiresAt: Date.now() + 60_000 } }
      : ["unknown", "revoked", "released"].includes(stage) ? { state: "blocked",
        reason: stage === "released" ? "drive_share_unconfirmed" : stage === "revoked" ? "grant_revoked" : "action_outcome_unknown",
        ...(isReserved && stage !== "released" ? { shareReviewPending: true } : {}), result: { text: "Check the approved file’s sharing in Drive." } }
        : { state: "completed", result: { text: stage === "reconciled" ? "Google Drive currently shows Viewer access for the approved address." :
          "Verified viewer permission on the exact file.", verified: true, receipt: displayed } }),
  } }));
  await page.route(`**/api/tasks/${taskId}/provider-approval`, route => {
    assert.equal(route.request().method(), "POST");
    assert.equal(stage, "provider");
    decisions.push(route.request().postDataJSON());
    assert.deepEqual(decisions, [{ reference, decision: "ALLOW_ONCE" }]);
    stage = "done";
    return route.fulfill({ json: { ok: true } });
  });
  await page.route(`**/api/tasks/${taskId}/check-drive-share`, route => {
    assert.equal(route.request().method(), "POST");
    assert.equal(stage, "unknown");
    accessChecks.push(route.request().postDataJSON());
    if (accessStatus === "verified") stage = "reconciled";
    if (accessStatus === "swapped") displayedReview = { ...review, recipientEmail: "unexpected@example.invalid" };
    return route.fulfill({ json: { status: accessStatus === "swapped" ? "unconfirmed" : accessStatus } });
  });
  await page.route(`**/api/tasks/${taskId}/acknowledge-drive-share`, route => {
    assert.equal(route.request().method(), "POST");
    assert.equal(stage, "revoked");
    assert.equal(isReserved, true);
    releases.push(route.request().postDataJSON());
    stage = "released";
    return route.fulfill({ json: { changed: true } });
  });

  const field = suffix => page.locator(`#drive-file-share-${suffix}`);
  const picker = page.locator("#task-mode");
  const reviewButton = page.getByRole("button", { name: "Review Drive viewer access", exact: true });
  const approve = page.getByRole("button", { name: "Approve and share Drive file", exact: true });
  const error = page.locator("#composer-error");
  const preview = field("preview");
  await picker.selectOption("drive-file-share");
  await field("status").filter({ hasText: /link|setup/i }).waitFor();
  assert.equal(await field("recipient").isDisabled(), true);
  assert.equal(await reviewButton.isDisabled(), true);
  assert.deepEqual(reviews, []);
  connection = linked;
  await picker.selectOption("chat");
  await picker.selectOption("drive-file-share");
  await field("destination").filter({ hasText: name }).waitFor();
  assert.equal(await page.locator("#runner").inputValue(), "local");
  assert.equal(await page.locator("#allow-external").isVisible(), false);
  const risks = await field("risk-note").innerText();
  assert.match(risks, /keeps the file editable.*access changes.*processes this share/i);
  assert.match(risks, /edits made during the request/i);
  assert.match(risks, /group.*members/i);
  assert.match(risks, /future changes/i);
  assert.match(risks, /sharing notification/i);
  await field("recipient").fill(recipientEmail);
  assert.equal(await reviewButton.isDisabled(), true);
  await field("risk").check();
  for (const mismatch of [{ recipientEmail: "other@example.invalid" }, { fileId: "other-file" }, { role: "writer" }, { recipientAudience: "anyone" }]) {
    const changed = { ...review, ...mismatch };
    serverReview = { action: { ...action, reviewSha256: hash(changed) }, review: changed };
    await reviewButton.click();
    await error.filter({ hasText: "The Mac did not return the exact Drive file and recipient for review." }).waitFor();
    assert.equal(await preview.isVisible(), false);
    assert.equal(await approve.isVisible(), false);
  }
  serverReview = { action: { ...action, reviewSha256: "0".repeat(64) }, review };
  await reviewButton.click();
  await error.filter({ hasText: "The displayed Drive sharing review does not match its review hash." }).waitFor();
  assert.equal(await preview.isVisible(), false);

  serverReview = { action, review };
  await reviewButton.click();
  await preview.waitFor();
  const details = await field("details").innerText();
  for (const value of [actor, name, fileId, parentId, recipientEmail, contentSha256, String(bytes)]) assert.ok(details.includes(value), value);
  assert.match(details, /viewer|reader/i);
  assert.match(details, /user.*group|group.*user/i);
  const previewLink = page.getByRole("link", { name: "Open the reviewed Drive file", exact: true });
  assert.equal(await previewLink.getAttribute("href"), url);
  assert.equal(await previewLink.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await preview.locator("sample").count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await field("grant").isChecked(), false);
  assert.deepEqual(approvals, []);
  await field("grant").check();
  await field("recipient").fill("edited@example.invalid");
  assert.equal(await preview.isVisible(), false);
  assert.equal(await field("grant").isChecked(), false);

  await field("recipient").fill(recipientEmail);
  await field("risk").check();
  serverReview = { action: expired, review };
  await reviewButton.click();
  await field("grant").check();
  await approve.click();
  await error.filter({ hasText: "The Drive file sharing review expired." }).waitFor();
  assert.equal(await preview.isVisible(), false);
  assert.equal(await field("grant").isChecked(), false);
  await field("risk").check();
  serverReview = { action, review };
  await reviewButton.click();
  await field("grant").check();
  await approve.click();
  await error.filter({ hasText: "Fixture Drive sharing receipt unavailable." }).waitFor();
  assert.equal(await preview.isVisible(), true);
  await approve.click();
  await page.waitForURL(`**/?task=${taskId}#task-detail`);
  await waitState(page, "blocked");
  assert.deepEqual(reviews, Array.from({ length: 8 }, () => input));
  assert.equal(approvals.length, 3);
  assert.notEqual(approvals[0].requestId, approvals[1].requestId);
  assert.deepEqual(approvals[0].action, expired);
  assert.deepEqual(approvals[1], { mode: "external-action", runner: "local", grant: true, action, requestId: approvals[1].requestId });
  assert.match(approvals[1].requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(approvals[2], approvals[1]);

  const allow = page.getByRole("button", { name: "Allow this Drive file share once", exact: true });
  const deny = page.getByRole("button", { name: "Deny this Drive file share", exact: true });
  await page.locator("#task-provider-question").filter({ hasText: question }).waitFor();
  await page.locator("#task-provider-details").filter({ hasText: recipientEmail }).waitFor();
  await deny.waitFor();
  assert.deepEqual(decisions, []);
  const check = page.getByRole("button", { name: "Check Drive viewer access", exact: true });
  const acknowledgment = page.locator("#drive-share-acknowledgment");
  const release = page.getByRole("button", { name: "Release for a new share review", exact: true });
  const consent = acknowledgment.getByLabel("I checked Drive Manage access and accept that the earlier share is unconfirmed");
  const retry = page.getByRole("button", { name: "Retry task", exact: true });
  const verified = page.getByRole("link", { name: "Open the verified shared Drive file", exact: true });
  const inspect = page.getByRole("link", { name: "Check the approved Drive file", exact: true });
  assert.equal(await verified.count(), 0);
  assert.equal(await check.count(), 0);
  assert.equal(await acknowledgment.isVisible(), false);
  await allow.click();
  await waitState(page, "completed");
  assert.equal(await verified.getAttribute("href"), url);
  assert.equal(await verified.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await allow.count(), 0);
  displayed = { ...receipt, recipientType: "group" };
  await page.reload();
  await waitState(page, "completed");
  assert.equal(await verified.getAttribute("href"), url);
  for (const mismatch of [{ recipientEmail: "other@example.invalid" }, { recipientType: "domain" }, { role: "writer" }, { parentId: "other-parent" },
    { fileId: "other-file" }, { contentSha256: "f".repeat(64) }, { bytes: bytes + 1 }]) {
    displayed = { ...receipt, ...mismatch };
    await page.reload();
    await waitState(page, "completed");
    assert.equal(await verified.count(), 0);
  }
  displayed = receipt;
  stage = "unknown";
  await page.reload();
  await waitState(page, "blocked");
  assert.equal(await inspect.getAttribute("href"), url);
  assert.equal(await verified.count(), 0);
  assert.equal(await retry.count(), 0);
  assert.equal(await acknowledgment.isVisible(), true);
  await check.click();
  await page.locator("#task-message").filter({ hasText: "Google Drive did not confirm the approved Viewer access." }).waitFor();
  assert.equal(await inspect.getAttribute("href"), url);
  assert.deepEqual(releases, []);

  accessStatus = "swapped";
  await check.click();
  await page.locator("#task-meta").getByText("unexpected@example.invalid", { exact: true }).waitFor();
  assert.equal(await page.locator("#task-message").isVisible(), false);
  displayedReview = review;
  accessStatus = "verified";
  await page.reload();
  await check.click();
  await waitState(page, "completed");
  await page.locator("#task-message").filter({ hasText: "Google Drive currently shows Viewer access for the approved address." }).waitFor();
  assert.equal(await verified.getAttribute("href"), url);
  assert.equal(await check.count(), 0);
  assert.equal(await acknowledgment.isVisible(), false);

  stage = "revoked";
  isReserved = false;
  await page.reload();
  await waitState(page, "blocked");
  assert.equal(await acknowledgment.isVisible(), false);
  assert.equal(await check.count(), 0);
  isReserved = true;
  await page.reload();
  await acknowledgment.getByText("Release this file for a new share review", { exact: true }).click();
  assert.equal(await check.count(), 0);
  assert.equal(await inspect.getAttribute("href"), url);
  assert.match(await acknowledgment.innerText(), /Check Manage access.*keeps it unconfirmed/);
  assert.match(await acknowledgment.innerText(), /Any new share needs a fresh review/);
  assert.equal(await release.isDisabled(), true);
  assert.deepEqual(releases, []);
  await consent.check();
  await release.click();
  await page.locator("#task-state").filter({ hasText: "Drive viewer access unconfirmed" }).waitFor();
  await page.locator("#task-message").filter({ hasText: "The earlier share stays unconfirmed. You can start a fresh share review." }).waitFor();
  assert.equal(await inspect.getAttribute("href"), url);
  assert.equal(await acknowledgment.isVisible(), false);
  assert.equal(await check.count(), 0);
  assert.equal(await verified.count(), 0);
  assert.equal(await retry.count(), 0);
  assert.deepEqual(accessChecks, [{}, {}, {}]);
  assert.deepEqual(releases, [{ acceptUnconfirmed: true }]);
  assert.deepEqual(decisions, [{ reference, decision: "ALLOW_ONCE" }]);
  assert.equal(approvals.length, 3);
  assert.deepEqual((await api(page, "/api/tasks")).tasks, []);
  assert.deepEqual(errors, []);
  await record("drive-file-share-browser", "fixture", {
    review: "One linked Drive file and one exact reader email were reviewed at 390 pixels with the user-or-group audience, content digest, and byte count. Wrong file, recipient, role, audience, or hash were rejected.",
    approval: "Owner approval remained separate. Editing or expiring the review cleared consent, and a lost response reused the same request ID and opaque approval. The staged task required one explicit Google decision.",
    receipt: "Only matching user or group reader receipts linked the approved file. Tampered permissions suppressed the verified link. Unknown outcomes offered a link for inspection and no retry.",
    reconciliation: "An active uncertain task could check the exact file’s Viewer access without another share. A swapped review target suppressed feedback. A revoked task with a remaining reservation required a separate checked acknowledgment before release and retained its inspection link.",
  });
}


// The convenience release: one ask box, automatic understanding, a confirmation card for sends, and the voice hook.
async function convenience(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 900 });
  assert.equal(await page.locator("#task-mode").inputValue(), "auto");
  assert.equal(await page.locator("#composer-options").evaluate(node => node.open), false);
  assert.equal(await page.locator("#task-mode").isVisible(), false);

  const ask = page.locator("#quick-ask-text");
  await ask.fill("make a file convenience.txt saying hello mac");
  await ask.press("Enter");
  await page.locator("#conversation").getByRole("link", { name: "Open task" }).click();
  await page.waitForURL(/\?task=/);
  const fileTask = new URL(page.url()).searchParams.get("task");
  await waitState(page, "completed");
  assert.match(await page.locator("#task-detail").innerText(), /convenience\.txt/);
  assert.equal(await download(page, "convenience.txt"), "hello mac");

  await page.goto(origin + "/#today");
  await ask.fill("send an email to test@example.com saying hi from the fixture");
  await page.locator("#quick-ask-submit").click();
  const confirm = page.locator("#command-confirm");
  await confirm.waitFor();
  assert.equal(await page.locator("#command-confirm-kind").textContent(), "Email");
  assert.match(await confirm.innerText(), /test@example\.com/);
  assert.match(await confirm.innerText(), /Nothing is sent or changed until you approve/);
  const before = (await api(page, "/api/tasks")).tasks.length;
  await page.locator("#command-confirm-run").click();
  assert.equal(await page.locator("#task-mode").inputValue(), "gmail-action");
  assert.equal(await page.locator("#gmail-to").inputValue(), "test@example.com");
  assert.equal(await page.locator("#gmail-body").inputValue(), "hi from the fixture");
  assert.equal((await api(page, "/api/tasks")).tasks.length, before);

  await page.goto(origin + "/#today");
  await ask.fill("remind me to stretch at 6pm");
  await page.locator("#quick-ask-submit").click();
  await confirm.waitFor();
  assert.match(await confirm.innerText(), /Google Calendar event with a popup reminder/);
  await page.locator("#command-confirm-cancel").click();
  assert.equal(await confirm.isVisible(), false);
  assert.equal((await api(page, "/api/tasks")).tasks.length, before);

  const unclear = await api(page, "/api/commands/understand", { text: "buy milk", source: "typed" });
  assert.equal(unclear.intent.kind, "chat");
  assert.equal((await api(page, "/api/commands/settings")).businessUnderstanding, true);
  await api(page, "/api/commands/settings", { businessUnderstanding: false });
  // The setting lives under More options on the Ask page, which is its own page in the dashboard.
  await page.goto(origin + "/#chat");
  await page.reload();
  await page.locator("#composer-options > summary").click();
  assert.equal(await page.locator("#business-understanding").isChecked(), false);
  await page.locator("#business-understanding").check();
  await page.locator("#business-understanding").evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
  assert.equal((await api(page, "/api/commands/settings")).businessUnderstanding, true);

  await page.goto(origin + "/#today");
  await page.evaluate(() => window.personalAgentWake("listening"));
  assert.match(await page.locator("#wake-indicator").innerText(), /Hey Baby/);
  const utteranceId = "5f0c1e2a-3b4c-4d5e-8f60-718293a4b5c6";
  const outcome = await page.evaluate(id => window.personalAgentVoice("Hey Baby, make a file voice.txt saying spoken hello", { source: "mac-wake", utteranceId: id }), utteranceId);
  assert.equal(outcome.status, "started");
  await page.locator("#conversation .turn").last().getByRole("link", { name: "Open task" }).click();
  await page.waitForURL(/\?task=/);
  await waitState(page, "completed");
  assert.equal(await download(page, "voice.txt"), "spoken hello");
  const duplicate = await dashboardRequest(page, "/api/commands/understand", { text: "make a file voice.txt saying spoken hello", source: "voice",
    utteranceId: "6f0c1e2a-3b4c-4d5e-8f60-718293a4b5c6" });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.data.duplicateOf, undefined, "The same device repeating a command is a new request, not a cross-device duplicate.");
  const tasks = (await api(page, "/api/tasks")).tasks;
  assert.equal(tasks.filter(task => task.title?.includes("voice.txt")).length, 1);
  assert.ok(tasks.some(task => task.id === fileTask));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/#today");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
  assert.deepEqual(errors, []);
  await record("convenience-browser", "fixture", {
    "ask-box": "Typing a file command in the Home ask box and pressing Enter created one checked file task without opening the task-type picker, which stays collapsed under More options.",
    "auto-run": "The safe local file ran immediately in an isolated workspace and downloaded the exact bytes.",
    confirmation: "An email command showed a confirmation card with the recipient and created no task. Review and run filled the Gmail form for the normal exact review. A Mac reminder offered a calendar event and Cancel ran nothing.",
    setting: "The Business understanding setting round-tripped through the server and the More options checkbox.",
    "voice-hook": "window.personalAgentVoice ran a spoken file command once through the same flow, and window.personalAgentWake showed the listening indicator.",
    layout: "No page errors and no horizontal overflow at 1280 and 390 pixels.",
  });
}

// Models card: the provider list, per-provider approval and key entry, with the server answers faked so no real keychain is touched.
async function models(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const state = { model: "test-model", hasKey: true, approved: false, posts: [] };
  const view = () => ({ providers: [{ id: "gemini", label: "Google Gemini", model: state.model, hasKey: state.hasKey, approved: state.approved, ready: state.hasKey && state.approved }],
    machine: { ramGb: 8 }, localModel: { tier: "small", paramsB: 3, speedNote: "Expect a few words per second." } });
  await page.route(url => url.origin === origin && /^\/api\/models(?:\/|$)/.test(url.pathname), route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path === "/api/models") return route.fulfill({ json: view() });
    const action = path.slice("/api/models/".length);
    if (request.method() !== "POST" || !["approve", "revoke", "configure"].includes(action)) return route.fulfill({ status: 404 });
    const body = request.postDataJSON();
    state.posts.push({ action, body });
    state.approved = action === "approve";
    if (action === "configure") {
      state.hasKey = true;
      state.model = body.model;
    }
    return route.fulfill({ json: {} });
  });
  await page.route("**/api/local-model", route => route.fulfill({ json: {} }));
  // Pairing is faked too: the real route would claim a room with the owner's key and write to the keychain.
  const link = { paired: false, pairing: false, signalUrl: null, missing: ["Add the connection server address."], posts: [] };
  await page.route(url => url.origin === origin && /^\/api\/link(?:\/|$)/.test(url.pathname), route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && ["/api/link/pair", "/api/link/unpair"].includes(path)) {
      link.posts.push({ path, body: request.postDataJSON() });
      if (path === "/api/link/pair") {
        Object.assign(link, { pairing: true, missing: [], signalUrl: request.postDataJSON().signalUrl });
        return route.fulfill({ json: { uri: "pa2://pair?s=https%3A%2F%2Fsignal.example.org&p=" + "A".repeat(22) + "&t=" + "C".repeat(32) + "&k=" + "B".repeat(59) + "&e=1", expiresAt: 1 } });
      }
      link.paired = false; link.pairing = false;
    } else if (request.method() !== "GET" || path !== "/api/link") return route.fulfill({ status: 404 });
    return route.fulfill({ json: { paired: link.paired, pairing: link.pairing, signalUrl: link.signalUrl,
      missing: link.missing, state: link.paired ? "waiting" : "idle", path: null, expiresAt: null } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/#connections");
  await page.locator("#relay-card > summary").click();
  await page.getByText("No phone is paired").waitFor();
  await page.getByText("Add the connection server address.").waitFor();
  assert.equal(await page.locator("#link-code svg").count(), 0, "No code without the address.");
  await page.getByLabel("Connection server address").fill("https://signal.example.org");
  await page.getByRole("button", { name: "Show pairing code" }).click();
  await page.locator("#link-code svg[aria-label='Pairing code to scan with your phone']").waitFor();
  assert.equal(link.posts[0].body.signalUrl, "https://signal.example.org");
  assert.match(await page.getByLabel("Or paste this code into the app").inputValue(), /^pa2:\/\/pair\?/);
  assert.match(await page.locator("#link-summary").innerText(), /Waiting for your phone|Scan this code/);
  link.paired = true; link.pairing = false;
  await page.getByText("Paired. Your phone connects when you open the app.").waitFor({ timeout: 7000 });
  assert.equal(await page.locator("#link-code svg").count(), 0, "The code disappears once the phone has joined.");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
  await page.getByRole("button", { name: "Remove paired phone" }).click();
  await page.getByText("No phone is paired").waitFor();
  assert.equal(link.posts.at(-1).path, "/api/link/unpair");

  const categories = ["banking"];
  let categoryAllowed = false;
  await page.route("**/api/apps", route => {
    if (route.request().method() === "POST") categoryAllowed = route.request().postDataJSON().op === "allow";
    return route.fulfill({ json: { categories, allowed: categoryAllowed ? categories : [],
      apps: [{ name: "Fixture Camera", state: "ready" }],
      phone: [{ name: "Fixture Bank", device: "Test Android", state: categoryAllowed ? "ready" : "allow-first", moneyAlwaysAsks: true }] } });
  });
  await page.locator("#apps-card > summary").click();
  const appList = page.getByRole("list", { name: "Installed apps" });
  await appList.getByText(/Fixture Bank · Test Android · Allow its category first/).waitFor();
  const appFilter = page.getByRole("searchbox", { name: "Filter installed apps" });
  await appFilter.fill("test android");
  assert.equal(await appList.getByText(/Fixture Camera/).count(), 0);
  const banking = page.getByRole("checkbox", { name: "Allow banking apps" });
  await banking.focus();
  await banking.press("Space");
  await appList.getByText(/Fixture Bank · Test Android · Installed · Money moves always ask/).waitFor();
  assert.equal(await banking.evaluate(input => input === document.activeElement), true, "Keep the keyboard at the category it changed.");
  await appFilter.fill("no match");
  await page.getByText("No matching apps.").waitFor();
  await page.locator("#apps-card > summary").click();
  await page.unroute("**/api/apps");
  await page.locator("#models-card > summary").click();
  const list = page.locator("#models-list");
  await list.getByText(/test-model.*Key saved, not approved/).waitFor();
  assert.match(await page.locator("#models-summary").innerText(), /8 GB/);
  assert.equal(await page.locator("#models-key").getAttribute("type"), "password");
  assert.equal(await page.getByLabel("API key").isVisible(), true, "The key field needs a visible label.");
  await list.getByRole("button", { name: "Approve sending chats to Google Gemini" }).click();
  await list.getByText("Approved: chats you send with it leave this Mac").waitFor();
  assert.equal(state.posts.at(-1).action, "approve");
  assert.deepEqual(state.posts.at(-1).body, { id: "gemini" });
  await list.getByRole("button", { name: "Revoke approval" }).click();
  await list.getByText("Key saved, not approved").waitFor();
  await page.locator("#models-model").fill("another-model");
  await page.locator("#models-key").fill("fixture-key-not-real");
  await page.getByRole("button", { name: "Save key" }).click();
  await page.waitForFunction(() => document.getElementById("models-key").value === "");
  await list.getByText(/another-model.*Key saved, not approved/).waitFor();
  const saved = state.posts.find(post => post.action === "configure");
  assert.equal(saved.body.id, "gemini");
  assert.equal(saved.body.model, "another-model");
  assert.equal(await page.evaluate(() => document.body.innerText.includes("fixture-key-not-real")), false, "The key must not be shown after saving.");
  assert.equal(await page.locator("#runner option[value=cloud]").count(), 1);
  // The lid-closed setting and settings backup run against the real server and store; the setting file is a temporary one
  // and nothing here touches the Mac's sleep setting.
  await page.goto(origin + "/#memory-access");
  await page.locator("#settings-card > summary").click();
  await page.locator("#settings-summary").filter({ hasText: /lid closed/, hasNotText: "Open to see" }).waitFor();
  assert.equal(await page.getByLabel("Sleep when the battery reaches (%)").inputValue(), "10");
  await page.getByLabel("Keep working with the lid closed").check();
  await page.getByLabel("Sleep when the battery reaches (%)").fill("35");
  await page.getByRole("button", { name: "Save battery setting" }).click();
  await page.locator("#settings-message").getByText("Saved.", { exact: true }).waitFor();
  const savedPower = await api(page, "/api/power");
  assert.deepEqual([savedPower.enabled, savedPower.threshold], [true, 35]);
  // "Hey Baby" on this Mac: the switch is saved, and the lid limit is stated beside it.
  await page.getByLabel("Listen for “Hey Baby” on this Mac").uncheck();
  for (let i = 0; i < 40 && (await api(page, "/api/mac-listener")).enabled; i++) await page.waitForTimeout(100);
  assert.equal((await api(page, "/api/mac-listener")).enabled, false);
  await page.locator("#settings-card").getByText(/only with the lid open/).waitFor();
  await page.getByLabel("Listen for “Hey Baby” on this Mac").check();
  await page.locator("#mac-listener-state").getByText(/listener-install/).waitFor();
  // A command the listener hands over waits on the card. Nothing runs by itself.
  const tasksBefore = (await api(page, "/api/tasks")).tasks.length;
  let reviews = 0;
  await page.route("**/api/voice/review/take", route => route.fulfill({ json: { review: reviews++ ? null : { text: "make a file heard.txt saying hi",
    intent: { kind: "file", fields: { name: "heard.txt", content: "hi" }, missing: [], safe: true, summary: "Create heard.txt" } } } }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.locator("#command-confirm-kind").waitFor();
  assert.equal(await page.locator("#quick-ask-text").inputValue(), "make a file heard.txt saying hi");
  assert.equal((await api(page, "/api/tasks")).tasks.length, tasksBefore);
  await page.unroute("**/api/voice/review/take");
  // Verify both away warnings and keep the restore action entirely in the fixture.
  const restored = { enabled: true, threshold: 35, helperInstalled: true, helperLoaded: false, sleepDisabled: false, warning: null, offerRestore: false };
  let power = restored;
  const restores = [];
  await page.route("**/api/power", route => route.fulfill({ json: power }));
  await page.route("**/api/power/restore", route => {
    restores.push({ method: route.request().method(), warning: power.warning, body: route.request().postDataJSON() });
    power = restored;
    return route.fulfill({ json: power });
  });
  const warning = page.getByRole("region", { name: "Mac sleep" });
  const restoreButton = warning.getByRole("button", { name: "Let the Mac sleep again" });
  for (const [reason, content] of [["away-left-on", /Away mode was left on.*may not sleep with the lid closed/],
    ["helper-off", /power helper is not running.*battery can drain with the lid closed/]]) {
    power = { ...restored, sleepDisabled: reason === "helper-off", warning: reason, offerRestore: true };
    const count = restores.length;
    await page.reload();
    await warning.getByRole("status").filter({ hasText: content }).waitFor({ timeout: 7000 });
    assert.equal(restores.length, count, "The warning must never trigger restoration itself.");
    await restoreButton.click();
    await warning.waitFor({ state: "hidden" });
    assert.deepEqual(restores.slice(count), [{ method: "POST", warning: reason, body: {} }]);
  }
  await page.unroute("**/api/power");
  await page.unroute("**/api/power/restore");
  await page.goto(origin + "/#memory-access");
  await page.locator("#settings-card > summary").click();
  await api(page, "/api/commands/settings", { businessUnderstanding: false });
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download settings" }).click()]);
  assert.equal(download.suggestedFilename(), "personal-agent-settings.json");
  const exported = JSON.parse(await (await import("node:fs/promises")).readFile(await download.path(), "utf8"));
  assert.equal(exported.format, "personal-agent-settings");
  assert.deepEqual(exported.settings.commandUnderstanding, { business: false });
  assert.doesNotMatch(JSON.stringify(exported), /modelRuntime|fixture-key-not-real|approved/);
  await api(page, "/api/commands/settings", { businessUnderstanding: true });
  await page.getByLabel("Import settings").setInputFiles({ name: "settings.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(exported)) });
  await page.locator("#settings-message").getByText(/Imported \d+ setting/).waitFor();
  assert.equal((await api(page, "/api/commands/settings")).businessUnderstanding, false);
  await page.getByLabel("Import settings").setInputFiles({ name: "bad.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ format: "personal-agent-settings", version: 1, settings: { modelRuntime: {} } })) });
  await page.locator("#settings-error").getByText(/not allowed/).waitFor();
  assert.equal((await api(page, "/api/commands/settings")).businessUnderstanding, false, "A refused file changes nothing.");
  // Screenshots of the dashboard at desktop and phone widths in both themes.
  {
    const screenshots = join(evidence, "ui");
    await mkdir(screenshots, { recursive: true, mode: 0o700 });
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(origin + "/#today");
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(screenshots, `dashboard-home-${scheme}.png`) });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(200);
      await page.screenshot({ path: join(screenshots, `dashboard-phone-width-${scheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 844 });
  }
  // The stop switch talks to the real worker: stop holds work, resume releases it.
  await page.goto(origin + "/#today");
  const toggle = page.getByRole("button", { name: "Stop all work" });
  await toggle.click();
  await page.getByRole("button", { name: "Resume work" }).waitFor();
  assert.match(await page.locator("#safety-status").innerText(), /Nothing new will start/);
  assert.notEqual((await api(page, "/api/safety")).stopped, null);
  await page.getByRole("button", { name: "Resume work" }).click();
  await page.getByRole("button", { name: "Stop all work" }).waitFor();
  assert.equal((await api(page, "/api/safety")).stopped, null);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
  assert.deepEqual(errors, []);
  await record("models-browser", "fixture", {
    list: "The Models card listed the provider with its model and whether a key was saved or approved, and showed this Mac's memory.",
    approval: "Approve and Revoke were separate per-provider buttons; saving a key never approved it.",
    key: "The key field was a labelled password input, was cleared after saving and never appeared on the page.",
    layout: "The cloud runner option existed, with no page errors and no horizontal overflow at 390 pixels.",
    pairing: "The phone-away card named the missing connection server address, showed a scannable pairing code once it was entered, hid the code once paired, and Remove paired phone returned to unpaired, with server answers faked so no keychain item was written.",
    inventory: "The app inventory showed where a fixture app was installed, filtered by device, and retained keyboard focus when the banking category changed.",
    away: "The dashboard displayed lid and battery warnings for simulated legacy Away mode and a stopped power helper. Each warning cleared only after an explicit restore click issued one mocked request.",
    settings: "The lid-closed setting saved on the real server into a temporary file, the downloaded settings file held no keys or approvals, importing restored it and a refused file changed nothing.",
    "stop-switch": "Stop all work held the worker, the page offered Resume work, and resuming cleared it, against the real server.",
  });
}

// Task 17: Today is a conversation over the same task routes; approvals are unchanged.
async function conversation(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/engagement/suggestions", route => route.fulfill({ json: { suggestions: [1, 2, 3, 4].map(n => ({ id: "s" + n, title: "Fixture suggestion " + n })) } }));
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.reload();
  const chips = page.locator("#command-chips .chip");
  await chips.first().waitFor({ timeout: 10_000 });
  assert.equal(await chips.count(), 3);
  const ask = page.locator("#quick-ask-text");
  const send = page.getByRole("button", { name: "Send", exact: true });
  await ask.fill("make a file thread-mac.txt saying hello thread");
  assert.equal(await page.locator("#command-chips").isVisible(), false);
  await send.click();
  const turn = page.locator("#conversation .turn").first();
  assert.equal(await turn.locator(".turn-command").textContent(), "make a file thread-mac.txt saying hello thread");
  await turn.getByText("Done", { exact: true }).waitFor({ timeout: 20_000 });
  await turn.locator(".turn-reply").filter({ hasText: "thread-mac.txt" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("task"), null, "a safe command stays in the conversation");
  assert.equal(await ask.inputValue(), "");
  assert.equal(await page.locator("#workspace-grant").isChecked(), false, "no permission stays ticked in the full composer");
  assert.equal(await page.locator("#prompt").inputValue(), "");
  const bar = await page.locator("#quick-ask").boundingBox();
  assert.ok(bar.y + bar.height <= 860 && bar.y > 400, "the composer is pinned to the bottom: " + JSON.stringify(bar));

  // With all work held, a queued task can be stopped from the thread.
  await page.getByRole("button", { name: "Stop all work", exact: true }).click();
  await ask.fill("make a file held.txt saying wait here");
  await send.click();
  const held = page.locator("#conversation .turn").nth(1);
  await held.getByRole("button", { name: "Stop", exact: true }).click({ timeout: 10_000 });
  await held.getByText("Stopped", { exact: true }).waitFor({ timeout: 10_000 });

  const before = (await api(page, "/api/tasks")).tasks.length;
  await ask.fill("send an email to test@example.com saying the thread hello");
  await send.click();
  await page.locator("#command-confirm").waitFor();
  assert.match(await page.locator("#command-confirm").innerText(), /Nothing is sent or changed until you approve/);
  await page.locator("#command-confirm-cancel").click();
  await page.locator("#conversation .turn").nth(2).getByText("Cancelled. Nothing was run.", { exact: true }).waitFor();
  assert.equal((await api(page, "/api/tasks")).tasks.length, before);

  await page.getByRole("button", { name: "Attach a file or choose a plugin" }).click();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("button", { name: "Attach a file", exact: true }).click()]);
  assert.equal(await chooser.element().getAttribute("id"), "attachments");
  await mkdir(".goal-evidence/ui", { recursive: true });
  await page.goto(origin + "/#today");
  await page.setViewportSize({ width: 375, height: 667 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.getByRole("button", { name: "Resume work", exact: true }).click();
  // From the Ask page composer the thread is shown, and the composer returns to its defaults.
  await page.goto(origin + "/#chat");
  await page.reload();
  await page.locator("#composer-options > summary").click();
  await page.locator("#model-context > summary").click();
  await page.locator("#profile-context").check();
  await page.locator("#memory-context").check();
  await page.locator("#prompt").fill("make a file from-ask.txt saying hello from ask");
  await page.locator("#allow-external").check();
  await page.locator("#composer-submit").click();
  await page.waitForURL(url => url.hash === "#today", { timeout: 10_000 });
  const asked = page.locator("#conversation .turn").last();
  await asked.getByText("Done", { exact: true }).waitFor({ timeout: 20_000 });
  assert.equal(await page.locator("#task-mode").inputValue(), "auto", "the next send is understood again");
  assert.equal(await page.locator("#profile-context").isChecked(), false, "the profile is not sent with later commands");
  assert.equal(await page.locator("#memory-context").isChecked(), false, "memories are not sent with later commands");
  assert.equal(await page.locator("#prompt").inputValue(), "");
  await ask.fill("make a file shot.txt saying for the picture");
  await send.click();
  await page.locator("#conversation .turn").last().getByText("Done", { exact: true }).waitFor({ timeout: 5_000 }).catch(() => {});
  await page.screenshot({ path: ".goal-evidence/ui/conversation-mac-1280.png" });
  assert.deepEqual(errors, []);
  await record("conversation-browser", "fixture", {
    thread: "A safe command stayed on Today with its steps and result; a held task was stopped from the thread.",
    approval: "An email waited on the existing card; Cancel ran nothing.",
    composer: "The composer stayed at the bottom, offered the existing file input and showed three suggestions while empty.",
  });
}

// Task 18e: three steps on a Mac with no tasks yet, gone for good once finished or skipped.
async function firstRun(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const card = page.getByRole("region", { name: "Set up in three steps" });
  await card.waitFor({ timeout: 10_000 });
  assert.deepEqual(await card.getByRole("listitem").locator("strong").allTextContents(), ["Pair your phone", "Connect your apps", "Try a command"]);
  await card.getByRole("button", { name: "Show phone pairing" }).click();
  await page.locator("#link-address").waitFor();
  await page.goto(origin + "/#today");
  await card.getByRole("link", { name: "Open Plugins" }).click();
  await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
  await page.goto(origin + "/#today");
  await mkdir(".goal-evidence/ui", { recursive: true });
  await page.screenshot({ path: ".goal-evidence/ui/first-run-mac.png" });
  const before = (await api(page, "/api/tasks")).tasks.length;
  await card.getByRole("button", { name: "Fill the example" }).click();
  assert.equal(await page.locator("#quick-ask-text").inputValue(), "make a file hello.txt saying hello from Personal Agent");
  assert.equal(await page.locator("#quick-ask-text").evaluate(field => field === document.activeElement), true);
  assert.equal(await card.count(), 0);
  assert.equal((await api(page, "/api/tasks")).tasks.length, before, "the example is only filled in");
  await page.reload();
  await page.locator("#quick-ask-text").waitFor();
  await page.waitForTimeout(1_000);
  assert.equal(await card.count(), 0, "never shown again");
  await page.evaluate(() => localStorage.removeItem("personal-agent.setup-done"));
  await page.reload();
  await card.getByRole("button", { name: "Skip setup" }).click();
  await page.reload();
  await page.locator("#quick-ask-text").waitFor();
  await page.waitForTimeout(1_000);
  assert.equal(await card.count(), 0);
  assert.deepEqual(errors, []);
  await record("first-run-browser", "fixture", { setup: "Three steps on an empty Mac; the example was only filled in; finish and skip kept the card away." });
}

// Task 18f: keyboard shortcuts on the Mac page.
async function shortcuts(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(origin + "/#plugins");
  const focused = () => page.evaluate(() => document.activeElement?.id);
  await page.keyboard.press("Meta+k");
  assert.equal(await focused(), "quick-ask-text");
  assert.equal(new URL(page.url()).hash, "#today");
  assert.equal(await page.locator("#quick-ask-text").getAttribute("aria-keyshortcuts"), "Meta+K");
  await page.keyboard.press("Meta+/");
  assert.equal(await focused(), "drawer-search");
  assert.match(await page.locator("#drawer-search").getAttribute("title"), /⌘\//);
  await page.keyboard.type("nothing here");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#drawer-search").inputValue(), "");

  const add = page.getByRole("button", { name: "Attach a file or choose a plugin" });
  await add.click();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#quick-ask-menu").isVisible(), false);
  assert.equal(await focused(), "quick-ask-add");

  // On a narrow window the menu is a sheet: ⌘/ opens it, Escape closes it, ⌘K leaves it for the composer.
  await page.setViewportSize({ width: 390, height: 844 });
  const sheet = page.getByRole("dialog", { name: "Menu" });
  await page.keyboard.press("Meta+/");
  await sheet.waitFor();
  assert.equal(await focused(), "drawer-search");
  await page.keyboard.press("Escape");
  assert.equal(await sheet.count(), 0);
  assert.equal(await focused(), "menu-button");
  await page.keyboard.press("Meta+/");
  await page.keyboard.press("Meta+k");
  assert.equal(await sheet.count(), 0);
  assert.equal(await focused(), "quick-ask-text");
  assert.deepEqual(errors, []);
  await record("shortcuts-browser", "fixture", { shortcuts: "⌘K reached the composer, ⌘/ the search, and Escape closed the menu and sheet with focus returned." });
}

// Task 18g: twice the text size, narrow and wide, and named icon buttons with tooltips.
async function textSize(page) {
  const errors = [];
  const failures = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.locator("#quick-ask-text").fill("make a file a-rather-long-file-name-for-wrapping.txt saying hello");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.locator("#conversation").getByText("Done", { exact: true }).waitFor({ timeout: 20_000 });
  await mkdir(".goal-evidence/ui", { recursive: true });
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 860 });
    for (const hash of ["today", "chat", "tasks", "plugins", "memory-access", "connections"]) {
      await page.goto(origin + "/#" + hash);
      await page.reload();
      await page.waitForTimeout(1_000);
      await checkView(page, `${hash} ${width}`, failures);
      if (hash === "today") await page.screenshot({ path: `.goal-evidence/ui/text-size-mac-${width}.png` });
    }
  }
  await page.setViewportSize({ width: 390, height: 860 });
  await page.goto(origin + "/#today");
  await page.reload();
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.waitForTimeout(400); // The sheet slides in.
  await checkView(page, "menu", failures);
  await page.setViewportSize({ width: 1280, height: 860 });
  assert.deepEqual(failures, []);
  await page.reload();
  await checkTooltip(page, page.locator("#quick-ask-add"));
  assert.deepEqual(errors, []);
  await record("text-size-browser", "fixture", { text: "Every page at twice the text size had no sideways scroll or clipped text; icon buttons had names and tooltips." });
}

// Task 14: the side drawer is a sidebar on wide windows and a modal sheet on narrow ones.
async function drawer(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(origin + "/#today");
  await page.locator("#quick-ask-text").fill("make a file drawer.txt saying from the drawer");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.locator("#conversation .turn").getByText("Done", { exact: true }).waitFor({ timeout: 20_000 });
  const nav = page.getByRole("navigation", { name: "Dashboard sections" });
  const menu = page.getByRole("button", { name: "Open menu" });
  const sheet = page.getByRole("dialog", { name: "Menu" });
  await nav.waitFor();
  assert.equal(await menu.isVisible(), false, "the sidebar is visible without clicking");
  assert.equal(await sheet.count(), 0, "a sidebar is not a dialog");
  const sidebar = await page.locator(".drawer-panel").boundingBox();
  const main = await page.locator("#main").boundingBox();
  assert.ok(sidebar.x + sidebar.width <= main.x, "the sidebar sits beside the page, not over it");
  const recent = page.getByRole("region", { name: "Recent" }).getByRole("link");
  await recent.first().waitFor();
  assert.ok(await recent.count() <= 20);
  assert.equal(await page.locator("#drawer [data-drawer-footer]").textContent(), "On this Mac");
  assert.equal(await page.locator("#today-priorities").textContent(), "Add priorities in Settings.");
  for (const [name, heading, hash] of [["Tasks", "Tasks", "#tasks"], ["Plugins", "Plugins", "#plugins"],
    ["Settings", "Memory and settings", "#memory-access"], ["New command", "Today’s work", "#today"]]) {
    await nav.getByRole("link", { name, exact: true }).click();
    await page.getByRole("heading", { name: heading, exact: true }).waitFor();
    assert.equal(new URL(page.url()).hash, hash);
    assert.deepEqual(await nav.locator('[aria-current="page"]').allTextContents(), [name]);
  }
  await page.waitForFunction(() => document.activeElement.id === "quick-ask-text");
  await nav.getByRole("link", { name: "Inbox", exact: true }).click();
  await page.waitForFunction(() => document.getElementById("today-suggestions").open);
  assert.deepEqual(await nav.locator('[aria-current="page"]').allTextContents(), ["Inbox"]);
  await mkdir(".goal-evidence/ui", { recursive: true });
  await page.goto(origin + "/#today");
  await page.screenshot({ path: ".goal-evidence/ui/drawer-mac-1280.png" });

  await page.setViewportSize({ width: 375, height: 667 });
  await nav.waitFor({ state: "hidden" });
  await menu.click();
  await sheet.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), "drawer-item-new-command");
  assert.equal(await page.locator("#main").evaluate(element => element.inert), true);
  await page.waitForTimeout(250);
  await page.screenshot({ path: ".goal-evidence/ui/drawer-mac-375-open.png" });
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => document.activeElement.id), "menu-button");
  await menu.click();
  await page.mouse.click(365, 300);
  await sheet.waitFor({ state: "hidden" });
  await menu.click();
  await sheet.getByRole("link", { name: "Tasks", exact: true }).click();
  await sheet.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: "Tasks", exact: true }).waitFor();
  assert.equal(await page.locator("#main").evaluate(element => element.inert), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  // Growing the window while the sheet is open turns it into the sidebar and frees the page.
  await menu.click();
  await page.setViewportSize({ width: 1280, height: 860 });
  await sheet.waitFor({ state: "hidden" });
  await nav.waitFor();
  assert.equal(await page.locator("#main").evaluate(element => element.inert), false);
  assert.deepEqual(errors, []);
  await record("drawer-browser", "fixture", {
    sidebar: "At 1280 pixels the sidebar was open beside the page with five items, recent tasks and the connection line.",
    sheet: "At 375 pixels the menu button opened a modal drawer; Escape, a tap beside it and choosing an item closed it.",
  });
}

// Task 16: the question a phone raised on the Mac page. The offer routes are mocked; the servers are covered by
// tests/connect-offers.test.js and the mobile connect-offer scenario.
async function connectOffer(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const offer = { id: randomUUID(), pluginId: "gmail", label: "Gmail", account: "owner@example.test", from: "phone", to: "mac", state: "asked", createdAt: Date.now() };
  let offers = [offer];
  const answers = [];
  await page.route("**/api/connect-offers", route => route.fulfill({ json: { offers } }));
  await page.route("**/api/connect-offers/*/answer", route => {
    answers.push(route.request().postDataJSON().answer);
    const accepted = answers.at(-1) === "yes";
    offers = accepted ? [{ ...offer, state: "accepted", signIn: { commands: ["npm run google:account -- gmail login"], note: "Fixture sign-in.", accountHint: offer.account } }] : [];
    return route.fulfill({ json: { offer: accepted ? offers[0] : { ...offer, state: "declined" } } });
  });
  const banner = page.locator("#connect-offers");
  const question = banner.getByRole("heading", { name: "Your phone asked to connect Gmail on this Mac", exact: true });
  await page.reload();
  await question.waitFor();
  await banner.getByRole("button", { name: "Not now", exact: true }).click();
  await banner.waitFor({ state: "hidden" });
  offers = [offer];
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await question.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await banner.getByRole("button", { name: "Yes", exact: true }).press("Enter");
  await banner.getByText("npm run google:account -- gmail login", { exact: true }).waitFor();
  await banner.getByText("Sign in as owner@example.test.", { exact: true }).waitFor();
  await mkdir(".goal-evidence/ui", { recursive: true });
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await page.waitForTimeout(400); // button colours transition between themes
    await page.screenshot({ path: `.goal-evidence/ui/connect-offer-390-${colorScheme}.png` });
  }
  assert.deepEqual(answers, ["no", "yes"]);
  assert.deepEqual(errors, []);
  await record("connect-offer-browser", "fixture", {
    banner: "The question showed with Yes and Not now; Not now removed it.",
    steps: "Yes showed the existing Terminal command and the account to choose; nothing was run.",
  });
}

// Task 15: the Plugins page lists each app with its logo; connecting and disconnecting stay where they were.
async function plugins(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const { connections: rows } = await api(page, "/api/connections");
  const linked = { gmail: { bindingId: randomUUID() }, github: { bindingId: randomUUID(), target: "fixture-owner repositories" } };
  const connectionRows = rows.map(row => linked[row.id] && !row.readSource
    ? { ...row, ...linked[row.id], state: "connected", stateLabel: "Linked on Mac" } : row);
  await page.route("**/api/connections", route => route.fulfill({ json: { connections: connectionRows } }));
  const { plugins: base } = await api(page, "/api/plugins");
  await page.route("**/api/plugins", route => route.fulfill({ json: { plugins: base.map(item => linked[item.id]
    ? { ...item, connected: true, account: linked[item.id].target ?? null,
      disconnect: [item.id === "gmail" ? "npm run google:account -- gmail disconnect" : "npm run github:account -- disconnect"] } : item) } }));
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(origin + "/#plugins");
  await page.reload();
  await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
  const cards = page.locator("#plugins .plugin-card");
  await cards.nth(4).waitFor();
  assert.deepEqual(await cards.locator("img").evaluateAll(list => list.map(image => image.alt)),
    ["Gmail", "Google Calendar", "Google Drive", "Slack", "GitHub"]);
  await page.waitForFunction(() => [...document.querySelectorAll("#plugins .plugin-card img")].every(image => image.complete && image.naturalWidth > 0));
  await page.getByRole("button", { name: "Manage Gmail", exact: true }).waitFor();
  assert.deepEqual(await cards.locator("button").allTextContents(), ["Manage", "Connect", "Connect", "Connect", "Manage"]);
  const shoot = async name => {
    await mkdir(".goal-evidence/ui", { recursive: true });
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400); // button colours transition between themes
      await page.screenshot({ path: `.goal-evidence/ui/plugins-mac-${name}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: "light" });
  };
  await shoot("1280");

  const sheet = page.locator("dialog.plugin-sheet");
  await page.getByRole("button", { name: "Manage GitHub", exact: true }).click();
  await sheet.getByText("fixture-owner repositories", { exact: false }).waitFor();
  const writes = [];
  page.on("request", request => { if (request.method() !== "GET") writes.push(new URL(request.url()).pathname); });
  await sheet.getByRole("switch", { name: "Notifications from GitHub" }).click();
  await page.waitForResponse(response => response.url().endsWith("/api/plugins/notifications") && response.ok());
  await shoot("sheet");
  await sheet.getByRole("button", { name: "Disconnect GitHub", exact: true }).click();
  await sheet.getByRole("heading", { name: "Disconnect GitHub from fixture-owner repositories?", exact: true }).waitFor();
  await sheet.getByText("npm run github:account -- disconnect", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Keep GitHub connected");
  await sheet.getByRole("button", { name: "Keep GitHub connected" }).click();
  await sheet.waitFor({ state: "hidden" });
  assert.deepEqual(writes, ["/api/plugins/notifications"], "only the switch writes; the page never disconnects");

  await page.getByRole("button", { name: "Manage Gmail", exact: true }).click();
  await sheet.getByRole("link", { name: "Show connection details" }).click();
  await sheet.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement.dataset.connectionId === "gmail");

  await page.goto(origin + "/#plugins");
  await page.getByRole("button", { name: "Connect Google Drive", exact: true }).click();
  await page.waitForFunction(() => document.activeElement.dataset.connectionId === "drive");
  assert.equal(new URL(page.url()).hash, "#connections");
  await page.locator('#connection-cards li[data-connection-id="drive"]').getByText("npm run google:account -- drive login", { exact: true }).waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/#plugins");
  await cards.first().waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await shoot("390");
  assert.deepEqual(errors, []);
  // When the service list cannot be read, Plugins says so instead of "Checking your apps…" forever.
  await page.unroute("**/api/connections");
  await page.route("**/api/connections", route => route.fulfill({ status: 500, json: { error: "Fixture service list failed." } }));
  await page.goto(origin + "/#plugins");
  await page.reload();
  await page.locator("#plugins-empty").filter({ hasText: "Your apps could not be checked." }).waitFor({ timeout: 10_000 });
  await record("plugins-browser", "fixture", {
    list: "Five plugin cards with logos showed Connect or Manage from fixture connection rows.",
    manage: "The sheet saved the notification switch; Disconnect only showed the existing Terminal command.",
  });
}

// Habit suggestions: off until the owner turns them on, on the real server and store.
async function habits(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/#today");
  await page.locator("#today-suggestions > summary").click();
  await page.getByText("Off. Nothing is being learned.").waitFor();
  assert.equal((await api(page, "/api/habits")).observing, false);
  await page.getByLabel(/Learn from what I repeat/).check();
  await page.getByText("Nothing to suggest right now.").waitFor();
  assert.equal((await api(page, "/api/habits")).observing, true);
  assert.deepEqual((await api(page, "/api/habits")).suggestions, [], "Nothing is suggested in the first week.");
  await page.reload();
  await page.locator("#today-suggestions > summary").click();
  await page.getByText("Nothing to suggest right now.").waitFor();
  assert.equal(await page.getByLabel(/Learn from what I repeat/).isChecked(), true, "The choice survives a reload.");
  await page.getByLabel(/Learn from what I repeat/).uncheck();
  await page.getByText("Off. Nothing is being learned.").waitFor();
  assert.equal((await dashboardRequest(page, "/api/habits/respond", { id: "x@1", answer: "maybe" })).status, 400);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
  assert.deepEqual(errors, []);
  await record("habits-browser", "fixture", {
    "opt-in": "Habit learning was off by default, turned on from a labelled checkbox, kept across a reload and turned off again.",
    quiet: "With learning on and no history, nothing was suggested.",
    layout: "No page errors and no horizontal overflow at 390 pixels.",
  });
}

// The public install page: the right section for each device and a scannable code, served from a throwaway static server.
async function installPage(page) {
  const { createServer } = await import("node:http");
  const { readFileSync } = await import("node:fs");
  const types = { ".html": "text/html", ".js": "text/javascript" };
  const server = createServer((request, response) => {
    const name = request.url.split("?")[0] === "/" ? "index.html" : request.url.split("?")[0].slice(1);
    try {
      const body = readFileSync(new URL("../site/" + name, import.meta.url));
      response.writeHead(200, { "content-type": (types[name.slice(name.lastIndexOf("."))] ?? "text/plain") + "; charset=utf-8" });
      response.end(body);
    } catch { response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const site = "http://127.0.0.1:" + server.address().port + "/?repo=owner/personal-agent";
  const errors = [];
  try {
    page.on("pageerror", error => errors.push(error.message));
    await page.route("https://api.github.com/**", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ tag_name: "v1.0.0",
      assets: [{ name: "personal-agent.apk", browser_download_url: "https://example.com/personal-agent.apk" }, { name: "SHA256SUMS", browser_download_url: "https://example.com/SHA256SUMS" }] }) }));
    await page.goto(site);
    await page.locator("#desktop").waitFor();
    assert.equal(await page.locator("#android").isVisible(), false);
    assert.equal(await page.locator("#phone-qr svg[aria-label='Code that opens this page on your phone']").count(), 1);
    assert.match(await page.locator("#mac-command").innerText(), /PA_REPO=owner\/personal-agent/);
    await page.getByText("Latest version: v1.0.0").waitFor();
    const phone = await page.context().browser().newContext({ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36", viewport: { width: 390, height: 844 } });
    const mobile = await phone.newPage();
    await mobile.route("https://api.github.com/**", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ tag_name: "v1.0.0", assets: [{ name: "personal-agent.apk", browser_download_url: "https://example.com/personal-agent.apk" }] }) }));
    await mobile.goto(site);
    await mobile.locator("#android").waitFor();
    assert.equal(await mobile.locator("#desktop").isVisible(), false);
    await mobile.waitForFunction(() => document.getElementById("apk").getAttribute("href") === "https://example.com/personal-agent.apk");
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
    await phone.close();
  } finally { server.close(); }
  assert.deepEqual(errors, []);
  await record("install-page-browser", "fixture", {
    desktop: "A desktop browser showed the computer install steps with the Mac command for the chosen repository and hid the Android section.",
    qr: "The desktop view drew a code that opens the page on a phone.",
    android: "An Android browser showed only the Android steps and pointed the download button at the release APK, with no horizontal overflow at 390 pixels.",
  });
} try {
  const scenarios = { baseline, models, habits, drawer, conversation, plugins, "plugin-catalog": pluginCatalog, "connect-screens": connectScreens, "connect-offer": connectOffer, "first-run": firstRun, shortcuts, "text-size": textSize, "install-page": installPage,
 convenience, inventory, work, native, learning, restart, connections, "calendar-mcp-read": calendarMcpRead, "gmail-mcp-read": gmailMcpRead, "drive-mcp-read": driveMcpRead, "slack-channel-directory": slackChannelPicker, "slack-batch": slackBatch, "github-branch": githubBranch, "github-draft-pr": githubDraftPr,
    "github-pr-checks": githubPrChecks, "github-exact-issue": githubExactIssue, "github-issue-branch": githubIssueBranch,
    "github-issue-publication": githubIssuePublication, "github-draft-release": githubDraftRelease, "github-pr-merge-check": githubPrMergeCheck,
    "github-repository-description": githubRepositoryDescription,
    "drive-folder": driveFolder, "github-issue-comment": githubIssueComment, "github-issue-label": githubIssueLabel, "github-pr-comment": githubPrComment,
    "drive-text": driveTextRevision, "drive-text-upload": driveTextUpload, "drive-file-share": driveFileShare };
  if (!Object.hasOwn(scenarios, mode)) throw new Error("Unknown browser scenario: " + mode);
  const options = {
    AGENT_OLLAMA_MODEL: mode === "baseline" ? process.env.AGENT_OLLAMA_MODEL || "qwen3:4b" : "",
    ...(["work", "restart"].includes(mode) ? { AGENT_CODEX_EXECUTABLE: await codexFixture() } : {}),
    ...(mode === "learning" ? await startWritingFixture() : {}),
    ...(mode === "connect-screens" ? { AGENT_CONNECT_FIXTURE: JSON.stringify(connectFixture) } : {}),
  };
  if (mode === "native" && !process.env.AGENT_NATIVE_EXECUTABLE) throw new Error("Build the native bridge and set AGENT_NATIVE_EXECUTABLE for this check.");
  const startsOwnWorker = ["github-issue-branch", "slack-channel-directory", "calendar-mcp-read", "gmail-mcp-read", "drive-mcp-read"].includes(mode);
  if (!startsOwnWorker) await start(options);
  browser = await chromium.launch({ headless: true });
  if (traceDirectory) {
    // Diagnostics only: AGENT_BROWSER_TRACE=<dir> records a Playwright trace per context and keeps it when the scenario fails.
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...args) => {
      const context = await newContext(...args);
      await context.tracing.start({ screenshots: true, snapshots: true });
      tracedContexts.push(context);
      return context;
    };
    browser.newPage = async (...args) => (await browser.newContext(...args)).newPage();
  }
  if (!["convenience", "drawer", "conversation", "plugins", "connect-offer", "first-run", "shortcuts", "text-size", "models"].includes(mode)) {
    // Earlier scenarios drive the manual task-type picker, which now sits in a collapsed More options section.
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...args) => {
      const context = await newContext(...args);
      await context.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
        document.documentElement.dataset.layout = "all";
        const options = document.getElementById("composer-options");
        const select = document.getElementById("task-mode");
        if (options) options.open = true;
        if (select?.value === "auto") {
          select.value = "chat";
          select.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }));
      return context;
    };
    browser.newPage = async (...args) => (await browser.newContext(...args)).newPage();
  }
  const page = await browser.newPage();
  if (!startsOwnWorker) {
    await page.goto(origin);
    await unlockDashboard(page);
  }
  await scenarios[mode](page, options);
} catch (error) {
  scenarioFailed = true;
  throw error;
} finally {
  for (const [index, context] of tracedContexts.entries()) {
    const path = scenarioFailed ? join(traceDirectory, `${mode}-${process.pid}-${index}.zip`) : undefined;
    await context.tracing.stop(path ? { path } : undefined).catch(() => {});
    if (path) console.error("Kept the failing browser trace at " + path);
  }
  await browser?.close();
  await stop();
  if (writingFixture) await new Promise(resolve => writingFixture.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
