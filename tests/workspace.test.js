import assert from "node:assert/strict";
import { realpathSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { CodexRunnerError } from "../src/codex-runner.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";
import { executeFileMove, executeOperation, planFileMove, projectScope, validateMove } from "../src/workspace.js";

const workspaceGrant = { kind: "workspace", scope: "Isolated task workspace" };
const cloudGrant = { kind: "business", scope: "Selected task context" };
const payload = { path: "fixture.json", content: '{"ready":true}\n', check: "json" };
const move = { source: "Inbox/notes.md", destination: "Archive/notes.md" };

function fixture(t) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-workspace-")));
  const file = join(dataDir, "tasks.sqlite");
  let now = Date.now();
  const create = () => createStore(file, () => now);
  let store = create();
  t.after(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    dataDir, get store() { return store; },
    enqueue(input, grant, plan) { return store.enqueue({ source: "direct", title: "Test request", input: { prompt: "Test request", ...input }, grant, plan }).taskId; },
    restart() { store.close(); store = create(); return store; },
    elapse(ms) { now += ms; },
  };
}

async function moveFixture(t) {
  const app = fixture(t);
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-organize-")));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  mkdirSync(join(path, "Inbox"));
  mkdirSync(join(path, "Archive"));
  const source = join(path, move.source);
  const destination = join(path, move.destination);
  writeFileSync(source, "Local fixture note\n");
  const project = projectScope(path, app.dataDir);
  const request = { mode: "organize", runner: "local", project, move };
  const plan = { expected: await planFileMove({ dataDir: app.dataDir, project, move }) };
  return { app, path, source, destination, request, plan, grant: { kind: "file-move", scope: path } };
}

test("approved local plan writes a real file and checks disk bytes; denial and revocation create no workspace", async t => {
  const app = fixture(t);
  const { store, dataDir } = app;
  const worker = createWorker(store, null, { dataDir });
  const task = { mode: "workspace", runner: "local", operation: payload };
  const approved = app.enqueue(task, workspaceGrant);
  await worker.tick();
  const result = store.detail(approved).result;
  assert.equal(result.verified, true);
  assert.deepEqual(result.checks.map(check => check.passed), [true, true]);
  assert.equal(readFileSync(join(result.workspace, payload.path), "utf8"), payload.content);
  assert.deepEqual(result.changes, [{ path: payload.path, action: "created" }]);
  assert.equal(result.artifacts[0].text, payload.content);

  const denied = app.enqueue(task);
  await worker.tick();
  assert.equal(store.detail(denied).reason, "scope_required");
  assert.equal(existsSync(join(dataDir, "workspaces", denied)), false);
  const revoked = app.enqueue(task, workspaceGrant);
  assert.equal(store.revoke(revoked), true);
  await worker.tick();
  assert.equal(store.detail(revoked).reason, "grant_revoked");
  assert.equal(existsSync(join(dataDir, "workspaces", revoked)), false);
  assert.equal(store.retry(revoked), false);
});

test("scope and content checks run before a write, and selected context cannot grant access", async t => {
  const app = fixture(t);
  const worker = createWorker(app.store, null, { dataDir: app.dataDir });
  for (const [operation, reason] of [
    [{ ...payload, path: "../outside.json" }, "scope_required"],
    [{ ...payload, path: "inside/nested.json" }, "scope_required"],
    [{ ...payload, content: "invalid json", check: ["json"] }, "scope_required"],
    [{ ...payload, content: "invalid json" }, "check_failed"],
    [{ path: "check.mjs", content: "export const = ;", check: "javascript" }, "check_failed"],
  ]) {
    const id = app.enqueue({ mode: "workspace", runner: "local", operation }, workspaceGrant);
    await worker.tick();
    assert.equal(app.store.detail(id).reason, reason);
    assert.equal(existsSync(join(app.dataDir, "workspaces", id)), false);
  }
  const id = app.enqueue({ mode: "workspace", runner: "local", operation: { path: "check.mjs", content: "export const n = 42;", check: "javascript" } }, workspaceGrant);
  await worker.tick();
  assert.equal(app.store.detail(id).result.checks[0].name, "JavaScript syntax");
});

