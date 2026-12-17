import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";
import { executeOperation, workflowInput } from "../src/workspace.js";

const plan = { version: 1, operation: { path: "fixture.json", content: '{"ready":true}\n', check: "json" } };
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

function fixture(t, validateWorkflow = workflowInput) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-agent-learning-")));
  const file = join(root, "tasks.sqlite");
  const stores = new Set();
  let clock = at(4, 8);

  function open() {
    const store = createStore(file, () => clock, { validateWorkflow });
    stores.add(store);
    return store;
  }

  function close(store) {
    if (stores.delete(store)) store.close();
  }

  t.after(() => {
    for (const store of stores) close(store);
    rmSync(root, { recursive: true, force: true });
  });

  async function runFile(store, expectedTaskId) {
    const task = store.claim(90_000);
    assert.equal(task.id, expectedTaskId);
    const result = await executeOperation({ dataDir: root, taskId: task.id, operation: task.input.operation, authorize() {
      assert.equal(store.grant(task.id)?.revoked_at, null);
      assert.equal(store.isCurrent(task), true);
    } });
    assert.equal(store.finish(task, "completed", result), true);
    assert.equal(readFileSync(join(result.workspace, task.input.operation.path), "utf8"), task.input.operation.content);
    return result;
  }

  async function seed(store, input = {}, grant = workflowInput(plan, true).grant) {
    const { taskId } = store.enqueue({ source: "direct", title: "Checked JSON fixture", grant,
      input: { ...workflowInput(plan, true).input, prompt: "Create JSON fixture", ...input } });
    await runFile(store, taskId);
    return taskId;
  }

  async function learnWorkflow(store, taskId) {
    taskId ??= await seed(store);
    assert.ok(store.learning.feedback(taskId, { workflowName: "Daily readiness" }));
    assert.equal(store.learning.review().entriesCreated, 1);
    return store.learning.get().workflows[0];
  }

  return { root, file, open, close, seed, learnWorkflow, runFile, setTime(value) { clock = value; } };
}

test("a real checked file and explicit correction yield traceable memory and a replayable named workflow", async t => {
  const f = fixture(t);
  let store = f.open();
  const taskId = await f.seed(store);
  f.setTime(at(4, 8, 10));
  const feedback = store.learning.feedback(taskId, { rating: "helpful", correction: "Use short keys in readiness files.",
    workflowName: "Project readiness" });
  assert.equal(feedback.evidence.verified, true);
  assert.match(feedback.evidence.resultDigest, /^[a-f0-9]{64}$/);

  const review = store.learning.review();
  const { workflows: [workflow], entries: [memory], metrics } = store.learning.get();
  assert.equal(review.entriesCreated, 2);
  assert.equal(workflow.title, "Project readiness");
  assert.equal(memory.text, "Use short keys in readiness files.");
  assert.equal(memory.active, false);
  assert.deepEqual(workflow.evidence, { ...feedback.evidence, feedbackId: feedback.id, reviewId: review.id });
  assert.deepEqual(memory.evidence, workflow.evidence);
  assert.equal(metrics.verificationRate, 1);
  assert.equal(metrics.feedback.helpful, 1);
  assert.equal(store.learning.review().entriesCreated, 0);
  assert.equal(store.list().tasks.length, 1);
  assert.equal(store.grants().length, 1);

  // Revocation of the original task scope is independent of any future replay.
  assert.equal(store.revoke(taskId), true);
  assert.equal(store.learning.replay(workflow.id, { workflowVersion: workflow.version, approved: true }), null);
  assert.equal(store.learning.replay(workflow.id, { workflowVersion: workflow.version, approved: true, grant: { kind: "project" } }), null);
  assert.equal(store.list().tasks.length, 1);
  const replay = store.learning.replay(workflow.id, { workflowVersion: workflow.version, approved: true, grant: true });
  assert.notEqual(replay.taskId, taskId);
  assert.equal(store.grant(replay.taskId).scope, "Isolated task workspace");
  assert.equal(store.grant(replay.taskId).revoked_at, null);
  assert.notEqual((await f.runFile(store, replay.taskId)).workspace, store.detail(taskId).result.workspace);
  assert.equal(store.detail(replay.taskId).timeline.find(event => event.kind === "workflow-replay").workflowId, workflow.id);

  const edited = store.learning.edit(memory.id, { text: "Prefer descriptive JSON keys.", active: true });
  assert.equal(edited.version, 2);
  const undone = store.learning.undo(memory.id);
  assert.equal(undone.version, 3);
  assert.equal(undone.restoredFrom, 1);
  assert.equal(undone.text, memory.text);
  assert.equal(undone.active, false);
  f.close(store);
  store = f.open();
  const exported = store.learning.exportData();
  assert.equal(exported.history.find(item => item.id === review.id).entriesCreated, 2);
  assert.deepEqual(exported.revisions.filter(entry => entry.id === memory.id).map(entry => entry.version), [1, 2, 3]);
  assert.deepEqual(exported.revisions.find(entry => entry.id === workflow.id).plan, plan);
  assert.equal(exported.metrics.completed, 2);
});

