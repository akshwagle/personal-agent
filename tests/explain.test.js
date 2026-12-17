import test from "node:test";
import assert from "node:assert/strict";
import { explainTask } from "../src/explain.js";

const entry = (seq, action, detail) => ({ seq, at: `2026-12-07T10:00:0${seq}Z`, actor: "worker", action, detail: JSON.stringify(detail) });

test("why: a local task says it stayed on the Mac and lists the permissions it used", () => {
  const why = explainTask({ id: "t1", title: "Summarize notes", state: "completed", runner: "ollama", mode: "chat", result: {} },
    [entry(1, "authorize", { taskId: "t1", kind: "read" }), entry(2, "authorize", { taskId: "other", kind: "write" })]);
  assert.equal(why.leftDevice, false);
  assert.match(why.lines.join("\n"), /You asked: Summarize notes/);
  assert.match(why.lines.join("\n"), /stayed on this Mac/i);
  assert.match(why.lines.join("\n"), /read/);
  assert.doesNotMatch(why.lines.join("\n"), /write/);
});

test("why: a cloud task names the provider and says the message left the Mac", () => {
  const why = explainTask({ id: "t2", title: "Draft reply", state: "completed", runner: "cloud",
    result: { via: { provider: "gemini", label: "Gemini free", model: "flash", leavesDevice: true } } }, []);
  assert.equal(why.leftDevice, true);
  assert.match(why.lines.join("\n"), /Gemini free/);
  assert.match(why.lines.join("\n"), /left this Mac/i);
});

test("why: a stopped task explains the kill switch and how to continue", () => {
  const why = explainTask({ id: "t3", title: "Tidy folder", state: "blocked", reason: "kill_switch", runner: "ollama" },
    [entry(1, "authorize_denied", { taskId: "t3", kind: "write", reason: "kill_switch" })]);
  assert.match(why.lines.join("\n"), /stopped/i);
  assert.match(why.lines.join("\n"), /Resume work/);
});

test("why: broken or foreign audit rows are ignored and never leak other detail", () => {
  const why = explainTask({ id: "t4", title: "X", state: "completed", runner: "ollama" },
    [{ seq: 1, at: "now", actor: "worker", action: "authorize", detail: "not json" }, entry(2, "authorize", { taskId: "t4", kind: "read", secret: "sk-123" })]);
  assert.doesNotMatch(JSON.stringify(why), /sk-123/);
});

test("why: production runner events distinguish a Business turn from runner selection", () => {
  const selected = { id: "t5", title: "Fixture", runner: "business", state: "blocked", reason: "account_setup" };
  const waiting = explainTask(selected);
  assert.equal(waiting.leftDevice, false);
  assert.match(waiting.lines.join("\n"), /no recorded dispatch/);
  const sent = explainTask({ ...selected, state: "completed", timeline: [{ kind: "runner-progress", status: "recovered" }] });
  assert.equal(sent.leftDevice, true);
  assert.match(sent.lines.join("\n"), /connected ChatGPT Business workspace/);
});

test("why: a failed cloud request is still recorded after dispatch begins", () => {
  const sent = explainTask({ id: "t6", title: "Fixture", runner: "cloud", state: "failed",
    timeline: [{ kind: "model-request", runner: "cloud", provider: "fixture" }] });
  assert.equal(sent.leftDevice, true);
  assert.match(sent.lines.join("\n"), /external model request started for fixture/);
});