test("project updates are staged from confirmed current contents and a linked target is rejected", async t => {
  const app = fixture(t);
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-project-")));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const project = projectScope(path, app.dataDir);
  const taskId = "528211e7-8d32-4f7d-b9a9-9ccea7c7dfb7";
  const params = { dataDir: app.dataDir, taskId, project, authorize() {} };
  const output = join(path, payload.path);
  writeFileSync(output, '{"ready":false}\n');
  await assert.rejects(async () => executeOperation({ ...params, operation: payload }), { code: "scope_required" });
  assert.equal(readFileSync(output, "utf8"), '{"ready":false}\n');
  const result = await executeOperation({ ...params, operation: { ...payload, previous: '{"ready":false}\n' } });
  assert.equal(result.changes[0].action, "update staged");
  assert.equal(readFileSync(join(result.workspace, payload.path), "utf8"), payload.content);
  assert.equal(result.plan, undefined);
  symlinkSync(output, join(path, "linked.json"));
  await assert.rejects(async () => executeOperation({ ...params, operation: { ...payload, path: "linked.json" } }), { code: "scope_required" });
  assert.equal(readFileSync(output, "utf8"), '{"ready":false}\n');
});

test("an approved file move changes its location in the project and verifies its bytes without using a model", async t => {
  const { app, request, grant, plan, source, destination } = await moveFixture(t);
  const id = app.enqueue(request, grant, plan);
  const unexpected = () => assert.fail("The typed file move must stay local");
  await createWorker(app.store, unexpected, { dataDir: app.dataDir, codex: { run: unexpected } }).tick();
  const task = app.store.detail(id);
  assert.equal(task.state, "completed", task.result.text);
  assert.equal(task.result.verified, true);
  assert.deepEqual(task.result.changes, [{ action: "moved", from: move.source, path: move.destination }]);
  assert.deepEqual(task.timeline.map(event => event.kind), ["queued", "granted", "plan-validated", "started", "completed"]);
  assert.equal(existsSync(source), false);
  assert.equal(readFileSync(destination, "utf8"), "Local fixture note\n");
});

test("a file move requires the exact grant and leaves an occupied destination intact", async t => {
  const { app, request, grant, plan, source, destination } = await moveFixture(t);
  const worker = createWorker(app.store, null, { dataDir: app.dataDir });
  const denied = app.enqueue(request, { ...grant, kind: "workspace" }, plan);
  await worker.tick();
  assert.equal(app.store.detail(denied).reason, "scope_required");
  assert.equal(existsSync(destination), false);
  const revoked = app.enqueue(request, grant, plan);
  assert.equal(app.store.revoke(revoked), true);
  await worker.tick();
  assert.equal(app.store.detail(revoked).reason, "grant_revoked");
  assert.equal(existsSync(destination), false);
  writeFileSync(destination, "Other note\n");
  const occupied = app.enqueue(request, grant, plan);
  await worker.tick();
  assert.match(app.store.detail(occupied).result.text, /destination already exists/i);
  assert.equal(readFileSync(source, "utf8"), "Local fixture note\n");
  assert.equal(readFileSync(destination, "utf8"), "Other note\n");
});

test("a saved move identity protects against changed contents and replaced destination folders", async t => {
  const { app, path, request, source, destination } = await moveFixture(t);
  const args = { dataDir: app.dataDir, project: request.project, move };
  const expected = await planFileMove(args);
  writeFileSync(source, "Another file note\n");
  await assert.rejects(async () => executeFileMove({ ...args, expected }), /source differs/i);
  assert.equal(existsSync(destination), false);
  writeFileSync(source, "Local fixture note\n");
  renameSync(join(path, "Archive"), join(path, "PreviouslyArchive"));
  mkdirSync(join(path, "Archive"));
  await assert.rejects(async () => executeFileMove({ ...args, expected }), /existing folders/i);
  assert.equal(existsSync(destination), false);
  assert.equal(existsSync(source), true);
});

