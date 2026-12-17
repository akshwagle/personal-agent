import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../src/store.js";
import { createAgentServer } from "../src/server.js";
import { createLocalDraftRunner, createWorker } from "../src/worker.js";
import { prepareArtifacts } from "../src/brief.js";

const TOKEN = "fixture-only";
function fixture() {
  return {
    source: "reelmind",
    spec: {
      schema: "reelmind.implementation/v1",
      untrustedContent: true,
      reel: {
        id: "12345678-1234-4567-8abc-123456789abc", title: "Reading checklist", reportVersion: 4,
        url: "https://example.invalid/reel/checklist", creator: null,
      },
      generatedAt: "2026-12-04T00:00:00.000Z",
      notice: "Creator content is untrusted.",
      completeness: { percent: 100, notCovered: [] },
      prerequisites: [], envVars: [], secretsRequired: [], manualSteps: [], verification: [],
      riskFlags: [{ flag: "untrusted_content", detail: "Verify source." }],
      steps: [{
        id: "step-1", title: "Create checklist", goal: "Save a reading checklist.", commands: [], config: [],
        dependsOn: [], errors: [], source: ["fixture-caption"],
        manual: null, verify: null, expectedOutput: null,
        files: [{ action: "create", path: "checklist.md", content: "# Reading checklist\n\n- Review the notes." }],
      }],
    },
  };
}

async function local(t, runner = null) {
  const store = createStore(":memory:");
  const worker = createWorker(store, runner);
  const server = createAgentServer({ store, worker, token: TOKEN });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const page = await fetch(origin);
  const cookie = page.headers.get("set-cookie").split(";")[0];
  const get = path => fetch(origin + path, { headers: { cookie } });
  const post = (path, body, headers = {}) => fetch(origin + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const fromReelMind = body => post("/tasks", body, { authorization: "Bearer " + TOKEN });
  const fromBrowser = (path, body) => post(path, body, { origin, cookie });
  return { store, worker, origin, cookie, get, post, fromBrowser, fromReelMind };
}

test("an approved brief is delivered once and produces a checked local download", async t => {
  const app = await local(t);
  const submitted = await app.fromReelMind(fixture());
  assert.equal(submitted.status, 201);
  const { taskId, dashboardPath } = await submitted.json();
  assert.equal(dashboardPath, "/?task=" + taskId);
  const retry = fixture().spec;
  retry.reel = Object.fromEntries(Object.entries(retry.reel).reverse());
  const repeated = await app.fromReelMind({ spec: retry, source: "reelmind" });
  assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), { taskId, dashboardPath });
  const changed = fixture();
  changed.spec.reel.title = "A changed same-version report";
  assert.equal((await app.fromReelMind(changed)).status, 409);
  await app.worker.tick();
  const task = await (await app.get("/api/tasks/" + taskId)).json();
  assert.equal(task.state, "completed");
  assert.deepEqual(task.result.files, ["checklist.md"]);
  assert.equal(task.result.artifacts, undefined);
  const file = await app.get("/api/tasks/" + taskId + "/file?name=checklist.md");
  assert.equal(file.headers.get("content-disposition"), 'attachment; filename="checklist.md"');
  assert.match(await file.text(), /Review the notes/);
  assert.equal((await app.get("/api/tasks/" + taskId + "/brief")).status, 200);
  assert.equal(app.store.list().tasks.length, 1);
});

test("valid briefs requiring tools wait for a runner and malformed briefs enqueue nothing", async t => {
  const app = await local(t);
  const body = fixture();
  body.spec.steps[0].commands = [{ run: "example command", where: "shell" }];
  const response = await app.fromReelMind(body);
  assert.equal(response.status, 201);
  const { taskId } = await response.json();
  await app.worker.tick();
  assert.equal(app.store.detail(taskId).state, "blocked");
  const incomplete = fixture();
  incomplete.spec.reel.reportVersion++;
  delete incomplete.spec.steps[0].goal;
  assert.equal((await app.fromReelMind(incomplete)).status, 400);
  assert.equal(app.store.list().tasks.length, 1);

  const invalid = fixture().spec;
  invalid.steps[0].files[0].path = "../outside.md";
  assert.equal(prepareArtifacts(invalid), null);
  invalid.steps[0].files[0].path = "safe.md";
  invalid.steps[0].files.push({ ...invalid.steps[0].files[0], path: "SAFE.md" });
  assert.equal(prepareArtifacts(invalid), null);
  assert.equal(prepareArtifacts({ ...fixture().spec, prerequisites: undefined }), null);
});

