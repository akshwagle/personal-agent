import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { externalActionBatchMode as mode, externalActionBatchScope } from "../src/action-batch.js";
import { externalActionScope } from "../src/external-actions.js";
import { createStore } from "../src/store.js";

const bindingId = "a".repeat(48);
const post = text => ({ operation: "slack.post", bindingId, workspaceLabel: "fixture.slack.com", teamId: "TSPACE1",
  userId: "UPERSON1", channelId: "CCHANNEL1", visibility: "workspace-public", text });
const first = post("First approved text");
const second = post("Second approved text");
const third = post("Third approved text");
const single = action => ({ source: "direct", title: "One Slack action", input: { mode: "external-action", runner: "local", action },
  grant: { kind: "external-action", scope: externalActionScope(action) } });
const group = (batch, { requestId = randomUUID(), reviewDigest = "b".repeat(64), mobileDeviceId } = {}) => ({ source: "direct", title: "Ordered Slack actions",
  key: `${mode}:${requestId}`, input: { mode, runner: "local", batch, reviewDigest, ...(mobileDeviceId ? { mobileDeviceId } : {}) },
  grant: { kind: mode, scope: externalActionBatchScope(batch) } });
const receipt = (action = first) => ({ provider: "slack", channelId: action.channelId, timestamp: "1796112000.123456" });
const confirmed = (action = first) => ({ verified: true, receipt: receipt(action) });

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), "agent-batch-store-"));
  const file = join(folder, "tasks.sqlite");
  let time = 1_800_000_000_000;
  let store = createStore(file, () => time);
  t.after(() => { store.close(); rmSync(folder, { recursive: true, force: true }); });
  return { file, get store() { return store; }, tick: ms => { time += ms; },
    reopen() { store.close(); store = createStore(file, () => time); return store; } };
}

const states = (store, id) => store.batchSteps(id).map(step => step.state);

test("batch reservation and single-action deduplication exclude overlapping effects in both directions", t => {
  const { store } = fixture(t);
  const existing = store.enqueue(single(second));
  const requestId = randomUUID();
  const entry = group([first, second], { requestId });
  assert.equal(store.enqueue(entry), null);
  const independent = store.enqueue(single(first));
  assert.equal(independent.created, true);
  assert.equal(store.cancel(existing.taskId), true);
  assert.equal(store.cancel(independent.taskId), true);
  assert.equal(store.enqueue(group([first, first])), null);
  assert.equal(store.enqueue(group([first])), null);
  assert.equal(store.enqueue({ ...entry, grant: { ...entry.grant, scope: externalActionBatchScope([second, first]) } }), null);
  const accepted = store.enqueue(entry);
  assert.equal(accepted.created, true);
  assert.deepEqual(store.enqueue(entry), { taskId: accepted.taskId, created: false });
  assert.deepEqual(store.batchReceipt(requestId, entry.input.reviewDigest), { taskId: accepted.taskId, created: false });
  assert.equal(store.batchReceipt(requestId, externalActionBatchScope([second, first])), null);
  assert.equal(store.enqueue(single(first)), null);
  assert.equal(store.enqueue(group([third, second])), null);
  assert.equal(store.enqueue(single(third)).created, true);
  const task = store.detail(accepted.taskId);
  assert.deepEqual(task.batch, [first, second]);
  assert.deepEqual(task.batchSteps, [0, 1].map(index => ({ index, state: "reserved", result: null })));
  assert.equal(store.revoke(accepted.taskId), true);
  assert.deepEqual(store.batchReceipt(requestId, entry.input.reviewDigest), { taskId: accepted.taskId, created: false });
  assert.deepEqual(states(store, accepted.taskId), ["released", "released"]);
  assert.equal(store.enqueue(single(first)).created, true);
});