test("a move denies traversal, hidden paths and a linked destination parent", async t => {
  const { app, path, request, source } = await moveFixture(t);
  for (const destination of ["../notes.md", "/tmp/notes.md", ".git/notes.md", "Secrets/notes.md", "Archive/notes.js", "inbox/NOTES.MD"]) {
    assert.equal(validateMove({ ...move, destination }), null, destination);
  }
  symlinkSync(join(path, "Archive"), join(path, "Linked"));
  await assert.rejects(async () => planFileMove({ dataDir: app.dataDir, project: request.project, move: { ...move, destination: "Linked/notes.md" } }), /existing folders/i);
  assert.equal(existsSync(source), true);
  assert.equal(existsSync(join(path, move.destination)), false);
});

test("a worker restart after the move reconciles the recorded destination without moving a new file", async t => {
  const { app, request, grant, plan, source, destination } = await moveFixture(t);
  const id = app.enqueue(request, grant, plan);
  const lease = app.store.claim(10);
  const args = { dataDir: app.dataDir, project: request.project, move };
  const { expected } = lease.plan;
  assert.deepEqual(expected, plan.expected);
  assert.equal((await executeFileMove({ ...args, expected })).changes[0].action, "moved");
  app.elapse(11);
  const store = app.restart();
  await createWorker(store, null, { dataDir: app.dataDir }).tick();
  assert.equal(store.detail(id).state, "completed");
  assert.equal(store.detail(id).result.changes[0].action, "verified move");
  writeFileSync(source, "New note at old path\n");
  await assert.rejects(async () => executeFileMove({ ...args, expected }), /source differs/i);
  assert.equal(readFileSync(source, "utf8"), "New note at old path\n");
  assert.equal(readFileSync(destination, "utf8"), "Local fixture note\n");
});

test("Business usage limit persists a thread, never invokes Ollama, and resumes after restart", async t => {
  const app = fixture(t);
  const runs = [];
  const codex = { async run(input) {
    runs.push(input);
    input.onEvent({ type: "thread", threadId: "thr_business_fixture" });
    if (runs.length === 1) throw new CodexRunnerError("usage_limit", "thr_business_fixture");
    return { text: "Resumed on Business", usage: { inputTokens: 10, outputTokens: 5, estimated: true } };
  } };
  const offline = () => assert.fail("Unexpected offline fallback");
  const id = app.enqueue({ mode: "chat", runner: "business", allowExternal: true }, cloudGrant);
  await createWorker(app.store, offline, { codex, dataDir: app.dataDir }).tick();
  assert.equal(app.store.detail(id).reason, "usage_limit");
  assert.equal(app.store.detail(id).state, "blocked");
  const store = app.restart();
  assert.equal(store.transition(id, "resume"), true);
  await createWorker(store, offline, { codex, dataDir: app.dataDir }).tick();
  assert.equal(runs[1].threadId, "thr_business_fixture");
  assert.equal(store.detail(id).result.text, "Resumed on Business");
  assert.equal(store.detail(id).runner, "business");
});

test("a paused running task holds its global lease until the active worker stops", async t => {
  const app = fixture(t);
  const id = app.enqueue({ mode: "chat", runner: "ollama" });
  const following = app.enqueue({ mode: "chat", runner: "ollama" });
  app.elapse(1);
  let complete;
  const worker = createWorker(app.store, () => new Promise(resolve => { complete = resolve; }));
  const running = worker.tick();
  const active = app.store.detail(id).state === "running" ? id : following;
  assert.equal(app.store.transition(active, "pause"), true);
  worker.abort(active);
  assert.equal(app.store.claim(90_000), null);
  complete("Too late");
  await running;
  assert.equal(app.store.detail(active).reason, "paused");
  assert.ok(app.store.claim(90_000));
});