test("daily review is local-time, survives restart and honors opt-in without granting access", async t => {
  const f = fixture(t);
  let store = f.open();
  assert.deepEqual(store.learning.settings({ enabled: true, time: "09:00", autoApply: true }), {
    enabled: true, time: "09:00", autoApply: true,
  });
  const file = await f.seed(store);
  store.learning.feedback(file, { correction: "A readiness parser consumes JSON.", correctionKind: "fact" });

  const { taskId: failed } = store.enqueue({ title: "Failed draft", source: "direct", input: { prompt: "try drafting" } });
  const attempt = store.claim(90_000);
  assert.equal(attempt.id, failed);
  store.finish(attempt, "failed", { text: "Draft unavailable." });
  assert.equal(store.learning.feedback(failed, { workflowName: "Unverified recipe" }), null);
  store.learning.feedback(failed, { correction: "Review before retaining incomplete work.", rating: "needs-work" });
  const before = store.grants();

  f.setTime(at(4, 8, 59));
  assert.deepEqual(store.learning.tick(), { review: null, scheduled: [] });
  f.close(store);
  store = f.open();
  f.setTime(at(4, 9));
  const first = store.learning.tick().review;
  assert.equal(first.day, "2026-12-04");
  assert.equal(first.stats.failed, 1);
  assert.equal(first.stats.feedback.needsWork, 1);
  assert.equal(first.entriesCreated, 2);
  const memory = store.learning.get().entries;
  assert.equal(memory.find(entry => entry.kind === "fact").active, true);
  assert.equal(memory.find(entry => entry.evidence.taskId === failed).active, false);
  assert.deepEqual(store.learning.context("Describe the readiness parser and its JSON format."), [
    { kind: "fact", text: "A readiness parser consumes JSON." },
  ]);
  assert.deepEqual(store.learning.context("Review the pruned basil plants."), []);
  assert.deepEqual(store.grants(), before);
  assert.equal(store.learning.tick().review, null);

  f.close(store);
  store = f.open();
  f.setTime(at(5, 8));
  assert.equal(store.learning.tick().review, null);
  f.setTime(at(5, 10));
  assert.equal(store.learning.tick().review.day, "2026-12-05");
  assert.equal(store.learning.get().history.filter(item => item.trigger === "daily").length, 2);
});

