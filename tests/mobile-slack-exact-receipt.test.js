import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createExternalActions, externalActionScope, slackReplyResult } from "../src/external-actions.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const binding = { bindingId: "a".repeat(48), workspaceLabel: "fixture.slack.com", teamId: "T123456", userId: "U123456" };
const sent = { channelId: "C123456", timestamp: "1733300010.123456" };

function fixture(t, reply) {
  const dataDir = mkdtempSync(join(tmpdir(), "agent-slack-exact-receipt-"));
  const filename = join(dataDir, "tasks.sqlite");
  let time = 1_800_000_000_000;
  const open = () => createStore(filename, () => time);
  let store = open();
  t.after(() => { store.close(); rmSync(dataDir, { force: true, recursive: true }); });
  const actions = createExternalActions({ slackWriter: { list: () => [binding], reply } });
  const { code } = store.mobile.createPairing();
  const { deviceId } = store.mobile.pair(code, "Fixture phone");
  assert.ok(store.mobile.setActionAccess(deviceId, binding.bindingId, true));
  const setPolicy = allowed => store.mobile.setExactSlackReply(deviceId, binding.bindingId, allowed);
  assert.ok(setPolicy(true));
  const { action, grant, preview } = actions.prepare({
    operation: "slack.reply", bindingId: binding.bindingId, threadLink: "https://fixture.slack.com/archives/C123456/p1733300000123456",
    text: "Approved synthetic reply.",
  });
  const input = { mode: "external-action", runner: "local", mobileDeviceId: deviceId, action,
    exactSlackReplyPolicy: store.mobile.exactSlackReplyPolicy(deviceId, binding.bindingId) };
  const requestId = randomUUID();
  const { digest } = store.mobile.preview(deviceId, requestId, { source: "direct", title: preview.summary, input, grant }, preview);
  const approval = store.mobile.approve(deviceId, requestId, digest, () => true);
  assert.ok(approval.created);
  return { get store() { return store; }, approval, setPolicy, advance(ms) { time += ms; },
    reopen() { store.close(); store = open(); },
    startWorker() { return createWorker(store, undefined, { actions, dataDir }); } };
}

test("the revoked phone policy retains a verified late Slack receipt through worker callback and restart", { timeout: 5000 }, async t => {
  const dispatched = Promise.withResolvers();
  const respond = Promise.withResolvers();
  const recorded = [];
  let sends = 0;
  const app = fixture(t, async ({ begin, recordPosted }) => {
    const began = begin();
    dispatched.resolve(began);
    if (!began) throw new Error("Fixture did not dispatch");
    sends++;
    await respond.promise;
    recorded.push(recordPosted({ ...sent, channelId: "COTHER1" }), recordPosted(sent));
    throw new Error("Fixture could not fetch the permalink after Slack confirmed the send");
  });
  const { taskId } = app.approval;
  const worker = app.startWorker();
  const running = worker.tick();
  try {
    assert.equal(await dispatched.promise, true);
    assert.ok(app.setPolicy(false));
    assert.equal(app.store.detail(taskId).state, "blocked");
    assert.equal(app.store.detail(taskId).reason, "grant_revoked");
  } finally {
    respond.resolve();
    await running;
  }
  assert.deepEqual(recorded, [false, true]);
  app.reopen();
  const task = app.store.detail(taskId);
  assert.equal(task.state, "completed");
  assert.equal(task.result.verified, true);
  assert.deepEqual(task.result.receipt, { provider: "slack", ...sent });
  assert.equal(task.reason, null);
  assert.ok(task.grant.revoked_at);
  assert.equal(app.store.mobile.exactSlackReplies().length, 0);
  await app.startWorker().tick();
  assert.equal(sends, 1);
});

test("a late Slack receipt needs the same unexpired dispatched lease", t => {
  const app = fixture(t);
  const task = app.store.claim(1000);
  assert.ok(app.store.beginExternalAction(task, externalActionScope(task.input.action)));
  assert.ok(app.setPolicy(false));
  const result = slackReplyResult(sent);
  assert.equal(app.store.recordExternalReceipt({ ...task, lease: randomUUID() }, result), false);
  app.advance(1000);
  assert.equal(app.store.recordExternalReceipt(task, result), false);
  assert.equal(app.store.detail(task.id).state, "blocked");
  assert.equal(app.store.externalActionReceipt(task.id), undefined);
});