test("a Slack workspace rename preserves old reply reservations in both single actions and batches", t => {
  const f = fixture(t);
  const reply = { operation: "slack.reply", bindingId, workspaceLabel: first.workspaceLabel, teamId: first.teamId,
    userId: first.userId, channelId: first.channelId, threadTs: "1796112000.123456", text: "The literal thread reply" };
  const alias = { ...reply, bindingId: "c".repeat(48), workspaceLabel: "renamed.slack.com" };
  const other = { ...reply, threadTs: "1796112003.123456" };
  const singleTask = f.store.enqueue(single(reply));
  const batchTask = f.store.enqueue(group([other, first]));
  assert.ok(singleTask.created && batchTask.created);
  // Seed the hostname-dependent reservation key stored by an older worker.
  const { bindingId: singleBinding, ...legacySingle } = reply;
  const { bindingId: batchBinding, ...legacyBatch } = other;
  assert.equal(singleBinding, batchBinding);
  const db = new DatabaseSync(f.file);
  try {
    db.prepare("UPDATE external_action_effects SET effect=? WHERE task_id=?").run(externalActionScope(legacySingle), singleTask.taskId);
    db.prepare("UPDATE action_batch_steps SET effect=? WHERE task_id=? AND step_index=0").run(externalActionScope(legacyBatch), batchTask.taskId);
  } finally { db.close(); }

  const store = f.reopen();
  assert.deepEqual(store.enqueue(single(alias)), { taskId: singleTask.taskId, created: false });
  assert.equal(store.enqueue(group([third, alias])), null);
  assert.equal(store.enqueue(single({ ...alias, threadTs: other.threadTs })), null);
  assert.equal(store.enqueue(group([third, { ...alias, threadTs: other.threadTs }])), null);
  assert.equal(store.enqueue(group([third, { ...alias, text: "A different reply" }])).created, true);
  assert.equal(store.cancel(batchTask.taskId), true);
  assert.equal(store.enqueue(single({ ...alias, threadTs: other.threadTs })).created, true);
});

test("batch checkpoints enforce the exact grant, current lease, step order and checked Slack receipt", t => {
  const f = fixture(t);
  const entry = group([first, second]);
  const id = f.store.enqueue(entry).taskId;
  const task = f.store.claim(100);
  const scope = entry.grant.scope;
  assert.equal(f.store.beginBatchStep(task, scope, 1), false);
  assert.equal(f.store.beginBatchStep(task, scope, -1), false);
  assert.equal(f.store.beginBatchStep(task, "incorrect scope", 0), false);
  assert.equal(f.store.beginBatchStep({ ...task, lease: randomUUID() }, scope, 0), false);
  assert.equal(f.store.recordBatchStep(task, 0, confirmed()), false);
  assert.equal(f.store.finish(task, "completed", { verified: true }), false);
  assert.equal(f.store.beginBatchStep(task, scope, 0), true);
  assert.equal(f.store.beginBatchStep(task, scope, 0), false);
  assert.equal(f.store.beginBatchStep(task, scope, 1), false);
  assert.equal(f.store.recordBatchStep(task, 0, { verified: true, receipt: { ...receipt(), channelId: "COTHER1" } }), false);
  assert.equal(f.store.recordBatchStep(task, 0, { verified: true, token: "fixture-private-value", receipt: { ...receipt(),
    diagnostics: "fixture-private-value", permalink: "https://unapproved.example/other" } }), true);
  assert.equal(f.store.recordBatchStep(task, 0, confirmed()), true);
  assert.deepEqual(f.store.batchSteps(id)[0], { index: 0, state: "verified", result: confirmed() });
  const withPermalink = { verified: true, receipt: { ...receipt(), permalink: "https://fixture.slack.com/archives/CCHANNEL1/p1796112000123456" } };
  assert.equal(f.store.recordBatchStep(task, 0, withPermalink), true);
  assert.equal(f.store.recordBatchStep(task, 0, { verified: true, receipt: { ...receipt(), timestamp: "1796112003.123456" } }), false);
  assert.equal(f.store.recordBatchStep(task, 0, confirmed()), true);
  assert.deepEqual(f.store.batchSteps(id)[0].result, withPermalink);
  assert.deepEqual(states(f.store, id), ["verified", "reserved"]);

  f.tick(100);
  const reopened = f.reopen();
  const recovered = reopened.claim(100);
  assert.equal(recovered.id, id);
  assert.notEqual(recovered.lease, task.lease);
  assert.equal(reopened.beginBatchStep(task, scope, 1), false);
  assert.equal(reopened.beginBatchStep(recovered, scope, 0), false);
  assert.equal(reopened.beginBatchStep(recovered, scope, 1), true);
  assert.equal(reopened.recordBatchStep(task, 1, confirmed(second)), false);
  assert.equal(reopened.recordBatchStep(recovered, 1, confirmed(second)), true);
  f.tick(100);
  assert.equal(f.reopen().claim(100), null);
  const done = f.store.detail(id);
  assert.equal(done.state, "completed");
  assert.equal(done.result.verified, true);
  assert.deepEqual(done.batchSteps.map(step => step.result), [withPermalink, confirmed(second)]);
  assert.deepEqual(done.timeline.filter(event => event.kind.startsWith("batch-step-")).map(event => [event.kind, event.index]), [
    ["batch-step-dispatched", 0], ["batch-step-verified", 0], ["batch-step-dispatched", 1], ["batch-step-verified", 1],
  ]);
});