test("a schedule pins the approved workflow version and enqueues one fresh grant for each durable local occurrence", async t => {
  const f = fixture(t);
  let store = f.open();
  const taskId = await f.seed(store);
  const workflow = await f.learnWorkflow(store, taskId);
  const request = { workflowId: workflow.id, workflowVersion: workflow.version, enabled: true, time: "09:00", approved: true };
  assert.equal(store.learning.schedule({ ...request, approved: false }), null);
  const routine = store.learning.schedule(request);
  assert.equal(store.learning.schedule(request).id, routine.id);
  assert.equal(store.learning.get().schedules.length, 1);
  assert.equal(routine.workflowVersion, 1);
  assert.equal(store.learning.tick().scheduled.length, 0);
  f.close(store);

  // The worker was stopped at the first due time. Both instances reopening the
  // same store must see the same occurrence and queue item.
  f.setTime(at(5, 8));
  store = f.open();
  const secondWorker = f.open();
  const [occurrence] = store.learning.tick().scheduled;
  assert.equal(occurrence.day, "2026-12-04");
  assert.equal(occurrence.id, routine.id);
  assert.equal(secondWorker.learning.tick().scheduled.length, 0);
  assert.deepEqual(store.list().tasks.map(task => task.id).sort(), [taskId, occurrence.taskId].sort());
  assert.ok(store.grant(occurrence.taskId));
  assert.equal(store.revoke(occurrence.taskId), true);
  assert.equal(secondWorker.claim(90_000), null);

  const amended = store.learning.edit(workflow.id, { title: "Revised workflow" });
  assert.equal(amended.version, 2);
  assert.equal(store.learning.get().schedules[0].needsApproval, true);
  f.setTime(at(5, 9));
  assert.equal(store.learning.tick().scheduled.length, 0);
  assert.equal(store.learning.get().schedules[0].enabled, false);
  f.setTime(at(5, 9, 1));
  const next = store.learning.schedule({ ...request, id: routine.id, workflowVersion: amended.version });
  assert.equal(next.workflowVersion, 2);
  assert.equal(next.nextDay, "2026-12-06");
  f.setTime(at(6, 9));
  const nextOccurrence = secondWorker.learning.tick().scheduled[0];
  assert.notEqual(nextOccurrence.taskId, occurrence.taskId);
  assert.equal(store.learning.tick().scheduled.length, 0);
  assert.equal((await f.runFile(store, nextOccurrence.taskId)).verified, true);
  assert.equal(store.learning.schedule({ id: routine.id, enabled: false }).enabled, false);
  f.setTime(at(7, 10));
  assert.equal(store.learning.tick().scheduled.length, 0);
});

test("a weekly checked workflow retains its exact phone receipt and stops after grant revocation", async t => {
  const f = fixture(t);
  let store = f.open();
  const workflow = await f.learnWorkflow(store);
  const target = store.mobile.pair(store.mobile.createPairing().code, "Weekly receipt phone");
  const other = store.mobile.pair(store.mobile.createPairing().code, "Other phone");
  const grant = store.mobileRoutines.grant({ deviceId: target.deviceId, workflowId: workflow.id, workflowVersion: workflow.version, approved: true });
  const request = { workflowId: workflow.id, workflowVersion: workflow.version, mobileRoutineGrantId: grant.id,
    time: "09:00", weekday: 5, enabled: true, approved: true };
  assert.equal(store.learning.schedule({ ...request, weekday: 7 }), null);
  assert.equal(store.learning.schedule({ ...request, mobileRoutineGrantId: other.deviceId }), null);
  const routine = store.learning.schedule(request);
  assert.equal(routine.nextDay, "2026-12-04");
  assert.equal(routine.weekday, 5);
  const internalRequestId = `scheduled-${routine.id}-2026-12-04`;
  assert.throws(() => store.mobileRoutines.run(target.deviceId, grant.id, internalRequestId), { status: 400 });
  assert.throws(() => store.mobile.preview(target.deviceId, internalRequestId, {}, {}), { status: 400 });
  assert.deepEqual(store.learning.tick().scheduled, []);

  f.close(store);
  f.setTime(at(4, 9));
  store = f.open();
  const [occurrence] = store.learning.tick().scheduled;
  const otherWorker = f.open();
  assert.deepEqual(otherWorker.learning.tick().scheduled, []);
  assert.ok(store.mobile.ownsTask(target.deviceId, occurrence.taskId));
  assert.equal(store.mobile.ownsTask(other.deviceId, occurrence.taskId), false);
  await createWorker(store, null, { dataDir: f.root }).tick();
  assert.equal(store.detail(occurrence.taskId).result.verified, true);
  assert.equal(otherWorker.engagement.inbox({ deviceId: target.deviceId }).filter(row => row.kind === "completed" && row.taskId === occurrence.taskId).length, 1);
  assert.equal(otherWorker.engagement.inbox({ deviceId: other.deviceId }).length, 0);
  assert.equal(store.learning.get().schedules[0].nextDay, "2026-12-11");
  f.setTime(at(5, 9));
  assert.deepEqual(store.learning.tick().scheduled, []);
  assert.ok(store.mobileRoutines.revoke(grant.id));
  assert.equal(store.learning.get().schedules[0].needsApproval, true);
  f.setTime(at(11, 9));
  assert.deepEqual(store.learning.tick().scheduled, []);
  assert.equal(store.learning.get().schedules[0].enabled, false);
});

