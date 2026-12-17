import assert from "node:assert/strict";
import test from "node:test";
import { defaultChecks, runDoctor } from "../src/doctor.js";

test("runDoctor reports every failing check with a plain fix and never throws", async () => {
  const report = await runDoctor({ checks: [
    { id: "good", run: async () => ({ ok: true, message: "Fine" }) },
    { id: "bad", run: async () => ({ ok: false, message: "Broken", fix: "Repair it" }) },
    { id: "boom", run: async () => { throw new Error("secret detail"); } },
  ] });
  assert.equal(report.ok, false);
  assert.deepEqual(report.results.map(r => [r.id, r.ok]), [["good", true], ["bad", false], ["boom", false]]);
  assert.equal(report.results[1].fix, "Repair it");
  assert.equal(report.results[2].message, "This check could not run.");
  assert.ok(!JSON.stringify(report).includes("secret detail"));
});

test("runDoctor passes when every check passes", async () => {
  const report = await runDoctor({ checks: [{ id: "a", run: async () => ({ ok: true, message: "Fine" }) }] });
  assert.equal(report.ok, true);
});

test("default checks flag a missing Python, an old Node, a stopped agent and a stale runner", async () => {
  const checks = defaultChecks({
    nodeVersion: "v20.1.0",
    exec: async () => ({ code: 127, out: "" }),
    stopped: () => true,
    runnerBeatAt: () => Date.parse("2026-12-09T04:24:00Z"),
    now: () => Date.parse("2026-12-12T12:00:00Z"),
  });
  const report = await runDoctor({ checks });
  const failed = report.results.filter(r => !r.ok).map(r => r.id);
  assert.deepEqual(failed.sort(), ["node", "python", "runner", "stop-switch"]);
  assert.match(report.results.find(r => r.id === "python").fix, /xcode-select --install/);
});

test("default checks pass on a healthy machine", async () => {
  const report = await runDoctor({ checks: defaultChecks({
    nodeVersion: "v22.14.0",
    exec: async () => ({ code: 0, out: "Python 3.9.6" }),
    stopped: () => false,
    runnerBeatAt: () => Date.parse("2026-12-12T11:58:00Z"),
    now: () => Date.parse("2026-12-12T12:00:00Z"),
  }) });
  assert.equal(report.ok, true);
});

test("a runner with an old beat that is mid-check counts as busy, and a stale running note does not", async () => {
  const base = { nodeVersion: "v22.14.0", exec: async () => ({ code: 0, out: "Python 3.9.6" }), stopped: () => false, runnerBeatAt: () => Date.parse("2026-12-12T10:00:00Z"), now: () => Date.parse("2026-12-12T12:00:00Z") };
  const busy = await runDoctor({ checks: defaultChecks({ ...base, runnerStatus: () => ({ line: "127 running quick agent-tests 2026-12-12T11:30:00Z", at: Date.parse("2026-12-12T11:30:00Z") }) }) });
  assert.equal(busy.ok, true);
  const stale = await runDoctor({ checks: defaultChecks({ ...base, runnerStatus: () => ({ line: "127 running quick agent-tests", at: Date.parse("2026-12-12T09:00:00Z") }) }) });
  assert.equal(stale.ok, false);
  const done = await runDoctor({ checks: defaultChecks({ ...base, runnerStatus: () => ({ line: "127 done quick exit=0", at: Date.parse("2026-12-12T11:59:00Z") }) }) });
  assert.equal(done.ok, false);
});
