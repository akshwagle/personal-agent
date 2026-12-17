import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { executeRun, formatBrokerRun } from "../src/run-executor.js";
import { createBroker } from "../src/connection-broker.js";
import { createConnectionStore } from "../src/connection-store.js";

const tools = [
  { name: "read_menu", description: "Read the menu.", kind: "read", money: false, irreversible: false },
  { name: "create_note", description: "Create the note.", kind: "act", money: false, irreversible: false, undo: { tool: "delete_note", argsFrom: ["title"] } },
  { name: "delete_note", description: "Delete the note.", kind: "act", money: false, irreversible: true },
];
function setup() {
  const calls = [];
  const adapter = { id: "official-mcp", home: "mac", available: () => true, async connect() { return { status: "connected" }; }, async listTools() { return tools; }, async call(_a, tool, args) { calls.push({ tool, args }); return { ok: true, data: "done" }; } };
  const broker = createBroker({ store: createConnectionStore(new DatabaseSync(":memory:")), device: "mac", adapters: [adapter], allowed: () => [] });
  return { broker, calls };
}
const run = (broker, steps, extra = {}) => executeRun({ routed: { via: "broker", appKeys: ["notes"] }, broker, plan: async () => steps, ...extra });

test("the run record counts taps: one for a read, two when one confirmation was needed", async () => {
  const { broker } = setup();
  await broker.begin({ name: "Notes" });
  const read = await run(broker, [{ appKey: "notes", tool: "read_menu", args: {} }]);
  assert.equal(read.taps, 1);
  const args = { title: "groceries" };
  const asked = await run(broker, [{ appKey: "notes", tool: "create_note", args }]);
  assert.equal(asked.status, "needs_approval");
  assert.equal(asked.taps, 2, "the sentence, then the one confirmation");
  const done = await run(broker, [{ appKey: "notes", tool: "create_note", args }], { approvals: [asked.approval] });
  assert.equal(done.taps, 2);
});

test("a result whose tool can be undone carries one undo that is itself an exact approved call", async () => {
  const { broker, calls } = setup();
  await broker.begin({ name: "Notes" });
  const args = { title: "groceries" };
  const asked = await run(broker, [{ appKey: "notes", tool: "create_note", args }]);
  const done = await run(broker, [{ appKey: "notes", tool: "create_note", args }], { approvals: [asked.approval] });
  assert.deepEqual(done.results[0].undo, { appKey: "notes", tool: "delete_note", args: { title: "groceries" }, label: "Undo: Delete the note" });
  assert.match(formatBrokerRun(done).text, /Undo: Delete the note/);
  const undoAsk = await run(broker, [{ appKey: "notes", tool: "delete_note", args: done.results[0].undo.args }]);
  assert.equal(undoAsk.status, "needs_approval", "undo is still an action and asks once");
  assert.equal(calls.filter(call => call.tool === "delete_note").length, 0);
  const none = await run(broker, [{ appKey: "notes", tool: "read_menu", args: {} }]);
  assert.equal(none.results[0].undo, undefined, "no undo where the tool has none");
});

test("two steps that each need an OK produce one combined confirmation and two exact approvals, and the run then finishes in two taps", async () => {
  const { broker, calls } = setup();
  await broker.begin({ name: "Notes" });
  const steps = [{ appKey: "notes", tool: "create_note", args: { title: "a" } }, { appKey: "notes", tool: "delete_note", args: { title: "b" } }];
  const asked = await run(broker, steps);
  assert.equal(asked.status, "needs_approval");
  assert.equal(asked.approvals.length, 2);
  assert.match(asked.confirmation.line, /^Notes: Create the note; Notes: Delete the note\. Approve\?$/);
  assert.equal(calls.length, 0);
  const done = await run(broker, steps, { approvals: asked.approvals });
  assert.equal(done.status, "completed");
  assert.equal(done.taps, 2);
  assert.deepEqual(calls.map(call => call.tool), ["create_note", "delete_note"]);
});

test("a plan with open questions stops before any call and counts one tap per question", async () => {
  const { broker, calls } = setup();
  await broker.begin({ name: "Notes" });
  const out = await executeRun({ routed: { via: "broker", appKeys: ["notes"] }, broker, plan: async () => ({ steps: [], questions: [{ key: "city", ask: "Which city are you in?", suggest: "Pune" }] }) });
  assert.equal(out.status, "needs_input");
  assert.equal(out.taps, 2);
  assert.deepEqual(out.questions.map(question => question.key), ["city"]);
  assert.equal(calls.length, 0);
  assert.equal(formatBrokerRun(out).text, "Which city are you in?");
});

test("a recipe use counts only when the run completed", async () => {
  const { broker } = setup();
  await broker.begin({ name: "Notes" });
  let uses = 0;
  const plan = steps => async () => ({ steps, questions: [], finish: () => { uses += 1; return []; } });
  const args = { title: "groceries" };
  const routed = { via: "broker", appKeys: ["notes"] };
  const asked = await executeRun({ routed, broker, plan: plan([{ appKey: "notes", tool: "create_note", args }]) });
  assert.equal(asked.status, "needs_approval");
  assert.equal(uses, 0, "waiting for an approval is not a use");
  const stopped = await executeRun({ routed, broker, plan: plan([{ appKey: "other", tool: "x", args: {} }]) });
  assert.equal(stopped.status, "stopped");
  assert.equal(uses, 0, "a stopped run is not a use");
  await executeRun({ routed, broker, plan: plan([{ appKey: "notes", tool: "create_note", args }]), approvals: [asked.approval] });
  assert.equal(uses, 1);
});

test("an approval is bound to its command id and the record generation", async () => {
  const { broker, calls } = setup();
  await broker.begin({ name: "Notes" });
  const args = { title: "groceries" };
  const steps = [{ appKey: "notes", tool: "create_note", args }];
  const asked = await executeRun({ routed: { via: "broker", appKeys: ["notes"], commandId: "c1" }, broker, plan: async () => steps });
  assert.equal(asked.approval.commandId, "c1");
  const other = await executeRun({ routed: { via: "broker", appKeys: ["notes"], commandId: "c2" }, broker, plan: async () => steps, approvals: [asked.approval] });
  assert.equal(other.status, "needs_approval", "another command cannot reuse it");
  const stale = await broker.call("notes", "create_note", args, { ...asked.approval, generation: asked.approval.generation + 1 }, { commandId: "c1" });
  assert.equal(stale.code, "approval-needed", "another record generation cannot reuse it");
  assert.equal(calls.length, 0);
  const done = await executeRun({ routed: { via: "broker", appKeys: ["notes"], commandId: "c1" }, broker, plan: async () => steps, approvals: [asked.approval] });
  assert.equal(done.status, "completed");
});