test("changing a reviewed schedule revokes an old queued occurrence before it can write", async t => {
  const f = fixture(t);
  const store = f.open();
  const workflow = await f.learnWorkflow(store);
  const request = { workflowId: workflow.id, workflowVersion: workflow.version, time: "09:00", weekday: 5, enabled: true, approved: true };
  const routine = store.learning.schedule(request);
  f.setTime(at(4, 9));
  const [occurrence] = store.learning.tick().scheduled;
  assert.equal(store.detail(occurrence.taskId).state, "queued");
  const updated = store.learning.schedule({ ...request, id: routine.id, weekday: 6 });
  assert.equal(updated.nextDay, "2026-12-05");
  assert.equal(store.detail(occurrence.taskId).reason, "grant_revoked");
  const sameWeekday = store.learning.schedule({ ...request, id: routine.id, time: "10:00" });
  assert.equal(sameWeekday.nextDay, "2026-12-11");
  await createWorker(store, null, { dataDir: f.root }).tick();
  assert.notEqual(store.detail(occurrence.taskId).result.verified, true);
});

test("stored workflows are checked again at replay and at schedule time", async t => {
  let available = true;
  const f = fixture(t, (plan, approved) => available ? workflowInput(plan, approved) : null);
  const store = f.open();
  const workflow = await f.learnWorkflow(store);
  const routine = store.learning.schedule({ workflowId: workflow.id, workflowVersion: workflow.version, enabled: true, approved: true, time: "09:30" });
  assert.ok(routine);
  available = false;
  assert.equal(store.learning.replay(workflow.id, { workflowVersion: workflow.version, approved: true, grant: true }), null);
  f.setTime(at(4, 9, 30));
  assert.equal(store.learning.tick().scheduled.length, 0);
  assert.equal(store.learning.get().schedules[0].enabled, false);
  assert.equal(store.list().tasks.length, 1);
  assert.equal(store.grants().length, 1);
});

test("a due occurrence and its fresh grant roll back together if the scheduling transaction fails", async t => {
  const f = fixture(t);
  const store = f.open();
  const workflow = await f.learnWorkflow(store);
  const routine = store.learning.schedule({ workflowId: workflow.id, workflowVersion: workflow.version, enabled: true, approved: true, time: "09:30" });
  f.setTime(at(4, 9, 30));
  const db = new DatabaseSync(f.file);
  try {
    db.exec(`CREATE TRIGGER fail_occurrence BEFORE INSERT ON learning_occurrences
      BEGIN SELECT RAISE(ABORT, 'Fixture occurrence unavailable'); END;`);
    assert.throws(() => store.learning.tick(), /Fixture occurrence unavailable/);
    assert.equal(store.list().tasks.length, 1);
    assert.equal(store.grants().length, 1);
    assert.equal(store.learning.get().schedules[0].nextDay, routine.nextDay);
    db.exec("DROP TRIGGER fail_occurrence");
  } finally {
    db.close();
  }
  assert.equal(store.learning.tick().scheduled.length, 1);
  assert.equal(store.learning.tick().scheduled.length, 0);
  assert.equal(store.list().tasks.length, 2);
  assert.equal(store.grants().length, 2);
});