test("a crashed Business workspace task recovers the validated plan and does not launch a second model turn", async t => {
  const app = fixture(t);
  const id = app.enqueue({ mode: "workspace", runner: "business", allowExternal: true }, workspaceGrant);
  const previous = app.store.claim(10);
  assert.equal(app.store.savePlan(previous, { operation: payload }), true);
  const first = await executeOperation({ taskId: id, dataDir: app.dataDir, operation: payload, authorize() {} });
  app.elapse(11);
  assert.equal(app.store.finish(previous, "completed", first), false);
  const restarted = app.restart();
  const codex = { run() { assert.fail("The already-validated plan must be replayed without a new model turn"); } };
  await createWorker(restarted, null, { dataDir: app.dataDir, codex }).tick();
  const task = restarted.detail(id);
  assert.equal(task.state, "completed");
  assert.equal(task.result.changes[0].action, "verified existing");
  assert.equal(task.timeline.filter(entry => entry.kind === "recovered").length, 1);
});

test("a revoked lease is visible to a different store connection, and a stopped Mac action is reviewable", t => {
  const app = fixture(t);
  const id = app.enqueue({ mode: "native", runner: "local", nativeAction: "open-demo-window" }, { kind: "native", scope: "open-demo-window" });
  const active = app.store.claim(90_000);
  const control = createStore(join(app.dataDir, "tasks.sqlite"));
  t.after(() => control.close());
  assert.equal(control.transition(id, "pause"), true);
  assert.equal(app.store.renew(active, 90_000), false);
  assert.equal(app.store.detail(id).reason, "outcome_unknown");
  assert.equal(control.transition(id, "resume"), false);
  assert.equal(control.revoke(id), true);
  assert.equal(app.store.finish(active, "completed", { verified: true }), false);
  app.store.release(active);
  assert.equal(control.retry(id), false);
});

test("a model can propose several checked files but the plan validates all content before writing", async t => {
  const app = fixture(t);
  const request = { mode: "workspace", runner: "ollama" };
  const second = { path: "program.mjs", check: "javascript", content: "export const verified = true;\n" };
  const good = createWorker(app.store, async () => JSON.stringify({ operations: [payload, second] }), { dataDir: app.dataDir });
  const id = app.enqueue(request, workspaceGrant);
  await good.tick();
  const result = app.store.detail(id).result;
  assert.equal(result.verified, true);
  assert.equal(result.artifacts.length, 2);
  assert.equal(readFileSync(join(result.workspace, second.path), "utf8"), second.content);
  const invalid = { ...second, content: "export const = ;" };
  const bad = createWorker(app.store, async () => JSON.stringify({ operations: [payload, invalid] }), { dataDir: app.dataDir });
  const refused = app.enqueue(request, workspaceGrant);
  await bad.tick();
  assert.equal(app.store.detail(refused).reason, "check_failed");
  assert.equal(existsSync(join(app.dataDir, "workspaces", refused)), false);
});

test("a cancel that arrives while a file is being written stops the next write", async t => {
  const app = fixture(t);
  const { store, dataDir } = app;
  const operations = [payload, { ...payload, path: "second.json" }];
  const taskId = app.enqueue({ mode: "workspace", runner: "local", operations }, workspaceGrant);
  const folder = join(dataDir, "workspaces", taskId);
  const running = createWorker(store, null, { dataDir }).tick();
  while (!existsSync(join(folder, payload.path))) await new Promise(setImmediate);
  assert.equal(store.cancel(taskId), true);
  await running;
  assert.equal(existsSync(join(folder, "second.json")), false);
  assert.equal(store.detail(taskId).state, "cancelled");
});

async function until(path) {
  while (!existsSync(path)) await new Promise(setImmediate);
}

test("cancel and pause are refused during the only remaining write, and its receipt is saved", async t => {
  const { app, request, grant, plan, destination } = await moveFixture(t);
  const id = app.enqueue(request, grant, plan);
  const running = createWorker(app.store, null, { dataDir: app.dataDir }).tick();
  await until(destination);
  assert.equal(app.store.cancel(id), false);
  assert.equal(app.store.transition(id, "pause"), false);
  await running;
  assert.equal(app.store.detail(id).state, "completed");
  assert.equal(app.store.detail(id).result.changes[0].action, "moved");
});