test("an unresolved durable dispatch blocks recovery and retains effects and receipts when cancel releases the unsent tail", t => {
  const f = fixture(t);
  const entry = group([first, second, third]);
  const { taskId } = f.store.enqueue(entry);
  const running = f.store.claim(100);
  assert.equal(f.store.beginBatchStep(running, entry.grant.scope, 0), true);
  assert.equal(f.store.recordBatchStep(running, 0, confirmed()), true);
  assert.equal(f.store.beginBatchStep(running, entry.grant.scope, 1), true);
  f.tick(100);
  const store = f.reopen();
  assert.equal(store.claim(100), null);
  assert.equal(store.detail(taskId).state, "blocked");
  assert.equal(store.detail(taskId).reason, "action_outcome_unknown");
  assert.deepEqual(states(store, taskId), ["verified", "dispatched", "reserved"]);
  assert.equal(store.retry(taskId), false);
  assert.equal(store.transition(taskId, "resume"), false);
  assert.equal(store.recordBatchStep(running, 1, confirmed(second)), false);
  assert.equal(store.enqueue(single(third)), null);
  assert.equal(store.cancel(taskId), true);
  assert.equal(store.detail(taskId).reason, "action_outcome_unknown");
  assert.deepEqual(states(store, taskId), ["verified", "dispatched", "released"]);
  assert.equal(store.enqueue(single(first)), null);
  assert.equal(store.enqueue(single(second)), null);
  assert.equal(store.enqueue(single(third)).created, true);
  assert.deepEqual(store.detail(taskId).batchSteps[0].result, confirmed());
});

test("a late timeout preserves successful acknowledgments and failed batches release unused reservations", t => {
  const { store } = fixture(t);
  const entry = group([first, second]);
  const { taskId } = store.enqueue(entry);
  const running = store.claim(100);
  for (const [index, action] of [first, second].entries()) {
    assert.equal(store.beginBatchStep(running, entry.grant.scope, index), true);
    assert.equal(store.recordBatchStep(running, index, confirmed(action)), true);
  }
  assert.equal(store.finish(running, "blocked", { text: "Simulated timeout after last acknowledgment" }, "paused"), true);
  assert.equal(store.detail(taskId).state, "completed");
  assert.equal(store.detail(taskId).reason, null);
  assert.equal(store.detail(taskId).result.verified, true);

  const fourth = post("Fourth approved message");
  const failed = store.enqueue(group([third, fourth])).taskId;
  assert.equal(store.finish(store.claim(100), "failed", { text: "Simulated preflight failure" }), true);
  assert.equal(store.enqueue(single(third)), null);
  assert.equal(store.revoke(failed), true);
  assert.deepEqual(states(store, failed), ["released", "released"]);
  assert.equal(store.enqueue(single(third)).created, true);
});

test("a paired batch checks every operation-specific device grant and preserves earlier receipts on revocation", t => {
  const f = fixture(t);
  const { store } = f;
  const { code } = store.mobile.createPairing();
  const { deviceId } = store.mobile.pair(code, "Fixture phone");
  const reply = { ...second, operation: "slack.reply", threadTs: "1796108000.123400" };
  const requestId = randomUUID();
  const entry = group([first, reply], { requestId, mobileDeviceId: deviceId });
  assert.equal(store.mobile.setActionAccess(deviceId, bindingId, true, "slack.post"), true);
  assert.equal(store.enqueue(entry), null);
  assert.equal(store.mobile.setActionAccess(deviceId, bindingId, true, "slack.reply"), true);
  const { taskId } = store.enqueue(entry);
  assert.equal(store.batchReceipt(requestId, entry.input.reviewDigest), null);
  const task = store.claim(100);
  assert.equal(store.beginBatchStep(task, entry.grant.scope, 0), true);
  assert.equal(store.recordBatchStep(task, 0, confirmed()), true);
  assert.equal(store.mobile.setActionAccess(deviceId, bindingId, false, "slack.reply"), true);
  assert.equal(store.beginBatchStep(task, entry.grant.scope, 1), false);
  assert.equal(store.revoke(taskId), true);
  assert.equal(store.detail(taskId).reason, "grant_revoked");
  assert.deepEqual(states(store, taskId), ["verified", "released"]);
  assert.deepEqual(store.detail(taskId).batchSteps[0].result, confirmed());
  assert.equal(store.retry(taskId), false);
  assert.equal(store.enqueue(single(first)), null);
  assert.equal(store.enqueue(single(reply)).created, true);
});
