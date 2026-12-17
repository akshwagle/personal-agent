import assert from "node:assert/strict";
import test from "node:test";
import { runAsync } from "../src/run-async.js";

const node = process.execPath;
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("runAsync times out and kills the child", async () => {
  const started = Date.now();
  const result = await runAsync(node, ["-e", "process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)"], { timeoutMs: 500 });
  assert.equal(result.code, null);
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.error.code, "ETIMEDOUT");
  assert.ok(Date.now() - started < 5000);
  assert.equal(alive(Number(result.stdout.toString())), false);
});

test("runAsync returns the exit code, both streams and the input it was given", async () => {
  const result = await runAsync(node, ["-e", "process.stdin.pipe(process.stdout); process.stderr.write('note'); process.exitCode = 3"],
    { input: "exact bytes", timeoutMs: 5000 });
  assert.equal(result.code, 3);
  assert.equal(result.stdout.toString(), "exact bytes");
  assert.equal(result.stderr.toString(), "note");
  assert.equal(result.error, undefined);
});

test("runAsync fails a child that exceeds the combined output limit", async () => {
  const result = await runAsync(node, ["-e", "process.stdout.write('a'.repeat(60)); process.stderr.write('b'.repeat(60))"], { maxBuffer: 100 });
  assert.equal(result.code, null);
  assert.equal(result.error.code, "ENOBUFS");
});

test("runAsync reports a command that cannot start", async () => {
  const result = await runAsync("/nonexistent/tool", [], {});
  assert.equal(result.code, null);
  assert.equal(result.error.code, "ENOENT");
});