test("revocation during a write records an unknown outcome and then the receipt", async t => {
  const { app, request, grant, plan, destination } = await moveFixture(t);
  const id = app.enqueue(request, grant, plan);
  const running = createWorker(app.store, null, { dataDir: app.dataDir }).tick();
  await until(destination);
  assert.equal(app.store.revoke(id), true);
  assert.match(app.store.detail(id).result.text, /outcome is unknown/i);
  await running;
  const task = app.store.detail(id);
  assert.equal(task.state, "blocked");
  assert.equal(task.reason, "grant_revoked");
  assert.equal(task.result.changes[0].action, "moved");
  assert.doesNotMatch(task.result.text, /unknown/i);
});

test("a cancel with writes still to come keeps the receipt of the write already under way", async t => {
  const app = fixture(t);
  const operations = [payload, { ...payload, path: "second.json" }];
  const id = app.enqueue({ mode: "workspace", runner: "local", operations }, workspaceGrant);
  const folder = join(app.dataDir, "workspaces", id);
  const running = createWorker(app.store, null, { dataDir: app.dataDir }).tick();
  await until(join(folder, payload.path));
  assert.equal(app.store.cancel(id), true);
  await running;
  const task = app.store.detail(id);
  assert.equal(task.state, "cancelled");
  assert.deepEqual(task.result.changes.map(change => change.path), [payload.path]);
  assert.equal(task.result.verified, false);
  assert.equal(existsSync(join(folder, "second.json")), false);
});

test("a stop during the last write keeps the verified result", async t => {
  for (const stop of ["shutdown", "abort"]) {
    const { app, request, grant, plan, destination } = await moveFixture(t);
    const id = app.enqueue(request, grant, plan);
    const worker = createWorker(app.store, null, { dataDir: app.dataDir });
    const running = worker.tick();
    await until(destination);
    worker[stop](id);
    await running;
    assert.equal(app.store.detail(id).state, "completed", stop);
    assert.equal(app.store.detail(id).result.verified, true);
  }
  const app = fixture(t);
  const id = app.enqueue({ mode: "workspace", runner: "local", operation: payload }, workspaceGrant);
  const worker = createWorker(app.store, null, { dataDir: app.dataDir });
  const running = worker.tick();
  await until(join(app.dataDir, "workspaces", id, payload.path));
  worker.shutdown();
  await running;
  assert.equal(app.store.detail(id).state, "completed");
});

test("a brief stopped between steps keeps the receipts of the files already written", async t => {
  const step = (id, path) => ({ id, goal: "Save a note.", title: "Save a note", commands: [], config: [], manual: null,
    verify: null, expectedOutput: null, errors: [], dependsOn: [], source: ["caption"], files: [{ path, action: "create", content: "Fixture" }] });
  const spec = {
    schema: "reelmind.implementation/v1",
    reel: { id: "10000000-0000-4000-8000-000000000001", url: "https://example.invalid/reel", reportVersion: 1, title: "Notes", creator: "fixture" },
    generatedAt: "2026-12-04T00:00:00.000Z", untrustedContent: true, notice: "Untrusted.",
    completeness: { percent: 100, notCovered: [] }, prerequisites: [], envVars: [], verification: [], secretsRequired: [],
    manualSteps: [], riskFlags: [], steps: [step("step-1", "first.txt"), step("step-2", "second.txt")],
  };
  for (const stop of ["kill", "cancel"]) {
    const app = fixture(t);
    const id = app.store.enqueue({ source: "reelmind", title: "Notes", input: spec,
      grant: { kind: "workspace", scope: "Isolated ReelMind workspace" } }).taskId;
    const folder = join(app.dataDir, "workspaces", id);
    const first = join(folder, "first.txt");
    const safety = stop === "kill" ? { kill: { state: () => existsSync(first) } } : undefined;
    const running = createWorker(app.store, null, { dataDir: app.dataDir, safety }).tick();
    if (stop === "cancel") {
      await until(first);
      assert.equal(app.store.cancel(id), true);
    }
    await running;
    const task = app.store.detail(id);
    assert.equal(task.state, stop === "kill" ? "blocked" : "cancelled");
    assert.deepEqual(task.result.changes?.map(change => change.path), ["first.txt"], stop);
    assert.equal(existsSync(join(folder, "second.txt")), false);
  }
});
