import test from "node:test";
import assert from "node:assert/strict";
import { createThread } from "../public/shared/conversation.js";

const id = "11111111-1111-4111-8111-111111111111";
const lines = thread => thread.turns.map(turn => turn.steps);

test("a command is in the thread at once and collects each step once", () => {
  const thread = createThread();
  thread.add("a", "make a file", "Sending to your Mac");
  thread.add("a", "make a file", "Sending to your Mac");
  thread.link("a", id);
  assert.deepEqual(thread.update([{ id, state: "queued" }]), []);
  thread.update([{ id, state: "running" }]);
  thread.update([{ id, state: "running" }]);
  assert.equal(thread.turns[0].canStop, true);
  assert.deepEqual(thread.update([{ id, state: "completed" }]), [id], "a finished task asks for its result once");
  assert.deepEqual(thread.update([{ id, state: "completed" }]), []);
  assert.deepEqual(lines(thread), [["Sending to your Mac", "Saved on your Mac", "Waiting to start", "Working", "Done"]]);
  assert.equal(thread.turns[0].canStop, false);
  assert.equal(thread.active(), false);
});

test("a sent action cannot be stopped, and private results are never copied into the thread", () => {
  const thread = createThread();
  thread.add("a", "send it");
  thread.link("a", id);
  thread.update([{ id, state: "running", actionDispatched: true }]);
  assert.equal(thread.turns[0].canStop, false);
  for (const secret of [{ slackRead: {} }, { approvedSlackReply: {} }, { sharedFromMac: true }, { googleMcpReceipt: {} }]) {
    thread.result({ id, ...secret, result: { text: "private text" } });
    assert.equal(thread.turns[0].reply, "Open the task to see the result.");
  }
  thread.result({ id, result: { text: "Made the file.", files: ["a.txt"] } });
  assert.equal(thread.turns[0].reply, "Made the file.\nFiles: a.txt");
});

test("retries while the Mac is away do not repeat lines", () => {
  const thread = createThread();
  for (const line of ["Sending to your Mac", "Waiting for your Mac", "Sending to your Mac", "Waiting for your Mac"]) thread.add("a", "later", line);
  assert.deepEqual(lines(thread), [["Sending to your Mac", "Waiting for your Mac"]]);
});

test("starting a new command puts away finished turns and keeps the ones still waiting", () => {
  const thread = createThread({ limit: 2 });
  thread.add("a", "one");
  thread.link("a", id);
  thread.update([{ id, state: "completed" }]);
  thread.add("b", "two", "Waiting for your Mac");
  thread.clearFinished();
  assert.deepEqual(thread.turns.map(turn => turn.key), ["b"]);
  thread.add("c", "three");
  thread.add("d", "four");
  assert.deepEqual(thread.turns.map(turn => turn.key), ["c", "d"]);
});

test("a result that could not be read is asked for again", () => {
  const thread = createThread();
  thread.add("turn", "make a file", "Sending to your Mac");
  thread.link("turn", "task-1");
  assert.deepEqual(thread.update([{ id: "task-1", state: "completed" }]), ["task-1"]);
  thread.missed("task-1");
  assert.equal(thread.active(), true, "the page keeps looking");
  assert.deepEqual(thread.update([{ id: "task-1", state: "completed" }]), ["task-1"]);
  thread.result({ id: "task-1", result: { text: "Made the file." } });
  assert.deepEqual(thread.update([{ id: "task-1", state: "completed" }]), []);
  assert.equal(thread.active(), false);
});

test("a finished turn is spoken once, with a generic line when its content is private", () => {
  const spoken = [];
  const thread = createThread({ onFinished: notice => spoken.push(notice) });
  thread.add("a", "what is two plus two", "Sent");
  thread.link("a", "t1");
  thread.update([{ id: "t1", state: "completed" }]);
  thread.result({ id: "t1", state: "completed", result: { text: "Four. Easy." } });
  thread.result({ id: "t1", state: "completed", result: { text: "Four. Easy." } });
  assert.deepEqual(spoken, [{ state: "completed", text: "Four. Easy." }]);
  thread.add("b", "read my slack", "Sent");
  thread.link("b", "t2");
  thread.update([{ id: "t2", state: "completed" }]);
  thread.result({ id: "t2", state: "completed", slackRead: true, result: { text: "Private message text" } });
  assert.deepEqual(spoken[1], { state: "completed", text: "" });
});
test("a turn that is still running is not spoken", () => {
  const spoken = [];
  const thread = createThread({ onFinished: notice => spoken.push(notice) });
  thread.add("a", "work", "Sent");
  thread.link("a", "t1");
  thread.update([{ id: "t1", state: "running" }]);
  thread.result({ id: "t1", state: "running", result: { text: "partial" } });
  assert.deepEqual(spoken, []);
});