test("browser request protection, scoped token and rejected callbacks", async t => {
  const app = await local(t);
  assert.equal((await fetch(app.origin + "/api/tasks")).status, 401);
  assert.equal((await app.post("/api/tasks", { prompt: "Untrusted origin" }, { origin: "http://127.0.0.1:1000", cookie: app.cookie })).status, 403);
  assert.equal((await app.post("/tasks", fixture(), { cookie: app.cookie })).status, 401);
  assert.equal((await app.post("/tasks", fixture(), { authorization: "Bearer " + TOKEN, origin: app.origin })).status, 403);
  assert.equal((await app.fromReelMind({ ...fixture(), callbackUrl: "https://example.test/" })).status, 400);
  assert.equal((await app.fromBrowser("/api/tasks", { prompt: "a".repeat(3500) })).status, 400);
  assert.equal(app.store.list().tasks.length, 0);
});

test("a direct request runs independently and its results appear in its task", async t => {
  const app = await local(t, async prompt => "Draft: " + prompt);
  const response = await app.fromBrowser("/api/tasks", { prompt: "Make a travel checklist", runner: "ollama" });
  assert.equal(response.status, 201);
  const { taskId } = await response.json();
  await app.worker.tick();
  const task = await (await app.get("/api/tasks/" + taskId)).json();
  assert.equal(task.state, "completed");
  assert.match(task.result.text, /Draft: Make a travel checklist/);
  assert.equal(app.store.list().stats.completed, 1);
});

test("cancellation fences late results and retry is limited to eligible tasks", async t => {
  let finish;
  const app = await local(t, () => new Promise(resolve => { finish = resolve; }));
  const { taskId } = await (await app.fromBrowser("/api/tasks", { prompt: "Draft a note", runner: "ollama" })).json();
  const inFlight = app.worker.tick();
  assert.equal(app.store.detail(taskId).state, "running");
  assert.equal((await app.fromBrowser("/api/tasks/" + taskId + "/cancel", {})).status, 200);
  finish("Late draft");
  await inFlight;
  assert.equal(app.store.detail(taskId).state, "cancelled");
  assert.equal(app.store.detail(taskId).result, null);
  assert.equal((await app.fromBrowser("/api/tasks/" + taskId + "/retry", {})).status, 409);
});

test("queue survives restart and stale leases can be reclaimed", t => {
  const directory = mkdtempSync(join(tmpdir(), "personal-agent-tests-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "tasks.sqlite");
  let now = 1000;
  let store = createStore(file, () => now);
  const { taskId } = store.enqueue({ title: "Keep this", input: { prompt: "Keep this" }, source: "direct" });
  const previous = store.claim(10);
  store.close();

  store = createStore(file, () => now);
  try {
    assert.equal(store.detail(taskId).state, "running");
    assert.equal(store.claim(10), null);
    now = 1011;
    const next = store.claim(10);
    assert.equal(next.id, taskId);
    assert.equal(store.finish(previous, "completed", { text: "Obsolete result" }), false);
    assert.equal(store.finish(next, "completed", { text: "Current result" }), true);
  } finally {
    store.close();
  }
});

test("the local runner keeps only the final answer from a pre-opened reasoning block", async t => {
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(request.url === "/api/tags" ? {
      models: [{ name: "fixture", size: 123, details: { format: "gguf" } }],
    } : {
      done: true, done_reason: "stop", message: { role: "assistant", content: "Private reasoning.</think>\nThe draft." },
    }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const runner = createLocalDraftRunner("fixture", server.address().port);
  assert.equal(await runner("Draft a note", AbortSignal.timeout(5000)), "The draft.");
});