test("plans that relied on private attachments or a broader project grant cannot become workflows", async t => {
  const f = fixture(t);
  const store = f.open();
  const withAttachment = await f.seed(store, { attachments: [{ name: "notes.txt", text: "Private context" }] });
  const withProjectGrant = await f.seed(store, {}, { kind: "workspace", scope: "/private/tmp/another-project" });
  assert.equal(store.learning.feedback(withAttachment, { workflowName: "Private copy" }), null);
  assert.equal(store.learning.feedback(withProjectGrant, { workflowName: "Project rewrite" }), null);
  assert.equal(store.learning.review().entriesCreated, 0);
  assert.deepEqual(store.learning.get().workflows, []);
});

test("steering in a legacy workflow source also blocks derived recipes and queued replays", async t => {
  const f = fixture(t);
  const store = f.open();
  const taskId = await f.seed(store);
  const workflow = await f.learnWorkflow(store, taskId);
  const schedule = { workflowId: workflow.id, workflowVersion: workflow.version, enabled: true, approved: true, time: "09:00" };
  assert.ok(store.learning.schedule(schedule));
  const approve = { workflowVersion: workflow.version, grant: true, approved: true };
  const previous = store.learning.replay(workflow.id, approve);
  await f.runFile(store, previous.taskId);
  f.setTime(at(4, 8, 2));
  const derived = await f.learnWorkflow(store, previous.taskId);
  assert.equal(derived.evidence.taskId, previous.taskId);
  const queued = store.learning.replay(derived.id, { ...approve, workflowVersion: derived.version });

  store.event(taskId, "steered");
  const learning = store.learning.get();
  assert.deepEqual(learning.workflows.map(item => item.replayable), [false, false]);
  assert.equal(learning.schedules[0].needsApproval, true);
  assert.equal(store.learning.replay(workflow.id, approve), null);
  assert.equal(store.learning.replay(derived.id, { ...approve, workflowVersion: derived.version }), null);
  assert.equal(store.learning.schedule(schedule), null);
  assert.equal(store.learning.feedback(previous.taskId, { workflowName: "Another derivative" }), null);
  f.setTime(at(4, 9));
  assert.deepEqual(store.learning.tick().scheduled, []);
  assert.equal(store.learning.get().schedules[0].enabled, false);
  await createWorker(store, () => assert.fail("Replay must stay local"), { dataDir: f.root }).tick();
  const blocked = store.detail(queued.taskId);
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.reason, "workflow_unavailable");
  assert.equal(blocked.result.artifacts, undefined);
  assert.equal(store.retry(queued.taskId), false);
  assert.equal(store.list().tasks.length, 3);
});

