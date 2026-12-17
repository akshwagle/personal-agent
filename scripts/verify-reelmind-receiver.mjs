// Run from the ReelMind checkout with its existing tsx loader.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { IMPLEMENTATION_SCHEMA, receivedBrief } from "../src/brief.js";
import { issueDashboardOwnerTicket, readDashboardOwnerCredentials } from "../src/dashboard-owner-session.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const load = name => import(pathToFileURL(join(process.cwd(), "src/lib/reel/complete-report", name + ".ts")).href);
const [{ buildCompleteReport }, { reelChunks }, producer] = await Promise.all([load("build"), load("sources"), load("implementation-spec")]);
assert.deepEqual(IMPLEMENTATION_SCHEMA, producer.IMPLEMENTATION_SCHEMA);

const content = "# Fixture note\n\nA note for the local handoff check.\n";
const outputPath = "Exports/Notes/note.md";
const reel = { id: "20000000-0000-4000-8000-000000000001", url: "https://example.invalid/reel/fixture",
  caption: "Save the fixture note and review its first line.", creatorUsername: "fixture", transcript: null,
  ocrText: null, frames: [], replies: [], reportVersion: 1, title: "Local note fixture" };
const report = buildCompleteReport({
  reel, resources: [], chunks: reelChunks(reel),
  facts: [{ tag: "reel:caption", label: "Fixture caption", resourceId: null, ok: true, summary: reel.caption,
    steps: [{ title: "Save the note", goal: "Save the fixture note", commands: [], codeBlocks: [], config: [],
      files: [{ path: outputPath, content, action: "create" }], expectedOutput: "The note has a heading.",
      verify: "Confirm the expected heading.", errors: [], manual: null }],
    items: [], prerequisites: { accounts: [], apiKeys: [], hardware: [], os: [], software: [], costs: [] },
    envVars: [], verification: [], risks: [], dropped: 0 }],
  overview: null, resourceSummaries: new Map(), checks: new Map(),
  fallback: { summary: null, executiveSummary: null, verificationSteps: [], listItems: [] },
  research: null, model: "fixture", timings: { extractMs: 0, writeMs: 0, totalMs: 0 },
  degraded: null, now: new Date("2026-12-04T00:00:00.000Z"),
});
const spec = producer.implementationSpec(report);
assert.deepEqual(producer.validateImplementationSpec(spec), []);
assert.equal(spec.completeness.percent, 100);
assert.ok(spec.verification.length);
const accepted = receivedBrief({ source: "reelmind", spec });
assert.ok(accepted);
assert.deepEqual(accepted.input, spec);

async function verifyLocal() {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-reelmind-contract-")));
  const store = createStore(join(dataDir, "tasks.sqlite"));
  try {
    const delivery = { ...accepted, grant: { kind: "workspace", scope: "Isolated ReelMind workspace" } };
    const { taskId } = store.enqueue(delivery);
    assert.deepEqual(store.enqueue(delivery), { taskId, created: false });
    await createWorker(store, null, { dataDir }).tick();
    const task = store.detail(taskId);
    assert.equal(task.reason, "brief_review_required");
    assert.equal(task.result.verified, false);
    assert.equal(readFileSync(join(task.result.workspace, outputPath), "utf8"), content);
    assert.deepEqual(task.result.artifacts, [{ name: outputPath, text: content }]);
    assert.deepEqual(task.result.reviewable, ["step-1"]);
    assert.deepEqual(store.brief(taskId), spec);
    console.log("ReelMind producer-to-receiver fixture passed. The nested path and saved bytes match, and generated manual checks remain pending.");
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function deliverToFixture(port, dataDir) {
  assert.match(port, /^\d{4,5}$/);
  assert.ok(Number(port) >= 1024 && Number(port) <= 65535);
  const token = readFileSync(join(dataDir, "token"), "utf8").trim();
  assert.match(token, /^[a-f0-9]{64}$/);
  const origin = "http://127.0.0.1:" + port;
  const body = { source: "reelmind", spec };
  const post = (value, auth) => fetch(origin + "/tasks", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000), body: JSON.stringify(value),
    headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer " + token } : {}) },
  });
  assert.equal((await post(body, false)).status, 401);
  const initial = await post(body, true);
  assert.equal(initial.status, 201);
  const receipt = await initial.json();
  assert.equal(receipt.dashboardPath, "/?task=" + receipt.taskId);
  assert.match(receipt.taskId, /^[a-f0-9-]{36}$/);
  const duplicate = await post(body, true);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), receipt);
  assert.equal((await post({ ...body, spec: { ...spec, notice: "Changed fixture notice" } }, true)).status, 409);

  const request = (path, options = {}) => fetch(origin + path, {
    ...options, redirect: "error", signal: AbortSignal.timeout(5000),
  });
  const dashboard = await request(receipt.dashboardPath);
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.headers.get("set-cookie"), null);
  await dashboard.body.cancel();
  const taskPath = "/api/tasks/" + receipt.taskId;
  const unauthenticated = await request(taskPath + "/brief");
  assert.equal(unauthenticated.status, 401);
  await unauthenticated.body.cancel();
  const integrationOnly = await request(taskPath + "/brief", { headers: { Authorization: "Bearer " + token } });
  assert.equal(integrationOnly.status, 401);
  await integrationOnly.body.cancel();

  const credentials = readDashboardOwnerCredentials({ dataDir });
  const ticket = issueDashboardOwnerTicket({ credentials, audience: "browser", origin });
  const ownerSession = await request("/api/owner/session", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ ticket }),
  });
  assert.equal(ownerSession.status, 200);
  assert.equal(ownerSession.headers.get("set-cookie"), null);
  const { token: ownerToken, expiresAt } = await ownerSession.json();
  assert.match(ownerToken, /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(expiresAt) && expiresAt > Date.now());
  const headers = { Authorization: "Bearer " + ownerToken };
  const get = suffix => request(taskPath + suffix, { headers });
  const brief = await get("/brief");
  assert.equal(brief.status, 200);
  assert.deepEqual(await brief.json(), spec);
  const wait = AbortSignal.timeout(8000);
  let task;
  do {
    const response = await get("");
    assert.equal(response.status, 200);
    task = await response.json();
    if (task.state === "queued" || task.state === "running") {
      await new Promise(resolve => setTimeout(resolve, 100));
      wait.throwIfAborted();
    }
  } while (task.state === "queued" || task.state === "running");
  assert.equal(task.reason, "brief_review_required");
  assert.deepEqual(task.result.files, [outputPath]);
  const file = await get("/file?name=" + encodeURIComponent(outputPath));
  assert.equal(file.status, 200);
  assert.equal(await file.text(), content);
  assert.equal(readFileSync(join(task.result.workspace, outputPath), "utf8"), content);
  console.log("ReelMind delivery and owner-authorized receipt verification passed over loopback.");
  console.log(origin + receipt.dashboardPath);
}

const fixturePort = process.env.AGENT_RECEIVER_FIXTURE_PORT;
const fixtureData = process.env.AGENT_RECEIVER_FIXTURE_DATA;
if (fixturePort || fixtureData) {
  assert.ok(fixturePort && fixtureData, "Supply both the fixture port and its isolated data directory.");
  await deliverToFixture(fixturePort, fixtureData);
} else {
  await verifyLocal();
}
