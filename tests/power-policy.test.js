import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdReason } from "../src/power-policy.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";
import { researchScope } from "../src/research.js";

test("queued work waits only at or below the chosen level on battery", () => {
  const on = { enabled: true, threshold: 30 };
  assert.equal(holdReason({ source: "ac", percent: 5 }, on), null);
  assert.equal(holdReason({ source: "battery", percent: 31 }, on), null);
  assert.equal(holdReason({ source: "battery", percent: 30 }, on), "battery_low");
  assert.equal(holdReason({ source: "battery", percent: 5 }, { enabled: false, threshold: 30 }), null);
});

test("the worker leaves queued work waiting while a hold is active and runs it once the hold lifts", async t => {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-power-"));
  const store = createStore(join(dir, "tasks.sqlite"), Date.now);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let hold = "battery_low";
  const worker = createWorker(store, async () => "ok", { dataDir: dir, hold: () => hold });
  const { taskId } = store.enqueue({ source: "direct", title: "Wait", grant: { kind: "none", scope: "none" }, key: "power-1",
    input: { prompt: "hi", mode: "chat", runner: "ollama", allowExternal: false, attachments: [] } });
  await worker.tick();
  assert.equal(store.detail(taskId).state, "queued");
  hold = null;
  await worker.tick();
  assert.equal(store.detail(taskId).state, "completed");
});

test("pauses at threshold and resumes on charge", async t => {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-power-"));
  const store = createStore(join(dir, "tasks.sqlite"), Date.now);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const power = { source: "battery", percent: 80 };
  let reads = 0, answers = 0;
  const urls = ["https://example.com/a"];
  // The battery reaches the level while the pages are being read; the model has not been asked yet.
  const reader = async () => { reads++; power.percent = 30; return [{ url: urls[0], text: "page", retrievedAt: 1, digest: "d" }]; };
  const worker = createWorker(store, async () => { answers++; power.percent = 20; return "ok"; },
    { dataDir: dir, reader, hold: () => holdReason(power, { enabled: true, threshold: 30 }) });
  const { taskId } = store.enqueue({ source: "direct", title: "Read", grant: { kind: "research", scope: researchScope(urls) }, key: "power-2",
    input: { prompt: "summarise", mode: "research", runner: "ollama", allowExternal: false, attachments: [], urls } });
  await worker.tick();
  assert.equal(store.detail(taskId).state, "queued", "paused, not failed or blocked");
  assert.equal(store.grant(taskId).revoked_at, null, "the approval is kept");
  assert.equal(answers, 0);
  await worker.tick();
  assert.equal(store.detail(taskId).state, "queued");
  power.source = "ac";
  await worker.tick();
  assert.equal(store.detail(taskId).state, "completed", "work already in the model finishes even if the level drops");
  assert.deepEqual([reads, answers], [1, 1], "the saved pages are not read twice");
});