test("scheduled multi-file workflows replay the verified bytes after restart under a fresh grant", async t => {
  const f = fixture(t);
  let store = f.open();
  const operations = [plan.operation, { path: "summary.md", content: "# Readiness fixture\n", check: "text" }];
  const { taskId } = store.enqueue({ source: "direct", title: "Readiness outputs", grant: workflowInput(plan, true).grant,
    input: { prompt: "Create the readiness outputs", mode: "workspace", runner: "ollama" } });
  await createWorker(store, async () => JSON.stringify({ operations }), { dataDir: f.root }).tick();
  const source = store.detail(taskId);
  assert.equal(source.state, "completed");
  assert.deepEqual(source.result.plan, { version: 2, operations });
  assert.ok(store.learning.feedback(taskId, { workflowName: "Readiness bundle" }));
  assert.equal(store.learning.review().entriesCreated, 1);
  const [workflow] = store.learning.get().workflows;
  assert.deepEqual(workflow.files, operations.map(({ path, check }) => ({ path, check })));
  assert.equal(JSON.stringify(workflow).includes("Readiness fixture"), false);
  assert.equal(workflow.evidence.taskId, taskId);
  assert.equal(store.revoke(taskId), true);
  const revised = store.learning.edit(workflow.id, { title: "Updated readiness bundle" });
  assert.equal(revised.version, 2);
  const approve = { workflowId: workflow.id, time: "09:00", enabled: true, approved: true };
  assert.equal(store.learning.schedule(approve), null);
  assert.equal(store.learning.schedule({ ...approve, workflowVersion: workflow.version }), null);
  assert.equal(store.learning.replay(workflow.id, { workflowVersion: workflow.version, approved: true, grant: true }), null);
  assert.equal(store.learning.replay(workflow.id, { workflowVersion: revised.version, approved: true }), null);
  const routine = store.learning.schedule({ ...approve, workflowVersion: revised.version });
  assert.equal(routine.workflowVersion, revised.version);
  assert.equal(store.grants().length, 1);
  f.close(store);

  f.setTime(at(4, 9));
  store = f.open();
  const [occurrence] = store.learning.tick().scheduled;
  assert.notEqual(occurrence.taskId, taskId);
  assert.equal(store.grant(occurrence.taskId).scope, "Isolated task workspace");
  assert.equal(store.grant(occurrence.taskId).revoked_at, null);
  const neverUseModel = () => assert.fail("Replay of a verified plan must use local file operations");
  await createWorker(store, neverUseModel, { dataDir: f.root, codex: { run: neverUseModel } }).tick();
  const result = store.detail(occurrence.taskId).result;
  assert.equal(result.verified, true);
  assert.notEqual(result.workspace, source.result.workspace);
  assert.equal(store.learning.tick().scheduled.length, 0);
  assert.equal(store.list().tasks.length, 2);
  for (const operation of operations) assert.equal(readFileSync(join(result.workspace, operation.path), "utf8"), operation.content);
  assert.deepEqual(store.learning.exportData().revisions.at(-1).plan, { version: 2, operations });
});

test("multi-file replay validation rejects writes beyond the originally verified file scope", () => {
  const first = plan.operation;
  const second = { path: "notes.md", content: "notes", check: "text" };
  const valid = { version: 2, operations: [first, second] };
  assert.ok(workflowInput(valid, true));
  assert.equal(workflowInput(valid, false), null);
  assert.equal(workflowInput({ ...valid, scope: "/private/tmp/example" }, true), null);
  for (const invalid of [
    { ...second, path: "../notes.md" },
    { ...second, path: "FIXTURE.JSON", check: "json", content: "{}" },
    { ...second, previous: "An existing file" },
  ]) assert.equal(workflowInput({ version: 2, operations: [first, invalid] }, true), null);
});

test("forgetting a remembered item removes its text from every version, the list and the export, and stops its schedule", async t => {
  const f = fixture(t);
  const store = f.open();
  const taskId = await f.seed(store);
  f.setTime(at(4, 8, 10));
  store.learning.feedback(taskId, { rating: "helpful", correction: "Use short keys in readiness files.", workflowName: "Project readiness" });
  store.learning.review();
  const { workflows: [workflow], entries: [memory] } = store.learning.get();
  store.learning.edit(memory.id, { text: "Prefer descriptive JSON keys.", active: true });
  assert.ok(store.learning.schedule({ workflowId: workflow.id, workflowVersion: workflow.version, enabled: true, approved: true, time: "09:00" }));
  assert.equal(store.learning.forget("no-such-id"), null);
  assert.deepEqual(store.learning.forget(memory.id), { id: memory.id, forgotten: true });
  assert.deepEqual(store.learning.get().entries, []);
  assert.deepEqual(store.learning.context("short keys readiness files descriptive JSON keys"), []);
  const everything = JSON.stringify(store.learning.exportData());
  assert.ok(!everything.includes("Prefer descriptive JSON keys"));
  assert.ok(!everything.includes("Use short keys in readiness files"));
  assert.equal(store.learning.forget(workflow.id).forgotten, true);
  assert.deepEqual(store.learning.get().workflows, []);
  assert.deepEqual(store.learning.get().schedules.filter(item => item.enabled), []);
  f.close(store);
});
